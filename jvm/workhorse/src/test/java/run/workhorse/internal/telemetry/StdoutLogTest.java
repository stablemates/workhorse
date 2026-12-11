package run.workhorse.internal.telemetry;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.AbstractMap;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.UnaryOperator;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;
import org.junit.jupiter.api.Timeout;
import run.workhorse.internal.Json;

/**
 * The encoder, the environment reader, the writer, and the sink of the standard output route (ADR
 * 0131). The encoder test reads the shared vectors of {@code protocol/log-format}.
 */
@Timeout(value = 60, unit = TimeUnit.SECONDS)
class StdoutLogTest {
  private static Path protocol() {
    return Path.of(System.getProperty("workhorse.schema"))
        .getParent()
        .getParent()
        .getParent()
        .resolve("protocol/log-format");
  }

  private static Map<String, @Nullable Object> readJson(String file) throws IOException {
    return Objects.requireNonNull(
        Json.object(Json.parse(Files.readString(protocol().resolve(file)))));
  }

  @SuppressWarnings("unchecked")
  private static List<Map<String, @Nullable Object>> list(@Nullable Object value) {
    return (List<Map<String, @Nullable Object>>) Objects.requireNonNull(value);
  }

  /** The value of one vector attribute, as the type of the vector names it. */
  private static @Nullable Object attributeValue(String type, @Nullable Object value) {
    if (value == null) {
      return null;
    }
    if (type.endsWith("[]")) {
      List<@Nullable Object> items = new ArrayList<>();
      for (Object item : (List<?>) value) {
        items.add(attributeValue(type.substring(0, type.length() - 2), item));
      }
      return items;
    }
    return switch (type) {
      case "string", "bool" -> value;
      case "int" -> value instanceof Long number ? number : value;
      case "double" -> ((Number) value).doubleValue();
      case "null" -> null;
      default -> throw new AssertionError("unknown type " + type);
    };
  }

  @TestFactory
  List<DynamicTest> encodesEachRecordVector() throws IOException {
    Map<String, @Nullable Object> file = readJson("records.json");
    assertEquals(1L, file.get("format"));
    List<DynamicTest> tests = new ArrayList<>();
    for (Map<String, @Nullable Object> vector : list(file.get("vectors"))) {
      String id = (String) Objects.requireNonNull(vector.get("id"));
      // A JVM String can hold a lone surrogate but not bytes that are not valid UTF-8.
      if (Boolean.TRUE.equals(vector.get("rawUtf8Only"))) {
        continue;
      }
      tests.add(DynamicTest.dynamicTest(id, () -> assertVector(vector)));
    }
    assertTrue(tests.size() >= 18, "the JVM runs each vector apart from the raw UTF-8 ones");
    return tests;
  }

  private static void assertVector(Map<String, @Nullable Object> vector) {
    Map<String, @Nullable Object> record =
        Objects.requireNonNull(Json.object(vector.get("record")));
    Map<String, @Nullable Object> resource =
        Objects.requireNonNull(Json.object(vector.get("resource")));
    // The time is decimal text of nanoseconds, so a double cannot lose its digits.
    long nanos = Long.parseLong((String) Objects.requireNonNull(record.get("timeUnixNano")));
    String body;
    if (record.get("bodyUtf16") instanceof List<?> units) {
      char[] chars = new char[units.size()];
      for (int index = 0; index < chars.length; index++) {
        chars[index] = (char) ((Number) Objects.requireNonNull(units.get(index))).intValue();
      }
      body = new String(chars);
    } else {
      body = (String) Objects.requireNonNull(record.get("body"));
    }
    List<Map.Entry<String, @Nullable Object>> attributes = new ArrayList<>();
    for (Map<String, @Nullable Object> attribute : list(record.get("attributes"))) {
      String type = (String) Objects.requireNonNull(attribute.get("type"));
      attributes.add(
          new AbstractMap.SimpleImmutableEntry<>(
              (String) Objects.requireNonNull(attribute.get("key")),
              attributeValue(type, attribute.get("value"))));
    }
    byte[] line =
        StdoutLog.encode(
            Math.floorDiv(nanos, 1_000_000L),
            StdoutLog.Severity.valueOf(
                ((String) Objects.requireNonNull(record.get("severity")))
                    .toUpperCase(java.util.Locale.ROOT)),
            (String) record.get("eventName"),
            body,
            attributes,
            (String) Objects.requireNonNull(resource.get("service.name")),
            (String) Objects.requireNonNull(resource.get("telemetry.sdk.language")));
    String expected = (String) Objects.requireNonNull(vector.get("expected"));
    assertArrayEquals(
        expected.getBytes(StandardCharsets.UTF_8),
        line,
        () -> "got " + new String(line, StandardCharsets.UTF_8));
  }

