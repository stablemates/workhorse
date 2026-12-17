import { Client, Pool } from "pg";
import { SQL_STATEMENTS } from "./queue/sql-catalogue.generated.js";
import type {
  ChildTaskOptions,
  ColdExportPolicyDefinition,
  ColdExportStatus,
  ChildOutcomes,
  ChildTaskRequest,
  NamedChildTaskOptions,
  NamedChildTaskRequest,
  CancellationRequest,
  CancelResult,
  BatchExecutionRecord,
  ClaimedTask,
  CheckpointPermitResult,
  ClaimOptions,
  CompletionClaim,
  CompletionClaimResult,
  CreateChildResult,
  CreateChildrenResult,
  Budget,
  BudgetDefinition,
  BudgetStatus,
  ConcurrencyPolicy,
  ConcurrencyPolicyDefinition,
  RateLimitPolicy,
  RateLimitPolicyDefinition,
  RateLimitStatus,
  EnqueueOptions,
  EnqueueRequest,
  EnqueueResult,
  ExpireOwnedStatus,
  ReleaseOwnedStatus,
  SaveCheckpointOptions,
  TaskCheckpoint,
  TaskProgress,
  TaskWait,
  HeartbeatBatchStatus,
  HeartbeatStatus,
  Json,
  MaintenancePolicy,
  MaintenancePolicyDefinition,
  MaintenancePolicySetting,
  PolicyChangeOptions,
  Queryable,
  QueueOptions,
  QueueHealth,
  RetentionPolicy,
  RetentionPolicyDefinition,
  RetentionPolicyImpact,
  RetentionPolicySetting,
  WorkerRegistration,
} from "./types.js";
import type { BudgetMetricSnapshot, QueueMetricSnapshot } from "./telemetry.js";
import {
  listenerPoolMaxSize,
  subscribeToTaskNotifications,
  supportsTaskNotifications,
  type TaskNotificationSubscription,
} from "./notifications.js";
import { createQueueModuleContext } from "./queue/module-context.js";
import {
  createQueueModules,
  createQueueModuleState,
  type QueueModules,
  type QueueModuleState,
} from "./queue/modules.js";
import {
  RedriveIdempotencyConflictError,
  budget,
  concurrencyPolicy,
  rateLimitPolicy,
  type BudgetRow,
  type ConcurrencyPolicyRow,
  type RateLimitPolicyRow,
} from "./queue/operator-reads.js";
import {
  CheckpointConflictError,
  CheckpointInputConflictError,
  CheckpointLeaseLostError,
  CheckpointValueSizeLimitError,
  ContinuationLeaseLostError,
  ContinuationLimitExceededError,
  CooldownLeaseLostError,
  ProgressLeaseLostError,
  ProgressRateLimitError,
  WaitConflictError,
  WaitLeaseLostError,
  WaitLimitExceededError,
  type ScheduleWaitRequest,
  type ScheduleWaitResult,
} from "./queue/checkpoints-progress-waits.js";
import {
  DependencyCycleError,
  DependencyLimitExceededError,
  type DependencyCycleDetails,
  type DependencyLimit,
  EnqueueIdempotencyConflictError,
  TaskContractUnavailableError,
  TaskContractValidationError,
  TaskValueSizeLimitError,
  encodeEnqueueRequests,
  encodePayload,
  encodeResult,
  validateEnqueueBatch,
  validateEnqueueOptions,
  validateQueueOptions,
  checkedOptions,
  checkQueueName,
  validateHandlerVersion,
} from "./queue/enqueue-contracts.js";
import { copyOfEncoded, encodeStoredJson } from "./queue/stored-json.js";
import type {
  ScheduleCatchupPolicy,
  ScheduleDefinition,
  ScheduledTask,
  StoredSchedule,
} from "./queue/cron-schedules.js";
import type { MaintenancePhaseResult } from "./queue/retention-maintenance.js";
import {
  ChildConflictError,
  ChildLeaseLostError,
  ChildLimitExceededError,
  ChildResultLimitExceededError,
  validateChildJoin,
} from "./queue/child-tasks.js";
import {
  SignalIdempotencyConflictError,
  SignalReceiveConflictError,
  type InboxSignalStatus,
  SignalWaitConflictError,
  SignalWaitLeaseLostError,
  SignalWaitLimitExceededError,
  type SendSignalRequest,
  type SignalDeliveryResult,
  type SignalDeliveryStatus,
  type SignalWait,
  type SignalWaitPage,
  type WaitForSignalResult,
  type WaitForSignalStatus,
} from "./queue/signals.js";
import {
  HumanWaitAlreadyWaitingError,
  HumanWaitConflictError,
  HumanWaitIdempotencyConflictError,
  HumanWaitLeaseLostError,
  HumanWaitLimitExceededError,
  type CompleteHumanWaitRequest,
  type HumanWaitCompletionResult,
  type HumanWaitCompletionStatus,
  type HumanWait,
  type HumanWaitPage,
  type WaitForHumanResult,
  type WaitForHumanStatus,
} from "./queue/human-waits.js";
import type {
  ExternalWaitDeliveryRequest,
  ExternalWaitCursor,
  ExternalWaitQuery,
  ExternalWaitOptions,
} from "./queue/external-waits.js";
import { validateExternalWaitName } from "./queue/external-waits.js";
import {
  workerCheckpointsRead,
  workerCompletionPrepare,
  workerCompletionPrepareFor,
  workerHeartbeatReservation,
  workerHeartbeatReservationProblem,
  workerStatementPoolCapacity,
  workerListenerPoolMaxSize,
  workerProgressRead,
  workerCooldown,
  workerCheckpointPermit,
  workerQueueTierRead,
  workerSchemaCheck,
  workerWaitsRead,
  workerOperation,
  type WorkerCompletionWrites,
  type WorkerHeartbeatChannel,
  type WorkerOperationName,
} from "./worker-internal.js";
import type { WorkerLogSink } from "./stdout-log.js";
import {
  describePool,
  heartbeatReservationProblem,
  holdHeartbeatConnection,
} from "./heartbeat-connection.js";
import { statementPoolCapacity } from "./connection-pool.js";
import { expectOneRow, FastTierUnsupportedError, SchemaCompatibilityError } from "./errors.js";
import {
  validateCheckpointRetry,
  type AcknowledgeTaskUpdateStatus,
  type CheckpointRetryResult,
  type CompensationRegistration,
  type CompensationRequest,
  type PublishedTaskState,
  type PublishTaskStateStatus,
  type ReceiveTaskUpdateResult,
  type RequestTaskUpdateStatus,
  type TaskUpdateDecision,
  type TaskUpdateReceipt,
} from "./queue/durable-operations.js";
import { monotonicNow } from "./timers.js";
import { queryFencedWrite } from "./queue/fenced-write.js";
import {
  heartbeatLeaseBatches,
  reportHeartbeatStatuses,
  type FailureStatus,
} from "./queue/claim-lease-fence.js";
import type {
  TaskGroup,
  TaskGroupBlockResult,
  TaskGroupBuilder,
  TaskGroupOptions,
  TaskGroupLink,
  TaskGroupMemberPage,
  TaskGroupMemberQuery,
} from "./queue/task-groups.js";

export type { MaintenancePhase, MaintenancePhaseResult } from "./queue/retention-maintenance.js";

export {
  CheckpointConflictError,
  CheckpointInputConflictError,
  CheckpointLeaseLostError,
  CheckpointValueSizeLimitError,
  ChildConflictError,
  ChildLeaseLostError,
  ChildLimitExceededError,
  ChildResultLimitExceededError,
  ContinuationLeaseLostError,
  ContinuationLimitExceededError,
  CooldownLeaseLostError,
  DependencyCycleError,
  DependencyLimitExceededError,
  EnqueueIdempotencyConflictError,
  TaskContractUnavailableError,
  TaskContractValidationError,
  TaskValueSizeLimitError,
  ProgressLeaseLostError,
  ProgressRateLimitError,
  RedriveIdempotencyConflictError,
  WaitConflictError,
  WaitLeaseLostError,
  WaitLimitExceededError,
  SignalIdempotencyConflictError,
  SignalReceiveConflictError,
  SignalWaitConflictError,
  SignalWaitLeaseLostError,
  SignalWaitLimitExceededError,
  HumanWaitAlreadyWaitingError,
  HumanWaitConflictError,
  HumanWaitIdempotencyConflictError,
  HumanWaitLeaseLostError,
  HumanWaitLimitExceededError,
};
export type {
  DependencyCycleDetails,
  DependencyLimit,
  ScheduleWaitRequest,
  ScheduleWaitResult,
  SendSignalRequest,
  InboxSignalStatus,
  SignalDeliveryResult,
  SignalDeliveryStatus,
  SignalWait,
  SignalWaitPage,
  WaitForSignalResult,
  WaitForSignalStatus,
  CompleteHumanWaitRequest,
  HumanWaitCompletionResult,
  HumanWaitCompletionStatus,
  HumanWait,
  HumanWaitPage,
  WaitForHumanResult,
  WaitForHumanStatus,
  ExternalWaitOptions,
  ExternalWaitDeliveryRequest,
  ExternalWaitCursor,
  ExternalWaitQuery,
};
export type { ScheduleCatchupPolicy, ScheduleDefinition, ScheduledTask, StoredSchedule };

