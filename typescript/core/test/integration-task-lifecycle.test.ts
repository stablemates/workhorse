import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkpointInputFingerprint, type ClaimedTask, type Queryable } from "../src/index.js";
import { createIntegrationTestContext } from "./support/integration.js";
import { readReceipt } from "./support/update-receipt.js";

const { queue, pool, admin, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);
const worker = "order-worker";
const route = { handlerVersions: { order: "v1" } };
const reservation = { key: "reserve:order-87", quantity: 2 };
const fingerprint = checkpointInputFingerprint(reservation);
const reversal = { originalKey: reservation.key, key: "release:order-87" };

async function order() {
  await queue.enqueue("order", null, { handlerVersion: "v1", maxAttempts: 1 });
  return (await queue.claim(worker, route))!;
}

async function register(task: ClaimedTask, database: Queryable = pool) {
  const reply = await database.query(
    "SELECT status FROM workhorse.register_task_compensation_v1($1,$2,$3,'reserve',$4,$5)",
    [
      task.id,
      worker,
      task.fenceToken,
      fingerprint,
      { queue: "cleanup", type: "release", payload: reversal },
    ],
  );
  return reply.rows[0]?.status;
}

async function retry(task: ClaimedTask, action: string, input = fingerprint) {
  const reply = await pool.query(
    "SELECT status FROM workhorse.checkpoint_retry_v1($1,$2,$3,'reserve',$4,2,60000,$5)",
    [task.id, worker, task.fenceToken, input, action],
  );
  return reply.rows[0].status;
}

async function terminate(task: ClaimedTask, database: Queryable = pool) {
  const reply = await database.query(
    "SELECT workhorse.terminate_task_v1($1,'operator','stop order','stop-87') AS status",
    [task.id],
  );
  return reply.rows[0]?.status;
}

async function pendingUpdate(task: ClaimedTask) {
  const request = randomUUID();
  const owner = [task.id, worker, task.fenceToken];
  const publication = await pool.query(
    "SELECT workhorse.publish_task_state_v1($1,$2,$3,'1') AS status",
    owner,
  );
  expect(publication.rows).toEqual([{ status: "published" }]);
  const admission = await pool.query(
    "SELECT workhorse.request_task_update_v1($1,'v1',$2,'buyer','2') AS status",
    [task.id, request],
  );
  expect(admission.rows).toEqual([{ status: "pending" }]);
  const delivery = await pool.query(
    "SELECT status, request_id FROM workhorse.receive_task_update_v1($1,$2,$3,'change')",
    owner,
  );
  expect(delivery.rows).toEqual([{ status: "delivered", request_id: request }]);
  return request;
}

async function acknowledge(task: ClaimedTask, request: string, database: Queryable = pool) {
  const reply = await database.query(
    "SELECT workhorse.acknowledge_task_update_v1($1,$2,$3,'change',$4,0,'applied','2','true') AS status",
    [task.id, worker, task.fenceToken, request],
  );
  return reply.rows[0]?.status;
}

async function expectOneReversal() {
  const dispatch = "SELECT * FROM workhorse.dispatch_task_compensations_v1(8)";
  expect((await pool.query(dispatch)).rows).toEqual([{ dispatched: 1, deferred: 0 }]);
  expect((await pool.query(dispatch)).rows).toEqual([{ dispatched: 0, deferred: 0 }]);
  const cleanup = await queue.claimMany("cleaner", 2, { queue: "cleanup" });
  expect(cleanup).toMatchObject([{ type: "release", payload: reversal, deadlineAt: null }]);
  expect(await queue.complete(cleanup[0]!, "cleaner", null)).toBe(true);
}

async function race(first: (owner: Queryable) => Promise<unknown>, second: () => Promise<unknown>) {
  const owner = await pool.connect();
  let waiting: Promise<unknown> | undefined;
  try {
    await owner.query("BEGIN");
    const winner = await first(owner);
    waiting = second();
    waiting.catch(() => undefined);
    await waitForDatabaseCondition(async () => {
      const blocked = await owner.query(
        "SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
      );
      return blocked.rows.length > 0;
    });
    await owner.query("COMMIT");
    return [winner, await waiting];
  } finally {
    await owner.query("ROLLBACK");
    owner.release();
    await waiting?.catch(() => undefined);
  }
}

