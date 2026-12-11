import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportHeartbeatStatuses } from "../src/queue/claim-lease-fence.js";
import {
  recordCancellation,
  recordHandlerExecution,
  recordHeartbeatFailure,
  recordHeartbeatLateRenewals,
  recordHeartbeatRoundFailure,
  recordMaintenanceMetrics,
  recordRedrive,
  recordScheduleFired,
  registerTelemetryProvider,
  telemetryMetrics,
  type WorkhorseTelemetryProvider,
} from "../src/telemetry.js";
import type { ClaimedTask, HeartbeatBatchStatus } from "../src/types.js";
import { Worker, type WorkerQueueApi } from "../src/worker.js";

// A metrics provider that throws must not change a worker result or stop a worker loop. Each value
// is lost alone, and the other instruments continue (SM-2110, SM-2111).

type LogRecord = Parameters<WorkhorseTelemetryProvider["emitLog"]>[0];

interface Capture {
  /** The names of the instruments that got a value, also a value that then threw. */
  seen: Set<string>;
  logs: LogRecord[];
}

/**
 * Registers a provider whose instruments throw for each name that `throwsOn` accepts. With
 * `at: "create"`, the provider throws when it makes that instrument, not when it takes a value.
 * With `at: "promise"`, the instrument returns a promise that rejects, as an async method does.
 */
