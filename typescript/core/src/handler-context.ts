import { canonicalText, checkpointInputFingerprint } from "./checkpoint-fingerprint.js";
import { checkedPermit } from "./checkpoint-permit.js";
import { FastTierUnsupportedError, WorkhorseError } from "./errors.js";
import {
  DurableOperationError,
  validateCheckpointRetry,
  type TaskUpdateDelivery,
} from "./queue/durable-operations.js";
import { childOptionsForComparison, childSetForComparison } from "./queue/budget-cost.js";
import {
  CheckpointInputConflictError,
  CheckpointLeaseLostError,
} from "./queue/checkpoints-progress-waits.js";
import {
  ChildConflictError,
  snapshotChildOptions,
  validateChildJoin,
  validateChildSetOptions,
} from "./queue/child-tasks.js";
import { checkedOptions } from "./queue/enqueue-contracts.js";
import { encodeExternalWaitValue, type ExternalWaitOptions } from "./queue/external-waits.js";
import { terminalReplayError } from "./queue/replay-conflicts.js";
import { SignalReceiveConflictError } from "./queue/signals.js";
import { checkedCopy } from "./queue/stored-json.js";
import type { TaskAttempt } from "./task-attempt.js";
import type { TaskGroupLink } from "./queue/task-groups.js";
import type {
  CheckpointOptions,
  NamedChildTaskOptions,
  NamedChildTaskRequest,
  EnqueueRequest,
  ClaimedTask,
  Json,
  TaskCheckpoint,
  TaskProgress,
  TaskWait,
} from "./types.js";
import type { HandlerContext, VersionedHandlerContext, WorkerQueueApi } from "./worker.js";

export function omitVersionedOperations(context: object): void {
  for (const method of [
    "registerCompensation",
    "retryCheckpoint",
    "publishState",
    "getTaskState",
    "receiveUpdate",
    "acknowledgeUpdate",
  ])
    Reflect.deleteProperty(context, method);
}

const DECIMAL_TOKEN = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

// Normalize a JSON number token without rounding through IEEE-754 double so exact JSON.rawJSON
// values like 9007199254740992 and 9007199254740993 stay distinct while 1 and 1.0 match.
function canonicalDecimalToken(token: string): string {
  const match = DECIMAL_TOKEN.exec(token);
  if (match === null) return token;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  if (significant === "") return sign === "-" ? "-0" : "0";
  const scale = Number(exponent) - fraction.length + (digits.length - significant.length);
  return `${sign}${significant}e${scale}`;
}

/** Canonical JSON text for comparing overlapping in-flight durable requests. */
function canonicalJsonKey(value: unknown): string | undefined {
  const text = JSON.stringify(value);
  if (text === undefined) return undefined;
  return canonicalText(
    text,
    (decoded) => decoded,
    (_number, token) => canonicalDecimalToken(token),
  );
}

/** Give back child options with a checked plain copy of the retry policy. */
function checkedChildOptions(
  options: NamedChildTaskOptions | undefined,
): NamedChildTaskOptions | undefined {
  if (options === undefined) return undefined;
  return checkedOptions(options, "Child options");
}

function checkedChild(
  name: string,
  type: string,
  payload: Json,
  options?: NamedChildTaskOptions,
  joinName?: string,
): Parameters<HandlerContext["runChild"]> {
  return [
    name,
    type,
    checkedCopy(payload, `Payload of task type ${type}`),
    checkedChildOptions(options && snapshotChildOptions(options, joinName)),
  ];
}

function checkedNamedChildren(
  joinName: string,
  children: readonly NamedChildTaskRequest[],
): Parameters<HandlerContext["runChildrenIn"]> {
  validateChildJoin(joinName, children);
  return [joinName, ...checkedChildren(children, joinName)];
}

/**
 * Check every child of a set before a tier read, and give each child a checked copy of its payload
 * and of its retry policy.
 */
function checkedChildren(
  children: readonly NamedChildTaskRequest[],
  joinName?: string,
): [NamedChildTaskRequest[]] {
  // Every child option of a set is checked before the first payload.
  const snapshots = validateChildSetOptions(children, joinName);
  return [
    snapshots.map(({ name, type, payload, options }) => ({
      name,
      type,
      payload: checkedCopy(payload, `Payload of task type ${type}`),
      options: checkedChildOptions(options),
    })),
  ];
}

