# frozen_string_literal: true

require "connection_pool"
require "opentelemetry"
require "opentelemetry-metrics-api"

# Records every span and measurement the worker emits. Examples share the global providers, so
# each example reads only what names its own queue or task type.
module RecordedTelemetry
  Span = Struct.new(:name, :kind, :attributes, :parent, :status, :finished, :exceptions)

  class Tracer < OpenTelemetry::Trace::Tracer
    def start_span(name, with_parent: nil, attributes: nil, kind: nil, **)
      parent = OpenTelemetry::Trace.current_span(with_parent).context
      # A root span needs a real trace ID; a nil one reads as valid and breaks trace injection.
      trace_id = parent.valid? ? parent.trace_id : OpenTelemetry::Trace.generate_trace_id
      context = OpenTelemetry::Trace::SpanContext.new(trace_id: trace_id)
      RecordedSpan.new(Span.new(name, kind, (attributes || {}).dup, parent, nil, false, []), context)
    end
  end

  class RecordedSpan < OpenTelemetry::Trace::Span
    attr_reader :record

    def initialize(record, context)
      super(span_context: context)
      @record = record
      RecordedTelemetry.spans << record
    end

    def recording? = true

    def set_attribute(key, value)
      @record.attributes[key] = value
      self
    end

    def add_event(name, attributes: nil, **)
      @record.exceptions << attributes&.fetch("exception.type", nil) if name == "exception"
      self
    end

    def status=(status)
      @record.status = status
    end

    def finish(**)
      @record.finished = true
      self
    end
  end

  class TracerProvider < OpenTelemetry::Trace::TracerProvider
    def tracer(...) = Tracer.new
  end

  class Instrument
    def initialize(name) = @name = name

    def add(amount, attributes: {}) = RecordedTelemetry.measurements << [@name, amount, attributes]

    alias_method :record, :add
  end

  class Meter < OpenTelemetry::Metrics::Meter
    def create_counter(name, **) = Instrument.new(name)

    def create_histogram(name, **) = Instrument.new(name)
  end

  class MeterProvider < OpenTelemetry::Metrics::MeterProvider
    def meter(...) = Meter.new
  end

  def self.spans = @spans ||= Concurrent::Array.new

  def self.measurements = @measurements ||= Concurrent::Array.new
end

OpenTelemetry.tracer_provider = RecordedTelemetry::TracerProvider.new
begin
  # opentelemetry-metrics-api 0.9 defines the public accessor only behind this require; 0.8 has no
  # such file and defines the accessor itself.
  require "opentelemetry/metrics/global"
rescue LoadError
  nil
end
OpenTelemetry.meter_provider = RecordedTelemetry::MeterProvider.new

