package run.workhorse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.logs.Severity;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.logs.SdkLoggerProvider;
import io.opentelemetry.sdk.logs.data.LogRecordData;
import io.opentelemetry.sdk.trace.data.SpanData;
import java.io.IOException;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.ResourceBundle;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.function.UnaryOperator;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import run.workhorse.internal.Json;
import run.workhorse.internal.Sql;
import run.workhorse.internal.SqlCatalogue;
import run.workhorse.internal.telemetry.Names;
import run.workhorse.internal.telemetry.Telemetry;
import run.workhorse.testing.RecordingOpenTelemetry;
import run.workhorse.testing.ScratchDataSource;
import run.workhorse.testing.ScratchDatabase;

/**
 * The log records that the worker and the queue emit through the OpenTelemetry Logs API, with the
 * event names and the attributes of the TypeScript runtime (SM-1438).
 */
@ExtendWith(ScratchDatabase.class)
class WorkerLogsDatabaseTest {
  private static final Duration WAIT = Duration.ofSeconds(30);

  private final ScratchDataSource dataSource = new ScratchDataSource(true);
  private final RecordingOpenTelemetry recording = new RecordingOpenTelemetry();
  private final WorkhorseTelemetry telemetry = WorkhorseTelemetry.of(recording.sdk());
  private final Queue queue =
      new Queue(
          ConnectionSource.of(dataSource), QueueOptions.builder().telemetry(telemetry).build());
  private final String queueName = "worker-logs-" + UUID.randomUUID();

  @AfterEach
  void close() {
    recording.assertGoverned(Telemetry.TRACE_ATTRIBUTE_COUNT_LIMIT);
    recording.close();
  }

  private Worker.Builder worker() {
    return Worker.builder(dataSource)
        .queues(queueName)
        .pollingOnly(true)
        .pollInterval(Duration.ofMillis(10))
        .disableRegistry(true)
        .telemetry(telemetry);
  }

  private UUID enqueue(String taskType, EnqueueOptions.Builder options) {
    return queue.enqueue(taskType, Map.of(), options.queue(queueName).build()).taskId();
  }

  private LogRecordData only(String event) {
    List<LogRecordData> logs = recording.logs(event);
    assertEquals(1, logs.size(), event + " records");
    return logs.get(0);
  }

  private static @Nullable Object value(LogRecordData log, String key) {
    return log.getAttributes().asMap().entrySet().stream()
        .filter(entry -> entry.getKey().getKey().equals(key))
        .map(Map.Entry::getValue)
        .findFirst()
        .orElse(null);
  }

  /** Runs one claim at a time until {@code done} holds. */
  private static void drive(Worker worker, BooleanSupplier done) throws InterruptedException {
    long deadline = System.nanoTime() + WAIT.toNanos();
    while (!done.getAsBoolean()) {
      assertTrue(System.nanoTime() < deadline, "the task did not finish");
      if (!worker.runOnce()) {
        TimeUnit.MILLISECONDS.sleep(10);
      }
    }
  }

  private static void waitUntil(BooleanSupplier condition) throws InterruptedException {
    long deadline = System.nanoTime() + WAIT.toNanos();
    while (!condition.getAsBoolean()) {
      assertTrue(System.nanoTime() < deadline, "the condition did not hold");
      TimeUnit.MILLISECONDS.sleep(10);
    }
  }

  private void execute(String sql, @Nullable String parameter) {
    try (Connection connection = dataSource.getConnection();
        PreparedStatement statement = connection.prepareStatement(sql)) {
      if (parameter != null) {
        statement.setString(1, parameter);
      }
      statement.executeUpdate();
    } catch (SQLException error) {
      throw new IllegalStateException(error);
    }
  }

  @Test
  void emitsTheRegistrationAndHandlerLogsInsideTheHandlerSpan() {
    UUID taskId = enqueue("email.send", EnqueueOptions.builder());
    Worker subject =
        worker()
            .disableRegistry(false)
            .workerName("logs-worker")
            .concurrency(5)
            .handle("email.send", Object.class, (context, payload) -> null)
            .handleBatch(
                "digest",
                Object.class,
                new BatchOptions(5, Duration.ofMillis(50)),
                items -> List.of())
            .build();
    subject.pause();
    subject.resume();
    assertTrue(subject.runOnce());
    subject.stop();

    List<LogRecordData> registered = recording.logs("workhorse.handler.registered");
    assertEquals(2, registered.size());
    // In the order of registration, as the TypeScript worker writes them (ADR 0131, section 8).
    assertEquals("email.send", value(registered.get(0), Names.TASK_TYPE));
    assertEquals("Task handler registered", registered.get(0).getBodyValue().asString());
    LogRecordData batch = registered.get(1);
    assertEquals("digest", value(batch, Names.TASK_TYPE));
    assertEquals(5L, value(batch, Names.HANDLER_BATCH_MAX_SIZE));
    assertEquals(50L, value(batch, Names.HANDLER_BATCH_LINGER_MS));
    assertEquals(subject.workerId(), value(batch, Names.WORKER_ID));
    assertEquals(Severity.DEBUG, batch.getSeverity());
    assertEquals("DEBUG", batch.getSeverityText());
    assertEquals("Batch task handler registered", batch.getBodyValue().asString());

    List<String> queues = List.of(queueName);
    for (String event : List.of("workhorse.worker.paused", "workhorse.worker.resumed")) {
      LogRecordData log = only(event);
      assertEquals(queues, value(log, Names.WORKER_QUEUES));
      assertEquals(Severity.INFO, log.getSeverity());
      assertEquals(
          event.endsWith("paused") ? "Worker paused locally" : "Worker resumed locally",
          log.getBodyValue().asString());
    }
    // A one-pass call is not a run, so it writes no start and no stop record, as in TypeScript.
    assertEquals(List.of(), recording.logs("workhorse.worker.started"));
    assertEquals(List.of(), recording.logs("workhorse.worker.stopped"));
    LogRecordData registration = recording.logs("workhorse.worker.registered").get(0);
    assertEquals(queues, value(registration, Names.WORKER_QUEUES));
    assertEquals(5L, value(registration, Names.WORKER_CONCURRENCY));
    assertEquals(0L, value(registration, Names.WORKER_ACTIVE_SLOTS));
    assertEquals(false, value(registration, Names.WORKER_DRAINING));
    assertEquals(false, value(registration, Names.WORKER_PAUSED));
    // The draining registration of the stop changes the state, so it logs again.
    assertTrue(
        recording.logs("workhorse.worker.registered").stream()
            .anyMatch(log -> Boolean.TRUE.equals(value(log, Names.WORKER_DRAINING))),
        "a draining registration record");
    assertEquals(true, value(only("workhorse.worker.deregistered"), Names.WORKER_DEREGISTERED));
    LogRecordData stop = only("workhorse.worker.stop_requested");
    assertEquals(queues, value(stop, Names.WORKER_QUEUES));
    assertEquals(0L, value(stop, Names.WORKER_ACTIVE_SLOTS));

    SpanData handler = recording.spans(Names.SPAN_HANDLER).get(0);
    for (String event :
        List.of(
            "workhorse.handler.started",
            "workhorse.task.execution_finished",
            "workhorse.handler.finished")) {
      LogRecordData log = only(event);
      assertEquals(taskId.toString(), value(log, Names.TASK_ID));
      assertEquals(handler.getSpanId(), log.getSpanContext().getSpanId(), event);
    }
    Object duration = value(only("workhorse.handler.finished"), Names.HANDLER_DURATION_MS);
    assertTrue(duration instanceof Double milliseconds && milliseconds >= 0, "duration");
  }

  @Test
  void emitsTheCheckpointProgressAndWaitLogs() throws InterruptedException {
    UUID taskId = enqueue("durable", EnqueueOptions.builder());
    CountDownLatch finished = new CountDownLatch(1);
    Worker subject =
        worker()
            .handle(
                "durable",
                Object.class,
                (context, payload) -> {
                  context.checkpoint("step", Long.class, () -> 1L);
                  context.setProgress(Map.of("done", 1L));
                  context.sleep("pause", Duration.ofMillis(10));
                  finished.countDown();
                  return null;
                })
            .build();
    drive(subject, () -> finished.getCount() == 0);

    LogRecordData checkpoint = recording.logs("workhorse.task.checkpoint_saved").get(0);
    assertEquals("step", value(checkpoint, Names.CHECKPOINT_NAME));
    assertEquals("saved", value(checkpoint, Names.CHECKPOINT_STATUS));
    assertEquals(taskId.toString(), value(checkpoint, Names.TASK_ID));
    assertEquals(
        "updated",
        value(recording.logs("workhorse.task.progress_updated").get(0), Names.PROGRESS_STATUS));
    LogRecordData wait = recording.logs("workhorse.task.wait_processed").get(0);
    assertEquals("pause", value(wait, Names.WAIT_NAME));
    assertEquals("scheduled", value(wait, Names.WAIT_STATUS));
  }

