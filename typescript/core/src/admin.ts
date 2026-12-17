import { SQL_STATEMENTS } from "./queue/sql-catalogue.generated.js";
import type {
  BulkRedriveOptions,
  BulkRedrivePage,
  ChildLineage,
  Budget,
  ConcurrencyPolicy,
  DeadLetterFilter,
  DeadLetterPage,
  DeadLetterQuery,
  DependencyLineage,
  TaskCheckpoint,
  TaskListPage,
  TaskListQuery,
  TaskProgress,
  TaskSnapshot,
  TaskTimelinePage,
  TaskTimelineQuery,
  TaskWait,
  Json,
  MaintenancePolicy,
  Queryable,
  QueueHealth,
  QueueOptions,
  RedriveLineage,
  RedriveResult,
  RetentionPolicy,
  RetentionPolicyDefinition,
  RetentionPolicyImpact,
  RetryPolicy,
  WorkerPauseResult,
  WorkerRegistryEntry,
} from "./types.js";
import {
  databaseErrorDetails,
  expectOneRow,
  fastTierRejection,
  WorkhorseError,
  translatableErrorCode,
} from "./errors.js";
import { MAX_TASK_QUERY_PAGE_SIZE, MAX_REDRIVE_BATCH_SIZE } from "./types.js";
import type { BudgetMetricSnapshot, QueueMetricSnapshot } from "./telemetry.js";
import { logInfo } from "./telemetry.js";
import { createQueueModuleContext } from "./queue/module-context.js";
import type { QueueHistorySettings, QueueTier } from "./queue/queue-administration.js";
import { createQueueModules, type QueueModules } from "./queue/modules.js";
import { validateQueueOptions } from "./queue/enqueue-contracts.js";
import type { ExternalWaitQuery } from "./queue/external-waits.js";
import type { HumanWaitPage } from "./queue/human-waits.js";
import type { SignalWaitPage } from "./queue/signals.js";
import type { StoredSchedule } from "./queue/cron-schedules.js";
import { nullableRowTimestamp, rowTimestamp } from "./queue/row-mapping.js";
import { CachedSchemaCompatibilityCheck, schemaCheckedQueryable } from "./schema.js";
import type {
  TaskGroup,
  TaskGroupDrift,
  TaskGroupEvent,
  TaskGroupMemberPage,
  TaskGroupMemberQuery,
  TaskGroupRepair,
} from "./queue/task-groups.js";
import {
  budget,
  concurrencyPolicy,
  type BudgetRow,
  type ConcurrencyPolicyRow,
} from "./queue/operator-reads.js";

export type RunTaskNowStatus =
  | "released"
  | "already_ready"
  | "not_scheduled"
  | "waiting"
  | "not_found";

export interface RunTaskNowResult {
  status: RunTaskNowStatus;
  taskId: string;
  state: string | null;
  runAt: Date | null;
}

/** Required attribution and replay identity for an administrative mutation. */
export interface AdminAudit {
  actor: string;
  reason: string;
  requestId: string;
}

export type TerminateTaskStatus =
  | "terminated"
  | "replayed"
  | "request_conflict"
  | "already_terminal"
  | "unsupported"
  | "not_found";

export type CheckpointForkRefusal =
  | "not_found"
  | "not_full_failed"
  | "already_forked"
  | "fast_queue"
  | "unsupported_schema"
  | "unsupported_history"
  | "unverified_checkpoint";

export type CheckpointForkPreview =
  | { status: "eligible"; inputFingerprint: string; confirmation: string }
  | { status: CheckpointForkRefusal };

export type CheckpointForkResult =
  | { status: "forked" | "replayed"; targetTaskId: string }
  | { status: CheckpointForkRefusal | "confirmation_mismatch" | "request_conflict" };

export interface CheckpointForkLineage {
  sourceTaskId: string;
  targetTaskId: string;
  checkpointName: string;
  inputFingerprint: string;
  sourceFenceToken: string;
  sourceWorkerId: string;
  actor: string;
  reason: string;
  requestedAt: Date;
  requestIdDigest: string;
}

