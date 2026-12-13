import { logs, type LogRecord, type LoggerProvider } from "@opentelemetry/api-logs";
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Admin } from "../src/admin.js";
import { Queue } from "../src/queue.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import {
  replaceProcessStdoutLogWriter,
  StdoutLogWriter,
  WorkerLogSink,
  stdoutLogResource,
  type StdoutLogOutput,
} from "../src/stdout-log.js";
import { registerTelemetryProvider, type WorkhorseTelemetryProvider } from "../src/telemetry.js";
import type {
  ClaimedTask,
  CompletionClaim,
  CompletionClaimResult,
  Json,
  Queryable,
} from "../src/types.js";
import { Worker, type WorkerQueueApi } from "../src/worker.js";
import { fakeWorkerDatabase } from "./support/fake-worker-database.js";
import { fullTierRead } from "./support/full-tier.js";
import { answerSchemaCheck } from "./support/schema-check.js";
import {
  unreservedQueue,
  workerHeartbeatReservation,
  workerHeartbeatReservationProblem,
  workerOperation,
} from "../src/worker-internal.js";

let unregisterOpenTelemetry = registerOpenTelemetry();
const records: LogRecord[] = [];
// When true, the logger throws for each record, as a failing log exporter can.
let loggerThrows = false;
const provider: LoggerProvider = {
  getLogger: () => ({
    enabled: () => true,
    emit: (record) => {
      if (loggerThrows) throw new Error("the logger failed");
      records.push(record);
    },
  }),
};

function maintenancePhaseRow(name: string, rowsAffected: number, skippedLock = false) {
  return {
    phase: name,
    rows_affected: rowsAffected,
    duration_ms: 1,
    skipped_lock: skippedLock,
    error: null,
    ...(name === "recover" ? { expired_leases: 0, retried: 0, retry_dimensions: [] } : {}),
  };
}

beforeAll(() => {
  logs.setGlobalLoggerProvider(provider);
});

afterAll(() => {
  logs.disable();
});