  @Test
  void anInboxSignalLogsTheStatusButNotAConflict() {
    UUID taskId = enqueue("inbox", EnqueueOptions.builder().handlerVersion("inbox-v1"));
    queue.sendInboxSignal(taskId, "updates", "private", "key", "test", "inbox-v1");
    assertThrows(
        SignalIdempotencyConflictException.class,
        () -> queue.sendInboxSignal(taskId, "updates", "changed", "key", "test", "inbox-v1"));
    LogRecordData signal = only("workhorse.task.signal_processed");
    assertEquals(taskId.toString(), value(signal, Names.TASK_ID));
    assertEquals("updates", value(signal, Names.SIGNAL_NAME));
    assertEquals("accepted", value(signal, Names.SIGNAL_STATUS));
    assertEquals(Severity.INFO, signal.getSeverity());
    assertEquals(null, value(signal, "workhorse.signal.payload"));
  }

  @Test
  void emitsTheSignalAndHumanWaitLogs() throws InterruptedException {
    UUID taskId = enqueue("approval", EnqueueOptions.builder());
    CountDownLatch finished = new CountDownLatch(1);
    Worker subject =
        worker()
            .handle(
                "approval",
                Object.class,
                (context, payload) -> {
                  context.waitForSignal("approved", Object.class, Duration.ofHours(1));
                  context.waitForHuman("review", null, Object.class, Duration.ofHours(1));
                  finished.countDown();
                  return null;
                })
            .build();
    assertTrue(subject.runOnce());
    queue.sendSignal(taskId, "approved", Map.of(), "signal-1", "test");
    assertTrue(subject.runOnce());
    queue.completeHumanWait(taskId, "review", Map.of(), "decision-1", "reviewer");
    drive(subject, () -> finished.getCount() == 0);

    LogRecordData signal = only("workhorse.task.signal_processed");
    assertEquals(taskId.toString(), value(signal, Names.TASK_ID));
    assertEquals("approved", value(signal, Names.SIGNAL_NAME));
    assertEquals("delivered", value(signal, Names.SIGNAL_STATUS));
    assertEquals(Severity.INFO, signal.getSeverity());
    assertEquals(null, value(signal, "workhorse.signal.payload"));
    LogRecordData human = only("workhorse.task.human_wait_processed");
    assertEquals("review", value(human, Names.HUMAN_WAIT_NAME));
    assertEquals("completed", value(human, Names.HUMAN_WAIT_STATUS));
  }

  @Test
  void emitsTheChildLogs() throws InterruptedException {
    enqueue("parent", EnqueueOptions.builder());
    enqueue("fan-out", EnqueueOptions.builder());
    CountDownLatch finished = new CountDownLatch(2);
    Worker subject =
        worker()
            .handle(
                "parent",
                Object.class,
                (context, payload) -> {
                  context.runChild("one", "child", 1L, EnqueueOptions.defaults(), Long.class);
                  finished.countDown();
                  return null;
                })
            .handle(
                "fan-out",
                Object.class,
                (context, payload) -> {
                  context.runChildren(
                      List.of(
                          ChildRequest.of("two", "child", 2L),
                          ChildRequest.of("three", "child", 3L)));
                  finished.countDown();
                  return null;
                })
            .handle("child", Long.class, (context, payload) -> payload)
            .build();
    drive(subject, () -> finished.getCount() == 0);

    LogRecordData child =
        recording.logs("workhorse.task.child_processed").stream()
            .filter(log -> value(log, Names.CHILD_NAME) != null)
            .findFirst()
            .orElseThrow();
    assertEquals("one", value(child, Names.CHILD_NAME));
    assertEquals("created", value(child, Names.CHILD_STATUS));
    assertEquals("Child task processed", child.getBodyValue().asString());
    LogRecordData children =
        recording.logs("workhorse.task.child_processed").stream()
            .filter(log -> value(log, Names.CHILD_COUNT) != null)
            .findFirst()
            .orElseThrow();
    assertEquals(2L, value(children, Names.CHILD_COUNT));
    assertEquals("created", value(children, Names.CHILD_STATUS));
    assertEquals("Child set processed", children.getBodyValue().asString());
  }

  @Test
  void emitsTheReleaseAndExpirationLogs() {
    UUID slow =
        enqueue(
            "slow",
            EnqueueOptions.builder().executionTimeout(Duration.ofMillis(300)).maxAttempts(1));
    // A worker of this release claims no type without a handler (SM-2085). The unfiltered claim
    // stands in for an earlier release, so the claim returns the unhandled task.
    Worker subject =
        Worker.builder(UnfilteredClaims.withoutTaskTypeFilter(dataSource))
            .queues(queueName)
            .pollingOnly(true)
            .pollInterval(Duration.ofMillis(10))
            .disableRegistry(true)
            .telemetry(telemetry)
            .handle(
                "slow",
                Object.class,
                (context, payload) -> {
                  context.cancellation().await(WAIT);
                  return null;
                })
            .build();
    assertTrue(subject.runOnce());
    // The worker has no handler for this type, so it gives the claim back.
    enqueue("unhandled", EnqueueOptions.builder());
    subject.runOnce();

    LogRecordData release = only("workhorse.task.release_processed");
    assertEquals("released", value(release, Names.RELEASE_STATUS));
    LogRecordData expired = only("workhorse.task.ownership_expired");
    assertEquals(slow.toString(), value(expired, Names.TASK_ID));
    assertEquals("timeout_exceeded", value(expired, Names.EXPIRATION_STATUS));
  }

  @Test
  void emitsTheCancellationAcknowledgement() throws InterruptedException {
    UUID taskId = enqueue("cancellable", EnqueueOptions.builder());
    CountDownLatch started = new CountDownLatch(1);
    Worker subject =
        worker()
            .lease(Duration.ofSeconds(5))
            .heartbeat(Duration.ofMillis(100))
            .handle(
                "cancellable",
                Object.class,
                (context, payload) -> {
                  started.countDown();
                  context.cancellation().await(WAIT);
                  context.cancellation().throwIfCancelled();
                  return null;
                })
            .build();
    subject.start();
    try {
      assertTrue(started.await(WAIT.toMillis(), TimeUnit.MILLISECONDS));
      queue.cancel(taskId, "test", "no longer needed");
      waitUntil(() -> !recording.logs("workhorse.task.cancellation_acknowledged").isEmpty());
    } finally {
      subject.close();
    }
    LogRecordData acknowledged = only("workhorse.task.cancellation_acknowledged");
    assertEquals(taskId.toString(), value(acknowledged, Names.TASK_ID));
    assertEquals(true, value(acknowledged, Names.CANCEL_ACCEPTED));
  }

  @Test
  void emitsTheBatchDispatchAndAFailedEvidenceWrite() {
    UUID taskId = enqueue("digest", EnqueueOptions.builder().maxAttempts(1));
    Worker subject =
        worker()
            .concurrency(5)
            .handleBatch(
                "digest",
                Object.class,
                new BatchOptions(5, Duration.ofMillis(20)),
                items -> {
                  // Without the retained claim, PostgreSQL refuses the failure evidence.
                  execute(
                      "DELETE FROM workhorse.task_event WHERE task_id = ?::uuid"
                          + " AND event_type = 'claimed'",
                      taskId.toString());
                  throw new IllegalStateException("batch fails");
                })
            .build();
    assertTrue(subject.runOnce());

    LogRecordData dispatched = only("workhorse.handler.batch_dispatched");
    assertTrue(value(dispatched, Names.HANDLER_BATCH_LINGER_MS) instanceof Long);
    LogRecordData failed = only("workhorse.handler.batch_evidence_failed");
    assertEquals("failure", value(failed, Names.HANDLER_BATCH_EVIDENCE_PHASE));
    assertEquals(Severity.WARN, failed.getSeverity());
    assertEquals("WARN", failed.getSeverityText());
  }

  /**
   * As in TypeScript, the polling warning reads whether the run has a notification subscription.
   * Here the LISTEN of the subscription stalls, so the worker polls, but it does not warn.
   */
  @Test
  void emitsTheMaintenanceDriftAndNoPollingWarningWhileTheListenStalls()
      throws InterruptedException {
    CountDownLatch listen = new CountDownLatch(1);
    Worker subject =
        Worker.builder(WorkerPoolDatabaseTest.stallingListen(dataSource, listen))
            .queues(queueName)
            .pollInterval(Duration.ofMillis(10))
            .disableRegistry(true)
            .telemetry(telemetry)
            .maintenanceInterval(Duration.ofMillis(100))
            .handle("email.send", Object.class, (context, payload) -> null)
            .build();
    subject.start();
    try {
      waitUntil(
          () ->
              recording.metrics().stream()
                  .anyMatch(metric -> metric.getName().equals("workhorse.maintenance.drift")));
    } finally {
      listen.countDown();
      subject.close();
    }
    assertEquals(1, recording.logs("workhorse.worker.started").size());
    assertEquals(List.of(), recording.logs("workhorse.worker.polling_only"));
    assertTrue(
        recording.metrics().stream()
            .filter(metric -> metric.getName().equals("workhorse.maintenance.drift"))
            .flatMap(metric -> metric.getData().getPoints().stream())
            .map(point -> point.getAttributes().get(AttributeKey.stringKey(Names.MAINTENANCE_LOOP)))
            .toList()
            .contains("tick"));
  }