/** The largest number of drifted dependents one drift read or repair examines. */
export const MAX_DEPENDENCY_DRIFT_LIMIT = 100_000;

/**
 * What a dependency repair does to one drifted blocked dependent.
 *
 * `recounted` stores the recount because a pending edge remains. `rejected` fails or cancels the
 * dependent after a rejecting resolution. `released` makes it ready or scheduled.
 */
export type DependencyRepairAction = "recounted" | "released" | "rejected";

/**
 * One blocked dependent whose counter or rejection flag disagrees with its dependency edges, or
 * whose edges are all resolved.
 */
export interface DependencyDrift {
  taskId: string;
  queueName: string;
  /** The counter the dependent's runtime row records. */
  pendingPrerequisites: number;
  /** The dependency edges that have not resolved. */
  pendingEdges: number;
  /** The rejection flag the dependent's runtime row records. */
  dependencyRejected: boolean;
  /** Whether any resolved edge rejected the dependent. */
  rejectedEdges: boolean;
  /** What a repair would do now. A repair recounts under lock, so it can act differently. */
  action: DependencyRepairAction;
}

/** One dependent a repair changed, and what it did. */
export interface DependencyRepair {
  taskId: string;
  /** The counter the dependent's runtime row recorded before the repair. */
  recordedPendingPrerequisites: number;
  pendingEdges: number;
  action: DependencyRepairAction;
}

function validateDependencyDriftLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DEPENDENCY_DRIFT_LIMIT) {
    throw new RangeError(`limit must be an integer from 1 to ${MAX_DEPENDENCY_DRIFT_LIMIT}`);
  }
}

export interface PurgeIdempotencyConflictDetails {
  queue: string;
  requestIdPreview: string;
  requestIdDigest: string;
  requestIdLength: number;
  conflictingFields: string[];
  storedRequestDigest: string;
  rejectedRequestDigest: string;
}

export class PurgeIdempotencyConflictError extends WorkhorseError {
  constructor(readonly details: PurgeIdempotencyConflictDetails) {
    super(
      `Queue purge conflict for ${details.queue} and request ${details.requestIdPreview} (${details.requestIdDigest}); fields: ${details.conflictingFields.join(", ")}`,
    );
    this.name = "PurgeIdempotencyConflictError";
  }
}

function validateAdminAudit(audit: AdminAudit): void {
  // PostgreSQL bounds the actor and reason with char_length, which counts code points.
  const actorCharacters = [...audit.actor].length;
  if (actorCharacters === 0 || actorCharacters > 200) {
    throw new RangeError("actor must contain between 1 and 200 characters");
  }
  const reasonCharacters = [...audit.reason].length;
  if (reasonCharacters === 0 || reasonCharacters > 2_000) {
    throw new RangeError("reason must contain between 1 and 2000 characters");
  }
  const requestBytes = new TextEncoder().encode(audit.requestId).byteLength;
  if (requestBytes === 0 || requestBytes > 512) {
    throw new RangeError("requestId must contain between 1 and 512 UTF-8 bytes");
  }
}

function purgeConflict(error: unknown): PurgeIdempotencyConflictError | null {
  if (translatableErrorCode(error) !== "P1006") return null;
  for (const detail of databaseErrorDetails(error)) {
    try {
      const parsed = JSON.parse(detail) as PurgeIdempotencyConflictDetails;
      if (
        typeof parsed.queue === "string" &&
        typeof parsed.requestIdPreview === "string" &&
        typeof parsed.requestIdDigest === "string" &&
        typeof parsed.requestIdLength === "number" &&
        Array.isArray(parsed.conflictingFields) &&
        parsed.conflictingFields.every((field) => typeof field === "string") &&
        typeof parsed.storedRequestDigest === "string" &&
        typeof parsed.rejectedRequestDigest === "string"
      ) {
        return new PurgeIdempotencyConflictError(parsed);
      }
    } catch {
      // PostgreSQL or an adapter supplied unrelated DETAIL text; try the next wrapper.
    }
  }
  return new PurgeIdempotencyConflictError({
    queue: "unknown",
    requestIdPreview: "unknown",
    requestIdDigest: "unknown",
    requestIdLength: 0,
    conflictingFields: [],
    storedRequestDigest: "unknown",
    rejectedRequestDigest: "unknown",
  });
}

