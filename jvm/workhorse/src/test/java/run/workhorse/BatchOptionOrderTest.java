package run.workhorse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.function.Executable;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/**
 * SM-1883: a child set, a task group create, and a task group add check the options of every
 * request before the first statement. That statement can be a payload contract read, the
 * compatibility query, or a membership read. Each case puts a valid request before an invalid one.
 * The connections of the data source refuse each statement and count it, so a statement fails the
 * case.
 */
class BatchOptionOrderTest {
  private static final UUID TASK_ID = UUID.fromString("00000000-0000-4000-8000-000000000001");

  private final AtomicInteger statements = new AtomicInteger();
  private Executable firstStatement = () -> {};
  private final Worker worker = Worker.builder(refusingDataSource()).queues("default").build();
  private final Queue queue = worker.queue();
  private final EnqueueRequest valid = EnqueueRequest.of("valid", null);
  private final EnqueueRequest invalid =
      EnqueueRequest.of("invalid", null, EnqueueOptions.builder().maxAttempts(101).build());

  private DataSource refusingDataSource() {
    return (DataSource)
        Proxy.newProxyInstance(
            DataSource.class.getClassLoader(),
            new Class<?>[] {DataSource.class},
            (proxy, method, arguments) ->
                method.getName().equals("getConnection") ? refusingConnection() : null);
  }

  /** A connection in autocommit that counts and refuses each statement. */
  private Connection refusingConnection() {
    return (Connection)
        Proxy.newProxyInstance(
            Connection.class.getClassLoader(),
            new Class<?>[] {Connection.class},
            (proxy, method, arguments) -> {
              String name = method.getName();
              if (name.equals("hashCode")) {
                return System.identityHashCode(proxy);
              }
              if (name.startsWith("prepare") || name.equals("createStatement")) {
                if (statements.incrementAndGet() == 1) {
                  firstStatement.execute();
                }
                throw new SQLException("the case sent a statement");
              }
              Class<?> type = method.getReturnType();
              return type == boolean.class ? name.equals("getAutoCommit") : null;
            });
  }

  private void refused(String prefix, Executable call) {
    IllegalArgumentException error = assertThrows(IllegalArgumentException.class, call);
    assertTrue(error.getMessage().startsWith(prefix), error.getMessage());
    assertTrue(error.getMessage().contains("max attempts"), error.getMessage());
    assertEquals(0, statements.get());
  }

  private static ClaimedTask sampleTask() {
    return new ClaimedTask(
        TASK_ID, "default", "sample", 0, null, null, null, false, null, 1, 1, null, null, null,
        null, 1, null);
  }

  private HandlerContext context() {
    // The tier lookup can read PostgreSQL, so the option check must run before it.
    return new TaskContext(
        worker,
        sampleTask(),
        new TaskCancellation(),
        new Worker.Arbiter(),
        permitted -> {
          throw new AssertionError("the tier lookup must not run");
        });
  }

  @Test
  void checksPermitArgumentsBeforeTheLeaseOrTheTier() {
    assertEquals(1, new CheckpointPermit("a").cost());
    assertEquals(1_000_000, new CheckpointPermit("🌎".repeat(64), 1_000_000).cost());
    for (String budget : List.of("", "\0", "\ud800", "🌎".repeat(64) + "x")) {
      assertThrows(IllegalArgumentException.class, () -> new CheckpointPermit(budget));
    }
    for (int cost : List.of(0, -1, 1_000_001)) {
      assertThrows(IllegalArgumentException.class, () -> new CheckpointPermit("valid", cost));
    }
    TaskCancellation token = new TaskCancellation();
    token.cancel(CancellationReason.LEASE_LOST);
    var stale =
        new TaskContext(worker, sampleTask(), token, new Worker.Arbiter(), permitted -> true);
    var permit = new CheckpointPermit("valid");
    var ended =
        new TaskContext(
            worker, sampleTask(), new TaskCancellation(), new Worker.Arbiter(), permitted -> true);
    ended.finish();
    assertThrows(
        LeaseLostException.class,
        () -> ended.checkpoint("charge", String.class, null, permit, () -> "wrong"));
    for (String name : List.of("", "bad\0", "\udc00", "🌎".repeat(201))) {
      assertThrows(
          IllegalArgumentException.class,
          () -> stale.checkpoint(name, String.class, null, permit, () -> "wrong"));
    }
    assertThrows(
        IllegalArgumentException.class,
        () ->
            stale.checkpoint(
                "name", String.class, CheckpointOptions.input(Double.NaN), permit, () -> "wrong"));
    assertThrows(
        LeaseLostException.class,
        () -> stale.checkpoint("🌎".repeat(200), String.class, null, permit, () -> "wrong"));
    Worker batch =
        Worker.builder(refusingDataSource())
            .queues("default")
            .concurrency(2)
            .handleBatch(
                "sample",
                Object.class,
                new BatchOptions(2, Duration.ofMillis(1)),
                items -> List.of())
            .build();
    var batchToken = new TaskCancellation();
    var context =
        new TaskContext(batch, sampleTask(), batchToken, new Worker.Arbiter(), permitted -> false);
    assertThrows(
        UnsupportedOperationException.class,
        () -> context.checkpoint("name", String.class, null, permit, () -> "wrong"));
    batchToken.cancel(CancellationReason.SHUTDOWN);
    assertThrows(
        IllegalArgumentException.class,
        () -> context.checkpoint("bad\0", String.class, null, permit, () -> "wrong"));
    assertThrows(
        UnsupportedOperationException.class,
        () -> context.checkpoint("name", String.class, null, permit, () -> "wrong"));
    assertEquals(0, statements.get());
  }

