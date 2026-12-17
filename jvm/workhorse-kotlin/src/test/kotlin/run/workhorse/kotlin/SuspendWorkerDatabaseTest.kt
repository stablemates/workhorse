package run.workhorse.kotlin

import java.time.Duration
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.Timeout
import org.junit.jupiter.api.extension.ExtendWith
import run.workhorse.Admin
import run.workhorse.AdminAudit
import run.workhorse.BatchHandlerOutcome
import run.workhorse.BatchOptions
import run.workhorse.BatchSucceeded
import run.workhorse.CancellationReason
import run.workhorse.CheckpointOptions
import run.workhorse.CheckpointPermit
import run.workhorse.ConnectionSource
import run.workhorse.EnqueueOptions
import run.workhorse.LeaseLostException
import run.workhorse.Queue
import run.workhorse.ShutdownIncompleteException
import run.workhorse.TaskCheckpoint
import run.workhorse.TaskCompensation
import run.workhorse.TaskUpdateDecision
import run.workhorse.TaskUpdateDelivery
import run.workhorse.TaskUpdateReceipt
import run.workhorse.TaskUpdateStatus
import run.workhorse.TerminationStatus
import run.workhorse.Worker
import run.workhorse.WorkhorseTelemetry
import run.workhorse.spring.JacksonJsonCodec
import run.workhorse.testing.RecordingOpenTelemetry
import run.workhorse.testing.ScratchDataSource
import run.workhorse.testing.ScratchDatabase
import tools.jackson.databind.json.JsonMapper

/**
 * Suspend handlers and the suspend wrappers against PostgreSQL. Every wait is bounded: a latch or a
 * poll waits at most [WAIT], and the class has a timeout.
 */
@ExtendWith(ScratchDatabase::class)
@Timeout(value = 120, unit = TimeUnit.SECONDS)
class SuspendWorkerDatabaseTest {
  private val dataSource = ScratchDataSource(true)
  private val queue = Queue(ConnectionSource.of(dataSource))
  private val admin = Admin(ConnectionSource.of(dataSource))
  private var queueName = ""

  @BeforeEach
  fun name() {
    queueName = "kotlin-worker-${UUID.randomUUID()}"
  }

  private fun worker(workerId: String, configure: WorkerScope.() -> Unit): Worker =
    workhorseWorker(dataSource) {
      queues = listOf(queueName)
      this.workerName = workerId
      pollingOnly = true
      pollInterval = Duration.ofMillis(10)
      disableRegistry = true
      configure()
    }

  private fun enqueue(taskType: String, payload: Any?): UUID = runBlocking {
    val options = EnqueueOptions.builder().queue(queueName).build()
    queue.enqueueSuspend(taskType, payload, options).taskId
  }

  @Test
  fun suspendUpdatesAndTerminationRespectTheCallersTransaction() = runBlocking {
    val options = EnqueueOptions.builder().queue(queueName).handlerVersion("v1").build()
    val id = queue.enqueueSuspend("order", null, options).taskId
    val request = UUID.randomUUID()
    val worker =
      worker("kotlin-update") {
        handleVersioned<Any?>("order", "v1") { context, _ ->
          context.registerCompensation("reserve", 42, TaskCompensation(queueName, "release", 42))
          context.publishTaskState("reserved")
          val update = context.receiveUpdate("approve")
          check(update.status() == TaskUpdateDelivery.Status.DELIVERED)
          check(update.requestId() == request && update.requestedBy() == "ops")
          val current = checkNotNull(queue.getTaskStateSuspend(id))
          context.acknowledgeUpdate(
            "approve",
            request,
            current.revision(),
            TaskUpdateDecision.APPLIED,
            "approved",
            update.input(),
          )
          "done"
        }
      }
    assertTrue(worker.runOnce())
    assertEquals("scheduled", state(id).state)
    ScratchDatabase.connect().use { connection ->
      connection.autoCommit = false
      assertEquals(
        TerminationStatus.TERMINATED,
        admin.terminateTaskSuspend(id, AdminAudit("ops", "stop", "stop-1"), connection),
      )
      connection.rollback()
      assertEquals(
        TaskUpdateStatus.PENDING,
        queue.requestTaskUpdateSuspend(id, "v1", request, "ops", "yes", connection),
      )
      assertEquals(
        TaskUpdateReceipt.Status.PENDING,
        queue.getTaskUpdateSuspend(id, request, connection)?.status(),
      )
      assertNull(queue.getTaskUpdateSuspend(id, request))
      connection.commit()
    }
    assertTrue(worker.runOnce())
    assertEquals("succeeded", state(id).state)
    assertEquals(
      TaskUpdateReceipt(TaskUpdateReceipt.Status.APPLIED, "yes", null),
      queue.getTaskUpdateSuspend(id, request),
    )
  }

