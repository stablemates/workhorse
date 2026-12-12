# frozen_string_literal: true

module Stablemates
  module Workhorse
    class CheckpointGate # :nodoc:
      def initialize(cancellation, &live)
        @live = live
        @lock = Mutex.new
        @changed = ConditionVariable.new
        @outstanding = 0
        @turn = false
        @closed = false
        @failure = nil
        cancellation.observe { notify }
      end

      def notify = @lock.synchronize { @changed.broadcast }

      def join(future)
        @lock.synchronize { wait_until { future.resolved? } }
        future.value!
      end

      def check!
        @live.call
        raise @failure if @failure
        raise CancelledError.new(:lease_lost) if @closed
      end

      def stop(error)
        @lock.synchronize do
          @failure ||= error
          @changed.broadcast
        end
        raise error
      end

      def continuation
        @lock.synchronize do
          check!
          if @turn || @outstanding.positive?
            raise Error, "Cannot continue during a checkpoint permit or another continuation"
          end
          @turn = true
        end
        begin
          yield
        ensure
          @lock.synchronize do
            @turn = false
            @changed.broadcast
          end
        end
      end

      def finish
        @lock.synchronize do
          @closed = true
          @changed.broadcast
          @changed.wait(@lock) while @turn
          @failure
        end
      end

      def run(decide)
        Thread.handle_interrupt(Object => :never) do
          decision = admit(decide)
          return decision.value unless decision == :granted

          begin
            Thread.handle_interrupt(Object => :immediate) do
              check!
              yield
            end
          ensure
            @lock.synchronize do
              @outstanding -= 1
              @changed.broadcast
            end
          end
        end
      end

      private

      def admit(decide)
        suspend = @lock.synchronize do
          wait_until { !@turn }
          @turn = true
          @outstanding.zero?
        end
        begin
          decision = decide.call(suspend)
          if decision == :denied
            @lock.synchronize { wait_until { @outstanding.zero? } }
            decision = decide.call(true)
          end
          decision
        ensure
          @lock.synchronize do
            @outstanding += 1 if decision == :granted
            @turn = false
            @changed.broadcast
          end
        end
      end

      def wait_until
        loop do
          check!
          return if yield

          Thread.handle_interrupt(Object => :immediate) { @changed.wait(@lock) }
        end
      end
    end
    private_constant :CheckpointGate
  end
end
