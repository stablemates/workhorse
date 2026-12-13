import { readFile } from "node:fs/promises";
import path from "node:path";
import type { TaskAttemptOutcome, TaskState, Queryable } from "../typescript/core/src/types.js";

type JsonScalar = boolean | number | string | null;
export type JsonValue = JsonScalar | JsonValue[] | { [key: string]: JsonValue };

export interface SqlProtocolManifest {
  formatVersion: number;
  protocolVersion: number;
  schema: { installedVersion: number; minimumVersion: number; maximumVersion: number };
  supportedClientProtocol: { minimumVersion: number; maximumVersion: number };
  fixtureCoverage: Record<"requests" | "schedules" | "interpreter", string[]>;
  coverage: string[];
  runtimeCoverage: string[];
  functions: { name: string; arity: number; contract: string }[];
  views: { name: string; contract: string }[];
  statements: {
    name: string;
    arity: number;
    contract: string;
    catalogues: ("internal" | "protocol" | "admin")[];
  }[];
  typescriptContractSources: string[];
}

interface CompatibilityFixture {
  id: string;
  installedSchemaVersion: number | null;
  clientProtocolVersion: number;
  servedProtocolVersions: number[];
  compatible: boolean;
  refusalCode?: SqlProtocolRefusalCode;
  refusal?: string;
  note?: string;
}

export type SqlProtocolRefusalCode =
  | "schema-not-installed"
  | "schema-too-old"
  | "schema-too-new"
  | "client-protocol-too-old"
  | "client-protocol-too-new";

export class SqlProtocolCompatibilityError extends Error {
  constructor(readonly code: SqlProtocolRefusalCode) {
    super(`SQL protocol compatibility check refused mutation: ${code}`);
    this.name = "SqlProtocolCompatibilityError";
  }
}

interface SqlStep {
  id: string;
  covers?: string[];
  sql: string;
  parameters?: JsonValue[];
  expect?: { rows: JsonValue[] };
  error?: { code: string; message: string; detail?: JsonValue; hint?: JsonValue };
  capture?: Record<string, string>;
}

interface SqlScenario {
  id: string;
  steps: SqlStep[];
}

interface RuntimeFixtureBase {
  id: string;
  covers: string[];
  taskType: string;
}

type RuntimeAbortReason =
  | "CancellationRequestedError"
  | "DeadlineExceededError"
  | "ExecutionTimeoutError"
  | "LeaseLostError";

export type RuntimeWriteOperation =
  | "setProgress"
  | "checkpoint"
  | "sleep"
  | "sleepUntil"
  | "waitForSignal"
  | "waitForHuman"
  | "runChild"
  | "runChildren";

interface ExpectedRuntimeState {
  state: TaskState;
  attempt: number;
  errorName?: "DeadlineExceeded" | "ExecutionTimeout";
}

export interface BatchRuntimeFixture extends RuntimeFixtureBase {
  kind: "batch";
  concurrency: number;
  batchMaxSize: number;
  tasks: { key: string; priority: number; maxAttempts: number; outcome: string }[];
  expectedHandlerOrder: string[];
  expectedAfterFirstRun: Record<string, { state: string; attempt: number }>;
  expectedAfterSecondRun: Record<string, { state: string; attempt: number }>;
}

export interface SuspensionReplayRuntimeFixture extends RuntimeFixtureBase {
  kind: "suspension-replay";
  followingTaskType: string;
  checkpointName: string;
  waitName: string;
  waitMs: number;
  expectedHandlerOrder: string[];
  expectedAfterSuspension: Record<string, { state: string; attempt: number }>;
  expectedAfterSlotRelease: Record<string, { state: string; attempt: number }>;
  expectedAfterReplay: Record<string, { state: string; attempt: number }>;
  expectedHandlerRuns: number;
  expectedCheckpointOperations: number;
  expectedAttemptsAfterSuspension: number;
  expectedAttemptsAfterReplay: number;
}

export interface CooperativeCancellationRuntimeFixture extends RuntimeFixtureBase {
  kind: "cooperative-cancellation";
  leaseMs: number;
  heartbeatMs: number;
  cancelReason: string;
  expectedAbortReason: RuntimeAbortReason;
  expectedState: ExpectedRuntimeState;
  expectedAttemptOutcome: TaskAttemptOutcome;
}

interface ExpirationRuntimeFixtureBase extends RuntimeFixtureBase {
  kind: "expiration";
  mode: "deadline" | "execution-timeout";
  durationMs: number;
  localClockLeadMs: number;
  leaseMs: number;
  heartbeatMs: number;
  maxAttempts: number;
  /**
   * The runner times out the attempt in PostgreSQL, as maintenance does, after the database expiry
   * and before the late local timer. The worker's expiry request then answers `stale`.
   */
  databaseTimesOutFirst?: boolean;
  expectedAbortReasons: RuntimeAbortReason[];
  expectedCancelledAfterDatabaseExpiry: boolean;
  expectedAfterRuns: ExpectedRuntimeState[];
  expectedAttemptOutcomes: TaskAttemptOutcome[];
}

/**
 * The first expiry request of the attempt fails. A failed request does not confirm the expiry, so
 * the handler keeps running, and the worker asks again. The runner holds that request until it has
 * checked that the handler is not cancelled. `expectedMinimumExpiryRequests` counts the failed
 * request and the held one. After the expiry settles, the same worker claims and completes a task
 * of `followingTaskType`.
 */
export interface FailedExpiryRequestRuntimeFixture extends ExpirationRuntimeFixtureBase {
  injection: RuntimeExpiryInjection;
  expectedMinimumExpiryRequests: number;
  followingTaskType: string;
  expectedFollowingState: ExpectedRuntimeState;
}

export type ExpirationRuntimeFixture =
  | ExpirationRuntimeFixtureBase
  | FailedExpiryRequestRuntimeFixture;

