import { CHECKPOINT_INPUT_FINGERPRINT_PATTERN } from "./checkpoint-fingerprint.js";
import { WorkhorseError } from "./errors.js";
import type { CheckpointPermit, CheckpointPermitResult } from "./types.js";

export class CheckpointPermitConflictError extends WorkhorseError {
  readonly reason = "own_budget";

  constructor(
    readonly checkpointName: string,
    readonly budget: string,
    readonly cost: number,
  ) {
    super(`Checkpoint ${checkpointName} cannot charge the task budget ${budget}`);
    this.name = "CheckpointPermitConflictError";
  }
}

export class CheckpointPermitConfigurationError extends WorkhorseError {
  constructor(
    readonly checkpointName: string,
    readonly budget: string,
    readonly cost: number,
    readonly reason: "missing_budget" | "no_rate" | "over_burst",
  ) {
    super(`Checkpoint ${checkpointName} cannot charge ${cost} to budget ${budget}: ${reason}`);
    this.name = "CheckpointPermitConfigurationError";
  }
}

export function checkedPermit(
  name: string,
  operation: unknown,
  permit: CheckpointPermit,
): Required<CheckpointPermit> {
  if (
    typeof name !== "string" ||
    !name ||
    name.includes("\0") ||
    /[\uD800-\uDFFF]/u.test(name) ||
    [...name].length > 200
  ) {
    throw new TypeError(
      "Checkpoint name must contain 1 through 200 Unicode characters without NUL",
    );
  }
  if (typeof operation !== "function")
    throw new TypeError("Checkpoint operation must be a function");
  if (!permit || typeof permit !== "object" || Array.isArray(permit))
    throw new TypeError("Checkpoint permit must be an object");
  const { budget, cost = 1 } = permit;
  if (
    typeof budget !== "string" ||
    !budget ||
    budget.includes("\0") ||
    /[\uD800-\uDFFF]/u.test(budget) ||
    Buffer.byteLength(budget) > 256
  ) {
    throw new TypeError("Budget name must contain 1 through 256 UTF-8 bytes without NUL");
  }
  if (!Number.isSafeInteger(cost) || cost < 1 || cost > 1_000_000) {
    throw new RangeError("Checkpoint permit cost must be an integer from 1 through 1000000");
  }
  return { budget, cost };
}

export function checkPermitResult(
  result: CheckpointPermitResult,
  taskId: string,
  name: string,
  fingerprint: string | null,
  suspend: boolean,
): void {
  switch (result.status) {
    case "existing":
    case "input_conflict": {
      const stored = result.checkpoint;
      const digest = stored.inputFingerprint;
      const conflict = fingerprint !== null && digest !== null && digest !== fingerprint;
      if (
        stored.taskId === taskId &&
        stored.name === name &&
        stored.value !== undefined &&
        Number.isSafeInteger(stored.attempt) &&
        stored.attempt > 0 &&
        typeof stored.fenceToken === "bigint" &&
        stored.fenceToken > 0n &&
        typeof stored.workerId === "string" &&
        stored.workerId.length > 0 &&
        stored.createdAt instanceof Date &&
        Number.isFinite(stored.createdAt.getTime()) &&
        (digest === null ||
          (typeof digest === "string" && CHECKPOINT_INPUT_FINGERPRINT_PATTERN.test(digest))) &&
        conflict === (result.status === "input_conflict")
      )
        return;
      break;
    }
    case "granted":
    case "own_budget":
    case "missing_budget":
    case "no_rate":
    case "over_burst":
    case "stale":
    case "scheduled":
    case "denied":
      if (
        !("checkpoint" in result) &&
        !(result.status === "scheduled" && !suspend) &&
        !(result.status === "denied" && suspend)
      )
        return;
  }
  throw new WorkhorseError("Invalid checkpoint permit decision");
}
