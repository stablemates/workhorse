package run.workhorse.testing;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertThrows;

import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.logs.LogRecordBuilder;
import io.opentelemetry.api.logs.Severity;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.opentest4j.AssertionFailedError;
import run.workhorse.internal.telemetry.Telemetry;

/**
 * The governance check of {@link RecordingOpenTelemetry#assertGoverned}. It checks the attributes
 * of each log record, also of an event of the JVM only, and it accepts a record without an event
 * name only for a warning that {@link RecordingOpenTelemetry#UNNAMED_WARNINGS} names.
 */
class RecordingOpenTelemetryTest {
  private static void emit(
      RecordingOpenTelemetry recording,
      Severity severity,
      @Nullable String event,
      String body,
      String key) {
    LogRecordBuilder record =
        recording
            .sdk()
            .getLogsBridge()
            .get(Telemetry.INSTRUMENTATION_NAME)
            .logRecordBuilder()
            .setSeverity(severity)
            .setBody(body)
            .setAttribute(AttributeKey.stringKey(key), "value");
    if (event != null) {
      record.setEventName(event);
    }
    record.emit();
  }

  private static void assertGoverned(
      boolean governed, Severity severity, @Nullable String event, String body, String key) {
    try (RecordingOpenTelemetry recording = new RecordingOpenTelemetry()) {
      emit(recording, severity, event, body, key);
      if (governed) {
        assertDoesNotThrow(() -> recording.assertGoverned(8));
      } else {
        assertThrows(AssertionFailedError.class, () -> recording.assertGoverned(8));
      }
    }
  }

  @Test
  void anEventOfTheJvmOnlyCarriesOnlyGovernedAttributes() {
    String abandoned = "workhorse.worker.claims_abandoned";
    assertGoverned(true, Severity.WARN, abandoned, "abandoned", "workhorse.worker.claims");
    assertGoverned(false, Severity.WARN, abandoned, "abandoned", "workhorse.unlisted");
    assertGoverned(
        true,
        Severity.WARN,
        "workhorse.worker.stop_step_abandoned",
        "abandoned",
        "workhorse.worker.stop_step");
    assertGoverned(
        true,
        Severity.WARN,
        "workhorse.worker.claim_isolation",
        "isolation",
        "workhorse.isolation_level");
  }

  @Test
  void onlyANamedWarningCanOmitTheEventName() {
    assertGoverned(true, Severity.WARN, null, "Cancellation callback failed", "error.type");
    assertGoverned(
        false, Severity.WARN, null, "Cancellation callback failed", "workhorse.unlisted");
    // A shared event without its event name.
    assertGoverned(false, Severity.DEBUG, null, "Task enqueued", "workhorse.task.id");
    // The named warning at another severity.
    assertGoverned(false, Severity.INFO, null, "Cancellation callback failed", "error.type");
  }

  @Test
  void anEventOutsideTheCatalogueFails() {
    assertGoverned(false, Severity.INFO, "workhorse.task.unknown", "unknown", "workhorse.task.id");
  }
}