/**
 * Public operator client over the versioned PostgreSQL protocol.
 *
 * Application code uses {@link import("./queue.js").Queue} to produce and control its own work.
 * Operational tooling uses Admin so privileged reads and fleet-wide controls have one contract
 * across the SDKs, CLI, and dashboard.
 */
const adminSharedState = new WeakMap<
  Admin,
  { compatibility: CachedSchemaCompatibilityCheck; options: QueueOptions }
>();
let pendingAdminCompatibility: CachedSchemaCompatibilityCheck | undefined;

/** Build an Admin for a transaction while sharing the parent Admin's cached schema check. */
export function adminForDatabase(admin: Admin, database: Queryable): Admin {
  const shared = adminSharedState.get(admin)!;
  pendingAdminCompatibility = shared.compatibility;
  try {
    return new Admin(database, admin.defaultQueue, shared.options);
  } finally {
    pendingAdminCompatibility = undefined;
  }
}

export class Admin {
  private readonly database: Queryable;
  private readonly modules: QueueModules;

  constructor(
    database: Queryable,
    readonly defaultQueue = "default",
    options: QueueOptions = {},
  ) {
    const compatibility = pendingAdminCompatibility ?? new CachedSchemaCompatibilityCheck();
    adminSharedState.set(this, { compatibility, options });
    // Each statement waits for the compatibility check, so every method checks after it validates
    // its arguments and before its first statement.
    this.database = schemaCheckedQueryable(database, compatibility, "admin");
    this.modules = createQueueModules(
      createQueueModuleContext(this.database, defaultQueue, validateQueueOptions(options)),
    );
  }

  listTasks(query: TaskListQuery = {}): Promise<TaskListPage> {
    return this.modules.operatorReads.listTasks(query);
  }

  getTask<TResult extends Json = Json>(id: string): Promise<TaskSnapshot<TResult> | null> {
    return this.modules.operatorReads.getTask<TResult>(id);
  }

  getTaskTimeline(taskId: string, query: TaskTimelineQuery = {}): Promise<TaskTimelinePage> {
    return this.modules.operatorReads.getTaskTimeline(taskId, query);
  }

  listDeadLetters(query: DeadLetterQuery = {}): Promise<DeadLetterPage> {
    return this.modules.operatorReads.listDeadLetters(query);
  }

  async previewCheckpointFork(
    sourceTaskId: string,
    checkpointName: string,
  ): Promise<CheckpointForkPreview> {
    const result = await this.database.query<{
      status: CheckpointForkPreview["status"];
      input_fingerprint: string | null;
      confirmation: string | null;
    }>(SQL_STATEMENTS.preview_checkpoint_fork_v1, [sourceTaskId, checkpointName]);
    const row = expectOneRow(result, "workhorse.preview_checkpoint_fork_v1");
    if (row.status !== "eligible") return { status: row.status };
    if (!row.input_fingerprint || !row.confirmation)
      throw new Error("Missing checkpoint fork evidence");
    return {
      status: row.status,
      inputFingerprint: row.input_fingerprint,
      confirmation: row.confirmation,
    };
  }

