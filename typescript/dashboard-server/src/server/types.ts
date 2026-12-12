import type {
  CancelStatus,
  HumanWaitCompletionStatus,
  Json,
  TaskState,
  MaintenancePolicyDefinition,
  MaintenancePolicySetting,
  RetentionPolicyDefinition,
  RetentionPolicySetting,
  SignalDeliveryStatus,
} from "@stablemates/workhorse";
import type {
  DashboardDemoFeature,
  DashboardDemoTaskKind,
  DashboardDemoScenario,
  DashboardDurabilityPlan,
  DashboardRedriveCursor,
  DashboardRedriveStatus,
  DashboardQueueTier,
  DashboardRunNowStatus,
  DashboardSetQueueTierStatus,
  DashboardTaskGroup,
} from "../wire.js";

export interface DashboardAuditContext {
  actor: string;
  reason: string;
  requestId: string;
  occurredAt?: string;
}

export interface DashboardCancellationAuditContext extends Omit<DashboardAuditContext, "reason"> {
  reason: string | null;
}

/**
 * What PostgreSQL did with one demonstration enqueue.
 *
 * `accepted` means a new task identity was inserted; `replayed` means a retained coalescing key
 * resolved the request to the task an identical earlier request accepted, so no new task exists.
 * A host that does not track the distinction may omit it.
 */
export type DashboardEnqueueTestOutcome = "accepted" | "replayed";

export interface DashboardEnqueueTestResult {
  taskId: string;
  outcome?: DashboardEnqueueTestOutcome;
}

export interface DashboardOperator {
  mode: "read-only" | "writable";
  enqueueTest?: (
    kind: DashboardDemoTaskKind,
    audit: DashboardAuditContext,
    scenario?: DashboardDemoScenario,
    priority?: number,
    feature?: DashboardDemoFeature,
  ) => Promise<DashboardEnqueueTestResult>;
}

export interface DashboardScheduleController {
  setSchedulePaused?: (
    namespace: string,
    name: string,
    paused: boolean,
    audit: DashboardAuditContext,
  ) => Promise<{ paused: boolean }>;
}

export interface DashboardQueueController {
  setQueuePaused?: (
    queueName: string,
    paused: boolean,
    audit: DashboardAuditContext,
  ) => Promise<{ paused: boolean }>;
  purgeQueue?: (
    queueName: string,
    audit: DashboardAuditContext,
  ) => Promise<{ deletedCount: number }>;
  setQueueTier?: (
    queueName: string,
    tier: DashboardQueueTier,
    audit: DashboardAuditContext,
  ) => Promise<DashboardSetQueueTierResult>;
  setQueueHistory?: (
    queueName: string,
    settings: DashboardQueueHistoryChange,
    audit: DashboardAuditContext,
  ) => Promise<DashboardQueueHistoryResult>;
}

/** The tier a switch reports. `tier` is the new tier, or null when a guard refused the switch. */
export interface DashboardSetQueueTierResult {
  status: DashboardSetQueueTierStatus;
  tier: DashboardQueueTier | null;
}

/** The history settings one change names. An absent setting keeps its value. */
export interface DashboardQueueHistoryChange {
  recordAttempts?: boolean;
  recordClaims?: boolean;
}

/** Both history settings of a queue after a change. */
export interface DashboardQueueHistoryResult {
  recordAttempts: boolean;
  recordClaims: boolean;
}

export interface DashboardCancelTaskResult {
  status: CancelStatus;
  taskId: string;
  state: TaskState | null;
  currentAttempt: number | null;
  requestedAt: string | null;
  requestedBy: string | null;
  reason: string | null;
  finishedAt: string | null;
}

export interface DashboardRunNowResult {
  status: DashboardRunNowStatus;
  id: string;
  state: string | null;
  runAt: string | null;
}

type DashboardSignalDeliveryStatus = SignalDeliveryStatus | "conflict";

export interface DashboardSignalTaskResult {
  status: DashboardSignalDeliveryStatus;
  taskId: string;
  name: string;
  payload: Json | null;
  deliveredAt: string | null;
  deliveredBy: string | null;
}

export interface DashboardCompleteHumanWaitResult {
  status: HumanWaitCompletionStatus;
  taskId: string;
  name: string;
  result: Json | null;
  completedAt: string | null;
  completedBy: string | null;
}

/** What PostgreSQL did with one dead letter, projected for the wire. */
export interface DashboardRedriveResult {
  status: DashboardRedriveStatus;
  sourceTaskId: string;
  targetTaskId: string | null;
  sourceState: TaskState | null;
  targetState: TaskState | null;
  requestedAt: string | null;
}

