import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import type { ClaimedTask, Json } from "../src/index.js";
import { createIntegrationTestContext } from "./support/integration.js";
import { readReceipt, waitForReceipt } from "./support/update-receipt.js";

const { pool, queue, admin, adminAudit, databaseUrl, waitForDatabaseCondition } =
  createIntegrationTestContext(import.meta.url);
const worker = "order-worker";
const actor = "order-service";
const version = "orders-v1";
const route = { handlerVersions: { order: version } };
const initial = { quantity: 1 };
const input = { quantity: 2 };
const appliedResult = { changed: true };
const pendingReceipt = { status: "pending", result: null, reason: null };
const appliedReceipt = { status: "applied", result: appliedResult, reason: null };

async function claim(maxAttempts = 1) {
  const id = await queue.enqueue(
    "order",
    { private: "payload" },
    { handlerVersion: version, maxAttempts },
  );
  const task = await queue.claim(worker, route);
  expect(task?.id).toBe(id);
  return task!;
}

async function publish(task: ClaimedTask, state: Json = initial, owner = worker) {
  const { rows } = await pool.query(
    "SELECT workhorse.publish_task_state_v1($1,$2,$3,$4) AS status",
    [task.id, owner, task.fenceToken, JSON.stringify(state)],
  );
  return rows[0].status;
}

async function queryState(id: string, database: Pool | PoolClient = pool) {
  const { rows } = await database.query(
    "SELECT $1::uuid AS task_id, * FROM workhorse.get_task_state_v1($1)",
    [id],
  );
  return rows[0] ?? null;
}

async function request(
  id: string,
  requestId: string,
  options: { input?: Json; actor?: string; version?: string; database?: PoolClient } = {},
) {
  const { rows } = await (options.database ?? pool).query(
    "SELECT workhorse.request_task_update_v1($1,$2,$3,$4,$5) AS status",
    [
      id,
      options.version ?? version,
      requestId,
      options.actor ?? actor,
      JSON.stringify(options.input === undefined ? input : options.input),
    ],
  );
  return rows[0].status;
}

async function receive(task: ClaimedTask, receiveId = "first", owner = worker) {
  const { rows } = await pool.query("SELECT * FROM workhorse.receive_task_update_v1($1,$2,$3,$4)", [
    task.id,
    owner,
    task.fenceToken,
    receiveId,
  ]);
  return rows[0];
}

async function acknowledge(
  task: ClaimedTask,
  requestId: string,
  options: {
    receiveId?: string;
    revision?: number;
    reject?: boolean;
    state?: Json;
    result?: Json;
    database?: PoolClient;
    owner?: string;
  } = {},
) {
  const { rows } = await (options.database ?? pool).query(
    "SELECT workhorse.acknowledge_task_update_v1($1,$2,$3,$4,$5,$6,$7,$8,$9) AS status",
    [
      task.id,
      options.owner ?? worker,
      task.fenceToken,
      options.receiveId ?? "first",
      requestId,
      options.revision ?? 0,
      options.reject ? "rejected" : "applied",
      options.reject ? null : JSON.stringify(options.state === undefined ? input : options.state),
      JSON.stringify(options.result === undefined ? appliedResult : options.result),
    ],
  );
  return rows[0].status;
}

async function pending(maxAttempts = 1) {
  const task = await claim(maxAttempts);
  const requestId = randomUUID();
  expect(await publish(task)).toBe("published");
  expect(await request(task.id, requestId)).toBe("pending");
  expect(await receive(task)).toEqual({
    status: "delivered",
    request_id: requestId,
    requested_by: actor,
    input,
  });
  return { task, requestId };
}

async function expire(id: string) {
  await pool.query(
    "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 second' WHERE task_id = $1",
    [id],
  );
  expect(await queue.recoverExpired(1, 0)).toBe(1);
}

async function requestCancellation(task: ClaimedTask, requestId: string) {
  expect((await queue.cancel(task.id)).status).toBe("cancel_requested");
  expect(await request(task.id, requestId)).toBe("closed");
}

