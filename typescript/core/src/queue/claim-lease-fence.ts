import { claimDatabase, HeartbeatGateClosedError } from "../heartbeat-connection.js";
import { SQL_STATEMENTS } from "./sql-catalogue.generated.js";
import { validateHandlerVersion } from "./enqueue-contracts.js";
import { queryFencedWrite } from "./fenced-write.js";
import { expectOneRow, FastTierUnsupportedError, fastTierRejection } from "../errors.js";
import { writeLog, type WorkerLogSink } from "../stdout-log.js";
import {
  taskMetricAttributes,
  taskSpanAttributes,
  logInfo,
  recordCancellation,
  recordHeartbeatFailure,
  telemetryMetrics,
  type WorkhorseTelemetrySpan,
  withSpan,
} from "../telemetry.js";
import type {
  CancellationRequest,
  CancelResult,
  BatchExecutionRecord,
  ClaimedTask,
  ClaimOptions,
  CompletionClaim,
  CompletionClaimResult,
  ExpireOwnedStatus,
  HeartbeatBatchStatus,
  HeartbeatStatus,
  Json,
  ReleaseOwnedStatus,
  RetryPolicy,
  TraceContext,
} from "../types.js";
import { QueueModule } from "./module-context.js";
import {
  workerStatementWatch,
  type WatchedCompletionClaim,
  type WorkerStatementWatch,
} from "../worker-internal.js";
import { terminalReplayError } from "./replay-conflicts.js";
import { nullableRowTimestamp, rowTimestamp } from "./row-mapping.js";

type ClaimRow = {
  task_id: string;
  task_type: string;
  priority: number;
  payload: Json;
  contract_version: string | null;
  result_max_bytes: number;
  redact_error_details: boolean;
  trace_context: TraceContext | null;
  attempt: number;
  max_attempts: number;
  retry_policy: RetryPolicy | null;
  deadline_at: Date | string | null;
  execution_timeout_ms: string | null;
  attempt_timeout_at: Date | string | null;
  fence_token: string;
  lease_expires_at: Date | string;
};

// The first row carries the accepted ids. A call that claims nothing returns one row whose claim
// columns are all null.
type CompletionClaimRow = Omit<ClaimRow, "task_id"> & {
  accepted: string[] | null;
  task_id: string | null;
};

/** One completion waiting for the next fused round trip. */
interface PendingCompletion {
  task: ClaimedTask;
  serializedResult: string;
  limit: number;
  /** The log sink of the worker whose completion this is. */
  sink: WorkerLogSink | undefined;
  resolve(result: CompletionClaimResult): void;
  reject(error: unknown): void;
}

interface PendingCompletionBatch {
  workerId: string;
  queue: string;
  leaseMs: number;
  /** The task types that the claim of this batch takes. Null takes every type. */
  taskTypes: readonly string[] | null;
  handlerVersions: string | null;
  entries: PendingCompletion[];
  /** The worker's watch for a statement of this batch that claims. */
  watch?: WorkerStatementWatch | undefined;
}

function handlerVersionsJson(versions: ClaimOptions["handlerVersions"]): string | null {
  if (versions === undefined) return null;
  if (versions === null || typeof versions !== "object" || Array.isArray(versions)) {
    throw new TypeError("handlerVersions must map task types to versions");
  }
  const entries = Object.entries(versions);
  if (entries.length > 100)
    throw new TypeError("A claim can select at most 100 versioned task types");
  for (const [type, version] of entries) {
    if (!type || type.includes("\0") || Buffer.byteLength(type, "utf8") > 256) {
      throw new TypeError(
        "handlerVersions keys must be task types of 1 to 256 UTF-8 bytes without NUL",
      );
    }
    validateHandlerVersion(version);
  }
  return entries.length === 0 ? null : JSON.stringify(Object.fromEntries(entries));
}

/** A fused statement takes at most this many completions and claims per call. */
const COMPLETION_BATCH_LIMIT = 100;

type CancelRow = {
  status: CancelResult["status"];
  state: CancelResult["state"];
  current_attempt: number | null;
  requested_at: Date | null;
  requested_by: string | null;
  reason: string | null;
  finished_at: Date | null;
};

export interface RecoveryTelemetry {
  rows_affected: number;
  expired_leases: number;
  retried: number;
  retry_dimensions: Array<{ queue: string; type: string }>;
}

export type FailureStatus =
  | "ready"
  | "scheduled"
  | "failed"
  | "cancel_requested"
  | "deadline_exceeded"
  | "timeout_exceeded"
  | "stale";

/** The three values PostgreSQL requires to authorize an owned lifecycle transition. */
class FencedLease {
  private constructor(readonly sqlParameters: readonly [string, string, string]) {}

  static from(task: ClaimedTask, workerId: string): FencedLease {
    return new FencedLease([task.id, workerId, task.fenceToken.toString()]);
  }
}

/** The most leases that one `heartbeat_many_v2` statement accepts. */
const HEARTBEAT_STATEMENT_LEASE_LIMIT = 100;
const REDACTED_ERROR_MESSAGE = "Task handler failed; details redacted";
const REDACTED_ERROR_NAME = "RedactedTaskError";
/** The name recorded when a handler throws a value that is not an Error. */
const NON_ERROR_NAME = "NonErrorThrown";