  /**
   * A direct check of the UTF-16 rules. The vector file holds a lone surrogate as numbers, so this
   * test also checks the bytes of a valid pair and of a pair in the wrong order.
   */
  @Test
  void writesASurrogatePairAsOneCharacterAndALoneSurrogateAsAnEscape() {
    String pair = new String(new char[] {'a', 0xd83d, 0xde00, 'b'});
    byte[] line =
        StdoutLog.encode(
            0, StdoutLog.Severity.INFO, null, pair, List.of(), "service", StdoutLog.LANGUAGE);
    String text = new String(line, StandardCharsets.UTF_8);
    assertTrue(text.contains("\"body\":\"a\ud83d\ude00b\""), text);
    byte[] emoji = {(byte) 0xf0, (byte) 0x9f, (byte) 0x98, (byte) 0x80};
    assertEquals(1, occurrences(line, emoji), "one UTF-8 character of four bytes");
    assertFalse(text.contains("\\ud83d"), text);

    String reversed = new String(new char[] {0xde00, 0xd83d});
    String escaped =
        new String(
            StdoutLog.encode(
                0,
                StdoutLog.Severity.INFO,
                null,
                reversed,
                List.of(),
                "service",
                StdoutLog.LANGUAGE),
            StandardCharsets.UTF_8);
    assertTrue(escaped.contains("\"body\":\"\\ude00\\ud83d\""), escaped);

    String lone = new String(new char[] {'x', 0xd800});
    String loneLine =
        new String(
            StdoutLog.encode(
                0,
                StdoutLog.Severity.INFO,
                null,
                "body",
                List.of(Map.entry(lone, 1L)),
                "service",
                StdoutLog.LANGUAGE),
            StandardCharsets.UTF_8);
    assertTrue(loneLine.contains("\"attributes\":{\"x\\ud800\":1}"), loneLine);
  }

  private static int occurrences(byte[] haystack, byte[] needle) {
    int count = 0;
    for (int start = 0; start + needle.length <= haystack.length; start++) {
      boolean match = true;
      for (int index = 0; index < needle.length && match; index++) {
        match = haystack[start + index] == needle[index];
      }
      if (match) {
        count++;
      }
    }
    return count;
  }

  @Test
  void sortsKeysByCodePointAndNotByUtf16CodeUnit() {
    String astral = "k\ud83d\ude00";
    String bmp = "k\uff61";
    assertTrue(astral.compareTo(bmp) < 0, "UTF-16 order puts U+1F600 first");
    assertTrue(StdoutLog.compareCodePoints(bmp, astral) < 0, "code point order puts U+FF61 first");
    List<Map.Entry<String, Long>> attributes = List.of(Map.entry(astral, 1L), Map.entry(bmp, 2L));
    String line =
        new String(
            StdoutLog.encode(
                0, StdoutLog.Severity.INFO, null, "b", attributes, "s", StdoutLog.LANGUAGE),
            StandardCharsets.UTF_8);
    assertTrue(line.contains("{\"k\uff61\":2,\"k\ud83d\ude00\":1}"), line);
  }

  @Test
  void writesAUuidAsLowercaseText() {
    java.util.UUID id = java.util.UUID.fromString("0193B3F2-7C1E-7D2A-9F00-5A1B2C3D4E5F");
    String line =
        new String(
            StdoutLog.encode(
                0,
                StdoutLog.Severity.INFO,
                null,
                "b",
                List.of(Map.entry("id", id)),
                "s",
                StdoutLog.LANGUAGE),
            StandardCharsets.UTF_8);
    assertTrue(line.contains("{\"id\":\"0193b3f2-7c1e-7d2a-9f00-5a1b2c3d4e5f\"}"), line);
  }