const settle = {
  async finished(task: ClaimedTask) {
    expect(await queue.complete(task, worker, null)).toBe(true);
  },
  async failed(task: ClaimedTask) {
    expect(await queue.fail(task, worker, new Error("failed"))).toBe("failed");
  },
  async canceled(task: ClaimedTask, requestId: string) {
    await requestCancellation(task, requestId);
    expect(await queue.acknowledgeCancel(task, worker)).toBe(true);
    expect((await admin.getTask(task.id))?.state).toBe("canceled");
  },
  async forced(task: ClaimedTask, requestId: string) {
    await requestCancellation(task, requestId);
    await expire(task.id);
    expect((await admin.getTask(task.id))?.state).toBe("canceled");
  },
};

describe("published task state and updates", () => {
  it("reads only the owner's explicit JSON publication in a read-only transaction", async () => {
    const task = await claim();
    await queue.updateProgress(task, worker, { private: "progress" });
    await queue.saveCheckpoint(task, worker, "internal", { private: "checkpoint" });
    expect(await queryState(task.id)).toBeNull();
    expect(await request(task.id, randomUUID())).toBe("unavailable");
    expect(await publish(task, initial, "other")).toBe("stale");
    expect(await publish(task)).toBe("published");
    expect(await publish(task, input)).toBe("conflict");
    const reader = await pool.connect();
    try {
      await reader.query("BEGIN READ ONLY");
      expect(await queryState(task.id, reader)).toEqual({
        task_id: task.id,
        state: initial,
        revision: 0,
      });
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }
  });

  it("refuses fast and unversioned tasks and checks the exact version before replay", async () => {
    await admin.setQueueTier("fast", "fast", adminAudit());
    const fast = await queue.enqueue("order", {}, { queue: "fast", handlerVersion: version });
    expect(await publish((await queue.claim(worker, { ...route, queue: "fast" }))!)).toBe("stale");
    expect(await request(fast, randomUUID())).toBe("unavailable");
    const legacy = await queue.enqueue("order", {});
    expect(await publish((await queue.claim(worker, route))!)).toBe("stale");
    expect(await request(legacy, randomUUID())).toBe("stale");
    const { task, requestId } = await pending();
    const wrong = { version: version.toUpperCase() };
    expect(await request(task.id, requestId, wrong)).toBe("stale");
    expect(await request(task.id, randomUUID(), wrong)).toBe("stale");
  });

  it("binds FIFO receives to the stored request and actor, not to fields in the input", async () => {
    const task = await claim();
    const first = randomUUID();
    const second = randomUUID();
    const forged = { request_id: second, requested_by: "impostor", quantity: 10 };
    await publish(task);
    const send = () => request(task.id, first, { input: forged });
    expect(await Promise.all([send(), send()])).toEqual(["pending", "pending"]);
    expect(await request(task.id, first, { input: forged, actor: "other" })).toBe("conflict");
    expect(await request(task.id, first)).toBe("conflict");
    expect(await request(task.id, second)).toBe("pending");
    expect(await acknowledge(task, first)).toBe("not_delivered");
    expect(await receive(task, "first", "other")).toMatchObject({ status: "stale" });
    expect(await receive(task)).toEqual({
      status: "delivered",
      request_id: first,
      requested_by: actor,
      input: forged,
    });
    expect(await receive(task, "second")).toMatchObject({ status: "out_of_order" });
    expect(await acknowledge(task, second)).toBe("not_delivered");
    expect(await acknowledge(task, first, { receiveId: "second" })).toBe("not_delivered");
    const apply = () => acknowledge(task, first, { state: { quantity: 10 } });
    expect(await Promise.all([apply(), apply()])).toEqual(["applied", "applied"]);
    expect(await acknowledge(task, first)).toBe("conflict");
    expect(await send()).toBe("applied");
    expect(await receive(task, "second")).toMatchObject({
      status: "delivered",
      request_id: second,
      input,
    });
    expect(await acknowledge(task, second, { receiveId: "second" })).toBe("conflict");
    expect(await acknowledge(task, second, { receiveId: "second", revision: 1 })).toBe("applied");
    expect(await apply()).toBe("applied");
    expect(await queryState(task.id)).toMatchObject({ state: input, revision: 2 });
    const signals = await pool.query(
      "SELECT receive_id FROM workhorse.task_signal_inbox WHERE task_id=$1 ORDER BY position",
      [task.id],
    );
    expect(signals.rows).toEqual([{ receive_id: "first" }, { receive_id: "second" }]);
  });

  it("does not adopt an ordinary signal even if the sender knows the request ID", async () => {
    const task = await claim();
    await publish(task);
    const requestId = randomUUID();
    expect(
      await queue.sendInboxSignal(
        task.id,
        "workhorse.update",
        input,
        { requestedBy: actor, idempotencyKey: requestId },
        version,
      ),
    ).toBe("accepted");
    expect(await readReceipt(pool, task.id, requestId)).toBeNull();
    expect(await request(task.id, requestId)).toBe("pending");
    expect(await receive(task)).toMatchObject({ status: "delivered", request_id: requestId });
    expect(await queue.receiveSignal(task, worker, "workhorse.update", "plain")).toMatchObject({
      payload: input,
    });
  });

  it("keeps an update separate when a raw receive uses the same mailbox", async () => {
    const task = await claim();
    const requestId = randomUUID();
    await publish(task);
    expect(await request(task.id, requestId)).toBe("pending");
    await queue.sendInboxSignal(
      task.id,
      "workhorse.update",
      "plain",
      { requestedBy: actor, idempotencyKey: "plain" },
      version,
    );
    expect(await queue.receiveSignal(task, worker, "workhorse.update", "plain")).toMatchObject({
      payload: "plain",
    });
    expect(await acknowledge(task, requestId)).toBe("not_delivered");
    expect(await receive(task)).toMatchObject({ status: "delivered", request_id: requestId });
    expect(await acknowledge(task, requestId, { owner: "other" })).toBe("stale");
    expect(await acknowledge(task, requestId)).toBe("applied");
  });

  it("keeps state and receipts on one task until its removal", async () => {
    const { task, requestId } = await pending();
    expect(await acknowledge(task, requestId)).toBe("applied");
    expect(await queue.complete(task, worker, null)).toBe(true);
    const other = await claim();
    await publish(other);
    expect(await readReceipt(pool, other.id, requestId)).toBeNull();
    expect(await request(other.id, requestId, { input: null })).toBe("pending");
    await pool.query("DELETE FROM workhorse.task WHERE id = $1", [task.id]);
    expect(await readReceipt(pool, task.id, requestId)).toBeNull();
    expect(await readReceipt(pool, other.id, requestId)).toEqual(pendingReceipt);
  });

  it("rolls back a receipt, signal and wake together, then replays the real reservation", async () => {
    const task = await claim();
    await publish(task);
    expect(await receive(task)).toMatchObject({ status: "waiting" });
    const requestId = randomUUID();
    expect(
      await queue.sendInboxSignal(
        task.id,
        "workhorse.update",
        input,
        { requestedBy: actor, idempotencyKey: requestId },
        version,
      ),
    ).toBe("accepted");
    expect(await queue.claim(worker, route)).toBeNull();
    expect(await request(task.id, requestId, { version: "other" })).toBe("stale");
    const database = await pool.connect();
    try {
      await database.query("BEGIN");
      expect(await request(task.id, requestId, { database })).toBe("pending");
      expect(await readReceipt(database, task.id, requestId)).toEqual(pendingReceipt);
      expect(await readReceipt(pool, task.id, requestId)).toBeNull();
    } finally {
      await database.query("ROLLBACK");
      database.release();
    }
    expect(await queue.claim(worker, route)).toBeNull();
    expect(await request(task.id, requestId)).toBe("pending");
    const resumed = (await queue.claim(worker, route))!;
    expect(resumed.id).toBe(task.id);
    expect(await publish(resumed)).toBe("published");
    expect(await acknowledge(resumed, requestId)).toBe("not_delivered");
    expect(await receive(resumed)).toMatchObject({ status: "delivered", request_id: requestId });
    expect(await acknowledge(resumed, requestId)).toBe("applied");
  });

  it("recovers crashes before and after the decision without resetting published state", async () => {
    const { task, requestId } = await pending(3);
    await expire(task.id);
    const retry = (await queue.claim(worker, route))!;
    expect(await publish(task)).toBe("stale");
    expect(await acknowledge(task, requestId)).toBe("stale");
    expect(await queryState(task.id)).toBeNull();
    expect(await receive(retry)).toMatchObject({ status: "unavailable" });
    expect(await publish(retry)).toBe("published");
    expect(await acknowledge(retry, requestId)).toBe("not_delivered");
    expect(await receive(retry)).toMatchObject({ status: "delivered", request_id: requestId });
    expect(await acknowledge(retry, requestId)).toBe("applied");
    await expire(task.id);
    const replay = (await queue.claim("replacement", route))!;
    expect(await publish(replay, initial, "replacement")).toBe("published");
    expect(await receive(replay, "first", "replacement")).toMatchObject({
      status: "applied",
      request_id: requestId,
    });
    expect(await queryState(task.id)).toMatchObject({ revision: 1, state: input });
    expect(await readReceipt(pool, task.id, requestId)).toEqual(appliedReceipt);
  });

  it("rolls back the publication and decision together and can reject on replay", async () => {
    const { task, requestId } = await pending();
    const database = await pool.connect();
    try {
      await database.query("BEGIN");
      expect(await acknowledge(task, requestId, { database })).toBe("applied");
      expect(await queryState(task.id, database)).toMatchObject({ state: input, revision: 1 });
      expect(await readReceipt(database, task.id, requestId)).toEqual(appliedReceipt);
      expect(await queryState(task.id)).toMatchObject({ state: initial, revision: 0 });
      expect(await readReceipt(pool, task.id, requestId)).toEqual(pendingReceipt);
    } finally {
      await database.query("ROLLBACK");
      database.release();
    }
    expect(await receive(task)).toMatchObject({ status: "delivered", request_id: requestId });
    const refusal = { reject: true, result: "not allowed" };
    expect(await acknowledge(task, requestId, refusal)).toBe("rejected");
    expect(await acknowledge(task, requestId)).toBe("conflict");
    expect(await waitForReceipt(pool, task.id, requestId, 1000)).toEqual({
      status: "rejected",
      result: refusal.result,
      reason: null,
    });
    expect(await queryState(task.id)).toMatchObject({ revision: 0, state: initial });
  });

  it("bounds state, input, results and retained receipts without excluding replay", async () => {
    const task = await claim();
    const oversized = "a".repeat(65535);
    expect(await publish(task, oversized)).toBe("invalid");
    expect(await publish(task)).toBe("published");
    const requestId = randomUUID();
    expect(await request(task.id, requestId, { input: oversized })).toBe("invalid");
    expect(await request(task.id, requestId, { actor: " " })).toBe("invalid");
    expect(await request(task.id, requestId, { actor: "a".repeat(201) })).toBe("invalid");
    expect(await request(task.id, requestId)).toBe("pending");
    await receive(task);
    expect(await acknowledge(task, requestId, { state: oversized })).toBe("invalid");
    expect(await acknowledge(task, requestId, { result: oversized })).toBe("invalid");
    expect(await readReceipt(pool, task.id, requestId)).toEqual(pendingReceipt);
    await pool.query(
      `WITH assigned AS (
         INSERT INTO workhorse.task_signal_inbox(task_id, mailbox, idempotency_key_hash, payload,
           requested_by, sent_at, receive_id, consumed_at, is_task_update)
         SELECT $1, 'workhorse.update', workhorse.idempotency_key_hash_v1('fixture', slot::text),
           'null', 'fixture', now(), slot::text, now(), true FROM generate_series(1, 63) slot
         RETURNING position
       ) INSERT INTO workhorse.task_update_receipt(task_id, request_id, position, decision, delivered_fence, base_revision, result)
         SELECT $1, gen_random_uuid(), position, 'rejected', $2, 0, 'null' FROM assigned`,
      [task.id, task.fenceToken],
    );
    expect(await request(task.id, randomUUID())).toBe("full");
    expect(await request(task.id, requestId)).toBe("pending");
    expect(await acknowledge(task, requestId)).toBe("applied");
    expect(await receive(task, "another")).toMatchObject({ status: "full" });
    expect(await receive(task)).toMatchObject({ status: "applied" });
  });

  it.each(["expires_at", "deadline_at", "attempt_timeout_at"])(
    "checks %s after acquiring a blocked runtime lock",
    async (boundary) => {
      const { task, requestId } = await pending();
      const blocker = await pool.connect();
      const database = await pool.connect();
      let delivery: Promise<string> | undefined;
      try {
        const pid = (await database.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        await blocker.query("BEGIN");
        await blocker.query("SELECT FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [
          task.id,
        ]);
        delivery = acknowledge(task, requestId, { database });
        await waitForDatabaseCondition(async () => {
          const { rows } = await pool.query(
            "SELECT cardinality(pg_blocking_pids($1)) AS blockers",
            [pid],
          );
          return rows[0].blockers > 0;
        });
        await blocker.query(
          `UPDATE workhorse.task_runtime SET ${boundary} = clock_timestamp() - interval '1 second' WHERE task_id = $1`,
          [task.id],
        );
        await blocker.query("COMMIT");
        expect(await delivery).toBe("stale");
        expect(await queryState(task.id)).toBeNull();
        expect(await request(task.id, randomUUID())).toBe("unavailable");
        expect(await readReceipt(pool, task.id, requestId)).toEqual(pendingReceipt);
      } finally {
        await blocker.query("ROLLBACK");
        await delivery?.catch(() => undefined);
        blocker.release();
        database.release();
      }
    },
  );

  it("returns stale and rolls back both writes if the deadline passes during acknowledgment", async () => {
    const { task, requestId } = await pending();
    const blocker = await pool.connect();
    let acknowledgment: Promise<string> | undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT FROM workhorse.task_state_publication WHERE task_id = $1 FOR UPDATE",
        [task.id],
      );
      await pool.query(
        "UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp() + interval '500 milliseconds' WHERE task_id = $1",
        [task.id],
      );
      acknowledgment = acknowledge(task, requestId);
      acknowledgment.catch(() => undefined);
      await waitForDatabaseCondition(async () => {
        const blocked = await blocker.query(
          "SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
        );
        return blocked.rows.length > 0;
      });
      await waitForDatabaseCondition(async () => (await queryState(task.id)) === null);
      await blocker.query("COMMIT");
      expect(await acknowledgment).toBe("stale");
      expect(await readReceipt(pool, task.id, requestId)).toEqual(pendingReceipt);
      const state = await pool.query(
        "SELECT state, revision FROM workhorse.task_state_publication WHERE task_id = $1",
        [task.id],
      );
      expect(state.rows).toEqual([{ state: initial, revision: 0 }]);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await acknowledgment?.catch(() => undefined);
    }
  });

  it("does not report a closed request while an acknowledgment can still commit", async () => {
    const { task, requestId } = await pending();
    const database = await pool.connect();
    try {
      await pool.query(
        `UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp() + interval '500 milliseconds'
          WHERE task_id = $1`,
        [task.id],
      );
      await database.query("BEGIN");
      expect(await acknowledge(task, requestId, { database })).toBe("applied");
      await waitForDatabaseCondition(async () => (await queryState(task.id)) === null);
      expect(await readReceipt(pool, task.id, requestId)).toEqual(pendingReceipt);
      await database.query("COMMIT");
      expect(await readReceipt(pool, task.id, requestId)).toEqual(appliedReceipt);
    } finally {
      await database.query("ROLLBACK");
      database.release();
    }
  });

  it("refuses an admission snapshot that can miss a committed duplicate", async () => {
    const task = await claim();
    const requestId = randomUUID();
    await publish(task);
    const requester = await pool.connect();
    try {
      await requester.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      expect(await readReceipt(requester, task.id, requestId)).toBeNull();
      expect(await request(task.id, requestId)).toBe("pending");
      await expect(request(task.id, requestId, { database: requester })).rejects.toMatchObject({
        code: "0A000",
      });
    } finally {
      await requester.query("ROLLBACK");
      requester.release();
    }
  });

  it("times out without canceling and returns the late result to a new reader", async () => {
    const { task, requestId } = await pending();
    for (const timeout of [-1, 0.5, Infinity, NaN, 2 ** 31]) {
      await expect(waitForReceipt(pool, task.id, requestId, timeout)).rejects.toThrow(RangeError);
    }
    expect(await waitForReceipt(pool, task.id, requestId, 0)).toBe("timeout");
    const started = performance.now();
    expect(await waitForReceipt(pool, task.id, requestId, 60)).toBe("timeout");
    expect(performance.now() - started).toBeGreaterThanOrEqual(60);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(await request(task.id, requestId)).toBe("pending");
    await acknowledge(task, requestId);
    expect(await waitForReceipt(pool, task.id, requestId, 1000)).toEqual(appliedReceipt);
    expect(await waitForReceipt(pool, task.id, randomUUID(), 1000)).toBeNull();
  });

  it("returns a decided receipt if the deadline passes as the reader releases the connection", async () => {
    const { task, requestId } = await pending();
    expect(await acknowledge(task, requestId)).toBe("applied");
    const readers = new Pool({ connectionString: databaseUrl, max: 1 });
    const clock = vi.spyOn(performance, "now");
    try {
      readers.once("release", () => clock.mockReturnValue(performance.now() + 2000));
      expect(await waitForReceipt(readers, task.id, requestId, 1000)).toEqual(appliedReceipt);
    } finally {
      clock.mockRestore();
      await readers.end();
    }
  });

  it("bounds pool acquisition and returns the late connection without reading", async () => {
    const { task, requestId } = await pending();
    const readers = new Pool({
      connectionString: databaseUrl,
      max: 1,
      connectionTimeoutMillis: 2000,
    });
    try {
      const occupied = await readers.connect();
      try {
        const started = performance.now();
        expect(await waitForReceipt(readers, task.id, requestId, 50)).toBe("timeout");
        expect(performance.now() - started).toBeLessThan(1000);
      } finally {
        occupied.release();
      }
      await waitForDatabaseCondition(
        async () => readers.idleCount === 1 && readers.waitingCount === 0,
      );
    } finally {
      await readers.end();
    }
  });

  it("bounds a result read blocked in PostgreSQL and discards the connection", async () => {
    const { task, requestId } = await pending();
    const readers = new Pool({ connectionString: databaseUrl, max: 1, statement_timeout: 2000 });
    const blocker = await pool.connect();
    try {
      const pid = (await readers.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE workhorse.task_update_receipt IN ACCESS EXCLUSIVE MODE");
      const started = performance.now();
      const result = waitForReceipt(readers, task.id, requestId, 250);
      await waitForDatabaseCondition(async () => {
        const { rows } = await pool.query("SELECT cardinality(pg_blocking_pids($1)) AS blockers", [
          pid,
        ]);
        return rows[0].blockers > 0;
      });
      expect(await result).toBe("timeout");
      expect(performance.now() - started).toBeLessThan(1000);
      expect(readers.totalCount).toBe(0);
      await waitForDatabaseCondition(async () => {
        const { rowCount } = await pool.query("SELECT FROM pg_stat_activity WHERE pid = $1", [pid]);
        return rowCount === 0;
      });
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await readers.end();
    }
  });

  it("releases the only reader connection between polls without an open transaction", async () => {
    const { task, requestId } = await pending();
    const readers = new Pool({
      connectionString: databaseUrl,
      max: 1,
      connectionTimeoutMillis: 1000,
    });
    const result = waitForReceipt(readers, task.id, requestId, 3000);
    try {
      await waitForDatabaseCondition(async () => readers.idleCount === 1);
      const reader = await readers.connect();
      try {
        const session = await reader.query("SELECT pg_backend_pid() AS pid");
        const activity = await pool.query(
          "SELECT xact_start FROM pg_stat_activity WHERE pid = $1",
          [session.rows[0].pid],
        );
        expect(activity.rows).toEqual([{ xact_start: null }]);
      } finally {
        reader.release();
      }
      await acknowledge(task, requestId);
      expect(await result).toEqual(appliedReceipt);
    } finally {
      await result;
      await readers.end();
    }
  });

  it.each(Object.entries(settle))("closes only pending receipts when %s", async (end, finish) => {
    const { task, requestId } = await pending();
    expect(await acknowledge(task, requestId)).toBe("applied");
    const second = randomUUID();
    expect(await request(task.id, second)).toBe("pending");
    expect(await receive(task, "second")).toMatchObject({ request_id: second });
    await finish(task, second);
    expect(await acknowledge(task, second, { revision: 1, receiveId: "second" })).toBe("stale");
    expect(await queryState(task.id)).toBeNull();
    expect(await request(task.id, requestId)).toBe("applied");
    expect(await request(task.id, randomUUID())).toBe("unavailable");
    expect(await readReceipt(pool, task.id, requestId)).toEqual(appliedReceipt);
    expect(await waitForReceipt(pool, task.id, second, 1000)).toEqual({
      status: "closed",
      reason: end === "forced" ? "canceled" : end,
      result: null,
    });
  });
});