/** One lease as `heartbeat_many_v2` reads it from its JSON array. */
export interface HeartbeatLeasePayload {
  readonly taskId: string;
  readonly fenceToken: string;
  readonly leaseMs: number;
}

/**
 * The leases of `tasks` in the order of `tasks`, in batches of at most
 * HEARTBEAT_STATEMENT_LEASE_LIMIT leases, as `heartbeat_many_v2` accepts them.
 */
export function heartbeatLeaseBatches(
  tasks: readonly ClaimedTask[],
  leaseMs: number,
): HeartbeatLeasePayload[][] {
  const leases = tasks.map((task) => ({
    taskId: task.id,
    fenceToken: task.fenceToken.toString(),
    leaseMs,
  }));
  const batches: HeartbeatLeasePayload[][] = [];
  for (let start = 0; start < leases.length; start += HEARTBEAT_STATEMENT_LEASE_LIMIT) {
    batches.push(leases.slice(start, start + HEARTBEAT_STATEMENT_LEASE_LIMIT));
  }
  return batches;
}

/**
 * Record the status of each lease of one heartbeat round. A task without a row in `statuses` is
 * stale.
 */
export function reportHeartbeatStatuses(
  tasks: readonly ClaimedTask[],
  workerId: string,
  statuses: ReadonlyMap<string, HeartbeatBatchStatus>,
  sink?: WorkerLogSink,
): void {
  for (const task of tasks) {
    reportHeartbeatStatus(task, workerId, statuses.get(task.id) ?? "stale", sink);
  }
}

function reportHeartbeatStatus(
  task: ClaimedTask,
  workerId: string,
  status: HeartbeatBatchStatus,
  sink: WorkerLogSink | undefined,
): void {
  if (status !== "accepted") {
    recordHeartbeatFailure(status);
    writeLog(sink, "info", "workhorse.task.heartbeat_rejected", "Task heartbeat rejected", {
      ...taskSpanAttributes(task),
      "workhorse.queue.name": task.queue,
      "workhorse.heartbeat.status": status,
      "workhorse.worker.id": workerId,
    });
  } else {
    writeLog(sink, "debug", "workhorse.task.heartbeat_accepted", "Task heartbeat accepted", {
      ...taskSpanAttributes(task),
      "workhorse.queue.name": task.queue,
      "workhorse.worker.id": workerId,
    });
  }
}

/** The text that replaces a thrown value whose conversion to text throws. */
export const UNCONVERTIBLE_THROWN_VALUE_TEXT = "The thrown value could not be converted to text";

/**
 * Convert a thrown value to text, and never throw. `String(value)` throws when the `toString` of
 * the value throws or returns an object, and when the value is a revoked proxy. Then the result is
 * a fixed text, so the failure of the attempt is still recorded.
 */
function thrownValueText(value: unknown): string {
  try {
    return String(value);
  } catch {
    return UNCONVERTIBLE_THROWN_VALUE_TEXT;
  }
}

/**
 * `value`, or the fixed text of an unconvertible thrown value when `value` is an object whose
 * prototype cannot be read, such as a revoked proxy. Each instanceof check of such a value throws,
 * so the settlement of a failure reads it through this function first.
 */
export function inspectableThrownValue(value: unknown): unknown {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return value;
  try {
    Object.getPrototypeOf(value);
    return value;
  } catch {
    return UNCONVERTIBLE_THROWN_VALUE_TEXT;
  }
}

// A revoked proxy throws on the instanceof check, so such a value counts as not an Error.
function isError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

export function errorForTelemetry(error: unknown, redactDetails: boolean): Error | string {
  if (!redactDetails) return isError(error) ? error : thrownValueText(error);
  const redacted = new Error(REDACTED_ERROR_MESSAGE);
  redacted.name = REDACTED_ERROR_NAME;
  return redacted;
}

export function errorEnvelope(error: unknown, redactDetails = false): Json {
  // Persist a bounded JSON representation instead of relying on Error's non-enumerable fields.
  // A redacted envelope carries the two fields `redact_error_details_v1` writes, so redacting here
  // produces exactly what PostgreSQL would have produced. Every other envelope carries all three
  // fields, with a null stack when the thrown value supplies none.
  if (redactDetails) return { name: REDACTED_ERROR_NAME, message: REDACTED_ERROR_MESSAGE };
  if (isError(error)) {
    // A wrapped terminal replay error keeps its name. The message and stack stay the outer ones.
    const name = terminalReplayError(error)?.name ?? error.name;
    return boundedEnvelope({
      name: storableText(name),
      message: storableText(error.message),
      stack: storableText(error.stack ?? null),
    });
  }
  return boundedEnvelope({
    name: NON_ERROR_NAME,
    message: storableText(thrownValueText(error)),
    stack: null,
  });
}

/** The UTF-8 byte limit of each envelope field, as `protocol/v1/failures.json` states it. */
const ENVELOPE_FIELD_MAX_BYTES = { name: 1024, message: 16_384, stack: 65_536 } as const;

