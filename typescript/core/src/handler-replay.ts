import { canonicalText, checkpointInputFingerprint } from "./checkpoint-fingerprint.js";
import { checkedPermit } from "./checkpoint-permit.js";
import { WorkhorseError } from "./errors.js";
import { omitVersionedOperations } from "./handler-context.js";
import {
  DurableOperationError,
  validateCheckpointRetry,
  type CompensationRequest,
  type PublishedTaskState,
  type TaskUpdateDelivery,
} from "./queue/durable-operations.js";
import { checkedCopy } from "./queue/stored-json.js";
import { childOptionsForComparison, childSetForComparison } from "./queue/budget-cost.js";
import {
  ChildLimitExceededError,
  validateChildJoin,
  validateChildName,
  validateChildSetOptions,
} from "./queue/child-tasks.js";
import type {
  CheckpointOptions,
  ChildOutcome,
  ChildOutcomes,
  ChildTaskRequest,
  NamedChildTaskOptions,
  NamedChildTaskRequest,
  ClaimedTask,
  Json,
  TaskCheckpoint,
  TaskProgress,
  TaskWait,
} from "./types.js";
import type { Handler, VersionedHandler, VersionedHandlerContext } from "./worker.js";

/** The kind of a named durable boundary. Each kind has its own names. */
export type DurableKind = "checkpoint" | "wait" | "signal" | "receive" | "humanWait" | "child";

/** One named durable boundary of a task. */
export interface DurableName {
  kind: DurableKind;
  name: string;
  joinName?: string;
}

export type VersionedDurableKind =
  | DurableKind
  | "checkpointRetry"
  | "compensation"
  | "update"
  | "publication";

export interface VersionedDurableName extends Omit<DurableName, "kind"> {
  kind: VersionedDurableKind;
}

/**
 * A stored checkpoint. `inputFingerprint` is the stored fingerprint of the input, as
 * `TaskCheckpoint.inputFingerprint` reads it. Omit it for a checkpoint saved without an input.
 */
export interface DurableStateCheckpoint {
  value: Json;
  inputFingerprint?: string;
}

/**
 * A stored timer wait. `wakeAt` is the durable target as an ISO 8601 string. `pending` marks the
 * wait on which the task is suspended now.
 */
export type DurableStateWait =
  | { mode: "relative"; durationMs: number; wakeAt: string; pending?: boolean }
  | { mode: "absolute"; wakeAt: string; pending?: boolean };

/** A stored signal wait: the delivered payload, or a wait that has no delivery yet. */
export type DurableStateSignal = { payload: Json } | { pending: true };

/** A stored human decision: its context and the result, or a decision that has no result yet. */
export type DurableStateHumanWait =
  | { context: Json; result: Json }
  | { context: Json; pending: true };

/**
 * A stored child. `payload` and `options` are the request in JSON form. `set` is the join mode of
 * a child that `runChildren` (`settled`) or `runChildrenAll` (`all_success`) created. It is absent
 * for a child of `runChild`. A child without an `outcome` is not terminal, so the task is
 * suspended on it.
 */
export interface DurableStateChild {
  type: string;
  payload: Json;
  options?: Json;
  set?: "settled" | "all_success";
  outcome?: ChildOutcome;
}

/**
 * The stored durable state of one task, as a plain JSON value. Each record is keyed by name. A
 * test writes it by hand or loads it from a fixture file.
 */
export interface DurableState {
  checkpoints?: Record<string, DurableStateCheckpoint>;
  waits?: Record<string, DurableStateWait>;
  signals?: Record<string, DurableStateSignal>;
  receives?: Record<string, DurableStateSignal & { mailbox: string }>;
  humanWaits?: Record<string, DurableStateHumanWait>;
  children?: Record<string, DurableStateChild>;
  childJoins?: readonly { joinName: string; children: Record<string, DurableStateChild> }[];
}

export interface VersionedDurableState extends DurableState {
  /** The policy of each retrying checkpoint. Put its saved result in `checkpoints`. */
  checkpointRetries?: Record<
    string,
    { inputFingerprint: string; maxStarts: number; delayMs: number; pending?: boolean }
  >;
  compensations?: Record<
    string,
    { inputFingerprint: string; cleanup: CompensationRequest; position: number }
  >;
  taskState?: PublishedTaskState & { initial: Json };
  updates?: Record<string, TaskUpdateDelivery | { pending: true }>;
}

export interface ReplayHandlerOptions {
  /**
   * Names that the new code adds on purpose before a stored name, for example a version
   * checkpoint. The replay reports them as new and does not fail on them.
   */
  allowNew?: readonly string[];
  /** Fields of the claimed task that the handler sees. The replay supplies the others. */
  task?: Partial<Omit<ClaimedTask, "payload">>;
}

