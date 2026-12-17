# frozen_string_literal: true

require "connection_pool"

RSpec.describe "Task recovery and updates against PostgreSQL" do
  include_context "with a scratch database"

  before { @pool = ConnectionPool.new(size: 4, timeout: 5) { ScratchDatabase.connect } }
  after { @pool&.shutdown(&:close) }

  let(:client) { queue(@pool) }
  let(:admin) { W::Admin.new(@pool) }
  let(:audit) { W::AdminAudit.new("operator", "stop the order", "stop-1") }
  let!(:task_id) { client.enqueue("order", {}, handler_version: "blue", max_attempts: 3).task_id }

  def worker(&handler)
    W::Worker.new(@pool, queues: [@queue_name], polling_only: true, concurrency: 1, poll_interval: 0.01,
      disable_registry: true, retry_delay: 0).handle_versioned("order", "blue", &handler)
  end

  def tick
    @connection.exec_params(W::SqlCatalogue::TICK_V1, [100, 100])
  end

  def request(id, input, actor: "operator", version: "blue")
    client.request_task_update(task_id, input, request_id: id, requested_by: actor, expected_handler_version: version)
  end

  it "keeps the registered cleanup across attempts and lets the tick enqueue it after failure" do
    cleanup = W::CompensationRequest.new(queue: @queue_name, task_type: "undo", handler_version: "green",
      payload: {"key" => "undo-1"})
    registrations = []
    runner = worker do |_payload, context|
      registrations << context.register_compensation("stock", input: "reserve-1", cleanup: cleanup)
      expect { context.checkpoint("stock", input: "other") { raise "ran" } }.to raise_error(W::CheckpointInputConflictError)
      expect { context.checkpoint("stock") { raise "ran" } }.to raise_error(W::CheckpointInputConflictError)
      context.checkpoint("stock", input: "reserve-1") { "reserved" }
      raise "try again" if context.task.attempt == 1

      tick
      expect(admin.list_tasks(queue: @queue_name, type: "undo").items).to be_empty
      expect { context.register_compensation("stock", input: "reserve-2", cleanup: cleanup) }.to raise_error(W::ConflictError)
      context.register_compensation("stock", input: "reserve-1", cleanup: cleanup.with(payload: nil))
    end
    runner.run_once
    tick
    runner.run_once
    expect(admin.get_task(task_id)).to have_attributes(state: :failed, error: include("name" => W::ConflictError.name))
    expect(registrations).to eq([W::CompensationRegistration.new(:registered, 1), W::CompensationRegistration.new(:existing, 1)])
    2.times { tick }
    cleanups = admin.list_tasks(queue: @queue_name, type: "undo").items
    expect(cleanups.size).to eq(1)
    runner.handle_versioned("undo", "green") { |payload| payload.fetch("key") }.run_once
    expect(admin.get_task(cleanups.first.id)).to have_attributes(state: :succeeded, result: "undo-1")
  end

  it "suspends for a retry without a task failure and replays a saved JSON null" do
    starts = []
    policy = {input: {"key" => "reserve-1"}, max_starts: 2, delay_ms: 1}
    runner = worker do |_payload, context|
      value = context.retry_checkpoint("stock", **policy) do
        starts << context.task.attempt
        raise "unavailable" if starts.length == 1

        nil
      end
      replay = context.retry_checkpoint("stock", **policy) { raise "repeated" }
      expect { context.retry_checkpoint("stock", **policy.merge(max_starts: 3)) { raise "ran" } }.to raise_error(W::ConflictError)
      expect { context.retry_checkpoint("stock", **policy.merge(input: nil)) { raise "ran" } }
        .to raise_error(W::CheckpointInputConflictError)
      [value, replay]
    end
    runner.run_once
    expect(admin.get_task(task_id)).to have_attributes(current_attempt: 1, error: nil)
    expect(admin.list_waits(task_id).size).to eq(1)
    tick
    runner.run_once
    expect(starts).to eq([1, 1])
    expect(admin.get_task(task_id)).to have_attributes(state: :succeeded, result: [nil, nil])
    expect(admin.get_checkpoint(task_id, "stock").input_fingerprint).to eq(W.checkpoint_input_fingerprint(policy[:input]))
  end

  it "keeps the original error on the last start and refuses another start on task retry" do
    starts = []
    errors = []
    runner = worker do |_payload, context|
      context.retry_checkpoint("stock", input: nil, max_starts: 1, delay_ms: 1) do
        starts << context.task.attempt
        raise "provider refused"
      end
    rescue => error
      errors << error
      raise
    end
    runner.run_once
    tick
    runner.run_once
    expect(starts).to eq([1])
    expect(errors.first).to be_a(RuntimeError).and have_attributes(message: "provider refused")
    expect(errors.last).to be_a(W::OperationRefusedError).and have_attributes(status: :exhausted)
    expect(admin.get_task(task_id)).to have_attributes(state: :failed, current_attempt: 2,
      error: include("message" => /exhausted/))
    expect(admin.list_waits(task_id)).to be_empty
  end

  it "does not run a checkpoint operation before its start commits" do
    starts = []
    worker do |_payload, context|
      policy = {input: nil, max_starts: 1, delay_ms: 1}
      @pool.with do |connection|
        connection.transaction do
          expect { context.retry_checkpoint("stock", **policy) { starts << "uncommitted" } }
            .to raise_error(W::Error, /autocommit/)
        end
      end
      context.retry_checkpoint("stock", **policy) { starts << "committed" }
    end.run_once
    expect(admin.get_task(task_id).state).to eq(:succeeded)
    expect(starts).to eq(["committed"])
  end

  it "suspends, publishes each claim, and replays an applied update without changing state twice" do
    first = SecureRandom.uuid
    second = SecureRandom.uuid
    input = {"requested_by" => "forged", "request_id" => second}
    expect(request(first, input)).to eq(:unavailable)
    expect(client.get_task_update(task_id, first)).to be_nil
    states = []
    deliveries = []
    runner = worker do |_payload, context|
      context.publish_task_state("initial")
      states << context.get_task_state
      delivery = context.receive_update("first")
      deliveries << delivery
      if delivery.status == :delivered
        context.acknowledge_update("first", request_id: delivery.request_id, revision: states.last.revision,
          decision: :applied, state: nil, result: {"changed" => true})
      end
      next_delivery = context.receive_update("second")
      context.acknowledge_update("second", request_id: next_delivery.request_id, revision: context.get_task_state.revision,
        decision: :rejected, result: nil)
      context.get_task_state.revision
    end
    runner.run_once
    expect(admin.get_task(task_id).state).to eq(:scheduled)
    expect(client.get_task_state(task_id)).to be_nil
    expect(request(first, input, version: "green")).to eq(:stale)
    expect(request(first, input)).to eq(:pending)
    expect(request(first, input, actor: "other")).to eq(:conflict)
    expect(client.get_task_update(task_id, first)).to eq(W::TaskUpdate.new(:pending, nil, nil))
    runner.run_once
    expect(request(first, input)).to eq(:applied)
    expect(client.get_task_update(task_id, first)).to eq(W::TaskUpdate.new(:applied, {"changed" => true}, nil))
    expect(request(second, nil)).to eq(:pending)
    runner.run_once
    expect(states).to eq([W::TaskState.new("initial", 0), W::TaskState.new("initial", 0), W::TaskState.new(nil, 1)])
    expect(deliveries).to eq(%i[delivered applied].map { |status| W::TaskUpdateDelivery.new(status, first, "operator", input) })
    expect(client.get_task_update(task_id, second)).to eq(W::TaskUpdate.new(:rejected, nil, nil))
    expect(admin.get_task(task_id)).to have_attributes(state: :succeeded, result: 1, current_attempt: 1)
    expect(client.get_task_state(task_id)).to be_nil
  end

  it "preserves state and the receipt until the handler acknowledges the right revision" do
    id = SecureRandom.uuid
    worker do |_payload, context|
      expect(context.publish_task_state(0)).to eq(:published)
      expect(request(id, "change")).to eq(:pending)
      delivery = context.receive_update("change")
      decision = {request_id: delivery.request_id, decision: :applied, state: 1, result: true, revision: 0}
      expect { context.receive_update("later") }.to raise_error(W::OperationRefusedError) { |error|
        expect(error.status).to eq(:out_of_order)
      }
      expect { context.acknowledge_update("change", **decision.merge(revision: 1)) }.to raise_error(W::ConflictError)
      expect(client.get_task_state(task_id)).to eq(W::TaskState.new(0, 0))
      expect(client.get_task_update(task_id, id).status).to eq(:pending)
      2.times { expect(context.acknowledge_update("change", **decision)).to eq(:applied) }
      expect { context.acknowledge_update("change", **decision.merge(result: false)) }.to raise_error(W::ConflictError)
      expect(context.get_task_state).to eq(W::TaskState.new(1, 1))
      true
    end.run_once
    expect(admin.get_task(task_id).state).to eq(:succeeded)
    expect(client.get_task_update(task_id, id)).to eq(W::TaskUpdate.new(:applied, true, nil))
  end

  it "terminates an active task, closes its pending receipt and fences the running handler" do
    id = SecureRandom.uuid
    observed = []
    worker do |_payload, context|
      context.publish_task_state(nil)
      observed << request(id, "change")
      observed << admin.terminate_task(task_id, audit: audit)
      context.publish_task_state(nil)
    rescue W::LeaseLostError => error
      observed << error.operation
      raise
    end.run_once
    expect(observed).to eq(%i[pending terminated publish_task_state])
    expect(admin.get_task(task_id).state).to eq(:canceled)
    expect(client.get_task_update(task_id, id)).to eq(W::TaskUpdate.new(:closed, nil, :canceled))
    expect(admin.terminate_task(task_id, audit: audit)).to eq(:replayed)
    expect(admin.terminate_task(task_id, audit: audit.with(reason: "other"))).to eq(:request_conflict)
    expect(admin.terminate_task(task_id, audit: audit.with(request_id: "second"))).to eq(:already_terminal)
    expect(admin.terminate_task(SecureRandom.uuid, audit: audit)).to eq(:not_found)
  end
end