export interface LeaseLossRuntimeFixture extends RuntimeFixtureBase {
  kind: "lease-loss";
  leaseMs: number;
  heartbeatMs: number;
  maxAttempts: number;
  expectedAbortMessage: string;
  expectedRejectedWrites: RuntimeWriteOperation[];
  portableRejectedWrites: RuntimeWriteOperation[];
  expectedRejectedWriteError: string;
  expectedState: ExpectedRuntimeState;
  expectedAttemptOutcome: TaskAttemptOutcome;
  /** "processed": the run pass returns normally after the lease loss, so the worker keeps running. */
  expectedRunOutcome: "processed";
}

/**
 * The handler changes its task in PostgreSQL and returns a value at once, so PostgreSQL refuses the
 * completion write. The worker's own timers wait for the claimed boundaries, and the heartbeat does
 * not run in between. The worker settles a due deadline or attempt timeout under the attempt's
 * fence before the run returns. The worker acknowledges a cancellation request. After a moved
 * fence, the worker leaves the task to lease recovery. No cause stores the refused result.
 */
export interface RefusedCompletionRuntimeFixture extends RuntimeFixtureBase {
  kind: "refused-completion";
  leaseMs: number;
  heartbeatMs: number;
  cases: Array<{
    /**
     * `deadline` and `attempt-timeout` move that boundary one second into the past. `cancellation`
     * requests a cancellation. `moved-fence` adds one to the fence token and moves the deadline one
     * second into the past.
     */
    cause: "deadline" | "attempt-timeout" | "cancellation" | "moved-fence";
    expectedState: ExpectedRuntimeState;
    expectedAttemptOutcomes: TaskAttemptOutcome[];
  }>;
}

export interface HeartbeatCadenceRuntimeFixture extends RuntimeFixtureBase {
  kind: "heartbeat-cadence";
  leaseMs: number;
  heartbeatMs: number;
  expectedCallsWhileBlocked: number;
  expectedMinimumCallsBeforeSettlement: number;
  expectedMaximumOverlap: number;
}

export interface PollCadenceRuntimeFixture extends RuntimeFixtureBase {
  kind: "poll-cadence";
  pollMs: number;
  emptyPollsBeforeEnqueue: number;
  enqueueStallMs: number;
  expectedMinimumDelayMs: number;
  expectedMaximumDelayMs: number;
}

/**
 * A worker that is configured for notifications, with its default poll interval, but whose
 * subscription is not live yet. The runner holds the listener's `LISTEN` until it releases it.
 * While the subscription is not live, the worker polls at the polling-only base. After the
 * `LISTEN` succeeds, the worker waits the notification base after an empty claim. Then the runner
 * ends the listener's session and holds its next `LISTEN`, so the subscription is lost.
 */
export interface SubscriptionRecoveryRuntimeFixture extends RuntimeFixtureBase {
  kind: "subscription-recovery";
  /**
   * The most time from the return of an empty claim to the start of the claim that finds the
   * first task. The runner enqueues that task after the first empty claim.
   */
  expectedMaximumClaimDelayMs: number;
  /** How long the runner records claims after the claim that finds the second task. */
  observeAfterRecoveryMs: number;
  /**
   * The most empty claims after the claim that finds the second task. One empty claim can refill
   * the slot, and one can follow a late notification. A worker at the polling-only base makes more.
   */
  expectedMaximumEmptyClaimsAfterRecovery: number;
  /**
   * The most time from the enqueue of the third task, after the runner ended the live listener
   * session, to the start of the claim that finds it.
   */
  expectedMaximumClaimDelayAfterLossMs: number;
}

export interface GracefulDrainRuntimeFixture extends RuntimeFixtureBase {
  kind: "graceful-drain";
  concurrency: number;
  taskCount: number;
  settleCheckMs: number;
  expectedActiveAtStop: number;
  expectedSucceeded: number;
  expectedReady: number;
}

/**
 * A busy worker refills its slots in overlapping batched claims (ADR 0076). The claim limits pin
 * the refill rule: the first claim fills every slot, one free slot claims at once while no claim is
 * in flight, and a second claim overlaps the first once the refill batch of free slots is reached.
 */
export interface SlotRefillRuntimeFixture extends RuntimeFixtureBase {
  kind: "slot-refill";
  concurrency: number;
  taskCount: number;
  settleCheckMs: number;
  expectedClaimLimits: number[];
  expectedOverlappingClaims: number;
  expectedMaximumClaimsPerTask: number;
}

/**
 * A worker consumes a hot and a cold fast-tier queue (ADR 0076, rule 17). The hot queue keeps a
 * backlog, so each hot completion could refill its slot from the hot queue. The cold queue's task
 * must still run before the hot backlog ends.
 */
export interface QueueFairnessRuntimeFixture extends RuntimeFixtureBase {
  kind: "queue-fairness";
  concurrency: number;
  hotTaskCount: number;
  /** How long each hot handler runs, so the hot backlog outlasts several fairness intervals. */
  hotHandlerMs: number;
  /**
   * The runner enqueues the cold task only after this many hot tasks started. Then fused refills
   * already hold the slots, whichever queue the first plain claim of the SDK asks.
   */
  coldEnqueueAfterHotStarts: number;
  /** The most hot tasks that may start before the cold task starts. */
  expectedMaximumHotTasksBeforeCold: number;
}

/**
 * A worker with a refill batch above 1 consumes a hot and an empty cold fast-tier queue (ADR 0076,
 * rule 17 and the SM-1833 amendment). The injection records and delays each plain fast-tier claim,
 * which is a `complete_many_and_claim_v2` call with no task to complete. It also records each call
 * that completes tasks with a claim limit of 0. A completion during the delay must still refill its
 * own slot. Then each fairness skip costs a bounded number of plain claims and limit-0 completions,
 * and the worker goes back to fused refills.
 */
export interface QueueFairnessCostRuntimeFixture extends RuntimeFixtureBase {
  kind: "queue-fairness-cost";
  concurrency: number;
  /** An explicit poll interval below the default. The fairness interval stays at the default. */
  pollMs: number;
  hotTaskCount: number;
  hotHandlerMs: number;
  /**
   * The runner waits until `concurrency` hot tasks started, so a slow worker start does not count.
   * It then reads the counts, lets the worker run for this time, and reads them again. It checks
   * the change between the two reads and requires more hot starts. The hot backlog must outlast
   * the run. A completion after the stop claims nothing, so the runner reads before the stop.
   */
  measureMs: number;
  injection: RuntimeBodyInjection;
  /**
   * Returns one row with `plain_claims` and `zero_limit_completions`, the tasks that calls with a
   * claim limit of 0 completed.
   */
  countsQuery: string;
  expectedMaximumPlainClaims: number;
  expectedMaximumZeroLimitCompletions: number;
}

