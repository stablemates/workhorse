package run.workhorse.spring;

import java.text.MessageFormat;
import java.util.Map;
import java.util.ResourceBundle;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.spi.LoggingEventBuilder;

/**
 * The {@code System.Logger} that the starter gives the worker when the context has no {@code
 * OpenTelemetry} bean (ADR 0131, section 3.1). It writes each worker record to the SLF4J logger
 * {@code run.workhorse.Worker}, so the records go to the logging of the application, such as
 * Logback, at their levels.
 *
 * <p>The worker gives each record as its text and, as the one parameter, the map of its attributes
 * with {@code event.name} first ({@code Worker.Builder.logger}). With the fluent API of SLF4J 2,
 * this logger writes the body as the message and each attribute as a key-value pair. Without that
 * API, it writes the text, which names the attributes.
 *
 * <p>Only this class names an SLF4J type. The starter creates it only when SLF4J is on the class
 * path.
 */
final class Slf4jWorkerLogger implements System.Logger {
  /** The name of the SLF4J logger, as the name of the worker class. */
  static final String NAME = "run.workhorse.Worker";

  private static final boolean FLUENT = fluent();

  private final Logger logger;

  private Slf4jWorkerLogger(Logger logger) {
    this.logger = logger;
  }

  /** The logger on the SLF4J logger {@link #NAME}. */
  static System.Logger create() {
    return new Slf4jWorkerLogger(LoggerFactory.getLogger(NAME));
  }

  /** Whether the SLF4J API on the class path has the fluent API of SLF4J 2. */
  private static boolean fluent() {
    try {
      Logger.class.getMethod("atLevel", org.slf4j.event.Level.class);
      LoggingEventBuilder.class.getMethod("addKeyValue", String.class, Object.class);
      return true;
    } catch (NoSuchMethodException | LinkageError error) {
      return false;
    }
  }

  @Override
  public String getName() {
    return NAME;
  }

  @Override
  public boolean isLoggable(Level level) {
    return switch (level) {
      case ALL, TRACE -> logger.isTraceEnabled();
      case DEBUG -> logger.isDebugEnabled();
      case INFO -> logger.isInfoEnabled();
      case WARNING -> logger.isWarnEnabled();
      case ERROR -> logger.isErrorEnabled();
      case OFF -> false;
    };
  }

  @Override
  public void log(
      Level level,
      @Nullable ResourceBundle bundle,
      @Nullable String message,
      @Nullable Throwable thrown) {
    org.slf4j.event.Level target = level(level);
    if (target == null || !isLoggable(level)) {
      return;
    }
    String text = message == null ? "" : message;
    if (FLUENT) {
      LoggingEventBuilder event = logger.atLevel(target).setMessage(text);
      if (thrown != null) {
        event = event.setCause(thrown);
      }
      event.log();
    } else {
      write(target, text, thrown);
    }
  }

  @Override
  public void log(
      Level level,
      @Nullable ResourceBundle bundle,
      @Nullable String format,
      @Nullable Object... parameters) {
    org.slf4j.event.Level target = level(level);
    if (target == null || !isLoggable(level)) {
      return;
    }
    String text = format == null ? "" : format;
    if (parameters != null
        && parameters.length == 1
        && parameters[0] instanceof Map<?, ?> attributes) {
      record(target, text, attributes);
      return;
    }
    if (parameters != null && parameters.length > 0) {
      try {
        text = MessageFormat.format(text, parameters);
      } catch (IllegalArgumentException ignored) {
        // The text is not a pattern, so it stays as it is.
      }
    }
    write(target, text, null);
  }

  /** Writes one worker record: the body as the message, and each attribute as a key-value pair. */
  private void record(org.slf4j.event.Level target, String text, Map<?, ?> attributes) {
    if (!FLUENT) {
      write(target, text, null);
      return;
    }
    // The worker writes the text as the body, one space, and the attributes.
    String suffix = " " + attributes;
    String body = text.endsWith(suffix) ? text.substring(0, text.length() - suffix.length()) : text;
    LoggingEventBuilder event = logger.atLevel(target).setMessage(body);
    for (Map.Entry<?, ?> entry : attributes.entrySet()) {
      event = event.addKeyValue(String.valueOf(entry.getKey()), entry.getValue());
    }
    event.log();
  }

  /** Writes a text without the fluent API. */
  private void write(org.slf4j.event.Level target, String text, @Nullable Throwable thrown) {
    switch (target) {
      case TRACE -> logger.trace(text, thrown);
      case DEBUG -> logger.debug(text, thrown);
      case INFO -> logger.info(text, thrown);
      case WARN -> logger.warn(text, thrown);
      case ERROR -> logger.error(text, thrown);
    }
  }

  /** The SLF4J level of a {@code System.Logger} level, or {@code null} for {@code OFF}. */
  private static org.slf4j.event.@Nullable Level level(Level level) {
    return switch (level) {
      case ALL, TRACE -> org.slf4j.event.Level.TRACE;
      case DEBUG -> org.slf4j.event.Level.DEBUG;
      case INFO -> org.slf4j.event.Level.INFO;
      case WARNING -> org.slf4j.event.Level.WARN;
      case ERROR -> org.slf4j.event.Level.ERROR;
      case OFF -> null;
    };
  }
}
