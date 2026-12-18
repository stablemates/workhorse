import { describe, expect, it, vi } from "vitest";
import { checkpointInputFingerprint, type ClaimedTask, type Json, Worker } from "../src/index.js";
import { workerCheckpointPermit } from "../src/worker-internal.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, adminAudit, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);
const route = { handlerVersions: { send: "blue" } };
const options = { handlerVersion: "blue", maxAttempts: 1 };
const input = { order: 42 };
const policy = { fingerprint: checkpointInputFingerprint(input), maxStarts: 2, delayMs: 60_000 };

async function decide(
  task: ClaimedTask,
  workerId: string,
  action: "start" | "fail",
  {
    name = "send",
    fingerprint = policy.fingerprint,
    maxStarts = policy.maxStarts,
    delayMs = policy.delayMs,
  }: {
    name?: string;
    fingerprint?: string | null;
    maxStarts?: number;
    delayMs?: number;
  } = {},
) {
  const result = await pool.query<{
    status: string;
    starts: number | null;
    checkpoint_value: Json;
    wait_name: string | null;
  }>("SELECT * FROM workhorse.checkpoint_retry_v1($1,$2,$3,$4,$5,$6,$7,$8)", [
    task.id,
    workerId,
    task.fenceToken.toString(),
    name,
    fingerprint,
    maxStarts,
    delayMs,
    action,
  ]);
  return result.rows[0]!;
}

async function promote(id: string) {
  await pool.query(
    "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE task_id = $1 AND state = 'scheduled'",
    [id],
  );
  expect((await pool.query("SELECT workhorse.promote_v1(1) AS count")).rows).toEqual([
    { count: 1 },
  ]);
}

async function claim(workerId = "worker") {
  const task = await queue.claim(workerId, route);
  if (!task) throw new Error("Expected a claim");
  return task;
}