export interface TracePropagationRuntimeFixture extends RuntimeFixtureBase {
  kind: "trace-propagation";
}

/**
 * Two claims of one budget on different queues. The late queue's claim samples its ready rows
 * before a budgeted task commits there, and admits while the holder queue's claim is still open.
 */
export interface BudgetAdmissionRaceRuntimeFixture extends RuntimeFixtureBase {
  kind: "budget-admission-race";
  maxActive: number;
  queueRate: { limit: number; intervalMs: number; burst: number };
  leaseMs: number;
  expectedHolderClaims: number;
  expectedLateClaims: number;
  expectedActive: number;
}

/** A worker that handles no registered type for a claimed task hands it back, attempt intact. */
export interface MissingHandlerRuntimeFixture extends RuntimeFixtureBase {
  kind: "missing-handler";
  registeredTaskType: string;
  /**
   * Replaces claim_many_v2 with a claim that ignores the task-type filter. A worker of this release
   * names its handled types in each claim and does not claim a task without a handler, so only such
   * a claim reaches the release (SM-2085). The runner applies it for the whole fixture.
   */
  unfilteredClaim: RuntimeBodyInjection;
  leaseMs: number;
  /**
   * The poll interval of the continuous loop. It is longer than the fixture, so a single pass that
   * waited for it after a release could not claim the task again.
   */
  pollMs: number;
  expectedAfterRelease: ExpectedRuntimeState;
  expectedAttempts: number;
  /**
   * "unprocessed": a single pass that released each task that it claimed reports no progress. The
   * false result tells a caller that loops on the single-pass call to wait.
   */
  expectedReleasedPassOutcome: "unprocessed";
  /** One single pass claims the one ready task once, so one release follows it. */
  expectedReleaseEvents: number;
  /**
   * The worker keeps no state between single-pass calls, so the next call claims the released task
   * again at once and releases it again.
   */
  expectedReleaseEventsAfterNextPass: number;
  expectedAfterHandled: ExpectedRuntimeState;
}

/**
 * A listening worker that cannot run its one ready task claims it at most twice in each poll
 * interval. The first claim releases the task, and the release run claims again at once. The second
 * claim returns the same task, so the worker releases it again and starts the release wait. The
 * notification that each release sends does not end that wait (ADR 0126).
 */
export interface ReleaseWaitRuntimeFixture extends RuntimeFixtureBase {
  kind: "release-wait";
  registeredTaskType: string;
  /**
   * Replaces claim_many_v2 with a claim that ignores the task-type filter. A worker of this release
   * names its handled types in each claim and does not claim a task without a handler, so only such
   * a claim reaches the release (SM-2085). The runner applies it for the whole fixture.
   */
  unfilteredClaim: RuntimeBodyInjection;
  /**
   * One slot. With more slots, the claim after a release can run before the release commits. It
   * then finds no task and starts the release wait, so a run has one release or two.
   */
  concurrency: number;
  leaseMs: number;
  pollMs: number;
  /** How long the continuous loop runs before the runner counts the releases. */
  runMs: number;
  /**
   * The release waits in the run. A gap of at least `expectedMinimumReleaseGapMs` between two
   * releases is a wait, and the releases between two waits are one release run.
   */
  expectedMinimumWaits: number;
  expectedMaximumWaits: number;
  /** The releases of each release run. The window can cut the last run short. */
  expectedReleasesPerWait: number;
  /**
   * The least time between two release runs. It is below the shortest wait, the poll interval less
   * its jitter, because each release statement stamps its event after the wait starts.
   */
  expectedMinimumReleaseGapMs: number;
}

/**
 * A listening worker with one slot reaches a task that it can run behind tasks that it cannot run.
 * Each release puts its task behind the other ready tasks, so the worker claims again at once,
 * until the release run reaches its claim limit. Then the worker waits, and the next run reaches
 * the rest (ADR 0126).
 */
export interface ReleaseRunRuntimeFixture extends RuntimeFixtureBase {
  kind: "release-run";
  registeredTaskType: string;
  /**
   * Replaces claim_many_v2 with a claim that ignores the task-type filter. A worker of this release
   * names its handled types in each claim and does not claim a task without a handler, so only such
   * a claim reaches the release (SM-2085). The runner applies it for the whole fixture.
   */
  unfilteredClaim: RuntimeBodyInjection;
  /** The tasks of `taskType` that the runner enqueues before the one task of `registeredTaskType`. */
  unhandledTasks: number;
  /** One slot, so each claim of the run starts after the release before it commits. */
  concurrency: number;
  leaseMs: number;
  pollMs: number;
  /** The release run limit: the released-only claims in a row before the release wait. */
  expectedReleasesBeforeWait: number;
  /** The most time between two releases of one release run. */
  expectedMaximumRunGapMs: number;
  /** The least time between the last release of the run and the next release, the release wait. */
  expectedMinimumReleaseGapMs: number;
  /** Each task that the worker cannot run, after the handled task succeeds. */
  expectedAfterRelease: ExpectedRuntimeState;
  expectedAfterHandled: ExpectedRuntimeState;
}

/**
 * A listening worker with one slot claims the tasks that it can run behind higher-priority tasks
 * that it cannot run (SM-2085). Each claim names the types that the worker has handlers for, so the
 * worker never claims, releases, or holds a task of `taskType`. For each tier in `tiers`, the runner
 * uses the queue `runtime-<id>-<tier>`, moves a `fast` queue to the fast tier, enqueues
 * `unhandledTasks` tasks of `taskType` at `unhandledPriority`, and then `handledTasks` tasks of
 * `registeredTaskType` at `handledPriority`. It runs the continuous loop until `succeededQuery`
 * counts every handled task, within `expectedHandledWithinMs`, and then for `observeAfterHandledMs`
 * more. Both queries take the queue name as `$1` and a task type as `$2`.
 */