  @Test
  void readsEachLevelAndServiceNameCase() throws IOException {
    Map<String, @Nullable Object> file = readJson("environment.json");
    for (Map<String, @Nullable Object> level : list(file.get("levels"))) {
      String value = (String) level.get("value");
      if (level.containsKey("error")) {
        IllegalStateException error =
            assertThrows(
                IllegalStateException.class,
                () -> StdoutLog.threshold(value),
                String.valueOf(level.get("id")));
        assertEquals(level.get("error"), error.getMessage());
      } else {
        Object threshold = level.get("threshold");
        int expected = threshold == null ? StdoutLog.OFF : ((Number) threshold).intValue();
        assertEquals(expected, StdoutLog.threshold(value), String.valueOf(level.get("id")));
      }
    }
    Map<String, @Nullable Object> languages =
        Objects.requireNonNull(Json.object(file.get("languages")));
    assertEquals(StdoutLog.LANGUAGE, languages.get("jvm"));
    for (Map<String, @Nullable Object> name : list(file.get("serviceNames"))) {
      String expected =
          ((String) Objects.requireNonNull(name.get("expected")))
              .replace("<language>", StdoutLog.LANGUAGE);
      assertEquals(expected, StdoutLog.serviceName((String) name.get("value")));
    }
  }

  // ---------------------------------------------------------------------------------------------
  // The writer

  /** An output that records each line, and can fail at a chosen call. */
  private static final class FakeOutput implements StdoutLogWriter.Output {
    final List<String> lines = new CopyOnWriteArrayList<>();
    final AtomicInteger calls = new AtomicInteger();
    final int failAt;
    final @Nullable Exception failure;

    FakeOutput(int failAt, @Nullable Exception failure) {
      this.failAt = failAt;
      this.failure = failure;
    }

    FakeOutput() {
      this(-1, null);
    }

    @Override
    public void write(byte[] line) throws IOException {
      int call = calls.incrementAndGet();
      if (call == failAt && failure != null) {
        if (failure instanceof IOException io) {
          throw io;
        }
        throw (RuntimeException) failure;
      }
      lines.add(new String(line, StandardCharsets.UTF_8));
    }
  }

  private static byte[] line(String text) {
    return (text + "\n").getBytes(StandardCharsets.UTF_8);
  }

  /** [closed output] */
  @Test
  void aBrokenPipeTurnsOffTheRouteWithOneReport() {
    FakeOutput output = new FakeOutput(2, new IOException("Broken pipe"));
    List<String> reports = new CopyOnWriteArrayList<>();
    StdoutLogWriter writer = new StdoutLogWriter(output, reports::add);
    writer.write(line("one"));
    writer.write(line("two"));
    assertTrue(writer.closed());
    for (int index = 0; index < 5; index++) {
      writer.write(line("later"));
    }
    assertEquals(2, output.calls.get(), "the writer calls the output no more");
    assertEquals(List.of("one\n"), output.lines);
    assertEquals(List.of(StdoutLogWriter.CLOSED_REPORT), reports);
  }

  /** [io exception message] */
  @Test
  void onlyTheMessagesOfAClosedOutputTurnOffTheRoute() {
    assertTrue(StdoutLogWriter.closedOutput("Broken pipe"));
    assertTrue(StdoutLogWriter.closedOutput("Bad file descriptor"));
    assertFalse(StdoutLogWriter.closedOutput("Input/output error"));
    assertFalse(StdoutLogWriter.closedOutput("No space left on device"));
    assertFalse(StdoutLogWriter.closedOutput(null));

    FakeOutput badDescriptor = new FakeOutput(1, new IOException("Bad file descriptor"));
    StdoutLogWriter closed = new StdoutLogWriter(badDescriptor, message -> {});
    closed.write(line("one"));
    assertTrue(closed.closed());

    FakeOutput io = new FakeOutput(1, new IOException("Input/output error"));
    List<String> reports = new CopyOnWriteArrayList<>();
    StdoutLogWriter open = new StdoutLogWriter(io, reports::add);
    open.write(line("lost"));
    open.write(line("kept"));
    assertFalse(open.closed());
    assertEquals(List.of("kept\n"), io.lines);
    assertEquals(
        List.of("Workhorse could not write a log record to standard output (Input/output error)"),
        reports);
  }