/**
 * `envelope` with each string field cut to its limit, and `truncated: true` if a cut happened.
 * `bound_error_envelope_v1` applies the same cut, so `fail_v2` does not change this envelope.
 */
function boundedEnvelope(envelope: {
  name: string;
  message: string;
  stack: string | null;
}): Record<string, Json> {
  let truncated = false;
  const bounded: Record<string, Json> = {};
  for (const field of ["name", "message", "stack"] as const) {
    const value = envelope[field];
    // An error can set a name that is not a string at run time. Such a value does not change.
    if (typeof value === "string") {
      const prefix = utf8Prefix(value, ENVELOPE_FIELD_MAX_BYTES[field]);
      truncated ||= prefix.length !== value.length;
      bounded[field] = prefix;
    } else {
      bounded[field] = value;
    }
  }
  if (truncated) bounded["truncated"] = true;
  return bounded;
}

/**
 * The longest prefix of `text` whose UTF-8 form has at most `maxBytes` bytes. The cut never splits
 * a surrogate pair. `storableText` already replaced each lone surrogate with U+FFFD, three bytes.
 */
export function utf8Prefix(text: string, maxBytes: number): string {
  // A UTF-16 code unit is at most three UTF-8 bytes, so a short text needs no count.
  if (text.length * 3 <= maxBytes) return text;
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    const pair =
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      index + 1 < text.length &&
      text.charCodeAt(index + 1) >= 0xdc00 &&
      text.charCodeAt(index + 1) <= 0xdfff;
    const size = pair ? 4 : unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
    if (bytes + size > maxBytes) return text.slice(0, index);
    bytes += size;
    if (pair) index++;
  }
  return text;
}

/**
 * `text` with each NUL and each surrogate outside a pair replaced by U+FFFD, as the JVM and .NET
 * workers do. PostgreSQL jsonb stores neither, and a refused envelope would stop the worker instead
 * of recording the handler's failure. A value that is not a string does not change.
 */
function storableText<T>(text: T): T | string {
  if (typeof text !== "string") return text;
  let output: string | undefined;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
    if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      if (output !== undefined) output += text.slice(index, index + 2);
      index++;
      continue;
    }
    const refused = unit === 0 || (unit >= 0xd800 && unit <= 0xdfff);
    if (refused && output === undefined) output = text.slice(0, index);
    if (output !== undefined) output += refused ? "�" : text[index];
  }
  return output ?? text;
}

/** Logs `workhorse.leases.recovered` for a recovery pass that changed rows. */
export function logLeasesRecovered(recovery: RecoveryTelemetry, sink?: WorkerLogSink): void {
  if (recovery.rows_affected === 0) return;
  writeLog(sink, "info", "workhorse.leases.recovered", "Expired leases recovered", {
    "workhorse.recovery.rows_affected": recovery.rows_affected,
    "workhorse.recovery.expired_leases": recovery.expired_leases,
    "workhorse.recovery.retried": recovery.retried,
  });
}

export function recordRecoveryTelemetry(
  span: WorkhorseTelemetrySpan,
  recovery: RecoveryTelemetry,
): void {
  span.setAttributes({
    "workhorse.recovery.rows_affected": recovery.rows_affected,
    "workhorse.recovery.expired_leases": recovery.expired_leases,
    "workhorse.recovery.retried": recovery.retried,
  });
  // A zero add makes the series exist before a lease expires. The other six SDKs add only a count
  // above zero (SM-2119).
  if (recovery.expired_leases > 0) telemetryMetrics.expiredLeases.add(recovery.expired_leases);
  const retriesByTask = new Map<string, { count: number; queue: string; type: string }>();
  for (const dimension of recovery.retry_dimensions ?? []) {
    const key = `${dimension.queue}\u0000${dimension.type}`;
    const existing = retriesByTask.get(key);
    if (existing === undefined) {
      retriesByTask.set(key, { count: 1, ...dimension });
    } else {
      existing.count += 1;
    }
  }
  let attributedRetries = 0;
  for (const retry of retriesByTask.values()) {
    attributedRetries += retry.count;
    telemetryMetrics.retried.add(retry.count, {
      "workhorse.queue.name": retry.queue,
      "workhorse.task.type": retry.type,
    });
  }
  if (attributedRetries < recovery.retried) {
    telemetryMetrics.retried.add(recovery.retried - attributedRetries, {
      "workhorse.queue.name": "unknown",
      "workhorse.task.type": "unknown",
    });
  }
}

/** Owns cancellation, claiming, fenced settlement, heartbeat, and lease recovery. */
export class ClaimLeaseFenceModule extends QueueModule {
  private claimedTask<TPayload extends Json>(
    row: ClaimRow,
    queueName: string,
  ): ClaimedTask<TPayload> {
    return {
      id: row.task_id,
      queue: queueName,
      type: row.task_type,
      priority: row.priority,
      payload: row.payload as TPayload,
      contractVersion: row.contract_version,
      resultMaxBytes: row.result_max_bytes,
      redactErrorDetails: row.redact_error_details === true,
      traceContext: row.trace_context,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      retryPolicy: row.retry_policy,
      deadlineAt: nullableRowTimestamp(row.deadline_at, "deadline_at"),
      executionTimeoutMs:
        row.execution_timeout_ms === null ? null : Number(row.execution_timeout_ms),
      attemptTimeoutAt: nullableRowTimestamp(row.attempt_timeout_at, "attempt_timeout_at"),
      fenceToken: BigInt(row.fence_token),
      leaseExpiresAt: rowTimestamp(row.lease_expires_at, "lease_expires_at"),
    };
  }

