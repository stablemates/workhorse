import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Queryable } from "../src/index.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, adminAudit, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);
const worker = "order-worker";
const statement = "SELECT workhorse.terminate_task_v1($1, $2, $3, $4) AS status";

async function active() {
  await queue.enqueue("order", null);
  return (await queue.claim(worker))!;
}

async function terminate(id: string, audit = adminAudit()) {
  const { actor, reason, requestId } = audit;
  const result = await pool.query<{ status: string }>(statement, [id, actor, reason, requestId]);
  return result.rows[0]!.status;
}

async function waitForBlockedWrite(owner: Queryable) {
  await waitForDatabaseCondition(async () => {
    const blocked = await owner.query(
      "SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
    );
    return blocked.rows.length > 0;
  });
}

describe("task termination", () => {
  it("closes the attempt immediately and refuses late writes from its owner", async () => {
    const task = await active();
    expect(await terminate(task.id)).toBe("terminated");
    expect(await admin.getTask(task.id)).toMatchObject({ state: "canceled" });
    expect(await queue.heartbeatStatus(task, worker, 5000)).toBe("stale");
    expect(await queue.complete(task, worker, null)).toBe(false);
    expect(await queue.fail(task, worker, new Error("late"), 0)).toBe("stale");
    expect(await queue.acknowledgeCancel(task, worker)).toBe(false);
    await expect(queue.saveCheckpoint(task, worker, "late", null)).rejects.toThrow(
      "stale or expired",
    );
    await expect(queue.continueAsNew(task, worker, null)).rejects.toThrow("stale");
    expect(await queue.claim(worker)).toBeNull();
  });

  it("serializes duplicate terminations and binds the receipt to the actor and reason", async () => {
    const task = await active();
    const audit = adminAudit();
    const results = await Promise.all([terminate(task.id, audit), terminate(task.id, audit)]);
    expect(results.toSorted()).toEqual(["replayed", "terminated"]);
    expect(await terminate(task.id, { ...audit, actor: "another" })).toBe("request_conflict");
    expect(await terminate(task.id, { ...audit, reason: "changed" })).toBe("request_conflict");
    expect(await terminate(task.id)).toBe("already_terminal");
    const history = await pool.query(
      `SELECT attempt.worker_id, attempt.outcome, event.details->>'source' AS source
         FROM workhorse.attempt_history attempt JOIN workhorse.task_event event USING (task_id)
        WHERE attempt.task_id = $1 AND event.event_type = 'canceled'`,
      [task.id],
    );
    expect(history.rows).toEqual([
      { worker_id: worker, outcome: "canceled", source: "termination" },
    ]);
  });

  it("keeps the first cancellation request separate from the termination audit", async () => {
    const task = await active();
    const audit = adminAudit("handler did not stop");
    await queue.cancel(task.id, { requestedBy: "buyer", reason: "withdrawn" });
    expect(await terminate(task.id, audit)).toBe("terminated");
    expect(await queue.cancel(task.id)).toMatchObject({
      requestedBy: "buyer",
      reason: "withdrawn",
    });
    const receipt = await pool.query(
      `SELECT requested_by, reason, terminated_at = finished_at AS same_time
         FROM workhorse.task_termination JOIN workhorse.task_outcome USING (task_id)
        WHERE task_id = $1`,
      [task.id],
    );
    expect(receipt.rows).toEqual([
      { requested_by: audit.actor, reason: audit.reason, same_time: true },
    ]);
  });

  it("rolls back the outcome, history and receipt together", async () => {
    const task = await active();
    const audit = adminAudit();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(statement, [task.id, audit.actor, audit.reason, audit.requestId]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await queue.complete(task, worker, 42)).toBe(true);
    expect(await terminate(task.id, audit)).toBe("already_terminal");
    expect(await admin.getTask(task.id)).toMatchObject({ state: "succeeded", result: 42 });
    expect((await pool.query("SELECT FROM workhorse.task_termination")).rowCount).toBe(0);
  });

  it("reads the winning completion after waiting for the runtime lock", async () => {
    const task = await active();
    const owner = await pool.connect();
    let pending: Promise<string> | undefined;
    try {
      await owner.query("BEGIN");
      await owner.query("SELECT workhorse.complete_v1($1, $2, $3, '42')", [
        task.id,
        worker,
        task.fenceToken,
      ]);
      pending = terminate(task.id);
      await waitForBlockedWrite(owner);
      await owner.query("COMMIT");
      expect(await pending).toBe("already_terminal");
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
      await pending;
    }
    expect(await admin.getTask(task.id)).toMatchObject({ state: "succeeded", result: 42 });
  });

  it("refuses a completion that waits for termination to commit", async () => {
    const task = await active();
    const { actor, reason, requestId } = adminAudit();
    const owner = await pool.connect();
    let pending: Promise<boolean> | undefined;
    try {
      await owner.query("BEGIN");
      await owner.query(statement, [task.id, actor, reason, requestId]);
      pending = queue.complete(task, worker, 42);
      await waitForBlockedWrite(owner);
      await owner.query("COMMIT");
      expect(await pending).toBe(false);
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
      await pending;
    }
    expect(await admin.getTask(task.id)).toMatchObject({ state: "canceled" });
  });

  it("releases the active budget slot without waiting for the worker", async () => {
    const budget = "orders";
    await queue.syncBudgets("shop", [{ name: budget, maxActive: 1 }]);
    await queue.enqueue("order", null, { budget });
    const first = (await queue.claim(worker))!;
    const next = await queue.enqueue("order", null, { budget });
    expect(await queue.claim("other")).toBeNull();
    expect(await terminate(first.id)).toBe("terminated");
    expect((await queue.claim("other"))?.id).toBe(next);
    expect(await queue.complete(first, worker, 42)).toBe(false);
  });

  it("closes a suspended attempt with the worker and fence that started the wait", async () => {
    const task = await active();
    expect(await queue.waitForSignal(task, worker, "approval")).toMatchObject({
      status: "waiting",
    });
    expect(await terminate(task.id)).toBe("terminated");
    const history = await pool.query(
      `SELECT worker_id, fence_token::text, outcome FROM workhorse.attempt_history WHERE task_id = $1`,
      [task.id],
    );
    expect(history.rows).toEqual([
      { worker_id: worker, fence_token: String(task.fenceToken), outcome: "canceled" },
    ]);
  });

  it("keeps cancellation rules for a parent that waits for a selected child", async () => {
    const parent = await active();
    const { child } = await queue.createChild(parent, worker, "reserve", "reserve", null, {
      cancelWithParent: true,
    });
    expect(await terminate(parent.id)).toBe("terminated");
    const pending = await pool.query(
      "SELECT child_task_id FROM workhorse.pending_child_cancellation",
    );
    expect(pending.rows).toEqual([{ child_task_id: child.childTaskId }]);
    await pool.query("SELECT * FROM workhorse.deliver_child_cancellations_internal_v1(8)");
    expect(await admin.getTask(child.childTaskId)).toMatchObject({ state: "canceled" });
  });

  it("settles a group and enqueues its callback only once", async () => {
    const { group } = await queue.taskGroup(
      { onFailure: { type: "report", payload: null } },
      (builder) => builder.add([{ type: "member", payload: null }]),
    );
    const task = (await queue.claim(worker))!;
    expect(await terminate(task.id)).toBe("terminated");
    expect(await terminate(task.id)).toBe("already_terminal");
    expect(await queue.getTaskGroup(group.id)).toMatchObject({
      state: "finished",
      result: "failed",
    });
    expect((await queue.claimMany(worker, 2)).map((item) => item.type)).toEqual(["report"]);
  });

  it("refuses invalid audit data and leaves fast tasks untouched", async () => {
    expect(await terminate(randomUUID())).toBe("not_found");
    const id = await queue.enqueue("order", null);
    await expect(terminate(id, adminAudit(""))).rejects.toMatchObject({ code: "22023" });
    expect(await terminate(id)).toBe("terminated");
    expect((await pool.query("SELECT FROM workhorse.attempt_history")).rowCount).toBe(0);
    await admin.setQueueTier("fast", "fast", adminAudit());
    const fast = await queue.enqueue("order", null, { queue: "fast" });
    expect(await terminate(fast)).toBe("unsupported");
    expect((await queue.claim(worker, { queue: "fast" }))?.id).toBe(fast);
  });
});
