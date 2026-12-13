import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  DashboardTaskDetail,
  DashboardTaskFeatureHints,
  DashboardTasksCursorPage,
  DashboardTasksPage,
} from "../../dashboard-server/src/wire.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { admin, adminAudit, pool, queue } = createIntegrationTestContext(import.meta.url);

async function pages(input: object) {
  const result = await pool.query<{
    offset_page: DashboardTasksPage;
    cursor_page: DashboardTasksCursorPage;
  }>(
    `SELECT workhorse.dashboard_tasks_v1($1::jsonb) AS offset_page,
            workhorse.dashboard_tasks_cursor_v1($1::jsonb) AS cursor_page`,
    [JSON.stringify(input)],
  );
  return result.rows[0]!;
}

async function detail(id: string, client: Pick<typeof pool, "query"> = pool) {
  const result = await client.query<{ detail: DashboardTaskDetail | null }>(
    "SELECT workhorse.dashboard_task_detail_v1($1::jsonb) AS detail",
    [JSON.stringify({ id })],
  );
  return result.rows[0]!.detail;
}

async function expectHints(id: string, expected: DashboardTaskFeatureHints) {
  const { offset_page, cursor_page } = await pages({ search: id });
  for (const page of [offset_page, cursor_page]) {
    expect(page.tasks).toHaveLength(1);
    expect(page.tasks[0]).toMatchObject({ id, enqueueMode: expected.enqueueMode ?? null });
    expect(page.tasks[0]!.featureHints).toStrictEqual(expected);
  }
  const task = await detail(id);
  expect(task?.featureHints).toStrictEqual(expected);
  return task!;
}