  private recordClaims(
    span: WorkhorseTelemetrySpan,
    tasks: ClaimedTask[],
    queueName: string,
    workerId: string,
    startedAt: number,
    sink: WorkerLogSink | undefined,
  ): void {
    this.recordClaimStatement(span, tasks, queueName, startedAt);
    this.logClaims(tasks, queueName, workerId, sink);
  }

  // The metrics and the span of one claim statement. A fused statement can claim for the callers of
  // more than one worker, so these stay at the scope of the statement.
  private recordClaimStatement(
    span: WorkhorseTelemetrySpan,
    tasks: readonly ClaimedTask[],
    queueName: string,
    startedAt: number,
  ): void {
    telemetryMetrics.claimDuration.record(performance.now() - startedAt, {
      "workhorse.queue.name": queueName,
      "workhorse.claim.result": tasks.length === 0 ? "empty" : "claimed",
    });
    if (tasks[0]) span.setAttributes(taskSpanAttributes(tasks[0]));
    for (const task of tasks) telemetryMetrics.claimed.add(1, taskMetricAttributes(task));
  }

  // One record for each claimed task, through the sink of the caller that receives the task.
  private logClaims(
    tasks: readonly ClaimedTask[],
    queueName: string,
    workerId: string,
    sink: WorkerLogSink | undefined,
  ): void {
    for (const task of tasks) {
      writeLog(sink, "debug", "workhorse.task.claimed", "Task claimed", {
        ...taskSpanAttributes(task),
        "workhorse.queue.name": queueName,
        "workhorse.worker.id": workerId,
      });
    }
  }

  async cancel(taskId: string, request: CancellationRequest = {}): Promise<CancelResult> {
    // PostgreSQL validates metadata and serializes cancellation with every lifecycle transition.
    // requestedBy is caller attribution only; this API does not claim authorization.
    const result = await this.context.database.query<CancelRow>(SQL_STATEMENTS["cancel_v1"], [
      taskId,
      request.requestedBy ?? null,
      request.reason ?? null,
    ]);
    const row = expectOneRow(result, "workhorse.cancel_v1");
    recordCancellation(row.status);
    logInfo("workhorse.task.cancellation_processed", "Task cancellation processed", {
      "workhorse.task.id": taskId,
      "workhorse.task.state": row.state ?? "not_found",
      "workhorse.operation.status": row.status,
    });
    return {
      status: row.status,
      taskId,
      state: row.state,
      currentAttempt: row.current_attempt,
      requestedAt: row.requested_at,
      requestedBy: row.requested_by,
      reason: row.reason,
      finishedAt: row.finished_at,
    };
  }

  async claim<TPayload extends Json = Json>(
    workerId: string,
    options: ClaimOptions = {},
    sink?: WorkerLogSink,
  ): Promise<ClaimedTask<TPayload> | null> {
    if (options.taskTypes !== undefined || options.handlerVersions !== undefined) {
      const tasks = await this.claimMany<TPayload>(workerId, 1, options, sink);
      return tasks[0] ?? null;
    }
    const queueName = options.queue ?? this.context.defaultQueue;
    const startedAt = performance.now();
    return claimSpan(queueName, async (span) => {
      // The claim commits ownership before returning the payload. Handler code must run only after
      // this query resolves so no row lock or claim transaction spans user code.
      const leaseMs = options.leaseMs ?? 30_000;
      const database = claimDatabase(this.context.database);
      const result = await database.query<ClaimRow>(SQL_STATEMENTS["claim_v1"], [
        queueName,
        workerId,
        leaseMs,
      ]);
      const row = result.rows[0];
      const task = row ? this.claimedTask<TPayload>(row, queueName) : null;
      this.recordClaims(span, task ? [task] : [], queueName, workerId, startedAt, sink);
      return task;
    });
  }

  async claimMany<TPayload extends Json = Json>(
    workerId: string,
    limit: number,
    options: ClaimOptions = {},
    sink?: WorkerLogSink,
  ): Promise<ClaimedTask<TPayload>[]> {
    const queueName = options.queue ?? this.context.defaultQueue;
    const startedAt = performance.now();
    return claimSpan(queueName, async (span) => {
      const versions = handlerVersionsJson(options.handlerVersions);
      const statement = versions === null ? "claim_many_v2" : "claim_many_v3";
      const parameters = [
        queueName,
        workerId,
        limit,
        options.leaseMs ?? 30_000,
        options.taskTypes ?? null,
      ];
      if (versions !== null) parameters.push(versions);
      const result = await claimDatabase(this.context.database).query<ClaimRow>(
        SQL_STATEMENTS[statement],
        parameters,
      );
      const tasks = result.rows.map((row) => this.claimedTask<TPayload>(row, queueName));
      this.recordClaims(span, tasks, queueName, workerId, startedAt, sink);
      return tasks;
    });
  }

