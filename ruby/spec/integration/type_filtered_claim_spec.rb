# frozen_string_literal: true

require "connection_pool"

# SM-2085: each claim of a worker names the task types that the worker has handlers for. Thus a
# higher-priority task that no handler serves does not hide the lower-priority tasks that the worker
# can run, and the worker does not claim or release it.
RSpec.describe "Worker type filter against PostgreSQL" do
  include_context "with a scratch database"

  before { @pool = ConnectionPool.new(size: 4, timeout: 5) { ScratchDatabase.connect } }

  after { @pool&.shutdown(&:close) }

  handled = "order.ship"
  unhandled = "order.ship-v2"

  # The number of +ids+ that are ready at attempt 1 and have no claimed or released event.
  untouched_sql = <<~SQL
    SELECT (SELECT count(*) FROM workhorse.task_runtime runtime
             WHERE runtime.task_id = ANY($1::uuid[]) AND runtime.state = 'ready' AND runtime.current_attempt = 1)
         + (SELECT count(*) FROM workhorse.fast_task_runtime runtime
             WHERE runtime.task_id = ANY($1::uuid[]) AND runtime.state = 'ready' AND runtime.attempt = 1)
         - (SELECT count(*) FROM workhorse.task_event event
             WHERE event.task_id = ANY($1::uuid[]) AND event.event_type IN ('claimed', 'released')) AS untouched
  SQL

  succeeded_sql = <<~SQL
    SELECT (SELECT count(*) FROM workhorse.task_outcome outcome
             WHERE outcome.task_id = ANY($1::uuid[]) AND outcome.state = 'succeeded')
         + (SELECT count(*) FROM workhorse.fast_task_outcome outcome
             WHERE outcome.task_id = ANY($1::uuid[]) AND outcome.state = 'succeeded') AS succeeded
  SQL

  define_method(:untouched) { |ids| @connection.exec_params(untouched_sql, [W::Values.text_array(ids, "ids")]).getvalue(0, 0).to_i }
  define_method(:succeeded) { |ids| @connection.exec_params(succeeded_sql, [W::Values.text_array(ids, "ids")]).getvalue(0, 0).to_i }

  def worker(**options)
    W::Worker.new(@pool, queues: [@queue_name], polling_only: true, poll_interval: 0.01, disable_registry: true,
      **options)
  end

  def enqueue(type, count, priority)
    Array.new(count) { queue.enqueue(type, {}, priority: priority).task_id }
  end

  %w[full fast].each do |tier|
    it "routes only unpinned tasks and exact handler versions on the #{tier} tier" do
      if tier == "fast"
        @connection.exec_params(W::SqlCatalogue::SET_QUEUE_TIER_V1,
          [@queue_name, "fast", "ruby-type-filter-spec", "exercise the version filter"])
      end
      version = 'v"é'
      request = W::EnqueueRequest.new(task_type: handled, payload: {})
      pinned = request.with(handler_version: version)
      blocked, plain, first, second = queue.enqueue_many([
        request.with(handler_version: "other", priority: 5), request, pinned.with(priority: 2), pinned.with(priority: 1)
      ]).map(&:task_id)
      legacy = worker(concurrency: 1).handle(handled) { nil }
      expect(legacy.run_once).to be(true)
      expect(legacy.run_once).to be(false)
      expect(succeeded([plain])).to eq(1)
      expect(untouched([blocked, first, second])).to eq(3)

      unpinned = queue.enqueue(handled, {}).task_id
      seen = []
      subject = worker(concurrency: 1).handle_versioned(handled, version) do |_payload, context|
        seen << context.task.id
        nil
      end
      3.times { break unless subject.run_once }
      expect(seen).to eq([first, second, unpinned])
      expect(succeeded(seen)).to eq(3)
      expect(untouched([blocked])).to eq(1)

      batch = worker(concurrency: 1).handle_batch_versioned(handled, "other", max_size: 1, linger: 0) do |items|
        items.map { {status: :succeeded, result: nil} }
      end
      expect(batch.run_once).to be(true)
      expect(succeeded([blocked])).to eq(1)
    end

    it "type filter: reaches the handled tasks behind a higher-priority task of another type (#{tier} tier)" do
      if tier == "fast"
        @connection.exec_params(W::SqlCatalogue::SET_QUEUE_TIER_V1,
          [@queue_name, "fast", "ruby-type-filter-spec", "exercise the type filter"])
      end
      blocked = enqueue(unhandled, 3, 5)
      runnable = enqueue(handled, 2, 0)
      seen = []
      subject = worker(concurrency: 1).handle(handled) do |_payload, context|
        seen << context.task.id
        nil
      end

      # A completion can claim the next task into its slot, so one pass can run both tasks.
      expect(subject.run_once).to be(true)
      subject.run_once if seen.size < runnable.size

      expect(seen).to eq(runnable)
      expect(succeeded(runnable)).to eq(2)
      expect(untouched(blocked)).to eq(3)
    end
  end

  it "type filter: adds a handler that a later handle call registers to the next claim" do
    first = enqueue("type.first", 1, 0)
    later = enqueue("type.later", 1, 5)
    subject = worker.handle("type.first") { nil }

    expect(subject.run_once).to be(true)
    expect(untouched(later)).to eq(1)

    subject.handle("type.later") { nil }
    expect(subject.run_once).to be(true)
    expect(succeeded(first + later)).to eq(2)
  end
end
