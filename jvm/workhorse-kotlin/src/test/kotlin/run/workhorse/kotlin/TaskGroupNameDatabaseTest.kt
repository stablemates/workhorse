package run.workhorse.kotlin

import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.Timeout
import org.junit.jupiter.api.extension.ExtendWith
import run.workhorse.ConnectionSource
import run.workhorse.EnqueueOptions
import run.workhorse.Queue
import run.workhorse.TaskGroupCallbacks
import run.workhorse.TaskGroupState
import run.workhorse.testing.ScratchDataSource
import run.workhorse.testing.ScratchDatabase

/** The suspend create calls of a task group give its name to the Java core. */
@ExtendWith(ScratchDatabase::class)
@Timeout(value = 120, unit = TimeUnit.SECONDS)
class TaskGroupNameDatabaseTest {
  private val dataSource = ScratchDataSource(true)
  private val queue = Queue(ConnectionSource.of(dataSource))

  @Test
  fun theSuspendCreateCallsKeepTheName(): Unit = runBlocking {
    val options = EnqueueOptions.builder().queue("kotlin-named-${UUID.randomUUID()}").build()
    val open = queue.createTaskGroupSuspend(TaskGroupCallbacks.none(), name = " nightly import ")
    assertEquals("nightly import", open.name())
    assertEquals("nightly import", queue.getTaskGroupSuspend(open.id())?.name())

    val sealed =
      queue.taskGroupSuspend(TaskGroupCallbacks.none(), name = "block") {
        enqueue("member", null, options)
      }
    assertEquals(TaskGroupState.SEALED, sealed.group().state())
    assertEquals("block", sealed.group().name())

    assertNull(queue.createTaskGroupSuspend(TaskGroupCallbacks.none()).name())
    assertNull(queue.taskGroupSuspend(TaskGroupCallbacks.none(), null) {}.group().name())
  }
}
