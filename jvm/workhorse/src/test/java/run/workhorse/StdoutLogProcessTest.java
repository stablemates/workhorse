package run.workhorse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import run.workhorse.testing.ScratchDataSource;
import run.workhorse.testing.ScratchDatabase;

/**
 * The standard output writer of ADR 0131 in a child JVM, with a real pipe on standard output (ADR
 * 0131, sections 5.5 to 5.7). Each child has a timeout of 60 s.
 */
@ExtendWith(ScratchDatabase.class)
@Timeout(value = 180, unit = TimeUnit.SECONDS)
class StdoutLogProcessTest {
  private static final Duration WAIT = Duration.ofSeconds(60);
  private static final String RUN_FAILED = "\"eventName\":\"workhorse.worker.run_failed\"";
  private static final String WARN = "\"severityText\":\"WARN\",\"severityNumber\":13";

  private final List<Process> children = new ArrayList<>();
  private final List<Path> files = new ArrayList<>();

  @BeforeEach
  void linuxOnly() {
    Assumptions.assumeTrue(Files.isDirectory(Path.of("/proc/self/fd")), "a Linux /proc");
  }

  @AfterEach
  void killChildren() throws IOException {
    for (Process child : children) {
      if (child.isAlive()) {
        child.destroyForcibly();
      }
    }
    for (Path file : files) {
      Files.deleteIfExists(file);
    }
  }

  /** A child JVM and the lines of its standard error, read on a daemon thread. */
  private record Child(Process process, BlockingQueue<String> errors, List<String> seen) {
    String next(String prefix) throws InterruptedException {
      long deadline = System.nanoTime() + WAIT.toNanos();
      while (true) {
        long remaining = deadline - System.nanoTime();
        String line = remaining <= 0 ? null : errors.poll(remaining, TimeUnit.NANOSECONDS);
        if (line == null) {
          throw new AssertionError("the child wrote no line " + prefix + "; it wrote " + seen);
        }
        seen.add(line);
        if (line.startsWith(prefix)) {
          return line;
        }
      }
    }

    /** Reads standard output to its end, and waits for the exit status. */
    String drain() throws Exception {
      String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
      assertTrue(process.waitFor(WAIT.toSeconds(), TimeUnit.SECONDS), "the child exits");
      return output;
    }

    String errorText() throws InterruptedException {
      // The reader thread ends at the end of standard error.
      Thread.sleep(100);
      List<String> all = new ArrayList<>(seen);
      errors.drainTo(all);
      seen.clear();
      seen.addAll(all);
      return String.join("\n", all);
    }
  }