RSpec.describe "Worker runtime against PostgreSQL" do
  include_context "with a scratch database"

  before { @pool = ConnectionPool.new(size: 6, timeout: 5) { ScratchDatabase.connect } }

  after { @pool&.shutdown(&:close) }

  define_method(:audit) { W::AdminAudit.new("operator", "investigating", SecureRandom.uuid) }

  def worker(queues: [@queue_name], **options)
    W::Worker.new(@pool, queues: queues, polling_only: true, poll_interval: 0.01, disable_registry: true, **options)
  end

  def state(task_id)
    @connection.exec_params("SELECT COALESCE(outcome.state, runtime.state) AS state FROM workhorse.task task
      LEFT JOIN workhorse.task_runtime runtime ON runtime.task_id = task.id
      LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = task.id WHERE task.id = $1", [task_id])
      .getvalue(0, 0)
  end

  def wait_until(timeout = 10)
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + timeout
    until yield
      raise "condition not met within #{timeout} seconds" if Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline

      sleep 0.02
    end
  end

  # Whether a heartbeat statement waits on the lock of the backend blocker_pid (waits true), or no
  # statement waits on it (waits false). An answer after the monotonic time deadline does not count.
  def heartbeats_reach(observer, blocker_pid, waits, deadline)
    loop do
      waiting = observer.exec_params(
        "SELECT count(*) FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid)) " \
        "AND query LIKE '%heartbeat_many%'", [blocker_pid]
      ).getvalue(0, 0).to_i
      return false if Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
      return true if waiting.positive? == waits

      sleep 0.01
    end
  end

  # Runs +subject+ on a thread, yields, and then stops it and waits for the run to return.
  def running(subject)
    thread = Thread.new { subject.run }
    yield
  ensure
    subject.stop
    thread&.join(10)
  end

  it "wakes an idle worker on a notification well before its fallback poll" do
    subject = worker(polling_only: false, poll_interval: 60).handle("woken") { {} }
    claims = {completed: 0, in_flight: 0}
    lock = Mutex.new
    allow(subject.instance_variable_get(:@executor)).to receive(:rows).and_wrap_original do |original, sql, *arguments|
      next original.call(sql, *arguments) unless sql == W::SqlCatalogue::CLAIM_MANY_V2

      lock.synchronize { claims[:in_flight] += 1 }
      begin
        original.call(sql, *arguments)
      ensure
        lock.synchronize { claims.merge!(in_flight: claims[:in_flight] - 1, completed: claims[:completed] + 1) }
      end
    end
    listening = "SELECT count(*) FROM pg_stat_activity
      WHERE datname = current_database() AND state = 'idle' AND query = 'LISTEN workhorse_tasks'"
    running(subject) do
      # PostgreSQL holds the LISTEN, and the claims it woke have come back empty.
      wait_until { @connection.exec(listening).getvalue(0, 0) == "1" }
      wait_until { lock.synchronize { claims[:completed].positive? && claims[:in_flight].zero? } }
      sleep 0.1
      enqueued_at = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      task_id = queue.enqueue("woken", {}).task_id
      # Without the notification, the next claim waits for a fallback poll of several seconds.
      wait_until(1) { state(task_id) == "succeeded" }
      expect(Process.clock_gettime(Process::CLOCK_MONOTONIC) - enqueued_at).to be < 1
    end
  end

  it "runs what an earlier queue claimed when a later queue's claim fails" do
    task_id = queue.enqueue("partial", {}).task_id
    failing = "#{@queue_name}-failing"
    subject = worker(queues: [@queue_name, failing], concurrency: 2).handle("partial") { {} }
    allow(subject).to receive(:claim).and_wrap_original do |original, name, *limits|
      raise "later queue claim failed" if name == failing

      original.call(name, *limits)
    end

    expect { subject.run_once }.to raise_error(RuntimeError, "later queue claim failed")
    expect(state(task_id)).to eq("succeeded")
  end

  it "claims only for executor threads that are ready, so a claimed task is never rejected or queued" do
    task_ids = Array.new(6) { queue.enqueue("slow-return", {}).task_id }
    subject = worker(concurrency: 2).handle("slow-return") { {} }
    posted = Concurrent::Array.new
    allow(subject).to receive(:handler_executor).and_wrap_original do |original|
      executor = original.call
      # Widens the gap between a task leaving the active set and its thread becoming ready again.
      executor.define_singleton_method(:ready_worker) do |*arguments|
        sleep 0.05
        super(*arguments)
      end
      executor.define_singleton_method(:post) do |*arguments, &task|
        posted << queue_length
        super(*arguments, &task)
      end
      executor
    end
    thread = Thread.new { subject.run }
    # A rejected post ends the run, so the wait also ends when the thread does.
    wait_until { !thread.alive? || task_ids.all? { |task_id| state(task_id) == "succeeded" } }
    subject.stop

    expect(thread.join(10)&.value).to be_nil
    expect(posted.size).to eq(6)
    expect(posted.uniq).to eq([0])
  ensure
    subject&.stop
    thread&.join(10)
  end

  it "renews a short lease while a same-pool worker's longer heartbeat interval is pending" do
    short_queue = "#{@queue_name}-short"
    long_id = queue.enqueue("long", {}).task_id
    short_id = queue.enqueue("short", {}, queue: short_queue).task_id
    release = Concurrent::Event.new
    long = worker(lease: 3, heartbeat: 1).handle("long") { release.wait(10) && {} }
    running(long) do
      wait_until { state(long_id) == "active" }
      sleep 0.1
      # The short lease expires well before the long worker's next round would fall due. 0.1 s is the
      # smallest supported interval, and 2 * 0.1 s plus a 0.075 s round bound is less than the lease.
      reason = :none
      short = worker(queues: [short_queue], lease: 0.5, heartbeat: 0.1).handle("short") do |_payload, context|
        context.cancellation.wait(0.9)
        reason = context.cancellation.reason
        {}
      end
      expect(short.run_once).to be(true)
      expect(reason).to be_nil
      expect(state(short_id)).to eq("succeeded")
    ensure
      release.set
    end
    expect(state(long_id)).to eq("succeeded")
  end

  # SM-1442: closing a connection does not stop its statement, so each round that timed out used to
  # leave one more backend waiting on the same lock. PostgreSQL now ends the round's transaction by
  # the round's deadline. A row lock now makes the round busy at once (SM-1443), so the blocker holds
  # a table lock on the fast tier. heartbeat_many_v2 locks that table first, so the statement waits.
  it "ends a heartbeat statement that waits on a lock on the server, by its round's deadline" do
    interval = 0.2
    task_id = queue.enqueue("bounded", {}).task_id
    release = Concurrent::Event.new
    started = Concurrent::Event.new
    subject = worker(lease: 30, heartbeat: interval).handle("bounded") do
      started.set
      release.wait(30)
      {}
    end
    samples = []
    blocker = ScratchDatabase.connect
    observer = ScratchDatabase.connect
    running(subject) do
      expect(started.wait(10)).to be(true)
      blocker.exec("BEGIN")
      blocker.exec("LOCK TABLE workhorse.fast_task_runtime IN EXCLUSIVE MODE")
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 8 * interval
      while Process.clock_gettime(Process::CLOCK_MONOTONIC) < deadline
        samples << observer.exec(<<~SQL).column_values(0).map { |age| Float(age) }
          SELECT extract(epoch FROM clock_timestamp() - query_start) * 1000
            FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
             AND query LIKE '%workhorse.heartbeat_many_v2%'
        SQL
        sleep 0.02
      end
      blocker.exec("COMMIT")
      release.set
      wait_until { state(task_id) == "succeeded" }
    ensure
      release.set
    end
    expect(samples.any?(&:any?)).to be(true)
    expect(samples.map(&:size).max).to be <= 1
    # A statement ends by its round's deadline. The slack allows for a slow host, and stays far below
    # the 1.6 s that the lock was held.
    expect(samples.flatten.max).to be < 5 * interval * 1000
  ensure
    blocker&.close
    observer&.close
  end

  # SM-1444: a round falls due one interval after the previous round started, also after a failed
  # round replaces the connection. So one timed-out round does not move the next round toward the end
  # of the lease. The lease is 2.3 intervals, shorter than the default of 3. The table lock on the
  # fast tier makes the first round wait, and the server ends it at about 1.4 intervals. The fixed
  # schedule sends the next round at 2 intervals, inside the lease. A schedule that starts again
  # after the failed round sends it at about 2.4 intervals, after the lease.
  #
  # The lease starts when the claim leaves, so the claim, the start of the handler, and the second
  # round must end in 0.3 intervals. The delays of a loaded host are absolute, so the interval is
  # 4 s, which gives them 1.2 s. A trace of the TypeScript test ran at a 1-minute load of 46 on 32
  # cores. The delay from the claim to the handler was up to 654 ms, and the second round took up to
  # 221 ms (SM-1479).
  it "keeps a renewal margin after one timed-out heartbeat round" do
    interval = 4.0
    task_id = queue.enqueue("margin", {}).task_id
    release = Concurrent::Event.new
    started = Concurrent::Event.new
    cancelled = nil
    lapsed = []
    subject = worker(lease: 9.2, heartbeat: interval).handle("margin") do |_payload, context|
      started.set
      release.wait(30)
      cancelled = context.cancellation.cancelled?
      {}
    end
    blocker = ScratchDatabase.connect
    observer = ScratchDatabase.connect
    running(subject) do
      expect(started.wait(10)).to be(true)
      handler_started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      blocker.exec("BEGIN")
      blocker.exec("LOCK TABLE workhorse.fast_task_runtime IN EXCLUSIVE MODE")
      # The first round falls due one interval after the lease registered, just before the handler
      # started. A lock that comes later than half an interval can miss that round.
      held = Process.clock_gettime(Process::CLOCK_MONOTONIC) - handler_started
      expect(held).to(be <= interval / 2, "precondition not met: the table lock came #{held} s after the handler started")
      # Hold the lock until the first round waits on it and then stops. While the lock is held, the
      # statement stops only when its round times out. Then release the lock before the second round.
      expect(heartbeats_reach(observer, blocker.backend_pid, true, handler_started + 1.5 * interval)).to(
        be(true), "precondition not met: the first round did not wait on the table lock"
      )
      expect(heartbeats_reach(observer, blocker.backend_pid, false, handler_started + 1.9 * interval)).to(
        be(true), "precondition not met: the first round did not time out"
      )
      blocker.exec("COMMIT")
      released = Process.clock_gettime(Process::CLOCK_MONOTONIC) - handler_started
      expect(released).to(be <= 1.9 * interval, "precondition not met: the table lock ended #{released} s after the handler started")
      # Run past the end of the lease from the claim, so only a renewal keeps the task. The stored
      # lease must not lapse before that renewal.
      until Process.clock_gettime(Process::CLOCK_MONOTONIC) >= handler_started + 2.6 * interval
        lapsed << blocker.exec_params(
          "SELECT expires_at <= clock_timestamp() FROM workhorse.task_runtime WHERE task_id = $1", [task_id]
        ).getvalue(0, 0)
        sleep 0.02
      end
      release.set
      wait_until { state(task_id) != "active" }
    ensure
      release.set
    end
    expect(lapsed).not_to be_empty
    expect(lapsed.uniq).to eq(["f"])
    expect(cancelled).to be(false)
    expect(state(task_id)).to eq("succeeded")
  ensure
    blocker&.close
    observer&.close
  end

  # SM-1443: a heartbeat that meets a row lock that another transaction holds does not wait for it.
  # It reports the lease busy, renews nothing, and the next round renews the lease after the commit.
  it "reports a lease busy at once while another transaction holds its row, and renews it after the commit" do
    task_id = queue.enqueue("busy", {}).task_id
    release = Concurrent::Event.new
    started = Concurrent::Event.new
    subject = worker(lease: 30, heartbeat: 0.2).handle("busy") do
      started.set
      release.wait(30)
      {}
    end
    results = Concurrent::Array.new
    # Records the statuses and the duration of each round on the dedicated heartbeat connection.
    subject.instance_variable_get(:@heartbeat).define_singleton_method(:bounded_rows) do |*arguments|
      sent = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      rows = super(*arguments)
      if arguments[1] == W::SqlCatalogue::HEARTBEAT_POOL_V1
        results << [rows.map { |row| row["status"] }, Process.clock_gettime(Process::CLOCK_MONOTONIC) - sent]
      end
      rows
    end
    blocker = ScratchDatabase.connect
    expiry = lambda do
      Float(@connection.exec_params("SELECT extract(epoch FROM expires_at)::float8 FROM workhorse.task_runtime " \
        "WHERE task_id = $1", [task_id]).getvalue(0, 0))
    end
    running(subject) do
      expect(started.wait(10)).to be(true)
      wait_until { results.any? { |statuses, _| statuses == ["accepted"] } }
      blocker.exec("BEGIN")
      blocker.exec_params("SELECT FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [task_id])
      held = expiry.call
      seen = results.size
      wait_until { results.drop(seen).any? { |statuses, _| statuses == ["busy"] } }
      busy = results.drop(seen).select { |statuses, _| statuses == ["busy"] }
      sleep 0.3
      expect(expiry.call).to eq(held)
      blocker.exec("COMMIT")
      seen = results.size
      wait_until { results.drop(seen).any? { |statuses, _| statuses == ["accepted"] } }
      wait_until { expiry.call > held }
      # A heartbeat that waited on the row would take the whole time that the row was held.
      expect(busy.map(&:last).max).to be < 0.1
      release.set
      wait_until { state(task_id) == "succeeded" }
    ensure
      release.set
    end
  ensure
    blocker&.close
  end

  # SM-1443: a busy round renews nothing. If the row stays held, the watchdog ends the attempt with
  # a lost lease at the end of its local window: not at the first busy round, and not later.
  it "lets a lease that stays busy lapse at the end of its local window" do
    lease = 0.8
    interval = 0.2
    task_id = queue.enqueue("held", {}).task_id
    started = Concurrent::Event.new
    cancelled = Concurrent::Event.new
    reason = nil
    cancelled_at = nil
    subject = worker(lease: lease, heartbeat: interval).handle("held") do |_payload, context|
      started.set
      context.cancellation.wait(10)
      cancelled_at = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      reason = context.cancellation.reason
      cancelled.set
      {}
    end
    blocker = ScratchDatabase.connect
    running(subject) do
      expect(started.wait(10)).to be(true)
      sleep 2 * interval
      blocker.exec("BEGIN")
      blocker.exec_params("SELECT FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [task_id])
      held_at = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      expect(cancelled.wait(5)).to be(true)
      blocker.exec("COMMIT")
      expect(reason).to eq(:lease_lost)
      # The last accepted round started at most one interval and one round before the lock.
      expect(cancelled_at - held_at).to be_between(lease - interval - 0.1, lease + 0.2)
    end
  ensure
    blocker&.close
  end

  it "fires due schedules in its namespaces during maintenance" do
    namespace = "rb-#{SecureRandom.hex(6)}"
    # :skip fires only inside the supported delay of at least 60 seconds, so the missed minute needs :latest.
    definition = W::ScheduleDefinition.new(name: "every-minute", schedule: "* * * * *", catchup_policy: :latest,
      task: W::ScheduledTask.new(task_type: "cron", payload: {}, queue: @queue_name))
    queue.sync_schedules(namespace, [definition])
    @connection.exec_params("UPDATE workhorse.schedule_definition SET last_evaluated_at = clock_timestamp() -
      interval '2 minutes' WHERE namespace = $1", [namespace])

    expect(worker(schedule_namespaces: [namespace]).handle("cron") { {"fired" => true} }.run_once).to be(true)
    fired = @connection.exec_params("SELECT count(*) FROM workhorse.schedule_occurrence WHERE namespace = $1",
      [namespace]).getvalue(0, 0)
    expect(Integer(fired, 10)).to be >= 1
  end

  it "registers the worker process and stops claiming while an operator pauses it" do
    admin = W::Admin.new(@connection)
    subject = worker(registry_interval: 0.1, disable_registry: false).handle("echo") { |payload| payload }
    # A pause stops later claims. A claim that starts before the worker reads the pause still runs
    # the tasks it returns (SM-1797). So the example counts the claims that start and are in flight.
    # A claim thread ends with one push of its outcome to the results queue of the dispatch loop.
    started = Concurrent::AtomicFixnum.new
    in_flight = Concurrent::AtomicFixnum.new
    allow(subject).to receive(:start_claim).and_wrap_original do |original, *arguments|
      started.increment
      in_flight.increment
      results = arguments[5]
      settled = Object.new
      settled.define_singleton_method(:<<) do |outcome|
        in_flight.decrement
        results << outcome
      end
      arguments[5] = settled
      original.call(*arguments)
    end
    running(subject) do
      entry = nil
      wait_until { entry = admin.list_workers.find { |candidate| candidate.worker_id == subject.worker_id } }
      expect([entry.pid, entry.queues, entry.concurrency]).to eq([Process.pid, [@queue_name], 1])

      expect(admin.set_worker_paused(subject.worker_id, true, audit: audit)).not_to be_nil
      # The dispatch loop reads the pause before it starts a claim. So after paused?, the claims in
      # flight started before the pause read. The example enqueues only after each of them answers.
      wait_until { subject.paused? }
      wait_until { in_flight.value.zero? }
      claims_before_enqueue = started.value
      task_id = queue.enqueue("echo", {}).task_id
      sleep 0.5
      expect(state(task_id)).to eq("ready")
      expect(started.value).to eq(claims_before_enqueue)

      admin.set_worker_paused(subject.worker_id, false, audit: audit)
      wait_until { state(task_id) == "succeeded" }
    end
    expect(admin.list_workers.map(&:worker_id)).not_to include(subject.worker_id)
  end

  # SM-1868: the periodic registration refresh runs on its own thread, so a refresh that stalls
  # does not delay the stop path.
  it "stops within the shutdown grace and the unwind window while a periodic registration stalls" do
    grace = 0.2
    subject = worker(registry_interval: 0.1, disable_registry: false, shutdown_grace: grace)
    writes = Concurrent::AtomicFixnum.new
    stalled = Concurrent::Event.new
    release = Concurrent::Event.new
    allow(subject.instance_variable_get(:@executor)).to receive(:rows).and_wrap_original do |original, sql, *arguments|
      # The first write is the startup registration. The second write is the first periodic refresh.
      if sql == W::SqlCatalogue::REGISTER_WORKER_V2 && writes.increment == 2
        stalled.set
        release.wait(10)
      end
      original.call(sql, *arguments)
    end
    thread = Thread.new { subject.run }
    expect(stalled.wait(5)).to be(true)
    stopped_at = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    subject.stop
    bound = grace + W::Worker.const_get(:UNWIND_WINDOW) + 0.5
    returned = thread.join(bound)
    elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - stopped_at
    expect(returned).not_to be_nil
    expect(elapsed).to be <= bound
  ensure
    subject&.stop
    release&.set
    thread&.join(10)
    # The registry writes outlive the run, so they must end before the pool closes.
    subject&.instance_variable_get(:@stop_statements)&.each { |statement| statement.join(10) }
  end

  # SM-1868: the deregistration runs after every registration write of the run, so a late
  # registration cannot recreate the registry row of a stopped worker.
  it "deletes the registry row of a stopped run after its last registration write" do
    admin = W::Admin.new(@connection)
    subject = worker(registry_interval: 60, disable_registry: false, shutdown_grace: 0.1)
    held = Concurrent::Event.new
    release = Concurrent::Event.new
    allow(subject.instance_variable_get(:@executor)).to receive(:rows).and_wrap_original do |original, sql, *arguments|
      # The stop registration is the only registration write that reports draining (argument 15).
      if sql == W::SqlCatalogue::REGISTER_WORKER_V2 && arguments.first[14] == "true"
        held.set
        release.wait(10)
      end
      result = original.call(sql, *arguments)
      # The held write commits only after a deregistration that ran first has deleted the row.
      release.set if sql == W::SqlCatalogue::DEREGISTER_WORKER_V2
      result
    end
    thread = Thread.new { subject.run }
    wait_until { admin.list_workers.any? { |entry| entry.worker_id == subject.worker_id } }
    subject.stop
    expect(thread.join(5)).not_to be_nil
    expect(held).to be_set
    release.set
    subject.instance_variable_get(:@stop_statements).each { |statement| expect(statement.join(5)).not_to be_nil }
    expect(admin.list_workers.map(&:worker_id)).not_to include(subject.worker_id)
  ensure
    release&.set
    thread&.join(10)
    subject&.instance_variable_get(:@stop_statements)&.each { |statement| statement.join(10) }
  end

  # SM-1868: a periodic refresh that ends with an error other than a StandardError ends the run, as
  # it did on the dispatch thread. The stop path still deregisters, and the next run starts.
  it "ends the run with the failure of a periodic refresh and still deregisters" do
    admin = W::Admin.new(@connection)
    subject = worker(registry_interval: 0.1, disable_registry: false, shutdown_grace: 0.1)
    writes = Concurrent::AtomicFixnum.new
    allow(subject.instance_variable_get(:@executor)).to receive(:rows).and_wrap_original do |original, sql, *arguments|
      if sql == W::SqlCatalogue::REGISTER_WORKER_V2 && writes.increment == 2
        raise NotImplementedError, "registry driver"
      end

      original.call(sql, *arguments)
    end

    thread = Thread.new do
      subject.run
    rescue NotImplementedError => e
      e
    end
    expect(thread.join(5)).not_to be_nil
    expect(thread.value).to have_attributes(class: NotImplementedError, message: "registry driver")
    subject.instance_variable_get(:@stop_statements).each { |statement| expect(statement.join(5)).not_to be_nil }
    expect(admin.list_workers.map(&:worker_id)).not_to include(subject.worker_id)
    later = Thread.new { subject.run_once }
    expect(later.join(10)).not_to be_nil
    expect(later.value).to be(false)
  ensure
    subject&.stop
    thread&.join(10)
    later&.join(10)
  end

  # SM-1868: a periodic refresh that fails after the last dispatch pass still ends the run with its
  # failure, after the stop path deregisters.
  it "raises the failure of a periodic refresh that ends during the stop" do
    admin = W::Admin.new(@connection)
    subject = worker(registry_interval: 0.1, disable_registry: false, shutdown_grace: 1)
    writes = Concurrent::AtomicFixnum.new
    stalled = Concurrent::AtomicReference.new
    release = Concurrent::Event.new
    allow(subject.instance_variable_get(:@executor)).to receive(:rows).and_wrap_original do |original, sql, *arguments|
      if sql == W::SqlCatalogue::REGISTER_WORKER_V2 && writes.increment == 2
        stalled.set(Thread.current)
        release.wait(10)
        raise NotImplementedError, "registry driver"
      end

      original.call(sql, *arguments)
    end
    thread = Thread.new do
      subject.run
    rescue NotImplementedError => e
      e
    end
    wait_until { stalled.get }
    subject.stop
    # The stop registration replaces the stalled refresh as the newest write only after dispatch ends.
    wait_until { !subject.instance_variable_get(:@registry_write).equal?(stalled.get) }
    release.set
    expect(thread.join(5)).not_to be_nil
    expect(thread.value).to have_attributes(class: NotImplementedError, message: "registry driver")
    expect(admin.list_workers.map(&:worker_id)).not_to include(subject.worker_id)
  ensure
    release&.set
    thread&.join(10)
  end

  it "runs terminal storage maintenance" do
    completed = "SELECT last_completed_at IS NOT NULL FROM workhorse.maintenance_state
                  WHERE routine_name = 'terminal_storage'"
    @connection.exec("UPDATE workhorse.maintenance_state SET last_completed_at = NULL
                       WHERE routine_name = 'terminal_storage'")

    expect(worker.run_once).to be(false)
    expect(@connection.exec(completed).getvalue(0, 0)).to eq("t")
  end

  it "binds the text now to maintenance so PostgreSQL chooses its time" do
    subject = worker
    bound = []
    allow(subject.instance_variable_get(:@executor)).to receive(:rows).and_wrap_original do |original, sql, *arguments|
      bound << arguments.first if sql == W::SqlCatalogue::RUN_MAINTENANCE_V1
      original.call(sql, *arguments)
    end

    subject.run_once
    expect(bound).to eq([["now"]])
  end

  it "keeps due state and retention on the database clock when the worker clock is fast" do
    @connection.exec("INSERT INTO workhorse.schedule_definition(
      namespace, schedule_name, cron_expression, queue_name, task_type, payload, max_attempts
    ) VALUES ('clock-skew', 'daily', '0 0 * * *', 'default', 'clock-skew', '{}'::jsonb, 1)")
    @connection.exec("INSERT INTO workhorse.schedule_occurrence(namespace, schedule_name, occurrence_at)
                       VALUES ('clock-skew', 'daily', clock_timestamp() - interval '13 days')")
    @connection.exec("UPDATE workhorse.retention_policy SET schedule_occurrence_retention_days = 14")
    @connection.exec("UPDATE workhorse.maintenance_policy
                         SET timezone = 'UTC', history_retention_local_time = '00:00'")
    @connection.exec("UPDATE workhorse.maintenance_state
                         SET last_started_at = NULL, last_completed_at = NULL, last_completed_local_date = NULL
                       WHERE routine_name IN ('history_partitions', 'history_retention')")
    subject = worker
    fast = Time.now + (2 * 86_400)
    allow(Time).to receive(:now).and_return(fast)

    subject.run_once
    expect(@connection.exec("SELECT count(*) FROM workhorse.schedule_occurrence
                              WHERE namespace = 'clock-skew'").getvalue(0, 0)).to eq("1")
    routines = @connection.exec("SELECT routine_name, last_started_at > clock_timestamp() AS ahead,
                                        last_started_at IS NOT NULL AS started
                                   FROM workhorse.maintenance_state
                                  WHERE routine_name IN ('history_partitions', 'history_retention')
                                  ORDER BY routine_name").to_a
    expect(routines).to eq([
      {"routine_name" => "history_partitions", "ahead" => "f", "started" => "t"},
      {"routine_name" => "history_retention", "ahead" => "f", "started" => "t"}
    ])
  end

  it "continues the enqueuing trace in the handler span and records the shared metrics" do
    parent = OpenTelemetry::Trace::SpanContext.new
    enqueue_context = OpenTelemetry::Trace.context_with_span(OpenTelemetry::Trace.non_recording_span(parent))
    task_id = OpenTelemetry::Context.with_current(enqueue_context) { queue.enqueue("traced", {}).task_id }
    stored = JSON.parse(task_row(task_id).fetch("trace_context"))
    expect(stored["traceparent"]).to include(parent.hex_trace_id)

    expect(worker.handle("traced") { {} }.run_once).to be(true)

    handler = RecordedTelemetry.spans.find do |span|
      span.name == "workhorse.handler" && span.attributes["workhorse.task.id"] == task_id
    end
    expect(handler.to_h.slice(:kind, :finished)).to eq(kind: :consumer, finished: true)
    expect(handler.parent.hex_trace_id).to eq(parent.hex_trace_id)
    recorded = RecordedTelemetry.measurements
      .select { |(_name, _amount, attributes)| attributes["workhorse.queue.name"] == @queue_name }
      .map(&:first)
    expect(recorded).to include("workhorse.tasks.claimed", "workhorse.claim.duration", "workhorse.tasks.completed",
      "workhorse.handler.duration")
  end

  # SM-1884: the handler lets its lease lapse under an unchanged fence, so fail_v1 and
  # release_owned_v1 answer stale. expire_owned_v1 does not read expires_at, so a due boundary still
  # settles under that fence. The cases are the lapsed-lease cases of the Go test
  # worker_refused_completion_outcome_test.go. The boundaries are an hour away, so the worker's own
  # timers cannot reach them, and only the maintenance tick before the claim runs.
  describe "after a lapsed lease" do
    def enqueue_lapsing
      queue.enqueue("lapsing", {}, max_attempts: 1, deadline: Time.now + 3600, execution_timeout: 3600).task_id
    end

    def lapsing_worker(**)
      worker(lease: 60, heartbeat: 30, maintenance_interval: 3600, **)
    end

    # Runs +sql+ on a connection of its own, outside the worker's connections.
    def control(sql, params)
      connection = ScratchDatabase.connect
      connection.exec_params(sql, params).values
    ensure
      connection&.close
    end

    def lapse(task_id, boundary)
      past = "clock_timestamp() - interval '1 second'"
      change = boundary ? "expires_at = #{past}, #{boundary} = #{past}" : "expires_at = #{past}"
      control("UPDATE workhorse.task_runtime SET #{change} WHERE task_id = $1", [task_id])
    end

    def handler_outcomes(task_id)
      span = RecordedTelemetry.spans.find do |recorded|
        recorded.name == "workhorse.handler" && recorded.attributes["workhorse.task.id"] == task_id
      end
      executions = RecordedTelemetry.measurements.select do |(name, _amount, attributes)|
        name == "workhorse.handler.executions" && attributes["workhorse.queue.name"] == @queue_name
      end
      [span&.attributes&.fetch("workhorse.handler.outcome"),
        executions.map { |(_name, _amount, attributes)| attributes["workhorse.handler.outcome"] }]
    end

    cases = [
      ["deadline_at", "failed", "deadline_exceeded", "deadline_exceeded"],
      ["attempt_timeout_at", "failed", "timeout_exceeded", "timeout"],
      [nil, "active", "stale", "lease_lost"]
    ]

    cases.each do |boundary, settled, span_outcome, metric_outcome|
      it "reports #{metric_outcome} for a stale failure with #{boundary || "no due boundary"}" do
        task_id = enqueue_lapsing
        subject = lapsing_worker.handle("lapsing") do
          lapse(task_id, boundary)
          raise "the handler failed"
        end
        expect(subject.run_once).to be(true)

        expect(state(task_id)).to eq(settled)
        expect(handler_outcomes(task_id)).to eq([span_outcome, [metric_outcome]])
        expect(span_error(task_id)).to eq([true, ["RuntimeError"]])
      end

      it "reports #{metric_outcome} for a stale shutdown release with #{boundary || "no due boundary"}" do
        task_id = enqueue_lapsing
        started = Queue.new
        subject = lapsing_worker(shutdown_grace: 0.1).handle("lapsing") do |_payload, context|
          started << true
          context.cancellation.wait(10)
          lapse(task_id, boundary)
          context.cancellation.check!
        end
        thread = Thread.new { subject.run }
        started.pop
        subject.stop
        begin
          thread.join(10)
        rescue W::ShutdownIncompleteError
          # A loaded host can stall the release past the unwind window. The wait below covers it.
        end
        wait_until { !handler_outcomes(task_id).last.empty? }

        expect(state(task_id)).to eq(settled)
        expect(handler_outcomes(task_id)).to eq([span_outcome, [metric_outcome]])
        expect(span_error(task_id)).to eq([false, []])
      end
    end

    # fail_v1 answers cancel_requested, and acknowledge_cancel_v1 refuses. The worker settles
    # nothing, so the handler outcome is a lost lease, not unknown. A trigger of this test database
    # keeps the acknowledgement from deleting the runtime row.
    it "reports lease_lost when the cancellation acknowledgement after fail_v1 is refused" do
      task_id = enqueue_lapsing
      @connection.exec("CREATE FUNCTION public.keep_runtime() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RETURN NULL; END; $$")
      @connection.exec("CREATE TRIGGER keep_runtime BEFORE DELETE ON workhorse.task_runtime FOR EACH ROW
        WHEN (OLD.task_id = '#{task_id}') EXECUTE FUNCTION public.keep_runtime()")
      subject = lapsing_worker.handle("lapsing") do
        control("SELECT status FROM workhorse.cancel_v1($1, 'test', 'no longer needed')", [task_id])
        raise "the handler failed"
      end
      begin
        expect(subject.run_once).to be(true)
      ensure
        @connection.exec("DROP TRIGGER keep_runtime ON workhorse.task_runtime")
        @connection.exec("DROP FUNCTION public.keep_runtime()")
      end

      expect(handler_outcomes(task_id)).to eq(["stale", ["lease_lost"]])
      expect(span_error(task_id)).to eq([true, ["RuntimeError"]])
    end
  end

  # Whether the handler span of +task_id+ has the error status, and the types of its exception events.
  # As in TypeScript, only a handler error or a failed statement gives the span the error status. A
  # lost lease does not, also when it comes after a handler error.
  def span_error(task_id, name = "workhorse.handler")
    span = RecordedTelemetry.spans.find do |recorded|
      recorded.name == name && recorded.attributes["workhorse.task.id"] == task_id
    end
    [span.status&.code == OpenTelemetry::Trace::Status::ERROR, span.exceptions]
  end

  it "writes the failure record inside the retry span" do
    task_id = queue.enqueue("failure-record", {}).task_id
    spans = []
    logger = Logger.new(StringIO.new)
    logger.formatter = lambda do |_, _, _, message|
      spans << OpenTelemetry::Trace.current_span.record if message.start_with?("workhorse.task.failure_processed:")
      message
    end
    subject = worker(logger: logger).handle("failure-record") { raise "the handler failed" }
    expect(subject.run_once).to be(true)
    expect(spans.map(&:name)).to eq(["workhorse.retry"])
    expect(spans.first.attributes["workhorse.task.id"]).to eq(task_id)
  end

  # TypeScript records the handler error before fail_v1, and then the error of the statement.
  it "records the handler error before the error of a failed failure write" do
    task_id = queue.enqueue("failure-write", {}).task_id
    subject = worker.handle("failure-write") { raise "the handler failed" }
    allow(subject.instance_variable_get(:@executor)).to receive(:fenced_rows).and_wrap_original do |original, sql, *arguments|
      raise PG::ConnectionBad, "the failure write failed" if sql == W::SqlCatalogue::FAIL_V2

      original.call(sql, *arguments)
    end
    begin
      subject.run_once
    rescue PG::ConnectionBad
      nil
    end

    expect(span_error(task_id)).to eq([true, ["RuntimeError", "PG::ConnectionBad"]])
    # The failed write also leaves the retry span, as in TypeScript and Go (SM-2113).
    expect(span_error(task_id, "workhorse.retry")).to eq([true, ["PG::ConnectionBad"]])
  end

  # SM-2117: as the TypeScript withSpan does, an error that leaves the complete span marks it.
  it "marks the complete span of a failed completion write" do
    task_id = queue.enqueue("completion-write", {}).task_id
    subject = worker.handle("completion-write") { nil }
    allow(subject.instance_variable_get(:@executor)).to receive(:fenced_rows).and_wrap_original do |original, sql, *arguments|
      raise PG::ConnectionBad, "the completion write failed" if sql == W::SqlCatalogue::COMPLETE_V1

      original.call(sql, *arguments)
    end
    begin
      subject.run_once
    rescue PG::ConnectionBad
      nil
    end

    expect(span_error(task_id, "workhorse.complete")).to eq([true, ["PG::ConnectionBad"]])
  end

  # An ordinary lost lease: the fence moves while the handler runs, the heartbeat reports it, and the
  # handler returns. As in TypeScript, the span gets stale and no error status.
  it "gives the handler span no error status after a lost lease" do
    task_id = queue.enqueue("lose-lease", {}).task_id
    subject = worker(lease: 10, heartbeat: 0.1).handle("lose-lease") do |_payload, context|
      @connection.exec_params("UPDATE workhorse.task_runtime SET fence_token = fence_token + 1 WHERE task_id = $1",
        [task_id])
      wait_until { context.cancellation.cancelled? }
      nil
    end
    subject.run_once

    span = RecordedTelemetry.spans.find do |recorded|
      recorded.name == "workhorse.handler" && recorded.attributes["workhorse.task.id"] == task_id
    end
    expect(span.attributes["workhorse.handler.outcome"]).to eq("stale")
    expect(span_error(task_id)).to eq([false, []])
  end

  # No handler is registered, release_owned_v1 answers cancel_requested, and PostgreSQL refuses the
  # acknowledgement. The worker settled nothing, so the span gets stale and no error status.
  it "gives the handler span no error status after a refused acknowledgement of a release" do
    task_id = queue.enqueue("unhandled", {}).task_id
    subject = worker.handle("other") { nil }
    executor = subject.instance_variable_get(:@executor)
    # A worker claims only the types of its handlers (SM-2085), so the claim drops its filter to
    # reach the release.
    allow(executor).to receive(:rows).and_wrap_original do |original, sql, params = []|
      next original.call(sql, params) unless sql == W::SqlCatalogue::CLAIM_MANY_V2

      original.call(sql, -> { params.call[0..-2] + [nil] })
    end
    allow(executor).to receive(:fenced_rows).and_wrap_original do |original, sql, *arguments|
      next [{"status" => "cancel_requested"}] if sql == W::SqlCatalogue::RELEASE_OWNED_V1
      next [{"accepted" => "f"}] if sql == W::SqlCatalogue::ACKNOWLEDGE_CANCEL_V1

      original.call(sql, *arguments)
    end
    subject.run_once

    span = RecordedTelemetry.spans.find do |recorded|
      recorded.name == "workhorse.handler" && recorded.attributes["workhorse.task.id"] == task_id
    end
    expect(span.attributes["workhorse.handler.outcome"]).to eq("stale")
    expect(span_error(task_id)).to eq([false, []])
  end

  # A heartbeat delivers the cancellation, and acknowledge_cancel_v1 fails or PostgreSQL refuses it.
  # The worker settled nothing. The handler span gets canceled only after PostgreSQL accepts, so a
  # failed acknowledgement gives unknown, and a refused one gives stale, as in TypeScript.
  {"fails" => "unknown", "refused" => "stale"}.each do |acknowledgement, span_outcome|
    it "gives the handler span #{span_outcome} when the cancellation acknowledgement #{acknowledgement}" do
      task_id = queue.enqueue("cancel-me", {}).task_id
      subject = worker(lease: 10, heartbeat: 0.1).handle("cancel-me") do |_payload, context|
        queue.cancel(task_id, requested_by: "spec")
        wait_until { context.cancellation.cancelled? }
        raise "the handler stopped for the cancellation"
      end
      allow(subject.instance_variable_get(:@executor)).to receive(:fenced_rows).and_wrap_original do |original, sql, *arguments|
        next original.call(sql, *arguments) unless sql == W::SqlCatalogue::ACKNOWLEDGE_CANCEL_V1
        raise PG::ConnectionBad, "the acknowledgement failed" if acknowledgement == "fails"

        [{"accepted" => "f"}]
      end
      begin
        subject.run_once
      rescue PG::ConnectionBad
        nil
      end

      span = RecordedTelemetry.spans.find do |recorded|
        recorded.name == "workhorse.handler" && recorded.attributes["workhorse.task.id"] == task_id
      end
      expect(span.attributes["workhorse.handler.outcome"]).to eq(span_outcome)
      # The handler stopped for the cancellation, so only a failed statement is an error, as in
      # TypeScript.
      expect(span_error(task_id)).to eq((acknowledgement == "fails") ? [true, ["PG::ConnectionBad"]] : [false, []])
    end
  end

  it "parents a handler span only to its task's stored trace context" do
    untraced_id = queue.enqueue("trace-parent", {}).task_id
    producer = OpenTelemetry::Trace::SpanContext.new
    producer_context = OpenTelemetry::Trace.context_with_span(OpenTelemetry::Trace.non_recording_span(producer))
    traced_id = OpenTelemetry::Context.with_current(producer_context) { queue.enqueue("trace-parent", {}).task_id }

    subject = worker.handle("trace-parent") { {} }
    # Carry the posting thread's context to the handler thread, as OpenTelemetry's concurrent-ruby
    # instrumentation does.
    allow(subject).to receive(:handler_executor).and_wrap_original do |original|
      original.call.tap do |executor|
        allow(executor).to receive(:post).and_wrap_original do |post, &task|
          context = OpenTelemetry::Context.current
          post.call { OpenTelemetry::Context.with_current(context, &task) }
        end
      end
    end
    unrelated = OpenTelemetry::Trace.non_recording_span(OpenTelemetry::Trace::SpanContext.new)
    OpenTelemetry::Trace.with_span(unrelated) do
      expect(subject.run_once).to be(true)
      nil while subject.run_once
    end

    handlers = RecordedTelemetry.spans.select { |span| span.name == "workhorse.handler" }
      .to_h { |span| [span.attributes["workhorse.task.id"], span] }
    expect(handlers.fetch(untraced_id).parent).not_to be_valid
    expect(handlers.fetch(traced_id).parent.hex_trace_id).to eq(producer.hex_trace_id)
    expect(handlers.fetch(traced_id).parent.hex_span_id).to eq(producer.hex_span_id)
  end
end
