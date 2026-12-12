import { describe, expect, it } from "vitest";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import type { ClaimedTask } from "../src/types.js";
import { readDashboardTaskDetail } from "../../dashboard-server/src/server/read-model.js";
import { dashboardDatabase } from "../../dashboard-server/src/server/sql.js";
import { readDependencyCounterDrift } from "./support/dependency-counter.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { admin, adminAudit, pool, queue, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);
const request = { type: "calculate", queue: "children", payload: 1 };
const member = { name: "calculate", request };

function claimLegacy(name: string) {
  return pool.query("SELECT task_id FROM workhorse.claim_v1($1, 'legacy', 30000)", [name]);
}

async function claimParent() {
  const task = await queue.claim("worker", {
    queue: "parents",
    handlerVersions: { invoice: "parent-blue" },
  });
  if (!task) throw new Error("The parent is not ready");
  return task;
}

async function start() {
  await queue.enqueue("invoice", null, {
    queue: "parents",
    maxAttempts: 3,
    handlerVersion: "parent-blue",
  });
  return claimParent();
}

async function completeChild(result: number | string) {
  const child = await queue.claim("child", { queue: "children" });
  expect(await queue.complete(child!, "child", result)).toBe(true);
}

async function prune() {
  const result = await pool.query(
    `SELECT workhorse.prune_terminal_tasks_v1(cutoff, cutoff, cutoff, 100) AS count
       FROM (SELECT statement_timestamp() + interval '1 day' AS cutoff) bounds`,
  );
  return result.rows[0].count;
}

async function single(
  parent: ClaimedTask,
  join: string,
  name = member.name,
  payload = 1,
  options: {
    budget?: string;
    budgetCost?: number | null;
    handlerVersion?: string;
    cancelWithParent?: boolean;
  } = {},
) {
  const input = { ...request, payload, ...options };
  const result = await pool.query(
    "SELECT * FROM workhorse.create_child_v3($1, 'worker', $2, $3, $4::jsonb, $5)",
    [parent.id, parent.fenceToken.toString(), name, JSON.stringify(input), join],
  );
  return result.rows[0];
}

async function set(
  parent: ClaimedTask,
  join: string,
  mode = "settled",
  children: unknown[] = [member],
) {
  const result = await pool.query(
    "SELECT * FROM workhorse.create_children_v3($1, 'worker', $2, $3::jsonb, $4, $5)",
    [parent.id, parent.fenceToken.toString(), JSON.stringify(children), mode, join],
  );
  return result.rows[0];
}

async function pending() {
  const result = await pool.query(
    "SELECT child_task_id FROM workhorse.pending_child_cancellation ORDER BY child_task_id",
  );
  return result.rows.map((row) => row.child_task_id);
}

function policyMembers(cancelWithParent: unknown) {
  return [member, { name: "second", request: { ...request, cancelWithParent } }];
}

async function policySnapshot() {
  const result = await pool.query(`SELECT (SELECT count(*) FROM workhorse.task) AS tasks,
      (SELECT count(*) FROM workhorse.task_event) AS events,
      (SELECT jsonb_agg(to_jsonb(edge) ORDER BY member_name) FROM workhorse.task_child edge) AS edges`);
  return result.rows[0];
}

async function startWithSelectedSibling() {
  const parent = await start();
  const created = await set(parent, "estimate", "all_success", [
    { ...member, request: { ...request, maxAttempts: 1 } },
    { name: "keep", request: { ...request, queue: "other", cancelWithParent: true } },
  ]);
  const keepId = created.children.find(
    (child: { name: string }) => child.name === "keep",
  ).childTaskId;
  return { parent, keepId };
}

