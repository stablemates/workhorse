package run.workhorse.kotlin

import java.time.Duration
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.ThreadContextElement
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.Timeout
import org.junit.jupiter.api.extension.ExtendWith
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.CsvSource
import org.junit.jupiter.params.provider.ValueSource
import run.workhorse.Admin
import run.workhorse.BudgetDefinition
import run.workhorse.CheckpointInputConflictException
import run.workhorse.CheckpointOptions
import run.workhorse.CheckpointPermit
import run.workhorse.ConnectionSource
import run.workhorse.EnqueueOptions
import run.workhorse.Queue
import run.workhorse.RateLimit
import run.workhorse.TaskState
import run.workhorse.WorkhorseTelemetry
import run.workhorse.testing.RecordingOpenTelemetry
import run.workhorse.testing.ScratchDataSource
import run.workhorse.testing.ScratchDatabase

@ExtendWith(ScratchDatabase::class)
@Timeout(60)
class CheckpointOrderDatabaseTest {
  private class Dispatch(hold: Boolean = false) : ThreadContextElement<Unit> {
    companion object Key : CoroutineContext.Key<Dispatch>

    override val key: CoroutineContext.Key<Dispatch> = Key
    private val armed = AtomicBoolean()
    private val thread = AtomicReference<Thread>()
    private val release = CountDownLatch(if (hold) 1 else 0)
    val entered = CountDownLatch(1)

    fun arm() = armed.set(true)

    fun resume() = release.countDown()

    override fun updateThreadContext(context: CoroutineContext) {
      if (armed.compareAndSet(true, false)) {
        thread.set(Thread.currentThread())
        entered.countDown()
        release.await(15, TimeUnit.SECONDS)
      }
    }

    override fun restoreThreadContext(context: CoroutineContext, oldState: Unit) = Unit

    suspend fun awaitRegistrationWait() {
      assertTrue(entered.await(5, TimeUnit.SECONDS))
      withTimeout(5_000) {
        while (thread.get().state != Thread.State.WAITING) delay(1)
      }
    }
  }

  private val scratch = ScratchDataSource(true)
  private val source = ConnectionSource.of(scratch)
  private val queue = Queue(source)
  private val queueName = "order-${UUID.randomUUID()}"
  private val primary = CheckpointPermit("primary")
  private val alternate = CheckpointPermit("alternate")
  private val operations = CopyOnWriteArrayList<String>()

  private fun runHandler(expectedDecisions: Int, block: suspend (SuspendHandlerContext) -> Unit) {
    queue.syncBudgets(
      "test",
      listOf(primary, alternate).map {
        BudgetDefinition(it.budget(), null, RateLimit.every(Duration.ofDays(1)))
      },
    )
    val id =
      queue
        .enqueue("order", null, EnqueueOptions.builder().queue(queueName).maxAttempts(1).build())
        .taskId()
    RecordingOpenTelemetry().use { recording ->
      val worker =
        workhorseWorker(scratch) {
          queues = listOf(queueName)
          pollingOnly = true
          disableRegistry = true
          telemetry = WorkhorseTelemetry.of(recording.sdk())
          handle<Any?>("order") { context, _ ->
            withTimeout(20_000) { block(context) }
            "finished"
          }
        }
      assertTrue(worker.runOnce())
      val task = Admin(source).getTask(id).orElseThrow()
      assertEquals(TaskState.SUCCEEDED, task.state(), task.error().toString())
      assertEquals(expectedDecisions, recording.logs("workhorse.task.checkpoint_permit").size)
    }
  }

  private suspend fun SuspendHandlerContext.call(
    label: String,
    permit: CheckpointPermit?,
    options: CheckpointOptions? = CheckpointOptions(null),
    operation: suspend () -> String = { label },
  ): String {
    val tracked: suspend () -> String = {
      operations += label
      operation()
    }
    return if (permit == null) checkpoint("part", options, tracked)
    else checkpoint("part", permit, options, tracked)
  }

