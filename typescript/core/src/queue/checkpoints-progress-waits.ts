import { SQL_STATEMENTS } from "./sql-catalogue.generated.js";
import { queryFencedWrite } from "./fenced-write.js";
import { rowTimestamp } from "./row-mapping.js";
import { expectOneRow, WorkhorseError } from "../errors.js";
import { writeLog, type WorkerLogSink } from "../stdout-log.js";
import { taskSpanAttributes } from "../telemetry.js";
import type {
  ClaimedTask,
  CheckpointPermitResult,
  Queryable,
  SaveCheckpointOptions,
  TaskCheckpoint,
  TaskProgress,
  TaskWait,
  Json,
} from "../types.js";
import { CHECKPOINT_INPUT_FINGERPRINT_PATTERN } from "../checkpoint-fingerprint.js";
import { MAX_WAIT_DURATION_MS } from "../types.js";
import { QueueModule } from "./module-context.js";
import { encodeStoredJson } from "./stored-json.js";

type CheckpointRow = {
  task_id: string;
  checkpoint_name: string;
  checkpoint_value: Json;
  attempt: number;
  fence_token: string;
  worker_id: string;
  created_at: Date;
  input_fingerprint: string | null;
};

type SaveCheckpointRow = Omit<CheckpointRow, "task_id" | "checkpoint_name"> & {
  status: "saved" | "existing" | "conflict" | "input_conflict" | "stale" | "value_too_large";
  value_bytes: number | null;
  max_bytes: number | null;
};

export type ProgressRow = {
  task_id: string;
  progress_value: Json;
  revision: string;
  attempt: number;
  fence_token: string;
  worker_id: string;
  created_at: Date;
  updated_at: Date;
};

type UpdateProgressRow = Omit<ProgressRow, "task_id"> & {
  status: "updated" | "unchanged" | "rate_limited" | "stale";
  retry_after_ms: string | null;
};

type WaitRow = {
  task_id: string;
  wait_name: string;
  mode: TaskWait["mode"];
  duration_ms: string | null;
  requested_wake_at: Date | null;
  wake_at: Date;
  attempt: number;
  fence_token: string;
  worker_id: string;
  created_at: Date;
};

type ScheduleWaitRow = Omit<WaitRow, "task_id"> & {
  status: "scheduled" | "elapsed" | "conflict" | "limit_exceeded" | "stale";
};

export type ScheduleWaitRequest =
  | { durationMs: number; wakeAt?: never }
  | { durationMs?: never; wakeAt: Date };

export interface ScheduleWaitResult {
  status: "scheduled" | "elapsed";
  wait: TaskWait;
}

function checkpointRecord<TValue extends Json>(row: CheckpointRow): TaskCheckpoint<TValue> {
  return {
    taskId: row.task_id,
    name: row.checkpoint_name,
    value: row.checkpoint_value as TValue,
    attempt: row.attempt,
    fenceToken: BigInt(row.fence_token),
    workerId: row.worker_id,
    createdAt: row.created_at,
    inputFingerprint: row.input_fingerprint,
  };
}