describe("named child joins", () => {
  it("refuses a creation that waits for a concurrent cancellation to commit", async () => {
    const parent = await start();
    const canceler = await pool.connect();
    const owner = await pool.connect();
    let creation: Promise<unknown> | undefined;
    try {
      await canceler.query("BEGIN");
      await canceler.query("SELECT * FROM workhorse.cancel_v1($1)", [parent.id]);
      const pid = (await owner.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      creation = owner.query(
        "SELECT status FROM workhorse.create_child_v3($1, 'worker', $2, 'calculate', $3::jsonb, 'estimate')",
        [parent.id, parent.fenceToken, JSON.stringify({ ...request, cancelWithParent: true })],
      );
      await waitForDatabaseCondition(
        async () =>
          (
            await canceler.query("SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting", [
              pid,
            ])
          ).rows[0].waiting,
      );
      await canceler.query("COMMIT");
      await expect(creation).resolves.toMatchObject({ rows: [{ status: "stale" }] });
    } finally {
      await canceler.query("ROLLBACK");
      canceler.release();
      await creation?.catch(() => undefined);
      owner.release();
    }
    expect((await pool.query("SELECT id FROM workhorse.task")).rows).toEqual([{ id: parent.id }]);
    expect((await admin.getChildLineage(parent.id)).records).toEqual([]);
    expect(await pending()).toEqual([]);
  });

  it("checks the complete policy before creation or replay and stores only true", async () => {
    const first = await start();
    const before = await policySnapshot();
    for (const invalid of [null, "false", 1]) {
      await expect(set(first, "estimate", "settled", policyMembers(invalid))).rejects.toMatchObject(
        {
          code: "22023",
        },
      );
    }
    expect(await policySnapshot()).toEqual(before);
    expect(await set(first, "estimate", "settled", policyMembers(false))).toMatchObject({
      status: "created",
    });
    await completeChild(1);
    await completeChild(2);
    const next = await claimParent();
    const stored = await policySnapshot();
    for (const edge of stored.edges) expect(edge.request_fingerprint).toEqual(request);
    await expect(set(next, "estimate", "settled", policyMembers(null))).rejects.toMatchObject({
      code: "22023",
    });
    expect(await set(next, "estimate", "settled", policyMembers(true))).toMatchObject({
      status: "conflict",
    });
    expect(await policySnapshot()).toEqual(stored);
    expect(await set(next, "estimate", "settled", policyMembers(undefined))).toMatchObject({
      status: "completed",
    });
  });

  it.each(["cancel", "purge"])(
    "selects only live unjoined members on parent %s and delivers after dispatch",
    async (operation) => {
      const first = await start();
      const selected = { cancelWithParent: true };
      const joined = await single(first, "estimate", member.name, 1, selected);
      await completeChild(1);
      const next = await claimParent();
      expect(await single(next, "estimate")).toMatchObject({ status: "conflict" });
      expect(await single(next, "estimate", member.name, 1, selected)).toMatchObject({ result: 1 });
      const route = {
        ...request,
        ...selected,
        handlerVersion: "green",
        budget: "api",
        budgetCost: 3,
      };
      const created = await set(next, "finish", "settled", [
        { ...member, request: route },
        { name: "keep", request: { ...request, queue: "other" } },
      ]);
      const childId = created.children.find(
        (child: { name: string }) => child.name === member.name,
      ).childTaskId;
      const keepId = created.children.find(
        (child: { name: string }) => child.name === "keep",
      ).childTaskId;
      expect(
        (
          await pool.query(
            "SELECT cancel_with_parent, request_fingerprint FROM workhorse.task_child WHERE child_task_id = $1",
            [childId],
          )
        ).rows,
      ).toEqual([{ cancel_with_parent: true, request_fingerprint: route }]);
      const detail = await readDashboardTaskDetail(dashboardDatabase(pool), first.id);
      expect(detail?.featureHints).toMatchObject({ hasChildren: true, hasDependencies: true });
      const outcome =
        operation === "cancel"
          ? (await queue.cancel(first.id)).status
          : await admin.purgeQueue("parents", adminAudit());
      expect(outcome).toBe(operation === "cancel" ? "canceled" : 1);
      expect(await pending()).toEqual([childId]);
      expect((await claimLegacy("children")).rows).toEqual([]);
      const child = await queue.claim("child", {
        queue: "children",
        handlerVersions: { calculate: "green" },
      });
      expect(child?.id).toBe(childId);
      expect(await queue.tick()).toMatchObject([{ error: null }, { error: null }]);
      expect(await pending()).toEqual([]);
      expect(await queue.complete(child!, "child", 2)).toBe(false);
      expect(await queue.acknowledgeCancel(child!, "child")).toBe(true);
      expect(await admin.getTask(childId)).toMatchObject({ state: "canceled" });
      expect(await admin.getTask(keepId)).toMatchObject({ state: "ready" });
      expect(await admin.getTask(joined.child_task_id)).toMatchObject({ state: "succeeded" });
    },
  );

  it("does not cancel a selected child when the parent deadline passes", async () => {
    const { parent, keepId } = await startWithSelectedSibling();
    await pool.query(
      "UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp() WHERE task_id = $1",
      [parent.id],
    );
    await queue.tick();
    expect(await admin.getTask(keepId)).toMatchObject({ state: "ready" });
    expect(await admin.getTask(parent.id)).toMatchObject({ state: "failed" });
    expect(await pending()).toEqual([]);
  });

  it("does not cancel a selected sibling when a child fails", async () => {
    const { parent, keepId } = await startWithSelectedSibling();
    const child = await queue.claim("child", { queue: "children" });
    expect(await queue.fail(child!, "child", new Error("failed"), -1)).toBe("failed");
    expect(await pending()).toEqual([]);
    await queue.tick();
    expect(await admin.getTask(keepId)).toMatchObject({ state: "ready" });
    expect(await pending()).toEqual([]);
    const sibling = await queue.claim("child", { queue: "other" });
    expect(await queue.complete(sibling!, "child", 3)).toBe(true);
    expect(await admin.getTask(parent.id)).toMatchObject({ state: "failed" });
    expect(await pending()).toEqual([]);
  });

  it("checks ownership before the pin and leaves an unpinned parent unchanged", async () => {
    await queue.enqueue("invoice", null, { queue: "parents", maxAttempts: 3 });
    const parent = await claimParent();
    const snapshot = async () =>
      (
        await pool.query(
          `SELECT to_jsonb(runtime) AS runtime,
                (SELECT count(*) FROM workhorse.task) AS tasks,
                (SELECT count(*) FROM workhorse.task_event) AS events,
                (SELECT count(*) FROM workhorse.task_child) AS children,
                (SELECT count(*) FROM workhorse.task_dependency) AS dependencies
           FROM workhorse.task_runtime runtime WHERE task_id = $1`,
          [parent.id],
        )
      ).rows;
    const before = await snapshot();
    for (const [worker, fence] of [
      ["wrong", parent.fenceToken.toString()],
      ["worker", "0"],
    ]) {
      const result = await pool.query(
        "SELECT status FROM workhorse.create_child_v3($1, $2, $3, 'calculate', $4::jsonb, 'estimate')",
        [parent.id, worker, fence, JSON.stringify(request)],
      );
      expect(result.rows).toEqual([{ status: "stale" }]);
    }
    expect(await single(parent, "estimate")).toMatchObject({ status: "conflict" });
    expect(await set(parent, "confirm")).toMatchObject({ status: "conflict" });
    expect(await snapshot()).toEqual(before);
  });

  it("keeps each child route independent and part of its replay identity", async () => {
    const first = await start();
    const version = "🦋".repeat(64);
    const pinned = { ...request, handlerVersion: version, maxAttempts: 7 };
    const estimate = (parent: ClaimedTask, route: object) =>
      set(parent, "estimate", "settled", [{ ...member, request: route }]);
    for (const handlerVersion of [null, 1, "", `${version}a`]) {
      await expect(estimate(first, { ...request, handlerVersion })).rejects.toThrow(
        "handlerVersion",
      );
    }
    expect(await estimate(first, pinned)).toMatchObject({ status: "created" });
    expect(
      await queue.claim("wrong", {
        queue: "children",
        handlerVersions: { calculate: "parent-blue" },
      }),
    ).toBeNull();
    expect((await claimLegacy("children")).rows).toEqual([]);
    const child = await queue.claim("child", {
      queue: "children",
      handlerVersions: { calculate: version },
    });
    expect(child).toMatchObject({ maxAttempts: 7 });
    expect(await queue.complete(child!, "child", 1)).toBe(true);
    expect((await claimLegacy("parents")).rows).toEqual([]);
    const resumed = await claimParent();
    await expect(estimate(resumed, { ...pinned, handlerVersion: null })).rejects.toThrow(
      "handlerVersion",
    );
    expect(await estimate(resumed, { ...request, maxAttempts: 7 })).toMatchObject({
      status: "conflict",
    });
    expect(await estimate(resumed, { ...pinned, handlerVersion: "other" })).toMatchObject({
      status: "conflict",
    });
    expect(await estimate(resumed, pinned)).toMatchObject({ status: "completed" });
    expect(await single(resumed, "confirm")).toMatchObject({ status: "created" });
    await completeChild(2);
    const replay = await claimParent();
    expect(await estimate(replay, pinned)).toMatchObject({ status: "completed" });
    expect(
      await single(replay, "confirm", member.name, 1, { handlerVersion: version }),
    ).toMatchObject({ status: "conflict" });
    expect(await single(replay, "confirm")).toMatchObject({ result: 2 });
  });

  it("replays singles and sets in order after suspension and retry without duplicating work", async () => {
    const initial = await start();
    expect(await single(initial, "estimate")).toMatchObject({ status: "created" });
    await completeChild(10);
    const second = await claimParent();
    expect(await single(initial, "estimate")).toMatchObject({ status: "stale" });
    expect(await single(second, "renamed")).toMatchObject({ status: "conflict" });
    expect(await single(second, "estimate", "changed")).toMatchObject({
      status: "conflict",
      stored_child_name: "calculate",
    });
    expect(await set(second, "estimate", "all_success")).toMatchObject({ status: "conflict" });
    expect(await single(second, "estimate")).toMatchObject({ status: "completed", result: 10 });
    expect(await single(second, "confirm")).toMatchObject({ status: "created" });
    await completeChild(11);
    const third = await claimParent();
    expect(await single(third, "confirm")).toMatchObject({ status: "conflict" });
    expect(await single(third, "estimate")).toMatchObject({ result: 10 });
    expect(await set(third, "checks")).toMatchObject({ status: "conflict" });
    expect(await single(third, "confirm", member.name, 2)).toMatchObject({ status: "conflict" });
    expect(await single(third, "confirm")).toMatchObject({ result: 11 });
    expect(await set(third, "checks")).toMatchObject({ status: "created" });
    await completeChild(12);
    const fourth = await claimParent();
    expect(await single(fourth, "estimate")).toMatchObject({ result: 10 });
    expect(await single(fourth, "confirm")).toMatchObject({ result: 11 });
    expect(await set(fourth, "checks", "all_success")).toMatchObject({ status: "conflict" });
    expect(await set(fourth, "checks", "settled", [{ ...member, name: "renamed" }])).toMatchObject({
      status: "conflict",
    });
    expect(await set(fourth, "checks")).toMatchObject({
      results: { calculate: { status: "succeeded", result: 12 } },
    });
    expect(await queue.fail(fourth, "worker", new Error("temporary"), 0)).toBe("ready");
    const retry = await claimParent();
    expect(retry.attempt).toBe(2);
    expect(await set(retry, "finish", "all_success")).toMatchObject({ status: "conflict" });
    expect(await single(retry, "estimate")).toMatchObject({ result: 10 });
    expect(await single(retry, "confirm")).toMatchObject({ result: 11 });
    expect(await set(retry, "checks")).toMatchObject({ status: "completed" });
    expect(await single(retry, "estimate")).toMatchObject({ status: "conflict" });
    expect(await set(retry, "finish", "all_success")).toMatchObject({ status: "created" });
    await completeChild(13);
    const last = await claimParent();
    expect(await single(last, "estimate")).toMatchObject({ result: 10 });
    expect(await single(last, "confirm")).toMatchObject({ result: 11 });
    expect(await set(last, "checks")).toMatchObject({ status: "completed" });
    expect(await set(last, "finish", "all_success")).toMatchObject({ results: { calculate: 13 } });
    expect(await queue.complete(last, "worker", 13)).toBe(true);
    const names = ["estimate", "confirm", "checks", "finish"].map(
      (join) => `["${join}", "calculate"]`,
    );
    const lineage = await admin.getChildLineage(last.id);
    const detail = await readDashboardTaskDetail(dashboardDatabase(pool), last.id);
    expect(lineage.records.map((edge) => edge.name).toSorted()).toEqual(names.toSorted());
    expect(detail?.childLineage.records.map((edge) => edge.name).toSorted()).toEqual(
      names.toSorted(),
    );
    expect(await readDependencyCounterDrift(pool)).toEqual([]);
    const events = await pool.query(
      `SELECT details->>'join_name' AS name FROM workhorse.task_event
        WHERE task_id = $1 AND event_type IN ('child_joined', 'children_joined') ORDER BY name`,
      [last.id],
    );
    expect(events.rows.map((row) => row.name)).toEqual(["checks", "confirm", "estimate", "finish"]);
  });

  it("keeps the cost of each join across a retry and normalizes unit costs", async () => {
    const budget = "named-join-budget";
    const estimate = (parent: ClaimedTask, budgetCost?: number | null) =>
      single(parent, "estimate", member.name, 1, { budget, budgetCost });
    const confirm = (parent: ClaimedTask, budgetCost: number) =>
      set(parent, "confirm", "settled", [
        { ...member, request: { ...request, budget, budgetCost } },
      ]);
    const first = await start();
    expect(await estimate(first)).toMatchObject({ status: "created" });
    await completeChild(1);
    const next = await claimParent();
    expect(await estimate(next, 2)).toMatchObject({ status: "conflict" });
    expect(await estimate(next, 1)).toMatchObject({ result: 1 });
    expect(await confirm(next, 3)).toMatchObject({ status: "created" });
    await completeChild(2);
    const resumed = await claimParent();
    expect(await estimate(resumed, null)).toMatchObject({ result: 1 });
    expect(await confirm(resumed, 3)).toMatchObject({ status: "completed" });
    expect(await queue.fail(resumed, "worker", new Error("retry"), 0)).toBe("ready");
    const retry = await claimParent();
    expect(await estimate(retry, 2)).toMatchObject({ status: "conflict" });
    expect(await estimate(retry)).toMatchObject({ result: 1 });
    expect(await confirm(retry, 4)).toMatchObject({ status: "conflict" });
    expect(await confirm(retry, 3)).toMatchObject({ status: "completed" });
    expect((await admin.getChildLineage(retry.id)).records).toHaveLength(2);
  });

  it("requires a fresh replay after a checkpoint permit suspends the parent", async () => {
    const budget = "provider";
    await queue.syncBudgets("accounts", [
      { name: budget, rate: { limit: 1, intervalMs: 60_000, burst: 1 } },
    ]);
    const initial = await start();
    await single(initial, "estimate");
    await completeChild(5);
    const active = await claimParent();
    expect(await single(active, "estimate")).toMatchObject({ result: 5 });
    const owner = [active.id, "worker", active.fenceToken.toString()];
    await pool.query(SQL_STATEMENTS.cooldown_v1, [...owner, budget, 60_000]);
    const permit = await pool.query(SQL_STATEMENTS.checkpoint_permit_v1, [
      ...owner,
      "send",
      "a".repeat(64),
      budget,
      1,
      true,
    ]);
    expect(permit.rows[0].status).toBe("scheduled");
    await pool.query(
      "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE task_id = $1",
      [active.id],
    );
    await pool.query(SQL_STATEMENTS.promote_v1, [1]);
    const resumed = await claimParent();
    expect(resumed.fenceToken).not.toBe(active.fenceToken);
    expect(await set(active, "checks")).toMatchObject({ status: "stale" });
    expect(await set(resumed, "checks")).toMatchObject({ status: "conflict" });
    expect(await single(resumed, "estimate")).toMatchObject({ result: 5 });
    expect(await set(resumed, "checks")).toMatchObject({ status: "created" });
  });

  it.each([1, 2])(
    "keeps versioned members out of legacy v%i creation and replay",
    async (version) => {
      async function rejectVersion(parent: ClaimedTask) {
        const input = { ...request, handlerVersion: "child" };
        const owner = [parent.id, parent.fenceToken.toString()];
        for (const entry of ["create_child", "create_single_child"]) {
          await expect(
            pool.query(
              `SELECT status FROM workhorse.${entry}_v${version}($1, 'worker', $2, 'calculate', $3::jsonb)`,
              [...owner, JSON.stringify(input)],
            ),
          ).rejects.toThrow("child tasks cannot use handlerVersion");
        }
        await expect(
          pool.query(
            `SELECT status FROM workhorse.create_children_v${version}($1, 'worker', $2, $3::jsonb, 'settled')`,
            [...owner, JSON.stringify([{ ...member, request: input }])],
          ),
        ).rejects.toThrow("child tasks cannot use handlerVersion");
      }
      const first = await start();
      await expect(
        pool.query(
          `SELECT status FROM workhorse.create_children_v${version}($1, 'worker', $2, '{}'::jsonb, 'invalid')`,
          [first.id, first.fenceToken.toString()],
        ),
      ).rejects.toThrow("child join mode must be settled or all_success");
      await rejectVersion(first);
      const legacy = (parent: ClaimedTask) =>
        pool.query(
          `SELECT status FROM workhorse.create_child_v${version}($1, 'worker', $2, 'calculate', $3::jsonb)`,
          [parent.id, parent.fenceToken.toString(), JSON.stringify(request)],
        );
      expect((await legacy(first)).rows).toEqual([{ status: "created" }]);
      await completeChild(10);
      const replay = await claimParent();
      await rejectVersion(replay);
      expect(await single(replay, "new")).toMatchObject({ status: "conflict" });
      expect(await set(replay, "new")).toMatchObject({ status: "conflict" });
      expect((await legacy(replay)).rows).toEqual([{ status: "completed" }]);
    },
  );

  it("rejects every legacy entry point without marking a named child as joined", async () => {
    const first = await start();
    await single(first, "first");
    await completeChild(1);
    const next = await claimParent();
    await single(next, "first");
    await single(next, "second");
    await completeChild(2);
    const parent = await claimParent();
    const values = [parent.id, parent.fenceToken.toString()];
    for (const version of [1, 2]) {
      for (const entry of ["create_child", "create_single_child"]) {
        const old = await pool.query(
          `SELECT status FROM workhorse.${entry}_v${version}($1, 'worker', $2, 'calculate', $3::jsonb)`,
          [...values, JSON.stringify(request)],
        );
        expect(old.rows).toEqual([{ status: "conflict" }]);
      }
      const old = await pool.query(
        `SELECT status FROM workhorse.create_children_v${version}($1, 'worker', $2, $3::jsonb, 'settled')`,
        [...values, JSON.stringify([member])],
      );
      expect(old.rows).toEqual([{ status: "conflict" }]);
    }
    expect(await single(parent, "second")).toMatchObject({ status: "conflict" });
    expect(
      (await admin.getChildLineage(parent.id)).records.filter((edge) => edge.joinedAt),
    ).toHaveLength(1);
  });

  it("keeps full names and real edges across a child queue purge and retention", async () => {
    const name = "界".repeat(200);
    const first = await start();
    await single(first, name, name);
    await completeChild(10);
    const next = await claimParent();
    expect(await single(next, name, name)).toMatchObject({ result: 10 });
    const second = `${name.slice(1)}!`;
    const children = [{ name, request }];
    expect(await set(next, second, "settled", children)).toMatchObject({ status: "created" });
    const stored = await pool.query(
      `SELECT edge.child_task_id, edge.child_name, edge.join_name, edge.member_name
         FROM workhorse.task_child edge
         JOIN workhorse.task_dependency dependency
           ON dependency.prerequisite_task_id = edge.child_task_id
          AND dependency.dependent_task_id = edge.parent_task_id
        WHERE edge.parent_task_id = $1 ORDER BY edge.join_position`,
      [first.id],
    );
    expect(stored.rows.map((row) => row.join_name)).toEqual([name, second]);
    for (const row of stored.rows) {
      expect(row.child_name).toBe(row.child_task_id);
      expect(row.member_name).toBe(name);
    }
    const lineage = await admin.getChildLineage(first.id);
    expect(lineage.records.map((edge) => JSON.parse(edge.name))).toEqual([
      [name, name],
      [second, name],
    ]);
    const purge = await pool.query(
      "SELECT deleted_count FROM workhorse.purge_queue_v1('children', 'operator', 'test purge', 'purge-children')",
    );
    expect(purge.rows).toEqual([{ deleted_count: 1 }]);
    const last = await claimParent();
    expect(await single(last, name, name)).toMatchObject({ result: 10 });
    expect(await set(last, second, "settled", children)).toMatchObject({
      results: { [name]: { status: "canceled" } },
    });
    expect(await queue.complete(last, "worker", null)).toBe(true);
    const tasks = [first.id, ...stored.rows.map((row) => row.child_task_id)];
    await pool.query("DELETE FROM workhorse.task_event WHERE task_id = ANY($1::uuid[])", [tasks]);
    await pool.query("DELETE FROM workhorse.attempt_history WHERE task_id = ANY($1::uuid[])", [
      tasks,
    ]);
    expect((await prune()) + (await prune())).toBe(3);
    expect((await admin.getChildLineage(first.id)).records).toEqual([]);
  });

  it("serializes concurrent appends and rejects a canceled activation", async () => {
    const first = await start();
    const replies = await Promise.all([single(first, "first"), set(first, "second")]);
    expect(replies.map((reply) => reply.status).toSorted()).toEqual(["created", "stale"]);
    await completeChild(2);
    const active = await claimParent();
    if (replies[0].status === "created") await single(active, "first");
    else await set(active, "second");
    expect((await queue.cancel(active.id)).status).toBe("cancel_requested");
    expect(await set(active, "new")).toMatchObject({ status: "stale" });
    expect((await admin.getChildLineage(active.id)).records).toHaveLength(1);
    expect(await readDependencyCounterDrift(pool)).toEqual([]);
  });

  it("keeps the earlier SQL error for a missing name and checks named members before enqueue", async () => {
    const parent = await start();
    const missingName = [{ request }];
    for (const version of [1, 2]) {
      await expect(
        pool.query(
          `SELECT status FROM workhorse.create_children_v${version}($1, 'worker', $2, $3::jsonb, 'settled')`,
          [parent.id, parent.fenceToken.toString(), JSON.stringify(missingName)],
        ),
      ).rejects.toMatchObject({ code: "23502" });
    }
    for (const children of [missingName, [{ name: "calculate" }]]) {
      await expect(set(parent, "first", "settled", children)).rejects.toMatchObject({
        code: "P0001",
      });
    }
    expect((await admin.getChildLineage(parent.id)).records).toEqual([]);
    expect(await queue.claim("child", { queue: "children" })).toBeNull();
  });

  it("counts children across rounds and refuses an empty or invalid join", async () => {
    const first = await start();
    await expect(set(first, "empty", "settled", [])).rejects.toThrow("at least one child");
    await expect(single(first, "")).rejects.toThrow("join_name");
    await expect(single(first, "x".repeat(201))).rejects.toThrow("join_name");
    await single(first, "start");
    await completeChild(1);
    const next = await claimParent();
    await single(next, "start");
    const children = Array.from({ length: 100 }, (_, index) => ({ name: String(index), request }));
    expect(await set(next, "too many", "settled", children)).toMatchObject({
      status: "limit_exceeded",
    });
    expect((await admin.getChildLineage(first.id)).records).toHaveLength(1);
    expect(await set(next, "fits", "settled", children.slice(1))).toMatchObject({
      status: "created",
    });
    expect((await admin.getChildLineage(first.id, 100)).records).toHaveLength(100);
  });

  it.each(["single", "set"])(
    "checks the parent result bound before accepting a %s",
    async (shape) => {
      const first = await start();
      await pool.query("UPDATE workhorse.task SET result_max_bytes = 5 WHERE id = $1", [first.id]);
      const join = (parent: ClaimedTask) =>
        shape === "single" ? single(parent, "amount") : set(parent, "amount");
      expect(await join(first)).toMatchObject({ status: "created" });
      await completeChild("123456");
      const next = await claimParent();
      expect(await join(next)).toMatchObject({ status: "result_too_large", result_limit_bytes: 5 });
      expect(await single(next, "new")).toMatchObject({ status: "conflict" });
      expect((await admin.getChildLineage(first.id)).records[0]?.joinedAt).toBeNull();
    },
  );

  it("settles an expired second round and retains earlier results while the next child runs", async () => {
    const first = await start();
    await single(first, "amount");
    await completeChild(1);
    const second = await claimParent();
    await single(second, "amount");
    const expired = [
      { name: member.name, request: { ...request, deadline: "2000-01-01T00:00:00Z" } },
    ];
    expect(await set(second, "expired", "settled", expired)).toMatchObject({ status: "created" });
    const third = await claimParent();
    await single(third, "amount");
    expect(await set(third, "expired", "settled", expired)).toMatchObject({
      results: { calculate: { status: "failed" } },
    });
    await single(third, "pending");
    expect(await prune()).toBe(0);
    expect((await admin.getChildLineage(first.id)).records).toHaveLength(3);
    expect(await readDependencyCounterDrift(pool)).toEqual([]);
  });
});
