# frozen_string_literal: true

module Stablemates
  module Workhorse
    # Tells a handler that its attempt should stop. The worker cancels it; a handler observes it
    # through +cancelled?+, +check!+, or +wait+. +reason+ is one of :requested, :deadline_exceeded,
    # :execution_timeout, :lease_lost, :suspended, and :shutdown.
    class CancellationToken
      def initialize
        @reason = Concurrent::AtomicReference.new
        @event = Concurrent::Event.new
        @observers = Concurrent::Array.new
      end

      def cancelled? = @event.set?

      # The reason the token was cancelled, or nil until then.
      def reason = @reason.get

      # Raises CancelledError once the token is cancelled.
      def check!
        reason = @reason.get
        raise CancelledError.new(reason) unless reason.nil?
      end

      # Blocks until the token is cancelled or +timeout+ seconds pass. Returns true once cancelled.
      def wait(timeout = nil)
        @event.wait(timeout)
        cancelled?
      end

      # Cancels the token with +reason+. Only the first reason sticks; returns whether it did.
      def cancel(reason) # :nodoc:
        return false unless @reason.compare_and_set(nil, reason)

        @event.set
        @observers.each { |observer| observer.call(reason) }
        true
      end

      # Calls +observer+ with the reason once the token is cancelled, or at once if it already is.
      # A cancel that races the call may run it twice, so +observer+ must be idempotent.
      def observe(&observer) # :nodoc:
        @observers << observer
        reason = @reason.get
        observer.call(reason) unless reason.nil?
      end
    end

    # Decides one attempt's outcome. The first submission wins, whether it comes from the handler,
    # the heartbeat, or the worker. Internal to the SDK.
    class Arbiter # :nodoc:
      def initialize
        @outcome = Concurrent::AtomicReference.new
        @released = Concurrent::AtomicReference.new
      end

      def outcome = @outcome.get

      # The outcome the attempt reports: the suspension a durable write released the task for, when
      # one did, because the heartbeat reports that release as a lost lease.
      def reported_outcome = @released.get || @outcome.get

      def submit(outcome) = @outcome.compare_and_set(nil, outcome)

      # Replaces a cancellation that PostgreSQL refused to acknowledge with a lost lease. A
      # heartbeat round can submit the cancellation request first, but the worker settled nothing.
      def refuse_cancellation = @outcome.compare_and_set(:cancelled, :lease_expired)

      # Records that a fenced durable write released the task for the suspension +outcome+. The
      # attempt then suspends whichever outcome won, because the heartbeat reports that release as a
      # lost lease.
      def release!(outcome) = @released.compare_and_set(nil, outcome)

      def released? = !@released.get.nil?

      def suspended? = released? || %i[suspended_for_wait suspended_for_child].include?(@outcome.get)
    end

    # The task group operations of one handler activation (ADR 0095). HandlerContext#task_group
    # returns it.
    class TaskGroupContext
      def initialize(get:, add:) # :nodoc:
        @get = get
        @add = add
      end

      # The TaskGroupLink of the group this task is a member of, or whose callback this task is, with
      # its counts. Returns nil for a task with no group. The activation reads it one time and keeps
      # it.
      def get = @get.call

      # Adds +requests+, an Array of at most 1,000 EnqueueRequest, to the group of this member task,
      # under the current fenced lease, and returns their EnqueueResult. A running member task can
      # add tasks after the seal, until its group is canceled.
      def add(requests) = @add.call(requests)
    end

    # What a handler receives beside its payload: the task, its cancellation token, and the durable
    # primitives. Every durable write carries the attempt's fence token, so a write from an attempt
    # that lost its lease raises LeaseLostError. Concurrent calls that share one name share one
    # request.
    class HandlerContext
      # Unwinds a handler that a durable wait or a child join suspended. It descends from Exception so
      # that a bare +rescue+ does not catch it. Handlers never construct it.
      class Suspension < Exception # :nodoc: # rubocop:disable Lint/InheritException
        def initialize = super("task handler suspended")
      end

      MAX_WAIT_MS = 31_536_000_000
      MAX_EXTERNAL_TIMEOUT_MS = 604_800_000
      MAX_EXTERNAL_VALUE_BYTES = 65_536
      MAX_CHILDREN = 100
      # The default of +checkpoint+'s +input+, so that nil stays the JSON input null.
      NO_INPUT = Object.new.freeze # :nodoc:
      CHILD_OUTCOMES = {"succeeded" => :succeeded, "failed" => :failed, "canceled" => :canceled}.freeze
      private_constant :MAX_WAIT_MS, :MAX_EXTERNAL_TIMEOUT_MS, :MAX_EXTERNAL_VALUE_BYTES, :MAX_CHILDREN,
        :CHILD_OUTCOMES

      # The ClaimedTask this attempt runs.
      attr_reader :task
      # The TaskGroupContext of this task.
      attr_reader :task_group
      # The attempt's CancellationToken.
      attr_reader :cancellation

      def initialize(executor:, queue:, task:, worker_id:, cancellation:, arbiter:, logger: nil, fast_tier: false, batch: false, ownership: nil) # :nodoc:
        @executor = executor
        @fast_tier = fast_tier
        @batch = batch
        @ownership = ownership
        @queue = queue
        @task = task
        @worker_id = worker_id
        @cancellation = cancellation
        @arbiter = arbiter
        @logger = logger
        @lock = Monitor.new
        @loaded = {}
        @calls_lock = Mutex.new
        @calls = Hash.new { |calls, kind| calls[kind] = {} }
        @checkpoint_cache = {}
        @compensation_inputs = {}
        @checkpoint_fence_stale = Concurrent::AtomicBoolean.new(false)
        @gate = CheckpointGate.new(cancellation) { checkpoint_live! }
        @task_group = TaskGroupContext.new(
          get: -> { load(:task_group) { @queue.find_task_group(@task.id) } },
          add: lambda do |requests|
            live!(:task_group_add)
            @queue.add_to_task_group_as_member(@task, @worker_id, requests)
          end
        )
      end

      # The TaskCheckpoint named +name+ this task saved, or nil when it saved none.
      def get_checkpoint(name)
        cached = @calls_lock.synchronize { @checkpoint_cache[name] }
        return cached if cached

        load(:checkpoints) do
          rows = @executor.rows(SqlCatalogue::LIST_CHECKPOINTS, [@task.id])
          records = rows.to_h do |row|
            [row.fetch("checkpoint_name"), checkpoint_record(row, row.fetch("checkpoint_name"))]
          end
          @calls_lock.synchronize { @checkpoint_cache.merge!(records) { |_key, saved, _loaded| saved } }
        end
        @calls_lock.synchronize { @checkpoint_cache[name] }
      end

      def finish_checkpoints = @gate.finish # :nodoc:

      # Returns the value a checkpoint named +name+ saved, running the block to produce and save it
      # only when no such checkpoint exists.
      #
      # With +input+, a JSON value, the checkpoint also stores the fingerprint of the input, as
      # Workhorse.checkpoint_input_fingerprint computes it. If the stored checkpoint or an overlapping
      # call with the same name has the fingerprint of a different input, the call raises
      # CheckpointInputConflictError and the block does not run. If either side has no input, the
      # call compares nothing.
      def checkpoint(name, input: NO_INPUT, permit: nil, &block)
        unless permit.nil?
          name = checked_checkpoint_name(name)
          permit = checked_permit(permit)
          raise ArgumentError, "batch handlers cannot use checkpoint permits" if @batch
        end
        durable_name(name, "checkpoint")
        durable!("checkpoints") if permit.nil?
        raise ArgumentError, "checkpoint needs a block" if block.nil?

        fingerprint = input.equal?(NO_INPUT) ? nil : Workhorse.checkpoint_input_fingerprint(input)
        registered = @calls_lock.synchronize { @compensation_inputs[name] }
        raise CheckpointInputConflictError.new(name, registered, fingerprint) if registered && registered != fingerprint

        @gate.check! if permit
        overlap = ->(running) { check_input(name, running, fingerprint) }
        once(:checkpoint, name, fingerprint, overlap: overlap, permitted: !permit.nil?) do
          if permit
            durable!("checkpoints")
            decide = ->(suspend) { decide_permit(name, fingerprint, permit, suspend) }
            next @gate.run(decide) { save_checkpoint(name, fingerprint, block.call, permitted: true) }
          end

          existing = get_checkpoint(name)
          unless existing.nil?
            check_input(name, existing.input_fingerprint, fingerprint)
            next existing.value
          end

          check_checkpoint_fence!
          save_checkpoint(name, fingerprint, block.call)
        end
      end

      # Register a CompensationRequest before the external operation. Use the same business key
      # on each try and a separate idempotency key for the reversal. The tick enqueues cleanup
      # tasks in reverse registration order but does not control their execution order.
      def register_compensation(name, input:, cleanup:)
        name = checked_checkpoint_name(name)
        durable_name(name, "checkpoint")
        durable!("task compensation")
        fingerprint = Workhorse.checkpoint_input_fingerprint(input)
        request = compensation_request(cleanup)
        live!(:register_compensation)
        row = write(SqlCatalogue::REGISTER_TASK_COMPENSATION_V1, name, fingerprint, request)
        status = expect(:register_compensation, row, %w[registered existing], name)
        @calls_lock.synchronize { @compensation_inputs[name] = fingerprint }
        CompensationRegistration.new(status.to_sym, Integer(row.fetch("position")))
      end

      # Run the block at most +max_starts+ times across all claims of this task. A failed
      # operation can suspend the task for +delay_ms+ milliseconds. A saved value replays
      # without a start. A crash can consume a start, so make the operation safe to repeat.
      def retry_checkpoint(name, input:, max_starts:, delay_ms:, &operation)
        name = checked_checkpoint_name(name)
        durable_name(name, "checkpoint")
        raise ArgumentError, "batch handlers cannot retry checkpoints" if @batch
        raise ArgumentError, "retry_checkpoint needs a block" unless operation
        raise ArgumentError, "max_starts must be an integer from 1 to 100" unless
          max_starts.is_a?(Integer) && max_starts.between?(1, 100)
        raise ArgumentError, "delay_ms must be an integer from 1 to #{MAX_WAIT_MS}" unless
          delay_ms.is_a?(Integer) && delay_ms.between?(1, MAX_WAIT_MS)

        durable!("checkpoint retries")
        fingerprint = Workhorse.checkpoint_input_fingerprint(input)
        request = [name, fingerprint, max_starts, delay_ms]
        @gate.check!
        once(:retry_checkpoint, name, scope: :checkpoint) do
          row = write(SqlCatalogue::CHECKPOINT_RETRY_V1, *request, "start")
          case row.fetch("status")
          when "existing" then next Values.parse_json(row.fetch("checkpoint_value"))
          when "input_conflict" then raise CheckpointInputConflictError.new(name, nil, fingerprint)
          when "policy_conflict" then raise ConflictError.new(:retry_checkpoint, name)
          end
          expect(:retry_checkpoint, row, %w[execute], name)
          @gate.check!
          value = begin
            operation.call
          rescue => error
            cause = error
            16.times do
              break unless cause
              raise if cause.is_a?(Error)

              cause = cause.cause
            end
            @gate.check!
            failure = write(SqlCatalogue::CHECKPOINT_RETRY_V1, *request, "fail")
            raise if failure.fetch("status") == "exhausted"

            expect(:retry_checkpoint, failure, %w[scheduled], name)
            suspend(:suspended_for_wait)
          end
          @gate.check!
          save_checkpoint(name, fingerprint, value)
        end
      end

      # Suspends the attempt for +seconds+ under the durable timer +name+. Returns at once when the
      # timer has already elapsed in an earlier attempt.
      def sleep(name, seconds)
        durable_name(name, "wait")
        durable!("durable waits")
        schedule_wait(name, Values.milliseconds(seconds, "wait duration", 1..MAX_WAIT_MS), nil)
      end

      # Suspends the attempt until +time+ under the durable timer +name+.
      def sleep_until(name, time)
        durable_name(name, "wait")
        durable!("durable waits")
        raise ArgumentError, "wait time must be a Time" unless time.is_a?(Time)
        raise ArgumentError, "wait time must be no more than 365 days in the future" if
          (time - Time.now) * 1000 > MAX_WAIT_MS

        # The protocol text cuts the time to milliseconds with %L, so a target of .1239996 s sends
        # .123, also before 1970. schedule_wait_v2 compares at milliseconds.
        schedule_wait(name, nil, Values.timestamp(time, "wait time"))
      end

      # Returns the payload of the signal +name+, suspending the attempt until one arrives.
      # +timeout+ is a count of seconds.
      def wait_for_signal(name, timeout: nil)
        external_name(name, "signal")
        durable!("signal waits")
        timeout_ms = external_timeout(timeout, "signal")
        once(:wait_for_signal, name) do
          live!(:wait_for_signal)
          row = write(SqlCatalogue::WAIT_FOR_SIGNAL_V1, name, timeout_ms)
          signal_result(:wait_for_signal, name, row)
        end
      end

      def receive_signal(name, receive_id, timeout: nil)
        external_name(name, "signal")
        external_name(receive_id, "signal receive ID")
        durable!("signal waits")
        timeout_ms = external_timeout(timeout, "signal")
        once(:receive_signal, receive_id, name) do
          live!(:receive_signal)
          row = write(SqlCatalogue::RECEIVE_SIGNAL_V1, name, receive_id, timeout_ms)
          raise ConflictError.new(:receive_signal, receive_id) if row.fetch("status") == "conflict"

          signal_result(:receive_signal, name, row)
        end
      end

      # Publish the same initial state on each claim. This keeps the latest committed revision.
      def publish_task_state(initial)
        durable!("task updates")
        live!(:publish_task_state)
        row = write(SqlCatalogue::PUBLISH_TASK_STATE_V1, Values.json(initial, "initial state"))
        expect(:publish_task_state, row, %w[published], @task.id).to_sym
      end

      # Read the current state and revision without caching them between decisions.
      def get_task_state
        durable!("task updates")
        live!(:get_task_state)
        @queue.get_task_state(@task.id)
      end

      # Suspends until a request arrives. Reuse the same receive ID on replay. Do not apply
      # the update again if the TaskUpdateDelivery is already :applied or :rejected.
      def receive_update(receive_id)
        external_name(receive_id, "update receive ID")
        durable!("task updates")
        once(:receive_update, receive_id) do
          live!(:receive_update)
          row = write(SqlCatalogue::RECEIVE_TASK_UPDATE_V1, receive_id)
          suspend(:suspended_for_wait) if row.fetch("status") == "waiting"

          status = expect(:receive_update, row, %w[delivered applied rejected], receive_id)
          TaskUpdateDelivery.new(status.to_sym, row.fetch("request_id"), row.fetch("requested_by"),
            Values.parse_json(row.fetch("input")))
        end
      end

      # Commit the decision and result together at the given revision. With :applied, supply
      # the new state, including nil for JSON null. With :rejected, omit the state.
      def acknowledge_update(receive_id, request_id:, revision:, decision:, result:, state: NO_INPUT)
        external_name(receive_id, "update receive ID")
        request_id = Values.task_id(request_id, "update request ID")
        raise ArgumentError, "revision must be a non-negative integer" unless revision.is_a?(Integer) && revision >= 0
        case decision
        when :applied
          raise ArgumentError, "an applied update requires state" if state.equal?(NO_INPUT)

          document = Values.json(state, "update state")
        when :rejected
          raise ArgumentError, "a rejected update cannot change state" unless state.equal?(NO_INPUT)
        else raise ArgumentError, "decision must be :applied or :rejected"
        end

        durable!("task updates")
        live!(:acknowledge_update)
        row = write(SqlCatalogue::ACKNOWLEDGE_TASK_UPDATE_V1, receive_id, request_id, revision,
          decision.to_s, document, Values.json(result, "update result"))
        expect(:acknowledge_update, row, [decision.to_s], receive_id).to_sym
      end

      # Returns the decision a person recorded for the wait +name+, suspending the attempt until one
      # arrives. +context+ is JSON shown to that person; +timeout+ is a count of seconds.
      def wait_for_human(name, context, timeout: nil)
        external_name(name, "human wait")
        timeout_ms = external_timeout(timeout, "human wait")
        Values.check_json(context, "human wait context")
        encoded = canonical_json(context)
        # PostgreSQL bounds the context with octet_length(context::jsonb::text), which can be
        # longer than the compact JSON, so the worker measures the same text. The check runs before
        # the tier lookup, which can read PostgreSQL.
        raise ArgumentError, "human wait context must be at most #{MAX_EXTERNAL_VALUE_BYTES} bytes of JSON" if
          Values.jsonb_text_bytes(encoded) > MAX_EXTERNAL_VALUE_BYTES
        durable!("human waits")

        once(:wait_for_human, name, encoded) do
          live!(:wait_for_human)
          row = write(SqlCatalogue::WAIT_FOR_HUMAN_V1, name, encoded, timeout_ms)
          case row.fetch("status")
          when "stale" then raise LeaseLostError.new(@task.id, :wait_for_human)
          when "already_waiting" then raise AlreadyWaitingError.new(:wait_for_human, name)
          when "limit_exceeded" then raise LimitExceededError.new(:wait_for_human, name)
          when "conflict" then raise ConflictError.new(:wait_for_human, name)
          when "waiting" then suspend(:suspended_for_wait)
          when "completed" then Values.parse_json(row["result"])
          else raise UnexpectedStatusError.new(:wait_for_human, row.fetch("status"))
          end
        end
      end

      # Returns the result of the child task +name+, creating it and suspending the attempt until it
      # succeeds. +enqueue_options+ are the keywords Queue#enqueue takes, less the coalescing and
      # dependency options. Set +cancel_with_parent+ to request cancellation of this child when
      # the parent is explicitly canceled.
      def run_child(name, task_type, payload, cancel_with_parent: false, **enqueue_options)
        enqueue_options[:cancel_with_parent] = cancel_with_parent
        run_single_child(nil, name, task_type, payload, enqueue_options)
      end

      def run_child_in(join_name, name, task_type, payload, cancel_with_parent: false, **enqueue_options)
        enqueue_options[:cancel_with_parent] = cancel_with_parent
        run_single_child(checked_join_name(join_name), name, task_type, payload, enqueue_options)
      end

      # Creates the ChildTaskRequest +children+ together and returns each one's ChildOutcome by
      # name once all of them settle.
      def run_children(children) = run_child_set(children, "settled")

      # Creates the ChildTaskRequest +children+ together and returns each one's result by name once
      # all of them succeed.
      def run_children_all(children) = run_child_set(children, "all_success")

      def run_children_in(join_name, children)
        run_child_set(children, "settled", checked_join_name(join_name))
      end

      def run_children_all_in(join_name, children)
        run_child_set(children, "all_success", checked_join_name(join_name))
      end

      # The progress this task reported last, as TaskProgress, or nil.
      def get_progress
        load(:progress) do
          rows = @executor.rows(SqlCatalogue::LIST_PROGRESS, [@task.id])
          raise Error, "PostgreSQL returned an invalid progress result" if rows.length > 1

          rows.empty? ? nil : progress_record(rows.first)
        end
      end

      # Persists +progress+, a JSON value, and returns the stored TaskProgress. When writes overlap,
      # +get_progress+ keeps the highest revision PostgreSQL acknowledged, whatever order they return in.
      def set_progress(progress)
        durable!("progress")
        encoded = Values.json(progress, "progress")
        live!(:set_progress)
        row = write(SqlCatalogue::UPDATE_PROGRESS_V1, encoded)
        status = row.fetch("status")
        case status
        when "stale" then raise LeaseLostError.new(@task.id, :set_progress)
        when "rate_limited" then raise ProgressRateLimitedError.new(Values.parse_integer(row["retry_after_ms"]) / 1000.0)
        when "updated", "unchanged" then nil
        else raise UnexpectedStatusError.new(:set_progress, status)
        end
        saved = progress_record(row)
        @lock.synchronize do
          state, cached = @loaded[:progress]
          @loaded[:progress] = [:ok, saved] unless state == :ok && cached && cached.revision > saved.revision
        end
        log(:debug, "workhorse.task.progress_updated", "Task progress persisted", "workhorse.progress.status" => status)
        saved
      end

      def continue_as_new(payload)
        durable!("continuation")
        encoded = Values.json(payload, "payload")
        live!(:continue_as_new)
        @gate.continuation do
          status = write(SqlCatalogue::CONTINUE_AS_NEW_V1, encoded).fetch("status")
          case status
          when "limit_exceeded" then raise LimitExceededError.new(:continue_as_new, "continuation")
          when "continued", "replayed" then suspend(:completed)
          when "stale" then raise LeaseLostError.new(@task.id, :continue_as_new)
          else raise Error, "Cannot continue task: #{status}"
          end
        end
      end

      def cooldown(budget_name, delay)
        durable!("cooldown")
        name = checked_budget_name(budget_name)
        delay_ms = Values.milliseconds(delay, "cooldown delay", 1..86_400_000, exact: true)
        live!(:cooldown)
        row = write(SqlCatalogue::COOLDOWN_V1, name, delay_ms)
        status = row.fetch("status")
        case status
        when "stale" then raise LeaseLostError.new(@task.id, :cooldown)
        when "not_configured" then return nil if row.fetch("cooldown_until").nil?
        when "applied" then return Values.parse_time(row.fetch("cooldown_until")) if row["cooldown_until"]
        else raise UnexpectedStatusError.new(:cooldown, status)
        end
        raise Error, "PostgreSQL returned an invalid cooldown result"
      end

      private

      def compensation_request(cleanup)
        raise ArgumentError, "cleanup must be a CompensationRequest" unless cleanup.is_a?(CompensationRequest)

        {"queue name" => cleanup.queue, "task type" => cleanup.task_type}.each do |label, value|
          raise ArgumentError, "#{label} must be a non-empty String" unless value.is_a?(String) && !value.empty?

          NameSizeLimitError.check(label, value)
        end
        request = {"queue" => cleanup.queue, "type" => cleanup.task_type, "payload" => cleanup.payload}
        request["handlerVersion"] = Values.handler_version(cleanup.handler_version) unless cleanup.handler_version.nil?
        Values.json(request, "cleanup")
      end

      def check_checkpoint_fence!
        live!(:checkpoint)
        raise LeaseLostError.new(@task.id, :checkpoint) if @checkpoint_fence_stale.true?
      end

      def checkpoint_live!
        raise Suspension.new if @arbiter.suspended?

        check_checkpoint_fence!
        expired = if @ownership
          !@ownership.lease_remaining.positive?
        else
          @task.lease_expires_at && @task.lease_expires_at <= Time.now
        end
        raise LeaseLostError.new(@task.id, :checkpoint) if expired || @arbiter.outcome
      end

      def checked_checkpoint_name(value)
        name = value.encode(Encoding::UTF_8) if value.is_a?(String)
        return name.freeze if name&.valid_encoding? && !name.include?("\0")

        raise ArgumentError, "checkpoint name must be valid UTF-8 without NUL"
      rescue EncodingError
        raise ArgumentError, "checkpoint name must be valid UTF-8 without NUL"
      end

      def checked_permit(permit)
        raise ArgumentError, "permit must be a CheckpointPermit" unless permit.is_a?(CheckpointPermit)
        unless permit.cost.is_a?(Integer) && permit.cost.between?(1, 1_000_000)
          raise ArgumentError, "checkpoint permit cost must be an integer from 1 through 1000000"
        end

        CheckpointPermit.new(budget: checked_budget_name(permit.budget).freeze, cost: permit.cost)
      end

      def decide_permit(name, fingerprint, permit, suspend)
        status, record = request_permit(name, fingerprint, permit, suspend)
        return :denied if status == "denied"

        @checkpoint_fence_stale.make_true if status == "stale"
        processed(status == "scheduled" && :suspended_for_wait) do
          log(:debug, "workhorse.task.checkpoint_permit", "Checkpoint permit decided",
            "workhorse.checkpoint.name" => name, "workhorse.budget.name" => permit.budget,
            "workhorse.checkpoint.permit.cost" => permit.cost, "workhorse.operation.status" => status)
        end
        case status
        when "granted" then :granted
        when "existing"
          @gate.check!
          @calls_lock.synchronize { @checkpoint_cache[name] = record }
        when "input_conflict" then raise CheckpointInputConflictError.new(name, record.input_fingerprint, fingerprint)
        when "own_budget" then raise CheckpointPermitConflictError.new(name, permit.budget, permit.cost)
        when "missing_budget", "no_rate", "over_burst"
          raise CheckpointPermitConfigurationError.new(name, permit.budget, permit.cost, status.to_sym)
        when "stale" then @gate.stop(LeaseLostError.new(@task.id, :checkpoint))
        end
      end

      def request_permit(name, fingerprint, permit, suspend)
        params = lambda do
          @gate.check!
          [@task.id, @worker_id, @task.fence_token, name, fingerprint, permit.budget, permit.cost, suspend]
        end
        rows = @executor.fenced_rows(SqlCatalogue::CHECKPOINT_PERMIT_V1, params)
        raise Error, "PostgreSQL did not return one checkpoint permit decision" unless rows.size == 1

        row = rows.first
        status = row.fetch("status")
        case status
        when "existing", "input_conflict"
          [status, permit_record(row, name, fingerprint)]
        when "stale", "own_budget", "missing_budget", "no_rate", "over_burst", "granted", "denied", "scheduled"
          fields = row.fetch_values("checkpoint_value", "attempt", "fence_token", "worker_id", "created_at", "input_fingerprint")
          invalid_status = suspend ? "denied" : "scheduled"
          unless fields.all?(&:nil?) && status != invalid_status
            raise Error, "PostgreSQL returned an invalid checkpoint permit decision"
          end
          [status, nil]
        else raise UnexpectedStatusError.new(:checkpoint, status)
        end
      rescue CancelledError
        raise
      rescue => error
        @gate.stop(error)
      end

      def permit_record(row, name, fingerprint)
        record = checkpoint_record(row, name)
        stored = row.fetch("input_fingerprint")
        conflict = !stored.nil? && !fingerprint.nil? && stored != fingerprint
        valid_digest = stored.nil? || /\A[0-9a-f]{64}\z/.match?(stored)
        unless row["checkpoint_value"] && record.attempt&.positive? && record.fence_token&.positive? &&
            record.worker_id.is_a?(String) && record.created_at.is_a?(Time) && valid_digest &&
            conflict == (row["status"] == "input_conflict")
          raise Error, "PostgreSQL returned an invalid stored checkpoint"
        end
        record
      end

      def save_checkpoint(name, fingerprint, value, permitted: false)
        row = write(SqlCatalogue::SAVE_CHECKPOINT_V3, name, Values.json(value, "checkpoint value"), fingerprint)
        if permitted && row["status"] == "stale"
          @checkpoint_fence_stale.make_true
          @gate.stop(LeaseLostError.new(@task.id, :checkpoint))
        end
        check_input(name, row["input_fingerprint"], fingerprint) if row.fetch("status") == "input_conflict"
        if row.fetch("status") == "value_too_large"
          raise CheckpointValueSizeLimitError.new(name, Integer(row.fetch("value_bytes")), Integer(row.fetch("max_bytes")))
        end
        status = expect(:checkpoint, row, %w[saved existing], name)
        log(:debug, "workhorse.task.checkpoint_saved", "Task checkpoint persisted",
          "workhorse.checkpoint.name" => name, "workhorse.checkpoint.status" => status)
        saved = checkpoint_record(row, name)
        @calls_lock.synchronize { @checkpoint_cache[name] = saved }
        saved.value
      end

      def checked_budget_name(value)
        name = value.encode(Encoding::UTF_8) if value.is_a?(String)
        return name if name&.valid_encoding? && name.bytesize.between?(1, 256) && !name.include?("\0")

        raise ArgumentError, "budget name must contain 1 through 256 UTF-8 bytes without NUL"
      rescue EncodingError
        raise ArgumentError, "budget name must be valid UTF-8"
      end

      # Relative sleeps under one name share the first write, whatever their durations. An absolute
      # sleep shares only with the same wake time.
      def schedule_wait(name, duration_ms, wake_at)
        once(:sleep, name, wake_at.nil? ? :relative : "absolute:#{wake_at}") do
          live!(:sleep)
          row = write(SqlCatalogue::SCHEDULE_WAIT_V2, name, duration_ms, wake_at)
          status = row.fetch("status")
          case status
          when "stale" then raise LeaseLostError.new(@task.id, :sleep)
          when "conflict" then raise ConflictError.new(:sleep, name)
          when "limit_exceeded" then raise LimitExceededError.new(:sleep, name)
          when "scheduled", "elapsed" then nil
          else raise UnexpectedStatusError.new(:sleep, status)
          end
          processed(status == "scheduled" && :suspended_for_wait) do
            log(:info, "workhorse.task.wait_processed", "Durable task wait processed",
              "workhorse.wait.name" => name, "workhorse.wait.status" => status)
            wait = wait_record(row, name)
            @lock.synchronize { waits[name] = wait if @loaded.key?(:waits) }
          end
          nil
        end
      end

      def run_single_child(join_name, name, task_type, payload, enqueue_options)
        child_name(name)
        input = @queue.check_child_request(@task, task_type, payload, enqueue_options, join_name: join_name)
        build = lambda do |versions = {}|
          canonical_json(@queue.serialize_child_request(@task, task_type, payload, enqueue_options, {},
            join_name: join_name, **stored_child(versions, name)))
        end
        child_once(join_name, name, :single, input, build) do |encoded|
          live!(:run_child)
          row = replayed(join_name, encoded, build) do |request|
            if join_name
              write(SqlCatalogue::CREATE_CHILD_V3, name, request, join_name)
            else
              write(SqlCatalogue::CREATE_CHILD_V2, name, request)
            end
          end
          status = row.fetch("status")
          case status
          when "stale" then raise LeaseLostError.new(@task.id, :run_child)
          when "conflict" then raise ConflictError.new(:run_child, name, stored_name: row["stored_child_name"])
          when "limit_exceeded" then raise LimitExceededError.new(:run_child, name)
          when "result_too_large" then raise child_result_limit_error(row)
          when "created", "completed"
            processed(status == "created" && :suspended_for_child) do
              log(:info, "workhorse.task.child_processed", "Child task processed",
                "workhorse.child.name" => name, "workhorse.child.status" => status)
            end
            Values.parse_json(row["result"])
          else raise UnexpectedStatusError.new(:run_child, status)
          end
        end
      end

      def run_child_set(children, mode, join_name = nil)
        raise ArgumentError, "children must be an Array of ChildTaskRequest" unless
          children.is_a?(Array) && children.all?(ChildTaskRequest)
        raise ArgumentError, "a named join must contain at least one child" if join_name && children.empty?
        raise LimitExceededError.new(:run_children, "child set") if children.length > MAX_CHILDREN

        children.each { |child| child_name(child.name) }
        raise ArgumentError, "child names must be unique" unless children.map(&:name).uniq.length == children.length

        # Every child is checked before the deferred tier read and the first contract read.
        inputs = children.map do |child|
          [child.name, @queue.check_child_request(@task, child.task_type, child.payload, child.options, join_name: join_name)]
        end

        build = lambda do |versions = {}|
          contracts = {}
          canonical_json(children.map do |child|
            {"name" => child.name,
             "request" => @queue.serialize_child_request(@task, child.task_type, child.payload, child.options,
               contracts, join_name: join_name, **stored_child(versions, child.name))}
          end)
        end
        child_once(join_name, nil, mode, inputs, build) do |encoded|
          live!(:run_children)
          row = replayed(join_name, encoded, build) do |request|
            if join_name
              write(SqlCatalogue::CREATE_CHILDREN_V3, request, mode, join_name)
            else
              write(SqlCatalogue::CREATE_CHILDREN_V2, request, mode)
            end
          end
          status = row.fetch("status")
          case status
          when "stale" then raise LeaseLostError.new(@task.id, :run_children)
          when "conflict" then raise ConflictError.new(:run_children, "child set")
          when "limit_exceeded" then raise LimitExceededError.new(:run_children, "child set")
          when "result_too_large" then raise child_result_limit_error(row)
          when "created", "completed"
            processed(status == "created" && :suspended_for_child) do
              log(:info, "workhorse.task.child_processed", "Child set processed",
                "workhorse.child.count" => children.length, "workhorse.child.status" => status)
            end
            joined(Values.parse_json(row["children"]) || [], mode)
          else raise UnexpectedStatusError.new(:run_children, status)
          end
        end
      end

      def child_once(join_name, name, mode, inputs, build)
        kind = name ? :run_child : :run_children
        if join_name
          identity = canonical_json([join_name, name, mode, inputs])
          once(kind, :named, identity, name || "child set", scope: :named_join) do
            durable!("child tasks")
            yield(initial(join_name, build))
          end
        else
          durable!("child tasks")
          encoded = initial(nil, build)
          once(kind, name || :set, [mode, encoded], name || "child set") { yield(encoded) }
        end
      end

      def child_result_limit_error(row)
        ChildResultLimitExceededError.new(Values.parse_integer(row["result_bytes"]).to_i,
          Values.parse_integer(row["result_limit_bytes"]).to_i)
      end

      # Builds the child request under the current contracts. A replayed request that the current
      # contracts reject builds again with each existing child at the version it was created under;
      # PostgreSQL still rejects a request that differs from the accepted one.
      def initial(join_name, build)
        build.call
      rescue ContractValidationError => e
        versions = accepted_contract_versions(join_name)
        raise if versions.empty?

        begin
          build.call(versions)
        rescue ContractValidationError
          raise e
        end
      end

      # PostgreSQL compares a replayed child request with the one it accepted, contract stamp
      # included. After a contract change, a +conflict+ retries once with each existing child
      # stamped with the contract version it was created under. +build+ renders the request from a
      # map of child name to version and queue.
      def replayed(join_name, encoded, build)
        row = yield(encoded)
        return row unless row.fetch("status") == "conflict"

        versions = accepted_contract_versions(join_name)
        return row if versions.empty?

        accepted = begin
          build.call(versions)
        rescue ContractValidationError
          return row
        end
        (accepted == encoded) ? row : yield(accepted)
      end

      # The contract version and the queue of each child this task created, by child name.
      def accepted_contract_versions(join_name)
        edges = if join_name
          @executor.rows(SqlCatalogue::TASK_CHILD_IN, [@task.id, join_name])
        else
          @executor.rows(SqlCatalogue::TASK_CHILD, [@task.id, MAX_CHILDREN + 1])
        end
        edges.select { |edge| edge.fetch("parent_task_id") == @task.id }.to_h do |edge|
          task = @executor.rows(SqlCatalogue::GET_TASK, [edge.fetch("child_task_id")]).first
          [edge.fetch("child_name"), [task&.fetch("contract_version"), task&.fetch("queue_name")]]
        end
      end

      # The serialize_child_request keywords for the child +name+. A stored child pins its contract
      # version, and a request with no queue keeps its queue, so a child created before the queue of
      # the parent became the default does not conflict.
      def stored_child(versions, name)
        version, queue = versions.fetch(name) { return {version: :current} }
        {version: version, stored_queue: queue}
      end

      def joined(children, mode)
        children.to_h do |child|
          next [child.fetch("name"), child["result"]] if mode == "all_success"

          outcome = child.fetch("outcome")
          status = CHILD_OUTCOMES.fetch(outcome.fetch("status")) do |text|
            raise UnexpectedStatusError.new(:run_children, text)
          end
          [child.fetch("name"), ChildOutcome.new(status: status, result: outcome["result"], error: outcome["error"])]
        end
      end

      # Runs the block once per +kind+ and +name+ at a time. A concurrent caller with the same
      # +request+ receives the running call's result or error; a different request conflicts.
      # +overlap+, when given, receives the running call's request and raises in place of that
      # comparison.
      def once(kind, name, request = nil, conflict_name = name, overlap: nil, permitted: false, scope: kind)
        future = nil
        running = @calls_lock.synchronize do
          current = @calls[scope][name]
          if current.nil?
            future = Concurrent::Promises.resolvable_future
            @calls[scope][name] = [kind, request, permitted, future]
            nil
          else
            owner_kind, owner_request = current
            if kind == :retry_checkpoint || owner_kind == :retry_checkpoint
              raise OperationRefusedError.new(kind, name, :in_flight)
            end
            if overlap
              overlap.call(owner_request)
            elsif owner_request != request
              raise LimitExceededError.new(:run_children, "child set") if kind == :run_children && name == :set

              raise ConflictError.new(kind, conflict_name)
            end

            current
          end
        end
        if running
          _, _, owner_permitted, pending = running
          return @gate.join(pending) if permitted || owner_permitted

          return pending.value!
        end

        begin
          result = yield
          future.fulfill(result)
          result
        rescue Exception => e # rubocop:disable Lint/RescueException
          future.reject(e)
          raise
        ensure
          future.reject(CancelledError.new(:requested)) unless future.resolved?
          @calls_lock.synchronize { @calls[scope].delete(name) if @calls[scope][name]&.last.equal?(future) }
          @gate.notify if kind == :checkpoint
        end
      end

      # Runs the bookkeeping after a durable write. When +outcome+ names a suspension, the write
      # released the task: the release is recorded first, and the call unwinds even when the block
      # raises, so neither the heartbeat nor a failing logger lets the handler continue.
      def processed(outcome)
        @arbiter.release!(outcome) if outcome
        yield
      ensure
        suspend(outcome) if outcome
      end

      # Raises a fresh Suspension after a write released the task, even when another outcome already
      # won. Only a winning suspension cancels the token.
      def suspend(outcome)
        @arbiter.release!(outcome)
        @cancellation.cancel(:suspended) if @arbiter.submit(outcome)
        @gate.notify
        raise Suspension.new
      end

      # Refuses a durable write once the attempt is cancelled. An attempt that lost its lease raises
      # LeaseLostError, as its fenced write would.
      # A fast-tier task has no durable execution state (ADR 0077), so each call that would write it
      # raises before any round trip. Only a step name is validated first.
      # A worker that does not know the tier at claim time passes a callable, which the first
      # durable call runs and caches. A failed read raises before any durable write.
      def durable!(feature)
        raise FastTierUnsupportedError.new(@task.queue, feature, nil) if fast_tier?
      end

      def fast_tier?
        return @fast_tier unless @fast_tier.respond_to?(:call)

        @lock.synchronize do
          @fast_tier = @fast_tier.call if @fast_tier.respond_to?(:call)
          @fast_tier
        end
      end

      def live!(operation)
        raise LeaseLostError.new(@task.id, operation) if @cancellation.reason == :lease_lost

        @cancellation.check!
      end

      def write(sql, *arguments)
        rows = @executor.fenced_rows(sql, [@task.id, @worker_id, @task.fence_token, *arguments])
        raise Error, "PostgreSQL lifecycle transition did not return exactly one row" unless rows.one?

        rows.first
      end

      def expect(operation, row, known, name)
        status = row.fetch("status")
        case status
        when "stale" then raise LeaseLostError.new(@task.id, operation)
        when "conflict" then raise ConflictError.new(operation, name)
        when *known then status
        when "limit_exceeded" then raise LimitExceededError.new(operation, name)
        when "already_waiting" then raise AlreadyWaitingError.new(operation, name)
        when "invalid", "unsupported", "unavailable", "full", "out_of_order", "not_delivered", "in_flight", "not_started", "exhausted"
          raise OperationRefusedError.new(operation, name, status.to_sym)
        else raise UnexpectedStatusError.new(operation, status)
        end
      end

      # Loads one lazily read collection. The first load's error repeats on every later call.
      def load(kind)
        @lock.synchronize do
          unless @loaded.key?(kind)
            @loaded[kind] = begin
              [:ok, yield]
            rescue => e
              [:error, e]
            end
          end
          state, value = @loaded[kind]
          raise value if state == :error

          value
        end
      end

      # Inputs are compared only when both sides carry a fingerprint, so a handler that adds or
      # removes an input keeps the stored result.
      def check_input(name, stored, requested)
        return if stored.nil? || requested.nil? || stored == requested

        raise CheckpointInputConflictError.new(name, stored, requested)
      end

      def waits
        load(:waits) do
          @executor.rows(SqlCatalogue::LIST_WAITS, [@task.id]).to_h do |row|
            [row.fetch("wait_name"), wait_record(row, row.fetch("wait_name"))]
          end
        end
      end

      def checkpoint_record(row, name)
        TaskCheckpoint.new(
          task_id: @task.id, name: name, value: Values.parse_json(row["checkpoint_value"]),
          attempt: Values.parse_integer(row["attempt"]), fence_token: Values.parse_integer(row["fence_token"]),
          worker_id: row["worker_id"], created_at: Values.parse_time(row["created_at"]),
          input_fingerprint: row["input_fingerprint"]
        )
      end

      def progress_record(row)
        TaskProgress.new(
          task_id: @task.id, value: Values.parse_json(row["progress_value"]),
          revision: Values.parse_integer(row["revision"]), attempt: Values.parse_integer(row["attempt"]),
          fence_token: Values.parse_integer(row["fence_token"]), worker_id: row["worker_id"],
          created_at: Values.parse_time(row["created_at"]), updated_at: Values.parse_time(row["updated_at"])
        )
      end

      def wait_record(row, name)
        mode = row.fetch("mode")
        raise UnexpectedStatusError.new(:sleep, mode) unless %w[relative absolute].include?(mode)

        TaskWait.new(
          task_id: @task.id, name: name, mode: mode.to_sym, duration_ms: Values.parse_integer(row["duration_ms"]),
          requested_wake_at: Values.parse_time(row["requested_wake_at"]), wake_at: Values.parse_time(row["wake_at"]),
          attempt: Values.parse_integer(row["attempt"]), fence_token: Values.parse_integer(row["fence_token"]),
          worker_id: row["worker_id"], created_at: Values.parse_time(row["created_at"])
        )
      end

      def signal_result(operation, name, row)
        case row.fetch("status")
        when "stale" then raise LeaseLostError.new(@task.id, operation)
        when "already_waiting" then raise AlreadyWaitingError.new(operation, name)
        when "limit_exceeded" then raise LimitExceededError.new(operation, name)
        when "waiting" then suspend(:suspended_for_wait)
        when "delivered" then Values.parse_json(row["payload"])
        else raise UnexpectedStatusError.new(operation, row.fetch("status"))
        end
      end

      def external_name(name, label)
        return if name.is_a?(String) && name.strip == name && name.length.between?(1, 200)

        raise ArgumentError, "#{label} name must contain between 1 and 200 characters without surrounding whitespace"
      end

      def external_timeout(timeout, label)
        timeout.nil? ? nil : Values.milliseconds(timeout, "#{label} timeout", 1..MAX_EXTERNAL_TIMEOUT_MS)
      end

      def child_name(name) = durable_name(name, "child")

      def checked_join_name(value)
        name = value.encode(Encoding::UTF_8) if value.is_a?(String)
        return name if name&.valid_encoding? && name.length.between?(1, 200) && !name.include?("\0")

        raise ArgumentError, "join name must contain between 1 and 200 characters without NUL"
      rescue EncodingError
        raise ArgumentError, "join name must be valid Unicode"
      end

      # PostgreSQL accepts a checkpoint, wait, or child name of 1 to 200 characters. Checking it before
      # the tier check keeps an invalid name from running a block or any statement.
      def durable_name(name, label)
        return if name.is_a?(String) && name.length.between?(1, 200)

        raise ArgumentError, "#{label} name must contain between 1 and 200 characters"
      end

      # JSON with every object's keys sorted, so equal requests encode to equal text.
      def canonical_json(value) = JSON.generate(canonical(value))

      def canonical(value)
        case value
        when Hash then value.sort_by { |key, _| key.to_s }.to_h { |key, item| [key, canonical(item)] }
        when Array then value.map { |item| canonical(item) }
        else value
        end
      end

      def log(severity, event, body, attributes)
        Telemetry.log(@logger, severity, event, body,
          Telemetry.task_log_attributes(@task).merge(attributes, "workhorse.worker.id" => @worker_id))
      end
    end
  end
end
