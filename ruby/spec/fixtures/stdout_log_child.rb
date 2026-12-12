# frozen_string_literal: true

# A child process of spec/unit/stdout_log_spec.rb. It writes worker records to its real standard
# output through the writer of the process (ADR 0131), and reports its own state on standard error.
#
#   bundle exec ruby spec/fixtures/stdout_log_child.rb <mode> [arguments]
#
# Modes:
#   lines <count>                     Writes <count> records, then ends.
#   one-shot <path> <copy file>       Runs one public run path on one task: run-once, run, or
#                                     process. Each line that the writer gets is also appended to
#                                     <copy file>.
#   fork-held-lock <thread>           A thread holds the lock of the writer while the process forks
#                                     with Process.fork from <thread>: main or other. The child
#                                     writes one record.
#   fork-closed-parent                The route turns off after EPIPE. The child of Process.fork
#                                     writes one record to a new pipe on its descriptor 1.
#   daemon <file>                     The route turns off after EPIPE, and a thread holds the lock
#                                     of the writer. Process.daemon then starts a daemon, which
#                                     writes one record to <file> on its descriptor 1.
#   supervisor                        A thread holds the lock of the writer while
#                                     run_worker_processes forks one worker process.
#   reparent-parent                   Starts a reparent-worker process, and ends while that worker
#                                     writes.
#   reparent-worker <descriptor>      Two threads write records with short writes. The worker
#                                     writes one byte to <descriptor> when it writes, and continues
#                                     after its parent ends.
#   hold-stdout                       A grandchild holds standard output open for 60 s, and the
#                                     child ends.

require "rspec/core"
$LOAD_PATH.unshift(File.expand_path("..", __dir__))
require "spec_helper"

STDOUT.sync = false # standard:disable Style/GlobalStdStream

# The writer of the process writes to the real standard output. spec_helper gave it the null device.
W::StdoutLog.replace_writer(W::StdoutLog::Writer.new(STDOUT)) # standard:disable Style/GlobalStdStream

def sink = W::StdoutLog::Sink.from_environment(ENV)

def note(text)
  STDERR.write("#{text}\n") # standard:disable Style/GlobalStdStream
  STDERR.flush # standard:disable Style/GlobalStdStream
end

def monotonic = Process.clock_gettime(Process::CLOCK_MONOTONIC)

def wait_until(seconds)
  deadline = monotonic + seconds
  sleep 0.005 until yield || monotonic > deadline
  yield
end

def one_task_worker(pool)
  W::Worker.new(pool, queues: ["default"], polling_only: true, poll_interval: 0.01, disable_registry: true,
    lease: 5, worker_name: "child-worker").handle("ok") { |_payload, _context| {} }
end

# Ends the process with status 3 after +seconds+, so a child that waits for a lock cannot run
# forever.
def exit_after(seconds)
  Thread.new do
    sleep seconds
    Kernel.exit!(3)
  end
end

# Turns off the route of the process writer: the test closes the read end of standard output and
# then writes one line to standard input.
def close_route(stdout)
  stdout.emit(:info, "workhorse.test.parent", "Parent", {})
  $stdin.gets
  stdout.emit(:info, "workhorse.test.parent", "Parent", {})
  note("parent closed #{W::StdoutLog.writer.closed?}")
end

def hold_lock
  held = Queue.new
  holder = Thread.new { W::StdoutLog.writer.lock.synchronize { held << true && sleep } }
  held.pop
  holder
end

# Waits at most +seconds+ for +pid+, and returns its exit status, or :timeout.
def wait_child(pid, seconds)
  deadline = monotonic + seconds
  loop do
    reaped = Process.wait2(pid, Process::WNOHANG)
    return reaped.last.exitstatus if reaped
    return :timeout if monotonic > deadline

    sleep 0.01
  end
end

# Appends each line to a file, and then gives it to the real standard output.
class CopyingOutput
  def initialize(path)
    @path = path
  end

  def syswrite(bytes)
    File.open(@path, "ab") { |file| file.write(bytes) }
    STDOUT.syswrite(bytes) # standard:disable Style/GlobalStdStream
  end

  def flush = STDOUT.flush # standard:disable Style/GlobalStdStream

  def wait_writable = STDOUT.wait_writable # standard:disable Style/GlobalStdStream
end

