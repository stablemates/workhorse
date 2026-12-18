import { describe, expect, it } from "vitest";
import { checkpointInputFingerprint, Queue } from "../src/index.js";
import type { ClaimedTask } from "../src/types.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { admin, adminAudit, pool, queue } = createIntegrationTestContext(import.meta.url);
const worker = "order-worker";
const route = { queue: "orders", handlerVersions: { order: "blue" } };
const dispatchSql = "SELECT * FROM workhorse.dispatch_task_compensations_v1($1)";

async function source(maxAttempts = 1) {
  const id = await queue.enqueue("order", null, {
    queue: route.queue,
    handlerVersion: "blue",
    maxAttempts,
    deadline: new Date(Date.now() + 60_000),
  });
  const task = await queue.claim(worker, route);
  expect(task?.id).toBe(id);
  return task!;
}

function cleanup(name: string) {
  return { queue: "cleanup", type: "undo", payload: { name }, handlerVersion: "green" };
}

async function register(
  task: ClaimedTask,
  name: string,
  request: object = cleanup(name),
  fingerprint = checkpointInputFingerprint({ name }),
) {
  const result = await pool.query<{ status: string; position: number | null }>(
    "SELECT * FROM workhorse.register_task_compensation_v1($1, $2, $3, $4, $5, $6)",
    [task.id, worker, task.fenceToken, name, fingerprint, request],
  );
  return result.rows[0];
}

async function dispatch(limit = 32) {
  const result = await pool.query<{ dispatched: number; deferred: number }>(dispatchSql, [limit]);
  return result.rows[0];
}

async function runCleanup(name: string) {
  const task = await queue.claim("cleaner", {
    queue: "cleanup",
    handlerVersions: { undo: "green" },
  });
  expect(task).toMatchObject({ type: "undo", payload: { name }, deadlineAt: null, attempt: 1 });
  expect(await queue.complete(task!, "cleaner", null)).toBe(true);
  return task!.id;
}

