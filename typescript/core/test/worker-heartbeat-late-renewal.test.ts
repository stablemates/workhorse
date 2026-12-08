import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerTelemetryProvider,
  Worker,
  type WorkerQueueApi,
  type WorkhorseTelemetryProvider,
} from "../src/index.js";
import type { ClaimedTask, HeartbeatStatus } from "../src/types.js";

// A late renewal is an accepted heartbeat whose answer arrives when the local lease window before
// it has less than one heartbeat interval left (SM-2103).

let unregister: (() => void) | undefined;

afterEach(() => {
  unregister?.();
  unregister = undefined;
});

function installCapture() {
  const emitLog = vi.fn<NonNullable<WorkhorseTelemetryProvider["emitLog"]>>();
  const counts = new Map<string, number[]>();
  unregister = registerTelemetryProvider({
    emitLog,
    createCounter: (name) => ({
      add(value) {
        counts.set(name, [...(counts.get(name) ?? []), value]);
      },
    }),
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
  const lateLogs = () =>
    emitLog.mock.calls
      .map(([record]) => record)
      .filter((record) => record.eventName === "workhorse.worker.heartbeat_late");
  return { lateLogs, lateCounts: () => counts.get("workhorse.worker.heartbeat.late_renewal") };
}

function claimedTask(id: string, leaseMs: number): ClaimedTask {
  return {
    id,
    queue: "default",
    type: "late-renewal",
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
    leaseExpiresAt: new Date(Date.now() + leaseMs),
  };
}

// A queue whose heartbeat answers `accepted` after `delayMs`. `answers` counts the answers.
function queueWithHeartbeatDelay(id: string, leaseMs: number, delayMs: number) {
  let answers = 0;
  const completed: string[] = [];
  const queue = {
    defaultQueue: "default",
    claim: async () => claimedTask(id, leaseMs),
    heartbeatStatus: async (): Promise<HeartbeatStatus> => {
      await sleep(delayMs);
      answers += 1;
      return "accepted";
    },
    complete: async (task: ClaimedTask) => {
      completed.push(task.id);
      return true;
    },
    fail: async () => "failed",
    tick: async () => [],
    runMaintenance: async () => [],
  } as unknown as WorkerQueueApi;
  return { queue, completed, answers: () => answers };
}

describe("late heartbeat renewals", () => {
  it("warns once for a round whose accepted renewal had less than one interval left", async () => {
    const { lateLogs, lateCounts } = installCapture();
    // The first round leaves at about 300 ms and its answer arrives at about 750 ms. The window
    // from the claim ends at 1,000 ms, so about 250 ms remain: less than the 300 ms interval.
    const { queue, completed, answers } = queueWithHeartbeatDelay("late-renewal", 1_000, 450);
    const worker = new Worker(queue, {
      registryIntervalMs: 0,
      leaseMs: 1_000,
      heartbeatMs: 300,
    }).handle("late-renewal", async () => {
      await vi.waitFor(() => expect(answers()).toBeGreaterThanOrEqual(1), { timeout: 3_000 });
      await vi.waitFor(() => expect(lateLogs().length).toBeGreaterThanOrEqual(1), {
        timeout: 1_000,
      });
      return null;
    });

    await expect(worker.runOnce()).resolves.toBe(true);

    // One round with one late renewal writes exactly one record and counts exactly once.
    expect(lateLogs()).toHaveLength(1);
    const [record] = lateLogs();
    expect(record?.severity).toBe("warn");
    expect(record?.attributes).toEqual({
      "workhorse.worker.id": expect.any(String),
      "workhorse.task.count": 1,
      "workhorse.heartbeat.margin_ms": expect.any(Number),
      "workhorse.heartbeat.interval_ms": 300,
    });
    const margin = record?.attributes["workhorse.heartbeat.margin_ms"] as number;
    expect(margin).toBeGreaterThanOrEqual(0);
    expect(margin).toBeLessThan(300);
    expect(lateCounts()).toEqual([1]);
    expect(completed).toEqual(["late-renewal"]);
  });

  it("writes nothing for a renewal with more than one interval left", async () => {
    const { lateLogs, lateCounts } = installCapture();
    const { queue, completed, answers } = queueWithHeartbeatDelay("timely-renewal", 3_000, 0);
    const worker = new Worker(queue, {
      registryIntervalMs: 0,
      leaseMs: 3_000,
      heartbeatMs: 100,
    }).handle("late-renewal", async () => {
      await vi.waitFor(() => expect(answers()).toBeGreaterThanOrEqual(3), { timeout: 3_000 });
      return null;
    });

    await expect(worker.runOnce()).resolves.toBe(true);

    expect(lateLogs()).toEqual([]);
    expect(lateCounts()).toBeUndefined();
    expect(completed).toEqual(["timely-renewal"]);
  });
});
