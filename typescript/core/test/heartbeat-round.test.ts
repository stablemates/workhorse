import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heartbeatRoundBoundMs, HeartbeatRoundTimeoutError } from "../src/heartbeat-round.js";
import { Queue } from "../src/queue.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import {
  replaceProcessStdoutLogWriter,
  StdoutLogWriter,
  type StdoutLogOutput,
} from "../src/stdout-log.js";
import type { ClaimedTask, HeartbeatBatchStatus, Queryable } from "../src/types.js";
import { Worker, type WorkerQueueApi } from "../src/worker.js";
import {
  workerHeartbeatReservation,
  workerHeartbeatReservationProblem,
} from "../src/worker-internal.js";
import { fakeWorkerDatabase } from "./support/fake-worker-database.js";

describe("heartbeat round bound", () => {
  it("is three quarters of the interval from 200 ms, and the interval up to 50 ms", () => {
    expect(heartbeatRoundBoundMs(10)).toBe(10);
    expect(heartbeatRoundBoundMs(40)).toBe(40);
    expect(heartbeatRoundBoundMs(50)).toBe(50);
    expect(heartbeatRoundBoundMs(66)).toBe(50);
    expect(heartbeatRoundBoundMs(69)).toBe(51);
    expect(heartbeatRoundBoundMs(200)).toBe(150);
    expect(heartbeatRoundBoundMs(10_000)).toBe(7_500);
  });

  it("leaves a renewal margin after one timed-out round with the defaults", () => {
    const leaseMs = 30_000;
    const heartbeatMs = leaseMs / 3;
    expect(2 * heartbeatMs + heartbeatRoundBoundMs(heartbeatMs)).toBeLessThan(leaseMs);
  });
});

function task(id: string): ClaimedTask {
  return {
    id,
    queue: "rounds",
    type: "round",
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

// Runs one round of `worker` over the leases of `tasks`, and waits until the round settles.
async function oneRound(worker: Worker, tasks: readonly ClaimedTask[], settled: () => boolean) {
  const internals = worker as unknown as {
    addHeartbeatLease(
      task: ClaimedTask,
      status: (status: HeartbeatBatchStatus) => void,
      leaseEndsAt: () => number | undefined,
    ): () => void;
  };
  const removals = tasks.map((claimed) =>
    internals.addHeartbeatLease(
      claimed,
      () => {},
      () => Date.now() + 30_000,
    ),
  );
  try {
    await vi.waitFor(() => expect(settled()).toBe(true), { timeout: 5_000 });
  } finally {
    for (const remove of removals) remove();
  }
}

// A failed heartbeat round writes one workhorse.worker.heartbeat_round_failed record for the
// worker (ADR 0131 section 6.1). No telemetry provider is registered here, so the round failure
// metric is off, and the record still goes to the writer.
describe("failed heartbeat round record", () => {
  let lines: Array<{ severityText: string; eventName?: string; attributes: object }>;
  let previous: StdoutLogWriter | undefined;

  beforeEach(() => {
    lines = [];
    const output: StdoutLogOutput = {
      writableLength: 0,
      write(chunk, callback) {
        lines.push(JSON.parse(chunk.toString("utf8")) as (typeof lines)[number]);
        callback();
        return true;
      },
      on() {
        return this;
      },
    };
    previous = replaceProcessStdoutLogWriter(new StdoutLogWriter(output, () => {}));
  });

  afterEach(() => {
    replaceProcessStdoutLogWriter(previous);
  });

  const roundFailures = () =>
    lines.filter((line) => line.eventName === "workhorse.worker.heartbeat_round_failed");

  it.each([
    [
      "a socket reset",
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      "connection",
      "Error",
    ],
    ["a round deadline", new HeartbeatRoundTimeoutError("deadline"), "timeout", "timeout"],
  ] as const)(
    "[heartbeat round failed record] writes one warning for %s",
    async (_name, error, reason, errorType) => {
      let rounds = 0;
      const queue = {
        defaultQueue: "rounds",
        claim: async () => null,
        heartbeatStatus: async () => "accepted",
        heartbeatMany: async () => {
          rounds += 1;
          throw error;
        },
      } as unknown as WorkerQueueApi;
      const worker = new Worker(queue, {
        workerId: "round-worker",
        leaseMs: 1_000,
        heartbeatMs: 10,
        registryIntervalMs: 0,
      });
      await oneRound(worker, [task("one"), task("two")], () => roundFailures().length > 0);
      expect(rounds).toBeGreaterThanOrEqual(1);
      expect(roundFailures()[0]).toEqual(
        expect.objectContaining({
          severityText: "WARN",
          body: "Heartbeat round failed; the worker retries",
          attributes: {
            "error.type": errorType,
            "workhorse.heartbeat.failure_reason": reason,
            "workhorse.worker.id": "round-worker",
          },
        }),
      );
      // One record for each failed round, not one for each lease.
      expect(roundFailures()).toHaveLength(rounds);
    },
  );

  it("[split batches] writes one record when a later statement of a round fails", async () => {
    let statements = 0;
    const { database } = fakeWorkerDatabase([]);
    const query = database.query.bind(database);
    database.query = ((text: string, values?: readonly unknown[]) => {
      if (text !== SQL_STATEMENTS.heartbeat_many_v2) return query(text, values);
      statements += 1;
      // The first statement of the round renews 100 leases, and the second one fails.
      return statements === 2
        ? Promise.reject(Object.assign(new Error("terminating connection"), { code: "57P01" }))
        : query(text, values);
    }) as Queryable["query"];
    class PlainQueue extends Queue {
      override [workerHeartbeatReservationProblem](): string | undefined {
        return undefined;
      }

      override [workerHeartbeatReservation](): undefined {
        return undefined;
      }
    }
    const worker = new Worker(new PlainQueue(database, "rounds"), {
      workerId: "split-worker",
      leaseMs: 5_000,
      heartbeatMs: 1_000,
      registryIntervalMs: 0,
    });
    const tasks = Array.from({ length: 150 }, (_, index) => task(`lease-${index}`));
    await oneRound(worker, tasks, () => statements >= 2 && roundFailures().length > 0);
    expect(statements).toBe(2);
    expect(roundFailures()).toEqual([
      expect.objectContaining({
        attributes: {
          "error.type": "Error",
          "workhorse.heartbeat.failure_reason": "connection",
          "workhorse.worker.id": "split-worker",
        },
      }),
    ]);
  });
});
