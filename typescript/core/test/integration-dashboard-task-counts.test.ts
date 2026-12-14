import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabaseTestHarness } from "./support/db.js";

const database = createDatabaseTestHarness(import.meta.url);
const readyTasks = 2000;
// The ready rows fill a few dozen heap pages. Probing both wait views once per ready row costs
// several index blocks each and exceeds this bound many times over.
const blockBound = 1000;

// Counts the blocks that one statement fetches from workhorse tables and indexes. EXPLAIN also
// counts catalog blocks. After DDL in another database resets the caches of a backend, the backend
// reads its catalogs again. In one CI run, this added over 2,000 blocks to a read with an unchanged
// plan (SM-1896). The per-relation counters exclude the catalogs. They count fetches, not only
// hits, so a block that shared buffers evicted still counts. Pending counters cannot flush between
// these reads, so the difference measures this statement.
async function workhorseBlocks(sql: string, values: unknown[] = []): Promise<number> {
  const blocks = `SELECT COALESCE(sum(pg_stat_get_xact_blocks_fetched(oid)), 0)::bigint AS blocks
                    FROM pg_class WHERE relnamespace = 'workhorse'::regnamespace`;
  const client = await database.pool.connect();
  try {
    await client.query("BEGIN");
    const before = await client.query<{ blocks: string }>(blocks);
    await client.query(sql, values);
    const after = await client.query<{ blocks: string }>(blocks);
    await client.query("COMMIT");
    return Number(after.rows[0]!.blocks) - Number(before.rows[0]!.blocks);
  } finally {
    client.release();
  }
}

async function waitingCount(): Promise<number> {
  const result = await database.pool.query<{ counts: { waiting: number } }>(
    "SELECT workhorse.dashboard_task_counts_v1('{}'::jsonb) AS counts",
  );
  return result.rows[0]!.counts.waiting;
}

async function expectAdaptiveCounts(accuracy: "estimate" | "lowerBound"): Promise<void> {
  const result = await database.pool.query<{ counts: { all: number; completed: number } }>(
    "SELECT workhorse.dashboard_task_counts_v1('{}'::jsonb) AS counts",
  );
  const counts = result.rows[0]!.counts;
  expect(counts).toMatchObject({
    all: counts.completed + readyTasks + 6,
    waiting: 5,
    discarded: 0,
    canceled: 0,
    retried: 0,
    countAccuracy: { completed: accuracy, all: accuracy },
  });
  expect(counts.completed).toBeGreaterThanOrEqual(1001);
  expect(counts.completed === 1001).toBe(accuracy === "lowerBound");
  expect(
    await workhorseBlocks("SELECT workhorse.dashboard_task_counts_v1('{}'::jsonb)"),
  ).toBeLessThan(blockBound);
  const health = await database.pool.query<{ health: unknown }>(
    "SELECT workhorse.queue_health_v1() AS health",
  );
  const input = JSON.stringify({ health: health.rows[0]!.health });
  const queueResult = await database.pool.query<{
    queues: { queues: { queue: string; terminalCountsApproximate: boolean }[] };
  }>("SELECT workhorse.dashboard_queues_v1($1::jsonb) AS queues", [input]);
  const queues = queueResult.rows[0]!.queues.queues;
  expect(queues.map((queue) => queue.queue)).toEqual(["dashboard-counts", "dashboard-counts-bulk"]);
  expect(queues).toMatchObject([
    { succeeded: 0, failed: 0, canceled: 0, terminalCountsApproximate: false },
    {
      failed: 0,
      canceled: 0,
      terminalCountsApproximate: true,
      countAccuracy: { succeeded: accuracy },
    },
  ]);
  expect(
    await workhorseBlocks("SELECT workhorse.dashboard_queues_v1($1::jsonb)", [input]),
  ).toBeLessThan(blockBound);
}

