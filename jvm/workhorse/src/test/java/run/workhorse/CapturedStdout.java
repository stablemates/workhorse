package run.workhorse;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import org.jspecify.annotations.Nullable;
import run.workhorse.internal.telemetry.StdoutLogWriter;

/**
 * A standard output writer that keeps each line, in place of the writer of the process (ADR 0131).
 * {@link #close} puts the earlier writer back.
 */
final class CapturedStdout implements AutoCloseable {
  final List<String> lines = new CopyOnWriteArrayList<>();
  private final @Nullable StdoutLogWriter previous;

  CapturedStdout() {
    previous =
        StdoutLogWriter.replaceProcess(
            new StdoutLogWriter(
                line -> lines.add(new String(line, StandardCharsets.UTF_8)), message -> {}));
  }

  /** The lines of {@code event}. */
  List<String> events(String event) {
    return lines.stream().filter(line -> line.contains("\"eventName\":\"" + event + "\"")).toList();
  }

  @Override
  public void close() {
    StdoutLogWriter.replaceProcess(previous);
  }
}