  @Test
  fun versionedSuspendAndBatchHandlersClaimOnlyTheirVersions() {
    val options = EnqueueOptions.builder().queue(queueName).handlerVersion("v1").build()
    val other = options.toBuilder().handlerVersion("v2").build()
    val accepted = runBlocking { queue.enqueueSuspend("work", listOf(1), options).taskId }
    val pending = runBlocking { queue.enqueueSuspend("work", listOf(2), other).taskId }
    val batch = runBlocking { queue.enqueueSuspend("batch", listOf(3), other).taskId }
    val worker =
      worker("kotlin-version") {
        handleVersioned<List<Int>>("work", "v1") { _, payload -> payload.single() }
        handleBatchVersioned<List<Int>>("batch", "v2", BatchOptions(1, Duration.ZERO)) { items ->
          listOf(BatchSucceeded(items.single().payload().single()))
        }
      }

    assertTrue(worker.runOnce())
    assertEquals("1", state(accepted).result)
    assertEquals("ready", state(pending).state)
    assertEquals("3", state(batch).result)
  }

  @Test
  fun cancelsTheCoroutineJobOfTheHandlerWhenTheTaskIsCancelled() {
    val taskId = enqueue("cancellable", mapOf("order" to 1L))
    val started = CountDownLatch(1)
    val job = AtomicReference<Job?>()
    val observed = AtomicReference<CancellationException?>()
    val worker =
      worker("kotlin-cancel") {
        lease = Duration.ofSeconds(5)
        heartbeat = Duration.ofMillis(100)
        handle<Map<String, Any?>>("cancellable") { _, _ ->
          job.set(currentCoroutineContext()[Job])
          started.countDown()
          try {
            awaitCancellation()
          } catch (cancelled: CancellationException) {
            observed.set(cancelled)
            throw cancelled
          }
        }
      }
    worker.start()
    try {
      assertTrue(started.await(WAIT.toSeconds(), TimeUnit.SECONDS), "the handler started")
      runBlocking { queue.cancelSuspend(taskId, requestedBy = "test", reason = "no longer needed") }
      waitForState(taskId, "canceled")
    } finally {
      worker.close()
    }
    val handlerJob = present(job.get(), "the handler ran in a Job")
    assertTrue(handlerJob.isCancelled, "the cancellation cancels the handler's Job")
    assertTrue(handlerJob.isCompleted, "the handler's Job ends before the worker settles the task")
    val cause = present(observed.get(), "the handler observes a CancellationException")
    assertEquals("task cancelled: ${CancellationReason.REQUESTED.name}", cause.message)
  }