/** The names that a replay saw, in the order the handler first asked for each one. */
export interface HandlerReplayNames<TName = DurableName> {
  /** Stored names that the handler asked for. */
  replayed: TName[];
  /** Names that the state does not hold. */
  new: TName[];
  /** Stored names that the handler did not ask for. */
  unused: TName[];
}

/** The result of a replay that found no problem. */
export interface HandlerReplayReport<
  TResult extends Json = Json,
  TName = DurableName,
> extends HandlerReplayNames<TName> {
  /**
   * `completed` when the handler returned. `suspended` when it reached a stored pending boundary
   * or a new wait or child, where a live task suspends.
   *
   * A handler that returns no value completes with the result `null`, as on a live worker
   * (ADR 0119).
   */
  outcome: { status: "completed"; result: TResult } | { status: "suspended"; at: TName };
}

/**
 * Why a replay failed. `new_before_stored`: the handler asked for a new name while the state held
 * a name that it had not asked for. `conflict`: the request differs from the stored request.
 */
export interface HandlerReplayProblem<TName = DurableName> {
  reason: "new_before_stored" | "conflict";
  at: TName;
}

/** Raised when new handler code does not match the stored durable state of a task. */
export class HandlerReplayError extends WorkhorseError {
  constructor(
    readonly problem: HandlerReplayProblem,
    readonly names: HandlerReplayNames,
    detail: string,
  ) {
    super(
      `Handler replay failed at ${problem.at.kind} ${JSON.stringify(problem.at.name)}: ${detail}`,
    );
    this.name = "HandlerReplayError";
  }
}

export class VersionedHandlerReplayError extends WorkhorseError {
  constructor(
    readonly problem: HandlerReplayProblem<VersionedDurableName>,
    readonly names: HandlerReplayNames<VersionedDurableName>,
    detail: string,
  ) {
    super(
      `Handler replay failed at ${problem.at.kind} ${JSON.stringify(problem.at.name)}: ${detail}`,
    );
    this.name = "VersionedHandlerReplayError";
  }
}

class ReplaySuspension {
  constructor(readonly at: VersionedDurableName) {}
}

type ReplayKind = Exclude<VersionedDurableKind, "publication">;

const KINDS: readonly ReplayKind[] = [
  "checkpoint",
  "checkpointRetry",
  "compensation",
  "update",
  "wait",
  "signal",
  "receive",
  "humanWait",
  "child",
];
const STATE_FIELDS = {
  checkpoint: "checkpoints",
  checkpointRetry: "checkpointRetries",
  compensation: "compensations",
  update: "updates",
  wait: "waits",
  signal: "signals",
  receive: "receives",
  humanWait: "humanWaits",
  child: "children",
} as const satisfies Record<ReplayKind, keyof VersionedDurableState>;

function originalName(at: VersionedDurableName): DurableName {
  const { kind } = at;
  if (
    kind === "checkpointRetry" ||
    kind === "compensation" ||
    kind === "update" ||
    kind === "publication"
  )
    throw new TypeError("Use replayVersionedHandler for versioned task operations");
  return { ...at, kind };
}

function originalNames(names: HandlerReplayNames<VersionedDurableName>): HandlerReplayNames {
  return {
    replayed: names.replayed.map(originalName),
    new: names.new.map(originalName),
    unused: names.unused.map(originalName),
  };
}

export async function replayHandler<TPayload extends Json, TResult extends Json>(
  handler: Handler<TPayload, TResult>,
  payload: TPayload,
  state: DurableState,
  options: ReplayHandlerOptions = {},
): Promise<HandlerReplayReport<TResult>> {
  if (
    "checkpointRetries" in state ||
    "compensations" in state ||
    "taskState" in state ||
    "updates" in state
  )
    throw new TypeError("Use replayVersionedHandler for versioned task operations");
  const report = await runReplay(handler, payload, state, options, false);
  const outcome = report.outcome;
  return {
    ...originalNames(report),
    outcome:
      outcome.status === "completed"
        ? outcome
        : { status: "suspended", at: originalName(outcome.at) },
  };
}

/**
 * Run a handler against the stored durable state of one task, without a database or a worker.
 *
 * The replay returns each stored value as a live worker does. It runs the operation of a new
 * ordinary checkpoint, and it stops where a live task suspends. A retrying checkpoint needs a
 * stored result or a pending retry. Replay cannot reserve a start. It fails with {@link VersionedHandlerReplayError}
 * when the handler asks for a new name before every stored name, or when a request conflicts
 * with the stored request. An error that the handler throws reaches the caller unchanged.
 */
export async function replayVersionedHandler<TPayload extends Json, TResult extends Json>(
  handler: VersionedHandler<TPayload, TResult>,
  payload: TPayload,
  state: VersionedDurableState,
  options: ReplayHandlerOptions = {},
): Promise<HandlerReplayReport<TResult, VersionedDurableName>> {
  return runReplay(handler, payload, state, options, true);
}

