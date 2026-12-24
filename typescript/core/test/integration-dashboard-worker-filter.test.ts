import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardTasksCursorPage } from "../../dashboard-server/src/wire.js";
import { createDatabaseTestHarness } from "./support/db.js";

const database = createDatabaseTestHarness(import.meta.url);
const seededTasks = 20_000;

async function page(input: object): Promise<DashboardTasksCursorPage> {
  const result = await database.pool.query<{ result: DashboardTasksCursorPage }>(
    "SELECT workhorse.dashboard_tasks_cursor_v1($1::jsonb) AS result",
    [JSON.stringify({ pageSize: 25, ...input })],
  );
  return result.rows[0]!.result;
}

/** The blocks that the procedure reads, with the statements that it executes. */
async function blocksRead(input: object): Promise<number> {
  const plan = await database.pool.query<{
    "QUERY PLAN": Array<{ Plan: { "Shared Hit Blocks": number; "Shared Read Blocks": number } }>;
  }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
     SELECT workhorse.dashboard_tasks_cursor_v1($1::jsonb)`,
    [JSON.stringify({ pageSize: 25, ...input })],
  );
  const root = plan.rows[0]!["QUERY PLAN"][0]!.Plan;
  return root["Shared Hit Blocks"] + root["Shared Read Blocks"];
}

/** Each matching task from a full read, in the order of the listing. */
async function expectedIds(worker: string, order = "updated_at DESC, id DESC"): Promise<string[]> {
  const result = await database.pool.query<{ id: string }>(
    `SELECT id FROM (
       SELECT position.task_id AS id, position.updated_at, task.priority,
              COALESCE(position.worker_id,
                (SELECT wait.worker_id FROM workhorse.dashboard_task_wait_v1 wait
                  WHERE wait.task_id = position.task_id AND wait.wait_name = position.wait_name),
                (SELECT history.worker_id FROM workhorse.dashboard_attempt_history_v1 history
                  WHERE history.task_id = position.task_id
                  ORDER BY history.attempt DESC LIMIT 1)) AS worker
         FROM (SELECT task_id, updated_at, worker_id, wait_name
                 FROM workhorse.dashboard_task_runtime_v1
               UNION ALL
               SELECT task_id, updated_at, NULL, NULL
                 FROM workhorse.dashboard_task_outcome_v1) position
         JOIN workhorse.task task ON task.id = position.task_id
     ) listed WHERE worker = $1 ORDER BY ${order}`,
    [worker],
  );
  return result.rows.map((row) => row.id);
}

async function walk(input: object): Promise<string[]> {
  const ids: string[] = [];
  let cursor: DashboardTasksCursorPage["nextCursor"] = null;
  do {
    const current: DashboardTasksCursorPage = await page({ ...input, cursor });
    ids.push(...current.tasks.map((task) => task.id));
    cursor = current.nextCursor;
  } while (cursor && ids.length < 1_000);
  return ids;
}

describe("dashboard worker filter", () => {
  beforeAll(async () => {
    await database.setup();
    // Task n closed n seconds ago. The departed worker ran only the 60 oldest tasks. The sparse
    // worker ran one task in 400, so its tasks lie on both sides of the recent window.
    // One simple query keeps the temporary table on one connection.
    await database.pool.query(`
      CREATE TEMPORARY TABLE seeded AS
        SELECT n, gen_random_uuid() AS id, statement_timestamp() - n * interval '1 second' AS at,
               CASE WHEN n > ${seededTasks} - 60 THEN 'departed'
                    WHEN n % 400 = 0 THEN 'sparse' ELSE 'busy' END AS worker
          FROM generate_series(1, ${seededTasks}) n;
      INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts, priority, created_at)
        SELECT id, 'workers', 'worker.test', '{}', 3, n % 3, at FROM seeded;
      INSERT INTO workhorse.task_outcome(task_id, state, current_attempt, fence_token, run_at,
        result, finished_at, history_through_at, updated_at)
        SELECT id, 'succeeded', 1, 1, at, '{}', at, at, at FROM seeded;
      INSERT INTO workhorse.attempt_history(task_id, attempt, fence_token, worker_id, outcome,
        started_at, claimed_at, finished_at, occurred_at)
        SELECT id, 1, 1, worker, 'succeeded', at, at, at, at FROM seeded;
      -- Another worker closed the last attempt of two tasks, so the filter must not list them.
      INSERT INTO workhorse.attempt_history(task_id, attempt, fence_token, worker_id, outcome,
        started_at, claimed_at, finished_at, occurred_at)
        SELECT id, 2, 2, 'busy', 'succeeded', at, at, at, at FROM seeded WHERE n IN (19950, 19960);
      DROP TABLE seeded;
      ANALYZE workhorse.task; ANALYZE workhorse.task_query; ANALYZE workhorse.task_outcome;
      ANALYZE workhorse.attempt_history; ANALYZE workhorse.fast_task_runtime;
      ANALYZE workhorse.fast_task_outcome; ANALYZE workhorse.task_runtime;
    `);
  });
  afterAll(async () => database.teardown());

  it("lists the tasks of a worker that left long ago without a lookup for each task", async () => {
    const expected = await expectedIds("departed");
    expect(expected).toHaveLength(58);
    expect(await walk({ worker: "departed" })).toEqual(expected);
    // A lookup for each retained task reads more than three blocks for each one.
    expect(await blocksRead({ worker: "departed", sort: "priority" })).toBeLessThan(seededTasks);
  });

  it("returns an empty page for an unknown worker without a lookup for each task", async () => {
    expect(await page({ worker: "unknown", count: "exact" })).toMatchObject({
      total: 0,
      tasks: [],
      nextCursor: null,
      previousCursor: null,
    });
    expect(await blocksRead({ worker: "unknown", sort: "priority" })).toBeLessThan(3_000);
  });

  it("bounds the recent window for an unknown worker", async () => {
    const priority = await blocksRead({ worker: "unknown", sort: "priority" });
    const updated = await blocksRead({ worker: "unknown" });
    const busy = await blocksRead({ worker: "busy" });
    expect(updated).toBeGreaterThan(priority);
    // The window holds one quarter of the seeded tasks.
    expect(updated).toBeLessThan(seededTasks * 4);
    expect(busy).toBeLessThan(5_000);
  });

  it.each(["updated", "priority"])(
    "walks a sparse worker across the recent window in %s order",
    async (sort) => {
      const order =
        sort === "priority"
          ? "priority DESC, updated_at DESC, id DESC"
          : "updated_at DESC, id DESC";
      const expected = await expectedIds("sparse", order);
      expect(expected.length).toBeGreaterThan(40);
      expect(await walk({ worker: "sparse", sort })).toEqual(expected);
      const first = await page({ worker: "sparse", sort });
      const second = await page({ worker: "sparse", sort, cursor: first.nextCursor });
      const back = await page({
        worker: "sparse",
        sort,
        cursor: second.previousCursor,
        direction: "previous",
      });
      expect(back.tasks.map((task) => task.id)).toEqual(first.tasks.map((task) => task.id));
      expect(back.previousCursor).toBeNull();
      expect((await page({ worker: "sparse", sort, count: "exact" })).total).toBe(expected.length);
    },
  );

  it("combines the worker with the other filters", async () => {
    const expected = await expectedIds("departed");
    expect(await walk({ worker: "departed", queue: "workers" })).toEqual(expected);
    expect(await walk({ worker: "departed", taskType: "worker.test" })).toEqual(expected);
    expect(await walk({ worker: "departed", filter: "completed" })).toEqual(expected);
    expect(await walk({ worker: "departed", filter: "discarded" })).toEqual([]);
    expect(await walk({ worker: "departed", queue: "absent" })).toEqual([]);
  });

  it("finds the worker of live, waiting and fast-tier tasks", async () => {
    await database.pool.query(`
      CREATE TEMPORARY TABLE mixed AS
        SELECT kind, gen_random_uuid() AS id, statement_timestamp() - interval '1 day' AS at
          FROM unnest(ARRAY['active', 'waiting', 'fast-active', 'fast-closed', 'fast-retried',
                            'fast-moved']) kind;
      INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts, created_at)
        SELECT id, 'mixed', kind, '{}', 3, at FROM mixed;
      INSERT INTO workhorse.task_runtime(task_id, queue_name, state, fence_token, run_at, worker_id,
        acquired_at, heartbeat_at, expires_at, attempt_started_at, updated_at)
        SELECT id, 'mixed', 'active', 1, at, 'mixed-worker', at, at, at + interval '2 days', at, at
          FROM mixed WHERE kind = 'active';
      INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, wait_name,
        attempt_started_at, updated_at)
        SELECT id, 'mixed', 'scheduled', at + interval '2 days', 'pause', at, at
          FROM mixed WHERE kind = 'waiting';
      INSERT INTO workhorse.task_wait(task_id, wait_name, mode, duration_ms, wake_at, attempt,
        fence_token, worker_id, claimed_at)
        SELECT id, 'pause', 'relative', 172800000, at + interval '2 days', 1, 1, 'mixed-worker', at
          FROM mixed WHERE kind = 'waiting';
      INSERT INTO workhorse.fast_task_runtime(task_id, queue_name, task_type, state, run_at, sequence,
        payload, result_max_bytes, redact, max_attempts, fence_token, worker_id, claimed_at,
        expires_at, enqueued_at)
        SELECT id, 'mixed', kind, 'active', at, 1, '{}', 1024, false, 3, 1, 'mixed-worker', at,
               at + interval '2 days', at
          FROM mixed WHERE kind = 'fast-active';
      INSERT INTO workhorse.fast_task_outcome(task_id, queue_name, task_type, state, attempt, result,
        fence_token, worker_id, claimed_at, enqueued_at, finished_at)
        SELECT id, 'mixed', kind, 'succeeded', 1, '{}', 1, 'mixed-worker', at, at, at
          FROM mixed WHERE kind = 'fast-closed';
      -- The errors of a fast-tier row hold its earlier attempts. The first row was canceled between
      -- attempts, so its last attempt is in the errors. A different worker closed the second row.
      INSERT INTO workhorse.fast_task_outcome(task_id, queue_name, task_type, state, attempt, error,
        enqueued_at, finished_at, errors, closed_as)
        SELECT id, 'mixed', kind, 'canceled', 2, '{}', at, at, jsonb_build_array(jsonb_build_object(
                 'attempt', 1, 'fence_token', '1', 'worker_id', 'mixed-worker', 'claimed_at', at,
                 'finished_at', at, 'outcome', 'retry', 'error', '{}'::jsonb)), 'canceled'
          FROM mixed WHERE kind = 'fast-retried';
      INSERT INTO workhorse.fast_task_outcome(task_id, queue_name, task_type, state, attempt, result,
        fence_token, worker_id, claimed_at, enqueued_at, finished_at, errors)
        SELECT id, 'mixed', kind, 'succeeded', 2, '{}', 2, 'other-worker', at, at, at,
               jsonb_build_array(jsonb_build_object(
                 'attempt', 1, 'fence_token', '1', 'worker_id', 'mixed-worker', 'claimed_at', at,
                 'finished_at', at, 'outcome', 'retry', 'error', '{}'::jsonb))
          FROM mixed WHERE kind = 'fast-moved';
      DROP TABLE mixed;
    `);
    for (const sort of ["updated", "priority"]) {
      const listed = await page({ worker: "mixed-worker", sort });
      expect(listed.tasks.map((task) => task.type).toSorted()).toEqual([
        "active",
        "fast-active",
        "fast-closed",
        "fast-retried",
        "waiting",
      ]);
    }
    expect(new Set(await walk({ worker: "mixed-worker" }))).toEqual(
      new Set(await expectedIds("mixed-worker")),
    );
  });
});