  @Test
  void writesTheStartTheStopAndThePollingWarningOnlyForARun() throws InterruptedException {
    Worker subject =
        worker()
            .workerName("lifecycle-worker")
            .concurrency(3)
            .handle("email.send", Object.class, (context, payload) -> null)
            .build();
    assertFalse(subject.runOnce());
    assertEquals(List.of(), recording.logs("workhorse.worker.started"));
    assertEquals(List.of(), recording.logs("workhorse.worker.polling_only"));

    subject.start();
    try {
      waitUntil(() -> !recording.logs("workhorse.worker.polling_only").isEmpty());
    } finally {
      subject.close();
    }

    List<String> queues = List.of(queueName);
    LogRecordData started = only("workhorse.worker.started");
    assertLog(started, Severity.INFO, "Worker started");
    assertEquals(queues, value(started, Names.WORKER_QUEUES));
    assertEquals(3L, value(started, Names.WORKER_CONCURRENCY));
    // The worker is configured to poll, and TypeScript still warns once after the start.
    LogRecordData polling = only("workhorse.worker.polling_only");
    assertLog(
        polling, Severity.WARN, "Worker has no notification listener and dispatches by polling");
    assertEquals(queues, value(polling, Names.WORKER_QUEUES));
    assertEquals("unknown", value(polling, Names.WORKER_POOL_MAX_SIZE));
    List<LogRecordData> logs = recording.logs();
    assertTrue(logs.indexOf(started) < logs.indexOf(polling), "the warning follows the start");
    LogRecordData stopped = only("workhorse.worker.stopped");
    assertEquals(0L, value(stopped, Names.WORKER_ACTIVE_SLOTS));
    assertEquals(queues, value(stopped, Names.WORKER_QUEUES));
  }

  /**
   * Each run writes its first registration record, also when the deregistration of the run before
   * did not clear the saved state, for example because it passed its stop deadline.
   */
  @Test
  void eachRunWritesItsFirstRegistrationRecord() throws Exception {
    Worker subject =
        worker()
            .disableRegistry(false)
            .workerName("registration-runs-worker")
            .handle("email.send", Object.class, (context, payload) -> null)
            .build();
    java.lang.reflect.Field saved = Worker.class.getDeclaredField("loggedRegistration");
    saved.setAccessible(true);
    subject.start();
    Object first;
    try {
      waitUntil(() -> !recording.logs("workhorse.worker.registered").isEmpty());
      first = saved.get(subject);
    } finally {
      subject.close();
    }
    // As if the deregistration did not run: the saved state is still the first registration.
    saved.set(subject, first);
    int before = recording.logs("workhorse.worker.registered").size();
    subject.start();
    try {
      waitUntil(() -> recording.logs("workhorse.worker.registered").size() > before);
    } finally {
      subject.close();
    }
  }

  /**
   * As in TypeScript, a run that ends with an error, here an incomplete stop, writes no stop
   * record.
   */
  @Test
  void writesNoStopRecordForARunThatFails() throws InterruptedException {
    enqueue("email.send", EnqueueOptions.builder());
    CountDownLatch started = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    Worker subject =
        worker()
            .shutdownGrace(Duration.ZERO)
            .handle(
                "email.send",
                Object.class,
                (context, payload) -> {
                  started.countDown();
                  // The handler ignores the stop, so the run abandons it.
                  while (true) {
                    try {
                      if (release.await(WAIT.toMillis(), TimeUnit.MILLISECONDS)) {
                        return null;
                      }
                    } catch (InterruptedException ignored) {
                      // Keep the handler running past the stop.
                    }
                  }
                })
            .build();
    subject.start();
    try {
      assertTrue(started.await(WAIT.toMillis(), TimeUnit.MILLISECONDS));
      assertThrows(ShutdownIncompleteException.class, subject::close);
    } finally {
      release.countDown();
    }
    assertEquals(1, recording.logs("workhorse.worker.started").size());
    assertEquals(List.of(), recording.logs("workhorse.worker.stopped"));
  }

  @Test
  void writesNoExecutionRecordWhenTheSettlementFails() {
    UUID taskId = enqueue("email.send", EnqueueOptions.builder());
    Worker subject =
        Worker.builder(failingSettlement(dataSource))
            .queues(queueName)
            .pollingOnly(true)
            .pollInterval(Duration.ofMillis(10))
            .disableRegistry(true)
            .telemetry(telemetry)
            .handle(
                "email.send",
                Object.class,
                (context, payload) -> {
                  throw new IllegalStateException("the handler failed");
                })
            .build();
    try {
      subject.runOnce();
    } catch (RuntimeException expected) {
      // The failed settlement can end the pass.
    }

    LogRecordData finished = only("workhorse.handler.finished");
    assertEquals(taskId.toString(), value(finished, Names.TASK_ID));
    assertEquals(List.of(), recording.logs("workhorse.task.execution_finished"));
    // As in TypeScript, the duration records the outcome unknown, and the executions counter does
    // not count the attempt.
    assertEquals(List.of("unknown"), outcomes("workhorse.handler.duration"));
    assertEquals(List.of(), outcomes("workhorse.handler.executions"));
  }

  /**
   * As in TypeScript, run() writes its start record first: before the readiness check and before
   * the first registration. A failed readiness check thus still has a start record.
   */
  @Test
  void writesTheStartRecordBeforeTheReadinessCheckAndTheRegistration() throws InterruptedException {
    Worker refused =
        Worker.builder(refusing(dataSource))
            .queues(queueName)
            .pollingOnly(true)
            .disableRegistry(true)
            .telemetry(telemetry)
            .handle("email.send", Object.class, (context, payload) -> null)
            .build();
    assertThrows(WorkhorseException.class, refused::run);
    assertEquals(1, recording.logs("workhorse.worker.started").size());
    assertEquals(List.of(), recording.logs("workhorse.worker.stopped"));

    Worker subject =
        worker()
            .disableRegistry(false)
            .workerName("start-order-worker")
            .handle("email.send", Object.class, (context, payload) -> null)
            .build();
    subject.start();
    try {
      waitUntil(() -> !recording.logs("workhorse.worker.registered").isEmpty());
    } finally {
      subject.close();
    }
    List<LogRecordData> logs = recording.logs();
    LogRecordData started = recording.logs("workhorse.worker.started").get(1);
    LogRecordData registered = recording.logs("workhorse.worker.registered").get(0);
    assertTrue(
        logs.indexOf(started) < logs.indexOf(registered),
        "the start record comes before the first registration record");
  }

  /**
   * TypeScript writes the canceled outcome only after PostgreSQL accepts the acknowledgement. The
   * heartbeat submits the cancellation first. If acknowledge_cancel_v1 then fails or PostgreSQL
   * refuses it, the worker settled nothing, so it writes no execution record.
   */
  @ParameterizedTest
  @ValueSource(strings = {"fails", "refused"})
  void writesNoExecutionRecordForAnUnacknowledgedCancellation(String acknowledgement) {
    UUID taskId = enqueue("cancellable", EnqueueOptions.builder());
    Worker subject =
        Worker.builder(unacknowledgedCancellation(dataSource, acknowledgement.equals("fails")))
            .queues(queueName)
            .pollingOnly(true)
            .pollInterval(Duration.ofMillis(10))
            .disableRegistry(true)
            .lease(Duration.ofSeconds(5))
            .heartbeat(Duration.ofMillis(100))
            .telemetry(telemetry)
            .handle(
                "cancellable",
                Object.class,
                (context, payload) -> {
                  queue.cancel(taskId, "test", "no longer needed");
                  assertTrue(context.cancellation().await(WAIT), "the heartbeat cancels");
                  throw new IllegalStateException("the handler stopped for the cancellation");
                })
            .build();
    try {
      subject.runOnce();
    } catch (RuntimeException expected) {
      // The failed acknowledgement can end the pass.
    }

    LogRecordData finished = only("workhorse.handler.finished");
    assertEquals(taskId.toString(), value(finished, Names.TASK_ID));
    assertEquals(List.of(), recording.logs("workhorse.task.execution_finished"));
    // As in TypeScript, the duration records the outcome unknown, and the executions counter does
    // not count the attempt.
    assertEquals(List.of("unknown"), outcomes("workhorse.handler.duration"));
    assertEquals(List.of(), outcomes("workhorse.handler.executions"));
    // The span gets canceled only after PostgreSQL accepts. A failed acknowledgement gives
    // unknown, and a refused one gives stale, as in TypeScript.
    SpanData handler = recording.spans(Names.SPAN_HANDLER).get(0);
    assertEquals(
        acknowledgement.equals("fails") ? "unknown" : "stale",
        handler.getAttributes().get(AttributeKey.stringKey(Names.HANDLER_OUTCOME)));
    // The handler stopped for the cancellation, so only the failed statement is an error of the
    // span, as in TypeScript. A refused acknowledgement is a lost lease.
    assertEquals(
        acknowledgement.equals("fails") ? StatusCode.ERROR : StatusCode.UNSET,
        handler.getStatus().getStatusCode());
  }

  /** The {@code workhorse.handler.outcome} of each point of the metric {@code name}. */
  private List<@Nullable String> outcomes(String name) {
    return recording.metrics().stream()
        .filter(metric -> metric.getName().equals(name))
        .flatMap(metric -> metric.getData().getPoints().stream())
        .map(point -> point.getAttributes().get(AttributeKey.stringKey(Names.HANDLER_OUTCOME)))
        .toList();
  }