describe("structured logging", () => {
  it("emits lifecycle records without copying payload values", async () => {
    records.length = 0;
    const database = {
      async query(sql: string) {
        if (sql.includes("enqueue_many_v1")) {
          return {
            rows: [
              {
                ordinal: 1,
                task_id: "00000000-0000-4000-8000-000000000001",
                outcome: "accepted",
              },
            ],
          };
        }
        if (sql.includes("set_queue_paused_v1")) return { rows: [] };
        throw new Error(`Unexpected query: ${sql}`);
      },
    } as unknown as Queryable;
    const queue = new Queue(answerSchemaCheck(database), "mail");
    const admin = new Admin(answerSchemaCheck(database), "mail");

    await queue.enqueue(
      "mail.send",
      { recipient: "reader@example.com", accessToken: "never-log-this" },
      { queue: "" },
    );
    await admin.pauseQueue("mail", {
      actor: "test",
      reason: "logging assertion",
      requestId: "logging-pause",
    });

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventName: "workhorse.task.enqueued",
          severityText: "DEBUG",
          attributes: expect.objectContaining({
            "workhorse.task.id": "00000000-0000-4000-8000-000000000001",
            "workhorse.task.type": "mail.send",
            "workhorse.queue.name": "mail",
          }),
        }),
        expect.objectContaining({
          eventName: "workhorse.queue.paused",
          severityText: "INFO",
        }),
      ]),
    );
    expect(JSON.stringify(records)).not.toContain("never-log-this");
    expect(JSON.stringify(records)).not.toContain("reader@example.com");
  });

  it("logs a queue purge with the count of the tasks that it removed", async () => {
    records.length = 0;
    const database = {
      async query(sql: string) {
        if (sql.includes("purge_queue_v1")) return { rows: [{ deleted_count: 3 }] };
        throw new Error(`Unexpected query: ${sql}`);
      },
    } as unknown as Queryable;
    const admin = new Admin(answerSchemaCheck(database), "mail");

    await admin.purgeQueue("mail", {
      actor: "test",
      reason: "logging assertion",
      requestId: "logging-purge",
    });

    expect(records).toEqual([
      expect.objectContaining({
        eventName: "workhorse.queue.purged",
        severityText: "INFO",
        body: "Queue purged",
        attributes: { "workhorse.queue.name": "mail", "workhorse.task.count": 3 },
      }),
    ]);
  });

  it("returns the purge count when the logger throws", async () => {
    const database = {
      async query(sql: string) {
        if (sql.includes("purge_queue_v1")) return { rows: [{ deleted_count: 3 }] };
        throw new Error(`Unexpected query: ${sql}`);
      },
    } as unknown as Queryable;
    const admin = new Admin(answerSchemaCheck(database), "mail");

    loggerThrows = true;
    try {
      await expect(
        admin.purgeQueue("mail", {
          actor: "test",
          reason: "logging assertion",
          requestId: "logging-purge-failing-logger",
        }),
      ).resolves.toBe(3);
    } finally {
      loggerThrows = false;
    }
  });

  it("does not repeat an unchanged worker registration on every refresh", async () => {
    records.length = 0;
    let registrations = 0;
    const database = {
      async query(sql: string) {
        if (sql.includes("register_worker_v2")) {
          registrations += 1;
          return { rows: [{ paused: false }] };
        }
        if (sql.includes("tick_v1") || sql.includes("run_maintenance_v1")) {
          return { rows: [] };
        }
        const tier = fullTierRead(sql);
        if (tier) return tier as never;
        if (sql.includes("claim_many_v2")) return { rows: [] };
        if (sql.includes("deregister_worker_v1")) return { rows: [{ deregistered: true }] };
        throw new Error(`Unexpected query: ${sql}`);
      },
    } as unknown as Queryable;
    // The fake database has no pool to lend a heartbeat connection from.
    const worker = new Worker(unreservedQueue(new Queue(answerSchemaCheck(database), "mail")), {
      workerName: "worker-registration-log",
      queues: ["mail", "billing"],
      pollMs: 1_000,
      registryIntervalMs: 100,
      maintenanceIntervalMs: 60_000,
      maintenanceRoutinePollMs: 60_000,
    });

    const running = worker.run();
    try {
      await vi.waitFor(() => expect(registrations).toBeGreaterThanOrEqual(3));
      expect(
        records.filter((record) => record.eventName === "workhorse.worker.registered"),
      ).toEqual([
        expect.objectContaining({
          attributes: expect.objectContaining({
            "workhorse.worker.id": worker.id,
            "workhorse.worker.active_slots": 0,
            "workhorse.worker.queues": ["mail", "billing"],
          }),
        }),
      ]);
    } finally {
      worker.stop();
      await running;
    }
  });

  it("logs a failed worker registration with the worker queues and the error type", async () => {
    records.length = 0;
    const database = {
      async query(sql: string) {
        if (sql.includes("register_worker_v2")) throw new TypeError("never-log-this");
        if (sql.includes("tick_v1") || sql.includes("run_maintenance_v1")) return { rows: [] };
        const tier = fullTierRead(sql);
        if (tier) return tier as never;
        if (sql.includes("claim_many_v2")) return { rows: [] };
        if (sql.includes("deregister_worker_v1")) return { rows: [{ deregistered: true }] };
        throw new Error(`Unexpected query: ${sql}`);
      },
    } as unknown as Queryable;
    const worker = new Worker(unreservedQueue(new Queue(answerSchemaCheck(database), "mail")), {
      workerName: "worker-registration-failure-log",
      queues: ["mail", "billing"],
      pollMs: 1_000,
      registryIntervalMs: 100,
      maintenanceIntervalMs: 60_000,
      maintenanceRoutinePollMs: 60_000,
      onRegistrationError: () => {},
    });

    const running = worker.run();
    try {
      await vi.waitFor(() =>
        expect(
          records.filter((record) => record.eventName === "workhorse.worker.registration_failed"),
        ).not.toHaveLength(0),
      );
      expect(
        records.find((record) => record.eventName === "workhorse.worker.registration_failed"),
      ).toEqual(
        expect.objectContaining({
          severityText: "INFO",
          body: "Worker registration failed",
          attributes: {
            "workhorse.worker.queues": ["mail", "billing"],
            "workhorse.worker.id": worker.id,
            "error.type": "TypeError",
          },
        }),
      );
      expect(JSON.stringify(records)).not.toContain("never-log-this");
    } finally {
      worker.stop();
      await running;
    }
  });

  it("logs the leases that the recover phase of a tick recovered", async () => {
    records.length = 0;
    let tick = 0;
    const database = {
      async query(sql: string) {
        if (!sql.includes("tick_v1")) throw new Error(`Unexpected query: ${sql}`);
        tick += 1;
        if (tick === 1) {
          return {
            rows: [{ ...maintenancePhaseRow("recover", 3), expired_leases: 2, retried: 1 }],
          };
        }
        return { rows: [{ ...maintenancePhaseRow("recover", 3, true), expired_leases: 2 }] };
      },
    } as unknown as Queryable;
    const queue = new Queue(answerSchemaCheck(database));

    await queue.tick();
    expect(records.filter((record) => record.eventName === "workhorse.leases.recovered")).toEqual([
      expect.objectContaining({
        severityText: "INFO",
        body: "Expired leases recovered",
        attributes: {
          "workhorse.recovery.rows_affected": 3,
          "workhorse.recovery.expired_leases": 2,
          "workhorse.recovery.retried": 1,
        },
      }),
    ]);

    records.length = 0;
    await queue.tick();
    expect(records.filter((record) => record.eventName === "workhorse.leases.recovered")).toEqual(
      [],
    );
  });

  it("omits successful no-op maintenance records", async () => {
    records.length = 0;
    let tick = 0;
    const database = {
      async query(sql: string) {
        if (!sql.includes("tick_v1")) throw new Error(`Unexpected query: ${sql}`);
        tick += 1;
        if (tick === 1)
          return { rows: [maintenancePhaseRow("promote", 0), maintenancePhaseRow("recover", 0)] };
        if (tick === 2)
          return {
            rows: [
              maintenancePhaseRow("promote", 0, true),
              maintenancePhaseRow("recover", 0, true),
            ],
          };
        return {
          rows: [maintenancePhaseRow("promote", 2), maintenancePhaseRow("recover", 0)],
        };
      },
    } as unknown as Queryable;
    const queue = new Queue(answerSchemaCheck(database));

    await queue.tick();
    expect(
      records.filter((record) => record.eventName === "workhorse.maintenance.completed"),
    ).toHaveLength(0);

    await queue.tick();
    expect(
      records.filter((record) => record.eventName === "workhorse.maintenance.completed"),
    ).toHaveLength(0);

    records.length = 0;
    await queue.tick();
    expect(
      records.filter((record) => record.eventName === "workhorse.maintenance.completed"),
    ).toEqual([
      expect.objectContaining({
        severityText: "INFO",
        attributes: expect.objectContaining({ "workhorse.maintenance.rows_affected": 2 }),
      }),
    ]);
  });
});

type ProviderRecord = Parameters<WorkhorseTelemetryProvider["emitLog"]>[0];
type Line = {
  severityText: string;
  eventName?: string;
  body: string;
  attributes: Record<string, unknown>;
};

/** process.stdout for the writer of the process: it keeps each line as an object. */
class CapturedOutput implements StdoutLogOutput {
  readonly writableLength = 0;
  readonly lines: Line[] = [];

  write(chunk: Buffer, callback: (error?: Error | null) => void): boolean {
    this.lines.push(JSON.parse(chunk.toString("utf8")) as Line);
    callback();
    return true;
  }

  on(): this {
    return this;
  }

  events(): string[] {
    return this.lines.map((line) => line.eventName ?? "");
  }
}

/** A Queue that lends no dedicated heartbeat connection, so a worker can run on a fake database. */
class PlainQueue extends Queue {
  override [workerHeartbeatReservationProblem](): string | undefined {
    return undefined;
  }

  override [workerHeartbeatReservation](): undefined {
    return undefined;
  }
}