async function runReplay<TPayload extends Json, TResult extends Json>(
  handler: VersionedHandler<TPayload, TResult>,
  payload: TPayload,
  state: VersionedDurableState,
  options: ReplayHandlerOptions,
  versioned: boolean,
): Promise<HandlerReplayReport<TResult, VersionedDurableName>> {
  const replay = new Replay(state, options.allowNew ?? [], versioned);
  const task: ClaimedTask<TPayload> = {
    id: "replay",
    queue: "default",
    type: "replay",
    priority: 0,
    contractVersion: null,
    resultMaxBytes: 1_048_576,
    redactErrorDetails: false,
    traceContext: null,
    attempt: 1,
    maxAttempts: 1,
    retryPolicy: null,
    deadlineAt: null,
    executionTimeoutMs: null,
    attemptTimeoutAt: null,
    fenceToken: 1n,
    leaseExpiresAt: new Date(8_640_000_000_000_000),
    ...options.task,
    payload,
  };
  let result: TResult | null = null;
  let thrown: unknown;
  let failed = false;
  try {
    // A handler that returns no value completes with the result null, as on a live worker.
    const context = replay.context(task);
    if (!versioned) omitVersionedOperations(context);
    result = (await handler(payload, context)) ?? null;
  } catch (error) {
    failed = true;
    thrown = error;
  }
  replay.throwProblem();
  if (replay.suspendedAt !== undefined) {
    return { ...replay.names(), outcome: { status: "suspended", at: replay.suspendedAt } };
  }
  if (failed) throw thrown;
  return { ...replay.names(), outcome: { status: "completed", result: result as TResult } };
}

class Replay {
  private readonly seen = new Map<VersionedDurableKind, Set<string>>(
    KINDS.map((kind) => [kind, new Set()]),
  );
  private readonly replayed: VersionedDurableName[] = [];
  private readonly added: VersionedDurableName[] = [];
  private readonly newCheckpoints = new Map<string, { value: Json; fingerprint: string | null }>();
  // The first request for each name in this replay. A live handler compares an overlapping call
  // with the call in flight, in the same form as these values.
  private readonly childRequests = new Map<string | undefined, string>();
  private lastRequestedJoin: string | undefined;
  private pendingEmptySet: ChildJoinMode | undefined;
  private childCount = 0;
  private readonly humanContexts = new Map<string, string>();
  private readonly receiveMailboxes = new Map<string, string>();
  private progress: TaskProgress | null = null;
  private problem:
    | { problem: HandlerReplayProblem<VersionedDurableName>; detail: string }
    | undefined;
  suspendedAt: VersionedDurableName | undefined;

  constructor(
    private readonly state: VersionedDurableState,
    private readonly allowNew: readonly string[],
    private readonly versioned: boolean,
  ) {}

  private stored<TKind extends ReplayKind>(
    kind: TKind,
    name: string,
    joinName?: string,
  ): NonNullable<VersionedDurableState[(typeof STATE_FIELDS)[TKind]]>[string] | undefined {
    const record =
      joinName === undefined
        ? this.state[STATE_FIELDS[kind]]
        : this.state.childJoins?.find((join) => join.joinName === joinName)?.children;
    if (record === undefined || !Object.hasOwn(record, name)) return undefined;
    return record[name] as NonNullable<VersionedDurableState[(typeof STATE_FIELDS)[TKind]]>[string];
  }

  private storedNames(): VersionedDurableName[] {
    const names: VersionedDurableName[] = KINDS.flatMap((kind) =>
      Object.keys(this.state[STATE_FIELDS[kind]] ?? {}).map((name) => ({ kind, name })),
    );
    for (const { joinName, children } of this.state.childJoins ?? []) {
      for (const name of Object.keys(children)) names.push(childName(name, joinName));
    }
    return names;
  }

  names(): HandlerReplayNames<VersionedDurableName> {
    return {
      replayed: [...this.replayed],
      new: [...this.added],
      unused: this.storedNames().filter((at) => !this.seen.get(at.kind)?.has(nameKey(at))),
    };
  }

  throwProblem(): void {
    if (this.problem) throw this.problemError(this.problem);
  }

  private problemError(problem: {
    problem: HandlerReplayProblem<VersionedDurableName>;
    detail: string;
  }): HandlerReplayError | VersionedHandlerReplayError {
    if (!this.versioned)
      return new HandlerReplayError(
        { reason: problem.problem.reason, at: originalName(problem.problem.at) },
        originalNames(this.names()),
        problem.detail,
      );
    return new VersionedHandlerReplayError(problem.problem, this.names(), problem.detail);
  }

  private fail(
    reason: HandlerReplayProblem["reason"],
    at: VersionedDurableName,
    detail: string,
  ): never {
    this.problem ??= { problem: { reason, at }, detail };
    throw this.problemError(this.problem);
  }

  private suspend(at: VersionedDurableName): never {
    this.suspendedAt ??= at;
    throw new ReplaySuspension(at);
  }

