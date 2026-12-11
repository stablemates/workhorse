# frozen_string_literal: true

require "securerandom"
require "time"
require "stablemates/workhorse"
require_relative "support/scratch_database"

W = Stablemates::Workhorse

# A worker without a logger writes its records to standard output (ADR 0131). The examples write
# them to the null device, so the output of RSpec stays readable. An example that checks the
# records replaces the writer of the process with its own.
W::StdoutLog.replace_writer(W::StdoutLog::Writer.new(File.open(File::NULL, "w")))

# Answers each statement from a block, after reporting a compatible schema. Each queue reads as
# fast-tier, so the worker sends its fast claim. A block makes a queue full-tier when it rejects that claim.
class FakeExecutor < W::Executor
  COMPATIBLE = [
    {"kind" => "schema", "version" => W::SqlCatalogue::MAXIMUM_SCHEMA_VERSION.to_s},
    {"kind" => "protocol", "version" => W::SqlCatalogue::CLIENT_PROTOCOL_VERSION.to_s}
  ].freeze
  FAST_TIER = [{"tier" => "fast"}].freeze

  attr_reader :statements

  def initialize(&answer)
    super(nil)
    @answer = answer
    @statements = []
  end

  def rows(sql, params = [])
    params = params.call if params.respond_to?(:call)
    return COMPATIBLE if sql == W::SqlCatalogue::COMPATIBILITY_STATE
    return [] if sql == W::SqlCatalogue::GET_CONTRACT_DEFINITION_V1
    return FAST_TIER if sql == W::SqlCatalogue::QUEUE_TIER

    @statements << [sql, params]
    @answer ? @answer.call(sql, params) : []
  end
end

# An executor that records every statement, also the compatibility query and a contract read, and
# answers each with no rows. An example uses it to assert that no statement ran.
class RecordingExecutor < W::Executor
  attr_reader :statements

  def initialize
    super(nil)
    @statements = []
  end

  def rows(sql, _params = [])
    @statements << sql
    []
  end
end

require_relative "support/fake_connections"
require_relative "support/stdout_records"

# An example that runs against the process's scratch database. The examples run one at a time, and
# each example starts after a reset of the database to its install state (SM-1732). Each example
# also uses its own queue.
RSpec.shared_context "with a scratch database" do
  before do
    reason = ScratchDatabase.skip_reason
    skip(reason) if reason
    @connection = ScratchDatabase.connect
    ScratchDatabase.reset(@connection)
    @queue_name = "rb-#{SecureRandom.hex(6)}"
  end

  after { @connection&.close }

  def queue(executor = @connection) = W::Queue.new(executor, default_queue: @queue_name)

  # The task row as a Hash of column name to text, read on a connection outside the caller's.
  def task_row(task_id, connection = @connection)
    connection.exec_params("SELECT * FROM workhorse.task WHERE id = $1", [task_id]).first
  end

  def task_count(connection = @connection)
    Integer(connection.exec_params("SELECT count(*) FROM workhorse.task WHERE queue_name = $1",
      [@queue_name]).getvalue(0, 0), 10)
  end
end

RSpec.configure do |config|
  config.disable_monkey_patching!
  config.include StdoutRecords
  config.order = :random
  Kernel.srand config.seed
  config.expect_with(:rspec) { |expectations| expectations.max_formatted_output_length = nil }
  config.after { FakeHeartbeatConnection.close_all }
  config.after(:suite) { ScratchDatabase.drop }
end