  /** {@code source}, which refuses every connection. */
  private static javax.sql.DataSource refusing(javax.sql.DataSource source) {
    return (javax.sql.DataSource)
        Proxy.newProxyInstance(
            javax.sql.DataSource.class.getClassLoader(),
            new Class<?>[] {javax.sql.DataSource.class},
            (proxy, method, arguments) -> {
              if (method.getName().equals("getConnection")) {
                throw new SQLException("the test refuses every connection", "08001");
              }
              return invoke(method, source, arguments);
            });
  }

  /**
   * {@code source}, whose connections fail each {@code acknowledge_cancel_v1} statement if {@code
   * fail} is true. Otherwise they answer it with {@code false}, as PostgreSQL does when it refuses
   * the acknowledgement.
   */
  private static javax.sql.DataSource unacknowledgedCancellation(
      javax.sql.DataSource source, boolean fail) {
    String call = "workhorse.acknowledge_cancel_v1(?::uuid, ?::text, ?::bigint)";
    return (javax.sql.DataSource)
        Proxy.newProxyInstance(
            javax.sql.DataSource.class.getClassLoader(),
            new Class<?>[] {javax.sql.DataSource.class},
            (proxy, method, arguments) -> {
              Object result = invoke(method, source, arguments);
              if (!method.getName().equals("getConnection")) {
                return result;
              }
              Connection connection = (Connection) result;
              return Proxy.newProxyInstance(
                  Connection.class.getClassLoader(),
                  new Class<?>[] {Connection.class},
                  (inner, statement, values) -> {
                    if (statement.getName().equals("prepareStatement")
                        && String.valueOf(values[0]).contains(call)) {
                      if (fail) {
                        throw new SQLException("injected acknowledgement failure", "XX000");
                      }
                      Object[] refused = values.clone();
                      refused[0] =
                          String.valueOf(values[0])
                              .replace(
                                  call,
                                  "(?::uuid IS NULL AND ?::text IS NULL AND ?::bigint IS NULL)");
                      return invoke(statement, connection, refused);
                    }
                    return invoke(statement, connection, values);
                  });
            });
  }

  /** {@code source}, whose connections refuse each {@code fail_v2} statement. */
  private static javax.sql.DataSource failingSettlement(javax.sql.DataSource source) {
    return (javax.sql.DataSource)
        Proxy.newProxyInstance(
            javax.sql.DataSource.class.getClassLoader(),
            new Class<?>[] {javax.sql.DataSource.class},
            (proxy, method, arguments) -> {
              Object result = invoke(method, source, arguments);
              if (!method.getName().equals("getConnection")) {
                return result;
              }
              Connection connection = (Connection) result;
              return Proxy.newProxyInstance(
                  Connection.class.getClassLoader(),
                  new Class<?>[] {Connection.class},
                  (inner, call, values) -> {
                    if (call.getName().equals("prepareStatement")
                        && String.valueOf(values[0]).contains("workhorse.fail_v2(")) {
                      throw new SQLException("injected settlement failure", "XX000");
                    }
                    return invoke(call, connection, values);
                  });
            });
  }

  private static @Nullable Object invoke(Method method, Object target, @Nullable Object[] arguments)
      throws Throwable {
    try {
      return method.invoke(target, arguments);
    } catch (InvocationTargetException error) {
      throw error.getCause();
    }
  }

  @Test
  void aFailingLoggerChangesNoQueueOrWorkerResult() {
    AtomicInteger emitted = new AtomicInteger();
    try (OpenTelemetrySdk failing =
        OpenTelemetrySdk.builder()
            .setLoggerProvider(
                SdkLoggerProvider.builder()
                    .addLogRecordProcessor(
                        (context, log) -> {
                          emitted.incrementAndGet();
                          throw new IllegalStateException("the logger failed");
                        })
                    .build())
            .build()) {
      WorkhorseTelemetry failingTelemetry = WorkhorseTelemetry.of(failing);
      Queue failingQueue =
          new Queue(
              ConnectionSource.of(dataSource),
              QueueOptions.builder().telemetry(failingTelemetry).build());
      UUID canceled =
          failingQueue
              .enqueue("email.send", Map.of(), EnqueueOptions.builder().queue(queueName).build())
              .taskId();
      assertEquals(CancelStatus.CANCELED, failingQueue.cancel(canceled, null, null).status());
      UUID handled =
          failingQueue
              .enqueue("email.send", Map.of(), EnqueueOptions.builder().queue(queueName).build())
              .taskId();

      List<UUID> ran = new java.util.concurrent.CopyOnWriteArrayList<>();
      Worker subject =
          worker()
              .telemetry(failingTelemetry)
              .logger(new FailingLogger())
              .handle(
                  "email.send",
                  Object.class,
                  (context, payload) -> {
                    ran.add(context.task().id());
                    return null;
                  })
              .build();
      assertTrue(subject.runOnce());
      subject.stop();

      assertEquals(List.of(handled), ran);
      assertTrue(emitted.get() > 0, "the logger got records");
    }
  }

  @Test
  void aDisabledLoggerGetsNoQueueRecord() {
    AtomicInteger built = new AtomicInteger();
    io.opentelemetry.api.logs.Logger disabled =
        new io.opentelemetry.api.logs.Logger() {
          @Override
          public boolean isEnabled(Severity severity, io.opentelemetry.context.Context context) {
            return false;
          }

          @Override
          public io.opentelemetry.api.logs.LogRecordBuilder logRecordBuilder() {
            built.incrementAndGet();
            return io.opentelemetry.api.logs.LoggerProvider.noop()
                .get("workhorse")
                .logRecordBuilder();
          }
        };
    io.opentelemetry.api.OpenTelemetry openTelemetry =
        new io.opentelemetry.api.OpenTelemetry() {
          @Override
          public io.opentelemetry.api.trace.TracerProvider getTracerProvider() {
            return io.opentelemetry.api.trace.TracerProvider.noop();
          }

          @Override
          public io.opentelemetry.context.propagation.ContextPropagators getPropagators() {
            return io.opentelemetry.context.propagation.ContextPropagators.noop();
          }

          @Override
          public io.opentelemetry.api.logs.LoggerProvider getLogsBridge() {
            return name ->
                new io.opentelemetry.api.logs.LoggerBuilder() {
                  @Override
                  public io.opentelemetry.api.logs.LoggerBuilder setSchemaUrl(String url) {
                    return this;
                  }

                  @Override
                  public io.opentelemetry.api.logs.LoggerBuilder setInstrumentationVersion(
                      String version) {
                    return this;
                  }

                  @Override
                  public io.opentelemetry.api.logs.Logger build() {
                    return disabled;
                  }
                };
          }
        };
    Queue quiet =
        new Queue(
            ConnectionSource.of(dataSource),
            QueueOptions.builder().telemetry(WorkhorseTelemetry.of(openTelemetry)).build());
    UUID taskId =
        quiet
            .enqueue("email.send", Map.of(), EnqueueOptions.builder().queue(queueName).build())
            .taskId();
    assertEquals(CancelStatus.CANCELED, quiet.cancel(taskId, null, null).status());
    quiet.syncSchedules("disabled-logger-" + UUID.randomUUID(), List.of());

    assertEquals(0, built.get());
  }

  /** A {@code System.Logger} that accepts every level and throws for each record. */
  private static final class FailingLogger implements System.Logger {
    @Override
    public String getName() {
      return "failing";
    }

    @Override
    public boolean isLoggable(Level level) {
      return true;
    }

    @Override
    public void log(
        Level level,
        @Nullable ResourceBundle bundle,
        @Nullable String message,
        @Nullable Throwable thrown) {
      throw new IllegalStateException("the logger failed");
    }

    @Override
    public void log(
        Level level,
        @Nullable ResourceBundle bundle,
        @Nullable String format,
        @Nullable Object... params) {
      throw new IllegalStateException("the logger failed");
    }
  }

  private static void assertLog(LogRecordData log, Severity severity, String body) {
    assertEquals(severity, log.getSeverity());
    assertEquals(severity.name(), log.getSeverityText());
    assertEquals(body, log.getBodyValue().asString());
  }

  private static String wire(Enum<?> value) {
    return value.name().toLowerCase(java.util.Locale.ROOT);
  }

