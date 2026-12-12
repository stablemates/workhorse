import { runInNewContext } from "node:vm";
import { metrics } from "@opentelemetry/api";
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import type { QueryResult, QueryResultRow } from "pg";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerQueueApi } from "../src/worker.js";
import type { ClaimedTask, Queryable } from "../src/types.js";
import { answerSchemaCheck } from "./support/schema-check.js";

const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
const reader = new PeriodicExportingMetricReader({
  exporter,
  exportIntervalMillis: 60_000,
});
const provider = new MeterProvider({ readers: [reader] });
metrics.setGlobalMeterProvider(provider);
registerOpenTelemetry();

function queryResult<R extends QueryResultRow>(rows: R[]): QueryResult<R> {
  return {
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  };
}

function metric(name: string) {
  return exporter
    .getMetrics()
    .flatMap((resource) => resource.scopeMetrics)
    .flatMap((scope) => scope.metrics)
    .find((candidate) => candidate.descriptor.name === name);
}

async function collect(): Promise<void> {
  await provider.forceFlush();
}

async function unsupportedWorkerQueueOperation(): Promise<never> {
  throw new Error("Worker queue operation was not configured for this test");
}

const workerQueueDefaults: WorkerQueueApi = {
  defaultQueue: "default",
  claim: async () => null,
  recordBatchDispatch: async () => undefined,
  recordBatchFailure: async () => undefined,
  heartbeatStatus: unsupportedWorkerQueueOperation,
  expireOwned: unsupportedWorkerQueueOperation,
  releaseOwned: unsupportedWorkerQueueOperation,
  acknowledgeCancel: unsupportedWorkerQueueOperation,
  listCheckpoints: unsupportedWorkerQueueOperation,
  saveCheckpoint: unsupportedWorkerQueueOperation,
  getProgress: unsupportedWorkerQueueOperation,
  updateProgress: unsupportedWorkerQueueOperation,
  listWaits: unsupportedWorkerQueueOperation,
  scheduleWait: unsupportedWorkerQueueOperation,
  waitForSignal: unsupportedWorkerQueueOperation,
  waitForHuman: unsupportedWorkerQueueOperation,
  createChild: unsupportedWorkerQueueOperation,
  createChildren: unsupportedWorkerQueueOperation,
  createChildrenAll: unsupportedWorkerQueueOperation,
  complete: unsupportedWorkerQueueOperation,
  fail: unsupportedWorkerQueueOperation,
  tick: async () => [],
  runMaintenance: async () => [],
  schedules: unsupportedWorkerQueueOperation,
  fireSchedule: unsupportedWorkerQueueOperation,
  fireDueSchedules: unsupportedWorkerQueueOperation,
  registerWorker: unsupportedWorkerQueueOperation,
  deregisterWorker: unsupportedWorkerQueueOperation,
  pruneWorkerRegistry: unsupportedWorkerQueueOperation,
};

function routine(name: string) {
  return { "workhorse.maintenance.routine": name };
}

function category(name: string) {
  return { "workhorse.retention.category": name };
}

function workerQueue(overrides: Partial<WorkerQueueApi>): WorkerQueueApi {
  return { ...workerQueueDefaults, ...overrides };
}

beforeEach(() => exporter.reset());
afterAll(() => provider.shutdown());

