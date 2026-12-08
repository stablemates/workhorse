# frozen_string_literal: true

require "logger"
require "stringio"
require "spec_helper"

# SM-2103: an accepted renewal is late when the local lease window before it had less than one
# heartbeat interval left when the answer arrived. Each worker of the round writes one warning, and
# each late renewal counts once in workhorse.worker.heartbeat.late_renewal.
RSpec.describe "Worker heartbeat late renewal" do
  heartbeat_class = W::Worker.const_get(:Heartbeat)

  def monotonic = Process.clock_gettime(Process::CLOCK_MONOTONIC)

  def claimed(number)
    W::ClaimedTask.new(
      id: format("00000000-0000-4000-8000-%012d", number), queue: "default", type: "t", priority: 0, payload: {},
      contract_version: nil, result_max_bytes: nil, redact_error_details: false, trace_context: nil,
      attempt: 1, max_attempts: 3, retry_policy: nil, deadline_at: nil, execution_timeout_ms: nil,
      attempt_timeout_at: nil, fence_token: 7, lease_expires_at: nil
    )
  end

  # A member whose lease window ends at +ends_at+ until its first renewal, and 60 s after it.
  def member(task, interval, events, logger, ends_at:)
    renewed = Concurrent::AtomicBoolean.new
    W::Worker::Heartbeat::Member.new(
      worker_id: "late-worker", task: task, lease_ms: 30_000, interval: interval, logger: logger,
      renew: lambda do |sent_at|
        renewed.make_true
        events << [:renew, task.id, sent_at]
      end,
      settle: ->(status) { events << [:settle, task.id, status] },
      fail: ->(error) { events << [:fail, task.id, error] },
      lease_ends_at: -> { renewed.true? ? monotonic + 60 : ends_at }
    )
  end

  # Runs the rounds of a dedicated heartbeat on a thread, and answers every lease accepted.
  def drive(heartbeat, calls)
    heartbeat.instance_variable_set(:@previous, monotonic)
    statement = lambda do |_sql, params, _timeout|
      batches = JSON.parse(params[0]).map { |batch| batch["leases"] }
      calls << monotonic
      batches.each_with_index.flat_map do |leases, index|
        leases.map { |lease| {"batch" => (index + 1).to_s, "task_id" => lease["taskId"], "status" => "accepted"} }
      end
    end
    @driver = Thread.new do
      loop do
        break if heartbeat.send(:rounds, &statement)
      rescue PG::Error
        nil
      end
    end
  end

  def wait_until(timeout = 5)
    deadline = monotonic + timeout
    sleep 0.005 until yield || monotonic > deadline
    raise "condition not met within #{timeout} seconds" unless yield
  end

  def late_records = log.string.lines.grep(/workhorse\.worker\.heartbeat_late/)

  def late_counts = measurements.select { |entry| entry.first == "workhorse.worker.heartbeat.late_renewal" }

  let(:heartbeat) { heartbeat_class.new(nil).tap { |made| made.instance_variable_set(:@thread, Thread.current) } }
  let(:calls) { Concurrent::Array.new }
  let(:events) { Concurrent::Array.new }
  let(:log) { StringIO.new }
  let(:logger) { Logger.new(log) }
  let(:measurements) { Concurrent::Array.new }

  before do
    recorded = measurements
    allow(W::Telemetry).to receive(:add) { |name, amount, *| recorded << [name, amount] }
  end

  after do
    @unregister&.each(&:call)
    expect(@driver.join(2)).not_to be_nil if @driver
  end

  # The first round leaves 0.4 s after the start, and the window of each lease ends 0.6 s after
  # it. About 0.2 s remain, less than the 0.4 s interval. The second round is on time.
  it "warns once for a round with late renewals and counts each renewal" do
    ends_at = monotonic + 0.6
    @unregister = [claimed(1), claimed(2)].map do |task|
      heartbeat.register(member(task, 0.4, events, logger, ends_at: ends_at))
    end
    drive(heartbeat, calls)
    wait_until { calls.size >= 2 && events.count { |event| event[0] == :renew } >= 4 }

    expect(late_records.size).to eq(1)
    record = late_records.first
    expect(record).to start_with("W,")
    attributes = JSON.parse(record[/\{.*\}/])
    expect(attributes).to include(
      "workhorse.worker.id" => "late-worker", "workhorse.task.count" => 2, "workhorse.heartbeat.interval_ms" => 400
    )
    expect(attributes["workhorse.heartbeat.margin_ms"]).to be_between(0, 399)
    expect(late_counts).to eq([["workhorse.worker.heartbeat.late_renewal", 2]])
  end

  # A warning goes out only after the round applied every accepted renewal, so a slow logger
  # cannot use up a lease window that PostgreSQL has already renewed.
  it "applies the accepted renewals before it writes the warning" do
    ordered = Concurrent::Array.new
    sink = Object.new
    sink.define_singleton_method(:write) do |text|
      ordered << :warn if text.include?("workhorse.worker.heartbeat_late")
      text.bytesize
    end
    sink.define_singleton_method(:close) { nil }
    slow_logger = Logger.new(sink)
    ends_at = monotonic + 0.6
    recorder = Concurrent::Array.new
    @unregister = [claimed(1), claimed(2)].map do |task|
      heartbeat.register(member(task, 0.4, recorder, slow_logger, ends_at: ends_at))
    end
    recorder.define_singleton_method(:<<) do |event|
      ordered << event[0] if event[0] == :renew
      super(event)
    end
    drive(heartbeat, calls)
    wait_until { ordered.include?(:warn) }

    expect(ordered.take(3)).to eq([:renew, :renew, :warn])
  end

  it "writes nothing for a renewal with more than one interval left" do
    @unregister = [heartbeat.register(member(claimed(1), 0.1, events, logger, ends_at: monotonic + 60))]
    drive(heartbeat, calls)
    wait_until { events.count { |event| event[0] == :renew } >= 3 }

    expect(late_records).to eq([])
    expect(late_counts).to eq([])
  end
end