export interface TypeFilteredClaimRuntimeFixture extends RuntimeFixtureBase {
  kind: "type-filtered-claim";
  registeredTaskType: string;
  tiers: Array<"full" | "fast">;
  unhandledTasks: number;
  unhandledPriority: number;
  handledTasks: number;
  handledPriority: number;
  concurrency: number;
  leaseMs: number;
  pollMs: number;
  expectedHandledWithinMs: number;
  /** How long the loop keeps running after the handled tasks succeed, longer than `pollMs`. */
  observeAfterHandledMs: number;
  /** Returns one row with `succeeded`, the tasks of type `$2` that succeeded. */
  succeededQuery: string;
  /**
   * Returns one row with `claims`, the claims and releases of the tasks of type `$2`, and `ready`,
   * those tasks that are ready at their first attempt.
   */
  unhandledQuery: string;
  expectedUnhandledClaims: number;
  expectedUnhandledReady: number;
}

/**
 * Every JSON value a payload may carry reaches the handler and returns as the result unchanged.
 *
 * Each result case then enqueues the payload `{}` under its own task type on the same queue, and
 * one pass runs it. Its handler returns JSON null (`"null"`) or the "no value" of the language
 * (`"no-value"`): `undefined`, `None`, `nil`, `null`, or `()`. The stored result has the JSON type
 * `expectedResultJsonType`, and the task settles as `expectedState` with one
 * `expectedAttemptOutcome`.
 */
export interface JsonRoundTripRuntimeFixture extends RuntimeFixtureBase {
  kind: "json-round-trip";
  payload: JsonValue;
  resultCases: Array<{
    taskType: string;
    handlerReturns: "null" | "no-value";
    expectedResultJsonType: "null";
  }>;
  expectedState: ExpectedRuntimeState;
  expectedAttemptOutcome: TaskAttemptOutcome;
}

/**
 * A checkpoint operation that returns the "no value" of the language stores JSON null, so a retry
 * reads the checkpoint and does not run the operation again.
 *
 * The runner enqueues the payload `{}` with `maxAttempts` and the retry policy
 * `{ "type": "fixed", "delayMs": 0 }`. Each handler run calls the checkpoint `checkpointName` with
 * an operation that counts its runs and returns no value. The handler fails its first run after the
 * checkpoint, and it returns `{}` on a later run. Each value that the checkpoint call returns is
 * null. A runner passes at most `maxAttempts` times until the task settles, because one pass may
 * run the immediate retry too.
 */
export interface CheckpointNoValueRuntimeFixture extends RuntimeFixtureBase {
  kind: "checkpoint-no-value";
  checkpointName: string;
  maxAttempts: number;
  expectedCheckpointOperations: number;
  expectedHandlerRuns: number;
  expectedCheckpointValueJsonType: "null";
  expectedSettled: ExpectedRuntimeState;
  expectedAttemptOutcomes: TaskAttemptOutcome[];
}

/**
 * A handler result over the task's size limit fails each attempt through the retry policy, without
 * waiting for lease recovery. The handler returns an array of zeros, whose jsonb text is longer
 * than its compact JSON: the oversized array fits as compact JSON, and the fitting array sits
 * exactly at the default limit. A runner passes at most `maxAttempts` times until the task settles,
 * because one pass may run the immediate retry too.
 */
export interface OversizedResultRuntimeFixture extends RuntimeFixtureBase {
  kind: "oversized-result";
  tier: "full" | "fast";
  maxAttempts: number;
  oversizedZeros: number;
  fittingZeros: number;
  expectedSettled: ExpectedRuntimeState;
  expectedErrorNames: Record<string, string>;
  expectedFitting: ExpectedRuntimeState;
}

/**
 * A checkpoint value above the checkpoint limit fails the task without a retry (SM-1982). The
 * runner enqueues the payload `oversizedZeros` with `maxAttempts` and the retry policy
 * `{ "type": "fixed", "delayMs": 0 }`. Each handler run calls the checkpoint `checkpointName` with
 * an operation that counts its runs and returns an array of `oversizedZeros` zeros. The compact
 * JSON of the array fits in 1 MiB, but its jsonb text does not, so only PostgreSQL can refuse it.
 * The operation ran before the refusal, so a retry would run it again. The runner passes at most
 * `maxAttempts` times until the task settles, and checks that the task stores no checkpoint.
 */
export interface OversizedCheckpointRuntimeFixture extends RuntimeFixtureBase {
  kind: "oversized-checkpoint";
  checkpointName: string;
  maxAttempts: number;
  oversizedZeros: number;
  expectedCheckpointOperations: number;
  expectedHandlerRuns: number;
  expectedStoredCheckpoints: number;
  expectedSettled: ExpectedRuntimeState;
  expectedAttemptOutcomes: TaskAttemptOutcome[];
  expectedErrorNames: Record<string, string>;
}

/**
 * A handler result that fails its result contract fails each attempt through the retry policy. The
 * runner syncs `contract` through `sync_contract_definitions_v1`, enqueues `rejectedResult` as the
 * payload, and registers a handler that returns its payload. The settled task records the contract
 * failure name of each SDK. A task whose payload is `acceptedResult` then succeeds.
 */
export interface ResultContractFailureRuntimeFixture extends RuntimeFixtureBase {
  kind: "result-contract-failure";
  maxAttempts: number;
  contract: {
    taskType: string;
    currentVersion: string;
    versions: Record<string, { payloadSchema: JsonValue; resultSchema: JsonValue }>;
  };
  rejectedResult: JsonValue;
  acceptedResult: JsonValue;
  expectedSettled: ExpectedRuntimeState;
  expectedErrorNames: Record<string, string>;
  expectedAccepted: ExpectedRuntimeState;
}

