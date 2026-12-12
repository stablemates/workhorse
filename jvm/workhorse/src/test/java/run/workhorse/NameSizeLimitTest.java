package run.workhorse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;

/**
 * ADR 0133: a task type and a queue name have at most 256 UTF-8 bytes. PostgreSQL refuses a longer
 * name, and the SDK refuses it first, with {@link NameSizeLimitException} and before any statement.
 * The names are the edge cases of protocol/v1/scenarios.json (name-byte-limits). The connections of
 * the data source refuse each statement and count it.
 */
class NameSizeLimitTest {
  /** 256 bytes: 253 ASCII bytes and one three-byte character. */
  private static final String AT_THE_LIMIT = "a".repeat(253) + "€";

  /** 257 bytes in 255 characters, so a check that counts characters accepts it. */
  private static final String PAST_THE_LIMIT = "a".repeat(254) + "€";

  private final AtomicInteger statements = new AtomicInteger();
  private final Worker worker = Worker.builder(refusingDataSource()).queues("default").build();
  private final Queue queue = worker.queue();

  @Test
  void workerIdentity() {
    Worker first = Worker.builder(refusingDataSource()).workerName(AT_THE_LIMIT).build();
    Worker second = Worker.builder(refusingDataSource()).workerName(AT_THE_LIMIT).build();
    assertFalse(first.workerId().equals(second.workerId()));
    assertTrue(first.workerId().length() <= 200);
    assertEquals(
        4, UUID.fromString(first.workerId().substring(first.workerId().length() - 36)).version());
    Worker.builder(refusingDataSource()).workerName(null).build();
    for (String invalid : List.of("", "\0", "\ud800", PAST_THE_LIMIT + "\0")) {
      assertThrows(
          IllegalArgumentException.class,
          () -> Worker.builder(refusingDataSource()).workerName(invalid).build());
    }
    refused(
        "worker name",
        () -> Worker.builder(refusingDataSource()).workerName(PAST_THE_LIMIT).build());
  }

  private DataSource refusingDataSource() {
    return (DataSource)
        Proxy.newProxyInstance(
            DataSource.class.getClassLoader(),
            new Class<?>[] {DataSource.class},
            (proxy, method, arguments) ->
                method.getName().equals("getConnection") ? refusingConnection() : null);
  }

  private Connection refusingConnection() {
    return (Connection)
        Proxy.newProxyInstance(
            Connection.class.getClassLoader(),
            new Class<?>[] {Connection.class},
            (proxy, method, arguments) -> {
              String name = method.getName();
              if (name.startsWith("prepare") || name.equals("createStatement")) {
                statements.incrementAndGet();
                throw new SQLException("the case sent a statement");
              }
              Class<?> type = method.getReturnType();
              return type == boolean.class ? name.equals("getAutoCommit") : null;
            });
  }

  private void refused(String kind, Executable call) {
    NameSizeLimitException error = assertThrows(NameSizeLimitException.class, call);
    assertEquals(kind, error.kind());
    assertEquals(257, error.actualBytes());
    assertEquals(256, error.maxBytes());
    assertEquals(
        kind + " must contain at most 256 UTF-8 bytes, but it contains 257", error.getMessage());
    assertEquals(0, statements.get());
  }

  @Test
  void theEdgeNamesMeasure256And257Utf8Bytes() {
    assertEquals(256, AT_THE_LIMIT.getBytes(StandardCharsets.UTF_8).length);
    assertEquals(257, PAST_THE_LIMIT.getBytes(StandardCharsets.UTF_8).length);
    assertEquals(255, PAST_THE_LIMIT.codePointCount(0, PAST_THE_LIMIT.length()));
  }

