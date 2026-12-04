package run.workhorse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.opentelemetry.api.GlobalOpenTelemetry;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanContext;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.api.trace.TraceFlags;
import io.opentelemetry.api.trace.TraceState;
import io.opentelemetry.api.trace.TraceStateBuilder;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.Scope;
import io.opentelemetry.sdk.logs.data.LogRecordData;
import io.opentelemetry.sdk.metrics.data.LongPointData;
import io.opentelemetry.sdk.metrics.data.MetricData;
import io.opentelemetry.sdk.metrics.data.MetricDataType;
import io.opentelemetry.sdk.trace.data.SpanData;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import run.workhorse.internal.Json;
import run.workhorse.internal.telemetry.Names;
import run.workhorse.internal.telemetry.Telemetry;
import run.workhorse.testing.CancellationCounts;
import run.workhorse.testing.RecordingOpenTelemetry;
import run.workhorse.testing.ScratchDataSource;
import run.workhorse.testing.ScratchDatabase;

/**
 * The queue's enqueue span and the trace context it stores, against PostgreSQL. The client row
 * "Enqueue trace-context propagation" of parity.
 */
// A scope only makes a span current, so a try block never reads it.
@SuppressWarnings("try")
@ExtendWith(ScratchDatabase.class)
class QueueTelemetryDatabaseTest {
  private final ScratchDataSource dataSource = new ScratchDataSource(true);
  private final RecordingOpenTelemetry recording = new RecordingOpenTelemetry();
  private final Queue queue =
      new Queue(
          ConnectionSource.of(dataSource),
          QueueOptions.builder().telemetry(WorkhorseTelemetry.of(recording.sdk())).build());
  private final String queueName = "telemetry-" + UUID.randomUUID();

  @AfterEach
  void close() {
    recording.close();
  }

  private static @Nullable Object storedTraceContext(UUID taskId) throws SQLException {
    try (Connection connection = ScratchDatabase.connect();
        PreparedStatement statement =
            connection.prepareStatement(
                "SELECT trace_context::text FROM workhorse.task WHERE id = ?")) {
      statement.setObject(1, taskId);
      try (ResultSet result = statement.executeQuery()) {
        assertTrue(result.next());
        String text = result.getString(1);
        return text == null ? null : Json.parse(text);
      }
    }
  }

  private EnqueueOptions options() {
    return EnqueueOptions.builder().queue(queueName).build();
  }

  @Test
  void storesTheEnqueueSpanOfTheCallersTraceAsTheTaskTraceContext() throws SQLException {
    Span caller = recording.sdk().getTracer("caller").spanBuilder("caller").startSpan();
    EnqueueResult result;
    try (Scope ignored = caller.makeCurrent()) {
      result = queue.enqueue("email.send", Map.of(), options());
    } finally {
      caller.end();
    }
    SpanData enqueue = recording.spans(Names.SPAN_ENQUEUE).get(0);
    assertEquals(caller.getSpanContext().getTraceId(), enqueue.getTraceId());
    assertEquals(caller.getSpanContext().getSpanId(), enqueue.getParentSpanId());
    assertEquals(
        Map.of(
            "traceparent",
            "00-"
                + enqueue.getTraceId()
                + "-"
                + enqueue.getSpanId()
                + "-"
                + enqueue.getSpanContext().getTraceFlags().asHex()),
        storedTraceContext(result.taskId()));
    assertEquals(queueName, enqueue.getAttributes().get(AttributeKey.stringKey(Names.QUEUE_NAME)));
    assertEquals(
        "email.send", enqueue.getAttributes().get(AttributeKey.stringKey(Names.TASK_TYPE)));
    assertEquals(1L, enqueue.getAttributes().get(AttributeKey.longKey(Names.ENQUEUE_COUNT)));
    assertEquals(
        result.taskId().toString(),
        enqueue.getAttributes().get(AttributeKey.stringKey(Names.TASK_ID)));
    assertEquals(
        "accepted", enqueue.getAttributes().get(AttributeKey.stringKey(Names.ENQUEUE_OUTCOME)));
    recording.assertGoverned(Telemetry.TRACE_ATTRIBUTE_COUNT_LIMIT);
  }

  @Test
  void namesNeitherQueueNorTypeForABatchThatSpansQueues() throws SQLException {
    List<EnqueueResult> results =
        queue.enqueueMany(
            List.of(
                EnqueueRequest.of("a", null, options()),
                EnqueueRequest.of(
                    "b", null, EnqueueOptions.builder().queue(queueName + "-2").build())));
    SpanData enqueue = recording.spans(Names.SPAN_ENQUEUE).get(0);
    assertEquals(2L, enqueue.getAttributes().get(AttributeKey.longKey(Names.ENQUEUE_COUNT)));
    assertNull(enqueue.getAttributes().get(AttributeKey.stringKey(Names.QUEUE_NAME)));
    assertNull(enqueue.getAttributes().get(AttributeKey.stringKey(Names.TASK_TYPE)));
    assertNull(enqueue.getAttributes().get(AttributeKey.stringKey(Names.TASK_ID)));
    for (EnqueueResult result : results) {
      assertNotNull(storedTraceContext(result.taskId()), "each task carries the trace context");
    }
  }