  /**
   * At the drain deadline, the worker cancels the handler's Job with SHUTDOWN and waits until the
   * coroutine ends. The cleanup suspends for 100 ms past the drain's interrupt. On a loaded host,
   * cleanup and release can outlast the 250 ms unwind window (SM-1632). In that case, `close`
   * throws [ShutdownIncompleteException] while the attempt still ends. The test accepts that error,
   * waits for the attempt to end, and checks that the task stays active until cleanup ends.
   */
  @Test
  fun cancelsTheCoroutineJobWithShutdownAtTheDrainDeadline() {
    val taskId = enqueue("slow", null)
    val started = CountDownLatch(1)
    val done = CountDownLatch(1)
    val job = AtomicReference<Job?>()
    val reason = AtomicReference<CancellationReason?>()
    val cleanedUp = AtomicReference(false)
    val stateBeforeCleanupEnded = AtomicReference<String?>()
    val worker =
      worker("kotlin-shutdown") {
        shutdownGrace = Duration.ofMillis(100)
        handle<Any?>("slow") { ctx, _ ->
          job.set(currentCoroutineContext()[Job])
          started.countDown()
          try {
            delay(WAIT.toMillis())
          } finally {
            try {
              reason.set(ctx.cancellation.reason())
              // The cleanup suspends past the drain's interrupt, which follows the cancellation.
              withContext(NonCancellable) { delay(100) }
              stateBeforeCleanupEnded.set(state(taskId).state)
              cleanedUp.set(true)
            } finally {
              done.countDown()
            }
          }
        }
      }
    worker.start()
    var incomplete = false
    try {
      assertTrue(started.await(WAIT.toSeconds(), TimeUnit.SECONDS), "the handler started")
    } finally {
      try {
        worker.close()
      } catch (_: ShutdownIncompleteException) {
        incomplete = true
      }
    }

    if (incomplete) {
      assertTrue(done.await(WAIT.toSeconds(), TimeUnit.SECONDS), "the handler ended")
      waitForState(taskId, "ready")
    } else {
      assertTrue(cleanedUp.get(), "the drain waits until the handler's coroutine ends")
      assertEquals("ready", state(taskId).state, "a shutdown returns the task to the queue")
    }

    assertEquals(CancellationReason.SHUTDOWN, reason.get())
    val handlerJob = present(job.get(), "the handler ran in a Job")
    assertTrue(handlerJob.isCancelled, "the drain cancels the handler's Job")
    assertTrue(handlerJob.isCompleted, "the handler's Job ends before the worker settles the task")
    assertTrue(cleanedUp.get(), "the handler finished its cleanup")
    assertEquals(
      "active",
      stateBeforeCleanupEnded.get(),
      "the worker does not settle the task before the handler's coroutine ends",
    )
    assertEquals("ready", state(taskId).state, "a shutdown returns the task to the queue")
  }

  @Test
  fun checkpointsASuspendOperationAndResumesFromTheCheckpoint() {
    val taskId = enqueue("prepare-then-wait", null)
    val operations = AtomicInteger()
    val seen = AtomicReference<TaskCheckpoint?>()
    val handler =
      SuspendHandler<Any?> { ctx, _ ->
        seen.set(ctx.getCheckpoint("prepare"))
        val prepared =
          ctx.checkpoint<Map<String, Any?>>("prepare") {
            // The operation suspends inside the core's checkpoint call.
            yield()
            delay(1)
            mapOf("operation" to operations.incrementAndGet().toLong())
          }
        ctx.sleep("after-prepare", Duration.ofSeconds(30))
        mapOf("prepared" to prepared)
      }

    val first = worker("kotlin-first") { handle("prepare-then-wait", handler) }
    assertTrue(first.runOnce())
    assertEquals("scheduled", state(taskId).state, "the durable timer suspends the task")
    assertNull(seen.get(), "the first activation read no checkpoint")

    wake(taskId)
    val second = worker("kotlin-second") { handle("prepare-then-wait", handler) }
    val done = drive(second, taskId, "succeeded")
    assertEquals(1, done.attempt, "the resume runs the same attempt")
    assertEquals("""{"prepared": {"operation": 1}}""", done.result)
    assertEquals(1, operations.get(), "the checkpoint operation ran once")
    val checkpoint = present(seen.get(), "the second activation read the checkpoint")
    assertEquals(first.workerId(), checkpoint.workerId())
    val stored = runBlocking { admin.getCheckpointSuspend(taskId, "prepare") }
    assertEquals(mapOf("operation" to 1L), present(stored, "Admin reads the checkpoint").value())
  }

