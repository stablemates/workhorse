# frozen_string_literal: true

require "spec_helper"

RSpec.describe W::CheckpointPermit do
  let(:task) { W::ClaimedTask.from_row(OneRunPool.task_row("send"), "mail") }
  let(:token) { W::CancellationToken.new }
  let(:arbiter) { W::Arbiter.new }
  let(:permit) { described_class.new(budget: "provider") }
  let(:output) { StringIO.new }
  let(:entered) { Concurrent::Event.new }
  let(:release) { Concurrent::Event.new }
  let(:denied) { Concurrent::Event.new }

  def context(executor, **options)
    W::HandlerContext.new(executor: executor, queue: W::Queue.new(executor), task: task, worker_id: "worker",
      cancellation: token, arbiter: arbiter, logger: Logger.new(output), **options)
  end

  def decision(status)
    {"status" => status, "checkpoint_value" => nil, "attempt" => nil, "fence_token" => nil,
     "worker_id" => nil, "created_at" => nil, "input_fingerprint" => nil}
  end

  def record(status, value, fingerprint = nil)
    {"status" => status, "checkpoint_value" => JSON.generate(value), "attempt" => "1", "fence_token" => "1",
     "worker_id" => "worker", "created_at" => "2026-12-11 12:00:00+00", "input_fingerprint" => fingerprint}
  end

  def run_async(&block)
    Thread.new do
      block.call
    rescue W::Error, W::HandlerContext::Suspension => error
      error
    end
  end

  def result(thread)
    expect(thread.join(3)).not_to be_nil
    thread.value
  end

  def wait_for_release
    entered.set
    raise "test did not release the call" unless release.wait(5)
  end

  def join_checkpoint(ctx, policy)
    joined = Concurrent::Event.new
    allow(ctx).to receive(:check_input).and_wrap_original do |original, *args|
      joined.set
      original.call(*args)
    end
    joiner = run_async { ctx.checkpoint("send", permit: policy) { raise "joiner ran" } }
    expect(joined.wait(3)).to be(true)
    joiner
  end

  it "validates every option before a stale lease, cancellation or deferred tier check" do
    executor = RecordingExecutor.new
    ctx = context(executor, fast_tier: -> { raise "read tier" })
    token.cancel(:lease_lost)
    [nil, false, true, "1", 1.0, 1.2, Float::INFINITY, Float::NAN, 0, -1, 1_000_001].each do |cost|
      expect { ctx.checkpoint("send", permit: permit.with(cost: cost)) { nil } }.to raise_error(ArgumentError)
    end
    [nil, false, 1, "", "a\0b", "\xff", "☀" * 86].each do |budget|
      expect { ctx.checkpoint("send", permit: permit.with(budget: budget)) { nil } }.to raise_error(ArgumentError)
    end
    [nil, true, "", "a\0", "\xff", "🐈" * 201].each do |name|
      expect { ctx.checkpoint(name, permit: permit) { nil } }.to raise_error(ArgumentError)
    end
    expect { ctx.checkpoint("send", permit: false) { nil } }.to raise_error(ArgumentError)
    expect { ctx.checkpoint("send", permit: permit, input: {symbol: 1}) { nil } }.to raise_error(ArgumentError)
    expect { ctx.checkpoint("send", permit: permit) }.to raise_error(ArgumentError)
    expect { ctx.checkpoint("send", permit: permit) { nil } }.to raise_error(W::LeaseLostError)
    expect(executor.statements).to be_empty
  end

  it "rejects fast and batch handlers without a statement" do
    executor = RecordingExecutor.new
    fast = context(executor, fast_tier: true)
    member = context(executor, batch: true)
    expect { fast.checkpoint("send", permit: permit) { nil } }.to raise_error(W::FastTierUnsupportedError)
    [member, W::BatchHandlerContext.new(member)].each do |ctx|
      expect { ctx.checkpoint("send", permit: permit) { nil } }.to raise_error(ArgumentError)
    end
    expect(executor.statements).to be_empty
  end

  it "uses the generated statement on each call, even after a null hit or an ordinary cache load" do
    executor = FakeExecutor.new do |sql|
      next [] if sql == W::SqlCatalogue::LIST_CHECKPOINTS

      [record("existing", nil)]
    end
    ctx = context(executor)
    name = "🐈" * 200
    budget = "🐈" * 64
    expect(ctx.get_checkpoint(name)).to be_nil
    expect(ctx.checkpoint(name, permit: permit) { raise "ran" }).to be_nil
    expect(ctx.checkpoint(name, permit: permit.with(budget: budget, cost: 1_000_000), input: nil) { raise "ran" }).to be_nil
    expect(ctx.checkpoint(name) { raise "ran" }).to be_nil
    expect(executor.statements.drop(1)).to eq([
      [W::SqlCatalogue::CHECKPOINT_PERMIT_V1, [task.id, "worker", 1, name, nil, "provider", 1, true]],
      [W::SqlCatalogue::CHECKPOINT_PERMIT_V1, [task.id, "worker", 1, name, W.checkpoint_input_fingerprint(nil), budget, 1_000_000, true]]
    ])
  end

  it "merges a permit result while the ordinary list is in flight" do
    executor = FakeExecutor.new do |sql|
      if sql == W::SqlCatalogue::LIST_CHECKPOINTS
        wait_for_release
        []
      else
        [record("existing", 42)]
      end
    end
    ctx = context(executor)
    reader = run_async { ctx.get_checkpoint("send") }
    expect(entered.wait(3)).to be(true)
    expect(ctx.checkpoint("send", permit: permit) { raise "ran" }).to eq(42)
    release.set
    expect(result(reader).value).to eq(42)
    expect(ctx.get_checkpoint("send").value).to eq(42)
  ensure
    release.set
  end

  %i[cancellation lease_expiry permit_failure].each do |event|
    it "shares an ordinary save with an ordinary joiner despite #{event}" do
      lease = Struct.new(:lease_remaining).new(10)
      executor = FakeExecutor.new do |sql|
        next [] if sql == W::SqlCatalogue::LIST_CHECKPOINTS
        raise W::DatabaseError.new("lost reply", nil) if sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1

        wait_for_release
        [record("saved", 7)]
      end
      ctx = context(executor, ownership: lease)
      owner = run_async { ctx.checkpoint("send") { 7 } }
      expect(entered.wait(3)).to be(true)
      joiner = join_checkpoint(ctx, nil)
      case event
      when :cancellation then token.cancel(:requested)
      when :lease_expiry then lease.lease_remaining = -1
      when :permit_failure
        expect { ctx.checkpoint("other", permit: permit) { raise "ran" } }.to raise_error(W::DatabaseError)
      end
      release.set
      expect([result(owner), result(joiner)]).to eq([7, 7])
      expect(executor.statements.map(&:first).count(W::SqlCatalogue::SAVE_CHECKPOINT_V3)).to eq(1)
    ensure
      release.set
    end
  end

  [false, true].each do |permitted|
    it "saves a completed block under its fence after a shutdown abort (permit: #{permitted})" do
      executor = FakeExecutor.new do |sql|
        next [] if sql == W::SqlCatalogue::LIST_CHECKPOINTS
        next [decision("granted")] if sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1

        [record("saved", 7)]
      end
      value = context(executor).checkpoint("send", permit: permitted ? permit : nil) do
        token.cancel(:shutdown)
        7
      end
      expect(value).to eq(7)
      expect(executor.statements.last).to eq([W::SqlCatalogue::SAVE_CHECKPOINT_V3, [task.id, "worker", 1, "send", "7", nil]])
    end

    it "cancels a mixed join without cancelling the owner's save (initiator permit: #{permitted})" do
      executor = FakeExecutor.new do |sql|
        next [] if sql == W::SqlCatalogue::LIST_CHECKPOINTS
        next [decision("granted")] if sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1

        wait_for_release
        [record("saved", 7)]
      end
      ctx = context(executor)
      owner = run_async { ctx.checkpoint("send", permit: permitted ? permit : nil) { 7 } }
      expect(entered.wait(3)).to be(true)
      joiner = join_checkpoint(ctx, permitted ? nil : permit)
      token.cancel(:shutdown)
      expect(result(joiner)).to be_a(W::CancelledError)
      release.set
      expect(result(owner)).to eq(7)
    ensure
      release.set
    end
  end

  it "reports a stale fenced save even when shutdown began inside the block" do
    executor = FakeExecutor.new do |sql|
      [decision((sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1) ? "granted" : "stale")]
    end
    expect do
      context(executor).checkpoint("send", permit: permit) do
        token.cancel(:shutdown)
        7
      end
    end.to raise_error(W::LeaseLostError)
    expect(executor.statements.last.first).to eq(W::SqlCatalogue::SAVE_CHECKPOINT_V3)
  end

  it "releases ordinary joiners and removes the call when the initiating thread dies" do
    executor = FakeExecutor.new do |sql|
      (sql == W::SqlCatalogue::LIST_CHECKPOINTS) ? [] : [record("saved", 7)]
    end
    ctx = context(executor)
    owner = run_async { ctx.checkpoint("send") { wait_for_release } }
    expect(entered.wait(3)).to be(true)
    joiner = join_checkpoint(ctx, nil)
    owner.kill
    result(owner)
    expect(result(joiner)).to be_a(W::CancelledError)
    expect(ctx.checkpoint("send") { 7 }).to eq(7)
  ensure
    release.set
  end

  [[false, true], [true, false], [true, true]].each do |first, second|
    it "uses only the initiator's policy (permit: #{first}, joiner: #{second})" do
      executor = FakeExecutor.new do |sql, params|
        case sql
        when W::SqlCatalogue::CHECKPOINT_PERMIT_V1 then [decision("granted")]
        when W::SqlCatalogue::SAVE_CHECKPOINT_V3 then [record("saved", 42, params.last)]
        else []
        end
      end
      ctx = context(executor)
      owner = run_async do
        ctx.checkpoint("send", permit: first ? permit : nil, input: 1) do
          wait_for_release
          42
        end
      end
      expect(entered.wait(3)).to be(true)
      expect { ctx.checkpoint("send", permit: permit, input: 2) { nil } }.to raise_error(W::CheckpointInputConflictError)
      joiner = join_checkpoint(ctx, second ? permit.with(budget: "other") : nil)
      release.set
      expect([result(owner), result(joiner)]).to eq([42, 42])
      expect(executor.statements.map(&:first)).to eq([first ? W::SqlCatalogue::CHECKPOINT_PERMIT_V1 : W::SqlCatalogue::LIST_CHECKPOINTS,
        W::SqlCatalogue::SAVE_CHECKPOINT_V3])
      expect(output.string.scan("workhorse.task.checkpoint_permit:").size).to eq(first ? 1 : 0)
    ensure
      release.set
    end
  end

  it "reports both input digests without running an operation" do
    stored = W.checkpoint_input_fingerprint(nil)
    ctx = context(FakeExecutor.new { [record("input_conflict", nil, stored)] })
    expect { ctx.checkpoint("send", permit: permit, input: 7) { raise "ran" } }
      .to raise_error(W::CheckpointInputConflictError) { |error|
        expect(error).to have_attributes(stored_fingerprint: stored, requested_fingerprint: W.checkpoint_input_fingerprint(7))
      }
  end

  it "fails closed on a malformed decision" do
    grant = decision("granted")
    [[], [grant, grant], [decision("unknown")], [decision("denied")], [decision("existing")],
      [grant.merge("checkpoint_value" => "null")], [record("input_conflict", nil)]].each do |rows|
      ctx = context(FakeExecutor.new { rows })
      expect { ctx.checkpoint("send", permit: permit) { raise "ran" } }.to raise_error(W::Error)
    end
    expect(output.string).to be_empty
  end

  it "retries only a known rollback and stops admission after an ambiguous reply" do
    calls = 0
    executor = FakeExecutor.new do
      calls += 1
      raise W::DatabaseError.new("rolled back", "40P01") if calls == 1
      raise W::DatabaseError.new("reply lost", nil)
    end
    ctx = context(executor)
    %w[send later].each do |name|
      expect { ctx.checkpoint(name, permit: permit) { raise "ran" } }.to raise_error(W::DatabaseError, "reply lost")
    end
    expect(calls).to eq(2)
    expect(output.string).to be_empty
  end

  it "notifies a drain after an oversized save and grants the recheck" do
    executor = FakeExecutor.new do |sql, params|
      if sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1
        denied.set unless params.last
        [decision(params.last ? "granted" : "denied")]
      elsif params[3] == "first"
        wait_for_release
        [{"status" => "value_too_large", "value_bytes" => "20", "max_bytes" => "10"}]
      else
        [record("saved", 2)]
      end
    end
    ctx = context(executor)
    owner = run_async { ctx.checkpoint("first", permit: permit) { 1 } }
    expect(entered.wait(3)).to be(true)
    waiter = run_async { ctx.checkpoint("next", permit: permit) { 2 } }
    expect(denied.wait(3)).to be(true)
    expect(waiter.join(0.02)).to be_nil
    release.set
    expect(result(owner)).to be_a(W::CheckpointValueSizeLimitError)
    expect(result(waiter)).to eq(2)
    expect(output.string).not_to include("denied")
  ensure
    release.set
  end

  %i[requested shutdown execution_timeout deadline_exceeded lease_lost].each do |reason|
    it "wakes a drain, turn and same-name waiter on #{reason}" do
      executor = FakeExecutor.new do |_sql, params|
        denied.set unless params.last
        [decision(params.last ? "granted" : "denied")]
      end
      ctx = context(executor)
      owner = run_async do
        ctx.checkpoint("first", permit: permit) do
          entered.set
          token.wait(5)
          token.check!
        end
      end
      expect(entered.wait(3)).to be(true)
      drain = run_async { ctx.checkpoint("next", permit: permit) { raise "ran" } }
      expect(denied.wait(3)).to be(true)
      turn = run_async { ctx.checkpoint("queued", permit: permit) { raise "ran" } }
      joiner = run_async { ctx.checkpoint("first", permit: permit) { raise "ran" } }
      expect([turn.join(0.01), joiner.join(0.01)]).to eq([nil, nil])
      token.cancel(reason)
      expect(result(owner)).to be_a(W::CancelledError)
      [drain, turn, joiner].each do |thread|
        expect(result(thread)).to be_a((reason == :lease_lost) ? W::LeaseLostError : W::CancelledError)
      end
      expect(executor.statements.size).to eq(2)
      expect(output.string.scan("workhorse.task.checkpoint_permit:").size).to eq(1)
    end
  end

  it "processes a committed suspension before settlement even if a stale heartbeat wins" do
    ctx = context(FakeExecutor.new do
      wait_for_release
      [decision("scheduled")]
    end)
    owner = run_async { ctx.checkpoint("send", permit: permit) { raise "ran" } }
    expect(entered.wait(3)).to be(true)
    arbiter.submit(:lease_expired)
    token.cancel(:lease_lost)
    closing = run_async { ctx.finish_checkpoints }
    expect(closing.join(0.02)).to be_nil
    release.set
    expect(result(owner)).to be_a(W::HandlerContext::Suspension)
    result(closing)
    expect([arbiter.outcome, arbiter.reported_outcome, token.reason]).to eq([:lease_expired, :suspended_for_wait, :lease_lost])
  ensure
    release.set
  end

  it "does not start a callback after cancellation during the grant" do
    ctx = context(FakeExecutor.new do
      token.cancel(:shutdown)
      [decision("granted")]
    end)
    expect { ctx.checkpoint("send", permit: permit) { raise "ran" } }.to raise_error(W::CancelledError)
    expect(output.string).to include("granted")
  end

  it "allows cancellation of a queued caller without cancelling the activation" do
    executor = FakeExecutor.new do |sql, params|
      wait_for_release if params[3] == "first" && sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1
      [(sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1) ? decision("granted") : record("saved", params[3])]
    end
    ctx = context(executor)
    first = run_async { ctx.checkpoint("first", permit: permit) { "first" } }
    expect(entered.wait(3)).to be(true)
    queued = run_async { ctx.checkpoint("next", permit: permit) { raise "ran" } }
    expect(queued.join(0.02)).to be_nil
    queued.raise(W::CancelledError.new(:requested))
    expect(result(queued)).to be_a(W::CancelledError)
    release.set
    expect(result(first)).to eq("first")
    expect(ctx.checkpoint("next", permit: permit) { "next" }).to eq("next")
    expect(token.cancelled?).to be(false)
    expect(executor.statements.size).to eq(4)
  ensure
    release.set
  end

  it "defers a thread interrupt during SQL until the result is known" do
    ctx = context(FakeExecutor.new do
      wait_for_release
      [decision("scheduled")]
    end)
    first = run_async { ctx.checkpoint("send", permit: permit) { raise "ran" } }
    expect(entered.wait(3)).to be(true)
    first.raise(W::CancelledError.new(:requested))
    expect(first.join(0.02)).to be_nil
    release.set
    expect(result(first)).to be_a(W::CancelledError).or be_a(W::HandlerContext::Suspension)
    expect(arbiter.reported_outcome).to eq(:suspended_for_wait)
    expect(output.string).to include("scheduled")
  ensure
    release.set
  end

  it "keeps a grant if the log sink fails" do
    ctx = context(FakeExecutor.new do |sql|
      [(sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1) ? decision("granted") : record("saved", 1)]
    end)
    allow(ctx.instance_variable_get(:@logger)).to receive(:add).and_raise(IOError, "closed")
    expect(ctx.checkpoint("send", permit: permit) { 1 }).to eq(1)
  end

  %i[decision save].each do |stage|
    it "stops new blocks after a stale permit #{stage}, even during an ordinary lookup" do
      executor = FakeExecutor.new do |sql|
        if sql == W::SqlCatalogue::LIST_CHECKPOINTS
          wait_for_release
          []
        elsif sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1 && stage == :save
          [decision("granted")]
        else
          [decision("stale")]
        end
      end
      ctx = context(executor)
      ordinary = run_async { ctx.checkpoint("ordinary") { raise "ordinary block ran" } }
      expect(entered.wait(3)).to be(true)
      expect { ctx.checkpoint("send", permit: permit) { 1 } }.to raise_error(W::LeaseLostError)
      release.set
      expect(result(ordinary)).to be_a(W::LeaseLostError).and have_attributes(task_id: task.id, operation: :checkpoint)
      expect { ctx.checkpoint("next") { raise "ran" } }.to raise_error(W::LeaseLostError)
      expect { ctx.checkpoint("next", permit: permit) { raise "ran" } }.to raise_error(W::LeaseLostError)
      expect(executor.statements.size).to eq((stage == :save) ? 3 : 2)
      expect(token.cancelled?).to be(false)
      expect(arbiter.outcome).to be_nil
    ensure
      release.set
    end
  end

  it "stops new blocks only when a stale permitted save follows a lost reply" do
    lost = W::DatabaseError.new("reply lost", nil)
    executor = FakeExecutor.new do |sql, params|
      next [] if sql == W::SqlCatalogue::LIST_CHECKPOINTS
      raise lost if params[3] == "lost"
      next [decision("granted")] if sql == W::SqlCatalogue::CHECKPOINT_PERMIT_V1
      next [record("saved", 7)] if params[3] == "ordinary"

      wait_for_release
      [decision("stale")]
    end
    ctx = context(executor)
    saving = run_async { ctx.checkpoint("send", permit: permit) { 1 } }
    expect(entered.wait(3)).to be(true)
    expect { ctx.checkpoint("lost", permit: permit) { raise "ran" } }.to raise_error(lost)
    expect(ctx.checkpoint("ordinary") { 7 }).to eq(7)
    release.set
    expect(result(saving)).to be_a(W::LeaseLostError)
    expect { ctx.checkpoint("next") { raise "ran" } }.to raise_error(W::LeaseLostError)
    expect { ctx.checkpoint("next", permit: permit) { raise "ran" } }.to raise_error(W::LeaseLostError)
    expect(ctx.finish_checkpoints).to equal(lost)
    expect(token.cancelled?).to be(false)
  ensure
    release.set
  end

  it "keeps ordinary checkpoint behavior after a stale ordinary save" do
    executor = FakeExecutor.new do |sql, params|
      next [] if sql == W::SqlCatalogue::LIST_CHECKPOINTS

      [(params[3] == "send") ? decision("stale") : record("saved", 7)]
    end
    ctx = context(executor)
    expect { ctx.checkpoint("send") { 1 } }.to raise_error(W::LeaseLostError)
    expect(ctx.checkpoint("next") { 7 }).to eq(7)
    expect(ctx.finish_checkpoints).to be_nil
  end
end
