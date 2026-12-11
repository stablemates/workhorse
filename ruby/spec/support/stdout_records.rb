# frozen_string_literal: true

# Helpers for the standard output records of ADR 0131.

# An output for StdoutLog::Writer that records each +syswrite+ call. +fail_with+ gives the error
# that a call raises, by the number of the call from 1, or nil. +limit+ is the most bytes that one
# call accepts. +after_write+ gets the accepted bytes after each write that does not fail.
# +operations+ holds :flush, :syswrite, and :wait_writable in the order of the calls.
class RecordingOutput
  attr_reader :writes, :flushes, :calls, :operations

  def initialize(limit: nil, after_write: nil, &fail_with)
    @fail_with = fail_with || ->(_call) {}
    @limit = limit
    @after_write = after_write
    @writes = []
    @operations = []
    @flushes = 0
    @calls = 0
  end

  def syswrite(bytes)
    @calls += 1
    @operations << :syswrite
    error = @fail_with.call(@calls)
    raise error if error

    accepted = @limit ? bytes.byteslice(0, @limit) : bytes
    @writes << accepted.dup
    @after_write&.call(accepted)
    accepted.bytesize
  end

  def flush
    @operations << :flush
    @flushes += 1
  end

  def wait_writable
    @operations << :wait_writable
    self
  end

  def text = @writes.join

  def records = text.each_line.map { |line| JSON.parse(line) }

  def events = records.map { |record| record["eventName"] }
end

# A point where each thread waits one time, at most +timeout+ seconds, until +parties+ threads came.
class Rendezvous
  def initialize(parties, timeout:)
    @parties = parties
    @timeout = timeout
    @lock = Mutex.new
    @condition = ConditionVariable.new
    @arrived = []
  end

  def meet
    @lock.synchronize do
      next if @arrived.include?(Thread.current)

      @arrived << Thread.current
      @condition.broadcast
      deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + @timeout
      while @arrived.size < @parties
        left = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
        break unless left.positive?

        @condition.wait(@lock, left)
      end
    end
  end
end

# A pool that answers as PostgreSQL would for a short run of one worker: each claim hands out the
# pending tasks once, a completion and a failure are accepted, and the heartbeat rounds run on a
# FakeHeartbeatConnection. +size+ is 3, the smallest size a worker accepts.
class OneRunPool < FakeExecutor
  attr_reader :completed, :failed

  def self.task_row(type, id: SecureRandom.uuid)
    {"task_id" => id, "task_type" => type, "priority" => "0", "payload" => "{}", "contract_version" => nil,
     "result_max_bytes" => "1048576", "attempt" => "1", "max_attempts" => "1", "fence_token" => "1",
     "lease_expires_at" => "2099-01-01 00:00:00+00"}
  end

  def initialize(*rows)
    @pending = rows
    @completed = Concurrent::Array.new
    @failed = Concurrent::Array.new
    super() { |sql, params| answer(sql, params) }
  end

  def size = 3

  def with(&) = FakeHeartbeatConnection.lend(&)

  private

  def answer(sql, params)
    case sql
    when W::SqlCatalogue::COMPLETE_MANY_AND_CLAIM_V2 then raise W::FastTierUnsupportedError.new(params[4], "claim", nil)
    when W::SqlCatalogue::CLAIM_MANY_V2 then @pending.shift(params[2].to_i)
    when W::SqlCatalogue::COMPLETE_V1
      @completed << params[0]
      [{"accepted" => "t"}]
    when W::SqlCatalogue::FAIL_V2
      @failed << params[0]
      [{"state" => "failed"}]
    else []
    end
  end
end

module StdoutRecords
  # Makes WORKHORSE_LOG_LEVEL read +value+ in Worker.new, without a change of the process
  # environment. nil reads as a variable that is not set.
  def stub_log_level(value)
    allow(ENV).to receive(:[]).and_call_original
    allow(ENV).to receive(:[]).with("WORKHORSE_LOG_LEVEL").and_return(value)
  end

  # Gives the process a writer on a RecordingOutput for the block, with the WORKHORSE_LOG_LEVEL
  # +level+, and yields the output. +reports+ collects the reports to standard error.
  def capture_stdout_records(level: "debug", reports: [], output: RecordingOutput.new)
    stub_log_level(level)
    previous = W::StdoutLog.replace_writer(W::StdoutLog::Writer.new(output, report: ->(message) { reports << message }))
    yield output
  ensure
    W::StdoutLog.replace_writer(previous) if previous
  end

  # A log route to the stdout sink of a writer on +output+, at +threshold+.
  def stdout_route(output, threshold: 5, reports: [])
    writer = W::StdoutLog::Writer.new(output, report: ->(message) { reports << message })
    sink = W::StdoutLog::Sink.new(threshold, W::StdoutLog.resource("unknown_service:ruby"), writer: -> { writer })
    W::Telemetry::LogRoute.new(sink, nil)
  end
end
