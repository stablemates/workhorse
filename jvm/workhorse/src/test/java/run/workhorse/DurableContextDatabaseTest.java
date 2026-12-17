package run.workhorse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import run.workhorse.internal.Json;
import run.workhorse.internal.SqlCatalogue;
import run.workhorse.testing.ScratchDataSource;
import run.workhorse.testing.ScratchDatabase;

/**
 * The durable handler context against PostgreSQL: one or more tests for each durable context row of
 * {@code docs/parity.md}. Each test drives the worker with {@link Worker#runOnce}, so every wait is
 * bounded.
 */
@ExtendWith(ScratchDatabase.class)
@Timeout(value = 120, unit = TimeUnit.SECONDS)
class DurableContextDatabaseTest {
  private static final String STATE =
      "SELECT COALESCE(o.state, r.state) AS state,"
          + " COALESCE(o.current_attempt, r.current_attempt) AS attempt,"
          + " o.result::text AS result, COALESCE(o.error, r.error)::text AS error"
          + " FROM workhorse.task t"
          + " LEFT JOIN workhorse.task_runtime r ON r.task_id = t.id"
          + " LEFT JOIN workhorse.task_outcome o ON o.task_id = t.id"
          + " WHERE t.id = ?::uuid";

  private final ScratchDataSource dataSource = new ScratchDataSource(true);
  private final Queue queue = new Queue(ConnectionSource.of(dataSource));
  private String queueName = "";

  @BeforeEach
  void name() {
    queueName = "jvm-durable-" + UUID.randomUUID();
  }

  private Worker.Builder worker() {
    return worker("jvm-durable-worker");
  }

  private Worker.Builder worker(String workerName) {
    return Worker.builder(dataSource)
        .queues(queueName)
        .workerName(workerName)
        .pollingOnly(true)
        .pollInterval(Duration.ofMillis(10))
        .disableRegistry(true);
  }

  private UUID enqueue(String taskType, @Nullable Object payload) {
    return enqueue(taskType, payload, EnqueueOptions.builder());
  }

  private UUID enqueue(String taskType, @Nullable Object payload, EnqueueOptions.Builder options) {
    return queue.enqueue(taskType, payload, options.queue(queueName).build()).taskId();
  }

  private record State(
      String state,
      int attempt,
      @Nullable Object result,
      @Nullable Map<String, @Nullable Object> error) {}

  private static State state(UUID taskId) throws SQLException {
    try (Connection connection = ScratchDatabase.connect();
        PreparedStatement statement = connection.prepareStatement(STATE)) {
      statement.setString(1, taskId.toString());
      try (ResultSet result = statement.executeQuery()) {
        assertTrue(result.next(), "the task exists");
        String text = result.getString("result");
        String error = result.getString("error");
        return new State(
            result.getString("state"),
            result.getInt("attempt"),
            text == null ? null : Json.parse(text),
            error == null ? null : Json.object(Json.parse(error)));
      }
    }
  }

  private static void execute(String sql, @Nullable String parameter) throws SQLException {
    try (Connection connection = ScratchDatabase.connect();
        PreparedStatement statement = connection.prepareStatement(sql)) {
      if (parameter != null) {
        statement.setString(1, parameter);
      }
      statement.execute();
    }
  }

  private static long count(String sql, String parameter) throws SQLException {
    try (Connection connection = ScratchDatabase.connect();
        PreparedStatement statement = connection.prepareStatement(sql)) {
      statement.setString(1, parameter);
      try (ResultSet result = statement.executeQuery()) {
        result.next();
        return result.getLong(1);
      }
    }
  }

  /**
   * Wakes a task that a durable timer suspended. The timer is long enough that it cannot elapse on
   * a slow runner, so the test rewinds it and promotes it, as the shared runtime fixture does.
   */
  private static void wake(UUID taskId) throws SQLException {
    execute(
        "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() - interval '1 millisecond'"
            + " WHERE task_id = ?::uuid",
        taskId.toString());
    execute("SELECT * FROM workhorse.tick_v1(100, 100)", null);
  }

  /** Runs passes of {@code worker} until {@code taskId} reaches {@code expected}. */
  private static State drive(Worker worker, UUID taskId, String expected) throws SQLException {
    for (int pass = 0; pass < 20; pass++) {
      State current = state(taskId);
      if (current.state.equals(expected)) {
        return current;
      }
      execute("SELECT * FROM workhorse.tick_v1(100, 100)", null);
      worker.runOnce();
    }
    State last = state(taskId);
    assertEquals(expected, last.state, "the task did not reach " + expected + ": " + last.error);
    return last;
  }

  private static Map<String, @Nullable Object> object(@Nullable Object... members) {
    Map<String, @Nullable Object> object = new LinkedHashMap<>();
    for (int index = 0; index < members.length; index += 2) {
      object.put((String) members[index], members[index + 1]);
    }
    return object;
  }

