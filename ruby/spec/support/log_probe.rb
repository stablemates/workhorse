# frozen_string_literal: true

# The Ruby probe of the log format gate (ADR 0131 section 8, scripts/log-format-gate.ts).
#
# The probe runs the gate scenario with no logger, so the worker writes its records to standard
# output. The probe itself writes nothing to standard output.
#
#   WORKHORSE_LOG_PROBE_DATABASE_URL=<test database> bundle exec ruby spec/support/log_probe.rb

require "connection_pool"
require "pg"
require "stablemates/workhorse"

W = Stablemates::Workhorse
QUEUE = "log-probe"
WORKER_NAME = "log-probe-worker"
FINAL_STATES = %w[succeeded failed canceled].freeze
SETTLE_TIMEOUT = 30

database_url = ENV.fetch("WORKHORSE_LOG_PROBE_DATABASE_URL", "")
raise "WORKHORSE_LOG_PROBE_DATABASE_URL is required" if database_url.empty?

# The worker reports this size as workhorse.worker.pool_max_size.
pool = ConnectionPool.new(size: 4, timeout: 5) { PG.connect(database_url) }
begin
  queue = W::Queue.new(pool, default_queue: QUEUE)
  succeed = queue.enqueue("log-probe.succeed", {}, queue: QUEUE)
  fail = queue.enqueue("log-probe.fail", {}, queue: QUEUE, max_attempts: 1)

  # The gate turns off only the notification listener, so the worker runs polling-only.
  worker = W::Worker.new(pool, queues: [QUEUE], concurrency: 1, polling_only: true, worker_name: WORKER_NAME)
    .handle("log-probe.succeed") { |_payload, _context| {} }
    .handle("log-probe.fail") { |_payload, _context| raise "log probe failure" }

  # An Admin without a logger writes no record, so these reads write nothing to standard output.
  admin = W::Admin.new(pool)
  running = Thread.new { worker.run }
  begin
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + SETTLE_TIMEOUT
    loop do
      tasks = [admin.get_task(succeed.task_id), admin.get_task(fail.task_id)]
      break if tasks.all? { |task| !task.nil? && FINAL_STATES.include?(task.state.to_s) }
      raise "the probe tasks did not reach a final state" if Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline

      sleep 0.05
    end
  ensure
    worker.stop
    running.join
  end
ensure
  pool.shutdown(&:close)
end