function registerTestProvider(providerRecords: ProviderRecord[]): () => void {
  return registerTelemetryProvider({
    emitLog: (record) => providerRecords.push(record),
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
}

const TASK = { id: "00000000-0000-4000-8000-0000000000a1", type: "sink.task", queue: "sink" };

function sinkQueue(tasks = [TASK]): { queue: PlainQueue; statements: string[] } {
  const { database, statements } = fakeWorkerDatabase(tasks);
  return { queue: new PlainQueue(database, "sink"), statements };
}

function sinkWorker(
  queue: WorkerQueueApi | Queue,
  options: ConstructorParameters<typeof Worker>[1] = {},
) {
  return new Worker(queue, {
    workerName: "sink-worker",
    queue: "sink",
    registryIntervalMs: 0,
    ...options,
  });
}

function claimedTask(queue = "sink"): ClaimedTask {
  return {
    id: TASK.id,
    queue,
    type: TASK.type,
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
}

function failingRegistration(): PlainQueue {
  const { database } = fakeWorkerDatabase([]);
  const query = database.query.bind(database);
  database.query = ((text: string, values?: readonly unknown[]) =>
    text === SQL_STATEMENTS.register_worker_v2
      ? Promise.reject(new TypeError("registration failed"))
      : query(text, values)) as Queryable["query"];
  return new PlainQueue(database, "sink");
}

const failingReporter = () => {
  throw new Error("reporter failed");
};

const GROUP_MEMBER = "00000000-0000-4000-8000-0000000000c3";

// A Queue whose claimed task is a member of an open task group. The add statement accepts one
// request.
function taskGroupQueue(): { queue: PlainQueue; statements: string[] } {
  const { database, statements } = fakeWorkerDatabase([TASK]);
  const query = database.query.bind(database);
  const now = new Date();
  database.query = ((text: string, values?: readonly unknown[]) => {
    if (text === SQL_STATEMENTS.task_group_for_task_v2) {
      statements.push("task_group_for_task_v2");
      return Promise.resolve({
        rows: [
          {
            group_id: "00000000-0000-4000-8000-0000000000d1",
            name: null,
            state: "open",
            result: null,
            total: 1,
            succeeded: 0,
            failed: 0,
            canceled: 0,
            pending: 1,
            created_at: now,
            sealed_at: null,
            finished_at: null,
            canceled_at: null,
            canceled_by: null,
            cancel_reason: null,
            callbacks: {},
            role: "member",
            callback_kind: null,
          },
        ],
      });
    }
    if (text === SQL_STATEMENTS.add_task_group_members_v1) {
      statements.push("add_task_group_members_v1");
      return Promise.resolve({
        rows: [{ ordinal: 1, task_id: GROUP_MEMBER, outcome: "accepted", reason: null }],
      });
    }
    return query(text, values);
  }) as Queryable["query"];
  return { queue: new PlainQueue(database, "sink"), statements };
}

const environmentFixture = JSON.parse(
  readFileSync(new URL("../../../protocol/log-format/environment.json", import.meta.url), "utf8"),
) as { levels: Array<{ id: string; value: string | null; error?: string }> };

// A Queue subclass whose complete and completeAndClaim overrides only delegate to super. Each
// override records its this and its claim.
function overridingQueue(
  replace: { complete: boolean; completeAndClaim: boolean },
  database: Queryable,
) {
  const calls: Array<{ method: string; receiver: unknown; claim?: CompletionClaim }> = [];
  class DelegatingQueue extends PlainQueue {}
  if (replace.complete) {
    DelegatingQueue.prototype.complete = async function (
      this: Queue,
      ...args: Parameters<Queue["complete"]>
    ) {
      calls.push({ method: "complete", receiver: this });
      return Queue.prototype.complete.apply(this, args);
    } as Queue["complete"];
  }
  if (replace.completeAndClaim) {
    DelegatingQueue.prototype.completeAndClaim = async function (
      this: Queue,
      ...args: Parameters<Queue["completeAndClaim"]>
    ) {
      calls.push({ method: "completeAndClaim", receiver: this, claim: args[3] });
      return Queue.prototype.completeAndClaim.apply(this, args);
    } as Queue["completeAndClaim"];
  }
  return { queue: new DelegatingQueue(database, "sink"), calls };
}

describe("worker log sink", () => {
  let output: CapturedOutput;
  let previousWriter: StdoutLogWriter | undefined;

  beforeAll(() => {
    // These cases choose their own provider, or none.
    unregisterOpenTelemetry();
  });

  afterAll(() => {
    unregisterOpenTelemetry = registerOpenTelemetry();
  });

  beforeEach(() => {
    output = new CapturedOutput();
    previousWriter = replaceProcessStdoutLogWriter(new StdoutLogWriter(output, () => {}));
    vi.stubEnv("WORKHORSE_LOG_LEVEL", "debug");
  });

  afterEach(() => {
    replaceProcessStdoutLogWriter(previousWriter);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("[no logger] [built-in queue operation] writes the providerRecords of the worker and of its Queue operations", async () => {
    const { queue } = sinkQueue();
    await expect(
      sinkWorker(queue)
        .handle(TASK.type, () => null)
        .runOnce(),
    ).resolves.toBe(true);

    expect(output.events()).toEqual(
      expect.arrayContaining([
        "workhorse.handler.registered",
        "workhorse.task.claimed",
        "workhorse.handler.started",
        "workhorse.task.completed",
        "workhorse.task.execution_finished",
        "workhorse.handler.finished",
      ]),
    );
    const completed = output.lines.find((line) => line.eventName === "workhorse.task.completed");
    expect(completed?.severityText).toBe("DEBUG");
    const taskLines = output.lines.filter((line) => "workhorse.task.id" in line.attributes);
    expect(
      taskLines.map((line) => [line.eventName, line.attributes["workhorse.queue.name"]]),
    ).toEqual(taskLines.map((line) => [line.eventName, "sink"]));
  });

  it("[task queue name] gives each task record of a worker operation the queue of the task", async () => {
    const { queue } = sinkQueue([]);
    const sink = new WorkerLogSink(5, stdoutLogResource("unknown_service:nodejs"));
    const task = claimedTask("named-queue");
    const run = (name: Parameters<Queue[typeof workerOperation]>[1], args: unknown[]) =>
      queue[workerOperation](sink, name, args);
    await run("heartbeatStatus", [task, "sink-worker"]);
    await run("heartbeatMany", [[task], "sink-worker"]);
    await run("expireOwned", [task, "sink-worker"]);
    await run("releaseOwned", [task, "sink-worker"]);
    await run("acknowledgeCancel", [task, "sink-worker"]);
    await run("complete", [task, "sink-worker", null]);
    await run("fail", [task, "sink-worker", new Error("failed")]);
    await run("saveCheckpoint", [task, "sink-worker", "step", null]);
    await run("updateProgress", [task, "sink-worker", null]);
    await run("scheduleWait", [task, "sink-worker", "pause", { durationMs: 1_000 }]);
    await run("createChild", [task, "sink-worker", "child", "child", null]);
    await run("createChildren", [
      task,
      "sink-worker",
      [{ name: "first", type: "child", payload: null }],
    ]);

    expect(output.events()).toEqual([
      "workhorse.task.heartbeat_accepted",
      "workhorse.task.heartbeat_accepted",
      "workhorse.task.ownership_expired",
      "workhorse.task.release_processed",
      "workhorse.task.cancellation_acknowledged",
      "workhorse.task.completed",
      "workhorse.task.failure_processed",
      "workhorse.task.checkpoint_saved",
      "workhorse.task.progress_updated",
      "workhorse.task.wait_processed",
      "workhorse.task.child_processed",
      "workhorse.task.child_processed",
    ]);
    expect(output.lines.map((line) => line.attributes["workhorse.queue.name"])).toEqual(
      output.lines.map(() => "named-queue"),
    );
  });

  it("[logger wins] sends each record to the provider only", async () => {
    const providerRecords: ProviderRecord[] = [];
    const unregister = registerTestProvider(providerRecords);
    try {
      const { queue } = sinkQueue();
      await sinkWorker(queue)
        .handle(TASK.type, () => null)
        .runOnce();
    } finally {
      unregister();
    }
    expect(output.lines).toEqual([]);
    expect(providerRecords.map((record) => record.eventName)).toEqual(
      expect.arrayContaining(["workhorse.task.completed", "workhorse.task.execution_finished"]),
    );
  });

  it("[late registration] sends the next record to a provider that registers after the constructor", async () => {
    const { queue } = sinkQueue();
    const worker = sinkWorker(queue).handle(TASK.type, () => null);
    expect(output.events()).toEqual(["workhorse.handler.registered"]);

    const providerRecords: ProviderRecord[] = [];
    const unregister = registerTestProvider(providerRecords);
    try {
      await worker.runOnce();
    } finally {
      unregister();
    }
    expect(output.events()).toEqual(["workhorse.handler.registered"]);
    expect(providerRecords.map((record) => record.eventName)).toContain("workhorse.task.completed");
  });

  it("[application queue] [unrelated queue after await] writes no record of a Queue that a handler calls", async () => {
    const { queue } = sinkQueue();
    const { queue: other } = sinkQueue([]);
    await sinkWorker(queue)
      .handle(TASK.type, async () => {
        await queue.cancel("00000000-0000-4000-8000-0000000000b1");
        await sleep(5);
        await other.cancel("00000000-0000-4000-8000-0000000000b2");
        return null;
      })
      .runOnce();
    expect(output.events()).not.toContain("workhorse.task.cancellation_processed");
    expect(output.events()).toContain("workhorse.task.execution_finished");
  });

  it("[batch handler queue] writes no record of a Queue that a batch handler calls", async () => {
    const { queue } = sinkQueue();
    await sinkWorker(queue)
      .handleBatch(TASK.type, { maxSize: 1, lingerMs: 0 }, async (items) => {
        await sleep(5);
        await queue.cancel("00000000-0000-4000-8000-0000000000b1");
        return items.map(() => ({ status: "succeeded" as const, result: null }));
      })
      .runOnce();
    expect(output.events()).not.toContain("workhorse.task.cancellation_processed");
    expect(output.events()).toContain("workhorse.handler.batch_dispatched");
  });

  it("[reporter queue] writes no record of a Queue that a reporter callback calls", async () => {
    const queue = failingRegistration();
    let called: Promise<unknown> | undefined;
    await sinkWorker(queue, {
      registryIntervalMs: 5_000,
      onRegistrationError: () => {
        called = queue.cancel("00000000-0000-4000-8000-0000000000b1");
      },
    }).runOnce();
    await called;
    expect(called).toBeDefined();
    expect(output.events()).toContain("workhorse.worker.registration_failed");
    expect(output.events()).not.toContain("workhorse.task.cancellation_processed");
  });

  it("[reporter one route] writes a failed reporter to one destination and never to the console", async () => {
    const consoleError = vi.spyOn(console, "error");
    const worker = sinkWorker(failingRegistration(), {
      registryIntervalMs: 5_000,
      onRegistrationError: failingReporter,
    });
    await worker.runOnce();
    expect(
      output.lines.filter((line) => line.eventName === "workhorse.worker.reporter_failed"),
    ).toEqual([
      expect.objectContaining({
        severityText: "WARN",
        body: "Workhorse worker registration_error reporter failed",
        attributes: {
          "error.type": "Error",
          "workhorse.worker.id": worker.id,
          "workhorse.worker.reporter": "registration_error",
        },
      }),
    ]);

    output.lines.length = 0;
    const providerRecords: ProviderRecord[] = [];
    const unregister = registerTestProvider(providerRecords);
    try {
      await sinkWorker(failingRegistration(), {
        registryIntervalMs: 5_000,
        onRegistrationError: failingReporter,
      }).runOnce();
    } finally {
      unregister();
    }
    expect(
      providerRecords.filter((record) => record.eventName === "workhorse.worker.reporter_failed"),
    ).toHaveLength(1);
    expect(output.lines).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("[reporter severity] writes a failed reporter at WARN with WORKHORSE_LOG_LEVEL=warn", async () => {
    vi.stubEnv("WORKHORSE_LOG_LEVEL", "warn");
    await sinkWorker(failingRegistration(), {
      registryIntervalMs: 5_000,
      onRegistrationError: () => Promise.reject(new RangeError("rejected")),
    }).runOnce();
    await vi.waitFor(() => expect(output.events()).toContain("workhorse.worker.reporter_failed"));
    expect(output.lines.map((line) => line.severityText)).toEqual(["WARN"]);
  });

  it("[reporter severity] names the failures that the interval did not report", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const worker = sinkWorker(failingRegistration(), {
        registryIntervalMs: 100,
        onRegistrationError: () => {
          throw new Error("reporter failed");
        },
      });
      // Each pass registers again after the registry interval, and each registration fails.
      for (let pass = 0; pass < 3; pass += 1) {
        await worker.runOnce();
        vi.advanceTimersByTime(150);
      }
      vi.advanceTimersByTime(60_000);
      await worker.runOnce();
    } finally {
      vi.useRealTimers();
    }
    expect(
      output.lines
        .filter((line) => line.eventName === "workhorse.worker.reporter_failed")
        .map((line) => line.body),
    ).toEqual([
      "Workhorse worker registration_error reporter failed",
      "Workhorse worker registration_error reporter failed after 2 unreported failures",
    ]);
  });

  it.each(
    environmentFixture.levels
      .filter((level) => level.error !== undefined)
      .map((level) => [level.id, level] as const),
  )(
    "[invalid level] refuses the case %s in the constructor, also with a provider",
    (_id, level) => {
      vi.stubEnv("WORKHORSE_LOG_LEVEL", level.value ?? "");
      const { queue } = sinkQueue([]);
      expect(() => sinkWorker(queue)).toThrow(new Error(level.error));
      const unregister = registerTestProvider([]);
      try {
        expect(() => sinkWorker(queue)).toThrow(new Error(level.error));
      } finally {
        unregister();
      }
    },
  );

  it("[private fields] keeps the Queue object as the this of an override", async () => {
    class PrivateQueue extends PlainQueue {
      readonly #secret = "kept";
      seen: string[] = [];

      override async complete<TResult extends Json>(
        task: ClaimedTask,
        workerId: string,
        result: TResult,
      ): Promise<boolean> {
        this.seen.push(this.#secret);
        return super.complete(task, workerId, result);
      }

      // The worker never calls this method.
      secret(): string {
        return this.#secret;
      }
    }
    const { database, statements } = fakeWorkerDatabase([TASK]);
    const queue = new PrivateQueue(database, "sink");
    await expect(
      sinkWorker(queue)
        .handle(TASK.type, () => null)
        .runOnce(),
    ).resolves.toBe(true);
    expect(queue.seen).toEqual(["kept"]);
    expect(queue.secret()).toBe("kept");
    expect(statements).toContain("complete_v1");
  });

  it("[private fields] still charges an invalid result to the handler before an override writes", async () => {
    let writes = 0;
    class CountingQueue extends PlainQueue {
      override async complete<TResult extends Json>(
        task: ClaimedTask,
        workerId: string,
        result: TResult,
      ): Promise<boolean> {
        writes += 1;
        return super.complete(task, workerId, result);
      }
    }
    const { database, statements } = fakeWorkerDatabase([TASK]);
    // The result is larger than the result limit of the claimed task, 1 MiB.
    await expect(
      sinkWorker(new CountingQueue(database, "sink"))
        .handle(TASK.type, () => "x".repeat(1_048_577))
        .runOnce(),
    ).resolves.toBe(true);
    expect(writes).toBe(0);
    expect(statements).toContain("fail_v2");
    expect(statements).not.toContain("complete_v1");
  });

  it("[private fields] gives an override a checked copy, so toJSON of the result runs once", async () => {
    let encodings = 0;
    const received: unknown[] = [];
    class DelegatingQueue extends PlainQueue {
      override async complete<TResult extends Json>(
        task: ClaimedTask,
        workerId: string,
        result: TResult,
      ): Promise<boolean> {
        received.push(result);
        return super.complete(task, workerId, result);
      }
    }
    const { database, statements } = fakeWorkerDatabase([TASK]);
    // A second toJSON call throws, so the test fails if the override path encodes the result again.
    const result = {
      toJSON() {
        encodings += 1;
        if (encodings > 1) throw new Error("toJSON ran again");
        return { done: true };
      },
    } as unknown as Json;
    await expect(
      sinkWorker(new DelegatingQueue(database, "sink"))
        .handle(TASK.type, () => result)
        .runOnce(),
    ).resolves.toBe(true);
    expect(encodings).toBe(1);
    expect(received).toEqual([{ done: true }]);
    expect(statements).toContain("complete_v1");
    expect(statements).not.toContain("fail_v2");
  });

  it("[private fields] gives the fallback a copy that the fused override did not change", async () => {
    const received: unknown[] = [];
    class MutatingQueue extends PlainQueue {
      override async completeAndClaim<TResult extends Json, TPayload extends Json = Json>(
        task: ClaimedTask,
        workerId: string,
        result: TResult,
        claim: CompletionClaim,
      ): Promise<CompletionClaimResult<TPayload>> {
        try {
          return await super.completeAndClaim<TResult, TPayload>(task, workerId, result, claim);
        } finally {
          // The fused statement fails with the tier error. The copy is frozen, so the change of
          // the override does not happen.
          expect(
            Reflect.set((result as unknown as { nested: unknown[] }).nested, 0, Number.NaN),
          ).toBe(false);
        }
      }

      override async complete<TResult extends Json>(
        task: ClaimedTask,
        workerId: string,
        result: TResult,
      ): Promise<boolean> {
        received.push(structuredClone(result));
        return super.complete(task, workerId, result);
      }
    }
    const { database, statements } = fakeWorkerDatabase([TASK], {
      tier: "fast",
      rejectFusedCompletion: true,
    });
    await expect(
      sinkWorker(new MutatingQueue(database, "sink"))
        .handle(TASK.type, () => ({ nested: [1] }))
        .runOnce(),
    ).resolves.toBe(true);
    expect(received).toEqual([{ nested: [1] }]);
    expect(statements).toContain("complete_v1");
    expect(statements).not.toContain("fail_v2");
  });

  it("[private fields] gives an override the raw string tokens of the checked text", async () => {
    const rawJson = Reflect.get(JSON, "rawJSON") as (text: string) => unknown;
    class DelegatingQueue extends PlainQueue {
      override async complete<TResult extends Json>(
        task: ClaimedTask,
        workerId: string,
        result: TResult,
      ): Promise<boolean> {
        return super.complete(task, workerId, result);
      }
    }
    // A decoded copy would encode this token as `"a"`, so the stored text would change.
    const escaped = { escaped: rawJson('"\\u0061"') } as unknown as Json;
    const accepted = fakeWorkerDatabase([TASK]);
    await expect(
      sinkWorker(new DelegatingQueue(accepted.database, "sink"))
        .handle(TASK.type, () => escaped)
        .runOnce(),
    ).resolves.toBe(true);
    const complete = accepted.calls.find((call) => call.name === "complete_v1");
    expect(JSON.stringify(complete?.values)).toContain(String.raw`{\"escaped\":\"\\u0061\"}`);

    // The driver would send a literal lone surrogate as U+FFFD, so the check of the worker refuses
    // it as a failure of the handler, before the override runs.
    const lone = { lone: rawJson('"\uD800"') } as unknown as Json;
    const refused = fakeWorkerDatabase([TASK]);
    await expect(
      sinkWorker(new DelegatingQueue(refused.database, "sink"))
        .handle(TASK.type, () => lone)
        .runOnce(),
    ).resolves.toBe(true);
    expect(refused.statements).toContain("fail_v2");
    expect(refused.statements).not.toContain("complete_v1");
  });

  it("[private fields] stores the checked text of a copy, also when the key order of the result differs", async () => {
    class DelegatingQueue extends PlainQueue {
      override async complete<TResult extends Json>(
        task: ClaimedTask,
        workerId: string,
        result: TResult,
      ): Promise<boolean> {
        expect(Object.isFrozen(result)).toBe(true);
        return super.complete(task, workerId, result);
      }
    }
    // An ordinary object puts integer keys first, so a copy of this result encodes to other text.
    const result = new Proxy(
      { 1: "one", 2: "two", label: "x" },
      { ownKeys: () => ["label", "2", "1"] },
    ) as unknown as Json;
    const stored: string[] = [];
    for (const queue of [
      (database: Queryable) => new PlainQueue(database, "sink"),
      (database: Queryable) => new DelegatingQueue(database, "sink"),
    ]) {
      const { database, calls } = fakeWorkerDatabase([TASK]);
      await expect(
        sinkWorker(queue(database))
          .handle(TASK.type, () => result)
          .runOnce(),
      ).resolves.toBe(true);
      const complete = calls.find((call) => call.name === "complete_v1");
      stored.push(JSON.stringify(complete?.values?.[3]));
    }
    expect(stored[1]).toBe(stored[0]);
    expect(stored[0]).toContain('{\\"label\\":\\"x\\",\\"2\\":\\"two\\",\\"1\\":\\"one\\"}');
  });

  it("[instance writes] gives an override the Queue object as its this", async () => {
    const { queue, statements } = sinkQueue();
    const receivers: unknown[] = [];
    const counted = Object.assign(queue, { calls: 0 });
    const complete = Queue.prototype.complete;
    counted.complete = async function (
      this: typeof counted,
      ...args: Parameters<Queue["complete"]>
    ) {
      this.calls += 1;
      receivers.push(this);
      return complete.apply(this, args);
    } as Queue["complete"];
    await sinkWorker(counted)
      .handle(TASK.type, () => null)
      .runOnce();
    expect(counted.calls).toBe(1);
    expect(receivers).toEqual([counted]);
    expect(receivers[0]).toBe(counted);
    expect(statements).toContain("complete_v1");
  });

  it("[handler task group] writes the enqueue records of context.taskGroup.add through the sink", async () => {
    const { queue, statements } = taskGroupQueue();
    await expect(
      sinkWorker(queue)
        .handle(TASK.type, async (_payload, context) => {
          await context.taskGroup.add([{ type: "member", payload: null }]);
          return null;
        })
        .runOnce(),
    ).resolves.toBe(true);
    expect(statements).toContain("add_task_group_members_v1");
    expect(
      output.lines
        .filter((line) => line.eventName === "workhorse.task.enqueued")
        .map((line) => [
          line.severityText,
          line.attributes["workhorse.task.id"],
          line.attributes["workhorse.queue.name"],
        ]),
    ).toEqual([["DEBUG", GROUP_MEMBER, "sink"]]);
  });

  it("[handler task group] [logger wins] sends the enqueue records of context.taskGroup.add to the provider only", async () => {
    const providerRecords: ProviderRecord[] = [];
    const unregister = registerTestProvider(providerRecords);
    try {
      const { queue } = taskGroupQueue();
      await sinkWorker(queue)
        .handle(TASK.type, async (_payload, context) => {
          await context.taskGroup.add([{ type: "member", payload: null }]);
          return null;
        })
        .runOnce();
    } finally {
      unregister();
    }
    expect(output.lines).toEqual([]);
    expect(
      providerRecords
        .filter((record) => record.eventName === "workhorse.task.enqueued")
        .map((record) => record.attributes?.["workhorse.task.id"]),
    ).toEqual([GROUP_MEMBER]);
  });

  it.each(["runChildIn", "runChildrenIn", "runChildrenAllIn"] as const)(
    "[handler children] writes %s through the sink",
    async (method) => {
      const { database, calls } = fakeWorkerDatabase([TASK]);
      const queue = new PlainQueue(database, "sink");
      await sinkWorker(queue)
        .handle(TASK.type, (_payload, context) =>
          method === "runChildIn"
            ? context.runChildIn("price", "first", "child", null)
            : context[method]("price", [{ name: "first", type: "child", payload: null }]),
        )
        .runOnce();
      const statement = method === "runChildIn" ? "create_child_v3" : "create_children_v3";
      const writes = calls.filter(({ name }) => name === statement);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.values?.[5]).toBe("price");
      const argument = {
        runChildIn: expect.stringContaining('"type":"child"'),
        runChildrenIn: "settled",
        runChildrenAllIn: "all_success",
      };
      expect(writes[0]?.values?.[4]).toEqual(argument[method]);
      expect(output.events()).toContain("workhorse.task.child_processed");
      expect(output.events()).not.toContain("workhorse.task.completed");
    },
  );

  it("[handler children] writes the child set of runChildrenAll through the sink", async () => {
    const { queue, statements } = sinkQueue();
    await expect(
      sinkWorker(queue)
        .handle(TASK.type, (_payload, context) =>
          context.runChildrenAll([{ name: "first", type: "child", payload: null }]),
        )
        .runOnce(),
    ).resolves.toBe(true);
    expect(statements).toContain("create_children_v2");
    expect(
      output.lines
        .filter((line) => line.eventName === "workhorse.task.child_processed")
        .map((line) => [line.body, line.attributes["workhorse.child.status"]]),
    ).toEqual([["Child set processed", "created"]]);
  });

  it.each([
    // [case, overrides, tier, fused completion refused, methods called, statements, stdout completion]
    [
      "complete override, fallback after a tier change",
      { complete: true, completeAndClaim: false },
      "fast",
      true,
      ["complete"],
      ["complete_many_and_claim_v2", "complete_v1"],
      false,
    ],
    [
      "complete override, fused path",
      { complete: true, completeAndClaim: false },
      "fast",
      false,
      [],
      ["complete_many_and_claim_v2"],
      true,
    ],
    [
      "completeAndClaim override, fused path",
      { complete: false, completeAndClaim: true },
      "fast",
      false,
      ["completeAndClaim"],
      ["complete_many_and_claim_v2"],
      false,
    ],
    [
      "completeAndClaim override, fallback after a tier change",
      { complete: false, completeAndClaim: true },
      "fast",
      true,
      ["completeAndClaim"],
      ["complete_many_and_claim_v2", "complete_v1"],
      true,
    ],
    [
      "completeAndClaim override, ordinary path",
      { complete: false, completeAndClaim: true },
      "full",
      false,
      [],
      ["complete_v1"],
      true,
    ],
    [
      "both overrides, fallback after a tier change",
      { complete: true, completeAndClaim: true },
      "fast",
      true,
      ["completeAndClaim", "complete"],
      ["complete_many_and_claim_v2", "complete_v1"],
      false,
    ],
  ] as const)(
    "[override paths] %s",
    async (_case, replace, tier, rejectFusedCompletion, methods, settlements, stdoutCompletion) => {
      const { database, statements } = fakeWorkerDatabase([TASK], {
        tier,
        rejectFusedCompletion,
      });
      const { queue, calls } = overridingQueue(replace, database);
      await expect(
        sinkWorker(queue)
          .handle(TASK.type, () => null)
          .runOnce(),
      ).resolves.toBe(true);
      expect(calls.map((call) => call.method)).toEqual(methods);
      for (const call of calls) expect(call.receiver).toBe(queue);
      // The worker watches an override itself, so the claim that it gets has no watch.
      expect(
        calls.flatMap((call) =>
          call.claim === undefined ? [] : Object.getOwnPropertySymbols(call.claim),
        ),
      ).toEqual([]);
      const expected: readonly string[] = settlements;
      for (const statement of expected) expect(statements).toContain(statement);
      expect(statements.includes("complete_v1")).toBe(expected.includes("complete_v1"));
      // Only a built-in write gives its completion record to the sink of the worker.
      expect(output.events().includes("workhorse.task.completed")).toBe(stdoutCompletion);
      expect(output.events()).toContain("workhorse.task.execution_finished");
    },
  );

  it("[mixed fused batch] writes only the completion and the claim of the worker to stdout", async () => {
    const replacements = [
      { id: "00000000-0000-4000-8000-0000000000c1", type: TASK.type, queue: "sink" },
      { id: "00000000-0000-4000-8000-0000000000c2", type: TASK.type, queue: "sink" },
    ];
    const { database, statements } = fakeWorkerDatabase(replacements, { tier: "fast" });
    const queue = new PlainQueue(database, "sink");
    const sink = new WorkerLogSink(5, stdoutLogResource("unknown_service:nodejs"));
    const workerTask = { ...claimedTask(), id: "00000000-0000-4000-8000-0000000000a2" };
    const applicationTask = { ...claimedTask(), id: "00000000-0000-4000-8000-0000000000a3" };
    const claim = { queue: "sink", limit: 1, leaseMs: 30_000 };
    // Both calls have the same batch key, so they share one fused statement.
    const [fromWorker, fromApplication] = (await Promise.all([
      queue[workerOperation](sink, "completeAndClaim", [workerTask, "sink-worker", null, claim]),
      queue.completeAndClaim(applicationTask, "sink-worker", null, claim),
    ])) as [CompletionClaimResult, CompletionClaimResult];
    expect(statements.filter((name) => name === "complete_many_and_claim_v2")).toHaveLength(1);
    expect(fromWorker.claimed).toHaveLength(1);
    expect(fromApplication.claimed).toHaveLength(1);
    expect(
      output.lines.map((line) => [line.eventName, line.attributes["workhorse.task.id"]]),
    ).toEqual([
      ["workhorse.task.completed", workerTask.id],
      ["workhorse.task.claimed", fromWorker.claimed[0]!.id],
    ]);
  });

  // The override awaits a timer, calls an unrelated Queue, and then calls super.complete.
  async function runOverride(withProvider: boolean): Promise<ProviderRecord[]> {
    const { queue: other } = sinkQueue([]);
    class OverrideQueue extends PlainQueue {
      override async complete<TResult extends Json>(
        task: ClaimedTask,
        workerId: string,
        result: TResult,
      ): Promise<boolean> {
        await sleep(5);
        await other.cancel("00000000-0000-4000-8000-0000000000b2");
        return super.complete(task, workerId, result);
      }
    }
    const { database } = fakeWorkerDatabase([TASK]);
    const providerRecords: ProviderRecord[] = [];
    const unregister = withProvider ? registerTestProvider(providerRecords) : () => {};
    try {
      await sinkWorker(new OverrideQueue(database, "sink"))
        .handle(TASK.type, () => null)
        .runOnce();
    } finally {
      unregister();
    }
    expect(output.events()).not.toContain("workhorse.task.cancellation_processed");
    expect(output.events()).not.toContain("workhorse.task.completed");
    return providerRecords;
  }

  it("[queue override after await] takes the records of an override away from the writer", async () => {
    await runOverride(false);
    expect(output.events()).toContain("workhorse.task.execution_finished");
  });

  it("[queue override after await] gives a registered provider the records of an override", async () => {
    const providerRecords = await runOverride(true);
    expect(output.lines).toEqual([]);
    expect(providerRecords.map((record) => record.eventName)).toEqual(
      expect.arrayContaining([
        "workhorse.task.cancellation_processed",
        "workhorse.task.completed",
        "workhorse.task.execution_finished",
      ]),
    );
  });

  it("[custom adapter after await] writes no record of a Queue inside a custom WorkerQueueApi", async () => {
    const { queue: wrapped } = sinkQueue();
    const { queue: other } = sinkQueue([]);
    const callback = () => other.cancel("00000000-0000-4000-8000-0000000000b2");
    const adapter: WorkerQueueApi = {
      defaultQueue: "sink",
      claim: (...args) => wrapped.claim(...args),
      claimMany: (...args) => wrapped.claimMany(...args),
      heartbeatStatus: (...args) => wrapped.heartbeatStatus(...args),
      heartbeatMany: (...args) => wrapped.heartbeatMany(...args),
      expireOwned: (...args) => wrapped.expireOwned(...args),
      releaseOwned: (...args) => wrapped.releaseOwned(...args),
      acknowledgeCancel: (...args) => wrapped.acknowledgeCancel(...args),
      listCheckpoints: async () => [],
      saveCheckpoint: (...args) => wrapped.saveCheckpoint(...args),
      getProgress: async () => null,
      updateProgress: (...args) => wrapped.updateProgress(...args),
      listWaits: async () => [],
      scheduleWait: (...args) => wrapped.scheduleWait(...args),
      waitForSignal: (...args) => wrapped.waitForSignal(...args),
      waitForHuman: (...args) => wrapped.waitForHuman(...args),
      createChild: (...args) => wrapped.createChild(...args),
      createChildren: (...args) => wrapped.createChildren(...args),
      createChildrenAll: (...args) => wrapped.createChildrenAll(...args),
      complete: async (...args) => {
        await sleep(5);
        await callback();
        return wrapped.complete(...args);
      },
      fail: (...args) => wrapped.fail(...args),
      tick: (...args) => wrapped.tick(...args),
      runMaintenance: (...args) => wrapped.runMaintenance(...args),
      schedules: (...args) => wrapped.schedules(...args),
      fireSchedule: (...args) => wrapped.fireSchedule(...args),
      fireDueSchedules: (...args) => wrapped.fireDueSchedules(...args),
      registerWorker: (...args) => wrapped.registerWorker(...args),
      deregisterWorker: (...args) => wrapped.deregisterWorker(...args),
      pruneWorkerRegistry: (...args) => wrapped.pruneWorkerRegistry(...args),
    };
    await expect(
      sinkWorker(adapter)
        .handle(TASK.type, () => null)
        .runOnce(),
    ).resolves.toBe(true);
    for (const event of [
      "workhorse.task.claimed",
      "workhorse.task.completed",
      "workhorse.task.cancellation_processed",
    ]) {
      expect(output.events()).not.toContain(event);
    }
    expect(output.events()).toEqual(
      expect.arrayContaining(["workhorse.handler.started", "workhorse.task.execution_finished"]),
    );
  });

  it("[body variants] gives each event of ADR 0131 section 6.3 the body of its call site", async () => {
    const body = (event: string) =>
      output.lines.filter((line) => line.eventName === event).map((line) => line.body);

    // A handler and a batch handler.
    const { queue } = sinkQueue([]);
    const worker = sinkWorker(queue)
      .handle("single", () => null)
      .handleBatch("batched", { maxSize: 1, lingerMs: 0 }, (items) =>
        items.map(() => ({ status: "succeeded" as const, result: null })),
      );
    expect(body("workhorse.handler.registered")).toEqual([
      "Task handler registered",
      "Batch task handler registered",
    ]);

    // A local pause and resume.
    worker.pause();
    worker.resume();

    // An operator pause and resume, read at registration.
    let paused = true;
    const { database } = fakeWorkerDatabase([]);
    const query = database.query.bind(database);
    database.query = ((text: string, values?: readonly unknown[]) =>
      text === SQL_STATEMENTS.register_worker_v2
        ? Promise.resolve({ rows: [{ paused }] })
        : query(text, values)) as Queryable["query"];
    const remote = sinkWorker(new PlainQueue(database, "sink"), { registryIntervalMs: 100 });
    await remote.runOnce();
    paused = false;
    await sleep(110);
    await remote.runOnce();
    expect(body("workhorse.worker.paused")).toEqual([
      "Worker paused locally",
      "Worker paused remotely",
    ]);
    expect(body("workhorse.worker.resumed")).toEqual([
      "Worker resumed locally",
      "Worker resumed remotely",
    ]);

    // One child and a set of children.
    const sink = new WorkerLogSink(5, stdoutLogResource("unknown_service:nodejs"));
    const task = claimedTask();
    await queue[workerOperation](sink, "createChild", [
      task,
      "sink-worker",
      "child",
      "child",
      null,
    ]);
    await queue[workerOperation](sink, "createChildren", [
      task,
      "sink-worker",
      [{ name: "first", type: "child", payload: null }],
    ]);
    expect(body("workhorse.task.child_processed")).toEqual([
      "Child task processed",
      "Child set processed",
    ]);

    // A prune that removes a row, and one that finds none.
    await queue[workerOperation](sink, "pruneWorkerRegistry", []);
    await queue[workerOperation](sink, "pruneWorkerRegistry", []);
    expect(
      output.lines
        .filter((line) => line.eventName === "workhorse.worker_registry.pruned")
        .map((line) => [line.severityText, line.body]),
    ).toEqual([
      ["INFO", "Stale worker registrations pruned"],
      ["DEBUG", "No stale worker registrations found"],
    ]);

    // Batch evidence: a queue without the method, and a write that fails.
    for (const recordBatchDispatch of [
      undefined,
      () => Promise.reject(new Error("evidence failed")),
    ]) {
      const { queue: inner } = sinkQueue([TASK]);
      const adapter: WorkerQueueApi = Object.assign(Object.create(null) as object, {
        defaultQueue: "sink",
        claim: (...args: Parameters<Queue["claim"]>) => inner.claim(...args),
        heartbeatStatus: (...args: Parameters<Queue["heartbeatStatus"]>) =>
          inner.heartbeatStatus(...args),
        expireOwned: (...args: Parameters<Queue["expireOwned"]>) => inner.expireOwned(...args),
        releaseOwned: (...args: Parameters<Queue["releaseOwned"]>) => inner.releaseOwned(...args),
        acknowledgeCancel: (...args: Parameters<Queue["acknowledgeCancel"]>) =>
          inner.acknowledgeCancel(...args),
        complete: (...args: Parameters<Queue["complete"]>) => inner.complete(...args),
        fail: (...args: Parameters<Queue["fail"]>) => inner.fail(...args),
        tick: () => Promise.resolve([]),
        runMaintenance: () => Promise.resolve([]),
        ...(recordBatchDispatch === undefined ? {} : { recordBatchDispatch }),
      }) as unknown as WorkerQueueApi;
      await sinkWorker(adapter)
        .handleBatch(TASK.type, { maxSize: 1, lingerMs: 0 }, (items) =>
          items.map(() => ({ status: "succeeded" as const, result: null })),
        )
        .runOnce();
    }
    expect(body("workhorse.handler.batch_evidence_failed")).toEqual([
      "Batch execution evidence is not supported by the queue implementation",
      "Batch execution evidence could not be persisted",
    ]);
  });
});
