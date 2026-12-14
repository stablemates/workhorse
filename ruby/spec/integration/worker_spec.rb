# frozen_string_literal: true

require "connection_pool"

RSpec.describe "Worker against PostgreSQL" do
  include_context "with a scratch database"

  before { @pool = ConnectionPool.new(size: 4, timeout: 5) { ScratchDatabase.connect } }

  after { @pool&.shutdown(&:close) }

  status_sql = <<~SQL
    SELECT COALESCE(outcome.state, runtime.state) AS state, outcome.result,
           COALESCE(outcome.error, runtime.error) AS error, COALESCE(outcome.current_attempt, runtime.current_attempt) AS attempt
      FROM workhorse.task task
      LEFT JOIN workhorse.task_runtime runtime ON runtime.task_id = task.id
      LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = task.id
     WHERE task.id = $1
  SQL

  define_method(:status) { |task_id| @connection.exec_params(status_sql, [task_id]).first }

  def worker(**options)
    W::Worker.new(@pool, queues: [@queue_name], polling_only: true, poll_interval: 0.01, disable_registry: true,
      **options)
  end

  def make_ready(task_id)
    @connection.exec_params("UPDATE workhorse.task_runtime SET run_at = clock_timestamp(), state = 'ready',
      ready_at = clock_timestamp() WHERE task_id = $1 AND state = 'scheduled'", [task_id])
  end

  it "completes a task and stores its result" do
    task_id = queue.enqueue("add", {"a" => 2, "b" => 3}).task_id
    seen = nil
    ran = worker.handle("add") { |payload, context|
      seen = context.task.attempt
      {"sum" => payload["a"] + payload["b"]}
    }.run_once

    expect(ran).to be(true)
    expect(seen).to eq(1)
    row = status(task_id)
    expect(row["state"]).to eq("succeeded")
    expect(JSON.parse(row["result"])).to eq({"sum" => 5})
  end

  it "records a failure and schedules the retry by the task's policy" do
    task_id = queue.enqueue("boom", {}, max_attempts: 2).task_id
    worker.handle("boom") { raise ArgumentError, "bad input" }.run_once

    row = status(task_id)
    expect(row["state"]).to eq("scheduled")
    expect(JSON.parse(row["error"]).values_at("name", "message")).to eq(["ArgumentError", "bad input"])
  end

  it "fails the task once its attempts run out and redacts nothing by default" do
    task_id = queue.enqueue("boom", {}, max_attempts: 1).task_id
    worker.handle("boom") { raise "last try" }.run_once

    row = status(task_id)
    expect(row["state"]).to eq("failed")
    expect(JSON.parse(row["error"])["stack"]).to include("last try")
  end

  it "replays a checkpoint in the retry instead of running its block again" do
    task_id = queue.enqueue("charge", {}, max_attempts: 2).task_id
    runs = 0
    subject = worker(retry_delay: 0).handle("charge") do |_payload, context|
      charge = context.checkpoint("charge") { runs += 1 }
      raise "network" if context.task.attempt == 1

      {"charge" => charge}
    end
    subject.run_once
    make_ready(task_id)
    subject.run_once

    expect(runs).to eq(1)
    row = status(task_id)
    expect([row["state"], row["attempt"], JSON.parse(row["result"])]).to eq(["succeeded", "2", {"charge" => 1}])
  end

  it "fails the task at once when a replayed checkpoint input differs and keeps the attempt" do
    task_id = queue.enqueue("charge", {}, max_attempts: 3).task_id
    runs = 0
    subject = worker(retry_delay: 0).handle("charge") do |_payload, context|
      amount = (context.task.attempt == 1) ? 1000 : 900
      context.checkpoint("charge", input: {"amountCents" => amount}) { runs += 1 }
      raise "network" if context.task.attempt == 1

      {"charged" => true}
    end
    subject.run_once
    make_ready(task_id)
    subject.run_once

    expect(runs).to eq(1)
    row = status(task_id)
    expect(row.values_at("state", "attempt")).to eq(%w[failed 2])
    expect(JSON.parse(row["error"])["name"]).to eq("Stablemates::Workhorse::CheckpointInputConflictError")
    stored = W::Admin.new(@pool).get_checkpoint(task_id, "charge")
    expect(stored.input_fingerprint).to eq(W.checkpoint_input_fingerprint({"amountCents" => 1000}))
  end

  it "replays a checkpoint whose input matches or whose stored row has no fingerprint" do
    task_id = queue.enqueue("charge", {}, max_attempts: 2).task_id
    runs = 0
    subject = worker(retry_delay: 0).handle("charge") do |_payload, context|
      input = (context.task.attempt == 1) ? nil : {"amountCents" => 1000}
      plain = context.checkpoint("plain") { runs += 1 }
      matched = context.checkpoint("charge", input: {"amountCents" => 1000}) { runs += 1 }
      later = (input.nil? ? context.checkpoint("later") { runs += 1 } : context.checkpoint("later", input: input) { runs += 1 })
      raise "network" if context.task.attempt == 1

      {"values" => [plain, matched, later]}
    end
    subject.run_once
    make_ready(task_id)
    subject.run_once

    expect(runs).to eq(3)
    row = status(task_id)
    expect([row["state"], JSON.parse(row["result"])]).to eq(["succeeded", {"values" => [1, 2, 3]}])
    expect(W::Admin.new(@pool).get_checkpoint(task_id, "later").input_fingerprint).to be_nil
  end

  it "releases a task whose type has no handler without charging the attempt" do
    task_id = queue.enqueue("unknown", {}).task_id
    subject = worker.handle("other") { {} }
    # A worker claims only the types of its handlers (SM-2085). A claim without that filter, as an
    # older worker sends, reaches the release path.
    allow(subject.executor).to receive(:rows).and_wrap_original do |original, sql, params = []|
      next original.call(sql, params) unless sql == W::SqlCatalogue::CLAIM_MANY_V2

      original.call(sql, -> { params.call[0..-2] + [nil] })
    end
    ran = subject.run_once

    expect(ran).to be(false)
    expect(status(task_id).values_at("state", "attempt")).to eq(%w[ready 1])
  end

  it "suspends a durable sleep and completes after the wake" do
    task_id = queue.enqueue("nap", {}).task_id
    subject = worker.handle("nap") do |_payload, context|
      context.sleep("nap", 0.2)
      {"woke" => true}
    end
    subject.run_once
    expect(status(task_id)["state"]).to eq("scheduled")

    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 5
    until status(task_id)["state"] == "succeeded" || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
      subject.run_once
      sleep 0.05
    end
    expect(status(task_id)["state"]).to eq("succeeded")
  end

  it "logs a handler that swallows its suspension signal and keeps the wait" do
    task_id = queue.enqueue("nap", {}).task_id
    output = StringIO.new
    worker(logger: Logger.new(output)).handle("nap") { |_payload, context|
      begin
        context.sleep("nap", 3600)
      rescue Exception # rubocop:disable Lint/RescueException
        nil
      end
      {"swallowed" => true}
    }.run_once

    expect(status(task_id)["state"]).to eq("scheduled")
    # SM-2016: exactly one warning, with the outcome and the task and worker identity.
    records = output.string.lines.grep(/ workhorse\.handler\.signal_swallowed: /)
    expect(records.size).to eq(1), output.string
    expect(records.first).to start_with("W, ")
    expect(records.first).to include("workhorse.handler.signal_swallowed: Task handler swallowed its abort signal {")
    attributes = JSON.parse(records.first[/\{.*\}/])
    expect(attributes).to include(
      "workhorse.handler.outcome" => "suspended",
      "workhorse.task.id" => task_id.to_s,
      "workhorse.worker.id" => an_instance_of(String)
    )
  end

  it "unwinds a scheduled sleep whose release the heartbeat reports as a lost lease first" do
    task_id = queue.enqueue("nap", {}).task_id
    context = nil
    continued = false
    output = StringIO.new
    # Only a heartbeat status reports the lost lease. The lease is longer than the 5 s wait, so the
    # lease watchdog cannot end the attempt first.
    subject = worker(lease: 10, heartbeat: 0.1, logger: Logger.new(output)).handle("nap") do |_payload, handler_context|
      context = handler_context
      context.sleep("nap", 3600)
      continued = true
      {}
    end
    allow(subject.instance_variable_get(:@executor)).to receive(:fenced_rows).and_wrap_original do |original, sql, *arguments|
      rows = original.call(sql, *arguments)
      if sql == W::SqlCatalogue::SCHEDULE_WAIT_V2
        deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 5
        sleep 0.01 until context.cancellation.reason == :lease_lost ||
            Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
      end
      rows
    end
    subject.run_once

    expect([context.cancellation.reason, continued]).to eq([:lease_lost, false])
    expect(status(task_id)["state"]).to eq("scheduled")
    finished = output.string.lines.find { |line| line.include?("workhorse.task.execution_finished") }
    expect(JSON.parse(finished[/\{.*\}/])["workhorse.handler.outcome"]).to eq("suspended")
  end

  # TypeScript writes the canceled outcome only after PostgreSQL accepts the acknowledgement. The
  # heartbeat submits the cancellation first, so an acknowledgement that fails or that PostgreSQL
  # refuses must not give a canceled execution record.
  %w[fails refused].each do |acknowledgement|
    it "writes no canceled execution record when the cancellation acknowledgement #{acknowledgement}" do
      task_id = queue.enqueue("cancel-me", {}).task_id
      output = StringIO.new
      subject = worker(lease: 10, heartbeat: 0.1, logger: Logger.new(output)).handle("cancel-me") do |_payload, context|
        expect(queue.cancel(task_id, requested_by: "spec").status).to eq(:cancel_requested)
        deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 10
        sleep 0.01 until context.cancellation.cancelled? || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
        expect(context.cancellation.cancelled?).to be(true)
        raise "the handler stopped for the cancellation"
      end
      allow(subject.instance_variable_get(:@executor)).to receive(:fenced_rows).and_wrap_original do |original, sql, *arguments|
        next original.call(sql, *arguments) unless sql == W::SqlCatalogue::ACKNOWLEDGE_CANCEL_V1
        raise PG::ConnectionBad, "the acknowledgement failed" if acknowledgement == "fails"

        [{"accepted" => "f"}]
      end
      begin
        subject.run_once
      rescue
        nil
      end

      expect(output.string).to include("workhorse.handler.finished")
      finished = output.string.lines.select { |line| line.include?("workhorse.task.execution_finished") }
      expect(finished.map { |line| JSON.parse(line[/\{.*\}/])["workhorse.handler.outcome"] }).not_to include("canceled")
    end
  end

  [false, true].each do |second|
    it "distinguishes a renamed single child from a second child (second=#{second})" do
      parent = queue.enqueue("rename-parent", {}).task_id
      name = "a"
      refusal = nil
      subject = worker
      child_queue = "#{@queue_name}-children"
      child_worker = W::Worker.new(@pool, queues: [child_queue], polling_only: true, disable_registry: true).handle("rename-child") { nil }
      subject.handle("rename-parent") do |_payload, context|
        begin
          context.run_child("a", "rename-child", {}, queue: child_queue) if second
          context.run_child(name, "rename-child", {}, queue: child_queue)
        rescue W::ConflictError, W::LimitExceededError => error
          refusal = error
        end
        nil
      end
      expect(subject.run_once).to be(true)
      expect(status(parent)["state"]).to eq("blocked")
      expect(child_worker.run_once).to be(true)
      name = "b"
      expect(subject.run_once).to be(true)
      expect(refusal).to be_a(second ? W::LimitExceededError : W::ConflictError)
      expect(refusal.message).to include('stored child "a", requested child "b"') unless second
      expect(@connection.exec_params("SELECT child_name FROM workhorse.task_child WHERE parent_task_id = $1", [parent]).column_values(0)).to eq(["a"])
    end
  end

  # A handler replays the same child calls on each attempt, so each child limit refusal ends the task
  # with no retry (SM-2025).
  {"second-set" => ["failed", 1, "LimitExceededError"], "second-single" => ["failed", 1, "LimitExceededError"],
   "large-set" => ["failed", 1, "LimitExceededError"], "changed-set" => ["failed", 1, "ConflictError"]}.each do |shape, expected|
    it "settles a #{shape} refusal as #{expected[0]} at attempt #{expected[1]}" do
      parent = queue.enqueue("agent-loop", {}, max_attempts: 5).task_id
      child_queue = "#{@queue_name}-tools"
      value = 1
      subject = worker
      tools = W::Worker.new(@pool, queues: [child_queue], polling_only: true, disable_registry: true).handle("tool") { |payload| payload }
      tool = ->(name, payload) { W::ChildTaskRequest.new(name: name, task_type: "tool", payload: payload, options: {queue: child_queue}) }
      subject.handle("agent-loop") do |_payload, context|
        case shape
        when "large-set" then context.run_children(Array.new(101) { |index| tool.call("t#{index}", 1) })
        when "second-single"
          context.run_child("research", "tool", 1, queue: child_queue)
          context.run_child("calculate", "tool", 2, queue: child_queue)
        else
          context.run_children([tool.call("research", value)])
          context.run_children([tool.call("calculate", 2)]) if shape == "second-set"
        end
        nil
      end
      expect(subject.run_once).to be(true)
      unless shape == "large-set"
        expect(tools.run_once).to be(true)
        value = 2 if shape == "changed-set"
        expect(subject.run_once).to be(true)
      end
      row = status(parent)
      expect([row["state"], row["attempt"].to_i]).to eq(expected[0, 2])
      expect(JSON.parse(row["error"])["name"]).to end_with(expected[2])
    end
  end

  it "shows a callback that failed to enqueue in the group snapshot" do
    group_id = @connection.exec_params(
      "SELECT DISTINCT group_id FROM workhorse.create_task_group_v1($1::jsonb, $2::jsonb, true)",
      [JSON.generate("onFinish" => {"queue" => "rb-lost-callbacks", "type" => "done", "payload" => {}, "concurrencyKey" => "tenant-7"}),
        JSON.generate([{"queue" => "rb-lost-members", "type" => "work", "payload" => {}}])]
    ).getvalue(0, 0)
    @connection.exec("SELECT workhorse.set_queue_tier_v1('rb-lost-callbacks', 'fast', 'ruby-test', 'test')")
    @connection.exec("SELECT workhorse.complete_v1(task_id, 'rb-member-worker', fence_token, 'null'::jsonb) " \
      "FROM workhorse.claim_v1('rb-lost-members', 'rb-member-worker', 30000)")
    occurred_at = @connection.exec_params("SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') " \
      "FROM workhorse.task_group_event WHERE group_id = $1 AND event_type = 'callback_failed'", [group_id]).getvalue(0, 0)
    callbacks = queue.get_task_group(group_id).callbacks
    expect(callbacks.size).to eq(1)
    callback = callbacks.first
    expect(callback.task_id).to be_nil
    expect(callback.failure.code).to eq("P1007")
    expect(callback.failure.message).to eq("fast-tier queue rb-lost-callbacks does not support concurrency keys")
    expect(callback.failure.failed_at).to eq(Time.iso8601(occurred_at))
  end

  it "suspends a parent on its children and joins their results on replay" do
    single = queue.enqueue("single", {}).task_id
    fan = queue.enqueue("fan", {}).task_id
    subject = worker.handle("child") { |payload| payload["n"] * 2 }
    subject.handle("single") do |_payload, context|
      {"doubled" => context.run_child("double", "child", {"n" => 21}), "attempt" => context.task.attempt}
    end
    subject.handle("fan") do |_payload, context|
      children = [1, 2].map { |n| W::ChildTaskRequest.new(name: "c#{n}", task_type: "child", payload: {"n" => n}) }
      {"joined" => context.run_children_all(children), "attempt" => context.task.attempt}
    end

    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 10
    until [single, fan].all? { |id| status(id)["state"] == "succeeded" } ||
        Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
      subject.run_once
    end
    expect([single, fan].map { |id| status(id).then { |row| [row["state"], JSON.parse(row["result"])] } }).to eq(
      [["succeeded", {"doubled" => 42, "attempt" => 1}], ["succeeded", {"joined" => {"c1" => 2, "c2" => 4}, "attempt" => 1}]]
    )
    queues = @connection.exec_params("SELECT task.queue_name FROM workhorse.task_child child JOIN workhorse.task task " \
      "ON task.id = child.child_task_id WHERE child.parent_task_id = ANY($1::uuid[])", ["{#{single},#{fan}}"])
    expect(queues.column_values(0)).to eq([@queue_name] * 3)
  end

  it "refuses a change to cancel_with_parent on replay" do
    parent = queue.enqueue("parent", {}).task_id
    activations = 0
    subject = worker.handle("child") { "done" }
    subject.handle("parent") do |_payload, context|
      activations += 1
      context.run_child("one", "child", {}, cancel_with_parent: activations == 1)
    rescue W::ConflictError
      "conflict"
    end
    expect(subject.run_once).to be(true)
    row = @connection.exec_params("SELECT request_fingerprint, cancel_with_parent FROM workhorse.task_child WHERE parent_task_id = $1", [parent]).first
    expect(JSON.parse(row.fetch("request_fingerprint"))).to include("cancelWithParent" => true)
    expect(row.fetch("cancel_with_parent")).to eq("t")
    2.times { subject.run_once unless status(parent)["state"] == "succeeded" }
    expect(JSON.parse(status(parent).fetch("result"))).to eq("conflict")
  end

  %i[run_children run_children_all].each do |operation|
    it "stores cancel_with_parent only for the selected children of #{operation}" do
      parent = queue.enqueue("parent", {}).task_id
      subject = worker.handle("child") { "done" }
      subject.handle("parent") do |_payload, context|
        children = {"linked" => {cancel_with_parent: true}, "independent" => {cancel_with_parent: false}, "default" => {}}
        context.public_send(operation, children.map do |name, options|
          W::ChildTaskRequest.new(name: name, task_type: "child", payload: {}, options: options)
        end)
        "joined"
      end
      expect(subject.run_once).to be(true)
      rows = @connection.exec_params("SELECT child_name, request_fingerprint, cancel_with_parent FROM workhorse.task_child WHERE parent_task_id = $1", [parent])
      expect(rows.to_h { |row| [row.fetch("child_name"), row.fetch("cancel_with_parent")] })
        .to eq("linked" => "t", "independent" => "f", "default" => "f")
      requests = rows.to_h { |row| [row.fetch("child_name"), JSON.parse(row.fetch("request_fingerprint"))] }
      expect(requests.fetch("linked")).to include("cancelWithParent" => true)
      expect(requests.fetch("independent")).not_to have_key("cancelWithParent")
      expect(requests.fetch("default")).not_to have_key("cancelWithParent")
      4.times { subject.run_once unless status(parent)["state"] == "succeeded" }
      expect(JSON.parse(status(parent).fetch("result"))).to eq("joined")
    end
  end

  it "puts a child request with no queue on the queue of the parent task" do
    parent = queue.enqueue("parent", {}).task_id
    other = "#{@queue_name}-other"
    # The first queue of this worker is not the queue of the parent task.
    subject = W::Worker.new(@pool, queues: ["#{@queue_name}-first", @queue_name], polling_only: true,
      poll_interval: 0.01, disable_registry: true)
    subject.handle("parent") do |_payload, context|
      context.run_children([W::ChildTaskRequest.new(name: "unnamed", task_type: "child", payload: {}),
        W::ChildTaskRequest.new(name: "named", task_type: "child", payload: {}, options: {queue: other})])
    end
    expect(subject.run_once).to be(true)

    rows = @connection.exec_params("SELECT child.child_name, task.queue_name FROM workhorse.task_child child " \
      "JOIN workhorse.task task ON task.id = child.child_task_id WHERE child.parent_task_id = $1", [parent])
    expect(rows.to_h { |row| [row["child_name"], row["queue_name"]] }).to eq("unnamed" => @queue_name, "named" => other)
  end

  [false, true].each do |set|
    it "keeps the queue of a stored child when a replay names no queue (set=#{set})" do
      parent = queue.enqueue("parent", {}, max_attempts: 1).task_id
      legacy = "#{@queue_name}-legacy"
      subject = W::Worker.new(@pool, queues: [@queue_name, legacy], polling_only: true, poll_interval: 0.01,
        disable_registry: true)
      activations = 0
      subject.handle("child") { {"receipt" => 1} }
      subject.handle("parent") do |_payload, context|
        activations += 1
        # The first activation acts as an earlier SDK, which put a child with no queue on another
        # queue. The replay names no queue, so it keeps the queue of the stored child.
        options = (activations == 1) ? {queue: legacy, max_attempts: 1} : {max_attempts: 1}
        if set
          context.run_children_all([W::ChildTaskRequest.new(name: "charge", task_type: "child", payload: {},
            options: options)])
        else
          context.run_child("charge", "child", {}, **options)
        end
      end

      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 10
      until %w[succeeded failed].include?(status(parent)["state"]) ||
          Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
        subject.run_once
      end
      expect(activations).to eq(2)
      expect(status(parent)["state"]).to eq("succeeded")
      expect(JSON.parse(status(parent)["result"])).to eq(set ? {"charge" => {"receipt" => 1}} : {"receipt" => 1})
    end
  end

  it "rejects inbox signals without delivery when the task lacks the exact handler version" do
    [nil, "inbox-V1"].each do |version|
      task_id = queue.enqueue("inbox", {}, handler_version: version).task_id
      result = queue.send_inbox_signal(task_id, "updates", "ready", idempotency_key: "one", requested_by: "spec",
        expected_handler_version: "inbox-v1")
      expect(result).to eq(:stale)
      expect(@connection.exec_params("SELECT 1 FROM workhorse.task_signal_inbox WHERE task_id = $1", [task_id]).values)
        .to be_empty
    end
  end

  it "replays inbox signals by receive ID across a suspension" do
    task_id = queue.enqueue("inbox", {}, handler_version: "inbox-v1").task_id
    send_update = lambda do |key, value|
      queue.send_inbox_signal(task_id, "updates", {"value" => value}, idempotency_key: key, requested_by: "spec",
        expected_handler_version: "inbox-v1")
    end
    expect(send_update.call("one", 1)).to eq(:accepted)
    expect(send_update.call("one", 1)).to eq(:duplicate)
    expect { send_update.call("one", 9) }.to raise_error(W::SignalIdempotencyConflictError)
    expect(send_update.call("two", 2)).to eq(:accepted)

    subject = worker.handle_versioned("inbox", "inbox-v1") do |_payload, context|
      %w[first first second third].map { |id| context.receive_signal("updates", id, timeout: 60) }
    end
    subject.run_once
    expect(status(task_id)["state"]).to eq("scheduled")
    expect(send_update.call("three", 3)).to eq(:accepted)
    subject.run_once
    row = status(task_id)
    expect([row["state"], row["attempt"]]).to eq(["succeeded", "1"])
    expect(JSON.parse(row["result"])).to eq([1, 1, 2, 3].map { |value| {"value" => value} })
    expect(send_update.call("four", 4)).to eq(:stale)
  end

  it "fails without a retry when a receive ID changes mailbox" do
    task_id = queue.enqueue("inbox", {}, max_attempts: 3, handler_version: "inbox-v1").task_id
    queue.send_inbox_signal(task_id, "updates", "ready", idempotency_key: "one", requested_by: "spec",
      expected_handler_version: "inbox-v1")
    worker.handle_versioned("inbox", "inbox-v1") do |_payload, context|
      context.receive_signal("updates", "first")
      context.receive_signal("other", "first")
    end.run_once
    row = status(task_id)
    expect([row["state"], row["attempt"]]).to eq(["failed", "1"])
    expect(JSON.parse(row["error"])["name"]).to eq(W::ConflictError.name)
  end

  it "resumes a signal wait and a human wait with what was delivered" do
    task_id = queue.enqueue("review", {}).task_id
    subject = worker.handle("review") do |_payload, context|
      signal = context.wait_for_signal("upload")
      decision = context.wait_for_human("approve", {"file" => signal["file"]})
      {"signal" => signal, "decision" => decision}
    end
    subject.run_once
    expect(status(task_id)["state"]).to eq("scheduled")
    queue.send_signal(task_id, "upload", {"file" => "a.csv"}, idempotency_key: "upload-1", requested_by: "spec")
    subject.run_once
    expect(status(task_id)["state"]).to eq("scheduled")
    queue.complete_human_wait(task_id, "approve", {"approved" => true}, idempotency_key: "approve-1",
      requested_by: "spec")
    subject.run_once

    row = status(task_id)
    expect([row["state"], row["attempt"], JSON.parse(row["result"])]).to eq(
      ["succeeded", "1", {"signal" => {"file" => "a.csv"}, "decision" => {"approved" => true}}]
    )
  end

  # PostgreSQL rate-limits a progress write that comes less than 100 ms after the previous one. A
  # host stall between the two writes can let the second one through (SM-1794). So the spec moves
  # the stored time of the first write one minute forward. Only a stall of a minute then lets the
  # second write leave the window.
  it "round-trips progress and rate-limits a quick change" do
    task_id = queue.enqueue("report", {}).task_id
    seen = nil
    worker.handle("report") { |_payload, context|
      saved = context.set_progress({"done" => 1})
      @connection.exec_params("UPDATE workhorse.task_progress SET updated_at = updated_at + interval '1 minute'
        WHERE task_id = $1", [task_id])
      retry_after = begin
        context.set_progress({"done" => 2})
      rescue W::ProgressRateLimitedError => e
        e.retry_after
      end
      seen = [saved.value, saved.revision, context.get_progress.value, retry_after.positive?]
      {}
    }.run_once

    expect(seen).to eq([{"done" => 1}, 1, {"done" => 1}, true])
    expect(status(task_id)["state"]).to eq("succeeded")
  end

  it "continues as new with the explicit input" do
    rate = W::RateLimit.new(limit: 1, interval: 60, burst: 1)
    queue.sync_budgets("test", [W::BudgetDefinition.new(name: "provider", rate: rate)])
    task_id = queue.enqueue("report", {}).task_id
    worker.handle("report") do |payload, context|
      next if payload == "next"
      context.checkpoint("page", permit: W::CheckpointPermit.new(budget: "provider")) do
        expect { context.continue_as_new("early") }.to raise_error(W::Error, /during a checkpoint permit/)
        "saved"
      end
      context.continue_as_new("next")
    end.run_once

    expect(status(task_id)["state"]).to eq("succeeded")
    rows = @connection.exec("SELECT payload FROM workhorse.task JOIN workhorse.task_continuation ON id = successor_task_id")
    expect(rows.map { |row| W::Values.parse_json(row.fetch("payload")) }).to eq(["next"])
  end

  it "reports success after a swallowed continuation" do
    task_id = queue.enqueue("report", {}).task_id
    output = StringIO.new
    worker(logger: Logger.new(output)).handle("report") { |payload, context|
      next "done" if payload == "next"

      begin
        context.continue_as_new("next")
      rescue W::HandlerContext::Suspension
        "ignored"
      end
    }.run_once
    source = output.string.lines.select { |line| line.include?(task_id.to_s) }
    %w[workhorse.handler.signal_swallowed workhorse.task.execution_finished].each do |event|
      records = source.select { |line| line.include?(" #{event}: ") }
      expect(records.size).to eq(1), output.string
      expect(JSON.parse(records.first[/\{.*\}/])).to include(
        "workhorse.handler.outcome" => "succeeded", "workhorse.task.id" => task_id.to_s
      )
    end
    expect(source.join).not_to include(" workhorse.task.completed: ")
  end

  it "can finish at the continuation limit" do
    task_id = queue.enqueue("report", {}).task_id
    @connection.exec_params(<<~SQL, [task_id])
      INSERT INTO workhorse.task_continuation(task_id, root_task_id, generation, predecessor_task_id)
      VALUES ($1, gen_random_uuid(), 100, gen_random_uuid())
    SQL
    worker.handle("report") { |_payload, context|
      expect { context.continue_as_new("next") }.to raise_error(W::LimitExceededError)
      "finished"
    }.run_once
    expect(JSON.parse(status(task_id)["result"])).to eq("finished")
  end

  it "returns the cooldown instant for an unrelated budget with a rate" do
    rate = W::RateLimit.new(limit: 1, interval: 1, burst: 1)
    queue.sync_budgets("provider", [W::BudgetDefinition.new(name: "account", rate: rate),
      W::BudgetDefinition.new(name: "cap", max_active: 1)])
    task_id = queue.enqueue("report", {}).task_id
    seen = nil
    worker.handle("report") { |_payload, context|
      seen = %w[account cap unknown].map { |name| context.cooldown(name, 1) }
      {}
    }.run_once

    expect(status(task_id)["state"]).to eq("succeeded")
    row = @connection.exec("SELECT refilled_at FROM workhorse.budget_bucket WHERE budget_name = 'account'").first
    expect(seen).to eq([W::Values.parse_time(row.fetch("refilled_at")), nil, nil])
  end

  it "cancels the handler and keeps the task when the lease is taken over" do
    task_id = queue.enqueue("slow", {}).task_id
    reason = nil
    # Only a heartbeat status reports the new fence. The lease is longer than the 5 s wait, so the
    # lease watchdog cannot end the attempt first.
    subject = worker(lease: 10, heartbeat: 0.1).handle("slow") do |_payload, context|
      @connection.exec_params("UPDATE workhorse.task_runtime SET fence_token = fence_token + 1 WHERE task_id = $1",
        [task_id])
      context.cancellation.wait(5)
      reason = context.cancellation.reason
      {"late" => true}
    end
    subject.run_once

    expect(reason).to eq(:lease_lost)
    expect(status(task_id)["state"]).to eq("active")
  end

  # The handler moves a boundary into the past in PostgreSQL and returns at once. The worker's own
  # timers still wait for the claimed values and the heartbeat does not run in between, so the
  # boundary is due only when the completion write arrives.
  [["deadline", "deadline_at", "deadline_exceeded", "deadline_exceeded"],
    ["attempt timeout", "attempt_timeout_at", "timeout_exceeded", "timeout"]].each do |boundary, column, expiration, outcome|
    it "settles a #{boundary} that comes due before the completion write as #{outcome}" do
      task_id = queue.enqueue("late", {}, max_attempts: 1, deadline: Time.now + 3600,
        execution_timeout: 3600).task_id
      output = StringIO.new
      worker(lease: 30, heartbeat: 10, logger: Logger.new(output)).handle("late") {
        @connection.exec_params("UPDATE workhorse.task_runtime SET #{column} = clock_timestamp() - interval '1 second'
          WHERE task_id = $1", [task_id])
        {"late" => true}
      }.run_once

      row = status(task_id)
      expect(row["state"]).to eq("failed")
      expect(row["result"]).to be_nil
      expect(output.string).to include("workhorse.task.completion_rejected")
      expect(output.string).to include(%("workhorse.expiration.status":"#{expiration}"))
      expect(output.string).to include(%("workhorse.handler.outcome":"#{outcome}"))
    end
  end

  it "acknowledges a cancellation requested before the completion write" do
    task_id = queue.enqueue("late", {}, max_attempts: 1).task_id
    output = StringIO.new
    worker(lease: 30, heartbeat: 10, logger: Logger.new(output)).handle("late") {
      expect(queue.cancel(task_id, requested_by: "spec").status).to eq(:cancel_requested)
      {"late" => true}
    }.run_once

    expect(status(task_id)["state"]).to eq("canceled")
    expect(output.string).to include(%("workhorse.handler.outcome":"canceled"))
  end

  # The worker's own expiration answers stale, so the task stays active with an overdue deadline.
  # run_once also runs a due tick before the claim that finds no task. If the attempt takes more
  # than the 1 s default interval, that tick settles the deadline (SM-1795). The interval of one
  # hour lets only the tick before the first claim run.
  it "leaves a task whose lease was taken over before the completion write to recovery" do
    task_id = queue.enqueue("late", {}, max_attempts: 1, deadline: Time.now + 3600).task_id
    output = StringIO.new
    worker(lease: 30, heartbeat: 10, maintenance_interval: 3600, logger: Logger.new(output)).handle("late") {
      @connection.exec_params("UPDATE workhorse.task_runtime SET fence_token = fence_token + 1,
        deadline_at = clock_timestamp() - interval '1 second' WHERE task_id = $1", [task_id])
      {"late" => true}
    }.run_once

    expect(status(task_id)["state"]).to eq("active")
    expect(output.string).to include(%("workhorse.handler.outcome":"lease_lost"))
  end

  # The handler moves the attempt timeout 2.5 s later in PostgreSQL only, so the worker clock runs
  # ahead by more than the 2 s lease. PostgreSQL answers not_due until its own clock reaches the
  # timeout. Each expiry request locks the task row, and a heartbeat in that time answers busy. If the
  # renewals stop, the lease lapses and the reason is lease_lost. With the backoff, the worker sends
  # about 11 requests. A fixed 5 ms retry sends hundreds, so the count bound fails (SM-1701). The
  # timeout of 1.5 s gives the handler time to move the stored value before the local timer fires.
  it "keeps renewals while the worker clock leads the attempt timeout by more than one lease" do
    @connection.exec(<<~SQL)
      CREATE SEQUENCE public.workhorse_test_expiry_asks;
      ALTER FUNCTION workhorse.expire_owned_v1(uuid, text, bigint) RENAME TO expire_owned_v1__counted;
      CREATE FUNCTION workhorse.expire_owned_v1(p_task_id uuid, p_worker_id text, p_fence_token bigint)
      RETURNS text LANGUAGE plpgsql AS $counted$
      BEGIN
        PERFORM nextval('public.workhorse_test_expiry_asks');
        RETURN workhorse.expire_owned_v1__counted(p_task_id, p_worker_id, p_fence_token);
      END;
      $counted$;
    SQL
    task_id = queue.enqueue("slow", {}, max_attempts: 1, execution_timeout: 1.5).task_id
    reason = nil
    expiry = nil
    after_expiry = nil
    subject = worker(lease: 2, heartbeat: 0.2, maintenance_interval: 3600).handle("slow") do |_payload, context|
      expiry = @connection.exec_params("UPDATE workhorse.task_runtime SET attempt_timeout_at = attempt_timeout_at +
        interval '2500 milliseconds' WHERE task_id = $1 AND attempt_timeout_at > clock_timestamp()
        RETURNING attempt_timeout_at::text", [task_id]).getvalue(0, 0)
      context.cancellation.wait(30)
      after_expiry = @connection.exec_params("SELECT clock_timestamp() >= $1::timestamptz", [expiry]).getvalue(0, 0)
      reason = context.cancellation.reason
      context.cancellation.check!
    end
    subject.run_once

    asks = Integer(@connection.exec("SELECT last_value FROM public.workhorse_test_expiry_asks").getvalue(0, 0), 10)
    expect(reason).to eq(:execution_timeout)
    expect(after_expiry).to eq("t")
    expect(status(task_id)["state"]).to eq("failed")
    expect(asks).to be <= 20
  ensure
    @connection.exec(<<~SQL)
      DROP FUNCTION IF EXISTS workhorse.expire_owned_v1(uuid, text, bigint);
      ALTER FUNCTION workhorse.expire_owned_v1__counted(uuid, text, bigint) RENAME TO expire_owned_v1;
      DROP SEQUENCE IF EXISTS public.workhorse_test_expiry_asks;
    SQL
  end

  it "rejects a result that breaks the task type's registered contract" do
    task_type = "typed.#{@queue_name}"
    version = W::TaskContractVersion.new(result_schema: {"type" => "object", "required" => ["ok"]})
    queue.sync_contracts(task_type => W::TaskTypeContracts.new(current_version: "v1", versions: {"v1" => version}))
    task_id = queue.enqueue(task_type, {}, max_attempts: 1).task_id
    worker.handle(task_type) { {"wrong" => true} }.run_once

    row = status(task_id)
    expect(row["state"]).to eq("failed")
    expect(JSON.parse(row["error"])["name"]).to eq("Stablemates::Workhorse::ContractValidationError")
  end

  it "stamps a contracted child with the contract PostgreSQL holds" do
    child_type = "typed.child.#{@queue_name}"
    version = W::TaskContractVersion.new(payload_schema: {"type" => "object", "required" => ["n"]})
    queue.sync_contracts(child_type => W::TaskTypeContracts.new(current_version: "v1", versions: {"v1" => version}))
    single = queue.enqueue("single", {}).task_id
    fan = queue.enqueue("fan", {}).task_id
    subject = worker.handle(child_type) { |payload| payload["n"] * 2 }
    subject.handle("single") { |_payload, context| context.run_child("double", child_type, {"n" => 21}) }
    subject.handle("fan") do |_payload, context|
      context.run_children_all([1, 2].map { |n| W::ChildTaskRequest.new(name: "c#{n}", task_type: child_type, payload: {"n" => n}) })
    end

    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 10
    until [single, fan].all? { |id| status(id)["state"] == "succeeded" } ||
        Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
      subject.run_once
    end
    expect([single, fan].map { |id| JSON.parse(status(id)["result"]) }).to eq([42, {"c1" => 2, "c2" => 4}])
    versions = @connection.exec_params("SELECT task.contract_version FROM workhorse.task_child child JOIN workhorse.task task " \
      "ON task.id = child.child_task_id WHERE child.parent_task_id = ANY($1::uuid[])", ["{#{single},#{fan}}"])
    expect(versions.column_values(0)).to eq(%w[v1] * 3)
  end

  %i[single set].each do |kind|
    it "fails an unpinned parent on a named #{kind} join without creating children" do
      parent_id = queue.enqueue("parent", {}, max_attempts: 5).task_id
      child_type = "named.child.#{@queue_name}"
      parent = worker.handle_versioned("parent", "parent-blue") do |_payload, context|
        if kind == :single
          context.run_child_in("estimate", "calculate", child_type, {}, handler_version: "calculate-green")
        else
          child = W::ChildTaskRequest.new(name: "calculate", task_type: child_type, payload: {})
          context.run_children_in("estimate", [child])
        end
      end
      expect(parent.run_once).to be(true)
      row = status(parent_id)
      expect([row["state"], row["attempt"].to_i]).to eq(["failed", 1])
      expect(JSON.parse(row["error"])["name"]).to eq("Stablemates::Workhorse::ConflictError")
      counts = @connection.exec_params(<<~SQL, [parent_id, child_type])
        SELECT (SELECT count(*) FROM workhorse.task_child WHERE parent_task_id = $1),
               (SELECT count(*) FROM workhorse.task_dependency WHERE dependent_task_id = $1),
               (SELECT count(*) FROM workhorse.task WHERE task_type = $2)
      SQL
      expect(counts.values.first).to eq(%w[0 0 0])
    end
  end

  it "rejects a change to cancel_with_parent when it replays a named child" do
    parent_id = queue.enqueue("parent", {}, handler_version: "parent-blue").task_id
    selected = false
    child = worker.handle_versioned("child", "calculate-green") { "done" }
    parent = worker.handle_versioned("parent", "parent-blue") do |_payload, context|
      context.run_child_in("estimate", "calculate", "child", {},
        handler_version: "calculate-green", cancel_with_parent: selected)
    end
    expect(parent.run_once).to be(true)
    expect(status(parent_id)["state"]).to eq("blocked")
    expect(child.run_once).to be(true)
    expect(status(parent_id)["state"]).to eq("ready")
    selected = true
    expect(parent.run_once).to be(true)
    row = status(parent_id)
    expect(row["state"]).to eq("failed")
    expect(JSON.parse(row["error"])["name"]).to eq("Stablemates::Workhorse::ConflictError")
  end

  it "replays children with the same name under the contract of each named join" do
    child_type = "named.child.#{@queue_name}"
    child_queue = "#{@queue_name}-children"
    budget = "named-join-budget"
    version = W::TaskContractVersion.new(payload_schema: {"type" => "object", "required" => ["value"]})
    queue.sync_contracts(child_type => W::TaskTypeContracts.new(current_version: "v1", versions: {"v1" => version}))
    parent_id = queue.enqueue("parent", {}, max_attempts: 1, handler_version: "parent-blue").task_id
    parent = worker.handle_versioned("parent", "parent-blue") do |_payload, context|
      options = {
        queue: child_queue, budget: budget, budget_cost: 2,
        handler_version: "calculate-green", cancel_with_parent: true
      }
      request = W::ChildTaskRequest.new(name: "calculate", task_type: child_type, payload: {"value" => 1},
        options: options)
      first = context.run_children_all_in("estimate", [request])
      second = context.run_child_in("confirm", "calculate", child_type, {"value" => 2},
        queue: child_queue, budget: budget, budget_cost: 3, cancel_with_parent: false)
      [first.fetch("calculate"), second]
    end
    child = W::Worker.new(@pool, queues: [child_queue], polling_only: true, disable_registry: true)
      .handle_versioned(child_type, "calculate-green") { |payload| payload }
    expect(parent.run_once).to be(true)
    queue.sync_contracts(child_type => W::TaskTypeContracts.new(current_version: "v2", versions: {"v1" => version, "v2" => version}))
    [child, parent, child, parent].each { |subject| expect(subject.run_once).to be(true) }
    expect(status(parent_id)["state"]).to eq("succeeded")
    expect(JSON.parse(status(parent_id)["result"])).to eq([{"value" => 1}, {"value" => 2}])
    children = @connection.exec_params(<<~SQL, [parent_id])
      SELECT task.contract_version, task.budget_name, task.budget_cost, task.handler_version,
             child.cancel_with_parent, child.request_fingerprint
      FROM workhorse.task_child child
      JOIN workhorse.task task ON task.id = child.child_task_id
      WHERE child.parent_task_id = $1
      ORDER BY child.join_position
    SQL
    expect(children.values.map { |row| row.take(5) }).to eq([["v1", budget, "2", "calculate-green", "t"],
      ["v2", budget, "3", nil, "f"]])
    first_request, second_request = children.map { |row| JSON.parse(row.fetch("request_fingerprint")) }
    expect(first_request).to include("handlerVersion" => "calculate-green", "cancelWithParent" => true, "budgetCost" => 2)
    expect(second_request).to include("budgetCost" => 3)
    expect(second_request).not_to have_key("handlerVersion")
    expect(second_request).not_to have_key("cancelWithParent")
  end

  it "replays children accepted under a contract version the task type no longer uses" do
    child_type = "upgraded.child.#{@queue_name}"
    version = W::TaskContractVersion.new(payload_schema: {"type" => "object", "required" => ["n"]})
    queue.sync_contracts(child_type => W::TaskTypeContracts.new(current_version: "v1", versions: {"v1" => version}))
    single = queue.enqueue("single", {}, max_attempts: 1).task_id
    fan = queue.enqueue("fan", {}, max_attempts: 1).task_id
    parents = lambda do |subject|
      subject.handle("single") { |_payload, context| context.run_child("double", child_type, {"n" => 21}) }
      subject.handle("fan") do |_payload, context|
        context.run_children_all([1, 2].map { |n| W::ChildTaskRequest.new(name: "c#{n}", task_type: child_type, payload: {"n" => n}) })
      end
    end
    edges = -> { @connection.exec_params("SELECT count(*) FROM workhorse.task_child WHERE parent_task_id = ANY($1::uuid[])", ["{#{single},#{fan}}"]).getvalue(0, 0).to_i }
    first = parents.call(worker)
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 10
    first.run_once until edges.call == 3 || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline

    upgraded = W::TaskContractVersion.new(payload_schema: {"type" => "object", "required" => %w[n m]})
    queue.sync_contracts(child_type => W::TaskTypeContracts.new(current_version: "v2", versions: {"v1" => version, "v2" => upgraded}))
    restarted = parents.call(worker)
    restarted.handle(child_type) { |payload| payload["n"] * 2 }
    until [single, fan].all? { |id| %w[succeeded failed].include?(status(id)["state"]) } ||
        Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
      restarted.run_once
    end
    expect([single, fan].map { |id| [status(id)["state"], JSON.parse(status(id)["result"] || "null")] })
      .to eq([["succeeded", 42], ["succeeded", {"c1" => 2, "c2" => 4}]])
    versions = @connection.exec_params("SELECT task.contract_version FROM workhorse.task_child child JOIN workhorse.task task " \
      "ON task.id = child.child_task_id WHERE child.parent_task_id = ANY($1::uuid[])", ["{#{single},#{fan}}"])
    expect(versions.column_values(0)).to eq(%w[v1] * 3)
  end

  # SM-1164: a handler that raised CancelledError(:shutdown) reached fail_v1, which charged the
  # attempt, so a task on its last attempt failed for good because its worker stopped.
  it "releases a task whose handler stops for shutdown without charging the attempt" do
    task_id = queue.enqueue("stopping", {}, max_attempts: 1).task_id
    started = Queue.new
    reasons = Queue.new
    subject = worker(shutdown_grace: 0.05).handle("stopping") do |_payload, context|
      started << true
      raise "the shutdown never reached the handler" unless context.cancellation.wait(5)

      reasons << context.cancellation.reason
      context.cancellation.check!
    end
    runner = Thread.new { subject.run }
    started.pop
    subject.stop
    runner.value

    expect(reasons.pop).to eq(:shutdown)
    expect(status(task_id).values_at("state", "attempt")).to eq(["ready", "1"])
    events = @connection.exec_params("SELECT event_type FROM workhorse.task_event WHERE task_id = $1 ORDER BY occurred_at, event_id",
      [task_id]).column_values(0)
    expect(events).to eq(%w[enqueued claimed released])
  end

  # SM-1933, ADR 0117: after the shutdown cancellation, the cancellation decides the settlement, not
  # the class of the error. An error of the handler's own and a result that fails its result
  # contract return the task to its queue, and the task keeps its attempt.
  it "releases a task whose handler raises its own error after the shutdown" do
    task_id = queue.enqueue("failing", {}, max_attempts: 1).task_id
    started = Queue.new
    subject = worker(shutdown_grace: 0.05).handle("failing") do |_payload, context|
      started << true
      raise "the shutdown never reached the handler" unless context.cancellation.wait(5)

      raise ArgumentError, "the upstream call failed"
    end
    runner = Thread.new { subject.run }
    started.pop
    subject.stop
    runner.value

    expect(status(task_id).values_at("state", "attempt")).to eq(["ready", "1"])
    events = @connection.exec_params("SELECT event_type FROM workhorse.task_event WHERE task_id = $1 ORDER BY occurred_at, event_id",
      [task_id]).column_values(0)
    expect(events).to eq(%w[enqueued claimed released])
  end

  it "releases a task whose result fails its result contract after the shutdown" do
    version = W::TaskContractVersion.new(result_schema: {"type" => "string"})
    queue.sync_contracts("contracted" => W::TaskTypeContracts.new(current_version: "v1", versions: {"v1" => version}))
    task_id = queue.enqueue("contracted", {}, max_attempts: 1).task_id
    started = Queue.new
    subject = worker(shutdown_grace: 0.05).handle("contracted") do |_payload, context|
      started << true
      raise "the shutdown never reached the handler" unless context.cancellation.wait(5)

      1
    end
    runner = Thread.new { subject.run }
    started.pop
    subject.stop
    runner.value

    expect(status(task_id).values_at("state", "attempt")).to eq(["ready", "1"])
  end

  # A completion or a release after the shutdown abort that fails ends the run with its error, and
  # the worker logs workhorse.worker.shutdown_settlement_failed first. Lease recovery settles the task.
  {"release" => [W::SqlCatalogue::RELEASE_OWNED_V1, :raise], "completion" => [W::SqlCatalogue::COMPLETE_V1, :return]}
    .each do |settlement, (statement, ending)|
      it "logs a failed #{settlement} after the shutdown abort and ends the run with its error" do
        task_id = queue.enqueue("stopping", {}, max_attempts: 1).task_id
        output = StringIO.new
        started = Queue.new
        subject = worker(shutdown_grace: 0.05, logger: Logger.new(output)).handle("stopping") do |_payload, context|
          started << true
          raise "the shutdown never reached the handler" unless context.cancellation.wait(5)
          raise ArgumentError, "the upstream call failed" if ending == :raise

          {"late" => true}
        end
        allow(subject).to receive(:fenced_row).and_wrap_original do |original, sql, *rest|
          raise PG::ConnectionBad, "connection lost" if sql == statement

          original.call(sql, *rest)
        end
        runner = Thread.new { subject.run }
        runner.report_on_exception = false
        started.pop
        subject.stop

        expect { runner.value }.to raise_error(PG::ConnectionBad, "connection lost")
        line = output.string.lines.find { |entry| entry.include?("workhorse.worker.shutdown_settlement_failed") }
        expect(line).to include("WARN", "Worker could not settle a task after the shutdown abort")
        attributes = JSON.parse(line[/\{.*\}/])
        expect(attributes).to eq("workhorse.worker.id" => subject.worker_id, "workhorse.task.id" => task_id,
          "workhorse.task.type" => "stopping", "workhorse.task.attempt" => 1, "workhorse.queue.name" => @queue_name,
          "error.type" => "PG::ConnectionBad")
        expect(status(task_id)["state"]).to eq("active")
      end
    end

  # SM-2087: the handler returns after the shutdown abort, and PostgreSQL refuses the completion. A
  # failed statement of the reconciliation is a failed settlement after the shutdown abort, as a
  # failed completion is. A lost lease in the reconciliation is not a failed write (SM-2074).
  {"failed statement" => :fail, "lost lease" => :stale}.each do |reconciliation, ending|
    it "handles a #{reconciliation} in the reconciliation after the shutdown abort" do
      task_id = queue.enqueue("stopping", {}, max_attempts: 1).task_id
      output = StringIO.new
      started = Queue.new
      subject = worker(shutdown_grace: 0.05, logger: Logger.new(output)).handle("stopping") do |_payload, context|
        started << true
        raise "the shutdown never reached the handler" unless context.cancellation.wait(5)

        {"late" => true}
      end
      allow(subject).to receive(:fenced_row).and_wrap_original do |original, sql, *rest|
        next {"accepted" => "f"} if sql == W::SqlCatalogue::COMPLETE_V1
        if sql == W::SqlCatalogue::EXPIRE_OWNED_TELEMETRY_V1
          raise PG::ConnectionBad, "connection lost" if ending == :fail

          next {"status" => "stale", "retry_state" => nil}
        end

        original.call(sql, *rest)
      end
      runner = Thread.new { subject.run }
      runner.report_on_exception = false
      started.pop
      subject.stop

      if ending == :stale
        runner.value
        expect(output.string).to include("workhorse.task.completion_rejected")
        expect(output.string).not_to include("workhorse.worker.shutdown_settlement_failed")
        next
      end

      expect { runner.value }.to raise_error(PG::ConnectionBad, "connection lost")
      lines = output.string.lines.select { |entry| entry.include?("workhorse.worker.shutdown_settlement_failed") }
      expect(lines.size).to eq(1)
      expect(lines.first).to include("WARN", "Worker could not settle a task after the shutdown abort")
      attributes = JSON.parse(lines.first[/\{.*\}/])
      expect(attributes).to eq("workhorse.worker.id" => subject.worker_id, "workhorse.task.id" => task_id,
        "workhorse.task.type" => "stopping", "workhorse.task.attempt" => 1, "workhorse.queue.name" => @queue_name,
        "error.type" => "PG::ConnectionBad")
      expect(status(task_id)["state"]).to eq("active")
    end
  end

  it "logs no failed settlement for a release after the shutdown abort that succeeds" do
    queue.enqueue("stopping", {}, max_attempts: 1)
    output = StringIO.new
    started = Queue.new
    subject = worker(shutdown_grace: 0.05, logger: Logger.new(output)).handle("stopping") do |_payload, context|
      started << true
      context.cancellation.wait(5)
      context.cancellation.check!
    end
    runner = Thread.new { subject.run }
    started.pop
    subject.stop
    runner.value

    expect(output.string).to include("workhorse.task.release_processed")
    expect(output.string).not_to include("workhorse.worker.shutdown_settlement_failed")
  end

  # The limit of ADR 0117: a handler that fails during the grace, before the cancellation, keeps
  # its usual settlement.
  it "charges the attempt of a handler that fails before its shutdown cancellation" do
    task_id = queue.enqueue("early", {}, max_attempts: 1).task_id
    started = Queue.new
    stopped = Concurrent::Event.new
    cancelled = Queue.new
    subject = worker(shutdown_grace: 5).handle("early") do |_payload, context|
      started << true
      stopped.wait(5)
      cancelled << context.cancellation.cancelled?
      raise ArgumentError, "the upstream call failed"
    end
    runner = Thread.new { subject.run }
    started.pop
    subject.stop
    stopped.set
    runner.value

    expect(cancelled.pop).to be(false)
    row = status(task_id)
    expect(row.values_at("state", "attempt")).to eq(["failed", "1"])
    expect(JSON.parse(row["error"])["name"]).to eq("ArgumentError")
  end

  # A batch member records the return of the batch handler before the evidence write. A stop during
  # that write cannot turn the failure into a release (ADR 0117).
  it "charges each batch member whose handler failed before a stop during the evidence write" do
    ids = 2.times.map { queue.enqueue("late-batch", {}, max_attempts: 1).task_id }
    evidence_started = Concurrent::Event.new
    cancelled_at_return = Concurrent::Array.new
    subject = worker(concurrency: 2, shutdown_grace: 0).handle_batch("late-batch", max_size: 2, linger: 5) do |items|
      cancelled_at_return.concat(items.map { |item| item.context.cancellation.cancelled? })
      raise "the batch failed before the shutdown"
    end
    evidence = subject.method(:record_batch_evidence)
    subject.define_singleton_method(:record_batch_evidence) do |sql, phase, batch_id, task_type, batch, full|
      if phase == "failure"
        evidence_started.set
        batch.each { |member| raise "the shutdown never arrived" unless member.context.cancellation.wait(5) }
      end
      evidence.call(sql, phase, batch_id, task_type, batch, full)
    end
    runner = Thread.new { subject.run }
    expect(evidence_started.wait(5)).to be(true)
    subject.stop
    expect(runner.join(5)).not_to be_nil
    runner.value

    expect(cancelled_at_return.to_a).to eq([false, false])
    expect(ids.map { |id| status(id)["state"] }).to eq(%w[failed failed])
  ensure
    subject&.stop
    runner&.join(5)
  end

  it "charges the attempt of a handler that raises a shutdown CancelledError without a stop" do
    task_id = queue.enqueue("forged", {}, max_attempts: 1).task_id
    worker.handle("forged") { raise W::CancelledError.new(:shutdown) }.run_once

    expect(status(task_id).values_at("state", "attempt")).to eq(["failed", "1"])
  end

  it "raises ShutdownIncompleteError when a handler outlives the grace and the unwind window" do
    queue.enqueue("stuck", {})
    started = Queue.new
    release = Concurrent::Event.new
    subject = worker(shutdown_grace: 0.05).handle("stuck") do
      started << true
      release.wait(5)
      {}
    end
    runner = Thread.new { subject.run }
    runner.report_on_exception = false
    started.pop
    subject.stop

    expect { runner.value }.to raise_error(W::ShutdownIncompleteError) { |error| expect(error.abandoned).to eq(1) }
  ensure
    release&.set
  end
end