  @Test
  void emitsAnEnqueueLogForEachOutcome() {
    EnqueueOptions replay =
        EnqueueOptions.builder()
            .queue(queueName)
            .idempotency(new Idempotency("replay-" + UUID.randomUUID()))
            .build();
    EnqueueOptions debounce =
        EnqueueOptions.builder()
            .queue(queueName)
            .debounce(new Debounce("debounce-" + UUID.randomUUID(), Duration.ofMinutes(1)))
            .build();
    EnqueueOptions throttle =
        EnqueueOptions.builder()
            .queue(queueName)
            .throttle(new Throttle("throttle-" + UUID.randomUUID(), Duration.ofMinutes(1)))
            .build();
    UUID accepted = queue.enqueue("replay", Map.of(), replay).taskId();
    queue.enqueue("replay", Map.of(), replay);
    UUID debounced = queue.enqueue("debounce", Map.of(), debounce).taskId();
    queue.enqueue("debounce", Map.of(), debounce);
    queue.cancel(debounced, "test", null);
    UUID rejected = queue.enqueue("debounce", Map.of(), debounce).taskId();
    UUID throttled = queue.enqueue("throttle", Map.of(), throttle).taskId();
    queue.enqueue("throttle", Map.of(), throttle);

    List<LogRecordData> enqueued = recording.logs("workhorse.task.enqueued");
    assertEquals(3, enqueued.size());
    LogRecordData first = enqueued.get(0);
    assertLog(first, Severity.DEBUG, "Task enqueued");
    assertEquals(accepted.toString(), value(first, Names.TASK_ID));
    assertEquals("replay", value(first, Names.TASK_TYPE));
    assertEquals(queueName, value(first, Names.QUEUE_NAME));
    assertEquals(
        Map.of(
            "workhorse.task.enqueue_replayed", List.of("Idempotent enqueue replayed", accepted),
            "workhorse.task.debounced", List.of("Pending task replaced", debounced),
            "workhorse.task.debounce_rejected", List.of("Debounced task not replaceable", rejected),
            "workhorse.task.throttled", List.of("Throttled enqueue coalesced", throttled)),
        Map.of(
            "workhorse.task.enqueue_replayed", detail("workhorse.task.enqueue_replayed"),
            "workhorse.task.debounced", detail("workhorse.task.debounced"),
            "workhorse.task.debounce_rejected", detail("workhorse.task.debounce_rejected"),
            "workhorse.task.throttled", detail("workhorse.task.throttled")));
    for (String event :
        List.of(
            "workhorse.task.enqueue_replayed",
            "workhorse.task.debounced",
            "workhorse.task.debounce_rejected",
            "workhorse.task.throttled")) {
      LogRecordData log = only(event);
      assertEquals(Severity.DEBUG, log.getSeverity(), event);
      assertEquals(queueName, value(log, Names.QUEUE_NAME), event);
      assertEquals(3, log.getAttributes().size(), event);
    }
  }

  /** The body and the task ID of the one record of {@code event}. */
  private List<Object> detail(String event) {
    LogRecordData log = only(event);
    return List.of(
        log.getBodyValue().asString(), UUID.fromString((String) value(log, Names.TASK_ID)));
  }

  @Test
  void emitsAnEnqueueLogForEachTaskGroupMember() {
    EnqueueOptions options = EnqueueOptions.builder().queue(queueName).build();
    TaskGroupBlockResult block =
        queue.taskGroup(
            TaskGroupCallbacks.none(),
            group -> group.add(List.of(EnqueueRequest.of("member", Map.of(), options))));
    TaskGroup open = queue.createTaskGroup(TaskGroupCallbacks.none());
    UUID added =
        queue
            .addToTaskGroup(open.id(), List.of(EnqueueRequest.of("added", Map.of(), options)))
            .get(0)
            .taskId();

    List<LogRecordData> enqueued = recording.logs("workhorse.task.enqueued");
    assertEquals(
        List.of(block.tasks().get(0).taskId().toString(), added.toString()),
        enqueued.stream().map(log -> value(log, Names.TASK_ID)).toList());
    assertEquals(
        List.of("member", "added"),
        enqueued.stream().map(log -> value(log, Names.TASK_TYPE)).toList());
  }

  @Test
  void emitsTheCancellationLog() {
    UUID taskId = enqueue("cancel", EnqueueOptions.builder());
    CancelResult result = queue.cancel(taskId, "test", "no longer needed");
    UUID missing = UUID.randomUUID();
    queue.cancel(missing, "test", null);

    List<LogRecordData> logs = recording.logs("workhorse.task.cancellation_processed");
    assertEquals(2, logs.size());
    LogRecordData cancelled = logs.get(0);
    assertLog(cancelled, Severity.INFO, "Task cancellation processed");
    assertEquals(taskId.toString(), value(cancelled, Names.TASK_ID));
    assertEquals(
        wire(java.util.Objects.requireNonNull(result.state())),
        value(cancelled, "workhorse.task.state"));
    assertEquals(wire(result.status()), value(cancelled, "workhorse.operation.status"));
    assertEquals(3, cancelled.getAttributes().size());
    LogRecordData notFound = logs.get(1);
    assertEquals(missing.toString(), value(notFound, Names.TASK_ID));
    assertEquals("not_found", value(notFound, "workhorse.task.state"));
    assertEquals("not_found", value(notFound, "workhorse.operation.status"));
  }

  @Test
  void emitsTheScheduleSynchronizationLog() {
    String namespace = "schedules-" + UUID.randomUUID();
    queue.syncSchedules(
        namespace,
        List.of(
            new ScheduleDefinition("hourly", "0 * * * *", ScheduledTask.of("report", null)),
            new ScheduleDefinition("daily", "0 3 * * *", ScheduledTask.of("report", null))));

    LogRecordData log = only("workhorse.schedules.synchronized");
    assertLog(log, Severity.INFO, "Recurring schedules synchronized");
    assertEquals(namespace, value(log, Names.SCHEDULE_NAMESPACE));
    assertEquals(2L, value(log, "workhorse.schedule.count"));
    assertEquals(2, log.getAttributes().size());
  }

  @Test
  void emitsTheAdminQueueAndRedriveLogs() {
    Admin admin = new Admin(ConnectionSource.of(dataSource), telemetry);
    AdminAudit audit = new AdminAudit("operator", "investigating", UUID.randomUUID().toString());
    admin.pauseQueue(queueName, audit);
    admin.resumeQueue(queueName, new AdminAudit("operator", "done", UUID.randomUUID().toString()));
    admin.setQueueTier(queueName, QueueTier.FULL, audit);
    enqueue("purged", EnqueueOptions.builder());
    long purged =
        admin.purgeQueue(
            queueName, new AdminAudit("operator", "clean", UUID.randomUUID().toString()));
    UUID missing = UUID.randomUUID();
    RedriveResult redrive =
        admin.redrive(missing, new AdminAudit("operator", "retry", UUID.randomUUID().toString()));
    admin.redriveMany(
        RedriveFilter.builder().queue(queueName).dryRun(true).build(),
        new AdminAudit("operator", "retry", UUID.randomUUID().toString()));

    LogRecordData paused = only("workhorse.queue.paused");
    assertLog(paused, Severity.INFO, "Queue paused");
    assertEquals(queueName, value(paused, Names.QUEUE_NAME));
    assertEquals(1, paused.getAttributes().size());
    LogRecordData resumed = only("workhorse.queue.resumed");
    assertLog(resumed, Severity.INFO, "Queue resumed");
    assertEquals(queueName, value(resumed, Names.QUEUE_NAME));
    LogRecordData tier = only("workhorse.queue.tier_set");
    assertLog(tier, Severity.INFO, "Queue tier set");
    assertEquals(queueName, value(tier, Names.QUEUE_NAME));
    assertEquals("full", value(tier, Names.QUEUE_TIER));
    LogRecordData purge = only("workhorse.queue.purged");
    assertLog(purge, Severity.INFO, "Queue purged");
    assertEquals(queueName, value(purge, Names.QUEUE_NAME));
    assertEquals(1L, purged);
    assertEquals(purged, value(purge, "workhorse.task.count"));
    LogRecordData one = only("workhorse.task.redrive_processed");
    assertLog(one, Severity.INFO, "Dead-letter task redrive processed");
    assertEquals(missing.toString(), value(one, Names.TASK_ID));
    assertEquals("none", value(one, "workhorse.redrive.target_task_id"));
    assertEquals(wire(redrive.status()), value(one, "workhorse.operation.status"));
    assertEquals(3, one.getAttributes().size());
    LogRecordData many = only("workhorse.tasks.redrive_processed");
    assertLog(many, Severity.INFO, "Dead-letter task redrive batch processed");
    assertEquals(0L, value(many, "workhorse.task.count"));
    assertEquals(true, value(many, "workhorse.redrive.dry_run"));
    assertEquals(2, many.getAttributes().size());
  }

  @Test
  void emitsTheAdminWorkerPauseLogs() throws SQLException {
    try (Connection connection = dataSource.getConnection()) {
      Sql.rows(
          connection,
          SqlCatalogue.REGISTER_WORKER_V1,
          "paused-worker",
          UUID.randomUUID().toString(),
          "log-test-host",
          "42",
          new String[] {queueName},
          new String[] {},
          "1",
          "30000",
          "10000",
          "250",
          "1000",
          "60000",
          "5000",
          "0",
          "false",
          null,
          null,
          null);
    }
    Admin admin = new Admin(ConnectionSource.of(dataSource), telemetry);
    assertTrue(
        admin
            .setWorkerPaused(
                "paused-worker",
                true,
                new AdminAudit("operator", "pause", UUID.randomUUID().toString()))
            .isPresent());
    admin.setWorkerPaused(
        "paused-worker", false, new AdminAudit("operator", "resume", UUID.randomUUID().toString()));
    admin.setWorkerPaused(
        "missing-worker", true, new AdminAudit("operator", "pause", UUID.randomUUID().toString()));

    for (String event : List.of("workhorse.worker.paused", "workhorse.worker.resumed")) {
      List<LogRecordData> logs =
          recording.logs(event).stream()
              .filter(
                  log ->
                      log.getBodyValue()
                          .asString()
                          .equals(event.endsWith("paused") ? "Worker paused" : "Worker resumed"))
              .toList();
      assertEquals(1, logs.size(), event + " records");
      assertEquals(Severity.INFO, logs.get(0).getSeverity());
      assertEquals(
          Map.of(AttributeKey.stringKey(Names.WORKER_ID), "paused-worker"),
          logs.get(0).getAttributes().asMap());
    }
  }

