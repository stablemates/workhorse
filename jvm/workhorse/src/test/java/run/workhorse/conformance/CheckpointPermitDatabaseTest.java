package run.workhorse.conformance;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import run.workhorse.Admin;
import run.workhorse.BudgetDefinition;
import run.workhorse.CancellationReason;
import run.workhorse.CancellationToken;
import run.workhorse.CheckpointPermit;
import run.workhorse.ConnectionSource;
import run.workhorse.DatabaseException;
import run.workhorse.EnqueueOptions;
import run.workhorse.LeaseLostException;
import run.workhorse.Queue;
import run.workhorse.RateLimit;
import run.workhorse.TaskState;
import run.workhorse.Worker;
import run.workhorse.WorkhorseTelemetry;
import run.workhorse.internal.SqlCatalogue;
import run.workhorse.internal.Suspension;
import run.workhorse.testing.RecordingOpenTelemetry;
import run.workhorse.testing.ScratchDataSource;
import run.workhorse.testing.ScratchDatabase;

@ExtendWith(ScratchDatabase.class)
@Timeout(120)
class CheckpointPermitDatabaseTest {
  private final ConnectionSource source = ConnectionSource.of(new ScratchDataSource(true));
  private final Queue queue = new Queue(source);
  private final Admin admin = new Admin(source);
  private final String queueName = "permits-" + UUID.randomUUID();

  private static void execute(String sql) throws SQLException {
    try (var connection = ScratchDatabase.connect();
        var statement = connection.createStatement()) {
      statement.execute(sql);
    }
  }

  private static final class HoldSaves implements Intercept.Hook {
    final CountDownLatch saving = new CountDownLatch(5);
    final CountDownLatch denied = new CountDownLatch(1);
    final CountDownLatch release = new CountDownLatch(1);
    final List<String> decisions = new CopyOnWriteArrayList<>();

    @Override
    public void before(Intercept.Call call) throws Exception {
      if (call.is(SqlCatalogue.SAVE_CHECKPOINT_V3)) {
        saving.countDown();
        assertTrue(release.await(90, TimeUnit.SECONDS));
      }
    }

