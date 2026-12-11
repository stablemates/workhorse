package run.workhorse;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Duration;
import java.util.Arrays;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import run.workhorse.internal.telemetry.StdoutLogWriter;

/**
 * The child JVM of {@link StdoutLogProcessTest}. It writes worker records to its real standard
 * output, and reports each step on standard error, one line for each step.
 *
 * <p>The first argument is the mode. The modes are {@code pipe}, {@code interrupt}, {@code
 * run-failed}, {@code run-failed-stalled}, {@code once}, {@code run}, and {@code closed-stdout}.
 */
final class StdoutLogChild {
  private StdoutLogChild() {}

  public static void main(String[] arguments) throws Exception {
    switch (arguments[0]) {
      case "pipe" -> pipe(Integer.parseInt(arguments[1]));
      case "interrupt" -> interrupt(arguments[1].equals("virtual"));
      case "run-failed" -> runFailed(Path.of(arguments[1]));
      case "run-failed-stalled" -> runFailedStalled(Integer.parseInt(arguments[1]));
      case "once" -> once(arguments[1], arguments[2], Path.of(arguments[3]));
      case "run" -> run(arguments[1], arguments[2], Path.of(arguments[3]));
      case "closed-stdout" -> closedStdout();
      default -> throw new IllegalArgumentException(arguments[0]);
    }
  }

  private static void report(String line) {
    System.err.println(line);
    System.err.flush();
  }

  private static byte[] line(String text) {
    return (text + "\n").getBytes(StandardCharsets.UTF_8);
  }

  /**
   * Writes {@code count} lines, waits for a line on standard input, and then writes again. The
   * parent closes its read end before it sends that line, so the later writes get {@code EPIPE}.
   */
  private static void pipe(int count) throws IOException {
    StdoutLogWriter writer = StdoutLogWriter.process();
    String padding = "p".repeat(160);
    for (int index = 0; index < count; index++) {
      writer.write(line("{\"index\":" + index + ",\"padding\":\"" + padding + "\"}"));
    }
    report("WRITTEN");
    BufferedReader input =
        new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    input.readLine();
    for (int index = 0; index < 50; index++) {
      writer.write(line("{\"after\":" + index + "}"));
    }
    report("CLOSED " + writer.closed());
  }

  /**
   * Writes a line of 1 MiB to a full pipe on a platform or a virtual thread, and interrupts the
   * thread while it waits in the write. The parent reads only after the report {@code INTERRUPTED}.
   */
  private static void interrupt(boolean virtual) throws Exception {
    StdoutLogWriter writer = StdoutLogWriter.process();
    char[] fill = new char[1024 * 1024 - "{\"big\":\"\"}\n".length()];
    Arrays.fill(fill, 'x');
    byte[] big = line("{\"big\":\"" + new String(fill) + "\"}");
    AtomicBoolean interruptedAfter = new AtomicBoolean();
    Runnable body =
        () -> {
          writer.write(big);
          interruptedAfter.set(Thread.currentThread().isInterrupted());
        };
    Thread thread = virtual ? Thread.ofVirtual().start(body) : Thread.ofPlatform().start(body);
    Thread.sleep(500);
    report("BLOCKED " + thread.isAlive());
    thread.interrupt();
    Thread.sleep(300);
    report("INTERRUPTED " + thread.isAlive());
    thread.join();
    report("FD1 " + Files.readSymbolicLink(Path.of("/proc/self/fd/1")));
    report("STATUS " + interruptedAfter.get());
    writer.write(line("{\"after\":true}"));
    System.out.println("system-out line");
    System.out.flush();
    report("DONE");
  }

  /**
   * Closes {@code System.out}, which also closes descriptor 1 of the process, and then writes five
   * lines with the process writer.
   */
  private static void closedStdout() {
    System.out.close();
    StdoutLogWriter writer = StdoutLogWriter.process();
    for (int index = 0; index < 5; index++) {
      writer.write(line("{\"index\":" + index + "}"));
    }
    report("CLOSED " + writer.closed());
  }