describe("task lifecycle across updates, retries and compensation", () => {
  it.each([true, false])(
    "serializes an update with termination (ack first: %s)",
    async (ackFirst) => {
      const task = await order();
      expect(await register(task)).toBe("registered");
      const request = await pendingUpdate(task);
      const ack = (database?: Queryable) => acknowledge(task, request, database);
      const stop = (database?: Queryable) => terminate(task, database);
      const replies = ackFirst ? await race(ack, stop) : await race(stop, ack);
      expect(replies).toEqual(ackFirst ? ["applied", "terminated"] : ["terminated", "stale"]);
      expect(await readReceipt(pool, task.id, request)).toEqual(
        ackFirst
          ? { status: "applied", result: true, reason: null }
          : { status: "closed", result: null, reason: "canceled" },
      );
      const state = await pool.query(
        "SELECT state, revision FROM workhorse.task_state_publication WHERE task_id = $1",
        [task.id],
      );
      expect(state.rows).toEqual([
        ackFirst ? { state: 2, revision: 1 } : { state: 1, revision: 0 },
      ]);
      expect(await terminate(task)).toBe("replayed");
      await expectOneReversal();
    },
  );

  it("blocks continuation until a delivered update has a receipt and preserves it on replay", async () => {
    const task = await order();
    const request = await pendingUpdate(task);
    await expect(queue.continueAsNew(task, worker, null)).rejects.toThrow(/unsupported/);
    expect(await acknowledge(task, request)).toBe("applied");
    const successor = await queue.continueAsNew(task, worker, null);
    expect(await queue.continueAsNew(task, worker, null)).toBe(successor);
    expect(await readReceipt(pool, task.id, request)).toMatchObject({ status: "applied" });
    expect(await readReceipt(pool, successor, request)).toBeNull();
  });

  it("rechecks registration after a concurrent continuation waits for the owner", async () => {
    const task = await order();
    const replies = await race(
      (database) => register(task, database),
      async () => {
        const result = await pool.query(
          "SELECT status FROM workhorse.continue_as_new_v1($1,$2,$3,'null')",
          [task.id, worker, task.fenceToken],
        );
        return result.rows[0].status;
      },
    );
    expect(replies).toEqual(["registered", "unsupported"]);
    expect(await queue.complete(task, worker, null)).toBe(true);
    expect((await pool.query("SELECT FROM workhorse.pending_task_compensation")).rows).toEqual([]);
  });

  it("keeps a retry obligation until its matching checkpoint is saved", async () => {
    const task = await order();
    expect(await retry(task, "start")).toBe("execute");
    expect(await register(task)).toBe("conflict");
    await expect(queue.continueAsNew(task, worker, null)).rejects.toThrow(/unsupported/);
    await expect(queue.saveCheckpoint(task, worker, "reserve", true)).rejects.toThrow(
      /registered operation/,
    );
    await queue.saveCheckpoint(task, worker, "reserve", true, { inputFingerprint: fingerprint });
    expect(await queue.continueAsNew(task, worker, null)).not.toBe(task.id);
  });

  it("retains the reversal key when the worker lost the provider receipt before a retry wait", async () => {
    const task = await order();
    expect(await register(task)).toBe("registered");
    expect(await retry(task, "start", checkpointInputFingerprint(null))).toBe("input_conflict");
    expect(await retry(task, "start")).toBe("execute");
    expect(await retry(task, "fail")).toBe("scheduled");
    expect(await terminate(task)).toBe("terminated");
    expect(await admin.getCheckpoint(task.id, "reserve")).toBeNull();
    const history = await pool.query(
      "SELECT worker_id, fence_token::text, outcome FROM workhorse.attempt_history WHERE task_id = $1",
      [task.id],
    );
    expect(history.rows).toEqual([
      { worker_id: worker, fence_token: String(task.fenceToken), outcome: "canceled" },
    ]);
    await expectOneReversal();
  });

  it("delivers parent cancellation to a waiting child without canceling its cleanup", async () => {
    const parent = await order();
    await queue.createChildIn(parent, worker, "fulfill", "stock", "order", reservation, {
      queue: "stock",
      handlerVersion: "v1",
      cancelWithParent: true,
    });
    const child = (await queue.claim(worker, { ...route, queue: "stock" }))!;
    expect(await register(child)).toBe("registered");
    expect(await retry(child, "start")).toBe("execute");
    expect(await retry(child, "fail")).toBe("scheduled");
    expect(await terminate(parent)).toBe("terminated");
    await pool.query("SELECT workhorse.deliver_child_cancellations_internal_v1(8)");
    expect(await admin.getTask(child.id)).toMatchObject({ state: "canceled" });
    await expectOneReversal();
  });

  it("closes an overdue retry with its original fence and no deadline on cleanup", async () => {
    const task = await order();
    expect(await register(task)).toBe("registered");
    expect(await retry(task, "start")).toBe("execute");
    expect(await retry(task, "fail")).toBe("scheduled");
    await pool.query(
      "UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp() WHERE task_id = $1",
      [task.id],
    );
    expect(await queue.recoverExpired()).toBe(1);
    expect(await admin.getTask(task.id)).toMatchObject({
      state: "failed",
      error: { name: "DeadlineExceeded" },
    });
    const history = await pool.query(
      "SELECT worker_id, fence_token::text FROM workhorse.attempt_history WHERE task_id = $1",
      [task.id],
    );
    expect(history.rows).toEqual([{ worker_id: worker, fence_token: String(task.fenceToken) }]);
    await expectOneReversal();
  });

  it("sees a late reservation after verification fails and releases it when the parent fails", async () => {
    const parent = await order();
    expect(await register(parent)).toBe("registered");
    const children = [
      {
        name: "verify",
        type: "verify",
        payload: null,
        options: { queue: "checks", maxAttempts: 1 },
      },
      {
        name: "reserve",
        type: "reserve",
        payload: reservation,
        options: { queue: "stock", handlerVersion: "v2" },
      },
    ];
    expect(await queue.createChildrenIn(parent, worker, "fulfill", children)).toMatchObject({
      status: "created",
    });
    const verify = (await queue.claim("verifier", { queue: "checks" }))!;
    expect(await queue.fail(verify, "verifier", new Error("invalid address"))).toBe("failed");
    expect(await queue.claim(worker, route)).toBeNull();
    const reserve = (await queue.claim("warehouse", {
      queue: "stock",
      handlerVersions: { reserve: "v2" },
    }))!;
    const receipt = { key: reservation.key, confirmation: 123 };
    expect(await queue.complete(reserve, "warehouse", receipt)).toBe(true);
    const resumed = (await queue.claim(worker, route))!;
    expect(resumed).toMatchObject({ id: parent.id, attempt: 1 });
    expect(await register(resumed)).toBe("existing");
    expect(await queue.createChildrenIn(resumed, worker, "fulfill", children)).toMatchObject({
      status: "completed",
      results: { verify: { status: "failed" }, reserve: { status: "succeeded", result: receipt } },
    });
    expect(await queue.fail(resumed, worker, new Error("verification failed"))).toBe("failed");
    await expectOneReversal();
  });
});
