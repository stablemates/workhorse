package run.workhorse;

import org.jspecify.annotations.Nullable;
import run.workhorse.internal.Values;

/** The cleanup task to enqueue if the source task fails or is canceled. */
public record TaskCompensation(
    String queue, String type, @Nullable Object payload, @Nullable String handlerVersion) {
  /** A cleanup task without a handler version. */
  public TaskCompensation(String queue, String type, @Nullable Object payload) {
    this(queue, type, payload, null);
  }

  /** Checks the queue, task type and optional handler version. */
  public TaskCompensation {
    NameSizeLimitException.checkQueueName(queue);
    NameSizeLimitException.checkTaskType(type);
    Values.checkText(queue, "queue");
    Values.checkText(type, "task type");
    if (queue.isEmpty() || type.isEmpty()) {
      throw new IllegalArgumentException("A cleanup task requires a queue and task type");
    }
    if (handlerVersion != null) {
      EnqueueOptions.requireHandlerVersion(handlerVersion);
    }
  }
}
