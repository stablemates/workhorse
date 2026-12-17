package run.workhorse.examples

import java.util.UUID
import run.workhorse.Queue
import run.workhorse.TaskUpdateDecision
import run.workhorse.TaskUpdateDelivery
import run.workhorse.TaskUpdateReceipt
import run.workhorse.TaskUpdateStatus
import run.workhorse.kotlin.SuspendHandlerContext
import run.workhorse.kotlin.getTaskStateSuspend
import run.workhorse.kotlin.getTaskUpdateSuspend
import run.workhorse.kotlin.requestTaskUpdateSuspend

class TaskUpdatesKotlinExamples(private val queue: Queue) {
  suspend fun requestQuantity(
    taskId: UUID,
    version: String,
    requestId: UUID,
    actor: String,
  ): Pair<TaskUpdateStatus, TaskUpdateReceipt?> {
    // docs:start kotlin-task-updates-request
    val status = queue.requestTaskUpdateSuspend(taskId, version, requestId, actor, 3)
    val receipt = queue.getTaskUpdateSuspend(taskId, requestId)
    // docs:end
    return status to receipt
  }

  suspend fun applyQuantity(ctx: SuspendHandlerContext) {
    // docs:start kotlin-task-updates-apply
    ctx.publishTaskState(2)
    val update = ctx.receiveUpdate("quantity")
    if (update.status() == TaskUpdateDelivery.Status.DELIVERED) {
      val current = checkNotNull(queue.getTaskStateSuspend(ctx.task.id()))
      ctx.acknowledgeUpdate(
        "quantity",
        update.requestId(),
        current.revision(),
        TaskUpdateDecision.APPLIED,
        update.input(),
        "quantity changed",
      )
    }
    // docs:end
  }
}