  private stop(): void {
    this.throwProblem();
    if (this.suspendedAt !== undefined) throw new ReplaySuspension(this.suspendedAt);
  }

  /** Record that the handler asked for a name, and return whether the state holds it. */
  private ask(kind: ReplayKind, name: string, joinName?: string): boolean {
    this.stop();
    const at = joinName === undefined ? { kind, name } : childName(name, joinName);
    const isStored = this.stored(kind, name, joinName) !== undefined;
    const seen = this.seen.get(kind) as Set<string>;
    const key = nameKey(at);
    if (seen.has(key)) return isStored;
    seen.add(key);
    if (isStored) {
      this.replayed.push(at);
      return true;
    }
    this.added.push(at);
    if (!this.allowNew.includes(name)) {
      const waiting = this.names().unused[0];
      if (waiting !== undefined) {
        this.fail(
          "new_before_stored",
          at,
          `the state does not hold this name, and it still holds ${waiting.kind} ${JSON.stringify(waiting.name)}, which the handler has not asked for`,
        );
      }
    }
    return false;
  }

  /** Read a stored name without recording a new one, as a read writes nothing. */
  private read(kind: DurableKind, name: string): void {
    this.stop();
    if (this.stored(kind, name) === undefined) return;
    const seen = this.seen.get(kind) as Set<string>;
    if (seen.has(name)) return;
    seen.add(name);
    this.replayed.push({ kind, name });
  }

