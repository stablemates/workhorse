# frozen_string_literal: true

module Stablemates
  module Workhorse
    # What PostgreSQL did with one enqueue request. +outcome+ is :accepted, :replayed, :replaced,
    # :non_replaceable, or :coalesced. +reason+ says why a debounced request was :non_replaceable:
    # :incompatible_key_mode, :not_pending, or :window_elapsed_pending. It is nil for every other
    # outcome.
    EnqueueResult = Data.define(:task_id, :outcome, :reason) do
      def initialize(task_id:, outcome:, reason: nil)
        super
      end
    end

    # One request of an +enqueue_many+ batch. It carries the keywords +Queue#enqueue+ takes.
    EnqueueRequest = Data.define(
      :task_type, :payload, :queue, :priority, :concurrency_key, :budget, :run_at, :deadline,
      :execution_timeout, :max_attempts, :retry_policy, :tags, :idempotency, :debounce, :throttle,
      :dependencies, :budget_cost, :handler_version
    ) do
      def initialize(task_type:, payload:, queue: nil, priority: nil, concurrency_key: nil, budget: nil,
        run_at: nil, deadline: nil, execution_timeout: nil, max_attempts: nil,
        retry_policy: nil, tags: nil, idempotency: nil, debounce: nil, throttle: nil,
        dependencies: nil, budget_cost: nil, handler_version: nil)
        super
      end
    end

    # Builds the EnqueueRequest of a method that takes the task type and the payload as positional
    # arguments and the other enqueue options as keywords. The positional arguments are the only
    # source of both, so +task_type:+ or +payload:+ in +options+ raises ArgumentError (SM-2039).
    # Internal to the SDK.
    module PositionalRequest # :nodoc:
      POSITIONAL = {task_type: "task type", payload: "payload"}.freeze

      module_function

      def build(task_type, payload, **options)
        POSITIONAL.each do |key, label|
          next unless options.key?(key)

          raise ArgumentError, "#{key}: is not an enqueue option; pass the #{label} as the positional argument"
        end
        EnqueueRequest.new(task_type: task_type, payload: payload, **options)
      end
    end

    # Retains one canonical request under a scoped key for +ttl+ seconds.
    Idempotency = Data.define(:key, :scope, :ttl) do
      def initialize(key:, scope: "default", ttl: 86_400) = super
    end

    # Replaces a pending keyed task during a PostgreSQL-owned +window+ of seconds. +schedule+ is
    # :reset or :preserve.
    Debounce = Data.define(:key, :window, :schedule, :scope) do
      def initialize(key:, window:, schedule: :reset, scope: "default") = super
    end

    # Accepts at most one equivalent keyed task during a PostgreSQL-owned +window+ of seconds.
    Throttle = Data.define(:key, :window, :scope) do
      def initialize(key:, window:, scope: "default") = super
    end

    # Prerequisite tasks and what a dependent does when one of them ends. Each policy is :release,
    # :cancel, or :fail.
    Dependencies = Data.define(:prerequisite_task_ids, :on_success, :on_failure, :on_cancellation)

    # PostgreSQL's answer to a cancellation request. +status+ is :canceled, :cancel_requested,
    # :already_terminal, or :not_found. +state+ is the task's state, or nil when it was not found.
    CancelResult = Data.define(
      :status, :task_id, :state, :current_attempt, :requested_at, :requested_by, :reason, :finished_at
    )

    # The cleanup task to enqueue if the source task fails or is canceled.
    CompensationRequest = Data.define(:queue, :task_type, :payload, :handler_version) do
      def initialize(queue:, task_type:, payload:, handler_version: nil) = super
    end

    # A :registered or :existing cleanup and its position in registration order.
    CompensationRegistration = Data.define(:status, :position)

    # The state a live handler published and its current revision.
    TaskState = Data.define(:state, :revision)

    # A :pending, :applied, :rejected or :closed receipt. Only a closed receipt has a reason.
    TaskUpdate = Data.define(:status, :result, :reason)

    # A request from the update inbox. Only :delivered needs a decision. The request ID and
    # actor come from the receipt, not from the input.
    TaskUpdateDelivery = Data.define(:status, :request_id, :requested_by, :input)

    # PostgreSQL's disposition for a signal. +status+ is :delivered, :duplicate, :not_waiting,
    # :already_delivered, :stale, or :not_found.
    SignalDeliveryResult = Data.define(:status, :task_id, :name, :payload, :delivered_at, :delivered_by)

    # PostgreSQL's disposition for a human wait completion. +status+ is :completed, :duplicate,
    # :not_waiting, :already_completed, :stale, or :not_found.
    HumanWaitCompletionResult = Data.define(:status, :task_id, :name, :payload, :completed_at, :completed_by)

    # The task a schedule enqueues at each occurrence.
    ScheduledTask = Data.define(
      :task_type, :payload, :queue, :priority, :concurrency_key, :max_attempts, :retry_policy
    ) do
      def initialize(task_type:, payload:, queue: nil, priority: 0, concurrency_key: nil, max_attempts: nil,
        retry_policy: nil)
        super
      end
    end

    # One named schedule. +schedule+ is a cron expression or an interval PostgreSQL accepts, and
    # +catchup_policy+ is :skip, :latest, or :all.
    ScheduleDefinition = Data.define(:name, :schedule, :task, :timezone, :catchup_policy, :enabled) do
      def initialize(name:, schedule:, task:, timezone: "UTC", catchup_policy: :skip, enabled: true) = super
    end

    # A token bucket: +limit+ admissions per +interval+ seconds, with at most +burst+ in reserve.
    # PostgreSQL stores the interval in whole milliseconds.
    RateLimit = Data.define(:limit, :interval, :burst) do
      # Require at least +interval+ seconds between claims, including retries.
      def self.every(interval) = new(limit: 1, interval: interval, burst: 1)
    end

    # The concurrency limit a sync gives one queue. +max_active_per_key+ may be nil.
    ConcurrencyPolicyDefinition = Data.define(:queue, :max_active, :max_active_per_key) do
      def initialize(queue:, max_active:, max_active_per_key: nil) = super
    end

    # The rate limit a sync gives one queue. +per_key+ is a RateLimit or nil.
    RateLimitPolicyDefinition = Data.define(:queue, :rate, :per_key) do
      def initialize(queue:, rate:, per_key: nil) = super
    end

    # One named budget that tasks in any queue can name. Set +max_active+, +rate+, or both.
    BudgetDefinition = Data.define(:name, :max_active, :rate) do
      def initialize(name:, max_active: nil, rate: nil) = super
    end

    # A stored concurrency policy for one queue.
    ConcurrencyPolicy = Data.define(:namespace, :queue, :max_active, :max_active_per_key, :updated_at)

    # A stored rate limit policy for one queue. +per_key+ is a RateLimit or nil.
    RateLimitPolicy = Data.define(:namespace, :queue, :rate, :per_key, :updated_at)

    # A stored budget. +max_active+ and +rate+ may each be nil.
    Budget = Data.define(:namespace, :name, :max_active, :rate, :updated_at)

    CheckpointPermit = Data.define(:budget, :cost) do
      def initialize(budget:, cost: 1) = super
    end

    # One attempt a worker leased. PostgreSQL's fence token guards every write the attempt makes.
    ClaimedTask = Data.define(
      :id, :queue, :type, :priority, :payload, :contract_version, :result_max_bytes,
      :redact_error_details, :trace_context, :attempt, :max_attempts, :retry_policy, :deadline_at,
      :execution_timeout_ms, :attempt_timeout_at, :fence_token, :lease_expires_at
    ) do
      def self.from_row(row, queue) # :nodoc:
        new(
          id: row.fetch("task_id"), queue: queue, type: row.fetch("task_type"),
          priority: Values.parse_integer(row["priority"]), payload: Values.parse_json(row["payload"]),
          contract_version: row["contract_version"],
          result_max_bytes: Values.parse_integer(row["result_max_bytes"]),
          redact_error_details: row["redact_error_details"] == "t",
          trace_context: Values.parse_json(row["trace_context"]),
          attempt: Values.parse_integer(row["attempt"]),
          max_attempts: Values.parse_integer(row["max_attempts"]),
          retry_policy: Values.parse_json(row["retry_policy"]),
          deadline_at: Values.parse_time(row["deadline_at"]),
          execution_timeout_ms: Values.parse_integer(row["execution_timeout_ms"]),
          attempt_timeout_at: Values.parse_time(row["attempt_timeout_at"]),
          fence_token: Values.parse_integer(row["fence_token"]),
          lease_expires_at: Values.parse_time(row["lease_expires_at"])
        )
      end
    end

    # One child of +HandlerContext#run_children+. +options+ holds the keywords
    # +HandlerContext#run_child+ takes, including +cancel_with_parent+.
    ChildTaskRequest = Data.define(:name, :task_type, :payload, :options) do
      def initialize(name:, task_type:, payload:, options: {}) = super
    end

    # How one child of +HandlerContext#run_children+ ended. +status+ is :succeeded, :failed, or
    # :canceled; +result+ holds a success's result and +error+ a failure's envelope.
    ChildOutcome = Data.define(:status, :result, :error)

    # Encodes and decodes the values that cross the protocol, without coercing a non-JSON value.
    # Internal to the SDK; not part of its governed surface.
    module Values # :nodoc:
      UUID = /\A\h{8}-\h{4}-\h{4}-\h{4}-\h{12}\z/
      private_constant :UUID

      module_function

      def handler_version(value)
        valid = value.is_a?(String) && (value.ascii_only? || value.encoding == Encoding::UTF_8) &&
          value.valid_encoding? && value.bytesize.between?(1, 256) && !value.include?("\0")
        raise ArgumentError, "handler version must be a String of 1 to 256 UTF-8 bytes without NUL" unless valid

        value.dup.freeze
      end

      # A JSON document for a +jsonb+ parameter. Refuses every value that is not a JSON type.
      def json(value, label = "value")
        check_json(value, label)
        JSON.generate(value)
      end

      # The UTF-8 length of PostgreSQL's +jsonb+ text for a JSON document. That text keeps the last
      # of duplicate keys, puts a space after each +:+ and +,+, escapes strings as JSON.generate
      # does, and writes numbers in plain decimal notation without the sign of a zero. Each number
      # is measured from its own token, because jsonb keeps the scale a Float would lose.
      def jsonb_text_bytes(text)
        document_bytes(JSON.parse(text, allow_duplicate_key: true, decimal_class: NumberToken))
      end

      def document_bytes(value)
        case value
        when nil, true then 4
        when false then 5
        when String then JSON.generate(value).bytesize
        when Integer then value.to_s.bytesize
        when NumberToken then numeric_text_bytes(value.text)
        when Array then value.empty? ? 2 : value.sum { |item| document_bytes(item) } + 2 * value.size
        else
          return 2 if value.empty?

          value.sum { |key, item| JSON.generate(key).bytesize + 2 + document_bytes(item) } + 2 * value.size
        end
      end

      # numeric_out writes the integer part without leading zeros, or a single zero, and as many
      # fraction digits as the token had after its decimal point, shifted by the exponent.
      def numeric_text_bytes(token)
        sign, integer, fraction, exponent = NUMBER.match(token).captures
        exponent = exponent ? Integer(exponent, 10) : 0
        digits = integer + fraction.to_s
        significant = digits.sub(/\A0+/, "")
        point = integer.size + exponent - (digits.size - significant.size)
        scale = [0, fraction.to_s.size - exponent].max
        integer_bytes = significant.empty? ? 1 : [1, point].max
        sign_bytes = (sign.empty? || significant.empty?) ? 0 : 1
        sign_bytes + integer_bytes + (scale.positive? ? 1 + scale : 0)
      end

      def check_json(value, label)
        case value
        when String, Integer, true, false, nil then nil
        when Float
          raise ArgumentError, "#{label} contains a non-finite number" unless value.finite?
        when Array then value.each { |item| check_json(item, label) }
        when Hash
          value.each do |key, item|
            raise ArgumentError, "#{label} object keys must be Strings" unless key.is_a?(String)

            check_json(item, label)
          end
        else
          raise ArgumentError, "#{label} contains #{value.class}, which is not a JSON value"
        end
      end

      # A lowercase task ID, or ArgumentError before any statement runs.
      def task_id(value, label = "task ID")
        raise ArgumentError, "#{label} must be a UUID String" unless value.is_a?(String) && UUID.match?(value)

        value.downcase
      end

      # Whole milliseconds from a finite Numeric count of seconds, within +range+ milliseconds.
      # An ActiveSupport::Duration is Numeric and converts the same way. An endless +range+ has
      # only a lower limit.
      def milliseconds(value, label, range, exact: false)
        milliseconds = exact_milliseconds(value) if exact
        milliseconds ||= whole_milliseconds(value)
        return milliseconds if milliseconds && range.cover?(milliseconds)

        limits = range.end.nil? ? "of at least #{seconds(range.begin)}" :
          "between #{seconds(range.begin)} and #{seconds(range.end)}"
        raise ArgumentError, "#{label} must be a finite Numeric count of seconds #{limits}"
      end

      def exact_milliseconds(value)
        return nil if !value.is_a?(Numeric) || value.is_a?(Float) || !value.real?

        (value.to_r * 1000).round(half: :up)
      rescue NoMethodError, RangeError
        nil
      end

      def whole_milliseconds(value)
        return nil unless value.is_a?(Numeric)

        seconds = value.to_f
        seconds.finite? ? (seconds * 1000).round : nil
      rescue RangeError, NoMethodError
        nil
      end

      # Seconds from whole milliseconds: an Integer when exact, otherwise a Float.
      def seconds(milliseconds) = (milliseconds % 1000).zero? ? milliseconds / 1000 : milliseconds / 1000.0

      # The protocol's timestamp text for a Time.
      def timestamp(value, label)
        raise ArgumentError, "#{label} must be a Time" unless value.is_a?(Time)

        value.getutc.strftime("%Y-%m-%dT%H:%M:%S.%LZ")
      end

      def text_array(values, label)
        raise ArgumentError, "#{label} must be an Array of Strings" unless
          values.is_a?(Array) && values.all?(String)

        TEXT_ARRAY_ENCODER.encode(values)
      end

      def parse_json(text) = text.nil? ? nil : JSON.parse(text)

      def parse_integer(text) = text.nil? ? nil : Integer(text, 10)

      def parse_boolean(text) = text.nil? ? nil : text == "t"

      def parse_time(text) = text.nil? ? nil : TIMESTAMP_DECODER.decode(text)

      def parse_text_array(text) = text.nil? ? nil : TEXT_ARRAY_DECODER.decode(text)

      # A JSON number's token, which JSON.parse keeps as text in place of a Float.
      NumberToken = Struct.new(:text)
      NUMBER = /\A(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?\z/
      TEXT_ARRAY_ENCODER = PG::TextEncoder::Array.new
      TEXT_ARRAY_DECODER = PG::TextDecoder::Array.new
      TIMESTAMP_DECODER = PG::TextDecoder::TimestampWithTimeZone.new
      private_constant :NumberToken, :NUMBER, :TEXT_ARRAY_ENCODER, :TEXT_ARRAY_DECODER, :TIMESTAMP_DECODER
    end
  end
end
