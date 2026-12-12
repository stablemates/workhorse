import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Queue } from "../src/queue.js";
import {
  replaceProcessStdoutLogWriter,
  StdoutLogWriter,
  type StdoutLogOutput,
} from "../src/stdout-log.js";
import { Worker } from "../src/worker.js";
import { workerHeartbeatReservation, type WorkerHeartbeatChannel } from "../src/worker-internal.js";
import { createIntegrationTestContext } from "./support/integration.js";

// The worker records of a worker on a pool go to its log sink, also on the dedicated heartbeat
// connection of that pool (ADR 0131 section 1).

const { pool } = createIntegrationTestContext(import.meta.url);

type Line = { eventName?: string; attributes: Record<string, unknown> };

/** A Queue that counts the rounds that its dedicated heartbeat connection renews for a worker. */
class CountingQueue extends Queue {
  reservedRounds = 0;

  override [workerHeartbeatReservation](heartbeatMs: number): WorkerHeartbeatChannel | undefined {
    const channel = super[workerHeartbeatReservation](heartbeatMs);
    const renew = channel?.heartbeatManyFor;
    if (channel === undefined || renew === undefined) return channel;
    const counted: WorkerHeartbeatChannel = {
      ...channel,
      heartbeatManyFor: (...args) => {
        this.reservedRounds += 1;
        // The method reads heartbeatMany of its this, which the copy keeps.
        return renew.apply(counted, args);
      },
    };
    return counted;
  }
}

describe("worker log sink on a pool", () => {
  let lines: Line[];
  let previous: StdoutLogWriter | undefined;

  beforeEach(() => {
    lines = [];
    const output: StdoutLogOutput = {
      writableLength: 0,
      write(chunk, callback) {
        lines.push(JSON.parse(chunk.toString("utf8")) as Line);
        callback();
        return true;
      },
      on() {
        return this;
      },
    };
    previous = replaceProcessStdoutLogWriter(new StdoutLogWriter(output, () => {}));
    vi.stubEnv("WORKHORSE_LOG_LEVEL", "debug");
  });

  afterEach(() => {
    replaceProcessStdoutLogWriter(previous);
    vi.unstubAllEnvs();
  });

  it("writes one permit decision per initiator without input or value", async () => {
    const queue = new Queue(pool);
    await queue.syncBudgets("accounts", [
      { name: "provider", rate: { limit: 1, intervalMs: 1000, burst: 2 } },
    ]);
    const id = await queue.enqueue("send", null);
    const worker = new Worker(queue, { workerName: "sender" }).handle("send", async (_, ctx) => {
      const call = () =>
        ctx.checkpoint("send", () => "private value", {
          input: "private input",
          permit: { budget: "provider", cost: 2 },
        });
      await Promise.all([call(), call()]);
      return call();
    });
    await worker.runOnce();
    const records = lines.filter((line) => line.eventName === "workhorse.task.checkpoint_permit");
    expect(records.map((record) => record.attributes)).toEqual(
      ["granted", "existing"].map((status) => ({
        "workhorse.task.id": id,
        "workhorse.task.type": "send",
        "workhorse.queue.name": "default",
        "workhorse.worker.id": worker.id,
        "workhorse.task.attempt": 1,
        "workhorse.checkpoint.name": "send",
        "workhorse.budget.name": "provider",
        "workhorse.checkpoint.permit.cost": 2,
        "workhorse.operation.status": status,
      })),
    );
    expect(records[0]).toMatchObject({ severityText: "DEBUG", body: "Checkpoint permit decided" });
    expect(
      lines.filter((line) => line.eventName === "workhorse.task.checkpoint_saved"),
    ).toHaveLength(1);
  });

  it("[heartbeat connection] writes an accepted renewal on the dedicated connection through the sink", async () => {
    const queue = new CountingQueue(pool);
    const taskId = await queue.enqueue("sink-heartbeat", null, { queue: "sink-heartbeat" });
    const worker = new Worker(queue, {
      workerName: "sink-heartbeat-worker",
      queue: "sink-heartbeat",
      leaseMs: 1_500,
      heartbeatMs: 100,
      registryIntervalMs: 0,
    }).handle("sink-heartbeat", async () => {
      // Long enough for a few heartbeat rounds.
      await sleep(600);
      return null;
    });
    await expect(worker.runOnce()).resolves.toBe(true);
    expect(queue.reservedRounds).toBeGreaterThan(0);
    const accepted = lines.filter((line) => line.eventName === "workhorse.task.heartbeat_accepted");
    expect(accepted.length).toBeGreaterThan(0);
    expect(accepted[0]!.attributes).toEqual(
      expect.objectContaining({
        "workhorse.task.id": taskId,
        "workhorse.queue.name": "sink-heartbeat",
        "workhorse.worker.id": worker.id,
      }),
    );
  });
});
