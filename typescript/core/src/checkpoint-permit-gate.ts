import { addAbortListener } from "node:events";
import {
  CheckpointPermitConfigurationError,
  CheckpointPermitConflictError,
  checkPermitResult,
} from "./checkpoint-permit.js";
import {
  CheckpointInputConflictError,
  CheckpointLeaseLostError,
} from "./queue/checkpoints-progress-waits.js";
import type { WorkerLogSink } from "./stdout-log.js";
import type { TaskAttempt } from "./task-attempt.js";
import { taskSpanAttributes } from "./telemetry.js";
import type { CheckpointPermit, CheckpointPermitResult, TaskCheckpoint } from "./types.js";
import type { WorkerQueueApi } from "./worker.js";

export class CheckpointPermitGate {
  private turn = Promise.resolve();
  private outstanding = 0;
  private notify?: () => void;
  private readonly waiters = new Set<(reason: unknown) => void>();
  private readonly abortListener: Disposable;
  private closed = false;
  private decision?: Promise<CheckpointPermitResult>;
  failure?: { error: unknown; stale: boolean };
  scheduled = false;

  constructor(
    private readonly attempt: TaskAttempt,
    private readonly sink: WorkerLogSink,
  ) {
    this.abortListener = addAbortListener(attempt.signal, () => this.wake());
  }

  private wake(): void {
    const reason: unknown =
      this.attempt.signal.reason ?? this.failure?.error ?? new Error("Checkpoint activation ended");
    for (const reject of this.waiters) reject(reason);
    this.waiters.clear();
  }

  requireActive(): void {
    this.attempt.requireLease();
    if (this.failure) throw this.failure.error;
    if (this.closed) throw new Error("Checkpoint activation ended");
  }

  requireReturned(): void {
    this.attempt.requireSettlementLease();
    if (this.failure?.stale) throw this.failure.error;
    if (this.closed) throw new Error("Checkpoint activation ended");
  }

  async wait<T>(work: Promise<T>): Promise<T> {
    this.requireActive();
    let stop!: (reason: unknown) => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    this.waiters.add(stop);
    try {
      return await Promise.race([work, stopped]);
    } finally {
      this.waiters.delete(stop);
      this.requireActive();
    }
  }

  async finish(): Promise<void> {
    this.closed = true;
    this.wake();
    this.abortListener[Symbol.dispose]();
    if (this.decision) await this.decision.catch(() => undefined);
  }

  private fail(error: unknown): never {
    this.failure ??= { error, stale: false };
    this.wake();
    throw error;
  }

  stale(error: CheckpointLeaseLostError): never {
    this.failure = { error, stale: true };
    this.attempt.markStaleCheckpoint(error);
    throw error;
  }

  private async decide(
    queue: WorkerQueueApi,
    workerId: string,
    name: string,
    fingerprint: string | null,
    { budget, cost }: Required<CheckpointPermit>,
  ): Promise<CheckpointPermitResult> {
    const { task } = this.attempt;
    const suspend = this.outstanding === 0;
    let result: CheckpointPermitResult;
    if (!queue.checkpointPermit)
      throw new TypeError("This worker queue does not support checkpoint permits");
    try {
      result = await queue.checkpointPermit(
        task,
        workerId,
        name,
        fingerprint,
        budget,
        cost,
        suspend,
      );
      checkPermitResult(result, task.id, name, fingerprint, suspend);
    } catch (error) {
      return this.fail(error);
    }
    if (result.status === "denied") return result;
    this.sink.debug("workhorse.task.checkpoint_permit", "Checkpoint permit decided", {
      ...taskSpanAttributes(task),
      "workhorse.queue.name": task.queue,
      "workhorse.worker.id": workerId,
      "workhorse.checkpoint.name": name,
      "workhorse.budget.name": budget,
      "workhorse.checkpoint.permit.cost": cost,
      "workhorse.operation.status": result.status,
    });
    if (result.status === "scheduled") {
      this.scheduled = true;
      this.attempt.suspend("suspended_for_wait");
    }
    if (result.status === "stale") this.stale(new CheckpointLeaseLostError(task.id, name));
    return result;
  }

  async run(
    queue: WorkerQueueApi,
    workerId: string,
    name: string,
    fingerprint: string | null,
    permit: Required<CheckpointPermit>,
    execute: () => Promise<TaskCheckpoint>,
  ): Promise<TaskCheckpoint> {
    const previous = this.turn;
    let release!: () => void;
    this.turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await this.wait(previous);
      for (;;) {
        this.requireActive();
        this.decision = this.decide(queue, workerId, name, fingerprint, permit);
        let result: CheckpointPermitResult;
        try {
          result = await this.decision;
        } finally {
          this.decision = undefined;
        }
        this.requireActive();
        switch (result.status) {
          case "existing":
            return result.checkpoint;
          case "input_conflict":
            throw new CheckpointInputConflictError(
              this.attempt.task.id,
              name,
              result.checkpoint.inputFingerprint!,
              fingerprint!,
            );
          case "own_budget":
            throw new CheckpointPermitConflictError(name, permit.budget, permit.cost);
          case "missing_budget":
          case "no_rate":
          case "over_burst":
            throw new CheckpointPermitConfigurationError(
              name,
              permit.budget,
              permit.cost,
              result.status,
            );
          case "denied":
            while (this.outstanding !== 0) {
              await this.wait(
                new Promise<void>((resolve) => {
                  this.notify = resolve;
                }),
              );
            }
            continue;
          case "granted":
            this.outstanding += 1;
            break;
          default:
            throw new Error("Unexpected checkpoint permit decision");
        }
        break;
      }
    } finally {
      release();
    }
    try {
      this.requireActive();
      const checkpoint = await execute();
      this.requireReturned();
      return checkpoint;
    } finally {
      this.outstanding -= 1;
      this.notify?.();
      this.notify = undefined;
    }
  }
}