  context<TPayload extends Json>(task: ClaimedTask<TPayload>): VersionedHandlerContext<TPayload> {
    const checkpointRow = <TValue extends Json>(
      name: string,
      value: Json,
      inputFingerprint: string | null,
    ): TaskCheckpoint<TValue> => ({
      taskId: task.id,
      name,
      value: value as TValue,
      attempt: task.attempt,
      fenceToken: task.fenceToken,
      workerId: "replay",
      createdAt: new Date(0),
      inputFingerprint,
    });
    const retrying = new Set<string>();
    const inFlightCheckpoints = new Map<
      string,
      { execution: Promise<Json>; fingerprint: string | null }
    >();
    let pendingJoin: { request: string; execution: Promise<Record<string, Json>> } | undefined;
    const namedJoin = async (
      joinName: string,
      members: readonly NamedChildTaskRequest[],
      mode?: ChildJoinMode,
    ): Promise<Record<string, Json>> => {
      validateChildJoin(joinName, members);
      const children = validateChildSetOptions(members, joinName);
      const request = toJson({ joinName, children: childSetForComparison(children), mode });
      if (pendingJoin) {
        if (pendingJoin.request !== request) {
          this.fail(
            "conflict",
            childName(children[0]!.name, joinName),
            "another join is in flight",
          );
        }
        return pendingJoin.execution;
      }
      const execution = (async () => this.childSet(children, mode, task.id, joinName))();
      pendingJoin = { request, execution };
      try {
        return await execution;
      } finally {
        pendingJoin = undefined;
      }
    };
    // As in a live handler, inputs are compared only when both sides carry a fingerprint.
    const checkInput = (
      name: string,
      stored: string | null | undefined,
      requested: string | null,
      source: string,
    ): void => {
      if (stored == null || requested === null || stored === requested) return;
      this.fail(
        "conflict",
        { kind: "checkpoint", name },
        `the checkpoint input differs from the input of ${source}`,
      );
    };
    const compensations = new Map(Object.entries(this.state.compensations ?? {}));
    let publication = this.state.taskState;
    let published = false;
    const deliveries = new Map<string, TaskUpdateDelivery>();
    const undecided = new Set(
      Object.entries(this.state.updates ?? {})
        .filter(([, entry]) => "status" in entry && entry.status === "delivered")
        .map(([name]) => name),
    );
    const decisions = new Map<string, string>();
    return {
      task,
      registerCompensation: async (name, input, cleanup) => {
        this.ask("compensation", name);
        const at: VersionedDurableName = { kind: "compensation", name };
        const inputFingerprint = checkpointInputFingerprint(input);
        const existing = compensations.get(name);
        if (existing) {
          if (
            existing.inputFingerprint !== inputFingerprint ||
            !sameJson(existing.cleanup, cleanup)
          )
            this.fail("conflict", at, "the compensation input or cleanup differs");
          return existing.position;
        }
        if (
          this.stored("checkpoint", name) ||
          this.stored("checkpointRetry", name) ||
          this.newCheckpoints.has(name)
        )
          this.fail("conflict", at, "the checkpoint started before registration");
        const position = compensations.size + 1;
        compensations.set(name, {
          inputFingerprint,
          cleanup: checkedCopy(cleanup, "Compensation request"),
          position,
        });
        return position;
      },
      retryCheckpoint: (async (name: string, input: Json, maxStarts: number, delayMs: number) => {
        this.stop();
        validateCheckpointRetry(maxStarts, delayMs);
        const fingerprint = checkpointInputFingerprint(input);
        if (retrying.has(name) || inFlightCheckpoints.has(name))
          throw new DurableOperationError(task.id, "retryCheckpoint", "in_flight");
        retrying.add(name);
        try {
          await Promise.resolve();
          const at: VersionedDurableName = { kind: "checkpointRetry", name };
          const policy = this.stored("checkpointRetry", name);
          const compensation = compensations.get(name);
          if (compensation && compensation.inputFingerprint !== fingerprint)
            this.fail("conflict", at, "the compensation input differs");
          if (policy) {
            this.ask("checkpointRetry", name);
            if (
              policy.inputFingerprint !== fingerprint ||
              policy.maxStarts !== maxStarts ||
              policy.delayMs !== delayMs
            )
              this.fail("conflict", at, "the retry input or policy differs");
            if (policy.pending) return this.suspend(at);
          }
          this.ask("checkpoint", name);
          const stored = this.stored("checkpoint", name) ?? this.newCheckpoints.get(name);
          if (!stored)
            this.fail("conflict", at, "an offline replay cannot reserve a checkpoint start");
          if (
            ("fingerprint" in stored ? stored.fingerprint : stored.inputFingerprint) !== fingerprint
          )
            this.fail("conflict", at, "the stored checkpoint input differs");
          return stored.value;
        } finally {
          retrying.delete(name);
        }
      }) as VersionedHandlerContext["retryCheckpoint"],
      publishState: async (initial) => {
        this.stop();
        if (publication && !sameJson(publication.initial, initial))
          this.fail(
            "conflict",
            { kind: "publication", name: "initial" },
            "the initial task state differs",
          );
        const copy = checkedCopy(initial, "Initial task state");
        publication ??= { initial: copy, state: copy, revision: 0 };
        published = true;
      },
      getTaskState: async <TState extends Json>() => {
        this.stop();
        if (!published || !publication) return null;
        return {
          state: checkedCopy(publication.state, "Task state") as TState,
          revision: publication.revision,
        };
      },
      receiveUpdate: async <TInput extends Json>(name: string) => {
        const at: VersionedDurableName = { kind: "update", name };
        this.stop();
        if (!published || this.stored("receive", name) || this.receiveMailboxes.has(name))
          this.fail(
            "conflict",
            at,
            "the task has no publication or the receive ID belongs to a signal",
          );
        const stored = deliveries.get(name) ?? this.stored("update", name);
        if ((!stored || "pending" in stored) && undecided.size > 0)
          this.fail("conflict", at, "a previous update needs a decision");
        this.ask("update", name);
        if (!stored || "pending" in stored) return this.suspend(at);
        deliveries.set(name, stored);
        return checkedCopy(stored, "Task update") as TaskUpdateDelivery<TInput>;
      },
      acknowledgeUpdate: async (name, requestId, revision, decision) => {
        this.stop();
        const at: VersionedDurableName = { kind: "update", name };
        const delivery = deliveries.get(name);
        if (!publication || !delivery || delivery.requestId !== requestId)
          this.fail("conflict", at, "the handler did not receive this update");
        const key = toJson({ revision, decision });
        if (delivery.status !== "delivered") {
          if (decisions.get(name) !== key)
            this.fail("conflict", at, "the update already has a decision");
          return delivery.status;
        }
        if (publication.revision !== revision)
          this.fail("conflict", at, "the task revision differs");
        if (decision.decision === "applied")
          publication = {
            ...publication,
            state: checkedCopy(decision.state, "Task update state"),
            revision: revision + 1,
          };
        decisions.set(name, key);
        undecided.delete(name);
        deliveries.set(name, { ...delivery, status: decision.decision });
        return decision.decision;
      },
      signal: new AbortController().signal,
      getCheckpoint: async <TValue extends Json>(name: string) => {
        this.read("checkpoint", name);
        const stored = this.stored("checkpoint", name);
        if (stored !== undefined) {
          return checkpointRow<TValue>(name, stored.value, stored.inputFingerprint ?? null);
        }
        const added = this.newCheckpoints.get(name);
        if (added !== undefined) return checkpointRow<TValue>(name, added.value, added.fingerprint);
        return null;
      },
      getWait: async (name: string): Promise<TaskWait | null> => {
        this.read("wait", name);
        const stored = this.stored("wait", name);
        if (stored === undefined) return null;
        return {
          taskId: task.id,
          name,
          mode: stored.mode,
          durationMs: stored.mode === "relative" ? stored.durationMs : null,
          requestedWakeAt: stored.mode === "absolute" ? new Date(stored.wakeAt) : null,
          wakeAt: new Date(stored.wakeAt),
          attempt: task.attempt,
          fenceToken: task.fenceToken,
          workerId: "replay",
          createdAt: new Date(0),
        };
      },
      getProgress: async <TValue extends Json>() => this.progress as TaskProgress<TValue> | null,
      cooldown: () => Promise.reject(new TypeError("A handler replay does not support cooldown")),
      continueAsNew: () =>
        Promise.reject(new TypeError("A handler replay does not support continuation")),
      setProgress: async <TValue extends Json>(value: TValue) => {
        this.stop();
        const revision = (this.progress?.revision ?? 0n) + 1n;
        const now = new Date();
        this.progress = {
          taskId: task.id,
          value,
          revision,
          attempt: task.attempt,
          fenceToken: task.fenceToken,
          workerId: "replay",
          createdAt: this.progress?.createdAt ?? now,
          updatedAt: now,
        };
        return this.progress as TaskProgress<TValue>;
      },
      checkpoint: (async <TValue extends Json>(
        name: string,
        operation: () => Promise<TValue | void> | TValue | void,
        options: CheckpointOptions = {},
      ): Promise<TValue> => {
        const permit = options.permit;
        if (permit !== undefined) checkedPermit(name, operation, permit);
        const fingerprint =
          options.input === undefined ? null : checkpointInputFingerprint(options.input);
        const compensation = compensations.get(name);
        if (compensation && compensation.inputFingerprint !== fingerprint)
          this.fail("conflict", { kind: "checkpoint", name }, "the compensation input differs");
        if (retrying.has(name)) throw new DurableOperationError(task.id, "checkpoint", "in_flight");
        const pending = inFlightCheckpoints.get(name);
        if (pending) {
          this.throwProblem();
          checkInput(name, pending.fingerprint, fingerprint, "an earlier call in this replay");
          return (await pending.execution) as TValue;
        }
        const execution = (async (): Promise<TValue> => {
          if (this.ask("checkpoint", name)) {
            const stored = this.stored("checkpoint", name) as DurableStateCheckpoint;
            checkInput(name, stored.inputFingerprint, fingerprint, "the stored result");
            return stored.value as TValue;
          }
          const added = this.newCheckpoints.get(name);
          if (added !== undefined) {
            checkInput(name, added.fingerprint, fingerprint, "an earlier call in this replay");
            return added.value as TValue;
          }
          if (permit !== undefined)
            this.fail(
              "conflict",
              { kind: "checkpoint", name },
              "an offline replay cannot grant a checkpoint permit",
            );
          // An operation that returns no value stores null, as on a live worker.
          const value = ((await operation()) ?? null) as TValue;
          this.stop();
          this.newCheckpoints.set(name, { value, fingerprint });
          return value;
        })();
        inFlightCheckpoints.set(name, { execution, fingerprint });
        try {
          return await execution;
        } finally {
          if (inFlightCheckpoints.get(name)?.execution === execution) {
            inFlightCheckpoints.delete(name);
          }
        }
      }) as VersionedHandlerContext["checkpoint"],
      sleep: async (name: string) => this.timer(name, "relative", null),
      sleepUntil: async (name: string, wakeAt: Date) => this.timer(name, "absolute", wakeAt),
      waitForSignal: async <TSignal extends Json>(name: string): Promise<TSignal> => {
        const at: VersionedDurableName = { kind: "signal", name };
        if (Object.values(this.state.receives ?? {}).some((entry) => entry.mailbox === name)) {
          this.fail("conflict", at, "the name belongs to a signal inbox");
        }
        if (!this.ask("signal", name)) return this.suspend(at);
        const stored = this.stored("signal", name) as DurableStateSignal;
        if ("pending" in stored) return this.suspend(at);
        return stored.payload as TSignal;
      },
      receiveSignal: async <TSignal extends Json>(
        mailbox: string,
        name: string,
      ): Promise<TSignal> => {
        const at: VersionedDurableName = { kind: "receive", name };
        this.throwProblem();
        if (this.stored("update", name) || this.seen.get("update")?.has(name))
          this.fail("conflict", at, "the receive ID belongs to a task update");
        const first = this.receiveMailboxes.get(name);
        if (first === undefined) {
          this.receiveMailboxes.set(name, mailbox);
        } else if (first !== mailbox) {
          this.fail("conflict", at, "the mailbox differs from an earlier receive");
        }
        if (this.stored("signal", mailbox))
          this.fail("conflict", at, "the name belongs to a signal wait");
        if (!this.ask("receive", name)) return this.suspend(at);
        const stored = this.stored("receive", name)!;
        if (stored.mailbox !== mailbox) this.fail("conflict", at, "the stored mailbox differs");
        if ("pending" in stored) return this.suspend(at);
        return stored.payload as TSignal;
      },
      waitForHuman: async <TContext extends Json, TResult extends Json = Json>(
        name: string,
        context: TContext,
      ): Promise<TResult> => {
        const at: VersionedDurableName = { kind: "humanWait", name };
        // An overlapping call can arrive after the first call suspends, so compare it first.
        this.throwProblem();
        const encoded = toJson(context);
        const first = this.humanContexts.get(name);
        if (first === undefined) {
          this.humanContexts.set(name, encoded);
        } else if (first !== encoded) {
          this.fail("conflict", at, "the human decision context differs from an earlier call");
        }
        if (!this.ask("humanWait", name)) return this.suspend(at);
        const stored = this.stored("humanWait", name) as DurableStateHumanWait;
        if (!sameJson(stored.context, context)) {
          this.fail("conflict", at, "the human decision context differs from the stored context");
        }
        if ("pending" in stored) return this.suspend(at);
        return stored.result as TResult;
      },
      runChild: async <TChildPayload extends Json, TResult extends Json>(
        name: string,
        type: string,
        payload: TChildPayload,
        options?: ChildTaskRequest["options"],
      ) => this.childSet([{ name, type, payload, options }], undefined, task.id)[name] as TResult,
      runChildIn: async <TChildPayload extends Json, TResult extends Json>(
        joinName: string,
        name: string,
        type: string,
        payload: TChildPayload,
        options: NamedChildTaskOptions = {},
      ) => (await namedJoin(joinName, [{ name, type, payload, options }]))[name] as TResult,
      runChildren: async <TJoined extends Record<string, Json>>(
        children: readonly ChildTaskRequest[],
      ) => this.childSet(children, "settled", task.id) as ChildOutcomes<TJoined>,
      runChildrenAll: async <TJoined extends Record<string, Json>>(
        children: readonly ChildTaskRequest[],
      ) => this.childSet(children, "all_success", task.id) as TJoined,
      runChildrenIn: async <TJoined extends Record<string, Json>>(
        joinName: string,
        children: readonly NamedChildTaskRequest[],
      ) => (await namedJoin(joinName, children, "settled")) as ChildOutcomes<TJoined>,
      runChildrenAllIn: async <TJoined extends Record<string, Json>>(
        joinName: string,
        children: readonly NamedChildTaskRequest[],
      ) => (await namedJoin(joinName, children, "all_success")) as TJoined,
      taskGroup: {
        get: async () => null,
        add: () => Promise.reject(new TypeError("A handler replay does not support task groups")),
      },
    };
  }