  @Test
  fun acceptsBothCheckpointOverloadsAndPreservesExplicitNullInput() {
    execute(
      """SELECT * FROM workhorse.sync_budgets_v1('test', '[{"name":"provider","rate":{"limit":1,"intervalMs":60000,"burst":2}}]')""",
      null,
    )
    val taskId = enqueue("permit", null)
    val worker =
      worker("permit-worker") {
        handle<Any?>("permit") { context, _ ->
          val permit = CheckpointPermit("provider")
          context.checkpoint<String?>("absent", permit) {
            yield()
            null
          }
          context.checkpoint<String?>("present", permit, CheckpointOptions(null)) {
            yield()
            null
          }
          context.checkpoint<String?>("present", null) { error("unexpected call") }
          context.checkpoint<String?>("present", options = CheckpointOptions(null)) {
            error("unexpected call")
          }
          context.checkpoint<String?>("absent", permit = permit) { error("unexpected call") }
        }
      }
    assertTrue(worker.runOnce())
    assertEquals("succeeded", state(taskId).state)
    assertNull(admin.getCheckpoint(taskId, "absent").orElseThrow().inputFingerprint())
    assertEquals(
      run.workhorse.Checkpoints.inputFingerprint(null),
      admin.getCheckpoint(taskId, "present").orElseThrow().inputFingerprint(),
    )
  }

  @Test
  fun aCaughtStalePermitStopsAnOrdinarySuspendOperation() {
    val taskId = enqueue("stale", null)
    val calls = AtomicInteger()
    val observed = AtomicReference<Throwable?>()
    val worker =
      worker("kotlin-stale") {
        lease = Duration.ofMinutes(2)
        heartbeat = Duration.ofSeconds(30)
        handle<Any?>("stale") { context, _ ->
          queue.cancelSuspend(taskId, requestedBy = "test", reason = "cancel before admission")
          val decision = runCatching {
            context.checkpoint<Int>("metered", CheckpointPermit("provider")) {
              calls.incrementAndGet()
            }
          }
          assertInstanceOf(LeaseLostException::class.java, decision.exceptionOrNull())
          val ordinary = runCatching {
            context.checkpoint<Int>("other") { calls.incrementAndGet() }
          }
          observed.set(ordinary.exceptionOrNull())
          "cannot settle"
        }
      }
    assertTrue(worker.runOnce())
    assertInstanceOf(LeaseLostException::class.java, observed.get())
    assertEquals(0, calls.get())
    assertEquals("canceled", state(taskId).state)
  }

  @Test
  fun runChildKeepsCancelWithParentOnReplay() {
    val parentId = enqueue("parent", null)
    val options = EnqueueOptions.builder().cancelWithParent(true).build()
    val worker =
      worker("kotlin-parent") {
        handle<Any?>("parent") { ctx, _ ->
          ctx.runChild<Long>("one", "child", 7L, options.toBuilder().build())
        }
        handle<Long>("child") { _, payload -> payload }
      }

    assertEquals("7", drive(worker, parentId, "succeeded").result)
    val sql =
      "SELECT request_fingerprint->'cancelWithParent' = 'true'::jsonb" +
        " FROM workhorse.task_child WHERE parent_task_id = ?::uuid"
    ScratchDatabase.connect().use { connection ->
      connection.prepareStatement(sql).use { statement ->
        statement.setString(1, parentId.toString())
        statement.executeQuery().use { result ->
          assertTrue(result.next())
          assertTrue(result.getBoolean(1))
        }
      }
    }
  }

