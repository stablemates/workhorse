# frozen_string_literal: true

require "bigdecimal"
require "spec_helper"
require "timeout"

RSpec.describe W::HandlerContext do
  let(:task) do
    W::ClaimedTask.new(
      id: "00000000-0000-4000-8000-000000000001", queue: "default", type: "t", priority: 0, payload: {},
      contract_version: nil, result_max_bytes: nil, redact_error_details: false, trace_context: nil,
      attempt: 1, max_attempts: 3, retry_policy: nil, deadline_at: nil, execution_timeout_ms: nil,
      attempt_timeout_at: nil, fence_token: 7, lease_expires_at: nil
    )
  end
  let(:token) { W::CancellationToken.new }
  let(:arbiter) { W::Arbiter.new }

  def context(executor)
    described_class.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
      cancellation: token, arbiter: arbiter)
  end

  def checkpoint_row(status, value)
    {"status" => status, "checkpoint_value" => JSON.generate(value), "attempt" => "1", "fence_token" => "7",
     "worker_id" => "w", "created_at" => "2026-09-29 00:00:00+00"}
  end

  it "replays a saved checkpoint without running its block" do
    executor = FakeExecutor.new do |sql|
      (sql == W::SqlCatalogue::LIST_CHECKPOINTS) ? [checkpoint_row(nil, 5).merge("checkpoint_name" => "a")] : []
    end
    expect(context(executor).checkpoint("a") { raise "ran" }).to eq(5)
  end

  it "saves a new checkpoint under the attempt's fence" do
    executor = FakeExecutor.new do |sql|
      (sql == W::SqlCatalogue::SAVE_CHECKPOINT_V3) ? [checkpoint_row("saved", {"n" => 1})] : []
    end
    ctx = context(executor)
    expect(ctx.checkpoint("a") { {"n" => 1} }).to eq({"n" => 1})
    expect(ctx.checkpoint("a") { raise "ran" }).to eq({"n" => 1})
    expect(executor.statements.last[1]).to eq([task.id, "w", 7, "a", '{"n":1}', nil])
  end

  describe "retry_checkpoint" do
    let(:policy) { {input: nil, max_starts: 2, delay_ms: 500} }

    it "refuses overlapping calls during the last start without asking PostgreSQL again" do
      started = Concurrent::Event.new
      release = Concurrent::Event.new
      starts = 0
      executor = FakeExecutor.new do |sql|
        case sql
        when W::SqlCatalogue::CHECKPOINT_RETRY_V1
          starts += 1
          [{"status" => (starts == 1) ? "execute" : "exhausted"}]
        when W::SqlCatalogue::SAVE_CHECKPOINT_V3 then [checkpoint_row("saved", 5)]
        else []
        end
      end
      ctx = context(executor)
      last_start = policy.merge(max_starts: 1)
      first = Thread.new do
        ctx.retry_checkpoint("send", **last_start) do
          started.set
          release.wait(5)
          5
        end
      end
      expect(started.wait(5)).to be(true)
      expect { ctx.retry_checkpoint("send", **last_start) { raise "ran" } }
        .to raise_error(W::OperationRefusedError) { |error| expect([error.operation, error.status]).to eq([:retry_checkpoint, :in_flight]) }
      expect { ctx.checkpoint("send") { raise "ran" } }
        .to raise_error(W::OperationRefusedError) { |error| expect([error.operation, error.status]).to eq([:checkpoint, :in_flight]) }
      expect(executor.statements.map(&:first)).to eq([W::SqlCatalogue::CHECKPOINT_RETRY_V1])
      release.set
      expect(first.value).to eq(5)
      expect(ctx.checkpoint("send") { raise "ran" }).to eq(5)
    ensure
      release.set
      first&.join(5)
    end

    it "refuses a retry while an ordinary checkpoint with the same name runs" do
      executor = FakeExecutor.new do |sql|
        (sql == W::SqlCatalogue::SAVE_CHECKPOINT_V3) ? [checkpoint_row("saved", 5)] : []
      end
      ctx = context(executor)
      ctx.checkpoint("send") do
        expect { ctx.retry_checkpoint("send", **policy) { raise "ran" } }
          .to raise_error(W::OperationRefusedError) { |error| expect(error.status).to eq(:in_flight) }
        5
      end
      expect(executor.statements.map(&:first)).not_to include(W::SqlCatalogue::CHECKPOINT_RETRY_V1)
    end

    it "validates both limits before it spends a start" do
      executor = RecordingExecutor.new
      ctx = context(executor)
      [{max_starts: 0}, {max_starts: 101}, {max_starts: 1.5}, {delay_ms: 0}, {delay_ms: 31_536_000_001}].each do |bad|
        expect { ctx.retry_checkpoint("send", **policy.merge(bad)) { raise "ran" } }.to raise_error(ArgumentError)
      end
      expect(executor.statements).to be_empty
    end

    it "never starts the operation after an uncertain decision or a lost lease" do
      executor = FakeExecutor.new { raise W::DatabaseError.new("lost reply", nil) }
      expect { context(executor).retry_checkpoint("send", **policy) { raise "ran" } }.to raise_error(W::DatabaseError)
      expect(executor.statements.size).to eq(1)
      stale = FakeExecutor.new { [{"status" => "stale"}] }
      expect { context(stale).retry_checkpoint("send", **policy) { raise "ran" } }.to raise_error(W::LeaseLostError)
    end

    it "does not report a save error as an operation failure" do
      executor = FakeExecutor.new do |sql|
        raise W::DatabaseError.new("lost save reply", nil) if sql == W::SqlCatalogue::SAVE_CHECKPOINT_V3

        [{"status" => "execute"}]
      end
      expect { context(executor).retry_checkpoint("send", **policy) { "value" } }.to raise_error(W::DatabaseError)
      expect(executor.statements.map(&:first)).to eq([W::SqlCatalogue::CHECKPOINT_RETRY_V1, W::SqlCatalogue::SAVE_CHECKPOINT_V3])
    end

    it "does not schedule a retry for cancellation, a stale fence or a suspension" do
      executor = FakeExecutor.new { [{"status" => "execute"}] }
      ctx = context(executor)
      [W::CancelledError.new(:shutdown), W::LeaseLostError.new(task.id, :checkpoint), described_class::Suspension.new].each do |error|
        expect { ctx.retry_checkpoint("send", **policy) { raise error } }.to raise_error(error.class)
      end
      expect(executor.statements.map { |_, params| params.last }).to eq(%w[start start start])
    end

    it "checks cancellation again after an ordinary error" do
      executor = FakeExecutor.new { [{"status" => "execute"}] }
      expect do
        context(executor).retry_checkpoint("send", **policy) do
          token.cancel(:shutdown)
          raise "provider refused"
        end
      end.to raise_error(W::CancelledError)
      expect(executor.statements.size).to eq(1)
    end
  end

  it "requires a state only for applied updates and sends JSON null separately from SQL NULL" do
    executor = FakeExecutor.new { |_sql, params| [{"status" => params[6]}] }
    ctx = context(executor)
    options = {request_id: SecureRandom.uuid, result: nil, revision: 0}
    expect { ctx.acknowledge_update("one", **options, decision: :applied) }.to raise_error(ArgumentError)
    expect { ctx.acknowledge_update("one", **options, decision: :rejected, state: nil) }.to raise_error(ArgumentError)
    expect(ctx.acknowledge_update("one", **options, decision: :applied, state: nil)).to eq(:applied)
    expect(ctx.acknowledge_update("two", **options, decision: :rejected)).to eq(:rejected)
    expect(executor.statements.map { |_, params| params.last(2) }).to eq([["null", "null"], [nil, "null"]])
  end

  describe "with a checkpoint input" do
    let(:charge) { {"amountCents" => 1000, "currency" => "EUR"} }
    let(:stored) { W.checkpoint_input_fingerprint(charge) }
    let(:changed) { W.checkpoint_input_fingerprint(charge.merge("amountCents" => 900)) }

    def stored_checkpoint(fingerprint)
      FakeExecutor.new do |sql|
        next [] unless sql == W::SqlCatalogue::LIST_CHECKPOINTS

        [checkpoint_row(nil, 5).merge("checkpoint_name" => "charge", "input_fingerprint" => fingerprint)]
      end
    end

    it "saves the fingerprint of the input with the value" do
      executor = FakeExecutor.new do |sql|
        (sql == W::SqlCatalogue::SAVE_CHECKPOINT_V3) ? [checkpoint_row("saved", 5).merge("input_fingerprint" => stored)] : []
      end
      ctx = context(executor)
      expect(ctx.checkpoint("charge", input: {"currency" => "EUR", "amountCents" => 1000}) { 5 }).to eq(5)
      expect(executor.statements.last[1]).to eq([task.id, "w", 7, "charge", "5", stored])
      expect(ctx.get_checkpoint("charge").input_fingerprint).to eq(stored)
    end

    it "returns the stored value when the input matches" do
      expect(context(stored_checkpoint(stored)).checkpoint("charge", input: charge) { raise "ran" }).to eq(5)
    end

    it "raises CheckpointInputConflictError when the input differs, without running the block" do
      ctx = context(stored_checkpoint(stored))
      expect { ctx.checkpoint("charge", input: charge.merge("amountCents" => 900)) { raise "ran" } }
        .to raise_error(W::CheckpointInputConflictError) { |error|
          expect(error).to be_a(W::ConflictError)
          expect(error).to have_attributes(operation: :checkpoint, name: "charge", stored_fingerprint: stored,
            requested_fingerprint: changed)
          expect(error.message).to eq("checkpoint charge input conflicts: stored fingerprint #{stored}, " \
            "requested fingerprint #{changed}")
        }
    end

    it "compares nothing when the call or the stored checkpoint has no input" do
      expect(context(stored_checkpoint(stored)).checkpoint("charge") { raise "ran" }).to eq(5)
      expect(context(stored_checkpoint(nil)).checkpoint("charge", input: charge) { raise "ran" }).to eq(5)
    end

    it "fingerprints a nil input as the JSON null" do
      null = W.checkpoint_input_fingerprint(nil)
      expect { context(stored_checkpoint(null)).checkpoint("charge", input: charge) { raise "ran" } }
        .to raise_error(W::CheckpointInputConflictError)
      expect(context(stored_checkpoint(null)).checkpoint("charge", input: nil) { raise "ran" }).to eq(5)
    end

    it "maps the input_conflict status of the save to CheckpointInputConflictError" do
      executor = FakeExecutor.new do |sql|
        next [] unless sql == W::SqlCatalogue::SAVE_CHECKPOINT_V3

        [checkpoint_row("input_conflict", 5).merge("input_fingerprint" => stored)]
      end
      expect { context(executor).checkpoint("charge", input: charge.merge("amountCents" => 900)) { 5 } }
        .to raise_error(W::CheckpointInputConflictError) { |error|
          expect(error).to have_attributes(stored_fingerprint: stored, requested_fingerprint: changed)
        }
    end

    it "compares the input of an overlapping call with the same name" do
      started = Concurrent::Event.new
      release = Concurrent::Event.new
      executor = FakeExecutor.new do |sql|
        (sql == W::SqlCatalogue::SAVE_CHECKPOINT_V3) ? [checkpoint_row("saved", 5).merge("input_fingerprint" => stored)] : []
      end
      ctx = context(executor)
      first = Thread.new do
        ctx.checkpoint("charge", input: charge) do
          started.set
          release.wait(5)
          5
        end
      end
      started.wait(5)
      expect { ctx.checkpoint("charge", input: charge.merge("amountCents" => 900)) { raise "ran" } }
        .to raise_error(W::CheckpointInputConflictError)
      shared = Thread.new { ctx.checkpoint("charge") { raise "ran" } }
      release.set
      expect([first.value, shared.value]).to eq([5, 5])
      expect(executor.statements.count { |sql, _| sql == W::SqlCatalogue::SAVE_CHECKPOINT_V3 }).to eq(1)
    end

    it "rejects an input that is not JSON before it runs the block or any statement" do
      executor = FakeExecutor.new
      expect { context(executor).checkpoint("charge", input: {amount: 1}) { raise "ran" } }
        .to raise_error(ArgumentError, "checkpoint input object keys must be Strings")
      expect(executor.statements).to be_empty
    end
  end

  it "refuses a task group add from a cancelled attempt before any statement" do
    executor = FakeExecutor.new
    request = W::EnqueueRequest.new(task_type: "t", payload: {})
    ctx = context(executor)
    token.cancel(:requested)
    expect { ctx.task_group.add([request]) }.to raise_error(W::CancelledError)

    lost = W::CancellationToken.new
    lost.cancel(:lease_lost)
    stale = described_class.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
      cancellation: lost, arbiter: arbiter)
    expect { stale.task_group.add([request]) }.to raise_error(W::LeaseLostError)
    expect(executor.statements).to be_empty
  end

  it "checks every child and every added request before any statement" do
    executor = RecordingExecutor.new
    # The tier lookup can read PostgreSQL, so the option check must run before it.
    ctx = described_class.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
      cancellation: token, arbiter: arbiter, fast_tier: -> { raise "the tier lookup must not run" })
    valid = W::ChildTaskRequest.new(name: "valid", task_type: "t", payload: {})
    invalid = W::ChildTaskRequest.new(name: "invalid", task_type: "t", payload: {}, options: {max_attempts: 101})
    expect { ctx.run_children([valid, invalid]) }.to raise_error(ArgumentError, /max attempts/)
    expect { ctx.run_children_all([valid, invalid]) }.to raise_error(ArgumentError, /max attempts/)
    requests = [W::EnqueueRequest.new(task_type: "t", payload: {}),
      W::EnqueueRequest.new(task_type: "t", payload: {}, priority: 101)]
    expect { ctx.task_group.add(requests) }.to raise_error(ArgumentError, /enqueue request 2: .*priority/)
    expect(executor.statements).to be_empty
  end

  it "reads the task group one time for each activation" do
    executor = FakeExecutor.new { [] }
    ctx = context(executor)
    expect([ctx.task_group.get, ctx.task_group.get]).to eq([nil, nil])
    expect(executor.statements.map(&:first)).to eq([W::SqlCatalogue::TASK_GROUP_FOR_TASK_V2])
  end

  it "raises LeaseLostError when a stale attempt writes" do
    executor = FakeExecutor.new { |sql| (sql == W::SqlCatalogue::LIST_CHECKPOINTS) ? [] : [{"status" => "stale"}] }
    expect { context(executor).checkpoint("a") { 1 } }.to raise_error(W::LeaseLostError)
  end

  it "refuses a status the protocol does not define" do
    executor = FakeExecutor.new { [{"status" => "teleported"}] }
    expect { context(executor).wait_for_signal("s") }
      .to raise_error(W::UnexpectedStatusError)
  end

  it "requires exactly one row from a lifecycle write" do
    executor = FakeExecutor.new { [] }
    expect { context(executor).set_progress(1) }.to raise_error(W::Error, /exactly one row/)
  end

  it "suspends a scheduled wait and cancels the token once" do
    executor = FakeExecutor.new { [{"status" => "scheduled", "mode" => "relative"}] }
    ctx = context(executor)
    expect { ctx.sleep("nap", 1) }.to raise_error(W::HandlerContext::Suspension)
    expect(token.reason).to eq(:suspended)
    expect(arbiter.outcome).to eq(:suspended_for_wait)
    expect(executor.statements.last[1]).to eq([task.id, "w", 7, "nap", 1000, nil])
  end

  it "returns from an elapsed wait" do
    executor = FakeExecutor.new { [{"status" => "elapsed", "mode" => "relative"}] }
    expect(context(executor).sleep("nap", 1)).to be_nil
    expect(token.cancelled?).to be(false)
  end

  it "does not cancel the token when another outcome already won" do
    arbiter.submit(:completed)
    executor = FakeExecutor.new { [{"status" => "waiting"}] }
    expect { context(executor).wait_for_signal("s") }.to raise_error(W::HandlerContext::Suspension)
    expect(token.cancelled?).to be(false)
  end

  it "unwinds a scheduled sleep without cancelling the token when another outcome already won" do
    arbiter.submit(:lease_expired)
    executor = FakeExecutor.new { [{"status" => "scheduled", "mode" => "relative"}] }
    expect { context(executor).sleep("nap", 1) }.to raise_error(W::HandlerContext::Suspension)
    expect([token.cancelled?, arbiter.released?, arbiter.outcome]).to eq([false, true, :lease_expired])
  end

  it "unwinds a released task when its processed log fails" do
    logger = Logger.new(StringIO.new)
    allow(logger).to receive(:add).and_raise(IOError, "disk full")
    child = W::ChildTaskRequest.new(name: "a", task_type: "t", payload: {})
    {[{"status" => "scheduled", "mode" => "relative"}, :suspended_for_wait] => ->(ctx) { ctx.sleep("nap", 1) },
     [{"status" => "created"}, :suspended_for_child] => ->(ctx) { ctx.run_child("c", "t", {}) },
     [{"status" => "created", "children" => "[]"}, :suspended_for_child] =>
       ->(ctx) { ctx.run_children_all([child]) }}.each do |(row, outcome), call|
      executor = FakeExecutor.new { [row] }
      token = W::CancellationToken.new
      arbiter = W::Arbiter.new
      ctx = described_class.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
        cancellation: token, arbiter: arbiter, logger: logger)
      expect { call.call(ctx) }.to raise_error(W::HandlerContext::Suspension)
      expect([arbiter.released?, arbiter.outcome, token.reason]).to eq([true, outcome, :suspended])
    end
  end

  it "returns a delivered signal's payload" do
    executor = FakeExecutor.new { [{"status" => "delivered", "payload" => '{"ok":true}'}] }
    expect(context(executor).wait_for_signal("s", timeout: 2)).to eq({"ok" => true})
  end

  it "rejects durable operations on a fast-tier task before any statement runs" do
    executor = FakeExecutor.new { [] }
    fast = described_class.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
      cancellation: token, arbiter: arbiter, fast_tier: true)
    child = W::ChildTaskRequest.new(name: "c", task_type: "t", payload: {})
    {
      "checkpoints" => -> { fast.checkpoint("c") { raise "the block must not run" } },
      "task updates" => -> { fast.get_task_state },
      "progress" => -> { fast.set_progress(1) },
      "cooldown" => -> { fast.cooldown("account", 1) },
      "durable waits" => -> { fast.sleep("s", 1) },
      "signal waits" => -> { fast.wait_for_signal("s") },
      "human waits" => -> { fast.wait_for_human("h", {}) },
      "child tasks" => -> { fast.run_child("c", "t", {}) }
    }.each do |feature, call|
      expect(&call).to raise_error(W::FastTierUnsupportedError, "Fast-tier queue default does not support #{feature}") { |error|
        expect([error.queue, error.feature, error.ordinal]).to eq(["default", feature, nil])
      }
    end
    expect { fast.sleep_until("s", Time.now + 1) }.to raise_error(W::FastTierUnsupportedError, /durable waits/)
    expect { fast.receive_signal("s", "first") }.to raise_error(W::FastTierUnsupportedError, /signal waits/)
    expect { fast.run_children([child]) }.to raise_error(W::FastTierUnsupportedError, /child tasks/)
    expect { fast.run_children_all([child]) }.to raise_error(W::FastTierUnsupportedError, /child tasks/)
    expect { fast.run_child_in("first", "c", "t", {}) }.to raise_error(W::FastTierUnsupportedError, /child tasks/)
    expect { fast.run_children_in("first", [child]) }.to raise_error(W::FastTierUnsupportedError, /child tasks/)
    expect { fast.run_children_all_in("first", [child]) }.to raise_error(W::FastTierUnsupportedError, /child tasks/)
    expect { fast.sleep("s", -1) }.to raise_error(W::FastTierUnsupportedError)
    expect(executor.statements).to be_empty
    expect(fast.get_progress).to be_nil
    expect(token.cancelled?).to be(false)
    expect(arbiter.outcome).to be_nil
  end

  it "rounds cooldown delays half up before the range check" do
    executor = FakeExecutor.new { [{"status" => "not_configured", "cooldown_until" => nil}] }
    handler = context(executor)
    name = "é" * 128
    [0.0005, 0.0015, Rational(1001, 2000), BigDecimal("86400.0004999999")].each do |delay|
      expect(handler.cooldown(name, delay)).to be_nil
    end
    expect(executor.statements).to eq([1, 2, 501, 86_400_000].map { |ms|
      [W::SqlCatalogue::COOLDOWN_V1, [task.id, "w", 7, name, ms]]
    })
  end

  it "refuses invalid cooldown arguments and cancellation before any statement" do
    executor = FakeExecutor.new
    handler = context(executor)
    [nil, "", "é" * 128 + "a", "a\0b", "\xff"].each do |name|
      expect { handler.cooldown(name, 1) }.to raise_error(ArgumentError, /budget name/)
    end
    [nil, "1", -1, 0, 0.000499, Float::NAN, Float::INFINITY, BigDecimal("86400.0005")].each do |delay|
      expect { handler.cooldown("account", delay) }.to raise_error(ArgumentError, /cooldown delay/)
    end
    token.cancel(:requested)
    expect { handler.cooldown("account", 1) }.to raise_error(W::CancelledError)
    expect(executor.statements).to be_empty
  end

  it "reports a stale cooldown and refuses an invalid result" do
    stale = FakeExecutor.new { [{"status" => "stale", "cooldown_until" => nil}] }
    expect { context(stale).cooldown("account", 1) }.to raise_error(W::LeaseLostError)
    invalid = FakeExecutor.new { [{"status" => "applied", "cooldown_until" => nil}] }
    expect { context(invalid).cooldown("account", 1) }.to raise_error(W::Error, /invalid cooldown/)
    expect { context(FakeExecutor.new).cooldown("account", 1) }.to raise_error(W::Error, /exactly one row/)
  end

  it "validates external wait names and timeouts before any statement runs" do
    executor = FakeExecutor.new
    expect { context(executor).wait_for_signal(" s") }.to raise_error(ArgumentError)
    expect { context(executor).wait_for_signal("s", timeout: 0) }.to raise_error(ArgumentError)
    expect { context(executor).wait_for_signal("s", timeout: false) }.to raise_error(ArgumentError)
    expect { context(executor).receive_signal(" s", "first") }.to raise_error(ArgumentError)
    expect { context(executor).receive_signal("s", " first") }.to raise_error(ArgumentError)
    expect { context(executor).receive_signal("s", "first", timeout: 0) }.to raise_error(ArgumentError)
    expect { context(executor).wait_for_human("h", {}, timeout: false) }.to raise_error(ArgumentError)
    expect { context(executor).wait_for_human("h", Object.new) }.to raise_error(ArgumentError)
    expect(executor.statements).to be_empty
  end

  it "measures a human wait context as jsonb text before any statement runs" do
    # Compact JSON writes 30,000 zeros in 60,001 bytes. PostgreSQL's jsonb text puts a space after
    # each comma, so it writes the same array in 90,000 bytes, which is above the limit.
    zeros = [0] * 30_000
    expect(JSON.generate(zeros).bytesize).to be < 65_536
    executor = FakeExecutor.new
    ctx = described_class.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
      cancellation: token, arbiter: arbiter, fast_tier: -> { raise "the tier lookup must not run" })
    expect { ctx.wait_for_human("h", zeros) }
      .to raise_error(ArgumentError, "human wait context must be at most 65536 bytes of JSON")
    expect(executor.statements).to be_empty
  end

  it "maps a signal wait's statuses" do
    {"already_waiting" => W::AlreadyWaitingError, "limit_exceeded" => W::LimitExceededError,
     "stale" => W::LeaseLostError}.each do |status, error|
      executor = FakeExecutor.new { [{"status" => status}] }
      expect { context(executor).wait_for_signal("s") }.to raise_error(error)
      expect { context(executor).receive_signal("s", "first") }.to raise_error(error)
    end
  end

  it "maps a human wait's statuses" do
    {"already_waiting" => W::AlreadyWaitingError, "conflict" => W::ConflictError,
     "limit_exceeded" => W::LimitExceededError}.each do |status, error|
      executor = FakeExecutor.new { [{"status" => status}] }
      expect { context(executor).wait_for_human("h", {}) }.to raise_error(error)
    end
    executor = FakeExecutor.new { [{"status" => "completed", "result" => "3"}] }
    expect(context(executor).wait_for_human("h", {"q" => 1})).to eq(3)
  end

  it "raises ProgressRateLimitedError with the retry delay in seconds" do
    executor = FakeExecutor.new { [{"status" => "rate_limited", "retry_after_ms" => "1500"}] }
    expect { context(executor).set_progress(1) }
      .to raise_error(W::ProgressRateLimitedError) { |error| expect(error.retry_after).to eq(1.5) }
  end

  it "caches the progress it saves" do
    row = {"status" => "updated", "progress_value" => "2", "revision" => "1", "attempt" => "1",
           "fence_token" => "7", "worker_id" => "w", "created_at" => nil, "updated_at" => nil}
    executor = FakeExecutor.new { [row] }
    ctx = context(executor)
    expect(ctx.set_progress(2).value).to eq(2)
    expect(ctx.get_progress.revision).to eq(1)
    expect(executor.statements.length).to eq(1)
  end

  it "keeps the newest acknowledged progress when writes return out of order" do
    entered = Queue.new
    release = Queue.new
    executor = FakeExecutor.new do |_sql, params|
      value = params.last
      if value == "1"
        entered << true
        release.pop
      end
      [{"status" => "updated", "progress_value" => value, "revision" => value, "attempt" => "1",
        "fence_token" => "7", "worker_id" => "w", "created_at" => nil, "updated_at" => nil}]
    end
    ctx = context(executor)
    first = Thread.new { ctx.set_progress(1) }
    entered.pop
    expect(ctx.set_progress(2).revision).to eq(2)
    release << true
    expect(first.value.revision).to eq(1)
    expect(ctx.get_progress).to have_attributes(value: 2, revision: 2)
  end

  it "rejects an invalid checkpoint or wait name before it runs the block or any statement" do
    executor = FakeExecutor.new
    deferred = described_class.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
      cancellation: token, arbiter: arbiter, fast_tier: -> { raise "the tier lookup must not run" })
    ["", "x" * 201, nil, :a].product([context(executor), deferred]).each do |name, ctx|
      expect { ctx.checkpoint(name) { raise "the block must not run" } }
        .to raise_error(ArgumentError, "checkpoint name must contain between 1 and 200 characters")
      expect { ctx.sleep(name, 1) }.to raise_error(ArgumentError, "wait name must contain between 1 and 200 characters")
      expect { ctx.sleep_until(name, Time.now + 1) }
        .to raise_error(ArgumentError, "wait name must contain between 1 and 200 characters")
    end
    expect(executor.statements).to be_empty
    expect([token.cancelled?, arbiter.outcome]).to eq([false, nil])
  end

  it "rejects an invalid signal, human wait, or child name before the deferred tier read" do
    executor = FakeExecutor.new
    ctx = described_class.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "w",
      cancellation: token, arbiter: arbiter, fast_tier: -> { raise "the tier lookup must not run" })
    ["", " s", "x" * 201, nil].each do |name|
      expect { ctx.wait_for_signal(name) }.to raise_error(ArgumentError, /signal name/)
      expect { ctx.wait_for_human(name, {}) }.to raise_error(ArgumentError, /human wait name/)
    end
    ["", "x" * 201, nil, :a].each do |name|
      expect { ctx.run_child(name, "t", {}) }
        .to raise_error(ArgumentError, "child name must contain between 1 and 200 characters")
      child = W::ChildTaskRequest.new(name: name, task_type: "t", payload: {})
      expect { ctx.run_children([child]) }
        .to raise_error(ArgumentError, "child name must contain between 1 and 200 characters")
    end
    expect { ctx.run_children_all([:not_a_request]) }.to raise_error(ArgumentError, /ChildTaskRequest/)
    oversized = Array.new(101) { W::ChildTaskRequest.new(name: "", task_type: "t", payload: {}) }
    expect { ctx.run_children(oversized) }.to raise_error(W::LimitExceededError)
    expect(executor.statements).to be_empty
    expect([token.cancelled?, arbiter.outcome]).to eq([false, nil])
  end

  it "accepts cancel_with_parent only as a boolean on child requests" do
    executor = FakeExecutor.new
    ctx = context(executor)
    [nil, 1, "false"].each do |value|
      child = W::ChildTaskRequest.new(name: "c", task_type: "t", payload: {}, options: {cancel_with_parent: value})
      expect { ctx.run_child("c", "t", {}, cancel_with_parent: value) }.to raise_error(ArgumentError, /cancel_with_parent/)
      expect { ctx.run_children([child]) }.to raise_error(ArgumentError, /cancel_with_parent/)
      expect { ctx.run_child_in("first", "c", "t", {}, cancel_with_parent: value) }
        .to raise_error(ArgumentError, /cancel_with_parent/)
      expect { ctx.run_children_in("first", [child]) }.to raise_error(ArgumentError, /cancel_with_parent/)
      expect { ctx.run_children_all_in("first", [child]) }.to raise_error(ArgumentError, /cancel_with_parent/)
    end
    expect { W::Queue.new(executor).enqueue("t", {}, cancel_with_parent: true) }
      .to raise_error(ArgumentError, /cancel_with_parent/)
    expect(executor.statements).to be_empty
  end

  it "suspends the attempt for a created child" do
    executor = FakeExecutor.new { [{"status" => "created"}] }
    expect { context(executor).run_child("c", "t", {}) }.to raise_error(W::HandlerContext::Suspension)
    expect(arbiter.outcome).to eq(:suspended_for_child)
  end

  it "returns a completed child's result" do
    executor = FakeExecutor.new { [{"status" => "completed", "result" => '"done"'}] }
    expect(context(executor).run_child("c", "t", {})).to eq("done")
  end

  it "maps each settled child's outcome" do
    children = [{"name" => "a", "outcome" => {"status" => "succeeded", "result" => 1}},
      {"name" => "b", "outcome" => {"status" => "failed", "error" => {"message" => "no"}}}]
    executor = FakeExecutor.new { [{"status" => "completed", "children" => JSON.generate(children)}] }
    requests = %w[a b].map { |name| W::ChildTaskRequest.new(name: name, task_type: "t", payload: {}) }
    outcomes = context(executor).run_children(requests)
    expect(outcomes["a"]).to eq(W::ChildOutcome.new(status: :succeeded, result: 1, error: nil))
    expect(outcomes["b"].status).to eq(:failed)
    expect(executor.statements.last[1].last).to eq("settled")
  end

  it "refuses duplicate child names and oversized child sets" do
    child = W::ChildTaskRequest.new(name: "a", task_type: "t", payload: {})
    expect { context(FakeExecutor.new).run_children([child, child]) }.to raise_error(ArgumentError)
    expect { context(FakeExecutor.new).run_children_all([child] * 101) }.to raise_error(W::LimitExceededError)
  end

  it "checks the join name and child set before any statement" do
    executor = RecordingExecutor.new
    ctx = context(executor)
    child = W::ChildTaskRequest.new(name: "calculate", task_type: "tool", payload: {})
    ["", "é" * 201, nil, :a, "a\0b", "\xFF"].each do |name|
      expect { ctx.run_child_in(name, "calculate", "tool", {}) }.to raise_error(ArgumentError, /join name/)
      expect { ctx.run_children_in(name, [child]) }.to raise_error(ArgumentError, /join name/)
      expect { ctx.run_children_all_in(name, [child]) }.to raise_error(ArgumentError, /join name/)
    end
    expect { ctx.run_children_in("first", []) }.to raise_error(ArgumentError, /at least one child/)
    expect { ctx.run_children_all_in("first", []) }.to raise_error(ArgumentError, /at least one child/)
    expect { ctx.run_children_in("first", [child, child]) }.to raise_error(ArgumentError, /unique/)
    expect { ctx.run_children_all_in("first", [child] * 101) }.to raise_error(W::LimitExceededError)
    expect(executor.statements).to be_empty
  end

  it "accepts child handler versions only in named joins and checks them before any statement" do
    executor = RecordingExecutor.new
    ctx = context(executor)
    child = W::ChildTaskRequest.new(name: "calculate", task_type: "tool", payload: {}, options: {handler_version: "green"})
    expect { ctx.run_child("calculate", "tool", {}, **child.options) }.to raise_error(ArgumentError, /handler version/)
    expect { ctx.run_children([child]) }.to raise_error(ArgumentError, /handler version/)
    expect { ctx.run_children_all([child]) }.to raise_error(ArgumentError, /handler version/)
    ["", "é" * 128 + "x", "v\0a", "\xFF", false].each do |version|
      invalid = child.with(name: "next", options: {handler_version: version})
      expect { ctx.run_child_in("first", "calculate", "tool", {}, **invalid.options) }
        .to raise_error(ArgumentError, /handler version/)
      expect { ctx.run_children_in("first", [child, invalid]) }.to raise_error(ArgumentError, /handler version/)
      expect { ctx.run_children_all_in("first", [child, invalid]) }.to raise_error(ArgumentError, /handler version/)
    end
    expect(executor.statements).to be_empty
  end

  it "shares only identical named joins while a child call runs" do
    started = Concurrent::Event.new
    release = Concurrent::Event.new
    executor = FakeExecutor.new do
      started.set
      raise "child call did not finish" unless release.wait(5)

      [{"status" => "completed", "result" => "42"}]
    end
    ctx = context(executor)
    options = {budget: "named-join-budget", budget_cost: 2, handler_version: "é" * 128}
    first = Thread.new { ctx.run_child_in(" ", "calculate", "tool", {}, **options) }
    begin
      expect(started.wait(5)).to be(true)
      expect { ctx.run_child_in("next", "calculate", "tool", {}, **options) }.to raise_error(W::ConflictError)
      expect { ctx.run_child_in(" ", "calculate", "tool", {}, **options.merge(budget_cost: 3)) }
        .to raise_error(W::ConflictError)
      expect { ctx.run_child_in(" ", "calculate", "tool", {}, **options, cancel_with_parent: true) }
        .to raise_error(W::ConflictError)
      ["blue", nil].each do |version|
        expect { ctx.run_child_in(" ", "calculate", "tool", {}, **options.merge(handler_version: version)) }
          .to raise_error(W::ConflictError)
      end
      child = W::ChildTaskRequest.new(name: "calculate", task_type: "tool", payload: {}, options: options)
      expect { ctx.run_children_in(" ", [child]) }.to raise_error(W::ConflictError)
      second = Thread.new { ctx.run_child_in(" ", "calculate", "tool", {}, **options) }
      expect(second.join(0.05)).to be_nil
    ensure
      release.set
      first.join(5)
      second&.join(5)
    end
    expect([first.value, second.value]).to eq([42, 42])
    expect(executor.statements.length).to eq(1)
    expect(JSON.parse(executor.statements.first.last.fetch(4))).to include("handlerVersion" => "é" * 128)
  end

  %i[single set].each do |kind|
    it "shares the default policy for overlapping named #{kind} calls without a budget" do
      started = Concurrent::Event.new
      release = Concurrent::Event.new
      executor = FakeExecutor.new do
        started.set
        raise "child call did not finish" unless release.wait(5)

        [{"status" => "completed", "result" => "42", "children" => '[{"name":"calculate","result":42}]'}]
      end
      ctx = context(executor)
      join = lambda do |options = nil|
        if kind == :single
          ctx.run_child_in("first", "calculate", "tool", {}, **(options || {}))
        else
          child = W::ChildTaskRequest.new(name: "calculate", task_type: "tool", payload: {})
          child = child.with(options: options) if options
          ctx.run_children_all_in("first", [child]).fetch("calculate")
        end
      end
      first = Thread.new { join.call }
      begin
        expect(started.wait(5)).to be(true)
        expect { join.call(cancel_with_parent: true) }.to raise_error(W::ConflictError)
        empty = Thread.new { join.call({}) }
        independent = Thread.new { join.call(cancel_with_parent: false) }
        expect(empty.join(0.05)).to be_nil
        expect(independent.join(0.05)).to be_nil
      ensure
        release.set
        first.join(5)
        empty&.join(5)
        independent&.join(5)
      end
      expect([first.value, empty.value, independent.value]).to eq([42, 42, 42])
      expect(executor.statements.length).to eq(1)
    end
  end

  it "reports the joined result limit for a single child in a named join" do
    executor = FakeExecutor.new do
      [{"status" => "result_too_large", "result_bytes" => "15", "result_limit_bytes" => "10"}]
    end
    expect { context(executor).run_child_in("é" * 200, "calculate", "tool", {}) }
      .to raise_error(W::ChildResultLimitExceededError) { |error| expect([error.result_bytes, error.limit_bytes]).to eq([15, 10]) }
    sql, arguments = executor.statements.last
    expect(sql).to eq(W::SqlCatalogue::CREATE_CHILD_V3)
    expect(arguments.first(4)).to eq([task.id, "w", task.fence_token, "calculate"])
    expect(arguments.fetch(5)).to eq("é" * 200)
  end

  it "reports a child set whose results exceed the limit" do
    executor = FakeExecutor.new do
      [{"status" => "result_too_large", "result_bytes" => "10", "result_limit_bytes" => "5"}]
    end
    child = W::ChildTaskRequest.new(name: "a", task_type: "t", payload: {})
    expect { context(executor).run_children_all([child]) }.to raise_error(W::ChildResultLimitExceededError)
  end

  it "shares one in-flight request between concurrent callers with the same name" do
    release = Concurrent::Event.new
    executor = FakeExecutor.new do
      release.wait(5)
      [{"status" => "delivered", "payload" => "1"}]
    end
    ctx = context(executor)
    first = Thread.new { ctx.wait_for_signal("s") }
    Thread.pass until executor.statements.any?
    second = Thread.new { ctx.wait_for_signal("s") }
    Thread.pass until second.status == "sleep"
    release.set
    expect([first.value, second.value]).to eq([1, 1])
    expect(executor.statements.length).to eq(1)
  end

  it "shares an inbox receive by ID and refuses a different mailbox before another write" do
    entered = Concurrent::Event.new
    release = Concurrent::Event.new
    executor = FakeExecutor.new do
      entered.set
      release.wait(5)
      [{"status" => "delivered", "payload" => "1"}]
    end
    ctx = context(executor)
    first = Thread.new { ctx.receive_signal("updates", "first", timeout: 30) }
    begin
      expect(entered.wait(2)).to be(true)
      expect { ctx.receive_signal("other", "first") }.to raise_error(W::ConflictError)
      second = Thread.new { ctx.receive_signal("updates", "first", timeout: 60) }
      Timeout.timeout(2) { Thread.pass until second.status == "sleep" }
    ensure
      release.set
    end
    expect([first.value, second.value]).to eq([1, 1])
    expect(executor.statements.length).to eq(1)
  end

  it "refuses a concurrent human wait with a different context" do
    release = Concurrent::Event.new
    executor = FakeExecutor.new do
      release.wait(5)
      [{"status" => "completed", "result" => "1"}]
    end
    ctx = context(executor)
    first = Thread.new { ctx.wait_for_human("h", {"a" => 1}) }
    Thread.pass until executor.statements.any?
    expect { ctx.wait_for_human("h", {"a" => 2}) }.to raise_error(W::ConflictError)
    release.set
    expect(first.value).to eq(1)
  end

  it "shares a concurrent human wait whose context differs only in key order" do
    release = Concurrent::Event.new
    executor = FakeExecutor.new do
      release.wait(5)
      [{"status" => "completed", "result" => "1"}]
    end
    ctx = context(executor)
    first = Thread.new { ctx.wait_for_human("h", {"a" => 1, "b" => {"c" => 2, "d" => 3}}) }
    Thread.pass until executor.statements.any?
    second = Thread.new { ctx.wait_for_human("h", {"b" => {"d" => 3, "c" => 2}, "a" => 1}) }
    Thread.pass until second.status == "sleep"
    release.set
    expect([first.value, second.value]).to eq([1, 1])
    expect(executor.statements.length).to eq(1)
  end

  it "raises ConflictError for a changed child request once the accepted contracts match" do
    child = "00000000-0000-4000-8000-000000000002"
    executor = FakeExecutor.new do |sql, _params|
      case sql
      when W::SqlCatalogue::TASK_CHILD then [{"parent_task_id" => task.id, "child_task_id" => child, "child_name" => "c"}]
      when W::SqlCatalogue::GET_TASK then [{"contract_version" => nil, "queue_name" => task.queue}]
      else [{"status" => "conflict"}]
      end
    end
    expect { context(executor).run_child("c", "t", {}) }.to raise_error(W::ConflictError)
    expect(executor.statements.map(&:first).count(W::SqlCatalogue::CREATE_CHILD_V2)).to eq(1)
  end

  it "shares a relative sleep between concurrent callers and refuses a different wake time" do
    wake_at = Time.now + 60
    release = Concurrent::Event.new
    executor = FakeExecutor.new do
      release.wait(5)
      [{"status" => "elapsed", "mode" => "relative"}]
    end
    ctx = context(executor)
    first = Thread.new { ctx.sleep("nap", 1) }
    Thread.pass until executor.statements.any?
    second = Thread.new { ctx.sleep("nap", 2) }
    Thread.pass until second.status == "sleep"
    expect { ctx.sleep_until("nap", wake_at) }.to raise_error(W::ConflictError)
    release.set
    expect([first.value, second.value, executor.statements.length]).to eq([nil, nil, 1])
  end

  it "refuses a concurrent absolute sleep with a different wake time" do
    wake_at = Time.now + 60
    release = Concurrent::Event.new
    executor = FakeExecutor.new do
      release.wait(5)
      [{"status" => "elapsed", "mode" => "absolute"}]
    end
    ctx = context(executor)
    first = Thread.new { ctx.sleep_until("nap", wake_at) }
    Thread.pass until executor.statements.any?
    expect { ctx.sleep_until("nap", wake_at + 1) }.to raise_error(W::ConflictError)
    expect { ctx.sleep("nap", 1) }.to raise_error(W::ConflictError)
    release.set
    expect(first.value).to be_nil
  end

  it "stops before a durable call once cancelled" do
    token.cancel(:shutdown)
    executor = FakeExecutor.new
    expect { context(executor).set_progress(1) }
      .to raise_error(W::CancelledError)
    expect { context(executor).get_task_state }.to raise_error(W::CancelledError)
    expect(executor.statements).to be_empty
  end

  it "raises LeaseLostError before a durable call once the lease is lost" do
    token.cancel(:lease_lost)
    executor = FakeExecutor.new
    expect { context(executor).set_progress(1) }
      .to raise_error(W::LeaseLostError)
    expect { context(executor).get_task_state }.to raise_error(W::LeaseLostError)
    expect(executor.statements).to be_empty
  end
end

RSpec.describe W::CancellationToken do
  it "keeps the first reason and wakes waiters" do
    token = described_class.new
    expect(token.wait(0.01)).to be(false)
    expect(token.cancel(:deadline_exceeded)).to be(true)
    expect(token.cancel(:shutdown)).to be(false)
    expect(token.reason).to eq(:deadline_exceeded)
    expect(token.wait).to be(true)
    expect { token.check! }.to raise_error(W::CancelledError)
  end
end

RSpec.describe W::Arbiter do
  # SM-1884: a late heartbeat round can submit a cancellation request first. If PostgreSQL then
  # refuses the acknowledgement, the worker settled nothing, so the attempt reports a lost lease.
  it "replaces a refused cancellation with a lost lease and keeps every other outcome" do
    arbiter = described_class.new
    arbiter.submit(:cancelled)
    arbiter.refuse_cancellation
    expect(arbiter.outcome).to eq(:lease_expired)

    settled = described_class.new
    settled.submit(:deadline_exceeded)
    settled.refuse_cancellation
    expect(settled.outcome).to eq(:deadline_exceeded)
  end
end