  private timer(name: string, mode: "relative" | "absolute", wakeAt: Date | null): void {
    const at: VersionedDurableName = { kind: "wait", name };
    if (!this.ask("wait", name)) this.suspend(at);
    const stored = this.stored("wait", name) as DurableStateWait;
    if (stored.mode !== mode) {
      this.fail(
        "conflict",
        at,
        `the stored wait is ${stored.mode}, and the handler asks for ${mode}`,
      );
    }
    if (wakeAt !== null && new Date(stored.wakeAt).getTime() !== wakeAt.getTime()) {
      this.fail(
        "conflict",
        at,
        `the stored target is ${stored.wakeAt}, and the handler asks for ${wakeAt.toISOString()}`,
      );
    }
    if (stored.pending === true) this.suspend(at);
  }

  /** Compare a child request and its join call with the stored child. */
  private checkChildRequest(
    request: NamedChildTaskRequest,
    set: ChildJoinMode | undefined,
    joinName?: string,
  ): void {
    const at = childName(request.name, joinName);
    const requested = childRequestJson(request);
    const stored = this.stored("child", request.name, joinName);
    if (stored === undefined) return;
    if (requested !== storedChildRequestJson(stored)) {
      this.fail("conflict", at, "the child request differs from the stored request");
    }
    if (stored.set !== set) {
      this.fail(
        "conflict",
        at,
        `the stored child was created by ${joinCall(stored.set)}, and the handler calls ${joinCall(set)}`,
      );
    }
  }