  @Test
  void marksTheEnqueueSpanFailedWhenTheEnqueueThrows() {
    assertThrows(
        IllegalArgumentException.class,
        () ->
            queue.enqueue(
                "email.send",
                Map.of(),
                EnqueueOptions.builder().queue(queueName).maxAttempts(101).build()));
    SpanData enqueue = recording.spans(Names.SPAN_ENQUEUE).get(0);
    assertEquals(StatusCode.ERROR, enqueue.getStatus().getStatusCode());
    assertEquals(
        "IllegalArgumentException",
        enqueue.getEvents().get(0).getAttributes().get(AttributeKey.stringKey("exception.type")));
  }

  /** A caller span whose trace state is {@code length} characters: four entries {@code kN=v...}. */
  private Span callerWithTraceState(int length) {
    TraceStateBuilder state = TraceState.builder();
    int values = length - 15;
    for (int index = 0; index < 4; index++) {
      state.put("k" + index, "v".repeat(values / 4 + (index < values % 4 ? 1 : 0)));
    }
    SpanContext parent =
        SpanContext.create(
            "4bf92f3577b34da6a3ce929d0e0e4736",
            "00f067aa0ba902b7",
            TraceFlags.getSampled(),
            state.build());
    return recording
        .sdk()
        .getTracer("caller")
        .spanBuilder("caller")
        .setParent(Context.root().with(Span.wrap(parent)))
        .startSpan();
  }

  /** The bytes that {@code valid_trace_context_v1} measures for a carrier. */
  private static long postgresBytes(String traceparent, String tracestate) throws SQLException {
    try (Connection connection = ScratchDatabase.connect();
        PreparedStatement statement =
            connection.prepareStatement(
                "SELECT octet_length(jsonb_build_object('traceparent', ?::text,"
                    + " 'tracestate', ?::text)::text)")) {
      statement.setString(1, traceparent);
      statement.setString(2, tracestate);
      try (ResultSet result = statement.executeQuery()) {
        assertTrue(result.next());
        return result.getLong(1);
      }
    }
  }

  private @Nullable Object enqueuedUnder(Span caller) throws SQLException {
    EnqueueResult result;
    try (Scope ignored = caller.makeCurrent()) {
      result = queue.enqueue("email.send", Map.of(), options());
    } finally {
      caller.end();
    }
    return storedTraceContext(result.taskId());
  }

  @Test
  void storesTheLargestTraceContextThatPostgresqlAcceptsAndDropsALargerOne() throws SQLException {
    String traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    int length = 900;
    String tracestate =
        callerWithTraceState(length).getSpanContext().getTraceState().asMap().entrySet().stream()
            .map(entry -> entry.getKey() + "=" + entry.getValue())
            .reduce((left, right) -> left + "," + right)
            .orElseThrow();
    assertEquals(length, tracestate.length());
    long base = postgresBytes(traceparent, tracestate) - length;
    int largest = (int) (Telemetry.MAX_TRACE_CONTEXT_BYTES - base);

    Object stored = enqueuedUnder(callerWithTraceState(largest));
    assertTrue(stored instanceof Map<?, ?> carrier && carrier.containsKey("tracestate"));
    assertNull(enqueuedUnder(callerWithTraceState(largest + 1)), "the queue drops the carrier");
  }

  @Test
  void storesNoTraceContextWhenTheInstanceRecordsNoSpan() throws SQLException {
    Queue untraced =
        new Queue(
            ConnectionSource.of(dataSource),
            QueueOptions.builder().telemetry(WorkhorseTelemetry.of(OpenTelemetry.noop())).build());
    assertNull(storedTraceContext(untraced.enqueue("email.send", Map.of(), options()).taskId()));
  }

  @Test
  void countsEachCancelResultByItsDurableStatus() {
    UUID taskId = queue.enqueue("email.send", Map.of(), options()).taskId();
    queue.cancel(taskId, null, null);
    queue.cancel(UUID.randomUUID(), null, null);

    assertEquals(Map.of("canceled", 1L, "not_found", 1L), CancellationCounts.of(recording));
    recording.assertGoverned(Telemetry.TRACE_ATTRIBUTE_COUNT_LIMIT);
  }

