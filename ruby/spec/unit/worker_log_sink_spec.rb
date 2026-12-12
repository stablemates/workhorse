# frozen_string_literal: true

require "logger"
require "spec_helper"

# SM-2105: the worker selects one destination for each record (ADR 0131 section 3). Without a
# logger, the record goes to standard output. With a logger, it goes to the logger only.
RSpec.describe "The worker log sink" do
  level_error = "WORKHORSE_LOG_LEVEL must be debug, info, warn, or off"

  let(:task) do
    W::ClaimedTask.new(
      id: "00000000-0000-4000-8000-000000000001", queue: "mail", type: "send", priority: 0, payload: {},
      contract_version: nil, result_max_bytes: nil, redact_error_details: false, trace_context: nil,
      attempt: 1, max_attempts: 3, retry_policy: nil, deadline_at: nil, execution_timeout_ms: nil,
      attempt_timeout_at: nil, fence_token: 7, lease_expires_at: nil
    )
  end

  def worker(pool, **options)
    W::Worker.new(pool, queues: ["default"], polling_only: true, poll_interval: 0.01, disable_registry: true,
      worker_name: "sink-worker", **options)
  end

  def by_event(output, event) = output.records.select { |record| record["eventName"] == event }

  it "[no logger] writes each worker record to standard output only" do
    pool = OneRunPool.new(OneRunPool.task_row("ok"))
    capture_stdout_records do |output|
      subject = worker(pool).handle("ok") { |_payload, _context| {} }
      expect(subject.run_once).to be(true)

      expect(output.events).to include("workhorse.handler.registered", "workhorse.task.claimed",
        "workhorse.handler.started", "workhorse.task.completed", "workhorse.task.execution_finished",
        "workhorse.handler.finished")
      expect(output.records.map { |record| [record["resource"], record["scope"]] }.uniq)
        .to eq([[{"service.name" => "unknown_service:ruby", "telemetry.sdk.language" => "ruby"}, {"name" => "workhorse"}]])
      expect(output.writes).to all(end_with("\n"))
    end
  end

  it "[logger wins] writes each worker record to the logger only" do
    text = StringIO.new
    pool = OneRunPool.new(OneRunPool.task_row("ok"))
    capture_stdout_records do |output|
      subject = worker(pool, logger: Logger.new(text)).handle("ok") { |_payload, _context| {} }
      expect(subject.run_once).to be(true)

      expect(output.writes).to eq([])
    end
    expect(text.string).to include("workhorse.task.execution_finished: Task execution finished")
    expect(text.string).to include("workhorse.handler.registered")
  end

  it "[logger wins] writes nothing to standard output for logger: false" do
    # ADR 0131 section 3.1 selects the logger route for each logger that is not nil. A false
    # logger has no add method, so the first record reports one failure on standard error.
    allow(Kernel).to receive(:warn)
    pool = OneRunPool.new(OneRunPool.task_row("ok"))
    capture_stdout_records(level: "debug") do |output|
      expect(worker(pool, logger: false).handle("ok") { |_payload, _context| {} }.run_once).to be(true)

      expect(output.writes).to eq([])
    end
    expect(pool.completed.size).to eq(1)
  end

  it "[application queue] writes nothing to standard output for a Queue call from a handler" do
    task_id = SecureRandom.uuid
    application = W::Queue.new(FakeExecutor.new {
      [{"ordinal" => "1", "task_id" => task_id, "outcome" => "accepted", "reason" => nil}]
    }, default_queue: "mail")
    pool = OneRunPool.new(OneRunPool.task_row("ok"))
    capture_stdout_records do |output|
      subject = worker(pool).handle("ok") { |_payload, _context| {"id" => application.enqueue("next", {}).task_id} }
      expect(subject.run_once).to be(true)

      expect(output.events).to include("workhorse.task.execution_finished")
      expect(output.events).not_to include("workhorse.task.enqueued")
      expect(output.text).not_to include(task_id)
    end
  end

  it "[reporter severity] writes a failed reporter at WARN with WORKHORSE_LOG_LEVEL=warn" do
    offline = Class.new do
      def size = 3

      def with = raise(IOError, "registry is offline")
    end.new
    capture_stdout_records(level: "warn") do |output|
      subject = W::Worker.new(offline, queues: ["default"], polling_only: true, worker_name: "sink-worker",
        on_registration_error: ->(_error) { raise "alert client is offline" })
      subject.send(:refresh_registration, force: true)

      expect(output.records.map { |record| record.slice("severityText", "severityNumber", "eventName", "body") }).to eq([
        {"severityText" => "WARN", "severityNumber" => 13, "eventName" => "workhorse.worker.reporter_failed",
         "body" => "Workhorse worker registration_error reporter failed"}
      ])
      expect(output.records.first["attributes"]).to eq("workhorse.worker.id" => subject.worker_id,
        "workhorse.worker.reporter" => "registration_error", "error.type" => "RuntimeError")
    end
  end

  describe "[invalid level]" do
    JSON.parse(File.read(File.expand_path("../../../protocol/log-format/environment.json", __dir__)))
      .fetch("levels").select { |level| level.key?("error") }.each do |level|
      it "refuses #{level.fetch("id")} in Worker.new, also with a logger" do
        stub_log_level(level.fetch("value"))
        [nil, Logger.new(IO::NULL)].each do |logger|
          expect { worker(OneRunPool.new, logger: logger) }.to raise_error(ArgumentError, level_error)
        end
      end
    end

    it "accepts each valid level" do
      %w[debug info warn off DEBUG Warn OFF].push("", nil).each do |value|
        stub_log_level(value)
        expect(worker(OneRunPool.new)).to be_a(W::Worker)
      end
    end
  end

  it "writes no record at WORKHORSE_LOG_LEVEL=off" do
    pool = OneRunPool.new(OneRunPool.task_row("ok"))
    capture_stdout_records(level: "off") do |output|
      expect(worker(pool).handle("ok") { |_payload, _context| {} }.run_once).to be(true)
      expect(output.writes).to eq([])
    end
  end

  describe "[body variants]" do
    it "gives each body of the call site" do
      registered = OneRunPool.new
      registered.define_singleton_method(:paused) { @paused }
      registered.define_singleton_method(:paused=) { |value| @paused = value }
      answer = registered.method(:answer)
      registered.define_singleton_method(:answer) do |sql, params|
        next answer.call(sql, params) unless sql == W::SqlCatalogue::REGISTER_WORKER_V2

        [{"paused" => paused ? "t" : "f"}]
      end
      capture_stdout_records do |output|
        subject = worker(registered, disable_registry: false)
        subject.handle("one") { |_payload, _context| {} }
        subject.handle_batch("many", max_size: 1, linger: 0.01) { |_payloads, _context| [] }
        subject.pause
        subject.resume
        registered.paused = true
        subject.send(:refresh_registration, force: true)
        registered.paused = false
        subject.send(:refresh_registration, force: true)
        member = Struct.new(:context).new(Struct.new(:task).new(task))
        subject.record_batch_evidence(W::SqlCatalogue::RECORD_BATCH_DISPATCH_V1, "dispatch", SecureRandom.uuid, "many",
          [member], true)
        allow(subject).to receive(:settle_expiration).and_raise(PG::ConnectionBad, "closed")
        subject.send(:request_expiration, task, W::Arbiter.new, W::CancellationToken.new, nil)

        bodies = ->(event) { by_event(output, event).map { |record| record["body"] } }
        expect(bodies.call("workhorse.handler.registered")).to eq(["Task handler registered", "Batch task handler registered"])
        expect(bodies.call("workhorse.worker.paused")).to eq(["Worker paused locally", "Worker paused remotely"])
        expect(bodies.call("workhorse.worker.resumed")).to eq(["Worker resumed locally", "Worker resumed remotely"])
        expect(bodies.call("workhorse.handler.batch_evidence_failed")).to eq(["Batch execution evidence could not be persisted"])
        expect(bodies.call("workhorse.worker.expiration_request_failed"))
          .to eq(["Ownership expiration request failed; the worker asks again"])
      end
    end

    it "gives each body of a child call" do
      output = RecordingOutput.new
      executor = FakeExecutor.new do |sql|
        case sql
        when W::SqlCatalogue::CREATE_CHILD_V2 then [{"status" => "completed", "result" => "{}"}]
        else [{"status" => "completed", "children" => "[]"}]
        end
      end
      context = W::HandlerContext.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
        cancellation: W::CancellationToken.new, arbiter: W::Arbiter.new, logger: stdout_route(output))
      context.run_child("c", "t", {})
      context.run_children([W::ChildTaskRequest.new(name: "a", task_type: "t", payload: {})])

      expect(by_event(output, "workhorse.task.child_processed").map { |record| record["body"] })
        .to eq(["Child task processed", "Child set processed"])
    end

    it "gives the reporter body with the count of unreported failures" do
      offline = Class.new do
        def size = 3

        def with = raise(IOError, "registry is offline")
      end.new
      capture_stdout_records do |output|
        subject = W::Worker.new(offline, queues: ["default"], polling_only: true,
          on_notification_error: ->(_error) { raise "alert client is offline" })
        reporter = subject.instance_variable_get(:@on_notification_error)
        2.times { subject.send(:call_reporter, :on_notification_error, reporter, IOError.new("listener")) }
        failures = subject.instance_variable_get(:@reporter_failures)
        reported_at, count = failures[:on_notification_error]
        failures[:on_notification_error] = [reported_at - 60.0, count]
        subject.send(:call_reporter, :on_notification_error, reporter, IOError.new("listener"))

        expect(by_event(output, "workhorse.worker.reporter_failed").map { |record| record["body"] }).to eq([
          "Workhorse worker notification_error reporter failed",
          "Workhorse worker notification_error reporter failed after 1 unreported failures"
        ])
      end
    end
  end

  describe "[task queue name]" do
    def queue_names(output, events)
      events.to_h { |event| [event, by_event(output, event).map { |record| record.dig("attributes", "workhorse.queue.name") }] }
    end

    it "writes the queue of the claimed task on each record of the handler context" do
      output = RecordingOutput.new
      executor = FakeExecutor.new do |sql|
        case sql
        when W::SqlCatalogue::SAVE_CHECKPOINT_V3
          [{"status" => "saved", "checkpoint_value" => "1", "attempt" => "1", "fence_token" => "7", "worker_id" => "w",
            "created_at" => "2026-09-29 00:00:00+00"}]
        when W::SqlCatalogue::CREATE_CHILD_V2 then [{"status" => "completed", "result" => "{}"}]
        when W::SqlCatalogue::SCHEDULE_WAIT_V2 then [{"status" => "elapsed", "mode" => "relative"}]
        when W::SqlCatalogue::LIST_CHECKPOINTS then []
        else
          [{"status" => "updated", "progress_value" => "2", "revision" => "1", "attempt" => "1", "fence_token" => "7",
            "worker_id" => "w", "created_at" => nil, "updated_at" => nil, "children" => "[]"}]
        end
      end
      context = W::HandlerContext.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
        cancellation: W::CancellationToken.new, arbiter: W::Arbiter.new, logger: stdout_route(output))
      context.checkpoint("a") { 1 }
      context.set_progress(2)
      context.sleep("nap", 1)
      context.run_child("c", "t", {})

      expect(queue_names(output, %w[workhorse.task.checkpoint_saved workhorse.task.progress_updated
        workhorse.task.wait_processed workhorse.task.child_processed])).to eq(
          "workhorse.task.checkpoint_saved" => ["mail"], "workhorse.task.progress_updated" => ["mail"],
          "workhorse.task.wait_processed" => ["mail"], "workhorse.task.child_processed" => ["mail"]
        )
    end

    it "writes the queue of the claimed task on each heartbeat record" do
      output = RecordingOutput.new
      heartbeat = W::Worker.const_get(:Heartbeat).new(OneRunPool.new)
      member = W::Worker::Heartbeat::Member.new(worker_id: "w", task: task, lease_ms: 30_000, interval: 10.0,
        logger: stdout_route(output), renew: ->(_sent_at) {}, settle: ->(_status) {}, fail: ->(_error) {},
        lease_ends_at: -> {})
      heartbeat.send(:report, member, "accepted")
      heartbeat.send(:report, member, "stale")

      expect(queue_names(output, %w[workhorse.task.heartbeat_accepted workhorse.task.heartbeat_rejected]))
        .to eq("workhorse.task.heartbeat_accepted" => ["mail"], "workhorse.task.heartbeat_rejected" => ["mail"])
    end

    it "writes the queue of the claimed task on each settlement record of the worker" do
      executor_pool = OneRunPool.new
      answer = executor_pool.method(:answer)
      executor_pool.define_singleton_method(:answer) do |sql, params|
        case sql
        when W::SqlCatalogue::EXPIRE_OWNED_TELEMETRY_V1 then [{"status" => "deadline_exceeded", "retry_state" => nil}]
        when W::SqlCatalogue::ACKNOWLEDGE_CANCEL_V1 then [{"accepted" => "t"}]
        else answer.call(sql, params)
        end
      end
      mail = OneRunPool.task_row("ok")
      failing = OneRunPool.task_row("fail")
      pool = OneRunPool.new(mail, failing)
      capture_stdout_records do |output|
        subject = W::Worker.new(pool, queues: ["mail"], polling_only: true, poll_interval: 0.01, disable_registry: true)
          .handle("ok") { |_payload, _context| {} }
          .handle("fail") { |_payload, _context| raise "failed" }
        2.times { subject.run_once }
        settler = worker(executor_pool)
        settler.send(:expire_owned, task, nil)
        settler.send(:acknowledge_cancel, task)

        events = %w[workhorse.task.claimed workhorse.task.completed workhorse.task.failure_processed
          workhorse.task.ownership_expired workhorse.task.cancellation_acknowledged]
        expect(queue_names(output, events)).to eq(
          "workhorse.task.claimed" => %w[mail mail], "workhorse.task.completed" => ["mail"],
          "workhorse.task.failure_processed" => ["mail"], "workhorse.task.ownership_expired" => ["mail"],
          "workhorse.task.cancellation_acknowledged" => ["mail"]
        )
        expect(by_event(output, "workhorse.task.completed").map { |record| record["severityText"] }).to eq(["DEBUG"])
      end
    end
  end
end