describe("dashboard task counts", () => {
  beforeAll(async () => {
    await database.setup();
    // Autovacuum stays off for task, so only an explicit ANALYZE changes its statistics.
    await database.pool.query("ALTER TABLE workhorse.task SET (autovacuum_enabled = false)");
    await database.pool.query(
      "ALTER TABLE workhorse.task_outcome SET (autovacuum_enabled = false)",
    );
    await database.pool.query(
      `INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts)
       SELECT md5('counts-' || i)::uuid, 'dashboard-counts', 'dashboard.counts', '{}'::jsonb, 1
         FROM generate_series(1, $1 + 6) AS series(i)`,
      [readyTasks],
    );
    // Rows 1..N are ready. Rows N+1..N+3 wait for a signal, N+4..N+5 wait for a person, and
    // N+6 names a wait whose signal was already delivered, so it is scheduled but not waiting.
    await database.pool.query(
      `INSERT INTO workhorse.task_runtime(
         task_id, queue_name, state, run_at, ready_at, sequence, wait_name, attempt_started_at
       )
       SELECT md5('counts-' || i)::uuid, 'dashboard-counts',
              CASE WHEN i <= $1 THEN 'ready' ELSE 'scheduled' END,
              CASE WHEN i <= $1 THEN clock_timestamp()
                   ELSE clock_timestamp() + interval '1 hour' END,
              CASE WHEN i <= $1 THEN clock_timestamp() END,
              CASE WHEN i <= $1 THEN i END,
              CASE WHEN i > $1 THEN 'counts-wait' END,
              CASE WHEN i > $1 THEN clock_timestamp() END
         FROM generate_series(1, $1 + 6) AS series(i)`,
      [readyTasks],
    );
    await database.pool.query(
      `INSERT INTO workhorse.task_signal_wait(
         task_id, signal_name, attempt, fence_token, worker_id, claimed_at, timeout_at
       )
       SELECT md5('counts-' || i)::uuid, 'counts-wait', 1, 1, 'counts-worker',
              clock_timestamp(), clock_timestamp() + interval '1 day'
         FROM generate_series($1 + 1, $1 + 3) AS series(i)`,
      [readyTasks],
    );
    await database.pool.query(
      `INSERT INTO workhorse.task_signal_wait(
         task_id, signal_name, attempt, fence_token, worker_id, claimed_at, timeout_at,
         payload, idempotency_key_hash, request_fingerprint, delivered_by, delivered_at
       )
       VALUES (md5('counts-' || ($1 + 6))::uuid, 'counts-wait', 1, 1, 'counts-worker',
               clock_timestamp(), clock_timestamp() + interval '1 day',
               '{}'::jsonb, sha256('delivered'::bytea), '{}'::jsonb, 'counts-test',
               clock_timestamp())`,
      [readyTasks],
    );
    await database.pool.query(
      `INSERT INTO workhorse.task_human_wait(
         task_id, token_name, context, attempt, fence_token, worker_id, claimed_at, timeout_at
       )
       SELECT md5('counts-' || i)::uuid, 'counts-wait', '{}'::jsonb, 1, 1, 'counts-worker',
              clock_timestamp(), clock_timestamp() + interval '1 day'
         FROM generate_series($1 + 4, $1 + 5) AS series(i)`,
      [readyTasks],
    );
    await database.pool.query(
      `ANALYZE workhorse.task;
       ANALYZE workhorse.task_runtime;
       ANALYZE workhorse.task_signal_wait;
       ANALYZE workhorse.task_human_wait;`,
    );
  });

  afterAll(async () => database.teardown());

  it("disables JIT for the counts read", async () => {
    const result = await database.pool.query<{ proconfig: string[] | null }>(
      `SELECT routine.proconfig
         FROM pg_proc routine
         JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
        WHERE namespace.nspname = 'workhorse' AND routine.proname = 'dashboard_task_counts_v1'`,
    );

    expect(result.rows).toEqual([{ proconfig: ["jit=off"] }]);
  });

  it("probes the wait views only for scheduled rows that name a wait", async () => {
    expect(await waitingCount()).toBe(5);
    expect(
      await workhorseBlocks("SELECT workhorse.dashboard_task_counts_v1('{}'::jsonb)"),
    ).toBeLessThan(blockBound);
    // Activity evaluates the wait probe only for the waiting filter, so the difference between
    // the two filters is what the probe costs.
    const activityAll = await workhorseBlocks(
      "SELECT workhorse.dashboard_activity_v1('{}'::jsonb)",
    );
    const activityWaiting = await workhorseBlocks(
      `SELECT workhorse.dashboard_activity_v1('{"filter":"waiting"}'::jsonb)`,
    );
    expect(activityWaiting - activityAll).toBeLessThan(blockBound);
  });

  it("counts rare outcomes across tiers and qualifies only counts over the cap", async () => {
    // Past the estimate threshold, the read counts live rows from task_runtime alone. The statistics
    // still describe the 2,006 rows that beforeAll analyzed. The bulk tasks succeeded, so an exact
    // Queues read would join 50,000 outcomes to their tasks.
    await database.pool.query(
      `WITH bulk AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT 'dashboard-counts-bulk', 'dashboard.counts', '{}'::jsonb, 1
           FROM generate_series(1, 50000)
         RETURNING id
       )
       INSERT INTO workhorse.task_outcome(task_id, state, current_attempt, fence_token, run_at)
       SELECT id, 'succeeded', 1, 1, clock_timestamp() FROM bulk`,
    );

    // The estimate scales the stale rows per page by the current number of pages.
    const stale = await database.pool.query<{ reltuples: number; estimate: string }>(
      `SELECT class.reltuples, estimate.estimate::text AS estimate
         FROM pg_class class, workhorse.dashboard_task_estimate_v1() estimate
        WHERE class.oid = 'workhorse.task'::regclass`,
    );
    expect(stale.rows[0]!.reltuples).toBe(readyTasks + 6);
    expect(Number(stale.rows[0]!.estimate)).toBeGreaterThanOrEqual(50000);
    await expectAdaptiveCounts("lowerBound");

    await database.pool.query("ANALYZE workhorse.task; ANALYZE workhorse.task_outcome");
    await expectAdaptiveCounts("estimate");

    await database.pool.query(`
      UPDATE workhorse.task_runtime SET current_attempt = 2 WHERE task_id = md5('counts-1')::uuid;
      WITH tasks AS (
        INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
        VALUES ('dashboard-counts-bulk', 'failed', '{}', 1), ('dashboard-counts-bulk', 'canceled', '{}', 1)
        RETURNING id, queue_name, task_type
      )
      INSERT INTO workhorse.fast_task_outcome(task_id, queue_name, task_type, state, attempt, error, enqueued_at, closed_as)
      SELECT id, queue_name, task_type, task_type, 1, '{}', now(), CASE WHEN task_type = 'canceled' THEN 'canceled' END FROM tasks`);
    const read = async () =>
      (
        await database.pool.query(`SELECT workhorse.dashboard_task_counts_v1('{}') AS counts,
      workhorse.dashboard_queues_v1('{"health":{}}')->'queues'->1 AS queue`)
      ).rows[0];
    const single = await read();
    expect(single.counts).toMatchObject({ discarded: 1, canceled: 1, retried: 1 });
    expect(single.queue).toMatchObject({ failed: 1, canceled: 1 });
    await database.pool.query(`
      UPDATE workhorse.task_outcome SET state = 'failed', current_attempt = 2, error = '{}'
       WHERE task_id IN (SELECT task_id FROM workhorse.task_outcome LIMIT 999)`);
    const exact = await read();
    expect(exact.counts).toMatchObject({ discarded: 1000, canceled: 1, retried: 1000 });
    expect(exact.queue).toMatchObject({ failed: 1000, canceled: 1 });
    expect(exact.queue.countAccuracy).toEqual({ succeeded: "lowerBound" });
    await database.pool.query(
      `UPDATE workhorse.fast_task_outcome SET state='failed', closed_as=NULL, attempt=2 WHERE state='canceled'`,
    );
    const capped = await read();
    expect(capped.counts).toMatchObject({
      discarded: 1001,
      canceled: 0,
      retried: 1001,
      countAccuracy: { discarded: "lowerBound" },
    });
    expect(capped.counts.countAccuracy.retried).toBeUndefined();
    expect(capped.queue).toMatchObject({
      failed: 1001,
      canceled: 0,
      countAccuracy: { failed: "lowerBound" },
    });
    await database.pool.query(`UPDATE workhorse.fast_task_outcome SET attempt = 2`);
    const retries = await read();
    expect(retries.counts).toMatchObject({
      retried: 1002,
      countAccuracy: { retried: "lowerBound" },
    });
    await database.pool.query(`ANALYZE workhorse.fast_task_outcome`);
    const underestimated = await read();
    expect(underestimated.counts.discarded).toBeGreaterThanOrEqual(1001);
    expect(underestimated.queue.failed).toBeGreaterThanOrEqual(1001);
    expect(underestimated.queue.countAccuracy.failed).toBe("estimate");
  });

  it("estimates from the column widths when no stored density exists", async () => {
    // An ANALYZE of an empty table stores 0 rows on 0 pages, so the rows per page are unknown.
    await database.pool.query("TRUNCATE workhorse.task CASCADE");
    await database.pool.query("ANALYZE workhorse.task");
    await database.pool.query(
      `INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
       SELECT 'dashboard-counts-bulk', 'dashboard.counts', '{}'::jsonb, 1
         FROM generate_series(1, 20000)`,
    );

    const stored = await database.pool.query<{
      reltuples: number;
      relpages: number;
      estimate: string;
    }>(
      `SELECT class.reltuples, class.relpages, estimate.estimate::text AS estimate
         FROM pg_class class, workhorse.dashboard_task_estimate_v1() estimate
        WHERE class.oid = 'workhorse.task'::regclass`,
    );
    const plan = await database.pool.query<{ "QUERY PLAN": [{ Plan: { "Plan Rows": number } }] }>(
      "EXPLAIN (FORMAT JSON) SELECT 1 FROM workhorse.task",
    );
    expect(stored.rows[0]).toMatchObject({ reltuples: 0, relpages: 0 });
    expect(Number(stored.rows[0]!.estimate)).toBe(plan.rows[0]!["QUERY PLAN"][0].Plan["Plan Rows"]);
  });

  it("estimates from the column widths after a DELETE of every task", async () => {
    // An ANALYZE after the DELETE stores 0 rows on the old pages. A refill adds pages, and a stored
    // density of 0 would keep the estimate at 0.
    await database.pool.query("TRUNCATE workhorse.task CASCADE");
    await database.pool.query(
      `INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
       SELECT 'dashboard-counts-bulk', 'dashboard.counts', '{}'::jsonb, 1
         FROM generate_series(1, 10)`,
    );
    await database.pool.query("DELETE FROM workhorse.task");
    await database.pool.query("ANALYZE workhorse.task");
    // The estimate reads the page count and the stored column widths, not the rows. The stored
    // widths describe the narrow payloads that the earlier ANALYZE sampled. They give 25 rows for
    // each page, so the estimate passes 50,000 at 2,000 pages. A payload of 1,500 bytes keeps each
    // row below the TOAST threshold, so 4 rows fill a page, and 12,000 rows add 3,000 pages. Narrow
    // rows need about 150,000 rows for the same pages (SM-2057). After the ANALYZE, the planner
    // also thinks that the task table is empty. Thus the foreign key check of each task_query row
    // can scan all of task_created_retention_idx. When it does, the time of the refill grows with
    // the square of its rows.
    await database.pool.query(
      `INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
       SELECT 'dashboard-counts-bulk', 'dashboard.counts',
              jsonb_build_object('padding', repeat('x', 1500)), 1
         FROM generate_series(1, 12000)`,
    );

    const stored = await database.pool.query<{
      reltuples: number;
      relpages: number;
      estimate: string;
    }>(
      `SELECT class.reltuples, class.relpages, estimate.estimate::text AS estimate
         FROM pg_class class, workhorse.dashboard_task_estimate_v1() estimate
        WHERE class.oid = 'workhorse.task'::regclass`,
    );
    expect(stored.rows[0]!.reltuples).toBe(0);
    expect(stored.rows[0]!.relpages).toBeGreaterThan(0);
    expect(Number(stored.rows[0]!.estimate)).toBeGreaterThanOrEqual(50000);
    const counts = await database.pool.query<{ counts: { all: number } }>(
      "SELECT workhorse.dashboard_task_counts_v1('{}'::jsonb) AS counts",
    );
    expect(counts.rows[0]!.counts.all).toBe(0);
  });
});
