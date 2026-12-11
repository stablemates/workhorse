package run.workhorse.spring;

import static org.assertj.core.api.Assertions.assertThat;

import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import io.opentelemetry.api.OpenTelemetry;
import java.lang.reflect.Type;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.ResourceBundle;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.stream.Collectors;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.slf4j.LoggerFactory;
import org.slf4j.event.KeyValuePair;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import run.workhorse.HandlerContext;
import run.workhorse.TaskHandler;
import run.workhorse.Worker;
import run.workhorse.internal.telemetry.StdoutLogWriter;
import run.workhorse.testing.RecordingOpenTelemetry;
import run.workhorse.testing.ScratchDatabase;

/**
 * The destination of the worker records in a Spring application (ADR 0131, section 3.1). Without an
 * {@code OpenTelemetry} bean, the starter gives the worker a logger on SLF4J. With that bean,
 * OpenTelemetry gets the records. A {@link WorkerCustomizer} that sets a logger wins.
 */
@ExtendWith(ScratchDatabase.class)
class WorkerLoggerTest {
  /** A handler bean that the worker registers. */
  static final class NoteHandler implements TaskHandler<String> {
    @Override
    public String taskType() {
      return "note.write";
    }

    @Override
    public Type payloadType() {
      return String.class;
    }

    @Override
    public @Nullable Object handle(HandlerContext ctx, String payload) {
      return null;
    }
  }

  /** A {@code System.Logger} that keeps each text. */
  static final class KeptLogger implements System.Logger {
    final List<String> messages = new CopyOnWriteArrayList<>();

    @Override
    public String getName() {
      return "kept";
    }

    @Override
    public boolean isLoggable(System.Logger.Level level) {
      return true;
    }

    @Override
    public void log(
        System.Logger.Level level,
        @Nullable ResourceBundle bundle,
        @Nullable String message,
        @Nullable Throwable thrown) {
      messages.add(level + " " + message);
    }

    @Override
    public void log(
        System.Logger.Level level,
        @Nullable ResourceBundle bundle,
        @Nullable String format,
        @Nullable Object... parameters) {
      messages.add(level + " " + format);
    }
  }

  private final ch.qos.logback.classic.Logger slf4j =
      (ch.qos.logback.classic.Logger) LoggerFactory.getLogger(Slf4jWorkerLogger.NAME);
  private final ListAppender<ILoggingEvent> appender = new ListAppender<>();
  private final List<String> stdout = new CopyOnWriteArrayList<>();
  private final RecordingOpenTelemetry recording = new RecordingOpenTelemetry();
  private ch.qos.logback.classic.@Nullable Level previousLevel;
  private @Nullable StdoutLogWriter previousWriter;

  @BeforeEach
  void capture() {
    previousLevel = slf4j.getLevel();
    slf4j.setLevel(ch.qos.logback.classic.Level.DEBUG);
    appender.start();
    slf4j.addAppender(appender);
    previousWriter =
        StdoutLogWriter.replaceProcess(
            new StdoutLogWriter(
                line -> stdout.add(new String(line, StandardCharsets.UTF_8)), message -> {}));
  }

  @AfterEach
  void restore() {
    slf4j.detachAppender(appender);
    slf4j.setLevel(previousLevel);
    StdoutLogWriter.replaceProcess(previousWriter);
    recording.close();
  }

  private static ApplicationContextRunner worker() {
    return Contexts.database()
        .withBean(NoteHandler.class, NoteHandler::new)
        .withPropertyValues(
            "workhorse.worker.enabled=true",
            "workhorse.worker.queues=" + Contexts.unique("worker-logger"),
            "workhorse.worker.poll-interval=50ms",
            "workhorse.worker.disable-registry=true");
  }

  private List<ILoggingEvent> events(String event) {
    return appender.list.stream()
        .filter(
            logged ->
                logged.getKeyValuePairs() != null
                    && logged.getKeyValuePairs().stream()
                        .anyMatch(
                            pair -> pair.key.equals("event.name") && pair.value.equals(event)))
        .toList();
  }

  private static Map<String, Object> attributes(ILoggingEvent event) {
    return event.getKeyValuePairs().stream()
        .collect(Collectors.toMap(pair -> pair.key, pair -> pair.value, (a, b) -> b));
  }

