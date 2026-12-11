# frozen_string_literal: true

require "open3"
require "rbconfig"
require "spec_helper"
require "tmpdir"

# SM-2105: a worker without a logger writes its records to standard output as JSON lines
# (ADR 0131). The encoder reads the shared vectors of protocol/log-format/. The child fixture runs
# the cases that need a process of their own, at most STDOUT_LOG_CHILD_TIMEOUT seconds each.
STDOUT_LOG_CHILD = File.expand_path("../fixtures/stdout_log_child.rb", __dir__)
STDOUT_LOG_CHILD_TIMEOUT = 30

RSpec.describe W::StdoutLog do
  protocol = File.expand_path("../../../protocol/log-format", __dir__)

  let(:resource) { described_class.resource("unknown_service:ruby") }

  def hex_text(hex) = [hex].pack("H*").force_encoding(Encoding::UTF_8)

  describe "the encoder" do
    JSON.parse(File.read(File.join(protocol, "records.json"))).fetch("vectors").each do |vector|
      # A Ruby String holds UTF-8, which has no form for a lone surrogate (README, step 1).
      next if vector["utf16Only"]

      it "writes the bytes of #{vector.fetch("id")}" do
        record = vector.fetch("record")
        attributes = record.fetch("attributes").map do |attribute|
          [attribute.key?("keyHex") ? hex_text(attribute.fetch("keyHex")) : attribute.fetch("key"), attribute["value"]]
        end
        body = record.key?("bodyHex") ? hex_text(record.fetch("bodyHex")) : record.fetch("body")
        line = described_class.encode(time_ms: Integer(record.fetch("timeUnixNano"), 10) / 1_000_000,
          severity: record.fetch("severity").to_sym, event: record["eventName"], body: body,
          attributes: attributes, resource: vector.fetch("resource"))

        expect(line.encoding).to eq(Encoding::BINARY)
        expect(line).to eq(vector.fetch("expected").b)
      end
    end
  end

  describe "the environment reader" do
    environment = JSON.parse(File.read(File.join(protocol, "environment.json")))

    environment.fetch("levels").each do |level|
      it "reads the level #{level.fetch("id")}" do
        if level.key?("error")
          expect { described_class.threshold(level.fetch("value")) }.to raise_error(ArgumentError, level.fetch("error"))
        else
          expect(described_class.threshold(level.fetch("value"))).to eq(level.fetch("threshold"))
        end
      end
    end

    environment.fetch("serviceNames").each do |name|
      it "reads the service name #{name.fetch("id")}" do
        expected = name.fetch("expected").sub("<language>", environment.fetch("languages").fetch("ruby"))
        expect(described_class.service_name(name.fetch("value"))).to eq(expected)
        expect(described_class.resource(expected))
          .to eq({"service.name" => expected, "telemetry.sdk.language" => "ruby"})
      end
    end
  end

  describe "the writer" do
    let(:reports) { [] }

    def sink_on(writer, threshold: 9) = described_class::Sink.new(threshold, resource, writer: -> { writer })

    def writer_on(output) = described_class::Writer.new(output, report: ->(message) { reports << message })

    it "[short write] writes the rest of the line and returns after the last byte" do
      output = RecordingOutput.new(limit: 3)
      sink = sink_on(writer_on(output))
      3.times { |index| sink.emit(:info, "workhorse.test.line", "Line", {"workhorse.test.index" => index}) }

      expect(output.writes).to all(satisfy { |bytes| bytes.bytesize <= 3 })
      expect(output.records.map { |record| record.dig("attributes", "workhorse.test.index") }).to eq([0, 1, 2])
      expect(reports).to eq([])
    end

    it "writes again after EINTR and waits until standard output is writable after EAGAIN" do
      output = RecordingOutput.new { |call| {1 => Errno::EINTR.new, 2 => IO::EAGAINWaitWritable.new}[call] }
      sink_on(writer_on(output)).emit(:info, "workhorse.test.line", "Line", {})

      expect(output.operations).to eq([:flush, :syswrite, :syswrite, :wait_writable, :syswrite])
      expect(output.records.map { |record| record["eventName"] }).to eq(["workhorse.test.line"])
      expect(reports).to eq([])
    end

    it "flushes the bytes that the application left in the stream before the line" do
      reader, writer = IO.pipe
      writer.write("application line\n")
      described_class::Writer.new(writer).write("{}\n".b)
      writer.close

      expect(reader.read).to eq("application line\n{}\n")
    ensure
      reader&.close
    end

    it "[closed output] stops at EPIPE, encodes no later record, and reports once" do
      output = RecordingOutput.new { |call| Errno::EPIPE.new if call == 2 }
      writer = writer_on(output)
      sink = sink_on(writer)
      2.times { |index| sink.emit(:info, "workhorse.test.line", "Line", {"workhorse.test.index" => index}) }
      allow(described_class).to receive(:encode).and_call_original

      3.times { sink.emit(:warn, "workhorse.test.line", "Line", {}) }

      expect(writer.closed?).to be(true)
      expect(output.calls).to eq(2)
      expect(output.records.map { |record| record["attributes"] }).to eq([{"workhorse.test.index" => 0}])
      expect(described_class).not_to have_received(:encode)
      expect(reports).to eq(["Workhorse stopped writing log records because standard output is closed"])
    end

    it "[closed output] turns off the route for EBADF and a closed stream too" do
      [Errno::EBADF.new, IOError.new("closed stream")].each do |error|
        output = RecordingOutput.new { error }
        writer = writer_on(output)
        2.times { sink_on(writer).emit(:info, "workhorse.test.line", "Line", {}) }
        expect([writer.closed?, output.calls]).to eq([true, 1])
      end
      expect(reports.uniq).to eq(["Workhorse stopped writing log records because standard output is closed"])
    end

    it "[closed output] lets the workers continue" do
      reports = []
      pool = OneRunPool.new(OneRunPool.task_row("ok"))
      capture_stdout_records(level: "debug", reports: reports, output: RecordingOutput.new { Errno::EPIPE.new }) do
        worker = W::Worker.new(pool, queues: ["default"], polling_only: true, poll_interval: 0.01,
          disable_registry: true).handle("ok") { |_payload, _context| {} }
        expect(worker.run_once).to be(true)
      end
      expect(pool.completed.size).to eq(1)
      expect(reports).to eq(["Workhorse stopped writing log records because standard output is closed"])
    end

    it "[other error] drops the line, writes the next line, and reports once" do
      output = RecordingOutput.new { |call| Errno::EIO.new if [1, 3].include?(call) }
      writer = writer_on(output)
      sink = sink_on(writer)

      4.times { |index| sink.emit(:info, "workhorse.test.line", "Line", {"workhorse.test.index" => index}) }

      expect(writer.closed?).to be(false)
      expect(output.records.map { |record| record.dig("attributes", "workhorse.test.index") }).to eq([1, 3])
      expect(reports).to eq(["Workhorse could not write a log record to standard output (EIO)"])
    end

    it "[no mixed lines] writes 20,000 complete lines from two threads" do
      # Each line takes more than one short write. After the first part of its first line, each
      # thread waits at most 1 s for the other thread. Without the lock, the other thread then
      # writes the first part of its own line, so the bytes of two lines mix. With the lock, the
      # other thread waits for the lock, and the first thread continues after 1 s.
      rendezvous = Rendezvous.new(2, timeout: 1)
      output = RecordingOutput.new(limit: 64, after_write: ->(bytes) { rendezvous.meet unless bytes.end_with?("\n") })
      sink = sink_on(writer_on(output))
      threads = 2.times.map do |thread|
        Thread.new do
          10_000.times do |index|
            sink.emit(:info, "workhorse.test.line", "Line", {"workhorse.test.thread" => thread, "workhorse.test.index" => index})
          end
        end
      end
      threads.each(&:join)

      expect(output.writes.size).to be > 20_000
      lines = output.text.lines
      expect(lines.size).to eq(20_000)
      expect(lines).to all(match(/\A\{[^\n]*\}\n\z/))
      indexes = output.records.group_by { |record| record.dig("attributes", "workhorse.test.thread") }
        .transform_values { |records| records.map { |record| record.dig("attributes", "workhorse.test.index") } }
      expect(indexes).to eq({0 => (0...10_000).to_a, 1 => (0...10_000).to_a})
      expect(output.flushes).to eq(20_000)
    end

    it "reads the process ID once for each record, without procfs" do
      output = RecordingOutput.new
      sink = sink_on(writer_on(output))
      allow(Process).to receive(:pid).and_call_original
      allow(Process).to receive(:ppid).and_call_original
      allow(File).to receive(:readlink).and_call_original

      3.times { sink.emit(:info, "workhorse.test.line", "Line", {}) }

      expect(output.events).to eq(["workhorse.test.line"] * 3)
      expect(Process).to have_received(:pid).exactly(3).times
      expect(Process).not_to have_received(:ppid)
      expect(File).not_to have_received(:readlink)
    end

    it "[reparent keeps state] keeps its lock and closed flag when only the parent process ID changes" do
      output = RecordingOutput.new { |call| Errno::EPIPE.new if call == 1 }
      writer = writer_on(output)
      sink = sink_on(writer)
      sink.emit(:info, "workhorse.test.line", "Line", {})
      lock = writer.lock
      expect(writer.closed?).to be(true)

      # The parent of the process ended, and the kernel gave the process a new parent.
      allow(Process).to receive(:ppid).and_return(1)
      sink.emit(:info, "workhorse.test.line", "Line", {})

      expect(writer.closed?).to be(true)
      expect(writer.lock).to equal(lock)
      expect(output.writes).to be_empty
    end

    it "makes a new state when Process.pid changes, as in a child of a fork of Ruby" do
      output = RecordingOutput.new { |call| Errno::EPIPE.new if call == 1 }
      writer = writer_on(output)
      sink = sink_on(writer)
      sink.emit(:info, "workhorse.test.line", "Line", {})
      parent_lock = writer.lock
      expect(writer.closed?).to be(true)

      # Ruby clears its cache of the process ID in a child of Process.fork and Process.daemon.
      allow(Process).to receive(:pid).and_return(Process.pid + 1)
      sink.emit(:info, "workhorse.test.child", "Child", {})

      expect(writer.closed?).to be(false)
      expect(writer.lock).not_to equal(parent_lock)
      expect(output.events).to eq(["workhorse.test.child"])
    end

    it "[concurrent first writes after a fork] makes one new state for all threads" do
      output = RecordingOutput.new
      writer = writer_on(output)
      parent_lock = writer.lock
      allow(Process).to receive(:pid).and_return(Process.pid + 1)
      made = Queue.new
      allow(writer).to receive(:new_state).and_wrap_original do |original, *arguments|
        made << :state
        # Hold the first refresh open, so a second thread reads the old state in this window.
        sleep 0.05
        original.call(*arguments)
      end

      locks = Array.new(2) { Thread.new { writer.lock } }.map(&:value)

      expect(made.size).to eq(1)
      expect(locks[0]).to equal(locks[1])
      expect(locks[0]).not_to equal(parent_lock)
    end

    it "[fork hook order] keeps the state that an earlier fork hook made in the child" do
      output = RecordingOutput.new
      writer = writer_on(output)
      parent_lock = writer.lock
      allow(Process).to receive(:pid).and_return(Process.pid + 1)

      # Another library's fork hook writes a record before the Workhorse hook runs.
      child_lock = writer.lock
      writer.reset

      expect(child_lock).not_to equal(parent_lock)
      expect(writer.lock).to equal(child_lock)
    end

    it "[no throw] never raises into the caller or changes the result of an operation" do
      output = RecordingOutput.new { RuntimeError.new("unexpected") }
      writer = writer_on(output)
      expect(sink_on(writer).emit(:info, "workhorse.test.line", "Line", {})).to be_nil
      expect(reports).to eq(["Workhorse could not write a log record to standard output (RuntimeError)"])

      failing_report = described_class::Writer.new(RecordingOutput.new { Errno::EPIPE.new },
        report: ->(_message) { raise "standard error is closed" })
      expect { sink_on(failing_report).emit(:info, "workhorse.test.line", "Line", {}) }.not_to raise_error

      pool = OneRunPool.new(OneRunPool.task_row("ok"))
      capture_stdout_records(level: "debug", output: RecordingOutput.new { RuntimeError.new("unexpected") }) do
        worker = W::Worker.new(pool, queues: ["default"], polling_only: true, poll_interval: 0.01,
          disable_registry: true).handle("ok") { |_payload, _context| {"done" => true} }
        expect(worker.run_once).to be(true)
      end
      expect(pool.completed.size).to eq(1)
    end

    it "maps an error record to WARN before the threshold" do
      output = RecordingOutput.new
      sink = sink_on(writer_on(output), threshold: 13)
      sink.emit(:error, "workhorse.worker.reporter_failed", "Reporter failed", {})
      sink.emit(:info, "workhorse.task.execution_finished", "Task execution finished", {})

      expect(output.records.map { |record| record.values_at("severityText", "severityNumber") }).to eq([["WARN", 13]])
    end
  end

  describe "a child process" do
    # Runs the child fixture with +arguments+, writes +input+ to its standard input, and returns its
    # standard output, its standard error, and its exit status. The block gets standard output as
    # an IO, so it can read slowly or close the read end. The child starts a process group. At
    # +timeout+ seconds, a watchdog stops that group, so each read of a pipe ends, also when a
    # grandchild holds the pipe open.
    def run_child(*arguments, level: "debug", input: nil, env: {}, timeout: STDOUT_LOG_CHILD_TIMEOUT)
      env = {"WORKHORSE_LOG_LEVEL" => level, "OTEL_SERVICE_NAME" => nil}.merge(env)
      Open3.popen3(env, RbConfig.ruby, STDOUT_LOG_CHILD, *arguments, chdir: File.expand_path("../..", __dir__),
        pgroup: true) do |stdin, stdout, stderr, thread|
        finished = Queue.new
        watchdog = Thread.new do
          next false unless finished.pop(timeout: timeout).nil?

          begin
            Process.kill("KILL", -thread.pid)
          rescue Errno::ESRCH
            nil
          end
          true
        end
        errors = Thread.new do
          stderr.read
        rescue IOError
          ""
        end
        begin
          output = block_given? ? yield(stdout, stdin, thread.pid) : stdout.read
          begin
            stdin.write(input) if input
          rescue Errno::EPIPE
            nil
          end
          stdin.close unless stdin.closed?
          status = thread.value
          error_text = errors.value
        ensure
          finished << true
        end
        raise "the child did not end within #{timeout} s" if watchdog.value

        [output, error_text, status.exitstatus]
      end
    end

    def records(text) = text.each_line.map { |line| JSON.parse(line) }

    it "[real pipe] gives each line complete and in order to a slow reader" do
      output, _errors, status = run_child("lines", "2000") do |stdout|
        text = +""
        while (chunk = stdout.read(4096))
          text << chunk
          sleep 0.001
        end
        text
      end

      expect(status).to eq(0)
      expect(output).to end_with("\n")
      expect(records(output).map { |record| record.dig("attributes", "workhorse.test.index") }).to eq((0...2000).to_a)
    end

    it "[real pipe] exits 0 after the reader closes standard output" do
      _output, errors, status = run_child("lines", "20000") do |stdout|
        stdout.gets
        stdout.close
        nil
      end

      expect(status).to eq(0)
      expect(errors.scan("Workhorse stopped writing log records because standard output is closed").size).to eq(1)
      expect(errors).to include("closed true")
    end

    {
      ["run-once", nil] => lambda { |events, severities|
        expect(events).to include("workhorse.task.execution_finished")
        expect(severities).not_to include("DEBUG")
      },
      ["run-once", "debug"] => lambda { |events, _severities|
        finished = events.index("workhorse.task.execution_finished")
        expect(finished).not_to be_nil
        expect(events[(finished + 1)..]).to include("workhorse.handler.finished")
      },
      ["run", nil] => ->(events, _severities) { expect(events).to include("workhorse.worker.stopped") },
      ["run", "debug"] => ->(events, _severities) { expect(events).to include("workhorse.worker.stopped") },
      ["process", nil] => ->(events, _severities) { expect(events).to include("workhorse.worker.stopped") },
      ["process", "debug"] => ->(events, _severities) { expect(events).to include("workhorse.worker.stopped") }
    }.each do |(path, level), check|
      it "[one-shot exit] gives every line of #{path} at the level #{level || "default"} before the process ends" do
        Dir.mktmpdir do |directory|
          copy = File.join(directory, "copy.ndjson")
          output, errors, status = run_child("one-shot", path, copy, level: level)

          expect(status).to eq(0), errors
          expect(output).to end_with("\n")
          expect(output).to eq(File.binread(copy))
          copied = records(File.binread(copy))
          if path == "run-once" && level.nil?
            finished = copied.find { |record| record["eventName"] == "workhorse.task.execution_finished" }
            expect(finished.dig("attributes", "workhorse.handler.outcome")).to eq("succeeded")
          end
          instance_exec(copied.map { |record| record["eventName"] }, copied.map { |record| record["severityText"] }, &check)
        end
      end
    end

    # A fork from a thread other than the main thread gives a child with only that thread.
    %w[main other].each do |thread|
      it "[fork held lock] writes the record of a child of a fork from the #{thread} thread without the lock of its parent" do
        output, errors, status = run_child("fork-held-lock", thread)

        expect(status).to eq(0), errors
        expect(errors).to include("child 0")
        expect(records(output).map { |record| record["eventName"] }).to eq(["workhorse.test.child"])
      end
    end

    it "[fork closed parent] writes the record of a child of Process.fork to its new pipe" do
      _output, errors, status = run_child("fork-closed-parent", input: "closed\n") do |stdout, _stdin|
        stdout.gets
        stdout.close
        nil
      end

      expect(status).to eq(0), errors
      expect(errors).to include("parent closed true")
      expect(errors).to include("child 0")
      line = errors[/^child line (.*)$/, 1]
      expect(JSON.parse(line)).to include("eventName" => "workhorse.test.child")
    end

    it "[fork closed parent] writes the record of a Process.daemon child without the lock or the closed flag of its parent" do
      Dir.mktmpdir do |directory|
        path = File.join(directory, "daemon.ndjson")
        _output, errors, status = run_child("daemon", path, input: "closed\n") do |stdout, _stdin|
          stdout.gets
          stdout.close
          nil
        end

        expect(status).to eq(0), errors
        expect(errors).to include("parent closed true", "daemon closed false", "daemon wrote")
        expect(records(File.binread(path)).map { |record| record["eventName"] }).to eq(["workhorse.test.daemon"])
      end
    end

    it "[reparent keeps state] keeps each line complete when the parent of a writing process ends" do
      output, errors, status = run_child("reparent-parent")

      expect(status).to eq(0), errors
      expect(errors).to include("worker ready true", "reparented true", "lock kept true")
      expect(output).to end_with("\n")
      lines = output.lines
      expect(lines.size).to be > 2
      expect(lines.map { |line| JSON.parse(line)["eventName"] }).to all(eq("workhorse.test.line"))
    end

    it "[deadline] stops a child whose grandchild holds standard output open" do
      started = Process.clock_gettime(Process::CLOCK_MONOTONIC)

      expect { run_child("hold-stdout", timeout: 2) }.to raise_error(RuntimeError, "the child did not end within 2 s")
      expect(Process.clock_gettime(Process::CLOCK_MONOTONIC) - started).to be < 15
    end

    it "[fork held lock] writes the records of a Worker::Supervisor child" do
      output = nil
      _ignored, errors, status = run_child("supervisor") do |stdout, _stdin, supervisor|
        text = +""
        deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + STDOUT_LOG_CHILD_TIMEOUT
        until text.include?("workhorse.task.execution_finished") || Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline
          line = stdout.gets
          break if line.nil?

          text << line
        end
        Process.kill("TERM", supervisor)
        output = text + stdout.read
      end

      expect(status).to eq(0), errors
      expect(errors).to include("supervisor returned")
      events = records(output).map { |record| record["eventName"] }
      expect(events).to include("workhorse.worker.started", "workhorse.task.execution_finished", "workhorse.worker.stopped")
    end
  end
end