  @Test
  void anExistingHandlerContextDoesNotFallBackToAnOrdinaryCheckpoint() {
    HandlerContext previous =
        (HandlerContext)
            Proxy.newProxyInstance(
                HandlerContext.class.getClassLoader(),
                new Class<?>[] {HandlerContext.class},
                (proxy, method, arguments) ->
                    InvocationHandler.invokeDefault(proxy, method, arguments));
    assertThrows(
        UnsupportedOperationException.class,
        () ->
            previous.checkpoint(
                "name", Object.class, null, new CheckpointPermit("provider"), () -> 42));
  }

  @Test
  void invalidBudgetCostsFailBeforeAStatement() {
    for (EnqueueOptions options :
        List.of(
            EnqueueOptions.builder().budgetCost(0).build(),
            EnqueueOptions.builder().budgetCost(1).build(),
            EnqueueOptions.builder().budget("").budgetCost(2).build(),
            EnqueueOptions.builder().budget("vendor").budgetCost(0).build(),
            EnqueueOptions.builder().budget("vendor").budgetCost(1_000_001).build())) {
      EnqueueRequest request = EnqueueRequest.of("invalid", null, options);
      IllegalArgumentException error =
          assertThrows(
              IllegalArgumentException.class, () -> queue.enqueue("invalid", null, options));
      if (options.budget() == null) {
        assertTrue(error.getMessage().contains("requires a named budget"));
      }
      assertThrows(
          IllegalArgumentException.class, () -> queue.enqueueMany(List.of(valid, request)));
      assertThrows(
          IllegalArgumentException.class,
          () -> queue.checkChildRequest(sampleTask(), "invalid", options, null));
    }
    assertEquals(0, statements.get());
  }

  private Map<String, @Nullable Object> replayInput(EnqueueOptions options) {
    return queue.serializeChildRequest(
        refusingConnection(),
        queue.childInput(sampleTask(), "child", null, options, null),
        "child",
        options,
        new HashMap<>(),
        new Queue.ChildVersion(null, "stored"));
  }

  @Test
  void addingAHandlerVersionPreservesTheBudgetCostOfTheEarlierConstructor() {
    EnqueueOptions weighted =
        new EnqueueOptions(
            null, null, null, "vendor", null, null, null, null, null, List.of(), null, null, null,
            null, 7);
    EnqueueOptions pinned = weighted.toBuilder().handlerVersion("v1").build();
    assertEquals(7, pinned.budgetCost());
    assertEquals("v1", pinned.handlerVersion());
    assertEquals(weighted, pinned.toBuilder().handlerVersion(null).build());
    EnqueueOptions earlier =
        new EnqueueOptions(
            null, null, null, "vendor", null, null, null, null, null, List.of(), null, null, null,
            null, 7, "v1");
    assertEquals(pinned, earlier);
    assertFalse(earlier.cancelWithParent());
    assertEquals(
        weighted, earlier.toBuilder().handlerVersion(null).cancelWithParent(false).build());
  }

  @Test
  void onlyANonDefaultCostChangesTheChildRequestOnReplay() {
    EnqueueOptions original =
        new EnqueueOptions(
            null, null, null, "vendor", null, null, null, null, null, List.of(), null, null, null,
            null);
    var expected = replayInput(original);
    assertEquals("stored", expected.get("queue"));
    assertEquals("vendor", expected.get("budget"));
    assertFalse(expected.containsKey("budgetCost"));
    assertEquals(expected, replayInput(original.toBuilder().budgetCost(1).build()));
    for (int cost : List.of(2, 1_000_000)) {
      EnqueueOptions weighted = original.toBuilder().budgetCost(cost).build();
      expected.put("budgetCost", cost);
      assertEquals(expected, replayInput(weighted.toBuilder().build()));
    }
    assertEquals(0, statements.get());
  }