  // Checkpoints and suspension.

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aCancelledLeaseRefusesACachedHitOrAnOutstandingSave(boolean cached) throws Exception {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, RateLimit.every(Duration.ofHours(1)))));
    UUID id = enqueue("stale", null);
    AtomicInteger operations = new AtomicInteger();
    Worker worker =
        worker()
            .lease(Duration.ofMinutes(2))
            .heartbeat(Duration.ofSeconds(30))
            .handle(
                "stale",
                Object.class,
                (context, payload) -> {
                  if (cached) {
                    context.checkpoint("charge", String.class, () -> "saved");
                    queue.cancel(id, "test", "cancel before read");
                  }
                  var permit = new CheckpointPermit("provider");
                  assertThrows(
                      LeaseLostException.class,
                      () ->
                          context.checkpoint(
                              "charge",
                              String.class,
                              null,
                              permit,
                              () -> {
                                operations.incrementAndGet();
                                queue.cancel(id, "test", "cancel before save");
                                return "not saved";
                              }));
                  assertThrows(
                      LeaseLostException.class,
                      () -> context.checkpoint("other", String.class, null, permit, () -> "wrong"));
                  assertFalse(context.isCancelled());
                  assertThrows(
                      LeaseLostException.class,
                      () ->
                          context.checkpoint(
                              "ordinary", Integer.class, operations::incrementAndGet));
                  if (cached) {
                    assertEquals(
                        "saved", context.checkpoint("charge", String.class, () -> "wrong"));
                  }
                  return "cannot settle";
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("canceled", state(id).state);
    assertEquals(cached ? 0 : 1, operations.get());
    assertEquals(
        cached ? 1 : 0,
        count(
            "SELECT count(*) FROM workhorse.task_checkpoint WHERE task_id = ?::uuid",
            id.toString()));
  }

  @Test
  void anOrdinaryStaleSaveDoesNotChangeLaterOrdinaryCalls() throws Exception {
    UUID id = enqueue("ordinary-stale", null);
    var calls = new AtomicInteger();
    Worker worker =
        worker()
            .lease(Duration.ofMinutes(2))
            .heartbeat(Duration.ofSeconds(30))
            .handle(
                "ordinary-stale",
                Object.class,
                (context, payload) -> {
                  queue.cancel(id, "test", "cancel before save");
                  for (String name : List.of("first", "second")) {
                    assertThrows(
                        LeaseLostException.class,
                        () -> context.checkpoint(name, Integer.class, calls::incrementAndGet));
                  }
                  return "cannot settle";
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("canceled", state(id).state);
    assertEquals(2, calls.get());
  }

  @Test
  void anEffectWithoutASaveNeedsAnotherChargeWithTheSameProviderKey() throws Exception {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, new RateLimit(1, Duration.ofDays(1), 2))));
    UUID id =
        enqueue(
            "retry",
            null,
            EnqueueOptions.builder()
                .maxAttempts(2)
                .retryPolicy(Map.of("type", "fixed", "delayMs", 0)));
    List<String> keys = new CopyOnWriteArrayList<>();
    Worker worker =
        worker()
            .handle(
                "retry",
                Object.class,
                (context, payload) ->
                    context.checkpoint(
                        "charge",
                        String.class,
                        null,
                        new CheckpointPermit("provider"),
                        () -> {
                          keys.add(context.task().id() + ":charge");
                          if (context.task().attempt() == 1) {
                            throw new IllegalStateException("lost effect result");
                          }
                          return "saved";
                        }))
            .build();
    assertEquals("saved", drive(worker, id, "succeeded").result);
    assertEquals(List.of(id + ":charge", id + ":charge"), keys);
    assertEquals(
        1,
        count(
            "SELECT count(*) FROM workhorse.budget_bucket WHERE budget_name = ? AND tokens < 1",
            "provider"));
  }

  @Test
  void chargesBeforeCallingAndReadsEvenACachedNullBeforeBudgetChecks() throws Exception {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, new RateLimit(1, Duration.ofHours(1), 2))));
    UUID taskId = enqueue("charge", null, EnqueueOptions.builder().budget("own"));
    Worker worker =
        worker()
            .handle(
                "charge",
                Object.class,
                (ctx, payload) -> {
                  CheckpointOptions input = CheckpointOptions.input(null);
                  assertTrue(ctx.getCheckpoint("part").isEmpty());
                  assertNull(
                      ctx.checkpoint(
                          "part",
                          Object.class,
                          input,
                          new CheckpointPermit("provider", 2),
                          () -> {
                            assertEquals(
                                1,
                                count(
                                    "SELECT count(*) FROM workhorse.budget_bucket WHERE budget_name = ? AND tokens = 0",
                                    "provider"));
                            return null;
                          }));
                  TaskCheckpoint record = ctx.getCheckpoint("part").orElseThrow();
                  assertEquals(Checkpoints.inputFingerprint(null), record.inputFingerprint());
                  CheckpointPermit own = new CheckpointPermit("own", 1_000_000);
                  assertNull(ctx.checkpoint("part", Object.class, null, own, () -> "wrong"));
                  var conflict =
                      assertThrows(
                          CheckpointInputConflictException.class,
                          () ->
                              ctx.checkpoint(
                                  "part",
                                  Object.class,
                                  CheckpointOptions.input(5),
                                  own,
                                  () -> "wrong"));
                  assertEquals(record.inputFingerprint(), conflict.storedFingerprint());
                  assertEquals(Checkpoints.inputFingerprint(5), conflict.requestedFingerprint());
                  return ctx.checkpoint(
                      "part", Object.class, input, new CheckpointPermit("missing"), () -> "wrong");
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("succeeded", state(taskId).state);
    assertNull(state(taskId).result);
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void sharesOneOperationWithAnotherPolicyAndChecksJoinerInput(boolean permitFirst)
      throws Exception {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, RateLimit.every(Duration.ofHours(1)))));
    UUID id = enqueue("mixed", null);
    Worker worker =
        worker()
            .handle(
                "mixed",
                Object.class,
                (ctx, payload) -> {
                  var input = CheckpointOptions.input(1);
                  var called = new CountDownLatch(1);
                  var release = new CountDownLatch(1);
                  Callable<String> callback =
                      () -> {
                        called.countDown();
                        assertTrue(release.await(10, TimeUnit.SECONDS));
                        return "shared";
                      };
                  var first =
                      new FutureTask<String>(
                          () ->
                              permitFirst
                                  ? ctx.checkpoint(
                                      "part",
                                      String.class,
                                      input,
                                      new CheckpointPermit("provider"),
                                      callback)
                                  : ctx.checkpoint("part", String.class, input, callback));
                  Thread.startVirtualThread(first);
                  assertTrue(called.await(10, TimeUnit.SECONDS));
                  var second =
                      new FutureTask<String>(
                          () ->
                              permitFirst
                                  ? ctx.checkpoint("part", String.class, () -> "wrong")
                                  : ctx.checkpoint(
                                      "part",
                                      String.class,
                                      null,
                                      new CheckpointPermit("missing"),
                                      () -> "wrong"));
                  try {
                    assertThrows(
                        CheckpointInputConflictException.class,
                        () ->
                            ctx.checkpoint(
                                "part",
                                String.class,
                                CheckpointOptions.input(null),
                                new CheckpointPermit("missing"),
                                () -> "wrong"));
                    startJoiner(second);
                  } finally {
                    release.countDown();
                  }
                  return List.of(first.get(5, TimeUnit.SECONDS), second.get(5, TimeUnit.SECONDS));
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals(List.of("shared", "shared"), state(id).result);
    assertEquals(
        permitFirst ? 1 : 0,
        count("SELECT count(*) FROM workhorse.budget_bucket WHERE budget_name = ?", "provider"));
  }

  private static void startJoiner(FutureTask<String> second) throws InterruptedException {
    Thread joiner = Thread.startVirtualThread(second);
    long limit = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
    while (joiner.getState() != Thread.State.WAITING && System.nanoTime() < limit) {
      Thread.sleep(1);
    }
    assertEquals(Thread.State.WAITING, joiner.getState());
  }

  @ParameterizedTest
  @ValueSource(strings = {"shutdown", "finish", "stale permit"})
  void ordinaryJoinerSharesTheSaveErrorEvenWhenAdmissionStops(String reason) throws Exception {
    ClaimedTask task =
        new ClaimedTask(
            UUID.randomUUID(),
            queueName,
            "sample",
            0,
            null,
            null,
            null,
            false,
            null,
            1,
            1,
            null,
            null,
            null,
            null,
            1,
            null);
    try (Worker worker = worker().build()) {
      TaskCancellation token = new TaskCancellation();
      TaskContext ctx =
          new TaskContext(worker, task, token, new Worker.Arbiter(), permitted -> false);
      var second = new FutureTask<>(() -> ctx.checkpoint("part", String.class, () -> "wrong"));
      Callable<String> callback =
          () -> {
            startJoiner(second);
            switch (reason) {
              case "shutdown" -> token.cancel(CancellationReason.SHUTDOWN);
              case "finish" -> ctx.finish();
              case "stale permit" ->
                  assertThrows(
                      LeaseLostException.class,
                      () ->
                          ctx.checkpoint(
                              "other",
                              String.class,
                              null,
                              new CheckpointPermit("other"),
                              () -> "wrong"));
              default -> throw new AssertionError(reason);
            }
            return "value";
          };
      var failure =
          assertThrows(
              LeaseLostException.class, () -> ctx.checkpoint("part", String.class, callback));
      var joined = assertThrows(ExecutionException.class, () -> second.get(5, TimeUnit.SECONDS));
      assertSame(failure, joined.getCause());
    }
  }

  @ParameterizedTest
  @CsvSource({"false, false", "true, false", "false, true", "true, true"})
  void shutdownDuringCallbackKeepsTheSaveAndCancelsOnlyPermitJoins(
      boolean firstPermitted, boolean secondPermitted) throws SQLException {
    var permit = new CheckpointPermit("provider");
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, RateLimit.every(Duration.ofHours(1)))));
    UUID id = enqueue("shutdown", null);
    Worker worker =
        worker()
            .handle(
                "shutdown",
                Object.class,
                (ctx, payload) -> {
                  var second =
                      new FutureTask<>(
                          () ->
                              secondPermitted
                                  ? ctx.checkpoint(
                                      "part", String.class, null, permit, () -> "wrong")
                                  : ctx.checkpoint("part", String.class, () -> "wrong"));
                  Callable<String> callback =
                      () -> {
                        startJoiner(second);
                        ((TaskCancellation) ctx.cancellation()).cancel(CancellationReason.SHUTDOWN);
                        if (firstPermitted || secondPermitted) {
                          var failed =
                              assertThrows(
                                  ExecutionException.class, () -> second.get(5, TimeUnit.SECONDS));
                          assertInstanceOf(CancelledException.class, failed.getCause());
                        }
                        return "saved";
                      };
                  String result =
                      firstPermitted
                          ? ctx.checkpoint("part", String.class, null, permit, callback)
                          : ctx.checkpoint("part", String.class, callback);
                  if (!firstPermitted && !secondPermitted) {
                    assertEquals(result, second.get(5, TimeUnit.SECONDS));
                  }
                  return result;
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("saved", state(id).result);
    assertEquals(
        1,
        count(
            "SELECT count(*) FROM workhorse.task_checkpoint WHERE task_id = ?::uuid",
            id.toString()));
  }

  @Test
  void wrappedOwnBudgetAndOversizeEndTheTaskButBadConfigurationRetries() throws Exception {
    queue.syncBudgets(
        "test",
        List.of(
            new BudgetDefinition("parallel", 1, null),
            new BudgetDefinition("small", null, RateLimit.every(Duration.ofDays(1)))));
    for (String reason :
        List.of("missing_budget", "no_rate", "over_burst", "own_budget", "large")) {
      String budget =
          switch (reason) {
            case "over_burst", "large" -> "small";
            case "no_rate" -> "parallel";
            default -> reason;
          };
      CheckpointPermit permit = new CheckpointPermit(budget, reason.equals("large") ? 1 : 2);
      var configuration = new AtomicReference<CheckpointPermitConfigurationException>();
      UUID id =
          enqueue(
              reason,
              null,
              EnqueueOptions.builder()
                  .budget("own_budget")
                  .maxAttempts(2)
                  .retryPolicy(Map.of("type", "fixed", "delayMs", 0)));
      Worker worker =
          worker()
              .retryDelay((attempt, task) -> Duration.ofHours(1))
              .handle(
                  reason,
                  Object.class,
                  (ctx, payload) -> {
                    try {
                      return ctx.checkpoint(
                          "charge", String.class, null, permit, () -> "x".repeat(1_048_576));
                    } catch (CheckpointPermitConfigurationException refusal) {
                      configuration.set(refusal);
                      throw new CompletionException(refusal);
                    } catch (CheckpointPermitConflictException refusal) {
                      assertEquals(reason, refusal.reason());
                      assertEquals("charge", refusal.name());
                      assertEquals(budget, refusal.budget());
                      assertEquals(2, refusal.cost());
                      throw new CompletionException(refusal);
                    } catch (CheckpointValueSizeLimitException refusal) {
                      throw new CompletionException(refusal);
                    }
                  })
              .build();
      State failed = drive(worker, id, "failed");
      boolean terminal = reason.equals("own_budget") || reason.equals("large");
      assertEquals(terminal ? 1 : 2, failed.attempt, reason);
      if (!terminal) {
        var refusal = configuration.get();
        assertNotNull(refusal);
        assertEquals(WorkhorseException.class, refusal.getClass().getSuperclass());
        assertEquals("checkpoint", refusal.operation());
        assertEquals("charge", refusal.name());
        assertEquals(budget, refusal.budget());
        assertEquals(2, refusal.cost());
        assertEquals(reason, refusal.reason());
        assertEquals(
            "checkpoint charge cannot charge budget " + budget + ": " + reason,
            refusal.getMessage());
      }
    }
  }

  @Test
  void suspendsATaskAndResumesItOnASecondWorkerThatReadsTheCheckpoint() throws SQLException {
    UUID taskId = enqueue("prepare-then-wait", null);
    AtomicInteger operations = new AtomicInteger();
    AtomicReference<@Nullable TaskCheckpoint> seen = new AtomicReference<>();
    Handler<@Nullable Object> handler =
        (ctx, payload) -> {
          seen.set(ctx.getCheckpoint("prepare").orElse(null));
          Map<?, ?> prepared =
              ctx.checkpoint(
                  "prepare", Map.class, () -> object("operation", operations.incrementAndGet()));
          ctx.sleep("after-prepare", Duration.ofSeconds(30));
          return object("prepared", prepared);
        };

    Worker first =
        worker("jvm-durable-first").handle("prepare-then-wait", Object.class, handler).build();
    assertTrue(first.runOnce());
    State suspended = state(taskId);
    assertEquals("scheduled", suspended.state);
    assertNull(seen.get(), "the first attempt read no checkpoint");
    assertEquals(
        0,
        count(
            "SELECT count(*) FROM workhorse.attempt_history WHERE task_id = ?::uuid",
            taskId.toString()),
        "a suspension charges no attempt");

    wake(taskId);
    Worker second =
        worker("jvm-durable-second").handle("prepare-then-wait", Object.class, handler).build();
    State done = drive(second, taskId, "succeeded");
    assertEquals(1, done.attempt, "the resume runs the same attempt");
    assertEquals(object("prepared", object("operation", 1L)), done.result);
    assertEquals(1, operations.get(), "the checkpoint operation ran once");
    TaskCheckpoint checkpoint = seen.get();
    assertNotNull(checkpoint, "the second worker read the checkpoint");
    assertEquals(first.workerId(), checkpoint.workerId());
    assertEquals(object("operation", 1L), checkpoint.value());
    assertNull(checkpoint.inputFingerprint());
  }

  @Test
  void replaysACheckpointAndANullValueOnTheNextAttempt() throws SQLException {
    UUID taskId =
        enqueue(
            "checkpoint-retry",
            null,
            EnqueueOptions.builder()
                .maxAttempts(2)
                .retryPolicy(Map.of("type", "fixed", "delayMs", 0)));
    AtomicInteger operations = new AtomicInteger();
    Worker worker =
        worker()
            .handle(
                "checkpoint-retry",
                Object.class,
                (ctx, payload) -> {
                  Object empty =
                      ctx.checkpoint(
                          "empty",
                          Object.class,
                          () -> {
                            operations.incrementAndGet();
                            return null;
                          });
                  Long count =
                      ctx.checkpoint(
                          "count", Long.class, () -> (long) operations.incrementAndGet());
                  if (ctx.task().attempt() == 1) {
                    throw new IllegalStateException("first attempt fails after its checkpoints");
                  }
                  return object("empty", empty, "count", count);
                })
            .build();
    State done = drive(worker, taskId, "succeeded");
    assertEquals(2, done.attempt);
    assertEquals(object("empty", null, "count", 2L), done.result);
    assertEquals(2, operations.get(), "each operation ran in the first attempt only");
  }

  @Test
  void concurrentCallsWithOneNameShareOneOperation() throws SQLException {
    UUID taskId = enqueue("concurrent-checkpoint", null);
    AtomicInteger operations = new AtomicInteger();
    Worker worker =
        worker()
            .handle(
                "concurrent-checkpoint",
                Object.class,
                (ctx, payload) -> {
                  AtomicReference<@Nullable Object> other = new AtomicReference<>();
                  Thread second =
                      Thread.ofVirtual()
                          .unstarted(
                              () ->
                                  other.set(
                                      ctx.checkpoint(
                                          "shared",
                                          Long.class,
                                          () -> (long) operations.incrementAndGet())));
                  Long mine =
                      ctx.checkpoint(
                          "shared",
                          Long.class,
                          () -> {
                            // The second call starts while this operation runs, and waits for it.
                            second.start();
                            while (second.isAlive() && second.getState() != Thread.State.WAITING) {
                              Thread.sleep(1);
                            }
                            return (long) operations.incrementAndGet();
                          });
                  second.join();
                  return List.of(mine, other.get());
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals(List.of(1L, 1L), state(taskId).result);
    assertEquals(1, operations.get());
  }

  @Test
  void aDifferentCheckpointInputFailsTheTaskWithoutRunningTheOperation() throws SQLException {
    UUID taskId =
        enqueue(
            "checkpoint-input",
            null,
            EnqueueOptions.builder()
                .maxAttempts(3)
                .retryPolicy(Map.of("type", "fixed", "delayMs", 0)));
    AtomicInteger operations = new AtomicInteger();
    Worker worker =
        worker()
            .handle(
                "checkpoint-input",
                Object.class,
                (ctx, payload) -> {
                  // The first two attempts give the same input, and the third another one.
                  long cents = ctx.task().attempt() < 3 ? 1000 : 900;
                  ctx.checkpoint(
                      "charge-card",
                      Object.class,
                      CheckpointOptions.input(object("amountCents", cents)),
                      () -> object("chargedCents", operations.incrementAndGet()));
                  throw new IllegalStateException("attempt " + ctx.task().attempt() + " fails");
                })
            .build();
    State failed = drive(worker, taskId, "failed");
    assertEquals(3, failed.attempt);
    assertNotNull(failed.error);
    assertEquals("CheckpointInputConflictException", failed.error.get("name"));
    assertEquals(1, operations.get(), "only the first attempt ran the operation");
    List<TaskCheckpoint> stored = new ArrayList<>();
    try (Connection connection = ScratchDatabase.connect()) {
      for (var row :
          run.workhorse.internal.Sql.rows(
              connection, SqlCatalogue.LIST_CHECKPOINTS, taskId.toString())) {
        stored.add(
            new TaskCheckpoint(
                taskId,
                row.requiredText("checkpoint_name"),
                row.json("checkpoint_value"),
                row.requiredInteger("attempt"),
                row.requiredLong("fence_token"),
                row.requiredText("worker_id"),
                row.requiredInstant("created_at"),
                row.text("input_fingerprint")));
      }
    }
    assertEquals(1, stored.size());
    assertEquals(
        Checkpoints.inputFingerprint(object("amountCents", 1000L)),
        stored.get(0).inputFingerprint());
  }

  @Test
  void aHandlerThatCatchesTheSuspensionStillSuspends() throws SQLException {
    UUID taskId = enqueue("swallowing", null);
    AtomicReference<@Nullable Throwable> caught = new AtomicReference<>();
    RecordingLogger logs = new RecordingLogger();
    Worker worker =
        worker()
            .logger(logs)
            .handle(
                "swallowing",
                Object.class,
                (ctx, payload) -> {
                  try {
                    ctx.sleep("nap", Duration.ofSeconds(30));
                  } catch (Throwable error) {
                    caught.set(error);
                  }
                  assertThrows(CancelledException.class, () -> ctx.setProgress(1));
                  assertThrows(
                      CancelledException.class,
                      () -> ctx.cooldown("vendor", Duration.ofSeconds(1)));
                  return "ignored";
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("scheduled", state(taskId).state);
    assertInstanceOf(Error.class, caught.get());
    // SM-2016: the warning is the only record that the handler swallowed its suspension.
    List<String> swallowed = logs.messages("workhorse.handler.signal_swallowed");
    assertEquals(1, swallowed.size(), String.valueOf(logs.records));
    assertTrue(swallowed.get(0).startsWith("WARNING "), swallowed.get(0));
    assertTrue(swallowed.get(0).contains("workhorse.handler.outcome=suspended"), swallowed.get(0));
    assertTrue(swallowed.get(0).contains("workhorse.task.id=" + taskId), swallowed.get(0));
    assertTrue(
        swallowed.get(0).contains("workhorse.worker.id=" + worker.workerId()), swallowed.get(0));
  }

  /** A logger that keeps each record as its level and its message. */
  private static final class RecordingLogger implements System.Logger {
    final List<String> records = new CopyOnWriteArrayList<>();

    List<String> messages(String event) {
      return records.stream()
          .filter(record -> record.contains("event.name=" + event + ","))
          .toList();
    }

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
      records.add(level.getName() + " " + message);
    }

    @Override
    public void log(
        Level level,
        java.util.@Nullable ResourceBundle bundle,
        @Nullable String format,
        @Nullable Object... parameters) {
      log(level, bundle, format, (Throwable) null);
    }
  }

  /** A logger that throws an {@link AssertionError} for one event. */
  private static final class FailingLogger implements System.Logger {
    private final String event;

    FailingLogger(String event) {
      this.event = event;
    }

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
        java.util.@Nullable ResourceBundle bundle,
        @Nullable String message,
        @Nullable Throwable thrown) {
      if (message != null && message.contains("event.name=" + event)) {
        throw new AssertionError("the logger fails");
      }
    }

    @Override
    public void log(
        Level level,
        java.util.@Nullable ResourceBundle bundle,
        @Nullable String format,
        @Nullable Object... parameters) {
      log(level, bundle, format, (Throwable) null);
    }
  }

  @Test
  void aLoggerErrorAfterTheReleaseStillSuspendsTheTask() throws SQLException {
    // A JVM regression test from review round 2 of SM-1387: the release of a durable write must
    // suspend the handler even when the bookkeeping after it throws an Error.
    UUID taskId = enqueue("failing-log", null);
    AtomicReference<@Nullable CancellationReason> reason = new AtomicReference<>();
    Worker worker =
        worker()
            .logger(new FailingLogger("workhorse.task.wait_processed"))
            .handle(
                "failing-log",
                Object.class,
                (ctx, payload) -> {
                  try {
                    ctx.sleep("nap", Duration.ofSeconds(30));
                  } finally {
                    reason.set(ctx.cancellation().reason());
                  }
                  return "not reached";
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("scheduled", state(taskId).state);
    assertEquals(CancellationReason.SUSPENDED, reason.get());
  }

  @Test
  void anInvalidNameThrowsBeforeAnyStatement() throws SQLException {
    UUID taskId = enqueue("invalid-names", null);
    List<Class<?>> thrown = new CopyOnWriteArrayList<>();
    Worker worker =
        worker()
            .handle(
                "invalid-names",
                Object.class,
                (ctx, payload) -> {
                  String tooLong = "x".repeat(201);
                  List<Runnable> calls =
                      List.of(
                          () -> ctx.checkpoint("", Object.class, () -> 1),
                          () -> ctx.checkpoint(tooLong, Object.class, () -> 1),
                          () -> ctx.sleep("", Duration.ofSeconds(1)),
                          () -> ctx.sleep("nap", Duration.ZERO),
                          () -> ctx.sleepUntil("nap", Instant.now().plus(Duration.ofDays(366))),
                          () -> ctx.waitForSignal(" padded", Object.class, null),
                          () -> ctx.waitForSignal("approved", Object.class, Duration.ofDays(8)),
                          () -> ctx.receiveSignal(" padded", "first", Object.class, null),
                          () -> ctx.receiveSignal("updates", " padded", Object.class, null),
                          () -> ctx.receiveSignal("updates", tooLong, Object.class, null),
                          () -> ctx.receiveSignal("updates", "first", Object.class, Duration.ZERO),
                          () -> ctx.waitForHuman("review ", null, Object.class, null),
                          () ->
                              ctx.runChild(
                                  "", "child", null, EnqueueOptions.defaults(), Object.class),
                          () ->
                              ctx.runChildIn(
                                  "",
                                  "one",
                                  "child",
                                  null,
                                  EnqueueOptions.defaults(),
                                  Object.class),
                          () ->
                              ctx.runChildrenIn(
                                  tooLong, List.of(ChildRequest.of("one", "child", null))),
                          () -> ctx.runChildrenIn("empty", List.of()),
                          () -> ctx.runChildrenAllIn("empty", List.of()),
                          () ->
                              ctx.runChildrenIn(
                                  "\0", List.of(ChildRequest.of("one", "child", null))),
                          () ->
                              ctx.runChildrenAllIn(
                                  "\ud800", List.of(ChildRequest.of("one", "child", null))),
                          () ->
                              ctx.runChildren(
                                  List.of(
                                      ChildRequest.of("same", "child", null),
                                      ChildRequest.of("same", "child", null))));
                  for (Runnable call : calls) {
                    try {
                      call.run();
                    } catch (IllegalArgumentException expected) {
                      thrown.add(expected.getClass());
                    }
                  }
                  return null;
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals(20, thrown.size());
    assertEquals("succeeded", state(taskId).state);
    assertEquals(
        0,
        count(
            "SELECT count(*) FROM workhorse.task_wait WHERE task_id = ?::uuid", taskId.toString()));
  }

  // Durable timers.

  @Test
  void aTimerThatElapsedReturnsAtOnce() throws SQLException {
    UUID taskId = enqueue("past-timer", null);
    Worker worker =
        worker()
            .handle(
                "past-timer",
                Object.class,
                (ctx, payload) -> {
                  ctx.sleepUntil("past", Instant.now().minusSeconds(1));
                  return "woke";
                })
            .build();
    assertTrue(worker.runOnce());
    State done = state(taskId);
    assertEquals("succeeded", done.state);
    assertEquals("woke", done.result);
  }

  @Test
  void anAbsoluteTimerSuspendsUntilItsTimeAndThenReturns() throws SQLException {
    UUID taskId = enqueue("future-timer", null);
    Instant wakeAt = Instant.now().plusSeconds(60);
    AtomicInteger runs = new AtomicInteger();
    Worker worker =
        worker()
            .handle(
                "future-timer",
                Object.class,
                (ctx, payload) -> {
                  runs.incrementAndGet();
                  ctx.sleepUntil("later", wakeAt);
                  return runs.get();
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("scheduled", state(taskId).state);
    wake(taskId);
    assertEquals(2L, drive(worker, taskId, "succeeded").result);
  }

  // Signal and human-decision waits.

  @Test
  void aSignalWaitSuspendsAndReturnsTheDeliveredPayload() throws SQLException {
    UUID taskId = enqueue("await-signal", null);
    Worker worker =
        worker()
            .handle(
                "await-signal",
                Object.class,
                (ctx, payload) ->
                    object("signal", ctx.waitForSignal("approved", Map.class, Duration.ofHours(1))))
            .build();
    assertTrue(worker.runOnce());
    assertFalse(state(taskId).state.equals("succeeded"));
    queue.sendSignal(taskId, "approved", object("by", "ops"), "signal-1", "test");
    State done = drive(worker, taskId, "succeeded");
    assertEquals(object("signal", object("by", "ops")), done.result);
    assertEquals(1, done.attempt);
  }

  @Test
  void retryCheckpointSuspendsAndReplaysWithTheRegisteredInput() throws SQLException {
    UUID id = enqueue("pay", null, EnqueueOptions.builder().handlerVersion("v1").maxAttempts(1));
    Duration delay = Duration.ofHours(1);
    AtomicInteger starts = new AtomicInteger();
    List<CompensationRegistration> registrations = new CopyOnWriteArrayList<>();
    TaskCompensation cleanup = new TaskCompensation(queueName, "refund", "reverse-42", "v2");
    Worker worker =
        worker()
            .handleVersioned(
                "pay",
                "v1",
                Object.class,
                (context, payload) -> {
                  registrations.add(context.registerCompensation("charge", "42", cleanup));
                  assertThrows(
                      OperationRefusedException.class,
                      () -> context.checkpoint("charge", String.class, () -> "unexpected"));
                  assertThrows(
                      ConflictException.class,
                      () -> context.registerCompensation("charge", "other", cleanup));
                  assertThrows(
                      ConflictException.class,
                      () ->
                          context.registerCompensation(
                              "charge", "42", new TaskCompensation(queueName, "other", null)));
                  Callable<String> operation =
                      () -> {
                        if (starts.incrementAndGet() == 1) {
                          throw new IllegalStateException("retry");
                        }
                        return "charged";
                      };
                  String result =
                      context.retryCheckpoint("charge", String.class, "42", 2, delay, operation);
                  assertEquals(
                      result,
                      context.retryCheckpoint("charge", String.class, "42", 2, delay, operation));
                  assertEquals(
                      Checkpoints.inputFingerprint("42"),
                      context.getCheckpoint("charge").orElseThrow().inputFingerprint());
                  assertEquals(
                      "input_conflict",
                      assertThrows(
                              OperationRefusedException.class,
                              () ->
                                  context.retryCheckpoint(
                                      "charge", String.class, "other", 2, delay, operation))
                          .status());
                  assertEquals(
                      "policy_conflict",
                      assertThrows(
                              OperationRefusedException.class,
                              () ->
                                  context.retryCheckpoint(
                                      "charge", String.class, "42", 3, delay, operation))
                          .status());
                  return result;
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("scheduled", state(id).state);
    assertEquals(1, starts.get());
    wake(id);
    State done = drive(worker, id, "succeeded");
    assertEquals("charged", done.result);
    assertEquals(1, done.attempt);
    assertEquals(2, starts.get());
    assertEquals(
        List.of(
            new CompensationRegistration(CompensationRegistration.Status.REGISTERED, 1),
            new CompensationRegistration(CompensationRegistration.Status.EXISTING, 1)),
        registrations);
  }

  @Test
  void retryCheckpointCountsStartsAcrossAttemptsAndDoesNotRetryASave() throws SQLException {
    UUID id =
        enqueue(
            "bounded",
            null,
            EnqueueOptions.builder()
                .handlerVersion("v1")
                .maxAttempts(2)
                .retryPolicy(Map.of("type", "fixed", "delayMs", 0)));
    AtomicInteger starts = new AtomicInteger();
    Duration delay = Duration.ofHours(1);
    IllegalStateException failure = new IllegalStateException("provider refused");
    Worker worker =
        worker()
            .handleVersioned(
                "bounded",
                "v1",
                Object.class,
                (context, payload) -> {
                  Callable<String> operation =
                      () -> {
                        starts.incrementAndGet();
                        throw failure;
                      };
                  if (context.task().attempt() == 1) {
                    assertThrows(
                        IllegalArgumentException.class,
                        () ->
                            context.retryCheckpoint(
                                "\uD800", String.class, null, 1, delay, operation));
                    assertThrows(
                        IllegalArgumentException.class,
                        () ->
                            context.retryCheckpoint(
                                "charge", String.class, null, 101, delay, operation));
                    assertThrows(
                        IllegalArgumentException.class,
                        () ->
                            context.retryCheckpoint(
                                "charge", String.class, null, 1, Duration.ZERO, operation));
                    assertSame(
                        failure,
                        assertThrows(
                            IllegalStateException.class,
                            () ->
                                context.retryCheckpoint(
                                    "charge", String.class, null, 1, delay, operation)));
                    throw failure;
                  }
                  assertEquals(
                      "exhausted",
                      assertThrows(
                              OperationRefusedException.class,
                              () ->
                                  context.retryCheckpoint(
                                      "charge", String.class, null, 1, delay, operation))
                          .status());
                  assertThrows(
                      CancellationException.class,
                      () ->
                          context.retryCheckpoint(
                              "canceled",
                              String.class,
                              null,
                              2,
                              delay,
                              () -> {
                                throw new CancellationException();
                              }));
                  assertThrows(
                      IllegalArgumentException.class,
                      () ->
                          context.retryCheckpoint(
                              "bad-save", Object.class, null, 2, delay, Object::new));
                  return "done";
                })
            .build();
    assertEquals("done", drive(worker, id, "succeeded").result);
    assertEquals(1, starts.get());
  }

  @Test
  void taskUpdatesSuspendAndReplayDecisionsWithoutReplacingState() throws SQLException {
    UUID id =
        enqueue("updates", null, EnqueueOptions.builder().handlerVersion("v1").maxAttempts(1));
    UUID first = UUID.randomUUID();
    UUID second = UUID.randomUUID();
    Map<String, String> input = Map.of("actor", "spoofed", "requestId", "spoofed");
    assertTrue(queue.getTaskUpdate(id, first).isEmpty());
    assertEquals(
        TaskUpdateStatus.UNAVAILABLE, queue.requestTaskUpdate(id, "v1", first, "ops", input));
    Worker worker =
        worker()
            .handleVersioned(
                "updates",
                "v1",
                Object.class,
                (context, payload) -> {
                  context.publishTaskState("initial");
                  assertThrows(ConflictException.class, () -> context.publishTaskState("changed"));
                  TaskUpdateDelivery update = context.receiveUpdate("first");
                  assertEquals(first, update.requestId());
                  assertEquals("ops", update.requestedBy());
                  assertEquals(input, update.input());
                  if (update.status() == TaskUpdateDelivery.Status.DELIVERED) {
                    PublishedTaskState current = queue.getTaskState(id).orElseThrow();
                    assertEquals(new PublishedTaskState("initial", 0), current);
                    assertEquals(
                        "out_of_order",
                        assertThrows(
                                OperationRefusedException.class,
                                () -> context.receiveUpdate("second"))
                            .status());
                    assertThrows(
                        ConflictException.class,
                        () ->
                            context.acknowledgeUpdate(
                                "first", first, 7, TaskUpdateDecision.APPLIED, "bad", null));
                    assertEquals(
                        TaskUpdateDecision.APPLIED,
                        context.acknowledgeUpdate(
                            "first",
                            first,
                            current.revision(),
                            TaskUpdateDecision.APPLIED,
                            null,
                            "accepted"));
                  } else {
                    assertEquals(TaskUpdateDelivery.Status.APPLIED, update.status());
                  }
                  PublishedTaskState current = queue.getTaskState(id).orElseThrow();
                  assertEquals(new PublishedTaskState(null, 1), current);
                  TaskUpdateDelivery next = context.receiveUpdate("second");
                  assertEquals(
                      new TaskUpdateDelivery(
                          TaskUpdateDelivery.Status.DELIVERED, second, "ops", null),
                      next);
                  context.acknowledgeUpdate(
                      "second",
                      second,
                      current.revision(),
                      TaskUpdateDecision.REJECTED,
                      null,
                      null);
                  assertEquals(
                      TaskUpdateDelivery.Status.REJECTED, context.receiveUpdate("second").status());
                  assertEquals(current, queue.getTaskState(id).orElseThrow());
                  return "done";
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("scheduled", state(id).state);
    assertTrue(queue.getTaskState(id).isEmpty());
    assertEquals(TaskUpdateStatus.STALE, queue.requestTaskUpdate(id, "v2", first, "ops", input));
    assertEquals(TaskUpdateStatus.PENDING, queue.requestTaskUpdate(id, "v1", first, "ops", input));
    assertEquals(
        TaskUpdateStatus.CONFLICT, queue.requestTaskUpdate(id, "v1", first, "other", input));
    assertEquals(
        TaskUpdateReceipt.Status.PENDING, queue.getTaskUpdate(id, first).orElseThrow().status());
    assertTrue(worker.runOnce());
    assertEquals("scheduled", state(id).state);
    assertEquals(TaskUpdateStatus.APPLIED, queue.requestTaskUpdate(id, "v1", first, "ops", input));
    assertEquals(TaskUpdateStatus.PENDING, queue.requestTaskUpdate(id, "v1", second, "ops", null));
    assertEquals(1, drive(worker, id, "succeeded").attempt);
    assertTrue(queue.getTaskState(id).isEmpty());
    assertEquals(
        new TaskUpdateReceipt(TaskUpdateReceipt.Status.APPLIED, "accepted", null),
        queue.getTaskUpdate(id, first).orElseThrow());
    assertEquals(
        new TaskUpdateReceipt(TaskUpdateReceipt.Status.REJECTED, null, null),
        queue.getTaskUpdate(id, second).orElseThrow());
  }

  @Test
  void terminationFencesWritesClosesReceiptsAndDispatchesCleanup() throws SQLException {
    UUID id = enqueue("cancel", null, EnqueueOptions.builder().handlerVersion("v1"));
    Admin admin = new Admin(ConnectionSource.of(dataSource));
    AdminAudit audit = new AdminAudit("ops", "stop", "request-1");
    UUID requestId = UUID.randomUUID();
    AtomicInteger fenced = new AtomicInteger();
    List<String> cleanups = new CopyOnWriteArrayList<>();
    Worker worker =
        worker()
            .handleVersioned(
                "cancel",
                "v1",
                Object.class,
                (context, payload) -> {
                  context.registerCompensation(
                      "charge",
                      "42",
                      new TaskCompensation(queueName, "refund", "reverse-42", "v2"));
                  context.publishTaskState(null);
                  assertEquals(
                      TaskUpdateStatus.PENDING,
                      queue.requestTaskUpdate(id, "v1", requestId, "ops", null));
                  assertEquals(TerminationStatus.TERMINATED, admin.terminateTask(id, audit));
                  assertThrows(LeaseLostException.class, () -> context.publishTaskState(null));
                  assertThrows(
                      LeaseLostException.class,
                      () ->
                          context.retryCheckpoint(
                              "late", String.class, null, 2, Duration.ofSeconds(1), () -> "late"));
                  fenced.incrementAndGet();
                  return "too late";
                })
            .handleVersioned(
                "refund",
                "v2",
                String.class,
                (context, payload) -> {
                  cleanups.add(payload);
                  return "reversed";
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals(1, fenced.get());
    assertEquals("canceled", state(id).state);
    assertEquals(TerminationStatus.REPLAYED, admin.terminateTask(id, audit));
    assertEquals(
        TerminationStatus.REQUEST_CONFLICT,
        admin.terminateTask(id, new AdminAudit("ops", "changed", "request-1")));
    assertEquals(
        new TaskUpdateReceipt(
            TaskUpdateReceipt.Status.CLOSED, null, TaskUpdateReceipt.Reason.CANCELED),
        queue.getTaskUpdate(id, requestId).orElseThrow());
    execute("SELECT * FROM workhorse.tick_v1(100, 100)", null);
    assertTrue(worker.runOnce());
    assertEquals(List.of("reverse-42"), cleanups);
  }

  @Test
  void anInboxReceiveReplaysWithinAndAcrossHandlerRuns() throws SQLException {
    UUID taskId = enqueue("inbox", null, EnqueueOptions.builder().handlerVersion("inbox-v1"));
    assertEquals(
        InboxSignalStatus.ACCEPTED,
        queue.sendInboxSignal(taskId, "updates", "one", "send-1", "ops", "inbox-v1"));
    Worker worker =
        worker()
            .handleVersioned(
                "inbox",
                "inbox-v1",
                Object.class,
                (ctx, payload) -> {
                  String first = ctx.receiveSignal("updates", "first", String.class, null);
                  String replay =
                      ctx.receiveSignal("updates", "first", String.class, Duration.ofHours(1));
                  assertThrows(
                      ConflictException.class,
                      () -> ctx.receiveSignal("other", "first", String.class, null));
                  String second =
                      ctx.receiveSignal("updates", "second", String.class, Duration.ofHours(1));
                  return List.of(first, replay, second);
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("scheduled", state(taskId).state);
    assertEquals(
        InboxSignalStatus.ACCEPTED,
        queue.sendInboxSignal(taskId, "updates", "two", "send-2", "ops", "inbox-v1"));
    State done = drive(worker, taskId, "succeeded");
    assertEquals(List.of("one", "one", "two"), done.result);
    assertEquals(1, done.attempt);
  }

  @Test
  void aHumanWaitSuspendsAndReturnsTheRecordedDecision() throws SQLException {
    UUID taskId = enqueue("await-human", null);
    Worker worker =
        worker()
            .handle(
                "await-human",
                Object.class,
                (ctx, payload) ->
                    ctx.waitForHuman(
                        "review", object("z", 1L, "a", "refund"), Map.class, Duration.ofHours(1)))
            .build();
    assertTrue(worker.runOnce());
    assertFalse(state(taskId).state.equals("succeeded"));
    queue.completeHumanWait(taskId, "review", object("approved", true), "decision-1", "reviewer");
    assertEquals(object("approved", true), drive(worker, taskId, "succeeded").result);
  }

  // Linked children.

  @Test
  void runChildCreatesTheChildAndReturnsItsResult() throws SQLException {
    UUID parentId = enqueue("parent", object("amount", 7L));
    EnqueueOptions options = EnqueueOptions.builder().cancelWithParent(true).build();
    AtomicInteger parentRuns = new AtomicInteger();
    Worker worker =
        worker()
            .handle(
                "parent",
                Map.class,
                (ctx, payload) -> {
                  parentRuns.incrementAndGet();
                  return object(
                      "child", ctx.runChild("double", "double", payload, options, Map.class));
                })
            .handle(
                "double",
                Map.class,
                (ctx, payload) -> object("amount", ((Long) payload.get("amount")) * 2))
            .build();
    State done = drive(worker, parentId, "succeeded");
    assertEquals(object("child", object("amount", 14L)), done.result);
    assertEquals(2, parentRuns.get(), "the join suspended the parent, and the parent ran again");
    assertEquals(1, done.attempt);
    assertEquals(
        1,
        count(
            "SELECT count(*) FROM workhorse.task_child edge JOIN workhorse.task child"
                + " ON child.id = edge.child_task_id WHERE edge.parent_task_id = ?::uuid"
                + " AND edge.request_fingerprint->'cancelWithParent' = 'true'::jsonb"
                + " AND child.queue_name = '"
                + queueName
                + "'",
            parentId.toString()),
        "the child runs on the queue of its parent");
  }

  @Test
  void runChildrenReturnsEachOutcomeByName() throws SQLException {
    UUID parentId = enqueue("fan-out", null);
    Worker worker =
        worker()
            .handle(
                "fan-out",
                Object.class,
                (ctx, payload) -> {
                  Map<String, ChildOutcome> outcomes =
                      ctx.runChildren(
                          List.of(
                              ChildRequest.of("good", "child-ok", 1L),
                              ChildRequest.of(
                                  "bad",
                                  "child-fails",
                                  2L,
                                  EnqueueOptions.builder().maxAttempts(1).build())));
                  ChildOutcome good = outcomes.get("good");
                  ChildOutcome bad = outcomes.get("bad");
                  return object(
                      "good", good.status().name(),
                      "goodResult", good.result(),
                      "bad", bad.status().name(),
                      "badError", Json.object(bad.error()).get("name"));
                })
            .handle("child-ok", Long.class, (ctx, payload) -> payload * 10)
            .handle(
                "child-fails",
                Object.class,
                (ctx, payload) -> {
                  throw new IllegalStateException("child fails");
                })
            .build();
    State done = drive(worker, parentId, "succeeded");
    assertEquals(
        object(
            "good", "SUCCEEDED",
            "goodResult", 10L,
            "bad", "FAILED",
            "badError", "IllegalStateException"),
        done.result);
  }

  @Test
  void runChildrenAllReturnsEachResultByName() throws SQLException {
    UUID parentId = enqueue("fan-out-all", null);
    EnqueueOptions options = EnqueueOptions.builder().cancelWithParent(true).build();
    Worker worker =
        worker()
            .handle(
                "fan-out-all",
                Object.class,
                (ctx, payload) ->
                    ctx.runChildrenAll(
                        List.of(
                            ChildRequest.of("one", "child-ok", 1L, options),
                            ChildRequest.of("two", "child-ok", 2L))))
            .handle("child-ok", Long.class, (ctx, payload) -> payload * 10)
            .build();
    assertEquals(object("one", 10L, "two", 20L), drive(worker, parentId, "succeeded").result);
    assertEquals(
        2,
        count(
            "SELECT count(*) FROM workhorse.task_child WHERE parent_task_id = ?::uuid"
                + " AND ((child_name = 'one' AND request_fingerprint->'cancelWithParent' = 'true'::jsonb)"
                + " OR (child_name = 'two' AND request_fingerprint->'cancelWithParent' IS NULL))",
            parentId.toString()));
  }

  @Test
  void changingOnlyCancelWithParentConflictsOnReplay() throws SQLException {
    UUID parentId = enqueue("parent", null);
    AtomicInteger runs = new AtomicInteger();
    Worker worker =
        worker()
            .handle(
                "parent",
                Object.class,
                (ctx, payload) -> {
                  EnqueueOptions options =
                      EnqueueOptions.builder().cancelWithParent(runs.incrementAndGet() > 1).build();
                  return ctx.runChildren(List.of(ChildRequest.of("one", "child", 1L, options)));
                })
            .handle("child", Long.class, (ctx, payload) -> payload)
            .build();
    State after = drive(worker, parentId, "failed");
    assertNotNull(after.error);
    assertEquals("ConflictException", after.error.get("name"));
    assertEquals(1, after.attempt);
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aNamedJoinWithoutAParentVersionFailsBeforeCreatingChildren(boolean set) throws SQLException {
    UUID parentId = enqueue("parent", null, EnqueueOptions.builder().maxAttempts(5));
    EnqueueOptions options = EnqueueOptions.builder().handlerVersion("calculate-green").build();
    Worker worker =
        worker()
            .handleVersioned(
                "parent",
                "parent-blue",
                Object.class,
                (ctx, payload) -> {
                  if (set) {
                    return ctx.runChildrenIn(
                        "first", List.of(ChildRequest.of("calculate", "tool", 1L, options)));
                  }
                  return ctx.runChildIn("first", "calculate", "tool", 1L, options, Object.class);
                })
            .build();
    assertTrue(worker.runOnce());
    State failed = state(parentId);
    assertEquals("failed", failed.state);
    assertEquals(1, failed.attempt);
    assertNotNull(failed.error);
    assertEquals("ConflictException", failed.error.get("name"));
    assertEquals(
        0,
        count(
            "SELECT count(*) FROM workhorse.task_child WHERE parent_task_id = ?::uuid",
            parentId.toString()));
    assertEquals(1, count("SELECT count(*) FROM workhorse.task WHERE queue_name = ?", queueName));
  }

  private static EnqueueOptions namedJoinOptions(
      int cost, @Nullable String version, boolean cancelWithParent) {
    return EnqueueOptions.builder()
        .budget("named-join-budget")
        .budgetCost(cost)
        .handlerVersion(version)
        .cancelWithParent(cancelWithParent)
        .build();
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void changingOnlyCancelWithParentConflictsOnNamedReplay(boolean set) throws SQLException {
    UUID parentId = enqueue("parent", null, EnqueueOptions.builder().handlerVersion("parent-blue"));
    AtomicInteger runs = new AtomicInteger();
    Worker worker =
        worker()
            .handleVersioned(
                "parent",
                "parent-blue",
                Object.class,
                (ctx, payload) -> {
                  EnqueueOptions options =
                      namedJoinOptions(2, "calculate-green", runs.incrementAndGet() > 1);
                  if (set) {
                    return ctx.runChildrenIn(
                        "first", List.of(ChildRequest.of("calculate", "tool", 1L, options)));
                  }
                  return ctx.runChildIn("first", "calculate", "tool", 1L, options, Object.class);
                })
            .handleVersioned("tool", "calculate-green", Long.class, (ctx, payload) -> payload)
            .build();
    State failed = drive(worker, parentId, "failed");
    assertEquals(2, runs.get());
    assertNotNull(failed.error);
    assertEquals("ConflictException", failed.error.get("name"));
    assertEquals(1, failed.attempt);
  }

  @Test
  void namedJoinsReplayTheContractAndCostOfEachChildWithTheSameName() throws SQLException {
    UUID parentId = enqueue("parent", null, EnqueueOptions.builder().handlerVersion("parent-blue"));
    Map<String, TaskContractVersion> versions =
        Map.of(
            "v1", new TaskContractVersion(),
            "v2", new TaskContractVersion(Map.of("type", "integer"), true),
            "v3", new TaskContractVersion(Map.of("type", "integer", "minimum", 2), true),
            "v4", new TaskContractVersion(Map.of("type", "integer", "minimum", 4), true));
    queue.syncContracts(Map.of("tool", new TaskTypeContracts("v1", versions)));
    Worker worker =
        worker()
            .handleVersioned(
                "parent",
                "parent-blue",
                Object.class,
                (ctx, payload) -> {
                  String first =
                      ctx.runChildIn(
                          "\ud83d\udc0e".repeat(200),
                          "calculate",
                          "tool",
                          1L,
                          namedJoinOptions(2, "calculate-green", true),
                          String.class);
                  var second =
                      ctx.runChildrenIn(
                          " ",
                          List.of(
                              ChildRequest.of(
                                  "calculate", "tool", 2L, namedJoinOptions(3, null, false))));
                  var third =
                      ctx.runChildrenAllIn(
                          "third",
                          List.of(
                              ChildRequest.of(
                                  "calculate",
                                  "tool",
                                  3L,
                                  namedJoinOptions(4, "calculate-green", true))));
                  return List.of(first, second.get("calculate").result(), third.get("calculate"));
                })
            .handleVersioned(
                "tool",
                "calculate-green",
                Long.class,
                (ctx, payload) -> {
                  String next = "v" + (payload + 1);
                  queue.syncContracts(Map.of("tool", new TaskTypeContracts(next, versions)));
                  return ctx.task().contractVersion();
                })
            .build();
    State done = drive(worker, parentId, "succeeded");
    assertEquals(List.of("v1", "v2", "v3"), done.result);
    assertEquals(1, done.attempt);
    assertEquals(
        3,
        count(
            "SELECT count(*) FROM workhorse.task_child edge JOIN workhorse.task child"
                + " ON child.id = edge.child_task_id WHERE edge.parent_task_id = ?::uuid"
                + " AND child.budget_name = 'named-join-budget'"
                + " AND edge.member_name = 'calculate'"
                + " AND edge.request_fingerprint->'budgetCost' = to_jsonb(child.budget_cost)"
                + " AND CASE WHEN child.contract_version = 'v2' THEN child.handler_version IS NULL"
                + " AND NOT jsonb_exists(edge.request_fingerprint, 'handlerVersion')"
                + " AND NOT edge.cancel_with_parent"
                + " AND NOT jsonb_exists(edge.request_fingerprint, 'cancelWithParent')"
                + " ELSE child.handler_version = 'calculate-green'"
                + " AND edge.cancel_with_parent"
                + " AND edge.request_fingerprint->'cancelWithParent' = 'true'::jsonb"
                + " AND edge.request_fingerprint->>'handlerVersion' = 'calculate-green' END"
                + " AND (child.contract_version, child.budget_cost)"
                + " IN (('v1', 2), ('v2', 3), ('v3', 4))",
            parentId.toString()));
  }

  @Test
  void aNamedSingleUsesTheParentResultLimit() throws SQLException {
    TaskContractVersion version =
        new TaskContractVersion(true, true, null, 8L, List.of(), List.of());
    queue.syncContracts(Map.of("parent", new TaskTypeContracts("v1", Map.of("v1", version))));
    UUID parentId =
        enqueue(
            "parent", null, EnqueueOptions.builder().handlerVersion("parent-blue").maxAttempts(5));
    Worker worker =
        worker()
            .handleVersioned(
                "parent",
                "parent-blue",
                Object.class,
                (ctx, payload) ->
                    ctx.runChildIn(
                        "first",
                        "calculate",
                        "tool",
                        null,
                        EnqueueOptions.defaults(),
                        String.class))
            .handle("tool", Object.class, (ctx, payload) -> "1234567")
            .build();
    State failed = drive(worker, parentId, "failed");
    assertEquals(1, failed.attempt);
    assertNotNull(failed.error);
    assertEquals("ChildResultLimitExceededException", failed.error.get("name"));
  }

  @Test
  void durableReplayConflictsAreTerminal() throws SQLException {
    // The cases of the shared runtime fixture durable-replay-conflicts-are-terminal in
    // protocol/v1/runtime.json. The handler throws the error each case names; a conflict ends the
    // task, and another error retries it.
    record Case(String kind, String expectedState, int expectedAttempt, String expectedName) {}
    List<Case> cases =
        List.of(
            new Case("checkpoint", "failed", 1, "ConflictException"),
            new Case("wait", "failed", 1, "ConflictException"),
            new Case("child", "failed", 1, "ConflictException"),
            new Case("child-set", "failed", 1, "ConflictException"),
            new Case("human", "failed", 1, "ConflictException"),
            new Case("child-limit", "failed", 1, "LimitExceededException"),
            new Case("child-result-limit", "failed", 1, "ChildResultLimitExceededException"),
            new Case("signal-wait", "scheduled", 2, "AlreadyWaitingException"),
            new Case("transient", "scheduled", 2, "Exception"),
            new Case("redacted-child", "failed", 1, "RedactedTaskError"));
    Map<String, String> operations =
        Map.of(
            "checkpoint", "checkpoint",
            "wait", "sleep",
            "child", "runChild",
            "child-set", "runChildren",
            "redacted-child", "runChild",
            "human", "waitForHuman");
    for (Case entry : cases) {
      queueName = "jvm-durable-conflict-" + entry.kind + "-" + UUID.randomUUID();
      UUID taskId =
          enqueue("protocol.replay-conflict", null, EnqueueOptions.builder().maxAttempts(5));
      if (entry.kind.equals("redacted-child")) {
        execute(
            "UPDATE workhorse.task SET payload_redact_keys = ARRAY['secret'] WHERE id = ?::uuid",
            taskId.toString());
      }
      AtomicInteger delays = new AtomicInteger();
      Worker worker =
          worker()
              .retryDelay(
                  (attempt, task) -> {
                    delays.incrementAndGet();
                    return Duration.ofSeconds(60);
                  })
              .handle(
                  "protocol.replay-conflict",
                  Object.class,
                  (ctx, payload) -> {
                    switch (entry.kind) {
                      case "child-limit" -> throw new LimitExceededException("runChild", "saved");
                      case "child-result-limit" ->
                          throw new ChildResultLimitExceededException(2_048, 1_024);
                      case "signal-wait" ->
                          throw new AlreadyWaitingException("waitForSignal", "saved");
                      case "transient" -> throw new Exception("transient");
                      default -> throw new ConflictException(operations.get(entry.kind), "saved");
                    }
                  })
              .build();
      assertTrue(worker.runOnce(), entry.kind);
      State after = state(taskId);
      assertEquals(entry.expectedState, after.state, entry.kind);
      assertEquals(entry.expectedAttempt, after.attempt, entry.kind);
      assertNotNull(after.error, entry.kind);
      assertEquals(entry.expectedName, after.error.get("name"), entry.kind);
      assertEquals(entry.expectedState.equals("failed") ? 0 : 1, delays.get(), entry.kind);
    }
  }

  /**
   * A handler replays the same child calls on each attempt, so each child limit refusal ends the
   * task with no retry (SM-2025).
   */
  @Test
  void childLimitRefusalsAndAChangedSet() throws SQLException {
    record Case(String shape, String state, int attempt, String name) {}
    for (Case entry :
        List.of(
            new Case("second-set", "failed", 1, "LimitExceededException"),
            new Case("second-single", "failed", 1, "LimitExceededException"),
            new Case("large-set", "failed", 1, "LimitExceededException"),
            new Case("changed-set", "failed", 1, "ConflictException"))) {
      queueName = "jvm-child-limit-" + entry.shape + "-" + UUID.randomUUID();
      UUID parentId = enqueue("agent-loop", null, EnqueueOptions.builder().maxAttempts(5));
      AtomicInteger value = new AtomicInteger(1);
      String tools = queueName + "-tools";
      EnqueueOptions options = EnqueueOptions.builder().queue(tools).build();
      Worker worker =
          worker()
              .handle(
                  "agent-loop",
                  Object.class,
                  (ctx, payload) -> {
                    switch (entry.shape) {
                      case "large-set" -> {
                        List<ChildRequest> children = new ArrayList<>();
                        for (int index = 0; index < 101; index++) {
                          children.add(ChildRequest.of("t" + index, "tool", 1L, options));
                        }
                        ctx.runChildren(children);
                      }
                      case "second-single" -> {
                        ctx.runChild("research", "tool", 1L, options, Long.class);
                        ctx.runChild(
                            "calculate", "tool", 2L, EnqueueOptions.defaults(), Long.class);
                      }
                      default -> {
                        ctx.runChildren(
                            List.of(
                                ChildRequest.of("research", "tool", (long) value.get(), options)));
                        if (entry.shape.equals("second-set")) {
                          ctx.runChildren(
                              List.of(ChildRequest.of("calculate", "tool", 2L, options)));
                        }
                      }
                    }
                    return null;
                  })
              .build();
      Worker toolWorker =
          Worker.builder(dataSource)
              .queues(tools)
              .workerName("jvm-tool-worker")
              .pollingOnly(true)
              .pollInterval(Duration.ofMillis(10))
              .disableRegistry(true)
              .handle("tool", Long.class, (ctx, payload) -> payload)
              .build();
      assertTrue(worker.runOnce(), entry.shape);
      if (!entry.shape.equals("large-set")) {
        assertTrue(toolWorker.runOnce(), entry.shape);
        if (entry.shape.equals("changed-set")) {
          value.set(2);
        }
        assertTrue(worker.runOnce(), entry.shape);
      }
      State after = state(parentId);
      assertEquals(entry.state, after.state, entry.shape);
      assertEquals(entry.attempt, after.attempt, entry.shape);
      assertNotNull(after.error, entry.shape);
      assertEquals(entry.name, after.error.get("name"), entry.shape);
    }
  }

  /**
   * The protocol text cuts the instant to milliseconds, so a target of .1239996 s sends .123 on
   * both sides of 1970 and 2000. schedule_wait_v2 compares at milliseconds.
   */
  @Test
  void sleepUntilSendsTheTargetCutToMilliseconds() throws SQLException {
    UUID taskId = enqueue("precision", null);
    Worker worker =
        worker()
            .handle(
                "precision",
                Object.class,
                (ctx, payload) -> {
                  ctx.sleepUntil("after-2000", Instant.parse("2026-01-01T12:00:00.1239996Z"));
                  ctx.sleepUntil("before-2000", Instant.parse("1999-12-31T23:59:59.1239996Z"));
                  return null;
                })
            .build();
    assertEquals("succeeded", drive(worker, taskId, "succeeded").state);
    try (Connection connection = ScratchDatabase.connect();
        PreparedStatement statement =
            connection.prepareStatement(
                "SELECT string_agg(wait_name || '=' || to_char(requested_wake_at AT TIME ZONE 'UTC',"
                    + " 'SS.US'), ',' ORDER BY wait_name) FROM workhorse.task_wait"
                    + " WHERE task_id = ?::uuid")) {
      statement.setString(1, taskId.toString());
      try (ResultSet result = statement.executeQuery()) {
        assertTrue(result.next());
        assertEquals("after-2000=00.123000,before-2000=59.123000", result.getString(1));
      }
    }
  }

  @Test
  void aCallbackThatFailedToEnqueueHasAFailure() throws SQLException {
    String lost = "jvm-lost-callbacks-" + UUID.randomUUID();
    String members = "jvm-lost-members-" + UUID.randomUUID();
    UUID groupId;
    Instant occurredAt;
    try (Connection connection = ScratchDatabase.connect()) {
      try (PreparedStatement statement =
          connection.prepareStatement(
              "SELECT DISTINCT group_id FROM workhorse.create_task_group_v1(?::jsonb, ?::jsonb, true)")) {
        statement.setString(
            1,
            Json.write(
                object(
                    "onFinish",
                    object(
                        "queue",
                        lost,
                        "type",
                        "done",
                        "payload",
                        object(),
                        "concurrencyKey",
                        "tenant-7"))));
        statement.setString(
            2, Json.write(List.of(object("queue", members, "type", "work", "payload", object()))));
        try (ResultSet result = statement.executeQuery()) {
          assertTrue(result.next());
          groupId = UUID.fromString(result.getString(1));
        }
      }
      try (PreparedStatement statement =
          connection.prepareStatement(
              "SELECT workhorse.set_queue_tier_v1(?, 'fast', 'jvm-test', 'test')")) {
        statement.setString(1, lost);
        statement.execute();
      }
      try (PreparedStatement statement =
          connection.prepareStatement(
              "SELECT workhorse.complete_v1(task_id, 'jvm-member-worker', fence_token, 'null'::jsonb)"
                  + " FROM workhorse.claim_v1(?, 'jvm-member-worker', 30000)")) {
        statement.setString(1, members);
        statement.execute();
      }
      try (PreparedStatement statement =
          connection.prepareStatement(
              "SELECT occurred_at FROM workhorse.task_group_event"
                  + " WHERE group_id = ?::uuid AND event_type = 'callback_failed'")) {
        statement.setString(1, groupId.toString());
        try (ResultSet result = statement.executeQuery()) {
          assertTrue(result.next());
          occurredAt = result.getObject(1, java.time.OffsetDateTime.class).toInstant();
        }
      }
    }
    TaskGroup group = queue.getTaskGroup(groupId).orElseThrow();
    assertEquals(1, group.callbacks().size());
    TaskGroupCallback callback = group.callbacks().get(0);
    assertNull(callback.taskId());
    TaskGroupCallbackFailure failure = callback.failure();
    assertNotNull(failure);
    assertEquals("P1007", failure.code());
    assertEquals(
        "fast-tier queue " + lost + " does not support concurrency keys", failure.message());
    assertEquals(occurredAt, failure.failedAt());
  }

  // Task groups.

  @Test
  void aMemberTaskReadsItsGroupAndAddsATaskToIt() throws SQLException {
    TaskGroupBlockResult block =
        queue.taskGroup(
            TaskGroupCallbacks.none(),
            "member group",
            builder ->
                builder.enqueue("member", null, EnqueueOptions.builder().queue(queueName).build()));
    UUID memberId = block.tasks().get(0).taskId();
    AtomicReference<@Nullable TaskGroupLink> link = new AtomicReference<>();
    AtomicReference<@Nullable UUID> added = new AtomicReference<>();
    Worker worker =
        worker()
            .handle(
                "member",
                Object.class,
                (ctx, payload) -> {
                  link.set(ctx.taskGroup().get().orElse(null));
                  if (ctx.task().id().equals(memberId)) {
                    added.set(
                        ctx.taskGroup()
                            .add(List.of(EnqueueRequest.of("member", null)))
                            .get(0)
                            .taskId());
                  }
                  return null;
                })
            .build();
    drive(worker, memberId, "succeeded");
    TaskGroupLink seen = link.get();
    assertNotNull(seen);
    assertEquals(TaskGroupRole.MEMBER, seen.role());
    assertNull(seen.callback());
    assertEquals(block.group().id(), seen.group().id());
    assertEquals("member group", seen.group().name());
    UUID addedId = added.get();
    assertNotNull(addedId);
    drive(worker, addedId, "succeeded");
    assertEquals(
        2,
        queue.listTaskGroupMembers(block.group().id()).members().size(),
        "the added task joined the group on the member's queue");
  }

  @Test
  void aTaskWithNoGroupReadsNoneAndCannotAdd() throws SQLException {
    UUID taskId = enqueue("ungrouped", null);
    AtomicReference<@Nullable Throwable> refused = new AtomicReference<>();
    AtomicReference<Boolean> present = new AtomicReference<>(true);
    Worker worker =
        worker()
            .handle(
                "ungrouped",
                Object.class,
                (ctx, payload) -> {
                  present.set(ctx.taskGroup().get().isPresent());
                  try {
                    ctx.taskGroup().add(List.of(EnqueueRequest.of("ungrouped", null)));
                  } catch (IllegalArgumentException error) {
                    refused.set(error);
                  }
                  return null;
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals("succeeded", state(taskId).state);
    assertFalse(present.get());
    assertInstanceOf(IllegalArgumentException.class, refused.get());
  }

  // Progress.

  @Test
  void setProgressStoresTheLatestValueAndANewAttemptReadsIt() throws SQLException {
    UUID taskId =
        enqueue(
            "progress",
            null,
            EnqueueOptions.builder()
                .maxAttempts(2)
                .retryPolicy(Map.of("type", "fixed", "delayMs", 0)));
    List<@Nullable Object> reads = new CopyOnWriteArrayList<>();
    Worker worker =
        worker()
            .handle(
                "progress",
                Object.class,
                (ctx, payload) -> {
                  reads.add(ctx.getProgress().map(TaskProgress::value).orElse(null));
                  if (ctx.task().attempt() == 1) {
                    TaskProgress first = ctx.setProgress(object("done", 1L));
                    assertEquals(object("done", 1L), first.value());
                    assertEquals(first, ctx.getProgress().orElseThrow());
                    throw new IllegalStateException("retry");
                  }
                  return ctx.getProgress().orElseThrow().revision();
                })
            .build();
    State done = drive(worker, taskId, "succeeded");
    assertEquals(java.util.Arrays.asList(null, object("done", 1L)), reads);
    assertEquals(1L, done.result);
  }

  @Test
  void continueAsNewStopsTheHandler() throws SQLException {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, RateLimit.every(Duration.ofHours(1)))));
    UUID taskId = enqueue("report", null);
    Worker worker =
        worker()
            .handle(
                "report",
                Object.class,
                (ctx, payload) -> {
                  if (payload != null) return payload;
                  ctx.checkpoint(
                      "page",
                      String.class,
                      null,
                      new CheckpointPermit("provider"),
                      () -> {
                        assertThrows(IllegalStateException.class, () -> ctx.continueAsNew("early"));
                        return "saved";
                      });
                  ctx.continueAsNew("next");
                  throw new AssertionError("Continuation must stop the handler");
                })
            .build();
    drive(worker, taskId, "succeeded");
    assertEquals(
        1,
        count(
            "SELECT count(*) FROM workhorse.task JOIN workhorse.task_continuation ON id = successor_task_id"
                + " WHERE payload #>> '{}' = ?",
            "next"));
  }

  @Test
  void continueAsNewReportsSuccessAfterSwallowedExit() throws SQLException {
    UUID taskId = enqueue("report", null);
    RecordingLogger logs = new RecordingLogger();
    Worker worker =
        worker()
            .logger(logs)
            .handle(
                "report",
                Object.class,
                (ctx, payload) -> {
                  if (payload != null) return payload;
                  assertThrows(Error.class, () -> ctx.continueAsNew("next"));
                  return "ignored";
                })
            .build();
    assertTrue(worker.runOnce());
    for (String name :
        List.of("workhorse.handler.signal_swallowed", "workhorse.task.execution_finished")) {
      List<String> messages =
          logs.messages(name).stream().filter(line -> line.contains(taskId.toString())).toList();
      assertEquals(1, messages.size(), String.valueOf(logs.records));
      assertTrue(messages.get(0).contains("workhorse.handler.outcome=succeeded"));
      assertTrue(messages.get(0).contains("workhorse.task.id=" + taskId));
    }
    assertTrue(
        logs.messages("workhorse.task.completed").stream()
            .noneMatch(line -> line.contains(taskId.toString())));
  }

  @Test
  void continueAsNewAtLimit() throws SQLException {
    UUID taskId = enqueue("report", null);
    execute(
        """
        INSERT INTO workhorse.task_continuation(task_id, root_task_id, generation, predecessor_task_id)
        VALUES (?::uuid, gen_random_uuid(), 100, gen_random_uuid())
        """,
        taskId.toString());
    Worker worker =
        worker()
            .handle(
                "report",
                Object.class,
                (ctx, payload) -> {
                  assertThrows(LimitExceededException.class, () -> ctx.continueAsNew("next"));
                  return "finished";
                })
            .build();
    assertEquals("finished", drive(worker, taskId, "succeeded").result);
  }

  @Test
  void cooldownReturnsTheEffectiveEndOnlyForARateBudget() throws SQLException {
    execute(
        """
        SELECT * FROM workhorse.sync_budgets_v1('test', '[
          {"name":"vendor","rate":{"limit":1,"intervalMs":1000,"burst":1}},
          {"name":"slots","maxActive":1}]')
        """,
        null);
    UUID taskId = enqueue("cooldown", null);
    AtomicReference<HandlerContext> saved = new AtomicReference<>();
    Duration day = Duration.ofDays(1);
    Worker worker =
        worker()
            .handle(
                "cooldown",
                Object.class,
                (ctx, payload) -> {
                  saved.set(ctx);
                  String limit = "é".repeat(128);
                  assertTrue(ctx.cooldown(limit, Duration.ofNanos(500_000)).isEmpty());
                  assertTrue(ctx.cooldown("slots", day).isEmpty());
                  for (String name : List.of("", "a\0b", limit + "x", "\ud800")) {
                    assertThrows(IllegalArgumentException.class, () -> ctx.cooldown(name, day));
                  }
                  for (Duration delay :
                      List.of(
                          Duration.ofNanos(-1),
                          Duration.ZERO,
                          Duration.ofNanos(499_999),
                          day.plusNanos(500_000))) {
                    assertThrows(
                        IllegalArgumentException.class, () -> ctx.cooldown("vendor", delay));
                  }
                  Instant until = ctx.cooldown("vendor", day.plusNanos(499_999)).orElseThrow();
                  BatchHandlerContext member = new BatchMemberContext(ctx);
                  assertEquals(
                      until, member.cooldown("vendor", Duration.ofMillis(1)).orElseThrow());
                  return until.toString();
                })
            .build();
    State done = drive(worker, taskId, "succeeded");
    assertEquals(
        1,
        count(
            "SELECT count(*) FROM workhorse.budget_bucket"
                + " WHERE budget_name = 'vendor' AND refilled_at = ?::timestamptz",
            (String) done.result));
    assertThrows(LeaseLostException.class, () -> saved.get().cooldown("vendor", day));
  }

  // The fast tier.

  @Test
  void aFastTierTaskRefusesEachDurableCallBeforeAnyWrite() throws SQLException {
    try (Connection connection = ScratchDatabase.connect()) {
      run.workhorse.internal.Sql.rows(
          connection, SqlCatalogue.SET_QUEUE_TIER_V1, queueName, "fast", "operator", "test");
    }
    UUID taskId = enqueue("fast", null);
    List<String> features = new CopyOnWriteArrayList<>();
    Worker worker =
        worker()
            .handle(
                "fast",
                Object.class,
                (ctx, payload) -> {
                  List<Runnable> calls =
                      List.of(
                          () -> ctx.checkpoint("step", Object.class, () -> 1),
                          () ->
                              ctx.checkpoint(
                                  "part",
                                  Object.class,
                                  null,
                                  new CheckpointPermit("provider"),
                                  () -> 1),
                          () -> ctx.setProgress(1),
                          () -> ctx.cooldown("vendor", Duration.ofSeconds(1)),
                          () -> ctx.sleep("nap", Duration.ofSeconds(1)),
                          () -> ctx.waitForSignal("approved", Object.class, null),
                          () -> ctx.receiveSignal("updates", "first", Object.class, null));
                  for (Runnable call : calls) {
                    try {
                      call.run();
                    } catch (FastTierUnsupportedException refused) {
                      features.add(refused.feature());
                    }
                  }
                  return null;
                })
            .build();
    assertTrue(worker.runOnce());
    assertEquals(
        List.of(
            "checkpoints",
            "checkpoints",
            "progress",
            "cooldown",
            "durable waits",
            "signal waits",
            "signal waits"),
        features);
    assertEquals(
        0,
        count(
            "SELECT count(*) FROM workhorse.task_checkpoint WHERE task_id = ?::uuid",
            taskId.toString()));
  }
}