  @ParameterizedTest
  @CsvSource("true,false", "false,true", "true,true")
  fun delayedFirstEntryControlsLaterCallsEvenAfterAWaiterCancels(
    firstPermit: Boolean,
    lastPermit: Boolean,
  ) {
    runHandler(if (firstPermit) 1 else 0) { context ->
      coroutineScope {
        val held = Dispatch(hold = true)
        val releaseOperation = CompletableDeferred<Unit>()
        val started = CompletableDeferred<Unit>()
        val first =
          async(held, start = CoroutineStart.UNDISPATCHED) {
            held.arm()
            context.call("first", primary.takeIf { firstPermit }) {
              started.complete(Unit)
              releaseOperation.await()
              "first"
            }
          }
        try {
          assertTrue(held.entered.await(5, TimeUnit.SECONDS))
          val middle = Dispatch()
          val cancelled =
            async(middle, start = CoroutineStart.UNDISPATCHED) {
              middle.arm()
              context.call("cancelled", alternate)
            }
          middle.awaitRegistrationWait()
          withTimeout(5_000) { cancelled.cancelAndJoin() }
          val lastDispatch = Dispatch()
          val last =
            async(lastDispatch, start = CoroutineStart.UNDISPATCHED) {
              lastDispatch.arm()
              context.call("last", alternate.takeIf { lastPermit }, null)
            }
          lastDispatch.awaitRegistrationWait()
          assertTrue(operations.isEmpty())
          held.resume()
          started.await()
          val conflict = runCatching { context.call("conflict", alternate, CheckpointOptions(1)) }
          assertInstanceOf(CheckpointInputConflictException::class.java, conflict.exceptionOrNull())
          assertFalse(first.isCompleted)
          releaseOperation.complete(Unit)
          assertEquals("first", first.await())
          assertEquals("first", last.await())
        } finally {
          held.resume()
          releaseOperation.complete(Unit)
        }
      }
    }
    assertEquals(listOf("first"), operations)
    ScratchDatabase.connect().use { connection ->
      connection.createStatement().use { statement ->
        statement
          .executeQuery(
            "SELECT budget_name FROM workhorse.budget_bucket WHERE budget_name IN ('primary','alternate')",
          )
          .use { rows ->
            val charged = buildList { while (rows.next()) add(rows.getString(1)) }
            assertEquals(if (firstPermit) listOf("primary") else emptyList(), charged)
          }
      }
    }
  }

  @ParameterizedTest
  @ValueSource(booleans = [true, false])
  fun anInvalidOrCancelledFirstEntryReleasesTheNextValidCaller(cancel: Boolean) {
    runHandler(1) { context ->
      coroutineScope {
        val held = Dispatch(hold = true)
        val first =
          async(held, start = CoroutineStart.UNDISPATCHED) {
            held.arm()
            runCatching {
              context.call("invalid", primary, CheckpointOptions(if (cancel) 1 else Double.NaN))
            }
          }
        try {
          assertTrue(held.entered.await(5, TimeUnit.SECONDS))
          val next = Dispatch()
          val valid =
            async(next, start = CoroutineStart.UNDISPATCHED) {
              next.arm()
              context.call("valid", alternate)
            }
          next.awaitRegistrationWait()
          if (cancel) first.cancel()
          held.resume()
          if (!cancel)
            assertInstanceOf(IllegalArgumentException::class.java, first.await().exceptionOrNull())
          assertEquals("valid", valid.await())
        } finally {
          held.resume()
        }
      }
    }
    assertEquals(listOf("valid"), operations)
  }

  @Test
  fun delayedJoinerKeepsTheOriginalErrorAcrossAnImmediateRetry() {
    runHandler(2) { context ->
      coroutineScope {
        val held = Dispatch(hold = true)
        val started = CompletableDeferred<Unit>()
        val fail = CompletableDeferred<Unit>()
        val first = async {
          runCatching {
            context.call("failed", primary) {
              started.complete(Unit)
              fail.await()
              error("first failure")
            }
          }
        }
        started.await()
        val old =
          async(held, start = CoroutineStart.UNDISPATCHED) {
            held.arm()
            runCatching { context.call("old", alternate) }
          }
        try {
          assertTrue(held.entered.await(5, TimeUnit.SECONDS))
          fail.complete(Unit)
          assertEquals("first failure", first.await().exceptionOrNull()?.message)
          assertEquals("retry", context.call("retry", alternate))
          held.resume()
          assertEquals("first failure", old.await().exceptionOrNull()?.message)
        } finally {
          fail.complete(Unit)
          held.resume()
        }
      }
    }
    assertEquals(listOf("failed", "retry"), operations)
  }
}