  /** Copies each line of the process writer to {@code copy}, and then writes it to the output. */
  private static void copyTo(Path copy) {
    StdoutLogWriter.Output real = StdoutLogWriter.standardOutput();
    StdoutLogWriter.replaceProcess(
        new StdoutLogWriter(
            line -> {
              Files.write(copy, line, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
              real.write(line);
            },
            StdoutLogWriter::reportToStandardError));
  }

  private static Worker refusingWorker() {
    return Worker.builder(new WorkerProcessFixture.Refusing())
        .queues("stdout-log-child")
        .pollingOnly(true)
        .disableRegistry(true)
        .build();
  }

  /** Starts a worker whose run fails, and returns from {@code main} without a close. */
  private static void runFailed(Path copy) {
    copyTo(copy);
    refusingWorker().start();
  }

  /**
   * Fills the pipe with {@code filler} bytes, so the record of the failed run waits in its write. A
   * daemon thread reports {@code STALLED} when that write waits and {@code main} has returned.
   */
  private static void runFailedStalled(int filler) {
    StringBuilder text = new StringBuilder(filler);
    while (text.length() < filler) {
      int left = filler - text.length();
      text.append("f".repeat(Math.min(63, left - 1))).append('\n');
    }
    System.out.print(text);
    System.out.flush();
    Thread main = Thread.currentThread();
    Thread.ofPlatform()
        .daemon()
        .start(
            () -> {
              long deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
              while (System.nanoTime() - deadline < 0) {
                for (Map.Entry<Thread, StackTraceElement[]> entry :
                    Thread.getAllStackTraces().entrySet()) {
                  if (!entry.getKey().getName().startsWith("workhorse-worker-")) {
                    continue;
                  }
                  boolean inFailure = false;
                  boolean inWrite = false;
                  for (StackTraceElement frame : entry.getValue()) {
                    inFailure |= frame.getMethodName().equals("logFailure");
                    inWrite |= frame.getClassName().equals("java.io.FileOutputStream");
                  }
                  if (inFailure && inWrite && !main.isAlive()) {
                    report("STALLED");
                    return;
                  }
                }
                try {
                  Thread.sleep(20);
                } catch (InterruptedException error) {
                  return;
                }
              }
              report("WATCH_TIMEOUT");
            });
    refusingWorker().start();
  }

  private static Worker.Builder worker(String url, String queue) {
    return Worker.builder(new WorkerProcessFixture.Direct(url, WorkerProcessFixture.credentials()))
        .queues(queue)
        .pollingOnly(true)
        .pollInterval(Duration.ofMillis(10))
        .disableRegistry(true)
        .handle("once", Object.class, (context, payload) -> Map.of("done", true));
  }

  /** Runs one pass of {@code runOnce} on one task, and ends as that pass ends. */
  private static void once(String url, String queue, Path copy) {
    copyTo(copy);
    Worker worker = worker(url, queue).build();
    long deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
    while (!worker.runOnce()) {
      if (System.nanoTime() - deadline > 0) {
        throw new IllegalStateException("the task did not run");
      }
    }
  }

  /** Runs the worker until its one task ran, and ends as the run ends. */
  private static void run(String url, String queue, Path copy) {
    copyTo(copy);
    Worker[] self = new Worker[1];
    Worker worker =
        Worker.builder(new WorkerProcessFixture.Direct(url, WorkerProcessFixture.credentials()))
            .queues(queue)
            .pollingOnly(true)
            .pollInterval(Duration.ofMillis(10))
            .disableRegistry(true)
            .handle(
                "once",
                Object.class,
                (context, payload) -> {
                  self[0].stop();
                  return Map.of("done", true);
                })
            .build();
    self[0] = worker;
    worker.run();
  }
}