  @Test
  fun cooldownReturnsNullOnlyWhenTheBudgetHasNoRateLimit() {
    execute(
      """SELECT * FROM workhorse.sync_budgets_v1('test', '[
          {"name":"vendor","rate":{"limit":1,"intervalMs":1000,"burst":1}}]')""",
      null,
    )
    val taskId = enqueue("cooldown", null)
    val worker =
      worker("kotlin-cooldown") {
        handle<Any?>("cooldown") { ctx, _ ->
          val delay = Duration.ofSeconds(1)
          assertNull(ctx.cooldown("missing", delay))
          ctx.cooldown("vendor", delay) != null
        }
      }

    assertTrue(worker.runOnce())
    assertEquals("true", state(taskId).result)
  }

  @Test
  fun suspendsAHandlerThatCatchesTheSuspensionWithRunCatching() {
    val taskId = enqueue("swallow", null)
    val caught = AtomicReference<Throwable?>()
    val worker =
      worker("kotlin-swallow") {
        handle<Any?>("swallow") { ctx, _ ->
          caught.set(runCatching { ctx.sleep("nap", Duration.ofSeconds(30)) }.exceptionOrNull())
          "ignored"
        }
      }

    assertTrue(worker.runOnce())

    assertInstanceOf(Error::class.java, caught.get(), "the handler caught the suspension")
    assertEquals("scheduled", state(taskId).state, "the task suspends all the same")
  }

  @Test
  fun decodesANullPayloadForANullablePayloadType() {
    val taskId = enqueue("nullable", null)
    val payloads = AtomicReference<Any?>("unset")
    val worker =
      worker("kotlin-nullable") {
        handle<Map<String, Any?>?>("nullable") { _, payload ->
          payloads.set(payload)
          payload?.size ?: 0
        }
      }

    assertTrue(worker.runOnce())

    assertNull(payloads.get())
    val done = state(taskId)
    assertEquals("succeeded", done.state)
    assertEquals("0", done.result)
  }

  // SM-1458: the scope has a property for each Worker.Builder option, and a batch registration.
  @Test
  fun setsTheCohortsOfTheWorker() {
    val worker =
      worker("kotlin-cohorts") {
        concurrency = 4
        cohorts = 2
      }

    assertEquals(2, worker.cohorts())
  }

  @Test
  fun recordsTheHandlerSpanThroughTheTelemetryProperty() {
    RecordingOpenTelemetry().use { recording ->
      val taskId = enqueue("traced", mapOf("order" to 1L))
      val worker =
        worker("kotlin-telemetry") {
          telemetry = WorkhorseTelemetry.of(recording.sdk())
          handle<Map<String, Any?>>("traced") { _, _ -> "done" }
        }

      assertTrue(worker.runOnce())

      assertEquals("succeeded", state(taskId).state)
      assertEquals(1, recording.spans("workhorse.handler").size)
    }
  }

  @Test
  fun runsABatchHandlerWithAReifiedPayloadType() {
    val first = enqueue("batched", mapOf("order" to 1L))
    val second = enqueue("batched", mapOf("order" to 2L))
    // A slow claim can split the tasks into two batches, so the test counts the members.
    val members = AtomicInteger()
    val worker =
      worker("kotlin-batch") {
        concurrency = 2
        handleBatch<Map<String, Any?>>("batched", BatchOptions(2, Duration.ofMillis(200))) { items
          ->
          members.addAndGet(items.size)
          items.map<_, BatchHandlerOutcome> { BatchSucceeded(it.payload()["order"]) }
        }
      }

    worker.start()
    try {
      waitForState(first, "succeeded")
      waitForState(second, "succeeded")
    } finally {
      worker.close()
    }

    assertEquals(2, members.get())
    assertEquals("1", state(first).result)
    assertEquals("2", state(second).result)
  }