    @Override
    public void after(Intercept.Call call) {
      if (call.is(SqlCatalogue.CHECKPOINT_PERMIT_V1)) {
        String status = String.valueOf(call.read().getFirst().get("status"));
        decisions.add(status);
        if (status.equals("denied")) {
          denied.countDown();
        }
      }
    }
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aCommittedSuspensionWinsOverAStaleHeartbeatEvenWhenCaught(boolean rethrow) throws Exception {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, RateLimit.every(Duration.ofDays(1)))));
    UUID id =
        queue.enqueue("wait", null, EnqueueOptions.builder().queue(queueName).build()).taskId();
    AtomicReference<@Nullable CancellationToken> token = new AtomicReference<>();
    var hook =
        new Intercept.Hook() {
          @Override
          public void after(Intercept.Call call) throws Exception {
            if (call.is(SqlCatalogue.CHECKPOINT_PERMIT_V1)) {
              assertEquals("scheduled", call.read().getFirst().get("status"));
              assertTrue(Objects.requireNonNull(token.get()).await(Duration.ofSeconds(10)));
            }
          }
        };
    try (var pool = new Intercept(ScratchDatabase::connect, hook);
        var recording = new RecordingOpenTelemetry()) {
      Worker worker =
          Worker.builder(pool)
              .queues(queueName)
              .pollingOnly(true)
              .disableRegistry(true)
              .telemetry(WorkhorseTelemetry.of(recording.sdk()))
              .heartbeat(Duration.ofMillis(100))
              .handle(
                  "wait",
                  Object.class,
                  (context, payload) -> {
                    token.set(context.cancellation());
                    context.cooldown("provider", Duration.ofHours(1));
                    assertThrows(
                        Suspension.class,
                        () ->
                            context.checkpoint(
                                "charge",
                                String.class,
                                null,
                                new CheckpointPermit("provider"),
                                () -> "wrong"));
                    if (rethrow) {
                      throw new IllegalStateException("handler failed after the suspension");
                    }
                    return "caught";
                  })
              .build();
      assertTrue(worker.runOnce());
      assertEquals(CancellationReason.LEASE_LOST, Objects.requireNonNull(token.get()).reason());
      assertEquals(TaskState.SCHEDULED, admin.getTask(id).orElseThrow().state());
      assertEquals(1, recording.logs("workhorse.handler.signal_swallowed").size());
      assertEquals(1, recording.logs("workhorse.task.checkpoint_permit").size());
      assertTrue(recording.logs("workhorse.task.completed").isEmpty());
      assertTrue(recording.logs("workhorse.task.failure_processed").isEmpty());
    }
  }

  @Test
  void cancelBreaksASelfJoinOrNestedDrainAndDoesNotLogADenial() throws Exception {
    for (boolean join : List.of(true, false)) {
      String provider = "nested-" + join;
      queue.syncBudgets(
          provider,
          List.of(new BudgetDefinition(provider, null, RateLimit.every(Duration.ofDays(1)))));
      UUID id =
          queue.enqueue("nested", null, EnqueueOptions.builder().queue(queueName).build()).taskId();
      var started = new CountDownLatch(1);
      var denied = new CountDownLatch(1);
      var hook =
          new Intercept.Hook() {
            @Override
            public void after(Intercept.Call call) {
              if (call.is(SqlCatalogue.CHECKPOINT_PERMIT_V1)
                  && "denied".equals(call.read().getFirst().get("status"))) {
                denied.countDown();
              }
            }
          };
      try (var pool = new Intercept(ScratchDatabase::connect, hook);
          var recording = new RecordingOpenTelemetry();
          var executor = Executors.newVirtualThreadPerTaskExecutor()) {
        Worker worker =
            Worker.builder(pool)
                .queues(queueName)
                .pollingOnly(true)
                .disableRegistry(true)
                .telemetry(WorkhorseTelemetry.of(recording.sdk()))
                .heartbeat(Duration.ofMillis(100))
                .handle(
                    "nested",
                    Object.class,
                    (context, payload) -> {
                      var permit = new CheckpointPermit(provider);
                      return context.checkpoint(
                          "charge",
                          String.class,
                          null,
                          permit,
                          () -> {
                            started.countDown();
                            return context.checkpoint(
                                join ? "charge" : "nested",
                                String.class,
                                null,
                                permit,
                                () -> "wrong");
                          });
                    })
                .build();
        Future<Boolean> pass = executor.submit(worker::runOnce);
        try {
          assertTrue(started.await(5, TimeUnit.SECONDS));
          if (!join) {
            assertTrue(denied.await(5, TimeUnit.SECONDS));
          }
        } finally {
          queue.cancel(id, "test", "break dependency cycle");
        }
        assertTrue(pass.get(10, TimeUnit.SECONDS));
        assertEquals(TaskState.CANCELED, admin.getTask(id).orElseThrow().state());
        assertEquals(1, recording.logs("workhorse.task.checkpoint_permit").size());
        assertTrue(admin.listCheckpoints(id).isEmpty());
      }
    }
  }

  @Test
  void retriesOnlyAKnownRollbackAndClosesAdmissionOnALostReply() throws Exception {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, new RateLimit(1, Duration.ofDays(1), 2))));
    UUID id =
        queue
            .enqueue(
                "uncertain",
                null,
                EnqueueOptions.builder()
                    .queue(queueName)
                    .maxAttempts(2)
                    .retryPolicy(Map.of("type", "fixed", "delayMs", 60000))
                    .build())
            .taskId();
    var requests = new AtomicInteger();
    var operations = new AtomicInteger();
    var hook =
        new Intercept.Hook() {
          @Override
          public void before(Intercept.Call call) throws SQLException {
            if (call.is(SqlCatalogue.CHECKPOINT_PERMIT_V1) && requests.incrementAndGet() == 1) {
              throw new SQLException("deadlock", "40P01");
            }
          }

          @Override
          public void after(Intercept.Call call) throws SQLException {
            if (call.is(SqlCatalogue.CHECKPOINT_PERMIT_V1) && requests.get() == 2) {
              assertEquals("granted", call.read().getFirst().get("status"));
              throw new SQLException("lost reply", "08006");
            }
          }
        };
    try (var pool = new Intercept(ScratchDatabase::connect, hook);
        var recording = new RecordingOpenTelemetry()) {
      Worker worker =
          Worker.builder(pool)
              .queues(queueName)
              .pollingOnly(true)
              .disableRegistry(true)
              .telemetry(WorkhorseTelemetry.of(recording.sdk()))
              .handle(
                  "uncertain",
                  Object.class,
                  (context, payload) -> {
                    var permit = new CheckpointPermit("provider");
                    if (context.task().attempt() == 1) {
                      for (String name : List.of("charge", "another")) {
                        assertThrows(
                            DatabaseException.class,
                            () ->
                                context.checkpoint(
                                    name,
                                    Integer.class,
                                    null,
                                    permit,
                                    operations::incrementAndGet));
                      }
                      assertThrows(DatabaseException.class, () -> context.continueAsNew("next"));
                      context.checkpoint("ordinary", String.class, () -> "saved");
                      return "cannot settle";
                    }
                    return context.checkpoint(
                        "charge",
                        Long.class,
                        null,
                        permit,
                        () -> (long) operations.incrementAndGet());
                  })
              .build();
      assertTrue(worker.runOnce());
      assertEquals(2, requests.get());
      assertEquals(0, operations.get());
      assertEquals("saved", admin.getCheckpoint(id, "ordinary").orElseThrow().value());
      assertTrue(recording.logs("workhorse.task.checkpoint_permit").isEmpty());
      assertEquals(TaskState.SCHEDULED, admin.getTask(id).orElseThrow().state());
      execute(
          "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE state = 'scheduled'");
      execute("SELECT * FROM workhorse.tick_v1(100, 100)");
      assertTrue(worker.runOnce());
      assertEquals(TaskState.SUCCEEDED, admin.getTask(id).orElseThrow().state());
      assertEquals(3, requests.get());
      assertEquals(1, operations.get());
      assertEquals(1, recording.logs("workhorse.task.checkpoint_permit").size());
    }
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aStaleSaveStopsOrdinaryCallbacksEvenWhenAnotherPermitReplyIsLost(boolean staleFirst)
      throws Exception {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, new RateLimit(1, Duration.ofDays(1), 2))));
    UUID id =
        queue.enqueue("race", null, EnqueueOptions.builder().queue(queueName).build()).taskId();
    var firstStarted = new CountDownLatch(1);
    var releaseSave = new CountDownLatch(1);
    var stale = new CountDownLatch(1);
    var calls = new AtomicInteger();
    var hook =
        new Intercept.Hook() {
          @Override
          public void after(Intercept.Call call) throws Exception {
            if (call.is(SqlCatalogue.CHECKPOINT_PERMIT_V1) && firstStarted.getCount() == 0) {
              assertEquals("granted", call.read().getFirst().get("status"));
              if (staleFirst) {
                releaseSave.countDown();
                assertTrue(stale.await(5, TimeUnit.SECONDS));
              }
              throw new SQLException("lost reply", "08006");
            }
          }
        };
    try (var pool = new Intercept(ScratchDatabase::connect, hook);
        var executor = Executors.newVirtualThreadPerTaskExecutor()) {
      Worker worker =
          Worker.builder(pool)
              .queues(queueName)
              .pollingOnly(true)
              .disableRegistry(true)
              .lease(Duration.ofMinutes(2))
              .heartbeat(Duration.ofSeconds(30))
              .handle(
                  "race",
                  Object.class,
                  (context, payload) -> {
                    var permit = new CheckpointPermit("provider");
                    var first =
                        executor.submit(
                            () -> {
                              assertThrows(
                                  LeaseLostException.class,
                                  () ->
                                      context.checkpoint(
                                          "first",
                                          String.class,
                                          null,
                                          permit,
                                          () -> {
                                            firstStarted.countDown();
                                            assertTrue(releaseSave.await(10, TimeUnit.SECONDS));
                                            queue.cancel(id, "test", "cancel before save");
                                            return "stale";
                                          }));
                              stale.countDown();
                            });
                    try {
                      assertTrue(firstStarted.await(5, TimeUnit.SECONDS));
                      assertThrows(
                          DatabaseException.class,
                          () ->
                              context.checkpoint(
                                  "lost", Integer.class, null, permit, calls::incrementAndGet));
                    } finally {
                      releaseSave.countDown();
                    }
                    first.get(5, TimeUnit.SECONDS);
                    assertFalse(context.isCancelled());
                    assertThrows(
                        LeaseLostException.class,
                        () ->
                            context.checkpoint("ordinary", Integer.class, calls::incrementAndGet));
                    return "cannot settle";
                  })
              .build();
      assertTrue(worker.runOnce());
      assertEquals(0, stale.getCount());
      assertEquals(0, calls.get());
      assertEquals(TaskState.CANCELED, admin.getTask(id).orElseThrow().state());
    }
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void drainsThroughFiveSavesBeforeARecheckOrSuspension(boolean refill) throws Exception {
    queue.syncBudgets(
        "permits",
        List.of(new BudgetDefinition("provider", 1, new RateLimit(1, Duration.ofDays(1), 5))));
    UUID id =
        queue.enqueue("fanout", null, EnqueueOptions.builder().queue(queueName).build()).taskId();
    HoldSaves held = new HoldSaves();
    var effects = ConcurrentHashMap.<String>newKeySet();
    List<Long> fences = new CopyOnWriteArrayList<>();
    try (var pool = new Intercept(ScratchDatabase::connect, held);
        var executor = Executors.newVirtualThreadPerTaskExecutor()) {
      Worker worker =
          Worker.builder(pool)
              .queues(queueName)
              .pollingOnly(true)
              .disableRegistry(true)
              .lease(Duration.ofSeconds(8))
              .heartbeat(Duration.ofSeconds(1))
              .handle(
                  "fanout",
                  Object.class,
                  (context, payload) -> {
                    fences.add(context.task().fenceToken());
                    List<Future<String>> calls = new ArrayList<>();
                    for (int index = 0; index < 10; index++) {
                      String name = "part-" + index;
                      calls.add(
                          executor.submit(
                              () ->
                                  context.checkpoint(
                                      name,
                                      String.class,
                                      null,
                                      new CheckpointPermit("provider"),
                                      () -> {
                                        assertTrue(
                                            effects.add(name), "a saved operation ran twice");
                                        return name;
                                      })));
                    }
                    for (Future<String> call : calls) {
                      call.get(100, TimeUnit.SECONDS);
                    }
                    return effects.size();
                  })
              .build();
      Future<Boolean> pass = executor.submit(worker::runOnce);
      try {
        assertTrue(held.saving.await(12, TimeUnit.SECONDS));
        assertTrue(held.denied.await(12, TimeUnit.SECONDS));
        if (refill) {
          assertFalse(held.release.await(60, TimeUnit.SECONDS));
          assertEquals(6, pool.borrowed(), "five saves and the heartbeat");
          execute("UPDATE workhorse.budget_bucket SET tokens = 5 WHERE budget_name = 'provider'");
        }
        assertFalse(pass.isDone());
        assertEquals(TaskState.ACTIVE, admin.getTask(id).orElseThrow().state());
        assertEquals(5, effects.size());
        assertEquals(
            List.of("granted", "granted", "granted", "granted", "granted", "denied"),
            held.decisions);
      } finally {
        held.release.countDown();
      }
      assertTrue(pass.get(15, TimeUnit.SECONDS));
      if (!refill) {
        assertEquals(TaskState.SCHEDULED, admin.getTask(id).orElseThrow().state());
        assertEquals("scheduled", held.decisions.getLast());
        assertEquals(5, admin.listCheckpoints(id).size());
        execute("UPDATE workhorse.budget_bucket SET tokens = 5 WHERE budget_name = 'provider'");
        execute(
            "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE state = 'scheduled'");
        execute("SELECT * FROM workhorse.tick_v1(100, 100)");
        assertTrue(worker.runOnce());
        assertEquals(2, fences.size());
        assertNotEquals(fences.getFirst(), fences.getLast());
      } else {
        assertEquals(1, fences.size());
        assertEquals(11, held.decisions.size());
      }
      var done = admin.getTask(id).orElseThrow();
      assertEquals(TaskState.SUCCEEDED, done.state(), String.valueOf(done.error()));
      assertEquals(1, done.currentAttempt());
      assertEquals(10, effects.size());
      assertEquals(10, admin.listCheckpoints(id).size());
    }
  }
}