  /**
   * cancel_v1 answers a status of a newer protocol. As TypeScript does, the queue counts the raw
   * status before it rejects the result. Before, the JVM queue counted nothing.
   */
  @Test
  void countsAStatusOfANewerProtocolBeforeItRejectsTheResult() throws SQLException {
    String original;
    try (Connection connection = ScratchDatabase.connect();
        PreparedStatement statement =
            connection.prepareStatement(
                "SELECT pg_get_functiondef('workhorse.cancel_v1(uuid,text,text)'::regprocedure)");
        ResultSet result = statement.executeQuery()) {
      assertTrue(result.next());
      original = result.getString(1);
    }
    try (Connection connection = ScratchDatabase.connect();
        java.sql.Statement statement = connection.createStatement()) {
      statement.execute(
          "CREATE OR REPLACE FUNCTION workhorse.cancel_v1("
              + " p_task_id uuid, p_requested_by text DEFAULT NULL, p_reason text DEFAULT NULL)"
              + " RETURNS TABLE (status text, state text, current_attempt integer,"
              + " requested_at timestamptz, requested_by text, reason text, finished_at timestamptz)"
              + " LANGUAGE sql AS $body$ SELECT 'future_status'::text, NULL::text, NULL::integer,"
              + " NULL::timestamptz, NULL::text, NULL::text, NULL::timestamptz $body$");
      try {
        assertThrows(RuntimeException.class, () -> queue.cancel(UUID.randomUUID(), null, null));
      } finally {
        statement.execute(original);
      }
    }

    assertEquals(Map.of("future_status", 1L), CancellationCounts.of(recording));
  }

  @Test
  void countsEachEnqueueOutcomeAndEachAcceptedTask() {
    String otherQueue = queueName + "-other";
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

    queue.enqueue("replay", Map.of(), replay);
    queue.enqueue("replay", Map.of(), replay);
    UUID debounced = queue.enqueue("debounce", Map.of(), debounce).taskId();
    queue.enqueue("debounce", Map.of(), debounce);
    queue.cancel(debounced, "test", null);
    queue.enqueue("debounce", Map.of(), debounce);
    queue.enqueue("throttle", Map.of(), throttle);
    queue.enqueueMany(
        List.of(
            EnqueueRequest.of("throttle", Map.of(), throttle),
            EnqueueRequest.of(
                "batch", Map.of(), EnqueueOptions.builder().queue(otherQueue).build())));

    assertEquals(
        Map.of(
            queueName + ":accepted", 3L,
            queueName + ":replayed", 1L,
            queueName + ":replaced", 1L,
            queueName + ":non_replaceable", 1L,
            queueName + ":coalesced", 1L,
            otherQueue + ":accepted", 1L),
        enqueueOutcomeCounts());
    assertEquals(
        Map.of(
            queueName + ":replay", 1L,
            queueName + ":debounce", 1L,
            queueName + ":throttle", 1L,
            otherQueue + ":batch", 1L),
        enqueuedCounts());
    recording.assertGoverned(Telemetry.TRACE_ATTRIBUTE_COUNT_LIMIT);
  }

  @Test
  void countsTaskGroupMembersAndSkipsCallbacks() {
    TaskGroupCallbacks callbacks =
        new TaskGroupCallbacks(EnqueueRequest.of("group.finish", Map.of(), options()), null, null);
    EnqueueOptions blockMember =
        EnqueueOptions.builder()
            .queue(queueName)
            .idempotency(new Idempotency("group-block-" + UUID.randomUUID()))
            .build();
    queue.taskGroup(
        callbacks,
        group ->
            group.add(
                List.of(
                    EnqueueRequest.of("member", Map.of(), blockMember),
                    EnqueueRequest.of("member", Map.of(), blockMember))));

    TaskGroup open = queue.createTaskGroup(callbacks);
    EnqueueOptions addedMember =
        EnqueueOptions.builder()
            .queue(queueName)
            .idempotency(new Idempotency("group-added-" + UUID.randomUUID()))
            .build();
    queue.addToTaskGroup(
        open.id(),
        List.of(
            EnqueueRequest.of("added", Map.of(), addedMember),
            EnqueueRequest.of("added", Map.of(), addedMember)));

    assertEquals(
        Map.of(queueName + ":accepted", 2L, queueName + ":replayed", 2L), enqueueOutcomeCounts());
    assertEquals(Map.of(queueName + ":member", 1L, queueName + ":added", 1L), enqueuedCounts());
    recording.assertGoverned(Telemetry.TRACE_ATTRIBUTE_COUNT_LIMIT);
  }

