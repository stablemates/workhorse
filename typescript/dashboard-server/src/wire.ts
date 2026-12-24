import type {
  CancelStatus,
  MaintenancePolicy,
  MaintenancePolicySetting,
  RedriveStatus,
  Queue,
  QueueHealth,
  QueueHealthReason,
  RetentionPolicy,
  RetentionPolicySetting,
  RetryPolicy,
  TaskState,
} from "@stablemates/workhorse";

/**
 * The last operator change of one policy setting, from `operator_audit` of its policy table.
 *
 * An override describes an operator value, and a revert describes the return to the application
 * value. The raw request ID is never stored: the change carries its preview, digest, and length.
 */
export interface DashboardPolicyChange {
  action: "override" | "revert";
  actor: string;
  reason: string;
  requestIdPreview: string;
  requestIdDigest: string;
  requestIdLength: number;
  changedAt: string;
}

/**
 * The last audited operator change of each setting of a policy, keyed by setting.
 *
 * A setting appears only when an audited change describes its current source: an override of an
 * operator value, or a revert to the application value. The provenance of the setting keeps its
 * shape, so this is a separate key.
 */
export type DashboardPolicyChanges<TSetting extends string> = Partial<
  Record<TSetting, DashboardPolicyChange>
>;

export type DashboardMaintenancePolicy = Omit<MaintenancePolicy, "updatedAt"> & {
  lastChanges: DashboardPolicyChanges<MaintenancePolicySetting>;
  updatedAt: string;
};

export type DashboardRetentionPolicy = Omit<RetentionPolicy, "updatedAt"> & {
  lastChanges: DashboardPolicyChanges<RetentionPolicySetting>;
  updatedAt: string;
};

export type DashboardDependencyHealth = QueueHealth["dependencies"];
export type DashboardChildHealth = QueueHealth["children"];
export type DashboardExternalWaitHealth = QueueHealth["externalWaits"];

export interface DashboardSettingsPage {
  capturedAt: string;
  editable: boolean;
  maintenance: DashboardMaintenancePolicy;
  retention: DashboardRetentionPolicy;
  recommendationInputs: {
    reasons: QueueHealthReason[];
    statistics: {
      rolledUpThrough: string;
      lagMs: number;
      lastRunAt: string | null;
    };
    defaultHistoryRows: { taskEvents: number; attemptHistory: number };
    defaultHistoryRowsCapped: { taskEvents: boolean; attemptHistory: boolean };
    enqueueRate: { tasks: number; windowMs: number };
  };
  workers: Array<{
    id: string;
    workerName?: string | null;
    /** First configured queue, retained for dashboard v1 compatibility. */
    queue: string;
    queues: string[];
    concurrency: number;
    leaseMs: number | null;
    heartbeatMs: number | null;
    pollMs: number | null;
    maintenanceIntervalMs: number | null;
    maintenanceRoutinePollMs: number | null;
    registryIntervalMs: number | null;
    lastSeenAt: string;
  }>;
}

export interface DashboardDurabilityPlan {
  source: string;
  scenario: string;
  label: string;
  description: string;
  steps: Array<{ name: string; label: string; description: string }>;
  persistentFailure: {
    afterStepIndex: number;
    afterStepName: string;
    beforeStepName: string;
    reason: string;
  } | null;
}

/**
 * Safe deduplication evidence recorded by PostgreSQL on the single initial `enqueued` event.
 *
 * The raw idempotency key is never stored on the event and therefore never reaches the dashboard.
 * Only a digest, the key length, the retained scope, and the retention window are available, which
 * is enough to explain why a repeated submission reused this identity without publishing a caller
 * secret to every dashboard reader. The event's own `key_preview` is deliberately not read: for a
 * short key that preview is the entire key, so surfacing it would leak the secret it truncates.
 */
export interface DashboardIdempotencyEvidence {
  scope: string;
  keyDigest: string;
  keyLength: number;
  ttlMs: number;
  expiresAt: string | null;
  requestDigest: string;
}

/** @deprecated Renamed to `DashboardIdempotencyEvidence`. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export type IdempotencyEvidence = DashboardIdempotencyEvidence;

/**
 * Detail keys this dashboard reads from `enqueued` `details.idempotency`. A raw key is deliberately
 * absent, and so is `key_preview`, which is only a prefix and therefore reproduces short keys whole.
 */
const idempotencyDetailKeys = [
  "scope",
  "key_digest",
  "key_length",
  "ttl_ms",
  "expires_at",
  "request_digest",
] as const;

