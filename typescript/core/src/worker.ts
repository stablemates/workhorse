import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { hostname } from "node:os";
import {
  CancellationRequestedError,
  DeadlineExceededError,
  ExecutionTimeoutError,
  FastTierUnsupportedError,
  safeErrorType,
  WorkhorseError,
} from "./errors.js";
import { Queue } from "./queue.js";
import type {
  CompensationRequest,
  PublishedTaskState,
  TaskUpdateDecision,
  TaskUpdateDelivery,
} from "./queue/durable-operations.js";
import {
  checkNameSize,
  checkQueueName,
  validateHandlerVersion,
} from "./queue/enqueue-contracts.js";
import {
  errorForTelemetry,
  inspectableThrownValue,
  type FailureStatus,
} from "./queue/claim-lease-fence.js";
import { replayFailure } from "./queue/replay-conflicts.js";
import { CheckpointPermitConfigurationError } from "./checkpoint-permit.js";
import { jitterDuration } from "./notifications.js";
import type { TaskNotificationSubscription } from "./notifications.js";
import { heartbeatRoundBoundMs, HeartbeatRoundTimeoutError } from "./heartbeat-round.js";
import {
  HeartbeatGateClosedError,
  heartbeatStartupBudgetMs,
  MINIMUM_REMAINING_MS,
  withClaimGate,
} from "./heartbeat-connection.js";
import { MAX_TIMER_DELAY_MS, monotonicNow } from "./timers.js";
import type {
  ScheduleWaitRequest,
  ScheduleWaitResult,
} from "./queue/checkpoints-progress-waits.js";
import type { ExternalWaitOptions } from "./queue/external-waits.js";
import type { WaitForSignalResult } from "./queue/signals.js";
import type { StoredSchedule } from "./queue/cron-schedules.js";
import type { MaintenancePhaseResult } from "./queue/retention-maintenance.js";
import { WorkerLogSink } from "./stdout-log.js";
import {
  extractTraceContext,
  heartbeatRoundFailureReason,
  taskMetricAttributes,
  taskSpanAttributes,
  recordHeartbeatLateRenewals,
  recordHeartbeatRoundFailure,
  recordMaintenanceMetrics,
  telemetryMetrics,
  type WorkhorseTelemetrySpan,
  withSpan,
  type TaskExecutionOutcome,
} from "./telemetry.js";
import type { TaskGroupLink } from "./queue/task-groups.js";
import type {
  CheckpointOptions,
  CheckpointPermitResult,
  ChildTaskOptions,
  ChildOutcomes,
  EnqueueRequest,
  EnqueueResult,
  ChildTaskRequest,
  NamedChildTaskOptions,
  NamedChildTaskRequest,
  BatchExecutionRecord,
  ClaimedTask,
  ClaimOptions,
  CompletionClaim,
  CompletionClaimResult,
  CreateChildResult,
  CreateChildrenResult,
  ExpireOwnedStatus,
  ReleaseOwnedStatus,
  SaveCheckpointOptions,
  TaskCheckpoint,
  TaskProgress,
  TaskWait,
  HeartbeatBatchStatus,
  HeartbeatStatus,
  Json,
  WorkerRegistration,
} from "./types.js";
import {
  type WorkerCompletionPreparation,
  type WorkerHeartbeatChannel,
  type WorkerHeartbeatReservation,
  type WorkerReadinessFailure,
  type WorkerQueueTierRead,
  workerCheckpointsRead,
  workerCompletionPrepare,
  workerCompletionPrepareFor,
  workerStatementWatch,
  type WatchedCompletionClaim,
  type WorkerCompletionWrites,
  type WorkerStatementWatch,
  workerHeartbeatReservation,
  rejectRemovedWorkerOptions,
  workerHeartbeatReservationProblem,
  workerStatementPoolCapacity,
  workerListenerPoolMaxSize,
  workerProgressRead,
  workerCooldown,
  workerCheckpointPermit,
  workerQueueTierRead,
  workerSchemaCheck,
  workerWaitsRead,
  type WorkerSchemaCheck,
  WORKER_OPERATIONS,
  workerOperation,
} from "./worker-internal.js";
import {
  onWorkerShutdownAbort,
  reportWorkerFailure,
  reportWorkerStartup,
} from "./worker-failure.js";
import { createHandlerContext, omitVersionedOperations } from "./handler-context.js";
import { TaskAttempt } from "./task-attempt.js";

const DEFAULT_POLL_MS = 250;
const DEFAULT_NOTIFICATION_FALLBACK_POLL_MS = 5_000;
const MAX_EMPTY_POLL_MS = 5_000;
const LISTENER_STARTUP_GRACE_MS = 5_000;
const NOTIFICATION_CLAIM_DELAY_MS = 50;
/**
 * Claims in a row that only release their tasks before the run loop starts a release wait. A
 * release gives the task a new place behind the other ready tasks of its priority, so each claim
 * of the run reaches the next task (ADR 0126).
 */
const RELEASE_RUN_LIMIT = 10;

/**
 * Free slots that let a second claim start while one is in flight: a quarter of the concurrency,
 * rounded up. Exported for the runtime conformance fixture.
 */
export function dispatchRefillBatch(concurrency: number): number {
  return Math.ceil(concurrency / 4);
}

/**
 * How long a worker treats a full-tier queue as full-tier before it reads the tier again. A tier
 * change reaches a running worker within this interval.
 */
const TIER_PROBE_INTERVAL_MS = 30_000;
// The hook that records the return of a handler, for each handler context. A batch member records
// its return when the batch callback returns, because its own handler returns only later.
const handlerReturns = new WeakMap<object, () => void>();
// A reporter callback that always fails writes at most one report in this interval.
const REPORTER_FAILURE_REPORT_INTERVAL_MS = 60_000;
// The longest base delay before a busy retry. The retry waits base × (1 + random), with
// base = min(BUSY_RETRY_BASE_MS, heartbeatMs / 8).
const BUSY_RETRY_BASE_MS = 100;
// The shortest bound a busy retry on the reserved connection runs with: the time a round needs at
// the settings statement, plus a margin for the payload, the wait for the connection, and BEGIN.
const BUSY_RETRY_MARGIN_MS = 12;
const BUSY_RETRY_MINIMUM_MS = MINIMUM_REMAINING_MS + BUSY_RETRY_MARGIN_MS;

type ReporterName = "onRegistrationError" | "onNotificationError" | "onMaintenance";

// The workhorse.worker.reporter value of each reporter callback. Every SDK uses the same values.
const REPORTER_ATTRIBUTE_VALUES: Readonly<Record<ReporterName, string>> = {
  onRegistrationError: "registration_error",
  onNotificationError: "notification_error",
  onMaintenance: "maintenance",
};

interface ReporterFailureState {
  reportedAt: number;
  // Failures since reportedAt that the worker did not report.
  suppressed: number;
}

/** One registered lease in the heartbeat batch. Each attempt registers its own object. */
interface HeartbeatLease {
  task: ClaimedTask;
  status: (status: HeartbeatBatchStatus, sentAt: number) => void;
  /** The end of the attempt's local lease window, or undefined once the window is closed. */
  leaseEndsAt: () => number | undefined;
}

/**
 * Slot cohorts a worker without a `cohorts` option uses (ADR 0076, SM-919 addendum). With a known
 * pool size, it keeps one pooled connection per cohort after the listener and the heartbeat
 * connection take theirs.
 */
function defaultDispatchCohorts(concurrency: number, spareConnections?: number): number {
  const cohorts = concurrency < 8 ? 1 : Math.min(8, Math.max(2, Math.ceil(concurrency / 8)));
  return spareConnections === undefined
    ? cohorts
    : Math.max(1, Math.min(cohorts, spareConnections));
}

/** Slots the dispatch loop set aside for the tasks one fused completion claims. */
interface CompletionReservation {
  claim: CompletionClaim;
  /** Hands the claimed tasks to the loop, or null when the completion failed. */
  settle(claimed: readonly ClaimedTask[] | null): void;
}

/** Tasks one claim pass leased, and the error that ended the pass early, if any. */
interface ClaimAttempt {
  claimed: ClaimedTask[];
  error?: unknown;
}

/**
 * @internal Crash boundary a test or benchmark asks a worker to model process loss at. This is
 * test support, not application API: `stripInternal` keeps it out of the published declarations,
 * and the repository's own suites import it from `src/worker.ts`.
 */
export type Failpoint =
  | "afterClaim"
  | "beforeHandler"
  | "afterHandler"
  | "beforeComplete"
  | "afterComplete";
export interface HandlerContext<TPayload extends Json = Json> {
  task: ClaimedTask<TPayload>;
  signal: AbortSignal;
  /** Read a previously persisted restart boundary without executing user code. */
  getCheckpoint<TValue extends Json = Json>(name: string): Promise<TaskCheckpoint<TValue> | null>;
  /** Read an immutable named durable wait from the current handler activation's snapshot. */
  getWait(name: string): Promise<TaskWait | null>;
  /** Read the latest mutable progress observed by this handler activation. */
  getProgress<TValue extends Json = Json>(): Promise<TaskProgress<TValue> | null>;
  /** Replace the latest mutable progress under the current fenced lease. */
  setProgress<TValue extends Json>(value: TValue): Promise<TaskProgress<TValue>>;
  cooldown(budgetName: string, delayMs: number): Promise<Date | null>;
  continueAsNew(payload: TPayload): Promise<never>;
  /**
   * Return the persisted value when this name already exists. Otherwise run the operation and
   * immutably persist its JSON result under the current fenced lease.
   *
   * The operation must return a JSON value or no value. If it returns `undefined`, the checkpoint
   * stores JSON `null` and returns `null`, so a retry does not run the operation again. Each other
   * value must be JSON: a value that JSON cannot store as given, such as `NaN` or a `Map`, fails
   * with a `TypeError` after the operation ran, and a retry runs the operation again.
   *
   * With `options.input`, the checkpoint also stores the fingerprint of the input. A later call
   * whose input has a different fingerprint fails with `CheckpointInputConflictError`.
   */
  checkpoint<TValue extends Json>(
    name: string,
    operation: () => Promise<TValue> | TValue,
    options?: Pick<CheckpointOptions, "input">,
  ): Promise<TValue>;
  checkpoint<TValue extends Json>(
    name: string,
    operation: () => Promise<TValue> | TValue,
    options?: CheckpointOptions,
  ): Promise<TValue>;
  checkpoint(
    name: string,
    operation: () => Promise<void> | void,
    options?: CheckpointOptions,
  ): Promise<null>;
  /** Suspend this task without consuming its logical attempt until the relative timer is due. */
  sleep(name: string, durationMs: number): Promise<void>;
  /** Suspend this task without consuming its logical attempt until the absolute target is due. */
  sleepUntil(name: string, wakeAt: Date): Promise<void>;
  /** Suspend until one idempotent external delivery supplies this named signal payload. */
  waitForSignal<TPayload extends Json = Json>(
    name: string,
    options?: ExternalWaitOptions,
  ): Promise<TPayload>;
  receiveSignal<TPayload extends Json = Json>(
    name: string,
    receiveId: string,
    options?: ExternalWaitOptions,
  ): Promise<TPayload>;
  /** Suspend until an operator completes this named human decision with a bounded result. */
  waitForHuman<TContext extends Json, TResult extends Json = Json>(
    name: string,
    context: TContext,
    options?: ExternalWaitOptions,
  ): Promise<TResult>;
  /** Create or replay one named child and return its retained successful result after resumption. */
  runChild<TChildPayload extends Json, TResult extends Json = Json>(
    name: string,
    type: string,
    payload: TChildPayload,
    options?: ChildTaskOptions,
  ): Promise<TResult>;
  /** Create or replay a bounded named child set and return every terminal outcome by name. */
  runChildren<TResult extends Record<string, Json> = Record<string, Json>>(
    children: readonly ChildTaskRequest[],
  ): Promise<ChildOutcomes<TResult>>;
  /** Join a bounded child set only when every child succeeds. */
  runChildrenAll<TResult extends Record<string, Json> = Record<string, Json>>(
    children: readonly ChildTaskRequest[],
  ): Promise<TResult>;
  runChildIn<TChildPayload extends Json, TResult extends Json = Json>(
    joinName: string,
    name: string,
    type: string,
    payload: TChildPayload,
    options?: NamedChildTaskOptions,
  ): Promise<TResult>;
  runChildrenIn<TResult extends Record<string, Json> = Record<string, Json>>(
    joinName: string,
    children: readonly NamedChildTaskRequest[],
  ): Promise<ChildOutcomes<TResult>>;
  runChildrenAllIn<TResult extends Record<string, Json> = Record<string, Json>>(
    joinName: string,
    children: readonly NamedChildTaskRequest[],
  ): Promise<TResult>;
  /** The task group of this task, as a member task or as a callback task (ADR 0095). */
  taskGroup: TaskGroupContext;
}

export interface VersionedHandlerContext<
  TPayload extends Json = Json,
> extends HandlerContext<TPayload> {
  /**
   * Register before external work. Supply the same input and business key on every retry.
   * Use a distinct, idempotent reversal key. The tick enqueues cleanup in reverse registration
   * order. This does not guarantee execution order or exactly one external effect.
   */
  registerCompensation(name: string, input: Json, cleanup: CompensationRequest): Promise<number>;
  /**
   * Retry an idempotent operation with a durable wait. The limit of 1 to 100 starts spans task
   * attempts. Use a delay of 1 to 31536000000 ms. Do not combine with checkpoint permits.
   */
  retryCheckpoint<TValue extends Json>(
    name: string,
    input: Json,
    maxStarts: number,
    delayMs: number,
    operation: () => Promise<TValue> | TValue,
  ): Promise<TValue>;
  retryCheckpoint(
    name: string,
    input: Json,
    maxStarts: number,
    delayMs: number,
    operation: () => Promise<void> | void,
  ): Promise<null>;
  /** Publish the same initial state on each claim. A replay keeps the latest state. */
  publishState(initial: Json): Promise<void>;
  /** Read the current state and revision. Do not cache the revision across updates. */
  getTaskState<TState extends Json = Json>(): Promise<PublishedTaskState<TState> | null>;
  /** Suspend until delivery. Only a delivery with status `delivered` needs a decision. */
  receiveUpdate<TInput extends Json = Json>(receiveId: string): Promise<TaskUpdateDelivery<TInput>>;
  /** Commit a decision and any state change together at the given revision. */
  acknowledgeUpdate(
    receiveId: string,
    requestId: string,
    revision: number,
    decision: TaskUpdateDecision,
  ): Promise<"applied" | "rejected">;
}

/** Task group operations of one handler activation. */
export interface TaskGroupContext {
  /**
   * Read the group this task is a member of, or whose callback this task is, with its counts.
   * Returns null for a task with no group. The activation reads it one time and keeps it.
   */
  get(): Promise<TaskGroupLink | null>;
  /**
   * Add up to 1,000 tasks to the group of this member task, under the current fenced lease. A
   * running member task can add tasks after the seal, until its group is canceled.
   */
  add(requests: readonly EnqueueRequest[]): Promise<EnqueueResult[]>;
}

/**
 * The value that a handler can return. A handler whose result type includes `null`, such as the
 * default `Json`, can also return no value, and the worker stores the result `null` (ADR 0119). A
 * handler whose result type excludes `null` must return a value of that type.
 */
export type HandlerResult<TResult extends Json = Json> =
  | TResult
  | (null extends TResult ? void : never);

/**
 * A task handler. Code that calls a handler gets a {@link HandlerResult}, which can be `undefined`.
 * Write `(await handler(payload, context)) ?? null` to read the value that the worker stores.
 */
export type Handler<TPayload extends Json = Json, TResult extends Json = Json> = (
  payload: TPayload,
  context: HandlerContext<TPayload>,
) => Promise<HandlerResult<TResult>> | HandlerResult<TResult>;

export type VersionedHandler<TPayload extends Json = Json, TResult extends Json = Json> = (
  payload: TPayload,
  context: VersionedHandlerContext<TPayload>,
) => Promise<HandlerResult<TResult>> | HandlerResult<TResult>;

/** Per-task batch context without APIs that suspend and replay an individual handler. */
export type BatchHandlerContext<TPayload extends Json = Json> = Omit<
  HandlerContext<TPayload>,
  | "continueAsNew"
  | "checkpoint"
  | "sleep"
  | "sleepUntil"
  | "waitForSignal"
  | "receiveSignal"
  | "waitForHuman"
  | "runChild"
  | "runChildren"
  | "runChildrenAll"
  | "runChildIn"
  | "runChildrenIn"
  | "runChildrenAllIn"
> & {
  checkpoint<TValue extends Json>(
    name: string,
    operation: () => Promise<TValue> | TValue,
    options?: Pick<CheckpointOptions, "input">,
  ): Promise<TValue>;
  checkpoint(
    name: string,
    operation: () => Promise<void> | void,
    options?: Pick<CheckpointOptions, "input">,
  ): Promise<null>;
};

/** One independently leased task delivered to a shared batch-handler invocation. */
export interface BatchHandlerItem<TPayload extends Json = Json> {
  payload: TPayload;
  context: BatchHandlerContext<TPayload>;
}

/** The handler result for one independently settled member of a batch. */
export type BatchHandlerOutcome<TResult extends Json = Json> =
  | { status: "succeeded"; result: TResult }
  | { status: "failed"; error: unknown };

/**
 * A compatible group of tasks from one queue and task type. Outcomes correspond by array position;
 * throwing or returning an invalid outcome list fails every member through its own fenced lifecycle.
 */
export type BatchHandler<TPayload extends Json = Json, TResult extends Json = Json> = (
  items: readonly BatchHandlerItem<TPayload>[],
) => Promise<readonly BatchHandlerOutcome<TResult>[]> | readonly BatchHandlerOutcome<TResult>[];

export interface BatchHandlerOptions {
  /** Accept tasks without a version and tasks pinned to this exact version. */
  handlerVersion?: string;
  /** Maximum tasks delivered in one invocation. It cannot exceed the worker's task concurrency. */
  maxSize: number;
  /** Maximum time after the first member arrives before a partial batch dispatches. */
  lingerMs: number;
}

export type WorkerMaintenanceLoop = "tick" | "statistics_rollup" | "background_routines";

export interface WorkerMaintenanceTelemetry extends MaintenancePhaseResult {
  loop: WorkerMaintenanceLoop;
  observedAt: string;
}

/**
 * The queue protocol consumed by {@link Worker}.
 *
 * This interface is the wire boundary for future Worker SDKs. An implementation may execute the
 * operations in-process or transport them to another runtime, but it must preserve their durable
 * claim, fence, cancellation, wait, maintenance, and worker-registration semantics. Notification
 * methods are an optional wake-up capability; implementations that omit them retain correct
 * dispatch through bounded polling.
 */