# Gives at most +limit+ bytes of each line to the real standard output in one call.
class ShortOutput
  def initialize(limit)
    @limit = limit
  end

  def syswrite(bytes) = STDOUT.syswrite(bytes.byteslice(0, @limit)) # standard:disable Style/GlobalStdStream

  def flush = STDOUT.flush # standard:disable Style/GlobalStdStream

  def wait_writable = STDOUT.wait_writable # standard:disable Style/GlobalStdStream
end

mode, *arguments = ARGV
case mode
when "lines"
  stdout = sink
  Integer(arguments.fetch(0), 10).times do |index|
    stdout.emit(:info, "workhorse.test.line", "Line", {"workhorse.test.index" => index})
  end
  note("closed #{W::StdoutLog.writer.closed?}")
when "one-shot"
  path, copy = arguments
  W::StdoutLog.replace_writer(W::StdoutLog::Writer.new(CopyingOutput.new(copy)))
  pool = OneRunPool.new(OneRunPool.task_row("ok"))
  worker = one_task_worker(pool)
  case path
  when "run-once"
    raise "the task did not run" unless worker.run_once
  when "run"
    running = Thread.new { worker.run }
    wait_until(10) { pool.completed.any? }
    worker.stop
    running.join
  when "process"
    Thread.new do
      wait_until(10) { pool.completed.any? }
      Process.kill("TERM", Process.pid)
    end
    W.run_worker_process(worker)
  end
when "fork-held-lock"
  holder = hold_lock
  child = lambda do
    Process.fork do
      sink.emit(:info, "workhorse.test.child", "Child", {"workhorse.test.pid" => Process.pid})
      Kernel.exit!(0)
    end
  end
  pid = (arguments.fetch(0) == "main") ? child.call : Thread.new(&child).value
  note("child #{wait_child(pid, 10)}")
  holder.kill
when "fork-closed-parent"
  close_route(sink)
  reader, writer = IO.pipe
  pid = Process.fork do
    reader.close
    STDOUT.reopen(writer) # standard:disable Style/GlobalStdStream
    sink.emit(:info, "workhorse.test.child", "Child", {})
    Kernel.exit!(0)
  end
  writer.close
  note("child line #{reader.read}")
  note("child #{wait_child(pid, 10)}")
when "daemon"
  close_route(sink)
  hold_lock
  # The process of the test ends here with status 0. The daemon keeps standard error.
  Process.daemon(true, true)
  exit_after(10)
  STDOUT.reopen(arguments.fetch(0), "ab") # standard:disable Style/GlobalStdStream
  note("daemon closed #{W::StdoutLog.writer.closed?}")
  sink.emit(:info, "workhorse.test.daemon", "Daemon", {})
  note("daemon wrote")
  Kernel.exit!(0)
when "supervisor"
  held = Queue.new
  Thread.new { W::StdoutLog.writer.lock.synchronize { held << true && sleep } }
  held.pop
  W.run_worker_processes(processes: 1, shutdown_grace: 5) do
    one_task_worker(OneRunPool.new(OneRunPool.task_row("ok")))
  end
  note("supervisor returned")
when "reparent-parent"
  ready, ready_writer = IO.pipe
  Process.spawn(RbConfig.ruby, __FILE__, "reparent-worker", ready_writer.fileno.to_s, ready_writer => ready_writer)
  ready_writer.close
  note("worker ready #{!ready.wait_readable(20).nil? && !ready.read(1).nil?}")
  # The parent ends without a wait, so the kernel gives the worker a new parent while it writes.
when "reparent-worker"
  parent = Process.ppid
  writer = W::StdoutLog::Writer.new(ShortOutput.new(7))
  W::StdoutLog.replace_writer(writer)
  lock = writer.lock
  stdout = sink
  stop = false
  threads = 2.times.map do |thread|
    Thread.new do
      index = 0
      until stop
        stdout.emit(:info, "workhorse.test.line", "Line", {"workhorse.test.thread" => thread, "workhorse.test.index" => index})
        index += 1
      end
    end
  end
  IO.for_fd(Integer(arguments.fetch(0), 10)).tap { |ready| ready.write("r") }.close
  deadline = monotonic + 20
  sleep 0.001 until Process.ppid != parent || monotonic > deadline
  reparented = Process.ppid != parent
  # The threads continue to write after the parent process ID changed.
  sleep 0.3
  stop = true
  threads.each(&:join)
  note("reparented #{reparented}")
  note("lock kept #{writer.lock.equal?(lock)}")
when "hold-stdout"
  Process.fork { sleep 60 }
  note("grandchild started")
else
  raise ArgumentError, "unknown mode #{mode}"
end
