package run.workhorse.examples

import java.time.Duration
import run.workhorse.CheckpointOptions
import run.workhorse.TaskCompensation
import run.workhorse.kotlin.SuspendHandlerContext

class ReservationKotlinExamples(private val stock: Stock) {
  fun interface Stock {
    suspend fun reserve(orderId: String, idempotencyKey: String): String
  }

  suspend fun reserveWithRetries(context: SuspendHandlerContext, orderId: String): String {
    // docs:start kotlin-checkpoint-retries-reserve
    val reservation =
      context.retryCheckpoint<String>("reserve", orderId, 3, Duration.ofSeconds(5)) {
        stock.reserve(orderId, "reserve:$orderId")
      }
    // docs:end
    return reservation
  }

  suspend fun reserveWithCompensation(context: SuspendHandlerContext, orderId: String): String {
    // docs:start kotlin-compensation-reserve
    val cleanup = TaskCompensation("cleanup", "release", orderId)
    context.registerCompensation("reserve", orderId, cleanup)
    val reservation =
      context.checkpoint<String>("reserve", CheckpointOptions.input(orderId)) {
        stock.reserve(orderId, "reserve:$orderId")
      }
    // docs:end
    return reservation
  }
}
