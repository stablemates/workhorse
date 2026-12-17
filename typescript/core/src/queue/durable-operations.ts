import { WorkhorseError } from "../errors.js";
import type { Json } from "../types.js";

/** A cleanup task. Use a stable reversal key distinct from the key of the original effect. */
export interface CompensationRequest {
  queue: string;
  type: string;
  payload: Json;
  handlerVersion?: string;
}

export interface CompensationRegistration {
  status: "registered" | "existing" | "conflict" | "stale" | "unsupported" | "full";
  position: number | null;
}

export interface CheckpointRetryResult {
  status:
    | "execute"
    | "existing"
    | "scheduled"
    | "exhausted"
    | "input_conflict"
    | "policy_conflict"
    | "not_started"
    | "in_flight"
    | "limit_exceeded"
    | "unsupported"
    | "stale";
  starts: number | null;
  checkpointValue: Json;
  waitName: string | null;
}

/** The state that the handler explicitly published for the current claim. */
export interface PublishedTaskState<TState extends Json = Json> {
  state: TState;
  revision: number;
}

export type PublishTaskStateStatus = "published" | "stale" | "invalid" | "conflict";

export interface TaskUpdateReceipt<TResult extends Json = Json> {
  status: "pending" | "applied" | "rejected" | "closed";
  result: TResult | null;
  reason: "canceled" | "failed" | "finished" | null;
}

export type RequestTaskUpdateStatus =
  | TaskUpdateReceipt["status"]
  | "conflict"
  | "unavailable"
  | "invalid"
  | "full"
  | "stale"
  | "limit_exceeded"
  | "not_found";

/** The request ID and actor come from the receipt, not from the untrusted input. */
export interface TaskUpdateDelivery<TInput extends Json = Json> {
  status: "delivered" | "applied" | "rejected";
  requestId: string;
  actor: string;
  input: TInput;
}

export type ReceiveTaskUpdateResult<TInput extends Json = Json> =
  | TaskUpdateDelivery<TInput>
  | {
      status:
        | "waiting"
        | "already_waiting"
        | "stale"
        | "conflict"
        | "unavailable"
        | "out_of_order"
        | "full"
        | "limit_exceeded";
    };

/** Apply the new state and result together, or reject without changing the state. */
export type TaskUpdateDecision =
  | { decision: "applied"; state: Json; result: Json }
  | { decision: "rejected"; state?: never; result: Json };

export type AcknowledgeTaskUpdateStatus =
  | TaskUpdateDecision["decision"]
  | "stale"
  | "invalid"
  | "not_delivered"
  | "conflict";

/** PostgreSQL refused a durable handler operation. The status identifies the refusal. */
export class DurableOperationError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly operation: string,
    readonly status: string,
  ) {
    super(`${operation} for task ${taskId} returned ${status}`);
    this.name = "DurableOperationError";
  }
}

export function validateCheckpointRetry(maxStarts: number, delayMs: number): void {
  if (!Number.isInteger(maxStarts) || maxStarts < 1 || maxStarts > 100)
    throw new RangeError("Checkpoint maxStarts must be an integer from 1 through 100");
  if (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 31_536_000_000)
    throw new RangeError("Checkpoint delayMs must be an integer from 1 through 31536000000");
}