describe("task compensation", () => {
  it("saves a checkpoint and cancels a legacy task without accessing new recovery tables", async () => {
    const id = await queue.enqueue("legacy", null);
    const task = (await queue.claim(worker))!;
    const blocker = await pool.connect();
    const canceler = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "LOCK workhorse.task_compensation, workhorse.pending_task_compensation, workhorse.task_checkpoint_retry IN ACCESS EXCLUSIVE MODE NOWAIT",
      );
      await canceler.query("BEGIN");
      await canceler.query("SET LOCAL lock_timeout = '200ms'");
      const legacy = queue.forDatabase(canceler);
      await legacy.saveCheckpoint(task, worker, "done", true);
      expect(await legacy.cancel(id)).toMatchObject({ status: "cancel_requested" });
      expect(await legacy.acknowledgeCancel(task, worker)).toBe(true);
      await canceler.query("COMMIT");
    } finally {
      await canceler.query("ROLLBACK");
      canceler.release();
      await blocker.query("ROLLBACK");
      blocker.release();
    }
  });

  it("binds the input and refuses to fork a compensated result or register recursive cleanup", async () => {
    const task = await source();
    const inputFingerprint = checkpointInputFingerprint({ name: "stock" });
    expect(await register(task, "stock")).toMatchObject({ status: "registered" });
    const changed = checkpointInputFingerprint({ name: "stock", quantity: 2 });
    expect(await register(task, "stock", cleanup("stock"), changed)).toMatchObject({
      status: "conflict",
    });
    await queue.saveCheckpoint(task, worker, "stock", { reserved: true }, { inputFingerprint });
    expect(await queue.fail(task, worker, new Error("failed"))).toBe("failed");
    expect(await admin.previewCheckpointFork(task.id, "stock")).toEqual({
      status: "unsupported_history",
    });
    expect(await dispatch()).toEqual({ dispatched: 1, deferred: 0 });
    const undo = (await queue.claim(worker, {
      queue: "cleanup",
      handlerVersions: { undo: "green" },
    }))!;
    expect(await register(undo, "again")).toMatchObject({ status: "unsupported" });
    expect(await queue.cancel(undo.id)).toMatchObject({ status: "cancel_requested" });
    expect(await queue.acknowledgeCancel(undo, worker)).toBe(true);
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
  });

  it("replays unconfirmed operations after lease loss and dispatches in reverse registration order", async () => {
    const first = await source(2);
    expect(await register(first, "stock")).toEqual({ status: "registered", position: 1 });
    await queue.saveCheckpoint(
      first,
      worker,
      "stock",
      { reserved: true },
      {
        inputFingerprint: checkpointInputFingerprint({ name: "stock" }),
      },
    );
    expect(await register(first, "payment")).toEqual({ status: "registered", position: 2 });
    await pool.query("UPDATE workhorse.task_runtime SET expires_at = now() WHERE task_id = $1", [
      first.id,
    ]);
    expect(await register(first, "late")).toMatchObject({ status: "stale" });
    expect(await queue.recoverExpired(1, 0)).toBe(1);
    await queue.promote();
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
    const next = (await queue.claim(worker, route))!;
    expect(next).toMatchObject({ id: first.id, attempt: 2 });
    expect(await register(first, "late")).toMatchObject({ status: "stale" });
    expect(await register(next, "payment")).toEqual({ status: "existing", position: 2 });
    expect(await register(next, "stock")).toEqual({ status: "existing", position: 1 });
    expect(await register(next, "stock", cleanup("different"))).toEqual({
      status: "conflict",
      position: 1,
    });
    expect(await register(next, "shipping")).toEqual({ status: "registered", position: 3 });
    expect(await queue.fail(next, worker, new Error("cannot ship"))).toBe("failed");
    expect(await dispatch(1)).toEqual({ dispatched: 1, deferred: 0 });
    const shipping = await runCleanup("shipping");
    expect(await dispatch(2)).toEqual({ dispatched: 2, deferred: 0 });
    const payment = await runCleanup("payment");
    const stock = await runCleanup("stock");
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
    const receipts = await pool.query(
      `SELECT checkpoint_name, attempt, cleanup_task_id FROM workhorse.task_compensation
        WHERE task_id = $1 ORDER BY position`,
      [first.id],
    );
    expect(receipts.rows).toEqual([
      { checkpoint_name: "stock", attempt: 1, cleanup_task_id: stock },
      { checkpoint_name: "payment", attempt: 1, cleanup_task_id: payment },
      { checkpoint_name: "shipping", attempt: 2, cleanup_task_id: shipping },
    ]);
  });

  it("does not activate on a retry or success", async () => {
    const task = await source(2);
    await register(task, "stock");
    expect(await queue.fail(task, worker, new Error("retry"), 0)).toBe("ready");
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
    const next = (await queue.claim(worker, route))!;
    expect(await register(next, "stock")).toMatchObject({ status: "existing" });
    expect(await queue.complete(next, worker, null)).toBe(true);
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
    expect(await register(next, "late")).toMatchObject({ status: "stale" });
  });

  it("keeps pending cleanup independent of a redrive of the failed task", async () => {
    const original = await source();
    await register(original, "stock", cleanup(original.id));
    expect(await queue.fail(original, worker, new Error("cannot ship"))).toBe("failed");

    const redrive = await admin.redrive(original.id, adminAudit("redrive"));
    const next = (await queue.claim(worker, route))!;
    expect(next.id).toBe(redrive.targetTaskId);
    expect(next.id).not.toBe(original.id);
    expect(await register(next, "stock", cleanup(next.id))).toEqual({
      status: "registered",
      position: 1,
    });
    expect(await dispatch()).toEqual({ dispatched: 1, deferred: 0 });
    await runCleanup(original.id);

    expect(await queue.fail(next, worker, new Error("cannot ship"))).toBe("failed");
    expect(await dispatch()).toEqual({ dispatched: 1, deferred: 0 });
    await runCleanup(next.id);
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
  });

  it("protects cleanup from source cancellation and waits for the final outcome", async () => {
    const task = await source();
    await register(task, "stock");
    const cancellation = await queue.cancel(task.id);
    expect(cancellation.status).toBe("cancel_requested");
    expect(await queue.cancel(task.id)).toEqual(cancellation);
    expect(await register(task, "payment")).toMatchObject({ status: "stale" });
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
    expect(await queue.acknowledgeCancel(task, worker)).toBe(true);
    expect(await queue.acknowledgeCancel(task, worker)).toBe(false);
    expect(await dispatch()).toEqual({ dispatched: 1, deferred: 0 });
    await queue.cancel(task.id);
    await queue.tick();
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
    expect((await pool.query("SELECT FROM workhorse.task_child")).rowCount).toBe(0);
    expect(await queue.claim("unversioned", { queue: "cleanup" })).toBeNull();
    await runCleanup("stock");
  });

  it("recovers cancellation after a crash before the first checkpoint save", async () => {
    const task = await source(2);
    await register(task, "stock");
    await queue.cancel(task.id);
    await pool.query("UPDATE workhorse.task_runtime SET expires_at = now() WHERE task_id = $1", [
      task.id,
    ]);
    expect(await queue.recoverExpired(1, 0)).toBe(1);
    expect(await admin.getTask(task.id)).toMatchObject({ state: "canceled" });
    expect(await admin.getCheckpoint(task.id, "stock")).toBeNull();
    expect(await dispatch()).toEqual({ dispatched: 1, deferred: 0 });
    await runCleanup("stock");
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
  });

  it("records a separate cleanup for each exhausted owner in a recovery batch", async () => {
    const first = await source();
    const second = await source();
    await register(first, "first");
    await register(second, "second");
    await pool.query(
      "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() WHERE task_id = ANY($1::uuid[])",
      [[first.id, second.id]],
    );
    expect(await queue.recoverExpired(2, 0)).toBe(2);
    expect(await dispatch()).toEqual({ dispatched: 2, deferred: 0 });
    const cleanups = await queue.claimMany("cleaner", 3, {
      queue: "cleanup",
      handlerVersions: { undo: "green" },
    });
    expect(cleanups).toHaveLength(2);
    expect(cleanups.map((task) => task.payload)).toEqual(
      expect.arrayContaining([{ name: "first" }, { name: "second" }]),
    );
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
  });

  it("does not turn an administrative purge into a failed outcome", async () => {
    const task = await source(2);
    await register(task, "stock");
    await queue.fail(task, worker, new Error("retry"));
    expect(await admin.purgeQueue("orders", adminAudit())).toBe(1);
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
  });

  it("dispatches registered cleanup on a worker tick without a separate dispatcher", async () => {
    const task = await source();
    await register(task, "stock");
    await queue.fail(task, worker, new Error("cannot ship"));
    await queue.tick();
    await runCleanup("stock");
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
  });

  it("defers cleanup on a fast queue without reporting a tick error", async () => {
    const task = await source();
    await register(task, "stock");
    await admin.setQueueTier("cleanup", "fast", adminAudit());
    expect(await register(task, "stock")).toEqual({ status: "existing", position: 1 });
    const changed = { ...cleanup("stock"), handlerVersion: "blue" };
    expect(await register(task, "stock", changed)).toEqual({ status: "conflict", position: 1 });
    await queue.fail(task, worker, new Error("cannot ship"));
    expect(await queue.tick()).toMatchObject([{ error: null }, { error: null }]);
    const pending = await pool.query(
      `SELECT position, failures, last_error_code, queued_at IS NOT NULL AS scheduled
         FROM workhorse.pending_task_compensation WHERE task_id = $1`,
      [task.id],
    );
    expect(pending.rows).toEqual([
      { position: 1, failures: 1, last_error_code: "P1007", scheduled: true },
    ]);
    await admin.setQueueTier("cleanup", "full", adminAudit());
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
    await pool.query(
      "UPDATE workhorse.pending_task_compensation SET queued_at = now() WHERE task_id = $1",
      [task.id],
    );
    expect(await dispatch()).toEqual({ dispatched: 1, deferred: 0 });
    await runCleanup("stock");
  });

  it("rolls back the enqueue with its receipt and never skips a locked head", async () => {
    const task = await source();
    await register(task, "stock");
    await register(task, "payment");
    await queue.fail(task, worker, new Error("cannot ship"));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      expect((await client.query(dispatchSql, [1])).rows).toEqual([{ dispatched: 1, deferred: 0 }]);
      expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await dispatch()).toEqual({ dispatched: 2, deferred: 0 });
    await runCleanup("payment");
    await runCleanup("stock");
    expect(
      (await pool.query("SELECT FROM workhorse.task WHERE queue_name = 'cleanup'")).rowCount,
    ).toBe(2);
  });

  it("keeps cleanup payload keys redacted after the source is pruned", async () => {
    const orders = new Queue(pool, route.queue, {
      contracts: {
        order: { currentVersion: "1", versions: { "1": { sensitivePayloadKeys: ["token"] } } },
      },
    });
    const payload = { name: "payment", token: "private-value" };
    const id = await orders.enqueue("order", payload, { handlerVersion: "blue", maxAttempts: 1 });
    const task = (await orders.claim(worker, route))!;
    const request = { ...cleanup("payment"), payload };
    expect(await register(task, "payment", request)).toMatchObject({ status: "registered" });
    expect(await register(task, "payment", request)).toMatchObject({ status: "existing" });
    await orders.fail(task, worker, new Error("cannot ship"));
    await admin.setQueueTier("cleanup", "fast", adminAudit());
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 1 });
    await pool.query("DELETE FROM workhorse.task_event WHERE task_id = $1", [id]);
    await pool.query("DELETE FROM workhorse.attempt_history WHERE task_id = $1", [id]);
    await pool.query("SELECT workhorse.prune_terminal_tasks_v1(now(), now(), now(), 10)");
    expect(await admin.getTask(id)).toBeNull();

    await admin.setQueueTier("cleanup", "full", adminAudit());
    await pool.query(
      "UPDATE workhorse.pending_task_compensation SET queued_at = now() WHERE task_id = $1",
      [id],
    );
    expect(await dispatch()).toEqual({ dispatched: 1, deferred: 0 });
    const undo = (await queue.claim("cleaner", {
      queue: "cleanup",
      handlerVersions: { undo: "green" },
    }))!;
    expect(undo.payload).toEqual(payload);
    const dashboard = await pool.query(
      "SELECT payload FROM workhorse.dashboard_task_v1 WHERE id = $1",
      [undo.id],
    );
    expect(dashboard.rows).toEqual([{ payload: { name: "payment" } }]);
    expect((await admin.getTask(undo.id))?.payload).toEqual({ name: "payment" });
    await queue.complete(undo, "cleaner", null);
  });

  it("retries a failed enqueue after source pruning without blocking other sources", async () => {
    const first = await source();
    await register(first, "stock");
    await register(first, "payment");
    await queue.fail(first, worker, new Error("cannot ship"));
    const second = await source();
    await register(second, "shipping");
    await queue.fail(second, worker, new Error("cannot ship"));
    await pool.query(`ALTER TABLE workhorse.task ADD CONSTRAINT refuse_payment
      CHECK (payload->>'name' IS DISTINCT FROM 'payment')`);
    try {
      expect(await dispatch()).toEqual({ dispatched: 1, deferred: 1 });
      await runCleanup("shipping");
      const pending = await pool.query(
        `SELECT position, last_error_code FROM workhorse.pending_task_compensation
          WHERE task_id = $1 ORDER BY position`,
        [first.id],
      );
      expect(pending.rows).toEqual([
        { position: 1, last_error_code: null },
        { position: 2, last_error_code: "23514" },
      ]);
      await pool.query("DELETE FROM workhorse.task_event WHERE task_id = $1", [first.id]);
      await pool.query("DELETE FROM workhorse.attempt_history WHERE task_id = $1", [first.id]);
      await pool.query("SELECT workhorse.prune_terminal_tasks_v1(now(), now(), now(), 10)");
      expect(await admin.getTask(first.id)).toBeNull();
    } finally {
      await pool.query("ALTER TABLE workhorse.task DROP CONSTRAINT refuse_payment");
    }
    await pool.query(
      "UPDATE workhorse.pending_task_compensation SET queued_at = now() WHERE task_id = $1 AND position = 2",
      [first.id],
    );
    expect(await dispatch()).toEqual({ dispatched: 2, deferred: 0 });
    await runCleanup("payment");
    await runCleanup("stock");
    expect(await dispatch()).toEqual({ dispatched: 0, deferred: 0 });
  });

  it("requires a pinned full-tier owner and refuses late or unsafe declarations", async () => {
    await queue.enqueue("order", null, { queue: "orders" });
    const legacy = (await queue.claim(worker, route))!;
    expect(await register(legacy, "stock")).toMatchObject({ status: "unsupported" });
    await queue.complete(legacy, worker, null);
    await admin.setQueueTier("fast", "fast", adminAudit());
    await queue.enqueue("order", null, { queue: "fast", handlerVersion: "blue" });
    const fast = (await queue.claim(worker, { ...route, queue: "fast" }))!;
    expect(await register(fast, "stock")).toMatchObject({ status: "stale" });
    const task = await source();
    await queue.saveCheckpoint(task, worker, "stock", null);
    expect(await register(task, "stock")).toEqual({ status: "conflict", position: null });
    const fastCleanup = { ...cleanup("fee"), queue: "fast" };
    await expect(register(task, "fee", fastCleanup)).rejects.toMatchObject({ code: "P1007" });
    await expect(
      register(task, "fee", { ...cleanup("fee"), cancelWithParent: true }),
    ).rejects.toThrow("invalid compensation request");
    await expect(dispatch(33)).rejects.toThrow("between 1 and 32");
    expect((await pool.query("SELECT FROM workhorse.task_compensation")).rowCount).toBe(0);
  });
});