  /**
   * [closed descriptor]: {@code System.out.close()} closes descriptor 1, and the write fails with
   * {@code Stream Closed}. The writer then finds the descriptor not valid and turns off the route
   * with one report. The same message on a valid descriptor drops only that line.
   */
  @Test
  void aFailureOnAClosedDescriptorTurnsOffTheRouteWithOneReport() {
    FakeOutput output = new FakeOutput(1, new IOException("Stream Closed"));
    List<String> reports = new CopyOnWriteArrayList<>();
    StdoutLogWriter writer = new StdoutLogWriter(output, reports::add, () -> false);
    writer.write(line("one"));
    writer.write(line("two"));
    assertTrue(writer.closed());
    assertEquals(1, output.calls.get(), "the writer calls the output no more");
    assertEquals(List.of(StdoutLogWriter.CLOSED_REPORT), reports);

    FakeOutput valid = new FakeOutput(1, new IOException("Stream Closed"));
    StdoutLogWriter open = new StdoutLogWriter(valid, message -> {}, () -> true);
    open.write(line("lost"));
    open.write(line("kept"));
    assertFalse(open.closed());
    assertEquals(List.of("kept\n"), valid.lines);
  }

  /** [other error] */
  @Test
  void anotherErrorDropsOnlyThatLineAndReportsOnce() {
    // Fails at the first call only. A second failure would be reported no more.
    FakeOutput output = new FakeOutput(1, new IOException("No space left on device"));
    List<String> reports = new CopyOnWriteArrayList<>();
    StdoutLogWriter writer = new StdoutLogWriter(output, reports::add);
    writer.write(line("dropped"));
    writer.write(line("next"));
    assertEquals(List.of("next\n"), output.lines);
    assertEquals(1, reports.size());

    StdoutLogWriter always =
        new StdoutLogWriter(
            bytes -> {
              throw new IOException("No space left on device");
            },
            reports::add);
    always.write(line("a"));
    always.write(line("b"));
    assertEquals(2, reports.size(), "each writer reports its first failure once");
  }

  /** [no throw] */
  @Test
  void anUnexpectedErrorOfTheOutputNeverReachesTheCaller() {
    List<String> reports = new CopyOnWriteArrayList<>();
    StdoutLogWriter writer =
        new StdoutLogWriter(
            bytes -> {
              throw new IllegalStateException("unexpected");
            },
            message -> {
              reports.add(message);
              throw new IllegalStateException("the report failed too");
            });
    writer.write(line("one"));
    writer.write(line("two"));
    assertFalse(writer.closed());
    assertEquals(1, reports.size());
    assertTrue(reports.get(0).contains("java.lang.IllegalStateException"), reports.get(0));
  }

  /** [no mixed lines] */
  @Test
  void twoThreadsGiveCompleteLines() throws InterruptedException {
    StringBuilder stream = new StringBuilder();
    // The output writes each line in two parts, so a write without the lock mixes lines.
    StdoutLogWriter writer =
        new StdoutLogWriter(
            bytes -> {
              String text = new String(bytes, StandardCharsets.UTF_8);
              int half = text.length() / 2;
              synchronized (stream) {
                stream.append(text, 0, half);
              }
              java.util.concurrent.locks.LockSupport.parkNanos(1_000);
              synchronized (stream) {
                stream.append(text, half, text.length());
              }
            },
            message -> {});
    int count = 10_000;
    CountDownLatch start = new CountDownLatch(1);
    List<Thread> threads = new ArrayList<>();
    for (String name : List.of("a", "b")) {
      threads.add(
          Thread.ofPlatform()
              .start(
                  () -> {
                    try {
                      start.await();
                    } catch (InterruptedException error) {
                      return;
                    }
                    for (int index = 0; index < count; index++) {
                      writer.write(line("{\"thread\":\"" + name + "\",\"index\":" + index + "}"));
                    }
                  }));
    }
    start.countDown();
    for (Thread thread : threads) {
      thread.join();
    }
    String[] lines = stream.toString().split("\n", -1);
    assertEquals(2 * count + 1, lines.length);
    assertEquals("", lines[lines.length - 1]);
    int[] next = new int[2];
    for (int index = 0; index < lines.length - 1; index++) {
      String text = lines[index];
      assertTrue(text.matches("\\{\"thread\":\"[ab]\",\"index\":\\d+}"), text);
      int thread = text.charAt(11) == 'a' ? 0 : 1;
      assertEquals(
          "{\"thread\":\"" + "ab".charAt(thread) + "\",\"index\":" + next[thread] + "}", text);
      next[thread]++;
    }
  }