  async forkFromCheckpoint(
    sourceTaskId: string,
    checkpointName: string,
    confirmation: string,
    audit: AdminAudit,
  ): Promise<CheckpointForkResult> {
    validateAdminAudit(audit);
    if ("handlerVersion" in audit || arguments.length > 4) {
      throw new TypeError("A checkpoint fork cannot override the handler version");
    }
    const result = await this.database.query<{
      status: CheckpointForkResult["status"];
      target_task_id: string | null;
    }>(SQL_STATEMENTS.fork_checkpoint_v1, [
      sourceTaskId,
      checkpointName,
      confirmation,
      audit.actor,
      audit.reason,
      audit.requestId,
    ]);
    const row = expectOneRow(result, "workhorse.fork_checkpoint_v1");
    if (row.status !== "forked" && row.status !== "replayed") return { status: row.status };
    if (!row.target_task_id) throw new Error("Missing checkpoint fork target");
    return { status: row.status, targetTaskId: row.target_task_id };
  }

  async getCheckpointForkLineage(taskId: string): Promise<CheckpointForkLineage | null> {
    const result = await this.database.query<{
      source_task_id: string;
      target_task_id: string;
      checkpoint_name: string;
      input_fingerprint: string;
      source_fence_token: string;
      source_worker_id: string;
      requested_by: string;
      reason: string;
      requested_at: Date | string;
      fork_request_digest: string;
    }>(SQL_STATEMENTS.task_checkpoint_fork, [taskId]);
    const row = result.rows[0];
    if (!row) return null;
    return {
      sourceTaskId: row.source_task_id,
      targetTaskId: row.target_task_id,
      checkpointName: row.checkpoint_name,
      inputFingerprint: row.input_fingerprint,
      sourceFenceToken: row.source_fence_token,
      sourceWorkerId: row.source_worker_id,
      actor: row.requested_by,
      reason: row.reason,
      requestedAt: rowTimestamp(row.requested_at, "requested_at"),
      requestIdDigest: row.fork_request_digest,
    };
  }

  redrive(sourceTaskId: string, audit: AdminAudit): Promise<RedriveResult> {
    validateAdminAudit(audit);
    return this.modules.operatorReads.redrive(sourceTaskId, {
      requestedBy: audit.actor,
      reason: audit.reason,
      requestId: audit.requestId,
    });
  }

  redriveMany(
    filter: DeadLetterFilter,
    audit: AdminAudit,
    options: BulkRedriveOptions = {},
  ): Promise<BulkRedrivePage> {
    validateAdminAudit(audit);
    return this.modules.operatorReads.redriveMany(
      filter,
      { requestedBy: audit.actor, reason: audit.reason, requestId: audit.requestId },
      options,
    );
  }

  getRedriveLineage(taskId: string, limit = MAX_REDRIVE_BATCH_SIZE): Promise<RedriveLineage> {
    return this.modules.operatorReads.getRedriveLineage(taskId, limit);
  }

  getDependencyLineage(
    taskId: string,
    limit = MAX_TASK_QUERY_PAGE_SIZE,
  ): Promise<DependencyLineage> {
    return this.modules.operatorReads.getDependencyLineage(taskId, limit);
  }

  getChildLineage(taskId: string, limit = MAX_TASK_QUERY_PAGE_SIZE): Promise<ChildLineage> {
    return this.modules.operatorReads.getChildLineage(taskId, limit);
  }

  getCheckpoint<TValue extends Json = Json>(
    taskId: string,
    name: string,
  ): Promise<TaskCheckpoint<TValue> | null> {
    return this.modules.checkpointsProgressWaits.getCheckpoint<TValue>(taskId, name);
  }

  listCheckpoints<TValue extends Json = Json>(taskId: string): Promise<TaskCheckpoint<TValue>[]> {
    return this.modules.checkpointsProgressWaits.listCheckpoints<TValue>(taskId);
  }

  getProgress<TValue extends Json = Json>(taskId: string): Promise<TaskProgress<TValue> | null> {
    return this.modules.checkpointsProgressWaits.getProgress<TValue>(taskId);
  }

  getWait(taskId: string, name: string): Promise<TaskWait | null> {
    return this.modules.checkpointsProgressWaits.getWait(taskId, name);
  }

  listWaits(taskId: string): Promise<TaskWait[]> {
    return this.modules.checkpointsProgressWaits.listWaits(taskId);
  }

