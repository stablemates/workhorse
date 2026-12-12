# frozen_string_literal: true

require "spec_helper"

# ADR 0133: a task type and a queue name have at most 256 UTF-8 bytes. PostgreSQL refuses a longer
# name, and the SDK refuses it first, with a typed error and before any statement. The names are the
# edge cases of protocol/v1/scenarios.json (name-byte-limits).
RSpec.describe "Name size limits" do
  # 256 bytes: 253 ASCII bytes and one three-byte character.
  let(:at_the_limit) { "#{"a" * 253}€" }
  # 257 bytes in 255 characters, so a check that counts characters accepts it.
  let(:past_the_limit) { "#{"a" * 254}€" }
  let(:executor) { RecordingExecutor.new }
  let(:queue) { W::Queue.new(executor) }

  # A pool that the worker never uses: each constructor below must refuse its options first.
  let(:offline_pool) do
    Class.new do
      def size = 3

      def with = raise(IOError, "offline")
    end.new
  end

  def expect_refused(kind)
    expect { yield }.to raise_error(W::NameSizeLimitError) { |error|
      expect([error.kind, error.actual_bytes, error.max_bytes]).to eq([kind, 257, 256])
      expect(error.message).to eq("#{kind} must contain at most 256 UTF-8 bytes, but it contains 257")
    }
  end

  it "measures the edge names in UTF-8 bytes" do
    expect([at_the_limit.bytesize, past_the_limit.bytesize, past_the_limit.length]).to eq([256, 257, 255])
  end

  it "replaces one Unicode code point at a time in a binary host name" do
    allow(Socket).to receive(:gethostname).and_return("café🌐".b.freeze)
    worker = W::Worker.new(offline_pool, polling_only: true)
    expect(worker.worker_id).to start_with("caf---#{Process.pid}-")
  end

  it "checks the worker name and refuses an inherited worker" do
    make = ->(name) { W::Worker.new(offline_pool, polling_only: true, worker_name: name) }
    worker = make.call(at_the_limit)
    expect { make.call(at_the_limit.b.freeze) }.not_to raise_error
    expect { make.call("\xff".b) }.to raise_error(ArgumentError)
    expect_refused("worker name") { make.call(past_the_limit.b) }
    expect(worker.worker_id).not_to eq(make.call(at_the_limit).worker_id)
    expect(worker.worker_id).to be_frozen
    expect(worker.worker_id.length).to be_between(38, 200)
    expect { W::Worker.new(offline_pool, worker_id: nil, worker_name: "mail") }.to raise_error(
      ArgumentError, "The SDK generates the worker ID. Remove worker_id. Use worker_name for a display label."
    )
    ["", "\0", "\xff", "#{past_the_limit}\0"].each do |name|
      expect { make.call(name) }.to raise_error(ArgumentError)
    end
    expect_refused("worker name") { make.call(past_the_limit) }
    allow(Process).to receive(:pid).and_return(0)
    [:run_once, :run].each do |dispatch|
      expect { worker.public_send(dispatch) }.to raise_error(
        W::WorkerStartupError, "Construct the worker in the child process after the fork."
      )
    end
  end

  it "refuses a task type or a queue name of 257 bytes on enqueue before any statement" do
    expect_refused("task type") { queue.enqueue(past_the_limit, {}) }
    long = W::EnqueueRequest.new(task_type: past_the_limit, payload: {})
    expect_refused("task type") { queue.enqueue_many([W::EnqueueRequest.new(task_type: "t", payload: {}), long]) }
    expect_refused("queue name") { queue.enqueue("t", {}, queue: past_the_limit) }
    expect_refused("queue name") { W::Queue.new(executor, default_queue: past_the_limit) }
    expect(executor.statements).to be_empty
  end

  it "sends a task type of exactly 256 bytes to PostgreSQL" do
    expect { queue.enqueue(at_the_limit, {}) }.to raise_error { |error| expect(error).not_to be_a(W::NameSizeLimitError) }
    expect(executor.statements).not_to be_empty
  end

  it "refuses a task type of 257 bytes in a task group callback and member" do
    long = W::EnqueueRequest.new(task_type: past_the_limit, payload: {})
    expect_refused("task type") { queue.create_task_group(on_finish: long) }
    expect_refused("task type") { queue.add_to_task_group("00000000-0000-4000-8000-000000000002", [long]) }
    expect(executor.statements).to be_empty
  end

  it "refuses a schedule task type or queue name of 257 bytes before any statement" do
    long_type = W::ScheduleDefinition.new(name: "nightly", schedule: "0 3 * * *",
      task: W::ScheduledTask.new(task_type: past_the_limit, payload: {}))
    long_queue = W::ScheduleDefinition.new(name: "nightly", schedule: "0 3 * * *",
      task: W::ScheduledTask.new(task_type: "report", payload: {}, queue: past_the_limit))
    expect_refused("task type") { queue.sync_schedules("app", [long_type]) }
    expect_refused("queue name") { queue.sync_schedules("app", [long_queue]) }
    expect(executor.statements).to be_empty
  end

  it "refuses a contract task type of 257 bytes before any statement" do
    contracts = {past_the_limit => W::TaskTypeContracts.new(current_version: "v1",
      versions: {"v1" => W::TaskContractVersion.new})}
    expect_refused("task type") { queue.sync_contracts(contracts) }
    expect(executor.statements).to be_empty
  end

  it "counts the UTF-8 form of a name in another encoding" do
    # 129 ISO-8859-1 characters have 129 bytes, and 258 bytes in the UTF-8 of the JSON.
    latin = ("é" * 129).encode(Encoding::ISO_8859_1)
    expect { queue.enqueue(latin, {}) }.to raise_error(W::NameSizeLimitError) { |error|
      expect(error.actual_bytes).to eq(258)
    }
    # 256 UTF-8 bytes stored as 508 UTF-16LE bytes pass.
    wide = at_the_limit.encode(Encoding::UTF_16LE)
    expect(wide.bytesize).to eq(508)
    expect { W::NameSizeLimitError.check("task type", wide) }.not_to raise_error
  end

  it "keeps a frozen copy of the checked default queue and worker queues" do
    name = +"mail"
    limited = W::Queue.new(executor, default_queue: name)
    name << ("x" * 300)
    expect(limited.default_queue).to eq("mail")
    queues = [+"mail"]
    worker = W::Worker.new(offline_pool, queues: queues, polling_only: true, worker_name: "names")
    queues.first << ("x" * 300)
    expect(worker.queues).to eq(["mail"])
  end

  it "leaves the task type of a child to PostgreSQL, so a replay can return a stored child" do
    parent = Struct.new(:queue, :trace_context).new("parents", nil)
    expect { queue.check_child_request(parent, past_the_limit, {}, {}) }.not_to raise_error
    expect_refused("queue name") { queue.check_child_request(parent, "child", {}, {queue: past_the_limit}) }
  end

  it "refuses a worker with a secondary queue name of 257 bytes before it starts" do
    expect_refused("queue name") do
      W::Worker.new(offline_pool, queues: ["mail", past_the_limit], polling_only: true, worker_name: "names")
    end
    worker = W::Worker.new(offline_pool, queues: ["mail", at_the_limit], polling_only: true, worker_name: "names")
    expect(worker.queues).to eq(["mail", at_the_limit])
  end
end
