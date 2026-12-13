import { SQL_STATEMENTS } from "./sql-catalogue.generated.js";
import { queryFencedWrite } from "./fenced-write.js";
import { expectOneRow, WorkhorseError } from "../errors.js";
import { logInfo } from "../telemetry.js";
import { MAX_EXTERNAL_WAITS_PER_TASK, type ClaimedTask, type Json } from "../types.js";
import {
  encodeExternalWaitValue,
  externalWaitCursor,
  externalWaitRecord,
  type ExternalWaitDeliveryRequest,
  type ExternalWaitCursor,
  type ExternalWaitQuery,
  type ExternalWaitOptions,
  type ExternalWaitRecord,
  type ExternalWaitRow,
  validateExternalWaitDeliveryRequest,
  validateExternalWaitListOptions,
  validateExternalWaitName,
  validateExternalWaitOptions,
} from "./external-waits.js";
import { QueueModule } from "./module-context.js";

export type WaitForSignalStatus = "waiting" | "delivered";

export interface WaitForSignalResult<TPayload extends Json = Json> {
  status: WaitForSignalStatus;
  payload: TPayload | null;
}

export type SendSignalRequest = ExternalWaitDeliveryRequest;

export type InboxSignalStatus = "accepted" | "duplicate" | "stale" | "not_found" | "limit_exceeded";

export type SignalDeliveryStatus =
  | "delivered"
  | "duplicate"
  | "not_waiting"
  | "already_delivered"
  | "stale"
  | "not_found";

export interface SignalDeliveryResult<TPayload extends Json = Json> {
  status: SignalDeliveryStatus;
  taskId: string;
  name: string;
  payload: TPayload | null;
  deliveredAt: Date | null;
  deliveredBy: string | null;
}

/** @deprecated Renamed to {@link SignalDeliveryStatus}. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export type SendSignalStatus = SignalDeliveryStatus;

/** @deprecated Renamed to {@link SignalDeliveryResult}. The name stays through the 1.x line. It can go at the first contract step of the 2.x line. */
export type SendSignalResult<TPayload extends Json = Json> = SignalDeliveryResult<TPayload>;

export type SignalWait = ExternalWaitRecord;

export interface SignalWaitPage {
  items: SignalWait[];
  nextCursor: ExternalWaitCursor | null;
}

type WaitForSignalRow = {
  status: WaitForSignalStatus | "already_waiting" | "stale" | "limit_exceeded";
  payload: Json | null;
};

type SendSignalRow = {
  status: SignalDeliveryStatus | "conflict";
  payload: Json | null;
  delivered_at: Date | string | null;
  delivered_by: string | null;
};

export class SignalWaitLeaseLostError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly waitName: string,
  ) {
    super(
      `Signal wait ${waitName} for task ${taskId} cannot be recorded because the lease is stale or expired`,
    );
    this.name = "SignalWaitLeaseLostError";
  }
}

export class SignalWaitConflictError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly waitName: string,
  ) {
    super(`Signal wait ${waitName} for task ${taskId} is already waiting for delivery`);
    this.name = "SignalWaitConflictError";
  }
}

export class SignalWaitLimitExceededError extends WorkhorseError {
  constructor(readonly taskId: string) {
    super(`Task ${taskId} already has the maximum of ${MAX_EXTERNAL_WAITS_PER_TASK} signal waits`);
    this.name = "SignalWaitLimitExceededError";
  }
}

const retainedDeliveries = new WeakMap<
  SignalIdempotencyConflictError,
  Pick<SignalDeliveryResult, "payload" | "deliveredAt" | "deliveredBy">
>();

export class SignalIdempotencyConflictError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly waitName: string,
  ) {
    super(
      `Signal ${waitName} for task ${taskId} received a different request for a retained idempotency key`,
    );
    this.name = "SignalIdempotencyConflictError";
  }

  static retainedDelivery(error: SignalIdempotencyConflictError) {
    return retainedDeliveries.get(error);
  }
}

export class SignalReceiveConflictError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly mailbox: string,
    readonly receiveId: string,
  ) {
    super(
      `Signal receive ${receiveId} conflicts with the handler version, signal mode or mailbox ${mailbox} for task ${taskId}`,
    );
    this.name = "SignalReceiveConflictError";
  }
}

