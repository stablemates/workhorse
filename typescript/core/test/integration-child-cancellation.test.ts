import { describe, expect, it } from "vitest";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import type { ClaimedTask } from "../src/types.js";
import { readDependencyCounterDrift } from "./support/dependency-counter.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, adminAudit, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);
const worker = "child-worker";
const request = { requestedBy: "operator", reason: "order withdrawn" };

async function claim(name: string) {
  const task = await queue.claim(worker, { queue: name });
  if (!task) throw new Error(`Expected a task in ${name}`);
  return task;
}

async function root() {
  await queue.enqueue("order", null, { queue: "orders" });
  return claim("orders");
}

async function link(parent: ClaimedTask, name = "charge", cancelWithParent = true) {
  const created = await queue.createChild(parent, worker, name, name, null, {
    queue: name,
    cancelWithParent,
  });
  return created.child.childTaskId;
}

async function pending() {
  const result = await pool.query<{ child_task_id: string }>(
    "SELECT child_task_id FROM workhorse.pending_child_cancellation ORDER BY queued_at, child_task_id",
  );
  return result.rows.map((row) => row.child_task_id);
}

async function tick(recoverLimit = 100) {
  const phases = await queue.tick({ recoverLimit });
  expect(phases).toMatchObject([{ error: null }, { error: null }]);
}

async function requestBeforePermit() {
  await queue.syncBudgets("orders", [
    { name: "provider", rate: { limit: 1, intervalMs: 60_000, burst: 3 } },
  ]);
  const parent = await root();
  await link(parent);
  const child = await claim("charge");
  const owner = [child.id, worker, child.fenceToken.toString()];
  const permit = [...owner, "send", null, "provider", 2, true];
  await pool.query(SQL_STATEMENTS.cooldown_v1, [...owner, "provider", 60_000]);
  await queue.cancel(parent.id, request);
  return { child, permit };
}