export interface WorkerQueueApi {
  readonly defaultQueue: string;
  supportsTaskNotifications?(): boolean;
  subscribeToTaskNotifications?(
    queueName: string,
    wake: () => void,
    error: (error: unknown) => void,
  ): Promise<TaskNotificationSubscription | null>;
  claim(workerId: string, options?: ClaimOptions): Promise<ClaimedTask | null>;
  claimMany?(workerId: string, limit: number, options?: ClaimOptions): Promise<ClaimedTask[]>;
  /**
   * Claims from a fast-tier queue (ADR 0077) and rejects with `FastTierUnsupportedError` for a
   * full-tier one. A worker uses it to learn which of its queues are fast-tier.
   */
  claimFast?(workerId: string, limit: number, options?: ClaimOptions): Promise<ClaimedTask[]>;
  /** Completes a fast-tier attempt and claims replacements in the same round trip. */
  completeAndClaim?(
    task: ClaimedTask,
    workerId: string,
    result: Json,
    claim: CompletionClaim,
  ): Promise<CompletionClaimResult>;
  recordBatchDispatch?(batch: BatchExecutionRecord): Promise<void>;
  recordBatchFailure?(batch: BatchExecutionRecord): Promise<void>;
  heartbeatStatus(task: ClaimedTask, workerId: string, leaseMs?: number): Promise<HeartbeatStatus>;
  heartbeatMany?(
    tasks: readonly ClaimedTask[],
    workerId: string,
    leaseMs?: number,
  ): Promise<Map<string, HeartbeatBatchStatus>>;
  expireOwned(task: ClaimedTask, workerId: string): Promise<ExpireOwnedStatus>;
  releaseOwned(task: ClaimedTask, workerId: string): Promise<ReleaseOwnedStatus>;
  acknowledgeCancel(task: ClaimedTask, workerId: string): Promise<boolean>;
  listCheckpoints(taskId: string): Promise<TaskCheckpoint[]>;
  registerCompensation?: Queue["registerCompensation"];
  checkpointRetry?: Queue["checkpointRetry"];
  publishTaskState?: Queue["publishTaskState"];
  getTaskState?: Queue["getTaskState"];
  receiveTaskUpdate?: Queue["receiveTaskUpdate"];
  acknowledgeTaskUpdate?: Queue["acknowledgeTaskUpdate"];
  checkpointPermit?(
    task: ClaimedTask,
    workerId: string,
    name: string,
    fingerprint: string | null,
    budget: string,
    cost: number,
    suspend: boolean,
  ): Promise<CheckpointPermitResult>;
  saveCheckpoint<TValue extends Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    value: TValue,
    options?: SaveCheckpointOptions,
  ): Promise<TaskCheckpoint<TValue>>;
  getProgress(taskId: string): Promise<TaskProgress | null>;
  continueAsNew?(task: ClaimedTask, workerId: string, payload: Json): Promise<string>;
  cooldown?(
    task: ClaimedTask,
    workerId: string,
    budgetName: string,
    delayMs: number,
  ): Promise<Date | null>;
  updateProgress<TValue extends Json>(
    task: ClaimedTask,
    workerId: string,
    value: TValue,
  ): Promise<TaskProgress<TValue>>;
  listWaits(taskId: string): Promise<TaskWait[]>;
  scheduleWait(
    task: ClaimedTask,
    workerId: string,
    name: string,
    request: ScheduleWaitRequest,
  ): Promise<ScheduleWaitResult>;
  waitForSignal<TPayload extends Json = Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    options?: ExternalWaitOptions,
  ): Promise<WaitForSignalResult<TPayload>>;
  receiveSignal?<TPayload extends Json = Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    receiveId: string,
    options?: ExternalWaitOptions,
  ): Promise<WaitForSignalResult<TPayload>>;
  waitForHuman<TContext extends Json, TResult extends Json = Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    context: TContext,
    options?: ExternalWaitOptions,
  ): Promise<import("./queue/human-waits.js").WaitForHumanResult<TResult>>;
  createChild<TPayload extends Json, TResult extends Json = Json>(
    parent: ClaimedTask,
    workerId: string,
    name: string,
    type: string,
    payload: TPayload,
    options?: ChildTaskOptions,
  ): Promise<CreateChildResult<TResult>>;
  createChildren<TResult extends Record<string, Json> = Record<string, Json>>(
    parent: ClaimedTask,
    workerId: string,
    children: readonly ChildTaskRequest[],
  ): Promise<CreateChildrenResult<ChildOutcomes<TResult>>>;
  createChildrenAll<TResult extends Record<string, Json> = Record<string, Json>>(
    parent: ClaimedTask,
    workerId: string,
    children: readonly ChildTaskRequest[],
  ): Promise<CreateChildrenResult<TResult>>;
  createChildIn?: Queue["createChildIn"];
  createChildrenIn?: Queue["createChildrenIn"];
  createChildrenAllIn?: Queue["createChildrenAllIn"];
  /** Reads the task group of a task. Without it, `ctx.taskGroup` rejects. */
  findTaskGroup?(taskId: string): Promise<TaskGroupLink | null>;
  /** Adds tasks to the group of a running member task. Without it, `ctx.taskGroup.add` rejects. */
  addToTaskGroupAsMember?(
    task: ClaimedTask,
    workerId: string,
    requests: readonly EnqueueRequest[],
  ): Promise<EnqueueResult[]>;
  complete<TResult extends Json>(
    task: ClaimedTask,
    workerId: string,
    result: TResult,
  ): Promise<boolean>;
  fail(
    task: ClaimedTask,
    workerId: string,
    error: unknown,
    retryDelayMs?: number,
  ): Promise<FailureStatus>;
  tick(options?: {
    promoteLimit?: number;
    recoverLimit?: number;
  }): Promise<MaintenancePhaseResult[]>;
  runMaintenance(options?: { now?: Date }): Promise<MaintenancePhaseResult[]>;
  schedules(namespaces: readonly string[]): Promise<StoredSchedule[]>;
  fireSchedule(
    namespace: string,
    name: string,
    revision: bigint,
    occurrenceAt: Date,
  ): Promise<string | null>;
  fireDueSchedules(
    namespaces: readonly string[],
    now: Date | null,
    catchupLimit: number,
    evaluationWindowMs: number,
  ): Promise<void>;
  registerWorker(registration: WorkerRegistration): Promise<{ paused: boolean }>;
  deregisterWorker(workerId: string, instanceId: string): Promise<boolean>;
  pruneWorkerRegistry(maxAgeMs?: number): Promise<number>;
}

/** @internal Raised by an injected {@link Failpoint}, so it never reaches an application. */
export class InjectedCrashError extends WorkhorseError {
  constructor(readonly failpoint: Failpoint) {
    super(`Injected crash at ${failpoint}`);
    this.name = "InjectedCrashError";
  }
}

export { CancellationRequestedError, DeadlineExceededError, ExecutionTimeoutError };

export interface WorkerOptions {
  /** Queue name used for claims. */
  queue?: string;
  /** Queue names used for claims. The worker rotates across them under one concurrency budget. */
  queues?: readonly string[];
  workerName?: string | null;
  /** Maximum number of tasks this worker may execute concurrently. */
  concurrency?: number;
  /**
   * Groups that split the slots for fast-tier queues (ADR 0076). Each group batches its own
   * completions, so its handlers run while another group's completion is in flight. Full-tier
   * queues ignore it. Defaults to 1 below a concurrency of 8, otherwise one per 8 slots, rounded
   * up, from 2 to 8. When the queue's database is a pool, the default also leaves one connection
   * per cohort after the listener and the heartbeat connection. An explicit value is not capped.
   */
  cohorts?: number;
  /**
   * Ownership duration granted by claim and every accepted heartbeat. It must be from 100 through
   * 86,400,000 ms.
   */
  leaseMs?: number;
  /**
   * Local heartbeat interval. It must remain shorter than leaseMs. The smallest supported value
   * is 100 ms. The worker accepts a shorter value, but on a loaded host it can renew no lease.
   */
  heartbeatMs?: number;
  /**
   * Idle fallback polling delay. By default, `run()` waits five seconds while its notification
   * subscription is live. Without a live subscription, it starts at 250 milliseconds and backs off
   * after each empty claim, up to five seconds. An explicit value replaces both bases. While the
   * subscription is live, the worker waits the explicit value without the five-second cap. Each
   * wait has ±10% jitter. `runOnce()` does not wait: it claims on each call. An explicit value is
   * a safe integer from 1 through 2147483647.
   */
  pollMs?: number;
  /** Minimum delay between worker-owned maintenance and recurring schedule passes. */
  maintenanceIntervalMs?: number;
  /**
   * Minimum delay between checks for database-scheduled background maintenance routines, including
   * the rolling-statistics rollup. Each task's real cadence is maintenance policy read from
   * PostgreSQL; this option only bounds how often this process offers to run them.
   */
  maintenanceRoutinePollMs?: number;
  /**
   * Minimum delay between durable worker-registry refreshes.
   *
   * Each refresh publishes this worker's runtime state and reads back the operator-requested pause
   * flag, which is how an operator surface running in another process observes and controls a
   * worker it does not host. A pause therefore takes effect within roughly one interval, and is
   * cleared automatically if this process is replaced. Set to 0 to opt out of registration. An
   * unregistered worker does not shorten the expired-lease scan spacing, which follows the shortest
   * maintenance interval among live registered workers. While any are live, an expired lease can
   * wait up to that interval for recovery.
   */
  registryIntervalMs?: number;
  /**
   * Receives registration failures.
   *
   * Registration is not part of the dispatch contract, so a failure must never stop a worker from
   * claiming. It must not be invisible either: a worker that cannot register disappears from every
   * operator surface while continuing to run, which is indistinguishable from being dead.
   *
   * If the callback throws or returns a promise that rejects, the worker writes one log record about
   * the failure and continues. It writes at most one such record for each callback in each minute.
   */
  onRegistrationError?: (error: unknown) => void;
  /**
   * Receives LISTEN connection failures while durable fallback polling continues. A failure of
   * this callback has the same isolation as a failure of `onRegistrationError`.
   */
  onNotificationError?: (error: unknown) => void;
  /**
   * Receives one telemetry event for every SQL-owned maintenance phase. A failure of this callback
   * has the same isolation as a failure of `onRegistrationError`, and the worker keeps the
   * telemetry that it recorded before the call.
   */
  onMaintenance?: (telemetry: WorkerMaintenanceTelemetry) => void;
  /** Namespaces whose enabled recurring schedules this worker should evaluate and fire. */
  scheduleNamespaces?: readonly string[];
  /** Maximum missed occurrences fired for one schedule in one maintenance pass. */
  scheduleCatchupLimit?: number;
  /**
   * Override SQL-owned retry backoff, either fixed or derived from the attempt and claimed task.
   *
   * A callback returns `undefined` or a safe integer from 0 through 2147483647. `undefined` defers
   * to the task's persisted policy or the SQL compatibility default. Any other result, such as a
   * fraction, rejects the worker run before the failure write. Round and cap a jittered delay, for
   * example `(attempt) => Math.min(60_000, Math.round(1_000 * 2 ** attempt * Math.random()))`.
   */
  retryDelayMs?: number | ((attempt: number, task: ClaimedTask) => number | undefined);
  /** @internal Test-only crash hook. Injected crashes deliberately bypass normal fail/retry handling. */
  failpoint?: Failpoint | ((point: Failpoint, task: ClaimedTask) => boolean | Promise<boolean>);
}

// An interval drives a Node timer, which fires after 1 ms when its delay exceeds the timer maximum.
function requireTimerInterval(
  name: string,
  value: number,
  minimum: number,
  range = `between ${minimum} and ${MAX_TIMER_DELAY_MS}`,
): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > MAX_TIMER_DELAY_MS) {
    throw new Error(`${name} must be a safe integer ${range}`);
  }
}

/** The largest retry delay that `fail_v1` accepts: the PostgreSQL `integer` maximum. */
const MAX_RETRY_DELAY_MS = 2_147_483_647;
const RETRY_DELAY_RANGE = `between 0 and ${MAX_RETRY_DELAY_MS}`;

