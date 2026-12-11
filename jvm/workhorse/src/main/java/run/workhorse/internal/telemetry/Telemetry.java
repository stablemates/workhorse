package run.workhorse.internal.telemetry;

import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Spans, metrics, log records, and W3C trace context for the queue and the worker. The counterpart
 * of Ruby's {@code Telemetry} module and Python's {@code _telemetry}.
 *
 * <p>No signature names an OpenTelemetry type, so the queue and the worker load without the
 * optional API. {@link #global} reads the current {@code GlobalOpenTelemetry} instance at each use
 * when the API is on the class path, and installs none. It is {@link #NOOP} without the API.
 *
 * <p>A provider, an instrument, or a span that throws never reaches the caller, because telemetry
 * must not change the result of the operation that it observes. The signal is lost. A failed span
 * start gives {@link TelemetrySpan#NOOP}.
 */
public interface Telemetry {
  /** The instrumentation scope name of every tracer and meter. */
  String INSTRUMENTATION_NAME = "workhorse";

  /** The largest trace context PostgreSQL stores, in UTF-8 bytes of its JSON. */
  int MAX_TRACE_CONTEXT_BYTES = 1_024;

  /** The most attributes Workhorse sets on one span. */
  int TRACE_ATTRIBUTE_COUNT_LIMIT = 8;

  /** Telemetry that records nothing and loads no OpenTelemetry class. */
  Telemetry NOOP =
      new Telemetry() {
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
            String name,
            Map<String, ? extends @Nullable Object> attributes,
            @Nullable Object parent) {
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
            Instrument instrument,
            double amount,
            Map<String, ? extends @Nullable Object> attributes) {}

        @Override
        public void record(
            Instrument instrument,
            double amount,
            Map<String, ? extends @Nullable Object> attributes) {}

        @Override
        public boolean logEnabled(Severity severity) {
          return false;
        }

        @Override
        public void log(
            Severity severity,
            @Nullable String event,
            String body,
            Map<String, ? extends @Nullable Object> attributes) {}
      };

  /**
   * The severity of a log record, as the TypeScript {@code logDebug}, {@code logInfo}, and {@code
   * logWarn} set it.
   */
  enum Severity {
    DEBUG,
    INFO,
    WARN
  }

  /**
   * The telemetry of {@code GlobalOpenTelemetry} when the OpenTelemetry API is on the class path,
   * or {@link #NOOP}.
   */
  static Telemetry global() {
    return GlobalHolder.GLOBAL;
  }

  /**
   * The current W3C trace context as a carrier, or {@code null} without OpenTelemetry, without a
   * valid current span, or when PostgreSQL would measure its JSON as larger than {@link
   * #MAX_TRACE_CONTEXT_BYTES}.
   */
  @Nullable Map<String, String> injectTraceContext();

  /**
   * The OpenTelemetry context current on this thread, as an opaque value for {@link #span} on
   * another thread, or {@code null} without OpenTelemetry.
   */
  @Nullable Object currentContext();

  /**
   * Starts an internal span and makes it current on this thread. The parent is {@code parent}, from
   * {@link #currentContext}, or the current context when {@code parent} is {@code null}.
   */
  TelemetrySpan span(
      String name, Map<String, ? extends @Nullable Object> attributes, @Nullable Object parent);

  /** Starts an internal span whose parent is the current context. */
  default TelemetrySpan span(String name, Map<String, ? extends @Nullable Object> attributes) {
    return span(name, attributes, null);
  }

  /**
   * Starts a consumer span for a claimed task and makes it current on this thread.
   *
   * <p>A claimed task descends only from the trace that its enqueue stored. A span that is current
   * where the worker runs is unrelated to the task. So the parent is the stored {@code
   * traceContext} carrier, and a task without one starts a new trace.
   */
  TelemetrySpan consumerSpan(
      String name,
      Map<String, ? extends @Nullable Object> attributes,
      @Nullable Object traceContext);

  /** Adds {@code amount} to a counter. */
  void add(
      Instrument instrument, double amount, Map<String, ? extends @Nullable Object> attributes);

  /**
   * Counts one {@code cancel_v1} result by its durable {@code status}. The queue and the dashboard
   * backend call this after PostgreSQL made the cancellation durable, so a meter that throws never
   * reaches the caller and the count is lost.
   */
  default void countCancellation(String status) {
    try {
      add(Instrument.TASKS_CANCELLATION, 1, Map.of(Names.CANCELLATION_STATUS, status));
    } catch (RuntimeException ignored) {
      // The meter failed. The cancel result does not change.
    }
  }

  /**
   * Adds {@code count} redrive results of one durable {@code status}. The admin calls this after
   * PostgreSQL made the redrive durable, so a meter that throws never reaches the caller and the
   * count is lost. A count of zero adds nothing, as in TypeScript.
   */
  default void countRedrive(String status, long count) {
    if (count <= 0) {
      return;
    }
    try {
      // A page holds at most 1000 rows, so the double holds the count exactly.
      add(Instrument.TASKS_REDRIVE, (double) count, Map.of(Names.REDRIVE_STATUS, status));
    } catch (RuntimeException ignored) {
      // The meter failed. The redrive result does not change.
    }
  }

  /** Records {@code amount} in a histogram. */
  void record(
      Instrument instrument, double amount, Map<String, ? extends @Nullable Object> attributes);

  /**
   * Whether a log record of {@code severity} can reach a logger in the current context. A caller
   * checks this before it builds the attributes of a record, so a disabled logger costs no work.
   */
  boolean logEnabled(Severity severity);

  /**
   * Emits one log record in the current context, as the TypeScript OpenTelemetry adapter emits
   * {@code emitLog}. It sets the event name, the severity, the severity text, and the body. An
   * {@code event} that is not in {@link Names#LOG_EVENTS} emits nothing, because the catalogue
   * governs the event names. A {@code null} {@code event} emits a record without an event name. A
   * logger that throws never reaches the caller, because a log record must not change the result of
   * the operation that it observes.
   */
  void log(
      Severity severity,
      @Nullable String event,
      String body,
      Map<String, ? extends @Nullable Object> attributes);

  /**
   * Whether the OpenTelemetry instance has a logs bridge other than {@code LoggerProvider.noop()}
   * at this call (ADR 0131, section 3.1). The worker log sink then sends a worker record to
   * OpenTelemetry and not to standard output. A check that fails is {@code false}.
   */
  default boolean logsConfigured() {
    return false;
  }
}
