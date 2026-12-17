// The suspend wrappers of `Admin`. Each public Java method family has one wrapper, with a
// `connection` argument as in `QueueSuspend.kt`. Each wrapper runs in `client`, as the wrappers of
// `QueueSuspend.kt` do. A call with a `connection` runs on the calling thread with no interrupt. A
// call with no `connection` joins the calling thread's Spring transaction, and outside a scope it
// runs on a virtual thread in `runInterruptible`.
@file:JvmName("AdminSuspend")

package run.workhorse.kotlin

import java.sql.Connection
import java.util.UUID
import run.workhorse.Admin
import run.workhorse.AdminAudit
import run.workhorse.BulkRedrivePage
import run.workhorse.DeadLetterPage
import run.workhorse.DeadLetterQuery
import run.workhorse.HumanWaitPage
import run.workhorse.HumanWaitQuery
import run.workhorse.QueueHistory
import run.workhorse.QueueTier
import run.workhorse.RedriveFilter
import run.workhorse.RedriveResult
import run.workhorse.SignalWaitPage
import run.workhorse.SignalWaitQuery
import run.workhorse.TaskCheckpoint
import run.workhorse.TaskDetail
import run.workhorse.TaskGroup
import run.workhorse.TaskGroupDrift
import run.workhorse.TaskGroupEvent
import run.workhorse.TaskGroupMemberPage
import run.workhorse.TaskGroupRepair
import run.workhorse.TaskPage
import run.workhorse.TaskProgress
import run.workhorse.TaskQuery
import run.workhorse.TaskWait
import run.workhorse.TerminationStatus
import run.workhorse.TimelinePage
import run.workhorse.TimelineQuery
import run.workhorse.WorkerInfo
import run.workhorse.WorkerPauseResult

/** Checks that the database schema is compatible with this SDK. */
public suspend fun Admin.assertCompatibleSuspend(connection: Connection? = null): Unit =
  client(connection) {
    if (connection == null) assertCompatible() else assertCompatible(connection)
  }

/** Cancels a full-tier task and fences later writes. Does not stop the process. */
public suspend fun Admin.terminateTaskSuspend(
  taskId: UUID,
  audit: AdminAudit,
  connection: Connection? = null,
): TerminationStatus =
  client(connection) {
    if (connection == null) terminateTask(taskId, audit)
    else terminateTask(connection, taskId, audit)
  }

/** One page of the tasks that [query] selects. */
public suspend fun Admin.listTasksSuspend(
  query: TaskQuery = TaskQuery.defaults(),
  connection: Connection? = null,
): TaskPage =
  client(connection) {
    if (connection == null) listTasks(query) else listTasks(connection, query)
  }

/** The task [taskId], or `null` when it does not exist. */
public suspend fun Admin.getTaskSuspend(taskId: UUID, connection: Connection? = null): TaskDetail? =
  client(connection) {
    (if (connection == null) getTask(taskId) else getTask(connection, taskId)).orElse(null)
  }

/** One page of the timeline of the task [taskId]. */
public suspend fun Admin.getTaskTimelineSuspend(
  taskId: UUID,
  query: TimelineQuery = TimelineQuery.defaults(),
  connection: Connection? = null,
): TimelinePage =
  client(connection) {
    if (connection == null) getTaskTimeline(taskId, query)
    else getTaskTimeline(connection, taskId, query)
  }

/** One page of the dead letters that [query] selects. */
public suspend fun Admin.listDeadLettersSuspend(
  query: DeadLetterQuery = DeadLetterQuery.defaults(),
  connection: Connection? = null,
): DeadLetterPage =
  client(connection) {
    if (connection == null) listDeadLetters(query) else listDeadLetters(connection, query)
  }

/** Redrives the dead letter [sourceTaskId] as a new task. */
public suspend fun Admin.redriveSuspend(
  sourceTaskId: UUID,
  audit: AdminAudit,
  connection: Connection? = null,
): RedriveResult =
  client(connection) {
    if (connection == null) redrive(sourceTaskId, audit)
    else redrive(connection, sourceTaskId, audit)
  }

/** Redrives one batch of the dead letters that [filter] selects. */
public suspend fun Admin.redriveManySuspend(
  filter: RedriveFilter,
  audit: AdminAudit,
  connection: Connection? = null,
): BulkRedrivePage =
  client(connection) {
    if (connection == null) redriveMany(filter, audit) else redriveMany(connection, filter, audit)
  }