  private batchEventParameters(batch: BatchExecutionRecord): readonly unknown[] {
    return [
      batch.batchId,
      batch.tasks.map((task) => task.id),
      batch.tasks.map((task) => task.attempt),
      batch.tasks.map((task) => task.fenceToken.toString()),
      batch.workerId,
    ];
  }

  private assertBatchRecorded(
    result: { rows: Array<{ recorded: number }> },
    sqlFunction: string,
    expected: number,
  ): void {
    const recorded = Number(expectOneRow(result, `workhorse.${sqlFunction}`).recorded);
    if (recorded !== expected) {
      throw new Error(`${sqlFunction} recorded ${recorded} of ${expected} members`);
    }
  }

  async recordBatchDispatch(batch: BatchExecutionRecord): Promise<void> {
    const result = await queryFencedWrite<{ recorded: number }>(
      this.context.database,
      SQL_STATEMENTS["record_batch_dispatch_v1"],
      this.batchEventParameters(batch),
    );
    this.assertBatchRecorded(result, "record_batch_dispatch_v1", batch.tasks.length);
  }

  async recordBatchFailure(batch: BatchExecutionRecord): Promise<void> {
    const result = await queryFencedWrite<{ recorded: number }>(
      this.context.database,
      SQL_STATEMENTS["record_batch_failure_v1"],
      this.batchEventParameters(batch),
    );
    this.assertBatchRecorded(result, "record_batch_failure_v1", batch.tasks.length);
  }

  async heartbeat(task: ClaimedTask, workerId: string, leaseMs = 30_000): Promise<boolean> {
    return (await this.heartbeatStatus(task, workerId, leaseMs)) === "accepted";
  }

  async heartbeatStatus(
    task: ClaimedTask,
    workerId: string,
    leaseMs = 30_000,
    sink?: WorkerLogSink,
  ): Promise<HeartbeatStatus> {
    // heartbeat_v1 waits for a row lock that another transaction holds, so it never reports busy.
    return (await this.heartbeatOneLease(
      "heartbeat_v1",
      task,
      workerId,
      leaseMs,
      sink,
    )) as HeartbeatStatus;
  }

  async tryHeartbeat(
    task: ClaimedTask,
    workerId: string,
    leaseMs = 30_000,
  ): Promise<HeartbeatBatchStatus> {
    return this.heartbeatOneLease("heartbeat_v2", task, workerId, leaseMs);
  }

  private async heartbeatOneLease(
    statement: "heartbeat_v1" | "heartbeat_v2",
    task: ClaimedTask,
    workerId: string,
    leaseMs: number,
    sink?: WorkerLogSink,
  ): Promise<HeartbeatBatchStatus> {
    return withSpan("workhorse.heartbeat", taskSpanAttributes(task), async (span) => {
      const lease = FencedLease.from(task, workerId);
      // Cancellation and stale ownership both stop compatibility callers, while workers can use the
      // status API to deliver a distinct cooperative cancellation signal.
      const result = await queryFencedWrite<{ status: HeartbeatBatchStatus }>(
        this.context.database,
        SQL_STATEMENTS[statement],
        [...lease.sqlParameters, leaseMs],
      );
      const status = expectOneRow(result, `workhorse.${statement}`).status;
      span.setAttribute("workhorse.heartbeat.status", status);
      reportHeartbeatStatus(task, workerId, status, sink);
      return status;
    });
  }

  async heartbeatMany(
    tasks: readonly ClaimedTask[],
    workerId: string,
    leaseMs = 30_000,
    sink?: WorkerLogSink,
  ): Promise<Map<string, HeartbeatBatchStatus>> {
    // A rejected fused completion keeps its lease registered while it waits for PostgreSQL, and
    // the tasks that it claimed register too, so a worker round can hold more leases than one
    // statement accepts. Each statement runs on its own. If a later statement fails, the call
    // fails, and the worker counts no renewal of the round.
    const statuses = new Map<string, HeartbeatBatchStatus>();
    for (const batch of heartbeatLeaseBatches(tasks, leaseMs)) {
      const result = await queryFencedWrite<{
        task_id: string;
        status: HeartbeatBatchStatus;
      }>(this.context.database, SQL_STATEMENTS["heartbeat_many_v2"], [
        workerId,
        JSON.stringify(batch),
      ]);
      for (const row of result.rows) statuses.set(row.task_id, row.status);
    }
    reportHeartbeatStatuses(tasks, workerId, statuses, sink);
    return statuses;
  }