function stringDetail(details: Record<string, unknown>, key: string): string | null {
  const value = details[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberDetail(details: Record<string, unknown>, key: string): number | null {
  const value = details[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Read the safe deduplication evidence from one recorded task event.
 *
 * Returns null for every event that is not the initial `enqueued` event and for every `enqueued`
 * event that carries no idempotency metadata, so an unkeyed task produces no idempotency surface at
 * all. A structurally incomplete record is also treated as absent rather than partially rendered,
 * because a half-populated claim about deduplication would be worse than saying nothing.
 */
export function readDashboardIdempotencyEvidence(event: {
  type: string;
  details: unknown;
}): DashboardIdempotencyEvidence | null {
  if (event.type !== "enqueued") return null;
  const details = event.details;
  if (!details || typeof details !== "object") return null;
  const raw = (details as Record<string, unknown>).idempotency;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const scope = stringDetail(record, "scope");
  const keyDigest = stringDetail(record, "key_digest");
  const requestDigest = stringDetail(record, "request_digest");
  const keyLength = numberDetail(record, "key_length");
  const ttlMs = numberDetail(record, "ttl_ms");
  if (
    scope === null ||
    keyDigest === null ||
    requestDigest === null ||
    keyLength === null ||
    ttlMs === null
  ) {
    return null;
  }
  return {
    scope,
    keyDigest,
    keyLength,
    ttlMs,
    expiresAt: stringDetail(record, "expires_at"),
    requestDigest,
  };
}

/** True when any of a task's recorded events carries safe deduplication evidence. */
export function hasDashboardIdempotencyEvidence(
  events: ReadonlyArray<{ type: string; details: unknown }>,
): boolean {
  return events.some((event) => readDashboardIdempotencyEvidence(event) !== null);
}

/** @deprecated Renamed to `readDashboardIdempotencyEvidence`. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export function readIdempotencyEvidence(event: {
  type: string;
  details: unknown;
}): DashboardIdempotencyEvidence | null {
  return readDashboardIdempotencyEvidence(event);
}

/** @deprecated Renamed to `hasDashboardIdempotencyEvidence`. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export function hasIdempotencyEvidence(
  events: ReadonlyArray<{ type: string; details: unknown }>,
): boolean {
  return hasDashboardIdempotencyEvidence(events);
}

/** Detail keys the dashboard is allowed to read. Exported so tests can pin the safe surface. */
export const dashboardIdempotencyEventDetailKeys: readonly string[] = idempotencyDetailKeys;

/** @deprecated Renamed to `dashboardIdempotencyEventDetailKeys`. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export const idempotencyEventDetailKeys: readonly string[] = idempotencyDetailKeys;

/**
 * Cooperative cancellation recorded against one live task.
 *
 * A request is only ever a request. PostgreSQL removes a scheduled or ready task from dispatch
 * immediately, so that cancellation is already final when the call returns. An active task keeps
 * running until its handler observes the abort signal, so the request is stored beside the live
 * runtime row and the task stays active until the handler stops.
 */
export interface DashboardCancellationRequest {
  requestedAt: string;
  requestedBy: string | null;
  reason: string | null;
}

/** Terminal states a task can hold. Cancellation is never folded into failure. */
export type DashboardTerminalState = "succeeded" | "failed" | "canceled";

/** Every lifecycle state the demo read model can project for one task. */
export type DashboardLifecycleState =
  | "scheduled"
  | "ready"
  | "active"
  | DashboardTerminalState
  | "unknown";

/**
 * Statuses `Queue.cancel` can report, named so the demo never invents its own vocabulary.
 *
 * This is `CancelStatus` itself rather than a hand-copied union, so the two cannot drift. The
 * `dashboard/v1` contract names the same shape `DashboardCancelStatus`, because every `$defs` key
 * carries that prefix.
 */
export type DashboardCancelStatus = CancelStatus;

/**
 * Statuses the run-now mutation can report. Mirrors the server contract rather than inventing a
 * dashboard-only vocabulary, exactly as `DashboardCancelStatus` mirrors `Queue.cancel`.
 */
export type DashboardRunNowStatus =
  | "released"
  | "already_ready"
  | "not_scheduled"
  | "waiting"
  | "not_found";

/** A queue's storage tier (ADR 0077). */
export type DashboardQueueTier = "fast" | "full";

/**
 * What one tier switch reported.
 *
 * `set` means the queue is now on the requested tier. Each other status names the guard of
 * `set_queue_tier_v1` that refused the switch: the queue still holds a live task, or a fast switch
 * met a concurrency policy or a rate-limit policy. A refused switch changes nothing.
 */
export type DashboardSetQueueTierStatus =
  | "set"
  | "live_tasks"
  | "concurrency_policy"
  | "rate_limit_policy";

/**
 * Statuses the redrive mutations report. `RedriveStatus` itself rather than a hand-copied union, so
 * the dashboard vocabulary and the one `Admin.redrive` reports cannot drift, exactly as
 * `DashboardCancelStatus` is `CancelStatus`.
 */
export type DashboardRedriveStatus = RedriveStatus;

/**
 * Opaque continuation state for a filtered redrive, as PostgreSQL returned it.
 *
 * It crosses to the browser because only a caller that sends the previous page's cursor back
 * advances through a backlog: redriving a dead letter leaves its source failed, so the same filter
 * selects the same page again.
 */
export interface DashboardRedriveCursor {
  finishedAt: string;
  taskId: string;
}

export interface DashboardQueueRow {
  queue: string;
  state: string;
  count: number;
  oldestMs: number | null;
}

/** Bounded queue admission facts from `Queue.health()`. Raw concurrency keys are never included. */
export interface DashboardConcurrencyPolicySummary {
  namespace: string;
  maxActive: number;
  /**
   * Whether the counts below were measured, or are placeholders no view may render.
   *
   * Queue and system rows are built from `Queue.health()` and are always measured. Task detail
   * reads its own queue's ceiling exactly and can still lack utilization for it: `health()` samples
   * a bounded number of policies, and a settled task is not measured at all. An unmeasured queue is
   * not an idle one, so when this is false `active`, `available`, `blockedReady`, `saturatedKeys`,
   * and `highestKeyActive` carry no meaning.
   */
  utilizationKnown: boolean;
  active: number;
  available: number;
  blockedReady: number;
  maxActivePerKey: number | null;
  saturatedKeys: number;
  highestKeyActive: number;
}

type QueueConcurrencyPolicy = Awaited<
  ReturnType<Queue["health"]>
>["concurrencyPolicies"]["policies"][number];

/** Remove the queue join key while retaining only bounded aggregate policy facts for one row. */
export function dashboardConcurrencyPolicySummary(
  policy: QueueConcurrencyPolicy,
): DashboardConcurrencyPolicySummary {
  return {
    namespace: policy.namespace,
    maxActive: Number(policy.maxActive),
    utilizationKnown: true,
    active: Number(policy.active),
    available: Number(policy.available),
    blockedReady: Number(policy.blockedReady),
    maxActivePerKey: policy.maxActivePerKey === null ? null : Number(policy.maxActivePerKey),
    saturatedKeys: Number(policy.saturatedKeys),
    highestKeyActive: Number(policy.highestKeyActive),
  };
}

/** Bounded queue rate-limit facts from `Queue.health()`. Raw concurrency keys are never included. */
export interface DashboardRateLimitPolicySummary {
  namespace: string;
  rate: { limit: number; intervalMs: number; burst: number };
  perKey: { limit: number; intervalMs: number; burst: number } | null;
  availableTokens: number;
  throttledReady: number;
  throttledKeys: number;
  nextEligibleAt: string | null;
}

type QueueRateLimitPolicy = Awaited<
  ReturnType<Queue["health"]>
>["rateLimitPolicies"]["policies"][number];

export function dashboardRateLimitPolicySummary(
  policy: QueueRateLimitPolicy,
): DashboardRateLimitPolicySummary {
  return {
    namespace: policy.namespace,
    rate: { ...policy.rate },
    perKey: policy.perKey === null ? null : { ...policy.perKey },
    availableTokens: Number(policy.availableTokens),
    throttledReady: Number(policy.throttledReady),
    throttledKeys: Number(policy.throttledKeys),
    nextEligibleAt: policy.nextEligibleAt?.toISOString() ?? null,
  };
}

/** Bounded named-budget facts from `Queue.health()`. Raw concurrency keys are never included. */
export interface DashboardBudgetSummary {
  name: string;
  namespace: string;
  maxActive: number | null;
  rate: { limit: number; intervalMs: number; burst: number } | null;
  active: number;
  /** Refilled tokens, or null when the budget has no rate limit. */
  availableTokens: number | null;
  /** Sampled ready tasks across queues waiting on a saturated budget. Zero when it has room. */
  blockedReady: number;
  saturated: boolean;
  nextEligibleAt: string | null;
}

type QueueBudgetStatus = Awaited<ReturnType<Queue["health"]>>["budgetPolicies"]["budgets"][number];

/** Project one budget observation onto the wire, keeping only bounded aggregate facts. */
export function dashboardBudgetSummary(status: QueueBudgetStatus): DashboardBudgetSummary {
  return {
    name: status.name,
    namespace: status.namespace,
    maxActive: status.maxActive === null ? null : Number(status.maxActive),
    rate: status.rate === null ? null : { ...status.rate },
    active: Number(status.active),
    availableTokens: status.availableTokens === null ? null : Number(status.availableTokens),
    blockedReady: Number(status.blockedReady),
    saturated: status.saturated,
    nextEligibleAt: status.nextEligibleAt?.toISOString() ?? null,
  };
}

export interface DashboardManagedQueueRow {
  queue: string;
  paused: boolean;
  scheduled: number;
  ready: number;
  active: number;
  succeeded: number;
  failed: number;
  /** Operator-canceled tasks. Kept separate from `failed` so a cancellation never reads as a bug. */
  canceled: number;
  terminalCountsApproximate: boolean;
  countAccuracy?: Partial<Record<"succeeded" | "failed" | "canceled", "estimate" | "lowerBound">>;
  concurrencyPolicy: DashboardConcurrencyPolicySummary | null;
  rateLimitPolicy: DashboardRateLimitPolicySummary | null;
  /**
   * The queue's storage tier (ADR 0077). A queue without a control row is on the full tier. Absent
   * when the installed schema predates version 37, which this dashboard still accepts.
   */
  tier?: "fast" | "full";
  /** Whether a fast-tier queue writes attempt history. Absent with `tier`. */
  recordAttempts?: boolean;
  /** Whether a fast-tier queue writes a claimed event per claim. Absent with `tier`. */
  recordClaims?: boolean;
}

export interface DashboardTaskFeatureHints {
  deadlineAt?: string;
  executionTimeoutMs?: number;
  hasConcurrencyKey?: boolean;
  queueMaxActive?: number;
  queueMaxActivePerKey?: number;
  queueRateLimit?: number;
  queueRateIntervalMs?: number;
  queueBurst?: number;
  keyRateLimit?: number;
  keyRateIntervalMs?: number;
  keyBurst?: number;
  budgetName?: string;
  budgetCost?: number;
  budgetMaxActive?: number;
  budgetRateLimit?: number;
  budgetRateIntervalMs?: number;
  budgetBurst?: number;
  cooldownUntil?: string;
  permitName?: string;
  permitBudget?: string;
  permitCost?: number;
  permitWakeAt?: string;
  groupId?: string;
  scheduleName?: string;
  scheduleNamespace?: string;
  hasChildren?: boolean;
  isChild?: boolean;
  hasCheckpoints?: boolean;
  hasDependencies?: boolean;
  hasBatch?: boolean;
  enqueueMode?: "debounce" | "throttle" | "idempotency";
  enqueueWindowMs?: number;
  debounceSchedule?: "reset" | "preserve";
  queuePaused?: boolean;
}

export interface DashboardTaskRow extends Record<string, unknown> {
  featureHints?: DashboardTaskFeatureHints;
  id: string;
  queue: string;
  type: string;
  priority: number;
  state: string;
  /** Why this live task cannot enter dispatch. Null for every non-blocked task. */
  blockedReason: "prerequisite_pending" | null;
  /** Unresolved prerequisite identities which currently keep this task blocked. */
  prerequisiteTaskIds: string[];
  attempt: number;
  maxAttempts: number;
  /** Retry scheduling persisted with the task identity. Null means the default SQL-owned backoff. */
  retryPolicy: RetryPolicy | null;
  tags: string[];
  /**
   * True when the accepted enqueue recorded deduplication evidence. Derived only from the safe
   * metadata on the initial `enqueued` event, so an unkeyed task stays exactly as it was.
   */
  keyed: boolean;
  /** Accepted mode from the initial enqueue event; absent on older dashboard hosts. */
  enqueueMode?: "idempotency" | "debounce" | "throttle" | null;
  /**
   * Cooperative cancellation recorded against this live task, or null when none was requested.
   * A canceled task carries its request on the terminal outcome instead and reports null here.
   */
  cancellation: DashboardCancellationRequest | null;
  runAt: string | null;
  workerId: string | null;
  lastWorkerId: string | null;
  finishedAt: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  durability: { completedSteps: number; totalSteps: number } | null;
  waitName: string | null;
  wakeAt: string | null;
  wait: { name: string; wakeAt: string; mode: "relative" | "absolute" } | null;
  signalWait: DashboardSignalWaitSummary | null;
  humanWait: DashboardTaskRowHumanWait | null;
}

export interface DashboardScheduleRow {
  kind: "user";
  identity: {
    kind: "user";
    namespace: string;
    name: string;
  };
  namespace: string;
  name: string;
  cron: string;
  queue: string;
  type: string;
  /** User-task dispatch priority. System maintenance rows have no queue priority. */
  priority: number;
  /** How Workhorse handles occurrences missed between worker evaluations. */
  catchupPolicy: "skip" | "latest" | "all";
  /** Deployment-declared intent from the most recent namespace synchronization. */
  configuredEnabled: boolean;
  /** Durable operator override. Deployment synchronization never clears it. */
  paused: boolean;
  pausedBy: string | null;
  pausedReason: string | null;
  pausedAt: string | null;
  active: boolean;
  revision: string;
  updatedAt: string;
  /**
   * The retained occurrences of the schedule. The count stops at 1,000. Before schema version 88,
   * the count has no limit.
   */
  occurrenceCount: number;
  /** When the newest occurrence fired. Null before the first occurrence. */
  lastFiredAt: string | null;
  /** Live workers that currently offer this schedule namespace. */
  evaluatorCount: number;
  /**
   * When the last evaluation of a `skip` schedule skipped occurrences. Null before the first skip.
   * Absent when the installed schema predates version 86, which this dashboard still accepts.
   */
  lastSkippedAt?: string | null;
  /**
   * The occurrences that the last skip dropped, from 1 through 10,000; 10,000 means at least
   * 10,000. Absent with `lastSkippedAt`.
   */
  lastSkippedCount?: number | null;
  /** The newest occurrence that the last skip dropped. Absent with `lastSkippedAt`. */
  lastSkippedThrough?: string | null;
  /**
   * The evaluation time of the last schedule pass that failed for this schedule. Null when no pass
   * failed since the last pass that moved its position. Absent when the installed schema predates
   * version 94, which this dashboard still accepts.
   */
  lastErrorAt?: string | null;
  /** The SQLSTATE of that failure. Absent with `lastErrorAt`. */
  lastErrorCode?: string | null;
  /** The message of that failure, at most 1,000 characters. Absent with `lastErrorAt`. */
  lastErrorMessage?: string | null;
  /**
   * True when more than 1,000 occurrences are retained. `occurrenceCount` is then 1,000. Absent
   * when the installed schema predates version 88, which this dashboard still accepts.
   */
  occurrenceCountCapped?: boolean;
}

export interface DashboardMaintenanceLoopCadences {
  tickIntervalMs: number;
}

/** @deprecated Renamed to `DashboardMaintenanceLoopCadences`. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export type MaintenanceLoopCadences = DashboardMaintenanceLoopCadences;

export interface DashboardWorkerRow {
  id: string;
  workerName?: string | null;
  /** Queues this worker can claim from, or an empty list before it registers. */
  queues: string[];
  /** Schedule namespaces this worker offers, or an empty list before it registers. */
  scheduleNamespaces: string[];
  /**
   * Where the worker runs, reported independently of its name.
   *
   * A deployment that configures a worker name still needs to answer "which host is that",
   * so placement is not inferred from the identity string. Null when the worker has never
   * registered.
   */
  hostname: string | null;
  pid: number | null;
  /**
   * Tasks PostgreSQL currently reports as active for this worker. It is observed durable state and
   * can briefly differ from `activeSlots`, which is the in-process handler count.
   */
  activeTasks: number;
  /** Declared execution slots, or null when the worker has no durable registration. */
  concurrency: number | null;
  /** Handlers the worker reported executing at its last registration refresh. */
  activeSlots: number | null;
  /** Stopping while in-flight handlers finish. New claims have already ceased. */
  draining: boolean;
  completedAttempts: number;
  failedAttempts: number;
  averageExecutionMs: number | null;
  lastSeenAt: string | null;
  /** When the worker process announced itself, or null when it has no durable registration. */
  startedAt: string | null;
  /** True when the worker has a row in the durable registry, whether or not it is still live. */
  registered: boolean;
  /** Latest registry refresh, or null when the worker has never registered. */
  lastHeartbeatAt: string | null;
  paused: boolean;
  /**
   * Which client library this worker runs, as the worker itself reported it.
   *
   * A rolling deploy is a mixed fleet by design, so "which build is that one worker on" is a
   * first question rather than an unusual one. Null when the worker has never registered, or when
   * it runs an SDK built before it could say.
   */
  sdkLanguage: string | null;
  sdkVersion: string | null;
}

export interface DashboardFailureRow {
  id: string;
  queue: string;
  type: string;
  attempt: number;
  finishedAt: string;
  error: unknown;
}

export const dashboardTaskFilters = [
  "all",
  "blocked",
  "waiting",
  "scheduled",
  "retried",
  "queued",
  "running",
  "completed",
  "discarded",
  "canceled",
] as const;

export type DashboardTaskFilter = (typeof dashboardTaskFilters)[number];

export const dashboardTaskSorts = ["updated", "priority"] as const;

export type DashboardTaskSort = (typeof dashboardTaskSorts)[number];

/** Highest priority accepted by dashboard filters and operator enqueue controls. */
export const dashboardTaskPriorityMax = 100;
export const dashboardTaskPriorityMin = -100;

/**
 * Largest and default number of dead letters one filtered redrive request may act on.
 *
 * The maximum is the batch bound PostgreSQL itself enforces. The default is the smaller number the
 * dashboard sends, so an operator who confirms a filtered redrive commits to a page of work rather
 * than to the whole backlog, and repeats it while the result reports that more remain.
 */
export const dashboardRedriveBatchMax = 1_000;

export const dashboardRedriveBatchDefault = 100;

/**
 * Highest 1-based page a paged listing accepts.
 *
 * Offset paging reads every row before the page, so the request schema stops here. The browser
 * reads the same value to stop its pager, and offers a narrower request rather than a page the
 * server would reject.
 */
export const dashboardPageMax = 100;

export type DashboardTaskCounts = Record<DashboardTaskFilter, number> & {
  countAccuracy?: Partial<Record<DashboardTaskFilter, "estimate" | "lowerBound">>;
};

/**
 * Whether a listing request wants the exact number of matching rows.
 *
 * `none` is the default: the listing reports the total it can prove from the rows it already read
 * to reach the page, which is what a pager needs and costs nothing beyond the page. `exact` asks
 * PostgreSQL to count every matching row, which reads the whole match rather than one page of it.
 */
export const dashboardListingCounts = ["none", "exact"] as const;

export type DashboardListingCount = (typeof dashboardListingCounts)[number];

export type DashboardActivityPeriod = "15m" | "1h" | "6h" | "24h" | "7d";

export type DashboardActivityGroupBy = "queue" | "worker" | "task" | "status";

export interface DashboardActivityBucket {
  bucketStart: string;
  counts: Record<string, number>;
}

export interface DashboardActivityPage {
  capturedAt: string;
  filter: DashboardTaskFilter;
  period: DashboardActivityPeriod;
  groupBy: DashboardActivityGroupBy;
  bucketSeconds: number;
  groups: string[];
  buckets: DashboardActivityBucket[];
}

export interface DashboardTasksPage extends DashboardAppliedFilterValues {
  capturedAt: string;
  canCompleteHumanWait: boolean;
  filter: DashboardTaskFilter;
  queue: string | null;
  worker: string | null;
  taskType: string | null;
  priority: number | null;
  sort: DashboardTaskSort;
  tags: string[];
  search: string | null;
  page: number;
  pageSize: number;
  /** The count mode this page was read with, echoed so a caller can read `total` correctly. */
  count: DashboardListingCount;
  /** True when at least one task matches the filter beyond this page. */
  hasMore: boolean;
  /**
   * Matching tasks. Exact under `count: "exact"`; otherwise the number this page proves, which is
   * the exact total whenever it fits within the pages read so far and one more beyond that.
   */
  total: number;
  tasks: DashboardTaskRow[];
}

/** A stable ordering tuple, retaining database timestamp precision. */
export interface DashboardTaskCursor {
  id: string;
  updatedAt: string;
  priority: number;
}

/** Cursor browsing omits the full count unless explicitly requested. */
export interface DashboardTasksCursorPage extends Omit<DashboardTasksPage, "total" | "hasMore"> {
  total: number | null;
  nextCursor: DashboardTaskCursor | null;
  previousCursor: DashboardTaskCursor | null;
}

export interface DashboardTaskFacets {
  queues: string[];
  workers: string[];
  taskTypes: string[];
  tags: string[];
  /**
   * True when more values contain the `search` text than the list holds. Only a read with `search`
   * sets it, on schema 148 or later.
   */
  hasMore?: boolean;
}

/** The most values that one of the queue, worker, and task type filters accepts. */
export const dashboardFilterValuesMax = 20;

/**
 * The filter values that a listing applied, from both the single and the plural input keys. A schema
 * before version 148 ignores the plural keys and omits these fields, so a missing field says that
 * the listing did not apply several values.
 */
export interface DashboardAppliedFilterValues {
  queues?: string[];
  workers?: string[];
  taskTypes?: string[];
}

/**
 * The value lists of the task filters. A `taskFacets` call that names one of them reads only that
 * list and returns an empty array for each other list.
 */
export const dashboardTaskFacetNames = ["queues", "workers", "taskTypes", "tags"] as const;

export type DashboardTaskFacetName = (typeof dashboardTaskFacetNames)[number];

export interface DashboardCronPage {
  capturedAt: string;
  /** The first 50 schedules by namespace and name. */
  schedules: DashboardScheduleRow[];
  /** Every configured schedule, so a page can say how many `schedules` left out. */
  scheduleCount: number;
  maintenance: {
    cadences: DashboardMaintenanceLoopCadences;
    policy: {
      timezone: string;
      partitionPreparationIntervalMs: number;
      terminalCleanupIntervalMs: number;
      historyRetentionLocalTime: string;
      updatedAt: string;
    };
    routines: Array<{
      routine: "tick" | "history_partitions" | "history_retention" | "terminal_storage";
      lastStartedAt: string | null;
      lastCompletedAt: string | null;
      due: boolean;
      incomplete: boolean;
      recordedRunCount: number;
      runs: DashboardMaintenanceRun[];
    }>;
  };
}

export interface DashboardMaintenanceRun {
  id: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  outcome: "succeeded" | "failed" | "incomplete";
  rowsAffected: number;
  phases: Array<{
    phase: string;
    rowsAffected: number;
    durationMs: number;
    error: { code: string; message: string } | null;
    expiredLeases?: number;
    retried?: number;
  }>;
}

export interface DashboardQueuesPage {
  capturedAt: string;
  queues: DashboardManagedQueueRow[];
  /** True when `Queue.health()` capped its policy or blocked-ready scan. */
  concurrencyPoliciesCapped: boolean;
  /** True when `Queue.health()` capped its rate policy or throttled-ready scan. */
  rateLimitPoliciesCapped: boolean;
  /** Named budgets that span queues, ordered by name. */
  budgets: DashboardBudgetSummary[];
  /** True when `Queue.health()` capped its budget set or a budget's blocked-ready sample. */
  budgetsCapped: boolean;
  /** True when this host can pause and resume a queue through `setQueuePaused`. */
  canPause: boolean;
  /** True when this host can delete the pending tasks of a queue through `purgeQueue`. */
  canPurge: boolean;
  /** True when this host can switch the tier of a queue through `setQueueTier`. */
  canSetTier: boolean;
  /** True when this host can change the history of a fast-tier queue through `setQueueHistory`. */
  canSetHistory: boolean;
}

export type DashboardSystemWindow = "15m" | "1h" | "24h";

export interface DashboardSystemOutcomeBucket {
  bucketStart: string;
  enqueued: number;
  succeeded: number;
  failed: number;
  retry: number;
  leaseExpired: number;
  /** Operator-canceled attempts. Reported separately so cancellation never inflates failures. */
  canceled: number;
}

export interface DashboardSystemRetryBucket {
  /** Inclusive upper bound from capture time, or null for the final catch-all bucket. */
  upperBoundMs: number | null;
  count: number;
}

export interface DashboardSystemQueueRow {
  queue: string;
  paused: boolean;
  ready: number;
  oldestReadyMs: number | null;
  priorityBacklog: Array<{ priority: number; ready: number; oldestReadyMs: number }>;
  dueSoon: number;
  active: number;
  retrying: number;
  enqueuedPerMinute: number;
  completedPerMinute: number;
  concurrencyPolicy: DashboardConcurrencyPolicySummary | null;
  rateLimitPolicy: DashboardRateLimitPolicySummary | null;
}

export interface DashboardSystemFailingType {
  queue: string;
  type: string;
  attempts: number;
  errorRate: number;
  terminalFailures: number;
  lastError: string | null;
  lastSeenAt: string;
}

/** Retention categories exposed by `Queue.health()`, ordered from identity outward. */
export type DashboardRetentionCategory =
  | "taskIdentity"
  | "terminalOutcome"
  | "taskEvents"
  | "attemptHistory"
  | "scheduleOccurrences"
  | "statistics";

export interface DashboardRetentionCategoryRow {
  category: DashboardRetentionCategory;
  /** Configured minimum window in days, or null when the category is never pruned. */
  retentionDays: number | null;
  /** How far past the policy cutoff the oldest retained row still is. */
  lagMs: number | null;
  oldestRetainedAt: string | null;
  /** Partitioned categories are pruned a whole UTC day at a time, so bounded lag is expected. */
  prunedByPartition: boolean;
}

export interface DashboardSystemRetention {
  policyUpdatedAt: string;
  categories: DashboardRetentionCategoryRow[];
  /** Largest lag across categories with retention enabled, or null when all are disabled. */
  maxLagMs: number | null;
  maxLagCategory: DashboardRetentionCategory | null;
  /** Oldest retained timestamp across every category that still holds data. */
  oldestRetainedAt: string | null;
  oldestRetainedCategory: DashboardRetentionCategory | null;
  /** Daily history partitions already past their cutoff but not yet dropped. */
  eligibleHistoryPartitions: { taskEvents: number; attemptHistory: number };
  /** Cumulative rows that landed in the catch-all partitions; never window-scoped. */
  defaultHistoryRows: { taskEvents: number; attemptHistory: number };
  defaultHistoryRowsCapped: { taskEvents: boolean; attemptHistory: boolean };
}

/** One relation an operator can reason about, with partitioned children already folded in. */
export interface DashboardStorageRelation {
  relation: string;
  totalBytes: number;
  tableBytes: number;
  indexBytes: number;
  rows: number;
  deadRows: number;
  /** Daily partitions attached to this relation; zero for ordinary tables. */
  partitions: number;
  lastVacuumAt: string | null;
}

/**
 * What the derived-statistics and history tables are actually doing.
 *
 * Operators ask two questions when storage grows: what is big, and is the thing that reclaims it
 * still running. This answers both in one place rather than making them infer it from lag numbers.
 */
export interface DashboardSystemStorage {
  rollup: {
    /** Every closed minute below this is materialized; above it, windows derive from raw history. */
    rolledUpThrough: string;
    lagMs: number;
    lastRunAt: string | null;
    buckets: number;
    oldestBucketAt: string | null;
    newestBucketAt: string | null;
    /** True once the watermark has fallen far enough behind to hold history retention. */
    stalled: boolean;
  };
  relations: DashboardStorageRelation[];
  totalBytes: number;
}

export interface DashboardSystemPage {
  capturedAt: string;
  window: DashboardSystemWindow;
  windowSeconds: number;
  status: {
    level: "healthy" | "degraded" | "critical";
    reasons: QueueHealthReason[];
  };
  pausedQueues: string[];
  kpis: {
    drain: {
      enqueuedPerMinute: number;
      completedPerMinute: number;
      netPerMinute: number;
    };
    backlog: { ready: number; oldestReadyMs: number | null };
    errorRate: { current: number; previous: number; delta: number };
    queueWait: { p50Ms: number | null; p95Ms: number | null; p99Ms: number | null };
    retry: { backoff: number; dueSoon: number; buckets: DashboardSystemRetryBucket[] };
    lease: { active: number; expired: number; expiringSoon: number; recovered: number };
    dependencies: DashboardDependencyHealth;
    children: DashboardChildHealth;
    externalWaits: DashboardExternalWaitHealth;
    deadline?: {
      pending: number;
      overdue: number;
      dueWithinMinute: number;
      earliestAt: string | null;
      activeTimeouts: number;
      overdueTimeouts: number;
    };
  };
  outcomes: DashboardSystemOutcomeBucket[];
  queues: DashboardSystemQueueRow[];
  /** True when `Queue.health()` capped its policy or blocked-ready scan. */
  concurrencyPoliciesCapped: boolean;
  rateLimitPoliciesCapped: boolean;
  /** Named budgets that span queues, ordered by name. */
  budgets: DashboardBudgetSummary[];
  budgetsCapped: boolean;
  retryStorm: {
    buckets: DashboardSystemRetryBucket[];
    topTypes: Array<{ queue: string; type: string; count: number }>;
  };
  failingTypes: DashboardSystemFailingType[];
  integrity: {
    dueButUnpromoted: number;
    partitions: Array<{
      day: string;
      startsAt: string;
      eventExists: boolean;
      attemptExists: boolean;
    }>;
    /** Cumulative catch-all partition rows, mirrored from `retention.defaultHistoryRows`. */
    defaultEventRows: number;
    defaultAttemptRows: number;
    retention: DashboardSystemRetention;
    storage: DashboardSystemStorage;
  };
}

export interface DashboardWorkersPage {
  capturedAt: string;
  canManageWorkers: boolean;
  workers: DashboardWorkerRow[];
}

/**
 * Lifecycle event names the version 1 event filter accepts. The list does not depend on the
 * events in the selected time window.
 */
export const dashboardTaskEventTypes = [
  "enqueued",
  "debounced",
  "debounce_rejected",
  "throttled",
  "claimed",
  "batch_dispatched",
  "batch_failed",
  "succeeded",
  "failed",
  "retry_scheduled",
  "canceled",
  "cancel_requested",
  "promoted",
  "lease_expired",
  "released",
  "deadline_exceeded",
  "execution_timed_out",
  "redriven",
  "redrive_created",
  "checkpoint_saved",
  "checkpoint_permit_scheduled",
  "checkpoint_permit_elapsed",
  "progress_updated",
  "wait_scheduled",
  "wait_elapsed",
  "wait_replayed",
  "signal_waiting",
  "signal_received",
  "signal_replayed",
  "signal_rejected",
  "dependency_blocked",
  "dependency_released",
  "dependency_failed",
  "dependency_canceled",
  "dependency_counter_repaired",
  "child_created",
  "child_joined",
  "children_created",
  "children_joined",
  "parent_linked",
  "human_wait_created",
  "human_wait_completed",
  "human_wait_replayed",
  "human_wait_rejected",
] as const;
export type DashboardTaskEventType = (typeof dashboardTaskEventTypes)[number];

/** Terminal outcomes `workhorse.attempt_history` records, constrained by a CHECK in the schema. */
export const dashboardAttemptOutcomes = [
  "succeeded",
  "failed",
  "retry",
  "lease_expired",
  "canceled",
  "deadline_exceeded",
  "timeout",
] as const;
export type DashboardAttemptOutcome = (typeof dashboardAttemptOutcomes)[number];

/**
 * One value the events feed can be filtered by: an event type or an attempt outcome.
 *
 * The feed merges the two append-only history tables, so a filter names a value from either
 * vocabulary. Naming the union once keeps a filter that survived parsing from having to be
 * re-checked before it is sent.
 */
export type DashboardEventTypeFilter = DashboardTaskEventType | DashboardAttemptOutcome;

/** The demonstration tasks a demo host can enqueue from the dashboard. */
export type DashboardDemoTaskKind =
  | "success"
  | "retry"
  | "durable"
  | "timer"
  | "failure"
  | "idempotent"
  | "long-running"
  | "redrive"
  | "feature";

/** The multi-step demo scenarios, each of which enqueues its own shape of work. */
export type DashboardDemoScenario =
  | "order-fulfillment"
  | "customer-onboarding"
  | "report-publication";

/**
 * The feature families a demo host can enqueue one live example of, for the `feature` demo kind.
 *
 * The values name the demo's feature-showcase families one for one, so the enqueue menu can offer
 * every showcased capability without the wire contract knowing how each example is built.
 */
export type DashboardDemoFeature =
  | "ingress-routing"
  | "retry-policies"
  | "durable-checkpoints"
  | "durable-waits"
  | "progress"
  | "timing-controls"
  | "cancellation"
  | "dead-letters-redrive"
  | "task-dependencies"
  | "child-workflows"
  | "signals"
  | "human-decisions"
  | "keyed-debounce"
  | "keyed-throttle"
  | "priority-lanes"
  | "batch-handlers"
  | "payload-contracts"
  | "task-groups";

/** Which of the two append-only history tables a feed row came from. */
export type DashboardEventKind = "event" | "attempt";

export type DashboardEventsWindow = "15m" | "1h" | "6h" | "24h";

export interface DashboardEventRow {
  /**
   * Stable render identity, `kind:recordId`.
   *
   * The two source tables have independent identity sequences, so neither `recordId` alone is
   * unique across a merged feed.
   */
  id: string;
  kind: DashboardEventKind;
  recordId: string;
  taskId: string;
  /**
   * Queue and type of the task this row belongs to, or null once that task has been retained away.
   *
   * History outlives the `task` row it describes, so the feed reports the orphan rather than
   * dropping it: a deleted task is exactly the case an operator is trying to see.
   */
  queue: string | null;
  taskType: string | null;
  occurredAt: string;
  attempt: number | null;
  /** Lifecycle event name for `event` rows; the attempt outcome for `attempt` rows. */
  type: string;
  /** Event payload for `event` rows. Always null for `attempt` rows. */
  details: unknown;
  workerId: string | null;
  fenceToken: string | null;
  /** Wall-clock the attempt occupied, for the `attempt` rows that closed one. */
  durationMs: number | null;
  errorMessage: string | null;
}

/** Complete evidence for one event drawer, loaded independently of the paginated feed. */
export interface DashboardEventDetail extends DashboardEventRow {
  /** Attempt timing evidence. Always null for lifecycle event rows. */
  startedAt: string | null;
  claimedAt: string | null;
  finishedAt: string | null;
  /** Complete structured attempt error. Always null for lifecycle event rows. */
  error: unknown;
}

/**
 * A page of the durable event history inside a time window, newest first.
 *
 * Paged by offset and total, the same way the task listing is, so an operator moves through a busy
 * window with the control they already know rather than reading a warning that the feed was cut
 * short. It is not keyset-paginated: each polling refresh can move the window head, and a cursor
 * walking backwards through that moving list is a contradiction an operator has to reason about.
 * Deep history for a single task belongs to that task's timeline, which *is* keyset paginated in
 * the drawer; this page answers "what is happening across the fleet".
 */
export interface DashboardEventsPage extends DashboardAppliedFilterValues {
  capturedAt: string;
  window: DashboardEventsWindow;
  windowSeconds: number;
  /** Inclusive lower bound used by the history query. */
  rangeStart: string;
  /** Exclusive upper bound used by the history query. */
  rangeEnd: string;
  events: DashboardEventRow[];
  /** 1-based page index, matching the task listing. */
  page: number;
  pageSize: number;
  /** The count mode this page was read with, echoed so a caller can read `total` correctly. */
  count: DashboardListingCount;
  /** True when at least one record matches the window and filters beyond this page. */
  hasMore: boolean;
  /**
   * Rows matching the window and filters, across both source tables. Exact under `count: "exact"`;
   * otherwise the number this page proves, which is the exact total whenever it fits within the
   * pages read so far and one more beyond that.
   */
  total: number;
  /**
   * Retention days for the two source tables, or null when retention is disabled for one.
   *
   * The feed can only reach as far back as the partitions retention still keeps, so the depth is
   * shown rather than left for an operator to infer from a feed that simply stops.
   */
  retention: { taskEventDays: number | null; attemptHistoryDays: number | null };
}

export interface DashboardMetricBucket {
  bucketStart: string;
  enqueued: number;
  succeeded: number;
  failed: number;
  retried: number;
  active: number;
  averageDurationMs: number | null;
}

export interface DashboardTaskDetail {
  featureHints?: DashboardTaskFeatureHints;
  tags: string[];
  humanWait: DashboardHumanWaitSummary | null;
  canCompleteHumanWait: boolean;
  /**
   * The task group that this task is a member of, or null when it is not a member. Absent when the
   * installed schema predates version 90, which this dashboard still accepts.
   */
  group?: DashboardTaskGroupMembership | null;
  identity: {
    id: string;
    queue: string;
    type: string;
    priority: number;
    state: string;
    createdAt: string;
    /** Retry scheduling persisted with the task identity. Null means the default SQL-owned backoff. */
    retryPolicy: RetryPolicy | null;
    maxAttempts: number;
    deadlineAt?: string | null;
    executionTimeoutMs?: number | null;
    /**
     * Raw admission key this task was enqueued with. Immutable, so it stays true after the task
     * finishes. Deliberately available only in task detail identity.
     */
    concurrencyKey: string | null;
    /** Stable prerequisite identity, or null when this task has no dependency. */
    prerequisiteTaskId: string | null;
    /** Stable prerequisite identities in deterministic order. */
    prerequisiteTaskIds: string[];
    /** Terminal outcome policy shared by every prerequisite edge. */
    dependencyPolicy: {
      onSuccess: "release" | "cancel" | "fail";
      onFailure: "release" | "cancel" | "fail";
      onCancellation: "release" | "cancel" | "fail";
    } | null;
    /** When PostgreSQL satisfied the final dependency edge. */
    dependencyReleasedAt: string | null;
    /** Why this task remains blocked. Null after release and for independent tasks. */
    blockedReason: "prerequisite_pending" | null;
  };
  dependencyLineage: {
    records: Array<{
      dependentTaskId: string;
      prerequisiteTaskId: string;
      onSuccess: "release" | "cancel" | "fail";
      onFailure: "release" | "cancel" | "fail";
      onCancellation: "release" | "cancel" | "fail";
      createdAt: string;
      releasedAt: string | null;
      resolution: "release" | "cancel" | "fail" | null;
    }>;
    truncated: boolean;
  };
  childLineage: {
    records: Array<{
      parentTaskId: string;
      childTaskId: string;
      name: string;
      type: string;
      createdAt: string;
      joinedAt: string | null;
      outcomeState: "succeeded" | "failed" | "canceled" | null;
      error: unknown;
    }>;
    truncated: boolean;
  };
  redriveLineage: {
    records: Array<{
      sourceTaskId: string;
      targetTaskId: string;
      requestedBy: string;
      reason: string;
      requestIdPreview: string;
      requestIdDigest: string;
      requestIdLength: number;
      sourceState: "failed";
      targetInitialState: "ready";
      requestedAt: string;
    }>;
    truncated: boolean;
  };
  /**
   * The queue's admission budget as it stands now, not a snapshot of the policy this task ran
   * under. Workhorse stores no per-task snapshot, so a finished task's line must be read as
   * current queue context. Null when the queue has no policy.
   */
  concurrencyPolicy: DashboardConcurrencyPolicySummary | null;
  claimBudget?: {
    name: string;
    cost: number;
    current?: {
      defined: boolean;
      rateLimit: number | null;
      rateIntervalMs: number | null;
      burst: number | null;
      availableTokens: number | null;
      cooldownUntil: string | null;
      tokensReadyAt: string | null;
      maxActive: number | null;
      atCapacity: boolean | null;
    };
  };
  /** The actionable signal boundary which currently owns this task's suspension. */
  signalWait: DashboardSignalWaitSummary | null;
  canSignal: boolean;
  /**
   * The redacted payload, or null when it is larger than task detail carries inline.
   *
   * A payload may hold a megabyte, which no drawer renders and every open would then transfer.
   * `payloadOmitted` says which of the two a null is, and `taskValue` returns the whole value when
   * an operator asks for it.
   */
  payload: unknown;
  /** Size of the redacted payload in bytes, whether or not it is carried here. */
  payloadBytes: number;
  payloadOmitted: boolean;
  progress: {
    value: unknown;
    revision: string;
    attempt: number;
    fenceToken: string;
    workerId: string;
    createdAt: string;
    updatedAt: string;
  } | null;
  durability: DashboardDurabilityPlan | null;
  current: {
    runtime: {
      state: string;
      attempt: number;
      runAt: string;
      readyAt: string | null;
      workerId: string | null;
      fenceToken: string;
      acquiredAt: string | null;
      heartbeatAt: string | null;
      expiresAt: string | null;
      waitName: string | null;
      checkpointPermit?: {
        name: string;
        budget: string;
        cost: number;
        denialCount: number;
        wakeAt: string;
      };
      attemptStartedAt: string | null;
      attemptTimeoutAt?: string | null;
      /** Cooperative cancellation requested against this live runtime, if any. */
      cancellation: DashboardCancellationRequest | null;
      error: unknown;
    } | null;
    /**
     * The terminal outcome, or null while the task is still live.
     *
     * A result exists only once a task finishes, so this is the one place it appears. `error` below
     * stays, because a live runtime carries one and a reader needs the latest without choosing
     * between two branches.
     */
    outcome: {
      state: string;
      attempt: number;
      finishedAt: string;
      /**
       * The redacted result, or null when it is larger than task detail carries inline.
       *
       * `resultOmitted` says which of the two a null is, under the same bound the payload and a
       * checkpoint value carry. `taskValue` returns the whole value.
       */
      result: unknown;
      /** Size of the redacted result in bytes, whether or not it is carried here. */
      resultBytes: number;
      resultOmitted: boolean;
      error: unknown;
    } | null;
    error: unknown;
  };
  batchExecutions: Array<{
    id: string;
    /** Attempt of the selected task that joined this execution. */
    attempt: number;
    dispatchedAt: string;
    /** True only when the shared callback threw or returned an invalid outcome list. */
    batchWideFailure: boolean;
    members: Array<{
      id: string;
      type: string;
      attempt: number;
      /** Matching closed-attempt outcome, or null while that member is still active. */
      outcome: string | null;
      error: unknown;
    }>;
  }>;
  attempts: Array<{
    attempt: number;
    workerId: string;
    outcome: string;
    startedAt: string;
    claimedAt: string;
    finishedAt: string;
    durationMs: number;
    executionMs: number;
    elapsedMs: number;
    error: unknown;
  }>;
  checkpoints: Array<{
    name: string;
    /**
     * The saved value, or null when it is larger than task detail carries inline.
     *
     * A checkpoint may hold a megabyte, and a task detail that carried every value would transfer
     * all of them to draw a list of names. `valueOmitted` says which of the two a null is, and
     * `checkpointValue` returns the one value an operator opens.
     */
    value: unknown;
    /** Size of the saved value in bytes, whether or not it is carried here. */
    valueBytes: number;
    valueOmitted: boolean;
    attempt: number;
    fenceToken: string;
    workerId: string;
    createdAt: string;
  }>;
  waits: Array<{
    name: string;
    mode: "relative" | "absolute";
    durationMs: number | null;
    requestedWakeAt: string | null;
    wakeAt: string;
    attempt: number;
    fenceToken: string;
    workerId: string;
    createdAt: string;
  }>;
  events: Array<{
    id: string;
    attempt: number | null;
    type: string;
    details: unknown;
    occurredAt: string;
  }>;
  /**
   * Which sections above hold only their most recent rows.
   *
   * A task that retried for days records more than one drawer shows, so each history section is
   * bounded and says when it was cut. The event feed filtered by this task identity holds the rest.
   */
  truncated: {
    attempts: boolean;
    checkpoints: boolean;
    waits: boolean;
    events: boolean;
  };
}

/** Which of a task's two stored values `taskValue` reads. */
export const dashboardTaskValueKinds = ["payload", "result"] as const;
export type DashboardTaskValueKind = (typeof dashboardTaskValueKinds)[number];

/**
 * One task's whole stored payload or result, read on its own because task detail withheld it.
 *
 * `value` is null for a result a task has not produced yet, which `valueBytes` of zero reports the
 * same way task detail does. Both are redacted exactly as task detail redacts them.
 */
export interface DashboardTaskValue {
  id: string;
  kind: DashboardTaskValueKind;
  value: unknown;
  valueBytes: number;
}

/** One saved checkpoint value, read on its own because task detail withheld it. */
export interface DashboardCheckpointValue {
  name: string;
  value: unknown;
  valueBytes: number;
  attempt: number;
  fenceToken: string;
  workerId: string;
  createdAt: string;
}

export interface DashboardHumanWaitRow {
  taskId: string;
  queue: string;
  taskType: string;
  name: string;
  context: unknown;
  attempt: number;
  createdAt: string;
  /** Effective PostgreSQL-owned absolute timeout for this decision. */
  deadlineAt: string;
}

export interface DashboardSignalWaitRow {
  taskId: string;
  queue: string;
  taskType: string;
  name: string;
  attempt: number;
  createdAt: string;
  /** Effective PostgreSQL-owned absolute timeout for this signal. */
  deadlineAt: string;
}

export interface DashboardSignalWaitSummary {
  name: string;
  deadlineAt: string;
}

/** The membership of one task in a task group. A task is a member of one group at most. */
export interface DashboardTaskGroupMembership {
  id: string;
  /** The position of the member in the group, from 1 through 100,000. */
  position: number;
  state: DashboardTaskGroup["state"];
}

export interface DashboardHumanWaitSummary {
  name: string;
  context: unknown;
  deadlineAt: string;
}

/**
 * The quick action an application offers for a pending decision, without its result.
 *
 * The full action lives in the decision's context, which the task detail carries. A listing polls
 * many rows, so it names the action and leaves the result to the detail read.
 */
export interface DashboardHumanWaitQuickActionSummary {
  label: string;
}

/** A listed task's pending human decision, without its context. */
export interface DashboardTaskRowHumanWait {
  name: string;
  deadlineAt: string;
  quickAction: DashboardHumanWaitQuickActionSummary | null;
}

export interface DashboardHumanWaitPage {
  capturedAt: string;
  canComplete: boolean;
  canSignal: boolean;
  diagnostics: Awaited<ReturnType<Queue["health"]>>["externalWaits"];
  waits: DashboardHumanWaitRow[];
  signalWaits: DashboardSignalWaitRow[];
}

/** The states a task group lists by. `all` applies no state filter. */
export const dashboardTaskGroupStateFilters = ["all", "open", "sealed", "finished"] as const;
export type DashboardTaskGroupStateFilter = (typeof dashboardTaskGroupStateFilters)[number];

/** The page sizes of the task group list and of the member list of one group. */
export const dashboardTaskGroupPageSizes = [25, 50, 100] as const;

/** The most events one task group detail carries, newest first. */
export const dashboardTaskGroupEventLimit = 100;

/** The counters of one task group. `pending` is the member tasks that are not finished. */
export interface DashboardTaskGroupCounts {
  total: number;
  succeeded: number;
  failed: number;
  canceled: number;
  pending: number;
}

/** One callback that the group creator requested, and the task when the group enqueued it. */
export interface DashboardTaskGroupCallback {
  kind: "onFinish" | "onSuccess" | "onFailure";
  /** The callback task, or null until the finished group enqueues it. */
  taskId: string | null;
  /**
   * Why the finished group could not enqueue this callback, from its newest `callback_failed`
   * event. A successful retry clears the failure. Only the group detail and the cancel
   * answer carry it, and only for a callback with no task. Absent when the installed schema
   * predates version 97, and in the group list.
   */
  failure?: DashboardTaskGroupCallbackFailure;
}

/** The enqueue failure of a task group callback, as `get_task_group_v2` reads it. */
export interface DashboardTaskGroupCallbackFailure {
  /** The SQLSTATE of the failed enqueue. */
  code: string;
  /** The PostgreSQL message of the failed enqueue. */
  message: string;
  /** When the group recorded the failure. */
  failedAt: string;
}

/**
 * The snapshot of one task group (ADR 0095), as `get_task_group_v2` reads it.
 *
 * The cancel fields are all set or all null. A canceled group still finishes through its member
 * outcomes, so `state` and `canceledAt` are independent facts.
 */
export interface DashboardTaskGroup {
  id: string;
  /**
   * The label that the caller gave when it created the group, or null. It is not unique. Each
   * response sets it. It is optional so that an object of an earlier release still has this type.
   */
  name?: string | null;
  state: "open" | "sealed" | "finished";
  /** `succeeded` or `failed` when the group is finished, else null. */
  result: "succeeded" | "failed" | null;
  counts: DashboardTaskGroupCounts;
  createdAt: string;
  sealedAt: string | null;
  finishedAt: string | null;
  canceledAt: string | null;
  canceledBy: string | null;
  cancelReason: string | null;
  /** The requested callbacks in the order finish, success, failure. */
  callbacks: DashboardTaskGroupCallback[];
}

/** One page of task groups, newest first. */
export interface DashboardTaskGroupsPage {
  state: DashboardTaskGroupStateFilter;
  /**
   * The search of the page, or null. It matches the name or the ID of a group without regard to
   * case, and `*` matches any text. Each response sets it. It is optional so that an object of an
   * earlier release still has this type.
   */
  search?: string | null;
  page: number;
  pageSize: number;
  /** True when a later page has one or more groups. */
  hasMore: boolean;
  groups: DashboardTaskGroup[];
}

/** One member task of a task group, in the order of the add. */
export interface DashboardTaskGroupMember {
  position: number;
  taskId: string;
  /** Queue and type of the task, or null when a purge or retention deleted the task row. */
  queue: string | null;
  taskType: string | null;
  /** The live task state, or null when the task row is gone. */
  state: TaskState | null;
  /** The outcome that the group counted, or null while the member is pending. */
  outcome: DashboardTerminalState | null;
  addedAt: string;
  countedAt: string | null;
}

/** One entry of the group history. `details` is the JSON object that Workhorse wrote. */
export interface DashboardTaskGroupEvent {
  id: string;
  type: string;
  details: unknown;
  occurredAt: string;
}

/** One task group with one page of its member tasks and its newest events. */
export interface DashboardTaskGroupDetail {
  group: DashboardTaskGroup;
  /** The member tasks after the requested position, in position order. */
  members: DashboardTaskGroupMember[];
  /** The position to send as `after` for the next member page, or null on the last page. */
  nextAfter: number | null;
  /** The newest group events first, at most `dashboardTaskGroupEventLimit`. */
  events: DashboardTaskGroupEvent[];
  /** True when the group has older events that this detail does not carry. */
  eventsTruncated: boolean;
  /** True when this dashboard can cancel the group: it is writable and has a cancel controller. */
  canCancel: boolean;
}

/** The tables of a version 1 statistics export, in the order of `dashboard/v1/stats-export-v1.json`. */
export const dashboardStatsExportTables = [
  "pairs",
  "stats",
  "queues",
  "backlog",
  "budgets",
  "policies",
  "taskSettings",
  "keySpread",
  "errorNames",
  "errors",
  "errorsHourly",
  "workers",
] as const;

/** One table name of a statistics export. */
export type DashboardStatsExportTableName = (typeof dashboardStatsExportTables)[number];

/** The bucket size of the `stats` table of a statistics export. */
export const dashboardStatsExportGrains = ["hour", "day"] as const;

/** One bucket size of a statistics export. */
export type DashboardStatsExportGrain = (typeof dashboardStatsExportGrains)[number];

/** The metadata of one column of a statistics export table. */
export interface DashboardStatsExportColumn {
  name: string;
  /** `timestamp`, `text`, `integer`, `number`, `boolean`, `json`, `text[]` or `integer[]`. */
  type: string;
  /** `count`, `ms`, `ratio`, `timestamp` or `none`. */
  unit: string;
  /** `task`, `attempt` or `none`. */
  grain: string;
  nullable: boolean;
}

/** One statistics export table: its columns, and one array of cells per row in column order. */
export interface DashboardStatsExportTable {
  columns: DashboardStatsExportColumn[];
  rows: unknown[][];
}

/**
 * The statistics export document of `dashboard_stats_export_v1`.
 *
 * It holds the rolling statistics of one database, the current settings of its queues, and the
 * source of each setting, for analysis outside Workhorse. `coverage` says what the document holds
 * and what it misses. The dashboard writes the export files from it with `serializeExport` of
 * `@stablemates/workhorse/stats-export`.
 */
export interface DashboardStatsExport {
  exportVersion: 1;
  generatedAt: string;
  schemaVersion: number;
  request: {
    windowDays: number;
    grain: DashboardStatsExportGrain;
    pairLimit: number;
    includeErrorMessages: boolean;
  };
  coverage: {
    inputClamped: { field: string; requested: unknown; applied: number }[];
    rollup: {
      enabled: boolean;
      minuteWatermark: string;
      minuteLagMs: number;
      tierWatermark: string;
      tierLagMs: number;
    };
    stats: {
      from: string;
      to: string;
      requestedFrom: string;
      retentionCutoff: string | null;
      earliestBucket: string | null;
      emptyReason: "rollupBehindRetention" | "noRows" | "cutBySize" | null;
      sourceRowsRead: number;
      limitHit: boolean;
      namedPairs: number;
      namedPairsExported: number;
    };
    observed: {
      from: string;
      to: string;
      taskRowsRead: number;
      taskLimitHit: boolean;
      taskRowsOldest: string | null;
      attemptRowsRead: number;
      attemptLimitHit: boolean;
      attemptRowsOldest: string | null;
      errorHours: { from: string; to: string };
    };
    snapshot: {
      at: string;
      liveRowsRead: number;
      liveLimitHit: boolean;
    };
    size: {
      bytes: number;
      budgetBytes: number;
      truncated: { table: DashboardStatsExportTableName; rowsRemoved: number; stage: string }[];
    };
    tables: Record<DashboardStatsExportTableName, { rows: number; limitHit: boolean }>;
  };
  tables: Record<DashboardStatsExportTableName, DashboardStatsExportTable>;
}
