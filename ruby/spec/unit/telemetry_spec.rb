# frozen_string_literal: true

require "opentelemetry"
require "spec_helper"

RSpec.describe "The workhorse.handler span" do
  # Records the parent context each span starts from.
  let(:tracer) do
    Class.new(OpenTelemetry::Trace::Tracer) do
      attr_reader :parents

      def initialize
        super
        @parents = {}
      end

      def start_span(name, with_parent: nil, **)
        @parents[name] = OpenTelemetry::Trace.current_span(with_parent).context
        OpenTelemetry::Trace.non_recording_span(OpenTelemetry::Trace::SpanContext.new)
      end
    end.new
  end

  let(:unrelated) { OpenTelemetry::Trace.non_recording_span(OpenTelemetry::Trace::SpanContext.new) }

  before { allow(W::Telemetry).to receive(:tracer).and_return(tracer) }

  def under_unrelated_span(&block)
    OpenTelemetry::Trace.with_span(unrelated, &block)
  end

  it "starts a new trace for a task without a stored trace context" do
    under_unrelated_span { W::Telemetry.span("workhorse.handler", {}, trace_context: nil, consumer: true) { nil } }
    expect(tracer.parents.fetch("workhorse.handler")).not_to be_valid
  end

  it "parents a task with a stored trace context to that context" do
    stored = {"traceparent" => "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}
    under_unrelated_span { W::Telemetry.span("workhorse.handler", {}, trace_context: stored, consumer: true) { nil } }
    parent = tracer.parents.fetch("workhorse.handler")
    expect(parent.hex_trace_id).to eq("4bf92f3577b34da6a3ce929d0e0e4736")
    expect(parent.hex_span_id).to eq("00f067aa0ba902b7")
  end

  it "leaves an internal span parented to the current span" do
    under_unrelated_span { W::Telemetry.span("workhorse.claim", {}) { nil } }
    expect(tracer.parents.fetch("workhorse.claim")).to eq(unrelated.context)
  end
end

RSpec.describe "The worker instruments" do
  # The kind, unit, and description of each instrument in api/telemetry.txt.
  let(:contract) do
    text = File.read(File.expand_path("../../../api/telemetry.txt", __dir__))
    rows = text.split("## Instruments", 2).last.split("## Spans", 2).first.lines
    rows.map { |line| line.split(/\s+/, 4).map(&:strip) }
      .select { |row| row.size == 4 && row.first.start_with?("workhorse.") }
      .to_h { |name, kind, unit, description| [name, [kind.to_sym, description, unit]] }
  end

  it "match the kind, unit, and description in api/telemetry.txt" do
    W::Telemetry.const_get(:INSTRUMENTS).each do |name, declared|
      expect(declared).to eq(contract.fetch(name)), name
    end
  end
end

# TypeScript counts each cancel_v1 result of Queue.cancel in workhorse.tasks.cancellation, and its
# dashboard calls the queue. The Ruby dashboard runs cancel_v1 itself, so it counts the same result.
RSpec.describe "The workhorse.tasks.cancellation counter" do
  task = "0190a6f8-0000-7000-8000-000000000001"

  let(:counts) { [] }
  let(:cancel_row) do
    {"current_attempt" => "1", "requested_at" => nil, "requested_by" => nil, "reason" => nil, "finished_at" => nil}
  end

  before do
    allow(W::Telemetry).to receive(:add).and_call_original
    allow(W::Telemetry).to receive(:add).with("workhorse.tasks.cancellation", any_args) do |_, amount, attributes|
      counts << [amount, attributes]
    end
  end

  def queue(row)
    answer = cancel_row.merge(row)
    W::Queue.new(FakeExecutor.new { [answer] })
  end

  it "counts each queue cancel result by its durable status" do
    queue("status" => "canceled", "state" => "canceled").cancel(task, requested_by: nil)
    queue("status" => "cancel_requested", "state" => "active").cancel(task, requested_by: nil)
    queue("status" => "not_found", "state" => nil).cancel(task, requested_by: nil)

    expect(counts).to eq(%w[canceled cancel_requested not_found].map { |status|
      [1, {"workhorse.cancellation.status" => status}]
    })
  end

  it "counts each dashboard cancel result by its durable status" do
    backend = lambda do |row|
      answer = cancel_row.merge(row)
      W::Dashboard.const_get(:Backend).new(FakeExecutor.new { [answer] }, environment: "test",
        configured_workers: [], maintenance_loops: {}, read_only: false, statement_timeout_ms: 1_000)
    end
    backend.call("status" => "canceled", "state" => "canceled").send(:cancel_task, {"id" => task, "audit" => {}}, "operator")
    expect { backend.call("status" => "not_found", "state" => nil).send(:cancel_task, {"id" => task, "audit" => {}}, "operator") }
      .to raise_error(W::Dashboard::RpcError)

    expect(counts).to eq(%w[canceled not_found].map { |status| [1, {"workhorse.cancellation.status" => status}] })
  end

  it "counts a status of a newer protocol before it rejects the result, as TypeScript does" do
    expect { queue("status" => "future_status", "state" => nil).cancel(task, requested_by: nil) }
      .to raise_error(W::UnexpectedStatusError)

    expect(counts).to eq([[1, {"workhorse.cancellation.status" => "future_status"}]])
  end

  it "keeps the cancel result when the meter fails" do
    allow(W::Telemetry).to receive(:add).with("workhorse.tasks.cancellation", any_args).and_raise("meter failed")

    expect(queue("status" => "canceled", "state" => "canceled").cancel(task, requested_by: nil).status).to eq(:canceled)
  end
end

# SM-2106: TypeScript and the JVM count each enqueue_many_v1 result in
# workhorse.tasks.enqueue.outcomes, by queue and outcome, and each accepted request in
# workhorse.tasks.enqueued, by queue and task type.
RSpec.describe "The enqueue counters" do
  task = "0190a6f8-0000-7000-8000-000000000001"

  let(:counts) { [] }

  before do
    allow(W::Telemetry).to receive(:add).and_call_original
    %w[workhorse.tasks.enqueue.outcomes workhorse.tasks.enqueued].each do |name|
      allow(W::Telemetry).to receive(:add).with(name, any_args) do |_, amount, attributes|
        counts << [name, amount, attributes]
      end
    end
  end

  it "counts each outcome by queue, and each accepted request by queue and task type" do
    outcomes = %w[accepted replayed replaced non_replaceable coalesced accepted]
    rows = outcomes.each_with_index.map do |outcome, index|
      {"ordinal" => (index + 1).to_s, "task_id" => task, "outcome" => outcome,
       "reason" => (outcome == "non_replaceable") ? "not_pending" : nil}
    end
    requests = outcomes.each_index.map do |index|
      W::EnqueueRequest.new(task_type: "send-#{index}", payload: {}, queue: index.zero? ? "" : "billing")
    end
    # The level of the logger does not change the counts.
    logger = RecordingLogger.new.tap { |recording| recording.level = Logger::WARN }
    W::Queue.new(FakeExecutor.new { rows }, default_queue: "mail", logger: logger).enqueue_many(requests)

    expect(counts).to eq([
      ["workhorse.tasks.enqueue.outcomes", 1, {"workhorse.queue.name" => "mail", "workhorse.enqueue.outcome" => "accepted"}],
      ["workhorse.tasks.enqueued", 1, {"workhorse.queue.name" => "mail", "workhorse.task.type" => "send-0"}],
      *%w[replayed replaced non_replaceable coalesced accepted].map { |outcome|
        ["workhorse.tasks.enqueue.outcomes", 1, {"workhorse.queue.name" => "billing", "workhorse.enqueue.outcome" => outcome}]
      },
      ["workhorse.tasks.enqueued", 1, {"workhorse.queue.name" => "billing", "workhorse.task.type" => "send-5"}]
    ])
  end

  it "counts nothing for a batch that PostgreSQL rejects as invalid" do
    queue = W::Queue.new(FakeExecutor.new { [{"ordinal" => "1", "task_id" => task, "outcome" => "levitated", "reason" => nil}] })

    expect { queue.enqueue("send", {}) }.to raise_error(W::UnexpectedStatusError)
    expect(counts).to eq([])
  end

  it "keeps the enqueue result when the meter fails" do
    allow(W::Telemetry).to receive(:add).with("workhorse.tasks.enqueue.outcomes", any_args).and_raise("meter failed")
    allow(W::Telemetry).to receive(:add).with("workhorse.tasks.enqueued", any_args).and_raise("meter failed")
    queue = W::Queue.new(FakeExecutor.new { [{"ordinal" => "1", "task_id" => task, "outcome" => "accepted", "reason" => nil}] })

    expect(queue.enqueue("send", {}).outcome).to eq(:accepted)
  end
end

# TypeScript counts each redrive_v1 result of Admin.redrive and each redrive_many_v1 row of
# Admin.redriveMany in workhorse.tasks.redrive, and its dashboard calls the admin. The Ruby
# dashboard calls its admin too, so it counts the same result.
RSpec.describe "The workhorse.tasks.redrive counter" do
  task = "0190a6f8-0000-7000-8000-000000000001"
  audit = W::AdminAudit.new("operator", "redrive metric", "request-1")

  let(:counts) { [] }

  before do
    allow(W::Telemetry).to receive(:add).and_call_original
    allow(W::Telemetry).to receive(:add).with("workhorse.tasks.redrive", any_args) do |_, amount, attributes|
      counts << [amount, attributes]
    end
  end

  def redrive_row(status)
    {"status" => status, "source_task_id" => "0190a6f8-0000-7000-8000-000000000002", "target_task_id" => nil,
     "source_state" => nil, "target_state" => nil, "requested_at" => nil,
     "source_finished_at_cursor" => nil, "has_more" => "f"}
  end

  def admin(*statuses)
    W::Admin.new(FakeExecutor.new { statuses.map { |status| redrive_row(status) } })
  end

  it "counts each single redrive result by its durable status" do
    admin("not_found").redrive(task, audit: audit)
    admin("not_failed").redrive(task, audit: audit)

    expect(counts).to eq([[1, {"workhorse.redrive.status" => "not_found"}],
      [1, {"workhorse.redrive.status" => "not_failed"}]])
  end

  it "counts each status of a bulk redrive once, with the number of its rows" do
    admin("redriven", "replayed", "redriven").redrive_many(audit: audit, dry_run: true)
    admin.redrive_many(audit: audit)

    expect(counts).to eq([[2, {"workhorse.redrive.status" => "redriven"}],
      [1, {"workhorse.redrive.status" => "replayed"}]])
  end

  it "counts a status of a newer protocol before it rejects the result, as TypeScript does" do
    expect { admin("future_status").redrive(task, audit: audit) }.to raise_error(W::UnexpectedStatusError)
    expect { admin("redriven", "future_status").redrive_many(audit: audit) }.to raise_error(W::UnexpectedStatusError)

    expect(counts).to eq([[1, {"workhorse.redrive.status" => "future_status"}],
      [1, {"workhorse.redrive.status" => "redriven"}], [1, {"workhorse.redrive.status" => "future_status"}]])
  end

  it "counts each dashboard redrive result through the admin" do
    backend = lambda do |*statuses|
      W::Dashboard.const_get(:Backend).new(FakeExecutor.new { statuses.map { |status| redrive_row(status) } },
        environment: "test", configured_workers: [], maintenance_loops: {}, read_only: false,
        statement_timeout_ms: 1_000)
    end
    input = {"id" => task, "audit" => {"reason" => "test", "requestId" => "request-1"}}
    expect { backend.call("not_found").send(:redrive_task, input, "operator") }.to raise_error(W::Dashboard::RpcError)
    backend.call("redriven", "redriven").send(:redrive_dead_letters, {"audit" => input["audit"]}, "operator")

    expect(counts).to eq([[1, {"workhorse.redrive.status" => "not_found"}],
      [2, {"workhorse.redrive.status" => "redriven"}]])
  end

  it "keeps the redrive result when the meter fails" do
    allow(W::Telemetry).to receive(:add).with("workhorse.tasks.redrive", any_args).and_raise("meter failed")

    expect(admin("not_found").redrive(task, audit: audit).status).to eq(:not_found)
    expect(admin("redriven").redrive_many(audit: audit).results.map(&:status)).to eq([:redriven])
  end
end

# A Logger that keeps each record that Telemetry.log writes as [severity, event, body, attributes].
class RecordingLogger < Logger
  LEVELS = {Logger::DEBUG => :debug, Logger::INFO => :info, Logger::WARN => :warn, Logger::ERROR => :error}.freeze

  attr_reader :records

  def initialize
    super(nil)
    self.level = Logger::DEBUG
    @records = Concurrent::Array.new
  end

  def add(severity, message = nil, progname = nil)
    text = message || (block_given? ? yield : progname)
    match = /\A(?<event>\S+): (?<body>.*?)(?: (?<attributes>\{.*\}))?\z/m.match(text)
    @records << [LEVELS.fetch(severity), match[:event], match[:body],
      match[:attributes] ? JSON.parse(match[:attributes]) : {}]
    true
  end

  def named(event) = records.select { |record| record[1] == event }
end

# Each worker log event of the TypeScript union WorkhorseLogEvent, with the name, severity, body,
# and attributes of TypeScript (docs/architecture/telemetry.md, "Structured logs").
RSpec.describe "The worker log events" do
  task = "0190a6f8-0000-7000-8000-000000000001"
  target = "0190a6f8-0000-7000-8000-000000000002"
  audit = W::AdminAudit.new("operator", "investigating", "request-1")

  cancel_row = {"current_attempt" => "1", "requested_at" => nil, "requested_by" => nil, "reason" => nil,
                "finished_at" => nil}

  let(:logger) { RecordingLogger.new }

  describe "of the queue" do
    def queue(logger, &) = W::Queue.new(FakeExecutor.new(&), default_queue: "mail", logger: logger)

    it "writes one debug event for each enqueue outcome" do
      outcomes = {
        "accepted" => ["workhorse.task.enqueued", "Task enqueued", nil],
        "replayed" => ["workhorse.task.enqueue_replayed", "Idempotent enqueue replayed", nil],
        "replaced" => ["workhorse.task.debounced", "Pending task replaced", nil],
        "non_replaceable" => ["workhorse.task.debounce_rejected", "Debounced task not replaceable", "not_pending"],
        "coalesced" => ["workhorse.task.throttled", "Throttled enqueue coalesced", nil]
      }
      rows = outcomes.each_with_index.map do |(outcome, (_, _, reason)), index|
        {"ordinal" => (index + 1).to_s, "task_id" => task, "outcome" => outcome, "reason" => reason}
      end
      requests = outcomes.size.times.map do |index|
        W::EnqueueRequest.new(task_type: "send", payload: {}, queue: index.zero? ? nil : "billing")
      end
      queue(logger) { rows }.enqueue_many(requests)

      expect(logger.records).to eq(outcomes.values.each_with_index.map { |(event, body, _), index|
        [:debug, event, body, {"workhorse.task.id" => task, "workhorse.task.type" => "send",
                               "workhorse.queue.name" => index.zero? ? "mail" : "billing"}]
      })
    end

    it "builds no record when the logger level is above the event" do
      logger.level = Logger::WARN
      enqueued = [{"ordinal" => "1", "task_id" => task, "outcome" => "accepted", "reason" => nil}]
      queue(logger) { enqueued }.enqueue("send", {})
      queue(logger) { [cancel_row.merge("status" => "canceled", "state" => "canceled")] }.cancel(task, requested_by: nil)

      expect(logger.records).to eq([])
    end

    it "writes workhorse.task.cancellation_processed at info" do
      queue(logger) { [cancel_row.merge("status" => "canceled", "state" => "canceled")] }.cancel(task, requested_by: "ops",
        reason: "secret reason")
      queue(logger) { [cancel_row.merge("status" => "not_found", "state" => nil)] }.cancel(task, requested_by: nil)

      expect(logger.records).to eq([
        [:info, "workhorse.task.cancellation_processed", "Task cancellation processed",
          {"workhorse.task.id" => task, "workhorse.task.state" => "canceled", "workhorse.operation.status" => "canceled"}],
        [:info, "workhorse.task.cancellation_processed", "Task cancellation processed",
          {"workhorse.task.id" => task, "workhorse.task.state" => "not_found", "workhorse.operation.status" => "not_found"}]
      ])
    end

    it "writes workhorse.task.signal_processed and workhorse.task.human_wait_processed at info" do
      queue(logger) { [{"status" => "delivered", "payload" => nil, "delivered_at" => nil, "delivered_by" => nil}] }.send_signal(task, "go", {"secret" => 1}, idempotency_key: "k",
        requested_by: "ops")
      queue(logger) { [{"status" => "completed", "result" => nil, "completed_at" => nil, "completed_by" => nil}] }.complete_human_wait(task, "review", {"secret" => 1},
        idempotency_key: "k", requested_by: "ann")

      expect(logger.records).to eq([
        [:info, "workhorse.task.signal_processed", "Task signal processed",
          {"workhorse.task.id" => task, "workhorse.signal.name" => "go", "workhorse.signal.status" => "delivered"}],
        [:info, "workhorse.task.human_wait_processed", "Human wait completion processed",
          {"workhorse.task.id" => task, "workhorse.human_wait.name" => "review",
           "workhorse.human_wait.status" => "completed"}]
      ])
    end

    it "writes the inbox signal status without the payload or the handler version" do
      queue(logger) { [{"status" => "accepted"}] }.send_inbox_signal(task, "updates", {"secret" => 1},
        idempotency_key: "k", requested_by: "ops", expected_handler_version: "inbox-v1")
      expect(logger.records).to eq([
        [:info, "workhorse.task.signal_processed", "Task signal processed",
          {"workhorse.task.id" => task, "workhorse.signal.name" => "updates", "workhorse.signal.status" => "accepted"}]
      ])
    end

    it "writes no signal or human wait event for an idempotency conflict" do
      subject = queue(logger) { [{"status" => "conflict"}] }
      expect { subject.send_signal(task, "go", {}, idempotency_key: "k", requested_by: "ops") }
        .to raise_error(W::SignalIdempotencyConflictError)
      expect {
        subject.send_inbox_signal(task, "go", {}, idempotency_key: "k", requested_by: "ops",
          expected_handler_version: "inbox-v1")
      }.to raise_error(W::SignalIdempotencyConflictError)
      expect { subject.complete_human_wait(task, "review", {}, idempotency_key: "k", requested_by: "ann") }
        .to raise_error(W::HumanWaitIdempotencyConflictError)
      expect(logger.records).to be_empty
    end

    it "writes the cancel, signal, and human wait events from a dashboard action" do
      rows = {
        W::SqlCatalogue::CANCEL_V1 => cancel_row.merge("status" => "not_found", "state" => nil),
        W::SqlCatalogue::SEND_SIGNAL_V2 => {"status" => "delivered", "payload" => nil, "delivered_at" => nil,
                                            "delivered_by" => nil},
        W::SqlCatalogue::COMPLETE_HUMAN_WAIT_V1 => {"status" => "conflict", "result" => nil, "completed_at" => nil,
                                                    "completed_by" => nil}
      }
      backend = W::Dashboard.const_get(:Backend).new(FakeExecutor.new { |sql, _params| [rows.fetch(sql)] }, environment: "test",
        configured_workers: [], maintenance_loops: {}, read_only: false, statement_timeout_ms: 1_000, logger: logger)
      expect { backend.send(:cancel_task, {"id" => task, "audit" => {}}, "operator") }
        .to raise_error(W::Dashboard::RpcError)
      backend.send(:signal_task, {"id" => task, "name" => "go", "payload" => {"secret" => 1}, "idempotencyKey" => "k"},
        "operator")
      backend.send(:complete_human_wait, {"id" => task, "name" => "review", "result" => {"secret" => 1},
                                          "idempotencyKey" => "k"}, "operator")

      expect(logger.records).to eq([
        [:info, "workhorse.task.cancellation_processed", "Task cancellation processed",
          {"workhorse.task.id" => task, "workhorse.task.state" => "not_found", "workhorse.operation.status" => "not_found"}],
        [:info, "workhorse.task.signal_processed", "Task signal processed",
          {"workhorse.task.id" => task, "workhorse.signal.name" => "go", "workhorse.signal.status" => "delivered"}]
      ])
    end

    it "writes workhorse.schedules.synchronized at info" do
      definition = W::ScheduleDefinition.new(name: "nightly", schedule: "0 3 * * *",
        task: W::ScheduledTask.new(task_type: "report", payload: {}))
      queue(logger).sync_schedules("reports", [definition, definition.with(name: "hourly")])

      expect(logger.records).to eq([[:info, "workhorse.schedules.synchronized", "Recurring schedules synchronized",
        {"workhorse.schedule.namespace" => "reports", "workhorse.schedule.count" => 2}]])
    end

    it "logs nothing without a logger" do
      expect { W::Queue.new(FakeExecutor.new { [cancel_row.merge("status" => "canceled", "state" => "canceled")] }).cancel(task, requested_by: nil) }
        .not_to output.to_stderr
    end
  end

  describe "of the admin client" do
    def admin(logger, &) = W::Admin.new(FakeExecutor.new(&), logger: logger)

    it "writes the queue administration events at info" do
      admin(logger).pause_queue("mail", audit: audit)
      admin(logger).resume_queue("mail", audit: audit)
      admin(logger) { [{"tier" => "fast"}] }.set_queue_tier("mail", :fast, audit: audit)
      admin(logger) { [{"deleted_count" => "4"}] }.purge_queue("mail", audit: audit)

      expect(logger.records).to eq([
        [:info, "workhorse.queue.paused", "Queue paused", {"workhorse.queue.name" => "mail"}],
        [:info, "workhorse.queue.resumed", "Queue resumed", {"workhorse.queue.name" => "mail"}],
        [:info, "workhorse.queue.tier_set", "Queue tier set", {"workhorse.queue.name" => "mail", "workhorse.queue.tier" => "fast"}],
        [:info, "workhorse.queue.purged", "Queue purged", {"workhorse.queue.name" => "mail", "workhorse.task.count" => 4}]
      ])
    end

    it "writes the redrive events at info" do
      redriven = {"status" => "redriven", "source_task_id" => task, "target_task_id" => target, "source_state" => "failed",
                  "target_state" => "ready", "requested_at" => nil}
      missing = redriven.merge("status" => "not_found", "target_task_id" => nil, "target_state" => nil)
      admin(logger) { [redriven] }.redrive(task, audit: audit)
      admin(logger) { [missing] }.redrive(task, audit: audit)
      admin(logger) { [redriven.merge("has_more" => "f"), missing.merge("has_more" => "f")] }
        .redrive_many(audit: audit, dry_run: true)

      expect(logger.records).to eq([
        [:info, "workhorse.task.redrive_processed", "Dead-letter task redrive processed",
          {"workhorse.task.id" => task, "workhorse.redrive.target_task_id" => target, "workhorse.operation.status" => "redriven"}],
        [:info, "workhorse.task.redrive_processed", "Dead-letter task redrive processed",
          {"workhorse.task.id" => task, "workhorse.redrive.target_task_id" => "none", "workhorse.operation.status" => "not_found"}],
        [:info, "workhorse.tasks.redrive_processed", "Dead-letter task redrive batch processed",
          {"workhorse.task.count" => 2, "workhorse.redrive.dry_run" => true}]
      ])
    end

    it "writes workhorse.worker.paused and workhorse.worker.resumed for a registered worker" do
      row = {"worker_id" => "w1", "paused" => "t", "paused_by" => "operator", "paused_reason" => "investigating",
             "paused_at" => nil, "last_heartbeat_at" => nil}
      admin(logger) { [row] }.set_worker_paused("w1", true, audit: audit)
      admin(logger) { [row.merge("paused" => "f")] }.set_worker_paused("w1", false, audit: audit)
      admin(logger) { [] }.set_worker_paused("w2", true, audit: audit)

      expect(logger.records).to eq([
        [:info, "workhorse.worker.paused", "Worker paused", {"workhorse.worker.id" => "w1"}],
        [:info, "workhorse.worker.resumed", "Worker resumed", {"workhorse.worker.id" => "w1"}]
      ])
    end
  end

  describe "of the worker" do
    pool_class = Class.new(FakeExecutor) do
      def size = 3

      def with(&) = FakeHeartbeatConnection.lend(&)
    end

    def worker(pool, **options)
      W::Worker.new(pool, queues: %w[mail billing], worker_name: "log-worker", concurrency: 2, polling_only: true,
        logger: logger, **options)
    end

    it "writes workhorse.handler.registered at debug for each handler" do
      subject = worker(pool_class.new)
      subject.handle("send") { nil }
      subject.handle_batch("digest", max_size: 2, linger: 0.25) { |items| items.map { {status: :succeeded, result: nil} } }

      expect(logger.named("workhorse.handler.registered")).to eq([
        [:debug, "workhorse.handler.registered", "Task handler registered",
          {"workhorse.worker.id" => subject.worker_id, "workhorse.task.type" => "send"}],
        [:debug, "workhorse.handler.registered", "Batch task handler registered",
          {"workhorse.worker.id" => subject.worker_id, "workhorse.task.type" => "digest", "workhorse.handler.batch.max_size" => 2,
           "workhorse.handler.batch.linger_ms" => 250}]
      ])
    end

    it "writes workhorse.worker.registered only on the first registration and on a change of state" do
      paused = "f"
      pool = pool_class.new { |sql, _params| (sql == W::SqlCatalogue::REGISTER_WORKER_V2) ? [{"paused" => paused}] : [] }
      subject = worker(pool)
      subject.instance_variable_set(:@instance_id, "instance-1")
      3.times { subject.send(:refresh_registration, force: true) }
      paused = "t"
      2.times { subject.send(:refresh_registration, force: true) }
      subject.instance_variable_set(:@draining, true)
      subject.send(:refresh_registration, force: true)

      base = {"workhorse.worker.id" => subject.worker_id, "workhorse.worker.queues" => %w[mail billing],
              "workhorse.worker.concurrency" => 2, "workhorse.worker.active_slots" => 0}
      expect(pool.statements.count { |sql, _| sql == W::SqlCatalogue::REGISTER_WORKER_V2 }).to eq(6)
      expect(logger.named("workhorse.worker.registered")).to eq([
        [:debug, "workhorse.worker.registered", "Worker registration changed",
          base.merge("workhorse.worker.draining" => false, "workhorse.worker.paused" => false)],
        [:debug, "workhorse.worker.registered", "Worker registration changed",
          base.merge("workhorse.worker.draining" => false, "workhorse.worker.paused" => true)],
        [:debug, "workhorse.worker.registered", "Worker registration changed",
          base.merge("workhorse.worker.draining" => true, "workhorse.worker.paused" => true)]
      ])
    end

    it "writes workhorse.worker.registered again after a deregistration" do
      pool = pool_class.new do |sql, _params|
        case sql
        when W::SqlCatalogue::REGISTER_WORKER_V2 then [{"paused" => "f"}]
        when W::SqlCatalogue::DEREGISTER_WORKER_V2 then [{"deregistered" => "t"}]
        else []
        end
      end
      subject = worker(pool)
      subject.instance_variable_set(:@instance_id, "instance-1")
      subject.send(:refresh_registration, force: true)
      subject.send(:deregister, "instance-1")
      subject.send(:refresh_registration, force: true)

      expect(logger.named("workhorse.worker.registered").size).to eq(2)
    end

    it "writes workhorse.worker.deregistered at debug with the result of PostgreSQL" do
      deregistered = "t"
      pool = pool_class.new do |sql, _params|
        case sql
        when W::SqlCatalogue::REGISTER_WORKER_V2 then [{"paused" => "f"}]
        when W::SqlCatalogue::DEREGISTER_WORKER_V2 then [{"deregistered" => deregistered}]
        else []
        end
      end
      subject = worker(pool)
      subject.instance_variable_set(:@instance_id, "instance-1")
      subject.send(:refresh_registration, force: true)
      subject.send(:deregister, "instance-1")
      deregistered = "f"
      subject.send(:refresh_registration, force: true)
      subject.send(:deregister, "instance-1")

      expect(logger.named("workhorse.worker.deregistered")).to eq([
        [:debug, "workhorse.worker.deregistered", "Worker deregistered",
          {"workhorse.worker.id" => subject.worker_id, "workhorse.worker.deregistered" => true}],
        [:debug, "workhorse.worker.deregistered", "Worker deregistered",
          {"workhorse.worker.id" => subject.worker_id, "workhorse.worker.deregistered" => false}]
      ])
    end

    it "writes workhorse.worker.registration_failed with the queues and the error type" do
      pool = pool_class.new { |sql, _params| raise "never-log-this" if sql == W::SqlCatalogue::REGISTER_WORKER_V2 }
      subject = worker(pool, on_registration_error: ->(_error) {})
      subject.instance_variable_set(:@instance_id, "instance-1")
      subject.send(:refresh_registration, force: true)

      expect(logger.named("workhorse.worker.registration_failed")).to eq([
        [:info, "workhorse.worker.registration_failed", "Worker registration failed",
          {"workhorse.worker.id" => subject.worker_id, "workhorse.worker.queues" => %w[mail billing],
           "error.type" => "RuntimeError"}]
      ])
      expect(logger.records.join).not_to include("never-log-this")
    end

    it "writes a remote pause and resume with the queues of the worker" do
      paused = "f"
      pool = pool_class.new { |sql, _params| (sql == W::SqlCatalogue::REGISTER_WORKER_V2) ? [{"paused" => paused}] : [] }
      subject = worker(pool)
      subject.instance_variable_set(:@instance_id, "instance-1")
      subject.send(:refresh_registration, force: true)
      paused = "t"
      subject.send(:refresh_registration, force: true)
      paused = "f"
      subject.send(:refresh_registration, force: true)

      attributes = {"workhorse.worker.id" => subject.worker_id, "workhorse.worker.queues" => %w[mail billing]}
      expect(logger.named("workhorse.worker.paused")).to eq([
        [:info, "workhorse.worker.paused", "Worker paused remotely", attributes]
      ])
      expect(logger.named("workhorse.worker.resumed")).to eq([
        [:info, "workhorse.worker.resumed", "Worker resumed remotely", attributes]
      ])
    end

    it "writes workhorse.task.claimed with the queue of the task" do
      claimed = Struct.new(:id, :type, :attempt, :queue).new(task, "send", 1, "mail")
      subject = worker(pool_class.new)
      subject.send(:record_claimed, "mail", Process.clock_gettime(Process::CLOCK_MONOTONIC), [claimed])

      expect(logger.named("workhorse.task.claimed")).to eq([
        [:debug, "workhorse.task.claimed", "Task claimed",
          {"workhorse.worker.id" => subject.worker_id, "workhorse.task.id" => task, "workhorse.task.type" => "send",
           "workhorse.task.attempt" => 1, "workhorse.queue.name" => "mail"}]
      ])
    end

    it "writes workhorse.maintenance.completed for each background routine that changed rows or failed" do
      routines = [
        {"phase" => "history_retention", "rows_affected" => "4", "duration_ms" => "1", "skipped_lock" => "f",
         "error" => nil},
        {"phase" => "stat_rollup", "rows_affected" => "0", "duration_ms" => "1", "skipped_lock" => "f", "error" => nil},
        {"phase" => "terminal_storage", "rows_affected" => "0", "duration_ms" => "1", "skipped_lock" => "f",
         "error" => "{\"message\":\"never-log-this\"}"}
      ]
      pool = pool_class.new { |sql, _params| (sql == W::SqlCatalogue::RUN_MAINTENANCE_V1) ? routines : [] }
      subject = worker(pool, disable_registry: true)
      subject.send(:run_maintenance_pass, Process.clock_gettime(Process::CLOCK_MONOTONIC) + 1e6)

      expect(logger.named("workhorse.maintenance.completed")).to eq([["history_retention", 4], ["terminal_storage", 0]].map { |phase, rows|
        [:info, "workhorse.maintenance.completed", "Maintenance phase completed",
          {"workhorse.worker.id" => subject.worker_id, "workhorse.maintenance.operation" => "background_routines",
           "workhorse.maintenance.phase" => phase, "workhorse.maintenance.rows_affected" => rows,
           "workhorse.maintenance.skipped_lock" => false}]
      })
      expect(logger.records.join).not_to include("never-log-this")
    end

    it "writes workhorse.worker.started and workhorse.worker.stopped for a run only" do
      subject = worker(FakeLendingPool.new, poll_interval: 0.01, disable_registry: true, heartbeat: 0.1)
      subject.run_once
      expect(logger.named("workhorse.worker.started")).to eq([])
      expect(logger.named("workhorse.worker.stopped")).to eq([])

      runner = Thread.new { subject.run }
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 10
      started = -> { logger.named("workhorse.worker.started").any? }
      sleep 0.01 until started.call || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
      subject.stop
      runner.join(10)

      queues = {"workhorse.worker.id" => subject.worker_id, "workhorse.worker.queues" => %w[mail billing]}
      expect(logger.named("workhorse.worker.started")).to eq([
        [:info, "workhorse.worker.started", "Worker started", queues.merge("workhorse.worker.concurrency" => 2)]
      ])
      expect(logger.named("workhorse.worker.stopped")).to eq([
        [:info, "workhorse.worker.stopped", "Worker stopped", queues.merge("workhorse.worker.active_slots" => 0)]
      ])
    end

    it "writes no workhorse.worker.stopped for a run that fails, as TypeScript does" do
      subject = worker(FakeLendingPool.new, poll_interval: 0.01, disable_registry: true, heartbeat: 0.1)
      subject.define_singleton_method(:dispatch) { |*| raise "loop failure" }

      expect { subject.run }.to raise_error(RuntimeError, "loop failure")
      expect(logger.named("workhorse.worker.started").size).to eq(1)
      expect(logger.named("workhorse.worker.stopped")).to eq([])
    end

    it "writes workhorse.worker.started before the readiness check, as TypeScript does" do
      subject = worker(FakeLendingPool.new, poll_interval: 0.01, disable_registry: true, heartbeat: 0.1)
      subject.define_singleton_method(:start_heartbeat) { |*| raise W::WorkerStartupError, "no heartbeat connection" }

      expect { subject.run }.to raise_error(W::WorkerStartupError)
      expect(logger.named("workhorse.worker.started").size).to eq(1)
      expect(logger.named("workhorse.worker.stopped")).to eq([])
    end

    it "writes workhorse.worker.started before the first workhorse.worker.registered" do
      pool = FakeLendingPool.new do |sql, _params|
        case sql
        when W::SqlCatalogue::REGISTER_WORKER_V2 then [{"paused" => "f"}]
        when W::SqlCatalogue::DEREGISTER_WORKER_V2 then [{"deregistered" => "t"}]
        else []
        end
      end
      subject = worker(pool, poll_interval: 0.01, heartbeat: 0.1)
      runner = Thread.new { subject.run }
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 10
      registered = -> { logger.named("workhorse.worker.registered").any? }
      sleep 0.01 until registered.call || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
      subject.stop
      runner.join(10)

      names = logger.records.map { |record| record[1] }
        .select { |name| %w[workhorse.worker.started workhorse.worker.registered].include?(name) }
      expect(names.first(2)).to eq(%w[workhorse.worker.started workhorse.worker.registered])
    end

    it "writes no workhorse.task.execution_finished for an attempt without an outcome" do
      claimed = Struct.new(:id, :type, :attempt, :queue).new(task, "send", 1, "mail")
      attributes = {"workhorse.queue.name" => "mail"}.merge(W::Telemetry.task_span_attributes(claimed))
      measured = []
      allow(W::Telemetry).to receive(:add) { |name, _amount, metric = {}| measured << [name, metric] }
      allow(W::Telemetry).to receive(:record) { |name, _amount, metric = {}| measured << [name, metric] }
      # The arbiter has no outcome, as after a settlement statement that failed.
      worker(pool_class.new).send(:finish_telemetry, claimed, nil, W::Arbiter.new, {span_outcome: nil, errors: []},
        Process.clock_gettime(Process::CLOCK_MONOTONIC), attributes)

      expect(logger.named("workhorse.handler.finished").size).to eq(1)
      expect(logger.named("workhorse.task.execution_finished")).to eq([])
      # As in TypeScript, the duration records the outcome unknown, and the executions counter does
      # not count the attempt.
      expect(measured.map(&:first)).to eq(%w[workhorse.handler.duration workhorse.handler.runtime])
      expect(measured.first.last["workhorse.handler.outcome"]).to eq("unknown")
    end

    it "writes workhorse.task.execution_finished before workhorse.handler.finished, as TypeScript does" do
      claimed = Struct.new(:id, :type, :attempt, :queue).new(task, "send", 1, "mail")
      attributes = {"workhorse.queue.name" => "mail"}.merge(W::Telemetry.task_span_attributes(claimed))
      arbiter = W::Arbiter.new
      arbiter.submit(:completed)
      worker(pool_class.new).send(:finish_telemetry, claimed, nil, arbiter, {span_outcome: nil, errors: []},
        Process.clock_gettime(Process::CLOCK_MONOTONIC), attributes)

      expect(logger.records.map { |record| record[1] })
        .to eq(%w[workhorse.task.execution_finished workhorse.handler.finished])
    end

    it "writes workhorse.worker.polling_only at warn once for a run without a listener" do
      subject = worker(FakeLendingPool.new, poll_interval: 0.01, disable_registry: true, heartbeat: 0.1)
      runner = Thread.new { subject.run }
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 10
      # The start record comes before the readiness check, so the run waits for the warning itself.
      warned = -> { logger.named("workhorse.worker.polling_only").any? }
      sleep 0.01 until warned.call || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
      subject.stop
      runner.join(10)
      subject.run_once

      expect(logger.named("workhorse.worker.polling_only")).to eq([
        [:warn, "workhorse.worker.polling_only", "Worker has no notification listener and dispatches by polling",
          {"workhorse.worker.id" => subject.worker_id, "workhorse.worker.queues" => %w[mail billing],
           "workhorse.worker.pool_max_size" => 3}]
      ])
    end

    it "does not log polling_only when the listener connects within the startup grace period" do
      subject = worker(FakeLendingPool.new, poll_interval: 0.01, disable_registry: true, heartbeat: 0.1)
      subject.instance_variable_set(:@listener_startup_grace, 0.15)
      listening = false
      fake_listener = Struct.new(:probe) { def listening? = probe.call }.new(-> { listening })
      subject.send(:start_polling_monitor, fake_listener)
      begin
        sleep 0.03
        expect(logger.named("workhorse.worker.polling_only")).to be_empty
        listening = true
        subject.send(:notify)
        sleep 0.16
        expect(logger.named("workhorse.worker.polling_only")).to be_empty
      ensure
        subject.send(:stop_polling_monitor)
        listening = false
        subject.send(:notify)
      end
      expect(logger.named("workhorse.worker.polling_only")).to be_empty
    end

    it "logs polling_only once when the listener misses the startup grace period" do
      subject = worker(FakeLendingPool.new, poll_interval: 0.01, disable_registry: true, heartbeat: 0.1)
      subject.instance_variable_set(:@listener_startup_grace, 0.06)
      fake_listener = Struct.new(:probe) { def listening? = probe.call }.new(-> { false })
      subject.send(:start_polling_monitor, fake_listener)
      begin
        deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 2
        sleep 0.01 until logger.named("workhorse.worker.polling_only").any? ||
            Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
        subject.send(:notify)
        sleep 0.05
        expect(logger.named("workhorse.worker.polling_only").size).to eq(1)
      ensure
        subject.send(:stop_polling_monitor)
      end
    end

    it "logs polling_only immediately when the listener drops after connecting" do
      subject = worker(FakeLendingPool.new, poll_interval: 5.0, disable_registry: true, heartbeat: 0.1)
      subject.instance_variable_set(:@listener_startup_grace, 5.0)
      listening = false
      fake_listener = Struct.new(:probe) { def listening? = probe.call }.new(-> { listening })
      subject.send(:start_polling_monitor, fake_listener)
      begin
        listening = true
        subject.send(:notify)
        expect(logger.named("workhorse.worker.polling_only")).to be_empty
        listening = false
        subject.send(:notify)
        expect(logger.named("workhorse.worker.polling_only").size).to eq(1)
        subject.send(:notify)
        expect(logger.named("workhorse.worker.polling_only").size).to eq(1)
      ensure
        subject.send(:stop_polling_monitor)
      end
    end
  end
end

# TypeScript reads its telemetry provider at each use. The Ruby SDK reads the current OpenTelemetry
# providers at each use too, so a provider that the application sets or replaces after it builds a
# queue or a worker receives the signals of that queue or worker.
RSpec.describe "The current OpenTelemetry providers" do
  require "opentelemetry-metrics-api"
  require "opentelemetry/metrics/global"

  # A meter provider that keeps each measurement as [instrument, amount, attributes].
  recording_meter_provider = Class.new(OpenTelemetry::Metrics::MeterProvider) do
    attr_reader :measurements

    def initialize
      super
      @measurements = Concurrent::Array.new
    end

    def meter(_name = nil, **)
      measurements = @measurements
      Class.new(OpenTelemetry::Metrics::Meter) do
        define_method(:create_counter) do |name, **|
          Class.new { define_method(:add) { |amount, attributes: {}| measurements << [name, amount, attributes] } }.new
        end
        define_method(:create_histogram) do |name, **|
          Class.new { define_method(:record) { |amount, attributes: {}| measurements << [name, amount, attributes] } }.new
        end
      end.new
    end
  end

  # A tracer provider that keeps the name of each span it starts.
  recording_tracer_provider = Class.new(OpenTelemetry::Trace::TracerProvider) do
    attr_reader :names

    def initialize
      super
      @names = Concurrent::Array.new
    end

    def tracer(_name = nil, _version = nil)
      names = @names
      Class.new(OpenTelemetry::Trace::Tracer) do
        define_method(:start_span) do |name, **|
          names << name
          OpenTelemetry::Trace.non_recording_span(OpenTelemetry::Trace::SpanContext.new)
        end
      end.new
    end
  end

  # A tracer provider that keeps each span as a Hash of its name, status code, and events.
  status_tracer_provider = Class.new(OpenTelemetry::Trace::TracerProvider) do
    attr_reader :spans

    def initialize
      super
      @spans = Concurrent::Array.new
    end

    def tracer(_name = nil, _version = nil)
      spans = @spans
      Class.new(OpenTelemetry::Trace::Tracer) do
        define_method(:start_span) do |name, **|
          record = {name: name, status: nil, events: []}
          spans << record
          span = OpenTelemetry::Trace.non_recording_span(OpenTelemetry::Trace::SpanContext.new)
          span.define_singleton_method(:status=) { |status| record[:status] = status.code }
          span.define_singleton_method(:add_event) { |event, attributes: nil, **| record[:events] << [event, attributes] }
          span
        end
      end.new
    end
  end

  let(:cancel_row) do
    {"status" => "canceled", "state" => "canceled", "current_attempt" => "1", "requested_at" => nil,
     "requested_by" => nil, "reason" => nil, "finished_at" => nil}
  end

  # The example sets the global providers, and the hook sets the providers of before the example
  # again. The default proxy provider delegates once, to the first provider that replaces it, so the
  # hook sets a no-op provider in place of a proxy. A later example then records into no test
  # provider of this group.
  around do |example|
    meters = W::Telemetry.meter_provider
    tracers = OpenTelemetry.tracer_provider
    example.run
  ensure
    OpenTelemetry.meter_provider =
      meters.is_a?(OpenTelemetry::Internal::ProxyMeterProvider) ? OpenTelemetry::Metrics::MeterProvider.new : meters
    OpenTelemetry.tracer_provider =
      tracers.is_a?(OpenTelemetry::Internal::ProxyTracerProvider) ? OpenTelemetry::Trace::TracerProvider.new : tracers
  end

  def cancel(queue) = queue.cancel("0190a6f8-0000-7000-8000-000000000001", requested_by: nil)

  it "does not create a counter when the application replaces the proxy meter provider" do
    OpenTelemetry.meter_provider = OpenTelemetry::Internal::ProxyMeterProvider.new
    W::Telemetry.record_cancellation("canceled")

    provider = recording_meter_provider.new
    meter = provider.meter
    allow(provider).to receive(:meter).and_return(meter)
    allow(meter).to receive(:create_counter).and_raise("counter creation failed")
    expect { OpenTelemetry.meter_provider = provider }.not_to raise_error
    expect(meter).not_to have_received(:create_counter)

    W::Telemetry.record_cancellation("canceled")
    allow(meter).to receive(:create_counter).and_call_original
    W::Telemetry.record_cancellation("canceled")
    expect(meter).to have_received(:create_counter).twice
    expect(provider.measurements).to eq([["workhorse.tasks.cancellation", 1, {"workhorse.cancellation.status" => "canceled"}]])
  end

  it "records into a meter provider that replaces the provider of the first use" do
    queue = W::Queue.new(FakeExecutor.new { [cancel_row] })
    first = recording_meter_provider.new
    second = recording_meter_provider.new

    OpenTelemetry.meter_provider = first
    cancel(queue)
    OpenTelemetry.meter_provider = second
    cancel(queue)

    expected = [["workhorse.tasks.cancellation", 1, {"workhorse.cancellation.status" => "canceled"}]]
    expect(first.measurements).to eq(expected)
    expect(second.measurements).to eq(expected)
  end

  it "keeps the worker result when a replacement meter provider fails" do
    pool = Class.new(FakeExecutor) do
      def size = 3
      def with(&) = FakeHeartbeatConnection.lend(&)
    end.new
    worker = W::Worker.new(pool, queues: ["default"], polling_only: true, disable_registry: true)
    failing = Class.new(OpenTelemetry::Metrics::MeterProvider) { def meter(*) = raise("meter failed") }

    OpenTelemetry.meter_provider = recording_meter_provider.new
    expect(worker.run_once).to be(false)
    OpenTelemetry.meter_provider = failing.new
    expect(worker.run_once).to be(false)
  ensure
    FakeHeartbeatConnection.close_all
  end

  it "keeps the operation when an instrument fails to record" do
    failing = Class.new(OpenTelemetry::Metrics::MeterProvider) do
      def meter(*)
        instrument = Class.new do
          def add(*, **) = raise("counter failed")
          def record(*, **) = raise("histogram failed")
        end.new
        Class.new(OpenTelemetry::Metrics::Meter) do
          define_method(:create_counter) { |*, **| instrument }
          define_method(:create_histogram) { |*, **| instrument }
        end.new
      end
    end

    OpenTelemetry.meter_provider = failing.new
    expect(W::Telemetry.add("workhorse.tasks.claimed", 1)).to be_nil
    expect(W::Telemetry.record("workhorse.claim.duration", 1.0)).to be_nil
  end

  it "runs the operation once and keeps its result when the tracer fails" do
    failing_start = Class.new(OpenTelemetry::Trace::TracerProvider) do
      def tracer(*)
        Class.new(OpenTelemetry::Trace::Tracer) { def start_span(*, **) = raise("tracer failed") }.new
      end
    end
    failing_finish = Class.new(OpenTelemetry::Trace::TracerProvider) do
      def tracer(*)
        Class.new(OpenTelemetry::Trace::Tracer) do
          def start_span(*, **)
            span = OpenTelemetry::Trace.non_recording_span(OpenTelemetry::Trace::SpanContext.new)
            span.define_singleton_method(:finish) { |*| raise("span failed") }
            span
          end
        end.new
      end
    end

    [failing_start, failing_finish].each do |provider|
      OpenTelemetry.tracer_provider = provider.new
      runs = 0
      expect(W::Telemetry.span("workhorse.claim", {}) { runs += 1 }).to eq(1)
      expect(runs).to eq(1)
    end
  end

  it "keeps the operation when the current span context fails" do
    broken = OpenTelemetry::Trace.non_recording_span(OpenTelemetry::Trace::SpanContext.new)
    broken.define_singleton_method(:context) { raise("span context failed") }
    OpenTelemetry.tracer_provider = recording_tracer_provider.new

    OpenTelemetry::Trace.with_span(broken) do
      expect(W::Telemetry.inject_trace_context).to be_nil
      runs = 0
      expect(W::Telemetry.span("workhorse.claim", {}) { runs += 1 }).to eq(1)
      expect(runs).to eq(1)
    end
  end

  it "finishes a started span once when its context cannot be built" do
    span = OpenTelemetry::Trace.non_recording_span(OpenTelemetry::Trace::SpanContext.new)
    finishes = 0
    span.define_singleton_method(:finish) { |*| finishes += 1 }
    tracer = Class.new(OpenTelemetry::Trace::Tracer) { define_method(:start_span) { |*, **| span } }.new
    allow(W::Telemetry).to receive(:tracer).and_return(tracer)
    parent = OpenTelemetry::Context.empty
    allow(parent).to receive(:set_value).and_raise("context storage failed")

    expect(W::Telemetry.span("workhorse.claim", {}, parent: parent) { :ok }).to eq(:ok)
    expect(finishes).to eq(1)
  end

  it "keeps the error of the operation when the span runs it" do
    expect { W::Telemetry.span("workhorse.claim", {}) { raise ArgumentError, "handler failed" } }
      .to raise_error(ArgumentError, "handler failed")
  end

  it "keeps the error of the operation and names its runtime class when the error overrides its class" do
    tracers = status_tracer_provider.new
    OpenTelemetry.tracer_provider = tracers
    error = IOError.new("the statement failed")
    error.define_singleton_method(:class) { raise NotImplementedError, "type lookup failed" }
    error.define_singleton_method(:is_a?) { |_| raise NotImplementedError, "type check failed" }

    expect { W::Telemetry.span("workhorse.claim", {}) { raise error } }.to raise_error { |raised| expect(raised).to be(error) }
    expect(tracers.spans).to eq([
      {name: "workhorse.claim", status: OpenTelemetry::Trace::Status::ERROR,
       events: [["exception", {"exception.type" => "IOError", "exception.escaped" => false}]]}
    ])
  end

  it "starts each span on the tracer provider that is current at the span" do
    first = recording_tracer_provider.new
    second = recording_tracer_provider.new

    OpenTelemetry.tracer_provider = first
    W::Telemetry.span("workhorse.claim", {}) { nil }
    OpenTelemetry.tracer_provider = second
    W::Telemetry.span("workhorse.claim", {}) { nil }

    expect(first.names).to eq(["workhorse.claim"])
    expect(second.names).to eq(["workhorse.claim"])
  end

  # SM-2108 and SM-2118: the maintenance drift and the schedule lag, as TypeScript, the JVM, and
  # .NET record them.
  describe "of the maintenance loops and the schedule firing" do
    pool_class = Class.new(FakeExecutor) do
      def size = 3
      def with(&) = FakeHeartbeatConnection.lend(&)
    end

    let(:provider) { recording_meter_provider.new }

    before { OpenTelemetry.meter_provider = provider }
    after { FakeHeartbeatConnection.close_all }

    def worker(pool) = W::Worker.new(pool, queues: ["mail"], polling_only: true, disable_registry: true,
      schedule_namespaces: ["reports"])

    def named(name) = provider.measurements.select { |measurement| measurement.first == name }

    def timestamp(time) = time.utc.strftime("%Y-%m-%d %H:%M:%S.%6N+00")

    def fired(occurrence)
      [{"namespace" => "reports", "schedule_name" => "daily", "occurrence_at" => timestamp(occurrence),
        "task_id" => "0190a6f8-0000-7000-8000-000000000001"}]
    end

    it "records the drift of the tick and the background routines with the loop label" do
      subject = worker(pool_class.new)
      allow(subject).to receive(:monotonic).and_return(1_000.0)
      subject.send(:run_maintenance_if_due)
      expect(named("workhorse.maintenance.drift")).to eq([])

      subject.instance_variable_get(:@last_maintenance_at).set(998.5)
      subject.instance_variable_set(:@last_routine_at, 900.0)
      subject.send(:run_maintenance_if_due)

      expect(named("workhorse.maintenance.drift")).to eq([
        ["workhorse.maintenance.drift", 500.0, {"workhorse.maintenance.loop" => "tick"}],
        ["workhorse.maintenance.drift", 40_000.0, {"workhorse.maintenance.loop" => "background_routines"}]
      ])
    end

    it "records no drift for a loop that is not due and zero for a loop that runs on time" do
      subject = worker(pool_class.new)
      allow(subject).to receive(:monotonic).and_return(1_000.0)
      subject.instance_variable_get(:@last_maintenance_at).set(999.0)
      subject.instance_variable_set(:@last_routine_at, 990.0)
      subject.send(:run_maintenance_if_due)

      expect(named("workhorse.maintenance.drift")).to eq([
        ["workhorse.maintenance.drift", 0.0, {"workhorse.maintenance.loop" => "tick"}]
      ])
    end

    it "records zero drift for a loop that runs before its cadence" do
      worker(pool_class.new).send(:record_drift, "tick", 0.5, 1_000)

      expect(named("workhorse.maintenance.drift")).to eq([
        ["workhorse.maintenance.drift", 0.0, {"workhorse.maintenance.loop" => "tick"}]
      ])
    end

    it "keeps both maintenance loops when the meter provider fails" do
      failing = Class.new(OpenTelemetry::Metrics::MeterProvider) { def meter(*) = raise("meter failed") }
      OpenTelemetry.meter_provider = failing.new
      recover = {"phase" => "recover", "rows_affected" => "1", "duration_ms" => "1", "skipped_lock" => "f",
                 "error" => nil, "expired_leases" => "1", "retried" => "0", "retry_dimensions" => "[]"}
      pool = pool_class.new { |sql, _params| (sql == W::SqlCatalogue::TICK_V1) ? [recover] : [] }
      subject = worker(pool)
      allow(subject).to receive(:monotonic).and_return(1_000.0)
      subject.instance_variable_get(:@last_maintenance_at).set(998.5)
      subject.instance_variable_set(:@last_routine_at, 900.0)

      expect(subject.send(:run_maintenance_if_due)).to be(true)
      expect(pool.statements.map(&:first)).to include(W::SqlCatalogue::TICK_V1, W::SqlCatalogue::RUN_MAINTENANCE_V1)
      expect(subject.instance_variable_get(:@last_maintenance_at).get).to eq(1_000.0)
    end

    def phase(name, error: nil)
      {"phase" => name, "rows_affected" => "0", "duration_ms" => "1", "skipped_lock" => "f", "error" => error,
       "expired_leases" => "0", "retried" => "0", "retry_dimensions" => "[]"}
    end

    # SM-2112: a tick phase is tick. A routine phase is background_routines, and a stat_ phase is
    # statistics_rollup, as recordMaintenance in typescript/core/src/worker.ts labels them.
    it "labels each maintenance phase with the loop of TypeScript" do
      pool = pool_class.new do |sql, _params|
        case sql
        when W::SqlCatalogue::TICK_V1 then [phase("promote"), phase("recover")]
        when W::SqlCatalogue::RUN_MAINTENANCE_V1
          [phase("history_retention"), phase("stat_rollup"), phase("terminal_storage", error: "never-record-this"),
            phase("stat_retention", error: "never-record-this")]
        else []
        end
      end
      subject = worker(pool)
      allow(subject).to receive(:monotonic).and_return(1_000.0)
      subject.send(:run_maintenance_if_due)

      loops = ->(name) do
        named(name).map { |measurement| measurement[2].values_at("workhorse.maintenance.loop", "workhorse.maintenance.phase") }
      end
      %w[runs rows duration].each do |instrument|
        expect(loops.call("workhorse.maintenance.#{instrument}")).to eq([
          %w[tick promote], %w[tick recover], %w[background_routines history_retention],
          %w[statistics_rollup stat_rollup], %w[background_routines terminal_storage],
          %w[statistics_rollup stat_retention]
        ])
      end
      expect(loops.call("workhorse.maintenance.errors")).to eq([
        %w[background_routines terminal_storage], %w[statistics_rollup stat_retention]
      ])
    end

    # SM-2117: as the TypeScript withSpan does, an error that leaves a span sets the error status and
    # adds one exception event with only the type.
    {"tick_v1" => W::SqlCatalogue::TICK_V1, "run_maintenance_v1" => W::SqlCatalogue::RUN_MAINTENANCE_V1}.each do |label, failed|
      it "marks the maintenance and recovery spans when #{label} fails" do
        tracers = status_tracer_provider.new
        OpenTelemetry.tracer_provider = tracers
        pool = pool_class.new do |sql, _params|
          raise IOError, "the maintenance statement failed" if sql == failed

          []
        end
        subject = worker(pool)
        allow(subject).to receive(:monotonic).and_return(1_000.0)

        expect { subject.send(:run_maintenance_if_due) }.to raise_error(IOError)
        marked = [["exception", {"exception.type" => "IOError", "exception.escaped" => false}]]
        expect(tracers.spans).to eq([
          {name: "workhorse.maintenance", status: OpenTelemetry::Trace::Status::ERROR, events: marked},
          {name: "workhorse.recovery", status: OpenTelemetry::Trace::Status::ERROR, events: marked}
        ])
      end
    end

    it "keeps the unset status of a maintenance pass without an error" do
      tracers = status_tracer_provider.new
      OpenTelemetry.tracer_provider = tracers
      subject = worker(pool_class.new)
      allow(subject).to receive(:monotonic).and_return(1_000.0)
      subject.send(:run_maintenance_if_due)

      expect(tracers.spans).to eq([
        {name: "workhorse.maintenance", status: nil, events: []},
        {name: "workhorse.recovery", status: nil, events: []}
      ])
    end

    it "marks a failed claim span, but not a claim that a closed gate withdrew" do
      tracers = status_tracer_provider.new
      OpenTelemetry.tracer_provider = tracers
      subject = worker(pool_class.new)
      allow(subject).to receive(:claim_queue).and_raise(IOError, "the claim failed")
      expect { subject.send(:claim, "mail", 1, 1, nil) }.to raise_error(IOError)
      withdrawn = W::Worker.const_get(:ClaimWithdrawn)
      allow(subject).to receive(:claim_queue).and_raise(withdrawn)
      expect { subject.send(:claim, "mail", 1, 1, nil) }.to raise_error(withdrawn)

      expect(tracers.spans).to eq([
        {name: "workhorse.claim", status: OpenTelemetry::Trace::Status::ERROR,
         events: [["exception", {"exception.type" => "IOError", "exception.escaped" => false}]]},
        {name: "workhorse.claim", status: nil, events: []}
      ])
    end

    it "reads the clock for the schedule lag after fire_due_schedules_v2 returns" do
      planned = Time.utc(2026, 12, 11, 9)
      # The clock reads the planned time before the statement and 5 s later after it.
      allow(Time).to receive(:now).and_return(planned)
      pool = pool_class.new do |sql, _params|
        next [] unless sql == W::SqlCatalogue::FIRE_DUE_SCHEDULES_V2

        allow(Time).to receive(:now).and_return(planned + 5)
        fired(planned)
      end
      worker(pool).send(:fire_schedules)

      lag = named("workhorse.schedule.lag")
      expect(lag.size).to eq(1)
      expect(lag.first[1]).to eq(5.0)
      expect(lag.first[2]).to eq("workhorse.schedule.namespace" => "reports", "workhorse.schedule.name" => "daily")
    end

    it "records a zero schedule lag for an occurrence after the clock reading" do
      planned = Time.utc(2026, 12, 11, 9)
      allow(Time).to receive(:now).and_return(planned)
      pool = pool_class.new do |sql, _params|
        (sql == W::SqlCatalogue::FIRE_DUE_SCHEDULES_V2) ? fired(planned + 1) : []
      end
      worker(pool).send(:fire_schedules)

      expect(named("workhorse.schedule.lag").map { |measurement| measurement[1] }).to eq([0.0])
    end
  end
end

# SM-2105: the stdout sink of a worker gets each record as data (ADR 0131).
RSpec.describe "Telemetry.log with a log route" do
  let(:sink) { W::StdoutLog::Sink.new(5, W::StdoutLog.resource("unknown_service:ruby"), writer: -> { raise "unused" }) }

  it "gives a stdout target the event, the severity, the body, and the attribute Hash, not text" do
    received = []
    allow(sink).to receive(:emit) { |*arguments| received << arguments }
    attributes = {"workhorse.worker.id" => "w", "workhorse.task.count" => 2}

    W::Telemetry.log(W::Telemetry::LogRoute.new(sink, nil), :warn, "workhorse.worker.heartbeat_late", "Body", attributes)

    expect(received).to eq([[:warn, "workhorse.worker.heartbeat_late", "Body", attributes]])
    expect(received.first.last).to be(attributes)
  end

  it "gives the logger of a route the text record, and the sink nothing" do
    logger = RecordingLogger.new
    allow(sink).to receive(:emit)

    W::Telemetry.log(W::Telemetry::LogRoute.new(sink, logger), :info, "workhorse.test.event", "Body", {"k" => 1})

    expect(logger.records).to eq([[:info, "workhorse.test.event", "Body", {"k" => 1}]])
    expect(sink).not_to have_received(:emit)
  end

  it "answers log? with the threshold of the stdout target" do
    warn = W::Telemetry::LogRoute.new(W::StdoutLog::Sink.new(13, sink.resource), nil)
    off = W::Telemetry::LogRoute.new(W::StdoutLog::Sink.new(nil, sink.resource), nil)

    expect(%i[debug info warn error].map { |severity| W::Telemetry.log?(warn, severity) }).to eq([false, false, true, true])
    expect(%i[debug info warn error].map { |severity| W::Telemetry.log?(off, severity) }).to eq([false] * 4)
  end

  it "changes the target of a route without a logger only before the seal" do
    route = W::Telemetry::LogRoute.new(sink, nil)
    logger = Logger.new(IO::NULL)

    expect(route.adopt { nil }).to be(false)
    expect(route.adopt { logger }).to be(true)
    expect(route.target).to be(logger)
    expect(route.adopt { raise "a route with a logger never calls the block" }).to be(false)
    expect(route.target).to be(logger)

    sealed = W::Telemetry::LogRoute.new(sink, nil)
    sealed.seal
    expect { sealed.adopt { logger } }.to raise_error(ArgumentError, "the logger of a worker can change only before its first run")
    expect(sealed.adopt { nil }).to be(false)
    expect(sealed.target).to be(sink)
  end

  it "selects the logger route for each logger that is not nil, also false" do
    route = W::Telemetry::LogRoute.new(sink, false)

    expect(route.target).to be(false)
    expect(route.stdout?).to be(false)
    expect(route.adopt { Logger.new(IO::NULL) }).to be(false)
  end
end
