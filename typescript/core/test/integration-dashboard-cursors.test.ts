import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DashboardTasksCursorPage } from "../../dashboard-server/src/wire.js";
import { createDatabaseTestHarness } from "./support/db.js";

const database = createDatabaseTestHarness(import.meta.url);

async function page(input: object = {}): Promise<DashboardTasksCursorPage> {
  const result = await database.pool.query<{ result: DashboardTasksCursorPage }>(
    "SELECT workhorse.dashboard_tasks_cursor_v1($1::jsonb) AS result",
    [JSON.stringify({ queue: "cursor", pageSize: 25, ...input })],
  );
  return result.rows[0]!.result;
}

async function offsetPage(input: object) {
  const result = await database.pool.query<{
    result: { total: number; page: number; hasMore: boolean; count: string };
  }>("SELECT workhorse.dashboard_tasks_v1($1::jsonb) AS result", [
    JSON.stringify({ queue: "cursor", pageSize: 25, ...input }),
  ]);
  return result.rows[0]!.result;
}

describe("dashboard cursor pages", () => {
  beforeAll(async () => {
    await database.setup();
    await database.pool.query(`
      INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, priority)
      SELECT 'cursor', 'cursor.test', '{}', 1, n % 3 - 1 FROM generate_series(1, 80) n;
      INSERT INTO workhorse.task_outcome(task_id, state, current_attempt, fence_token, run_at,
        result, finished_at, history_through_at, updated_at)
      SELECT id, 'succeeded', 1, 1, created_at, '{}', created_at, created_at,
        date_trunc('milliseconds', created_at) + interval '123 microseconds'
      FROM workhorse.task WHERE queue_name = 'cursor';
    `);
  });
  afterAll(async () => database.teardown());

  for (const sort of ["updated", "priority"]) {
    it(`walks every row without duplicates in ${sort} order and can return to the previous page`, async () => {
      const first = await page({ sort });
      expect(first.total).toBeNull();
      expect(first.previousCursor).toBeNull();
      expect(first.nextCursor?.updatedAt).toMatch(/\.\d{6}Z$/);
      const second = await page({ sort, cursor: first.nextCursor });
      const back = await page({ sort, cursor: second.previousCursor, direction: "previous" });
      expect(back.tasks.map((task) => task.id)).toEqual(first.tasks.map((task) => task.id));
      expect(back.previousCursor).toBeNull();
      const ids = first.tasks.map((task) => task.id);
      let next = first.nextCursor;
      while (next) {
        const current = await page({ sort, cursor: next });
        ids.push(...current.tasks.map((task) => task.id));
        next = current.nextCursor;
        expect(ids.length).toBeLessThanOrEqual(80);
      }
      expect(ids).toHaveLength(80);
      expect(new Set(ids).size).toBe(80);
    });
  }

  // 80 rows divide evenly into pages of 20, so the fourth page ends exactly on the last row. A
  // walk that offers another cursor there hands the reader an empty page, and a walk that stops
  // one page early loses twenty rows.
  it("ends a cursor walk on the page that lands on the last row", async () => {
    const pageSize = 20;
    const ids: string[] = [];
    let cursor: DashboardTasksCursorPage["nextCursor"] = null;
    let pages = 0;
    do {
      const current: DashboardTasksCursorPage = await page({ pageSize, cursor });
      pages += 1;
      expect(current.tasks).toHaveLength(pageSize);
      ids.push(...current.tasks.map((task) => task.id));
      cursor = current.nextCursor;
    } while (cursor && pages < 5);

    expect(pages).toBe(4);
    expect(cursor).toBeNull();
    expect(new Set(ids).size).toBe(80);
  });

  it("reports no further page when an offset page ends on the last row", async () => {
    const result = await database.pool.query<{
      result: { total: number; page: number; hasMore: boolean; tasks: unknown[] };
    }>("SELECT workhorse.dashboard_tasks_v1($1::jsonb) AS result", [
      JSON.stringify({ queue: "cursor", pageSize: 20, page: 4 }),
    ]);
    expect(result.rows[0]!.result).toMatchObject({ total: 80, page: 4, hasMore: false });
    expect(result.rows[0]!.result.tasks).toHaveLength(20);
  });

  it("counts the entire selection only when requested, including on later pages", async () => {
    const first = await page();
    const second = await page({ cursor: first.nextCursor, count: "exact" });
    expect(second.total).toBe(80);
    expect(second.tasks).toHaveLength(25);
    const empty = await page({ taskType: "absent", count: "exact" });
    expect(empty).toMatchObject({ total: 0, tasks: [], nextCursor: null, previousCursor: null });
  });

  it("preserves legacy task responses and counts them only when asked", async () => {
    // Without a count mode the page reports what it proved on the way to this offset: the rows it
    // read plus the one that shows another page exists.
    expect(await offsetPage({ page: 2 })).toMatchObject({
      total: 51,
      page: 2,
      hasMore: true,
      count: "none",
    });
    // Past the end that bound is the exact total, because the read never reached its limit.
    expect(await offsetPage({ page: 4 })).toMatchObject({ total: 80, hasMore: false });
    expect(await offsetPage({ page: 2, count: "exact" })).toMatchObject({
      total: 80,
      page: 2,
      count: "exact",
    });
  });

  it("seeks retained history without counting or scanning earlier pages", async () => {
    await database.pool.query(`
      INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
      SELECT 'history', 'history.test', '{}', 1 FROM generate_series(1, 5000);
      INSERT INTO workhorse.task_outcome(task_id, state, current_attempt, fence_token, run_at,
        result, finished_at, history_through_at, updated_at)
      SELECT id, 'succeeded', 1, 1, created_at, '{}', created_at, created_at, created_at
      FROM workhorse.task WHERE queue_name = 'history';
      ANALYZE workhorse.task; ANALYZE workhorse.task_outcome;
    `);
    const cursor = await database.pool.query<{ cursor: object }>(`
      SELECT jsonb_build_object('id', task_id, 'priority', 0,
        'updatedAt', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) AS cursor
      FROM workhorse.task_outcome ORDER BY updated_at DESC, task_id DESC OFFSET 4500 LIMIT 1
    `);
    const definition = await database.pool.query<{ prosrc: string }>(`
      SELECT prosrc FROM pg_proc WHERE oid = 'workhorse.dashboard_tasks_cursor_v1(jsonb)'::regprocedure
    `);
    // Explain the exact bound query from the procedure, so the nested plan is visible.
    const query = definition.rows[0]!.prosrc.split("$query$")[1]!
      .replaceAll("__order__", "updated_at DESC, id DESC")
      // This request names no queue and no task type, so the procedure joins no routing projection
      // and the walk stays on the update-time indexes.
      .replaceAll("__runtime_scope__", "")
      .replaceAll("__outcome_scope__", "")
      // It names no worker, so the procedure adds no worker scope and no recent window.
      .replaceAll("__worker_scope__", "")
      .replaceAll("__window__", "");
    for (const position of [undefined, cursor.rows[0]!.cursor]) {
      const predicate = position
        ? "(updated_at, id) < (($1->'cursor'->>'updatedAt')::timestamptz, ($1->'cursor'->>'id')::uuid)"
        : "true";
      const bound = query
        .replace("__search_filter__", "")
        .replace("__cursor__", predicate)
        .replaceAll("$1", "$1::jsonb");
      const plan = await database.pool.query<{
        "QUERY PLAN": Array<{ Plan: { "Shared Hit Blocks": number } }>;
      }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${bound}`, [
        JSON.stringify({ pageSize: 25, cursor: position }),
        25,
      ]);
      const tree = JSON.stringify(plan.rows[0]!["QUERY PLAN"]);
      expect(tree).toContain("task_outcome_updated_idx");
      expect(plan.rows[0]!["QUERY PLAN"][0]!.Plan["Shared Hit Blocks"]).toBeLessThan(1500);
    }
  });

  it("answers the system page through the new shared-statistics implementation", async () => {
    for (const window of ["15m", "1h", "24h"]) {
      const result = await database.pool.query<{
        result: { window: string; outcomes: unknown[]; kpis: unknown };
      }>("SELECT workhorse.dashboard_system_v1($1::jsonb) AS result", [JSON.stringify({ window })]);
      expect(result.rows[0]!.result.window).toBe(window);
      expect(result.rows[0]!.result.outcomes.length).toBeGreaterThan(0);
      expect(result.rows[0]!.result.kpis).toHaveProperty("queueWait");
    }
  });
});