describe("independent checkpoint retries", () => {
  it("retries a provider AbortError in the same attempt", async () => {
    const id = await queue.enqueue("send", null, options);
    const send = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new DOMException("timeout", "AbortError"))
      .mockResolvedValue("sent");
    const worker = new Worker(queue).handleVersioned("send", "blue", (_, context) =>
      context.retryCheckpoint("send", input, policy.maxStarts, policy.delayMs, send),
    );
    expect(await worker.runOnce()).toBe(true);
    expect(await admin.listWaits(id)).toMatchObject([{ attempt: 1, durationMs: policy.delayMs }]);
    await promote(id);
    expect(await worker.runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({
      state: "succeeded",
      currentAttempt: 1,
      result: "sent",
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not request a retry after the handler signal aborts", async () => {
    const id = await queue.enqueue("send", null, options);
    const requests = vi.spyOn(queue, "checkpointRetry");
    try {
      const worker = new Worker(queue, { heartbeatMs: 100 }).handleVersioned(
        "send",
        "blue",
        (_, context) =>
          context.retryCheckpoint("send", input, policy.maxStarts, policy.delayMs, async () => {
            await queue.cancel(id);
            await waitForDatabaseCondition(async () => context.signal.aborted);
            throw new DOMException("canceled", "AbortError");
          }),
      );
      expect(await worker.runOnce()).toBe(true);
      expect(requests.mock.calls.map((call) => call.at(-1))).toEqual(["start"]);
      expect(await admin.getTask(id)).toMatchObject({ state: "canceled" });
      expect(await admin.listWaits(id)).toEqual([]);
    } finally {
      requests.mockRestore();
    }
  });

  it("releases the slot and resumes two distinct checkpoints in one task attempt", async () => {
    const id = await queue.enqueue("send", null, { ...options, executionTimeoutMs: 30_000 });
    const prepare = vi
      .fn<() => null>(() => null)
      .mockImplementationOnce(() => {
        throw new Error("prepare");
      });
    const send = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("send"))
      .mockResolvedValue("sent");
    function makeWorker() {
      const worker = new Worker(queue, { concurrency: 1 });
      return worker
        .handleVersioned("send", "blue", async (_, context) => {
          await context.retryCheckpoint(
            "prepare",
            input,
            policy.maxStarts,
            policy.delayMs,
            prepare,
          );
          return context.retryCheckpoint("send", input, policy.maxStarts, policy.delayMs, send);
        })
        .handle("other", () => "free");
    }
    const first = makeWorker();
    expect(await first.runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({ state: "scheduled", currentAttempt: 1 });
    expect(
      (
        await pool.query(
          `SELECT runtime.worker_id, expires_at, runtime.fence_token, attempt_timeout_at, run_at = wait.wake_at AS due
         FROM workhorse.task_runtime runtime JOIN workhorse.task_wait wait USING (task_id, wait_name)
        WHERE runtime.task_id = $1`,
          [id],
        )
      ).rows,
    ).toEqual([
      { worker_id: null, expires_at: null, fence_token: "0", attempt_timeout_at: null, due: true },
    ]);
    expect(await queue.claim("early", route)).toBeNull();
    const other = await queue.enqueue("other", null);
    expect(await first.runOnce()).toBe(true);
    expect(await admin.getTask(other)).toMatchObject({ state: "succeeded", result: "free" });
    await promote(id);
    expect(await queue.claim("wrong", { handlerVersions: { send: "green" } })).toBeNull();
    expect(await makeWorker().runOnce()).toBe(true);
    expect(await admin.listCheckpoints(id)).toMatchObject([{ name: "prepare", value: null }]);
    expect(await admin.listWaits(id)).toMatchObject([
      { attempt: 1, durationMs: policy.delayMs, workerId: first.id },
      { attempt: 1, durationMs: policy.delayMs },
    ]);
    await promote(id);
    expect(await makeWorker().runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({
      state: "succeeded",
      currentAttempt: 1,
      result: "sent",
    });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(
      (
        await pool.query(
          "SELECT attempt, outcome FROM workhorse.attempt_history WHERE task_id = $1",
          [id],
        )
      ).rows,
    ).toEqual([{ attempt: 1, outcome: "succeeded" }]);
  });

  it("does not replenish exhausted starts on an ordinary task retry", async () => {
    const id = await queue.enqueue("send", null, { ...options, maxAttempts: 2 });
    const send = vi.fn<() => never>(() => {
      throw new Error("no response");
    });
    const worker = new Worker(queue, { retryDelayMs: 0 });
    worker.handleVersioned("send", "blue", (_, context) =>
      context.retryCheckpoint("send", input, policy.maxStarts, policy.delayMs, send),
    );
    expect(await worker.runOnce()).toBe(true);
    await promote(id);
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({
      state: "failed",
      currentAttempt: 2,
      error: { message: expect.stringContaining("exhausted") },
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(await admin.listWaits(id)).toHaveLength(1);
  });

  it("cannot fork a saved result past an unreported retry start", async () => {
    const id = await queue.enqueue("send", null, options);
    const task = await claim();
    await queue.saveCheckpoint(task, "worker", "prepare", true, {
      inputFingerprint: policy.fingerprint,
    });
    expect(await decide(task, "worker", "start")).toMatchObject({ status: "execute" });
    expect(await queue.fail(task, "worker", new Error("lost reply"))).toBe("failed");
    expect(await admin.previewCheckpointFork(id, "prepare")).toEqual({
      status: "unsupported_history",
    });
  });

  it("serializes duplicate starts and failure reports and rejects old owners", async () => {
    const id = await queue.enqueue("send", null, options);
    const task = await claim();
    expect(await decide(task, "worker", "fail")).toMatchObject({ status: "not_started" });
    const starts = await Promise.all([
      decide(task, "worker", "start"),
      decide(task, "worker", "start"),
    ]);
    expect(starts.map((reply) => reply.status).toSorted()).toEqual(["execute", "in_flight"]);
    expect(await decide(task, "other", "fail")).toMatchObject({ status: "stale" });
    const reports = await Promise.all([
      decide(task, "worker", "fail"),
      decide(task, "worker", "fail"),
    ]);
    expect(reports.map((reply) => reply.status).toSorted()).toEqual(["scheduled", "stale"]);
    await promote(id);
    const next = await claim();
    expect(next.fenceToken).not.toBe(task.fenceToken);
    expect(await decide(task, "worker", "fail")).toMatchObject({ status: "stale" });
    expect(await decide(next, "worker", "fail")).toMatchObject({ status: "not_started" });
    expect(await decide(next, "worker", "start")).toMatchObject({ status: "execute", starts: 2 });
    expect(await decide(next, "worker", "fail")).toMatchObject({ status: "exhausted", starts: 2 });
    expect(await decide(next, "worker", "fail")).toMatchObject({ status: "exhausted", starts: 2 });
    expect(await admin.listWaits(id)).toHaveLength(1);
  });

  it("resumes through normal promotion when the checkpoint delay elapses", async () => {
    const id = await queue.enqueue("send", null, options);
    const task = await claim();
    const short = { delayMs: 20 };
    expect(await decide(task, "worker", "start", short)).toMatchObject({ status: "execute" });
    expect(await decide(task, "worker", "fail", short)).toMatchObject({ status: "scheduled" });
    await waitForDatabaseCondition(
      async () => (await pool.query("SELECT workhorse.promote_v1(1) AS count")).rows[0].count === 1,
    );
    const next = await claim("next");
    expect(next).toMatchObject({ id, attempt: task.attempt });
    expect(await decide(next, "next", "start", short)).toMatchObject({
      status: "execute",
      starts: 2,
    });
    expect(
      (
        await pool.query(
          `SELECT runtime.acquired_at >= wait.wake_at AS elapsed FROM workhorse.task_runtime runtime
        JOIN workhorse.task_wait wait USING (task_id) WHERE runtime.task_id = $1`,
          [id],
        )
      ).rows,
    ).toEqual([{ elapsed: true }]);
  });

  it("binds the input and policy through lease recovery and replay", async () => {
    const id = await queue.enqueue("send", null, { ...options, maxAttempts: 2 });
    const task = await claim();
    expect(await decide(task, "worker", "start")).toMatchObject({ status: "execute" });
    expect(await decide(task, "worker", "fail", { delayMs: 1 })).toMatchObject({
      status: "policy_conflict",
    });
    await pool.query(
      "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() WHERE task_id = $1",
      [id],
    );
    expect(await queue.recoverExpired(1, 0)).toBe(1);
    const next = await claim("new");
    expect(next.attempt).toBe(2);
    expect(
      await decide(next, "new", "start", { fingerprint: checkpointInputFingerprint(7) }),
    ).toMatchObject({ status: "input_conflict" });
    expect(await decide(next, "new", "start", { maxStarts: 3 })).toMatchObject({
      status: "policy_conflict",
    });
    expect(await decide(next, "new", "start")).toMatchObject({ status: "execute", starts: 2 });
    await queue.saveCheckpoint(next, "new", "send", "sent", {
      inputFingerprint: policy.fingerprint,
    });
    expect(await decide(next, "new", "fail")).toMatchObject({
      status: "existing",
      checkpoint_value: "sent",
    });
    expect(await decide(next, "new", "start", { delayMs: 100 })).toMatchObject({
      status: "policy_conflict",
    });
    expect(await admin.listWaits(id)).toEqual([]);
  });

  it.each(["cancel", "expires_at", "deadline_at", "attempt_timeout_at"])(
    "refuses scheduling after %s",
    async (limit) => {
      const id = await queue.enqueue("send", null, options);
      const task = await claim();
      expect(await decide(task, "worker", "start")).toMatchObject({ status: "execute" });
      if (limit === "cancel") await queue.cancel(id);
      else
        await pool.query(
          `UPDATE workhorse.task_runtime SET ${limit} = clock_timestamp() WHERE task_id = $1`,
          [id],
        );
      expect(await decide(task, "worker", "fail")).toMatchObject({ status: "stale" });
      expect(await decide(task, "worker", "start", { name: "another" })).toMatchObject({
        status: "stale",
      });
      expect(await admin.listWaits(id)).toEqual([]);
    },
  );

  it.each([
    { maxStarts: 0 },
    { maxStarts: 101 },
    { delayMs: 0 },
    { delayMs: 31_536_000_001 },
    { fingerprint: null },
  ])("rejects an invalid request %j", async (invalid) => {
    await queue.enqueue("send", null, options);
    await expect(decide(await claim(), "worker", "start", invalid)).rejects.toMatchObject({
      code: "22023",
    });
  });

  it("refuses a prior permit grant without a second charge", async () => {
    await queue.syncBudgets("provider", [
      { name: "api", rate: { limit: 1, intervalMs: 86_400_000, burst: 2 } },
    ]);
    await queue.enqueue("send", null, options);
    const task = await claim();
    expect(
      await queue[workerCheckpointPermit](
        task,
        "worker",
        "send",
        policy.fingerprint,
        "api",
        1,
        true,
      ),
    ).toMatchObject({ status: "granted" });
    expect(await decide(task, "worker", "start")).toMatchObject({ status: "unsupported" });
    expect(
      (await pool.query("SELECT tokens = 1 AS once FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ once: true }]);
  });

  it("rolls back a permit charge after checkpoint retries start", async () => {
    await queue.syncBudgets("provider", [
      { name: "api", rate: { limit: 1, intervalMs: 86_400_000, burst: 2 } },
    ]);
    await queue.enqueue("send", null, options);
    const task = await claim();
    expect(await decide(task, "worker", "start")).toMatchObject({ status: "execute" });
    await expect(
      queue[workerCheckpointPermit](task, "worker", "send", policy.fingerprint, "api", 1, true),
    ).rejects.toThrow(/do not support permits/);
    expect((await pool.query("SELECT FROM workhorse.budget_bucket")).rowCount).toBe(0);
  });

  it("refuses unversioned, fast-tier and batch claims", async () => {
    await queue.enqueue("send", null);
    expect(await decide(await claim(), "worker", "start")).toMatchObject({ status: "unsupported" });
    await admin.setQueueTier("fast", "fast", adminAudit());
    await queue.enqueue("send", null, { ...options, queue: "fast" });
    const [fast] = await queue.claimFast("worker", 1, { ...route, queue: "fast" });
    expect(await decide(fast!, "worker", "start")).toMatchObject({ status: "stale" });
    const id = await queue.enqueue("send", null, options);
    const worker = new Worker(queue);
    worker.handleBatch(
      "send",
      { maxSize: 1, lingerMs: 0, handlerVersion: "blue" },
      async ([item]) => {
        const result = await decide(item!.context.task, worker.id, "start");
        return [{ status: "succeeded", result: result.status }];
      },
    );
    expect(await worker.runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({ state: "succeeded", result: "unsupported" });
    expect((await pool.query("SELECT * FROM workhorse.task_checkpoint_retry")).rows).toEqual([]);
  });
});