  /** A write from code that the output calls must not wait or split the line of the outer write. */
  @Test
  void aWriteFromInsideTheOutputIsDroppedAndDoesNotWait() {
    List<String> written = new ArrayList<>();
    StdoutLogWriter[] self = new StdoutLogWriter[1];
    StdoutLogWriter writer =
        new StdoutLogWriter(
            bytes -> {
              written.add("start:" + new String(bytes, StandardCharsets.UTF_8));
              // A logging bridge or an exporter callback writes a record on the same thread.
              self[0].write(line("inner"));
              written.add("end");
            },
            message -> {});
    self[0] = writer;
    writer.write(line("outer"));
    assertEquals(List.of("start:outer\n", "end"), written);
    assertFalse(writer.closed());
  }

  // ---------------------------------------------------------------------------------------------
  // The sink

  /** A telemetry that records log records, and whose logs bridge a test turns on and off. */
  private static final class FakeTelemetry implements Telemetry {
    volatile boolean configured;
    final List<String> logs = new CopyOnWriteArrayList<>();

    @Override
    public @Nullable Map<String, String> injectTraceContext() {
      return null;
    }

    @Override
    public @Nullable Object currentContext() {
      return null;
    }

    @Override
    public TelemetrySpan span(
        String name, Map<String, ? extends @Nullable Object> attributes, @Nullable Object parent) {
      return TelemetrySpan.NOOP;
    }

    @Override
    public TelemetrySpan consumerSpan(
        String name,
        Map<String, ? extends @Nullable Object> attributes,
        @Nullable Object traceContext) {
      return TelemetrySpan.NOOP;
    }

    @Override
    public void add(
        Instrument instrument, double amount, Map<String, ? extends @Nullable Object> attributes) {}

    @Override
    public void record(
        Instrument instrument, double amount, Map<String, ? extends @Nullable Object> attributes) {}

    @Override
    public boolean logEnabled(Severity severity) {
      return configured;
    }

    @Override
    public void log(
        Severity severity,
        @Nullable String event,
        String body,
        Map<String, ? extends @Nullable Object> attributes) {
      logs.add(severity + " " + event);
    }

    @Override
    public boolean logsConfigured() {
      return configured;
    }
  }

  /** A {@code System.Logger} that records each message. */
  private static final class RecordingLogger implements System.Logger {
    final List<String> messages = new CopyOnWriteArrayList<>();

    @Override
    public String getName() {
      return "recording";
    }

    @Override
    public boolean isLoggable(Level level) {
      return true;
    }

    @Override
    public void log(
        Level level,
        java.util.@Nullable ResourceBundle bundle,
        @Nullable String message,
        @Nullable Throwable thrown) {
      messages.add(level + " " + message);
    }

    @Override
    public void log(
        Level level,
        java.util.@Nullable ResourceBundle bundle,
        @Nullable String format,
        @Nullable Object... parameters) {
      messages.add(level + " " + format);
    }
  }

  private static UnaryOperator<@Nullable String> environment(@Nullable String level) {
    Map<String, String> values = new LinkedHashMap<>();
    if (level != null) {
      values.put("WORKHORSE_LOG_LEVEL", level);
    }
    return values::get;
  }

  private static final class Sink {
    final FakeOutput output = new FakeOutput();
    final StdoutLogWriter writer = new StdoutLogWriter(output, message -> {});
    final AtomicInteger encodes = new AtomicInteger();
    final WorkerLogSink sink;