export function progressRecord<TValue extends Json>(row: ProgressRow): TaskProgress<TValue> {
  return {
    taskId: row.task_id,
    value: row.progress_value as TValue,
    revision: BigInt(row.revision),
    attempt: row.attempt,
    fenceToken: BigInt(row.fence_token),
    workerId: row.worker_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function waitRecord(row: WaitRow): TaskWait {
  return {
    taskId: row.task_id,
    name: row.wait_name,
    mode: row.mode,
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    requestedWakeAt: row.requested_wake_at,
    wakeAt: row.wake_at,
    attempt: row.attempt,
    fenceToken: BigInt(row.fence_token),
    workerId: row.worker_id,
    createdAt: row.created_at,
  };
}

function validateWaitName(name: string): void {
  if (typeof name !== "string") throw new TypeError("Wait name must be a string");
  const length = [...name].length;
  if (length < 1 || length > 200) {
    throw new RangeError("Wait name must contain between 1 and 200 characters");
  }
}

export class CheckpointLeaseLostError extends WorkhorseError {
  constructor(taskId: string, checkpointName: string) {
    super(
      `Cannot save checkpoint ${checkpointName} for task ${taskId} because the lease is stale or expired`,
    );
    this.name = "CheckpointLeaseLostError";
  }
}

export class ContinuationLeaseLostError extends WorkhorseError {
  constructor(readonly taskId: string) {
    super(`Cannot continue task ${taskId} because the lease is stale or expired`);
    this.name = "ContinuationLeaseLostError";
  }
}

export class ContinuationLimitExceededError extends WorkhorseError {
  constructor(readonly taskId: string) {
    super(`Task ${taskId} reached the continuation limit`);
    this.name = "ContinuationLimitExceededError";
  }
}

export class CooldownLeaseLostError extends WorkhorseError {
  constructor(taskId: string) {
    super(`Cannot set a cooldown for task ${taskId} because the lease is stale or expired`);
    this.name = "CooldownLeaseLostError";
  }
}

export class ProgressLeaseLostError extends WorkhorseError {
  constructor(taskId: string) {
    super(`Cannot update progress for task ${taskId} because the lease is stale or expired`);
    this.name = "ProgressLeaseLostError";
  }
}

export class ProgressRateLimitError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly retryAfterMs: number,
  ) {
    super(
      `Cannot update progress for task ${taskId} yet; retry after ${retryAfterMs} milliseconds`,
    );
    this.name = "ProgressRateLimitError";
  }
}

export class CheckpointConflictError extends WorkhorseError {
  constructor(taskId: string, checkpointName: string) {
    super(`Checkpoint ${checkpointName} for task ${taskId} already exists with a different value`);
    this.name = "CheckpointConflictError";
  }
}

/**
 * Raised when PostgreSQL cannot store a checkpoint value, because its jsonb text is longer than the
 * checkpoint limit. The operation of the checkpoint already ran, and a retry would run it again
 * with its effects, so the worker fails the task without a retry (SM-1982).
 */
export class CheckpointValueSizeLimitError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly checkpointName: string,
    readonly actualBytes: number,
    readonly maxBytes: number,
  ) {
    super(
      `Checkpoint ${checkpointName} for task ${taskId} has ${String(actualBytes)} bytes of jsonb text, above its limit of ${String(maxBytes)} bytes`,
    );
    this.name = "CheckpointValueSizeLimitError";
  }
}

/**
 * Raised when a checkpoint name is stored with the fingerprint of a different input. The stored
 * value is the result of another input, so a retry of the same handler cannot succeed.
 */
export class CheckpointInputConflictError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly checkpointName: string,
    readonly storedFingerprint: string,
    readonly requestedFingerprint: string,
  ) {
    super(`Checkpoint ${checkpointName} for task ${taskId} stores the result of a different input`);
    this.name = "CheckpointInputConflictError";
  }
}

export class WaitLeaseLostError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly waitName: string,
  ) {
    super(
      `Cannot schedule wait ${waitName} for task ${taskId} because the lease is stale or expired`,
    );
    this.name = "WaitLeaseLostError";
  }
}

export class WaitConflictError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly waitName: string,
    readonly existing: TaskWait,
  ) {
    super(
      `Wait ${waitName} for task ${taskId} already exists with a different mode or absolute target`,
    );
    this.name = "WaitConflictError";
  }
}

export class WaitLimitExceededError extends WorkhorseError {
  constructor(readonly taskId: string) {
    super(`Task ${taskId} already has the maximum of 1000 durable waits`);
    this.name = "WaitLimitExceededError";
  }
}