describe("child cancellation", () => {
  it("keeps the parent pin and the unversioned child's claim charge through cancellation", async () => {
    await queue.syncBudgets("orders", [
      { name: "vendor", rate: { limit: 1, intervalMs: 3_600_000, burst: 4 } },
    ]);
    const options = { queue: "orders", handlerVersion: "blue", idempotency: { key: "invoice" } };
    const id = await queue.enqueue("order", null, options);
    expect(await queue.claim("legacy", { queue: "orders" })).toBeNull();
    const parent = await queue.claim(worker, {
      queue: "orders",
      handlerVersions: { order: "blue" },
    });
    expect(parent).toMatchObject({ id });
    const selected = { queue: "charge", budget: "vendor", budgetCost: 3, cancelWithParent: true };
    const invalid = { ...selected, handlerVersion: "blue" };
    await expect(
      queue.createChild(parent!, worker, "charge", "charge", null, invalid),
    ).rejects.toThrow("Child tasks cannot use handlerVersion");
    const created = await queue.createChild(parent!, worker, "charge", "charge", null, selected);
    const child = await claim("charge");
    expect(child.id).toBe(created.child.childTaskId);
    const edge = await pool.query(
      `SELECT parent.handler_version AS pin, child.handler_version AS child_pin,
              edge.request_fingerprint AS request, live.handler_route AS route
         FROM workhorse.task_child edge
         JOIN workhorse.task parent ON parent.id = edge.parent_task_id
         JOIN workhorse.task child ON child.id = edge.child_task_id
         JOIN workhorse.task_runtime live ON live.task_id = parent.id
        WHERE parent.id = $1`,
      [id],
    );
    expect(edge.rows).toMatchObject([
      {
        pin: "blue",
        child_pin: null,
        route: ["order", "blue"],
        request: { budgetCost: 3, cancelWithParent: true },
      },
    ]);
    expect(edge.rows[0].request).not.toHaveProperty("handlerVersion");
    await queue.cancel(id, request);
    await tick();
    expect(await queue.heartbeatStatus(child, worker, 5000)).toBe("cancel_requested");
    expect(await queue.complete(child, worker, null)).toBe(false);
    expect(await queue.acknowledgeCancel(child, worker)).toBe(true);
    await tick();
    expect(await queue.enqueue("order", null, options)).toBe(id);
    await expect(
      queue.enqueue("order", null, { ...options, handlerVersion: "green" }),
    ).rejects.toMatchObject({
      conflictingFields: ["handlerVersion"],
    });
    const charges = await pool.query(
      `SELECT details->'claim_budget' AS charge FROM workhorse.task_event
        WHERE task_id = $1 AND event_type = 'claimed'`,
      [child.id],
    );
    expect(charges.rows).toMatchObject([{ charge: { name: "vendor", cost: 3 } }]);
    expect((await queue.budgetStatuses())[0]!.availableTokens).toBeLessThan(2);
    expect(await pending()).toEqual([]);
  });

  it.each(["single", "set"])(
    "checks cost and policy independently on a weighted %s replay",
    async (shape) => {
      await queue.syncBudgets("orders", [
        { name: "vendor", rate: { limit: 1, intervalMs: 3_600_000, burst: 5 } },
      ]);
      const create = async (parent: ClaimedTask, budgetCost: number, cancelWithParent: boolean) => {
        const options = { queue: "charge", budget: "vendor", budgetCost, cancelWithParent };
        if (shape === "single") {
          return (await queue.createChild(parent, worker, "charge", "charge", null, options)).child;
        }
        const children = [{ name: "charge", type: "charge", payload: null, options }];
        return (await queue.createChildren(parent, worker, children)).children[0]!;
      };
      const original = await create(await root(), 3, true);
      const child = await claim("charge");
      expect((await queue.budgetStatuses())[0]!.availableTokens).toBeLessThan(3);
      expect(await admin.getTask(child.id)).toMatchObject({ budgetCost: 3 });
      expect(await queue.complete(child, worker, null)).toBe(true);
      const resumed = await claim("orders");
      await expect(create(resumed, 2, true)).rejects.toMatchObject({ name: "ChildConflictError" });
      await expect(create(resumed, 3, false)).rejects.toMatchObject({ name: "ChildConflictError" });
      expect((await create(resumed, 3, true)).childTaskId).toBe(original.childTaskId);
    },
  );

  it("fences permit admission when delivery wins and waits for acknowledgment", async () => {
    const { child, permit } = await requestBeforePermit();
    await tick();
    expect((await pool.query(SQL_STATEMENTS.checkpoint_permit_v1, permit)).rows).toMatchObject([
      { status: "stale" },
    ]);
    expect(await queue.heartbeatStatus(child, worker, 5000)).toBe("cancel_requested");
    expect(await queue.acknowledgeCancel(child, worker)).toBe(true);
    expect((await pool.query("SELECT FROM workhorse.task_permit_suspension")).rowCount).toBe(0);
    expect(await pending()).toEqual([]);
  });

  it("skips an uncommitted permit suspension and closes the suspended attempt once", async () => {
    const { child, permit } = await requestBeforePermit();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      expect((await client.query(SQL_STATEMENTS.checkpoint_permit_v1, permit)).rows).toMatchObject([
        { status: "scheduled" },
      ]);
      await tick();
      expect(await pending()).toEqual([child.id]);
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(
      (await pool.query("SELECT FROM workhorse.dashboard_checkpoint_permit_v1")).rowCount,
    ).toBe(1);
    await tick();
    expect(await pending()).toEqual([]);
    expect((await pool.query(SQL_STATEMENTS.checkpoint_permit_v1, permit)).rows).toMatchObject([
      { status: "stale" },
    ]);
    await tick();
    expect(
      (await pool.query("SELECT FROM workhorse.dashboard_checkpoint_permit_v1")).rowCount,
    ).toBe(0);
    const history = await pool.query(
      "SELECT worker_id, fence_token, attempt, outcome FROM workhorse.attempt_history WHERE task_id = $1",
      [child.id],
    );
    expect(history.rows).toEqual([
      {
        worker_id: worker,
        fence_token: child.fenceToken.toString(),
        attempt: 1,
        outcome: "canceled",
      },
    ]);
    expect(await queue.claim(worker, { queue: "charge" })).toBeNull();
  });

  it("closes a signal wait five edges below the root without dispatching the leaf again", async () => {
    const parent = await root();
    await queue.createChildren(
      parent,
      worker,
      ["next", "finished"].map((name) => ({
        name,
        type: name,
        payload: null,
        options: { queue: name, cancelWithParent: true },
      })),
    );
    const sibling = await claim("finished");
    expect(await queue.complete(sibling, worker, 7)).toBe(true);
    const descendants = [await claim("next")];
    for (const name of ["second", "third", "fourth", "leaf"]) {
      await link(descendants.at(-1)!, name);
      descendants.push(await claim(name));
    }
    const leaf = descendants.at(-1)!;
    expect(await queue.waitForSignal(leaf, worker, "permit")).toMatchObject({ status: "waiting" });
    const dependent = await queue.enqueue("audit", null, {
      queue: "audit",
      dependencies: {
        prerequisiteTaskIds: [leaf.id],
        onSuccess: "release",
        onFailure: "fail",
        onCancellation: "release",
      },
    });
    const original = await queue.cancel(parent.id, request);
    for (const task of descendants) {
      expect(await queue.cancel(parent.id)).toEqual(original);
      expect(await pending()).toEqual([task.id]);
      await tick();
      expect(await admin.getTask(task.id)).toMatchObject({ state: "canceled" });
    }
    expect(
      await queue.sendSignal(leaf.id, "permit", true, {
        requestedBy: "service",
        idempotencyKey: "late",
      }),
    ).toMatchObject({ status: "stale" });
    await tick();
    expect(await queue.claim(worker, { queue: "leaf" })).toBeNull();
    expect(await admin.getTask(sibling.id)).toMatchObject({ state: "succeeded", result: 7 });
    expect(await admin.getTask(dependent)).toMatchObject({ state: "ready" });
    expect(await pending()).toEqual([]);
    expect(await readDependencyCounterDrift(pool)).toEqual([]);
  });

  it("delivers to a child created before the request reaches its parent and recovers an expired owner", async () => {
    const parent = await root();
    await link(parent);
    const child = await claim("charge");
    await queue.cancel(parent.id, request);
    const leafId = await link(child, "receipt");
    const leaf = await claim("receipt");
    await tick();
    await tick();
    expect(await admin.getTask(leafId)).toMatchObject({
      state: "active",
      cancelRequestedBy: "operator",
    });
    await pool.query(
      "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() WHERE task_id = $1",
      [leafId],
    );
    await tick();
    expect(await admin.getTask(leafId)).toMatchObject({ state: "canceled", currentAttempt: 1 });
    expect(await queue.complete(leaf, worker, null)).toBe(false);
    expect(await queue.claim(worker, { queue: "receipt" })).toBeNull();
  });

  it("does not propagate a parent deadline or override a child deadline", async () => {
    for (const expires of ["parent", "child"]) {
      const parent = await root();
      const childId = await link(parent, expires);
      await pool.query(
        "UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp() WHERE task_id = $1",
        [expires === "parent" ? parent.id : childId],
      );
      if (expires === "child") await queue.cancel(parent.id);
      await tick();
      expect(await admin.getTask(parent.id)).toMatchObject({
        state: expires === "parent" ? "failed" : "canceled",
      });
      expect(await admin.getTask(childId)).toMatchObject({
        state: expires === "child" ? "failed" : "ready",
      });
      expect(await pending()).toEqual([]);
    }
  });

  it("does not cancel a sibling when a child rejects an all-success join", async () => {
    const parent = await root();
    const { children } = await queue.createChildrenAll(
      parent,
      worker,
      ["first", "second"].map((name) => ({
        name,
        type: name,
        payload: null,
        options: { queue: name, cancelWithParent: true },
      })),
    );
    await queue.cancel(children[0]!.childTaskId);
    await tick();
    expect(await admin.getTask(parent.id)).toMatchObject({ state: "blocked" });
    const sibling = await claim("second");
    expect(await queue.complete(sibling, worker, 7)).toBe(true);
    expect(await admin.getTask(parent.id)).toMatchObject({ state: "canceled" });
    expect(await pending()).toEqual([]);
  });

  it("rejects the child policy on group members and callbacks", async () => {
    const options = { queue: "orders", cancelWithParent: true };
    const member = { type: "wrong", payload: null, options };
    await expect(queue.createTaskGroup({ onFinish: member })).rejects.toThrow("Only child tasks");
    const group = await queue.createTaskGroup();
    await expect(queue.addToTaskGroup(group.id, [member])).rejects.toThrow("Only child tasks");
    expect((await pool.query("SELECT FROM workhorse.task")).rowCount).toBe(0);
  });

  it("rejects malformed policies and fences a canceled parent with a handler version", async () => {
    const id = await queue.enqueue("order", null, { handlerVersion: "blue" });
    const parent = await queue.claim(worker, { handlerVersions: { order: "blue" } });
    if (!parent) throw new Error("Expected the pinned order");
    const invalid = { queue: "orders", cancelWithParent: true };
    await expect(queue.enqueue("wrong", null, invalid)).rejects.toThrow("Only child tasks");
    const malformed = { queue: "orders", cancelWithParent: 0 };
    await expect(queue.enqueue("wrong", null, malformed)).rejects.toThrow(TypeError);
    await expect(
      queue.createChild(parent, worker, "wrong", "wrong", null, {
        cancelWithParent: "true" as unknown as boolean,
      }),
    ).rejects.toThrow("must be a boolean");
    await expect(
      pool.query(
        `SELECT * FROM workhorse.create_child_v2($1, $2, $3, 'wrong',
      '{"queue":"invalid","type":"wrong","payload":null,"cancelWithParent":"true"}')`,
        [parent.id, worker, parent.fenceToken],
      ),
    ).rejects.toMatchObject({ code: "22023" });
    expect(await queue.cancel(parent.id)).toMatchObject({ status: "cancel_requested" });
    await expect(link(parent)).rejects.toMatchObject({ name: "ChildLeaseLostError" });
    expect(await queue.complete(parent, worker, null)).toBe(false);
    expect(await queue.acknowledgeCancel(parent, worker)).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({ state: "canceled" });
    expect((await pool.query("SELECT FROM workhorse.task")).rowCount).toBe(1);
    expect(await pending()).toEqual([]);
  });

  it("preserves the request until a retry is canceled, even while retention checks the parent", async () => {
    const parent = await root();
    const childId = await link(parent);
    const child = await claim("charge");
    expect(await queue.fail(child, worker, new Error("again"), 60_000)).toBe("scheduled");
    await queue.cancel(parent.id, request);
    const pruning = await pool.connect();
    try {
      await pruning.query("BEGIN");
      const result = await pruning.query(
        `SELECT workhorse.prune_terminal_tasks_v1($1, $1, $1, 100) AS removed`,
        [new Date(Date.now() + 60_000)],
      );
      expect(result.rows).toEqual([{ removed: 0 }]);
      await tick();
      expect(await admin.getTask(childId)).toMatchObject({ state: "canceled" });
    } finally {
      await pruning.query("ROLLBACK");
      pruning.release();
    }
    expect(await pending()).toEqual([]);
    expect(await admin.getChildLineage(parent.id)).toMatchObject({
      records: [{ childTaskId: childId }],
    });
  });

  it.each(["settled", "all_success"])(
    "selects each edge of a %s join and leaves other tasks alone",
    async (mode) => {
      const parent = await root();
      const children = [
        { name: "legacy", type: "mail", payload: null },
        { name: "keep", type: "mail", payload: null, options: { cancelWithParent: false } },
        { name: "stop", type: "mail", payload: null, options: { cancelWithParent: true } },
        {
          name: "later",
          type: "mail",
          payload: null,
          options: { cancelWithParent: true, runAt: new Date(Date.now() + 60_000) },
        },
      ];
      const created =
        mode === "settled"
          ? await queue.createChildren(parent, worker, children)
          : await queue.createChildrenAll(parent, worker, children);
      const ids = new Map(created.children.map((child) => [child.name, child.childTaskId]));
      const first = await queue.cancel(parent.id, request);
      expect(first.status).toBe("canceled");
      expect(await queue.cancel(parent.id, { reason: "again" })).toEqual(first);
      expect(await pending()).toEqual([ids.get("stop"), ids.get("later")].toSorted());
      await tick(1);
      expect(await pending()).toHaveLength(1);
      await tick(1);
      await tick();
      expect(await pending()).toEqual([]);
      for (const [name, id] of ids) {
        const stop = name === "stop" || name === "later";
        expect(await admin.getTask(id)).toMatchObject({ state: stop ? "canceled" : "ready" });
        const events = await pool.query(
          "SELECT event_type FROM workhorse.task_event WHERE task_id = $1 AND event_type = 'canceled'",
          [id],
        );
        expect(events.rowCount).toBe(stop ? 1 : 0);
      }
      expect(await readDependencyCounterDrift(pool)).toEqual([]);
    },
  );

  it("caps delivery and moves a busy child behind the rest of the set", async () => {
    const parent = await root();
    await queue.createChildren(
      parent,
      worker,
      Array.from({ length: 33 }, (_, index) => ({
        name: `child-${index}`,
        type: "mail",
        payload: null,
        options: { cancelWithParent: true },
      })),
    );
    await queue.cancel(parent.id);
    const ordered = await pending();
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SELECT FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [
        ordered[0],
      ]);
      await tick();
      expect(await pending()).toEqual([ordered[32], ordered[0]]);
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
    }
    await tick();
    expect(await pending()).toEqual([]);
  });

  it("delivers one generation per tick and fences the active owner without closing its lease", async () => {
    const parent = await root();
    const childId = await link(parent);
    const child = await claim("charge");
    const leafId = await link(child, "receipt");
    const leaf = await claim("receipt");
    await queue.cancel(parent.id, request);
    expect(await pending()).toEqual([childId]);
    await tick();
    expect(await pending()).toEqual([leafId]);
    expect(await admin.getTask(childId)).toMatchObject({ state: "canceled" });
    await tick();
    expect(await admin.getTask(leafId)).toMatchObject({
      state: "active",
      cancelRequestedBy: request.requestedBy,
      cancelReason: request.reason,
    });
    expect(await queue.heartbeatStatus(leaf, worker, 5000)).toBe("cancel_requested");
    expect(await queue.complete(leaf, worker, null)).toBe(false);
    expect(await queue.fail(leaf, worker, new Error("late"), 0)).toBe("cancel_requested");
    await expect(queue.saveCheckpoint(leaf, worker, "late", null)).rejects.toThrow(
      "stale or expired",
    );
    await expect(link(leaf, "late")).rejects.toMatchObject({ name: "ChildLeaseLostError" });
    expect(await queue.acknowledgeCancel(leaf, worker)).toBe(true);
    expect(await queue.acknowledgeCancel(leaf, worker)).toBe(false);
    expect(await pending()).toEqual([]);
    expect(await admin.getTask(leafId)).toMatchObject({ state: "canceled", childTaskIds: [] });
  });

  it("keeps the first cancellation request of an active child", async () => {
    const parent = await root();
    const childId = await link(parent);
    const child = await claim("charge");
    const first = await queue.cancel(childId, { requestedBy: "billing", reason: "duplicate" });
    expect(first.status).toBe("cancel_requested");
    await queue.cancel(parent.id, request);
    await tick();
    expect(await pending()).toEqual([]);
    expect(await queue.cancel(childId)).toEqual(first);
    expect(await queue.acknowledgeCancel(child, worker)).toBe(true);
    const events = await pool.query(
      "SELECT FROM workhorse.task_event WHERE task_id = $1 AND event_type = 'cancel_requested'",
      [childId],
    );
    expect(events.rowCount).toBe(1);
  });

  it("retries one failed delivery without losing a sibling or lease recovery", async () => {
    const parent = await root();
    await queue.createChildren(
      parent,
      worker,
      ["first", "second"].map((name) => ({
        name,
        type: name,
        payload: null,
        options: { cancelWithParent: true },
      })),
    );
    await queue.cancel(parent.id);
    const [first, second] = await pending();
    const expired = await queue.enqueue("expiring", null, { queue: "expiry", maxAttempts: 1 });
    await claim("expiry");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() WHERE task_id = $1",
        [expired],
      );
      await client.query(`CREATE FUNCTION pg_temp.refuse_first() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'delivery failed'; END; $$;
        CREATE TRIGGER refuse_first BEFORE INSERT ON workhorse.task_outcome
        FOR EACH ROW WHEN (NEW.task_id = '${first}') EXECUTE FUNCTION pg_temp.refuse_first()`);
      const phases = await client.query(
        "SELECT error, expired_leases FROM workhorse.tick_v1() WHERE phase = 'recover'",
      );
      expect(phases.rows).toEqual([{ error: null, expired_leases: 1 }]);
      const history = await client.query(
        `SELECT outcome, phases->1 AS recovery FROM workhorse.maintenance_run
          WHERE routine_name = 'tick' ORDER BY started_at DESC LIMIT 1`,
      );
      expect(history.rows).toMatchObject([
        {
          outcome: "failed",
          recovery: {
            phase: "recover",
            error: null,
            expiredLeases: 1,
            deliveryError: { code: "P0001", message: "delivery failed" },
          },
        },
      ]);
      expect(
        (await client.query("SELECT child_task_id FROM workhorse.pending_child_cancellation")).rows,
      ).toEqual([{ child_task_id: first }]);
      expect(
        (
          await client.query("SELECT state FROM workhorse.task_outcome WHERE task_id = $1", [
            second,
          ])
        ).rows,
      ).toEqual([{ state: "canceled" }]);
      await client.query("DROP TRIGGER refuse_first ON workhorse.task_outcome");
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    await tick();
    expect(await pending()).toEqual([]);
    expect(await admin.getTask(first!)).toMatchObject({ state: "canceled" });
    expect(await admin.getTask(expired)).toMatchObject({ state: "failed" });
  });

  it("retries delivery if the outcome cannot lock a dependent", async () => {
    const parent = await root();
    const childId = await link(parent);
    const dependent = await queue.enqueue("audit", null, {
      dependencies: {
        prerequisiteTaskIds: [childId],
        onSuccess: "release",
        onFailure: "fail",
        onCancellation: "release",
      },
    });
    await queue.cancel(parent.id);
    const reader = await pool.connect();
    const maintenance = await pool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query("SELECT FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [
        dependent,
      ]);
      await maintenance.query("BEGIN");
      await maintenance.query("SET LOCAL statement_timeout = '2s'");
      const result = await maintenance.query(
        "SELECT error FROM workhorse.tick_v1() WHERE phase = 'recover'",
      );
      expect(result.rows).toEqual([{ error: null }]);
      const failures = await maintenance.query(
        "SELECT FROM workhorse.maintenance_run WHERE routine_name = 'tick' AND outcome = 'failed'",
      );
      expect(failures.rowCount).toBe(0);
      await maintenance.query("COMMIT");
      expect(await pending()).toEqual([childId]);
      expect(await admin.getTask(childId)).toMatchObject({ state: "ready" });
    } finally {
      await reader.query("ROLLBACK");
      await maintenance.query("ROLLBACK");
      reader.release();
      maintenance.release();
    }
    await tick();
    expect(await pending()).toEqual([]);
    expect(await admin.getTask(childId)).toMatchObject({ state: "canceled" });
    expect(await admin.getTask(dependent)).toMatchObject({ state: "ready" });
  });

  it("does not wait for a locked child and keeps a concurrent completion", async () => {
    const parent = await root();
    const childId = await link(parent);
    const child = await claim("charge");
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN");
      await owner.query("SELECT FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [
        childId,
      ]);
      await queue.cancel(parent.id, request);
      await tick();
      expect(await pending()).toEqual([childId]);
      const completed = await owner.query(
        "SELECT workhorse.complete_v1($1, $2, $3, '42') AS accepted",
        [childId, worker, child.fenceToken],
      );
      expect(completed.rows).toEqual([{ accepted: true }]);
      await owner.query("COMMIT");
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
    }
    await tick();
    expect(await pending()).toEqual([]);
    expect(await admin.getTask(childId)).toMatchObject({ state: "succeeded", result: 42 });
    expect(await admin.getTask(parent.id)).toMatchObject({ state: "canceled" });
  });

  it("commits parent cancellation while the outcome trigger of a child waits for that parent", async () => {
    const parent = await root();
    const childId = await link(parent);
    const child = await claim("charge");
    const canceler = await pool.connect();
    const owner = await pool.connect();
    let completion: Promise<unknown> | undefined;
    try {
      await canceler.query("BEGIN");
      await canceler.query("SET LOCAL lock_timeout = '500ms'");
      await canceler.query("SELECT FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [
        parent.id,
      ]);
      const pid = (await owner.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      completion = owner.query("SELECT workhorse.complete_v1($1, $2, $3, '42') AS accepted", [
        childId,
        worker,
        child.fenceToken,
      ]);
      await waitForDatabaseCondition(
        async () =>
          (
            await canceler.query("SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting", [
              pid,
            ])
          ).rows[0].waiting,
      );
      await canceler.query("SELECT * FROM workhorse.cancel_v1($1)", [parent.id]);
      await canceler.query("COMMIT");
      await expect(completion).resolves.toMatchObject({ rows: [{ accepted: true }] });
    } finally {
      await canceler.query("ROLLBACK");
      canceler.release();
      await completion?.catch(() => undefined);
      owner.release();
    }
    await tick();
    expect(await pending()).toEqual([]);
    expect(await admin.getTask(childId)).toMatchObject({ state: "succeeded" });
    expect(await admin.getTask(parent.id)).toMatchObject({ state: "canceled" });
  });

  it("cancels a legacy parent without access to the delivery table", async () => {
    const parent = await root();
    const childId = await link(parent, "charge", false);
    const blocker = await pool.connect();
    const canceler = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "LOCK workhorse.pending_child_cancellation IN ACCESS EXCLUSIVE MODE NOWAIT",
      );
      await canceler.query("BEGIN");
      await canceler.query("SET LOCAL lock_timeout = '200ms'");
      const result = await canceler.query("SELECT status FROM workhorse.cancel_v1($1)", [
        parent.id,
      ]);
      expect(result.rows).toEqual([{ status: "canceled" }]);
      await canceler.query("COMMIT");
    } finally {
      await canceler.query("ROLLBACK");
      canceler.release();
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    expect(await pending()).toEqual([]);
    expect(await admin.getTask(childId)).toMatchObject({ state: "ready" });
  });

  it("does not keep a request from a rolled back parent cancellation", async () => {
    const parent = await root();
    await link(parent);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT * FROM workhorse.cancel_v1($1)", [parent.id]);
      expect(
        (await client.query("SELECT FROM workhorse.pending_child_cancellation")).rowCount,
      ).toBe(1);
      expect(await pending()).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await pending()).toEqual([]);
    expect(await queue.complete(await claim("charge"), worker, null)).toBe(true);
    expect(await admin.getTask(parent.id)).toMatchObject({ state: "ready" });
  });

  it("keeps the policy across retries and refuses changes to a stored request", async () => {
    const parent = await root();
    const childId = await link(parent);
    const child = await claim("charge");
    expect(await queue.fail(child, worker, new Error("again"), 0)).toBe("ready");
    const next = await claim("charge");
    expect(await queue.complete(next, worker, null)).toBe(true);
    const resumed = await claim("orders");
    await expect(link(resumed, "charge", false)).rejects.toMatchObject({
      name: "ChildConflictError",
    });
    expect(await link(resumed)).toBe(childId);
    await queue.cancel(parent.id);
    expect(await queue.acknowledgeCancel(resumed, worker)).toBe(true);
    expect(await pending()).toEqual([]);
    expect(await admin.getTask(childId)).toMatchObject({ state: "succeeded" });
  });

  it("queues a surviving child when a purge removes its parent and edge", async () => {
    const parent = await root();
    const childId = await link(parent);
    expect(await admin.purgeQueue("orders", adminAudit())).toBe(1);
    expect(await admin.getTask(parent.id)).toBeNull();
    expect(await pending()).toEqual([childId]);
    await tick();
    expect(await admin.getTask(childId)).toMatchObject({ state: "canceled" });
  });

  it("discards a request if a second purge removes the child before delivery", async () => {
    const parent = await root();
    const childId = await link(parent);
    await admin.purgeQueue("orders", adminAudit());
    expect(await pending()).toEqual([childId]);
    await admin.purgeQueue("charge", adminAudit());
    await tick();
    expect(await admin.getTask(childId)).toBeNull();
    expect(await pending()).toEqual([]);
  });

  it("keeps the request for an active child in the same purged queue", async () => {
    const parent = await root();
    await link(parent, "orders");
    const child = await claim("orders");
    expect(await admin.purgeQueue("orders", adminAudit())).toBe(1);
    expect(await pending()).toEqual([child.id]);
    await tick();
    expect(await admin.getTask(child.id)).toMatchObject({
      state: "active",
      cancelReason: "queue purge",
    });
  });

  it("applies an explicit group cancellation without making the child a member", async () => {
    const group = await queue.createTaskGroup();
    await queue.addToTaskGroup(group.id, [
      { type: "order", payload: null, options: { queue: "orders" } },
    ]);
    const childId = await link(await claim("orders"));
    await admin.cancelTaskGroup(group.id, adminAudit());
    expect(await pending()).toEqual([childId]);
    await tick();
    expect(await admin.getTask(childId)).toMatchObject({ state: "canceled" });
    expect(await queue.getTaskGroup(group.id)).toMatchObject({ counts: { total: 1, canceled: 1 } });
  });
});