/**
 * A worker that stops while a handler runs cancels it once `shutdownGraceMs` elapses, and the
 * handler then settles in the unwind window as `handlerResult` says (ADR 0116, ADR 0117):
 *
 * - `error` raises the shutdown cancellation, and the worker releases the task.
 * - `value` returns a value, and the worker completes the task.
 * - `application-error` raises an ordinary error of the application, and the worker releases the
 *   task.
 * - `oversized-value` returns an array of `resultZeros` zeros, above the default result limit,
 *   and the worker releases the task.
 * - `panic` panics, and the worker fails the attempt. Only Go and Rust run it.
 *
 * `shutdownBehavior` names each SDK whose runner runs the fixture. A release keeps
 * `current_attempt`, and one attempt makes a charged attempt fail the task for good.
 * `expectedCancelled.errorNames` gives the error name of the attempt record for each SDK.
 */
export interface ShutdownCancellationRuntimeFixture extends RuntimeFixtureBase {
  kind: "shutdown-cancellation";
  handlerResult: "error" | "value" | "application-error" | "oversized-value" | "panic";
  resultZeros?: number;
  maxAttempts: number;
  shutdownGraceMs: number;
  shutdownBehavior: Partial<Record<string, "cancel">>;
  expectedCancelled: ExpectedRuntimeState & {
    events: string[];
    errorNames?: Partial<Record<string, string>>;
  };
}

/**
 * Replaces one installed function with a body that raises, so a runner can fail a call the SDK
 * makes without reaching into that SDK. The runner restores `function` from its own definition
 * afterwards. A `counterSequence` counts the raised calls, because a sequence survives the
 * rollback the exception causes.
 */
export interface RuntimeFunctionInjection {
  function: string;
  header: string;
  errorCode: string;
  message: string;
  counterSequence?: string;
}

/**
 * A heartbeat round that fails proves nothing about ownership, so the attempt keeps running and a
 * later round renews the lease.
 */
export interface HeartbeatFailureRuntimeFixture extends RuntimeFixtureBase {
  kind: "heartbeat-failure";
  leaseMs: number;
  heartbeatMs: number;
  injection: RuntimeFunctionInjection;
  expectedMinimumFailedRounds: number;
  renewalTimeoutMs: number;
  expectedCancellations: number;
  expectedState: ExpectedRuntimeState;
  expectedAttemptOutcome: TaskAttemptOutcome;
}

/**
 * Replaces one installed function with `body` while the fixture runs. `setup` runs before the
 * replacement and `teardown` after the runner restores `function` from its own definition. A
 * `setup` statement can copy the installed function under another name, so that `body` can call
 * the real behavior.
 */
export interface RuntimeBodyInjection {
  function: string;
  header: string;
  setup: string[];
  body: string;
  teardown: string[];
}

/** `roundsQuery` returns one row for each injected busy round, as `round_at_ms` and `lease_count`. */
export interface RuntimeBusyInjection extends RuntimeBodyInjection {
  roundsQuery: string;
}

/**
 * The injected expiry function fails its first call and holds each later call until a runner
 * sends `release`. `callsQuery` returns one row with `calls`: how many expiry requests reached
 * PostgreSQL. While a call is held, PostgreSQL has not confirmed the expiry.
 */
interface RuntimeExpiryInjection extends RuntimeBodyInjection {
  callsQuery: string;
  release: string;
}

/**
 * The injected `schedule_wait_v1` keeps the request of the worker in flight until a runner sends
 * `release`, and then answers `scheduled` with the stored wait. `requestedQuery` returns one row
 * with `requested`, the text `true` once the request is in flight. `commit` parks the task through
 * the copy of the real function in a transaction of its own and returns its `status`. After that
 * commit, each heartbeat of the worker answers `stale`.
 */
interface RuntimeSuspensionRaceInjection extends RuntimeBodyInjection {
  requestedQuery: string;
  commit: string;
  release: string;
}

/**
 * PostgreSQL commits a timer wait, and a heartbeat answers `stale` before the worker reads the
 * `scheduled` answer. The handler must still stop at the wait: the runner counts the runs of the
 * code after it.
 */
export interface SuspensionRaceRuntimeFixture extends RuntimeFixtureBase {
  kind: "suspension-race";
  waitName: string;
  waitMs: number;
  leaseMs: number;
  heartbeatMs: number;
  /** How long the runner waits for the handler cancellation that the stale heartbeat causes. */
  cancellationTimeoutMs: number;
  injection: RuntimeSuspensionRaceInjection;
  expectedRunsAfterWait: number;
  expectedState: ExpectedRuntimeState;
  expectedAttempts: number;
}

/**
 * A busy heartbeat answer renews nothing and gives no ownership verdict. The attempt keeps
 * running, the worker retries only the busy leases sooner than the next regular round, and a later
 * round renews the lease.
 */
export interface HeartbeatBusyRuntimeFixture extends RuntimeFixtureBase {
  kind: "heartbeat-busy";
  leaseMs: number;
  heartbeatMs: number;
  injection: RuntimeBusyInjection;
  expectedBusyRounds: number;
  maximumRetryGapMs: number;
  renewalTimeoutMs: number;
  expectedCancellations: number;
  expectedState: ExpectedRuntimeState;
  expectedAttemptOutcome: TaskAttemptOutcome;
}

/** tick_v1 reports a failing phase as data, so one failing phase stops no worker in the fleet. */
export interface MaintenancePhaseErrorRuntimeFixture extends RuntimeFixtureBase {
  kind: "maintenance-phase-error";
  injection: RuntimeFunctionInjection;
  expectedPhase: string;
  expectedState: ExpectedRuntimeState;
}

/** One durable call of a `durable-script` handler. */
export type DurableScriptOperation =
  | {
      op: "checkpoint";
      key: string;
      name: string;
      value: JsonValue;
      input?: JsonValue;
      permit?: { budget: string; cost?: number };
    }
  | { op: "sleep"; name: string; durationMs: number }
  | { op: "sleepUntil"; name: string; wakeAtField: string }
  | { op: "waitForSignal"; key: string; name: string }
  | { op: "receiveSignal"; key: string; name: string }
  | { op: "waitForHuman"; key: string; name: string; context: JsonValue }
  | {
      op: "runChild";
      joinName?: string;
      handlerVersion?: string;
      budget?: string;
      budgetCost?: number;
      cancelWithParent?: boolean;
      key: string;
      name: string;
      payload: JsonValue;
      deadlineField?: string;
      runAtField?: string;
    }
  | {
      op: "runChildren";
      joinName?: string;
      allSuccess?: boolean;
      key: string;
      /** A child with `secondQueue` goes to `secondChildQueue`, and each other child to `childQueue`. */
      children: {
        name: string;
        payload: JsonValue;
        secondQueue?: boolean;
        handlerVersion?: string;
        budget?: string;
        budgetCost?: number;
        cancelWithParent?: boolean;
      }[];
    }
  | { op: "catchSuspension"; key: string; step: DurableScriptOperation }
  | { op: "overlappingCheckpoints"; key: string; name: string; overlapWindowMs: number };