function throwingProvider(
  throwsOn: (name: string) => boolean,
  at: "value" | "create" | "promise" = "value",
): Capture & { unregister: () => void } {
  const capture: Capture = { seen: new Set(), logs: [] };
  const instrument = (name: string) => {
    if (at === "create" && throwsOn(name)) throw new Error(`metrics provider failed: ${name}`);
    const take = () => {
      capture.seen.add(name);
      if (!throwsOn(name)) return undefined;
      if (at === "promise") return Promise.reject(new Error(`metrics provider failed: ${name}`));
      throw new Error(`metrics provider failed: ${name}`);
    };
    return { add: take, record: take };
  };
  const unregister = registerTelemetryProvider({
    emitLog: (record) => capture.logs.push(record),
    createCounter: instrument,
    createHistogram: instrument,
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
  return { ...capture, unregister };
}

function claimedTask(id: string, type: string): ClaimedTask {
  return {
    id,
    queue: "default",
    type,
    priority: 0,
    payload: null,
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
    leaseExpiresAt: new Date(Date.now() + 3_000),
  };
}

/** Gives one value to each queue and worker instrument, through each recording function. */
function recordEachInstrument(): void {
  const task = claimedTask("isolation-task", "isolation");
  for (const metric of Object.values(telemetryMetrics)) {
    if ("add" in metric) metric.add(1, {});
    else metric.record(1, {});
  }
  recordHandlerExecution(task.queue, task.type, "succeeded");
  recordMaintenanceMetrics({
    loop: "tick",
    phase: "promote",
    rowsAffected: 1,
    durationMs: 2,
    skippedLock: false,
    error: new Error("phase failed"),
  });
  recordCancellation("cancel_requested");
  recordRedrive("redriven");
  recordScheduleFired("isolation", "nightly", new Date(Date.now() - 1_000));
  recordHeartbeatFailure("stale");
  recordHeartbeatRoundFailure(new Error("round failed"));
  recordHeartbeatLateRenewals(1);
  reportHeartbeatStatuses([task], "isolation-worker", new Map([[task.id, "stale"]]));
}

describe("a metrics provider that throws", () => {
  let unregister: (() => void) | undefined;
  const unhandled: unknown[] = [];
  const recordUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", recordUnhandled);
  });

  afterEach(() => {
    unregister?.();
    unregister = undefined;
    process.off("unhandledRejection", recordUnhandled);
  });

  it("loses only the value of the instrument that throws", () => {
    const all = throwingProvider(() => false);
    recordEachInstrument();
    all.unregister();
    const names = [...all.seen].toSorted();
    expect(names).toHaveLength(Object.keys(telemetryMetrics).length);

    for (const at of ["value", "create"] as const) {
      for (const name of names) {
        const capture = throwingProvider((candidate) => candidate === name, at);
        unregister = capture.unregister;
        expect(() => recordEachInstrument(), `${name} throws at ${at}`).not.toThrow();
        expect([...capture.seen].filter((seen) => seen !== name).toSorted()).toEqual(
          names.filter((other) => other !== name),
        );
        capture.unregister();
        unregister = undefined;
      }
    }
  });

  it("makes the instrument again on the new provider after a failed create", () => {
    const values: string[] = [];
    let createFails = false;
    const register = (label: string) =>
      registerTelemetryProvider({
        emitLog: () => undefined,
        createCounter: () => {
          if (createFails) throw new Error(`provider ${label} cannot make the counter`);
          return { add: () => values.push(label) };
        },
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

    unregister = register("A");
    telemetryMetrics.completed.add(1, {});
    unregister();
    unregister = register("B");
    createFails = true;
    expect(() => telemetryMetrics.completed.add(1, {})).not.toThrow();
    createFails = false;
    telemetryMetrics.completed.add(1, {});

    // Provider A got only its own value. Provider B got the value after it recovered.
    expect(values).toEqual(["A", "B"]);
  });

  it("does not change the settlement of a lease when the rejection counter throws", async () => {
    const capture = throwingProvider((name) => name === "workhorse.worker.heartbeat.failure");
    unregister = capture.unregister;
    const task = claimedTask("rejected-lease", "rejected-lease");
    const acknowledged: string[] = [];
    let claimed = false;
    const queue = {
      defaultQueue: "default",
      claim: async () => {
        if (claimed) return null;
        claimed = true;
        return task;
      },
      complete: async () => true,
      fail: async () => "failed",
      heartbeatStatus: async () => "accepted",
      // The heartbeat of the queue counts each status that is not accepted.
      heartbeatMany: async (tasks: readonly ClaimedTask[], workerId: string) => {
        const statuses = new Map<string, HeartbeatBatchStatus>(
          tasks.map((each) => [each.id, "cancel_requested"]),
        );
        reportHeartbeatStatuses(tasks, workerId, statuses);
        return statuses;
      },
      acknowledgeCancel: async (canceled: ClaimedTask) => {
        acknowledged.push(canceled.id);
        return true;
      },
      tick: async () => [],
      runMaintenance: async () => [],
    } as unknown as WorkerQueueApi;
    const worker = new Worker(queue, {
      registryIntervalMs: 0,
      leaseMs: 3_000,
      heartbeatMs: 50,
    }).handle("rejected-lease", async (_payload, context) => {
      await new Promise<void>((resolve) => {
        context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw context.signal.reason;
    });

    await expect(worker.runOnce()).resolves.toBe(true);

    expect(capture.seen).toContain("workhorse.worker.heartbeat.failure");
    // The cancel request settled the attempt, and the lease watchdog did not end it.
    expect(acknowledged).toEqual([task.id]);
    expect(unhandled).toEqual([]);
  });

  it("keeps the round error and the heartbeat when the round-failure counter throws", async () => {
    const capture = throwingProvider((name) => name === "workhorse.worker.heartbeat.round_failure");
    unregister = capture.unregister;
    const task = claimedTask("failed-round", "failed-round");
    const completed: string[] = [];
    let rounds = 0;
    let claimed = false;
    const queue = {
      defaultQueue: "default",
      claim: async () => {
        if (claimed) return null;
        claimed = true;
        return task;
      },
      complete: async (done: ClaimedTask) => {
        completed.push(done.id);
        return true;
      },
      fail: async () => "failed",
      heartbeatStatus: async () => "accepted",
      heartbeatMany: async (tasks: readonly ClaimedTask[]) => {
        rounds += 1;
        if (rounds === 1) throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
        return new Map<string, HeartbeatBatchStatus>(tasks.map((each) => [each.id, "accepted"]));
      },
      tick: async () => [],
      runMaintenance: async () => [],
    } as unknown as WorkerQueueApi;
    const worker = new Worker(queue, {
      registryIntervalMs: 0,
      leaseMs: 3_000,
      heartbeatMs: 50,
    }).handle("failed-round", async () => {
      // A round after the failed round renews the lease, so the heartbeat continues.
      await vi.waitFor(() => expect(rounds).toBeGreaterThanOrEqual(3), { timeout: 2_000 });
      return null;
    });

    await expect(worker.runOnce()).resolves.toBe(true);
    // A rejected handler of the round gives an unhandled rejection in a later turn.
    await sleep(20);

    expect(capture.seen).toContain("workhorse.worker.heartbeat.round_failure");
    expect(completed).toEqual([task.id]);
    const failed = capture.logs.filter(
      (record) => record.eventName === "workhorse.worker.heartbeat_round_failed",
    );
    expect(failed).toHaveLength(1);
    // The record keeps the error of the round, not the error of the provider.
    expect(failed[0]?.attributes["workhorse.heartbeat.failure_reason"]).toBe("connection");
    expect(unhandled).toEqual([]);
  });

  it("does not give an unhandled rejection for an instrument that returns a rejected promise", async () => {
    const capture = throwingProvider(() => true, "promise");
    unregister = capture.unregister;
    recordEachInstrument();
    await sleep(20);

    expect(capture.seen.size).toBe(Object.keys(telemetryMetrics).length);
    expect(unhandled).toEqual([]);
  });

  it("keeps the record of a round whose error has a getter that throws", async () => {
    const capture = throwingProvider(() => false);
    unregister = capture.unregister;
    const unreadable = new Error("socket reset");
    Object.defineProperty(unreadable, "cause", {
      get() {
        throw new Error("the cause cannot be read");
      },
    });
    const task = claimedTask("unreadable-round", "unreadable-round");
    const completed: string[] = [];
    let rounds = 0;
    let claimed = false;
    const queue = {
      defaultQueue: "default",
      claim: async () => {
        if (claimed) return null;
        claimed = true;
        return task;
      },
      complete: async (done: ClaimedTask) => {
        completed.push(done.id);
        return true;
      },
      fail: async () => "failed",
      heartbeatStatus: async () => "accepted",
      heartbeatMany: async (tasks: readonly ClaimedTask[]) => {
        rounds += 1;
        if (rounds === 1) throw unreadable;
        return new Map<string, HeartbeatBatchStatus>(tasks.map((each) => [each.id, "accepted"]));
      },
      tick: async () => [],
      runMaintenance: async () => [],
    } as unknown as WorkerQueueApi;
    const worker = new Worker(queue, {
      registryIntervalMs: 0,
      leaseMs: 3_000,
      heartbeatMs: 50,
    }).handle("unreadable-round", async () => {
      await vi.waitFor(() => expect(rounds).toBeGreaterThanOrEqual(3), { timeout: 2_000 });
      return null;
    });

    await expect(worker.runOnce()).resolves.toBe(true);
    await sleep(20);

    expect(completed).toEqual([task.id]);
    const failed = capture.logs.filter(
      (record) => record.eventName === "workhorse.worker.heartbeat_round_failed",
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.attributes["workhorse.heartbeat.failure_reason"]).toBe("other");
    expect(capture.seen).toContain("workhorse.worker.heartbeat.round_failure");
    expect(unhandled).toEqual([]);
  });

  it("does not stop the maintenance loop when each maintenance instrument throws", async () => {
    const capture = throwingProvider((name) => name.startsWith("workhorse.maintenance."));
    unregister = capture.unregister;
    let ticks = 0;
    const queue = {
      defaultQueue: "default",
      claim: async () => null,
      claimMany: async () => [],
      complete: async () => true,
      fail: async () => "failed",
      heartbeatStatus: async () => "accepted",
      tick: async () => {
        ticks += 1;
        return [
          { phase: "promote", rowsAffected: 1, durationMs: 1, skippedLock: false, error: null },
          { phase: "recover", rowsAffected: 0, durationMs: 1, skippedLock: false, error: "57014" },
        ];
      },
      runMaintenance: async () => [],
      deregisterWorker: async () => undefined,
    } as unknown as WorkerQueueApi;
    const reported: string[] = [];
    const worker = new Worker(queue, {
      registryIntervalMs: 0,
      pollMs: 5,
      maintenanceIntervalMs: 100,
      onMaintenance: (telemetry) => reported.push(telemetry.phase),
    });
    const run = worker.run();
    try {
      await vi.waitFor(() => expect(ticks).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
    } finally {
      worker.stop();
    }
    await expect(run).resolves.toBeUndefined();

    expect(capture.seen).toEqual(
      new Set([
        "workhorse.maintenance.drift",
        "workhorse.maintenance.runs",
        "workhorse.maintenance.rows",
        "workhorse.maintenance.duration",
        "workhorse.maintenance.errors",
      ]),
    );
    // Each phase of each pass reached the reporter after its measurements.
    expect(reported.length).toBeGreaterThanOrEqual(2 * (ticks - 1));
    expect(reported.slice(0, 2)).toEqual(["promote", "recover"]);
    expect(unhandled).toEqual([]);
  });
});