  private childSet(
    members: readonly NamedChildTaskRequest[],
    mode: ChildJoinMode | undefined,
    parentId: string,
    joinName?: string,
  ): Record<string, Json> {
    this.throwProblem();
    const children = joinName === undefined ? validateChildSetOptions(members) : members;
    const names = children.map(({ name }) => name);
    if (joinName !== undefined) names.forEach(validateChildName);
    if (new Set(names).size !== names.length) throw new TypeError("Child names must be unique");
    const at = childName(names[0] ?? "child set", joinName);
    const joins = this.state.childJoins ?? [];
    const legacyNames = Object.keys(this.state.children ?? {});
    const legacy = joinName === undefined;
    const hasLegacy = legacyNames.length > 0 || this.childRequests.has(undefined);
    const hasNamed =
      joins.length > 0 || (this.childRequests.size > 0 && !this.childRequests.has(undefined));
    if (legacy ? hasNamed : hasLegacy) {
      this.fail("conflict", at, "a task cannot mix named and unnamed child joins");
    }
    if (legacy && mode !== undefined && this.pendingEmptySet !== undefined) {
      if (children.length > 0 || mode !== this.pendingEmptySet) {
        this.fail("conflict", at, "another child set is in flight");
      }
    }
    const requested =
      mode === undefined
        ? toJson({ name: names[0], request: childRequestJson(children[0]!) })
        : toJson({ children: childSetForComparison(children), mode });
    const first = this.childRequests.get(joinName);
    if (first === undefined) {
      const next = joins[this.childRequests.size];
      if (next && next.joinName !== joinName) {
        this.fail("conflict", at, `the next stored child join is ${JSON.stringify(next.joinName)}`);
      }
      if (this.childCount + children.length > 100) throw new ChildLimitExceededError(parentId);
      if (children.length > 0) {
        this.childRequests.set(joinName, requested);
        this.lastRequestedJoin = joinName;
      }
      this.childCount += children.length;
    } else if (!legacy && this.lastRequestedJoin !== joinName) {
      this.fail("conflict", at, "an earlier child join cannot follow a later join");
    } else if (first !== requested) {
      this.fail("conflict", at, "the child join differs from an earlier request in this replay");
    }
    const storedNames = legacy
      ? legacyNames
      : Object.keys(joins.find((join) => join.joinName === joinName)?.children ?? {});
    if (storedNames.length > 0) {
      const other = storedNames.find((name) => !names.includes(name));
      if (mode === undefined && other !== undefined) {
        this.fail("conflict", at, `the join already has child ${JSON.stringify(other)}`);
      }
      const missing = names.find((name) => !storedNames.includes(name)) ?? other;
      if (missing !== undefined) {
        this.fail(
          "conflict",
          childName(missing, joinName),
          "the child set names differ from the stored children",
        );
      }
    }
    for (const request of children) this.checkChildRequest(request, mode, joinName);
    if (children.length === 0 && this.pendingEmptySet === undefined) {
      this.pendingEmptySet = mode;
      queueMicrotask(() => {
        this.pendingEmptySet = undefined;
      });
    }
    const outcomes = children.map((request) =>
      this.ask("child", request.name, joinName)
        ? ([
            request.name,
            (this.stored("child", request.name, joinName) as DurableStateChild).outcome,
          ] as const)
        : ([request.name, undefined] as const),
    );
    const waiting = outcomes.find(([, outcome]) => outcome === undefined);
    if (waiting !== undefined) this.suspend(childName(waiting[0], joinName));
    const settled = outcomes as ReadonlyArray<readonly [string, ChildOutcome]>;
    if (mode === "settled") {
      return Object.fromEntries(settled.map(([name, outcome]) => [name, outcome as Json]));
    }
    const failed = settled.find(([, outcome]) => outcome.status !== "succeeded");
    if (failed !== undefined) {
      throw new TypeError(
        `The stored child ${JSON.stringify(failed[0])} is ${failed[1].status}, so its parent task does not resume`,
      );
    }
    return Object.fromEntries(
      settled.map(([name, outcome]) => [name, (outcome as { result: Json }).result]),
    );
  }
}

