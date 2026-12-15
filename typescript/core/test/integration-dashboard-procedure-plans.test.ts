import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabaseTestHarness } from "./support/db.js";

const database = createDatabaseTestHarness(import.meta.url);
const seededTasks = 500;
const maxPlannerBoundaryReads = 8;

async function rowsRead(client: PoolClient, table: string) {
  const result = await client.query<{ rows: number }>(
    `SELECT sum(seq_tup_read + COALESCE(idx_tup_fetch, 0))::integer AS rows
       FROM pg_stat_xact_user_tables
      WHERE relid = $1::regclass OR relid IN (
        SELECT relid FROM pg_partition_tree($1::regclass) WHERE isleaf
      )`,
    [table],
  );
  return result.rows[0]!.rows;
}

function subplansRemoved(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((total, item) => total + subplansRemoved(item), 0);
  if (value === null || typeof value !== "object") return 0;
  return Object.entries(value).reduce(
    (total, [key, item]) =>
      total +
      (key === "Subplans Removed" && typeof item === "number" ? item : subplansRemoved(item)),
    0,
  );
}

describe("dashboard procedure plans", () => {
  beforeAll(async () => {
    await database.setup();
    await database.pool.query(
      `INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, created_at)
       SELECT 'dashboard-plan', 'dashboard.plan', '{}'::jsonb, 1, statement_timestamp()
         FROM generate_series(1, $1)`,
      [seededTasks],
    );
    await database.pool.query(
      `INSERT INTO workhorse.task_outcome(
         task_id, state, current_attempt, fence_token, run_at, result,
         finished_at, history_through_at, updated_at
       )
       SELECT id, 'succeeded', 1, 1, created_at, '{}'::jsonb,
              created_at, created_at, created_at
         FROM workhorse.task
        WHERE queue_name = 'dashboard-plan'`,
    );
    await database.pool.query(
      `INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
       SELECT id, NULL, 'enqueued', '{}'::jsonb, created_at
         FROM workhorse.task
        WHERE queue_name = 'dashboard-plan'`,
    );
    await database.pool.query(
      `INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome,
         started_at, claimed_at, finished_at, occurred_at
       )
       SELECT id, 1, 1, 'dashboard-plan-worker', 'succeeded',
              created_at, created_at, created_at, created_at
         FROM workhorse.task
        WHERE queue_name = 'dashboard-plan'`,
    );
    // All events have one timestamp. With a range of times, the planner can read one extra event
    // to check the end of the range. The transaction counters include that read.
    // Analyze the empty fast-tier tables so the planner does not probe them for each task.
    await database.pool.query(
      `ANALYZE workhorse.task;
       ANALYZE workhorse.task_query;
       ANALYZE workhorse.task_outcome;
       ANALYZE workhorse.task_event;
       ANALYZE workhorse.attempt_history;
       ANALYZE workhorse.fast_task_runtime;
       ANALYZE workhorse.fast_task_outcome;`,
    );
  });

  afterAll(async () => database.teardown());

  it("pins planner settings for generic high-cost dashboard plans", async () => {
    // PostgreSQL applies proconfig before planning each function body. Pin the activity aggregate
    // choice and every input-specific events branch without relying on a wall-clock assertion.
    const result = await database.pool.query<{ proname: string; proconfig: string[] | null }>(
      `SELECT routine.proname, routine.proconfig
         FROM pg_proc routine
         JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
        WHERE namespace.nspname = 'workhorse'
          AND routine.proname IN (
            'dashboard_activity_v1',
            'dashboard_budget_at_capacity_v1',
            'dashboard_events_v1',
            'dashboard_initial_enqueue_v1',
            'dashboard_task_detail_v1',
            'dashboard_task_live_hints_v1',
            'dashboard_tasks_cursor_v1',
            'dashboard_tasks_v1'
          )
        ORDER BY routine.proname`,
    );

    expect(result.rows).toEqual([
      {
        proname: "dashboard_activity_v1",
        proconfig: ["jit=off", "enable_sort=off", "plan_cache_mode=force_custom_plan"],
      },
      { proname: "dashboard_budget_at_capacity_v1", proconfig: ["enable_sort=off"] },
      { proname: "dashboard_events_v1", proconfig: ["jit=off"] },
      { proname: "dashboard_initial_enqueue_v1", proconfig: ["enable_sort=off"] },
      { proname: "dashboard_task_detail_v1", proconfig: ["jit=off"] },
      {
        proname: "dashboard_task_live_hints_v1",
        proconfig: ["plan_cache_mode=force_generic_plan", "enable_sort=off"],
      },
      { proname: "dashboard_tasks_cursor_v1", proconfig: ["jit=off"] },
      { proname: "dashboard_tasks_v1", proconfig: ["jit=off"] },
    ]);
  });

  it("bounds the task history lookup and tag facet source", async () => {
    const result = await database.pool.query<{ proname: string; definition: string }>(
      `SELECT routine.proname, pg_get_functiondef(routine.oid) AS definition
         FROM pg_proc routine
         JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
        WHERE namespace.nspname = 'workhorse'
          AND routine.proname IN (
            'dashboard_task_facets_v1',
            'dashboard_tasks_cursor_v1',
            'dashboard_tasks_v1'
          )
        ORDER BY routine.proname`,
    );

    const definitions = Object.fromEntries(
      result.rows.map(({ proname, definition }) => [proname, definition]),
    );
    expect(definitions.dashboard_tasks_v1).toContain("event.occurred_at >= j.created_at");
    expect(definitions.dashboard_tasks_v1).toContain("event.occurred_at <= statement_timestamp()");
    expect(definitions.dashboard_tasks_cursor_v1).toContain("event.occurred_at >= j.created_at");
    expect(definitions.dashboard_tasks_cursor_v1).toContain(
      "event.occurred_at <= statement_timestamp()",
    );
    expect(definitions.dashboard_task_facets_v1).toMatch(
      /ORDER BY created_at DESC, id DESC\s+LIMIT 10000/,
    );
    expect(definitions.dashboard_task_facets_v1).toMatch(
      /CROSS JOIN LATERAL unnest\(tag_tasks\.tags\)[\s\S]+LIMIT 1000/,
    );
  });

  it("prunes prepared history partitions from first-page event lookups", async () => {
    const result = await database.pool.query<{ "QUERY PLAN": unknown }>(
      `EXPLAIN (ANALYZE, FORMAT JSON)
       SELECT task.id, enqueued.details
         FROM (
           SELECT task.id, task.created_at
             FROM workhorse.task
             JOIN workhorse.task_outcome outcome ON outcome.task_id = task.id
            ORDER BY outcome.updated_at DESC, outcome.task_id DESC
            LIMIT 25
         ) task
         LEFT JOIN LATERAL (
           SELECT event.details
             FROM workhorse.task_event event
            WHERE event.task_id = task.id
              AND event.event_type = 'enqueued'
              AND event.occurred_at >= task.created_at
              AND event.occurred_at <= statement_timestamp()
            ORDER BY event.occurred_at, event.event_id
            LIMIT 1
         ) enqueued ON true`,
    );

    expect(subplansRemoved(result.rows[0]?.["QUERY PLAN"])).toBeGreaterThan(0);
  });

  it("can read attempts and routing rows as sets without a loop per outcome", async () => {
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN; SET LOCAL enable_nestloop = off");
      for (const [groupBy, table] of [
        ["worker", "workhorse.attempt_history"],
        ["task", "workhorse.task_query"],
      ] as const) {
        const scans = async () => {
          const result = await client.query<{ scans: number }>(
            `SELECT sum(COALESCE(idx_scan, 0))::integer AS scans
               FROM pg_stat_xact_user_tables
              WHERE relid = $1::regclass OR relid IN (SELECT relid FROM pg_partition_tree($1::regclass))`,
            [table],
          );
          return result.rows[0]!.scans;
        };
        const before = await scans();
        const rows = await rowsRead(client, table);
        await client.query("SELECT workhorse.dashboard_activity_v1($1::jsonb)", [{ groupBy }]);
        const matched = (await rowsRead(client, table)) - rows;
        expect.soft((await scans()) - before, groupBy).toBeLessThan(seededTasks);
        expect.soft(matched, groupBy).toBeGreaterThanOrEqual(seededTasks);
        expect.soft(matched, groupBy).toBeLessThanOrEqual(seededTasks + maxPlannerBoundaryReads);
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("limits activity reads to the selected outcomes and their identities and attempts", async () => {
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`UPDATE workhorse.task_outcome SET updated_at = now() - interval '2 days'
        WHERE task_id <> (SELECT task_id FROM workhorse.task_outcome LIMIT 1)`);
      await client.query("ANALYZE workhorse.task_outcome");
      for (const [input, group] of [
        [{ period: "24h", groupBy: "worker" }, "dashboard-plan-worker"],
        [{ period: "24h", groupBy: "status", worker: "dashboard-plan-worker" }, "succeeded"],
        [{ period: "24h", groupBy: "task" }, "dashboard.plan"],
      ] as const) {
        const attempts = await rowsRead(client, "workhorse.attempt_history");
        const outcomes = await rowsRead(client, "workhorse.task_outcome");
        const tasks = await rowsRead(client, "workhorse.task");
        const routing = await rowsRead(client, "workhorse.task_query");
        const result = await client.query<{ groups: string[] }>(
          `SELECT workhorse.dashboard_activity_v1($1::jsonb)->'groups' AS groups`,
          [input],
        );
        expect(result.rows[0]!.groups).toEqual([group]);
        expect
          .soft((await rowsRead(client, "workhorse.task_outcome")) - outcomes)
          .toBeLessThanOrEqual(1 + maxPlannerBoundaryReads);
        expect.soft((await rowsRead(client, "workhorse.task")) - tasks).toBe(0);
        expect
          .soft((await rowsRead(client, "workhorse.task_query")) - routing)
          .toBeLessThanOrEqual(input.groupBy === "task" ? 1 + maxPlannerBoundaryReads : 0);
        expect
          .soft((await rowsRead(client, "workhorse.attempt_history")) - attempts)
          .toBe(input.groupBy === "task" ? 0 : 1);
      }
    } finally {
      await client.query("ROLLBACK");
      await client.query("ANALYZE workhorse.task_outcome");
      client.release();
    }
  });

  it("enriches only the requested task page", async () => {
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      const eventsBefore = await rowsRead(client, "workhorse.task_event");
      const attemptsBefore = await rowsRead(client, "workhorse.attempt_history");
      const pageSize = 25;
      const page = await client.query<{ tasks: unknown[] }>(
        `SELECT workhorse.dashboard_tasks_v1($1::jsonb)->'tasks' AS tasks`,
        [{ filter: "all", sort: "updated", tags: [], page: 1, pageSize }],
      );
      expect(page.rows[0]!.tasks).toHaveLength(pageSize);
      expect((await rowsRead(client, "workhorse.task_event")) - eventsBefore).toBe(pageSize);
      expect(
        (await rowsRead(client, "workhorse.attempt_history")) - attemptsBefore,
      ).toBeLessThanOrEqual(pageSize);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