    Sink(System.@Nullable Logger logger, Telemetry telemetry, int threshold) {
      sink =
          new WorkerLogSink(
              logger,
              telemetry,
              threshold,
              "unknown_service:java",
              () -> writer,
              () -> {
                // The clock is read only when a line is encoded.
                encodes.incrementAndGet();
                return 1_796_890_530_123L;
              });
    }
  }

  /** [no logger] */
  @Test
  void aRecordWithoutALoggerGoesToStandardOutputOnly() {
    FakeTelemetry telemetry = new FakeTelemetry();
    Sink sink = new Sink(null, telemetry, StdoutLog.threshold(null));
    sink.sink.log(
        System.Logger.Level.INFO, "workhorse.worker.started", "Worker started", Map.of("k", 1L));
    assertEquals(WorkerLogSink.Route.STDOUT, sink.sink.route());
    assertEquals(
        List.of(
            "{\"timestamp\":\"2026-12-10T08:15:30.123Z\",\"observedTimestamp\":"
                + "\"2026-12-10T08:15:30.123Z\",\"severityText\":\"INFO\",\"severityNumber\":9,"
                + "\"eventName\":\"workhorse.worker.started\",\"body\":\"Worker started\","
                + "\"attributes\":{\"k\":1},\"resource\":{\"service.name\":\"unknown_service:java\","
                + "\"telemetry.sdk.language\":\"java\"},\"scope\":{\"name\":\"workhorse\"}}\n"),
        sink.output.lines);
    assertEquals(List.of(), telemetry.logs);
  }

  /** [logger wins], [logger and OpenTelemetry] */
  @Test
  void theLoggerWinsAlsoOverOpenTelemetry() {
    FakeTelemetry telemetry = new FakeTelemetry();
    telemetry.configured = true;
    RecordingLogger logger = new RecordingLogger();
    Sink sink = new Sink(logger, telemetry, StdoutLog.threshold("debug"));
    sink.sink.log(System.Logger.Level.INFO, "workhorse.worker.started", "Worker started", Map.of());
    assertEquals(WorkerLogSink.Route.SYSTEM_LOGGER, sink.sink.route());
    assertEquals(
        List.of("INFO Worker started {event.name=workhorse.worker.started}"), logger.messages);
    assertEquals(List.of(), telemetry.logs);
    assertEquals(List.of(), sink.output.lines);
  }

  /** A {@code System.Logger} gets the text, and the attributes as its one parameter. */
  @Test
  void theLoggerGetsTheAttributesAsItsOneParameter() {
    List<@Nullable Object> parameters = new CopyOnWriteArrayList<>();
    List<String> formats = new CopyOnWriteArrayList<>();
    System.Logger logger =
        new System.Logger() {
          @Override
          public String getName() {
            return "parameters";
          }

          @Override
          public boolean isLoggable(Level level) {
            return true;
          }

          @Override
          public void log(
              Level level,
              java.util.@Nullable ResourceBundle bundle,
              @Nullable String message,
              @Nullable Throwable thrown) {
            formats.add("thrown " + message);
          }

          @Override
          public void log(
              Level level,
              java.util.@Nullable ResourceBundle bundle,
              @Nullable String format,
              @Nullable Object... values) {
            formats.add(level + " " + format);
            parameters.addAll(java.util.Arrays.asList(values));
          }
        };
    Sink sink = new Sink(logger, new FakeTelemetry(), StdoutLog.threshold(null));
    sink.sink.log(
        System.Logger.Level.DEBUG,
        "workhorse.handler.registered",
        "Task handler registered",
        Map.of("workhorse.task.type", "email.send"));
    assertEquals(
        List.of(
            "DEBUG Task handler registered {event.name=workhorse.handler.registered,"
                + " workhorse.task.type=email.send}"),
        formats);
    assertEquals(1, parameters.size());
    Map<?, ?> attributes = (Map<?, ?>) Objects.requireNonNull(parameters.get(0));
    assertEquals(
        List.of("event.name", "workhorse.task.type"), new ArrayList<>(attributes.keySet()));
    assertEquals("email.send", attributes.get("workhorse.task.type"));
    assertThrows(UnsupportedOperationException.class, () -> attributes.clear());
  }