/**
 * Which dead letters a filtered redrive selects.
 *
 * The fields are the dead-letter view's own filters, so an operator redrives exactly the selection
 * they are looking at. A null or empty field is not a filter, and every supplied tag must be
 * present on a task for it to be selected.
 */
export interface DashboardRedriveFilter {
  queue: string | null;
  taskType: string | null;
  tags: readonly string[];
}

/** One bounded page of a filtered redrive, oldest failure first. */
export interface DashboardRedriveBatch {
  results: DashboardRedriveResult[];
  /**
   * Where the next page of the same filter starts, or null when the selection is exhausted.
   *
   * Redriving a dead letter leaves the source failed, so the same filter selects it again. Only
   * continuing from this cursor advances through a backlog; repeating the request without one
   * would redrive the same page a second time.
   */
  nextCursor: DashboardRedriveCursor | null;
}

export interface DashboardTaskController {
  runTaskNow?: (taskId: string, audit: DashboardAuditContext) => Promise<DashboardRunNowResult>;
  cancelTask?: (
    taskId: string,
    audit: DashboardCancellationAuditContext,
  ) => Promise<DashboardCancelTaskResult>;
  signalTask?: (
    taskId: string,
    name: string,
    payload: Json,
    idempotencyKey: string,
    audit: DashboardAuditContext,
  ) => Promise<DashboardSignalTaskResult>;
  completeHumanWait?: (
    taskId: string,
    name: string,
    result: Json,
    idempotencyKey: string,
    audit: DashboardAuditContext,
  ) => Promise<DashboardCompleteHumanWaitResult>;
  /**
   * Enqueue one retained terminal failure again as a fresh task.
   *
   * The source failure is never edited, so the result names both identities and the operator can
   * follow the audited lineage edge PostgreSQL wrote between them.
   */
  redriveTask?: (taskId: string, audit: DashboardAuditContext) => Promise<DashboardRedriveResult>;
  previewRedriveDeadLetters?: DashboardTaskController["redriveDeadLetters"];
  /** Redrive a bounded page of the dead letters one filter selects. */
  redriveDeadLetters?: (
    filter: DashboardRedriveFilter,
    limit: number,
    cursor: DashboardRedriveCursor | null,
    audit: DashboardAuditContext,
  ) => Promise<DashboardRedriveBatch>;
  /**
   * Cancel one task group through `Admin.cancelTaskGroup`: seal it and cancel each member task that
   * is not terminal. Returns the group snapshot, or null when the group does not exist.
   */
  cancelTaskGroup?: (
    groupId: string,
    audit: DashboardAuditContext,
  ) => Promise<DashboardTaskGroup | null>;
}

/**
 * Operator control over the worker fleet.
 *
 * Worker identity and runtime state are read through `workhorse.dashboard_worker_registry_v1`
 * relation, so the dashboard reports every live worker whether or not it shares a process with
 * the host application. This controller exists only so the host can wrap the pause mutation in
 * its own audit and authorization; omit it for a read-only deployment.
 */
export interface DashboardWorkerController {
  setWorkerPaused?: (
    workerId: string,
    paused: boolean,
    audit: DashboardAuditContext,
  ) => Promise<{ paused: boolean }>;
}

/**
 * Changes the retention and maintenance policies for the Settings page. To store the audit of each
 * change, give it to the matching `Queue` method as the `audit` option, for example
 * `queue.overrideRetentionPolicy(definition, { audit })`. The Settings page then shows the actor
 * and the reason as the last change of each changed setting.
 */
export interface DashboardSettingsController {
  overrideMaintenancePolicy(
    definition: Partial<MaintenancePolicyDefinition>,
    audit: DashboardAuditContext,
  ): Promise<void>;
  revertMaintenancePolicy(
    settings: readonly MaintenancePolicySetting[],
    audit: DashboardAuditContext,
  ): Promise<void>;
  overrideRetentionPolicy(
    definition: Partial<RetentionPolicyDefinition>,
    audit: DashboardAuditContext,
  ): Promise<void>;
  revertRetentionPolicy(
    settings: readonly RetentionPolicySetting[],
    audit: DashboardAuditContext,
  ): Promise<void>;
}

export interface DashboardDurabilityProjector {
  (type: string, payload: unknown): DashboardDurabilityPlan | null;
  /**
   * Top-level payload keys this projector reads, if it reads only a few.
   *
   * A task listing has to hand the projector each task's payload before it can report durable
   * progress, and a payload may be as large as a megabyte. A projector that names its keys receives
   * only those; one that names none receives the whole redacted payload, as it always has.
   */
  payloadKeys?: readonly string[];
}