  listSignalWaits(options: ExternalWaitQuery = {}): Promise<SignalWaitPage> {
    return this.modules.signals.listSignalWaits(options);
  }

  listHumanWaits<TContext extends Json = Json>(
    options: ExternalWaitQuery = {},
  ): Promise<HumanWaitPage<TContext>> {
    return this.modules.humanWaits.listHumanWaits<TContext>(options);
  }

  listWorkers(): Promise<WorkerRegistryEntry[]> {
    return this.modules.workerRegistry.listWorkers();
  }

  setWorkerPaused(
    workerId: string,
    paused: boolean,
    audit: AdminAudit,
  ): Promise<WorkerPauseResult | null> {
    validateAdminAudit(audit);
    return this.modules.workerRegistry.setWorkerPaused(workerId, paused, {
      requestedBy: audit.actor,
      reason: audit.reason,
      requestId: audit.requestId,
    });
  }

  /** Cancel a full-tier task and fence late writes. This does not stop the handler process. */
  async terminateTask(taskId: string, audit: AdminAudit): Promise<TerminateTaskStatus> {
    validateAdminAudit(audit);
    const result = await this.database.query<{ status: TerminateTaskStatus }>(
      SQL_STATEMENTS.terminate_task_v1,
      [taskId, audit.actor, audit.reason, audit.requestId],
    );
    return expectOneRow(result, "workhorse.terminate_task_v1").status;
  }

  async runTaskNow(taskId: string, audit: AdminAudit): Promise<RunTaskNowResult> {
    validateAdminAudit(audit);
    const result = await this.database.query<{
      status: RunTaskNowStatus;
      state: string | null;
      run_at: Date | string | null;
    }>(SQL_STATEMENTS["run_task_now_v1"], [taskId, audit.actor, audit.reason, audit.requestId]);
    const row = expectOneRow(result, "workhorse.run_task_now_v1");
    logInfo("workhorse.task.run_now_requested", "Immediate task run requested", {
      "workhorse.task.id": taskId,
      "workhorse.task.state": row.state ?? "not_found",
      "workhorse.operation.status": row.status,
    });
    return {
      status: row.status,
      taskId,
      state: row.state,
      runAt: nullableRowTimestamp(row.run_at, "run_at"),
    };
  }

  async pauseQueue(queueName: string, audit: AdminAudit): Promise<void> {
    validateAdminAudit(audit);
    return this.modules.queueAdministration.pauseQueue(queueName, audit);
  }

  async resumeQueue(queueName: string, audit: AdminAudit): Promise<void> {
    validateAdminAudit(audit);
    return this.modules.queueAdministration.resumeQueue(queueName, audit);
  }

  /**
   * Move a queue between the full and fast tiers. Workhorse refuses the change while the queue
   * holds a live task, so a task never changes tier.
   */
  async setQueueTier(queueName: string, tier: QueueTier, audit: AdminAudit): Promise<QueueTier> {
    validateAdminAudit(audit);
    if (tier !== "fast" && tier !== "full") throw new RangeError("tier must be fast or full");
    try {
      return await this.modules.queueAdministration.setQueueTier(queueName, tier, audit);
    } catch (error) {
      throw fastTierRejection(error) ?? error;
    }
  }

  /**
   * Choose the history a fast-tier queue writes. An omitted setting keeps its current value, and
   * the result reports both settings after the change.
   */
  async setQueueHistory(
    queueName: string,
    settings: Partial<QueueHistorySettings>,
  ): Promise<QueueHistorySettings> {
    return this.modules.queueAdministration.setQueueHistory(queueName, settings);
  }