  @Test
  void emitsTheBackgroundRoutineMaintenanceLogs() {
    execute(
        "CREATE OR REPLACE FUNCTION workhorse.run_maintenance_v1("
            + " p_now timestamptz DEFAULT clock_timestamp())"
            + " RETURNS TABLE (phase text, rows_affected integer, duration_ms integer,"
            + " skipped_lock boolean, error jsonb) LANGUAGE sql AS $body$"
            + " VALUES ('history_retention', 4, 1, false, NULL::jsonb),"
            + " ('stat_rollup', 0, 1, false, NULL::jsonb),"
            + " ('terminal_storage', 0, 1, false, '{\"message\": \"never-log-this\"}'::jsonb)"
            + " $body$",
        null);
    worker().handle("other", Object.class, (context, payload) -> null).build().runOnce();

    List<LogRecordData> routines =
        recording.logs("workhorse.maintenance.completed").stream()
            .filter(
                log -> "background_routines".equals(value(log, "workhorse.maintenance.operation")))
            .toList();
    assertEquals(2, routines.size(), "background routine records");
    assertEquals("history_retention", value(routines.get(0), Names.MAINTENANCE_PHASE));
    assertEquals(4L, value(routines.get(0), "workhorse.maintenance.rows_affected"));
    assertEquals("terminal_storage", value(routines.get(1), Names.MAINTENANCE_PHASE));
    assertEquals(0L, value(routines.get(1), "workhorse.maintenance.rows_affected"));
    for (LogRecordData log : routines) {
      assertLog(log, Severity.INFO, "Maintenance phase completed");
      assertEquals(false, value(log, Names.MAINTENANCE_SKIPPED_LOCK));
      assertEquals(null, value(log, "error.type"));
      assertTrue(!log.toString().contains("never-log-this"), log.toString());
    }
  }

  @Test
  void emitsTheAcceptedHeartbeatLog() {
    UUID taskId = enqueue("beating", EnqueueOptions.builder());
    Worker subject =
        worker()
            .workerName("heartbeat-worker")
            .lease(Duration.ofSeconds(5))
            .heartbeat(Duration.ofMillis(50))
            .handle(
                "beating",
                Object.class,
                (context, payload) -> {
                  waitUntil(() -> !recording.logs("workhorse.task.heartbeat_accepted").isEmpty());
                  return null;
                })
            .build();
    assertTrue(subject.runOnce());

    LogRecordData log = recording.logs("workhorse.task.heartbeat_accepted").get(0);
    assertLog(log, Severity.DEBUG, "Task heartbeat accepted");
    assertEquals(taskId.toString(), value(log, Names.TASK_ID));
    assertEquals("beating", value(log, Names.TASK_TYPE));
    assertEquals(1L, value(log, Names.TASK_ATTEMPT));
    assertEquals(subject.workerId(), value(log, Names.WORKER_ID));
  }

  @Test
  void emitsTheRecoveredLeasesLog() {
    UUID taskId = enqueue("lapsed", EnqueueOptions.builder().maxAttempts(1));
    Worker recovering = worker().handle("other", Object.class, (context, payload) -> null).build();
    Worker subject =
        worker()
            .lease(Duration.ofSeconds(30))
            .heartbeat(Duration.ofSeconds(20))
            .handle(
                "lapsed",
                Object.class,
                (context, payload) -> {
                  execute(
                      "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp()"
                          + " - interval '1 minute' WHERE task_id = ?::uuid",
                      taskId.toString());
                  // The maintenance pass of this run recovers the expired lease.
                  recovering.runOnce();
                  return null;
                })
            .build();
    assertTrue(subject.runOnce());

    LogRecordData log = only("workhorse.leases.recovered");
    assertLog(log, Severity.INFO, "Expired leases recovered");
    assertTrue((Long) value(log, Names.RECOVERY_ROWS_AFFECTED) >= 1L, "rows affected");
    assertEquals(1L, value(log, Names.RECOVERY_EXPIRED_LEASES));
    assertEquals(0L, value(log, Names.RECOVERY_RETRIED));
  }

  @Test
  void emitsTheShutdownSettlementFailure() throws InterruptedException {
    UUID taskId = enqueue("stopped", EnqueueOptions.builder());
    execute(
        "CREATE FUNCTION public.refuse_release() RETURNS trigger LANGUAGE plpgsql"
            + " AS $$ BEGIN RAISE EXCEPTION 'release refused'; END; $$",
        null);
    execute(
        "CREATE TRIGGER refuse_release BEFORE INSERT ON workhorse.task_event FOR EACH ROW"
            + " WHEN (NEW.event_type = 'released' AND NEW.task_id = '"
            + taskId
            + "') EXECUTE FUNCTION public.refuse_release()",
        null);
    CountDownLatch started = new CountDownLatch(1);
    Worker subject =
        worker()
            .workerName("settlement-worker")
            .shutdownGrace(Duration.ofMillis(100))
            .handle(
                "stopped",
                Object.class,
                (context, payload) -> {
                  started.countDown();
                  context.cancellation().await(WAIT);
                  context.cancellation().throwIfCancelled();
                  return null;
                })
            .build();
    subject.start();
    try {
      assertTrue(started.await(WAIT.toMillis(), TimeUnit.MILLISECONDS));
      try {
        subject.close();
      } catch (RuntimeException expected) {
        // The failed release ends the run with its error.
      }
      waitUntil(() -> !recording.logs("workhorse.worker.shutdown_settlement_failed").isEmpty());
    } finally {
      execute("DROP TRIGGER refuse_release ON workhorse.task_event", null);
      execute("DROP FUNCTION public.refuse_release()", null);
    }

    LogRecordData log = only("workhorse.worker.shutdown_settlement_failed");
    assertLog(log, Severity.WARN, "Worker could not settle a task after the shutdown abort");
    assertEquals(taskId.toString(), value(log, Names.TASK_ID));
    assertEquals("stopped", value(log, Names.TASK_TYPE));
    assertEquals(1L, value(log, Names.TASK_ATTEMPT));
    assertEquals(queueName, value(log, Names.QUEUE_NAME));
    assertEquals(subject.workerId(), value(log, Names.WORKER_ID));
    assertTrue(value(log, "error.type") instanceof String, "error type");
  }

  /** ADR 0131: each worker record has an OpenTelemetry form, also an event of the JVM only. */
  @Test
  void sendsAnEventThatOnlyTheJavaSdkWritesToOpenTelemetry() {
    Worker subject =
        worker().handle("email.send", Object.class, (context, payload) -> null).build();
    subject.log(System.Logger.Level.WARNING, "workhorse.worker.claims_abandoned", "test", Map.of());
    assertEquals(1, recording.logs("workhorse.worker.claims_abandoned").size());
  }

  // ---------------------------------------------------------------------------------------------
  // The destination of each worker record (ADR 0131, section 3)

  /** A {@code System.Logger} that keeps each message with its level. */
  private static final class KeptLogger implements System.Logger {
    final List<String> messages = new java.util.concurrent.CopyOnWriteArrayList<>();

    @Override
    public String getName() {
      return "kept";
    }

    @Override
    public boolean isLoggable(Level level) {
      return true;
    }

    @Override
    public void log(
        Level level,
        @Nullable ResourceBundle bundle,
        @Nullable String message,
        @Nullable Throwable thrown) {
      messages.add(level + " " + message);
    }

    @Override
    public void log(
        Level level,
        @Nullable ResourceBundle bundle,
        @Nullable String format,
        @Nullable Object... parameters) {
      messages.add(level + " " + format);
    }

    List<String> events(String event) {
      return messages.stream().filter(message -> message.contains("event.name=" + event)).toList();
    }
  }

  private static UnaryOperator<@Nullable String> level(@Nullable String value) {
    return name -> name.equals("WORKHORSE_LOG_LEVEL") ? value : null;
  }