  @Test
  void handlerVersionsUseUtf8BytesAndCannotChangeOnReplacement() {
    Worker.Builder builder = Worker.builder(refusingDataSource());
    Handler<String> handler = (context, value) -> value;
    for (String invalid : List.of("", "a\0b", "\ud800", PAST_THE_LIMIT)) {
      assertThrows(
          IllegalArgumentException.class,
          () -> EnqueueOptions.builder().handlerVersion(invalid).build());
      assertThrows(
          IllegalArgumentException.class,
          () -> builder.handleVersioned("work", invalid, String.class, handler));
    }
    EnqueueOptions pinned = EnqueueOptions.builder().handlerVersion(AT_THE_LIMIT).build();
    assertEquals(AT_THE_LIMIT, pinned.toBuilder().build().handlerVersion());
    assertEquals(EnqueueOptions.defaults(), pinned.toBuilder().handlerVersion(null).build());
    builder.handleVersioned("work", AT_THE_LIMIT, String.class, handler);
    BatchOptions batch = new BatchOptions(1, Duration.ZERO);
    builder.handleBatchVersioned("work", AT_THE_LIMIT, String.class, batch, items -> List.of());
    assertThrows(
        IllegalArgumentException.class,
        () -> builder.handleVersioned("work", "other", String.class, handler));
    assertThrows(
        IllegalArgumentException.class, () -> builder.handle("work", String.class, handler));
    builder.handle("legacy", String.class, handler);
    assertThrows(
        IllegalArgumentException.class,
        () ->
            builder.handleBatchVersioned("legacy", "v1", String.class, batch, items -> List.of()));
  }

  @Test
  void aWorkerCountsDistinctVersionedTypesAcrossSingleAndBatchHandlers() {
    Worker.Builder builder = Worker.builder(refusingDataSource());
    Handler<String> handler = (context, value) -> value;
    BatchOptions batch = new BatchOptions(1, Duration.ZERO);
    builder.handle("legacy", String.class, handler);
    for (int index = 1; index < 100; index++) {
      builder.handleVersioned("type-" + index, "v1", String.class, handler);
    }
    builder.handleBatchVersioned("last", "v1", String.class, batch, items -> List.of());
    builder.handleVersioned("last", "v1", String.class, handler);
    assertThrows(
        IllegalArgumentException.class,
        () -> builder.handleVersioned("extra", "v1", String.class, handler));
    assertThrows(
        IllegalArgumentException.class,
        () -> builder.handleBatchVersioned("extra", "v1", String.class, batch, items -> List.of()));
    builder.handle("extra", String.class, handler);
  }

