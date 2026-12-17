# frozen_string_literal: true

require "monitor"

module Stablemates
  module Workhorse
    # Runs protocol statements on the connection an executor yields. Internal to the SDK.
    #
    # An executor is a PG::Connection, a ConnectionPool of them, or any object whose +with+ yields
    # one. The SDK changes no session state: it passes a type map with each call and sets one on
    # each result, so the caller's connection keeps its own type maps and +search_path+.
    class Executor # :nodoc:
      # Yields one PG::Connection the caller owns.
      class Connection
        def initialize(connection)
          @connection = connection
        end

        def with = yield(@connection)
      end
      private_constant :Connection

      STRINGS = PG::TypeMapAllStrings.new
      # One reentrant lock for each connection. A dashboard read holds it for its whole read-only
      # transaction, and every statement takes it, so a statement of another thread cannot run
      # inside that transaction when several threads share one connection.
      LOCKS = ObjectSpace::WeakMap.new
      LOCKS_GUARD = Mutex.new
      AUTOCOMMIT_STATEMENTS = [
        SqlCatalogue::CHECKPOINT_PERMIT_V1, SqlCatalogue::CHECKPOINT_RETRY_V1,
        SqlCatalogue::REGISTER_TASK_COMPENSATION_V1, SqlCatalogue::PUBLISH_TASK_STATE_V1,
        SqlCatalogue::RECEIVE_TASK_UPDATE_V1, SqlCatalogue::ACKNOWLEDGE_TASK_UPDATE_V1
      ].freeze
      # Times one fenced write is sent at most when PostgreSQL rolls it back as a deadlock victim.
      FENCED_WRITE_DEADLOCK_ATTEMPTS = 3
      private_constant :STRINGS, :FENCED_WRITE_DEADLOCK_ATTEMPTS, :LOCKS, :LOCKS_GUARD, :AUTOCOMMIT_STATEMENTS

      def self.lock_for(connection) = LOCKS_GUARD.synchronize { LOCKS[connection] ||= Monitor.new }

      def self.for(executor)
        case executor
        when Executor then executor
        when PG::Connection then new(Connection.new(executor))
        else
          # ActiveSupport defines Object#with, so only a +with+ of the executor's own class counts.
          unless executor.respond_to?(:with) && executor.method(:with).owner != Object
            raise ArgumentError, "executor must be a PG::Connection, a ConnectionPool, or respond to with"
          end

          new(executor)
        end
      end

      def initialize(source)
        @source = source
      end

      # Yields one PG::Connection of the source, for several statements on the same connection, and
      # holds the lock of that connection while the block runs. If the block fails and leaves the connection unable to run another statement, the pool discards
      # it, as +rows+ does.
      def with_connection
        @source.with do |connection|
          Executor.lock_for(connection).synchronize { yield connection }
        rescue => e
          discard if Executor.unusable?(connection, e)
          raise
        end
      end

      # The rows +sql+ returns, each a Hash of column name to text or nil. Every parameter is a
      # String or nil the caller already encoded. +params+ can also be a callable that returns
      # them. It runs after the checkout, immediately before the statement, so it sees the state
      # at send time. It can raise to send nothing.
      def rows(sql, params = [])
        @source.with do |connection|
          Executor.lock_for(connection).synchronize { exec_rows(connection, sql, params) }
        end
      rescue PG::Error => e
        raise Executor.translate(e)
      end

      def exec_rows(connection, sql, params)
        autocommit = AUTOCOMMIT_STATEMENTS.include?(sql)
        require_autocommit(connection) if autocommit
        params = params.call if params.respond_to?(:call)
        result = begin
          connection.exec_params(sql, params, 0, STRINGS)
        rescue PG::Error => e
          discard if Executor.unusable?(connection, e)
          raise
        end
        begin
          require_autocommit(connection) if autocommit
          result.type_map = STRINGS
          result.to_a
        ensure
          result.clear
        end
      end
      private :exec_rows

      def require_autocommit(connection)
        return if connection.is_a?(PG::Connection) && connection.transaction_status == PG::PQTRANS_IDLE

        raise Error, "this handler operation requires a PostgreSQL connection in autocommit mode"
      end
      private :require_autocommit

      # Marks the checked-out connection for discard, so the pool builds a fresh one. The pool
      # closes it when the outermost checkout ends, never while a caller's block still holds it. A
      # caller-owned connection and a source without +discard_current_connection+ are left to their
      # owner. The failed statement is never resent: its commit outcome is unknown.
      def discard
        return unless @source.respond_to?(:discard_current_connection)

        @source.discard_current_connection do |connection|
          connection.close
        rescue
          nil
        end
      end
      private :discard

      # Sends a fenced write, and sends it again when PostgreSQL chose it as a deadlock victim. A
      # callable +params+ runs again before each attempt (+rows+).
      #
      # PostgreSQL rolls back the whole statement, and a resend writes the same complete desired
      # set. A deadlock aborts a caller-owned transaction, so a resend there fails with 25P02, and
      # the caller gets the original deadlock instead.
      def fenced_rows(sql, params = [])
        deadlock = nil
        attempt = 1
        begin
          rows(sql, params)
        rescue DatabaseError => e
          raise deadlock if deadlock && e.sqlstate == "25P02"
          raise if attempt >= FENCED_WRITE_DEADLOCK_ATTEMPTS || e.sqlstate != "40P01"

          deadlock = e
          attempt += 1
          retry
        end
      end

      # Whether +error+ left +connection+ unable to run another statement. An ordinary SQL error
      # leaves it usable.
      def self.unusable?(connection, error)
        return true if error.is_a?(PG::ConnectionBad) || error.is_a?(PG::UnableToSend)

        connection.status != PG::CONNECTION_OK
      rescue PG::Error
        true
      end

      # Maps a PG::Error to the SDK's error for its SQLSTATE.
      def self.translate(error)
        result = error.respond_to?(:result) ? error.result : nil
        sqlstate = result&.error_field(PG::PG_DIAG_SQLSTATE)
        detail = result&.error_field(PG::PG_DIAG_MESSAGE_DETAIL)
        case sqlstate
        when "P0001"
          fields = details(detail)
          source = fields["redriveSourceTaskId"]
          size = fields["actualBytes"]
          if source.is_a?(String) && source.match?(/\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z/) &&
              size.is_a?(Integer) && size > NameSizeLimitError::MAX_BYTES
            NameSizeLimitError.new("task type", size, NameSizeLimitError::MAX_BYTES, source)
          else
            DatabaseError.new(error.message, sqlstate)
          end
        when "P1001" then EnqueueIdempotencyConflictError.new(details(detail))
        when "P1002" then RedriveIdempotencyConflictError.new(details(detail))
        when "P1003" then DependencyCycleError.new(details(detail))
        when "P1005" then DependencyLimitExceededError.new(details(detail))
        when "P1006" then PurgeIdempotencyConflictError.new(details(detail))
        when "P1007"
          fields = details(detail)
          FastTierUnsupportedError.new(fields.fetch("queue", "unknown"), fields.fetch("feature", "unknown"),
            fields["ordinal"])
        when "P1008" then TaskGroupClosedError.new(details(detail))
        when "P1009" then TaskGroupLimitExceededError.new(details(detail))
        when "P1010" then TaskGroupMembershipConflictError.new(details(detail))
        else DatabaseError.new(error.message, sqlstate)
        end
      end

      def self.details(detail)
        parsed = JSON.parse(detail || "{}")
        parsed.is_a?(Hash) ? parsed : {}
      rescue JSON::ParserError
        {}
      end
      private_class_method :details
    end
  end
end