/** Owns checkpoint, progress, and durable-wait operations behind the Queue facade. */
export class CheckpointsProgressWaitsModule extends QueueModule {
  async checkpointPermit(
    client: Queryable,
    task: ClaimedTask,
    workerId: string,
    name: string,
    fingerprint: string | null,
    budget: string,
    cost: number,
    suspend: boolean,
  ): Promise<CheckpointPermitResult> {
    const { rows } = await queryFencedWrite<
      Omit<CheckpointRow, "task_id" | "checkpoint_name"> & {
        status: CheckpointPermitResult["status"];
      }
    >(client, SQL_STATEMENTS.checkpoint_permit_v1, [
      task.id,
      workerId,
      task.fenceToken.toString(),
      name,
      fingerprint,
      budget,
      cost,
      suspend,
    ]);
    const row = rows[0];
    if (!row || rows.length !== 1)
      throw new WorkhorseError("Expected one checkpoint permit decision");
    const { status } = row;
    if (status === "existing" || status === "input_conflict") {
      if (typeof row.fence_token !== "string" || !/^[1-9]\d*$/.test(row.fence_token))
        throw new WorkhorseError("Invalid permit checkpoint fence");
      return {
        status,
        checkpoint: checkpointRecord({ ...row, task_id: task.id, checkpoint_name: name }),
      };
    }
    if (
      [
        row.checkpoint_value,
        row.attempt,
        row.fence_token,
        row.worker_id,
        row.created_at,
        row.input_fingerprint,
      ].some((value) => value !== null)
    ) {
      throw new WorkhorseError("Unexpected checkpoint data in permit decision");
    }
    return { status };
  }

  async getCheckpoint<TValue extends Json = Json>(
    taskId: string,
    name: string,
  ): Promise<TaskCheckpoint<TValue> | null> {
    const result = await this.context.database.query<CheckpointRow>(
      SQL_STATEMENTS["get_checkpoint"],
      [taskId, name],
    );
    const row = result.rows[0];
    return row ? checkpointRecord<TValue>(row) : null;
  }

  async listCheckpoints<TValue extends Json = Json>(
    taskId: string,
  ): Promise<TaskCheckpoint<TValue>[]> {
    const result = await this.context.database.query<CheckpointRow>(
      SQL_STATEMENTS["list_checkpoints"],
      [taskId],
    );
    return result.rows.map((row) => checkpointRecord<TValue>(row));
  }

  /** Check a checkpoint before the first statement, and give the JSON text of its value. */
  encodeCheckpoint(
    task: ClaimedTask,
    name: string,
    value: Json,
    options: SaveCheckpointOptions = {},
  ): string {
    const fingerprint = options.inputFingerprint ?? null;
    if (fingerprint !== null && !CHECKPOINT_INPUT_FINGERPRINT_PATTERN.test(fingerprint)) {
      throw new TypeError(
        "Checkpoint inputFingerprint must be 64 lowercase hexadecimal characters",
      );
    }
    return encodeStoredJson(value, `Checkpoint ${name} of task type ${task.type}`);
  }