  /**
   * Set the default retry policy of a queue, or clear it with `null`. An enqueue copies the default
   * into each task of the queue that has no retry policy of its own. It copies the default that it
   * sees when it reads the queue settings, so an enqueue in progress during a change can keep the
   * earlier default. The result is the stored normalized policy. The audit's request ID is not
   * recorded. An empty queue name is rejected before the statement.
   */
  async setQueueRetryPolicy(
    queueName: string,
    policy: RetryPolicy | null,
    audit: AdminAudit,
  ): Promise<RetryPolicy | null> {
    if (queueName.length === 0) throw new RangeError("queue must be a non-empty string");
    validateAdminAudit(audit);
    return this.modules.queueAdministration.setQueueRetryPolicy(queueName, policy, audit);
  }

  /**
   * The default retry policy of a queue, or `null` when the queue has none. An empty queue name is
   * rejected before the statement.
   */
  async getQueueRetryPolicy(queueName: string): Promise<RetryPolicy | null> {
    if (queueName.length === 0) throw new RangeError("queue must be a non-empty string");
    return this.modules.queueAdministration.queueRetryPolicy(queueName);
  }

  /**
   * Deletes the blocked, ready, and scheduled tasks of the queue, and returns how many tasks it
   * deleted or canceled. If a task outside the purge waits for a purged task, the purge cancels
   * that task instead of a delete. The rule also applies to a wait through other purged tasks. The
   * count includes the canceled tasks.
   *
   * Do not call it in a transaction that holds task row locks, for example after a cancel or an
   * enqueue. Two purges run one after the other, so such a transaction can deadlock with another
   * purge.
   */
  async purgeQueue(queueName: string, audit: AdminAudit): Promise<number> {
    validateAdminAudit(audit);
    try {
      const result = await this.database.query<{ deleted_count: number }>(
        SQL_STATEMENTS["purge_queue"],
        [queueName, audit.actor, audit.reason, audit.requestId],
      );
      const count = expectOneRow(result, "workhorse.purge_queue_v1").deleted_count;
      logInfo("workhorse.queue.purged", "Queue purged", {
        "workhorse.queue.name": queueName,
        "workhorse.task.count": count,
      });
      return count;
    } catch (error) {
      const conflict = purgeConflict(error);
      if (conflict) throw conflict;
      throw error;
    }
  }

  /**
   * List blocked dependents whose dependency counters disagree with their edges, in task ID order.
   * It writes nothing, so it is the dry run of {@link repairDependencyDrift}.
   */
  async listDependencyDrift(limit = 1_000): Promise<DependencyDrift[]> {
    validateDependencyDriftLimit(limit);
    const result = await this.database.query<{
      task_id: string;
      queue_name: string;
      pending_prerequisites: number;
      pending_edges: number;
      dependency_rejected: boolean;
      rejected_edges: boolean;
      action: DependencyRepairAction;
    }>(SQL_STATEMENTS["list_dependency_drift"], [limit]);
    return result.rows.map((row) => ({
      taskId: row.task_id,
      queueName: row.queue_name,
      pendingPrerequisites: row.pending_prerequisites,
      pendingEdges: row.pending_edges,
      dependencyRejected: row.dependency_rejected,
      rejectedEdges: row.rejected_edges,
      action: row.action,
    }));
  }

  /**
   * Recount the drifted blocked dependents {@link listDependencyDrift} reports, and settle each
   * one with no pending edge. Each repaired dependent's `dependency_counter_repaired` event records
   * the audit. The request ID correlates the repair and is not an idempotency key: a rerun finds
   * only dependents that drifted again.
   */
  async repairDependencyDrift(audit: AdminAudit, limit = 1_000): Promise<DependencyRepair[]> {
    validateAdminAudit(audit);
    validateDependencyDriftLimit(limit);
    const result = await this.database.query<{
      task_id: string;
      recorded_pending_prerequisites: number;
      pending_edges: number;
      action: DependencyRepairAction;
    }>(SQL_STATEMENTS["repair_dependency_drift"], [
      limit,
      audit.actor,
      audit.reason,
      audit.requestId,
    ]);
    return result.rows.map((row) => ({
      taskId: row.task_id,
      recordedPendingPrerequisites: row.recorded_pending_prerequisites,
      pendingEdges: row.pending_edges,
      action: row.action,
    }));
  }

