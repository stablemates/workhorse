# frozen_string_literal: true

require "connection_pool"

RSpec.describe "Checkpoint permits against PostgreSQL" do
  include_context "with a scratch database"

  before { @pool = ConnectionPool.new(size: 4, timeout: 5) { ScratchDatabase.connect } }
  after { @pool&.shutdown(&:close) }

  let(:permit) { W::CheckpointPermit.new(budget: "provider") }

  def worker(**options)
    W::Worker.new(@pool, worker_name: "ruby-permits", queues: [@queue_name], polling_only: true, concurrency: 1,
      poll_interval: 0.01, disable_registry: true, **options)
  end

  def budgets(burst)
    rate = W::RateLimit.new(limit: 1, interval: 60, burst: burst)
    queue.sync_budgets("test", [W::BudgetDefinition.new(name: "provider", rate: rate),
      W::BudgetDefinition.new(name: "cap", max_active: 1), W::BudgetDefinition.new(name: "task", rate: rate)])
  end

  def tokens(name = "provider")
    @connection.exec_params("SELECT tokens FROM workhorse.budget_bucket WHERE budget_name = $1", [name]).getvalue(0, 0).to_f
  end

  def refill
    @connection.exec("UPDATE workhorse.budget_bucket SET refilled_at = clock_timestamp() - interval '10 minutes'
      WHERE budget_name = 'provider'")
  end

  def status(task_id)
    @connection.exec_params(<<~SQL, [task_id]).first
      SELECT state, current_attempt, error, result FROM workhorse.task_outcome WHERE task_id = $1
      UNION ALL
      SELECT state, current_attempt, error, NULL FROM workhorse.task_runtime WHERE task_id = $1
    SQL
  end

  it "commits before the callback and reads a stored null before checking the task budget" do
    budgets(3)
    task_id = queue.enqueue("call", {}, budget: "task").task_id
    observed = []
    capture_stdout_records do |output|
      subject = worker
      subject.handle("call") do |_payload, context|
        observed << context.checkpoint("send", input: nil, permit: permit.with(cost: 2)) do
          observed << tokens
          nil
        end
        observed << context.checkpoint("send", input: nil, permit: permit.with(budget: "task")) { raise "called twice" }
        observed << context.get_checkpoint("send").input_fingerprint
        "ok"
      end.run_once
      expect(status(task_id)["state"]).to eq("succeeded")
      expect(observed).to eq([1.0, nil, nil, W.checkpoint_input_fingerprint(nil)])
      records = output.records.select { |record| record["eventName"] == "workhorse.task.checkpoint_permit" }
      expect(records.map { |record| record.dig("attributes", "workhorse.operation.status") }).to eq(%w[granted existing])
      expect(records.first).to include("severityText" => "DEBUG", "body" => "Checkpoint permit decided",
        "attributes" => {
          "workhorse.task.id" => task_id, "workhorse.task.type" => "call", "workhorse.task.attempt" => 1,
          "workhorse.queue.name" => @queue_name, "workhorse.worker.id" => subject.worker_id, "workhorse.checkpoint.name" => "send",
          "workhorse.budget.name" => "provider", "workhorse.checkpoint.permit.cost" => 2, "workhorse.operation.status" => "granted"
        })
      expect(output.events.count("workhorse.task.checkpoint_saved")).to eq(1)
    end
  end

  it "does not admit through an open transaction" do
    budgets(1)
    task_id = queue.enqueue("call", {}).task_id
    failure = nil
    worker.handle("call") do |_payload, context|
      @pool.with do |connection|
        connection.transaction do
          context.checkpoint("send", permit: permit) { raise "ran" }
        end
      end
    rescue W::Error => error
      failure = error
      raise
    end.run_once
    expect(failure.message).to include("autocommit")
    expect(status(task_id)["state"]).to eq("scheduled")
    expect(@connection.exec("SELECT * FROM workhorse.budget_bucket").ntuples).to eq(0)
  end

  def lose_permit_reply(subject)
    executor = subject.instance_variable_get(:@executor)
    allow(executor).to receive(:fenced_rows).and_wrap_original do |original, sql, params|
      rows = original.call(sql, params)
      raise W::DatabaseError.new("reply lost", nil) if sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1

      rows
    end
    executor
  end

  it "closes admission and retries the task if the reply to a committed charge is lost" do
    budgets(2)
    task_id = queue.enqueue("call", {}, max_attempts: 3).task_id
    subject = worker(retry_delay: 30)
    lose_permit_reply(subject)
    attempts = []
    subject.handle("call") do |_payload, context|
      %w[first second].each do |name|
        context.checkpoint(name, permit: permit) { raise "ran" }
      rescue W::DatabaseError => error
        attempts << error.message
      end
      expect { context.continue_as_new("next") }.to raise_error(W::DatabaseError, "reply lost")
      "ignored"
    end.run_once
    expect(attempts).to eq(["reply lost", "reply lost"])
    expect(tokens).to eq(1)
    expect(status(task_id).values_at("state", "current_attempt")).to eq(%w[scheduled 2])
  end

  it "propagates a durable wait after the handler catches a lost permit reply" do
    budgets(2)
    task_id = queue.enqueue("call", {}).task_id
    capture_stdout_records do |output|
      subject = worker
      executor = lose_permit_reply(subject)
      subject.handle("call") do |_payload, context|
        context.checkpoint("send", permit: permit) { raise "ran" }
      rescue W::DatabaseError
        context.sleep("nap", 3600)
      end.run_once
      expect(status(task_id)).to include("state" => "scheduled", "current_attempt" => "1", "error" => nil)
      expect(executor).not_to have_received(:fenced_rows).with(W::SqlCatalogue::FAIL_V2, anything)
      expect(executor).not_to have_received(:fenced_rows).with(W::SqlCatalogue::COMPLETE_V1, anything)
      expect(output.events).not_to include("workhorse.handler.signal_swallowed")
    end
  end

  it "keeps a terminal handler error after the handler catches a lost permit reply" do
    budgets(2)
    task_id = queue.enqueue("call", {}, max_attempts: 3).task_id
    terminal = W::CheckpointValueSizeLimitError.new("other", 2, 1)
    subject = worker(retry_delay: 30)
    lose_permit_reply(subject)
    subject.handle("call") do |_payload, context|
      context.checkpoint("send", permit: permit) { raise "ran" }
    rescue W::DatabaseError
      raise terminal, cause: nil
    end.run_once
    row = status(task_id)
    expect(row.values_at("state", "current_attempt")).to eq(%w[failed 1])
    expect(JSON.parse(row.fetch("error"))).to include("name" => terminal.class.name, "message" => terminal.message)
  end

  {own_budget: ["provider", 1], missing_budget: ["missing", 1], no_rate: ["cap", 1], over_burst: ["provider", 3]}.each do |reason, (budget, cost)|
    it "applies the retry policy only for a configuration error (#{reason})" do
      budgets(2)
      conflict = reason == :own_budget
      task_id = queue.enqueue("call", {}, budget: conflict ? budget : nil, max_attempts: 3,
        retry_policy: {"type" => "fixed", "delayMs" => 0}).task_id
      failure = nil
      overrides = []
      retry_delay = lambda do |attempt, _task|
        overrides << attempt
        3600
      end
      worker(retry_delay: retry_delay).handle("call") do |_payload, context|
        next "ok" if context.task.attempt == 2

        context.checkpoint("send", permit: permit.with(budget: budget, cost: cost)) { raise "ran" }
      rescue W::Error => error
        failure = error
        raise if reason == :missing_budget

        raise "wrapped"
      end.run_once
      expect(failure).to be_a(conflict ? W::CheckpointPermitConflictError : W::CheckpointPermitConfigurationError)
      expect(failure).to have_attributes(name: "send", budget: budget, cost: cost, reason: reason)
      expect(overrides).to be_empty
      expect(status(task_id).values_at("state", "current_attempt")).to eq(conflict ? %w[failed 1] : %w[succeeded 2])
      unless conflict
        event = @connection.exec_params(<<~SQL, [task_id]).first
          SELECT details FROM workhorse.task_event WHERE task_id = $1 AND event_type = 'retry_scheduled'
        SQL
        expect(JSON.parse(event.fetch("details"))).to include("retry_delay_source" => "policy:fixed", "retry_delay_ms" => 0)
      end
    end
  end

  it "keeps a conflict terminal even inside a permit configuration error" do
    task_id = queue.enqueue("call", {}, max_attempts: 3).task_id
    worker(retry_delay: 3600).handle("call") do
      raise W::CheckpointPermitConfigurationError.new("send", "missing", 1, :missing_budget),
        cause: W::CheckpointPermitConflictError.new("send", "provider", 1)
    end.run_once
    expect(status(task_id).values_at("state", "current_attempt")).to eq(%w[failed 1])
  end

  it "uses the worker override for an ordinary error with a permit error message" do
    task_id = queue.enqueue("call", {}, max_attempts: 3, retry_policy: {"type" => "fixed", "delayMs" => 0}).task_id
    worker(retry_delay: ->(_attempt, _task) { 3600 }).handle("call") do
      raise W::CheckpointPermitConfigurationError.new("send", "missing", 1, :missing_budget).message
    end.run_once
    expect(status(task_id).values_at("state", "current_attempt")).to eq(%w[scheduled 2])
  end

  it "waits for five parallel saves, keeps the lease, then admits another five on refill" do
    budgets(5)
    task_id = queue.enqueue("call", {}).task_id
    subject = worker(heartbeat: 0.05, lease: 2)
    executor = subject.instance_variable_get(:@executor)
    saving = Queue.new
    denied = Concurrent::Event.new
    release = Concurrent::Event.new
    statuses = Concurrent::Array.new
    allow(executor).to receive(:fenced_rows).and_wrap_original do |original, sql, params|
      if sql == W::SqlCatalogue::SAVE_CHECKPOINT_V3
        saving << params[3]
        raise "save did not resume" unless release.wait(10)
      end
      rows = original.call(sql, params)
      if sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1
        statuses << rows.first.fetch("status")
        denied.set if statuses.last == "denied"
      end
      rows
    end
    subject.handle("call") do |_payload, context|
      threads = Array.new(10) do |index|
        Thread.new { context.checkpoint(index.to_s, permit: permit) { index } }
      end
      begin
        expect(denied.wait(5)).to be(true)
        expect(Array.new(5) { saving.pop(timeout: 1) }).not_to include(nil)
        expect(@pool.available).to eq(3)
        heartbeat = -> { @connection.exec_params("SELECT heartbeat_at FROM workhorse.task_runtime WHERE task_id = $1", [task_id]).getvalue(0, 0) }
        first = heartbeat.call
        expect(context.cancellation.wait(0.3)).to be(false)
        expect(heartbeat.call).not_to eq(first)
        expect(statuses).to eq([*Array.new(5, "granted"), "denied"])
        refill
      ensure
        release.set
        threads.each { |thread| thread.join(5) }
      end
      threads.map(&:value)
    end.run_once
    expect(statuses).to eq([*Array.new(5, "granted"), "denied", *Array.new(5, "granted")])
    expect(JSON.parse(status(task_id)["result"])).to eq((0...10).to_a)
  end

  [false, true].each do |raise_after|
    it "suspends after a save and replays with a new fence even if the handler #{raise_after ? "raises" : "returns"}" do
      budgets(2)
      task_id = queue.enqueue("call", {}, budget: "task").task_id
      output = StringIO.new
      subject = worker(logger: Logger.new(output))
      effects = []
      claims = []
      denied = Concurrent::Event.new
      executor = subject.instance_variable_get(:@executor)
      allow(executor).to receive(:fenced_rows).and_wrap_original do |original, sql, params|
        rows = original.call(sql, params)
        denied.set if sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1 && rows.first["status"] == "denied"
        rows
      end
      subject.handle("call") do |_payload, context|
        claims << [context.task.attempt, context.task.fence_token]
        started = Concurrent::Event.new
        first = Thread.new do
          context.checkpoint("first", permit: permit.with(cost: 2)) do
            effects << "first"
            started.set
            raise "no denial" unless denied.wait(5)
            "saved"
          end
        end
        (claims.length == 1) ? started.wait(5) : first.value
        context.checkpoint("second", permit: permit) { effects << "second" }
      rescue W::HandlerContext::Suspension
        raise "after suspension" if raise_after
        "ignored"
      ensure
        first&.value
      end
      capture_stdout_records do |stdout|
        expect(subject.run_once).to be(true)
        expect(status(task_id)).to include("state" => "scheduled", "current_attempt" => "1", "error" => nil)
        expect(W::Admin.new(@pool).get_checkpoint(task_id, "first").value).to eq("saved")
        expect(output.string.scan("workhorse.handler.signal_swallowed:").size).to eq(1)
        expect(output.string).not_to include("workhorse.task.failed", "workhorse.task.completed")
        expect(tokens("task")).to eq(1.0)
        refill
        @connection.exec_params("UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE task_id = $1", [task_id])
        @connection.exec("SELECT workhorse.promote_v1(1)")
        expect(subject.run_once).to be(true)
        expect(stdout.writes).to be_empty
      end
      expect(status(task_id)["state"]).to eq("succeeded")
      expect(tokens("task")).to be < 1
      expect(claims.map(&:first)).to eq([1, 1])
      expect(claims.map(&:last).uniq.length).to eq(2)
      expect(effects).to eq(%w[first second])
      lines = output.string.lines.grep(/workhorse\.task\.checkpoint_permit:/)
      expect(lines.map { |line| JSON.parse(line[/\{.*\}/])["workhorse.operation.status"] }).to eq(%w[granted scheduled existing granted])
    end
  end

  %i[decision save].each do |stage|
    it "reconciles cancellation and stops new blocks after a stale permit #{stage}" do
      budgets(1)
      task_id = queue.enqueue("call", {}).task_id
      effects = []
      failures = []
      worker(heartbeat: 10, lease: 30).handle("call") do |_payload, context|
        queue.cancel(task_id, requested_by: "spec") if stage == :decision
        begin
          context.checkpoint("send", permit: permit) do
            effects << "send"
            queue.cancel(task_id, requested_by: "spec")
            1
          end
        rescue W::LeaseLostError => error
          failures << error.operation
        end
        context.checkpoint("next") { effects << "next" }
      rescue W::LeaseLostError => error
        failures << error.operation
        "ignored"
      end.run_once
      expect(failures).to eq(%i[checkpoint checkpoint])
      expect(effects).to eq((stage == :decision) ? [] : ["send"])
      expect(status(task_id)["state"]).to eq("canceled")
      expect(@connection.exec("SELECT * FROM workhorse.budget_bucket").ntuples).to eq((stage == :decision) ? 0 : 1)
    end
  end

  %w[first nested].each do |name|
    it "breaks an unsupported #{name} checkpoint dependency at the attempt timeout" do
      budgets(1)
      task_id = queue.enqueue("call", {}, max_attempts: 1, execution_timeout: 0.3).task_id
      reason = nil
      worker(heartbeat: 0.1, lease: 3).handle("call") do |_payload, context|
        context.checkpoint("first", permit: permit) do
          context.checkpoint(name, permit: permit) { raise "ran" }
        end
      ensure
        reason = context.cancellation.reason
      end.run_once
      expect(reason).to eq(:execution_timeout)
      expect(status(task_id)["state"]).to eq("failed")
    end
  end

  it "charges again for an unsaved effect and preserves the provider key on retry" do
    budgets(2)
    task_id = queue.enqueue("call", {}, max_attempts: 2).task_id
    keys = []
    subject = worker(retry_delay: 30).handle("call") do |_payload, context|
      context.checkpoint("send", permit: permit) do
        keys << "#{context.task.id}:send"
        raise "lost result" if keys.length == 1

        "sent"
      end
    end
    subject.run_once
    expect(tokens).to eq(1)
    @connection.exec_params("UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE task_id = $1", [task_id])
    @connection.exec("SELECT workhorse.promote_v1(1)")
    subject.run_once
    expect(tokens).to be < 1
    expect(keys).to eq(["#{task_id}:send", "#{task_id}:send"])
    expect(status(task_id).values_at("state", "current_attempt")).to eq(%w[succeeded 2])
  end
end