/** One step of the runner of a `durable-script` fixture. */
export type DurableScriptStep =
  | { action: "run"; worker?: "task" | "child" | "secondChild" }
  | { action: "sql"; sql: string }
  | { action: "handOff" }
  | {
      action: "expect";
      observed: JsonValue;
      handlerRuns?: number;
      checkpointOperations?: number;
      caughtSuspensions?: number;
      completedScripts?: number;
      returnedSuspendingCalls?: number;
      /**
       * The error name that each SDK records. Before the comparison, a runner replaces
       * `observed.errorName` with the name of its SDK.
       */
      errorNames?: Record<string, string>;
    };

/**
 * A handler runs `script` through its handler context, and the runner drives the task through
 * `steps` to a terminal state. protocol/README.md describes the operations and the steps.
 *
 * Before `handOff`, SDK A runs the steps. After it, SDK B runs them on the same database. A runner
 * that runs both phases resets its counters at `handOff`.
 */
export interface DurableScriptRuntimeFixture extends RuntimeFixtureBase {
  kind: "durable-script";
  handlerVersion?: string;
  childHandlerVersion?: string;
  childTaskType?: string;
  /** The queue of each child request. A second worker claims it, so a parent run ends. */
  childQueue?: string;
  /**
   * The queue of each child with `secondQueue`. A third worker claims it, so one child of a set can
   * end while the other child waits.
   */
  secondChildQueue?: string;
  /** A query that returns the JSON object text of the task payload, in the column `payload`. */
  payloadSql?: string;
  script: DurableScriptOperation[];
  /** A query of the task `$1` that returns JSON text in the column `observed`. */
  observe: string;
  steps: DurableScriptStep[];
}

export interface ReplayConflictRuntimeFixture extends RuntimeFixtureBase {
  kind: "replay-conflict";
  maxAttempts: number;
  cases: Array<{
    errorKind: string;
    redactErrorDetails: boolean;
    expectedState: string;
    expectedAttempt: number;
    expectedErrorNames: Record<string, string>;
  }>;
}

export type RuntimeFixture =
  | ReplayConflictRuntimeFixture
  | BatchRuntimeFixture
  | SuspensionReplayRuntimeFixture
  | SuspensionRaceRuntimeFixture
  | CooperativeCancellationRuntimeFixture
  | ExpirationRuntimeFixture
  | LeaseLossRuntimeFixture
  | RefusedCompletionRuntimeFixture
  | HeartbeatCadenceRuntimeFixture
  | PollCadenceRuntimeFixture
  | SubscriptionRecoveryRuntimeFixture
  | GracefulDrainRuntimeFixture
  | SlotRefillRuntimeFixture
  | QueueFairnessRuntimeFixture
  | QueueFairnessCostRuntimeFixture
  | TracePropagationRuntimeFixture
  | BudgetAdmissionRaceRuntimeFixture
  | MissingHandlerRuntimeFixture
  | ReleaseWaitRuntimeFixture
  | ReleaseRunRuntimeFixture
  | TypeFilteredClaimRuntimeFixture
  | JsonRoundTripRuntimeFixture
  | CheckpointNoValueRuntimeFixture
  | DurableScriptRuntimeFixture
  | OversizedResultRuntimeFixture
  | OversizedCheckpointRuntimeFixture
  | ResultContractFailureRuntimeFixture
  | ShutdownCancellationRuntimeFixture
  | HeartbeatFailureRuntimeFixture
  | HeartbeatBusyRuntimeFixture
  | MaintenancePhaseErrorRuntimeFixture;

export interface RequestFixture {
  id: string;
  application: { type: string; payload: JsonValue; options: Record<string, JsonValue> };
  postgres: Record<string, JsonValue>;
}

export interface ScheduleFixture {
  id: string;
  namespace: string;
  defaultQueue: string;
  prune: boolean;
  /** Task contracts PostgreSQL holds for the fixture's types, in the `QueueOptions` shape. */
  contracts?: Record<string, { currentVersion: string; versions: Record<string, JsonValue> }>;
  application: {
    name: string;
    schedule: string;
    timezone: string;
    enabled: boolean;
    task: {
      type: string;
      payload: JsonValue;
      queue?: string;
      priority: number;
      concurrencyKey?: string;
      maxAttempts: number;
      retryPolicy: JsonValue;
    };
  }[];
  postgres: JsonValue[];
}

export interface InterpreterFixture {
  id: string;
  steps: {
    id: string;
    expect: JsonValue;
    actual: JsonValue;
    rejects?: boolean;
    capture?: Record<string, string>;
  }[];
  errors: {
    id: string;
    expect: { code: string; message: string; detail?: JsonValue; hint?: JsonValue };
    actual: { code: string; message: string; detail?: JsonValue; hint?: JsonValue };
  }[];
}

export interface SqlProtocolFixtures {
  manifest: SqlProtocolManifest;
  compatibility: CompatibilityFixture[];
  scenarios: SqlScenario[];
  runtime: RuntimeFixture[];
  requests: RequestFixture[];
  schedules: ScheduleFixture[];
  interpreter: InterpreterFixture[];
}

