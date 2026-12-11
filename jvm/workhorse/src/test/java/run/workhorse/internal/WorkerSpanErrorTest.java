package run.workhorse.internal;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.metrics.data.MetricData;
import io.opentelemetry.sdk.metrics.data.PointData;
import io.opentelemetry.sdk.trace.data.EventData;
import io.opentelemetry.sdk.trace.data.SpanData;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import run.workhorse.ClaimedTask;
import run.workhorse.internal.telemetry.Names;
import run.workhorse.internal.telemetry.OpenTelemetryTelemetry;
import run.workhorse.internal.telemetry.WorkerTelemetry;
import run.workhorse.testing.RecordingOpenTelemetry;

/**
 * The error status of the claim, complete, retry, recovery, and maintenance spans (SM-2113,
 * SM-2117), and the loop label of the maintenance metrics (SM-2112), as TypeScript gives them.
 */
class WorkerSpanErrorTest {
  private static final ClaimedTask TASK =
      new ClaimedTask(
          UUID.fromString("0190a6f8-0000-7000-8000-000000000001"),
          "mail",
          "mail.send",
          0,
          null,
          null,
          null,
          false,
          null,
          1,
          3,
          null,
          null,
          null,
          null,
          5,
          null);

  private final RecordingOpenTelemetry recording = new RecordingOpenTelemetry();
  private final WorkerTelemetry telemetry =
      new WorkerTelemetry(OpenTelemetryTelemetry.of(recording.sdk()));

  @AfterEach
  void close() {
    recording.close();
  }

  private static UncheckedIOException statementError() {
    return new UncheckedIOException(new IOException("the statement failed"));
  }

  /**
   * The span has the error status without a description, and one {@code exception} event with only
   * the full name of the error type and {@code exception.escaped} false.
   */
  private static void assertMarked(SpanData span) {
    assertEquals(StatusCode.ERROR, span.getStatus().getStatusCode(), span.getName());
    assertEquals("", span.getStatus().getDescription(), span.getName());
    List<Attributes> events = span.getEvents().stream().map(EventData::getAttributes).toList();
    assertEquals(
        List.of(
            Attributes.builder()
                .put("exception.type", UncheckedIOException.class.getName())
                .put("exception.escaped", false)
                .build()),
        events,
        span.getName());
  }

  private static void assertUnmarked(SpanData span) {
    assertEquals(StatusCode.UNSET, span.getStatus().getStatusCode(), span.getName());
    assertEquals(List.of(), span.getEvents(), span.getName());
  }

  @Test
  void marksEachWorkerSpanThatAnErrorLeaves() {
    assertThrows(
        UncheckedIOException.class,
        () ->
            telemetry.claim(
                "mail",
                () -> {
                  throw statementError();
                }));
    assertThrows(
        UncheckedIOException.class,
        () ->
            telemetry.complete(
                TASK,
                () -> {
                  throw statementError();
                }));
    assertThrows(
        UncheckedIOException.class,
        () ->
            telemetry.fail(
                TASK,
                () -> {
                  throw statementError();
                }));
    assertThrows(
        UncheckedIOException.class,
        () ->
            telemetry.maintenance(
                () -> {
                  throw statementError();
                }));

    for (String name :
        List.of(
            Names.SPAN_CLAIM,
            Names.SPAN_COMPLETE,
            Names.SPAN_RETRY,
            Names.SPAN_RECOVERY,
            Names.SPAN_MAINTENANCE)) {
      List<SpanData> spans = recording.spans(name);
      assertEquals(1, spans.size(), name);
      assertMarked(spans.get(0));
    }
  }

  @Test
  void keepsTheUnsetStatusOfAWorkerSpanWithoutAnError() {
    telemetry.claim("mail", () -> {});
    telemetry.complete(TASK, () -> true);
    telemetry.fail(TASK, () -> "ready");
    telemetry.maintenance(() -> {});

    for (String name :
        List.of(
            Names.SPAN_CLAIM,
            Names.SPAN_COMPLETE,
            Names.SPAN_RETRY,
            Names.SPAN_RECOVERY,
            Names.SPAN_MAINTENANCE)) {
      assertUnmarked(recording.spans(name).get(0));
    }
  }

  private static Row phase(String name, @Nullable String error) {
    Map<String, @Nullable Object> values = new HashMap<>();
    values.put("phase", name);
    values.put("rows_affected", "0");
    values.put("duration_ms", "1");
    values.put("skipped_lock", "f");
    values.put("error", error);
    values.put("expired_leases", "0");
    values.put("retried", "0");
    values.put("retry_dimensions", "[]");
    return new Row(values);
  }

  private List<List<String>> loops(String instrument) {
    MetricData metric =
        recording.metrics().stream()
            .filter(candidate -> candidate.getName().equals(instrument))
            .findFirst()
            .orElseThrow(() -> new AssertionError(instrument + " was not recorded"));
    return metric.getData().getPoints().stream()
        .map(PointData::getAttributes)
        .map(
            attributes ->
                List.of(
                    String.valueOf(attributes.get(AttributeKey.stringKey(Names.MAINTENANCE_LOOP))),
                    String.valueOf(
                        attributes.get(AttributeKey.stringKey(Names.MAINTENANCE_PHASE)))))
        .sorted((left, right) -> String.join(":", left).compareTo(String.join(":", right)))
        .toList();
  }

  /**
   * A tick phase is {@code tick}. A routine phase is {@code background_routines}, and a {@code
   * stat_} phase is {@code statistics_rollup}, as {@code recordMaintenance} in {@code
   * typescript/core/src/worker.ts} labels them.
   */
  @Test
  void labelsEachMaintenancePhaseWithTheLoopOfTypeScript() {
    telemetry.maintenance(
        () -> {
          telemetry.maintenancePhase("tick", phase("promote", null));
          telemetry.maintenancePhase("tick", phase("recover", null));
          telemetry.maintenancePhase("background_routines", phase("history_retention", null));
          telemetry.maintenancePhase("background_routines", phase("stat_rollup", null));
          telemetry.maintenancePhase(
              "background_routines", phase("terminal_storage", "never-record-this"));
          telemetry.maintenancePhase(
              "background_routines", phase("stat_retention", "never-record-this"));
        });

    List<List<String>> expected =
        List.of(
            List.of("background_routines", "history_retention"),
            List.of("background_routines", "terminal_storage"),
            List.of("statistics_rollup", "stat_retention"),
            List.of("statistics_rollup", "stat_rollup"),
            List.of("tick", "promote"),
            List.of("tick", "recover"));
    for (String instrument :
        List.of(
            "workhorse.maintenance.runs",
            "workhorse.maintenance.rows",
            "workhorse.maintenance.duration")) {
      assertEquals(expected, loops(instrument), instrument);
    }
    assertEquals(
        List.of(
            List.of("background_routines", "terminal_storage"),
            List.of("statistics_rollup", "stat_retention")),
        loops("workhorse.maintenance.errors"));
  }
}
