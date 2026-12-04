import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerTelemetryProvider,
  Worker,
  type Queryable,
  type WorkerQueueApi,
  type WorkhorseTelemetryProvider,
} from "../src/index.js";
import { subscribeToTaskNotifications } from "../src/notifications.js";

function installLogCapture() {
  const emitLog = vi.fn<NonNullable<WorkhorseTelemetryProvider["emitLog"]>>();
  const unregister = registerTelemetryProvider({
    emitLog,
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
  return { emitLog, unregister };
}

function createQueueWithControllableListener() {
  let listening = false;
  let wakeCallback: (() => void) | undefined;
  let subscribed = false;

  const queue = {
    defaultQueue: "default",
    claim: async () => null,
    claimMany: async () => [],
    complete: async () => true,
    fail: async () => "failed",
    heartbeatStatus: async () => "accepted",
    tick: async () => [],
    runMaintenance: async () => [],
    subscribeToTaskNotifications: async (_queueName: string, wake: () => void) => {
      subscribed = true;
      wakeCallback = wake;
      return {
        isListening: () => listening,
        close: async () => {
          listening = false;
        },
      };
    },
  } as unknown as WorkerQueueApi;

  return {
    queue,
    isSubscribed: () => subscribed,
    connect: () => {
      listening = true;
      wakeCallback?.();
    },
    drop: () => {
      listening = false;
      wakeCallback?.();
    },
  };
}

describe("Worker polling_only startup grace", () => {
  let unregisterTelemetry: (() => void) | undefined;

  afterEach(() => {
    unregisterTelemetry?.();
    unregisterTelemetry = undefined;
  });

  it("does not log polling_only when the listener connects within the startup grace period", async () => {
    const { emitLog, unregister } = installLogCapture();
    unregisterTelemetry = unregister;
    const harness = createQueueWithControllableListener();
    const worker = new Worker(harness.queue, { registryIntervalMs: 0, pollMs: 10 });
    (worker as unknown as { listenerStartupGraceMs: number }).listenerStartupGraceMs = 150;

    const running = worker.run();
    await vi.waitFor(() => expect(harness.isSubscribed()).toBe(true));

    // Stay disconnected briefly inside the grace period, then connect.
    await sleep(30);
    expect(
      emitLog.mock.calls.filter(([log]) => log.eventName === "workhorse.worker.polling_only"),
    ).toHaveLength(0);

    harness.connect();
    // Wait past the original grace deadline while connected.
    await sleep(160);

    worker.stop();
    await running;

    expect(
      emitLog.mock.calls.filter(([log]) => log.eventName === "workhorse.worker.polling_only"),
    ).toHaveLength(0);
  });

  it("logs polling_only once when the listener does not connect within the startup grace period", async () => {
    const { emitLog, unregister } = installLogCapture();
    unregisterTelemetry = unregister;
    const harness = createQueueWithControllableListener();
    const worker = new Worker(harness.queue, { registryIntervalMs: 0, pollMs: 10 });
    (worker as unknown as { listenerStartupGraceMs: number }).listenerStartupGraceMs = 60;

    const running = worker.run();
    await vi.waitFor(() => expect(harness.isSubscribed()).toBe(true));

    await vi.waitFor(() =>
      expect(
        emitLog.mock.calls.filter(([log]) => log.eventName === "workhorse.worker.polling_only"),
      ).toHaveLength(1),
    );

    // Additional poll passes do not repeat the warning while still disconnected.
    await sleep(50);
    worker.stop();
    await running;

    const warnings = emitLog.mock.calls.filter(
      ([log]) => log.eventName === "workhorse.worker.polling_only",
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![0].severity).toBe("warn");
  });

  it("logs polling_only immediately when the listener drops after connecting", async () => {
    const { emitLog, unregister } = installLogCapture();
    unregisterTelemetry = unregister;
    const harness = createQueueWithControllableListener();
    const worker = new Worker(harness.queue, { registryIntervalMs: 0, pollMs: 5_000 });
    (worker as unknown as { listenerStartupGraceMs: number }).listenerStartupGraceMs = 5_000;

    const running = worker.run();
    await vi.waitFor(() => expect(harness.isSubscribed()).toBe(true));

    harness.connect();
    await sleep(20);
    expect(
      emitLog.mock.calls.filter(([log]) => log.eventName === "workhorse.worker.polling_only"),
    ).toHaveLength(0);

    // Dropping after connecting logs immediately without waiting for the 5 s grace period.
    harness.drop();
    await vi.waitFor(() =>
      expect(
        emitLog.mock.calls.filter(([log]) => log.eventName === "workhorse.worker.polling_only"),
      ).toHaveLength(1),
    );

    worker.stop();
    await running;

    expect(
      emitLog.mock.calls.filter(([log]) => log.eventName === "workhorse.worker.polling_only"),
    ).toHaveLength(1);
  });

  it("logs polling_only immediately through TaskNotificationHub when a busy worker loses its listener", async () => {
    const { emitLog, unregister } = installLogCapture();
    unregisterTelemetry = unregister;

    let connectCount = 0;
    let activeClient:
      | (EventEmitter & { query: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> })
      | undefined;
    let releaseSecondConnect: (() => void) | undefined;
    const fakePool = {
      options: { max: 4 },
      query: vi.fn<Queryable["query"]>(async () => ({
        command: "",
        rowCount: 0,
        oid: 0,
        fields: [],
        rows: [],
      })),
      connect: vi.fn<() => Promise<unknown>>(async () => {
        connectCount += 1;
        if (connectCount > 1) {
          await new Promise<void>((resolve) => {
            releaseSecondConnect = resolve;
          });
        }
        const client = Object.assign(new EventEmitter(), {
          query: vi.fn<() => Promise<{ rows: unknown[] }>>(async () => ({ rows: [] })),
          release: vi.fn<() => void>(),
        });
        activeClient = client;
        return client;
      }),
    };

    let releaseHandler!: () => void;
    const handlerStarted = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let finishHandler!: () => void;
    const handlerGate = new Promise<void>((resolve) => {
      finishHandler = resolve;
    });
    let claimedOnce = false;

    const queue = {
      defaultQueue: "default",
      claim: async () => null,
      claimMany: async () => {
        if (claimedOnce) return [];
        claimedOnce = true;
        return [
          {
            id: "task-1",
            queue: "default",
            type: "busy",
            payload: {},
            attempt: 1,
            maxAttempts: 3,
            fenceToken: 1,
            leaseExpiresAt: new Date(Date.now() + 30_000),
          },
        ];
      },
      complete: async () => true,
      fail: async () => "failed",
      heartbeatStatus: async () => "accepted",
      tick: async () => [],
      runMaintenance: async () => [],
      subscribeToTaskNotifications: (
        queueName: string,
        wake: () => void,
        error: (err: unknown) => void,
      ) =>
        subscribeToTaskNotifications(fakePool as unknown as Queryable, {
          queueName,
          wake,
          error,
        }),
    } as unknown as WorkerQueueApi;

    const worker = new Worker(queue, {
      concurrency: 1,
      registryIntervalMs: 0,
      pollMs: 5_000,
    });
    worker.handle("busy", async () => {
      releaseHandler();
      await handlerGate;
    });

    const running = worker.run();
    await handlerStarted;
    await vi.waitFor(() =>
      expect(activeClient?.query).toHaveBeenCalledWith("LISTEN workhorse_tasks"),
    );
    // Wait a tick for TaskNotificationHub to finish LISTEN and mark listening = true.
    await sleep(20);
    expect(
      emitLog.mock.calls.filter(([log]) => log.eventName === "workhorse.worker.polling_only"),
    ).toHaveLength(0);

    // Drop the real hub connection while the worker's only slot is occupied by the busy handler.
    activeClient!.emit("end");
    await vi.waitFor(() =>
      expect(
        emitLog.mock.calls.filter(([log]) => log.eventName === "workhorse.worker.polling_only"),
      ).toHaveLength(1),
    );

    finishHandler();
    releaseSecondConnect?.();
    worker.stop();
    await running;
  });
});