/**
 * Builds the durable operations one handler activation sees.
 *
 * Each operation caches what it read for the rest of the activation, and joins a concurrent call
 * with the same name instead of repeating it. Every write first asks `attempt` to confirm that the
 * attempt still owns the task.
 *
 * A fast-tier task has no durable execution state (ADR 0077). Its context rejects every operation
 * that would write that state before any round trip, so the attempt fails with a clear error. When
 * `fastTier` is a tier read, each such operation awaits it before any read, write, or callback.
 */
export function createHandlerContext(
  queue: WorkerQueueApi,
  workerId: string,
  task: ClaimedTask,
  attempt: TaskAttempt,
  fastTier: boolean | (() => Promise<boolean>) = false,
  batch = false,
): VersionedHandlerContext {
  const context = createDurableHandlerContext(queue, workerId, task, attempt, fastTier, batch);
  if (fastTier === false) return context;
  const guard = <TOperation extends (...args: never[]) => Promise<unknown>>(
    feature: string,
    operation: TOperation,
  ): TOperation => {
    if (fastTier === true) {
      return (() => Promise.reject(new FastTierUnsupportedError(task.queue, feature))) as never;
    }
    return (async (...args: Parameters<TOperation>) => {
      if (await fastTier()) throw new FastTierUnsupportedError(task.queue, feature);
      return operation(...args);
    }) as TOperation;
  };
  // The tier read can query PostgreSQL, so each value that the operation stores is checked before
  // the read (SM-2011). The operation then gets a plain copy of the checked text, so the Queue call
  // after the read encodes the value that passed the check, and a toJSON method runs one time.
  // `check` checks the arguments and gives them back with each stored value copied.
  const checked = <TOperation extends (...args: never[]) => Promise<unknown>>(
    feature: string,
    operation: TOperation,
    check: (...args: Parameters<TOperation>) => Parameters<TOperation>,
  ): TOperation => {
    const guarded = guard(feature, operation);
    if (fastTier === true) return guarded;
    return (async (...args: Parameters<TOperation>) => guarded(...check(...args))) as TOperation;
  };

  return {
    ...context,
    cooldown: guard("cooldown", context.cooldown),
    registerCompensation: checked(
      "compensation",
      context.registerCompensation,
      (name, input, cleanup) => [
        name,
        checkedCopy(input, "Compensation input"),
        checkedCopy(cleanup, "Compensation request"),
      ],
    ),
    publishState: checked("task state", context.publishState, (initial) => [
      checkedCopy(initial, "Initial task state"),
    ]),
    getTaskState: guard("task state", context.getTaskState),
    receiveUpdate: guard("task updates", context.receiveUpdate),
    acknowledgeUpdate: checked(
      "task updates",
      context.acknowledgeUpdate,
      (receiveId, requestId, revision, decision) => [
        receiveId,
        requestId,
        revision,
        checkedCopy(decision, "Task update decision"),
      ],
    ),
    continueAsNew: checked("continuation", context.continueAsNew, (value: Json) => [
      checkedCopy(value, `Payload of task type ${task.type}`),
    ]),
    setProgress: checked("progress", context.setProgress, (value: Json) => [
      checkedCopy(value, `Progress of task type ${task.type}`),
    ]),
    sleep: guard("durable waits", context.sleep),
    sleepUntil: guard("durable waits", context.sleepUntil),
    waitForSignal: guard("signal waits", context.waitForSignal),
    receiveSignal: guard("signal waits", context.receiveSignal),
    waitForHuman: checked(
      "human waits",
      context.waitForHuman,
      (name: string, value: Json, options?: ExternalWaitOptions) => {
        const copy = checkedCopy(value, `Human wait context of task type ${task.type}`);
        // An oversized context also fails before the tier read.
        encodeExternalWaitValue(copy, "Human wait context", `task type ${task.type}`);
        return [name, copy, options];
      },
    ),
    runChild: checked("child tasks", context.runChild, checkedChild),
    runChildren: checked("child tasks", context.runChildren, checkedChildren),
    runChildrenAll: checked("child tasks", context.runChildrenAll, checkedChildren),
    runChildIn: checked(
      "child tasks",
      context.runChildIn,
      (joinName, name, type, payload, options) => {
        validateChildJoin(joinName);
        return [joinName, ...checkedChild(name, type, payload, options, joinName)];
      },
    ),
    runChildrenIn: checked("child tasks", context.runChildrenIn, checkedNamedChildren),
    runChildrenAllIn: checked("child tasks", context.runChildrenAllIn, checkedNamedChildren),
  };
}

