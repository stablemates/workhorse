package run.workhorse.internal.telemetry;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.ResourceBundle;
import java.util.function.LongSupplier;
import java.util.function.Supplier;
import java.util.function.UnaryOperator;
import org.jspecify.annotations.Nullable;

/**
 * The log sink of one worker (ADR 0131, section 3). The worker gives each worker record to it, and
 * the sink selects one destination for each record, in this order:
 *
 * <ol>
 *   <li>The {@code System.Logger} of {@code Worker.Builder.logger}, when the application called it.
 *   <li>OpenTelemetry, when the OpenTelemetry instance of the worker telemetry has a logs bridge.
 *       The sink reads the instance for each record, so an application can register {@code
 *       GlobalOpenTelemetry} after it builds the worker.
 *   <li>Standard output, as one JSON line, at or above the {@code WORKHORSE_LOG_LEVEL} threshold.
 * </ol>
 *
 * <p>A record goes to one destination only. A failure of a destination never reaches the caller,
 * because a log record must not change a claim, a settlement, or a handler run.
 */
public final class WorkerLogSink {
  /** The destination of one record. */
  public enum Route {
    SYSTEM_LOGGER,
    OPEN_TELEMETRY,
    STDOUT
  }

  private final System.@Nullable Logger logger;
  private final Telemetry telemetry;
  private final int threshold;
  private final String serviceName;
  private final Supplier<StdoutLogWriter> writer;
  private final LongSupplier clock;

  WorkerLogSink(
      System.@Nullable Logger logger,
      Telemetry telemetry,
      int threshold,
      String serviceName,
      Supplier<StdoutLogWriter> writer,
      LongSupplier clock) {
    this.logger = logger;
    this.telemetry = telemetry;
    this.threshold = threshold;
    this.serviceName = serviceName;
    this.writer = writer;
    this.clock = clock;
  }

  /**
   * The sink of a worker. {@code environment} gives the value of an environment variable. The sink
   * reads {@code WORKHORSE_LOG_LEVEL} also when the worker has a logger, so a mistake in the value
   * is never silent.
   *
   * @param logger the logger of {@code Worker.Builder.logger}, or {@code null}
   * @throws IllegalStateException if {@code WORKHORSE_LOG_LEVEL} is not valid
   */
  public static WorkerLogSink create(
      System.@Nullable Logger logger,
      Telemetry telemetry,
      UnaryOperator<@Nullable String> environment) {
    return create(logger, telemetry, environment, StdoutLogWriter::process);
  }

  /** {@link #create} with another writer, for tests. */
  public static WorkerLogSink create(
      System.@Nullable Logger logger,
      Telemetry telemetry,
      UnaryOperator<@Nullable String> environment,
      Supplier<StdoutLogWriter> writer) {
    int threshold = StdoutLog.threshold(environment.apply("WORKHORSE_LOG_LEVEL"));
    String serviceName = StdoutLog.serviceName(environment.apply("OTEL_SERVICE_NAME"));
    return new WorkerLogSink(
        logger, telemetry, threshold, serviceName, writer, System::currentTimeMillis);
  }

  /** The destination of the next record. */
  public Route route() {
    if (logger != null) {
      return Route.SYSTEM_LOGGER;
    }
    return telemetry.logsConfigured() ? Route.OPEN_TELEMETRY : Route.STDOUT;
  }

  /**
   * Whether a record of {@code level} can reach its destination. A caller checks this before it
   * builds the attributes of a record, so a record that no destination takes costs no work.
   */
  public boolean enabled(System.Logger.Level level) {
    try {
      return enabled(route(), level);
    } catch (RuntimeException ignored) {
      return false;
    }
  }

  private boolean enabled(Route route, System.Logger.Level level) {
    return switch (route) {
      case SYSTEM_LOGGER -> logger != null && logger.isLoggable(level);
      case OPEN_TELEMETRY -> telemetry.logEnabled(severity(level));
      case STDOUT -> StdoutLog.Severity.of(level).number() >= threshold && !writer.get().closed();
    };
  }

  /**
   * Writes one record to its destination. {@code fields} are the attributes in their order. A
   * record without an event name has a {@code null} {@code event}.
   */
  public void log(
      System.Logger.Level level,
      @Nullable String event,
      String body,
      Map<String, ? extends @Nullable Object> fields) {
    try {
      write(route(), level, event, body, fields);
    } catch (RuntimeException ignored) {
      // The destination failed, and the record is lost.
    }
  }

  /**
   * Writes one record whose attributes cost work to build. The sink selects the destination and
   * checks the level of this record in one call, and calls {@code fields} only when the destination
   * takes the record. A caller that writes a batch of records calls this for each record, so a
   * logger that the application registers during the batch gets the next record.
   */
  public void log(
      System.Logger.Level level,
      @Nullable String event,
      String body,
      Supplier<? extends Map<String, ? extends @Nullable Object>> fields) {
    try {
      Route route = route();
      if (enabled(route, level)) {
        write(route, level, event, body, fields.get());
      }
    } catch (RuntimeException ignored) {
      // The destination failed, and the record is lost.
    }
  }

  private void write(
      Route route,
      System.Logger.Level level,
      @Nullable String event,
      String body,
      Map<String, ? extends @Nullable Object> fields) {
    switch (route) {
      case SYSTEM_LOGGER -> systemLogger(level, event, body, fields);
      case OPEN_TELEMETRY -> telemetry.log(severity(level), event, body, fields);
      case STDOUT -> stdout(level, event, body, fields);
    }
  }

  /**
   * Writes one record to the {@code System.Logger} of the application. The text is the body and the
   * attributes, for example {@code Worker paused locally {event.name=workhorse.worker.paused,
   * workhorse.worker.id=w1}}. The one parameter is the map of the attributes, with {@code
   * event.name} first, so a logger that reads parameters gets the attributes as data. The sink adds
   * no placeholder such as {@code {0}} to the text, so a logger that formats the text with its
   * parameters writes it unchanged.
   */
  private void systemLogger(
      System.Logger.Level level,
      @Nullable String event,
      String body,
      Map<String, ? extends @Nullable Object> fields) {
    System.Logger target = logger;
    if (target == null || !target.isLoggable(level)) {
      return;
    }
    Map<String, @Nullable Object> logged = new LinkedHashMap<>();
    if (event != null) {
      logged.put("event.name", event);
    }
    logged.putAll(fields);
    Map<String, @Nullable Object> attributes = Collections.unmodifiableMap(logged);
    target.log(level, (ResourceBundle) null, body + " " + attributes, attributes);
  }

  private void stdout(
      System.Logger.Level level,
      @Nullable String event,
      String body,
      Map<String, ? extends @Nullable Object> fields) {
    // The severity maps before the threshold check, so an error record is a WARN record.
    StdoutLog.Severity severity = StdoutLog.Severity.of(level);
    if (severity.number() < threshold) {
      return;
    }
    StdoutLogWriter target = writer.get();
    if (target.closed()) {
      return;
    }
    byte[] line =
        StdoutLog.encode(
            clock.getAsLong(),
            severity,
            event,
            body,
            fields.entrySet(),
            serviceName,
            StdoutLog.LANGUAGE);
    target.write(line);
  }

  /** The OpenTelemetry severity of a {@code System.Logger} level. */
  private static Telemetry.Severity severity(System.Logger.Level level) {
    return switch (level) {
      case ALL, TRACE, DEBUG -> Telemetry.Severity.DEBUG;
      case INFO -> Telemetry.Severity.INFO;
      case WARNING, ERROR, OFF -> Telemetry.Severity.WARN;
    };
  }
}
