import { describe, expect, it } from "vitest";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, adminAudit } = createIntegrationTestContext(import.meta.url);

async function activityTotals(groupBy: "worker" | "status", worker?: string) {
  const result = await pool.query<{
    activity: { groups: string[]; buckets: { counts: Record<string, number> }[] };
  }>("SELECT workhorse.dashboard_activity_v1($1::jsonb) AS activity", [
    JSON.stringify({ groupBy, worker }),
  ]);
  const { groups, buckets } = result.rows[0]!.activity;
  return Object.fromEntries(
    groups.map((group) => [
      group,
      buckets.reduce((sum, bucket) => sum + (bucket.counts[group] ?? 0), 0),
    ]),
  );
}

async function expectWorker(id: string, state: string, worker: string) {
  const input = JSON.stringify({ worker, count: "exact" });
  for (const procedure of ["dashboard_tasks_v1", "dashboard_tasks_cursor_v1"]) {
    const result = await pool.query<{ page: unknown }>(
      `SELECT workhorse.${procedure}($1::jsonb) AS page`,
      [input],
    );
    expect(result.rows[0]!.page).toMatchObject({
      total: 1,
      tasks: [{ id, state, lastWorkerId: worker }],
    });
  }
  expect(await activityTotals("status")).toEqual({ [state]: 1 });
  expect.soft(await activityTotals("status", worker), "worker filter").toEqual({ [state]: 1 });
  expect.soft(await activityTotals("worker"), "worker groups").toEqual({ [worker]: 1 });
}

describe("dashboard activity by worker", () => {
  it("skips wait and attempt scans without a worker filter or worker groups", async () => {
    await queue.enqueue("email", {}, { maxAttempts: 2 });
    const first = await queue.claim("worker-b");
    await queue.fail(first!, "worker-b", new Error("retry"), 0);
    const second = await queue.claim("worker-a");
    await queue.scheduleWait(second!, "worker-a", "pause", { durationMs: 60_000 });

    const client = await pool.connect();
    const scans = async () => {
      const result = await client.query<{ scans: number }>(
        `SELECT sum(seq_scan + COALESCE(idx_scan, 0))::integer AS scans
           FROM pg_stat_xact_user_tables
          WHERE relid = 'workhorse.task_wait'::regclass
             OR relid IN (SELECT relid FROM pg_partition_tree('workhorse.attempt_history'))`,
      );
      return result.rows[0]!.scans;
    };
    try {
      await client.query("BEGIN");
      const before = await scans();
      await client.query("SELECT workhorse.dashboard_activity_v1('{}'::jsonb)");
      await client.query(`SELECT workhorse.dashboard_activity_v1('{"groupBy":"status"}'::jsonb)`);
      expect(await scans()).toBe(before);
      await client.query(`SELECT workhorse.dashboard_activity_v1('{"groupBy":"worker"}'::jsonb)`);
      expect(await scans()).toBeGreaterThan(before);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("uses the most recent attempt while a retry is scheduled", async () => {
    const id = await queue.enqueue("email", {}, { maxAttempts: 3 });
    const first = await queue.claim("worker-b");
    expect(await queue.fail(first!, "worker-b", new Error("retry"), 0)).toBe("ready");
    const second = await queue.claim("worker-a");
    expect(await queue.fail(second!, "worker-a", new Error("retry"), 60_000)).toBe("scheduled");

    expect(await activityTotals("status", "worker-b")).toEqual({});
    await expectWorker(id, "scheduled", "worker-a");
  });

  it("uses the durable wait worker before the worker of an earlier attempt", async () => {
    const id = await queue.enqueue("email", {}, { maxAttempts: 2 });
    const first = await queue.claim("worker-b");
    await queue.scheduleWait(first!, "worker-b", "earlier", { wakeAt: new Date(0) });
    expect(await queue.fail(first!, "worker-b", new Error("retry"), 0)).toBe("ready");
    const second = await queue.claim("worker-a");
    const wait = await queue.scheduleWait(second!, "worker-a", "pause", { durationMs: 60_000 });
    expect(wait.status).toBe("scheduled");

    expect(await activityTotals("status", "worker-b")).toEqual({});
    await expectWorker(id, "scheduled", "worker-a");
  });

  it.each([false, true])(
    "uses the fast tier attempt while a retry is ready (recordAttempts: %s)",
    async (recordAttempts) => {
      const queueName = "fast-activity";
      await admin.setQueueTier(queueName, "fast", adminAudit("move to the fast tier"));
      await admin.setQueueHistory(queueName, { recordAttempts });
      const id = await queue.enqueue("email", {}, { queue: queueName, maxAttempts: 2 });
      const [first] = await queue.claimFast("worker-a", 1, { queue: queueName });
      expect(await queue.fail(first!, "worker-a", new Error("retry"), 0)).toBe("ready");

      await expectWorker(id, "ready", "worker-a");
      const [second] = await queue.claimFast("worker-b", 1, { queue: queueName });
      expect(await queue.complete(second!, "worker-b", {})).toBe(true);
      await expectWorker(id, "succeeded", "worker-b");
    },
  );

  it("uses the newest retained attempt even if later attempts are missing", async () => {
    const task = await pool.query<{ id: string }>(
      `INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
       VALUES ('default', 'email', '{}', 4) RETURNING id`,
    );
    const id = task.rows[0]!.id;
    await pool.query(
      `INSERT INTO workhorse.task_outcome(task_id, state, current_attempt, fence_token, run_at)
       VALUES ($1, 'succeeded', 4, 4, now())`,
      [id],
    );
    await pool.query(
      `INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at
       ) VALUES ($1, 2, 2, 'worker-a', 'retry', now(), now()),
                ($1, 1, 1, 'worker-b', 'retry', now(), now())`,
      [id],
    );

    expect(await activityTotals("status", "worker-b")).toEqual({});
    await expectWorker(id, "succeeded", "worker-a");
  });

  it("counts a task once before its first claim, during a retry, and after success", async () => {
    const id = await queue.enqueue("email", {}, { maxAttempts: 2 });
    expect(await activityTotals("worker")).toEqual({ unassigned: 1 });
    const first = await queue.claim("worker-a");
    expect(await queue.fail(first!, "worker-a", new Error("retry"), 0)).toBe("ready");
    const second = await queue.claim("worker-b");
    await expectWorker(id, "active", "worker-b");
    expect(await queue.complete(second!, "worker-b", {})).toBe(true);
    await expectWorker(id, "succeeded", "worker-b");
  });
});