function createDurableHandlerContext(
  queue: WorkerQueueApi,
  workerId: string,
  task: ClaimedTask,
  attempt: TaskAttempt,
  fastTier: boolean | (() => Promise<boolean>),
  batch: boolean,
): VersionedHandlerContext {
  const checkpoints = new Map<string, TaskCheckpoint>();
  let checkpointsLoad: Promise<Map<string, TaskCheckpoint>> | undefined;
  const loadCheckpoints = (): Promise<Map<string, TaskCheckpoint>> => {
    if (checkpointsLoad === undefined) {
      const pending = queue.listCheckpoints(task.id).then(
        (items) => {
          for (const item of items)
            if (!checkpoints.has(item.name)) checkpoints.set(item.name, item);
          return checkpoints;
        },
        (error: unknown) => {
          if (checkpointsLoad === pending) checkpointsLoad = undefined;
          throw error;
        },
      );
      checkpointsLoad = pending;
    }
    return checkpointsLoad;
  };
  let waits: Map<string, TaskWait> | undefined;
  let waitsLoad: Promise<Map<string, TaskWait>> | undefined;
  const loadWaits = (): Promise<Map<string, TaskWait>> => {
    if (waitsLoad === undefined) {
      const pending = queue.listWaits(task.id).then(
        (items) => {
          waits = new Map(items.map((item) => [item.name, item]));
          return waits;
        },
        (error: unknown) => {
          if (waitsLoad === pending) waitsLoad = undefined;
          throw error;
        },
      );
      waitsLoad = pending;
    }
    return waitsLoad;
  };
  // No database transaction or row lock spans this call. Handlers are at least once and must
  // use external idempotency for effects that cannot safely repeat.
  const getCheckpoint: HandlerContext["getCheckpoint"] = async <TValue extends Json>(
    name: string,
  ) => ((await loadCheckpoints()).get(name) as TaskCheckpoint<TValue> | undefined) ?? null;
  const getWait: HandlerContext["getWait"] = async (name: string) =>
    (await loadWaits()).get(name) ?? null;
  let progressLoad: Promise<TaskProgress | null> | undefined;
  const getProgress: HandlerContext["getProgress"] = async <TValue extends Json>() => {
    if (progressLoad === undefined) {
      const pending = queue.getProgress(task.id).catch((error: unknown) => {
        if (progressLoad === pending) progressLoad = undefined;
        throw error;
      });
      progressLoad = pending;
    }
    return (await progressLoad) as TaskProgress<TValue> | null;
  };
  const setProgress: HandlerContext["setProgress"] = async <TValue extends Json>(value: TValue) => {
    attempt.requireLease();
    const updated = await queue.updateProgress(task, workerId, value);
    progressLoad = Promise.resolve(updated);
    return updated;
  };
  let continuing = false;
  const compensationInputs = new Map<string, string>();
  const retrying = new Set<string>();
  const inFlightCheckpoints = new Map<
    string,
    { execution: Promise<Json>; fingerprint: string | null; permitted: boolean }
  >();
  // Inputs are compared only when both sides carry a fingerprint, so a handler that adds or
  // removes an input keeps the stored result.
  const checkInput = (name: string, stored: string | null, requested: string | null): void => {
    if (stored !== null && requested !== null && stored !== requested) {
      throw new CheckpointInputConflictError(task.id, name, stored, requested);
    }
  };
  const checkpoint = async <TValue extends Json>(
    name: string,
    operation: () => Promise<TValue | void> | TValue | void,
    options: CheckpointOptions = {},
  ): Promise<TValue> => {
    const requested = options.permit;
    const permit = requested === undefined ? undefined : checkedPermit(name, operation, requested);
    if (permit && batch) throw new TypeError("Batch handlers cannot use checkpoint permits");
    if (fastTier === true) throw new FastTierUnsupportedError(task.queue, "checkpoints");
    if (retrying.has(name)) throw new DurableOperationError(task.id, "checkpoint", "in_flight");
    const fingerprint =
      options.input === undefined ? null : checkpointInputFingerprint(options.input);
    const registered = compensationInputs.get(name);
    if (registered !== undefined && registered !== fingerprint)
      throw new DurableOperationError(task.id, "checkpoint", "input_conflict");
    const gate = permit && attempt.permits();
    gate?.requireActive();
    if (gate && continuing) throw new Error("Continuation is in progress");
    const pending = inFlightCheckpoints.get(name);
    if (pending) {
      const join = gate ?? (pending.permitted ? attempt.permits() : undefined);
      checkInput(name, pending.fingerprint, fingerprint);
      return (await (join ? join.wait(pending.execution) : pending.execution)) as TValue;
    }
    const execute = async (): Promise<TaskCheckpoint<TValue>> => {
      const value = ((await operation()) ?? null) as TValue;
      gate?.requireReturned();
      try {
        return await queue.saveCheckpoint(
          task,
          workerId,
          name,
          value,
          fingerprint === null ? {} : { inputFingerprint: fingerprint },
        );
      } catch (error) {
        if (gate && error instanceof CheckpointLeaseLostError) gate.stale(error);
        throw error;
      }
    };
    const execution = Promise.resolve().then(async (): Promise<TValue> => {
      gate?.requireActive();
      if (typeof fastTier === "function" && (await fastTier()))
        throw new FastTierUnsupportedError(task.queue, "checkpoints");
      if (gate && permit) {
        const row = await gate.run(queue, workerId, name, fingerprint, permit, execute);
        checkpoints.set(name, row);
        return row.value as TValue;
      }
      const checkpointCache = await loadCheckpoints();
      const existing = checkpointCache.get(name) as TaskCheckpoint<TValue> | undefined;
      if (existing) {
        checkInput(name, existing.inputFingerprint, fingerprint);
        return existing.value;
      }
      attempt.requireLease();
      const saved = await execute();
      checkpointCache.set(name, saved);
      return saved.value;
    });
    inFlightCheckpoints.set(name, { execution, fingerprint, permitted: !!permit });
    try {
      return await execution;
    } finally {
      if (inFlightCheckpoints.get(name)?.execution === execution) inFlightCheckpoints.delete(name);
    }
  };
  const retryCheckpoint = async <TValue extends Json>(
    name: string,
    input: Json,
    maxStarts: number,
    delayMs: number,
    operation: () => Promise<TValue | void> | TValue | void,
  ): Promise<TValue> => {
    if (batch) throw new TypeError("Batch handlers cannot retry checkpoints");
    if (fastTier === true) throw new FastTierUnsupportedError(task.queue, "checkpoint retries");
    if (!queue.checkpointRetry)
      throw new TypeError("This worker queue does not support checkpoint retries");
    if (typeof operation !== "function") throw new TypeError("Expected a checkpoint operation");
    validateCheckpointRetry(maxStarts, delayMs);
    const fingerprint = checkpointInputFingerprint(input);
    if (retrying.has(name) || inFlightCheckpoints.has(name))
      throw new DurableOperationError(task.id, "retryCheckpoint", "in_flight");
    retrying.add(name);
    try {
      if (typeof fastTier === "function" && (await fastTier()))
        throw new FastTierUnsupportedError(task.queue, "checkpoint retries");
      attempt.requireLease();
      const args = [task, workerId, name, fingerprint, maxStarts, delayMs] as const;
      const start = await queue.checkpointRetry(...args, "start");
      if (start.status === "existing") return start.checkpointValue as TValue;
      if (start.status !== "execute")
        throw new DurableOperationError(task.id, "retryCheckpoint", start.status);
      attempt.requireLease();
      let value: TValue | void;
      try {
        value = await operation();
      } catch (error) {
        if (
          attempt.isSuspensionSignal(error) ||
          error instanceof WorkhorseError ||
          terminalReplayError(error) !== undefined
        )
          throw error;
        attempt.requireLease();
        const failed = await queue.checkpointRetry(...args, "fail");
        if (failed.status === "scheduled") return attempt.suspend("suspended_for_wait");
        if (failed.status === "exhausted") throw error;
        throw new DurableOperationError(task.id, "retryCheckpoint", failed.status);
      }
      attempt.requireLease();
      const saved = await queue.saveCheckpoint(task, workerId, name, value ?? null, {
        inputFingerprint: fingerprint,
      });
      checkpoints.set(name, saved);
      return saved.value as TValue;
    } finally {
      retrying.delete(name);
    }
  };
  const inFlightWaits = new Map<string, Promise<void>>();
  const scheduleWait = (
    name: string,
    request: { durationMs: number } | { wakeAt: Date },
  ): Promise<void> => {
    const pending = inFlightWaits.get(name);
    if (pending) return pending;
    const execution = (async () => {
      attempt.requireLease();
      const scheduled = await queue.scheduleWait(task, workerId, name, request);
      waits?.set(name, scheduled.wait);
      if (scheduled.status === "scheduled") attempt.suspend("suspended_for_wait");
    })();
    inFlightWaits.set(name, execution);
    void execution
      .finally(() => {
        if (inFlightWaits.get(name) === execution) inFlightWaits.delete(name);
      })
      .catch(() => undefined);
    return execution;
  };
  const durableSleep: HandlerContext["sleep"] = (name, durationMs) =>
    scheduleWait(name, { durationMs });
  const sleepUntil: HandlerContext["sleepUntil"] = (name, wakeAt) => scheduleWait(name, { wakeAt });
  const inFlightSignals = new Map<string, Promise<Json>>();
  const waitForSignal: HandlerContext["waitForSignal"] = async <TPayload extends Json>(
    name: string,
    options: ExternalWaitOptions = {},
  ): Promise<TPayload> => {
    const pending = inFlightSignals.get(name);
    if (pending) return (await pending) as TPayload;
    const execution = (async (): Promise<TPayload> => {
      attempt.requireLease();
      const signal = await queue.waitForSignal<TPayload>(task, workerId, name, options);
      if (signal.status === "waiting") {
        attempt.suspend("suspended_for_wait");
      }
      return signal.payload as TPayload;
    })();
    inFlightSignals.set(name, execution);
    try {
      return await execution;
    } finally {
      if (inFlightSignals.get(name) === execution) inFlightSignals.delete(name);
    }
  };
  const inFlightReceives = new Map<string, { mailbox: string; execution: Promise<Json> }>();
  const receiveSignal: HandlerContext["receiveSignal"] = async <TPayload extends Json>(
    name: string,
    receiveId: string,
    options: ExternalWaitOptions = {},
  ): Promise<TPayload> => {
    attempt.requireLease();
    if (!queue.receiveSignal)
      throw new TypeError("This worker queue does not support signal inboxes");
    const pending = inFlightReceives.get(receiveId);
    if (pending) {
      if (pending.mailbox !== name) throw new SignalReceiveConflictError(task.id, name, receiveId);
      return (await pending.execution) as TPayload;
    }
    const execution = queue
      .receiveSignal<TPayload>(task, workerId, name, receiveId, options)
      .then((signal) => {
        if (signal.status === "waiting") attempt.suspend("suspended_for_wait");
        return signal.payload as TPayload;
      });
    inFlightReceives.set(receiveId, { mailbox: name, execution });
    try {
      return await execution;
    } finally {
      inFlightReceives.delete(receiveId);
    }
  };
  const inFlightHumanWaits = new Map<
    string,
    { contextKey: string | undefined; execution: Promise<Json> }
  >();
  const waitForHuman: HandlerContext["waitForHuman"] = async <
    TContext extends Json,
    TResult extends Json = Json,
  >(
    name: string,
    context: TContext,
    options: ExternalWaitOptions = {},
  ): Promise<TResult> => {
    const contextKey = canonicalJsonKey(context);
    const pending = inFlightHumanWaits.get(name);
    if (pending) {
      if (pending.contextKey !== contextKey) {
        throw new Error(`Human wait ${name} is already in flight with different context`);
      }
      return (await pending.execution) as TResult;
    }
    const execution = (async (): Promise<TResult> => {
      attempt.requireLease();
      const token = await queue.waitForHuman<TContext, TResult>(
        task,
        workerId,
        name,
        context,
        options,
      );
      if (token.status === "waiting") {
        attempt.suspend("suspended_for_wait");
      }
      return token.payload as TResult;
    })();
    inFlightHumanWaits.set(name, { contextKey, execution });
    try {
      return await execution;
    } finally {
      const currentWait = inFlightHumanWaits.get(name);
      if (currentWait?.execution === execution) inFlightHumanWaits.delete(name);
    }
  };
  const childSet = Symbol();
  const namedJoin = Symbol();
  const inFlightChildren = new Map<
    string | symbol,
    { request: string | undefined; execution: Promise<Json> }
  >();
  const joinChildren = async <TResult extends Json>(
    key: string | symbol,
    name: string,
    input: unknown,
    run: () => Promise<TResult>,
  ): Promise<TResult> => {
    const request = canonicalJsonKey(input);
    const pending = inFlightChildren.get(key);
    if (pending) {
      if (pending.request !== request) throw new ChildConflictError(task.id, name);
      return pending.execution as Promise<TResult>;
    }
    attempt.requireLease();
    const execution = run();
    inFlightChildren.set(key, { request, execution });
    try {
      return await execution;
    } finally {
      if (inFlightChildren.get(key)?.execution === execution) inFlightChildren.delete(key);
    }
  };
  const runSingle = async <TResult extends Json>(
    joinName: string | undefined,
    name: string,
    type: string,
    payload: Json,
    input?: NamedChildTaskOptions,
  ): Promise<TResult> => {
    const options = input && snapshotChildOptions(input, joinName);
    return joinChildren(
      joinName === undefined ? name : namedJoin,
      name,
      { joinName, name, type, payload, options: childOptionsForComparison(options) },
      async () => {
        const processed =
          joinName === undefined
            ? await queue.createChild(task, workerId, name, type, payload, options)
            : await queue.createChildIn?.(task, workerId, joinName, name, type, payload, options);
        if (!processed) throw new TypeError("This worker queue does not support named child joins");
        if (processed.status === "created") attempt.suspend("suspended_for_child");
        return processed.child.result as TResult;
      },
    );
  };
  const runChildSet = async <TJoined extends Record<string, Json>>(
    joinName: string | undefined,
    members: readonly NamedChildTaskRequest[],
    mode: "settled" | "all_success",
  ): Promise<TJoined> => {
    const children = validateChildSetOptions(members, joinName);
    return joinChildren(
      joinName === undefined ? childSet : namedJoin,
      "child set",
      { joinName, children: childSetForComparison(children), mode },
      async () => {
        const named = mode === "settled" ? "createChildrenIn" : "createChildrenAllIn";
        const legacy = mode === "settled" ? "createChildren" : "createChildrenAll";
        const processed =
          joinName === undefined
            ? await queue[legacy](task, workerId, children)
            : await queue[named]?.(task, workerId, joinName, children);
        if (!processed) throw new TypeError("This worker queue does not support named child joins");
        if (processed.status === "created") {
          return attempt.suspend("suspended_for_child");
        }
        return processed.results as TJoined;
      },
    );
  };
  let taskGroupLoad: Promise<TaskGroupLink | null> | undefined;
  const taskGroup: HandlerContext["taskGroup"] = {
    get() {
      if (queue.findTaskGroup === undefined) {
        return Promise.reject(new TypeError("This worker queue does not support task groups"));
      }
      if (taskGroupLoad === undefined) {
        const pending = queue.findTaskGroup(task.id).catch((error: unknown) => {
          if (taskGroupLoad === pending) taskGroupLoad = undefined;
          throw error;
        });
        taskGroupLoad = pending;
      }
      return taskGroupLoad;
    },
    async add(requests: readonly EnqueueRequest[]) {
      if (queue.addToTaskGroupAsMember === undefined) {
        throw new TypeError("This worker queue does not support task groups");
      }
      attempt.requireLease();
      return queue.addToTaskGroupAsMember(task, workerId, requests);
    },
  };
  return {
    task,
    signal: attempt.signal,
    getCheckpoint,
    getWait,
    getProgress,
    setProgress,
    retryCheckpoint: retryCheckpoint as VersionedHandlerContext["retryCheckpoint"],
    async registerCompensation(name, input, cleanup) {
      attempt.requireLease();
      if (!queue.registerCompensation)
        throw new TypeError("This worker queue does not support compensation");
      const fingerprint = checkpointInputFingerprint(input);
      const row = await queue.registerCompensation(task, workerId, name, fingerprint, cleanup);
      if ((row.status !== "registered" && row.status !== "existing") || row.position === null)
        throw new DurableOperationError(task.id, "registerCompensation", row.status);
      compensationInputs.set(name, fingerprint);
      return row.position;
    },
    async publishState(initial) {
      attempt.requireLease();
      if (!queue.publishTaskState)
        throw new TypeError("This worker queue does not support task state");
      const status = await queue.publishTaskState(task, workerId, initial);
      if (status !== "published") throw new DurableOperationError(task.id, "publishState", status);
    },
    async getTaskState<TState extends Json>() {
      attempt.requireLease();
      if (!queue.getTaskState) throw new TypeError("This worker queue does not support task state");
      return queue.getTaskState<TState>(task.id);
    },
    async receiveUpdate<TInput extends Json>(
      receiveId: string,
    ): Promise<TaskUpdateDelivery<TInput>> {
      attempt.requireLease();
      if (!queue.receiveTaskUpdate)
        throw new TypeError("This worker queue does not support task updates");
      const row = await queue.receiveTaskUpdate<TInput>(task, workerId, receiveId);
      if (row.status === "waiting") return attempt.suspend("suspended_for_wait");
      if (row.status !== "delivered" && row.status !== "applied" && row.status !== "rejected")
        throw new DurableOperationError(task.id, "receiveUpdate", row.status);
      return row;
    },
    async acknowledgeUpdate(receiveId, requestId, revision, decision) {
      attempt.requireLease();
      if (!queue.acknowledgeTaskUpdate)
        throw new TypeError("This worker queue does not support task updates");
      const status = await queue.acknowledgeTaskUpdate(
        task,
        workerId,
        receiveId,
        requestId,
        revision,
        decision,
      );
      if (status !== "applied" && status !== "rejected")
        throw new DurableOperationError(task.id, "acknowledgeUpdate", status);
      return status;
    },
    async continueAsNew(payload) {
      attempt.requireLease();
      attempt.permitGate?.requireActive();
      if (
        continuing ||
        retrying.size > 0 ||
        Array.from(inFlightCheckpoints.values()).some((call) => call.permitted)
      )
        throw new Error("Cannot continue during a checkpoint permit or another continuation");
      if (!queue.continueAsNew)
        throw new TypeError("This worker queue does not support continuation");
      continuing = true;
      try {
        await queue.continueAsNew(task, workerId, payload);
        return attempt.finishContinuation();
      } finally {
        continuing = false;
      }
    },
    async cooldown(budgetName, delayMs) {
      attempt.requireLease();
      if (
        typeof budgetName !== "string" ||
        !budgetName ||
        budgetName.includes("\0") ||
        /[\uD800-\uDFFF]/u.test(budgetName) ||
        Buffer.byteLength(budgetName) > 256
      ) {
        throw new TypeError("Budget name must contain 1 through 256 UTF-8 bytes without NUL");
      }
      if (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 86_400_000) {
        throw new RangeError("Cooldown delay must be an integer from 1 through 86400000 ms");
      }
      if (!queue.cooldown) throw new TypeError("This worker queue does not support cooldown");
      return queue.cooldown(task, workerId, budgetName, delayMs);
    },
    checkpoint: checkpoint as HandlerContext["checkpoint"],
    sleep: durableSleep,
    sleepUntil,
    waitForSignal,
    receiveSignal,
    waitForHuman,
    runChild: (name, type, payload, options) => runSingle(undefined, name, type, payload, options),
    runChildren: (children) => runChildSet(undefined, children, "settled"),
    runChildrenAll: (children) => runChildSet(undefined, children, "all_success"),
    async runChildIn(joinName, name, type, payload, options) {
      validateChildJoin(joinName);
      return runSingle(joinName, name, type, payload, options);
    },
    async runChildrenIn(joinName, children) {
      validateChildJoin(joinName, children);
      return runChildSet(joinName, children, "settled");
    },
    async runChildrenAllIn(joinName, children) {
      validateChildJoin(joinName, children);
      return runChildSet(joinName, children, "all_success");
    },
    taskGroup,
  };
}
