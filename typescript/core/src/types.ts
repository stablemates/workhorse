import type { QueryResult, QueryResultRow } from "pg";

export interface DatabaseNotification {
  channel: string;
  payload?: string;
}

/** Dedicated node-postgres connection used for LISTEN/NOTIFY wake hints. */
export interface NotificationClient extends Queryable {
  on(event: "notification", listener: (notification: DatabaseNotification) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "end", listener: () => void): this;
  removeListener(
    event: "notification",
    listener: (notification: DatabaseNotification) => void,
  ): this;
  removeListener(event: "error", listener: (error: Error) => void): this;
  removeListener(event: "end", listener: () => void): this;
  release(error?: Error | boolean): void;
}

export interface Queryable {
  /** Minimal structural contract shared by pg Pool and PoolClient. */
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** One immutable application contract version for a task type. */
export interface TaskContractVersion {
  payloadSchema?: Json;
  resultSchema?: Json;
  maxPayloadBytes?: number;
  maxResultBytes?: number;
  /** Top-level object keys removed from operator payload views. */
  sensitivePayloadKeys?: readonly string[];
  /** Top-level object keys removed from operator result views. */
  sensitiveResultKeys?: readonly string[];
}

/** Available versions and the version assigned to newly accepted tasks of one type. */
export interface TaskTypeContracts {
  currentVersion: string;
  versions: Readonly<Record<string, TaskContractVersion>>;
}

/** Queue-wide defaults and optional per-task-type contracts. */
export interface QueueOptions {
  contracts?: Readonly<Record<string, TaskTypeContracts>>;
  defaultMaxPayloadBytes?: number;
  defaultMaxResultBytes?: number;
}

/** Bounded W3C trace metadata persisted separately from the application payload. */
export interface TraceContext {
  traceparent?: string;
  tracestate?: string;
}

/** PostgreSQL-validated retry scheduling persisted with the stable task identity. */
export type RetryPolicy =
  | { type: "fixed"; delayMs: number }
  | {
      type: "exponential";
      initialDelayMs: number;
      multiplier: number;
      maxDelayMs: number;
    }
  | { type: "decorrelated-jitter"; baseDelayMs: number; maxDelayMs: number };

/** PostgreSQL-owned enqueue deduplication identity and retention window. */
export interface Idempotency {
  /** Caller-chosen key, unique within `scope` while its retention window remains active. */
  key: string;
  /** Caller namespace. Omitted values use {@link DEFAULT_IDEMPOTENCY_SCOPE}. */
  scope?: string;
  /** Deduplication retention window in milliseconds. Omitted values use the default 24 hours. */
  ttlMs?: number;
}

/** @deprecated Renamed to {@link Idempotency}. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export type EnqueueIdempotency = Idempotency;

/** PostgreSQL-owned keyed debounce window for one pending task. */
export interface Debounce {
  /** Caller-chosen key, unique within `scope` while the debounce window remains active. */
  key: string;
  /** Caller namespace. Omitted values use {@link DEFAULT_IDEMPOTENCY_SCOPE}. */
  scope?: string;
  /** Delay and replacement window measured from PostgreSQL's clock. */
  windowMs: number;
  /** Whether a replacement starts a fresh window or keeps the retained task's run time. */
  schedule: "reset" | "preserve";
}

/** @deprecated Renamed to {@link Debounce}. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export type EnqueueDebounce = Debounce;

/** PostgreSQL-owned keyed throttle window for one accepted task. */
export interface Throttle {
  /** Caller-chosen key, unique within `scope` while the throttle window remains active. */
  key: string;
  /** Caller namespace. Omitted values use {@link DEFAULT_IDEMPOTENCY_SCOPE}. */
  scope?: string;
  /** Acceptance window measured from PostgreSQL's clock. */
  windowMs: number;
}

/** @deprecated Renamed to {@link Throttle}. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export type EnqueueThrottle = Throttle;

/** PostgreSQL's durable disposition for one enqueue request. */
export type EnqueueOutcome = "accepted" | "replayed" | "replaced" | "non_replaceable" | "coalesced";

/** Why PostgreSQL retained a debounced task instead of applying the proposed replacement. */
export type EnqueueNonReplaceableReason =
  | "incompatible_key_mode"
  | "not_pending"
  | "window_elapsed_pending";

/** Stable identity plus the durable disposition of one enqueue request. */
export type EnqueueResult =
  | {
      taskId: string;
      outcome: Exclude<EnqueueOutcome, "non_replaceable">;
      reason?: never;
    }
  | {
      taskId: string;
      outcome: "non_replaceable";
      reason: EnqueueNonReplaceableReason;
    };

/** Top-level accepted request fields whose normalized semantics can conflict on replay. */
export type EnqueueIdempotencyConflictField =
  | "queue"
  | "type"
  | "handlerVersion"
  | "payload"
  | "priority"
  | "concurrencyKey"
  | "budget"
  | "contractVersion"
  | "payloadMaxBytes"
  | "resultMaxBytes"
  | "sensitivePayloadKeys"
  | "sensitiveResultKeys"
  | "tags"
  | "runAt"
  | "deadline"
  | "executionTimeoutMs"
  | "maxAttempts"
  | "retryPolicy"
  | "prerequisiteTaskId"
  | "dependencies"
  | "ttlMs";

/** Safe diagnostics for a materially different replay. The raw idempotency key is never exposed. */
export interface EnqueueIdempotencyConflictDetails {
  scope: string;
  keyPreview: string;
  keyDigest: string;
  keyLength: number;
  existingTaskId: string;
  ordinal: number;
  conflictingFields: EnqueueIdempotencyConflictField[];
  storedRequestDigest: string;
  rejectedRequestDigest: string;
}

/** Options shared by every enqueue ingress mode. */
interface EnqueueBaseOptions {
  queue?: string;
  /** Dispatch rank from -100 through 100. Higher values are claimed first. */
  priority?: number;
  /** Queue-scoped application group used by durable concurrency admission. */
  concurrencyKey?: string;
  /** Named budget shared across queues. A name with no synchronized budget imposes no limit. */
  budget?: string;
  /** Tokens per start from the named budget only. Requires `budget`. An integer from 1 (default) through 1,000,000. */
  budgetCost?: number;
  runAt?: Date;
  /** Absolute wall-clock deadline. Reaching it is terminal even when retry budget remains. */
  deadline?: Date;
  /** Maximum active execution time consumed by one logical attempt, excluding durable waits. */
  executionTimeoutMs?: number;
  maxAttempts?: number;
  retryPolicy?: RetryPolicy;
  tags?: string[];
}

type EnqueueDependencyOptions =
  | {
      /** @deprecated Use `dependencies` with one prerequisite and explicit terminal policies. */
      prerequisiteTaskId: string;
      dependencies?: never;
    }
  | {
      prerequisiteTaskId?: never;
      /** Bounded fan-in and the terminal outcomes accepted from each prerequisite. */
      dependencies?: Dependencies;
    };

/** Options persisted as part of the accepted task definition or initial dispatch projection. */
export type EnqueueOptions = EnqueueBaseOptions &
  (
    | (EnqueueDependencyOptions & {
        /** Require this exact handler version (1 to 256 UTF-8 bytes without NUL). Omit to allow any version. */
        handlerVersion?: string;
        idempotency?: Idempotency;
        debounce?: never;
        throttle?: never;
      })
    | {
        handlerVersion?: never;
        idempotency?: never;
        /** Replace one still-pending keyed task during a PostgreSQL-owned window. */
        debounce: Debounce;
        throttle?: never;
        prerequisiteTaskId?: never;
        dependencies?: never;
      }
    | {
        handlerVersion?: never;
        idempotency?: never;
        debounce?: never;
        /** Accept at most one equivalent task per PostgreSQL-owned window. */
        throttle: Throttle;
        prerequisiteTaskId?: never;
        dependencies?: never;
      }
  );

/** What a dependent does when one prerequisite reaches a non-success terminal state. */
export type DependencyTerminalPolicy = "release" | "cancel" | "fail";

/** A bounded set of prerequisites which must all satisfy their declared terminal policy. */
export interface Dependencies {
  prerequisiteTaskIds: readonly string[];
  onSuccess: DependencyTerminalPolicy;
  onFailure: DependencyTerminalPolicy;
  onCancellation: DependencyTerminalPolicy;
}

/** @deprecated Renamed to {@link Dependencies}. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export type TaskDependencies = Dependencies;

/** One queue's deployment-synchronized concurrency budget. */
export interface ConcurrencyPolicyDefinition {
  queue: string;
  maxActive: number;
  /** Uniform active-task budget for each non-null concurrency key. Null disables the keyed budget. */
  maxActivePerKey?: number | null;
}

/** Persisted queue concurrency policy. */
export interface ConcurrencyPolicy {
  namespace: string;
  queue: string;
  maxActive: number;
  maxActivePerKey: number | null;
  updatedAt: Date;
}

/** One continuously refilled token bucket. PostgreSQL supplies the clock for every refill. */
export interface RateLimit {
  /** Tokens added during each interval. Only a named budget can charge more than one token per start. */
  limit: number;
  intervalMs: number;
  /** Maximum tokens retained after idle time. */
  burst: number;
}

export const RateLimit = {
  /** Require at least `intervalMs` between claims, including retries. */
  every(intervalMs: number): RateLimit {
    return { limit: 1, intervalMs, burst: 1 };
  },
};

/** One queue's deployment-synchronized start-rate budget. */
export interface RateLimitPolicyDefinition {
  queue: string;
  rate: RateLimit;
  /** Uniform independent bucket for each non-null concurrency key. */
  perKey?: RateLimit | null;
}

/** Persisted and normalized queue rate-limit policy. */
export interface RateLimitPolicy {
  namespace: string;
  queue: string;
  rate: RateLimit;
  perKey: RateLimit | null;
  updatedAt: Date;
}

/** A bounded operational observation of one rate-limit policy. */
export interface RateLimitStatus extends RateLimitPolicy {
  availableTokens: number;
  throttledReady: number;
  throttledKeys: number;
  nextEligibleAt: Date | null;
  sampleCapped: boolean;
  policySetCapped: boolean;
}

/**
 * One deployment-synchronized budget that tasks in any queue can name.
 *
 * At least one of `maxActive` and `rate` must be set. A budget adds to, and never replaces, the
 * per-queue policies of the queues whose tasks name it.
 */
export interface BudgetDefinition {
  name: string;
  /** Unexpired active tasks naming this budget across every queue. */
  maxActive?: number | null;
  /** One token bucket shared by every start that names this budget. */
  rate?: RateLimit | null;
}

/** Persisted named budget. */
export interface Budget {
  namespace: string;
  name: string;
  maxActive: number | null;
  rate: RateLimit | null;
  updatedAt: Date;
}

/** A bounded operational observation of one named budget. */
export interface BudgetStatus extends Budget {
  active: number;
  /** Refilled tokens, or null when the budget has no rate limit. */
  availableTokens: number | null;
  /** True when this budget cannot admit a start that costs one token. */
  saturated: boolean;
  /** Sampled ready tasks blocked by this budget, including tasks that cost more than the burst. */
  blockedReady: number;
  /** Sampled ready tasks that fit the burst but need more tokens than are available. */
  waitingForTokens?: number;
  /** Sampled ready tasks that cost more than the current burst. */
  aboveBurst?: number;
  cooldownUntil: Date | null;
  /** When one token can be available, not when a task with a higher cost can start. */
  nextEligibleAt: Date | null;
  sampleCapped: boolean;
  budgetSetCapped: boolean;
}

/** One task accepted by {@link Queue.enqueueMany}, with the same semantics as `Queue.enqueue`. */
export interface EnqueueRequest<TPayload extends Json = Json> {
  type: string;
  payload: TPayload;
  options?: EnqueueOptions;
  tags?: string[];
}

/**
 * Maximum supported requests per `enqueueMany` call. This bounds JSON parsing, statement memory,
 * identity allocation, and notification work inside one PostgreSQL transaction.
 */
export { MAX_ENQUEUE_BATCH_SIZE } from "./queue/sql-catalogue.generated.js";
/** Maximum prerequisite edges accepted for one dependent task. */
export const MAX_TASK_DEPENDENCIES = 100;
/** Maximum dependent edges accepted for one prerequisite task. */
export const MAX_TASK_DEPENDENTS = 100;
/** Trailing window used by health and metrics for rejected external-wait deliveries (24 hours). */
export const EXTERNAL_WAIT_REJECTION_WINDOW_MS = 86_400_000;
/** Maximum characters accepted for one signal or human-decision name. */
export const MAX_EXTERNAL_WAIT_NAME_CHARACTERS = 200;
/** Maximum PostgreSQL canonical JSONB text size accepted for one external-wait value. */
export const MAX_EXTERNAL_WAIT_VALUE_BYTES = 65_536;
/** Maximum UTF-8 size accepted for one external-wait delivery idempotency key. */
export const MAX_EXTERNAL_WAIT_IDEMPOTENCY_KEY_BYTES = 512;
/** Maximum characters accepted for external-wait delivery attribution. */
export const MAX_EXTERNAL_WAIT_ACTOR_CHARACTERS = 200;
/** Maximum retained signal names or human decisions for one task. */
export const MAX_EXTERNAL_WAITS_PER_TASK = 1_000;
/** Maximum caller-selected timeout for a signal or human decision (7 days). */
export const MAX_EXTERNAL_WAIT_TIMEOUT_MS = 604_800_000;
/** Maximum actionable signal or human-decision rows returned in one page. */
export const MAX_EXTERNAL_WAIT_LIST_SIZE = 1_000;
export const MIN_TASK_PRIORITY = -100;
/** Highest accepted task priority. Priority zero is the default. */
export const MAX_TASK_PRIORITY = 100;
/** Default namespace for enqueue idempotency keys whose caller omits an explicit scope. */
export const DEFAULT_IDEMPOTENCY_SCOPE = "default";
/** Default enqueue idempotency retention window (24 hours). */
export const DEFAULT_IDEMPOTENCY_TTL_MS = 86_400_000;
/** Maximum UTF-8 size accepted for one enqueue idempotency key. */
export const MAX_IDEMPOTENCY_KEY_BYTES = 512;
/** Maximum UTF-8 size accepted for one enqueue idempotency scope. */
export const MAX_IDEMPOTENCY_SCOPE_BYTES = 256;
/** Maximum UTF-8 size accepted for one task type (ADR 0133). */
export const MAX_TASK_TYPE_BYTES = 256;
/** Maximum UTF-8 size accepted for one queue name, also each queue name of a worker (ADR 0133). */
export const MAX_QUEUE_NAME_BYTES = 256;
/** Maximum enqueue idempotency retention window (365 days). */
export const MAX_IDEMPOTENCY_TTL_MS = 31_536_000_000;
/** Maximum keyed debounce window (365 days). */
export const MAX_DEBOUNCE_WINDOW_MS = 31_536_000_000;
/** Maximum keyed throttle window (365 days). */
export const MAX_THROTTLE_WINDOW_MS = 31_536_000_000;
/** Maximum PostgreSQL canonical JSONB text size accepted for one durable checkpoint value. */
export const MAX_CHECKPOINT_VALUE_BYTES = 1_048_576;
/** Maximum PostgreSQL canonical JSONB text size accepted for latest mutable task progress. */
export const MAX_PROGRESS_VALUE_BYTES = 65_536;
/** Minimum interval between changed progress writes from one ownership generation. */
export const MIN_PROGRESS_UPDATE_INTERVAL_MS = 100;
/** Maximum relative duration or first absolute target horizon for one durable wait (365 days). */
export const MAX_WAIT_DURATION_MS = 31_536_000_000;
/** Maximum active execution budget for one attempt (365 days). */
export const MAX_EXECUTION_TIMEOUT_MS = 31_536_000_000;
/** Maximum characters accepted for cancellation-request attribution. Attribution is not authorization. */
export const MAX_CANCELLATION_REQUESTED_BY_CHARACTERS = 200;
/** Maximum characters accepted for a cancellation reason. */
export const MAX_CANCELLATION_REASON_CHARACTERS = 2_000;
/** Maximum failed tasks inspected or redriven by one bounded operation. */
export const MAX_REDRIVE_BATCH_SIZE = 1_000;
/** Maximum UTF-8 size accepted for a redrive request identity. */
export const MAX_REDRIVE_REQUEST_ID_BYTES = 512;
/** Maximum tasks or timeline entries returned by one keyset-paginated query. */
export const MAX_TASK_QUERY_PAGE_SIZE = 1_000;
/** Maximum rows inspected for each dependency pressure fact in one health or telemetry read. */
export const DEPENDENCY_OPERATIONS_SCAN_LIMIT = 10_000;
/** Default maximum encoded payload size included by an explicit list projection. */
export const DEFAULT_TASK_QUERY_PAYLOAD_BYTES = 16_384;
/** Maximum encoded payload size accepted by a list projection. */
export const MAX_TASK_QUERY_PAYLOAD_BYTES = 1_048_576;
/** Maximum unique top-level payload keys redacted by one list projection. */
export const MAX_TASK_QUERY_REDACT_KEYS = 50;
/** Default PostgreSQL-canonical JSON size accepted for a task payload or result. */
export { DEFAULT_TASK_VALUE_MAX_BYTES } from "./queue/sql-catalogue.generated.js";
/** Largest configurable PostgreSQL-canonical JSON size accepted for a task payload or result. */
export const MAX_TASK_VALUE_MAX_BYTES = 16_777_216;
/** Maximum persisted top-level sensitive keys for one payload or result contract. */
export const MAX_TASK_CONTRACT_SENSITIVE_KEYS = 50;

/** Optional safe attribution attached to a cancellation request. PostgreSQL validates all bounds. */
export interface CancellationRequest {
  requestedBy?: string;
  reason?: string;
}

export type CancelStatus = "canceled" | "cancel_requested" | "already_terminal" | "not_found";
export type HeartbeatStatus =
  | "accepted"
  | "cancel_requested"
  | "deadline_exceeded"
  | "timeout_exceeded"
  | "stale";
/**
 * Verdict on one lease of a batched heartbeat. `busy` means that another transaction held the
 * task's row, so the round renewed nothing for it and gave no ownership verdict. Only `accepted`
 * renews a lease.
 */
export type HeartbeatBatchStatus = HeartbeatStatus | "busy";
export type ExpireOwnedStatus =
  | "not_due"
  | "cancel_requested"
  | "deadline_exceeded"
  | "timeout_exceeded"
  | "stale";

/**
 * Verdict on a fenced release: giving an owned task back to its queue with the attempt intact.
 *
 * `released` is the accepted outcome. The other values name the boundary the database settled
 * instead, so a worker reads them exactly as it reads a rejected failure.
 */
export type ReleaseOwnedStatus =
  | "released"
  | "cancel_requested"
  | "deadline_exceeded"
  | "timeout_exceeded"
  | "not_due"
  | "stale";

/** Safe lifecycle metadata returned by {@link Queue.cancel}; payloads and worker ownership are omitted. */
export interface CancelResult {
  status: CancelStatus;
  taskId: string;
  state: TaskState | null;
  currentAttempt: number | null;
  requestedAt: Date | null;
  /** Caller-provided attribution only. This does not claim that the caller was authorized. */
  requestedBy: string | null;
  reason: string | null;
  finishedAt: Date | null;
}

/** Failure-only filters shared by dead-letter listing and bounded bulk redrive. */
export interface DeadLetterFilter {
  queue?: string;
  type?: string;
  /** Every supplied tag must be present. */
  tags?: string[];
  errorName?: string;
  finishedAfter?: Date;
  finishedBefore?: Date;
}

/** Stable descending cursor over immutable terminal failure time and task identity. */
export interface DeadLetterCursor {
  /** Exact PostgreSQL UTC timestamp text. Treat as opaque continuation state. */
  finishedAt: string;
  taskId: string;
}

export interface DeadLetterQuery extends DeadLetterFilter {
  limit?: number;
  cursor?: DeadLetterCursor;
}

/** One immutable terminal failure projected without re-entering dispatch indexes. */
export interface DeadLetter {
  taskId: string;
  queue: string;
  type: string;
  concurrencyKey: string | null;
  priority: number;
  payload: Json;
  tags: string[];
  currentAttempt: number;
  maxAttempts: number;
  retryPolicy: RetryPolicy | null;
  deadlineAt: Date | null;
  executionTimeoutMs: number | null;
  error: Json;
  finishedAt: Date;
  redriveCount: number;
}

export interface DeadLetterPage {
  items: DeadLetter[];
  nextCursor: DeadLetterCursor | null;
}

/** Stable task identity and lifecycle filters applied by PostgreSQL. */
export interface TaskListFilter {
  queue?: string;
  type?: string;
  states?: TaskState[];
  createdAfter?: Date;
  createdBefore?: Date;
}

/** Bounded payload projection for task listings. Redaction applies only to top-level object keys. */
export interface TaskPayloadProjection {
  include?: boolean;
  maxBytes?: number;
  redactKeys?: string[];
}

/** Signed descending cursor over immutable creation time and task identity. */
export interface TaskListCursor {
  /** Exact PostgreSQL timestamp text. Treat as opaque continuation state. */
  createdAt: string;
  taskId: string;
  signature: string;
}

export interface TaskListQuery extends TaskListFilter {
  limit?: number;
  cursor?: TaskListCursor;
  payload?: TaskPayloadProjection;
}

export type TaskPayloadStatus = "omitted" | "included" | "too_large";

/** One task projection ordered newest-first without exposing outcome or worker ownership details. */
export interface TaskListItem {
  id: string;
  queue: string;
  type: string;
  concurrencyKey: string | null;
  priority: number;
  tags: string[];
  state: TaskState;
  prerequisiteTaskId: string | null;
  prerequisiteTaskIds: string[];
  dependencyPolicy: Omit<Dependencies, "prerequisiteTaskIds"> | null;
  blockedReason: "prerequisite_pending" | null;
  parentTaskId: string | null;
  childTaskIds: string[];
  currentAttempt: number;
  maxAttempts: number;
  retryPolicy: RetryPolicy | null;
  deadlineAt: Date | null;
  executionTimeoutMs: number | null;
  runAt: Date;
  cancelRequestedAt: Date | null;
  /** Caller-provided attribution only. This does not claim that the caller was authorized. */
  cancelRequestedBy: string | null;
  cancelReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  payload: Json | null;
  payloadStatus: TaskPayloadStatus;
  payloadBytes: number | null;
}

export interface TaskListPage {
  items: TaskListItem[];
  nextCursor: TaskListCursor | null;
}

/** Stable descending cursor over a task's merged event and closed-attempt timeline. */
export interface TaskTimelineCursor {
  taskId: string;
  /** Exact PostgreSQL timestamp text. Treat as opaque continuation state. */
  occurredAt: string;
  kind: "event" | "attempt";
  /** UUIDv7 historical record identity. Treat as opaque continuation state. */
  recordId: string;
}

export interface TaskTimelineQuery {
  limit?: number;
  cursor?: TaskTimelineCursor;
}

interface TaskTimelineEntryBase {
  recordId: string;
  priority: number;
  attempt: number | null;
  occurredAt: Date;
}

export interface TaskTimelineEvent extends TaskTimelineEntryBase {
  kind: "event";
  eventType: string;
  details: Json;
}

export type TaskAttemptOutcome =
  | "succeeded"
  | "failed"
  | "retry"
  | "lease_expired"
  | "canceled"
  | "deadline_exceeded"
  | "timeout";

export interface TaskTimelineAttempt extends TaskTimelineEntryBase {
  kind: "attempt";
  attempt: number;
  fenceToken: bigint;
  workerId: string;
  outcome: TaskAttemptOutcome;
  startedAt: Date;
  claimedAt: Date;
  finishedAt: Date;
  error: Json | null;
}

export type TaskTimelineEntry = TaskTimelineEvent | TaskTimelineAttempt;

export interface TaskTimelinePage {
  /** Merged events and attempts ordered latest-first. */
  items: TaskTimelineEntry[];
  nextCursor: TaskTimelineCursor | null;
}

/** Required audit and idempotency identity for a redrive request. */
export interface RedriveRequest {
  requestedBy: string;
  reason: string;
  requestId: string;
}

export type RedriveStatus = "redriven" | "replayed" | "eligible" | "not_found" | "not_failed";

/** PostgreSQL-owned before/after result for one source task. */
export interface RedriveResult {
  status: RedriveStatus;
  sourceTaskId: string;
  targetTaskId: string | null;
  sourceState: TaskState | null;
  targetState: TaskState | null;
  requestedAt: Date | null;
}

export interface BulkRedriveOptions {
  limit?: number;
  dryRun?: boolean;
  /** Oldest-first continuation cursor returned by the previous bulk page. */
  cursor?: DeadLetterCursor;
}

export interface BulkRedrivePage {
  results: RedriveResult[];
  nextCursor: DeadLetterCursor | null;
}

export type RedriveIdempotencyConflictField = "requestedBy" | "reason";

/** Safe diagnostics for a materially different replay. The raw request ID is never exposed. */
export interface RedriveIdempotencyConflictDetails {
  sourceTaskId: string;
  existingTargetTaskId: string;
  requestIdPreview: string;
  requestIdDigest: string;
  requestIdLength: number;
  conflictingFields: RedriveIdempotencyConflictField[];
  storedRequestDigest: string;
  rejectedRequestDigest: string;
}

/** One immutable audited edge in a redrive lineage graph. */
export interface RedriveLineageRecord {
  sourceTaskId: string;
  targetTaskId: string;
  requestedBy: string;
  reason: string;
  requestIdPreview: string;
  requestIdDigest: string;
  requestIdLength: number;
  sourceState: "failed";
  targetInitialState: "ready";
  requestedAt: Date;
}

export interface RedriveLineage {
  records: RedriveLineageRecord[];
  truncated: boolean;
}

/** One retained prerequisite edge, including the policy decision PostgreSQL recorded. */
export interface DependencyLineageRecord {
  dependentTaskId: string;
  prerequisiteTaskId: string;
  onSuccess: DependencyTerminalPolicy;
  onFailure: DependencyTerminalPolicy;
  onCancellation: DependencyTerminalPolicy;
  createdAt: Date;
  releasedAt: Date | null;
  resolution: DependencyTerminalPolicy | null;
}

/** Bounded edges where the requested task is either the prerequisite or the dependent. */
export interface DependencyLineage {
  records: DependencyLineageRecord[];
  truncated: boolean;
}

/** One immutable parent-to-child edge created by a fenced handler activation. */
export interface ChildTask<TResult extends Json = Json> {
  parentTaskId: string;
  childTaskId: string;
  name: string;
  type: string;
  createdAt: Date;
  joinedAt: Date | null;
  result: TResult | null;
}

/** Enqueue fields accepted for one linked child. Its parent supplies idempotency and dependency. */
export type ChildTaskOptions = Omit<
  EnqueueOptions,
  "idempotency" | "debounce" | "throttle" | "prerequisiteTaskId" | "dependencies" | "handlerVersion"
> & {
  cancelWithParent?: boolean;
};

/** One named child request in a bounded fan-out created by a fenced parent activation. */
export interface ChildTaskRequest<TPayload extends Json = Json> {
  name: string;
  type: string;
  payload: TPayload;
  options?: ChildTaskOptions;
}

export interface NamedChildTaskOptions extends ChildTaskOptions {
  handlerVersion?: string;
}

export interface NamedChildTaskRequest<
  TPayload extends Json = Json,
> extends ChildTaskRequest<TPayload> {
  options?: NamedChildTaskOptions;
}

/** One terminal child outcome returned by the default settled join. */
export type ChildOutcome<TResult extends Json = Json> =
  | { status: "succeeded"; result: TResult }
  | { status: "failed"; error: Json }
  | { status: "canceled"; error: Json };

/** Settled outcomes keyed by the stable child names in a requested result shape. */
export type ChildOutcomes<TResult extends Record<string, Json> = Record<string, Json>> = {
  [TName in keyof TResult]: ChildOutcome<TResult[TName]>;
};

/** PostgreSQL's decision when a handler creates or replays its single named child. */
export type CreateChildResult<TResult extends Json = Json> =
  | { status: "created"; child: ChildTask<TResult> }
  | { status: "completed"; child: ChildTask<TResult> };

/** PostgreSQL's decision when a handler creates or replays one bounded child set. */
export type CreateChildrenResult<TResult extends Record<string, Json> = Record<string, Json>> =
  | { status: "created"; children: ChildTask[] }
  | { status: "completed"; children: ChildTask[]; results: TResult };

/** Bounded edges where the requested task is either the parent or the child. */
export interface ChildLineage {
  records: Array<
    Omit<ChildTask, "result"> & {
      outcomeState: "succeeded" | "failed" | "canceled" | null;
      error: Json | null;
    }
  >;
  truncated: boolean;
}

export interface ClaimedTask<TPayload extends Json = Json> {
  /** Stable task identity across all attempts. */
  id: string;
  /** Queue from which PostgreSQL granted this attempt. */
  queue: string;
  type: string;
  /** Immutable dispatch rank. Higher values are claimed first. */
  priority: number;
  payload: TPayload;
  /** Contract version captured when PostgreSQL accepted this task, or null for an uncontracted task. */
  contractVersion: string | null;
  /** Immutable PostgreSQL-canonical JSON size limit for the terminal result. */
  resultMaxBytes: number;
  /** Whether handler error details must be removed before telemetry or persistence. */
  redactErrorDetails: boolean;
  /** W3C parent context captured when PostgreSQL first accepted this stable task identity. */
  traceContext: TraceContext | null;
  /** One-based attempt number. Recovery and retry always create the next number. */
  attempt: number;
  maxAttempts: number;
  retryPolicy: RetryPolicy | null;
  /** Immutable absolute task deadline, or null when the task has no deadline. */
  deadlineAt: Date | null;
  /** Persisted active-execution budget for each logical attempt. */
  executionTimeoutMs: number | null;
  /** PostgreSQL-computed timeout target for this active handler activation. */
  attemptTimeoutAt: Date | null;
  /** Ownership generation that must accompany heartbeat, completion, and failure. */
  fenceToken: bigint;
  /** Client-visible expiry snapshot. PostgreSQL remains authoritative. */
  leaseExpiresAt: Date;
}

/** Options of a claim of several tasks. */
export interface ClaimOptions {
  /** The queue to claim from. The default is the default queue of the `Queue`. */
  queue?: string;
  leaseMs?: number;
  /**
   * The task types to claim (SM-2085). The claim does not take a task of another type, so such a
   * task does not take a worker slot or hide lower-priority tasks. A worker passes the types that
   * it has handlers for. Omit it to claim every type. An empty list claims no task.
   */
  taskTypes?: readonly string[];
  /** One exact version per task type. A claim also accepts tasks without a version. */
  handlerVersions?: Readonly<Record<string, string>>;
}

/**
 * Replacement tasks a fast-tier completion claims in the same round trip (ADR 0077). The claim
 * draws from one fast-tier queue. A full-tier queue rejects it with `FastTierUnsupportedError`.
 */
export interface CompletionClaim {
  queue: string;
  /** Tasks to claim, from 0 to 100. Zero completes without claiming. */
  limit: number;
  leaseMs?: number;
  /**
   * The worker's slot cohort (ADR 0076). Concurrent completions share one round trip only within
   * one cohort, so each cohort's handlers keep running while another cohort's completion waits.
   */
  cohort?: number | undefined;
  /** The task types that the claim takes, as in {@link ClaimOptions.taskTypes}. */
  taskTypes?: readonly string[] | undefined;
  /** The versions that the claim accepts, as in {@link ClaimOptions.handlerVersions}. */
  handlerVersions?: Readonly<Record<string, string>> | undefined;
}

/** The outcome of a fast-tier completion and the tasks its claim leased. */
export interface CompletionClaimResult<TPayload extends Json = Json> {
  /** False when the lease was stale or expired, so another owner decides the outcome. */
  accepted: boolean;
  claimed: ClaimedTask<TPayload>[];
}

/** Ordered claims that one worker coordinator delivers to a shared batch callback. */
export interface BatchExecutionRecord {
  batchId: string;
  tasks: readonly ClaimedTask[];
  workerId: string;
}

/** One immutable named result persisted at an explicit handler restart boundary. */
export interface TaskCheckpoint<TValue extends Json = Json> {
  taskId: string;
  name: string;
  value: TValue;
  /** Attempt that first persisted this checkpoint. */
  attempt: number;
  /** Ownership generation that authorized the checkpoint write. */
  fenceToken: bigint;
  workerId: string;
  createdAt: Date;
  /**
   * SHA-256 digest of the canonical JSON of the input that produced the value, or null when the
   * write gave no input. `checkpointInputFingerprint` computes it.
   */
  inputFingerprint: string | null;
}

export interface CheckpointPermit {
  budget: string;
  cost?: number;
}

export type CheckpointPermitResult =
  | { status: "existing" | "input_conflict"; checkpoint: TaskCheckpoint }
  | {
      status:
        | "stale"
        | "own_budget"
        | "missing_budget"
        | "no_rate"
        | "over_burst"
        | "granted"
        | "denied"
        | "scheduled";
    };

/** Options of one handler checkpoint. */
export interface CheckpointOptions {
  permit?: CheckpointPermit;
  /**
   * The JSON input of the operation. If the name is stored with the fingerprint of a different
   * input, the call fails with `CheckpointInputConflictError` and the operation does not run. If
   * either side has no input, the call does not compare inputs.
   */
  input?: Json;
}

/** Options of one fenced checkpoint write. */
export interface SaveCheckpointOptions {
  /** The fingerprint of the input, from `checkpointInputFingerprint`. Omit it for no input. */
  inputFingerprint?: string;
}

/** Latest mutable progress projection for a stable task identity. */
export interface TaskProgress<TValue extends Json = Json> {
  taskId: string;
  value: TValue;
  /** Monotonic accepted-change revision for this task. */
  revision: bigint;
  /** Attempt that wrote the latest value. */
  attempt: number;
  /** Ownership generation that authorized the latest value. */
  fenceToken: bigint;
  workerId: string;
  createdAt: Date;
  updatedAt: Date;
}

/** One immutable named durable timer boundary. */
export interface TaskWait {
  taskId: string;
  name: string;
  mode: "relative" | "absolute";
  /** First committed relative duration. Later relative arguments for this name are ignored. */
  durationMs: number | null;
  /** Exact caller target for an absolute wait, or null for a relative wait. */
  requestedWakeAt: Date | null;
  /** PostgreSQL-computed durable target used by promotion. */
  wakeAt: Date;
  /** Logical attempt that first persisted this wait. */
  attempt: number;
  /** Ownership generation that authorized the first write. */
  fenceToken: bigint;
  workerId: string;
  createdAt: Date;
}

export type TaskState =
  | "blocked"
  | "scheduled"
  | "ready"
  | "active"
  | "succeeded"
  | "failed"
  | "canceled";

export interface TaskSnapshot<TResult extends Json = Json> {
  id: string;
  queue: string;
  type: string;
  concurrencyKey: string | null;
  /** The budget named by this task, if any. */
  budget?: string;
  /** Tokens per start, including a default of 1 when the task names a budget. */
  budgetCost?: number;
  priority: number;
  payload: Json;
  contractVersion: string | null;
  tags: string[];
  state: TaskState;
  prerequisiteTaskId: string | null;
  prerequisiteTaskIds: string[];
  dependencyPolicy: Omit<Dependencies, "prerequisiteTaskIds"> | null;
  blockedReason: "prerequisite_pending" | null;
  parentTaskId: string | null;
  childTaskIds: string[];
  currentAttempt: number;
  maxAttempts: number;
  retryPolicy: RetryPolicy | null;
  deadlineAt: Date | null;
  executionTimeoutMs: number | null;
  /** Current ownership generation, or zero before the first claim. */
  fenceToken: bigint;
  runAt: Date;
  result: TResult | null;
  error: Json | null;
  cancelRequestedAt: Date | null;
  /** Caller-provided attribution only. This does not claim that the caller was authorized. */
  cancelRequestedBy: string | null;
  cancelReason: string | null;
  /** Latest bounded mutable progress, retained across retries and terminal materialization. */
  progress: TaskProgress | null;
  createdAt: Date;
  updatedAt: Date;
}

/** All windows are explicit; null disables a category. Omitted work limits retain persisted values. */
export interface RetentionPolicyDefinition {
  taskIdentityRetentionDays: number | null;
  terminalOutcomeRetentionDays: number | null;
  taskEventRetentionDays: number | null;
  attemptHistoryRetentionDays: number | null;
  scheduleOccurrenceRetentionDays: number | null;
  /**
   * How long derived per-minute statistics are kept.
   *
   * Deliberately independent of every window above rather than bounded by task identity. A bucket
   * summarizes tasks, it does not attribute one, so keeping aggregates long after the history they
   * came from has been deleted is the intended use rather than a violation. Null keeps them forever.
   */
  statisticsRetentionDays: number | null;
  terminalTaskPruneLimit?: number;
  historyPartitionsPerPass?: number;
  defaultPartitionRowsPerPass?: number;
  occurrenceRowsPerPass?: number;
  statisticsRowsPerPass?: number;
}

/** Persisted retention policy plus its PostgreSQL-owned update timestamp. */
export interface RetentionPolicy extends Required<RetentionPolicyDefinition> {
  provenance: {
    taskIdentityRetentionDays: PolicyValueProvenance<number | null>;
    terminalOutcomeRetentionDays: PolicyValueProvenance<number | null>;
    taskEventRetentionDays: PolicyValueProvenance<number | null>;
    attemptHistoryRetentionDays: PolicyValueProvenance<number | null>;
    scheduleOccurrenceRetentionDays: PolicyValueProvenance<number | null>;
    statisticsRetentionDays: PolicyValueProvenance<number | null>;
    terminalTaskPruneLimit: PolicyValueProvenance<number>;
    historyPartitionsPerPass: PolicyValueProvenance<number>;
    defaultPartitionRowsPerPass: PolicyValueProvenance<number>;
    occurrenceRowsPerPass: PolicyValueProvenance<number>;
    statisticsRowsPerPass: PolicyValueProvenance<number>;
  };
  updatedAt: Date;
}

export type RetentionPolicySetting = keyof RetentionPolicyDefinition;

export interface RetentionPolicyImpact {
  eligible: {
    terminalTasks: number;
    taskEvents: number;
    attemptHistory: number;
    scheduleOccurrences: number;
    statistics: number;
  };
  capped: {
    terminalTasks: boolean;
    taskEvents: boolean;
    attemptHistory: boolean;
    scheduleOccurrences: boolean;
    statistics: boolean;
  };
}

/**
 * The relations cold export copies, one UTC day per segment. A fast-tier task keeps its attempts in
 * its `fast_task_outcome` row, so that row is its archived history.
 */
export type ColdExportDataset = "task_event" | "attempt_history" | "fast_task_outcome";

/**
 * Turn cold export on or off. Enabling starts each dataset at the UTC day of its oldest retained
 * row unless `from` names a day; the start never moves once a dataset has one.
 */
export interface ColdExportPolicyDefinition {
  enabled: boolean;
  from?: Date;
}

export interface ColdExportDatasetStatus {
  /** Exclusive, UTC-day-aligned. Every history day below it has a complete segment. */
  exportedThrough: Date | null;
  /** The newest day boundary a segment may end at: the day is closed and the rollup has passed it. */
  exportableThrough: Date;
  completeSegments: number;
  /** The segment an exporter currently holds, or was abandoned mid-export, if any. */
  exporting: { segmentStart: Date; attempts: number } | null;
  lastError: Json | null;
}

export interface ColdExportStatus {
  enabled: boolean;
  datasets: Record<ColdExportDataset, ColdExportDatasetStatus>;
  updatedAt: Date | null;
}

export interface MaintenancePolicyDefinition {
  timezone: string;
  partitionPreparationIntervalMs?: number;
  terminalCleanupIntervalMs?: number;
  /** Local wall-clock time in `HH:mm` form. The IANA timezone supplies daylight-saving rules. */
  historyRetentionLocalTime?: string;
  /**
   * Minimum delay between rolling-statistics rollup passes, shared by the whole fleet. Zero opts
   * out, which leaves operator windows fully derived from raw history and holds history retention
   * at the current rollup watermark.
   */
  statisticsRollupIntervalMs?: number;
  /** Distinct (queue, task type) groups kept per statistics bucket before folding into overflow. */
  statisticsGroupLimit?: number;
  /** Closed minutes re-derived behind the rollup watermark to absorb late-committing history. */
  statisticsRecomputeBuckets?: number;
}

export interface MaintenancePolicy extends Required<MaintenancePolicyDefinition> {
  provenance: {
    timezone: PolicyValueProvenance<string>;
    partitionPreparationIntervalMs: PolicyValueProvenance<number>;
    terminalCleanupIntervalMs: PolicyValueProvenance<number>;
    historyRetentionLocalTime: PolicyValueProvenance<string>;
    statisticsRollupIntervalMs: PolicyValueProvenance<number>;
    statisticsGroupLimit: PolicyValueProvenance<number>;
    statisticsRecomputeBuckets: PolicyValueProvenance<number>;
  };
  updatedAt: Date;
}

export interface PolicyValueProvenance<T> {
  source: "application" | "operator";
  applicationDefault: T;
}

export type MaintenancePolicySetting = keyof MaintenancePolicyDefinition;

/**
 * The person and the cause of an operator change of a retention or maintenance policy (ADR 0020).
 *
 * Workhorse stores one entry for each setting that the change sets or reverts. The dashboard shows
 * that entry under `lastChanges` of the policy. Workhorse stores a preview and a digest of
 * `requestId`, not the request ID.
 */
export interface PolicyChangeAudit {
  /** The operator who made the change. It must contain 1 to 200 characters. */
  actor: string;
  /** Why the operator made the change. It must contain 1 to 2,000 characters. */
  reason: string;
  /** The ID of the request that made the change. It must contain 1 to 512 UTF-8 bytes. */
  requestId: string;
}

/** Options of an override or a revert of a retention or maintenance policy. */
export interface PolicyChangeOptions {
  /**
   * The audit of the change. Without it, Workhorse removes the stored audit entry of each setting
   * that the change sets or reverts, so the dashboard shows no last change for that setting.
   */
  audit?: PolicyChangeAudit;
}

export interface RetentionCategoryValues<T> {
  taskIdentity: T;
  terminalOutcome: T;
  taskEvents: T;
  attemptHistory: T;
  scheduleOccurrences: T;
  statistics: T;
}

/**
 * Cap applied to health scans over unbounded history relations.
 *
 * Terminal state counts and the materialized-bucket count stop scanning here, so one snapshot
 * statement stays bounded no matter how much history is retained. Capped values are exact until
 * the cap and lower bounds beyond it, and each carries an explicit `capped` flag.
 */
export const HEALTH_HISTORY_SCAN_LIMIT = 100_000;

/** Stable machine-readable identifiers for queue health degradation. */
export type QueueHealthReasonCode =
  | "expired-leases"
  | "overdue-deadlines"
  | "overdue-execution-timeouts"
  | "overdue-external-waits"
  | "stalled-promotion"
  | "missing-history-partitions"
  | "rollup-stalled"
  | "retention-lag"
  | "terminal-cleanup-backlog"
  | "terminal-cleanup-stalled"
  | "eligible-history-partitions"
  | "default-history-rows"
  | "maintenance-failing"
  | "schedule-failing"
  | "concurrency-blocked"
  | "rate-limit-throttled"
  | "budget-blocked";

/**
 * One exceeded health budget.
 *
 * `observed` and `budget` share one unit per code: milliseconds for `stalled-promotion`,
 * `rollup-stalled`, `retention-lag`, `terminal-cleanup-backlog`, and `terminal-cleanup-stalled`;
 * plain counts for every other code. For `maintenance-failing`, the count is the newest recorded runs of the routine that failed
 * one after another.
 */
export interface QueueHealthReason {
  code: QueueHealthReasonCode;
  /** Critical means work is stopping or being lost; degraded costs storage or throughput. */
  severity: "critical" | "degraded";
  observed: number;
  budget: number;
  /** Present on per-queue codes: `concurrency-blocked` and `rate-limit-throttled`. */
  queue?: string;
  /** Present on `budget-blocked`, naming the budget that blocks ready tasks. */
  budgetName?: string;
  /** Present on `maintenance-failing`, naming the routine. */
  routine?: string;
  /** Present on `retention-lag`, naming the late retention category. */
  category?: keyof RetentionCategoryValues<unknown>;
}

/** Overall level plus every exceeded budget, most severe reasons first. */
export interface QueueHealthStatus {
  level: "healthy" | "degraded" | "critical";
  reasons: QueueHealthReason[];
}

/**
 * Thresholds separating expected operational noise from degradation.
 *
 * Zero-tolerance conditions such as expired leases or overdue deadlines have no budget entry;
 * any occurrence is critical.
 */
export interface QueueHealthBudgets {
  /**
   * How long a due scheduled runtime may stay unpromoted before promotion counts as stalled.
   * Generous against the worker tick cadence: one slow tick is load, sustained lag is an outage.
   */
  promotionLagMs: number;
  /**
   * A rollup this far behind is treated as stalled. History retention refuses to delete past the
   * watermark, so a stalled rollup turns into unbounded history growth.
   */
  rollupStalledLagMs: number;
  /** Grace for row-deleted retention categories before cleanup lag counts as degradation. */
  rowRetentionLagMs: number;
  /** Grace for partition-dropped categories; covers cadence plus a partial boundary day. */
  partitionRetentionLagMs: number;
  /** Completed history days allowed to await deletion before retention counts as behind. */
  eligibleHistoryPartitions: number;
  /**
   * How long a terminal cleanup backlog may last before `terminal-cleanup-backlog` fires. A schema
   * older than version 64 has no such budget and judges the backlog by `rowRetentionLagMs`, so this
   * reports that value there.
   */
  terminalCleanupBacklogMs: number;
}

/**
 * PostgreSQL-side observations included with a health snapshot.
 *
 * These are estimates and instantaneous server state, not transactional facts: relation
 * statistics lag until the statistics collector flushes, and activity is read outside the
 * snapshot statement. Correctness-sensitive counts live on {@link QueueHealth} itself.
 */
export interface QueueHealthObservations {
  relations: Array<{
    relation: string;
    totalBytes: number;
    tableBytes: number;
    indexBytes: number;
    liveTuples: number;
    deadTuples: number;
    modificationsSinceAnalyze: number;
    /** HOT updates divided by all updates, or null when no updates were observed. */
    hotUpdateRatio: number | null;
    lastVacuum: Date | null;
    lastAutovacuum: Date | null;
    /** Daily partitions attached to this relation; zero for ordinary tables. */
    partitions: number;
  }>;
  oldestTransactionAgeMs: number | null;
  /** Sessions currently waiting on PostgreSQL locks, excluding the health query itself. */
  lockWaitCount: number;
  /** Fraction of PostgreSQL's global async notification queue currently occupied. */
  notificationQueueUsage: number;
}

export interface QueueHealth {
  /**
   * Transaction timestamp of the snapshot statement.
   *
   * Every correctness-sensitive value below was read in one PostgreSQL statement, so they all
   * describe the queue as of this instant. Only `observations` is read outside the snapshot.
   */
  capturedAt: Date;
  /** Database-owned thresholds used to derive this snapshot's status. */
  budgets: QueueHealthBudgets;
  /** Canonical schema protocol version installed in this database. */
  schemaVersion: number | null;
  counts: Record<TaskState, number>;
  /**
   * True when terminal counts hit the bounded history scan cap and are lower bounds.
   * Live-state counts are always exact; only succeeded, failed, and canceled can cap.
   */
  terminalCountsCapped: boolean;
  readyDepth: number;
  scheduledDepth: number;
  /** Scheduled runtimes currently suspended at a named durable timer boundary. */
  sleepingTasks: number;
  /** Durable timer runtimes whose not-before target has passed but remain unpromoted. */
  overdueWaits: number;
  /** Earliest not-before target among currently suspended durable timers. */
  nextWakeAt: Date | null;
  activeLeases: number;
  expiredLeases: number;
  /** Dependency pressure and retained policy-selected failure outcomes. */
  dependencies: {
    blockedTasks: number;
    pendingEdges: number;
    failedResolutions: number;
    /** The last terminal prune deleted nothing while its candidate window contained dependency pins. */
    retentionPruneStarved: boolean;
    /** True when at least one value is a lower bound at the operations scan limit. */
    capped: boolean;
  };
  /** Parent-child orchestration pressure and retained policy-selected terminal evidence. */
  children: {
    waitingParents: number;
    pendingChildren: number;
    unjoinedResults: number;
    failedParents: number;
    canceledParents: number;
    /** True when at least one value is a lower bound at the operations scan limit. */
    capped: boolean;
  };
  /** Bounded signal and human-decision lifecycle diagnostics without task or wait-name labels. */
  externalWaits: {
    pendingSignals: number;
    pendingHumanDecisions: number;
    overdue: number;
    oldestPendingAgeMs: number | null;
    /** Rejected signal deliveries and human decisions in the trailing 24 hours. */
    rejectedDeliveries: number;
    /** True when any pending or recent-rejection sample reached the operations scan limit. */
    capped: boolean;
  };
  oldestReadyAgeMs: number | null;
  /** Pressure from absolute deadlines among live runtimes. */
  deadlinePressure: {
    pending: number;
    overdue: number;
    dueWithinMinute: number;
    earliestAt: Date | null;
  };
  /** Active attempts with a persisted execution timeout target. */
  activeExecutionTimeouts: number;
  /** Active attempts whose execution timeout target has elapsed but is not yet reaped. */
  overdueExecutionTimeouts: number;
  /** Scheduled runtimes, durable waits included, whose run-at target has passed unpromoted. */
  overdueScheduled: number;
  /** Age of the longest-unpromoted due scheduled runtime, or null when none is due. */
  oldestOverdueScheduledAgeMs: number | null;
  /** Bounded queue concurrency utilization without raw concurrency-key labels. */
  concurrencyPolicies: {
    policies: Array<{
      namespace: string;
      queue: string;
      maxActive: number;
      active: number;
      available: number;
      blockedReady: number;
      maxActivePerKey: number | null;
      saturatedKeys: number;
      highestKeyActive: number;
    }>;
    capped: boolean;
  };
  /** Bounded token-bucket pressure. Ready counts are lower bounds when `capped` is true. */
  rateLimitPolicies: {
    policies: RateLimitStatus[];
    capped: boolean;
  };
  /** Bounded named-budget pressure across queues. Ready counts are lower bounds when `capped`. */
  budgetPolicies: {
    budgets: BudgetStatus[];
    capped: boolean;
  };
  /**
   * Rolling-statistics rollup progress.
   *
   * `lagMs` is how far the watermark trails now. Raw history retention refuses to delete past the
   * watermark, so a stalled rollup shows up here and as growing retention lag rather than as
   * silently incomplete operator windows.
   */
  statistics: {
    rolledUpThrough: Date;
    lagMs: number;
    lastRunAt: Date | null;
    /** Materialized minute buckets, and the span they currently cover. */
    buckets: number;
    /** True when the bucket count hit the bounded history scan cap and is a lower bound. */
    bucketsCapped: boolean;
    oldestBucketAt: Date | null;
    newestBucketAt: Date | null;
  };
  retentionPolicy: RetentionPolicy;
  /** Delay beyond each enabled policy cutoff. Null means disabled or no retained data. */
  retentionLagMs: RetentionCategoryValues<number | null>;
  /**
   * Oldest retained timestamp of each category. `taskIdentity` comes from the first five rows of
   * each terminal retention index, so it can be later than the oldest terminal task, and no lag or
   * reason reads it.
   */
  oldestRetainedAt: RetentionCategoryValues<Date | null>;
  /**
   * Start of the first terminal cleanup pass that ended with a full batch and left eligible rows
   * behind. Null while terminal cleanup keeps pace. A value older than the
   * `terminalCleanupBacklogMs` budget raises `terminal-cleanup-backlog`.
   */
  terminalCleanupBacklogSince: Date | null;
  eligibleHistoryPartitions: {
    taskEvents: number;
    attemptHistory: number;
  };
  defaultHistoryRows: {
    taskEvents: number;
    attemptHistory: number;
  };
  /** True when the corresponding fallback-row count hit the 10,001-row health scan cap. */
  defaultHistoryRowsCapped: {
    taskEvents: boolean;
    attemptHistory: boolean;
  };
  /**
   * Existence of the UTC-daily history partitions for today plus the next three days.
   * A missing day means partition preparation is not keeping ahead of writes.
   */
  historyPartitionDays: Array<{
    /** UTC day in `YYYYMMDD` form, matching the partition name suffix. */
    day: string;
    startsAt: Date;
    hasTaskEvents: boolean;
    hasAttemptHistory: boolean;
  }>;
  /** Budget evaluation of this snapshot. Budgets are caller-overridable per call. */
  status: QueueHealthStatus;
  /** Lagging PostgreSQL statistics and server state, separated from the transactional facts. */
  observations: QueueHealthObservations;
}

/** One worker's self-reported runtime state, pushed on its registration cadence. */
export interface WorkerRegistration {
  workerName?: string | null;
  workerId: string;
  /**
   * Identifies this process incarnation of `workerId`.
   *
   * A refresh from the same instance preserves an operator pause; a new instance clears it, so a
   * restarted worker always comes back running.
   */
  instanceId: string;
  /** Host this worker runs on, recorded independently of what the worker is called. */
  hostname: string;
  /** Operating-system process id of this worker. */
  pid: number;
  /** Queue this worker claims from. Deprecated in favor of `queues`. */
  queue?: string;
  /** Queues this worker claims from. Defaults to the queue's own default. */
  queues?: readonly string[];
  /** Schedule namespaces this worker offers for evaluation. */
  scheduleNamespaces?: readonly string[];
  concurrency: number;
  leaseMs?: number;
  heartbeatMs?: number;
  pollMs?: number;
  maintenanceIntervalMs?: number;
  maintenanceRoutinePollMs?: number;
  registryIntervalMs?: number;
  activeSlots: number;
  draining: boolean;
}

/** Result of an operator pause request against one registered worker. */
export interface WorkerPauseResult {
  workerId: string;
  paused: boolean;
  /** Bounded audit attribution, never authorization. */
  pausedBy: string | null;
  reason: string | null;
  pausedAt: Date | null;
  lastHeartbeatAt: Date;
}

/** One row of the durable worker fleet registration. */
export interface WorkerRegistryEntry extends WorkerPauseResult {
  workerName: string | null;
  /** The process incarnation currently holding this worker id. */
  instanceId: string;
  hostname: string;
  pid: number;
  queues: string[];
  /** Schedule namespaces this worker offers for evaluation. */
  scheduleNamespaces: string[];
  /** First configured queue, retained for source compatibility. */
  queue: string;
  concurrency: number;
  activeSlots: number;
  draining: boolean;
  startedAt: Date;
}