/** The checkpoint [name] of the task [taskId], or `null` when it does not exist. */
public suspend fun Admin.getCheckpointSuspend(
  taskId: UUID,
  name: String,
  connection: Connection? = null,
): TaskCheckpoint? =
  client(connection) {
    (if (connection == null) getCheckpoint(taskId, name)
      else getCheckpoint(connection, taskId, name))
      .orElse(null)
  }

/** The checkpoints of the task [taskId]. */
public suspend fun Admin.listCheckpointsSuspend(
  taskId: UUID,
  connection: Connection? = null,
): List<TaskCheckpoint> =
  client(connection) {
    if (connection == null) listCheckpoints(taskId) else listCheckpoints(connection, taskId)
  }

/** The progress of the task [taskId], or `null` when it reported none. */
public suspend fun Admin.getProgressSuspend(
  taskId: UUID,
  connection: Connection? = null,
): TaskProgress? =
  client(connection) {
    (if (connection == null) getProgress(taskId) else getProgress(connection, taskId)).orElse(null)
  }

/** The wait [name] of the task [taskId], or `null` when it does not exist. */
public suspend fun Admin.getWaitSuspend(
  taskId: UUID,
  name: String,
  connection: Connection? = null,
): TaskWait? =
  client(connection) {
    (if (connection == null) getWait(taskId, name) else getWait(connection, taskId, name)).orElse(
      null,
    )
  }

/** The waits of the task [taskId]. */
public suspend fun Admin.listWaitsSuspend(
  taskId: UUID,
  connection: Connection? = null,
): List<TaskWait> =
  client(connection) {
    if (connection == null) listWaits(taskId) else listWaits(connection, taskId)
  }

/** One page of the signal waits that [query] selects. */
public suspend fun Admin.listSignalWaitsSuspend(
  query: SignalWaitQuery = SignalWaitQuery.defaults(),
  connection: Connection? = null,
): SignalWaitPage =
  client(connection) {
    if (connection == null) listSignalWaits(query) else listSignalWaits(connection, query)
  }

/** One page of the human waits that [query] selects. */
public suspend fun Admin.listHumanWaitsSuspend(
  query: HumanWaitQuery = HumanWaitQuery.defaults(),
  connection: Connection? = null,
): HumanWaitPage =
  client(connection) {
    if (connection == null) listHumanWaits(query) else listHumanWaits(connection, query)
  }

/** The workers in the registry. */
public suspend fun Admin.listWorkersSuspend(connection: Connection? = null): List<WorkerInfo> =
  client(connection) {
    if (connection == null) listWorkers() else listWorkers(connection)
  }

/** Pauses or resumes the worker [workerId], or returns `null` when it is not in the registry. */
public suspend fun Admin.setWorkerPausedSuspend(
  workerId: String,
  paused: Boolean,
  audit: AdminAudit,
  connection: Connection? = null,
): WorkerPauseResult? =
  client(connection) {
    (if (connection == null) setWorkerPaused(workerId, paused, audit)
      else setWorkerPaused(connection, workerId, paused, audit))
      .orElse(null)
  }

/** Pauses the queue [queue]. */
public suspend fun Admin.pauseQueueSuspend(
  queue: String,
  audit: AdminAudit,
  connection: Connection? = null,
): Unit =
  client(connection) {
    if (connection == null) pauseQueue(queue, audit) else pauseQueue(connection, queue, audit)
  }

/** Resumes the queue [queue]. */
public suspend fun Admin.resumeQueueSuspend(
  queue: String,
  audit: AdminAudit,
  connection: Connection? = null,
): Unit =
  client(connection) {
    if (connection == null) resumeQueue(queue, audit) else resumeQueue(connection, queue, audit)
  }

/** Purges the queue [queue], and returns how many tasks the purge deleted or canceled. */
public suspend fun Admin.purgeQueueSuspend(
  queue: String,
  audit: AdminAudit,
  connection: Connection? = null,
): Long =
  client(connection) {
    if (connection == null) purgeQueue(queue, audit) else purgeQueue(connection, queue, audit)
  }

/**
 * Moves the queue [queue] to [tier], and returns the tier after the change. Throws
 * [run.workhorse.FastTierUnsupportedException] if the tier differs and the queue holds a live task.
 */
