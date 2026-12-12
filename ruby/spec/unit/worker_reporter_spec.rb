# frozen_string_literal: true

require "logger"
require "spec_helper"

# SM-1696: a reporter callback that raises never stops the worker, and its report is bounded.
# SM-1726: the report is the catalogued workhorse.worker.reporter_failed record.
RSpec.describe "A worker reporter callback that raises" do
  # A pool whose every statement fails, as a short database outage does.
  let(:offline_pool) do
    Class.new do
      def size = 3

      def with = raise(IOError, "registry is offline")
    end.new
  end

  let(:calls) { [] }

  let(:reporter) do
    lambda do |error|
      calls << error
      raise "alert client is offline"
    end
  end

  def worker(**options)
    W::Worker.new(offline_pool, queues: ["default"], polling_only: true, worker_name: "reporter-worker", **options)
  end

  # SM-2105: without a logger, the report is a record on standard output, not a warning on standard
  # error (ADR 0131 section 3.3).
  it "does not stop registration, and reports once in each interval" do
    allow(Kernel).to receive(:warn)
    capture_stdout_records(level: "info") do |output|
      subject = worker(on_registration_error: reporter)

      3.times { subject.send(:refresh_registration, force: true) }

      expect(calls.map(&:class)).to eq([IOError] * 3)
      expect(subject.instance_variable_get(:@registered)).not_to be_true
      reports = output.records.select { |record| record["eventName"] == "workhorse.worker.reporter_failed" }
      expect(reports.map { |record| record.slice("severityText", "body", "attributes") }).to eq([
        {"severityText" => "WARN", "body" => "Workhorse worker registration_error reporter failed",
         "attributes" => {"error.type" => "RuntimeError", "workhorse.worker.id" => subject.worker_id,
                          "workhorse.worker.reporter" => "registration_error"}}
      ])

      # After the interval, the next report states the failures that the worker did not log.
      failures = subject.instance_variable_get(:@reporter_failures)
      reported_at, count = failures[:on_registration_error]
      failures[:on_registration_error] = [reported_at - 60.0, count]
      subject.send(:refresh_registration, force: true)
      expect(output.records.last["body"]).to eq("Workhorse worker registration_error reporter failed after 2 unreported failures")
      expect(output.text).not_to include("alert client is offline")
    end
    expect(Kernel).not_to have_received(:warn)
  end

  it "reports a notification reporter failure through the logger" do
    output = StringIO.new
    subject = worker(on_notification_error: reporter, logger: Logger.new(output))

    2.times do
      subject.send(:call_reporter, :on_notification_error, subject.instance_variable_get(:@on_notification_error),
        IOError.new("listener is offline"))
    end

    expect(output.string.scan("Workhorse worker notification_error reporter failed").size).to eq(1)
    expect(output.string).to include("ERROR")
    expect(output.string).to include(
      "workhorse.worker.reporter_failed: Workhorse worker notification_error reporter failed " \
      "{\"workhorse.worker.id\":\"#{subject.worker_id}\",\"workhorse.worker.reporter\":\"notification_error\"," \
      '"error.type":"RuntimeError"}'
    )
    expect(output.string).not_to include("alert client is offline")
  end

  it "ignores a logger that raises while it reports" do
    logger = Logger.new(StringIO.new)
    allow(logger).to receive(:add).and_raise(IOError, "formatter broke")
    allow(Kernel).to receive(:warn)
    subject = worker(on_registration_error: reporter, logger: logger)

    expect { subject.send(:refresh_registration, force: true) }.not_to raise_error
    expect(calls.size).to eq(1)
  end
end