  @Test
  void withoutAnOpenTelemetryBeanTheWorkerWritesToSlf4j() {
    worker()
        .run(
            context -> {
              assertThat(context).hasNotFailed();
              Worker worker = context.getBean(Worker.class);
              worker.pause();

              List<ILoggingEvent> registered = events("workhorse.handler.registered");
              assertThat(registered).hasSize(1);
              assertThat(registered.get(0).getLevel())
                  .isEqualTo(ch.qos.logback.classic.Level.DEBUG);
              assertThat(registered.get(0).getFormattedMessage())
                  .isEqualTo("Task handler registered");
              assertThat(attributes(registered.get(0)))
                  .containsEntry("workhorse.task.type", "note.write")
                  .containsEntry("workhorse.worker.id", worker.workerId());
              assertThat(registered.get(0).getKeyValuePairs().get(0))
                  .extracting(pair -> pair.key)
                  .isEqualTo("event.name");

              List<ILoggingEvent> paused = events("workhorse.worker.paused");
              assertThat(paused).hasSize(1);
              assertThat(paused.get(0).getLevel()).isEqualTo(ch.qos.logback.classic.Level.INFO);
              assertThat(paused.get(0).getFormattedMessage()).isEqualTo("Worker paused locally");
            });
    assertThat(stdout).isEmpty();
  }

  @Test
  void eachLevelOfTheWorkerMapsToItsSlf4jLevel() {
    System.Logger logger = Slf4jWorkerLogger.create();
    Map<String, Object> attributes = Map.of("event.name", "workhorse.test");
    logger.log(System.Logger.Level.DEBUG, (ResourceBundle) null, "debug " + attributes, attributes);
    logger.log(System.Logger.Level.INFO, (ResourceBundle) null, "info " + attributes, attributes);
    logger.log(
        System.Logger.Level.WARNING, (ResourceBundle) null, "warning " + attributes, attributes);
    logger.log(System.Logger.Level.ERROR, (ResourceBundle) null, "error " + attributes, attributes);
    assertThat(appender.list)
        .extracting(ILoggingEvent::getLevel, ILoggingEvent::getFormattedMessage)
        .containsExactly(
            org.assertj.core.groups.Tuple.tuple(ch.qos.logback.classic.Level.DEBUG, "debug"),
            org.assertj.core.groups.Tuple.tuple(ch.qos.logback.classic.Level.INFO, "info"),
            org.assertj.core.groups.Tuple.tuple(ch.qos.logback.classic.Level.WARN, "warning"),
            org.assertj.core.groups.Tuple.tuple(ch.qos.logback.classic.Level.ERROR, "error"));
    assertThat(appender.list.get(0).getKeyValuePairs())
        .extracting(pair -> pair.key + "=" + pair.value)
        .containsExactly("event.name=workhorse.test");

    slf4j.setLevel(ch.qos.logback.classic.Level.INFO);
    assertThat(logger.isLoggable(System.Logger.Level.DEBUG)).isFalse();
    assertThat(logger.isLoggable(System.Logger.Level.INFO)).isTrue();
    assertThat(logger.isLoggable(System.Logger.Level.OFF)).isFalse();
  }

  @Test
  void withAnOpenTelemetryBeanTheWorkerWritesToOpenTelemetryOnly() {
    worker()
        .withBean(OpenTelemetry.class, recording::sdk)
        .run(
            context -> {
              assertThat(context).hasNotFailed();
              context.getBean(Worker.class).pause();
              assertThat(recording.logs("workhorse.handler.registered")).hasSize(1);
              assertThat(recording.logs("workhorse.worker.paused")).hasSize(1);
            });
    assertThat(appender.list).isEmpty();
    assertThat(stdout).isEmpty();
  }

  @Test
  void aWorkerCustomizerLoggerWins() {
    KeptLogger kept = new KeptLogger();
    worker()
        .withBean(WorkerCustomizer.class, () -> builder -> builder.logger(kept))
        .run(
            context -> {
              assertThat(context).hasNotFailed();
              context.getBean(Worker.class).pause();
            });
    assertThat(kept.messages)
        .anyMatch(message -> message.contains("event.name=workhorse.worker.paused"));
    assertThat(appender.list).isEmpty();
    assertThat(stdout).isEmpty();
  }

  @Test
  void theKeyValuePairsOfAnEventKeepTheirOrder() {
    System.Logger logger = Slf4jWorkerLogger.create();
    Map<String, Object> attributes = new java.util.LinkedHashMap<>();
    attributes.put("event.name", "workhorse.worker.paused");
    attributes.put("workhorse.worker.id", "w1");
    logger.log(
        System.Logger.Level.INFO,
        (ResourceBundle) null,
        "Worker paused locally " + attributes,
        attributes);
    List<KeyValuePair> pairs = appender.list.get(0).getKeyValuePairs();
    assertThat(pairs)
        .extracting(pair -> pair.key)
        .containsExactly("event.name", "workhorse.worker.id");
  }
}
