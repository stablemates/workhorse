package run.workhorse.examples;

import java.util.Optional;
import java.util.UUID;
import run.workhorse.HandlerContext;
import run.workhorse.Queue;
import run.workhorse.TaskUpdateDecision;
import run.workhorse.TaskUpdateDelivery;
import run.workhorse.TaskUpdateReceipt;
import run.workhorse.TaskUpdateStatus;

public final class TaskUpdatesExamples {
  record Request(TaskUpdateStatus status, Optional<TaskUpdateReceipt> receipt) {}

  private final Queue queue;

  public TaskUpdatesExamples(Queue queue) {
    this.queue = queue;
  }

  Request requestQuantity(UUID taskId, String version, UUID requestId, String actor) {
    // docs:start java-task-updates-request
    var status = queue.requestTaskUpdate(taskId, version, requestId, actor, 3);
    var receipt = queue.getTaskUpdate(taskId, requestId);
    // docs:end
    return new Request(status, receipt);
  }

  void applyQuantity(HandlerContext context) {
    // docs:start java-task-updates-apply
    context.publishTaskState(2);
    var update = context.receiveUpdate("quantity");
    if (update.status() == TaskUpdateDelivery.Status.DELIVERED) {
      var current = queue.getTaskState(context.task().id()).orElseThrow();
      context.acknowledgeUpdate(
          "quantity",
          update.requestId(),
          current.revision(),
          TaskUpdateDecision.APPLIED,
          update.input(),
          "quantity changed");
    }
    // docs:end
  }
}