  async expireOwned(
    task: ClaimedTask,
    workerId: string,
    sink?: WorkerLogSink,
  ): Promise<ExpireOwnedStatus> {
    const lease = FencedLease.from(task, workerId);
    const result = await queryFencedWrite<{
      status: ExpireOwnedStatus;
      retry_state: "ready" | "scheduled" | null;
    }>(this.context.database, SQL_STATEMENTS["expire_owned_telemetry_v1"], lease.sqlParameters);
    const expiration = expectOneRow(result, "workhorse.expire_owned_telemetry_v1");
    if (expiration.retry_state !== null) {
      await withSpan("workhorse.retry", taskSpanAttributes(task), async (span) => {
        span.setAttribute("workhorse.retry.outcome", expiration.retry_state!);
        telemetryMetrics.retried.add(1, taskMetricAttributes(task));
      });
    }
    writeLog(sink, "info", "workhorse.task.ownership_expired", "Owned task lease expired", {
      ...taskSpanAttributes(task),
      "workhorse.queue.name": task.queue,
      "workhorse.expiration.status": expiration.status,
      "workhorse.worker.id": workerId,
    });
    return expiration.status;
  }

  /**
   * Give an owned task back to its queue without consuming its attempt.
   *
   * A claim carries no task-type filter, so a worker can hold a task it cannot run. Failing that
   * claim would charge the attempt to a worker that never reached the handler, which during a
   * rolling deployment dead-letters every task type the new release introduced.
   */
  async releaseOwned(
    task: ClaimedTask,
    workerId: string,
    sink?: WorkerLogSink,
  ): Promise<ReleaseOwnedStatus> {
    const lease = FencedLease.from(task, workerId);
    const result = await queryFencedWrite<{ status: ReleaseOwnedStatus }>(
      this.context.database,
      SQL_STATEMENTS["release_owned_v1"],
      lease.sqlParameters,
    );
    const status = expectOneRow(result, "workhorse.release_owned_v1").status;
    writeLog(sink, "info", "workhorse.task.release_processed", "Owned task release processed", {
      ...taskSpanAttributes(task),
      "workhorse.queue.name": task.queue,
      "workhorse.release.status": status,
      "workhorse.worker.id": workerId,
    });
    return status;
  }

  async acknowledgeCancel(
    task: ClaimedTask,
    workerId: string,
    sink?: WorkerLogSink,
  ): Promise<boolean> {
    const lease = FencedLease.from(task, workerId);
    const result = await queryFencedWrite<{ accepted: boolean }>(
      this.context.database,
      SQL_STATEMENTS["acknowledge_cancel_v1"],
      lease.sqlParameters,
    );
    const accepted = expectOneRow(result, "workhorse.acknowledge_cancel_v1").accepted;
    writeLog(
      sink,
      "info",
      "workhorse.task.cancellation_acknowledged",
      "Task cancellation acknowledged",
      {
        ...taskSpanAttributes(task),
        "workhorse.queue.name": task.queue,
        "workhorse.cancel.accepted": accepted,
        "workhorse.worker.id": workerId,
      },
    );
    return accepted;
  }

  async complete<TResult extends Json>(
    task: ClaimedTask,
    workerId: string,
    _result: TResult,
    validateResult: () => Promise<string>,
    sink?: WorkerLogSink,
  ): Promise<boolean> {
    return withSpan("workhorse.complete", taskSpanAttributes(task), async (span) => {
      const serializedResult = await validateResult();
      const lease = FencedLease.from(task, workerId);
      // Completion is conditional on the exact unexpired lease and fence. A stale worker gets false
      // rather than overwriting the result of a recovered attempt.
      const query = await queryFencedWrite<{ accepted: boolean }>(
        this.context.database,
        SQL_STATEMENTS["complete_v1"],
        [...lease.sqlParameters, serializedResult],
      );
      const accepted = expectOneRow(query, "workhorse.complete_v1").accepted;
      span.setAttribute("workhorse.complete.accepted", accepted);
      this.recordCompletion(task, workerId, accepted, sink);
      return accepted;
    });
  }

  // Completions of one worker that target the same queue, lease and cohort share one round trip.
  // They collect until the current turn of the event loop ends, so a batch never delays a
  // completion by more than the work already queued behind it.
  private readonly pendingCompletions = new Map<string, PendingCompletionBatch>();

  /**
   * Completes a fast-tier attempt and claims up to `claim.limit` replacements in the same round
   * trip. Concurrent calls from one worker for one queue are fused into one statement.
   */
  completeAndClaim(
    task: ClaimedTask,
    workerId: string,
    serializedResult: string,
    claim: CompletionClaim,
    sink?: WorkerLogSink,
  ): Promise<CompletionClaimResult> {
    const leaseMs = claim.leaseMs ?? 30_000;
    const limit = Math.max(0, Math.min(COMPLETION_BATCH_LIMIT, Math.floor(claim.limit)));
    const taskTypes = claim.taskTypes ?? null;
    const handlerVersions = handlerVersionsJson(claim.handlerVersions);
    const key = JSON.stringify([
      workerId,
      claim.queue,
      leaseMs,
      claim.cohort ?? null,
      taskTypes,
      handlerVersions,
    ]);
    let batch = this.pendingCompletions.get(key);
    if (!batch) {
      batch = { workerId, queue: claim.queue, leaseMs, taskTypes, handlerVersions, entries: [] };
      this.pendingCompletions.set(key, batch);
      setImmediate(() => {
        this.pendingCompletions.delete(key);
        void this.flushCompletions(batch!);
      });
    }
    batch.watch ??= (claim as WatchedCompletionClaim)[workerStatementWatch];
    const entries = batch.entries;
    return new Promise((resolve, reject) => {
      entries.push({ task, serializedResult, limit, sink, resolve, reject });
    });
  }

