import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CheckpointInputConflictError,
  CheckpointLeaseLostError,
  CheckpointPermitConfigurationError,
  CheckpointPermitConflictError,
  HandlerReplayError,
  Worker,
  checkpointInputFingerprint,
  registerTelemetryProvider,
  replayHandler,
  type CheckpointPermitResult,
  type ClaimedTask,
  type HandlerContext,
  type Json,
  type TaskCheckpoint,
  type WorkerQueueApi,
  type WorkhorseTelemetryProvider,
} from "../src/index.js";
import { abortWorkerHandlers } from "../src/worker-failure.js";

const options = { permit: { budget: "provider" } };
const task: ClaimedTask = {
  id: "test-id",
  type: "send",
  queue: "default",
  priority: 0,
  payload: null,
  contractVersion: null,
  resultMaxBytes: 1_048_576,
  redactErrorDetails: false,
  traceContext: null,
  attempt: 1,
  maxAttempts: 3,
  retryPolicy: null,
  deadlineAt: null,
  executionTimeoutMs: null,
  attemptTimeoutAt: null,
  fenceToken: 1n,
  leaseExpiresAt: new Date(Date.now() + 30_000),
};

function checkpoint(
  name: string,
  value: Json,
  inputFingerprint: string | null = null,
): TaskCheckpoint {
  return {
    taskId: task.id,
    name,
    value,
    inputFingerprint,
    attempt: 1,
    workerId: "worker",
    fenceToken: 1n,
    createdAt: new Date(),
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(retryDelayMs?: number) {
  const saved = new Map<string, TaskCheckpoint>();
  const queue = {
    defaultQueue: "default",
    claim: vi.fn<WorkerQueueApi["claim"]>(async () => task),
    complete: vi.fn<WorkerQueueApi["complete"]>(async () => true),
    fail: vi.fn<WorkerQueueApi["fail"]>(async () => "failed"),
    expireOwned: vi.fn<WorkerQueueApi["expireOwned"]>(async () => "not_due"),
    acknowledgeCancel: vi.fn<WorkerQueueApi["acknowledgeCancel"]>(async () => true),
    releaseOwned: vi.fn<WorkerQueueApi["releaseOwned"]>(async () => "released"),
    heartbeatStatus: vi.fn<WorkerQueueApi["heartbeatStatus"]>(async () => "accepted"),
    tick: async () => [],
    runMaintenance: async () => [],
    listCheckpoints: vi.fn<WorkerQueueApi["listCheckpoints"]>(async () => [...saved.values()]),
    scheduleWait: vi.fn<WorkerQueueApi["scheduleWait"]>(async (claimed, workerId, name) => ({
      status: "scheduled",
      wait: {
        taskId: claimed.id,
        name,
        mode: "relative",
        durationMs: 1000,
        requestedWakeAt: null,
        wakeAt: new Date(1000),
        attempt: claimed.attempt,
        fenceToken: claimed.fenceToken,
        workerId,
        createdAt: new Date(0),
      },
    })),
    checkpointPermit: vi.fn<NonNullable<WorkerQueueApi["checkpointPermit"]>>(async () => ({
      status: "granted",
    })),
    saveCheckpoint: vi.fn<
      (...args: Parameters<WorkerQueueApi["saveCheckpoint"]>) => Promise<TaskCheckpoint>
    >(
      async (
        _task: ClaimedTask,
        workerId: string,
        name: string,
        value: Json,
        save?: { inputFingerprint?: string },
      ) => {
        const result = { ...checkpoint(name, value, save?.inputFingerprint), workerId };
        saved.set(name, result);
        return result;
      },
    ),
  };
  const worker = new Worker(queue as unknown as WorkerQueueApi, {
    retryDelayMs,
    workerName: "worker",
    registryIntervalMs: 0,
    leaseMs: 30_000,
    heartbeatMs: 5_000,
  });
  return { queue, worker, saved };
}

let unregister: (() => void) | undefined;
function captureLogs() {
  const records: Parameters<WorkhorseTelemetryProvider["emitLog"]>[0][] = [];
  unregister = registerTelemetryProvider({
    emitLog(record) {
      records.push(record);
    },
    createCounter: () => ({ add() {} }),
    createHistogram: () => ({ record() {} }),
    createGauge: () => ({ record() {} }),
    registerObservations: () => () => {},
    activeContext: () => undefined,
    injectTraceContext: () => null,
    extractTraceContext: () => undefined,
    withSpan: async (_name, _attributes, operation) =>
      operation({
        setAttribute() {
          return this;
        },
        setAttributes() {
          return this;
        },
        setStatus() {
          return this;
        },
        recordException() {},
      }),
  });
  return {
    records,
    decisions: () =>
      records.filter((record) => record.eventName === "workhorse.task.checkpoint_permit"),
  };
}

afterEach(() => {
  unregister?.();
  unregister = undefined;
  vi.useRealTimers();
});

describe("checkpoint permits", () => {
  it.each([true, false])("drains through five saves for 65 seconds, refill: %s", async (refill) => {
    vi.useFakeTimers();
    const { decisions } = captureLogs();
    const { worker, queue, saved } = setup();
    const saves = deferred();
    let tokens = 5;
    const save = queue.saveCheckpoint.getMockImplementation()!;
    queue.saveCheckpoint.mockImplementation(async (...args) => {
      await saves.promise;
      return save(...args);
    });
    queue.checkpointPermit.mockImplementation(
      async (_task, _worker, name, _digest, _budget, _cost, suspend) => {
        const existing = saved.get(name);
        if (existing) return { status: "existing", checkpoint: existing };
        if (!tokens) return { status: suspend ? "scheduled" : "denied" };
        tokens -= 1;
        return { status: "granted" };
      },
    );
    const effects = vi.fn<(index: number) => number>((index) => index);
    worker.handle("send", async (_payload, context) =>
      Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          context.checkpoint(`send-${index}`, () => effects(index), options),
        ),
      ),
    );
    const run = worker.runOnce();
    await vi.advanceTimersByTimeAsync(65_000);
    expect(queue.heartbeatStatus.mock.calls.length).toBeGreaterThan(10);
    expect(queue.saveCheckpoint).toHaveBeenCalledTimes(5);
    expect(queue.checkpointPermit.mock.calls.map((args) => args[6])).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(decisions()).toHaveLength(5);
    expect(queue.fail).not.toHaveBeenCalled();
    expect(queue.complete).not.toHaveBeenCalled();
    if (refill) tokens = 5;
    saves.resolve();
    await run;
    expect(queue.checkpointPermit.mock.calls[6]?.[6]).toBe(true);
    expect(queue.complete).toHaveBeenCalledTimes(refill ? 1 : 0);
    expect(saved.size).toBe(refill ? 10 : 5);
    expect(decisions().at(-1)?.attributes?.["workhorse.operation.status"]).toBe(
      refill ? "granted" : "scheduled",
    );
    if (!refill) {
      tokens = 5;
      queue.claim.mockResolvedValue({ ...task, fenceToken: 2n });
      await worker.runOnce();
    }
    expect(decisions()).toHaveLength(refill ? 10 : 16);
    expect(queue.fail).not.toHaveBeenCalled();
    expect(queue.complete).toHaveBeenCalledTimes(1);
    expect(queue.listCheckpoints).not.toHaveBeenCalled();
    expect(effects.mock.calls.flat()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(saved.size).toBe(10);
  });

  it.each([true, false])(
    "joins mixed calls with the first policy: permit first %s",
    async (first) => {
      const { worker, queue } = setup();
      const run = vi.fn<() => string>(() => "result");
      const ignored = vi.fn<() => string>(() => "unexpected");
      const { decisions } = captureLogs();
      worker.handle("send", async (_, context) => {
        const result = context.checkpoint("name", run, { input: null, ...(first ? options : {}) });
        const joined = context.checkpoint("name", ignored, first ? {} : options);
        const other = context.checkpoint("name", ignored, { permit: { budget: "other", cost: 2 } });
        const conflict = context.checkpoint("name", ignored, { ...options, input: false });
        await expect(conflict).rejects.toBeInstanceOf(CheckpointInputConflictError);
        return Promise.all([result, joined, other]);
      });
      await worker.runOnce();
      expect(queue.fail).not.toHaveBeenCalled();
      expect(queue.complete).toHaveBeenCalledWith(task, worker.id, ["result", "result", "result"]);
      expect(queue.checkpointPermit).toHaveBeenCalledTimes(first ? 1 : 0);
      expect(queue.saveCheckpoint.mock.calls[0]?.[4]).toEqual({
        inputFingerprint: checkpointInputFingerprint(null),
      });
      expect(run).toHaveBeenCalledTimes(1);
      expect(ignored).not.toHaveBeenCalled();
      expect(decisions()).toHaveLength(first ? 1 : 0);
      expect(decisions()).toMatchObject(
        first
          ? [
              {
                severity: "debug",
                body: "Checkpoint permit decided",
                attributes: {
                  "workhorse.task.id": task.id,
                  "workhorse.task.type": "send",
                  "workhorse.task.attempt": 1,
                  "workhorse.queue.name": "default",
                  "workhorse.worker.id": worker.id,
                  "workhorse.checkpoint.name": "name",
                  "workhorse.budget.name": "provider",
                  "workhorse.checkpoint.permit.cost": 1,
                  "workhorse.operation.status": "granted",
                },
              },
            ]
          : [],
      );
    },
  );

  it("merges concurrent reads and always checks a permitted hit in PostgreSQL", async () => {
    const { worker, queue } = setup();
    const load = deferred<TaskCheckpoint[]>();
    queue.listCheckpoints.mockReturnValue(load.promise);
    queue.checkpointPermit.mockResolvedValueOnce({
      status: "existing",
      checkpoint: checkpoint("hit", null),
    });
    const unexpected = vi.fn<() => string>(() => "unexpected");
    worker.handle("send", async (_, context) => {
      const ordinary = context.checkpoint("ordinary", () => 3);
      await context.checkpoint("hit", unexpected, options);
      await context.checkpoint("save", () => 4, options);
      load.resolve([]);
      await ordinary;
      await context.checkpoint("hit", unexpected);
      await context.checkpoint("save", unexpected);
      return context.checkpoint("save", unexpected, options);
    });
    queue.checkpointPermit
      .mockResolvedValueOnce({ status: "granted" })
      .mockResolvedValueOnce({ status: "existing", checkpoint: checkpoint("save", 4) });
    await worker.runOnce();
    expect(queue.checkpointPermit).toHaveBeenCalledTimes(3);
    expect(queue.listCheckpoints).toHaveBeenCalledTimes(1);
    expect(queue.complete).toHaveBeenCalledWith(task, worker.id, 4);
    expect(unexpected).not.toHaveBeenCalled();
  });

  it.each(["own_budget", "missing_budget", "no_rate", "over_burst"] as const)(
    "classifies wrapped %s errors",
    async (reason) => {
      const { worker, queue } = setup(42);
      queue.checkpointPermit.mockResolvedValue({ status: reason });
      worker.handle("send", async (_, context) => {
        try {
          return await context.checkpoint("name", () => null, options);
        } catch (cause) {
          throw new Error("wrapped", { cause });
        }
      });
      await worker.runOnce();
      const terminal = reason === "own_budget";
      const failure = queue.fail.mock.calls[0]!;
      expect(failure[2]).toMatchObject({
        cause: { checkpointName: "name", budget: "provider", cost: 1, reason },
      });
      expect((failure[2] as Error).cause).toBeInstanceOf(
        terminal ? CheckpointPermitConflictError : CheckpointPermitConfigurationError,
      );
      expect(failure[3]).toBe(terminal ? -1 : undefined);
    },
  );

  it("refuses missing custom transport and offline misses but replays stored null", async () => {
    const { worker, queue } = setup();
    Reflect.deleteProperty(queue, "checkpointPermit");
    const operation = vi.fn<() => number>(() => 2);
    const handler = (_: Json, context: HandlerContext) =>
      context.checkpoint("name", operation, options);
    worker.handle("send", handler);
    await worker.runOnce();
    expect(queue.fail.mock.calls[0]?.[2]).toBeInstanceOf(TypeError);
    await expect(replayHandler(handler, null, {})).rejects.toBeInstanceOf(HandlerReplayError);
    await expect(
      replayHandler(handler, null, { checkpoints: { name: { value: null } } }),
    ).resolves.toMatchObject({ outcome: { result: null } });
    expect(operation).not.toHaveBeenCalled();
  });

  it.each(["stale", "stale save", "lost reply", "malformed"])(
    "closes admission and reconciles %s",
    async (failure) => {
      const { worker, queue } = setup();
      const operation = vi.fn<() => boolean>(() => true);
      if (failure === "stale") queue.checkpointPermit.mockResolvedValue({ status: "stale" });
      if (failure === "stale save")
        queue.saveCheckpoint.mockRejectedValue(new CheckpointLeaseLostError(task.id, "first"));
      if (failure === "lost reply")
        queue.checkpointPermit.mockRejectedValue(new Error("lost reply"));
      if (failure === "malformed")
        queue.checkpointPermit.mockResolvedValue({
          status: "granted",
          checkpoint: checkpoint("first", null),
        } as CheckpointPermitResult);
      worker.handle("send", async (_, ctx) => {
        await ctx.checkpoint("first", operation, options).catch(() => null);
        return ctx.checkpoint("second", operation, options).catch(() => null);
      });
      await worker.runOnce();
      expect(queue.expireOwned).toHaveBeenCalledTimes(1);
      expect(queue.complete).not.toHaveBeenCalled();
      expect(queue.checkpointPermit).toHaveBeenCalledTimes(1);
      expect(operation).toHaveBeenCalledTimes(failure === "stale save" ? 1 : 0);
      expect(queue.fail).toHaveBeenCalledTimes(failure.startsWith("stale") ? 0 : 1);
    },
  );

  it.each([
    ["ordinary", "return"],
    ["ordinary", "save"],
    ["permitted", "return"],
    ["permitted", "save"],
  ])("saves and completes a %s result after shutdown at %s", async (mode, stage) => {
    const { worker, queue, saved } = setup();
    const save = queue.saveCheckpoint.getMockImplementation()!;
    queue.saveCheckpoint.mockImplementation(async (...args) => {
      if (stage === "save") abortWorkerHandlers(worker);
      return save(...args);
    });
    worker.handle("send", (_, ctx) =>
      ctx.checkpoint(
        "send",
        async () => {
          if (stage === "return") abortWorkerHandlers(worker);
          return "provider-result";
        },
        mode === "permitted" ? options : {},
      ),
    );
    await worker.runOnce();
    expect(queue.saveCheckpoint).toHaveBeenCalledOnce();
    expect(saved.get("send")?.value).toBe("provider-result");
    expect(queue.complete).toHaveBeenCalledExactlyOnceWith(task, worker.id, "provider-result");
    expect(queue.releaseOwned).not.toHaveBeenCalled();
    expect(queue.fail).not.toHaveBeenCalled();
  });

  it("closes new admissions after a lost reply but saves a granted sibling's result", async () => {
    const { worker, queue, saved } = setup();
    const entered = deferred();
    const finish = deferred();
    const unexpected = vi.fn<() => number>(() => 1);
    const failure = Object.assign(new Error("lost reply"), { code: "57P01", severity: "FATAL" });
    queue.checkpointPermit
      .mockResolvedValueOnce({ status: "granted" })
      .mockRejectedValueOnce(failure);
    let result: unknown;
    worker.handle("send", async (_, ctx) => {
      const granted = ctx.checkpoint(
        "first",
        async () => {
          entered.resolve();
          await finish.promise;
          return "provider-result";
        },
        options,
      );
      await entered.promise;
      await ctx.checkpoint("second", unexpected, options).catch(() => null);
      await ctx.checkpoint("third", unexpected, options).catch(() => null);
      finish.resolve();
      result = await granted;
      return null;
    });
    await worker.runOnce();
    expect(queue.checkpointPermit).toHaveBeenCalledTimes(2);
    expect(unexpected).not.toHaveBeenCalled();
    expect(queue.saveCheckpoint).toHaveBeenCalledOnce();
    expect(saved.get("first")?.value).toBe("provider-result");
    expect(result).toBe("provider-result");
    expect(queue.expireOwned).toHaveBeenCalledOnce();
    expect(queue.fail.mock.calls[0]?.[2]).toBe(failure);
    expect(queue.complete).not.toHaveBeenCalled();
  });

  it.each(["caught", "pending"])(
    "keeps a terminal handler error when a permit failure is %s",
    async (timing) => {
      vi.useFakeTimers();
      const { worker, queue } = setup();
      const entered = deferred();
      const reply = deferred();
      const terminal = new CheckpointInputConflictError(task.id, "other", "stored", "new");
      queue.checkpointPermit.mockImplementation(async () => {
        entered.resolve();
        await reply.promise;
        throw new Error("lost reply");
      });
      worker.handle("send", async (_, ctx) => {
        const admission = ctx.checkpoint("send", () => 1, options).catch(() => null);
        await entered.promise;
        if (timing === "caught") {
          reply.resolve();
          await admission;
        }
        throw terminal;
      });
      const run = worker.runOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(queue.fail).toHaveBeenCalledTimes(timing === "pending" ? 0 : 1);
      reply.resolve();
      await run;
      expect(queue.expireOwned).toHaveBeenCalledOnce();
      expect(queue.fail.mock.calls[0]?.[2]).toBe(terminal);
      expect(queue.fail.mock.calls[0]?.[3]).toBe(-1);
      expect(queue.complete).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["propagate", "caught"],
    ["propagate", "pending"],
    ["propagate", "stale"],
    ["return", "pending"],
    ["replace", "pending"],
  ])("handles a sleep signal (%s) with a %s permit failure", async (action, timing) => {
    vi.useFakeTimers();
    const { worker, queue } = setup();
    const { records } = captureLogs();
    const entered = deferred();
    const reply = deferred();
    const unexpected = vi.fn<() => number>(() => 1);
    queue.checkpointPermit.mockImplementation(async () => {
      entered.resolve();
      await reply.promise;
      if (timing === "stale") return { status: "stale" };
      throw new Error("lost reply");
    });
    let signal: unknown;
    worker.handle("send", async (_, ctx) => {
      const admission = ctx.checkpoint("send", unexpected, options).catch(() => null);
      await entered.promise;
      if (timing === "caught") {
        reply.resolve();
        await admission;
      }
      try {
        await ctx.sleep("pause", 1000);
      } catch (error) {
        signal = error;
        if (action === "propagate") throw error;
        if (action === "replace") throw new Error("replacement", { cause: error });
      }
      return null;
    });
    const run = worker.runOnce();
    await vi.advanceTimersByTimeAsync(1);
    reply.resolve();
    await run;
    expect(typeof signal).toBe("symbol");
    expect(
      records.filter((record) => record.eventName === "workhorse.handler.signal_swallowed"),
    ).toHaveLength(action === "propagate" ? 0 : 1);
    expect(unexpected).not.toHaveBeenCalled();
    expect(queue.expireOwned).not.toHaveBeenCalled();
    expect(queue.complete).not.toHaveBeenCalled();
    expect(queue.releaseOwned).not.toHaveBeenCalled();
    expect(queue.fail).not.toHaveBeenCalled();
  });

  it.each(["shutdown", "cancel", "stale"])(
    "stops the callback, drain, join and turn on %s",
    async (cause) => {
      vi.useFakeTimers();
      const { worker, queue } = setup();
      const { decisions } = captureLogs();
      const entered = deferred();
      const wrong = vi.fn<() => boolean>(() => true);
      const stopped: string[] = [];
      queue.checkpointPermit
        .mockResolvedValueOnce({ status: "granted" })
        .mockResolvedValue({ status: "denied" });
      if (cause !== "shutdown")
        queue.heartbeatStatus.mockResolvedValue(cause === "cancel" ? "cancel_requested" : "stale");
      worker.handle("send", async (_, ctx) => {
        const first = ctx.checkpoint(
          "first",
          async () => {
            entered.resolve();
            return ctx.checkpoint("first", wrong, options);
          },
          options,
        );
        await entered.promise;
        const calls = [
          first,
          ctx.checkpoint("drain", wrong, options),
          ctx.checkpoint("queued", wrong, options),
        ];
        const results = await Promise.allSettled(calls);
        stopped.push(...results.map((result) => result.status));
        await expect(
          ctx.checkpoint("first", wrong, { ...options, permit: { budget: "", cost: 0 } }),
        ).rejects.toBeInstanceOf(TypeError);
        throw new Error("stopped");
      });
      const run = worker.runOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(queue.checkpointPermit).toHaveBeenCalledTimes(2);
      if (cause === "shutdown") abortWorkerHandlers(worker);
      else await vi.advanceTimersByTimeAsync(5_000);
      await run;
      expect(stopped).toEqual(["rejected", "rejected", "rejected"]);
      expect(decisions()).toHaveLength(1);
      expect(queue.releaseOwned).toHaveBeenCalledTimes(cause === "shutdown" ? 1 : 0);
      expect(queue.acknowledgeCancel).toHaveBeenCalledTimes(cause === "cancel" ? 1 : 0);
      expect(queue.saveCheckpoint).not.toHaveBeenCalled();
      expect(wrong).not.toHaveBeenCalled();
      expect(queue.fail).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["return", "accepted"],
    ["throw", "accepted"],
    ["return", "stale"],
    ["throw", "stale"],
  ] as const)(
    "processes a scheduled decision after a swallowed signal: %s, heartbeat %s",
    async (finish, heartbeat) => {
      vi.useFakeTimers();
      const { worker, queue } = setup();
      const { records } = captureLogs();
      const pending = deferred<CheckpointPermitResult>();
      const effect = vi.fn<() => boolean>(() => false);
      let signal: unknown;
      queue.checkpointPermit.mockReturnValue(pending.promise);
      queue.heartbeatStatus.mockResolvedValue(heartbeat);
      worker.handle("send", async (_, ctx) => {
        try {
          return await ctx.checkpoint("name", effect, options);
        } catch (error) {
          signal = error;
        }
        if (finish === "throw") throw new Error("replacement");
        return true;
      });
      const run = worker.runOnce();
      await vi.advanceTimersByTimeAsync(5_001);
      expect(queue.heartbeatStatus).toHaveBeenCalledOnce();
      pending.resolve({ status: "scheduled" });
      await run;
      expect(typeof signal).toBe("symbol");
      expect(
        records.filter((record) => record.eventName === "workhorse.handler.signal_swallowed"),
      ).toHaveLength(1);
      expect(effect).not.toHaveBeenCalled();
      expect(queue.complete).not.toHaveBeenCalled();
      expect(queue.fail).not.toHaveBeenCalled();
    },
  );

  it("breaks a nested permit drain at the confirmed attempt timeout", async () => {
    vi.useFakeTimers({ now: 0 });
    const { worker, queue } = setup();
    queue.claim.mockResolvedValue({
      ...task,
      leaseExpiresAt: new Date(30_000),
      attemptTimeoutAt: new Date(1000),
    });
    queue.expireOwned.mockResolvedValue("timeout_exceeded");
    queue.checkpointPermit
      .mockResolvedValueOnce({ status: "granted" })
      .mockResolvedValue({ status: "denied" });
    const unexpected = vi.fn<() => number>(() => 1);
    worker.handle("send", (_, context) =>
      context.checkpoint("outer", () => context.checkpoint("inner", unexpected, options), options),
    );
    const run = worker.runOnce();
    await vi.advanceTimersByTimeAsync(1001);
    await run;
    expect(queue.expireOwned).toHaveBeenCalledOnce();
    expect(queue.checkpointPermit).toHaveBeenCalledTimes(2);
    expect(unexpected).not.toHaveBeenCalled();
    expect(queue.fail).not.toHaveBeenCalled();
    expect(queue.saveCheckpoint).not.toHaveBeenCalled();
  });

  it("waits for an in-flight decision before settlement even when another waiter aborts", async () => {
    vi.useFakeTimers();
    const { worker, queue } = setup();
    const pending = deferred<CheckpointPermitResult>();
    queue.checkpointPermit.mockReturnValue(pending.promise);
    const operation = vi.fn<() => boolean>(() => true);
    worker.handle("send", async (_, ctx) =>
      Promise.all([
        ctx.checkpoint("first", operation, options),
        ctx.checkpoint("second", operation, options),
      ]),
    );
    const run = worker.runOnce();
    await vi.advanceTimersByTimeAsync(1);
    abortWorkerHandlers(worker);
    await vi.advanceTimersByTimeAsync(1);
    expect(queue.releaseOwned).not.toHaveBeenCalled();
    pending.resolve({ status: "granted" });
    await run;
    expect(queue.releaseOwned).toHaveBeenCalledOnce();
    expect(queue.checkpointPermit).toHaveBeenCalledOnce();
    expect(operation).not.toHaveBeenCalled();
  });

  it("validates every overlapping call before lease checks, without normalizing names", async () => {
    const { worker, queue } = setup();
    const pending = deferred<CheckpointPermitResult>();
    queue.checkpointPermit.mockReturnValue(pending.promise);
    const operation = vi.fn<() => boolean>(() => true);
    const name = "😀".repeat(200);
    const budget = "é".repeat(128);
    worker.handle("send", async (_, ctx) => {
      const first = ctx.checkpoint(name, operation, { permit: { budget, cost: 1_000_000 } });
      for (const invalid of ["", "\0", "\ud800", `${name}x`])
        await expect(ctx.checkpoint(invalid, operation, options)).rejects.toBeInstanceOf(TypeError);
      for (const invalid of ["", "\0", "\udfff", `${budget}x`])
        await expect(
          ctx.checkpoint(name, operation, { permit: { budget: invalid } }),
        ).rejects.toBeInstanceOf(TypeError);
      for (const cost of [null, true, "2", -1, 0, 1_000_001, 1.5, NaN, Infinity])
        await expect(
          ctx.checkpoint(name, operation, { permit: { budget, cost: cost as number } }),
        ).rejects.toBeInstanceOf(RangeError);
      pending.resolve({ status: "granted" });
      return first;
    });
    await worker.runOnce();
    expect(queue.fail).not.toHaveBeenCalled();
    expect(queue.checkpointPermit).toHaveBeenCalledExactlyOnceWith(
      task,
      worker.id,
      name,
      null,
      budget,
      1_000_000,
      true,
    );
    expect(operation).toHaveBeenCalledOnce();
  });
});