// Deprecated 0.x aliases for the names Python and Go already shared. Each name stays through the
// 1.x line. It can go at the first contract step of the 2.x line.
export type { SendSignalResult, SendSignalStatus } from "./queue/signals.js";
export type { CompleteHumanWaitResult, CompleteHumanWaitStatus } from "./queue/human-waits.js";
export type { ExternalWaitListOptions } from "./queue/external-waits.js";
export type { ScheduleTaskDefinition } from "./queue/cron-schedules.js";

/**
 * Thin TypeScript facade over the versioned PostgreSQL protocol.
 *
 * Correctness lives in SQL functions. Keeping this layer thin prevents each runtime client from
 * inventing its own locking, fencing, or history behavior.
 */
export class Queue {
  private readonly options: QueueOptions;
  private readonly modules: QueueModules;
  private readonly moduleState: QueueModuleState;
  private readonly permitPool?: Pool;

  constructor(database: Queryable, defaultQueue?: string, options?: QueueOptions);
  /** @internal */
  constructor(
    database: Queryable,
    defaultQueue: string,
    options: QueueOptions,
    moduleState: QueueModuleState,
  );
  constructor(
    private readonly database: Queryable,
    readonly defaultQueue = "default",
    options: QueueOptions = {},
    moduleState?: QueueModuleState,
  ) {
    checkQueueName(defaultQueue);
    this.options = validateQueueOptions(options);
    if (moduleState === undefined && database instanceof Pool) this.permitPool = database;
    this.moduleState = moduleState ?? createQueueModuleState();
    this.modules = createQueueModules(
      createQueueModuleContext(database, defaultQueue, this.options),
      this.moduleState,
    );
  }

  // Run the compatibility check through `database`, the connection of the call, unless the queue
  // has the answer. A schema the release cannot use then fails with `SchemaCompatibilityError`
  // before the first statement of the call.
  private checkSchema(database: Queryable = this.database): Promise<void> {
    return this.moduleState.compatibility.assert(database, "queue");
  }

  /** @internal */
  [workerSchemaCheck](): Promise<void> {
    return this.moduleState.compatibility.assert(this.database, "worker");
  }

  /** @internal Bind the facade to another database while retaining process-local module caches. */
  forDatabase(database: Queryable): Queue {
    return new Queue(database, this.defaultQueue, this.options, this.moduleState);
  }

  /** @internal Whether workers can reserve a node-postgres LISTEN connection. */
  supportsTaskNotifications(): boolean {
    return supportsTaskNotifications(this.database);
  }

  /** @internal Subscribe a worker to the process-local notification hub for this database. */
  subscribeToTaskNotifications(
    queueName: string,
    wake: () => void,
    error: (error: unknown) => void,
  ): Promise<TaskNotificationSubscription | null> {
    return subscribeToTaskNotifications(this.database, { queueName, wake, error });
  }

  async enqueue<TPayload extends Json>(
    type: string,
    payload: TPayload,
    options: EnqueueOptions = {},
    transaction: Queryable = this.database,
  ): Promise<string> {
    return (await this.enqueueWithResult(type, payload, options, transaction)).taskId;
  }

  async enqueueWithResult<TPayload extends Json>(
    type: string,
    payload: TPayload,
    options: EnqueueOptions = {},
    transaction: Queryable = this.database,
  ): Promise<EnqueueResult> {
    // Refuse an invalid option or an unstorable payload before the compatibility check, so the
    // refusal sends no statement.
    validateEnqueueOptions(options);
    const encoded = encodeEnqueueRequests([{ type, payload, options, tags: options.tags }]);
    await this.checkSchema(transaction);
    const [result] = await this.modules.enqueueContracts.enqueueManyWithResults(
      encoded,
      transaction,
    );
    return result!;
  }

  async enqueueMany(
    requests: readonly EnqueueRequest[],
    transaction: Queryable = this.database,
  ): Promise<string[]> {
    return (await this.enqueueManyWithResults(requests, transaction)).map(
      (result) => result.taskId,
    );
  }

  async enqueueManyWithResults(
    requests: readonly EnqueueRequest[],
    transaction: Queryable = this.database,
  ): Promise<EnqueueResult[]> {
    // An empty batch sends no statement, so it needs no check. The options and the payload of
    // every request are checked before the compatibility check.
    validateEnqueueBatch(requests);
    const encoded = encodeEnqueueRequests(requests);
    if (requests.length > 0) await this.checkSchema(transaction);
    return this.modules.enqueueContracts.enqueueManyWithResults(encoded, transaction);
  }

  /**
   * Create an open task group (ADR 0095). Add tasks with {@link addToTaskGroup}, then seal it with
   * {@link sealTaskGroup}. When the group is sealed and every member task is finished, Workhorse
   * enqueues the callbacks that the result selects.
   */
  async createTaskGroup(
    options: TaskGroupOptions = {},
    transaction: Queryable = this.database,
  ): Promise<TaskGroup> {
    const encoded = this.modules.taskGroups.encodeCreate(options);
    await this.checkSchema(transaction);
    return this.modules.taskGroups.create(encoded, transaction);
  }

  /**
   * Create a task group, add the tasks that `build` collects, and seal the group, in one statement
   * and so in one transaction. A group with no tasks finishes at the seal.
   */
  async taskGroup(
    options: TaskGroupOptions,
    build: (group: TaskGroupBuilder) => void | Promise<void>,
    transaction: Queryable = this.database,
  ): Promise<TaskGroupBlockResult> {
    // The group checks and encodes its callbacks and each added request before this compatibility
    // check.
    return this.modules.taskGroups.createSealed(options, build, transaction, () =>
      this.checkSchema(transaction),
    );
  }

  /**
   * Enqueue up to 1,000 tasks as members of an open group. A sealed group accepts tasks only from
   * a running member task, through its handler context.
   */
  async addToTaskGroup(
    groupId: string,
    requests: readonly EnqueueRequest[],
    transaction: Queryable = this.database,
  ): Promise<EnqueueResult[]> {
    const encoded = this.modules.taskGroups.encodeAdd(requests);
    await this.checkSchema(transaction);
    return this.modules.taskGroups.add(groupId, encoded, transaction);
  }

  /** Add tasks to the group of a running member task, under that task's fenced lease. */
  addToTaskGroupAsMember(
    task: ClaimedTask,
    workerId: string,
    requests: readonly EnqueueRequest[],
  ): Promise<EnqueueResult[]> {
    return this.addToTaskGroupAsMemberFor(undefined, task, workerId, requests);
  }

  private async addToTaskGroupAsMemberFor(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
    requests: readonly EnqueueRequest[],
  ): Promise<EnqueueResult[]> {
    const encoded = this.modules.taskGroups.encodeAdd(requests);
    await this.checkSchema();
    return this.modules.taskGroups.addAsMember(task, workerId, encoded, sink);
  }

  /** Seal an open group. Sealing a sealed or finished group changes nothing. */
  async sealTaskGroup(groupId: string, transaction: Queryable = this.database): Promise<TaskGroup> {
    await this.checkSchema(transaction);
    return this.modules.taskGroups.seal(groupId, transaction);
  }

  async getTaskGroup(groupId: string): Promise<TaskGroup | null> {
    await this.checkSchema();
    return this.modules.taskGroups.get(groupId);
  }

  async listTaskGroupMembers(
    groupId: string,
    query: TaskGroupMemberQuery = {},
  ): Promise<TaskGroupMemberPage> {
    await this.checkSchema();
    return this.modules.taskGroups.listMembers(groupId, query);
  }