  private Map<String, Long> enqueueOutcomeCounts() {
    Map<String, Long> outcomes = new TreeMap<>();
    for (MetricData metric : recording.metrics()) {
      if (!metric.getName().equals("workhorse.tasks.enqueue.outcomes")) {
        continue;
      }
      assertEquals(MetricDataType.LONG_SUM, metric.getType());
      assertTrue(metric.getLongSumData().isMonotonic());
      assertEquals("{request}", metric.getUnit());
      assertEquals("Enqueue requests by PostgreSQL acceptance outcome", metric.getDescription());
      for (LongPointData point : metric.getLongSumData().getPoints()) {
        assertEquals(2, point.getAttributes().size(), point.getAttributes().toString());
        String q = point.getAttributes().get(AttributeKey.stringKey(Names.QUEUE_NAME));
        String outcome = point.getAttributes().get(AttributeKey.stringKey(Names.ENQUEUE_OUTCOME));
        outcomes.merge(q + ":" + outcome, point.getValue(), Long::sum);
      }
    }
    return outcomes;
  }

  private Map<String, Long> enqueuedCounts() {
    Map<String, Long> enqueued = new TreeMap<>();
    for (MetricData metric : recording.metrics()) {
      if (!metric.getName().equals("workhorse.tasks.enqueued")) {
        continue;
      }
      assertEquals(MetricDataType.LONG_SUM, metric.getType());
      assertTrue(metric.getLongSumData().isMonotonic());
      assertEquals("{task}", metric.getUnit());
      assertEquals("Tasks accepted for durable execution", metric.getDescription());
      for (LongPointData point : metric.getLongSumData().getPoints()) {
        assertEquals(2, point.getAttributes().size(), point.getAttributes().toString());
        String q = point.getAttributes().get(AttributeKey.stringKey(Names.QUEUE_NAME));
        String type = point.getAttributes().get(AttributeKey.stringKey(Names.TASK_TYPE));
        enqueued.merge(q + ":" + type, point.getValue(), Long::sum);
      }
    }
    return enqueued;
  }

  @Test
  void recordsTheScheduleSynchronizationSpanAndNestsItsLog() {
    String namespace = "schedules-" + UUID.randomUUID();
    Span caller = recording.sdk().getTracer("caller").spanBuilder("caller").startSpan();
    try (Scope ignored = caller.makeCurrent()) {
      queue.syncSchedules(
          namespace,
          List.of(
              new ScheduleDefinition("hourly", "0 * * * *", ScheduledTask.of("report", null)),
              new ScheduleDefinition("daily", "0 3 * * *", ScheduledTask.of("report", null))));
    } finally {
      caller.end();
    }

    List<SpanData> spans = recording.spans(Names.SPAN_SCHEDULE_SYNCHRONIZE);
    assertEquals(1, spans.size());
    SpanData sync = spans.get(0);
    assertEquals(SpanKind.INTERNAL, sync.getKind());
    assertEquals(caller.getSpanContext().getTraceId(), sync.getTraceId());
    assertEquals(caller.getSpanContext().getSpanId(), sync.getParentSpanId());
    assertEquals(1, sync.getAttributes().size());
    assertEquals(
        2L, sync.getAttributes().get(AttributeKey.longKey(Names.SCHEDULE_DEFINITION_COUNT)));
    List<LogRecordData> logs = recording.logs("workhorse.schedules.synchronized");
    assertEquals(1, logs.size());
    assertEquals(sync.getTraceId(), logs.get(0).getSpanContext().getTraceId());
    assertEquals(sync.getSpanId(), logs.get(0).getSpanContext().getSpanId());
    recording.assertGoverned(Telemetry.TRACE_ATTRIBUTE_COUNT_LIMIT);
  }

  @Test
  void marksTheScheduleSynchronizationSpanFailedWhenPostgresqlRejectsTheSync() {
    String namespace = "schedules-invalid-" + UUID.randomUUID();
    assertThrows(
        RuntimeException.class,
        () ->
            queue.syncSchedules(
                namespace,
                List.of(
                    new ScheduleDefinition(
                        "bad", "not a cron", ScheduledTask.of("report", null)))));

    List<SpanData> spans = recording.spans(Names.SPAN_SCHEDULE_SYNCHRONIZE);
    assertEquals(1, spans.size());
    SpanData sync = spans.get(0);
    assertEquals(StatusCode.ERROR, sync.getStatus().getStatusCode());
    assertEquals(1, sync.getEvents().size());
    assertNotNull(
        sync.getEvents().get(0).getAttributes().get(AttributeKey.stringKey("exception.type")));
    assertEquals(
        1L, sync.getAttributes().get(AttributeKey.longKey(Names.SCHEDULE_DEFINITION_COUNT)));
  }

  @Test
  void readsTheGlobalInstanceByDefaultWhenTheCallerInstallsItLater() {
    Queue global = new Queue(ConnectionSource.of(dataSource));
    GlobalOpenTelemetry.resetForTest();
    try {
      GlobalOpenTelemetry.set(recording.sdk());
      global.enqueue("email.send", Map.of(), options());
    } finally {
      GlobalOpenTelemetry.resetForTest();
    }
    assertEquals(1, recording.spans(Names.SPAN_ENQUEUE).size());
  }
}