  getTaskGroup(groupId: string): Promise<TaskGroup | null> {
    return this.modules.taskGroups.get(groupId);
  }

  listTaskGroupMembers(
    groupId: string,
    query: TaskGroupMemberQuery = {},
  ): Promise<TaskGroupMemberPage> {
    return this.modules.taskGroups.listMembers(groupId, query);
  }

  /** Read a group's history in time order: create, seal, cancel, finish, callbacks, repairs. */
  listTaskGroupEvents(groupId: string, limit = 1_000): Promise<TaskGroupEvent[]> {
    return this.modules.taskGroups.listEvents(groupId, limit);
  }

  /**
   * Seal an open group, so no task can join it after this call, not even from a running member
   * task. Then cancel every member task that is not terminal. The canceled members count as not
   * succeeded, so the group finishes as usual and `onFinish` and `onFailure` run. A finished group
   * stays unchanged. Returns null for an unknown group.
   */
  async cancelTaskGroup(groupId: string, audit: AdminAudit): Promise<TaskGroup | null> {
    validateAdminAudit(audit);
    return this.modules.taskGroups.cancel(groupId, audit);
  }

  /**
   * List groups that are not finished and whose counters disagree with their member outcomes, and
   * sealed groups whose members are all finished. It writes nothing, so it is the dry run of
   * {@link repairTaskGroupDrift}.
   */
  listTaskGroupDrift(limit = 1_000): Promise<TaskGroupDrift[]> {
    return this.modules.taskGroups.listDrift(limit);
  }

  /**
   * Recount each group {@link listTaskGroupDrift} reports from its member outcomes, and finish a
   * sealed group with no pending member. Each repaired group's `counter_repaired` event records
   * the audit.
   */
  async repairTaskGroupDrift(audit: AdminAudit, limit = 1_000): Promise<TaskGroupRepair[]> {
    validateAdminAudit(audit);
    return this.modules.taskGroups.repairDrift(audit, limit);
  }

  queueMetricSnapshot(): Promise<QueueMetricSnapshot[]> {
    return this.modules.operatorReads.queueMetricSnapshot();
  }

  budgetMetricSnapshot(): Promise<BudgetMetricSnapshot[]> {
    return this.modules.operatorReads.budgetMetricSnapshot();
  }

  health(): Promise<QueueHealth> {
    return this.modules.operatorReads.health();
  }

  async listConcurrencyPolicies(queueNames: readonly string[] = []): Promise<ConcurrencyPolicy[]> {
    const result = await this.database.query<ConcurrencyPolicyRow>(
      SQL_STATEMENTS["concurrency_policy"],
      [queueNames],
    );
    return result.rows.map(concurrencyPolicy);
  }

  /** @deprecated Use `listConcurrencyPolicies`. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
  concurrencyPolicies(queueNames: readonly string[] = []): Promise<ConcurrencyPolicy[]> {
    return this.listConcurrencyPolicies(queueNames);
  }

  async listBudgets(budgetNames: readonly string[] = []): Promise<Budget[]> {
    const result = await this.database.query<BudgetRow>(SQL_STATEMENTS["list_budgets"], [
      budgetNames,
    ]);
    return result.rows.map(budget);
  }

  getRetentionPolicy(): Promise<RetentionPolicy> {
    return this.modules.retentionMaintenance.getRetentionPolicy();
  }

  async previewRetentionPolicy(
    definition: Partial<RetentionPolicyDefinition>,
  ): Promise<RetentionPolicyImpact> {
    const input = this.modules.retentionMaintenance.encodeRetentionPreview(definition);
    return this.modules.retentionMaintenance.previewRetentionPolicy(input);
  }

  getMaintenancePolicy(): Promise<MaintenancePolicy> {
    return this.modules.retentionMaintenance.getMaintenancePolicy();
  }

  schedules(namespaces: readonly string[]): Promise<StoredSchedule[]> {
    return this.modules.cronSchedules.schedules(namespaces);
  }
}