  /** Save a checkpoint whose value {@link encodeCheckpoint} checked and encoded. */
  async saveCheckpoint<TValue extends Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    encodedValue: string,
    options: SaveCheckpointOptions = {},
    sink?: WorkerLogSink,
  ): Promise<TaskCheckpoint<TValue>> {
    const fingerprint = options.inputFingerprint ?? null;
    const result = await queryFencedWrite<SaveCheckpointRow>(
      this.context.database,
      SQL_STATEMENTS["save_checkpoint_v3"],
      [task.id, workerId, task.fenceToken.toString(), name, encodedValue, fingerprint],
    );
    const row = expectOneRow(result, "workhorse.save_checkpoint_v3");
    if (row.status === "stale") throw new CheckpointLeaseLostError(task.id, name);
    if (row.status === "value_too_large") {
      throw new CheckpointValueSizeLimitError(
        task.id,
        name,
        row.value_bytes as number,
        row.max_bytes as number,
      );
    }
    if (row.status === "input_conflict") {
      throw new CheckpointInputConflictError(
        task.id,
        name,
        row.input_fingerprint as string,
        fingerprint as string,
      );
    }
    if (row.status === "conflict") throw new CheckpointConflictError(task.id, name);
    if (row.status !== "saved" && row.status !== "existing") {
      throw new Error(`Unexpected checkpoint status: ${String(row.status)}`);
    }
    writeLog(sink, "debug", "workhorse.task.checkpoint_saved", "Task checkpoint persisted", {
      ...taskSpanAttributes(task),
      "workhorse.queue.name": task.queue,
      "workhorse.checkpoint.name": name,
      "workhorse.checkpoint.status": row.status,
      "workhorse.worker.id": workerId,
    });
    return checkpointRecord<TValue>({ ...row, task_id: task.id, checkpoint_name: name });
  }

  async continueAsNew(task: ClaimedTask, workerId: string, payload: Json): Promise<string> {
    const encoded = encodeStoredJson(payload, `Payload of task type ${task.type}`);
    const result = await queryFencedWrite<{ status: string; successor_task_id: string | null }>(
      this.context.database,
      SQL_STATEMENTS["continue_as_new_v1"],
      [task.id, workerId, task.fenceToken.toString(), encoded],
    );
    const row = expectOneRow(result, "workhorse.continue_as_new_v1");
    if (row.status === "stale") throw new ContinuationLeaseLostError(task.id);
    if (row.status === "limit_exceeded") throw new ContinuationLimitExceededError(task.id);
    if ((row.status === "continued" || row.status === "replayed") && row.successor_task_id) {
      return row.successor_task_id;
    }
    throw new WorkhorseError(`Cannot continue task: ${row.status}`);
  }

  async cooldown(
    task: ClaimedTask,
    workerId: string,
    budgetName: string,
    delayMs: number,
  ): Promise<Date | null> {
    const result = await queryFencedWrite<{ status: string; cooldown_until: Date | string | null }>(
      this.context.database,
      SQL_STATEMENTS["cooldown_v1"],
      [task.id, workerId, task.fenceToken.toString(), budgetName, delayMs],
    );
    const row = expectOneRow(result, "workhorse.cooldown_v1");
    if (row.status === "stale") throw new CooldownLeaseLostError(task.id);
    if (row.status === "not_configured") return null;
    if (row.status !== "applied" || row.cooldown_until === null) {
      throw new Error(`Unexpected cooldown result: ${row.status}`);
    }
    return rowTimestamp(row.cooldown_until, "cooldown_until");
  }

  async getProgress<TValue extends Json = Json>(
    taskId: string,
  ): Promise<TaskProgress<TValue> | null> {
    const result = await this.context.database.query<ProgressRow>(SQL_STATEMENTS["get_progress"], [
      taskId,
    ]);
    const row = result.rows[0];
    return row ? progressRecord<TValue>(row) : null;
  }

  /** Check a progress value before the first statement, and give its JSON text. */
  encodeProgress(task: ClaimedTask, value: Json): string {
    return encodeStoredJson(value, `Progress of task type ${task.type}`);
  }

  /** Replace the progress of a task with a value that {@link encodeProgress} encoded. */
  async updateProgress<TValue extends Json>(
    task: ClaimedTask,
    workerId: string,
    encodedValue: string,
    sink?: WorkerLogSink,
  ): Promise<TaskProgress<TValue>> {
    const result = await queryFencedWrite<UpdateProgressRow>(
      this.context.database,
      SQL_STATEMENTS["update_progress_v1"],
      [task.id, workerId, task.fenceToken.toString(), encodedValue],
    );
    const row = expectOneRow(result, "workhorse.update_progress_v1");
    if (row.status === "stale") throw new ProgressLeaseLostError(task.id);
    if (row.status === "rate_limited") {
      throw new ProgressRateLimitError(task.id, Number(row.retry_after_ms));
    }
    if (row.status !== "updated" && row.status !== "unchanged") {
      throw new Error(`Unexpected progress status: ${String(row.status)}`);
    }
    writeLog(sink, "debug", "workhorse.task.progress_updated", "Task progress persisted", {
      ...taskSpanAttributes(task),
      "workhorse.queue.name": task.queue,
      "workhorse.progress.status": row.status,
      "workhorse.worker.id": workerId,
    });
    return progressRecord<TValue>({ ...row, task_id: task.id });
  }

  async getWait(taskId: string, name: string): Promise<TaskWait | null> {
    validateWaitName(name);
    const result = await this.context.database.query<WaitRow>(SQL_STATEMENTS["get_wait"], [
      taskId,
      name,
    ]);
    const row = result.rows[0];
    return row ? waitRecord(row) : null;
  }

  async listWaits(taskId: string): Promise<TaskWait[]> {
    const result = await this.context.database.query<WaitRow>(SQL_STATEMENTS["list_waits"], [
      taskId,
    ]);
    return result.rows.map(waitRecord);
  }

  async scheduleWait(
    task: ClaimedTask,
    workerId: string,
    name: string,
    request: ScheduleWaitRequest,
    sink?: WorkerLogSink,
  ): Promise<ScheduleWaitResult> {
    validateWaitName(name);
    if (typeof workerId !== "string" || workerId.length === 0) {
      throw new TypeError("Worker ID must be a non-empty string");
    }

    const hasDuration = "durationMs" in request && request.durationMs !== undefined;
    const hasWakeAt = "wakeAt" in request && request.wakeAt !== undefined;
    if (hasDuration === hasWakeAt) {
      throw new TypeError("Exactly one of durationMs or wakeAt is required");
    }

    let durationWire: string | null = null;
    let wakeAtWire: string | null = null;
    if (hasDuration) {
      const durationMs = request.durationMs;
      if (!Number.isSafeInteger(durationMs)) {
        throw new TypeError("Wait durationMs must be a safe integer number of milliseconds");
      }
      if (durationMs < 1 || durationMs > MAX_WAIT_DURATION_MS) {
        throw new RangeError(`Wait durationMs must be between 1 and ${MAX_WAIT_DURATION_MS}`);
      }
      // pg must receive bigint as text so JavaScript never rounds the wire value.
      durationWire = durationMs.toString();
    } else {
      const wakeAt = request.wakeAt;
      if (!(wakeAt instanceof Date) || !Number.isFinite(wakeAt.getTime())) {
        throw new TypeError("Wait wakeAt must be a finite Date");
      }
      if (wakeAt.getTime() - Date.now() > MAX_WAIT_DURATION_MS) {
        throw new RangeError("Wait wakeAt must be no more than 365 days in the future");
      }
      wakeAtWire = wakeAt.toISOString();
    }

    const result = await queryFencedWrite<ScheduleWaitRow>(
      this.context.database,
      SQL_STATEMENTS["schedule_wait_v2"],
      [task.id, workerId, task.fenceToken.toString(), name, durationWire, wakeAtWire],
    );
    const row = expectOneRow(result, "workhorse.schedule_wait_v2");
    if (row.status === "stale") throw new WaitLeaseLostError(task.id, name);
    if (row.status === "conflict") {
      throw new WaitConflictError(task.id, name, waitRecord({ ...row, task_id: task.id }));
    }
    if (row.status === "limit_exceeded") throw new WaitLimitExceededError(task.id);
    if (row.status !== "scheduled" && row.status !== "elapsed") {
      throw new Error(`Unexpected wait status: ${String(row.status)}`);
    }
    writeLog(sink, "info", "workhorse.task.wait_processed", "Durable task wait processed", {
      ...taskSpanAttributes(task),
      "workhorse.queue.name": task.queue,
      "workhorse.wait.name": name,
      "workhorse.wait.status": row.status,
      "workhorse.worker.id": workerId,
    });
    return { status: row.status, wait: waitRecord({ ...row, task_id: task.id }) };
  }
}
