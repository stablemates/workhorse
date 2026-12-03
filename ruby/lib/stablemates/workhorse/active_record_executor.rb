# frozen_string_literal: true

module Stablemates
  module Workhorse
    # Runs Workhorse statements on the connection an Active Record model class holds.
    #
    # Inside +transaction+, +with_connection+ returns the connection that holds the transaction, and
    # +raw_connection+ materializes a lazy transaction first. So an enqueue commits and rolls back
    # with the caller's transaction. The gem does not depend on Active Record; the caller loads it.
    class ActiveRecordExecutor
      def initialize(model)
        @model = model
        @current_key = :"__workhorse_active_record_connection_#{object_id}"
      end

      def with
        @model.with_connection do |connection|
          previous = Thread.current[@current_key]
          Thread.current[@current_key] = connection
          begin
            yield connection.raw_connection
          ensure
            Thread.current[@current_key] = previous
          end
        end
      end

      # Disconnects the Active Record adapter checked out on the current thread so Active Record
      # clears its statement cache and reconnects on the next checkout.
      def discard_current_connection # :nodoc:
        connection = Thread.current[@current_key]
        return if connection.nil?

        if connection.respond_to?(:disconnect!)
          connection.disconnect!
        elsif connection.respond_to?(:discard!)
          connection.discard!
        end
      rescue
        nil
      end

      # The size of the model's connection pool. A worker checks it against the connections it holds.
      def size = @model.connection_pool.size
    end
  end
end