  /** [late registration] */
  @Test
  void aLogsBridgeThatAppearsAfterTheSinkGetsTheNextRecord() {
    FakeTelemetry telemetry = new FakeTelemetry();
    Sink sink = new Sink(null, telemetry, StdoutLog.threshold(null));
    sink.sink.log(System.Logger.Level.INFO, "workhorse.worker.started", "Worker started", Map.of());
    telemetry.configured = true;
    sink.sink.log(System.Logger.Level.INFO, "workhorse.worker.stopped", "Worker stopped", Map.of());
    assertEquals(1, sink.output.lines.size());
    assertTrue(sink.output.lines.get(0).contains("workhorse.worker.started"));
    assertEquals(List.of("INFO workhorse.worker.stopped"), telemetry.logs);
  }

  /** [reporter severity]: an error record is WARN on standard output, also at the warn level. */
  @Test
  void anErrorRecordIsAWarnRecordOnStandardOutput() {
    FakeTelemetry telemetry = new FakeTelemetry();
    Sink sink = new Sink(null, telemetry, StdoutLog.threshold("warn"));
    sink.sink.log(System.Logger.Level.INFO, "workhorse.worker.started", "Worker started", Map.of());
    sink.sink.log(
        System.Logger.Level.ERROR,
        "workhorse.worker.reporter_failed",
        "Workhorse worker registration_error reporter failed",
        Map.of());
    assertEquals(1, sink.output.lines.size());
    String line = sink.output.lines.get(0);
    assertTrue(line.contains("\"severityText\":\"WARN\",\"severityNumber\":13"), line);
    assertTrue(line.contains("workhorse.worker.reporter_failed"), line);
    assertEquals(1, sink.encodes.get(), "a record below the threshold costs no encode");

    telemetry.configured = true;
    sink.sink.log(System.Logger.Level.ERROR, "workhorse.worker.run_failed", "b", Map.of());
    assertEquals(List.of("WARN workhorse.worker.run_failed"), telemetry.logs);
  }

  /** [closed output]: after the route is off, a record costs no encode. */
  @Test
  void aClosedRouteCostsNoEncode() {
    FakeTelemetry telemetry = new FakeTelemetry();
    FakeOutput output = new FakeOutput(1, new IOException("Broken pipe"));
    StdoutLogWriter writer = new StdoutLogWriter(output, message -> {});
    AtomicInteger encodes = new AtomicInteger();
    WorkerLogSink sink =
        new WorkerLogSink(
            null, telemetry, 5, "s", () -> writer, () -> (long) encodes.incrementAndGet());
    sink.log(System.Logger.Level.INFO, "workhorse.worker.started", "b", Map.of());
    assertTrue(writer.closed());
    assertFalse(sink.enabled(System.Logger.Level.WARNING));
    for (int index = 0; index < 3; index++) {
      sink.log(System.Logger.Level.WARNING, "workhorse.worker.stopped", "b", Map.of());
    }
    assertEquals(1, encodes.get());
    assertEquals(1, output.calls.get());
  }

  @Test
  void offWritesNothingAndAnInvalidLevelStopsTheSinkAlsoWithALogger() {
    FakeTelemetry telemetry = new FakeTelemetry();
    Sink off = new Sink(null, telemetry, StdoutLog.threshold("OFF"));
    off.sink.log(System.Logger.Level.ERROR, "workhorse.worker.run_failed", "b", Map.of());
    assertEquals(List.of(), off.output.lines);
    assertEquals(0, off.encodes.get());

    IllegalStateException error =
        assertThrows(
            IllegalStateException.class,
            () -> WorkerLogSink.create(new RecordingLogger(), telemetry, environment("warning")));
    assertEquals(StdoutLog.LEVEL_ERROR, error.getMessage());
  }

  @Test
  void aRecordWithoutAnEventNameHasNoEventNameKey() {
    Sink sink = new Sink(null, new FakeTelemetry(), StdoutLog.threshold(null));
    sink.sink.log(
        System.Logger.Level.WARNING,
        null,
        "Cancellation callback failed",
        Collections.singletonMap("error.type", "java.lang.IllegalStateException"));
    String line = sink.output.lines.get(0);
    assertFalse(line.contains("eventName"), line);
    assertTrue(line.contains("\"body\":\"Cancellation callback failed\""), line);
  }
}