  // SM-1521: handle and handleBatch decode the full reified payload type.
  @Test
  fun decodesTheTypeArgumentsOfAReifiedPayloadTypeWithTheJacksonCodec() {
    val taskId = enqueue("ship", listOf(mapOf("id" to "A-1"), mapOf("id" to "A-2")))
    val worker =
      worker("kotlin-generic") {
        codec = JacksonJsonCodec(JsonMapper.builder().build())
        handle<List<ShippedOrder>>("ship") { _, orders -> orders.map { it.id } }
      }

    assertTrue(worker.runOnce())

    val done = state(taskId)
    assertEquals("succeeded", done.state, "the handler receives a list of ShippedOrder")
    assertEquals("[\"A-1\", \"A-2\"]", done.result)
  }

  @Test
  fun decodesTheTypeArgumentsOfABatchPayloadTypeWithTheJacksonCodec() {
    val taskId = enqueue("ship-batch", listOf(mapOf("id" to "B-1")))
    val worker =
      worker("kotlin-generic-batch") {
        codec = JacksonJsonCodec(JsonMapper.builder().build())
        handleBatch<List<ShippedOrder>>("ship-batch", BatchOptions(1, Duration.ofMillis(10))) {
          items ->
          items.map<_, BatchHandlerOutcome> { BatchSucceeded(it.payload().first().id) }
        }
      }

    worker.start()
    try {
      waitForState(taskId, "succeeded")
    } finally {
      worker.close()
    }

    assertEquals("\"B-1\"", state(taskId).result)
  }

  private fun <T : Any> present(value: T?, message: String): T =
    value ?: throw AssertionError(message)

  private data class State(val state: String, val attempt: Int, val result: String?)

  private fun state(taskId: UUID): State =
    ScratchDatabase.connect().use { connection ->
      connection.prepareStatement(STATE).use { statement ->
        statement.setString(1, taskId.toString())
        statement.executeQuery().use { result ->
          assertTrue(result.next(), "the task exists")
          State(result.getString("state"), result.getInt("attempt"), result.getString("result"))
        }
      }
    }

  private fun execute(sql: String, parameter: String?) {
    ScratchDatabase.connect().use { connection ->
      connection.prepareStatement(sql).use { statement ->
        if (parameter != null) statement.setString(1, parameter)
        statement.execute()
      }
    }
  }

  /** Wakes a task that a durable timer suspended, as the core's durable context test does. */
  private fun wake(taskId: UUID) {
    execute(
      "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() - interval '1 millisecond'" +
        " WHERE task_id = ?::uuid",
      taskId.toString(),
    )
    execute("SELECT * FROM workhorse.tick_v1(100, 100)", null)
  }

  /** Runs at most 20 passes of [worker] until [taskId] reaches [expected]. */
  private fun drive(worker: Worker, taskId: UUID, expected: String): State {
    repeat(20) {
      val current = state(taskId)
      if (current.state == expected) return current
      execute("SELECT * FROM workhorse.tick_v1(100, 100)", null)
      worker.runOnce()
    }
    val last = state(taskId)
    assertEquals(expected, last.state, "the task did not reach $expected")
    return last
  }

  private fun waitForState(taskId: UUID, expected: String) {
    val deadline = System.nanoTime() + WAIT.toNanos()
    while (state(taskId).state != expected) {
      if (System.nanoTime() > deadline) throw AssertionError("timed out waiting until $expected")
      Thread.sleep(10)
    }
  }

  private companion object {
    val WAIT: Duration = Duration.ofSeconds(20)
    const val STATE =
      "SELECT COALESCE(o.state, r.state) AS state," +
        " COALESCE(o.current_attempt, r.current_attempt) AS attempt, o.result::text AS result" +
        " FROM workhorse.task t" +
        " LEFT JOIN workhorse.task_runtime r ON r.task_id = t.id" +
        " LEFT JOIN workhorse.task_outcome o ON o.task_id = t.id" +
        " WHERE t.id = ?::uuid"
  }
}

/** The element of a generic payload type. Jackson decodes it through its setter. */
class ShippedOrder {
  var id: String = ""
}