describe("Workhorse OpenTelemetry metrics", () => {
  it("counts accepted enqueue requests by queue and task type", async () => {
    const { Queue } = await import("../src/queue.js");
    const database: Queryable = {
      query: async <R extends QueryResultRow>() =>
        queryResult([
          { ordinal: 1, task_id: "task-1", outcome: "accepted" },
          { ordinal: 2, task_id: "task-2", outcome: "accepted" },
        ] as unknown as R[]),
    };
    const queue = new Queue(answerSchemaCheck(database), "mail");

    await queue.enqueueMany([
      { type: "email.send", payload: null, options: { queue: "" } },
      { type: "email.send", payload: null, options: { queue: "mail" } },
    ]);
    await collect();

    expect(metric("workhorse.tasks.enqueued")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
        value: 2,
      }),
    ]);
    expect(metric("workhorse.tasks.enqueue.outcomes")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.enqueue.outcome": "accepted",
          "workhorse.queue.name": "mail",
        },
        value: 2,
      }),
    ]);
  });

  it("counts every enqueue outcome by queue without keyed-request attributes", async () => {
    const { Queue } = await import("../src/queue.js");
    const outcomes = ["accepted", "replayed", "replaced", "non_replaceable", "coalesced"] as const;
    const database: Queryable = {
      query: async <R extends QueryResultRow>() =>
        queryResult(
          outcomes.map((outcome, index) => ({
            ordinal: index + 1,
            task_id: `task-${index + 1}`,
            outcome,
            reason: outcome === "non_replaceable" ? "not_pending" : null,
          })) as unknown as R[],
        ),
    };
    const queue = new Queue(answerSchemaCheck(database));

    await queue.enqueueManyWithResults([
      { type: "email.accepted", payload: null, options: { queue: "mail" } },
      {
        type: "email.replayed",
        payload: null,
        options: {
          queue: "mail",
          idempotency: { key: "secret-replayed", scope: "customer-42" },
        },
      },
      ...(["replaced", "non_replaceable"] as const).map((outcome) => ({
        type: `email.${outcome}`,
        payload: null,
        options: {
          queue: "mail",
          debounce: {
            key: `secret-${outcome}`,
            scope: "customer-42",
            windowMs: 1_000,
            schedule: "reset" as const,
          },
        },
      })),
      {
        type: "email.coalesced",
        payload: null,
        options: {
          queue: "mail",
          throttle: { key: "secret-coalesced", scope: "customer-42", windowMs: 1_000 },
        },
      },
    ]);
    await collect();

    expect(metric("workhorse.tasks.enqueue.outcomes")?.dataPoints).toEqual(
      outcomes.map((outcome) =>
        expect.objectContaining({
          attributes: {
            "workhorse.enqueue.outcome": outcome,
            "workhorse.queue.name": "mail",
          },
          value: 1,
        }),
      ),
    );
    expect(JSON.stringify(metric("workhorse.tasks.enqueue.outcomes")?.dataPoints)).not.toContain(
      "secret-",
    );
    expect(JSON.stringify(metric("workhorse.tasks.enqueue.outcomes")?.dataPoints)).not.toContain(
      "customer-42",
    );
  });

  it("records worker executions by bounded outcome with their duration", async () => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-1",
      queue: "mail",
      type: "email.send",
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
    const queue = workerQueue({
      claim: async () => task,
      complete: async () => true,
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
    }).handle("email.send", async () => null);

    await worker.runOnce();
    await collect();

    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": "succeeded",
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
        value: 1,
      }),
    ]);
    expect(metric("workhorse.handler.duration")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": "succeeded",
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
      }),
    ]);
  });

  it("records partial batch dispatch diagnostics", async () => {
    const { Worker } = await import("../src/worker.js");
    const tasks: ClaimedTask[] = [1, 2].map((value) => ({
      id: `batch-task-${value}`,
      queue: "mail",
      type: "email.batch",
      priority: value,
      payload: { value },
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
      fenceToken: BigInt(value),
      leaseExpiresAt: new Date(Date.now() + 30_000),
    }));
    const queue = workerQueue({
      claim: async () => tasks.shift() ?? null,
      complete: async () => true,
    });
    const worker = new Worker(queue, {
      queue: "mail",
      concurrency: 3,
      registryIntervalMs: 0,
    }).handleBatch<{ value: number }, null>("email.batch", { maxSize: 3, lingerMs: 1 }, (items) =>
      items.map(() => ({ status: "succeeded", result: null })),
    );

    await worker.runOnce();
    await collect();

    const attributes = {
      "workhorse.handler.batch.full": false,
      "workhorse.task.type": "email.batch",
      "workhorse.queue.name": "mail",
    };
    expect(metric("workhorse.handler.batch.size")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes,
        value: expect.objectContaining({ count: 1, sum: 2 }),
      }),
    ]);
    expect(metric("workhorse.handler.batch.linger")?.dataPoints).toEqual([
      expect.objectContaining({ attributes, value: expect.objectContaining({ count: 1 }) }),
    ]);
  });

  it("records a handler failure scheduled for another attempt as a retry", async () => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-2",
      queue: "mail",
      type: "email.send",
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
    const queue = workerQueue({
      claim: async () => task,
      fail: async () => "scheduled",
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
    }).handle("email.send", async () => {
      throw new Error("delivery failed");
    });

    await worker.runOnce();
    await collect();

    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": "retry",
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
        value: 1,
      }),
    ]);
  });

  it("records a terminal handler failure", async () => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-3",
      queue: "mail",
      type: "email.send",
      priority: 0,
      payload: null,
      contractVersion: null,
      resultMaxBytes: 1_048_576,
      redactErrorDetails: false,
      traceContext: null,
      attempt: 3,
      maxAttempts: 3,
      retryPolicy: null,
      deadlineAt: null,
      executionTimeoutMs: null,
      attemptTimeoutAt: null,
      fenceToken: 3n,
      leaseExpiresAt: new Date(Date.now() + 30_000),
    };
    const queue = workerQueue({
      claim: async () => task,
      fail: async () => "failed",
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
    }).handle("email.send", async () => {
      throw new Error("delivery failed");
    });

    await worker.runOnce();
    await collect();

    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": "failed",
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
        value: 1,
      }),
    ]);
  });

  it("records a cooperatively canceled execution", async () => {
    const { CancellationRequestedError, Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-4",
      queue: "mail",
      type: "email.send",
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
    const queue = workerQueue({
      claim: async () => task,
      acknowledgeCancel: async () => true,
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
    }).handle("email.send", async () => {
      throw new CancellationRequestedError(task.id);
    });

    await worker.runOnce();
    await collect();

    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": "canceled",
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
        value: 1,
      }),
    ]);
  });

  it("records a cancellation that a refused completion acknowledges as canceled", async () => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-refused-completion-cancel",
      queue: "mail",
      type: "email.send",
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
    // complete_v1 refuses the write because a cancellation request arrived while the handler ran.
    // expire_owned_v1 then answers cancel_requested.
    const queue = workerQueue({
      claim: async () => task,
      complete: async () => false,
      expireOwned: async () => "cancel_requested",
      acknowledgeCancel: async () => true,
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
    }).handle("email.send", async () => ({ sent: true }));

    await worker.runOnce();
    await collect();

    const outcome = {
      "workhorse.handler.outcome": "canceled",
      "workhorse.task.type": "email.send",
      "workhorse.queue.name": "mail",
    };
    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: outcome, value: 1 }),
    ]);
    expect(metric("workhorse.handler.duration")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: outcome }),
    ]);
  });

  it("records an acknowledged cancellation as canceled when a stale heartbeat answers first", async () => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-refused-completion-cancel-stale",
      queue: "mail",
      type: "email.send",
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
    // The acknowledgement commits first, so the next heartbeat round finds no owned task and
    // answers stale before the acknowledgement answer arrives.
    let acknowledging = false;
    let reportStale: (() => void) | undefined;
    const staleReported = new Promise<void>((resolve) => {
      reportStale = resolve;
    });
    const queue = workerQueue({
      claim: async () => task,
      complete: async () => false,
      expireOwned: async () => "cancel_requested",
      heartbeatStatus: async () => {
        if (!acknowledging) return "accepted";
        reportStale?.();
        return "stale";
      },
      acknowledgeCancel: async () => {
        acknowledging = true;
        await staleReported;
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
        return true;
      },
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
      leaseMs: 1_000,
      heartbeatMs: 10,
    }).handle("email.send", async () => ({ sent: true }));

    await worker.runOnce();
    await collect();

    const outcome = {
      "workhorse.handler.outcome": "canceled",
      "workhorse.task.type": "email.send",
      "workhorse.queue.name": "mail",
    };
    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: outcome, value: 1 }),
    ]);
    expect(metric("workhorse.handler.duration")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: outcome }),
    ]);
  });

  it("records cancellation when it wins the execution-timeout race", async () => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-timeout-cancel-race",
      queue: "mail",
      type: "email.send",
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
      executionTimeoutMs: 10,
      attemptTimeoutAt: new Date(),
      fenceToken: 1n,
      leaseExpiresAt: new Date(Date.now() + 30_000),
    };
    const queue = workerQueue({
      claim: async () => task,
      expireOwned: async () => "cancel_requested",
      acknowledgeCancel: async () => true,
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
    }).handle(
      "email.send",
      async (_payload, context) =>
        new Promise<never>((_resolve, reject) => {
          context.signal.addEventListener("abort", () => reject(context.signal.reason), {
            once: true,
          });
        }),
    );

    await worker.runOnce();
    await collect();

    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": "canceled",
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
        value: 1,
      }),
    ]);
  });

  it("observes queue pressure and worker capacity from PostgreSQL", async () => {
    const { WorkhorseMetricsObserver } = await import("../src/metrics-observer.js");
    const database: Queryable = {
      query: async <R extends QueryResultRow>(text: string) => {
        if (text.includes("FROM workhorse.task_runtime")) {
          return queryResult([
            {
              queue_name: "mail",
              scheduled: "2",
              ready: "3",
              active: "1",
              oldest_ready_age_ms: 4_500,
              expired: "1",
              overdue_deadlines: "2",
              overdue_execution_timeouts: "1",
              pending_signal_waits: "4",
              pending_human_waits: "2",
              overdue_signal_waits: "1",
              overdue_human_waits: "0",
              rejected_signals: "3",
              rejected_human_waits: "1",
              paused: true,
            },
          ] as unknown as R[]);
        }
        if (text.includes("FROM workhorse.worker_registry")) {
          return queryResult([
            {
              queue_name: "mail",
              state: "running",
              workers: "2",
              capacity: "4",
              active_slots: "3",
            },
          ] as unknown as R[]);
        }
        throw new Error(`Unexpected query: ${text}`);
      },
    };

    await new WorkhorseMetricsObserver(database).collect();
    await collect();

    expect(metric("workhorse.tasks.count")?.dataPoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributes: { "workhorse.task.state": "ready", "workhorse.queue.name": "mail" },
          value: 3,
        }),
        expect.objectContaining({
          attributes: { "workhorse.task.state": "active", "workhorse.queue.name": "mail" },
          value: 1,
        }),
      ]),
    );
    expect(metric("workhorse.queue.oldest_ready.age")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.queue.name": "mail" },
        value: 4.5,
      }),
    ]);
    expect(metric("workhorse.worker.capacity")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.queue.name": "mail", "workhorse.worker.state": "running" },
        value: 4,
      }),
    ]);
    expect(metric("workhorse.worker.active")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.queue.name": "mail", "workhorse.worker.state": "running" },
        value: 3,
      }),
    ]);
    expect(metric("workhorse.queue.paused")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.queue.name": "mail" },
        value: 1,
      }),
    ]);
    expect(metric("workhorse.wait.pending")?.dataPoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributes: { "workhorse.queue.name": "mail", "workhorse.wait.kind": "signal" },
          value: 4,
        }),
        expect.objectContaining({
          attributes: { "workhorse.queue.name": "mail", "workhorse.wait.kind": "human" },
          value: 2,
        }),
      ]),
    );
    expect(metric("workhorse.lease.expired")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.queue.name": "mail" },
        value: 1,
      }),
    ]);
    expect(metric("workhorse.deadline.overdue")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.queue.name": "mail" },
        value: 2,
      }),
    ]);
    expect(metric("workhorse.execution_timeout.overdue")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.queue.name": "mail" },
        value: 1,
      }),
    ]);
  });

  it("runs the database observer on an explicit interval and stops cleanly", async () => {
    vi.useFakeTimers();
    let queries = 0;
    let maintenanceQueries = 0;
    const database: Queryable = {
      query: async <R extends QueryResultRow>(text: string) => {
        if (text.includes("queue_health_v1")) maintenanceQueries += 1;
        else queries += 1;
        return queryResult([] as R[]);
      },
    };
    const { WorkhorseMetricsObserver } = await import("../src/metrics-observer.js");
    const observer = new WorkhorseMetricsObserver(database, {
      intervalMs: 1_000,
      maintenanceIntervalMs: 2_000,
    });

    observer.start();
    await vi.advanceTimersByTimeAsync(0);
    expect([queries, maintenanceQueries]).toEqual([2, 1]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect([queries, maintenanceQueries]).toEqual([4, 1]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect([queries, maintenanceQueries]).toEqual([6, 2]);
    observer.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect([queries, maintenanceQueries]).toEqual([6, 2]);
    vi.useRealTimers();
  });

  it("records maintenance freshness and retention lag in seconds", async () => {
    const database: Queryable = {
      query: async <R extends QueryResultRow>(text: string) =>
        queryResult(
          (text.includes("queue_health_v1")
            ? [
                {
                  kind: "routine",
                  name: "terminal_storage",
                  age_ms: "905000",
                  overdue_ms: 605_000,
                },
                { kind: "routine", name: "statistics_rollup", age_ms: 3_000, overdue_ms: "0" },
                {
                  kind: "retention",
                  name: "taskEvents",
                  lag_ms: "7200000",
                  budget_ms: "172800000",
                  enabled: true,
                },
                {
                  kind: "retention",
                  name: "statistics",
                  lag_ms: "0",
                  budget_ms: "21600000",
                  enabled: false,
                },
              ]
            : []) as unknown as R[],
        ),
    };
    const { WorkhorseMetricsObserver } = await import("../src/metrics-observer.js");

    await new WorkhorseMetricsObserver(database).collect();
    await collect();

    expect(metric("workhorse.maintenance.routine.age")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: routine("terminal_storage"), value: 905 }),
      expect.objectContaining({ attributes: routine("statistics_rollup"), value: 3 }),
    ]);
    expect(metric("workhorse.maintenance.routine.overdue")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: routine("terminal_storage"), value: 605 }),
      expect.objectContaining({ attributes: routine("statistics_rollup"), value: 0 }),
    ]);
    expect(metric("workhorse.retention.lag")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: category("taskEvents"), value: 7_200 }),
      expect.objectContaining({ attributes: category("statistics"), value: 0 }),
    ]);
    expect(metric("workhorse.retention.lag_budget")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: category("taskEvents"), value: 172_800 }),
      expect.objectContaining({ attributes: category("statistics"), value: 21_600 }),
    ]);
    expect(metric("workhorse.retention.enabled")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: category("taskEvents"), value: 1 }),
      expect.objectContaining({ attributes: category("statistics"), value: 0 }),
    ]);
  });

  it("rejects an observer interval Node's timer would run every millisecond", async () => {
    const database: Queryable = {
      query: async <R extends QueryResultRow>() => queryResult([] as R[]),
    };
    const { WorkhorseMetricsObserver } = await import("../src/metrics-observer.js");
    const { MAX_TIMER_DELAY_MS } = await import("../src/timers.js");

    expect(
      () => new WorkhorseMetricsObserver(database, { intervalMs: MAX_TIMER_DELAY_MS + 1 }),
    ).toThrow(RangeError);
    expect(
      () => new WorkhorseMetricsObserver(database, { intervalMs: MAX_TIMER_DELAY_MS }),
    ).not.toThrow();
    for (const maintenanceIntervalMs of [999, 1_500.5, MAX_TIMER_DELAY_MS + 1]) {
      expect(() => new WorkhorseMetricsObserver(database, { maintenanceIntervalMs })).toThrow(
        /maintenanceIntervalMs/,
      );
    }
    expect(
      () => new WorkhorseMetricsObserver(database, { maintenanceIntervalMs: MAX_TIMER_DELAY_MS }),
    ).not.toThrow();
  });

  it("records zero for a gauge series that a later collection no longer returns", async () => {
    let collection = 0;
    const database: Queryable = {
      query: async <R extends QueryResultRow>(text: string) => {
        if (text.includes("FROM workhorse.worker_registry")) {
          return queryResult(
            (collection === 0
              ? [
                  {
                    queue_name: "mail",
                    state: "running",
                    workers: "2",
                    capacity: "4",
                    active_slots: "3",
                  },
                ]
              : []) as unknown as R[],
          );
        }
        return queryResult([
          {
            queue_name: "mail",
            scheduled: "0",
            ready: collection === 0 ? "1" : "0",
            active: "0",
            oldest_ready_age_ms: collection === 0 ? 2_000 : null,
            expired: "0",
            overdue_deadlines: "0",
            overdue_execution_timeouts: "0",
            pending_signal_waits: "0",
            pending_human_waits: "0",
            overdue_signal_waits: "0",
            overdue_human_waits: "0",
            rejected_signals: "0",
            rejected_human_waits: "0",
            paused: false,
          },
        ] as unknown as R[]);
      },
    };
    const { WorkhorseMetricsObserver } = await import("../src/metrics-observer.js");
    const observer = new WorkhorseMetricsObserver(database);

    await observer.collect();
    await collect();
    exporter.reset();
    collection = 1;
    await observer.collect();
    await collect();

    const running = { "workhorse.queue.name": "mail", "workhorse.worker.state": "running" };
    for (const name of [
      "workhorse.worker.count",
      "workhorse.worker.capacity",
      "workhorse.worker.active",
    ]) {
      expect(metric(name)?.dataPoints).toEqual([
        expect.objectContaining({ attributes: running, value: 0 }),
      ]);
    }
    expect(metric("workhorse.queue.oldest_ready.age")?.dataPoints).toEqual([
      expect.objectContaining({ attributes: { "workhorse.queue.name": "mail" }, value: 0 }),
    ]);

    // A zeroed series is recorded once; the next collection that still lacks it records nothing.
    exporter.reset();
    await observer.collect();
    await collect();
    expect(metric("workhorse.worker.count")).toBeUndefined();
  });

  it("keeps a failing error reporter from producing an unhandled rejection", async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn<(reason: unknown) => void>();
    process.on("unhandledRejection", unhandled);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error("database unavailable");
    const database: Queryable = {
      query: async () => {
        throw failure;
      },
    };
    const { WorkhorseMetricsObserver } = await import("../src/metrics-observer.js");
    const throwing = new WorkhorseMetricsObserver(database, {
      onError: () => {
        throw new Error("reporter threw");
      },
    });
    const rejecting = new WorkhorseMetricsObserver(database, {
      onError: async () => {
        throw new Error("reporter rejected");
      },
    });
    // A promise from another realm fails an instanceof Promise check.
    const otherRealm = new WorkhorseMetricsObserver(database, {
      onError: () =>
        runInNewContext("Promise.reject(new Error('reporter rejected in another realm'))"),
    });
    try {
      throwing.start();
      rejecting.start();
      otherRealm.start();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(unhandled).not.toHaveBeenCalled();
      expect(
        consoleError.mock.calls.map(([, reason]) => (reason as Error).message).toSorted(),
      ).toEqual(
        // Each observer reports the failure of its queue query and of its maintenance query.
        [
          "reporter rejected",
          "reporter rejected",
          "reporter rejected in another realm",
          "reporter rejected in another realm",
          "reporter threw",
          "reporter threw",
        ],
      );
    } finally {
      throwing.stop();
      rejecting.stop();
      otherRealm.stop();
      vi.useRealTimers();
      consoleError.mockRestore();
      process.off("unhandledRejection", unhandled);
    }
  });

  it("checks routines only on ticks and records both drifts before a failed tick", async () => {
    const { Worker } = await import("../src/worker.js");
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const tick = vi.fn<WorkerQueueApi["tick"]>(async () => []);
    const runMaintenance = vi.fn<WorkerQueueApi["runMaintenance"]>(async () => []);
    const worker = new Worker(workerQueue({ tick, runMaintenance }), {
      maintenanceIntervalMs: 1_000,
      maintenanceRoutinePollMs: 100,
      registryIntervalMs: 0,
    });
    try {
      await worker.runOnce();
      clock.mockReturnValue(200);
      await worker.runOnce();
      expect(runMaintenance).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(1_200);
      tick.mockRejectedValueOnce(new Error("tick failed"));
      await expect(worker.runOnce()).rejects.toThrow("tick failed");
      await collect();
      expect(metric("workhorse.maintenance.drift")?.dataPoints).toEqual([
        expect.objectContaining({ value: expect.objectContaining({ sum: 200 }) }),
        expect.objectContaining({ value: expect.objectContaining({ sum: 1_100 }) }),
      ]);
      runMaintenance.mockRejectedValueOnce(new Error("routine failed"));
      await expect(worker.runOnce()).rejects.toThrow("routine failed");
      await worker.runOnce();
      expect(tick).toHaveBeenCalledTimes(4);
      expect(runMaintenance).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps both markers when schedule evaluation fails after the routines", async () => {
    const { Worker } = await import("../src/worker.js");
    const tick = vi.fn<WorkerQueueApi["tick"]>(async () => []);
    const runMaintenance = vi.fn<WorkerQueueApi["runMaintenance"]>(async () => []);
    const fireDueSchedules = vi
      .fn<WorkerQueueApi["fireDueSchedules"]>()
      .mockRejectedValueOnce(new Error("schedule failed"))
      .mockResolvedValue(undefined);
    const worker = new Worker(workerQueue({ tick, runMaintenance, fireDueSchedules }), {
      maintenanceIntervalMs: 1_000,
      maintenanceRoutinePollMs: 60_000,
      scheduleNamespaces: ["billing"],
      registryIntervalMs: 0,
    });
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      await expect(worker.runOnce()).rejects.toThrow("schedule failed");
      expect(tick).toHaveBeenCalledBefore(runMaintenance);
      expect(runMaintenance).toHaveBeenCalledBefore(fireDueSchedules);
      await worker.runOnce();
      expect(tick).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(1_000);
      await worker.runOnce();
      expect(tick).toHaveBeenCalledTimes(2);
      expect(runMaintenance).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("records SQL-owned maintenance work and duration", async () => {
    const { Worker } = await import("../src/worker.js");
    const queue = workerQueue({
      defaultQueue: "default",
      tick: async () => [
        {
          phase: "promote",
          rowsAffected: 5,
          durationMs: 12,
          skippedLock: false,
          error: null,
        },
      ],
      claim: async () => null,
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
    });

    await worker.runOnce();
    await collect();

    const attributes = {
      "workhorse.maintenance.loop": "tick",
      "workhorse.maintenance.phase": "promote",
      "workhorse.maintenance.skipped_lock": false,
    };
    expect(metric("workhorse.maintenance.runs")?.dataPoints).toEqual([
      expect.objectContaining({ attributes, value: 1 }),
    ]);
    expect(metric("workhorse.maintenance.rows")?.dataPoints).toEqual([
      expect.objectContaining({ attributes, value: 5 }),
    ]);
    expect(metric("workhorse.maintenance.duration")?.dataPoints).toEqual([
      expect.objectContaining({ attributes }),
    ]);
  });

  it("counts leases recovered by a bounded recovery pass", async () => {
    const { Queue } = await import("../src/queue.js");
    const database: Queryable = {
      query: async <R extends QueryResultRow>() =>
        queryResult([{ rows_affected: 7, expired_leases: 7, retried: 7 }] as unknown as R[]),
    };

    await new Queue(answerSchemaCheck(database)).recoverExpired();
    await collect();

    expect(metric("workhorse.leases.expired")?.dataPoints).toEqual([
      expect.objectContaining({ value: 7 }),
    ]);
  });

  it("records no lease point when a recovery expires no lease", async () => {
    const { Queue } = await import("../src/queue.js");
    const database: Queryable = {
      query: async <R extends QueryResultRow>(sql: string) =>
        queryResult(
          (sql.includes("tick_v1")
            ? [
                {
                  phase: "recover",
                  rows_affected: 0,
                  duration_ms: 1,
                  skipped_lock: false,
                  error: null,
                  expired_leases: 0,
                  retried: 0,
                },
              ]
            : [{ rows_affected: 0, expired_leases: 0, retried: 0 }]) as unknown as R[],
        ),
    };
    const queue = new Queue(answerSchemaCheck(database));

    await queue.recoverExpired();
    await queue.tick();
    await collect();

    // The other six SDKs add only a count above zero, so the series has no point yet (SM-2119).
    expect(metric("workhorse.leases.expired")?.dataPoints ?? []).toEqual([]);
  });

  it("counts cancellation requests by their durable result", async () => {
    const { Queue } = await import("../src/queue.js");
    const database: Queryable = {
      query: async <R extends QueryResultRow>() =>
        queryResult([
          {
            status: "cancel_requested",
            state: "active",
            current_attempt: 1,
            requested_at: new Date(),
            requested_by: "operator",
            reason: "deploy",
            finished_at: null,
          },
        ] as unknown as R[]),
    };

    await new Queue(answerSchemaCheck(database)).cancel("task-1", {
      requestedBy: "operator",
      reason: "deploy",
    });
    await collect();

    expect(metric("workhorse.tasks.cancellation")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.cancellation.status": "cancel_requested" },
        value: 1,
      }),
    ]);
  });

  it("uses one clock reading after the statement for all schedule lags", async () => {
    const { Queue } = await import("../src/queue.js");
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const database: Queryable = {
      query: async <R extends QueryResultRow>() => {
        now = 5_000;
        return queryResult(
          [1, 2].map((id) => ({
            namespace: "billing",
            schedule_name: "invoice",
            task_id: String(id),
            get occurrence_at() {
              now += 1_000;
              return new Date(0);
            },
          })) as unknown as R[],
        );
      },
    };
    try {
      await new Queue(answerSchemaCheck(database)).fireDueSchedules(["billing"], null, 2, 1_000);
      await collect();
      expect(metric("workhorse.schedule.lag")?.dataPoints).toEqual([
        expect.objectContaining({ value: expect.objectContaining({ count: 2, sum: 10 }) }),
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it("counts fired schedules and records their firing lag", async () => {
    const { Queue } = await import("../src/queue.js");
    let fireCalls = 0;
    const database: Queryable = {
      query: async <R extends QueryResultRow>() => {
        fireCalls += 1;
        return queryResult([{ task_id: fireCalls === 1 ? "task-1" : null }] as unknown as R[]);
      },
    };
    const queue = new Queue(answerSchemaCheck(database));
    const occurrence = new Date(Date.now() - 5_000);

    await queue.fireSchedule("billing", "daily-invoice", 1n, occurrence);
    await queue.fireSchedule("billing", "daily-invoice", 1n, occurrence);
    await collect();

    const attributes = {
      "workhorse.schedule.namespace": "billing",
      "workhorse.schedule.name": "daily-invoice",
    };
    expect(metric("workhorse.schedule.fired")?.dataPoints).toEqual([
      expect.objectContaining({ attributes, value: 1 }),
    ]);
    expect(metric("workhorse.schedule.lag")?.dataPoints).toEqual([
      expect.objectContaining({ attributes }),
    ]);
  });

  it("counts redrive requests by their durable result", async () => {
    const { Admin } = await import("../src/admin.js");
    const database: Queryable = {
      query: async <R extends QueryResultRow>() =>
        queryResult([
          {
            status: "redriven",
            source_task_id: "failed-task",
            target_task_id: "new-task",
            source_state: "failed",
            target_state: "ready",
            requested_at: new Date(),
          },
        ] as unknown as R[]),
    };

    await new Admin(answerSchemaCheck(database)).redrive("failed-task", {
      actor: "operator",
      reason: "fixed",
      requestId: "request-1",
    });
    await collect();

    expect(metric("workhorse.tasks.redrive")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.redrive.status": "redriven" },
        value: 1,
      }),
    ]);
  });

  it("counts every result from a bulk redrive page", async () => {
    const { Admin } = await import("../src/admin.js");
    const database: Queryable = {
      query: async <R extends QueryResultRow>() =>
        queryResult([
          {
            status: "redriven",
            source_task_id: "failed-1",
            target_task_id: "new-1",
            source_state: "failed",
            target_state: "ready",
            requested_at: new Date(),
            source_finished_at_cursor: new Date().toISOString(),
            has_more: false,
          },
          {
            status: "replayed",
            source_task_id: "failed-2",
            target_task_id: "new-2",
            source_state: "failed",
            target_state: "ready",
            requested_at: new Date(),
            source_finished_at_cursor: new Date().toISOString(),
            has_more: false,
          },
        ] as unknown as R[]),
    };

    await new Admin(answerSchemaCheck(database)).redriveMany(
      {},
      { actor: "operator", reason: "fixed", requestId: "request-2" },
    );
    await collect();

    expect(metric("workhorse.tasks.redrive")?.dataPoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributes: { "workhorse.redrive.status": "redriven" },
          value: 1,
        }),
        expect.objectContaining({
          attributes: { "workhorse.redrive.status": "replayed" },
          value: 1,
        }),
      ]),
    );
  });

  it("counts claimed tasks by queue and task type", async () => {
    const { Queue } = await import("../src/queue.js");
    const database: Queryable = {
      query: async <R extends QueryResultRow>() =>
        queryResult([
          {
            task_id: "task-1",
            task_type: "email.send",
            payload: null,
            attempt: 1,
            max_attempts: 3,
            retry_policy: null,
            deadline_at: null,
            execution_timeout_ms: null,
            attempt_timeout_at: null,
            fence_token: "1",
            lease_expires_at: new Date(Date.now() + 30_000),
          },
        ] as unknown as R[]),
    };

    await new Queue(answerSchemaCheck(database)).claim("worker-1", { queue: "mail" });
    await collect();

    expect(metric("workhorse.tasks.claimed")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
        value: 1,
      }),
    ]);
  });

  it("counts non-accepted heartbeat outcomes", async () => {
    const { Queue } = await import("../src/queue.js");
    const database: Queryable = {
      query: async <R extends QueryResultRow>() =>
        queryResult([{ status: "stale" }] as unknown as R[]),
    };
    const task: ClaimedTask = {
      id: "task-1",
      queue: "mail",
      type: "email.send",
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

    await new Queue(answerSchemaCheck(database)).heartbeatStatus(task, "worker-1");
    await collect();

    expect(metric("workhorse.worker.heartbeat.failure")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: { "workhorse.heartbeat.status": "stale" },
        value: 1,
      }),
    ]);
  });

  it.each([
    ["deadline_exceeded", "deadline_exceeded"],
    ["timeout_exceeded", "timeout"],
    ["stale", "lease_lost"],
  ] as const)("records %s execution finalization as %s", async (databaseState, outcome) => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: `task-${databaseState}`,
      queue: "mail",
      type: "email.send",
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
    // After a stale answer, the worker asks expire_owned_v1, which finds no owned task either.
    const queue = workerQueue({
      claim: async () => task,
      fail: async () => databaseState,
      expireOwned: async () => "stale",
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
    }).handle("email.send", async () => {
      throw new Error("execution stopped");
    });

    await worker.runOnce();
    await collect();

    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": outcome,
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
        value: 1,
      }),
    ]);
  });

  it("records a handler that throws after a lease loss as lease_lost exactly once", async () => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-lease-lost",
      queue: "mail",
      type: "email.send",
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
    const fail = vi.fn<WorkerQueueApi["fail"]>(async () => "stale");
    const queue = workerQueue({
      claim: async () => task,
      heartbeatStatus: async () => "stale",
      fail,
    });
    const worker = new Worker(queue, {
      queue: "mail",
      registryIntervalMs: 0,
      leaseMs: 1_000,
      heartbeatMs: 10,
    }).handle("email.send", async (_payload, context) => {
      await new Promise<void>((resolve) => {
        context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw context.signal.reason;
    });

    await worker.runOnce();
    await collect();

    expect(fail).not.toHaveBeenCalled();
    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": "lease_lost",
          "workhorse.task.type": "email.send",
          "workhorse.queue.name": "mail",
        },
        value: 1,
      }),
    ]);
  });

  it("records durable wait suspension without treating it as a failure", async () => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-wait",
      queue: "reports",
      type: "report.publish",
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
    const queue = workerQueue({
      claim: async () => task,
      scheduleWait: async () => ({
        status: "scheduled",
        wait: {
          taskId: task.id,
          name: "publish",
          mode: "relative",
          durationMs: 1_000,
          requestedWakeAt: null,
          wakeAt: new Date(Date.now() + 1_000),
          attempt: 1,
          fenceToken: 1n,
          workerId: "worker-1",
          createdAt: new Date(),
        },
      }),
    });
    const worker = new Worker(queue, {
      queue: "reports",
      registryIntervalMs: 0,
    }).handle("report.publish", async (_payload, context) => {
      await context.sleep("publish", 1_000);
      return null;
    });

    await worker.runOnce();
    await collect();

    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": "suspended",
          "workhorse.task.type": "report.publish",
          "workhorse.queue.name": "reports",
        },
        value: 1,
      }),
    ]);
  });

  it("records a missing handler as the release PostgreSQL accepted", async () => {
    const { Worker } = await import("../src/worker.js");
    const task: ClaimedTask = {
      id: "task-missing-handler",
      queue: "default",
      type: "unknown.task",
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
      leaseExpiresAt: new Date(Date.now() + 30_000),
    };
    const queue = workerQueue({
      claim: async () => task,
      releaseOwned: async () => "released",
    });
    const worker = new Worker(queue, {
      queue: "default",
      registryIntervalMs: 0,
    });

    await worker.runOnce();
    await collect();

    expect(metric("workhorse.handler.executions")?.dataPoints).toEqual([
      expect.objectContaining({
        attributes: {
          "workhorse.handler.outcome": "released",
          "workhorse.task.type": "unknown.task",
          "workhorse.queue.name": "default",
        },
        value: 1,
      }),
    ]);
  });

  // ADR 0024: every instrument is created on first emission and re-created when the global meter
  // provider changes, so an SDK installed after the application imported Workhorse still receives
  // metrics. The eager module-scope lifecycle this replaced bound to the no-op provider forever.
  it("reaches a meter provider registered after the instrumentation module loaded", async () => {
    const { Queue } = await import("../src/queue.js");
    const lateExporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
    const lateReader = new PeriodicExportingMetricReader({
      exporter: lateExporter,
      exportIntervalMillis: 60_000,
    });
    const lateProvider = new MeterProvider({ readers: [lateReader] });
    const database: Queryable = {
      query: async <R extends QueryResultRow>() =>
        queryResult([{ ordinal: 1, task_id: "task-late", outcome: "accepted" }] as unknown as R[]),
    };

    metrics.disable();
    metrics.setGlobalMeterProvider(lateProvider);
    try {
      await new Queue(answerSchemaCheck(database)).enqueue("email.send", null, { queue: "mail" });
      await lateProvider.forceFlush();

      expect(
        lateExporter
          .getMetrics()
          .flatMap((resource) => resource.scopeMetrics)
          .flatMap((scope) => scope.metrics)
          .find((candidate) => candidate.descriptor.name === "workhorse.tasks.enqueued")
          ?.dataPoints,
      ).toEqual([expect.objectContaining({ value: 1 })]);
    } finally {
      await lateProvider.shutdown();
      metrics.disable();
      metrics.setGlobalMeterProvider(provider);
    }
  });
});