  /** The group a task is a member of, or whose callback the task is. */
  async findTaskGroup(taskId: string): Promise<TaskGroupLink | null> {
    await this.checkSchema();
    return this.modules.taskGroups.forTask(taskId);
  }

  async promote(limit = 100): Promise<number> {
    await this.checkSchema();
    return this.modules.queueAdministration.promote(limit);
  }

  /**
   * Announce or refresh this worker's registration and read back the operator-requested pause flag.
   *
   * One round trip pushes the runtime state the worker owns and pulls the pause decision
   * PostgreSQL owns, so an operator surface in a different process can observe and control a
   * worker fleet it does not host.
   *
   * `instanceId` identifies this process incarnation. A refresh from the same instance keeps any
   * operator pause; a new instance of the same worker id clears it, which is what makes pause
   * process-scoped rather than a flag that outlives the process it was aimed at.
   */
  async registerWorker(registration: WorkerRegistration): Promise<{ paused: boolean }> {
    // Registration refuses a queue name of more than 256 UTF-8 bytes (ADR 0133), so the call
    // refuses it before the compatibility check.
    for (const queueName of registration.queues ?? [registration.queue ?? this.defaultQueue]) {
      checkQueueName(queueName);
    }
    await this.checkSchema();
    return this.modules.workerRegistry.registerWorker(registration);
  }

  /**
   * Remove one worker registration. A killed worker instead ages out of the fleet view.
   *
   * If `instanceId` is given, the row is removed only while it still names that instance, so a late
   * call for an ended run cannot remove the row of a later run. Without `instanceId`, the call is not
   * fenced: it removes the row by worker ID only, also when a later run registered that row.
   */
  deregisterWorker(workerId: string, instanceId?: string): Promise<boolean> {
    return this.deregisterWorkerFor(undefined, workerId, instanceId);
  }

  private async deregisterWorkerFor(
    sink: WorkerLogSink | undefined,
    workerId: string,
    instanceId?: string,
  ): Promise<boolean> {
    await this.checkSchema();
    return this.modules.workerRegistry.deregisterWorker(workerId, instanceId, sink);
  }

  /** Drop registrations whose process stopped heartbeating longer ago than the given window. */
  pruneWorkerRegistry(maxAgeMs = 60_000): Promise<number> {
    return this.pruneWorkerRegistryFor(undefined, maxAgeMs);
  }

  private async pruneWorkerRegistryFor(
    sink: WorkerLogSink | undefined,
    maxAgeMs = 60_000,
  ): Promise<number> {
    await this.checkSchema();
    return this.modules.workerRegistry.pruneWorkerRegistry(maxAgeMs, sink);
  }

  tick(
    options: { promoteLimit?: number; recoverLimit?: number } = {},
  ): Promise<MaintenancePhaseResult[]> {
    return this.tickFor(undefined, options);
  }