describe("dashboard task feature hints", () => {
  it("separates task settings from live queue, key and budget limits", async () => {
    const deadline = new Date(Date.now() + 3_600_000);
    const id = await queue.enqueue(
      "send",
      { private: "payload" },
      {
        deadline,
        executionTimeoutMs: 12_345,
        concurrencyKey: "private-customer",
        budget: "outbound",
        budgetCost: 3,
      },
    );
    const claimed = await queue.claim("sender");
    expect(claimed?.id).toBe(id);
    const unkeyed = await queue.enqueue("send", null);
    await queue.syncConcurrencyPolicies("mail", [
      { queue: "default", maxActive: 8, maxActivePerKey: 2 },
    ]);
    await queue.syncRateLimitPolicies("mail", [
      {
        queue: "default",
        rate: { limit: 10, intervalMs: 2_000, burst: 20 },
        perKey: { limit: 3, intervalMs: 1_000, burst: 4 },
      },
    ]);
    await queue.syncBudgets("mail", [
      {
        name: "outbound",
        maxActive: 6,
        rate: { limit: 7, intervalMs: 4_000, burst: 11 },
      },
    ]);
    await admin.pauseQueue("default", adminAudit());
    const cooldown = await pool.query<{ cooldown_until: Date }>(SQL_STATEMENTS.cooldown_v1, [
      id,
      "sender",
      claimed!.fenceToken.toString(),
      "outbound",
      60_000,
    ]);
    const settings = {
      deadlineAt: deadline.toISOString(),
      executionTimeoutMs: 12_345,
      hasConcurrencyKey: true,
      budgetName: "outbound",
      budgetCost: 3,
    };
    const limits = {
      queuePaused: true,
      queueMaxActive: 8,
      queueRateLimit: 10,
      queueRateIntervalMs: 2_000,
      queueBurst: 20,
    };
    await expectHints(unkeyed, limits);
    await expectHints(id, {
      ...settings,
      ...limits,
      queueMaxActivePerKey: 2,
      keyRateLimit: 3,
      keyRateIntervalMs: 1_000,
      keyBurst: 4,
      budgetMaxActive: 6,
      budgetRateLimit: 7,
      budgetRateIntervalMs: 4_000,
      budgetBurst: 11,
      cooldownUntil: cooldown.rows[0]!.cooldown_until.toISOString(),
    });
    expect(await queue.complete(claimed!, "sender", null)).toBe(true);
    await expectHints(id, settings);
  });

  it("shows only the current checkpoint permit and keeps the claim budget separate", async () => {
    await queue.syncBudgets("mail", [
      { name: "provider", rate: { limit: 1, intervalMs: 60_000, burst: 5 } },
    ]);
    const id = await queue.enqueue("send", null, { budget: "outbound" });
    const claimed = await queue.claim("sender");
    const owner = [id, "sender", claimed!.fenceToken.toString()];
    await pool.query(SQL_STATEMENTS.cooldown_v1, [...owner, "provider", 60_000]);
    await pool.query(SQL_STATEMENTS.checkpoint_permit_v1, [
      ...owner,
      "deliver",
      "a".repeat(64),
      "provider",
      3,
      true,
    ]);
    const permit = await pool.query<{ wake_at: Date }>(
      "SELECT wake_at FROM workhorse.task_permit_suspension WHERE task_id = $1",
      [id],
    );
    expect(permit.rows).toHaveLength(1);
    await expectHints(id, {
      budgetName: "outbound",
      budgetCost: 1,
      permitName: "deliver",
      permitBudget: "provider",
      permitCost: 3,
      permitWakeAt: permit.rows[0]!.wake_at.toISOString(),
    });
  });

  it("reports retained membership, schedule, child edges, checkpoints and prerequisites", async () => {
    const parent = await queue.enqueue("parent", null);
    const claimed = await queue.claim("worker");
    await queue.saveCheckpoint(claimed!, "worker", "step", { secret: "hidden" });
    await queue.createChildren(claimed!, "worker", [{ name: "one", type: "child", payload: null }]);
    const child = await queue.claim("child-worker");
    await expectHints(parent, { hasCheckpoints: true, hasChildren: true, hasDependencies: true });
    await expectHints(child!.id, { isChild: true });
    const group = await queue.createTaskGroup();
    const [member] = await queue.addToTaskGroup(group.id, [
      { type: "send", payload: null, options: { prerequisiteTaskId: parent } },
    ]);
    await expectHints(member!.taskId, { groupId: group.id, hasDependencies: true });
    await queue.syncSchedules("mail", [
      { name: "daily", schedule: "0 0 * * *", task: { type: "send", payload: null } },
    ]);
    const scheduled = await queue.fireSchedule("mail", "daily", 1n, new Date());
    expect(scheduled).not.toBeNull();
    await expectHints(scheduled!, { scheduleNamespace: "mail", scheduleName: "daily" });
  });

  it("keeps accepted enqueue settings on the correct page after key retention ends", async () => {
    const first = await queue.enqueue("first", null, {
      priority: 3,
      debounce: { key: "private-a", windowMs: 40_000, schedule: "preserve" },
    });
    const second = await queue.enqueue("second", null, {
      priority: 2,
      throttle: { key: "private-b", windowMs: 50_000 },
    });
    const third = await queue.enqueue("third", null, {
      priority: 1,
      idempotency: { key: "private-c", ttlMs: 60_000 },
    });
    await pool.query("DELETE FROM workhorse.enqueue_idempotency");
    const input = { sort: "priority", pageSize: 1, count: "exact" };
    const start = await pages(input);
    expect(start.cursor_page.tasks[0]!.id).toBe(first);
    const next = await pages({ ...input, cursor: start.cursor_page.nextCursor, page: 2 });
    for (const page of [next.offset_page, next.cursor_page]) {
      expect(page.total).toBe(3);
      expect(page.tasks.map((task) => task.id)).toEqual([second]);
      expect(page.tasks[0]!.featureHints).toStrictEqual({
        enqueueMode: "throttle",
        enqueueWindowMs: 50_000,
      });
    }
    await expectHints(first, {
      enqueueMode: "debounce",
      enqueueWindowMs: 40_000,
      debounceSchedule: "preserve",
    });
    await expectHints(second, { enqueueMode: "throttle", enqueueWindowMs: 50_000 });
    await expectHints(third, { enqueueMode: "idempotency", enqueueWindowMs: 60_000 });
  });

  it("uses the retained fast mode instead of treating every fast key as idempotency", async () => {
    await admin.setQueueTier("fast", "fast", adminAudit());
    const id = await queue.enqueue("send", null, {
      queue: "fast",
      throttle: { key: "private", windowMs: 60_000 },
    });
    const task = await expectHints(id, { enqueueMode: "throttle" });
    expect(task.events).toMatchObject([
      { type: "enqueued", details: { tier: "fast", idempotency: expect.any(Object) } },
    ]);
    await pool.query("DELETE FROM workhorse.enqueue_idempotency");
    await expectHints(id, {});
  });

  it.each(["throttle", "idempotency"] as const)(
    "keeps the retained fast %s mode when claims displace the enqueue from detail",
    async (mode) => {
      await admin.setQueueTier("fast", "fast", adminAudit());
      await admin.setQueueHistory("fast", { recordClaims: true });
      const id = await queue.enqueue("send", null, {
        queue: "fast",
        ...(mode === "throttle"
          ? { throttle: { key: "private", windowMs: 60_000 } }
          : { idempotency: { key: "private", ttlMs: 60_000 } }),
      });
      const first = await queue.claim("sender", { queue: "fast" });
      expect(await queue.releaseOwned(first!, "sender")).toBe("released");
      const second = await queue.claim("sender", { queue: "fast" });
      expect(second?.id).toBe(id);
      if (mode === "idempotency") {
        await queue.complete(second!, "sender", null);
        await admin.setQueueTier("fast", "full", adminAudit());
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`CREATE OR REPLACE FUNCTION workhorse.dashboard_task_event_limit_v1()
          RETURNS integer LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT 1 $$`);
        const task = await detail(id, client);
        expect(task?.identity.state).toBe(mode === "idempotency" ? "succeeded" : "active");
        expect(task?.truncated.events).toBe(true);
        expect(task?.events.map((event) => event.type)).not.toContain("enqueued");
        expect(task?.featureHints).toStrictEqual({ enqueueMode: mode });
        await client.query("DELETE FROM workhorse.enqueue_idempotency WHERE task_id = $1", [id]);
        expect((await detail(id, client))?.featureHints).toStrictEqual({});
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );

  it("checks only the last ten events for active list rows and keeps batch history in detail", async () => {
    await queue.enqueue("send", null);
    await queue.enqueue("send", null);
    await queue.enqueue("send", null);
    const tasks = await queue.claimMany("sender", 3);
    const batchId = randomUUID();
    await queue.recordBatchDispatch({ batchId, tasks, workerId: "sender" });
    const active = tasks[0]!;
    const finished = tasks[1]!;
    const retry = tasks[2]!;
    expect(await queue.complete(finished, "sender", null)).toBe(true);
    expect(await queue.fail(retry, "sender", new Error("retry"), 0)).toBe("ready");
    for (const task of [finished, retry]) {
      const history = await expectHints(task.id, {});
      expect(history.batchExecutions).toMatchObject([{ id: batchId }]);
    }
    const append = (count: number) =>
      pool.query(
        `INSERT INTO workhorse.task_event(task_id, event_type)
         SELECT $1, 'progress' FROM generate_series(1, $2::integer)`,
        [active.id, count],
      );
    await append(9);
    const { offset_page, cursor_page } = await pages({ search: active.id });
    for (const page of [offset_page, cursor_page]) {
      expect(page.tasks[0]!.featureHints).toStrictEqual({ hasBatch: true });
    }
    const history = await detail(active.id);
    expect(history?.featureHints).toStrictEqual({});
    expect(history?.batchExecutions).toMatchObject([{ id: batchId }]);
    await append(1);
    await expectHints(active.id, {});
  });

  it("reads at most ten events from either end of a long history with a generic plan", async () => {
    const id = randomUUID();
    const client = await pool.connect();
    const reads = async () => {
      const result = await client.query<{ rows: number }>(
        `SELECT sum(seq_tup_read + COALESCE(idx_tup_fetch, 0))::integer AS rows
           FROM pg_stat_xact_user_tables
           JOIN pg_partition_tree('workhorse.task_event') USING (relid)
          WHERE isleaf`,
      );
      return result.rows[0]!.rows;
    };
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL plan_cache_mode = force_generic_plan");
      await client.query(
        `INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts)
         VALUES ($1, 'default', 'send', '{}', 1)`,
        [id],
      );
      await client.query(
        `INSERT INTO workhorse.task_event(task_id, event_type, occurred_at)
         SELECT $1, 'progress', statement_timestamp() FROM generate_series(1, 200)`,
        [id],
      );
      await client.query("ANALYZE workhorse.task_event");
      const before = await reads();
      await client.query(
        `SELECT workhorse.dashboard_task_live_hints_v1(id, created_at, queue_name, false, NULL)
           FROM workhorse.task WHERE id = $1`,
        [id],
      );
      const afterBatch = await reads();
      expect(afterBatch - before).toBe(10);
      const initial = await client.query(
        `SELECT workhorse.dashboard_initial_enqueue_v1(id, created_at) AS details
           FROM workhorse.task WHERE id = $1`,
        [id],
      );
      expect(initial.rows).toEqual([{ details: null }]);
      expect((await reads()) - afterBatch).toBe(10);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("keeps initial enqueue settings when detail truncates", async () => {
    const id = await queue.enqueue("send", null, {
      debounce: { key: "private", windowMs: 45_000, schedule: "reset" },
    });
    const accepted = {
      enqueueMode: "debounce",
      enqueueWindowMs: 45_000,
      debounceSchedule: "reset",
    } as const;
    await pool.query(
      `INSERT INTO workhorse.task_event(task_id, event_type, details)
       SELECT $1, 'progress', '{"throttle":{"window_ms":42}}'
         FROM generate_series(1, workhorse.dashboard_task_event_limit_v1() + 1)`,
      [id],
    );
    const task = await expectHints(id, accepted);
    expect(task.truncated.events).toBe(true);
  });

  it("does not infer hints from names, tags, payloads, or untrusted event values", async () => {
    const id = await queue.enqueue(
      "batch_dispatched",
      { budgetName: "secret", hasChildren: true },
      { tags: ["debounce", "checkpoint"] },
    );
    await pool.query(
      `INSERT INTO workhorse.task_event(task_id, event_type, details)
      VALUES ($1, 'progress', '{"debounce":{},"hasBatch":true,"secret":"private"}')`,
      [id],
    );
    await expectHints(id, {});
    await pool.query(
      `UPDATE workhorse.task_event SET details = '{"debounce":{"window_ms":"secret","schedule":"private"}}'
      WHERE task_id = $1 AND event_type = 'enqueued'`,
      [id],
    );
    await expectHints(id, { enqueueMode: "debounce" });
    expect(await detail(randomUUID())).toBeNull();
  });
});