  @Test
  void unsupportedRequestsRefuseHandlerVersionsBeforeAnyStatement() {
    EnqueueOptions options = EnqueueOptions.builder().handlerVersion("v1").build();
    EnqueueRequest request = EnqueueRequest.of("work", null, options);
    Duration window = Duration.ofSeconds(1);
    for (EnqueueOptions invalid :
        List.of(
            options.toBuilder().debounce(new Debounce("key", window)).build(),
            options.toBuilder().throttle(new Throttle("key", window)).build())) {
      assertThrows(
          IllegalArgumentException.class,
          () -> queue.enqueueMany(List.of(request, EnqueueRequest.of("work", null, invalid))));
    }
    assertThrows(
        IllegalArgumentException.class,
        () -> queue.createTaskGroup(new TaskGroupCallbacks(request, null, null)));
    assertThrows(
        IllegalArgumentException.class,
        () -> queue.taskGroup(TaskGroupCallbacks.none(), group -> group.add(List.of(request))));
    assertThrows(
        IllegalArgumentException.class,
        () -> queue.addToTaskGroup(UUID.randomUUID(), List.of(request)));
    ClaimedTask parent =
        new ClaimedTask(
            UUID.randomUUID(),
            "default",
            "parent",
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
    assertThrows(
        IllegalArgumentException.class,
        () -> queue.checkChildRequest(parent, "work", options, null));
    assertEquals(0, statements.get());
  }

  @Test
  void anEnqueueRefusesATaskTypeOrAQueueNameOf257Bytes() {
    refused("task type", () -> queue.enqueue(PAST_THE_LIMIT, null));
    refused(
        "task type",
        () ->
            queue.enqueueMany(
                List.of(EnqueueRequest.of("ok", null), EnqueueRequest.of(PAST_THE_LIMIT, null))));
    refused(
        "queue name",
        () -> queue.enqueue("ok", null, EnqueueOptions.builder().queue(PAST_THE_LIMIT).build()));
    refused("queue name", () -> QueueOptions.builder().defaultQueue(PAST_THE_LIMIT).build());
  }

  @Test
  void anEnqueueSendsATaskTypeOf256Bytes() {
    Exception error = assertThrows(Exception.class, () -> queue.enqueue(AT_THE_LIMIT, null));
    assertFalse(error instanceof NameSizeLimitException, error.toString());
    assertTrue(statements.get() > 0);
  }

  @Test
  void aTaskGroupRefusesATaskTypeOf257Bytes() {
    EnqueueRequest longRequest = EnqueueRequest.of(PAST_THE_LIMIT, null);
    refused(
        "task type", () -> queue.createTaskGroup(new TaskGroupCallbacks(longRequest, null, null)));
    refused("task type", () -> queue.addToTaskGroup(UUID.randomUUID(), List.of(longRequest)));
  }

  @Test
  void aScheduleRefusesATaskTypeOrAQueueNameOf257Bytes() {
    refused(
        "task type",
        () ->
            queue.syncSchedules(
                "app",
                List.of(
                    new ScheduleDefinition(
                        "nightly", "0 3 * * *", ScheduledTask.of(PAST_THE_LIMIT, null)))));
    refused(
        "queue name",
        () ->
            queue.syncSchedules(
                "app",
                List.of(
                    new ScheduleDefinition(
                        "nightly",
                        "0 3 * * *",
                        new ScheduledTask("report", null, PAST_THE_LIMIT, 0, null, null, null)))));
  }

  @Test
  void aContractRefusesATaskTypeOf257Bytes() {
    TaskTypeContracts contracts =
        new TaskTypeContracts("v1", Map.of("v1", new TaskContractVersion(null, null)));
    refused("task type", () -> queue.syncContracts(Map.of(PAST_THE_LIMIT, contracts)));
  }

  @Test
  void aRefusedNameTakesNoConnection() {
    // A source that cannot give a connection, as during an outage or a failed pool validation
    // query. The name check comes first, so the caller gets the typed error.
    ConnectionSource offline =
        new ConnectionSource() {
          @Override
          public Connection acquire() throws SQLException {
            statements.incrementAndGet();
            throw new SQLException("offline");
          }

          @Override
          public void release(Connection connection, boolean transactional) {}
        };
    Queue offlineQueue = new Queue(offline);
    refused("task type", () -> offlineQueue.enqueue(PAST_THE_LIMIT, null));
    refused(
        "task type",
        () ->
            offlineQueue.createTaskGroup(
                new TaskGroupCallbacks(EnqueueRequest.of(PAST_THE_LIMIT, null), null, null)));
    ClaimedTask member =
        new ClaimedTask(
            UUID.fromString("00000000-0000-4000-8000-000000000001"),
            "default",
            "member",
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
    refused(
        "task type",
        () ->
            offlineQueue.addToTaskGroupAsMember(
                member, "worker", List.of(EnqueueRequest.of(PAST_THE_LIMIT, null))));
    refused(
        "task type",
        () ->
            offlineQueue.syncSchedules(
                "app",
                List.of(
                    new ScheduleDefinition(
                        "nightly", "0 3 * * *", ScheduledTask.of(PAST_THE_LIMIT, null)))));
  }

  @Test
  void aWorkerRefusesASecondaryQueueNameOf257Bytes() {
    refused(
        "queue name", () -> Worker.builder(refusingDataSource()).queues("mail", PAST_THE_LIMIT));
    Worker accepted = Worker.builder(refusingDataSource()).queues("mail", AT_THE_LIMIT).build();
    assertEquals(List.of("mail", AT_THE_LIMIT), accepted.queues());
  }
}