  private Child start(List<String> prefix, Map<String, String> environment, String... arguments)
      throws IOException {
    Path java = Path.of(System.getProperty("java.home"), "bin", "java");
    List<String> command = new ArrayList<>(prefix);
    command.add(java.toString());
    command.add("-cp");
    command.add(System.getProperty("java.class.path"));
    command.add(StdoutLogChild.class.getName());
    command.addAll(List.of(arguments));
    ProcessBuilder builder = new ProcessBuilder(command);
    builder.environment().remove("WORKHORSE_LOG_LEVEL");
    builder.environment().keySet().removeIf(key -> key.startsWith("OTEL_"));
    builder.environment().putAll(environment);
    Process process = builder.start();
    children.add(process);
    BlockingQueue<String> errors = new LinkedBlockingQueue<>();
    Thread.ofPlatform()
        .daemon()
        .start(
            () -> {
              try (BufferedReader reader =
                  new BufferedReader(
                      new InputStreamReader(process.getErrorStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                  errors.add(line);
                }
              } catch (IOException ignored) {
                // The child ended.
              }
            });
    return new Child(process, errors, new ArrayList<>());
  }

  private Child start(String... arguments) throws IOException {
    return start(List.of(), Map.of(), arguments);
  }

  private Path tempFile() throws IOException {
    Path file = Files.createTempFile("workhorse-stdout-log", ".copy");
    Files.delete(file);
    files.add(file);
    return file;
  }

  /** [real pipe] */
  @Test
  void aSlowReaderGetsEachLineCompleteAndAClosedReaderTurnsOffTheRoute() throws Exception {
    int count = 2_000;
    Child child = start("pipe", Integer.toString(count));
    // The reader takes 4 KiB at a time with a pause, so the pipe is full most of the time.
    InputStream input = child.process().getInputStream();
    ByteArrayOutputStream read = new ByteArrayOutputStream();
    byte[] buffer = new byte[4096];
    int lines = 0;
    while (lines < count) {
      int size = input.read(buffer);
      assertTrue(size > 0, "the child ended before its lines");
      read.write(buffer, 0, size);
      for (int index = 0; index < size; index++) {
        if (buffer[index] == '\n') {
          lines++;
        }
      }
      Thread.sleep(1);
    }
    child.next("WRITTEN");
    String[] written = read.toString(StandardCharsets.UTF_8).split("\n", -1);
    assertEquals(count + 1, written.length);
    String padding = "p".repeat(160);
    for (int index = 0; index < count; index++) {
      assertEquals("{\"index\":" + index + ",\"padding\":\"" + padding + "\"}", written[index]);
    }
    // The parent closes the read end, and the child writes again.
    input.close();
    OutputStream stdin = child.process().getOutputStream();
    stdin.write("go\n".getBytes(StandardCharsets.UTF_8));
    stdin.flush();
    assertEquals("CLOSED true", child.next("CLOSED"));
    assertTrue(child.process().waitFor(WAIT.toSeconds(), TimeUnit.SECONDS), "the child exits");
    assertEquals(0, child.process().exitValue(), child.errorText());
    String errors = child.errorText();
    assertEquals(
        1,
        errors
            .lines()
            .filter(
                line ->
                    line.equals(
                        "Workhorse stopped writing log records because standard output is"
                            + " closed"))
            .count(),
        errors);
  }

  /** [interrupt keeps standard output] */
  @ParameterizedTest
  @ValueSource(strings = {"platform", "virtual"})
  void anInterruptDuringAWriteKeepsStandardOutput(String kind) throws Exception {
    Child child = start("interrupt", kind);
    assertEquals("BLOCKED true", child.next("BLOCKED"), "the write waits for the full pipe");
    assertEquals("INTERRUPTED true", child.next("INTERRUPTED"), "the interrupt ends no write");
    String output = child.drain();
    assertEquals(0, child.process().exitValue(), child.errorText());
    String errors = child.errorText();
    assertTrue(errors.contains("FD1 pipe:["), errors);
    assertTrue(errors.contains("STATUS true"), "the thread keeps its interrupt status: " + errors);
    String[] lines = output.split("\n", -1);
    assertEquals(4, lines.length, "the big line, a later line, and a System.out line");
    assertEquals(1024 * 1024 - 1, lines[0].length());
    assertTrue(lines[0].startsWith("{\"big\":\"xxx") && lines[0].endsWith("xxx\"}"));
    assertEquals("{\"after\":true}", lines[1]);
    assertEquals("system-out line", lines[2]);
    assertEquals("", lines[3]);
  }

  /** The lines of {@code text}, without the empty item after the last line end. */
  private static List<String> lines(String text) {
    assertTrue(text.endsWith("\n"), "standard output ends with a line end");
    return List.of(text.substring(0, text.length() - 1).split("\n", -1));
  }

  /**
   * [one-shot exit] and [background run failure]: standard output ends with a line end, its lines
   * are the lines of the copy file, and the copy holds the expected events in order.
   */
  private static List<String> assertOneShot(String output, Path copy, List<String> events)
      throws IOException {
    List<String> lines = lines(output);
    assertEquals(lines, lines(Files.readString(copy)));
    int next = 0;
    for (String line : lines) {
      if (next < events.size() && line.contains("\"eventName\":\"" + events.get(next) + "\"")) {
        next++;
      }
    }
    assertEquals(events.size(), next, "the events " + events + " in order in " + lines);
    return lines;
  }

  /**
   * [closed descriptor]: after {@code System.out.close()}, a write fails with {@code Stream
   * Closed}. The descriptor is no longer valid, so the writer turns off the route with one report.
   */
  @Test
  void aClosedSystemOutTurnsOffTheRouteWithOneReport() throws Exception {
    Child child = start("closed-stdout");
    assertEquals("CLOSED true", child.next("CLOSED"));
    child.drain();
    String errors = child.errorText();
    assertEquals(
        1,
        errors.lines().filter(line -> line.startsWith("Workhorse stopped writing")).count(),
        errors);
    assertFalse(errors.contains("could not write"), errors);
  }

  /** [background run failure] */
  @Test
  void aFailedBackgroundRunWritesItsRecordBeforeTheProcessEnds() throws Exception {
    Path copy = tempFile();
    Child child = start("run-failed", copy.toString());
    String output = child.drain();
    assertEquals(0, child.process().exitValue(), child.errorText());
    List<String> lines = assertOneShot(output, copy, List.of("workhorse.worker.run_failed"));
    String last = lines.get(lines.size() - 1);
    assertTrue(last.contains(RUN_FAILED) && last.contains(WARN), last);
  }

  /**
   * [background run failure, stalled reader]: the pipe holds 4,096 bytes, and the child fills it
   * before {@code start()}. The record of the failed run then waits in its write. The test waits
   * until the worker thread is in that write and {@code main} has returned, and then reads nothing
   * for 3 s. The JVM waits for the reader (ADR 0131, 5.5 and 5.7).
   */
  @Test
  void aFailedBackgroundRunWaitsForAStalledReader() throws Exception {
    Assumptions.assumeTrue(
        Files.isExecutable(Path.of("/usr/bin/perl")), "perl sets the size of the pipe");
    int capacity = 4096;
    // F_SETPIPE_SZ is 1031 on Linux. perl sets it on its standard output, the pipe of this test,
    // and then runs the child JVM in its place.
    List<String> setPipeSize =
        List.of(
            "/usr/bin/perl",
            "-e",
            "fcntl(STDOUT, 1031, " + capacity + ") or die \"F_SETPIPE_SZ: $!\"; exec @ARGV or die");
    // At warn, the record of the failed run is the first record of the run, so it is the write
    // that waits. At the default level, worker.started would wait first.
    Child child =
        start(
            setPipeSize,
            Map.of("WORKHORSE_LOG_LEVEL", "warn"),
            "run-failed-stalled",
            Integer.toString(capacity));
    child.next("STALLED");
    Thread.sleep(3_000);
    assertTrue(child.process().isAlive(), "the JVM waits for the reader");
    String output = child.drain();
    assertEquals(0, child.process().exitValue(), child.errorText());
    List<String> lines = lines(output);
    String last = lines.get(lines.size() - 1);
    assertTrue(last.startsWith("{\"timestamp\":") && last.endsWith("}"), last);
    assertTrue(last.contains(RUN_FAILED) && last.contains(WARN), last);
    assertEquals(capacity, output.length() - last.length() - 1, "the filler fills the pipe");
  }

  private String databaseUrl() throws SQLException {
    try (Connection connection = ScratchDatabase.connect()) {
      return connection.getMetaData().getURL();
    }
  }

  private String enqueueOnce() {
    String queueName = "stdout-log-" + UUID.randomUUID();
    new Queue(ConnectionSource.of(new ScratchDataSource(true)))
        .enqueue("once", Map.of(), EnqueueOptions.builder().queue(queueName).build());
    return queueName;
  }

  /** [one-shot exit]: a one-pass run on one successful task, at each threshold. */
  @ParameterizedTest
  @ValueSource(strings = {"default", "debug"})
  void aOnePassRunWritesItsLastRecordsBeforeTheProcessEnds(String level) throws Exception {
    String queueName = enqueueOnce();
    Path copy = tempFile();
    Child child =
        start(
            List.of(),
            level.equals("debug") ? Map.of("WORKHORSE_LOG_LEVEL", "debug") : Map.of(),
            "once",
            databaseUrl(),
            queueName,
            copy.toString());
    String output = child.drain();
    assertEquals(0, child.process().exitValue(), child.errorText());
    if (level.equals("debug")) {
      assertOneShot(
          output, copy, List.of("workhorse.task.execution_finished", "workhorse.handler.finished"));
    } else {
      List<String> lines =
          assertOneShot(output, copy, List.of("workhorse.task.execution_finished"));
      assertTrue(lines.stream().noneMatch(line -> line.contains("\"severityText\":\"DEBUG\"")));
      List<String> finished =
          lines.stream()
              .filter(line -> line.contains("\"eventName\":\"workhorse.task.execution_finished\""))
              .toList();
      assertEquals(1, finished.size());
      assertTrue(finished.get(0).contains("\"workhorse.handler.outcome\":\"succeeded\""));
    }
  }

  /** [one-shot exit]: a long run that ends after its stop. */
  @ParameterizedTest
  @ValueSource(strings = {"default", "debug"})
  void aLongRunWritesItsStopRecordBeforeTheProcessEnds(String level) throws Exception {
    String queueName = enqueueOnce();
    Path copy = tempFile();
    Child child =
        start(
            List.of(),
            level.equals("debug") ? Map.of("WORKHORSE_LOG_LEVEL", "debug") : Map.of(),
            "run",
            databaseUrl(),
            queueName,
            copy.toString());
    String output = child.drain();
    assertEquals(0, child.process().exitValue(), child.errorText());
    assertOneShot(output, copy, List.of("workhorse.worker.stopped"));
    assertFalse(output.isEmpty());
  }
}