export async function loadSqlProtocolFixtures(repository: string): Promise<SqlProtocolFixtures> {
  const directory = path.join(repository, "protocol", "v1");
  const [manifest, compatibility, scenarios, runtime, requests, schedules, interpreter] =
    await Promise.all([
      readJson<SqlProtocolManifest>(path.join(directory, "manifest.json")),
      readJson<CompatibilityFixture[]>(path.join(directory, "compatibility.json")),
      readJson<SqlScenario[]>(path.join(directory, "scenarios.json")),
      readJson<RuntimeFixture[]>(path.join(directory, "runtime.json")),
      readJson<RequestFixture[]>(path.join(directory, "requests.json")),
      readJson<ScheduleFixture[]>(path.join(directory, "schedules.json")),
      readJson<InterpreterFixture[]>(path.join(directory, "interpreter.json")),
    ]);
  return { manifest, compatibility, scenarios, runtime, requests, schedules, interpreter };
}

export function verifyFixtureExecution(
  manifest: SqlProtocolManifest,
  kind: keyof SqlProtocolManifest["fixtureCoverage"],
  defined: readonly string[],
  executed: ReadonlySet<string>,
): void {
  const expected = new Set(manifest.fixtureCoverage[kind]);
  const definedSet = new Set(defined);
  if (!sameSet(definedSet, expected)) {
    throw new Error(
      `${kind} fixture manifest differs: defined ${[...definedSet]}, expected ${[...expected]}`,
    );
  }
  const missing = [...expected].filter((id) => !executed.has(id));
  if (missing.length > 0)
    throw new Error(`${kind} fixtures were not executed: ${missing.join(", ")}`);
}

export async function verifySqlProtocolFixtures(
  database: Queryable,
  repository: string,
): Promise<{
  manifest: SqlProtocolManifest;
  coverage: Set<string>;
  scenarios: number;
  steps: number;
}> {
  const fixtures = await loadSqlProtocolFixtures(repository);
  verifyCompatibility(fixtures);
  await assertSqlProtocolCompatible(database, fixtures.manifest, fixtures.manifest.protocolVersion);
  const coverage = new Set<string>();
  let stepCount = 0;

  for (const scenario of fixtures.scenarios) {
    const references = new Map<string, JsonValue>();
    for (const step of scenario.steps) {
      stepCount += 1;
      for (const capability of step.covers ?? []) coverage.add(capability);
      const parameters = (step.parameters ?? []).map((value) => {
        const resolved = resolveReferences(value, references);
        return Array.isArray(resolved) ? JSON.stringify(resolved) : resolved;
      });
      try {
        const result = await database.query(step.sql, parameters);
        if (step.error) throw new Error(`${scenario.id}/${step.id} expected an error`);
        const rows = normalizeFixtureValue(result.rows);
        assertFixtureValue(
          step.expect?.rows ?? [],
          rows,
          `${scenario.id}/${step.id}.rows`,
          references,
        );
        for (const [name, pointer] of Object.entries(step.capture ?? {})) {
          references.set(name, readPointer(rows, pointer, `${scenario.id}/${step.id}`));
        }
      } catch (error) {
        if (!step.error) throw annotate(error, scenario.id, step.id);
        assertDatabaseError(error, step.error, scenario.id, step.id, references);
      }
    }
  }

  const missing = fixtures.manifest.coverage.filter(
    (capability) =>
      !fixtures.manifest.runtimeCoverage.includes(capability) && !coverage.has(capability),
  );
  if (missing.length > 0)
    throw new Error(`SQL protocol fixtures lack coverage: ${missing.join(", ")}`);
  return {
    manifest: fixtures.manifest,
    coverage,
    scenarios: fixtures.scenarios.length,
    steps: stepCount,
  };
}

function verifyCompatibility(fixtures: SqlProtocolFixtures): void {
  const { manifest } = fixtures;
  for (const fixture of fixtures.compatibility) {
    const refusalCode = compatibilityRefusal(
      manifest,
      fixture.installedSchemaVersion,
      fixture.clientProtocolVersion,
      fixture.servedProtocolVersions,
    );
    const compatible = refusalCode === null;
    if (compatible !== fixture.compatible) {
      throw new Error(
        `Compatibility fixture ${fixture.id} expected compatible=${fixture.compatible}`,
      );
    }
    if (!compatible && (!fixture.refusal || fixture.refusalCode !== refusalCode)) {
      throw new Error(`Compatibility fixture ${fixture.id} must define safe refusal behavior`);
    }
  }
}

export async function assertSqlProtocolCompatible(
  database: Queryable,
  manifest: SqlProtocolManifest,
  clientProtocolVersion: number,
): Promise<void> {
  let installedSchemaVersion: number | null = null;
  let servedProtocolVersions: number[] = [];
  try {
    const result = await database.query<{ kind: string; version: number }>(
      `SELECT 'protocol' AS kind, version FROM workhorse.protocol_version
        UNION ALL
       SELECT 'schema' AS kind, version FROM workhorse.schema_version
        ORDER BY kind, version`,
    );
    const schema = result.rows.filter((row) => row.kind === "schema");
    if (schema.length === 1) installedSchemaVersion = schema[0]?.version ?? null;
    servedProtocolVersions = result.rows
      .filter((row) => row.kind === "protocol")
      .map((row) => row.version);
  } catch {
    throw new SqlProtocolCompatibilityError("schema-not-installed");
  }
  const refusal = compatibilityRefusal(
    manifest,
    installedSchemaVersion,
    clientProtocolVersion,
    servedProtocolVersions,
  );
  if (refusal !== null) throw new SqlProtocolCompatibilityError(refusal);
}

/**
 * The client declares a floor and no ceiling: inside a major line a migration only adds, so a
 * newer schema still carries every function the client calls. The ceiling comes from the schema's
 * own declaration of the protocols it serves, which a major release narrows.
 */
function compatibilityRefusal(
  manifest: SqlProtocolManifest,
  installedSchemaVersion: number | null,
  clientProtocolVersion: number,
  servedProtocolVersions: readonly number[],
): SqlProtocolRefusalCode | null {
  if (installedSchemaVersion === null) return "schema-not-installed";
  if (installedSchemaVersion < manifest.schema.minimumVersion) return "schema-too-old";
  if (clientProtocolVersion < manifest.supportedClientProtocol.minimumVersion) {
    return "client-protocol-too-old";
  }
  if (clientProtocolVersion > manifest.supportedClientProtocol.maximumVersion) {
    return "client-protocol-too-new";
  }
  if (
    servedProtocolVersions.length > 0 &&
    !servedProtocolVersions.includes(clientProtocolVersion)
  ) {
    return clientProtocolVersion < Math.min(...servedProtocolVersions)
      ? "schema-too-new"
      : "schema-too-old";
  }
  return null;
}