public suspend fun Admin.setQueueTierSuspend(
  queue: String,
  tier: QueueTier,
  audit: AdminAudit,
  connection: Connection? = null,
): QueueTier =
  client(connection) {
    if (connection == null) {
      setQueueTier(queue, tier, audit)
    } else {
      setQueueTier(connection, queue, tier, audit)
    }
  }

/**
 * Chooses the history the queue [queue] records. A `null` setting keeps its current value, and the
 * result reports both settings after the change.
 */
public suspend fun Admin.setQueueHistorySuspend(
  queue: String,
  recordAttempts: Boolean? = null,
  recordClaims: Boolean? = null,
  connection: Connection? = null,
): QueueHistory =
  client(connection) {
    if (connection == null) {
      setQueueHistory(queue, recordAttempts, recordClaims)
    } else {
      setQueueHistory(connection, queue, recordAttempts, recordClaims)
    }
  }

/**
 * Sets the default retry policy of the queue [queue], or clears it with `null`, and returns the
 * stored normalized policy. An enqueue copies the default into each task of the queue that has no
 * retry policy of its own. It copies the default that it sees when it reads the queue settings, so
 * an enqueue in progress during a change can keep the earlier default. PostgreSQL checks the
 * policy. The audit's request ID is not recorded.
 */
public suspend fun Admin.setQueueRetryPolicySuspend(
  queue: String,
  policy: Map<String, *>?,
  audit: AdminAudit,
  connection: Connection? = null,
): Map<String, Any?>? =
  client(connection) {
    (if (connection == null) {
        setQueueRetryPolicy(queue, policy, audit)
      } else {
        setQueueRetryPolicy(connection, queue, policy, audit)
      })
      .orElse(null)
  }

/** The default retry policy of the queue [queue], or `null` when the queue has none. */
public suspend fun Admin.getQueueRetryPolicySuspend(
  queue: String,
  connection: Connection? = null,
): Map<String, Any?>? =
  client(connection) {
    (if (connection == null) getQueueRetryPolicy(queue) else getQueueRetryPolicy(connection, queue))
      .orElse(null)
  }

/** The task group [groupId], or `null` when it does not exist. */
public suspend fun Admin.getTaskGroupSuspend(
  groupId: UUID,
  connection: Connection? = null,
): TaskGroup? =
  client(connection) {
    (if (connection == null) getTaskGroup(groupId) else getTaskGroup(connection, groupId)).orElse(
      null,
    )
  }

/** One page of the members of the task group [groupId], after the member sequence [after]. */
public suspend fun Admin.listTaskGroupMembersSuspend(
  groupId: UUID,
  after: Long = 0,
  limit: Int = 100,
  connection: Connection? = null,
): TaskGroupMemberPage =
  client(connection) {
    if (connection == null) listTaskGroupMembers(groupId, after, limit)
    else listTaskGroupMembers(connection, groupId, after, limit)
  }

/** At most [limit] events of the task group [groupId]. */
public suspend fun Admin.listTaskGroupEventsSuspend(
  groupId: UUID,
  limit: Int = 1000,
  connection: Connection? = null,
): List<TaskGroupEvent> =
  client(connection) {
    if (connection == null) listTaskGroupEvents(groupId, limit)
    else listTaskGroupEvents(connection, groupId, limit)
  }

/** Cancels the task group [groupId], or returns `null` when it does not exist. */
public suspend fun Admin.cancelTaskGroupSuspend(
  groupId: UUID,
  audit: AdminAudit,
  connection: Connection? = null,
): TaskGroup? =
  client(connection) {
    (if (connection == null) cancelTaskGroup(groupId, audit)
      else cancelTaskGroup(connection, groupId, audit))
      .orElse(null)
  }

/** At most [limit] task groups whose counters drifted from their members. */
public suspend fun Admin.listTaskGroupDriftSuspend(
  limit: Int = 1000,
  connection: Connection? = null,
): List<TaskGroupDrift> =
  client(connection) {
    if (connection == null) listTaskGroupDrift(limit) else listTaskGroupDrift(connection, limit)
  }

/** Repairs at most [limit] task groups whose counters drifted from their members. */
public suspend fun Admin.repairTaskGroupDriftSuspend(
  audit: AdminAudit,
  limit: Int = 1000,
  connection: Connection? = null,
): List<TaskGroupRepair> =
  client(connection) {
    if (connection == null) repairTaskGroupDrift(audit, limit)
    else repairTaskGroupDrift(connection, audit, limit)
  }