  private async tickFor(
    sink: WorkerLogSink | undefined,
    options: { promoteLimit?: number; recoverLimit?: number } = {},
  ): Promise<MaintenancePhaseResult[]> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.tick(options, sink);
  }

  /**
   * Offer every database-coordinated slow maintenance phase in its required order.
   *
   * Without `now`, PostgreSQL uses its own clock at the start of the statement's transaction.
   * Pass `now` only to test or to repair at a fixed time. Inside a caller's transaction, the
   * default is the start time of that transaction.
   */
  runMaintenance(options: { now?: Date } = {}): Promise<MaintenancePhaseResult[]> {
    return this.runMaintenanceFor(undefined, options);
  }

  private async runMaintenanceFor(
    sink: WorkerLogSink | undefined,
    options: { now?: Date } = {},
  ): Promise<MaintenancePhaseResult[]> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.runMaintenance(options, sink);
  }

  /** Without `now`, PostgreSQL uses its own clock. Pass `now` only to test or to repair. */
  async prepareHistoryPartitions(
    options: { force?: boolean; now?: Date } = {},
  ): Promise<MaintenancePhaseResult[]> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.prepareHistoryPartitions(options);
  }

  /**
   * Materialize closed minutes of rolling statistics and advance the rollup watermark.
   *
   * Operator time windows read these aggregates instead of scanning retained history, so this pass
   * is what keeps a dashboard's cost proportional to the window rather than to throughput. It is
   * safe to run from every worker and safe to run repeatedly: a bucket is a pure function of the
   * raw history in its minute, and passes serialize on an advisory lock. The cadence, recompute
   * window, and group limit come from the maintenance policy; `force` bypasses the cadence gate.
   *
   * Without `now`, PostgreSQL uses its own clock at the start of the statement's transaction.
   * Pass `now` only to test or to repair at a fixed time. Inside a caller's transaction, the
   * default is the start time of that transaction.
   */
  async rollupStatistics(
    options: { force?: boolean; now?: Date; maxBuckets?: number } = {},
  ): Promise<MaintenancePhaseResult[]> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.rollupStatistics(options);
  }

  /** Without `now`, PostgreSQL uses its own clock. Pass `now` only to test or to repair. */
  async retainHistory(
    options: { force?: boolean; now?: Date } = {},
  ): Promise<MaintenancePhaseResult[]> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.retainHistory(options);
  }

  /** Without `now`, PostgreSQL uses its own clock. Pass `now` only to test or to repair. */
  async pruneTerminalStorage(
    options: { force?: boolean; now?: Date } = {},
  ): Promise<MaintenancePhaseResult[]> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.pruneTerminalStorage(options);
  }

  async syncRetentionPolicy(
    definition: RetentionPolicyDefinition,
    options: { force?: boolean } = {},
  ): Promise<RetentionPolicy> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.syncRetentionPolicy(definition, options);
  }

  /**
   * Turn cold history export on or off. While it is on, history retention waits for every day no
   * completed export segment covers, so an exporter that falls behind, or one that was never run,
   * holds history rather than leaving the archive incomplete.
   */
  async setColdExportPolicy(definition: ColdExportPolicyDefinition): Promise<ColdExportStatus> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.setColdExportPolicy(definition);
  }

  async getColdExportStatus(): Promise<ColdExportStatus> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.getColdExportStatus();
  }

  async syncConcurrencyPolicies(
    namespace: string,
    definitions: readonly ConcurrencyPolicyDefinition[],
    options: { prune?: boolean } = {},
  ): Promise<ConcurrencyPolicy[]> {
    // A value that JSON would change, such as a NaN limit, fails before the compatibility check.
    const input = encodeStoredJson(
      definitions.map((definition) => ({
        queue: definition.queue,
        maxActive: definition.maxActive,
        maxActivePerKey: definition.maxActivePerKey ?? null,
      })),
      "Concurrency policies",
    );
    await this.checkSchema();
    const result = await queryFencedWrite<ConcurrencyPolicyRow>(
      this.database,
      SQL_STATEMENTS["sync_concurrency_policies_v1"],
      [namespace, input, options.prune ?? true],
    );
    return result.rows.map(concurrencyPolicy);
  }

  async listConcurrencyPolicies(queueNames: readonly string[] = []): Promise<ConcurrencyPolicy[]> {
    await this.checkSchema();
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

  async syncRateLimitPolicies(
    namespace: string,
    definitions: readonly RateLimitPolicyDefinition[],
    options: { prune?: boolean } = {},
  ): Promise<RateLimitPolicy[]> {
    // A value that JSON would change, such as a NaN rate, fails before the compatibility check.
    const input = encodeStoredJson(
      definitions.map((definition) => ({
        queue: definition.queue,
        rate: definition.rate,
        perKey: definition.perKey ?? null,
      })),
      "Rate limit policies",
    );
    await this.checkSchema();
    const result = await this.database.query<RateLimitPolicyRow>(
      SQL_STATEMENTS["sync_rate_limit_policies_v1__queue"],
      [namespace, input, options.prune ?? true],
    );
    return result.rows.map(rateLimitPolicy);
  }

  async listRateLimitPolicies(queueNames: readonly string[] = []): Promise<RateLimitPolicy[]> {
    await this.checkSchema();
    const result = await this.database.query<RateLimitPolicyRow>(
      SQL_STATEMENTS["rate_limit_policy"],
      [queueNames],
    );
    return result.rows.map(rateLimitPolicy);
  }

  /** @deprecated Use `listRateLimitPolicies`. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
  rateLimitPolicies(queueNames: readonly string[] = []): Promise<RateLimitPolicy[]> {
    return this.listRateLimitPolicies(queueNames);
  }

  async rateLimitStatuses(queueNames: readonly string[] = []): Promise<RateLimitStatus[]> {
    await this.checkSchema();
    return this.modules.operatorReads.rateLimitStatuses(queueNames);
  }

  async syncBudgets(
    namespace: string,
    definitions: readonly BudgetDefinition[],
    options: { prune?: boolean } = {},
  ): Promise<Budget[]> {
    // A value that JSON would change, such as a NaN limit, fails before the compatibility check.
    const input = encodeStoredJson(
      definitions.map((definition) => ({
        name: definition.name,
        maxActive: definition.maxActive ?? null,
        rate: definition.rate ?? null,
      })),
      "Budgets",
    );
    await this.checkSchema();
    const result = await this.database.query<BudgetRow>(SQL_STATEMENTS["sync_budgets_v1"], [
      namespace,
      input,
      options.prune ?? true,
    ]);
    return result.rows.map(budget);
  }

  async listBudgets(budgetNames: readonly string[] = []): Promise<Budget[]> {
    await this.checkSchema();
    const result = await this.database.query<BudgetRow>(SQL_STATEMENTS["list_budgets"], [
      budgetNames,
    ]);
    return result.rows.map(budget);
  }

  async budgetStatuses(budgetNames: readonly string[] = []): Promise<BudgetStatus[]> {
    await this.checkSchema();
    return this.modules.operatorReads.budgetStatuses(budgetNames);
  }

  overrideRetentionPolicy(definition: Partial<RetentionPolicyDefinition>): Promise<RetentionPolicy>;
  // The released signature stays, so this signature is an addition to the API.
  /**
   * With `options.audit`, Workhorse stores the actor, the reason, and the request ID for each
   * changed setting, and the dashboard shows them as the last change of that setting.
   */
  overrideRetentionPolicy(
    definition: Partial<RetentionPolicyDefinition>,
    options?: PolicyChangeOptions,
  ): Promise<RetentionPolicy>;
  async overrideRetentionPolicy(
    definition: Partial<RetentionPolicyDefinition>,
    options: PolicyChangeOptions = {},
  ): Promise<RetentionPolicy> {
    // A value that JSON would change, such as a NaN window, fails before the compatibility check.
    const overrides = this.modules.retentionMaintenance.encodeRetentionOverrides(definition);
    await this.checkSchema();
    return this.modules.retentionMaintenance.overrideRetentionPolicy(overrides, options);
  }

  revertRetentionPolicy(settings: readonly RetentionPolicySetting[]): Promise<RetentionPolicy>;
  // The released signature stays, so this signature is an addition to the API.
  /**
   * With `options.audit`, Workhorse stores the actor, the reason, and the request ID for each
   * changed setting, and the dashboard shows them as the last change of that setting.
   */
  revertRetentionPolicy(
    settings: readonly RetentionPolicySetting[],
    options?: PolicyChangeOptions,
  ): Promise<RetentionPolicy>;
  async revertRetentionPolicy(
    settings: readonly RetentionPolicySetting[],
    options: PolicyChangeOptions = {},
  ): Promise<RetentionPolicy> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.revertRetentionPolicy(settings, options);
  }

  async previewRetentionPolicy(
    definition: Partial<RetentionPolicyDefinition>,
  ): Promise<RetentionPolicyImpact> {
    const input = this.modules.retentionMaintenance.encodeRetentionPreview(definition);
    await this.checkSchema();
    return this.modules.retentionMaintenance.previewRetentionPolicy(input);
  }

  async getRetentionPolicy(): Promise<RetentionPolicy> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.getRetentionPolicy();
  }

  async syncMaintenancePolicy(
    definition: MaintenancePolicyDefinition,
    options: { force?: boolean } = {},
  ): Promise<MaintenancePolicy> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.syncMaintenancePolicy(definition, options);
  }

  overrideMaintenancePolicy(
    definition: Partial<MaintenancePolicyDefinition>,
  ): Promise<MaintenancePolicy>;
  // The released signature stays, so this signature is an addition to the API.
  /**
   * With `options.audit`, Workhorse stores the actor, the reason, and the request ID for each
   * changed setting, and the dashboard shows them as the last change of that setting.
   */
  overrideMaintenancePolicy(
    definition: Partial<MaintenancePolicyDefinition>,
    options?: PolicyChangeOptions,
  ): Promise<MaintenancePolicy>;
  async overrideMaintenancePolicy(
    definition: Partial<MaintenancePolicyDefinition>,
    options: PolicyChangeOptions = {},
  ): Promise<MaintenancePolicy> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.overrideMaintenancePolicy(definition, options);
  }

  revertMaintenancePolicy(
    settings: readonly MaintenancePolicySetting[],
  ): Promise<MaintenancePolicy>;
  // The released signature stays, so this signature is an addition to the API.
  /**
   * With `options.audit`, Workhorse stores the actor, the reason, and the request ID for each
   * changed setting, and the dashboard shows them as the last change of that setting.
   */
  revertMaintenancePolicy(
    settings: readonly MaintenancePolicySetting[],
    options?: PolicyChangeOptions,
  ): Promise<MaintenancePolicy>;
  async revertMaintenancePolicy(
    settings: readonly MaintenancePolicySetting[],
    options: PolicyChangeOptions = {},
  ): Promise<MaintenancePolicy> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.revertMaintenancePolicy(settings, options);
  }

  async getMaintenancePolicy(): Promise<MaintenancePolicy> {
    await this.checkSchema();
    return this.modules.retentionMaintenance.getMaintenancePolicy();
  }

  async syncSchedules(
    namespace: string,
    definitions: readonly ScheduleDefinition[],
    options: { prune?: boolean } = {},
  ): Promise<void> {
    // Refuse an invalid attempt limit, priority, or payload before the compatibility check, so the
    // refusal sends no statement.
    const encoded = this.modules.cronSchedules.encodeSchedules(definitions);
    await this.checkSchema();
    return this.modules.cronSchedules.syncSchedules(namespace, encoded, options);
  }

  async schedules(namespaces: readonly string[]): Promise<StoredSchedule[]> {
    await this.checkSchema();
    return this.modules.cronSchedules.schedules(namespaces);
  }

  async fireSchedule(
    namespace: string,
    name: string,
    revision: bigint,
    occurrenceAt: Date,
  ): Promise<string | null> {
    await this.checkSchema();
    return this.modules.cronSchedules.fireSchedule(namespace, name, revision, occurrenceAt);
  }

  fireDueSchedules(
    namespaces: readonly string[],
    now: Date | null,
    catchupLimit: number,
    evaluationWindowMs: number,
  ): Promise<void> {
    return this.fireDueSchedulesFor(undefined, namespaces, now, catchupLimit, evaluationWindowMs);
  }

  private async fireDueSchedulesFor(
    sink: WorkerLogSink | undefined,
    namespaces: readonly string[],
    now: Date | null,
    catchupLimit: number,
    evaluationWindowMs: number,
  ): Promise<void> {
    await this.checkSchema();
    return this.modules.cronSchedules.fireDueSchedules(
      namespaces,
      now,
      catchupLimit,
      evaluationWindowMs,
      sink,
    );
  }

  async cancel(taskId: string, request: CancellationRequest = {}): Promise<CancelResult> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.cancel(taskId, request);
  }

  claim<TPayload extends Json = Json>(
    workerId: string,
    options: ClaimOptions = {},
  ): Promise<ClaimedTask<TPayload> | null> {
    return this.claimFor<TPayload>(undefined, workerId, options);
  }

  private async claimFor<TPayload extends Json = Json>(
    sink: WorkerLogSink | undefined,
    workerId: string,
    options: ClaimOptions = {},
  ): Promise<ClaimedTask<TPayload> | null> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.claim<TPayload>(workerId, options, sink);
  }

  claimMany<TPayload extends Json = Json>(
    workerId: string,
    limit: number,
    options: ClaimOptions = {},
  ): Promise<ClaimedTask<TPayload>[]> {
    return this.claimManyFor<TPayload>(undefined, workerId, limit, options);
  }

  private async claimManyFor<TPayload extends Json = Json>(
    sink: WorkerLogSink | undefined,
    workerId: string,
    limit: number,
    options: ClaimOptions = {},
  ): Promise<ClaimedTask<TPayload>[]> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.claimMany<TPayload>(workerId, limit, options, sink);
  }

  /** @internal Persist the ordered membership chosen by a worker's batch coordinator. */
  async recordBatchDispatch(batch: BatchExecutionRecord): Promise<void> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.recordBatchDispatch(batch);
  }

  /** @internal Persist that the shared callback failed before returning per-member outcomes. */
  async recordBatchFailure(batch: BatchExecutionRecord): Promise<void> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.recordBatchFailure(batch);
  }

  async heartbeat(task: ClaimedTask, workerId: string, leaseMs = 30_000): Promise<boolean> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.heartbeat(task, workerId, leaseMs);
  }

  heartbeatStatus(task: ClaimedTask, workerId: string, leaseMs = 30_000): Promise<HeartbeatStatus> {
    return this.heartbeatStatusFor(undefined, task, workerId, leaseMs);
  }

  private async heartbeatStatusFor(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
    leaseMs = 30_000,
  ): Promise<HeartbeatStatus> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.heartbeatStatus(task, workerId, leaseMs, sink);
  }

  /**
   * Renew one lease without a wait for a row lock that another transaction holds.
   *
   * The result is a {@link HeartbeatStatus} or `busy`. `busy` means that another transaction
   * locks the row: Workhorse did not renew the lease and gives no ownership verdict. Call again
   * later. {@link Queue.heartbeat} and {@link Queue.heartbeatStatus} wait for the lock instead.
   */
  async tryHeartbeat(
    task: ClaimedTask,
    workerId: string,
    leaseMs = 30_000,
  ): Promise<HeartbeatBatchStatus> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.tryHeartbeat(task, workerId, leaseMs);
  }

  /** @internal Renew every active lease owned by one worker in a single statement. */
  heartbeatMany(
    tasks: readonly ClaimedTask[],
    workerId: string,
    leaseMs = 30_000,
  ): Promise<Map<string, HeartbeatBatchStatus>> {
    return this.heartbeatManyFor(undefined, tasks, workerId, leaseMs);
  }

  private async heartbeatManyFor(
    sink: WorkerLogSink | undefined,
    tasks: readonly ClaimedTask[],
    workerId: string,
    leaseMs = 30_000,
  ): Promise<Map<string, HeartbeatBatchStatus>> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.heartbeatMany(tasks, workerId, leaseMs, sink);
  }

  expireOwned(task: ClaimedTask, workerId: string): Promise<ExpireOwnedStatus> {
    return this.expireOwnedFor(undefined, task, workerId);
  }

  private async expireOwnedFor(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
  ): Promise<ExpireOwnedStatus> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.expireOwned(task, workerId, sink);
  }

  /** Give an owned task back to its queue with its attempt intact. */
  releaseOwned(task: ClaimedTask, workerId: string): Promise<ReleaseOwnedStatus> {
    return this.releaseOwnedFor(undefined, task, workerId);
  }

  private async releaseOwnedFor(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
  ): Promise<ReleaseOwnedStatus> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.releaseOwned(task, workerId, sink);
  }

  acknowledgeCancel(task: ClaimedTask, workerId: string): Promise<boolean> {
    return this.acknowledgeCancelFor(undefined, task, workerId);
  }

  private async acknowledgeCancelFor(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
  ): Promise<boolean> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.acknowledgeCancel(task, workerId, sink);
  }

  async [workerCheckpointsRead]<TValue extends Json = Json>(
    taskId: string,
  ): Promise<TaskCheckpoint<TValue>[]> {
    await this.checkSchema();
    return this.modules.checkpointsProgressWaits.listCheckpoints<TValue>(taskId);
  }

  saveCheckpoint<TValue extends Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    value: TValue,
    options: SaveCheckpointOptions = {},
  ): Promise<TaskCheckpoint<TValue>> {
    return this.saveCheckpointFor(undefined, task, workerId, name, value, options);
  }

  private async saveCheckpointFor<TValue extends Json>(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
    name: string,
    value: TValue,
    options: SaveCheckpointOptions = {},
  ): Promise<TaskCheckpoint<TValue>> {
    const encoded = this.modules.checkpointsProgressWaits.encodeCheckpoint(
      task,
      name,
      value,
      options,
    );
    await this.checkSchema();
    return this.modules.checkpointsProgressWaits.saveCheckpoint<TValue>(
      task,
      workerId,
      name,
      encoded,
      options,
      sink,
    );
  }

  async [workerProgressRead]<TValue extends Json = Json>(
    taskId: string,
  ): Promise<TaskProgress<TValue> | null> {
    await this.checkSchema();
    return this.modules.checkpointsProgressWaits.getProgress<TValue>(taskId);
  }

  async [workerCheckpointPermit](
    task: ClaimedTask,
    workerId: string,
    name: string,
    fingerprint: string | null,
    budgetName: string,
    cost: number,
    suspend: boolean,
  ): Promise<CheckpointPermitResult> {
    if (!this.permitPool)
      throw new TypeError("Checkpoint permits require a root node-postgres Pool");
    const client = await this.permitPool.connect();
    let discard = true;
    try {
      if (!(client instanceof Client) || client.getTransactionStatus() !== "I") {
        throw new TypeError("Checkpoint permits require an idle node-postgres connection");
      }
      await this.checkSchema(client);
      const result = await this.modules.checkpointsProgressWaits.checkpointPermit(
        client,
        task,
        workerId,
        name,
        fingerprint,
        budgetName,
        cost,
        suspend,
      );
      if (client.getTransactionStatus() !== "I")
        throw new Error("Checkpoint permit commit not confirmed");
      discard = false;
      return result;
    } finally {
      client.release(discard);
    }
  }

  private async durableWrite<TRow extends { status: string }>(
    statement: keyof typeof SQL_STATEMENTS,
    task: ClaimedTask,
    workerId: string,
    args: readonly unknown[],
  ): Promise<TRow> {
    await this.checkSchema();
    const result = await queryFencedWrite<TRow>(this.database, SQL_STATEMENTS[statement], [
      task.id,
      workerId,
      task.fenceToken.toString(),
      ...args,
    ]);
    return expectOneRow(result, `workhorse.${statement}`);
  }

  /** Bind a cleanup request to the checkpoint name and input before the external effect. */
  async registerCompensation(
    task: ClaimedTask,
    workerId: string,
    name: string,
    inputFingerprint: string,
    cleanup: CompensationRequest,
  ): Promise<CompensationRegistration> {
    return this.durableWrite("register_task_compensation_v1", task, workerId, [
      name,
      inputFingerprint,
      encodeStoredJson(cleanup, "Compensation request"),
    ]);
  }

  /** Reserve one operation start, or report its failure and request a durable wait. */
  async checkpointRetry(
    task: ClaimedTask,
    workerId: string,
    name: string,
    inputFingerprint: string,
    maxStarts: number,
    delayMs: number,
    action: "start" | "fail",
  ): Promise<CheckpointRetryResult> {
    validateCheckpointRetry(maxStarts, delayMs);
    const row = await this.durableWrite<{
      status: CheckpointRetryResult["status"];
      starts: number | null;
      checkpoint_value: Json;
      wait_name: string | null;
    }>("checkpoint_retry_v1", task, workerId, [name, inputFingerprint, maxStarts, delayMs, action]);
    return {
      status: row.status,
      starts: row.starts,
      checkpointValue: row.checkpoint_value,
      waitName: row.wait_name,
    };
  }

  /** Publish on each claim. The same initial state preserves the latest revision. */
  async publishTaskState(
    task: ClaimedTask,
    workerId: string,
    initial: Json,
  ): Promise<PublishTaskStateStatus> {
    const row = await this.durableWrite<{ status: PublishTaskStateStatus }>(
      "publish_task_state_v1",
      task,
      workerId,
      [encodeStoredJson(initial, "Initial task state")],
    );
    return row.status;
  }

  /** Read only the explicit state of a live claim, or null if none is available. */
  async getTaskState<TState extends Json = Json>(
    taskId: string,
  ): Promise<PublishedTaskState<TState> | null> {
    await this.checkSchema();
    const result = await this.database.query<PublishedTaskState<TState>>(
      SQL_STATEMENTS.get_task_state_v1,
      [taskId],
    );
    return result.rows[0] ?? null;
  }

  /** Supply a stable request UUID and the authenticated actor. A task retains up to 64 receipts. */
  async requestTaskUpdate(
    taskId: string,
    handlerVersion: string,
    requestId: string,
    actor: string,
    input: Json,
  ): Promise<RequestTaskUpdateStatus> {
    validateHandlerVersion(handlerVersion);
    const encoded = encodeStoredJson(input, "Task update input");
    await this.checkSchema();
    const result = await this.database.query<{ status: RequestTaskUpdateStatus }>(
      SQL_STATEMENTS.request_task_update_v1,
      [taskId, handlerVersion, requestId, actor, encoded],
    );
    return expectOneRow(result, "workhorse.request_task_update_v1").status;
  }

  /** Read a retained receipt. A missing receipt does not authorize another request. */
  async getTaskUpdate<TResult extends Json = Json>(
    taskId: string,
    requestId: string,
  ): Promise<TaskUpdateReceipt<TResult> | null> {
    await this.checkSchema();
    const result = await this.database.query<TaskUpdateReceipt<TResult>>(
      SQL_STATEMENTS.get_task_update_v1,
      [taskId, requestId],
    );
    return result.rows[0] ?? null;
  }

  /** Receive the next update or replay the assignment for this receive ID. */
  async receiveTaskUpdate<TInput extends Json = Json>(
    task: ClaimedTask,
    workerId: string,
    receiveId: string,
  ): Promise<ReceiveTaskUpdateResult<TInput>> {
    const row = await this.durableWrite<{
      status: ReceiveTaskUpdateResult["status"];
      request_id: string | null;
      requested_by: string | null;
      input: TInput;
    }>("receive_task_update_v1", task, workerId, [receiveId]);
    if (row.status !== "delivered" && row.status !== "applied" && row.status !== "rejected")
      return { status: row.status };
    if (row.request_id === null || row.requested_by === null)
      throw new Error("Missing task update identity");
    return {
      status: row.status,
      requestId: row.request_id,
      actor: row.requested_by,
      input: row.input,
    };
  }

  /** Decide one delivery against the published revision under the current lease. */
  async acknowledgeTaskUpdate(
    task: ClaimedTask,
    workerId: string,
    receiveId: string,
    requestId: string,
    revision: number,
    decision: TaskUpdateDecision,
  ): Promise<AcknowledgeTaskUpdateStatus> {
    const row = await this.durableWrite<{ status: AcknowledgeTaskUpdateStatus }>(
      "acknowledge_task_update_v1",
      task,
      workerId,
      [
        receiveId,
        requestId,
        revision,
        decision.decision,
        decision.decision === "rejected"
          ? null
          : encodeStoredJson(decision.state, "Task update state"),
        encodeStoredJson(decision.result, "Task update result"),
      ],
    );
    return row.status;
  }

  async continueAsNew(task: ClaimedTask, workerId: string, payload: Json): Promise<string> {
    await this.checkSchema();
    return this.modules.checkpointsProgressWaits.continueAsNew(task, workerId, payload);
  }

  async [workerCooldown](
    task: ClaimedTask,
    workerId: string,
    budgetName: string,
    delayMs: number,
  ): Promise<Date | null> {
    await this.checkSchema();
    return this.modules.checkpointsProgressWaits.cooldown(task, workerId, budgetName, delayMs);
  }

  updateProgress<TValue extends Json>(
    task: ClaimedTask,
    workerId: string,
    value: TValue,
  ): Promise<TaskProgress<TValue>> {
    return this.updateProgressFor(undefined, task, workerId, value);
  }

  private async updateProgressFor<TValue extends Json>(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
    value: TValue,
  ): Promise<TaskProgress<TValue>> {
    const encoded = this.modules.checkpointsProgressWaits.encodeProgress(task, value);
    await this.checkSchema();
    return this.modules.checkpointsProgressWaits.updateProgress<TValue>(
      task,
      workerId,
      encoded,
      sink,
    );
  }

  async [workerWaitsRead](taskId: string): Promise<TaskWait[]> {
    await this.checkSchema();
    return this.modules.checkpointsProgressWaits.listWaits(taskId);
  }

  scheduleWait(
    task: ClaimedTask,
    workerId: string,
    name: string,
    request: ScheduleWaitRequest,
  ): Promise<ScheduleWaitResult> {
    return this.scheduleWaitFor(undefined, task, workerId, name, request);
  }

  private async scheduleWaitFor(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
    name: string,
    request: ScheduleWaitRequest,
  ): Promise<ScheduleWaitResult> {
    await this.checkSchema();
    return this.modules.checkpointsProgressWaits.scheduleWait(task, workerId, name, request, sink);
  }

  async waitForSignal<TPayload extends Json = Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    options: ExternalWaitOptions = {},
  ): Promise<WaitForSignalResult<TPayload>> {
    await this.checkSchema();
    return this.modules.signals.waitForSignal<TPayload>(task, workerId, name, options);
  }

  async receiveSignal<TPayload extends Json = Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    receiveId: string,
    options: ExternalWaitOptions = {},
  ): Promise<WaitForSignalResult<TPayload>> {
    validateExternalWaitName(receiveId, "Signal receive");
    await this.checkSchema();
    return this.modules.signals.waitForSignal<TPayload>(task, workerId, name, options, receiveId);
  }

  async sendInboxSignal(
    taskId: string,
    name: string,
    payload: Json,
    request: SendSignalRequest,
    expectedHandlerVersion: string,
  ): Promise<InboxSignalStatus> {
    const encoded = this.modules.signals.encodeSignal(taskId, name, payload, request);
    validateHandlerVersion(expectedHandlerVersion);
    await this.checkSchema();
    return this.modules.signals.sendInboxSignal(
      taskId,
      name,
      encoded,
      request,
      expectedHandlerVersion,
    );
  }

  async sendSignal<TPayload extends Json>(
    taskId: string,
    name: string,
    payload: TPayload,
    request: SendSignalRequest,
  ): Promise<SignalDeliveryResult<TPayload>> {
    const encoded = this.modules.signals.encodeSignal(taskId, name, payload, request);
    await this.checkSchema();
    return this.modules.signals.sendSignal<TPayload>(taskId, name, encoded, request);
  }

  async waitForHuman<TContext extends Json, TResult extends Json = Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    context: TContext,
    options: ExternalWaitOptions = {},
  ): Promise<WaitForHumanResult<TResult>> {
    const encoded = this.modules.humanWaits.encodeHumanWait(task, workerId, name, context, options);
    await this.checkSchema();
    return this.modules.humanWaits.waitForHuman<TResult>(task, workerId, name, encoded, options);
  }

  async completeHumanWait<TResult extends Json>(
    taskId: string,
    name: string,
    result: TResult,
    request: CompleteHumanWaitRequest,
  ): Promise<HumanWaitCompletionResult<TResult>> {
    const encoded = this.modules.humanWaits.encodeCompletion(taskId, name, result, request);
    await this.checkSchema();
    return this.modules.humanWaits.completeHumanWait<TResult>(taskId, name, encoded, request);
  }

  createChild<TPayload extends Json, TResult extends Json = Json>(
    parent: ClaimedTask,
    workerId: string,
    name: string,
    type: string,
    payload: TPayload,
    options: ChildTaskOptions = {},
  ): Promise<CreateChildResult<TResult>> {
    return this.createChildFor<TPayload, TResult>(
      undefined,
      parent,
      workerId,
      undefined,
      name,
      type,
      payload,
      options,
    );
  }

  async createChildIn<TPayload extends Json, TResult extends Json = Json>(
    parent: ClaimedTask,
    workerId: string,
    joinName: string,
    name: string,
    type: string,
    payload: TPayload,
    options: NamedChildTaskOptions = {},
  ): Promise<CreateChildResult<TResult>> {
    validateChildJoin(joinName);
    return this.createChildFor<TPayload, TResult>(
      undefined,
      parent,
      workerId,
      joinName,
      name,
      type,
      payload,
      options,
    );
  }

  private async createChildFor<TPayload extends Json, TResult extends Json = Json>(
    sink: WorkerLogSink | undefined,
    parent: ClaimedTask,
    workerId: string,
    joinName: string | undefined,
    name: string,
    type: string,
    payload: TPayload,
    options: NamedChildTaskOptions = {},
  ): Promise<CreateChildResult<TResult>> {
    const snapshot = this.modules.childTasks.validateChild(workerId, name, options, joinName);
    const encoded = encodePayload(type, payload);
    const childOptions = checkedOptions(snapshot, `Child options of task type ${type}`);
    await this.checkSchema();
    return this.modules.childTasks.createChild<TResult>(
      parent,
      workerId,
      name,
      type,
      encoded,
      childOptions,
      sink,
      joinName,
    );
  }

  createChildren<TResult extends Record<string, Json> = Record<string, Json>>(
    parent: ClaimedTask,
    workerId: string,
    children: readonly ChildTaskRequest[],
  ): Promise<CreateChildrenResult<ChildOutcomes<TResult>>> {
    return this.createChildrenFor<TResult>(undefined, parent, workerId, undefined, children);
  }

  async createChildrenIn<TResult extends Record<string, Json> = Record<string, Json>>(
    parent: ClaimedTask,
    workerId: string,
    joinName: string,
    children: readonly NamedChildTaskRequest[],
  ): Promise<CreateChildrenResult<ChildOutcomes<TResult>>> {
    validateChildJoin(joinName, children);
    return this.createChildrenFor<TResult>(undefined, parent, workerId, joinName, children);
  }

  private async createChildrenFor<TResult extends Record<string, Json> = Record<string, Json>>(
    sink: WorkerLogSink | undefined,
    parent: ClaimedTask,
    workerId: string,
    joinName: string | undefined,
    children: readonly NamedChildTaskRequest[],
  ): Promise<CreateChildrenResult<ChildOutcomes<TResult>>> {
    const encoded = this.modules.childTasks.encodeChildren(parent, workerId, children, joinName);
    await this.checkSchema();
    return this.modules.childTasks.createChildren<TResult>(
      parent,
      workerId,
      encoded,
      sink,
      joinName,
    );
  }

  createChildrenAll<TResult extends Record<string, Json> = Record<string, Json>>(
    parent: ClaimedTask,
    workerId: string,
    children: readonly ChildTaskRequest[],
  ): Promise<CreateChildrenResult<TResult>> {
    return this.createChildrenAllFor<TResult>(undefined, parent, workerId, undefined, children);
  }

  async createChildrenAllIn<TResult extends Record<string, Json> = Record<string, Json>>(
    parent: ClaimedTask,
    workerId: string,
    joinName: string,
    children: readonly NamedChildTaskRequest[],
  ): Promise<CreateChildrenResult<TResult>> {
    validateChildJoin(joinName, children);
    return this.createChildrenAllFor<TResult>(undefined, parent, workerId, joinName, children);
  }

  private async createChildrenAllFor<TResult extends Record<string, Json> = Record<string, Json>>(
    sink: WorkerLogSink | undefined,
    parent: ClaimedTask,
    workerId: string,
    joinName: string | undefined,
    children: readonly NamedChildTaskRequest[],
  ): Promise<CreateChildrenResult<TResult>> {
    const encoded = this.modules.childTasks.encodeChildren(parent, workerId, children, joinName);
    await this.checkSchema();
    return this.modules.childTasks.createChildrenAll<TResult>(
      parent,
      workerId,
      encoded,
      sink,
      joinName,
    );
  }

  complete<TResult extends Json>(
    task: ClaimedTask,
    workerId: string,
    result: TResult,
  ): Promise<boolean> {
    return this.completeFor(undefined, task, workerId, result);
  }

  private async completeFor<TResult extends Json>(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
    result: TResult,
  ): Promise<boolean> {
    const encoded = encodeResult(task, result);
    await this.checkSchema();
    return this.modules.claimLeaseFence.complete(
      task,
      workerId,
      result,
      () => this.modules.enqueueContracts.validateResult(task, encoded),
      sink,
    );
  }

  /**
   * Completes a fast-tier attempt and claims up to `claim.limit` replacements from `claim.queue` in
   * the same round trip (ADR 0077). Rejects with `FastTierUnsupportedError` when that queue is
   * full-tier. Concurrent calls from one worker for one queue share one statement.
   */
  completeAndClaim<TResult extends Json, TPayload extends Json = Json>(
    task: ClaimedTask,
    workerId: string,
    result: TResult,
    claim: CompletionClaim,
  ): Promise<CompletionClaimResult<TPayload>> {
    return this.completeAndClaimFor<TResult, TPayload>(undefined, task, workerId, result, claim);
  }

  private async completeAndClaimFor<TResult extends Json, TPayload extends Json = Json>(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
    result: TResult,
    claim: CompletionClaim,
  ): Promise<CompletionClaimResult<TPayload>> {
    const encoded = encodeResult(task, result);
    await this.checkSchema();
    const serialized = await this.modules.enqueueContracts.validateResult(task, encoded);
    return (await this.modules.claimLeaseFence.completeAndClaim(
      task,
      workerId,
      serialized,
      claim,
      sink,
    )) as CompletionClaimResult<TPayload>;
  }

  /**
   * Claims up to `limit` tasks from a fast-tier queue. Rejects with `FastTierUnsupportedError` when
   * the queue is full-tier; `claimMany` claims from either tier.
   */
  claimFast<TPayload extends Json = Json>(
    workerId: string,
    limit: number,
    options: ClaimOptions = {},
  ): Promise<ClaimedTask<TPayload>[]> {
    return this.claimFastFor<TPayload>(undefined, workerId, limit, options);
  }

  private async claimFastFor<TPayload extends Json = Json>(
    sink: WorkerLogSink | undefined,
    workerId: string,
    limit: number,
    options: ClaimOptions = {},
  ): Promise<ClaimedTask<TPayload>[]> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.claimFast<TPayload>(workerId, limit, options, sink);
  }

  /**
   * @internal Runs one built-in operation with the log sink of a worker (ADR 0131 section 1). The
   * worker calls it only while the method on this object is the method of `Queue.prototype`. `this`
   * is this object, so a subclass keeps its private fields and its instance state.
   */
  [workerOperation](
    sink: WorkerLogSink,
    name: WorkerOperationName,
    args: readonly unknown[],
  ): Promise<unknown> {
    const a = args as never;
    switch (name) {
      case "acknowledgeCancel":
        return this.acknowledgeCancelFor(sink, ...(a as Parameters<Queue["acknowledgeCancel"]>));
      case "addToTaskGroupAsMember":
        return this.addToTaskGroupAsMemberFor(
          sink,
          ...(a as Parameters<Queue["addToTaskGroupAsMember"]>),
        );
      case "claim":
        return this.claimFor(sink, ...(a as Parameters<Queue["claim"]>));
      case "claimFast":
        return this.claimFastFor(sink, ...(a as Parameters<Queue["claimFast"]>));
      case "claimMany":
        return this.claimManyFor(sink, ...(a as Parameters<Queue["claimMany"]>));
      case "complete":
        return this.completeFor(sink, ...(a as Parameters<Queue["complete"]>));
      case "completeAndClaim":
        return this.completeAndClaimFor(sink, ...(a as Parameters<Queue["completeAndClaim"]>));
      case "createChild": {
        const [parent, workerId, ...request] = a as Parameters<Queue["createChild"]>;
        return this.createChildFor(sink, parent, workerId, undefined, ...request);
      }
      case "createChildren": {
        const [parent, workerId, children] = a as Parameters<Queue["createChildren"]>;
        return this.createChildrenFor(sink, parent, workerId, undefined, children);
      }
      case "createChildrenAll": {
        const [parent, workerId, children] = a as Parameters<Queue["createChildrenAll"]>;
        return this.createChildrenAllFor(sink, parent, workerId, undefined, children);
      }
      case "createChildIn":
        return this.createChildFor(sink, ...(a as Parameters<Queue["createChildIn"]>));
      case "createChildrenIn":
        return this.createChildrenFor(sink, ...(a as Parameters<Queue["createChildrenIn"]>));
      case "createChildrenAllIn":
        return this.createChildrenAllFor(sink, ...(a as Parameters<Queue["createChildrenAllIn"]>));
      case "deregisterWorker":
        return this.deregisterWorkerFor(sink, ...(a as Parameters<Queue["deregisterWorker"]>));
      case "expireOwned":
        return this.expireOwnedFor(sink, ...(a as Parameters<Queue["expireOwned"]>));
      case "fail":
        return this.failFor(sink, ...(a as Parameters<Queue["fail"]>));
      case "fireDueSchedules":
        return this.fireDueSchedulesFor(sink, ...(a as Parameters<Queue["fireDueSchedules"]>));
      case "heartbeatMany":
        return this.heartbeatManyFor(sink, ...(a as Parameters<Queue["heartbeatMany"]>));
      case "heartbeatStatus":
        return this.heartbeatStatusFor(sink, ...(a as Parameters<Queue["heartbeatStatus"]>));
      case "pruneWorkerRegistry":
        return this.pruneWorkerRegistryFor(
          sink,
          ...(a as Parameters<Queue["pruneWorkerRegistry"]>),
        );
      case "recoverExpired":
        return this.recoverExpiredFor(sink, ...(a as Parameters<Queue["recoverExpired"]>));
      case "releaseOwned":
        return this.releaseOwnedFor(sink, ...(a as Parameters<Queue["releaseOwned"]>));
      case "runMaintenance":
        return this.runMaintenanceFor(sink, ...(a as Parameters<Queue["runMaintenance"]>));
      case "saveCheckpoint":
        return this.saveCheckpointFor(sink, ...(a as Parameters<Queue["saveCheckpoint"]>));
      case "scheduleWait":
        return this.scheduleWaitFor(sink, ...(a as Parameters<Queue["scheduleWait"]>));
      case "tick":
        return this.tickFor(sink, ...(a as Parameters<Queue["tick"]>));
      case "updateProgress":
        return this.updateProgressFor(sink, ...(a as Parameters<Queue["updateProgress"]>));
    }
  }

  async [workerQueueTierRead](queueName: string): Promise<boolean> {
    await this.checkSchema();
    return (await this.modules.queueAdministration.queueTier(queueName)) === "fast";
  }

  [workerCompletionPrepare](
    task: ClaimedTask,
    workerId: string,
    result: Json,
  ): Promise<(claim?: CompletionClaim) => Promise<CompletionClaimResult>> {
    return this[workerCompletionPrepareFor](undefined, task, workerId, result);
  }

  /**
   * @internal The completion of a worker, whose records go to the log sink of that worker. The
   * worker gives each completion method that the application replaced in `writes`. The ordinary
   * write and the fused write select their method independently, and the fallback after a tier
   * change uses the ordinary write.
   */
  async [workerCompletionPrepareFor](
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
    result: Json,
    writes: WorkerCompletionWrites = {},
  ): Promise<(claim?: CompletionClaim) => Promise<CompletionClaimResult>> {
    // The validation is the responsibility of the handler, also when an override writes.
    const encoded = encodeResult(task, result);
    await this.checkSchema();
    const serialized = await this.modules.enqueueContracts.validateResult(task, encoded);
    const replacedComplete = writes.complete;
    const replacedCompleteAndClaim = writes.completeAndClaim;
    // Each call of an override gets a deeply frozen copy of the checked text. A `super` call with
    // that copy stores the checked text without a second encoding, so a `toJSON` of the handler
    // result runs one time only, and a deep result does not exceed the call stack there.
    const complete = async (): Promise<CompletionClaimResult> => ({
      accepted:
        replacedComplete === undefined
          ? await this.modules.claimLeaseFence.complete(
              task,
              workerId,
              result,
              async () => serialized,
              sink,
            )
          : await replacedComplete(copyOfEncoded(encoded)),
      claimed: [],
    });
    return async (claim) => {
      if (claim === undefined) return complete();
      try {
        return replacedCompleteAndClaim === undefined
          ? await this.modules.claimLeaseFence.completeAndClaim(
              task,
              workerId,
              serialized,
              claim,
              sink,
            )
          : await replacedCompleteAndClaim(claim, copyOfEncoded(encoded));
      } catch (error) {
        if (!(error instanceof FastTierUnsupportedError)) throw error;
        return complete();
      }
    };
  }

  [workerHeartbeatReservationProblem](): string | undefined {
    return heartbeatReservationProblem(this.database);
  }

  [workerStatementPoolCapacity](): number | undefined {
    return statementPoolCapacity(this.database);
  }

  [workerListenerPoolMaxSize](): number | undefined {
    return listenerPoolMaxSize(this.database);
  }

  [workerHeartbeatReservation](heartbeatMs: number): WorkerHeartbeatChannel | undefined {
    const connection = holdHeartbeatConnection(this.database, heartbeatMs);
    if (connection === undefined) return undefined;
    const compatibility = this.moduleState.compatibility;
    // Every worker on the pool renews through one transaction for each round of the shared
    // connection, so this round sends its batches to the connection instead of statements.
    const renew = async (
      sink: WorkerLogSink | undefined,
      tasks: readonly ClaimedTask[],
      workerId: string,
      leaseMs: number,
      timeoutMs: number,
    ): Promise<Map<string, HeartbeatBatchStatus>> => {
      if (tasks.length === 0) return new Map<string, HeartbeatBatchStatus>();
      const rows = await connection.renew(timeoutMs, () =>
        heartbeatLeaseBatches(tasks, leaseMs).map((leases) => ({ workerId, leases })),
      );
      const statuses = new Map<string, HeartbeatBatchStatus>(
        rows.map((row) => [row.task_id, row.status]),
      );
      reportHeartbeatStatuses(tasks, workerId, statuses, sink);
      return statuses;
    };
    const heartbeatMany: WorkerHeartbeatChannel["heartbeatMany"] = (
      tasks,
      workerId,
      leaseMs,
      timeoutMs,
    ) => renew(undefined, tasks, workerId, leaseMs, timeoutMs);
    return {
      pool: describePool(this.database),
      reserve: () => connection.reserve(),
      usable: () => connection.usable(),
      onReady: (listener) => connection.onReady(listener),
      ready: (timeoutMs, signal) => connection.ready(timeoutMs, signal),
      async checkReadiness(timeoutMs, signal) {
        const deadline = monotonicNow() + timeoutMs;
        if (!(await connection.ready(timeoutMs, signal))) {
          return signal?.aborted === true
            ? { step: "stopped" }
            : { step: "heartbeat", reason: "timeout" };
        }
        let borrowed: Awaited<ReturnType<typeof connection.borrow>>;
        try {
          borrowed = await connection.borrow(deadline - monotonicNow(), signal, (client) =>
            compatibility.assert(client, "worker"),
          );
        } catch (error) {
          // A schema verdict is not a connection budget problem, so it reaches the caller as is.
          if (error instanceof SchemaCompatibilityError) throw error;
          return { step: "ordinary", reason: "error", cause: error };
        }
        if (borrowed === "aborted") return { step: "stopped" };
        if (borrowed === "timeout") return { step: "ordinary", reason: "timeout" };
        return undefined;
      },
      heartbeatMany,
      // A heartbeatMany that the caller replaced on the channel runs instead, without the sink.
      heartbeatManyFor(sink, tasks, workerId, leaseMs, timeoutMs) {
        return this.heartbeatMany === heartbeatMany
          ? renew(sink, tasks, workerId, leaseMs, timeoutMs)
          : this.heartbeatMany(tasks, workerId, leaseMs, timeoutMs);
      },
      close: () => connection.close(),
    };
  }

  /** Seed immutable JSON Schema contracts and the application-selected current versions. */
  async syncContracts(): Promise<void> {
    // Refuse a contract definition that JSON would change before the compatibility check.
    const definitions = this.modules.enqueueContracts.encodeContracts();
    await this.checkSchema();
    return this.modules.enqueueContracts.syncContracts(definitions);
  }

  fail(
    task: ClaimedTask,
    workerId: string,
    error: unknown,
    retryDelayMs?: number,
  ): Promise<
    | "ready"
    | "scheduled"
    | "failed"
    | "cancel_requested"
    | "deadline_exceeded"
    | "timeout_exceeded"
    | "stale"
  > {
    return this.failFor(undefined, task, workerId, error, retryDelayMs);
  }

  private async failFor(
    sink: WorkerLogSink | undefined,
    task: ClaimedTask,
    workerId: string,
    error: unknown,
    retryDelayMs?: number,
  ): Promise<FailureStatus> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.fail(task, workerId, error, retryDelayMs, sink);
  }

  recoverExpired(limit = 100, retryDelayMs?: number): Promise<number> {
    return this.recoverExpiredFor(undefined, limit, retryDelayMs);
  }

  private async recoverExpiredFor(
    sink: WorkerLogSink | undefined,
    limit = 100,
    retryDelayMs?: number,
  ): Promise<number> {
    await this.checkSchema();
    return this.modules.claimLeaseFence.recoverExpired(limit, retryDelayMs, sink);
  }

  async health(): Promise<QueueHealth> {
    await this.checkSchema();
    return this.modules.operatorReads.health();
  }

  /** Read the per-queue live pressure used by OpenTelemetry observable instruments. */
  async queueMetricSnapshot(): Promise<QueueMetricSnapshot[]> {
    await this.checkSchema();
    return this.modules.operatorReads.queueMetricSnapshot();
  }

  async budgetMetricSnapshot(): Promise<BudgetMetricSnapshot[]> {
    await this.checkSchema();
    return this.modules.operatorReads.budgetMetricSnapshot();
  }
}