function requireSafeInteger(
  name: string,
  value: number,
  minimum: number,
  range = `at least ${minimum}`,
): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} must be a safe integer ${range}`);
  }
}

/**
 * Aborts when any input aborts, until `dispose()` removes its listeners from the inputs.
 *
 * `AbortSignal.any` keeps a record on each input for each composed signal. On Node 22 those records
 * stay while the input lives, so repeated waits on one long-lived caller signal grow without limit.
 * `addAbortListener` also sees an abort when another listener stops its propagation.
 */
function composeAbortSignals(inputs: readonly AbortSignal[]): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const listeners: Disposable[] = [];
  const dispose = (): void => {
    for (const listener of listeners.splice(0)) listener[Symbol.dispose]();
  };
  for (const input of inputs) {
    if (input.aborted) {
      dispose();
      controller.abort(input.reason);
      break;
    }
    listeners.push(
      addAbortListener(input, () => {
        dispose();
        controller.abort(input.reason);
      }),
    );
  }
  return { signal: controller.signal, dispose };
}

function workerHostname(): string {
  return hostname().replaceAll(/[^\w.-]/g, "-") || "unknown-host";
}

function generateWorkerId(): string {
  const suffix = `-${process.pid}-${randomUUID()}`;
  const host = hostname().replaceAll(/[^\w.-]/gu, "-") || "unknown-host";
  return host.slice(0, 200 - suffix.length) + suffix;
}

export interface WorkerRuntimeState {
  concurrency: number;
  activeSlots: number;
  /** Effective pause: either a local `pause()` call or an operator pause recorded in PostgreSQL. */
  paused: boolean;
  /** True only for a local `pause()` call. */
  locallyPaused: boolean;
  /** True only for an operator pause read back from the durable worker registry. */
  remotelyPaused: boolean;
  draining: boolean;
}

const workerOperationNames: ReadonlySet<string> = new Set(WORKER_OPERATIONS);

// Reports whether `queue` uses the method of Queue.prototype for `name`. A subclass override or an
// instance property replaces it.
function usesBuiltInMethod(queue: Queue, name: keyof Queue): boolean {
  return Reflect.get(queue, name, queue) === Queue.prototype[name];
}

// The worker view of a Workhorse Queue (ADR 0131 section 1). The trap runs at each property read,
// so a method that the application replaces after the constructor counts. A built-in method that
// writes worker records runs through the internal path with the sink of the worker. Each other
// method, also an override, runs on the Queue object without a sink, as before.
function queueAsWorkerApi(queue: Queue, sink: WorkerLogSink): WorkerQueueApi {
  return new Proxy(queue, {
    get(target, property) {
      if (property === "listCheckpoints") return target[workerCheckpointsRead].bind(target);
      if (property === "getProgress") return target[workerProgressRead].bind(target);
      if (property === "cooldown") return target[workerCooldown].bind(target);
      if (property === "checkpointPermit") return target[workerCheckpointPermit].bind(target);
      if (property === "listWaits") return target[workerWaitsRead].bind(target);
      const value: unknown = Reflect.get(target, property, target);
      if (
        typeof property === "string" &&
        workerOperationNames.has(property) &&
        value === Queue.prototype[property as keyof Queue]
      ) {
        const name = property as (typeof WORKER_OPERATIONS)[number];
        return (...args: unknown[]) => target[workerOperation](sink, name, args);
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as WorkerQueueApi;
}

/**
 * Bounded-concurrency polling worker for the validation protocol.
 *
 * PostgreSQL SKIP LOCKED distributes ready rows between workers, while each instance claims only
 * enough tasks to fill its configured local execution slots.
 */
export class Worker {
  private readonly queue: WorkerQueueApi;
  // The Workhorse Queue that the application gave, or undefined for a custom WorkerQueueApi. Only
  // a Workhorse Queue gets the internal path with the log sink.
  private readonly builtInQueue: Queue | undefined;
  // Each worker record goes through this sink: to a registered telemetry provider, or to standard
  // output (ADR 0131).
  private readonly logSink: WorkerLogSink;
  private readonly handlers = new Map<string, VersionedHandler>();
  readonly #workerId: string;
  private readonly workerName: string | null;
  private readonly batchHandlers = new WeakSet<VersionedHandler>();
  private readonly handlerVersions = new Map<string, string>();
  private readonly queueNames: readonly string[];
  private nextQueueIndex = 0;
  // The monotonic time when a claim last asked each queue for tasks, plain or fused. A worker with
  // more than one queue reads it so a fused refill cannot keep the other queues from a claim
  // (ADR 0076, rule 17).
  private readonly queueAskedAt = new Map<string, number>();
  private get workerQueueAttributes(): { "workhorse.worker.queues": string[] } {
    return { "workhorse.worker.queues": [...this.queueNames] };
  }
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  // The deadline of one heartbeat round on the reserved connection (heartbeatRoundBoundMs). Rounds
  // start on a fixed schedule, so after one timed-out round the next round still ends before the
  // lease when 2 × heartbeatMs + heartbeatRoundMs < leaseMs, as with the defaults.
  private readonly heartbeatRoundMs: number;
  // max(heartbeatMs, 5 s). It bounds the startup readiness check, the wait of runOnce() for the
  // reserved connection, and the unwind of run() after its handlers end (ADR 0071 rules 3 and 8).
  private readonly startupBudgetMs: number;
  // Ends the startup waits of the current run(), or the reservation wait of runOnce(), when stop()
  // is called.
  private abortRun: (() => void) | undefined;
  private readonly pollMs: number;
  // The caller's poll interval. Without one, the base follows the subscription at each wait.
  private readonly explicitPollMs: number | undefined;
  private readonly supportsNotifications: boolean;
  private readonly maintenanceIntervalMs: number;
  private readonly maintenanceRoutinePollMs: number;
  private readonly registryIntervalMs: number;
  private readonly scheduleNamespaces: readonly string[];
  private readonly scheduleCatchupLimit: number;
  public readonly concurrency: number;
  /** Slot cohorts for fast-tier dispatch. One cohort keeps every slot in one group. */
  public readonly cohorts: number;
  // When the last tick, routine poll and registration refresh ran, on the monotonic clock. A step of
  // the wall clock then cannot stop or hurry them (SM-1656).
  private lastTickAt = Number.NEGATIVE_INFINITY;
  private lastMaintenanceRoutinePollAt = Number.NEGATIVE_INFINITY;
  /**
   * Identifies the current run of this Worker to the durable registry.
   *
   * Each run() generates a new one, so every restart or replacement of a worker id arrives as a new
   * incarnation. That is what lets PostgreSQL scope an operator pause to a running process instead
   * of leaving it attached to a name that a later deployment will reuse. deregister_worker_v2 also
   * deletes the row only while it names this instance, so a late deregistration of an ended run
   * cannot delete the row of a later run.
   */
  private instanceId = randomUUID();
  private lastRegistryRefreshAt = Number.NEGATIVE_INFINITY;
  private registered = false;
  private pendingStopRegistrationRefresh: Promise<void> | undefined;
  // Every refreshRegistration() call in flight. The deregistration waits for each one, so no
  // registration write of a run commits after the delete of its row.
  private readonly pendingRegistrationRefreshes = new Set<Promise<void>>();
  // The first registration write of the current run(), which stop() can stop waiting for.
  private pendingStartupRegistration: Promise<void> | undefined;
  // Settles when every stop-path statement of the ended runs has settled. A later run waits for it
  // before it registers. deregister_worker_v2 fences the deregistration by instance, but a late
  // registration write of an ended run could still replace the row of the later run. Released SDKs
  // also call deregister_worker_v1, which deletes by worker ID only.
  private previousRunSettled: Promise<unknown> | undefined;
  private loggedRegistrationState:
    | { activeSlots: number; draining: boolean; paused: boolean }
    | undefined;
  private readonly latestMaintenance = new Map<string, WorkerMaintenanceTelemetry>();
  // For each reporter callback, when the worker last reported a failure of it.
  private readonly reporterFailures = new Map<ReporterName, ReporterFailureState>();
  private stopping = false;
  // The attempts whose handlers run now. The shutdown abort reaches each of them.
  private readonly activeAttempts = new Set<TaskAttempt>();
  // Set when the process runner aborted the handlers at the end of its shutdown grace. An attempt
  // that starts after that gets the abort at once.
  private shutdownAborted = false;
  private locallyPaused = false;
  private remotelyPaused = false;
  private activeSlots = 0;
  private draining = false;
  private running = false;
  private stopVersion = 0;
  // The run() and runOnce() calls that did not settle, counted from the call.
  private activeEntryCalls = 0;
  // Set by a stop() that came when no call was active. The next call takes it (ADR 0120).
  private stopBeforeNextCall = false;
  private executionTail: Promise<void> = Promise.resolve();
  /** Serializes only durable batch announcements; batch callbacks still execute concurrently. */
  private batchDispatchRecording: Promise<void> = Promise.resolve();
  // When each claimed task's claim request left, on the monotonic clock. It starts the task's first
  // local lease window.
  private readonly claimSentAt = new WeakMap<ClaimedTask, number>();
  // Tasks claimed from a queue that answered as fast-tier (ADR 0077). Their handlers get the
  // fast-tier context, and their completions take the fused path.
  private readonly fastTasks = new WeakSet<ClaimedTask>();
  // Queues that read or answered as full-tier, with the time to probe them again. A stale entry is
  // safe: PostgreSQL routes every claim and completion by the queue's current tier.
  private readonly fullTierUntil = new Map<string, number>();
  // Queues whose last claim answered as fast-tier.
  private readonly fastTierQueues = new Set<string>();
  // Tasks from a claim_many_v2 result, with the tier read they share. claim_many_v2 claims from a
  // queue that became fast-tier after its probe, and its tasks carry no tier marker.
  private readonly tierReads = new WeakMap<ClaimedTask, () => Promise<boolean>>();
  // The cohort each running task belongs to, so a completion the loop declines still batches with
  // its own cohort.
  private readonly taskCohorts = new WeakMap<ClaimedTask, number>();
  // Executions whose slot a fused completion already gave to a task it claimed.
  private readonly slotHandedOver = new WeakSet<ClaimedTask>();
  // Set while the dispatch loop runs, so a fused completion can claim into the slots it frees.
  private reserveCompletionClaim:
    | ((task: ClaimedTask) => CompletionReservation | undefined)
    | undefined;
  private readonly heartbeatLeases = new Map<string, HeartbeatLease>();
  private heartbeatTimer: NodeJS.Timeout | undefined;
  // True while heartbeatTimer waits for a busy retry, not for the next regular slot.
  private heartbeatTimerIsRetry = false;
  // The busy leases of the latest round, which a retry renews before the next regular slot, and the
  // monotonic time when that retry falls due. A round of either kind replaces both.
  private busyRetryLeases: HeartbeatLease[] | undefined;
  private busyRetryAt = 0;
  // True from the start of a round until it settles. A lease that registers during a round must
  // not start a second round.
  private heartbeatInFlight = false;
  // The monotonic time when the next round falls due: one heartbeatMs after the previous round
  // started, not after it ended. Undefined while no lease is registered.
  private nextHeartbeatAt: number | undefined;
  private heartbeatChannel: WorkerHeartbeatChannel | undefined;

  // The reserved heartbeat connection, taken on first use. A custom WorkerQueueApi lends none, so
  // its worker heartbeats through the queue's own transport.
  private reservedHeartbeatChannel(): WorkerHeartbeatChannel | undefined {
    if (this.heartbeatChannel !== undefined) return this.heartbeatChannel;
    const reservation = (this.queue as Partial<WorkerHeartbeatReservation>)[
      workerHeartbeatReservation
    ];
    this.heartbeatChannel = reservation?.call(this.queue, this.heartbeatMs);
    return this.heartbeatChannel;
  }

  // Runs a claim or a fused completion so that each of its claim statements reads the heartbeat
  // gate immediately before each attempt (withClaimGate). A worker without a reserved connection
  // has no gate.
  // The gate reads the channel that this call started with. A channel that the run's cleanup has
  // closed is not usable, so the cleanup can never open the gate for a statement still on its way.
  private gated<T>(operation: () => Promise<T>): Promise<T> {
    const channel = this.heartbeatChannel;
    if (channel === undefined) return operation();
    return withClaimGate(() => channel.usable(), operation);
  }

  // Runs the fused statement of a completion that claims under the slow-statement watch.
  private readonly watchClaim: WorkerStatementWatch = (statement) =>
    this.warnIfSlow("claim", statement);

  // Logs one warning when a maintenance pass or a claim still waits after the stop budget, so a
  // lock wait names its statement. The warning does not end, fail, or delay the statement.
  private async warnIfSlow<T>(
    statement: "maintenance" | "claim",
    operation: () => Promise<T>,
  ): Promise<T> {
    const startedAt = monotonicNow();
    const timer = setTimeout(
      () => {
        try {
          this.logSink.warn(
            "workhorse.worker.statement_slow",
            "Worker statement is still waiting after the stop budget",
            {
              "workhorse.worker.id": this.#workerId,
              "workhorse.worker.statement": statement,
              "workhorse.worker.elapsed_ms": Math.round(monotonicNow() - startedAt),
            },
          );
        } catch {
          // A failed log record must not fail the statement.
        }
      },
      Math.min(this.startupBudgetMs, MAX_TIMER_DELAY_MS),
    );
    timer.unref();
    try {
      return await operation();
    } finally {
      clearTimeout(timer);
    }
  }

  // ADR 0071 rule 6: no claim of any kind, ordinary or fused, while the reserved heartbeat
  // connection is not usable. A worker on a custom WorkerQueueApi has no reserved connection and no
  // gate.
  private heartbeatGateOpen(): boolean {
    return this.heartbeatChannel?.usable() ?? true;
  }

  private readinessRefusal(
    channel: WorkerHeartbeatChannel,
    failure: Exclude<WorkerReadinessFailure, { step: "stopped" }>,
    prefix = "Worker refused to start",
  ): Error {
    const what =
      failure.step === "heartbeat"
        ? "did not lend the dedicated heartbeat connection"
        : failure.reason === "timeout"
          ? "did not lend one more connection and answer the compatibility query on it"
          : "could not run the compatibility query on one more connection";
    return new Error(
      `${prefix}: ${channel.pool} ${what} within the startup budget of ` +
        `${this.startupBudgetMs} ms (max(heartbeatMs, 5000)). Give the pool more free connections.`,
      failure.cause === undefined ? undefined : { cause: failure.cause },
    );
  }

  // A running worker keeps its reservation between tasks; otherwise it is returned with the last
  // lease.
  private async releaseHeartbeatChannel(): Promise<void> {
    if (this.running || this.heartbeatLeases.size > 0) return;
    const channel = this.heartbeatChannel;
    this.heartbeatChannel = undefined;
    await channel?.close();
  }

  // A round falls due one heartbeatMs after the previous round started. A round that ends after
  // its next slot starts one overdue round at once, and the interval after it counts from that
  // start, so missed slots are never replayed. Between two slots, a busy retry renews only the
  // leases that the latest round reported busy. It shares the one-round-in-flight rule and never
  // moves the regular slot.
  private scheduleHeartbeatBatch(): void {
    if (this.heartbeatTimer !== undefined || this.heartbeatLeases.size === 0) return;
    const now = monotonicNow();
    // A first lease that registers while an old round is in flight sets its slot now, so the end of
    // that round does not move it.
    this.nextHeartbeatAt ??= now + this.heartbeatMs;
    if (this.heartbeatInFlight) return;
    const retry = this.busyRetryLeases !== undefined && this.busyRetryAt < this.nextHeartbeatAt;
    const dueAt = retry ? this.busyRetryAt : this.nextHeartbeatAt;
    this.heartbeatTimerIsRetry = retry;
    this.heartbeatTimer = setTimeout(
      () => {
        this.heartbeatTimer = undefined;
        if (this.heartbeatTimerIsRetry) {
          const selection = this.takeBusyRetry();
          if (selection === undefined) {
            this.scheduleHeartbeatBatch();
            return;
          }
          this.heartbeatInFlight = true;
          this.runHeartbeatBatch(selection);
          return;
        }
        this.heartbeatInFlight = true;
        this.runHeartbeatBatch();
      },
      Math.max(0, dueAt - now),
    );
    this.heartbeatTimer.unref();
  }

  // The busy leases that a retry can still renew: each is registered with the same lease object,
  // so a completed, replaced, or accepted lease is gone, and its local window has not ended. At
  // or after the next regular slot the retry is dropped, and the regular round takes every lease.
  private takeBusyRetry(): HeartbeatLease[] | undefined {
    const leases = this.busyRetryLeases;
    this.busyRetryLeases = undefined;
    const now = monotonicNow();
    if (leases === undefined || this.nextHeartbeatAt === undefined || now >= this.nextHeartbeatAt) {
      return undefined;
    }
    const selection = leases.filter((lease) => {
      if (this.heartbeatLeases.get(lease.task.id) !== lease) return false;
      const endsAt = lease.leaseEndsAt();
      return endsAt !== undefined && endsAt > now;
    });
    return selection.length === 0 ? undefined : selection;
  }

  // A busy retry falls due after a short delay with jitter: base × (1 + random), with
  // base = min(100 ms, heartbeatMs / 8). The jitter keeps two workers from meeting the same lock
  // holder in step.
  private busyRetryDelayMs(): number {
    const base = Math.min(BUSY_RETRY_BASE_MS, this.heartbeatMs / 8);
    return base * (1 + Math.random());
  }

  private runHeartbeatBatch(retrySelection?: readonly HeartbeatLease[]): void {
    const leases = retrySelection ?? [...this.heartbeatLeases.values()];
    // A lease renewed by this round runs from the moment the request left, which can only be
    // earlier than the database's renewal, so local lease windows never outlast the real ones.
    const sentAt = monotonicNow();
    // A busy retry does not move the regular schedule.
    if (retrySelection === undefined) this.nextHeartbeatAt = sentAt + this.heartbeatMs;
    this.busyRetryLeases = undefined;
    // A busy retry ends by the next regular slot and by the end of the earliest local lease window
    // in it, so it never renews a lease that the worker has already given up.
    const roundMs =
      retrySelection === undefined
        ? this.heartbeatRoundMs
        : Math.max(
            1,
            Math.floor(
              Math.min(
                this.heartbeatRoundMs,
                (this.nextHeartbeatAt ?? sentAt + this.heartbeatMs) - sentAt,
                ...retrySelection.map((lease) => (lease.leaseEndsAt() ?? sentAt) - sentAt),
              ),
            ),
          );
    const channel = this.reservedHeartbeatChannel();
    // A bounded busy retry with too little time left would fail before its heartbeat. It sends
    // nothing, and the next regular round renews every lease, the busy ones too.
    if (retrySelection !== undefined && channel !== undefined && roundMs < BUSY_RETRY_MINIMUM_MS) {
      this.heartbeatInFlight = false;
      this.scheduleHeartbeatBatch();
      return;
    }
    // A round on the reserved connection is bounded by heartbeatRoundMs, so a statement stuck on
    // it cannot hold back the next round.
    const heartbeat: Promise<Map<string, HeartbeatBatchStatus>> = channel
      ? this.builtInQueue === undefined || channel.heartbeatManyFor === undefined
        ? channel.heartbeatMany(
            leases.map((lease) => lease.task),
            this.#workerId,
            this.leaseMs,
            roundMs,
          )
        : channel.heartbeatManyFor(
            this.logSink,
            leases.map((lease) => lease.task),
            this.#workerId,
            this.leaseMs,
            roundMs,
          )
      : this.queue.heartbeatMany
        ? this.queue.heartbeatMany(
            leases.map((lease) => lease.task),
            this.#workerId,
            this.leaseMs,
          )
        : // A custom queue without heartbeatMany renews one lease at a time through heartbeatStatus.
          // That path never reports busy, and it can wait on a row lock.
          Promise.all(
            leases.map(
              async (lease) =>
                [
                  lease.task.id,
                  await this.queue.heartbeatStatus(lease.task, this.#workerId, this.leaseMs),
                ] as const,
            ),
          ).then((statuses) => new Map<string, HeartbeatBatchStatus>(statuses));
    void heartbeat
      .then(
        (statuses) => {
          // An accepted renewal is late when the window before it had less than one interval
          // left when the answer arrived. Both readings use the monotonic clock.
          const answeredAt = monotonicNow();
          let late = 0;
          let marginMs = Number.POSITIVE_INFINITY;
          const busy: HeartbeatLease[] = [];
          for (const lease of leases) {
            // A result counts only for the lease object that the round sent. A lease that left or
            // was replaced while the round ran gets nothing from it.
            if (this.heartbeatLeases.get(lease.task.id) !== lease) continue;
            const status = statuses.get(lease.task.id) ?? "stale";
            if (status === "busy") busy.push(lease);
            const endsAt = status === "accepted" ? lease.leaseEndsAt() : undefined;
            if (endsAt !== undefined && endsAt - answeredAt < this.heartbeatMs) {
              late += 1;
              marginMs = Math.min(marginMs, endsAt - answeredAt);
            }
            lease.status(status, sentAt);
          }
          if (busy.length > 0) {
            this.busyRetryLeases = busy;
            this.busyRetryAt = monotonicNow() + this.busyRetryDelayMs();
          }
          if (late > 0) {
            // One warning for the round. The margin is in whole milliseconds and at least 0.
            recordHeartbeatLateRenewals(late);
            this.logSink.warn(
              "workhorse.worker.heartbeat_late",
              "Worker renewed leases with less than one heartbeat interval left",
              {
                "workhorse.worker.id": this.#workerId,
                "workhorse.task.count": late,
                "workhorse.heartbeat.margin_ms": Math.max(0, Math.floor(marginMs)),
                "workhorse.heartbeat.interval_ms": this.heartbeatMs,
              },
            );
          }
        },
        (error: unknown) => {
          // A failed round proves nothing about ownership, so every task keeps running and the
          // next regular round retries. Each attempt's lease watchdog aborts it once its last
          // accepted renewal is a full lease old. The record does not depend on the metric. The
          // round renewed none of the leases of this worker, so the worker writes one record.
          this.logHeartbeatRoundFailed(error);
          recordHeartbeatRoundFailure(error);
        },
      )
      .finally(() => {
        this.heartbeatInFlight = false;
        this.scheduleHeartbeatBatch();
      });
  }

  // A failed heartbeat round (ADR 0131 section 6.1). A round that reached its deadline has no error of
  // PostgreSQL, so error.type is timeout, the text of the failure reason.
  private logHeartbeatRoundFailed(error: unknown): void {
    const reason = heartbeatRoundFailureReason(error);
    this.logSink.warn(
      "workhorse.worker.heartbeat_round_failed",
      "Heartbeat round failed; the worker retries",
      {
        "workhorse.worker.id": this.#workerId,
        "workhorse.heartbeat.failure_reason": reason,
        "error.type":
          error instanceof HeartbeatRoundTimeoutError ? "timeout" : safeErrorType(error),
      },
    );
  }

  private addHeartbeatLease(
    task: ClaimedTask,
    status: (status: HeartbeatBatchStatus, sentAt: number) => void,
    leaseEndsAt: () => number | undefined,
  ): () => void {
    const lease: HeartbeatLease = { task, status, leaseEndsAt };
    this.heartbeatLeases.set(task.id, lease);
    // Reserving before the handler starts queues this connect ahead of anything the handler takes.
    this.reservedHeartbeatChannel()?.reserve();
    this.scheduleHeartbeatBatch();
    return () => {
      if (this.heartbeatLeases.get(task.id) === lease) this.heartbeatLeases.delete(task.id);
      if (this.heartbeatLeases.size === 0) {
        clearTimeout(this.heartbeatTimer);
        this.heartbeatTimer = undefined;
        this.busyRetryLeases = undefined;
        // The next first lease starts a new schedule.
        this.nextHeartbeatAt = undefined;
      }
      void this.releaseHeartbeatChannel();
    };
  }
  private wakeController = new AbortController();
  private wakeVersion = 0;
  private dispatchWakeController = new AbortController();
  private dispatchWakeVersion = 0;
  private consecutiveEmptyClaims = 0;
  // Whether the subscription was live when the worker chose its last wait.
  private listenedAtLastWait = false;
  private listenerStartupGraceMs = LISTENER_STARTUP_GRACE_MS;
  private observeListenerState: (() => void) | undefined;
  private notificationClaimDelayPending = false;
  private notificationSubscriptions: TaskNotificationSubscription[] = [];

  constructor(
    queue: WorkerQueueApi | Queue,
    private readonly options: WorkerOptions = {},
  ) {
    rejectRemovedWorkerOptions(options);
    // The level is read here, also when the application gives a provider, so a wrong value is
    // never silent.
    this.logSink = WorkerLogSink.fromEnvironment();
    this.builtInQueue = queue instanceof Queue ? queue : undefined;
    this.queue = queue instanceof Queue ? queueAsWorkerApi(queue, this.logSink) : queue;
    this.#workerId = generateWorkerId();
    this.workerName = options.workerName ?? null;
    if (this.workerName !== null) {
      if (
        typeof this.workerName !== "string" ||
        !this.workerName ||
        this.workerName.includes("\0") ||
        /[\ud800-\udfff]/u.test(this.workerName)
      ) {
        throw new TypeError("workerName must be non-empty Unicode text without U+0000");
      }
      checkNameSize("worker name", this.workerName, 256);
    }
    if (options.queue !== undefined && options.queues !== undefined) {
      throw new Error("queue and queues cannot be configured together");
    }
    const configuredQueues = options.queues ?? [options.queue ?? this.queue.defaultQueue];
    this.queueNames = [...new Set(configuredQueues)];
    if (
      this.queueNames.length === 0 ||
      this.queueNames.some((queueName) => typeof queueName !== "string" || queueName.length === 0)
    ) {
      throw new Error("queues must contain at least one non-empty queue name");
    }
    // Registration refuses a queue name of more than 256 UTF-8 bytes (ADR 0133), so the worker
    // refuses it here, before it starts.
    for (const queueName of this.queueNames) checkQueueName(queueName);
    this.concurrency = options.concurrency ?? 1;
    this.supportsNotifications = this.queue.supportsTaskNotifications?.() ?? false;
    const poolCapacity = (queue as { [workerStatementPoolCapacity]?: () => number | undefined })[
      workerStatementPoolCapacity
    ]?.call(queue);
    this.cohorts =
      options.cohorts ??
      defaultDispatchCohorts(
        this.concurrency,
        poolCapacity === undefined
          ? undefined
          : poolCapacity - (this.supportsNotifications ? 1 : 0) - 1,
      );
    this.leaseMs = options.leaseMs ?? 30_000;
    this.heartbeatMs = options.heartbeatMs ?? Math.max(100, Math.floor(this.leaseMs / 3));
    this.heartbeatRoundMs = heartbeatRoundBoundMs(this.heartbeatMs);
    this.startupBudgetMs = heartbeatStartupBudgetMs(this.heartbeatMs);
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.explicitPollMs = options.pollMs;
    this.maintenanceIntervalMs = options.maintenanceIntervalMs ?? 1_000;
    this.maintenanceRoutinePollMs = options.maintenanceRoutinePollMs ?? 60_000;
    this.registryIntervalMs = options.registryIntervalMs ?? 5_000;
    this.scheduleNamespaces = [...new Set(options.scheduleNamespaces ?? [])];
    this.scheduleCatchupLimit = options.scheduleCatchupLimit ?? 100;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > 100)
      throw new Error("concurrency must be a safe integer between 1 and 100");
    if (!Number.isSafeInteger(this.cohorts) || this.cohorts < 1 || this.cohorts > this.concurrency)
      throw new Error("cohorts must be a safe integer between 1 and concurrency");
    // A comparison with NaN is always false, so each option must first be a safe integer. A bad
    // value would otherwise surface later in a timer, a statement timeout, or a SQL parameter.
    // The lease range is the range that the SQL protocol accepts, as in every SDK.
    requireSafeInteger("leaseMs", this.leaseMs, 100, "between 100 and 86400000");
    if (this.leaseMs > 86_400_000)
      throw new Error("leaseMs must be a safe integer between 100 and 86400000");
    requireTimerInterval("heartbeatMs", this.heartbeatMs, 1);
    if (this.heartbeatMs >= this.leaseMs) throw new Error("heartbeatMs must be less than leaseMs");
    // Every SDK accepts an explicit poll interval from 1 ms through the PostgreSQL integer limit,
    // which is also the timer maximum (ADR 0112).
    requireTimerInterval("pollMs", this.pollMs, 1);
    requireTimerInterval("maintenanceIntervalMs", this.maintenanceIntervalMs, 100);
    requireTimerInterval("maintenanceRoutinePollMs", this.maintenanceRoutinePollMs, 100);
    if (this.registryIntervalMs !== 0)
      requireTimerInterval(
        "registryIntervalMs",
        this.registryIntervalMs,
        100,
        `0 or between 100 and ${MAX_TIMER_DELAY_MS}`,
      );
    requireSafeInteger("scheduleCatchupLimit", this.scheduleCatchupLimit, 1, "between 1 and 10000");
    if (this.scheduleCatchupLimit > 10_000)
      throw new Error("scheduleCatchupLimit must be a safe integer between 1 and 10000");
    // fail_v1 takes the delay as a PostgreSQL integer. A larger fixed delay would pass here and
    // then stop the worker at its first handler failure, so the constructor rejects it.
    if (typeof options.retryDelayMs === "number") {
      requireSafeInteger("retryDelayMs", options.retryDelayMs, 0, RETRY_DELAY_RANGE);
      if (options.retryDelayMs > MAX_RETRY_DELAY_MS)
        throw new Error(`retryDelayMs must be a safe integer ${RETRY_DELAY_RANGE}`);
    }
    // A custom WorkerQueueApi chooses its own transport, so only a Workhorse Queue is checked.
    const problem = (queue as Partial<WorkerHeartbeatReservation>)[
      workerHeartbeatReservationProblem
    ]?.call(queue);
    if (problem !== undefined) {
      throw new Error(
        `Worker cannot reserve a dedicated heartbeat connection: ${problem}. Give the queue a ` +
          "node-postgres pool with a maximum size (max) of at least 3: the listener, the " +
          "heartbeat connection, and one statement.",
      );
    }
    onWorkerShutdownAbort(this, () => {
      this.shutdownAborted = true;
      let aborted = 0;
      for (const attempt of this.activeAttempts) if (attempt.abortForShutdown()) aborted += 1;
      return aborted;
    });
  }

  handle<TPayload extends Json = Json, TResult extends Json = Json>(
    type: string,
    handler: Handler<TPayload, TResult>,
  ): this {
    return this.registerHandler(type, undefined, handler as unknown as Handler);
  }

  /** Accept tasks without a version and tasks pinned to this exact version for the task type. */
  handleVersioned<TPayload extends Json = Json, TResult extends Json = Json>(
    type: string,
    handlerVersion: string,
    handler: VersionedHandler<TPayload, TResult>,
  ): this {
    validateHandlerVersion(handlerVersion);
    return this.registerHandler(type, handlerVersion, handler as unknown as VersionedHandler);
  }

  private registerHandler(
    type: string,
    version: string | undefined,
    handler: VersionedHandler,
  ): this {
    this.setHandler(type, version, handler);
    this.logSink.debug("workhorse.handler.registered", "Task handler registered", {
      "workhorse.task.type": type,
      "workhorse.worker.id": this.#workerId,
    });
    return this;
  }

  private setHandler(type: string, version: string | undefined, handler: VersionedHandler): void {
    if (this.handlers.has(type) && this.handlerVersions.get(type) !== version) {
      throw new TypeError("Cannot change handlerVersion for a registered task type");
    }
    if (
      version !== undefined &&
      !this.handlerVersions.has(type) &&
      this.handlerVersions.size >= 100
    ) {
      throw new TypeError("A worker can register at most 100 versioned task types");
    }
    if (version !== undefined) this.handlerVersions.set(type, version);
    this.handlers.set(type, handler);
  }

  handleBatch<TPayload extends Json = Json, TResult extends Json = Json>(
    type: string,
    options: BatchHandlerOptions,
    handler: BatchHandler<TPayload, TResult>,
  ): this {
    if (!Number.isSafeInteger(options.maxSize) || options.maxSize < 1 || options.maxSize > 100) {
      throw new Error("maxSize must be a safe integer between 1 and 100");
    }
    if (options.maxSize > this.concurrency) {
      throw new Error("maxSize must not exceed worker concurrency");
    }
    if (
      !Number.isSafeInteger(options.lingerMs) ||
      options.lingerMs < 0 ||
      options.lingerMs > 60_000
    ) {
      throw new Error("lingerMs must be a safe integer between 0 and 60000");
    }
    const maxSize = options.maxSize;
    const lingerMs = options.lingerMs;
    const handlerVersion = options.handlerVersion;
    if (handlerVersion !== undefined) validateHandlerVersion(handlerVersion);

    type PendingItem = {
      arrivalOrder: number;
      arrivedAt: number;
      priority: number;
      item: BatchHandlerItem<TPayload>;
      resolve: (result: TResult) => void;
      reject: (error: unknown) => void;
      // Removes the abort listener that takes the member out of the batch while it waits.
      detach: () => void;
    };
    type PendingQueue = {
      items: PendingItem[];
      lingerTimer: ReturnType<typeof setTimeout> | undefined;
    };
    const pendingQueues = new Map<string, PendingQueue>();
    let nextArrival = 0;

    const dispatch = (queueName: string): void => {
      const pending = pendingQueues.get(queueName);
      if (!pending || pending.items.length === 0) return;
      if (pending.lingerTimer !== undefined) {
        clearTimeout(pending.lingerTimer);
        pending.lingerTimer = undefined;
      }
      const batch: PendingItem[] = [];
      for (const member of pending.items.splice(0, maxSize)) {
        member.detach();
        const insertionIndex = batch.findIndex(
          (candidate) =>
            candidate.priority < member.priority ||
            (candidate.priority === member.priority &&
              candidate.arrivalOrder > member.arrivalOrder),
        );
        if (insertionIndex === -1) batch.push(member);
        else batch.splice(insertionIndex, 0, member);
      }
      const full = batch.length === maxSize;
      const batchId = randomUUID();
      const firstArrivedAt = Math.min(...batch.map((member) => member.arrivedAt));
      const actualLingerMs = Math.max(0, performance.now() - firstArrivedAt);
      const attributes = {
        "workhorse.queue.name": queueName,
        "workhorse.task.type": type,
        "workhorse.handler.batch.full": full,
      };
      telemetryMetrics.handlerBatchSize.record(batch.length, attributes);
      telemetryMetrics.handlerBatchLinger.record(actualLingerMs, attributes);
      this.logSink.info("workhorse.handler.batch_dispatched", "Task batch dispatched", {
        ...attributes,
        "workhorse.handler.batch.size": batch.length,
        "workhorse.handler.batch.linger_ms": actualLingerMs,
        "workhorse.worker.id": this.#workerId,
      });

      const batchRecord: BatchExecutionRecord = {
        batchId,
        tasks: batch.map(({ item }) => item.context.task),
        workerId: this.#workerId,
      };
      const recordEvidence = async (
        phase: "dispatch" | "failure",
        operation: (() => Promise<void>) | undefined,
      ): Promise<void> => {
        if (operation === undefined) {
          this.logSink.warn(
            "workhorse.handler.batch_evidence_failed",
            "Batch execution evidence is not supported by the queue implementation",
            {
              ...attributes,
              "workhorse.handler.batch.size": batch.length,
              "workhorse.handler.batch.evidence_phase": phase,
              "workhorse.worker.id": this.#workerId,
              "error.type": "UnsupportedOperation",
            },
          );
          return;
        }
        try {
          await operation();
        } catch (error) {
          this.logSink.warn(
            "workhorse.handler.batch_evidence_failed",
            "Batch execution evidence could not be persisted",
            {
              ...attributes,
              "workhorse.handler.batch.size": batch.length,
              "workhorse.handler.batch.evidence_phase": phase,
              "workhorse.worker.id": this.#workerId,
              "error.type": safeErrorType(error),
            },
          );
        }
      };
      const evidence = this.batchDispatchRecording.then(() =>
        recordEvidence(
          "dispatch",
          this.queue.recordBatchDispatch === undefined
            ? undefined
            : () => this.queue.recordBatchDispatch!(batchRecord),
        ),
      );
      const execution = evidence.then(() => {
        return handler(batch.map(({ item }) => item));
      });
      this.batchDispatchRecording = evidence.then(
        () => undefined,
        () => undefined,
      );
      // Each member records its return when the callback returns, before the evidence write, so a
      // stop during that write cannot turn a failure of the callback into a release (ADR 0117).
      const markReturned = (): void => {
        for (const member of batch) handlerReturns.get(member.item.context)?.();
      };
      void execution
        .then((outcomes) => {
          markReturned();
          if (!Array.isArray(outcomes) || outcomes.length !== batch.length) {
            throw new Error(
              `Batch handler for ${type} returned ${Array.isArray(outcomes) ? outcomes.length : "a non-array value"} outcomes for ${batch.length} tasks`,
            );
          }
          const invalidIndex = outcomes.findIndex((outcome) => {
            if (typeof outcome !== "object" || outcome === null) return true;
            if (outcome.status === "succeeded") return !Object.hasOwn(outcome, "result");
            if (outcome.status === "failed") return !Object.hasOwn(outcome, "error");
            return true;
          });
          if (invalidIndex !== -1) {
            throw new Error(
              `Batch handler for ${type} returned an invalid outcome at index ${invalidIndex}`,
            );
          }
          for (const [index, member] of batch.entries()) {
            const outcome = outcomes[index]!;
            if (outcome.status === "succeeded") member.resolve(outcome.result);
            else member.reject(outcome.error);
          }
        })
        .catch(async (error: unknown) => {
          markReturned();
          await recordEvidence(
            "failure",
            this.queue.recordBatchFailure === undefined
              ? undefined
              : () => this.queue.recordBatchFailure!(batchRecord),
          );
          for (const member of batch) member.reject(error);
        });
    };

    // A member whose signal aborts while it waits leaves the batch at once and settles with the
    // abort reason, so the batch callback never gets a task this worker no longer owns.
    const remove = (queueName: string, member: PendingItem): void => {
      const pending = pendingQueues.get(queueName);
      const index = pending?.items.indexOf(member) ?? -1;
      if (pending === undefined || index === -1) return;
      pending.items.splice(index, 1);
      if (pending.items.length === 0 && pending.lingerTimer !== undefined) {
        clearTimeout(pending.lingerTimer);
        pending.lingerTimer = undefined;
      }
    };

    const adapter: Handler<TPayload, TResult> = (payload, context) =>
      new Promise<TResult>((resolve, reject) => {
        const { signal } = context;
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const queueName = context.task.queue;
        Reflect.deleteProperty(context, "continueAsNew");
        const pending = pendingQueues.get(queueName) ?? { items: [], lingerTimer: undefined };
        pendingQueues.set(queueName, pending);
        const onAbort = (): void => {
          remove(queueName, member);
          reject(signal.reason);
        };
        const member: PendingItem = {
          arrivalOrder: nextArrival,
          arrivedAt: performance.now(),
          priority: context.task.priority,
          item: { payload, context },
          resolve,
          reject,
          detach: () => signal.removeEventListener("abort", onAbort),
        };
        signal.addEventListener("abort", onAbort, { once: true });
        pending.items.push(member);
        nextArrival += 1;
        if (pending.items.length >= maxSize || lingerMs === 0) {
          dispatch(queueName);
        } else if (pending.lingerTimer === undefined) {
          pending.lingerTimer = setTimeout(() => dispatch(queueName), lingerMs);
        }
      });

    this.setHandler(type, handlerVersion, adapter as unknown as Handler);
    this.batchHandlers.add(adapter as unknown as Handler);
    this.logSink.debug("workhorse.handler.registered", "Batch task handler registered", {
      "workhorse.task.type": type,
      "workhorse.handler.batch.max_size": maxSize,
      "workhorse.handler.batch.linger_ms": lingerMs,
      "workhorse.worker.id": this.#workerId,
    });
    return this;
  }

  /**
   * Stops the work of this worker: the worker claims no new task, and the active handlers finish.
   *
   * A stop that comes during a `run()` or `runOnce()` call ends only that call, also when the call
   * still waits to start. The next call starts normally. A stop that comes when no call is active
   * ends the next `run()` or `runOnce()` call at once, with no claim and no maintenance pass. That
   * call uses the stop, so the call after it starts normally (ADR 0120).
   */
  stop(): void {
    if (this.activeEntryCalls === 0) this.stopBeforeNextCall = true;
    this.stopVersion += 1;
    this.stopping = true;
    this.abortRun?.();
    this.draining = this.running || this.activeSlots > 0;
    // The maintenance loop exits immediately on stop, so a draining worker would otherwise never
    // publish that state and would simply vanish from an operator's fleet view mid-drain.
    if (this.draining && this.registered) {
      const previousRefresh = this.pendingStopRegistrationRefresh ?? Promise.resolve();
      const pendingRefresh = previousRefresh.then(() => this.refreshRegistration(true));
      this.pendingStopRegistrationRefresh = pendingRefresh;
      void pendingRefresh.catch(() => undefined);
    }
    this.logSink.info("workhorse.worker.stop_requested", "Worker stop requested", {
      ...this.workerQueueAttributes,
      "workhorse.worker.id": this.#workerId,
      "workhorse.worker.active_slots": this.activeSlots,
    });
    this.wakeLoops();
  }

  /**
   * Effective pause state.
   *
   * A local `pause()` call and an operator pause recorded in PostgreSQL are independent. Either one
   * stops claims, and a local `resume()` cannot override an operator pause that is still in effect.
   */
  private get paused(): boolean {
    return this.locallyPaused || this.remotelyPaused;
  }

  /** Stop claiming new tasks while leaving maintenance and any in-flight handler running. */
  pause(): void {
    this.locallyPaused = true;
    this.logSink.info("workhorse.worker.paused", "Worker paused locally", {
      ...this.workerQueueAttributes,
      "workhorse.worker.id": this.#workerId,
    });
    this.wakeLoops();
  }

  /** Resume claims immediately instead of waiting for the previous idle poll deadline. */
  resume(): void {
    this.locallyPaused = false;
    this.logSink.info("workhorse.worker.resumed", "Worker resumed locally", {
      ...this.workerQueueAttributes,
      "workhorse.worker.id": this.#workerId,
    });
    this.wakeLoops();
  }

  isPaused(): boolean {
    return this.paused;
  }

  runtimeState(): WorkerRuntimeState {
    return {
      concurrency: this.concurrency,
      activeSlots: this.activeSlots,
      paused: this.paused,
      locallyPaused: this.locallyPaused,
      remotelyPaused: this.remotelyPaused,
      draining: this.draining,
    };
  }

  /** Stable durable identity used for leases, attempt history, and fleet registration. */
  get id(): string {
    return this.#workerId;
  }

  maintenanceTelemetry(): WorkerMaintenanceTelemetry[] {
    return [...this.latestMaintenance.values()];
  }

  // A task's tier for its handler context: known from a fast claim, or read on first durable call.
  private contextTier(task: ClaimedTask): boolean | (() => Promise<boolean>) {
    return this.fastTasks.has(task) || (this.tierReads.get(task) ?? false);
  }

  private async inject(point: Failpoint, task: ClaimedTask): Promise<void> {
    const configured = this.options.failpoint;
    const shouldCrash =
      typeof configured === "function" ? await configured(point, task) : configured === point;
    if (shouldCrash) throw new InjectedCrashError(point);
  }

  /**
   * Runs maintenance if due, claims tasks for the free slots once, and waits for them to settle.
   *
   * Returns `true` only if a handler ran. A pass that claimed no task, or that released each task
   * because no handler is registered for its type, returns `false`. The worker keeps no poll wait
   * between calls, so a caller that calls `runOnce()` in a loop must wait after `false`.
   *
   * A `stop()` during the call ends the pass before its claim. If a `stop()` came when no call was
   * active, this call returns `false` at once, with no maintenance pass and no claim, and the next
   * call starts normally (ADR 0120).
   */
  runOnce(): Promise<boolean> {
    if (this.takeStopBeforeCall()) return Promise.resolve(false);
    const requestedStopVersion = this.stopVersion;
    return this.trackEntryCall(() =>
      this.withExclusiveExecution(async () => {
        // A shutdown abort of an earlier run ends with that run, as at the start of run().
        this.shutdownAborted = false;
        try {
          return await this.runBatch(true, () => this.stopVersion !== requestedStopVersion);
        } finally {
          // A pass that claimed nothing registered no lease, so no lease returns the hold.
          await this.releaseHeartbeatChannel();
        }
      }),
    );
  }

  // A stop() that came when no call was active ends the next call at once, and only that call.
  private takeStopBeforeCall(): boolean {
    const stopped = this.stopBeforeNextCall;
    this.stopBeforeNextCall = false;
    return stopped;
  }

  // Counts a run() or runOnce() call from the call until it settles, so that a stop() in that
  // time ends the call and does not reach the next one.
  private async trackEntryCall<T>(operation: () => Promise<T>): Promise<T> {
    this.activeEntryCalls += 1;
    try {
      return await operation();
    } finally {
      this.activeEntryCalls -= 1;
    }
  }

  // Claims up to `limit` tasks across this worker's queues. A failing claim on a later queue must
  // not strand tasks already claimed from earlier ones: each holds a lease and would burn an attempt
  // at lease recovery without ever running. The caller therefore gets them together with the error.
  // `fastLimit` bounds the tasks a fast-tier queue returns. A full-tier queue fills up to `limit`.
  private async claimNextMany(limit: number, fastLimit = limit): Promise<ClaimAttempt> {
    const tasks: ClaimedTask[] = [];
    try {
      if (!this.queue.claimMany) {
        let emptyQueues = 0;
        while (
          tasks.length < limit &&
          emptyQueues < this.queueNames.length &&
          this.heartbeatGateOpen()
        ) {
          const queueName = this.queueNames[this.nextQueueIndex]!;
          this.nextQueueIndex = (this.nextQueueIndex + 1) % this.queueNames.length;
          const sentAt = monotonicNow();
          this.queueAskedAt.set(queueName, sentAt);
          const task = await this.warnIfSlow("claim", () =>
            this.gated(() =>
              this.queue.claim(this.#workerId, {
                queue: queueName,
                leaseMs: this.leaseMs,
                ...this.claimFilters(),
              }),
            ),
          );
          if (task) {
            this.claimSentAt.set(task, sentAt);
            tasks.push(task);
            emptyQueues = 0;
          } else {
            emptyQueues += 1;
          }
        }
        return { claimed: tasks };
      }
      for (
        let checked = 0;
        checked < this.queueNames.length && tasks.length < limit && this.heartbeatGateOpen();
        checked += 1
      ) {
        const queueName = this.queueNames[this.nextQueueIndex]!;
        this.nextQueueIndex = (this.nextQueueIndex + 1) % this.queueNames.length;
        this.queueAskedAt.set(queueName, monotonicNow());
        tasks.push(
          ...(await this.claimFromQueue(queueName, limit - tasks.length, fastLimit - tasks.length)),
        );
      }
      return { claimed: tasks };
    } catch (error) {
      // The heartbeat gate closed after the claim borrowed its connection. Nothing was claimed.
      if (error instanceof HeartbeatGateClosedError) return { claimed: tasks };
      return { claimed: tasks, error };
    }
  }

  // Claims through the fast-tier path first. Before it probes a queue of unknown tier, the worker
  // reads the tier. A full-tier answer makes the worker claim through claim_many_v2 until the next
  // probe. Thus a full-tier queue never receives the fast claim, which PostgreSQL rejects with an
  // error that it writes to its log. A queue that moved to the full tier after the read still
  // rejects the fast claim, and the worker then marks it full-tier.
  private async claimFromQueue(
    queueName: string,
    limit: number,
    fastLimit = limit,
  ): Promise<ClaimedTask[]> {
    const options = { queue: queueName, leaseMs: this.leaseMs, ...this.claimFilters() };
    const probedAt = monotonicNow();
    let claimed: ClaimedTask[] | undefined;
    let fast =
      this.queue.claimFast !== undefined && (this.fullTierUntil.get(queueName) ?? 0) <= probedAt;
    if (fast && fastLimit <= 0) return [];
    if (fast && !(await this.readsFastTier(queueName))) {
      this.fullTierUntil.set(queueName, probedAt + TIER_PROBE_INTERVAL_MS);
      this.fastTierQueues.delete(queueName);
      fast = false;
    }
    // The lease of a claimed task starts at its claim, not at the tier read. Thus a slow read
    // cannot make a task that the claim just leased look expired.
    let sentAt = monotonicNow();
    if (fast) {
      try {
        claimed = await this.warnIfSlow("claim", () =>
          this.gated(() =>
            this.queue.claimFast!(this.#workerId, Math.min(limit, fastLimit), options),
          ),
        );
        this.fullTierUntil.delete(queueName);
        this.fastTierQueues.add(queueName);
        for (const task of claimed) this.fastTasks.add(task);
      } catch (error) {
        if (!(error instanceof FastTierUnsupportedError)) throw error;
        this.fullTierUntil.set(queueName, probedAt + TIER_PROBE_INTERVAL_MS);
        this.fastTierQueues.delete(queueName);
        sentAt = monotonicNow();
      }
    }
    if (claimed === undefined) {
      claimed = await this.warnIfSlow("claim", () =>
        this.gated(() => this.queue.claimMany!(this.#workerId, limit, options)),
      );
      if (claimed.length > 0) this.trackFullTierClaim(queueName, claimed);
    }
    for (const task of claimed) this.claimSentAt.set(task, sentAt);
    return claimed;
  }

  // The task types that each claim of this worker names: the types that it has a handler for
  // (SM-2085). A claim thus does not take a task of another type, so a higher-priority task without a
  // handler does not hide the tasks that this worker can run. The list is read at each claim, so a
  // handler registered later takes part in the next claim. The release of ADR 0126 stays for a task
  // that a claim without this list returned.
  private claimFilters(): Pick<ClaimOptions, "taskTypes" | "handlerVersions"> {
    const taskTypes = [...this.handlers.keys()];
    return this.handlerVersions.size === 0
      ? { taskTypes }
      : { taskTypes, handlerVersions: Object.fromEntries(this.handlerVersions) };
  }

  // Reports whether a probe can send a fast claim to the queue. A queue whose last claim answered
  // as fast-tier needs no read. A queue without a tier read keeps the probe by fast claim.
  private async readsFastTier(queueName: string): Promise<boolean> {
    if (this.fastTierQueues.has(queueName)) return true;
    const read = (this.queue as Partial<WorkerQueueTierRead>)[workerQueueTierRead];
    if (!read) return true;
    return this.warnIfSlow("claim", () => this.gated(() => read.call(this.queue, queueName)));
  }

  // Gives the tasks of one claim_many_v2 result one shared tier read. Their first durable context
  // call makes it, so a handler without one costs no round trip. Only an answer is cached: a failed
  // read rejects that call, and the next call reads again. A fast answer ends the probe interval.
  private trackFullTierClaim(queueName: string, claimed: readonly ClaimedTask[]): void {
    const read = (this.queue as Partial<WorkerQueueTierRead>)[workerQueueTierRead];
    if (!read) return;
    let answer: Promise<boolean> | undefined;
    const tierRead = (): Promise<boolean> => {
      answer ??= read.call(this.queue, queueName).then(
        (fast) => {
          if (fast) {
            this.fullTierUntil.delete(queueName);
            this.fastTierQueues.add(queueName);
          }
          return fast;
        },
        (error: unknown) => {
          answer = undefined;
          throw error;
        },
      );
      return answer;
    };
    for (const task of claimed) this.tierReads.set(task, tierRead);
  }

  private async runBatch(includeMaintenance: boolean, shouldStop: () => boolean): Promise<boolean> {
    // A stop that came before the pass started ends it with no maintenance offer (ADR 0120).
    if (shouldStop()) return false;
    if (includeMaintenance) {
      // runOnce() registers in its maintenance pass, so the stop path of an ended run must settle.
      await this.settlePreviousRun();
      await this.checkSchema();
      await this.runMaintenance();
    }
    if (shouldStop() || this.paused) return false;
    // runOnce() has no startup, so it waits for the reserved connection before it claims.
    const channel = this.reservedHeartbeatChannel();
    if (channel !== undefined && !channel.usable()) {
      const stopped = new AbortController();
      this.abortRun = () => stopped.abort();
      let ready: boolean;
      try {
        ready = await channel.ready(this.startupBudgetMs, stopped.signal);
      } finally {
        this.abortRun = undefined;
      }
      // A stop during the wait claims nothing and is not a refusal.
      if (!ready && !shouldStop()) {
        throw this.readinessRefusal(
          channel,
          { step: "heartbeat", reason: "timeout" },
          "Worker.runOnce() claimed nothing",
        );
      }
    }
    if (shouldStop() || this.paused) return false;
    const executions: Array<Promise<PromiseSettledResult<void>>> = [];
    let claimError: unknown;
    let claimFailed = false;
    const freeSlots = this.concurrency - this.activeSlots;
    let ranAHandler = false;
    if (!shouldStop() && !this.paused && freeSlots > 0) {
      const claim = await this.claimNextMany(freeSlots);
      ranAHandler = claim.claimed.some((task) => this.handlers.has(task.type));
      executions.push(...claim.claimed.map((task) => this.startExecution(task)));
      if ("error" in claim) {
        claimError = claim.error;
        claimFailed = true;
      }
    }

    const settlements = await Promise.all(executions);
    const firstFailure = settlements.find(
      (settlement): settlement is PromiseRejectedResult => settlement.status === "rejected",
    );
    if (firstFailure) throw firstFailure.reason;
    if (claimFailed) throw claimError;
    // A pass that only handed its claims back made no progress, so it reports none. The caller
    // then waits before the next call, as it does after an empty pass.
    return ranAHandler;
  }

  private startExecution(task: ClaimedTask): Promise<PromiseSettledResult<void>> {
    this.activeSlots += 1;
    return this.executeTask(task)
      .then<PromiseSettledResult<void>, PromiseSettledResult<void>>(
        () => ({ status: "fulfilled", value: undefined }),
        (reason: unknown) => ({ status: "rejected", reason }),
      )
      .finally(() => {
        // A fused completion that claimed replacements already gave this slot to one of them.
        if (!this.slotHandedOver.delete(task)) this.activeSlots -= 1;
        if (!this.running && this.activeSlots === 0) this.draining = false;
      });
  }

  private async executeTask(task: ClaimedTask): Promise<void> {
    const startedAt = performance.now();
    // executeTaskWithinSpan records the outcome here so one handler-duration histogram carries it.
    // A second duration instrument dimensioned by outcome would double-count every activation.
    const activation: { outcome: TaskExecutionOutcome } = { outcome: "unknown" };
    return withSpan(
      "workhorse.handler",
      {
        "workhorse.queue.name": task.queue,
        ...taskSpanAttributes(task),
      },
      async (span) => {
        span.setAttribute("workhorse.handler.outcome", "unknown");
        this.logSink.debug("workhorse.handler.started", "Task handler started", {
          ...taskSpanAttributes(task),
          "workhorse.queue.name": task.queue,
          "workhorse.worker.id": this.#workerId,
        });
        try {
          await this.executeTaskWithinSpan(task, span, activation);
        } finally {
          const durationMs = performance.now() - startedAt;
          const attributes = taskMetricAttributes(task);
          telemetryMetrics.handlerDuration.record(durationMs, {
            ...attributes,
            "workhorse.handler.outcome": activation.outcome,
          });
          telemetryMetrics.handlerRuntime.add(durationMs, attributes);
          this.logSink.debug("workhorse.handler.finished", "Task handler finished", {
            ...taskSpanAttributes(task),
            "workhorse.queue.name": task.queue,
            "workhorse.worker.id": this.#workerId,
            "workhorse.handler.duration_ms": durationMs,
          });
        }
      },
      extractTraceContext(task.traceContext),
      "consumer",
    );
  }

  private async executeTaskWithinSpan(
    task: ClaimedTask,
    span: WorkhorseTelemetrySpan,
    activation: { outcome: TaskExecutionOutcome },
  ): Promise<void> {
    const attempt = new TaskAttempt(
      task,
      {
        workerId: this.#workerId,
        leaseMs: this.leaseMs,
        logSink: this.logSink,
        acknowledgeCancel: (claimed, workerId) => this.queue.acknowledgeCancel(claimed, workerId),
        expireOwned: (claimed, workerId) => this.queue.expireOwned(claimed, workerId),
        addHeartbeatLease: (claimed, status, leaseEndsAt) =>
          this.addHeartbeatLease(claimed, status, leaseEndsAt),
      },
      activation,
      this.claimSentAt.get(task) ?? monotonicNow(),
    );
    this.activeAttempts.add(attempt);
    if (this.shutdownAborted) attempt.abortForShutdown();
    try {
      let writeCompletion: (claim?: CompletionClaim) => Promise<CompletionClaimResult>;
      let handler: VersionedHandler | undefined;
      try {
        // afterClaim is outside the committed claim transaction. Throwing here leaves the lease
        // exactly as a killed process would, which allows deterministic expiry-recovery testing.
        await this.inject("afterClaim", task);
        handler = this.handlers.get(task.type);
      } catch (error) {
        await this.settleFailure(task, span, attempt, error);
        return;
      }
      if (!handler) {
        // A claim carries no task-type filter, so this worker can hold a task it cannot run.
        // The attempt belongs to whichever worker reaches the handler, so the claim goes back
        // to the queue intact rather than being failed. During a rolling deployment that is
        // what keeps a release's new task types from being retried away by the old one. The
        // release runs outside the handler's try: a database error here propagates like a
        // failing fail_v1 and does not charge the attempt, as in the other SDKs (SM-1944).
        this.logSink.warn(
          "workhorse.handler.missing",
          "No handler registered for the claimed task type",
          {
            ...taskSpanAttributes(task),
            "workhorse.queue.name": task.queue,
            "workhorse.worker.id": this.#workerId,
          },
        );
        await this.releaseOwned(task, span, attempt);
        return;
      }
      try {
        await this.inject("beforeHandler", task);
        // A claim answer can arrive after its lease window has run out. The handler must not start
        // then, because its first synchronous effects would run under a claim another worker may hold.
        attempt.requireLease();
        const context = createHandlerContext(
          this.queue,
          this.#workerId,
          task,
          attempt,
          this.contextTier(task),
          this.batchHandlers.has(handler),
        );
        if (!this.handlerVersions.has(task.type) || this.batchHandlers.has(handler))
          omitVersionedOperations(context);
        handlerReturns.set(context, () => attempt.markHandlerReturned());
        let result: Json;
        try {
          // A handler can return no value. The result is then null (ADR 0119).
          result = (await handler(task.payload, context)) ?? null;
        } finally {
          attempt.markHandlerReturned();
          if (attempt.permitGate) await attempt.permitGate.finish();
        }
        if (attempt.continued) {
          this.logSignalSwallowed(task, "succeeded");
          span.setAttribute("workhorse.handler.outcome", "succeeded");
          attempt.recordExecution("succeeded");
          return;
        }
        if (attempt.permitGate?.failure) throw attempt.permitGate.failure.error;
        await this.inject("afterHandler", task);
        if (attempt.permitGate?.scheduled && !attempt.arbiter.isSuspended())
          this.logSignalSwallowed(task);
        if (attempt.arbiter.isSuspended()) {
          this.logSignalSwallowed(task);
          span.setAttribute("workhorse.handler.outcome", "suspended");
          attempt.recordExecution("suspended");
          return;
        }
        if (attempt.arbiter.is("cancelled")) {
          await this.acknowledgeDeliveredCancellation(span, attempt);
          return;
        }
        if (attempt.arbiter.is("lease_expired")) {
          span.setAttribute("workhorse.handler.outcome", "stale");
          attempt.recordExecution("lease_lost");
          return;
        }
        // A value that the handler returns after the shutdown abort still completes the task.
        attempt.requireSettlementLease();
        await this.inject("beforeComplete", task);
        writeCompletion = await this.prepareCompletion(task, result);
      } catch (error) {
        await this.settleFailure(task, span, attempt, error);
        return;
      }
      // The write runs outside the handler's try. A database error here is a settlement failure,
      // not the handler's, so it propagates like a failing fail_v1 instead of charging the attempt.
      // After the shutdown abort, the completion goes alone through complete_v1, as Go
      // settleAfterShutdown does. A fused completion could wait behind a batch in flight, and the
      // stopped worker claims nothing.
      if (attempt.stoppedForShutdown) {
        try {
          // The reconciliation of a refusal is part of the settlement after the shutdown abort.
          if (!(await writeCompletion()).accepted) {
            await this.reconcileRefusedCompletion(span, attempt);
            return;
          }
        } catch (error) {
          // As after a failed release, lease recovery settles the task, and run() rejects.
          this.logShutdownSettlementFailure(task, error);
          throw error;
        }
      } else if (!(await this.writeCompletion(task, writeCompletion))) {
        await this.reconcileRefusedCompletion(span, attempt);
        return;
      }
      // PostgreSQL accepted the completion, so "succeeded" is authoritative even if a local lease
      // watchdog raced and submitted "lease_expired" to the arbiter.
      attempt.arbiter.submit("completed");
      span.setAttribute("workhorse.handler.outcome", "succeeded");
      attempt.recordExecution("succeeded");
      await this.inject("afterComplete", task);
    } finally {
      this.activeAttempts.delete(attempt);
      attempt.stop();
    }
  }

  // Validates the result as the handler's responsibility and returns the fenced completion write.
  // A queue without the internal capability validates inside complete(), so its errors count as
  // settlement failures.
  // For a Workhorse Queue, the ordinary write and the fused write select their method
  // independently. A path whose method the application replaced calls that method on the Queue
  // object, so the override runs, without the sink of the worker (ADR 0131 section 1). Each other
  // path uses the built-in write with the sink. If the fused write finds that the queue left the
  // fast tier, it falls back to the ordinary write, also when an override sent it.
  private async prepareCompletion(
    task: ClaimedTask,
    result: Json,
  ): Promise<(claim?: CompletionClaim) => Promise<CompletionClaimResult>> {
    const builtIn = this.builtInQueue;
    if (
      builtIn !== undefined &&
      Reflect.get(builtIn, workerCompletionPrepare, builtIn) ===
        Queue.prototype[workerCompletionPrepare]
    ) {
      const writes: WorkerCompletionWrites = {};
      if (!usesBuiltInMethod(builtIn, "complete")) {
        writes.complete = (checked) => builtIn.complete(task, this.#workerId, checked);
      }
      if (!usesBuiltInMethod(builtIn, "completeAndClaim")) {
        writes.completeAndClaim = (claim, checked) =>
          this.watchedCompleteAndClaim(claim, (plain) =>
            builtIn.completeAndClaim(task, this.#workerId, checked, plain),
          );
      }
      return builtIn[workerCompletionPrepareFor](
        this.logSink,
        task,
        this.#workerId,
        result,
        writes,
      );
    }
    const prepare = (this.queue as Partial<WorkerCompletionPreparation>)[workerCompletionPrepare];
    if (prepare) return prepare(task, this.#workerId, result);
    return async (claim) => {
      if (claim && this.queue.completeAndClaim) {
        return this.watchedCompleteAndClaim(claim, (plain) =>
          this.queue.completeAndClaim!(task, this.#workerId, result, plain),
        );
      }
      return { accepted: await this.queue.complete(task, this.#workerId, result), claimed: [] };
    };
  }

  // A completeAndClaim that the application gives gets a copy of the claim without the statement
  // watch. The worker watches the call itself, so a call that reaches the built-in fused statement
  // is watched one time only.
  private watchedCompleteAndClaim(
    claim: CompletionClaim,
    send: (claim: CompletionClaim) => Promise<CompletionClaimResult>,
  ): Promise<CompletionClaimResult> {
    // The spread copies only the enumerable fields, so the watch symbol stays behind.
    const plain: CompletionClaim = { ...claim };
    return claim.limit > 0 ? this.warnIfSlow("claim", () => send(plain)) : send(plain);
  }

  // A fast-tier completion goes through the fused statement. When the dispatch loop can use them,
  // it also claims tasks for the slot it frees and for any other free slot.
  private async writeCompletion(
    task: ClaimedTask,
    write: (claim?: CompletionClaim) => Promise<CompletionClaimResult>,
  ): Promise<boolean> {
    if (!this.fastTasks.has(task)) return (await write()).accepted;
    const reservation = this.reserveCompletionClaim?.(task);
    const sentAt = monotonicNow();
    let claimed: readonly ClaimedTask[] | null = null;
    try {
      // The fused statement reads the heartbeat gate before each attempt, also after it waited
      // for its batch or its connection, and then claims nothing if the gate is closed.
      const claim: WatchedCompletionClaim = {
        ...(reservation?.claim ?? {
          queue: task.queue,
          limit: 0,
          leaseMs: this.leaseMs,
          cohort: this.taskCohorts.get(task),
          ...this.claimFilters(),
        }),
      };
      // Not enumerable, so a custom WorkerQueueApi receives the same claim fields as before.
      Object.defineProperty(claim, workerStatementWatch, { value: this.watchClaim });
      const outcome = await this.gated(() => write(claim));
      for (const next of outcome.claimed) {
        this.fastTasks.add(next);
        this.claimSentAt.set(next, sentAt);
      }
      claimed = outcome.claimed;
      return outcome.accepted;
    } finally {
      reservation?.settle(claimed);
    }
  }

  // Gives an owned task back through release_owned_v1 and records the verdict of PostgreSQL.
  private async releaseOwned(
    task: ClaimedTask,
    span: WorkhorseTelemetrySpan,
    attempt: TaskAttempt,
  ): Promise<void> {
    const released = await this.queue.releaseOwned(task, this.#workerId);
    if (released === "stale") {
      span.setAttribute("workhorse.handler.outcome", await attempt.reconcileStale());
      return;
    }
    span.setAttribute("workhorse.handler.outcome", released);
    if (released === "cancel_requested") {
      if (!(await attempt.acknowledgeRequestedCancellation())) {
        span.setAttribute("workhorse.handler.outcome", "stale");
      }
    } else attempt.recordRelease(released);
  }

  // Releases the task of a handler that the shutdown abort ended, as Go settleAfterShutdown does.
  // If the release fails, the worker logs the failure and rethrows it, so run() rejects as it does
  // in every SDK (SM-2073). Lease recovery settles the task.
  private async releaseAfterShutdown(
    task: ClaimedTask,
    span: WorkhorseTelemetrySpan,
    attempt: TaskAttempt,
  ): Promise<void> {
    try {
      await this.releaseOwned(task, span, attempt);
    } catch (error) {
      this.logShutdownSettlementFailure(task, error);
      throw error;
    }
  }

  // A handler caught the suspension signal of a durable call and then returned or threw. The task
  // still suspends. The record carries no part of the value or the error of the handler.
  private logSignalSwallowed(task: ClaimedTask, outcome = "suspended"): void {
    this.logSink.warn(
      "workhorse.handler.signal_swallowed",
      "Task handler swallowed its abort signal",
      {
        ...taskSpanAttributes(task),
        "workhorse.queue.name": task.queue,
        "workhorse.worker.id": this.#workerId,
        "workhorse.handler.outcome": outcome,
      },
    );
  }

  // A completion or a release after the shutdown abort failed. Lease recovery settles the task, and
  // the error then ends the run.
  private logShutdownSettlementFailure(task: ClaimedTask, error: unknown): void {
    this.logSink.warn(
      "workhorse.worker.shutdown_settlement_failed",
      "Worker could not settle a task after the shutdown abort",
      {
        ...taskSpanAttributes(task),
        "workhorse.queue.name": task.queue,
        "workhorse.worker.id": this.#workerId,
        "error.type": safeErrorType(error),
      },
    );
  }

  // Acknowledges a cancellation that the arbiter already holds, for example from a heartbeat. The
  // span gets canceled only after PostgreSQL accepts. A refusal settles nothing and leaves the task
  // to lease recovery, so the span gets stale, as after a refused acknowledgement of a fail_v1 or
  // release_owned_v1 answer. The attempt then records no outcome.
  private async acknowledgeDeliveredCancellation(
    span: WorkhorseTelemetrySpan,
    attempt: TaskAttempt,
  ): Promise<void> {
    const accepted = await attempt.acknowledgeCancellation();
    span.setAttribute("workhorse.handler.outcome", accepted ? "canceled" : "stale");
  }

  // Settles the cause that made complete_v1 refuse the result, as Python, Ruby, the JVM, and .NET
  // do. The refusal is not an error of the handler, so nothing goes to fail_v1, and a lost lease
  // gives the span no error status. A cancellation that a heartbeat delivered after the handler
  // returned goes to acknowledge_cancel_v1. A refusal of that acknowledgement proves that the lease
  // is lost. In each other case, reconcileStale asks expire_owned_v1 and acknowledges a
  // cancel_requested answer. This applies also after a stale heartbeat answer or a lapsed watchdog:
  // that local decision is not the verdict of PostgreSQL, as in Python, Go, and Rust.
  private async reconcileRefusedCompletion(
    span: WorkhorseTelemetrySpan,
    attempt: TaskAttempt,
  ): Promise<void> {
    if (attempt.arbiter.is("cancelled")) {
      if (await attempt.acknowledgeCancellation()) {
        span.setAttribute("workhorse.handler.outcome", "canceled");
        return;
      }
      span.setAttribute("workhorse.handler.outcome", "stale");
      attempt.recordExecution("lease_lost");
      return;
    }
    span.setAttribute("workhorse.handler.outcome", await attempt.reconcileStale());
  }

  // Settles an attempt whose handler, hooks, or completion threw.
  private async settleFailure(
    task: ClaimedTask,
    span: WorkhorseTelemetrySpan,
    attempt: TaskAttempt,
    thrown: unknown,
  ): Promise<void> {
    // A revoked proxy throws on each instanceof check, so it becomes a fixed text first. The
    // attempt then fails with NonErrorThrown, and the worker continues (SM-1940).
    const error = inspectableThrownValue(thrown);
    const { arbiter } = attempt;
    if (attempt.continued) {
      if (!attempt.isSuspensionSignal(thrown)) this.logSignalSwallowed(task, "succeeded");
      span.setAttribute("workhorse.handler.outcome", "succeeded");
      attempt.recordExecution("succeeded");
      return;
    }
    if (
      attempt.permitGate?.scheduled &&
      !arbiter.isSuspended() &&
      !attempt.isSuspensionSignal(thrown)
    )
      this.logSignalSwallowed(task);
    if (arbiter.isSuspended()) {
      // A handler that throws another value after the suspension caught the signal. The task still
      // suspends, and the warning is the only record of the defect, as in the other SDKs (SM-2066).
      if (!attempt.isSuspensionSignal(thrown)) this.logSignalSwallowed(task);
      span.setAttribute("workhorse.handler.outcome", "suspended");
      attempt.recordExecution("suspended");
      return;
    }
    // A crash failpoint models process disappearance, so converting it into fail_v1 would produce
    // the wrong durable state. Ordinary handler errors do close and retry the attempt.
    if (error instanceof InjectedCrashError) throw error;
    // Another owner may hold the task now, so fail_v1 could only answer stale.
    if (arbiter.is("lease_expired")) {
      span.setAttribute("workhorse.handler.outcome", "stale");
      attempt.recordExecution("lease_lost");
      return;
    }
    // Only the signal reason, the arbiter, or an expiry request in flight carries PostgreSQL's
    // verdict. A handler can throw its own instance of a lifecycle error class. That instance
    // proves nothing about the task, so it takes the ordinary failure path below.
    const abortReason: unknown = attempt.signal.reason;
    if (arbiter.is("cancelled") || abortReason instanceof CancellationRequestedError) {
      arbiter.submit("cancelled");
      await this.acknowledgeDeliveredCancellation(span, attempt);
      return;
    }
    if (
      arbiter.is("deadline_exceeded") ||
      arbiter.is("attempt_timeout") ||
      abortReason instanceof DeadlineExceededError ||
      abortReason instanceof ExecutionTimeoutError ||
      attempt.expirationRequested
    ) {
      await attempt.settleExpiration();
      if (arbiter.is("cancelled")) {
        await this.acknowledgeDeliveredCancellation(span, attempt);
        return;
      }
      if (arbiter.is("lease_expired")) {
        attempt.recordExecution("lease_lost");
        span.setAttribute("workhorse.handler.outcome", "stale");
        return;
      }
      if (arbiter.is("deadline_exceeded") || arbiter.is("attempt_timeout")) {
        const executionTimedOut = arbiter.is("attempt_timeout");
        attempt.recordExecution(executionTimedOut ? "timeout" : "deadline_exceeded");
        span.setAttribute(
          "workhorse.handler.outcome",
          executionTimedOut ? "timeout_exceeded" : "deadline_exceeded",
        );
        return;
      }
      // PostgreSQL settled no expiry, so fail_v1 settles the attempt.
    }
    // A handler can request the cancellation itself and throw before a heartbeat delivers it. The
    // arbiter takes the outcome only after PostgreSQL accepts the acknowledgement. A refused
    // acknowledgement writes nothing, so fail_v1 settles the attempt.
    if (error instanceof CancellationRequestedError && (await attempt.acknowledgeCancellation())) {
      arbiter.submit("cancelled");
      attempt.recordExecution("canceled");
      span.setAttribute("workhorse.handler.outcome", "canceled");
      return;
    }
    // The process runner aborted the handler at the end of its shutdown grace. The stop is not a
    // failure of the task, so the worker gives the task back and its attempt stays (SM-1919). The
    // abort decides this, not the error, but only if it came before the handler returned (ADR 0117).
    if (attempt.failedAfterShutdown) {
      await this.releaseAfterShutdown(task, span, attempt);
      return;
    }
    if (attempt.permitGate?.failure) {
      const outcome = await attempt.reconcileStale(!attempt.permitGate.failure.stale);
      if (outcome !== "not_due") {
        span.setAttribute("workhorse.handler.outcome", outcome);
        return;
      }
    }
    span.recordException(errorForTelemetry(error, task.redactErrorDetails));
    span.setStatus("error");
    // A replay conflict or a second child set that the handler wrapped in its own error is
    // terminal too.
    const replay = replayFailure(error);
    const terminalConflict =
      replay !== undefined && !(replay instanceof CheckpointPermitConfigurationError);
    const delay = terminalConflict
      ? -1
      : replay !== undefined
        ? undefined
        : typeof this.options.retryDelayMs === "function"
          ? this.options.retryDelayMs(task.attempt, task)
          : this.options.retryDelayMs;
    // fail_v2 reads -1 as the terminal sentinel, which only a terminal replay error or an
    // oversized checkpoint value may send.
    if (
      !terminalConflict &&
      delay !== undefined &&
      (!Number.isSafeInteger(delay) || delay < 0 || delay > MAX_RETRY_DELAY_MS)
    ) {
      throw new Error(`retryDelayMs must return a safe integer ${RETRY_DELAY_RANGE}, or undefined`);
    }
    const failed = await this.queue.fail(task, this.#workerId, error, delay);
    if (failed === "stale") {
      span.setAttribute("workhorse.handler.outcome", await attempt.reconcileStale());
      return;
    }
    span.setAttribute("workhorse.handler.outcome", failed);
    if (failed === "cancel_requested") {
      if (!(await attempt.acknowledgeRequestedCancellation())) {
        span.setAttribute("workhorse.handler.outcome", "stale");
      }
    } else attempt.recordFailure(failed);
  }

  /**
   * Publish this worker's runtime state and read back the operator-requested pause flag.
   *
   * Registration failures are deliberately non-fatal. The durable registry is an operator
   * observability and control surface, not part of the dispatch contract, so a worker that cannot
   * reach it keeps claiming and executing exactly as before.
   */
  private refreshRegistration(force = false): Promise<void> {
    const refresh = this.writeRegistration(force);
    this.pendingRegistrationRefreshes.add(refresh);
    const forget = () => this.pendingRegistrationRefreshes.delete(refresh);
    void refresh.then(forget, forget);
    return refresh;
  }

  private async writeRegistration(force: boolean): Promise<void> {
    if (this.registryIntervalMs === 0) return;
    const nowMs = monotonicNow();
    if (!force && nowMs - this.lastRegistryRefreshAt < this.registryIntervalMs) return;
    this.lastRegistryRefreshAt = nowMs;

    const wasRemotelyPaused = this.remotelyPaused;
    let paused: boolean;
    try {
      ({ paused } = await this.queue.registerWorker({
        workerId: this.#workerId,
        workerName: this.workerName,
        instanceId: this.instanceId,
        hostname: workerHostname(),
        pid: process.pid,
        queues: this.queueNames,
        scheduleNamespaces: this.scheduleNamespaces,
        concurrency: this.concurrency,
        leaseMs: this.leaseMs,
        heartbeatMs: this.heartbeatMs,
        pollMs: this.pollMs,
        maintenanceIntervalMs: this.maintenanceIntervalMs,
        maintenanceRoutinePollMs: this.maintenanceRoutinePollMs,
        registryIntervalMs: this.registryIntervalMs,
        activeSlots: this.activeSlots,
        draining: this.draining,
      }));
    } catch (error) {
      // Keep the last known pause decision rather than silently resuming a paused worker.
      this.logSink.info("workhorse.worker.registration_failed", "Worker registration failed", {
        ...this.workerQueueAttributes,
        "workhorse.worker.id": this.#workerId,
        "error.type": error instanceof Error ? error.name : typeof error,
      });
      this.callReporter("onRegistrationError", this.options.onRegistrationError, error);
      return;
    }
    const registrationState = { activeSlots: this.activeSlots, draining: this.draining, paused };
    if (
      this.loggedRegistrationState === undefined ||
      this.loggedRegistrationState.activeSlots !== registrationState.activeSlots ||
      this.loggedRegistrationState.draining !== registrationState.draining ||
      this.loggedRegistrationState.paused !== registrationState.paused
    ) {
      this.logSink.debug("workhorse.worker.registered", "Worker registration changed", {
        ...this.workerQueueAttributes,
        "workhorse.worker.id": this.#workerId,
        "workhorse.worker.concurrency": this.concurrency,
        "workhorse.worker.active_slots": registrationState.activeSlots,
        "workhorse.worker.draining": registrationState.draining,
        "workhorse.worker.paused": registrationState.paused,
      });
      this.loggedRegistrationState = registrationState;
    }
    this.registered = true;
    this.remotelyPaused = paused;
    if (wasRemotelyPaused !== paused) {
      this.logSink.info(
        paused ? "workhorse.worker.paused" : "workhorse.worker.resumed",
        paused ? "Worker paused remotely" : "Worker resumed remotely",
        {
          ...this.workerQueueAttributes,
          "workhorse.worker.id": this.#workerId,
        },
      );
      this.wakeLoops();
    }
  }

  /** Best-effort removal of this worker's registration once its loop has stopped. */
  private async deregister(): Promise<void> {
    // The instance of the run that stops. A later run replaces this.instanceId.
    const instanceId = this.instanceId;
    const startup = this.pendingStartupRegistration;
    this.pendingStartupRegistration = undefined;
    await startup?.catch(() => undefined);
    // A periodic refresh can still wait for a pooled connection after the unwind deadline. Its
    // write must commit before the delete, or it brings back the row of the stopped run.
    while (this.pendingRegistrationRefreshes.size > 0) {
      await Promise.allSettled(this.pendingRegistrationRefreshes);
    }
    if (!this.registered) return;
    let refreshFailure: { error: unknown } | undefined;
    try {
      await this.pendingStopRegistrationRefresh;
    } catch (error) {
      refreshFailure = { error };
    }
    this.pendingStopRegistrationRefresh = undefined;
    this.registered = false;
    this.loggedRegistrationState = undefined;
    try {
      await this.queue.deregisterWorker(this.#workerId, instanceId);
    } catch {
      // A worker that cannot deregister ages out of the fleet view on its heartbeat window.
    }
    if (refreshFailure) throw refreshFailure.error;
  }

  private async runMaintenance(): Promise<void> {
    await this.refreshRegistration();
    await this.warnIfSlow("maintenance", () => this.runMaintenancePass());
  }

  private async runMaintenancePass(): Promise<void> {
    const nowMs = monotonicNow();
    if (nowMs - this.lastTickAt < this.maintenanceIntervalMs) return;
    const routinesDue = nowMs - this.lastMaintenanceRoutinePollAt >= this.maintenanceRoutinePollMs;
    this.recordMaintenanceDrift(nowMs, this.lastTickAt, this.maintenanceIntervalMs, "tick");
    if (routinesDue) {
      this.recordMaintenanceDrift(
        nowMs,
        this.lastMaintenanceRoutinePollAt,
        this.maintenanceRoutinePollMs,
        "background_routines",
      );
    }
    const tick = await this.queue.tick();
    for (const result of tick) this.recordMaintenance("tick", result);
    if (routinesDue) {
      this.lastMaintenanceRoutinePollAt = nowMs;
      for (const result of await this.queue.runMaintenance()) {
        this.recordMaintenance(
          result.phase.startsWith("stat_") ? "statistics_rollup" : "background_routines",
          result,
        );
      }
    }
    this.lastTickAt = nowMs;
    if (this.scheduleNamespaces.length > 0) {
      await this.queue.fireDueSchedules(
        this.scheduleNamespaces,
        null,
        this.scheduleCatchupLimit,
        this.maintenanceIntervalMs,
      );
    }
  }

  private recordMaintenanceDrift(
    nowMs: number,
    lastRunAt: number,
    cadenceMs: number,
    loop: WorkerMaintenanceLoop,
  ): void {
    if (!Number.isFinite(lastRunAt)) return;
    telemetryMetrics.maintenanceDrift.record(Math.max(0, nowMs - lastRunAt - cadenceMs), {
      "workhorse.maintenance.loop": loop,
    });
  }

  private recordMaintenance(
    loop: WorkerMaintenanceTelemetry["loop"],
    result: MaintenancePhaseResult,
  ): void {
    const telemetry = { ...result, loop, observedAt: new Date().toISOString() };
    this.latestMaintenance.set(`${loop}:${result.phase}`, telemetry);
    recordMaintenanceMetrics(telemetry);
    this.callReporter("onMaintenance", this.options.onMaintenance, telemetry);
  }

  // Call an application reporter callback so that its failure never reaches the run. A reporter
  // observes the worker. It is not part of the dispatch contract, so a throw or a rejected promise
  // from it must not stop claims or maintenance passes.
  private callReporter<T>(
    name: ReporterName,
    reporter: ((value: T) => unknown) | undefined,
    value: T,
  ): void {
    if (reporter === undefined) return;
    try {
      // Promise.resolve also adopts a thenable or a promise from another realm.
      Promise.resolve(reporter(value)).catch((failure: unknown) =>
        this.reporterFailed(name, failure),
      );
    } catch (failure) {
      this.reporterFailed(name, failure);
    }
  }

  // The log record is the diagnostic path, so a failed reporter is never called again for its own
  // failure. The interval bounds the output of a reporter that always fails. The report names the
  // error type only, never the error message. The record goes to one destination: the registered
  // provider, or standard output (ADR 0131 section 3.3).
  private reporterFailed(name: ReporterName, failure: unknown): void {
    const nowMs = monotonicNow();
    const state = this.reporterFailures.get(name);
    if (state !== undefined && nowMs - state.reportedAt < REPORTER_FAILURE_REPORT_INTERVAL_MS) {
      state.suppressed += 1;
      return;
    }
    const suppressed = state?.suppressed ?? 0;
    this.reporterFailures.set(name, { reportedAt: nowMs, suppressed: 0 });
    const detail = suppressed > 0 ? ` after ${suppressed} unreported failures` : "";
    const body = `Workhorse worker ${REPORTER_ATTRIBUTE_VALUES[name]} reporter failed${detail}`;
    let attributes: Record<string, string>;
    try {
      attributes = {
        "workhorse.worker.id": this.#workerId,
        "workhorse.worker.reporter": REPORTER_ATTRIBUTE_VALUES[name],
        "error.type": failure instanceof Error ? failure.name : typeof failure,
      };
    } catch {
      // Reading the name of the failure can throw. The report then names no error type.
      attributes = {
        "workhorse.worker.id": this.#workerId,
        "workhorse.worker.reporter": REPORTER_ATTRIBUTE_VALUES[name],
      };
    }
    // The sink never throws, so the diagnostic path cannot become a second failure.
    this.logSink.warn("workhorse.worker.reporter_failed", body, attributes);
  }

  /**
   * Runs the worker until `stop()` or `signal` ends it, and settles when the stop path ends.
   *
   * A `stop()` after this call ends this run, also when the run still waits to start. If a `stop()`
   * came when no call was active, this call settles at once, with no registration, no maintenance
   * pass, and no claim. The next call starts normally (ADR 0120).
   */
  run(signal?: AbortSignal): Promise<void> {
    if (this.takeStopBeforeCall()) return Promise.resolve();
    const requestedStopVersion = this.stopVersion;
    return this.trackEntryCall(() =>
      this.withExclusiveExecution(() => this.runLoop(signal, requestedStopVersion)),
    );
  }

  private async runLoop(
    signal: AbortSignal | undefined,
    requestedStopVersion: number,
  ): Promise<void> {
    this.stopping = this.stopVersion !== requestedStopVersion;
    this.shutdownAborted = false;
    this.draining = false;
    this.running = true;
    this.logSink.info("workhorse.worker.started", "Worker started", {
      ...this.workerQueueAttributes,
      "workhorse.worker.id": this.#workerId,
      "workhorse.worker.concurrency": this.concurrency,
    });
    // Boxed so that a rejection with undefined still counts as a failure.
    let firstError: { error: unknown } | undefined;
    // Set once the unwind window has passed. A maintenance pass or a registration write that is
    // still running then belongs to no run: it neither loops again nor fails a later run.
    let ended = false;
    const shouldStop = () => ended || this.stopping || signal?.aborted === true;
    // Called when a loop first observes a fatal error, before dispatch drains active handlers.
    const fail = (error: unknown): void => {
      if (ended) return;
      if (firstError === undefined) {
        firstError = { error };
        reportWorkerFailure(this, error);
      }
      this.stopping = true;
      this.draining = this.running || this.activeSlots > 0;
      this.wakeLoops();
    };

    const notificationSubscriptions: TaskNotificationSubscription[] = [];
    this.notificationSubscriptions = notificationSubscriptions;
    const channel = this.reservedHeartbeatChannel();
    channel?.reserve();
    // A replacement heartbeat connection wakes dispatch at once, not at the next poll.
    const stopWakingOnReady = channel?.onReady(() => this.wakeDispatch());
    // Set when dispatch has drained, so the rest of the stop path ends by this deadline.
    let unwindDeadline: number | undefined;
    const startup = new AbortController();
    this.abortRun = () => startup.abort();
    const stopSignal = composeAbortSignals(
      signal === undefined ? [startup.signal] : [startup.signal, signal],
    );
    // Every statement of this run that can outlive it. The next run waits for all of them.
    const stopWork: Promise<unknown>[] = [];
    let maintenance: Promise<unknown> | undefined;
    let registration: Promise<unknown> | undefined;
    let listenerGraceTimer: NodeJS.Timeout | undefined;
    const clearListenerGraceTimer = (): void => {
      if (listenerGraceTimer !== undefined) {
        clearTimeout(listenerGraceTimer);
        listenerGraceTimer = undefined;
      }
    };
    const runFailure = await (async () => {
      if (shouldStop()) return;
      if (!(await this.settlePreviousRun(stopSignal.signal)) || shouldStop()) return;
      this.instanceId = randomUUID();
      if (channel !== undefined) {
        const failure = await channel.checkReadiness(this.startupBudgetMs, stopSignal.signal);
        if (failure?.step === "stopped" || shouldStop()) return;
        if (failure !== undefined) throw this.readinessRefusal(channel, failure);
      } else {
        // Without a reserved connection, the check runs without the startup budget.
        await this.untilAborted(this.checkSchema(), stopSignal.signal);
        if (shouldStop()) return;
      }
      // The first registration write can wait for a pooled connection, and stop() ends that wait.
      // The deregistration waits for it in the unwind window, so a late write leaves no row.
      // A run always registers at once: the deregistration of an earlier run removed its row.
      const firstRegistration = this.refreshRegistration(true);
      this.pendingStartupRegistration = firstRegistration;
      stopWork.push(firstRegistration);
      await this.untilAborted(firstRegistration, stopSignal.signal);
      this.abortRun = undefined;
      if (shouldStop()) return;
      reportWorkerStartup(this);

      const subscribeToTaskNotifications = this.queue.subscribeToTaskNotifications;
      if (typeof subscribeToTaskNotifications === "function") {
        for (const queueName of this.queueNames) {
          const subscription = await subscribeToTaskNotifications.call(
            this.queue,
            queueName,
            () => {
              this.notificationClaimDelayPending = true;
              this.observeListenerState?.();
              this.wakeDispatch();
            },
            (error) =>
              this.callReporter("onNotificationError", this.options.onNotificationError, error),
          );
          if (subscription) notificationSubscriptions.push(subscription);
        }
      }
      // Polling stays correct without a listener, so the worker runs on, but it says so once.
      if (notificationSubscriptions.length === 0) {
        this.logPollingOnly();
      } else if (
        notificationSubscriptions.some(
          (subscription) => typeof subscription.isListening === "function",
        )
      ) {
        const graceDeadline = monotonicNow() + this.listenerStartupGraceMs;
        let everListened = false;
        let warnedPollingOnly = false;
        const observe = (): void => {
          if (ended || shouldStop()) return;
          const listening = notificationSubscriptions.some(
            (subscription) => subscription.isListening?.() === true,
          );
          if (listening) {
            everListened = true;
            warnedPollingOnly = false;
            clearListenerGraceTimer();
            return;
          }
          if (!warnedPollingOnly && (everListened || monotonicNow() >= graceDeadline)) {
            warnedPollingOnly = true;
            this.logPollingOnly();
          }
        };
        this.observeListenerState = observe;
        observe();
        if (!everListened && !warnedPollingOnly) {
          listenerGraceTimer = setTimeout(() => {
            listenerGraceTimer = undefined;
            observe();
          }, this.listenerStartupGraceMs);
          listenerGraceTimer.unref();
        }
      }

      // The first claim does not wait for the startup maintenance pass.
      maintenance = this.runMaintenance()
        .then(() => this.maintenanceLoop(shouldStop, signal))
        .catch(fail);
      registration = this.registrationLoop(shouldStop, signal).catch(fail);
      await this.dispatchLoop(shouldStop, fail, signal).catch(fail);
      // Every handler has ended. A maintenance pass or a registration write can still wait for a
      // pooled connection, so the unwind window bounds that wait.
      unwindDeadline = monotonicNow() + this.startupBudgetMs;
      await this.untilDeadline(Promise.all([maintenance, registration]), unwindDeadline);
      ended = true;
      if (firstError !== undefined) throw firstError.error;
    })().then(
      () => undefined,
      (error: unknown) => ({ error }),
    );

    ended = true;
    clearListenerGraceTimer();
    this.observeListenerState = undefined;
    this.abortRun = undefined;
    stopSignal.dispose();
    this.running = false;
    this.draining = this.activeSlots > 0;
    stopWakingOnReady?.();
    unwindDeadline ??= monotonicNow() + this.startupBudgetMs;
    if (maintenance !== undefined) stopWork.push(maintenance);
    if (registration !== undefined) stopWork.push(registration);
    if (this.pendingStopRegistrationRefresh !== undefined) {
      stopWork.push(this.pendingStopRegistrationRefresh);
    }
    // Each round in flight on the reserved connection ends by its round bound.
    const release = this.releaseHeartbeatChannel();
    stopWork.push(release);
    await this.untilDeadline(release, unwindDeadline);
    const failures: unknown[] = [];
    if (runFailure) failures.push(runFailure.error);
    for (const subscription of notificationSubscriptions) {
      const closing = subscription.close();
      stopWork.push(closing);
      try {
        await this.untilDeadline(closing, unwindDeadline);
      } catch (error) {
        failures.push(error);
      }
    }
    this.notificationSubscriptions = [];
    const deregistration = this.deregister();
    stopWork.push(deregistration);
    try {
      await this.untilDeadline(deregistration, unwindDeadline);
    } catch (error) {
      failures.push(error);
    }
    const prior = this.previousRunSettled;
    this.previousRunSettled = Promise.allSettled(
      prior === undefined ? stopWork : [prior, ...stopWork],
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Worker shutdown failed");
    this.logSink.info("workhorse.worker.stopped", "Worker stopped", {
      ...this.workerQueueAttributes,
      "workhorse.worker.id": this.#workerId,
      "workhorse.worker.active_slots": this.activeSlots,
    });
  }

  /**
   * Refresh this worker's registration on its own cadence.
   *
   * This is deliberately a separate loop from maintenance. A maintenance pass runs `tick_v1` and
   * offers this worker's schedule namespaces, so sharing a loop would let a slow or busy pass
   * starve fleet liveness. Operator visibility and the pause signal must not degrade because
   * schedule evaluation got expensive.
   */
  private async registrationLoop(shouldStop: () => boolean, signal?: AbortSignal): Promise<void> {
    if (this.registryIntervalMs === 0) return;
    while (!shouldStop()) {
      await this.refreshRegistration();
      if (shouldStop()) break;
      await this.waitForWake(this.registryIntervalMs, signal);
    }
  }

  private async maintenanceLoop(shouldStop: () => boolean, signal?: AbortSignal): Promise<void> {
    while (!shouldStop()) {
      await this.waitForWake(this.maintenanceIntervalMs, signal);
      if (shouldStop()) break;
      await this.runMaintenance();
    }
  }

  // Keeps the slots full without one serial claim round trip per task (ADR 0076). A claim reserves
  // the slots it asks for, so claimed tasks never exceed the concurrency. With no claim in flight,
  // any free slot starts one. While one is in flight, another starts only once the unreserved free
  // slots reach the refill batch, so a busy worker claims in batches and its claims overlap.
  //
  // A fast-tier completion can claim in the same round trip. It reserves the free slots and its own,
  // and a claimed task takes over the completing execution's slot before that execution ends. The
  // loop counts such an execution as handed over, so running handlers never exceed the concurrency.
  //
  // Every task belongs to one cohort, a fixed share of the slots. A fast-tier completion batches
  // only with its own cohort and refills only that cohort's slots. With more than one cohort and
  // only fast-tier queues, plain claims leave one at a time, each for one cohort. The cohorts'
  // completion round trips then alternate, and one cohort's handlers run while another waits.
  private async dispatchLoop(
    shouldStop: () => boolean,
    fail: (error: unknown) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    type DispatchSettlement = {
      kind: "execution";
      executionId: number;
      settlement: PromiseSettledResult<void>;
    };
    type ClaimSettlement = {
      kind: "claim";
      claimId: number;
      limit: number;
      // The cohort a cohort claim fills and the slots it reserves there.
      cohort: number | undefined;
      cohortLimit: number;
      wakeVersion: number;
      // Set when the loop stopped or paused during the notification delay, so no claim was sent.
      attempt: ClaimAttempt | null;
    };

    const refillBatch = dispatchRefillBatch(this.concurrency);
    const cohorts = this.cohorts;
    // The first cohorts take the remainder of an uneven split.
    const cohortCapacity = Array.from(
      { length: cohorts },
      (_, cohort) =>
        Math.floor(this.concurrency / cohorts) + (cohort < this.concurrency % cohorts ? 1 : 0),
    );
    // The ids of the executions and claims in flight. Each one has exactly one settlement reaction,
    // which puts its settlement in `settled`. The loop never races the promises themselves: a race
    // on each iteration would add a reaction to every pending promise, and a handler that runs for
    // hours would keep one reaction for each iteration until it ends (SM-1653).
    const active = new Set<number>();
    const executionTasks = new Map<number, ClaimedTask>();
    const executionCohorts = new Map<number, number>();
    const handedOver = new Set<ClaimedTask>();
    const claims = new Set<number>();
    // Settlements that the loop has not observed yet, in the order they arrived.
    const settled: Array<DispatchSettlement | ClaimSettlement> = [];
    let reserved = 0;
    // Per-cohort counterparts of `active`, `handedOver` and `reserved`, and the plain claims in
    // flight for each cohort. A claim for the whole worker counts toward no cohort.
    const cohortActive = cohortCapacity.map(() => 0);
    const cohortHandedOver = cohortCapacity.map(() => 0);
    const cohortReserved = cohortCapacity.map(() => 0);
    const cohortClaims = cohortCapacity.map(() => 0);
    let wholeClaims = 0;
    // Resolves the loop's current wait when a settlement arrives, or when a fused completion settles
    // outside any tracked promise. Each wait makes a new promise, so no promise collects reactions.
    let wakeLoop: (() => void) | undefined;
    const deliver = (event: DispatchSettlement | ClaimSettlement): void => {
      settled.push(event);
      wakeLoop?.();
    };
    let nextExecutionId = 0;
    let nextClaimId = 0;
    let firstFailure: { executionId: number; reason: unknown } | undefined;
    let claimError: { error: unknown } | undefined;
    // Set by a claim that found nothing to run. No claim starts until its deadline, a monotonicNow()
    // value, or a wake. A release wait follows a claim that released every task it claimed. Each
    // release notifies the queue, so a wake does not end that wait: only its deadline, a stop, or a
    // pause does.
    let emptyWait: { deadline: number; wakeVersion: number; release?: true } | undefined;
    // The release run: the claims in a row that released every task they claimed, and the ids of
    // those tasks. A claim that ran a handler, an empty claim, or a release wait ends it (ADR 0126).
    const releaseRun = { claims: 0, taskIds: new Set<string>() };
    // Set when a completion skipped its fused refill so that a plain claim can ask the other
    // queues. The next plain claim clears it, so only one completion at a time gives up its refill.
    let fairnessSkipPending = false;
    // A queue counts as asked when the run starts, so the first completions keep their refills.
    const runStartedAt = monotonicNow();
    for (const queueName of this.queueNames) this.queueAskedAt.set(queueName, runStartedAt);
    // The poll interval, but at least the default poll interval. A short poll would make the plain
    // claims of rule 17 as frequent as the round trips themselves.
    const fairnessIntervalMs = Math.max(this.pollMs, DEFAULT_POLL_MS);
    // True when a queue other than `queueName` has had no claim for the fairness interval. A fused
    // claim asks only its own queue, so while that queue has a backlog its completions would keep
    // every slot, and no plain claim would ask the other queues (ADR 0076, rule 17).
    const otherQueueWaiting = (queueName: string): boolean => {
      if (this.queueNames.length < 2) return false;
      const now = monotonicNow();
      return this.queueNames.some(
        (other) =>
          other !== queueName && now - (this.queueAskedAt.get(other) ?? now) >= fairnessIntervalMs,
      );
    };

    const cohortFree = (cohort: number): number =>
      cohortCapacity[cohort]! -
      cohortActive[cohort]! +
      cohortHandedOver[cohort]! -
      cohortReserved[cohort]!;
    // The cohort with the most free slots, the first one on a tie.
    const roomiestCohort = (): number => {
      let best = 0;
      for (let cohort = 1; cohort < cohorts; cohort += 1) {
        if (cohortFree(cohort) > cohortFree(best)) best = cohort;
      }
      return best;
    };
    const observe = ({ executionId, settlement }: DispatchSettlement): void => {
      active.delete(executionId);
      const task = executionTasks.get(executionId);
      executionTasks.delete(executionId);
      const cohort = executionCohorts.get(executionId) ?? 0;
      executionCohorts.delete(executionId);
      cohortActive[cohort]! -= 1;
      if (task && handedOver.delete(task)) cohortHandedOver[cohort]! -= 1;
      if (settlement.status !== "rejected") return;
      // Report the first fatal error at once. The drain waits on handlers that may ignore cancellation.
      if (!firstFailure && claimError === undefined) fail(settlement.reason);
      if (!firstFailure || executionId < firstFailure.executionId) {
        firstFailure = { executionId, reason: settlement.reason };
      }
    };
    // A task joins the cohort whose claim leased it. A claim for the whole worker, or one that
    // returned more tasks than its cohort has room for, spreads the rest over the roomiest cohorts.
    const launch = (task: ClaimedTask, preferred?: number): void => {
      const cohort =
        preferred !== undefined && cohortFree(preferred) > 0 ? preferred : roomiestCohort();
      const executionId = nextExecutionId;
      nextExecutionId += 1;
      executionTasks.set(executionId, task);
      executionCohorts.set(executionId, cohort);
      cohortActive[cohort]! += 1;
      this.taskCohorts.set(task, cohort);
      active.add(executionId);
      void this.startExecution(task).then(
        (settlement) => deliver({ kind: "execution", executionId, settlement }),
        (reason: unknown) =>
          deliver({ kind: "execution", executionId, settlement: { status: "rejected", reason } }),
      );
    };
    const startClaim = (limit: number, cohort?: number, cohortLimit = 0): void => {
      fairnessSkipPending = false;
      const claimId = nextClaimId;
      nextClaimId += 1;
      reserved += limit;
      if (cohort === undefined) {
        wholeClaims += 1;
      } else {
        cohortClaims[cohort]! += 1;
        cohortReserved[cohort]! += cohortLimit;
      }
      // The notification delay spreads idle workers that one notification woke together. A worker
      // whose last claim found work would claim now anyway, so it claims without the delay.
      const delayed = this.notificationClaimDelayPending && this.consecutiveEmptyClaims > 0;
      this.notificationClaimDelayPending = false;
      const wakeVersion = this.dispatchWakeVersion;
      claims.add(claimId);
      const settle = (attempt: ClaimAttempt | null): void =>
        deliver({ kind: "claim", claimId, limit, cohort, cohortLimit, wakeVersion, attempt });
      void (async (): Promise<ClaimAttempt | null> => {
        if (delayed) {
          await sleep(Math.random() * NOTIFICATION_CLAIM_DELAY_MS);
          if (shouldStop() || this.paused || !this.heartbeatGateOpen()) return null;
        }
        // A cohort claim takes only its cohort's share from a fast-tier queue.
        return this.claimNextMany(limit, cohort === undefined ? limit : cohortLimit);
      })().then(settle, (error: unknown) => settle({ claimed: [], error }));
    };
    const settleClaim = ({
      claimId,
      limit,
      cohort,
      cohortLimit,
      wakeVersion,
      attempt,
    }: ClaimSettlement): void => {
      claims.delete(claimId);
      reserved -= limit;
      if (cohort === undefined) {
        wholeClaims -= 1;
      } else {
        cohortClaims[cohort]! -= 1;
        cohortReserved[cohort]! -= cohortLimit;
      }
      if (attempt === null) return;
      // A claimed task holds a lease, so it runs even when the loop is stopping or has failed.
      for (const task of attempt.claimed) launch(task, cohort);
      if ("error" in attempt) {
        if (!firstFailure && claimError === undefined) fail(attempt.error);
        claimError ??= { error: attempt.error };
        return;
      }
      if (attempt.claimed.some((task) => this.handlers.has(task.type))) {
        this.consecutiveEmptyClaims = 0;
        emptyWait = undefined;
        releaseRun.claims = 0;
        releaseRun.taskIds.clear();
        return;
      }
      // An empty claim inside a run can find only the tasks whose release is still in flight. It
      // starts the release wait too, so the notification of that release does not end the wait.
      const releasing = attempt.claimed.length > 0 || releaseRun.claims > 0;
      if (attempt.claimed.length > 0) {
        // A claim that only handed its tasks back moved each of them behind the other ready
        // tasks of its priority. The next claim reaches the next task, so the run claims again at
        // once. A task that comes back, or a long run, starts the release wait: claiming again
        // then would spin on a task no handler here can run.
        const repeated = attempt.claimed.some((task) => releaseRun.taskIds.has(task.id));
        for (const task of attempt.claimed) releaseRun.taskIds.add(task.id);
        releaseRun.claims += 1;
        if (!repeated && releaseRun.claims < RELEASE_RUN_LIMIT) return;
      }
      releaseRun.claims = 0;
      releaseRun.taskIds.clear();
      this.consecutiveEmptyClaims += 1;
      if (!releasing) {
        emptyWait ??= { deadline: monotonicNow() + this.nextDispatchPollMs(), wakeVersion };
      } else if (!emptyWait?.release) {
        emptyWait = {
          deadline: monotonicNow() + this.nextDispatchPollMs(),
          wakeVersion,
          release: true,
        };
      }
    };
    const freeSlots = (): number => this.concurrency - active.size + handedOver.size - reserved;
    // Cohort claims need every queue to be fast-tier, because only a fast-tier completion refills
    // its cohort. A worker with a full-tier queue keeps the whole-worker claims of ADR 0076.
    const cohortDispatch = (): boolean =>
      cohorts > 1 && this.queue.claimFast !== undefined && this.fullTierUntil.size === 0;
    // The refill-batch rule applies to a fused claim as well: while a plain claim that can fill
    // the completing task's cohort is in flight, a completion claims its other free slots only when
    // that would fill at least a refill batch of slots. It always refills the slot of its own task,
    // because a limit of zero would make that slot wait for a plain claim (SM-1833). A claim for
    // another cohort does not hold a completion back. A fused completion claims nothing while the
    // heartbeat gate is closed: it runs with a claim limit of zero (ADR 0071 rule 6). It also
    // claims nothing when another queue of the worker has waited a fairness interval for a claim
    // (ADR 0076, rule 17).
    this.reserveCompletionClaim = (task) => {
      if (
        shouldStop() ||
        this.paused ||
        firstFailure ||
        claimError !== undefined ||
        emptyWait ||
        !this.heartbeatGateOpen()
      ) {
        return undefined;
      }
      const cohort = this.taskCohorts.get(task) ?? 0;
      // The completion gives its slot back, so the loop's next plain claim continues the rotation.
      if (!fairnessSkipPending && otherQueueWaiting(task.queue)) {
        fairnessSkipPending = true;
        return undefined;
      }
      const free = Math.min(freeSlots(), cohortFree(cohort)) + 1;
      const held = (wholeClaims > 0 || cohortClaims[cohort]! > 0) && free < refillBatch;
      // Until the plain claim after a skip starts, a fused claim refills only its own slot, so it
      // cannot take the slot that the skipped completion gave back.
      const limit = held || fairnessSkipPending ? 1 : free;
      const wakeVersion = this.dispatchWakeVersion;
      this.queueAskedAt.set(task.queue, monotonicNow());
      reserved += limit;
      cohortReserved[cohort]! += limit;
      handedOver.add(task);
      cohortHandedOver[cohort]! += 1;
      return {
        claim: {
          queue: task.queue,
          limit,
          leaseMs: this.leaseMs,
          cohort,
          ...this.claimFilters(),
        },
        settle: (claimed) => {
          reserved -= limit;
          cohortReserved[cohort]! -= limit;
          if (claimed && claimed.length > 0) {
            this.slotHandedOver.add(task);
            this.activeSlots -= 1;
          } else if (handedOver.delete(task)) {
            cohortHandedOver[cohort]! -= 1;
          }
          for (const next of claimed ?? []) launch(next, cohort);
          if (claimed?.some((next) => this.handlers.has(next.type))) {
            this.consecutiveEmptyClaims = 0;
          } else if (claimed?.length === 0 && this.queueNames.length === 1) {
            // Another queue may still have work, so only a single-queue worker backs off here.
            this.consecutiveEmptyClaims += 1;
            emptyWait ??= { deadline: monotonicNow() + this.nextDispatchPollMs(), wakeVersion };
          }
          wakeLoop?.();
        },
      };
    };
    // Resolves at the next settlement or wake. With `wakeMs`, it also resolves at the dispatch
    // wake or after `wakeMs`. It makes new promises for each wait and cancels its timer at the end,
    // so a wait that ends early leaves nothing behind.
    const waitForEvent = async (wakeMs?: number, wakeVersion?: number): Promise<void> => {
      const woken = new Promise<void>((resolve) => {
        wakeLoop = resolve;
      });
      if (wakeMs === undefined) {
        await woken;
        return;
      }
      const ended = new AbortController();
      try {
        await Promise.race([
          woken,
          this.waitForDispatchWake(wakeMs, signal, wakeVersion, ended.signal),
        ]);
      } finally {
        ended.abort();
      }
    };
    // Observes the oldest settlement. With none waiting, it first waits for one or for a wake.
    const nextEvent = async (wakeMs?: number, wakeVersion?: number): Promise<void> => {
      if (settled.length === 0) await waitForEvent(wakeMs, wakeVersion);
      const event = settled.shift();
      if (event?.kind === "execution") observe(event);
      else if (event?.kind === "claim") settleClaim(event);
    };

    while (true) {
      if (shouldStop() || firstFailure || claimError !== undefined) break;
      this.observeListenerState?.();
      if (this.paused) {
        // A pause ends the empty wait, so a resume claims at once. A release wait ignores the
        // wake of the resume, so it must end here.
        emptyWait = undefined;
        await nextEvent(this.nextDispatchPollMs());
        continue;
      }
      const gateWakeVersion = this.dispatchWakeVersion;
      if (!this.heartbeatGateOpen()) {
        // The replacement connection wakes dispatch when it arrives, so the poll is only a fallback.
        await nextEvent(this.nextDispatchPollMs(), gateWakeVersion);
        continue;
      }
      if (emptyWait) {
        const remainingMs = emptyWait.deadline - monotonicNow();
        const woken = !emptyWait.release && this.dispatchWakeVersion !== emptyWait.wakeVersion;
        if (remainingMs <= 0 || woken) {
          emptyWait = undefined;
          continue;
        }
        // A wake during a release wait only ends this sleep. The loop then sleeps again.
        await nextEvent(
          remainingMs,
          emptyWait.release ? this.dispatchWakeVersion : emptyWait.wakeVersion,
        );
        continue;
      }
      if (!cohortDispatch()) {
        while (freeSlots() > 0 && (claims.size === 0 || freeSlots() >= refillBatch)) {
          startClaim(freeSlots());
        }
      } else if (claims.size === 0 && freeSlots() > 0) {
        // One plain claim at a time: the next cohort's claim leaves when this one returns, which
        // starts the cohorts out of phase. A claim that still has to learn a queue's tier reserves
        // every free slot, so a full-tier answer claims them all as ADR 0076 does.
        const cohort = roomiestCohort();
        const cohortLimit = Math.min(freeSlots(), cohortFree(cohort));
        const tierKnown = this.queueNames.every((queueName) => this.fastTierQueues.has(queueName));
        startClaim(tierKnown ? cohortLimit : freeSlots(), cohort, cohortLimit);
      }
      await nextEvent();
    }

    this.reserveCompletionClaim = undefined;
    // Claims settle first, so each task they claimed is active before the executions drain. An
    // execution settlement that arrives meanwhile waits in `settled`.
    while (claims.size > 0) {
      const index = settled.findIndex((event) => event.kind === "claim");
      if (index === -1) await waitForEvent();
      else settleClaim(settled.splice(index, 1)[0] as ClaimSettlement);
    }
    // An execution settles its fused completion before it ends, so every task that completion
    // claimed is already active when the execution's own settlement arrives.
    while (active.size > 0) {
      const event = settled.shift();
      if (event === undefined) await waitForEvent();
      else if (event.kind === "execution") observe(event);
    }
    if (firstFailure) throw firstFailure.reason;
    if (claimError !== undefined) throw claimError.error;
  }

  // Waits for the stop path of the ended runs within the startup budget. If it does not settle, the
  // new run refuses to start, so no late statement of an ended run can change it. Resolves false
  // when `signal` aborts first.
  private async settlePreviousRun(signal?: AbortSignal): Promise<boolean> {
    const previous = this.previousRunSettled;
    if (previous === undefined) return true;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = await Promise.race([
      previous.then(() => "settled" as const),
      new Promise<"timeout" | "stopped">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), this.startupBudgetMs);
        if (signal?.aborted === true) resolve("stopped");
        onAbort = () => resolve("stopped");
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]).finally(() => {
      clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    });
    if (outcome === "stopped") return false;
    if (outcome === "timeout") {
      throw new Error(
        "Worker refused to start: the stop path of its previous run did not settle within the " +
          `startup budget of ${this.startupBudgetMs} ms (max(heartbeatMs, 5000)). A registration ` +
          "or deregistration statement of that run still waits, and it could change the new run.",
      );
    }
    if (this.previousRunSettled === previous) this.previousRunSettled = undefined;
    return true;
  }

  // Waits for `work` until `signal` aborts. After the abort the caller goes on without it, and a
  // later failure of `work` is ignored.
  // The queue keeps the answer, so only the first check of a worker sends a statement.
  private async checkSchema(): Promise<void> {
    const check = (this.queue as Partial<WorkerSchemaCheck>)[workerSchemaCheck];
    if (typeof check === "function") await check.call(this.queue);
  }

  private async untilAborted(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      void work.catch(() => undefined);
      return;
    }
    let onAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([work, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      void work.catch(() => undefined);
    }
  }

  // Waits for `work` until `deadline`, a monotonicNow() value. Past the deadline the stop path goes
  // on without it, and a later failure of `work` is ignored.
  private async untilDeadline(work: Promise<unknown>, deadline: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, deadline - monotonicNow()));
    });
    try {
      await Promise.race([work, timedOut]);
    } finally {
      clearTimeout(timer);
      void work.catch(() => undefined);
    }
  }

  private logPollingOnly(): void {
    this.logSink.warn(
      "workhorse.worker.polling_only",
      "Worker has no notification listener and dispatches by polling",
      {
        ...this.workerQueueAttributes,
        "workhorse.worker.id": this.#workerId,
        // An adapter can resolve its pool after the constructor, so the size is read now.
        "workhorse.worker.pool_max_size":
          (this.queue as { [workerListenerPoolMaxSize]?: () => number | undefined })[
            workerListenerPoolMaxSize
          ]?.() ?? "unknown",
      },
    );
  }

  private nextDispatchPollMs(): number {
    const listening = this.notificationSubscriptions.some(
      (subscription) => subscription.isListening?.() === true,
    );
    // A configured listener that is not live yet, or that reconnects, wakes nobody. So the worker
    // polls at the polling-only base until a LISTEN succeeds. When the subscription is lost, the
    // backoff restarts: the empty claims of the live period do not count.
    if (!listening && this.listenedAtLastWait) {
      this.consecutiveEmptyClaims = Math.min(this.consecutiveEmptyClaims, 1);
    }
    this.listenedAtLastWait = listening;
    const baseMs =
      this.explicitPollMs ?? (listening ? DEFAULT_NOTIFICATION_FALLBACK_POLL_MS : DEFAULT_POLL_MS);
    // With a live subscription, a notification wakes the worker, so the wait is the base without
    // backoff or cap. An explicit pollMs is then the caller's fallback interval, as in every SDK
    // (ADR 0112). Without one, the backoff doubles toward the 5,000 ms cap. Jitter follows the cap,
    // and the timer maximum bounds the result.
    const durationMs = listening
      ? Math.max(1, baseMs)
      : Math.min(
          MAX_EMPTY_POLL_MS,
          Math.max(1, baseMs) * 2 ** Math.min(Math.max(0, this.consecutiveEmptyClaims - 1), 30),
        );
    return Math.min(MAX_TIMER_DELAY_MS, jitterDuration(durationMs));
  }

  private async waitForWake(
    durationMs: number,
    signal?: AbortSignal,
    observedWakeVersion = this.wakeVersion,
  ): Promise<void> {
    const wakeSignal = this.wakeController.signal;
    if (this.wakeVersion !== observedWakeVersion) return;
    const wait = composeAbortSignals(signal ? [wakeSignal, signal] : [wakeSignal]);
    try {
      await sleep(durationMs, undefined, { signal: wait.signal }).catch(() => undefined);
    } finally {
      wait.dispose();
    }
  }

  // `ended` aborts when the caller stops waiting for another reason, so the timer does not stay.
  private async waitForDispatchWake(
    durationMs: number,
    signal: AbortSignal | undefined,
    observedWakeVersion: number | undefined,
    ended: AbortSignal,
  ): Promise<void> {
    const wakeSignal = this.dispatchWakeController.signal;
    if (this.dispatchWakeVersion !== (observedWakeVersion ?? this.dispatchWakeVersion)) return;
    const wait = composeAbortSignals(signal ? [wakeSignal, signal, ended] : [wakeSignal, ended]);
    try {
      await sleep(durationMs, undefined, { signal: wait.signal }).catch(() => undefined);
    } finally {
      wait.dispose();
    }
  }

  private wakeDispatch(): void {
    const waiting = this.dispatchWakeController;
    this.dispatchWakeController = new AbortController();
    this.dispatchWakeVersion += 1;
    waiting.abort();
  }

  private wakeLoops(): void {
    const waiting = this.wakeController;
    this.wakeController = new AbortController();
    this.wakeVersion += 1;
    waiting.abort();
    this.wakeDispatch();
  }

  private async withExclusiveExecution<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.executionTail;
    let release!: () => void;
    this.executionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