export function resolveReferences(value: JsonValue, references: Map<string, JsonValue>): JsonValue {
  if (Array.isArray(value)) return value.map((item) => resolveReferences(item, references));
  if (value && typeof value === "object") {
    if (Object.keys(value).length === 1 && "$ref" in value) {
      const reference = references.get(String(value.$ref));
      if (reference === undefined)
        throw new Error(`Unknown fixture reference ${String(value.$ref)}`);
      return reference;
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveReferences(item, references)]),
    );
  }
  return value;
}

export function assertFixtureValue(
  expected: JsonValue,
  actual: JsonValue,
  location: string,
  references: Map<string, JsonValue>,
): void {
  if (expected && typeof expected === "object" && !Array.isArray(expected)) {
    if ("$ref" in expected) {
      const reference = references.get(String(expected.$ref));
      if (reference === undefined || !deepEqual(reference, actual)) {
        throw new Error(`${location} does not equal fixture reference ${String(expected.$ref)}`);
      }
      return;
    }
    if ("$type" in expected) {
      assertMatcher(String(expected.$type), actual, location);
      return;
    }
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
      throw new Error(`${location} expected an object, received ${JSON.stringify(actual)}`);
    }
    // A member whose matcher is `optional` may be absent; each other member must be present.
    const expectedKeys = Object.keys(expected).filter(
      (key) => key in actual || !isOptionalMatcher(expected[key]!),
    );
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
    expectedKeys.sort();
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
    const actualKeys = Object.keys(actual).sort();
    if (!deepEqual(expectedKeys, actualKeys)) {
      throw new Error(`${location} keys differ: expected ${expectedKeys}, received ${actualKeys}`);
    }
    for (const key of expectedKeys) {
      assertFixtureValue(expected[key]!, actual[key]!, `${location}.${key}`, references);
    }
    return;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || expected.length !== actual.length) {
      throw new Error(
        `${location} expected ${expected.length} items, received ${JSON.stringify(actual)}`,
      );
    }
    expected.forEach((item, index) =>
      assertFixtureValue(item, actual[index]!, `${location}[${index}]`, references),
    );
    return;
  }
  if (expected !== actual) {
    throw new Error(
      `${location} expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
    );
  }
}

/** The `optional` matcher: any value, and an object member with it may be absent. */
function isOptionalMatcher(expected: JsonValue): boolean {
  return (
    !!expected &&
    typeof expected === "object" &&
    !Array.isArray(expected) &&
    Object.keys(expected).length === 1 &&
    expected.$type === "optional"
  );
}

function assertMatcher(type: string, actual: JsonValue, location: string): void {
  const accepted =
    type === "any" ||
    type === "optional" ||
    (type === "uuid" &&
      typeof actual === "string" &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(actual)) ||
    (type === "timestamp" && typeof actual === "string" && isTimestamp(actual)) ||
    (type === "string" && typeof actual === "string") ||
    (type === "integer" && typeof actual === "number" && Number.isInteger(actual)) ||
    (type === "number" && typeof actual === "number" && Number.isFinite(actual)) ||
    (type === "boolean" && typeof actual === "boolean");
  if (!accepted)
    throw new Error(`${location} expected ${type}, received ${JSON.stringify(actual)}`);
}

function isTimestamp(value: string): boolean {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!match || Number.isNaN(Date.parse(value))) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= days[month - 1]! &&
    Number(hourText) <= 23 &&
    Number(minuteText) <= 59 &&
    Number(secondText) <= 59
  );
}

export function assertProtocolErrorValue(
  expected: NonNullable<SqlStep["error"]>,
  actual: { code?: unknown; message?: unknown; detail?: unknown; hint?: unknown },
  location: string,
  references: Map<string, JsonValue>,
): void {
  if (actual.code !== expected.code || actual.message !== expected.message) {
    throw new Error(
      `${location} expected ${expected.code} ${expected.message}, received ${String(actual.code)} ${String(actual.message)}`,
    );
  }
  if (expected.detail !== undefined) {
    const detail = typeof actual.detail === "string" ? JSON.parse(actual.detail) : actual.detail;
    assertFixtureValue(
      expected.detail,
      normalizeFixtureValue(detail),
      `${location}.detail`,
      references,
    );
  }
  // P1001 to P1010 copy their DETAIL JSON into HINT, for drivers that hide DETAIL.
  if (expected.hint !== undefined) {
    if (actual.hint === undefined || actual.hint === null) {
      throw new Error(`${location} expected error hint, received none`);
    }
    const hint = typeof actual.hint === "string" ? JSON.parse(actual.hint) : actual.hint;
    assertFixtureValue(expected.hint, normalizeFixtureValue(hint), `${location}.hint`, references);
  }
}

function assertDatabaseError(
  error: unknown,
  expected: NonNullable<SqlStep["error"]>,
  scenario: string,
  step: string,
  references: Map<string, JsonValue>,
): void {
  if (!error || typeof error !== "object") throw annotate(error, scenario, step);
  const value = error as { code?: unknown; message?: unknown; detail?: unknown; hint?: unknown };
  assertProtocolErrorValue(expected, value, `${scenario}/${step}`, references);
}

export function readPointer(value: JsonValue, pointer: string, context: string): JsonValue {
  let current: JsonValue | undefined = value;
  for (const segment of pointer.split(".")) {
    current = Array.isArray(current)
      ? current[Number(segment)]
      : current && typeof current === "object"
        ? current[segment]
        : undefined;
  }
  if (current === undefined) throw new Error(`${context} cannot capture ${pointer}`);
  return current;
}

export function normalizeFixtureValue<T>(value: T): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function deepEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function annotate(error: unknown, scenario: string, step: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${scenario}/${step}: ${message}`, { cause: error });
}

async function readJson<T>(filename: string): Promise<T> {
  return JSON.parse(await readFile(filename, "utf8")) as T;
}