  @Test
  void aChildSetChecksEveryChildBeforeAContractRead() {
    List<ChildRequest> children =
        List.of(
            ChildRequest.of("valid", "valid", null),
            ChildRequest.of(
                "invalid", "invalid", null, EnqueueOptions.builder().maxAttempts(101).build()));
    refused("", () -> context().runChildren(children));
    refused("", () -> context().runChildrenAll(children));
    refused("", () -> context().runChildrenIn("join", children));
    refused("", () -> context().runChildrenAllIn("join", children));
  }

  @Test
  void overlappingNamedJoinsConflictBeforeAnotherContractRead() {
    HandlerContext ctx =
        new TaskContext(
            worker, sampleTask(), new TaskCancellation(), new Worker.Arbiter(), permitted -> false);
    EnqueueOptions options =
        EnqueueOptions.builder().budget("named-join-budget").budgetCost(2).build();
    EnqueueOptions changed = options.toBuilder().budgetCost(3).build();
    EnqueueOptions versioned = options.toBuilder().handlerVersion("calculate-green").build();
    var children = List.of(ChildRequest.of("one", "tool", null, options));
    firstStatement =
        () -> {
          assertThrows(
              ConflictException.class,
              () -> ctx.runChildIn("join", "one", "tool", null, changed, Object.class));
          assertThrows(
              ConflictException.class,
              () -> ctx.runChildIn("join", "one", "tool", null, versioned, Object.class));
          assertThrows(
              ConflictException.class,
              () -> ctx.runChildIn("other", "one", "tool", null, options, Object.class));
          assertThrows(ConflictException.class, () -> ctx.runChildrenIn("join", children));
        };
    assertThrows(
        DatabaseException.class,
        () -> ctx.runChildIn("join", "one", "tool", null, options, Object.class));
    assertEquals(1, statements.get());
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  @Timeout(10)
  void overlappingNamedJoinsWithoutABudgetShareOnlyTheDefaultPolicy(boolean set) throws Exception {
    HandlerContext ctx =
        new TaskContext(
            worker, sampleTask(), new TaskCancellation(), new Worker.Arbiter(), permitted -> false);
    Consumer<@Nullable EnqueueOptions> join =
        options -> {
          if (set) {
            ChildRequest child =
                options == null
                    ? ChildRequest.of("one", "tool", null)
                    : ChildRequest.of("one", "tool", null, options);
            ctx.runChildrenIn("join", List.of(child));
          } else {
            ctx.runChildIn(
                "join",
                "one",
                "tool",
                null,
                options == null ? EnqueueOptions.defaults() : options,
                Object.class);
          }
        };
    var duplicates = new ArrayList<FutureTask<DatabaseException>>();
    firstStatement =
        () -> {
          assertThrows(
              ConflictException.class,
              () -> join.accept(EnqueueOptions.builder().cancelWithParent(true).build()));
          for (EnqueueOptions options :
              List.of(
                  EnqueueOptions.builder().build(),
                  EnqueueOptions.builder().budget("").cancelWithParent(false).build())) {
            var same =
                new FutureTask<>(
                    () -> assertThrows(DatabaseException.class, () -> join.accept(options)));
            duplicates.add(same);
            Thread joiner = Thread.startVirtualThread(same);
            while (joiner.isAlive() && joiner.getState() != Thread.State.WAITING) {
              Thread.sleep(1);
            }
            assertEquals(Thread.State.WAITING, joiner.getState());
          }
        };
    var first = assertThrows(DatabaseException.class, () -> join.accept(null));
    for (var duplicate : duplicates) {
      assertSame(first, duplicate.get(5, TimeUnit.SECONDS));
    }
    assertEquals(1, statements.get());
  }

  @Test
  void aTaskGroupCreateChecksEveryCallbackAndMemberBeforeAStatement() {
    refused(
        "on_success callback: ",
        () -> queue.createTaskGroup(new TaskGroupCallbacks(valid, invalid, null)));
    refused(
        "on_finish callback: ",
        () ->
            queue.taskGroup(
                new TaskGroupCallbacks(invalid, null, null), group -> group.add(List.of(valid))));
    refused(
        "enqueue request 2: ",
        () ->
            queue.taskGroup(
                TaskGroupCallbacks.none(), group -> group.add(List.of(valid, invalid))));
  }

  @Test
  void aTaskGroupAddChecksEveryRequestBeforeAStatement() {
    String message = "enqueue request 2: ";
    refused(message, () -> queue.addToTaskGroup(UUID.randomUUID(), List.of(valid, invalid)));
    refused(message, () -> context().taskGroup().add(List.of(valid, invalid)));
  }
}