  /** The OpenTelemetry records of a worker. The enqueue records of the test queue are not. */
  private List<LogRecordData> workerRecords() {
    return recording.logs().stream().filter(log -> value(log, Names.WORKER_ID) != null).toList();
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void logsOnePermitDecisionPerInitiatorToOneDestination(boolean supplied) {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("vendor", null, new RateLimit(1, Duration.ofHours(1), 2))));
    UUID id = enqueue("charge", EnqueueOptions.builder());
    String event = "workhorse.task.checkpoint_permit";
    KeptLogger logger = new KeptLogger();
    try (CapturedStdout stdout = new CapturedStdout()) {
      Worker.Builder builder =
          worker()
              .workerName("log-permit")
              .environment(level("debug"))
              .telemetry(WorkhorseTelemetry.of(OpenTelemetry.noop()));
      if (supplied) {
        builder.logger(logger);
      }
      Worker subject =
          builder
              .handle(
                  "charge",
                  Object.class,
                  (context, payload) -> {
                    for (int index = 0; index < 2; index++) {
                      context.checkpoint(
                          "purchase",
                          String.class,
                          CheckpointOptions.input("private-input"),
                          new CheckpointPermit("vendor", 2),
                          () -> "private-result");
                    }
                    return null;
                  })
              .build();
      assertTrue(subject.runOnce());
      List<String> records = supplied ? logger.events(event) : stdout.events(event);
      assertTrue((supplied ? stdout.events(event) : logger.events(event)).isEmpty());
      assertEquals(2, records.size());
      assertTrue(records.getFirst().contains("granted"));
      assertTrue(records.getLast().contains("existing"));
      for (String record : records) {
        for (String field :
            List.of(
                "DEBUG",
                "Checkpoint permit decided",
                id.toString(),
                queueName,
                subject.workerId(),
                "workhorse.task.type",
                "workhorse.checkpoint.name",
                "purchase",
                "workhorse.budget.name",
                "vendor",
                "workhorse.operation.status",
                "workhorse.task.attempt",
                "workhorse.checkpoint.permit.cost")) {
          assertTrue(record.contains(field), record);
        }
        assertFalse(record.contains("private-"));
        assertTrue(record.contains(supplied ? "permit.cost=2" : "permit.cost\":2"));
      }
      String saved = "workhorse.task.checkpoint_saved";
      assertEquals(1, (supplied ? logger.events(saved) : stdout.events(saved)).size());
    }
  }

  /** [no logger] */
  @Test
  void aWorkerWithoutALoggerOrALogsBridgeWritesToStandardOutputOnly() {
    UUID taskId = enqueue("email.send", EnqueueOptions.builder());
    try (CapturedStdout stdout = new CapturedStdout()) {
      Worker subject =
          Worker.builder(dataSource)
              .queues(queueName)
              .pollingOnly(true)
              .disableRegistry(true)
              .telemetry(WorkhorseTelemetry.of(OpenTelemetry.noop()))
              .environment(level("debug"))
              .handle("email.send", Object.class, (context, payload) -> null)
              .build();
      assertTrue(subject.runOnce());
      List<String> finished = stdout.events("workhorse.task.execution_finished");
      assertEquals(1, finished.size(), String.valueOf(stdout.lines));
      assertTrue(finished.get(0).contains("\"workhorse.task.id\":\"" + taskId + "\""));
      assertEquals(1, stdout.events("workhorse.task.completed").size());
      assertTrue(
          stdout.events("workhorse.task.completed").get(0).contains("\"severityText\":\"DEBUG\""),
          "workhorse.task.completed is a debug record");
    }
    assertEquals(List.of(), workerRecords());
  }

  /** [task queue name] */
  @Test
  void eachTaskRecordOfTheWorkerCarriesTheQueueOfTheTask() {
    enqueue("email.send", EnqueueOptions.builder());
    enqueue("broken", EnqueueOptions.builder().maxAttempts(1));
    Worker subject =
        worker()
            .handle("email.send", Object.class, (context, payload) -> null)
            .handle(
                "broken",
                Object.class,
                (context, payload) -> {
                  throw new IllegalStateException("broken");
                })
            .build();
    // One pass runs both tasks.
    assertTrue(subject.runOnce());
    List<LogRecordData> taskRecords =
        recording.logs().stream()
            .filter(log -> value(log, Names.TASK_ID) != null && value(log, Names.WORKER_ID) != null)
            .toList();
    assertTrue(taskRecords.size() >= 8, String.valueOf(taskRecords.size()));
    for (LogRecordData log : taskRecords) {
      assertEquals(queueName, value(log, Names.QUEUE_NAME), log.getEventName());
    }
  }

  /** [logger and OpenTelemetry] */
  @Test
  void theLoggerWinsOverOpenTelemetryAndStandardOutput() {
    enqueue("email.send", EnqueueOptions.builder());
    KeptLogger logger = new KeptLogger();
    try (CapturedStdout stdout = new CapturedStdout()) {
      Worker subject =
          worker()
              .logger(logger)
              .environment(level("debug"))
              .handle("email.send", Object.class, (context, payload) -> null)
              .build();
      assertTrue(subject.runOnce());
      assertEquals(List.of(), stdout.lines);
    }
    assertEquals(List.of(), workerRecords(), "OpenTelemetry gets no worker record");
    assertEquals(1, logger.events("workhorse.task.execution_finished").size());
    assertEquals(1, logger.events("workhorse.task.completed").size());
    assertTrue(logger.events("workhorse.task.completed").get(0).startsWith("DEBUG "));
  }

  /** [late registration] */
  @Test
  void aGlobalOpenTelemetryRegisteredAfterBuildGetsTheNextRecord() {
    GlobalOpenTelemetry.resetForTest();
    try (CapturedStdout stdout = new CapturedStdout()) {
      Worker subject =
          Worker.builder(dataSource)
              .queues(queueName)
              .pollingOnly(true)
              .disableRegistry(true)
              .handle("email.send", Object.class, (context, payload) -> null)
              .build();
      subject.pause();
      assertEquals(
          1, stdout.events("workhorse.worker.paused").size(), String.valueOf(stdout.lines));
      GlobalOpenTelemetry.set(recording.sdk());
      subject.resume();
      assertEquals(List.of(), stdout.events("workhorse.worker.resumed"));
      assertEquals(1, recording.logs("workhorse.worker.resumed").size());
      assertEquals(List.of(), recording.logs("workhorse.worker.paused"));
    } finally {
      GlobalOpenTelemetry.resetForTest();
    }
  }

  /** [late registration] with a logger: the logger still wins after the registration. */
  @Test
  void aLaterGlobalOpenTelemetryDoesNotTakeRecordsFromTheLogger() {
    GlobalOpenTelemetry.resetForTest();
    KeptLogger logger = new KeptLogger();
    try {
      Worker subject =
          Worker.builder(dataSource)
              .queues(queueName)
              .pollingOnly(true)
              .disableRegistry(true)
              .logger(logger)
              .handle("email.send", Object.class, (context, payload) -> null)
              .build();
      GlobalOpenTelemetry.set(recording.sdk());
      subject.pause();
      assertEquals(1, logger.events("workhorse.worker.paused").size());
      assertEquals(List.of(), recording.logs());
    } finally {
      GlobalOpenTelemetry.resetForTest();
    }
  }

  private Worker failingRun(Worker.Builder builder) {
    return builder
        .queues(queueName)
        .pollingOnly(true)
        .disableRegistry(true)
        .shutdownGrace(Duration.ZERO)
        .build();
  }

  private static void awaitFailure(Worker subject, BooleanSupplier written)
      throws InterruptedException {
    subject.start();
    waitUntil(written);
    assertThrows(RuntimeException.class, subject::close);
  }

  /** A {@code java.util.logging} handler on the logger that the worker used before ADR 0131. */
  private static final class DefaultLoggerRecords extends java.util.logging.Handler
      implements AutoCloseable {
    final List<String> messages = new java.util.concurrent.CopyOnWriteArrayList<>();
    private final java.util.logging.Logger logger =
        java.util.logging.Logger.getLogger(Worker.class.getName());

    DefaultLoggerRecords() {
      logger.addHandler(this);
    }

    @Override
    public void publish(java.util.logging.LogRecord record) {
      messages.add(String.valueOf(record.getMessage()));
    }

    @Override
    public void flush() {}

    @Override
    public void close() {
      logger.removeHandler(this);
    }
  }

  /** [run failed route] */
  @Test
  void theRecordOfAFailedRunTakesTheRouteOfEachWorkerRecord() throws InterruptedException {
    // Standard output, at WARN.
    try (CapturedStdout stdout = new CapturedStdout();
        DefaultLoggerRecords defaults = new DefaultLoggerRecords()) {
      Worker subject =
          failingRun(
              Worker.builder(new WorkerProcessFixture.Refusing())
                  .telemetry(WorkhorseTelemetry.of(OpenTelemetry.noop())));
      awaitFailure(subject, () -> !stdout.events("workhorse.worker.run_failed").isEmpty());
      String line = stdout.events("workhorse.worker.run_failed").get(0);
      assertTrue(line.contains("\"severityText\":\"WARN\",\"severityNumber\":13"), line);
      assertTrue(line.contains("\"body\":\"Worker run ended without a stop\""), line);
      assertTrue(line.contains("\"error.type\":\""), line);
      assertTrue(line.contains("\"workhorse.worker.id\":\"" + subject.workerId() + "\""), line);
      assertEquals(List.of(), defaults.messages);
    }

    // OpenTelemetry only, at warn. The default System.Logger gets nothing.
    try (CapturedStdout stdout = new CapturedStdout();
        DefaultLoggerRecords defaults = new DefaultLoggerRecords()) {
      Worker subject =
          failingRun(Worker.builder(new WorkerProcessFixture.Refusing()).telemetry(telemetry));
      awaitFailure(subject, () -> !recording.logs("workhorse.worker.run_failed").isEmpty());
      LogRecordData log = only("workhorse.worker.run_failed");
      assertEquals(Severity.WARN, log.getSeverity());
      assertEquals(subject.workerId(), value(log, Names.WORKER_ID));
      assertTrue(value(log, "error.type") instanceof String);
      assertEquals(List.of(), stdout.lines);
      assertEquals(List.of(), defaults.messages);
    }

    // The logger only, at ERROR.
    KeptLogger logger = new KeptLogger();
    try (CapturedStdout stdout = new CapturedStdout()) {
      Worker subject =
          failingRun(
              Worker.builder(new WorkerProcessFixture.Refusing())
                  .telemetry(telemetry)
                  .logger(logger));
      awaitFailure(subject, () -> !logger.events("workhorse.worker.run_failed").isEmpty());
      assertTrue(logger.events("workhorse.worker.run_failed").get(0).startsWith("ERROR "));
      assertEquals(List.of(), stdout.lines);
    }
    assertEquals(1, recording.logs("workhorse.worker.run_failed").size());
  }

  /** [invalid level] */
  @Test
  void anInvalidLevelStopsTheBuildAlsoWithALogger() throws IOException {
    String file =
        Files.readString(
            Path.of(System.getProperty("workhorse.schema"))
                .getParent()
                .getParent()
                .getParent()
                .resolve("protocol/log-format/environment.json"));
    Map<String, @Nullable Object> environment =
        Objects.requireNonNull(Json.object(Json.parse(file)));
    int invalid = 0;
    for (Object item : (List<?>) Objects.requireNonNull(environment.get("levels"))) {
      Map<String, @Nullable Object> level = Objects.requireNonNull(Json.object(item));
      String value = (String) level.get("value");
      Object message = level.get("error");
      for (boolean withLogger : List.of(false, true)) {
        Worker.Builder builder =
            worker()
                .environment(level(value))
                .handle("email.send", Object.class, (context, payload) -> null);
        if (withLogger) {
          builder.logger(new KeptLogger());
        }
        if (message == null) {
          builder.build();
          continue;
        }
        IllegalStateException error = assertThrows(IllegalStateException.class, builder::build);
        assertEquals(message, error.getMessage(), String.valueOf(level.get("id")));
        invalid++;
      }
    }
    assertTrue(invalid >= 16, "each invalid case runs with and without a logger");
  }

  /** [application queue] and a task group add of the handler context. */
  @Test
  void aQueueOfTheApplicationWritesNoWorkerRecordButAHandlerContextDoes() {
    EnqueueOptions options = EnqueueOptions.builder().queue(queueName).build();
    TaskGroupBlockResult block =
        queue.taskGroup(
            TaskGroupCallbacks.none(),
            group -> group.add(List.of(EnqueueRequest.of("member", Map.of(), options))));
    Queue application = new Queue(ConnectionSource.of(dataSource));
    try (CapturedStdout stdout = new CapturedStdout()) {
      Worker subject =
          Worker.builder(dataSource)
              .queues(queueName)
              .pollingOnly(true)
              .disableRegistry(true)
              .telemetry(WorkhorseTelemetry.of(OpenTelemetry.noop()))
              .environment(level("debug"))
              .handle(
                  "member",
                  Object.class,
                  (context, payload) -> {
                    application.enqueue("by-application", Map.of(), options);
                    context.taskGroup().add(List.of(EnqueueRequest.of("by-context", Map.of())));
                    return null;
                  })
              .build();
      assertTrue(subject.runOnce());
      List<String> enqueued = stdout.events("workhorse.task.enqueued");
      assertEquals(1, enqueued.size(), String.valueOf(stdout.lines));
      assertTrue(enqueued.get(0).contains("\"workhorse.task.type\":\"by-context\""));
      assertTrue(enqueued.get(0).contains("\"workhorse.queue.name\":\"" + queueName + "\""));
      assertTrue(block.tasks().size() == 1);
    }
  }

  /** [body variants]: an operator pause, read at registration. */
  @Test
  void writesTheRemoteBodiesOfAnOperatorPauseAndResume() throws InterruptedException {
    Worker subject =
        worker()
            .disableRegistry(false)
            .registryInterval(Duration.ofMillis(100))
            .workerName("remote-pause-worker")
            .handle("email.send", Object.class, (context, payload) -> null)
            .build();
    Admin admin = new Admin(ConnectionSource.of(dataSource));
    subject.start();
    try {
      waitUntil(() -> !recording.logs("workhorse.worker.registered").isEmpty());
      assertTrue(
          admin
              .setWorkerPaused(
                  subject.workerId(),
                  true,
                  new AdminAudit("operator", "pause", UUID.randomUUID().toString()))
              .isPresent());
      waitUntil(() -> !recording.logs("workhorse.worker.paused").isEmpty());
      admin.setWorkerPaused(
          subject.workerId(),
          false,
          new AdminAudit("operator", "resume", UUID.randomUUID().toString()));
      waitUntil(() -> !recording.logs("workhorse.worker.resumed").isEmpty());
    } finally {
      subject.close();
    }
    assertEquals(
        "Worker paused remotely", only("workhorse.worker.paused").getBodyValue().asString());
    assertEquals(
        "Worker resumed remotely", only("workhorse.worker.resumed").getBodyValue().asString());
  }

  // ---------------------------------------------------------------------------------------------
  // Review findings of the JVM change (SM-2105)

  /**
   * A telemetry whose logs bridge appears after the first route check. It acts as an application
   * that registers OpenTelemetry while the worker writes a batch of records.
   */
  private static final class LateLogsBridge implements Telemetry {
    final AtomicInteger checks = new AtomicInteger();
    final List<String> logs = new java.util.concurrent.CopyOnWriteArrayList<>();

    @Override
    public @Nullable Map<String, String> injectTraceContext() {
      return null;
    }

    @Override
    public @Nullable Object currentContext() {
      return null;
    }

    @Override
    public run.workhorse.internal.telemetry.TelemetrySpan span(
        String name, Map<String, ? extends @Nullable Object> attributes, @Nullable Object parent) {
      return run.workhorse.internal.telemetry.TelemetrySpan.NOOP;
    }

    @Override
    public run.workhorse.internal.telemetry.TelemetrySpan consumerSpan(
        String name,
        Map<String, ? extends @Nullable Object> attributes,
        @Nullable Object traceContext) {
      return run.workhorse.internal.telemetry.TelemetrySpan.NOOP;
    }

    @Override
    public void add(
        run.workhorse.internal.telemetry.Instrument instrument,
        double amount,
        Map<String, ? extends @Nullable Object> attributes) {}

    @Override
    public void record(
        run.workhorse.internal.telemetry.Instrument instrument,
        double amount,
        Map<String, ? extends @Nullable Object> attributes) {}

    @Override
    public boolean logEnabled(Telemetry.Severity severity) {
      return true;
    }

    @Override
    public void log(
        Telemetry.Severity severity,
        @Nullable String event,
        String body,
        Map<String, ? extends @Nullable Object> attributes) {
      logs.add(severity + " " + event + " " + attributes.get(Names.TASK_TYPE));
    }

    @Override
    public boolean logsConfigured() {
      // The first check finds no logs bridge. Each later check finds one.
      return checks.getAndIncrement() > 0;
    }
  }

  /**
   * [enqueue route for each row]: the internal queue of a worker selects the destination and the
   * level of each enqueue record when it writes that record. A logs bridge that appears after the
   * first row of a task group gets the record of the second row. The default threshold of standard
   * output drops the debug record of the first row.
   */
  @Test
  void eachEnqueueRecordOfAWorkerQueueSelectsItsOwnRouteAndLevel() {
    LateLogsBridge bridge = new LateLogsBridge();
    try (CapturedStdout stdout = new CapturedStdout()) {
      run.workhorse.internal.telemetry.WorkerLogSink sink =
          run.workhorse.internal.telemetry.WorkerLogSink.create(null, bridge, name -> null);
      Queue internal =
          new Queue(
              ConnectionSource.of(dataSource),
              QueueOptions.builder().telemetry(WorkhorseTelemetry.of(OpenTelemetry.noop())).build(),
              sink);
      EnqueueOptions options = EnqueueOptions.builder().queue(queueName).build();
      internal.taskGroup(
          TaskGroupCallbacks.none(),
          group ->
              group.add(
                  List.of(
                      EnqueueRequest.of("first", Map.of(), options),
                      EnqueueRequest.of("second", Map.of(), options))));
      assertEquals(List.of(), stdout.lines, "the first record is below the default threshold");
    }
    assertEquals(List.of("DEBUG workhorse.task.enqueued second"), bridge.logs);
  }

  /**
   * [registration snapshot]: a logger that registers a handler while it writes the first
   * registration record does not stop {@code build()}. The worker uses one snapshot of the handlers
   * for its registrations and for its records, in the order of registration.
   */
  @Test
  void aLoggerThatRegistersAHandlerDuringARegistrationRecordDoesNotStopTheBuild() {
    List<String> registered = new java.util.concurrent.CopyOnWriteArrayList<>();
    Worker.Builder builder = worker();
    System.Logger logger =
        new System.Logger() {
          private boolean added;

          @Override
          public String getName() {
            return "registering";
          }

          @Override
          public boolean isLoggable(Level level) {
            return true;
          }

          private void record(@Nullable String message) {
            String text = String.valueOf(message);
            if (!text.contains("event.name=workhorse.handler.registered")) {
              return;
            }
            registered.add(text.substring(text.indexOf("workhorse.task.type=")));
            if (!added) {
              added = true;
              builder.handle("late", Object.class, (context, payload) -> null);
            }
          }

          @Override
          public void log(
              Level level,
              @Nullable ResourceBundle bundle,
              @Nullable String message,
              @Nullable Throwable thrown) {
            record(message);
          }

          @Override
          public void log(
              Level level,
              @Nullable ResourceBundle bundle,
              @Nullable String format,
              @Nullable Object... parameters) {
            record(format);
          }
        };
    Worker subject =
        builder
            .logger(logger)
            .handle("first", Object.class, (context, payload) -> null)
            .handle("second", Object.class, (context, payload) -> null)
            .build();
    assertEquals(List.of("workhorse.task.type=first}", "workhorse.task.type=second}"), registered);
    assertEquals(queueName, subject.queues().get(0));
  }
}
