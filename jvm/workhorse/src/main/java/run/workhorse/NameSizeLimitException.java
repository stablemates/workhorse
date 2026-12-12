package run.workhorse;

import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.jspecify.annotations.Nullable;

/**
 * A task type or a queue name has more than 256 UTF-8 bytes (ADR 0133). For a redrive, the SDK
 * identifies the source task.
 */
public final class NameSizeLimitException extends WorkhorseException {
  private static final long serialVersionUID = 1L;

  /** The UTF-8 size limit of a task type and of a queue name. */
  static final int MAX_BYTES = 256;

  private final @Nullable UUID sourceTaskId;
  private final String kind;
  private final long actualBytes;
  private final long maxBytes;

  /** An exception for the kind of the name and the two sizes. */
  public NameSizeLimitException(String kind, long actualBytes, long maxBytes) {
    this(kind, actualBytes, maxBytes, null);
  }

  /** Includes the source task ID when a redrive would copy a task type above the limit. */
  public NameSizeLimitException(
      String kind, long actualBytes, long maxBytes, @Nullable UUID sourceTaskId) {
    super(
        kind
            + " must contain at most "
            + maxBytes
            + " UTF-8 bytes, but it contains "
            + actualBytes);
    this.sourceTaskId = sourceTaskId;
    this.kind = kind;
    this.actualBytes = actualBytes;
    this.maxBytes = maxBytes;
  }

  /** The source of a refused redrive, or {@code null} for other name checks. */
  public @Nullable UUID sourceTaskId() {
    return sourceTaskId;
  }

  /** {@code task type} or {@code queue name}. */
  public String kind() {
    return kind;
  }

  /** The UTF-8 size of the name, in bytes. */
  public long actualBytes() {
    return actualBytes;
  }

  /** The limit, in bytes. */
  public long maxBytes() {
    return maxBytes;
  }

  /** Throws for a task type of more than 256 UTF-8 bytes, and returns it otherwise. */
  static @Nullable String checkTaskType(@Nullable String taskType) {
    return check("task type", taskType);
  }

  /** Throws for a queue name of more than 256 UTF-8 bytes, and returns it otherwise. */
  static @Nullable String checkQueueName(@Nullable String queue) {
    return check("queue name", queue);
  }

  private static @Nullable String check(String kind, @Nullable String name) {
    if (name != null) {
      int bytes = name.getBytes(StandardCharsets.UTF_8).length;
      if (bytes > MAX_BYTES) {
        throw new NameSizeLimitException(kind, bytes, MAX_BYTES);
      }
    }
    return name;
  }
}