type ChildJoinMode = "settled" | "all_success";

function childName(name: string, joinName?: string): VersionedDurableName {
  return joinName === undefined ? { kind: "child", name } : { kind: "child", name, joinName };
}

function nameKey(at: VersionedDurableName): string {
  return at.kind === "child" ? JSON.stringify([at.joinName, at.name]) : at.name;
}

function joinCall(set: ChildJoinMode | undefined): string {
  if (set === undefined) return "runChild";
  return set === "settled" ? "runChildren" : "runChildrenAll";
}

function childRequestJson({ type, payload, options }: NamedChildTaskRequest): string {
  return toJson({ type, payload, options: childOptionsForComparison(options) });
}

function storedChildRequestJson({ type, payload, options = {} }: DurableStateChild): string {
  if (options && typeof options === "object" && !Array.isArray(options)) {
    const normalized = { ...options };
    if (normalized.budgetCost === null || normalized.budgetCost === 1) delete normalized.budgetCost;
    if (normalized.cancelWithParent === false) delete normalized.cancelWithParent;
    return toJson({ type, payload, options: normalized });
  }
  return toJson({ type, payload, options: options ?? {} });
}

// This writes the JSON.stringify text of a value with the keys of each object in sorted order, so
// two values are equal as JSON exactly when their texts are equal. It reads the text with
// canonicalText and does not copy the value through JSON.parse, because JSON.parse before Node
// 24.22.1 and 26.12.1 can read an escaped key as a key that an earlier parse made
// (nodejs/node#63785).
function toJson(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError("A replayed value must be JSON serializable");
  return canonicalText(text, (decoded) => decoded, replayedNumber);
}

// A JSON.rawJSON token can hold -0 or a number beyond the double range. JSON.parse reads them as
// -0 and as an infinity, which differ from 0 and from null, so their texts differ too.
function replayedNumber(value: number): string {
  if (Object.is(value, -0)) return "-0";
  return Number.isFinite(value) ? JSON.stringify(value) : String(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return toJson(left) === toJson(right);
}