  /**
   * Claims from a fast-tier queue through the fused completion statement with no completions. A
   * full-tier queue rejects the call with `FastTierUnsupportedError`, which is how a worker learns
   * the queue's tier.
   */
  async claimFast<TPayload extends Json = Json>(
    workerId: string,
    limit: number,
    options: ClaimOptions = {},
    sink?: WorkerLogSink,
  ): Promise<ClaimedTask<TPayload>[]> {
    const queueName = options.queue ?? this.context.defaultQueue;
    const startedAt = performance.now();
    // A full-tier answer is the probe working, so it ends the span without an error status.
    const outcome = await claimSpan(queueName, async (span) => {
      try {
        const { claimed } = await this.completeManyAndClaim(
          workerId,
          queueName,
          options.leaseMs ?? 30_000,
          [],
          limit,
          options.taskTypes ?? null,
          handlerVersionsJson(options.handlerVersions),
        );
        this.recordClaims(span, claimed, queueName, workerId, startedAt, sink);
        return { claimed: claimed as ClaimedTask<TPayload>[] };
      } catch (error) {
        if (!(error instanceof FastTierUnsupportedError)) throw error;
        span.setAttribute("workhorse.queue.tier", "full");
        return { rejection: error };
      }
    });
    if ("rejection" in outcome) throw outcome.rejection;
    return outcome.claimed;
  }

  // Splits the batch into statements within the per-call limits. Each statement's claimed tasks go
  // to its entries in order, up to each entry's own limit. A failed statement rejects only its own
  // entries, and none of them is known to have completed.
  private async flushCompletions(batch: PendingCompletionBatch): Promise<void> {
    const chunks: PendingCompletion[][] = [];
    let chunk: PendingCompletion[] = [];
    let chunkLimit = 0;
    for (const entry of batch.entries) {
      if (
        chunk.length === COMPLETION_BATCH_LIMIT ||
        chunkLimit + entry.limit > COMPLETION_BATCH_LIMIT
      ) {
        chunks.push(chunk);
        chunk = [];
        chunkLimit = 0;
      }
      chunk.push(entry);
      chunkLimit += entry.limit;
    }
    chunks.push(chunk);
    await Promise.all(chunks.map((entries) => this.flushCompletionChunk(batch, entries)));
  }

  private async flushCompletionChunk(
    batch: PendingCompletionBatch,
    entries: readonly PendingCompletion[],
  ): Promise<void> {
    const startedAt = performance.now();
    const limit = entries.reduce((total, entry) => total + entry.limit, 0);
    let outcome: { accepted: ReadonlySet<string>; claimed: ClaimedTask[] };
    try {
      // A full-tier answer is no completion error: the worker then completes through complete_v1,
      // as the other SDKs do in one completion span. Thus this span ends without the error status.
      const result = await withSpan(
        "workhorse.complete",
        { "workhorse.queue.name": batch.queue, "workhorse.complete.batch_size": entries.length },
        async (span) => {
          const send = () =>
            this.completeManyAndClaim(
              batch.workerId,
              batch.queue,
              batch.leaseMs,
              entries,
              limit,
              batch.taskTypes,
              batch.handlerVersions,
            );
          // A statement that only completes claims nothing, so only a statement that claims is
          // watched.
          try {
            const sent = await (limit > 0 && batch.watch ? batch.watch(send) : send());
            this.recordClaimStatement(span, sent.claimed, batch.queue, startedAt);
            return { sent };
          } catch (error) {
            if (!(error instanceof FastTierUnsupportedError)) throw error;
            return { rejection: error };
          }
        },
      );
      if ("rejection" in result) throw result.rejection;
      outcome = result.sent;
    } catch (error) {
      for (const entry of entries) entry.reject(error);
      return;
    }
    let next = 0;
    for (const entry of entries) {
      const accepted = outcome.accepted.has(entry.task.id);
      // Each entry writes its records through the sink of its own caller: the record of its
      // completion and one record for each task of its slice of the claim. A direct call of
      // Queue.completeAndClaim has no sink, so its records never reach the writer of a worker.
      this.recordCompletion(entry.task, batch.workerId, accepted, entry.sink);
      const claimed = outcome.claimed.slice(next, next + entry.limit);
      next += claimed.length;
      this.logClaims(claimed, batch.queue, batch.workerId, entry.sink);
      entry.resolve({ accepted, claimed });
    }
  }

