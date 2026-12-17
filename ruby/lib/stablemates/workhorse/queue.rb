# frozen_string_literal: true

module Stablemates
  module Workhorse
    # Submits and controls tasks through the executor it holds.
    #
    # Every call runs on the connection the executor yields. When that connection holds the
    # caller's transaction, the call commits and rolls back with it: the SDK never opens, commits,
    # or rolls back a transaction of its own.
    #
    # With a +logger+, the queue writes the worker log events of its operations, such as
    # +workhorse.task.enqueued+, through Telemetry.log, as the worker does. Without one, it logs
    # nothing.
    class Queue
      DEFAULT_MAX_ATTEMPTS = 25
      DEFAULT_IDEMPOTENCY_TTL_MS = 86_400_000
      MAX_TASK_DEPENDENCIES = 100
      MAX_EXTERNAL_VALUE_BYTES = 65_536
      OUTCOMES = %w[accepted replayed replaced non_replaceable coalesced].freeze
      # The debug event and body of each enqueue outcome.
      OUTCOME_EVENTS = {
        "accepted" => ["workhorse.task.enqueued", "Task enqueued"],
        "replayed" => ["workhorse.task.enqueue_replayed", "Idempotent enqueue replayed"],
        "replaced" => ["workhorse.task.debounced", "Pending task replaced"],
        "non_replaceable" => ["workhorse.task.debounce_rejected", "Debounced task not replaceable"],
        "coalesced" => ["workhorse.task.throttled", "Throttled enqueue coalesced"]
      }.freeze
      NON_REPLACEABLE_REASONS = %w[incompatible_key_mode not_pending window_elapsed_pending].freeze
      DEPENDENCY_POLICIES = %i[release cancel fail].freeze
      DEBOUNCE_SCHEDULES = %i[reset preserve].freeze
      CATCHUP_POLICIES = %i[skip latest all].freeze
      CANCEL_STATUSES = %i[canceled cancel_requested already_terminal not_found].freeze
      TASK_STATES = %i[blocked scheduled ready active succeeded failed canceled].freeze
      SIGNAL_STATUSES = %i[delivered duplicate not_waiting already_delivered stale not_found].freeze
      INBOX_SIGNAL_STATUSES = %i[accepted duplicate stale not_found limit_exceeded].freeze
      UPDATE_STATUSES = %i[pending applied rejected closed].freeze
      REQUEST_UPDATE_STATUSES = (UPDATE_STATUSES + %i[conflict unavailable invalid full stale limit_exceeded not_found]).freeze
      HUMAN_WAIT_STATUSES = %i[completed duplicate not_waiting already_completed stale not_found].freeze
      # The protocol's bounds, checked here so an invalid request raises before any statement.
      MAX_DURATION_MS = 31_536_000_000
      MAX_RATE_INTERVAL_MS = 86_400_000
      MAX_POLICY_VALUE = 1_000_000
      MAX_POLICY_DEFINITIONS = 10_000
      MAX_NAME_BYTES = 256
      MAX_KEY_BYTES = 512
      MAX_TAGS = 20
      MAX_TAG_LENGTH = 100
      RETRY_POLICY_FIELDS = {
        "fixed" => %w[delayMs],
        "exponential" => %w[initialDelayMs multiplier maxDelayMs],
        "decorrelated-jitter" => %w[baseDelayMs maxDelayMs]
      }.freeze
      private_constant :DEFAULT_MAX_ATTEMPTS, :DEFAULT_IDEMPOTENCY_TTL_MS, :MAX_TASK_DEPENDENCIES,
        :MAX_EXTERNAL_VALUE_BYTES, :OUTCOMES, :OUTCOME_EVENTS, :NON_REPLACEABLE_REASONS, :DEPENDENCY_POLICIES,
        :DEBOUNCE_SCHEDULES, :CATCHUP_POLICIES, :CANCEL_STATUSES, :TASK_STATES,
        :SIGNAL_STATUSES, :INBOX_SIGNAL_STATUSES, :HUMAN_WAIT_STATUSES, :MAX_DURATION_MS,
        :MAX_RATE_INTERVAL_MS, :MAX_POLICY_VALUE, :MAX_POLICY_DEFINITIONS, :MAX_NAME_BYTES,
        :MAX_KEY_BYTES, :MAX_TAGS, :MAX_TAG_LENGTH, :RETRY_POLICY_FIELDS, :UPDATE_STATUSES, :REQUEST_UPDATE_STATUSES

      attr_reader :default_queue

      def initialize(executor, default_queue: "default", logger: nil)
        raise ArgumentError, "default queue must be a non-empty String" unless
          default_queue.is_a?(String) && !default_queue.empty?

        NameSizeLimitError.check("queue name", default_queue)

        @executor = Executor.for(executor)
        # A frozen copy, so a later change to the String of the caller does not pass the check.
        @default_queue = default_queue.dup.freeze
        @logger = logger
        @lock = Mutex.new
        @compatibility = nil
        @contracts_enabled = false
        @contracts = {}
      end

      # Runs the startup compatibility check once. A refusal is cached; a driver error is not.
      def assert_compatible
        code = @lock.synchronize do
          @compatibility = [Compatibility.evaluate(@executor)] if @compatibility.nil?
          @compatibility.first
        end
        raise CompatibilityError, code if code
      end

      # Submits one task.
      def enqueue(task_type, payload, **)
        enqueue_many([PositionalRequest.build(task_type, payload, **)]).first
      end

      # Submits one atomic batch and returns PostgreSQL's results in request order.
      def enqueue_many(requests)
        raise ArgumentError, "requests must be an Array of EnqueueRequest" unless
          requests.is_a?(Array) && requests.all?(EnqueueRequest)
        return [] if requests.empty?
        raise ArgumentError, "enqueue batch exceeds the shared limit" if
          requests.length > SqlCatalogue::MAX_ENQUEUE_BATCH_SIZE

        rows = submit_requests(requests) do |document|
          versioned = requests.any? { |request| !request.handler_version.nil? }
          statement = versioned ? SqlCatalogue::ENQUEUE_MANY_V2 : SqlCatalogue::ENQUEUE_MANY_V1
          @executor.rows(statement, [document])
        end
        enqueue_results(rows, requests)
      end

      # Creates an open task group (ADR 0095) and returns its TaskGroup. Each callback is an
      # EnqueueRequest without idempotency, debounce, or throttle, or nil. Add tasks with
      # +add_to_task_group+, then seal the group with +seal_task_group+. When the group is sealed and
      # every member task is finished, Workhorse enqueues +on_finish+, and +on_success+ or
      # +on_failure+ as the result selects.
      #
      # +name+ is the name of the group, a String, or nil for a group with no name. It is a label for
      # a person, for example "nightly import 2026-12-09". It is not unique, and no call changes it.
      # Workhorse trims space characters from it. The trimmed name must have 1 to 200 characters, or
      # the create call fails and creates no group.
      def create_task_group(on_finish: nil, on_success: nil, on_failure: nil, name: nil)
        create_group({on_finish: on_finish, on_success: on_success, on_failure: on_failure}, [], false, name).group
      end

      # Creates a task group, yields a TaskGroupBuilder, adds the tasks the block collects, and
      # seals the group, in one statement and so in one transaction. Returns a
      # TaskGroupBlockResult. The callbacks and +name+ are those of +create_task_group+. An Active Job
      # enqueued through the Workhorse adapter inside the block joins the group. If the block raises,
      # nothing is enqueued. A group with no tasks finishes at the seal.
      #
      # +name+ is the name of the group, a String, or nil for a group with no name. It is a label for
      # a person. It is not unique, and no call changes it. Workhorse trims space characters from it.
      # The trimmed name must have 1 to 200 characters, or the create call fails and enqueues nothing.
      def task_group(on_finish: nil, on_success: nil, on_failure: nil, name: nil)
        raise ArgumentError, "task_group needs a block" unless block_given?

        builder = TaskGroupBuilder.new
        builder.collect { yield builder }
        result = create_group({on_finish: on_finish, on_success: on_success, on_failure: on_failure},
          builder.requests, true, name)
        builder.created(result.tasks)
        result
      end

      # Enqueues +requests+, an Array of at most 1,000 EnqueueRequest, as member tasks of an open
      # group, and returns their EnqueueResult in request order. A request cannot use debounce or
      # throttle. A sealed group accepts tasks only from a running member task, through
      # HandlerContext#task_group.
      def add_to_task_group(group_id, requests)
        add_task_group_members(TaskGroups.group_id(group_id), requests, [nil, nil, nil])
      end

      # Adds +requests+ to the group of +task+, a running member task, under its fenced lease. A
      # request with no queue goes to the queue of +task+, as in the other SDKs. Internal to the
      # SDK.
      def add_to_task_group_as_member(task, worker_id, requests) # :nodoc:
        TaskGroups.validate_add(requests)
        # Every request is checked before the membership read.
        request_inputs(requests)
        link = find_task_group(task.id)
        raise ArgumentError, "Task #{task.id} is not a member of a task group" unless link&.role == :member

        requests = requests.map do |request|
          (request.queue.nil? || request.queue == "") ? request.with(queue: task.queue) : request
        end
        add_task_group_members(link.group.id, requests, [task.id, worker_id, task.fence_token.to_s])
      end

      # Seals an open group and returns its TaskGroup. A group with no pending member finishes at
      # once. Sealing a sealed or finished group changes nothing.
      def seal_task_group(group_id)
        group_id = TaskGroups.group_id(group_id)
        assert_compatible
        TaskGroups.group(exactly_one(@executor.rows(SqlCatalogue::SEAL_TASK_GROUP_V2, [group_id]),
          "seal_task_group_v2"))
      end

      # The TaskGroup, or nil when no such group exists.
      def get_task_group(group_id)
        group_id = TaskGroups.group_id(group_id)
        assert_compatible
        row = @executor.rows(SqlCatalogue::GET_TASK_GROUP_V2, [group_id]).first
        row && TaskGroups.group(row)
      end

      # One TaskGroupMemberPage of at most +limit+ member tasks after the position +after+, in the
      # order they joined.
      def list_task_group_members(group_id, after: 0, limit: 100)
        group_id = TaskGroups.group_id(group_id)
        TaskGroups.limit(limit, TaskGroups::MAX_PAGE_SIZE, "list_task_group_members limit")
        raise ArgumentError, "after must be a non-negative Integer" unless after.is_a?(Integer) && after >= 0

        assert_compatible
        rows = @executor.rows(SqlCatalogue::LIST_TASK_GROUP_MEMBERS_V1, [group_id, after.to_s, limit.to_s])
        last = TaskGroups.probe_after(rows, limit)
        more = !last.nil? && @executor.rows(SqlCatalogue::LIST_TASK_GROUP_MEMBERS_V1, [group_id, last.to_s, "1"]).any?
        TaskGroups.member_page(rows, more)
      end

      # The TaskGroupLink of the group +task_id+ is a member of, or whose callback it is, or nil.
      def find_task_group(task_id)
        task_id = Values.task_id(task_id)
        assert_compatible
        row = @executor.rows(SqlCatalogue::TASK_GROUP_FOR_TASK_V2, [task_id]).first
        row && TaskGroups.link(row)
      end

      # Requests cancellation. An active task stops at its next PostgreSQL-owned checkpoint.
      def cancel(task_id, requested_by:, reason: nil)
        task_id = Values.task_id(task_id)
        optional_string(requested_by, "requested by")
        optional_string(reason, "reason")
        assert_compatible
        row = exactly_one(@executor.rows(SqlCatalogue::CANCEL_V1, [task_id, requested_by, reason]), "cancel_v1")
        # As in TypeScript, the count takes the raw status before the result is checked, so a status
        # of a newer protocol is also counted.
        Telemetry.record_cancellation(row.fetch("status"))
        result_status = status(:cancel, row.fetch("status"), CANCEL_STATUSES)
        state = row.fetch("state") && status(:cancel, row.fetch("state"), TASK_STATES)
        log(:info, "workhorse.task.cancellation_processed", "Task cancellation processed") do
          {"workhorse.task.id" => task_id, "workhorse.task.state" => (state || :not_found).to_s,
           "workhorse.operation.status" => result_status.to_s}
        end
        CancelResult.new(
          status: result_status,
          task_id: task_id,
          state: state,
          current_attempt: Values.parse_integer(row.fetch("current_attempt")),
          requested_at: Values.parse_time(row.fetch("requested_at")),
          requested_by: row.fetch("requested_by"),
          reason: row.fetch("reason"),
          finished_at: Values.parse_time(row.fetch("finished_at"))
        )
      end

      # Returns the TaskState published for the current claim, or nil if none is live.
      def get_task_state(task_id)
        task_id = Values.task_id(task_id)
        assert_compatible
        row = @executor.rows(SqlCatalogue::GET_TASK_STATE_V1, [task_id]).first
        row && TaskState.new(Values.parse_json(row.fetch("state")), Integer(row.fetch("revision")))
      end

      # Requests an update or returns its retained status. Supply a trusted actor, the expected
      # handler version and a stable UUID. Reuse that UUID only for the same actor and input.
      # Each task can retain 64 receipts. Workhorse limits each input, state and result to
      # 65,536 bytes of PostgreSQL JSON text.
      def request_task_update(task_id, input, request_id:, requested_by:, expected_handler_version:)
        task_id = Values.task_id(task_id)
        version = Values.handler_version(expected_handler_version)
        request_id = Values.task_id(request_id, "update request ID")
        required_string(requested_by, "requested by")
        row = deliver(SqlCatalogue::REQUEST_TASK_UPDATE_V1, "request_task_update_v1", task_id, version,
          request_id, requested_by, Values.json(input, "update input"))
        status(:request_task_update, row.fetch("status"), REQUEST_UPDATE_STATUSES)
      end

      # Returns the retained TaskUpdate, or nil. A missing receipt does not authorize a new request.
      def get_task_update(task_id, request_id)
        task_id = Values.task_id(task_id)
        request_id = Values.task_id(request_id, "update request ID")
        assert_compatible
        row = @executor.rows(SqlCatalogue::GET_TASK_UPDATE_V1, [task_id, request_id]).first
        return unless row

        TaskUpdate.new(status(:get_task_update, row.fetch("status"), UPDATE_STATUSES),
          Values.parse_json(row.fetch("result")), row.fetch("reason")&.to_sym)
      end

      # Delivers a named signal to a task waiting for it.
      def send_signal(task_id, name, payload, idempotency_key:, requested_by:)
        task_id = Values.task_id(task_id)
        document = validate_delivery("signal", "signal payload", name, payload, idempotency_key, requested_by)
        row = deliver(SqlCatalogue::SEND_SIGNAL_V2, "send_signal_v2", task_id, name, document, idempotency_key,
          requested_by)
        SignalDeliveryResult.new(
          status: signal_status(:send_signal, row, task_id, name, SIGNAL_STATUSES),
          task_id: task_id,
          name: name,
          payload: Values.parse_json(row.fetch("payload")),
          delivered_at: Values.parse_time(row.fetch("delivered_at")),
          delivered_by: row.fetch("delivered_by")
        )
      end

      def send_inbox_signal(task_id, name, payload, idempotency_key:, requested_by:, expected_handler_version:)
        task_id = Values.task_id(task_id)
        document = validate_delivery("signal", "signal payload", name, payload, idempotency_key, requested_by)
        row = deliver(SqlCatalogue::SEND_INBOX_SIGNAL_V1, "send_inbox_signal_v1", task_id, name, document,
          idempotency_key, requested_by, Values.handler_version(expected_handler_version))
        signal_status(:send_inbox_signal, row, task_id, name, INBOX_SIGNAL_STATUSES)
      end

      # Records a human decision for a task waiting on it.
      def complete_human_wait(task_id, name, result, idempotency_key:, requested_by:)
        task_id = Values.task_id(task_id)
        document = validate_delivery("human wait", "human wait result", name, result, idempotency_key,
          requested_by)
        row = deliver(SqlCatalogue::COMPLETE_HUMAN_WAIT_V1, "complete_human_wait_v1", task_id, name, document,
          idempotency_key, requested_by)
        raise HumanWaitIdempotencyConflictError.new(task_id, name) if row.fetch("status") == "conflict"

        completion = status(:complete_human_wait, row.fetch("status"), HUMAN_WAIT_STATUSES)
        log(:info, "workhorse.task.human_wait_processed", "Human wait completion processed") do
          {"workhorse.task.id" => task_id, "workhorse.human_wait.name" => name,
           "workhorse.human_wait.status" => completion.to_s}
        end
        HumanWaitCompletionResult.new(
          status: completion,
          task_id: task_id,
          name: name,
          payload: Values.parse_json(row.fetch("result")),
          completed_at: Values.parse_time(row.fetch("completed_at")),
          completed_by: row.fetch("completed_by")
        )
      end

      # PostgreSQL's queue health snapshot over the last day, as a Hash.
      def health
        assert_compatible
        since = Values.timestamp(Time.now - 86_400, "since")
        row = exactly_one(@executor.rows(SqlCatalogue::QUEUE_HEALTH_V1, [since]), "queue_health_v1")
        snapshot = Values.parse_json(row.fetch("snapshot"))
        raise ArgumentError, "workhorse.queue_health_v1 returned a non-object snapshot" unless snapshot.is_a?(Hash)

        snapshot
      end

      # Makes +schedules+ the namespace's schedules. +prune+ removes the rest.
      def sync_schedules(namespace, schedules, prune: true)
        required_string(namespace, "namespace")
        raise ArgumentError, "schedules must be an Array of ScheduleDefinition" unless
          schedules.is_a?(Array) && schedules.all?(ScheduleDefinition)

        document = schedules.each_with_index.map do |definition, index|
          schedule_document(definition)
        rescue ArgumentError => e
          raise ArgumentError, "schedule definition #{index + 1}: invalid schedule definition: #{e.message}"
        end
        prune = boolean(prune, "prune").to_s
        assert_compatible
        # Each type's current contract comes from PostgreSQL, not the cache: firing an occurrence
        # never checks the contract policy, so a stale version would persist on every occurrence.
        contracts = {}
        schedules.zip(document) do |definition, input|
          task = definition.task
          contract = contracts.fetch(task.task_type) do
            contracts[task.task_type] = Contracts.load(@executor, task.task_type)
          end
          stamp_contract(input, task, contract)
        end
        @executor.rows(SqlCatalogue::SYNC_SCHEDULE_DEFINITIONS_V2, [namespace, Values.json(document), prune])
        log(:info, "workhorse.schedules.synchronized", "Recurring schedules synchronized") do
          {"workhorse.schedule.namespace" => namespace, "workhorse.schedule.count" => schedules.length}
        end
        nil
      end

      # Makes +contracts+, a Hash of task type to TaskTypeContracts, PostgreSQL's contract
      # definitions, and validates later enqueues against them.
      def sync_contracts(contracts)
        document = Values.json(Contracts.document(contracts), "contracts")
        assert_compatible
        @executor.rows(SqlCatalogue::SYNC_CONTRACT_DEFINITIONS_V1, [document])
        @lock.synchronize do
          @contracts.clear
          @contracts_enabled = true
        end
        nil
      end

      # Makes +definitions+ the namespace's concurrency policies and returns the stored policies.
      # +prune+ removes the namespace's other policies.
      def sync_concurrency_policies(namespace, definitions, prune: true)
        document = sync_document(definitions, ConcurrencyPolicyDefinition, "concurrency policy", :queue) do |definition|
          max_active = integer(definition.max_active, 1..MAX_POLICY_VALUE, "max active")
          per_key = definition.max_active_per_key
          {"queue" => definition.queue, "maxActive" => max_active,
           "maxActivePerKey" => per_key && integer(per_key, 1..max_active, "max active per key")}
        end
        rows = fenced_write(SqlCatalogue::SYNC_CONCURRENCY_POLICIES_V1, sync_params(namespace, document, prune))
        rows.map { |row| Policies.concurrency_policy(row) }
      end

      # Makes +definitions+ the namespace's rate limit policies and returns the stored policies.
      # +prune+ removes the namespace's other policies.
      def sync_rate_limit_policies(namespace, definitions, prune: true)
        document = sync_document(definitions, RateLimitPolicyDefinition, "rate limit policy", :queue) do |definition|
          {"queue" => definition.queue, "rate" => rate_limit_document(definition.rate, "rate"),
           "perKey" => definition.per_key && rate_limit_document(definition.per_key, "per key")}
        end
        rows = @executor.rows(SqlCatalogue::SYNC_RATE_LIMIT_POLICIES_V1, sync_params(namespace, document, prune))
        rows.map { |row| Policies.rate_limit_policy(row) }
      end

      # Makes +definitions+ the namespace's budgets and returns the stored budgets. +prune+
      # removes the namespace's other budgets.
      def sync_budgets(namespace, definitions, prune: true)
        document = sync_document(definitions, BudgetDefinition, "budget", :name) do |definition|
          raise ArgumentError, "budget requires max active, rate, or both" if
            definition.max_active.nil? && definition.rate.nil?

          {"name" => definition.name,
           "maxActive" => definition.max_active && integer(definition.max_active, 1..MAX_POLICY_VALUE, "max active"),
           "rate" => definition.rate && rate_limit_document(definition.rate, "rate")}
        end
        rows = @executor.rows(SqlCatalogue::SYNC_BUDGETS_V1, sync_params(namespace, document, prune))
        rows.map { |row| Policies.budget(row) }
      end

      # The concurrency policies of +queues+, or of every queue when +queues+ is nil or empty.
      def list_concurrency_policies(queues: nil)
        list(SqlCatalogue::LIST_CONCURRENCY_POLICIES, queues, "queues").map { |row| Policies.concurrency_policy(row) }
      end

      # The rate limit policies of +queues+, or of every queue when +queues+ is nil or empty.
      def list_rate_limit_policies(queues: nil)
        list(SqlCatalogue::LIST_RATE_LIMIT_POLICIES, queues, "queues").map { |row| Policies.rate_limit_policy(row) }
      end

      # The budgets named in +names+, or every budget when +names+ is nil or empty.
      def list_budgets(names: nil)
        list(SqlCatalogue::LIST_BUDGETS, names, "names").map { |row| Policies.budget(row) }
      end

      # The +create_child_v1+ request for one child of +parent+, a ClaimedTask. A child inherits
      # the parent's trace context, runs on the queue of +parent+ unless +options+ names one, and
      # takes no coalescing or dependency option. A contracted child carries the contract PostgreSQL
      # holds now, because a child write has no stale-contract retry. A +version+ other than
      # +:current+ stamps that contract version instead, or none when it is nil. +contracts+ caches
      # those loads across one child set. A request with no queue takes +stored_queue+ before the
      # queue of +parent+. Internal to the SDK.
      def serialize_child_request(parent, task_type, payload, options, contracts = {}, version: :current, # :nodoc:
        stored_queue: nil, join_name: nil)
        request, input = child_input(parent, task_type, payload, stored_queue, join_name, **options)
        key = (version == :current) ? request.task_type : [request.task_type, version]
        contract = contracts.fetch(key) do
          contracts[key] = if version != :current
            version && Contracts.load(@executor, request.task_type, version)
          else
            Contracts.load(@executor, request.task_type).tap do |loaded|
              @lock.synchronize { @contracts[request.task_type] = loaded }
            end
          end
        end
        stamp_contract(input, request, contract)
        input
      end

      # Checks a child request with no round trip. A child set checks every child with this before
      # its first contract read. Internal to the SDK.
      def check_child_request(parent, task_type, payload, options, join_name: nil) # :nodoc:
        child_input(parent, task_type, payload, nil, join_name, **options).last
      end

      private

      # The request and the input of a child, without its contract stamp.
      def child_input(parent, task_type, payload, stored_queue, join_name, cancel_with_parent: false, **options)
        request = PositionalRequest.build(task_type, payload, **options)
        if join_name.nil? && !request.handler_version.nil?
          raise ArgumentError, "child tasks cannot specify a handler version"
        end
        if request.idempotency || request.debounce || request.throttle || request.dependencies
          raise ArgumentError, "Child tasks cannot use coalescing or dependency enqueue options"
        end

        Values.check_json(payload, "payload")
        # A child keeps its task type without a size check here: the replay of a parent that an
        # earlier release started must get its stored child, and PostgreSQL refuses a new child with
        # a longer type (ADR 0133).
        input = task_input(request, check_type: false)
        input["cancelWithParent"] = true if boolean(cancel_with_parent, "cancel_with_parent")
        input["handlerVersion"] = Values.handler_version(request.handler_version) unless request.handler_version.nil?
        input["queue"] = stored_queue || parent.queue if request.queue.nil? || request.queue.empty?
        input["deadline"] = request.deadline && Values.timestamp(request.deadline, "deadline")
        apply_budget(input, request)
        input["executionTimeoutMs"] = execution_timeout(request.execution_timeout)
        input["prerequisiteTaskId"] = nil
        input["dependencies"] = nil
        input["tags"] = tags(request.tags)
        input["traceContext"] = parent.trace_context unless parent.trace_context.nil?
        input["runAt"] = Values.timestamp(request.run_at, "run at") if request.run_at
        [request, input]
      end

      # Serializes +requests+, passes their JSON document to the block, and returns the rows the block
      # returns. On a contract mismatch, PostgreSQL enqueued nothing: the client reloads the named
      # contracts and calls the block one more time.
      def submit_requests(requests)
        2.times do
          rows = yield serialize_requests(requests)
          task_types = contract_mismatch(rows)
          return rows if task_types.nil?

          task_types.each do |task_type|
            contract = Contracts.load(@executor, task_type)
            @lock.synchronize { @contracts[task_type] = contract }
          end
        end
        raise ContractPolicyChangedError
      end

      def serialize_requests(requests)
        trace_context = Telemetry.inject_trace_context
        inputs = request_inputs(requests)
        inputs.each { |input| input["traceContext"] = trace_context } if trace_context
        assert_compatible
        inputs.zip(requests) { |input, request| apply_contract(input, request) }
        JSON.generate(inputs)
      end

      # The inputs of +requests+, without a round trip, so a batch refuses an invalid option of any
      # request before its first statement.
      def request_inputs(requests)
        now = Time.now
        requests.each_with_index.map do |request, index|
          serialize_request(request, now)
        rescue ArgumentError => e
          raise ArgumentError, "enqueue request #{index + 1}: #{e.message}"
        end
      end

      # Creates a group with +requests+ as its member tasks, and seals it when +seal+ is true. A
      # contract mismatch of a member or a callback creates nothing, and the retry serializes the
      # callbacks again under the contracts the mismatch reloaded. PostgreSQL trims +name+ and checks
      # its length, so each SDK rejects the same names.
      def create_group(callbacks, requests, seal, name)
        optional_string(name, "task group name")
        callbacks.each do |kind, request|
          next if request.nil?
          raise ArgumentError, "#{kind} must be an EnqueueRequest or nil" unless request.is_a?(EnqueueRequest)
          raise ArgumentError, "task group callbacks cannot specify a handler version" unless request.handler_version.nil?
          if request.idempotency || request.debounce || request.throttle
            raise ArgumentError, "task group callbacks cannot use enqueue idempotency, debounce, or throttle"
          end
        end
        # The callbacks are serialized after the member contracts are read, so their options are
        # checked here, before the first statement.
        now = Time.now
        callbacks.each { |kind, request| callback_input(kind, request, now) unless request.nil? }
        request_inputs(requests)
        group_id = nil
        rows = submit_requests(requests) do |document|
          created = @executor.rows(SqlCatalogue::CREATE_TASK_GROUP_V2,
            [serialize_callbacks(callbacks), document, seal.to_s, name])
          group_id = created.first&.fetch("group_id")
          created
        end
        raise Error, "PostgreSQL created no task group" if group_id.nil?

        group = get_task_group(group_id) or raise Error, "Task group #{group_id} disappeared after its creation"
        TaskGroupBlockResult.new(group: group, tasks: enqueue_results(rows.reject { |row| row["ordinal"].nil? },
          requests))
      end

      # The callback document of create_task_group_v2. A callback is enqueued later, so it carries
      # no run time unless the caller set one.
      def serialize_callbacks(callbacks)
        now = Time.now
        trace_context = Telemetry.inject_trace_context
        document = callbacks.each_with_object({}) do |(kind, request), entries|
          next if request.nil?

          input = callback_input(kind, request, now)
          input.delete("runAt") if request.run_at.nil?
          input["traceContext"] = trace_context if trace_context
          apply_contract(input, request)
          entries[TaskGroups::CALLBACK_KEYS.fetch(kind)] = input
        end
        JSON.generate(document)
      end

      def callback_input(kind, request, now)
        serialize_request(request, now)
      rescue ArgumentError => e
        raise ArgumentError, "#{kind} callback: #{e.message}"
      end

      # +member+ is the task ID, worker ID, and fence token of a running member task, or three nils.
      def add_task_group_members(group_id, requests, member)
        TaskGroups.validate_add(requests)
        return [] if requests.empty?

        rows = submit_requests(requests) do |document|
          @executor.rows(SqlCatalogue::ADD_TASK_GROUP_MEMBERS_V1, [group_id, document, *member])
        end
        enqueue_results(rows, requests)
      end

      def serialize_request(request, now)
        begin
          validate_options(request)
        rescue ArgumentError => e
          raise ArgumentError, "invalid enqueue options: #{e.message}"
        end
        Values.check_json(request.payload, "payload")
        input = task_input(request)
        input["handlerVersion"] = Values.handler_version(request.handler_version) unless request.handler_version.nil?
        keyed = request.idempotency || request.debounce || request.throttle
        input["runAt"] = Values.timestamp(request.run_at || now, "run at") if request.run_at || !keyed
        input["deadline"] = request.deadline && Values.timestamp(request.deadline, "deadline")
        apply_budget(input, request)
        input["executionTimeoutMs"] = execution_timeout(request.execution_timeout)
        input["prerequisiteTaskId"] = nil
        input["dependencies"] = request.dependencies && dependencies_document(request.dependencies)
        input["tags"] = tags(request.tags)
        input["idempotency"] = idempotency_document(request.idempotency) if request.idempotency
        input["debounce"] = debounce_document(request.debounce) if request.debounce
        input["throttle"] = throttle_document(request.throttle) if request.throttle
        input
      end

      def apply_budget(input, request)
        input["budget"] = optional_bytes(request.budget, MAX_NAME_BYTES, "budget")
        return if request.budget_cost.nil?
        raise ArgumentError, "budget_cost requires a named budget" unless input["budget"]

        cost = integer(request.budget_cost, 1..1_000_000, "budget_cost")
        input["budgetCost"] = cost if cost > 1
      end

      # The protocol value of an execution timeout. An exact zero means no timeout, as nil does. A
      # nonzero value that rounds to 0 ms is refused, so it cannot remove the timeout.
      def execution_timeout(value)
        return nil if value.nil? || (value.is_a?(Numeric) && value.zero?)

        Values.milliseconds(value, "execution timeout", 1..MAX_DURATION_MS)
      end

      def validate_options(request)
        keyed = [request.idempotency, request.debounce, request.throttle].compact
        raise ArgumentError, "cannot combine idempotency, debounce, or throttle" if keyed.length > 1
        if !request.handler_version.nil? && (request.debounce || request.throttle)
          raise ArgumentError, "cannot combine a handler version with debounce or throttle"
        end
        if request.debounce && request.run_at
          raise ArgumentError, "debounced enqueue uses its PostgreSQL-owned window instead of run at"
        end
        return if request.dependencies.nil?

        raise ArgumentError, "cannot combine debounce or throttle with dependencies" if
          request.debounce || request.throttle
        raise ArgumentError, "dependencies must be a Dependencies" unless request.dependencies.is_a?(Dependencies)

        ids = request.dependencies.prerequisite_task_ids
        raise ArgumentError, "dependencies must contain unique prerequisite task IDs" unless ids.is_a?(Array)

        ids = ids.map { |id| Values.task_id(id, "prerequisite task ID") }
        raise ArgumentError, "dependencies must contain unique prerequisite task IDs" if
          ids.empty? || ids.uniq.length != ids.length
        raise ArgumentError, "dependencies accepts at most 100 prerequisite task IDs" if
          ids.length > MAX_TASK_DEPENDENCIES
      end

      # The fields an enqueued or scheduled task shares, from an EnqueueRequest or a ScheduledTask.
      # A nil or zero +max_attempts+ takes the default.
      def task_input(task, check_type: true)
        max_attempts = task.max_attempts
        task_type = required_string(task.task_type, "task type")
        NameSizeLimitError.check("task type", task_type) if check_type
        {
          "queue" => NameSizeLimitError.check("queue name", non_empty(optional_string(task.queue, "queue"))) ||
            @default_queue,
          "type" => task_type,
          "payload" => task.payload,
          "priority" => task.priority.nil? ? 0 : integer(task.priority, -100..100, "priority"),
          "concurrencyKey" => optional_bytes(task.concurrency_key, MAX_NAME_BYTES, "concurrency key"),
          "maxAttempts" => (max_attempts.nil? || max_attempts == 0) ? DEFAULT_MAX_ATTEMPTS :
            integer(max_attempts, 1..100, "max attempts"),
          "retryPolicy" => retry_policy(task.retry_policy),
          "contractVersion" => nil,
          "payloadMaxBytes" => SqlCatalogue::DEFAULT_TASK_VALUE_MAX_BYTES,
          "resultMaxBytes" => SqlCatalogue::DEFAULT_TASK_VALUE_MAX_BYTES,
          "sensitivePayloadKeys" => [],
          "sensitiveResultKeys" => []
        }
      end

      def dependencies_document(dependencies)
        {
          "prerequisiteTaskIds" => dependencies.prerequisite_task_ids
            .map { |id| Values.task_id(id, "prerequisite task ID") }.sort,
          "onSuccess" => choice(dependencies.on_success, DEPENDENCY_POLICIES, "on success"),
          "onFailure" => choice(dependencies.on_failure, DEPENDENCY_POLICIES, "on failure"),
          "onCancellation" => choice(dependencies.on_cancellation, DEPENDENCY_POLICIES, "on cancellation")
        }
      end

      def idempotency_document(idempotency)
        raise ArgumentError, "idempotency must be an Idempotency" unless idempotency.is_a?(Idempotency)

        {
          "key" => required_bytes(idempotency.key, MAX_KEY_BYTES, "idempotency key"),
          "scope" => scope(idempotency.scope),
          "ttlMs" => idempotency_ttl(idempotency.ttl)
        }
      end

      # The protocol value of an idempotency TTL. An exact zero takes the default. A nonzero value
      # that rounds to 0 ms is refused, so a unit mistake cannot select the default.
      def idempotency_ttl(value)
        return DEFAULT_IDEMPOTENCY_TTL_MS if value.is_a?(Numeric) && value.zero?

        Values.milliseconds(value, "idempotency TTL", 1..MAX_DURATION_MS)
      end

      def debounce_document(debounce)
        raise ArgumentError, "debounce must be a Debounce" unless debounce.is_a?(Debounce)

        {
          "key" => required_bytes(debounce.key, MAX_KEY_BYTES, "debounce key"),
          "scope" => scope(debounce.scope),
          "windowMs" => Values.milliseconds(debounce.window, "debounce window", 1..MAX_DURATION_MS),
          "schedule" => choice(debounce.schedule, DEBOUNCE_SCHEDULES, "debounce schedule")
        }
      end

      def throttle_document(throttle)
        raise ArgumentError, "throttle must be a Throttle" unless throttle.is_a?(Throttle)

        {
          "key" => required_bytes(throttle.key, MAX_KEY_BYTES, "throttle key"),
          "scope" => scope(throttle.scope),
          "windowMs" => Values.milliseconds(throttle.window, "throttle window", 1..MAX_DURATION_MS)
        }
      end

      def schedule_document(definition)
        task = definition.task
        if task.respond_to?(:handler_version) && !task.handler_version.nil?
          raise ArgumentError, "scheduled tasks cannot specify a handler version"
        end
        raise ArgumentError, "task must be a ScheduledTask" unless task.is_a?(ScheduledTask)

        Values.check_json(task.payload, "payload")
        task_input(task).merge(
          "name" => required_string(definition.name, "name"),
          "schedule" => required_string(definition.schedule, "schedule"),
          "timezone" => required_string(definition.timezone, "timezone"),
          "catchupPolicy" => choice(definition.catchup_policy, CATCHUP_POLICIES, "catchup policy"),
          "enabled" => boolean(definition.enabled, "enabled")
        )
      end

      # Validates a contracted payload and stamps the contract fields PostgreSQL enforces.
      def apply_contract(input, request)
        task_type = request.task_type
        known, contract, enabled = @lock.synchronize do
          [@contracts.key?(task_type), @contracts[task_type], @contracts_enabled]
        end
        if !known && enabled
          contract = Contracts.load(@executor, task_type)
          @lock.synchronize { @contracts[task_type] = contract }
        end
        stamp_contract(input, request, contract)
      end

      # +request+ is an EnqueueRequest or a ScheduledTask.
      def stamp_contract(input, request, contract)
        return if contract.nil?
        raise ContractValidationError.new(request.task_type, contract.version) unless
          contract.schema.valid?(request.payload)

        input["contractVersion"] = contract.version
        input["payloadMaxBytes"] = contract.payload_max_bytes
        input["resultMaxBytes"] = contract.result_max_bytes
        input["sensitivePayloadKeys"] = contract.payload_redact_keys
        input["sensitiveResultKeys"] = contract.result_redact_keys
      end

      # The task types PostgreSQL named when a batch carried a stale contract, or nil.
      def contract_mismatch(rows)
        row = rows.find { |candidate| candidate["outcome"] == "contract_mismatch" }
        return nil if row.nil?

        detail = begin
          JSON.parse(row["reason"] || "")
        rescue JSON::ParserError
          nil
        end
        task_types = detail.is_a?(Hash) ? detail["taskTypes"] : nil
        raise invalid_result unless task_types.is_a?(Array) && task_types.all?(String)

        task_types
      end

      # The EnqueueResult of each request, in request order. After every row is valid, it counts
      # each outcome in the enqueue counters and writes its debug event, in row order, as the
      # TypeScript queue does.
      def enqueue_results(rows, requests)
        count = requests.length
        raise invalid_result unless rows.length == count

        results = Array.new(count)
        indexes = rows.map do |row|
          index = Integer(row.fetch("ordinal"), 10) - 1
          raise invalid_result unless index.between?(0, count - 1) && results[index].nil?

          results[index] = enqueue_result(row)
          index
        end
        indexes.each do |index|
          Telemetry.record_enqueue(request_queue(requests[index]), requests[index].task_type, results[index].outcome)
        end
        indexes.each { |index| log_enqueue(requests[index], results[index]) } if Telemetry.log?(@logger, :debug)
        results
      end

      def log_enqueue(request, result)
        event, body = OUTCOME_EVENTS.fetch(result.outcome.to_s)
        log(:debug, event, body) do
          {"workhorse.task.id" => result.task_id, "workhorse.task.type" => request.task_type,
           "workhorse.queue.name" => request_queue(request)}
        end
      end

      def request_queue(request) = (request.queue.nil? || request.queue == "") ? @default_queue : request.queue

      # Logs one event. The block gives the attributes, and it runs only when the logger writes the
      # record, so a disabled logger costs no work.
      def log(severity, event, body)
        Telemetry.log(@logger, severity, event, body, yield) if Telemetry.log?(@logger, severity)
      end

      def enqueue_result(row)
        outcome = row.fetch("outcome")
        reason = row.fetch("reason")
        raise UnexpectedStatusError.new(:enqueue, outcome) unless OUTCOMES.include?(outcome)
        raise invalid_result unless
          (outcome == "non_replaceable") ? NON_REPLACEABLE_REASONS.include?(reason) : reason.nil?

        EnqueueResult.new(task_id: row.fetch("task_id"), outcome: outcome.to_sym, reason: reason&.to_sym)
      end

      def invalid_result = ArgumentError.new("PostgreSQL returned an invalid enqueue result")

      def validate_delivery(label, value_label, name, value, idempotency_key, requested_by)
        unless name.is_a?(String) && name.strip == name && name.length.between?(1, 200)
          raise ArgumentError, "#{label} name must contain between 1 and 200 characters without surrounding whitespace"
        end

        document = Values.json(value, value_label)
        # PostgreSQL bounds the value with octet_length(value::jsonb::text), which can be longer
        # than the compact JSON, so the queue measures the same text.
        raise ArgumentError, "#{value_label} must be at most 65536 bytes of JSON" if
          Values.jsonb_text_bytes(document) > MAX_EXTERNAL_VALUE_BYTES
        unless idempotency_key.is_a?(String) && idempotency_key.bytesize.between?(1, 512)
          raise ArgumentError, "#{label} idempotency key must contain between 1 and 512 UTF-8 bytes"
        end
        unless requested_by.is_a?(String) && requested_by.length.between?(1, 200)
          raise ArgumentError, "#{label} requested by must contain between 1 and 200 characters"
        end

        document
      end

      def signal_status(operation, row, task_id, name, known)
        raise SignalIdempotencyConflictError.new(task_id, name) if row.fetch("status") == "conflict"

        delivery = status(operation, row.fetch("status"), known)
        log(:info, "workhorse.task.signal_processed", "Task signal processed") do
          {"workhorse.task.id" => task_id, "workhorse.signal.name" => name, "workhorse.signal.status" => delivery.to_s}
        end
        delivery
      end

      def deliver(statement, function, *parameters)
        assert_compatible
        exactly_one(@executor.rows(statement, parameters), function)
      end

      # The JSON array a policy sync sends, one object per definition the block encodes. Each
      # definition's +name+ attribute must be unique.
      def sync_document(definitions, type, label, name)
        raise ArgumentError, "definitions must be an Array of #{type.name.split("::").last}" unless
          definitions.is_a?(Array) && definitions.all?(type)
        raise ArgumentError, "#{label} definitions exceed the limit of #{MAX_POLICY_DEFINITIONS}" if
          definitions.length > MAX_POLICY_DEFINITIONS

        document = definitions.each_with_index.map do |definition, index|
          required_bytes(definition.public_send(name), MAX_NAME_BYTES, name.to_s)
          yield definition
        rescue ArgumentError => e
          raise ArgumentError, "#{label} definition #{index + 1}: #{e.message}"
        end
        names = definitions.map(&name)
        raise ArgumentError, "#{label} #{name} names must be unique" unless names.uniq.length == names.length

        Values.json(document, "#{label} definitions")
      end

      def sync_params(namespace, document, prune)
        required_bytes(namespace, MAX_NAME_BYTES, "namespace")
        params = [namespace, document, boolean(prune, "prune").to_s]
        assert_compatible
        params
      end

      def rate_limit_document(rate, label)
        raise ArgumentError, "#{label} must be a RateLimit" unless rate.is_a?(RateLimit)

        {
          "limit" => integer(rate.limit, 1..MAX_POLICY_VALUE, "#{label} limit"),
          "intervalMs" => Values.milliseconds(rate.interval, "#{label} interval", 1..MAX_RATE_INTERVAL_MS, exact: true),
          "burst" => integer(rate.burst, 1..MAX_POLICY_VALUE, "#{label} burst")
        }
      end

      # +policy+ after checking the shape and bounds PostgreSQL's retry policy accepts.
      def retry_policy(policy)
        return nil if policy.nil?
        raise ArgumentError, "retry policy must be a Hash" unless policy.is_a?(Hash)

        Values.check_json(policy, "retry policy")
        type = policy["type"]
        fields = RETRY_POLICY_FIELDS[type] or
          raise ArgumentError, "retry policy type must be fixed, exponential, or decorrelated-jitter"
        raise ArgumentError, "#{type} retry policy requires exactly type, #{fields.join(", ")}" unless
          policy.keys.sort == [*fields, "type"].sort

        fields.each do |field|
          range = (field == "multiplier") ? 1..100 : 0..MAX_DURATION_MS
          value = policy[field]
          raise ArgumentError, "retry policy #{field} must be an integer between #{range.begin} and #{range.end}" unless
            whole?(value) && range.cover?(value)
        end
        floor = policy["initialDelayMs"] || policy["baseDelayMs"]
        raise ArgumentError, "retry policy maxDelayMs must be at least #{floor}" if floor && policy["maxDelayMs"] < floor

        policy
      end

      def whole?(value) = value.is_a?(Integer) || (value.is_a?(Float) && value == value.floor)

      def integer(value, range, label)
        raise ArgumentError, "#{label} must be an Integer between #{range.begin} and #{range.end}" unless
          value.is_a?(Integer) && range.cover?(value)

        value
      end

      def fenced_write(statement, params) = @executor.fenced_rows(statement, params)

      def list(statement, names, label)
        params = [Values.text_array(names || [], label)]
        assert_compatible
        @executor.rows(statement, params)
      end

      def exactly_one(rows, function)
        return rows.first if rows.one?

        raise ArgumentError, "workhorse.#{function} returned #{rows.length} rows; expected one"
      end

      def status(operation, text, known)
        value = text.to_sym
        raise UnexpectedStatusError.new(operation, text) unless known.include?(value)

        value
      end

      def tags(values)
        return [] if values.nil?
        unless values.is_a?(Array) && values.length <= MAX_TAGS &&
            values.all? { |tag| tag.is_a?(String) && tag.length.between?(1, MAX_TAG_LENGTH) }
          raise ArgumentError, "tags must be an Array of at most #{MAX_TAGS} Strings of 1 to #{MAX_TAG_LENGTH} characters"
        end

        values
      end

      def choice(value, allowed, label)
        raise ArgumentError, "#{label} must be one of #{allowed.map(&:inspect).join(", ")}" unless
          allowed.include?(value)

        value.to_s
      end

      def boolean(value, label)
        raise ArgumentError, "#{label} must be true or false" unless [true, false].include?(value)

        value
      end

      def scope(value) = optional_bytes(value, MAX_NAME_BYTES, "scope") || "default"

      def non_empty(value) = (value.nil? || value.empty?) ? nil : value

      def required_string(value, label)
        raise ArgumentError, "#{label} must be a non-empty String" unless value.is_a?(String) && !value.empty?

        value
      end

      def optional_string(value, label)
        raise ArgumentError, "#{label} must be a String" unless value.nil? || value.is_a?(String)

        value
      end

      def required_bytes(value, max, label)
        raise ArgumentError, "#{label} must contain between 1 and #{max} UTF-8 bytes" unless
          value.is_a?(String) && value.bytesize.between?(1, max)

        value
      end

      # +value+, or nil when it is nil or empty. A String longer than +max+ UTF-8 bytes raises.
      def optional_bytes(value, max, label)
        value = non_empty(optional_string(value, label))
        raise ArgumentError, "#{label} must contain at most #{max} UTF-8 bytes" if value && value.bytesize > max

        value
      end
    end
  end
end