/** Owns durable named signal waits and idempotent external delivery. */
export class SignalsModule extends QueueModule {
  async listSignalWaits(options: ExternalWaitQuery = {}): Promise<SignalWaitPage> {
    const { limit, cursor } = validateExternalWaitListOptions(options);
    const result = await this.context.database.query<ExternalWaitRow>(
      SQL_STATEMENTS["dashboard_signal_wait_v1"],
      [limit + 1, cursor?.createdAt ?? null, cursor?.taskId ?? null, cursor?.name ?? null],
    );
    const pageRows = result.rows.slice(0, limit);
    return {
      items: pageRows.map(externalWaitRecord),
      nextCursor:
        result.rows.length > limit ? externalWaitCursor(pageRows[pageRows.length - 1]!) : null,
    };
  }

  async waitForSignal<TPayload extends Json = Json>(
    task: ClaimedTask,
    workerId: string,
    name: string,
    options: ExternalWaitOptions = {},
    receiveId?: string,
  ): Promise<WaitForSignalResult<TPayload>> {
    validateExternalWaitName(name, "Signal");
    if (typeof workerId !== "string" || workerId.length === 0) {
      throw new TypeError("Worker ID must be a non-empty string");
    }
    const statement = receiveId === undefined ? "wait_for_signal_v1" : "receive_signal_v1";
    const result = await queryFencedWrite<WaitForSignalRow | { status: "conflict" }>(
      this.context.database,
      SQL_STATEMENTS[statement],
      [
        task.id,
        workerId,
        task.fenceToken.toString(),
        name,
        ...(receiveId === undefined ? [] : [receiveId]),
        validateExternalWaitOptions(options),
      ],
    );
    const row = expectOneRow(result, `workhorse.${statement}`);
    if (row.status === "conflict") throw new SignalReceiveConflictError(task.id, name, receiveId!);
    if (row.status === "already_waiting") throw new SignalWaitConflictError(task.id, name);
    if (row.status === "stale") throw new SignalWaitLeaseLostError(task.id, name);
    if (row.status === "limit_exceeded") throw new SignalWaitLimitExceededError(task.id);
    if (row.status !== "waiting" && row.status !== "delivered") {
      throw new Error(`Unexpected signal wait status: ${String(row.status)}`);
    }
    return { status: row.status, payload: row.payload as TPayload | null };
  }

  /** Check a signal before the first statement, and give the JSON text of its payload. */
  encodeSignal(taskId: string, name: string, payload: Json, request: SendSignalRequest): string {
    validateExternalWaitName(name, "Signal");
    validateExternalWaitDeliveryRequest(request, "Signal");
    return encodeExternalWaitValue(payload, "Signal payload", `task ${taskId}`);
  }

  async sendInboxSignal(
    taskId: string,
    name: string,
    encodedPayload: string,
    request: SendSignalRequest,
    expectedHandlerVersion: string,
  ): Promise<InboxSignalStatus> {
    const result = await this.context.database.query<{ status: InboxSignalStatus | "conflict" }>(
      SQL_STATEMENTS["send_inbox_signal_v1"],
      [
        taskId,
        name,
        encodedPayload,
        request.idempotencyKey,
        request.requestedBy,
        expectedHandlerVersion,
      ],
    );
    const { status } = expectOneRow(result, "workhorse.send_inbox_signal_v1");
    if (status === "conflict") throw new SignalIdempotencyConflictError(taskId, name);
    if (!["accepted", "duplicate", "stale", "not_found", "limit_exceeded"].includes(status)) {
      throw new WorkhorseError(`Unexpected inbox signal status: ${status}`);
    }
    logInfo("workhorse.task.signal_processed", "Task signal processed", {
      "workhorse.task.id": taskId,
      "workhorse.signal.name": name,
      "workhorse.signal.status": status,
    });
    return status;
  }

  /** Send a signal whose payload {@link encodeSignal} checked and encoded. */
  async sendSignal<TPayload extends Json>(
    taskId: string,
    name: string,
    encodedPayload: string,
    request: SendSignalRequest,
  ): Promise<SignalDeliveryResult<TPayload>> {
    const result = await this.context.database.query<SendSignalRow>(
      SQL_STATEMENTS["send_signal_v2"],
      [taskId, name, encodedPayload, request.idempotencyKey, request.requestedBy],
    );
    const row = expectOneRow(result, "workhorse.send_signal_v2");
    const delivery = {
      payload: row.payload as TPayload | null,
      deliveredAt: row.delivered_at === null ? null : new Date(row.delivered_at),
      deliveredBy: row.delivered_by,
    };
    if (row.status === "conflict") {
      const error = new SignalIdempotencyConflictError(taskId, name);
      retainedDeliveries.set(error, delivery);
      throw error;
    }
    logInfo("workhorse.task.signal_processed", "Task signal processed", {
      "workhorse.task.id": taskId,
      "workhorse.signal.name": name,
      "workhorse.signal.status": row.status,
    });
    return {
      status: row.status,
      taskId,
      name,
      ...delivery,
    };
  }
}