  private async completeManyAndClaim(
    workerId: string,
    queueName: string,
    leaseMs: number,
    entries: readonly Pick<PendingCompletion, "task" | "serializedResult">[],
    limit: number,
    taskTypes: readonly string[] | null,
    handlerVersions: string | null,
  ): Promise<{ accepted: ReadonlySet<string>; claimed: ClaimedTask[] }> {
    const parameters = [
      workerId,
      entries.map((entry) => entry.task.id),
      entries.map((entry) => entry.task.fenceToken.toString()),
      entries.map((entry) => entry.serializedResult),
      queueName,
      limit,
      leaseMs,
      taskTypes,
    ];
    const statement =
      handlerVersions === null ? "complete_many_and_claim_v2" : "complete_many_and_claim_v3";
    if (handlerVersions !== null) parameters.push(handlerVersions);
    // The fused claim gives up a lock wait before it can deadlock (SM-934). If PostgreSQL still
    // rolls this statement back with 40P01, nothing in it committed, so it is sent again.
    const result = await queryFencedWrite<CompletionClaimRow>(
      claimDatabase(this.context.database),
      SQL_STATEMENTS[statement],
      parameters,
    ).catch((error: unknown) => {
      throw fastTierRejection(error) ?? error;
    });
    const first = expectOneRow(result, `workhorse.${statement}`);
    const claimed: ClaimedTask[] = [];
    for (const row of result.rows) {
      if (row.task_id !== null) claimed.push(this.claimedTask(row as ClaimRow, queueName));
    }
    return { accepted: new Set(first.accepted ?? []), claimed };
  }

  // An accepted completion is a debug record: workhorse.task.execution_finished is the info record
  // of a successful task (ADR 0131 section 6).
  private recordCompletion(
    task: ClaimedTask,
    workerId: string,
    accepted: boolean,
    sink: WorkerLogSink | undefined,
  ): void {
    if (accepted) telemetryMetrics.completed.add(1, taskMetricAttributes(task));
    writeLog(
      sink,
      accepted ? "debug" : "info",
      accepted ? "workhorse.task.completed" : "workhorse.task.completion_rejected",
      accepted ? "Task completed" : "Stale task completion rejected",
      {
        ...taskSpanAttributes(task),
        "workhorse.queue.name": task.queue,
        "workhorse.complete.accepted": accepted,
        "workhorse.worker.id": workerId,
      },
    );
  }

  async fail(
    task: ClaimedTask,
    workerId: string,
    error: unknown,
    retryDelayMs?: number,
    sink?: WorkerLogSink,
  ): Promise<FailureStatus> {
    return withSpan("workhorse.retry", taskSpanAttributes(task), async (span) => {
      const lease = FencedLease.from(task, workerId);
      // PostgreSQL decides whether retry budget remains and atomically closes the old attempt before
      // creating the next projection. Undefined selects SQL-owned backoff; a number explicitly
      // overrides it, including zero for an immediate retry.
      const result = await queryFencedWrite<{ state: FailureStatus }>(
        this.context.database,
        SQL_STATEMENTS["fail_v2"],
        [
          ...lease.sqlParameters,
          JSON.stringify(errorEnvelope(error, task.redactErrorDetails)),
          retryDelayMs ?? null,
        ],
      );
      const state = expectOneRow(result, "workhorse.fail_v2").state;
      span.setAttribute("workhorse.retry.outcome", state);
      telemetryMetrics.failed.add(1, {
        ...taskMetricAttributes(task),
        "workhorse.attempt.outcome": state,
      });
      if (state === "ready" || state === "scheduled") {
        telemetryMetrics.retried.add(1, taskMetricAttributes(task));
      }
      writeLog(sink, "info", "workhorse.task.failure_processed", "Task attempt failure processed", {
        ...taskSpanAttributes(task),
        "workhorse.queue.name": task.queue,
        "workhorse.attempt.outcome": state,
        "workhorse.worker.id": workerId,
      });
      return state;
    });
  }

  async recoverExpired(limit = 100, retryDelayMs?: number, sink?: WorkerLogSink): Promise<number> {
    return withSpan("workhorse.recovery", {}, async (span) => {
      // Recovery may be called by many workers. SKIP LOCKED inside the function partitions work
      // between callers while fence checks prevent an old lease from recovering a newer attempt.
      const result = await this.context.database.query<RecoveryTelemetry>(
        SQL_STATEMENTS["recover_expired_telemetry_v1"],
        [limit, retryDelayMs ?? null],
      );
      const recovery = expectOneRow(result, "workhorse.recover_expired_telemetry_v1");
      recordRecoveryTelemetry(span, recovery);
      logLeasesRecovered(recovery, sink);
      return recovery.rows_affected;
    });
  }
}

/**
 * Runs one claim in a `workhorse.claim` span. A closed claim gate withdraws the claim before it
 * sends a statement, as the worker reads it, so the span ends without the error status. The caller
 * still gets the `HeartbeatGateClosedError`. Any other error marks the span through `withSpan`.
 */
async function claimSpan<T>(
  queueName: string,
  operation: (span: WorkhorseTelemetrySpan) => Promise<T>,
): Promise<T> {
  const outcome = await withSpan(
    "workhorse.claim",
    { "workhorse.queue.name": queueName },
    async (span): Promise<{ value: T } | { withdrawn: HeartbeatGateClosedError }> => {
      try {
        return { value: await operation(span) };
      } catch (error) {
        if (!(error instanceof HeartbeatGateClosedError)) throw error;
        return { withdrawn: error };
      }
    },
  );
  if ("withdrawn" in outcome) throw outcome.withdrawn;
  return outcome.value;
}
