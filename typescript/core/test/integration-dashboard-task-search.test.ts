import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabaseTestHarness } from "./support/db.js";

const database = createDatabaseTestHarness(import.meta.url);
const invoice = "0a1b2c3d-1111-4111-8111-00000000beef";
const receipt = "0a1b2c3d-2222-4222-8222-000000000002";
const symbols = "ffffffff-3333-4333-8333-000000000003";

beforeAll(async () => {
  await database.setup();
  await database.pool.query(
    `WITH seeded AS (
       INSERT INTO workhorse.task(id, queue_name, task_type, payload, tags, max_attempts)
       VALUES ($1, 'Billing', 'invoice.send', '{}', '{paid}', 1),
              ($2, 'billing-eu', 'receipt.send', '{}', '{}', 1),
              ($3, 'other', '100%_done!', '{}', '{}', 1)
       RETURNING id, queue_name
     )
     INSERT INTO workhorse.task_runtime(
       task_id, queue_name, state, current_attempt, run_at, ready_at, sequence
     )
     SELECT id, queue_name, 'ready', 1, now(), now(), nextval('workhorse.ready_sequence_seq')
       FROM seeded`,
    [invoice, receipt, symbols],
  );
});

afterAll(async () => database.teardown());

/** The fewest shared blocks of three calls. A rebuild of the catalog cache can only add blocks. */
async function blocksRead(input: Record<string, unknown>): Promise<number> {
  let fewest = Number.POSITIVE_INFINITY;
  for (let call = 0; call < 3; call++) {
    const result = await database.pool.query<{
      "QUERY PLAN": [{ Plan: { "Shared Hit Blocks": number; "Shared Read Blocks": number } }];
    }>(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT workhorse.dashboard_tasks_cursor_v1($1::jsonb)",
      [JSON.stringify({ pageSize: 25, ...input })],
    );
    const plan = result.rows[0]!["QUERY PLAN"][0].Plan;
    fewest = Math.min(fewest, plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]);
  }
  return fewest;
}

describe("search for a common name", () => {
  const finished = 50_000;
  // A page of a common name reads at most 2,800 blocks here. Without the check of the newest tasks,
  // it reads at least 3,800. A rare name reads 450, and 1,500 if it walks the history.
  const commonNameBlocks = 3_200;
  beforeAll(async () => {
    // The search checks the newest 50,000 tasks only for a name with more than 20,000 tasks. Two types
    // have that many: one that the newest tasks have, and one that only the oldest tasks have.
    await database.pool.query(
      `WITH seeded AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, deadline_at, tags)
         SELECT 'walk', CASE WHEN n = 1 THEN 'walk.single'
                             WHEN n <= 21000 THEN 'walk.retired'
                             WHEN n % 10 = 0 THEN 'walk.odd' ELSE 'walk.even' END,
                '{}', 1, timestamptz '2020-01-01' + n * interval '1 second', '{walked}'
           FROM generate_series(1, $1::integer) n
         RETURNING id, queue_name, deadline_at
       )
       INSERT INTO workhorse.task_outcome(
         task_id, queue_name, state, current_attempt, fence_token, run_at, finished_at, updated_at
       )
       SELECT id, queue_name, 'succeeded', 2, 1, deadline_at, deadline_at, deadline_at FROM seeded`,
      [finished],
    );
    await database.pool.query(
      `INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome,
         started_at, claimed_at, finished_at, occurred_at
       )
       SELECT task_id, 2, 1, 'walker', 'succeeded', now(), now(), now(), now()
         FROM workhorse.task_outcome ORDER BY updated_at DESC LIMIT 100`,
    );
    // One worker ran every other task, so its own tasks are no short list.
    await database.pool.query(
      `INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome,
         started_at, claimed_at, finished_at, occurred_at
       )
       SELECT task_id, 2, 1, 'walker-heavy', 'succeeded', now(), now(), now(), now()
         FROM workhorse.task_outcome ORDER BY updated_at DESC OFFSET 100`,
    );
    await database.pool.query(
      "ANALYZE workhorse.attempt_history; ANALYZE workhorse.task; ANALYZE workhorse.task_query; ANALYZE workhorse.task_outcome",
    );
  });

  afterAll(async () => {
    await database.pool.query(
      "DELETE FROM workhorse.attempt_history WHERE worker_id LIKE 'walker%'",
    );
    await database.pool.query("DELETE FROM workhorse.task_outcome WHERE queue_name = 'walk'");
    await database.pool.query("DELETE FROM workhorse.task WHERE queue_name = 'walk'");
  });

  interface Page {
    tasks: { id: string; type: string }[];
    nextCursor: unknown;
    previousCursor: unknown;
  }
  async function page(input: Record<string, unknown>): Promise<Page> {
    const result = await database.pool.query<{ page: Page }>(
      "SELECT workhorse.dashboard_tasks_cursor_v1($1::jsonb) AS page",
      [{ pageSize: 25, ...input }],
    );
    return result.rows[0]!.page;
  }

  it.each([
    ["on the ordering walk", "walk.even", "walk.even"],
    ["through the matched tasks", "RETIRED", "walk.retired"],
  ])("pages in both directions %s", async (_case, search, type) => {
    const expected = await database.pool.query<{ id: string }>(
      `SELECT task_id AS id FROM workhorse.task_outcome JOIN workhorse.task_query USING (task_id)
        WHERE task_type = $1 ORDER BY updated_at DESC, task_id DESC LIMIT 50`,
      [type],
    );
    const ids = expected.rows.map((row) => row.id);
    const first = await page({ search });
    expect(first.tasks.map((task) => task.id)).toEqual(ids.slice(0, 25));
    const second = await page({ search, cursor: first.nextCursor });
    expect(second.tasks.map((task) => task.id)).toEqual(ids.slice(25));
    const back = await page({ search, cursor: second.previousCursor, direction: "previous" });
    expect(back.tasks).toEqual(first.tasks);
    await expect(page({ search, filter: "completed" })).resolves.toMatchObject({
      tasks: first.tasks,
    });
    await expect(page({ search, filter: "discarded" })).resolves.toMatchObject({ tasks: [] });
  });

  it("does not walk the full history for a rare name", async () => {
    await expect(page({ search: "single" })).resolves.toMatchObject({ tasks: [{}] });
    expect(await blocksRead({ search: "single" })).toBeLessThan(900);
  });

  it.each([
    {},
    { filter: "completed" },
    { filter: "retried" },
    { priority: 0 },
    { tags: ["walked"] },
    { worker: "walker" },
  ])("does not read each task of a common name with %j", async (filters) => {
    const request = { search: "walk.", ...filters };
    expect((await page(request)).tasks).toHaveLength(25);
    expect(await blocksRead(request)).toBeLessThan(commonNameBlocks);
  });

  it.each([
    { queue: "walk" },
    { queues: ["walk", "absent"] },
    { taskType: "walk.even" },
    { taskTypes: ["walk.even", "walk.odd"] },
  ])("does not read each task of a common filter value with %j", async (request) => {
    expect((await page(request)).tasks).toHaveLength(25);
    expect(await blocksRead(request)).toBeLessThan(commonNameBlocks);
  });

  it.each([
    { taskTypes: ["walk.retired"], worker: "walker-heavy" },
    { queues: ["walk"], taskTypes: ["walk.even"], worker: "walker" },
  ])("joins the names before it looks up the worker with %j", async (request) => {
    // Without the join, the first request looks up the worker of each task: 1,000,000 blocks.
    expect((await page(request)).tasks).toHaveLength(25);
    expect(await blocksRead(request)).toBeLessThan(5_000);
  });

  it("counts live tasks as the newest tasks", async () => {
    await database.pool.query(
      `WITH seeded AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT 'walk-live', 'walk.retired', '{}', 1 FROM generate_series(1, 40) RETURNING id
       )
       INSERT INTO workhorse.task_runtime(
         task_id, queue_name, state, current_attempt, run_at, ready_at, sequence
       )
       SELECT id, 'walk-live', 'ready', 1, now(), now(), nextval('workhorse.ready_sequence_seq')
         FROM seeded`,
    );
    try {
      expect(await blocksRead({ search: "retired" })).toBeLessThan(commonNameBlocks);
    } finally {
      await database.pool.query(
        "DELETE FROM workhorse.task_runtime WHERE queue_name = 'walk-live'",
      );
      await database.pool.query("DELETE FROM workhorse.task WHERE queue_name = 'walk-live'");
    }
  });

  it("does not read each task on the way back to the first page", async () => {
    // PostgreSQL has no estimate for the update time of a live fast-tier task. A backlog there makes
    // a join of all the matched tasks look cheap.
    await database.pool.query(
      `WITH seeded AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT 'walk-fast', 'walk.even', '{}', 1 FROM generate_series(1, 4000) RETURNING id
       )
       INSERT INTO workhorse.fast_task_runtime(
         task_id, queue_name, task_type, state, run_at, sequence, payload, result_max_bytes, redact,
         max_attempts, enqueued_at
       )
       SELECT id, 'walk-fast', 'walk.even', 'ready',
              now() - row_number() OVER () * interval '1 second', row_number() OVER (), '{}', 1024,
              false, 1, now()
         FROM seeded`,
    );
    await database.pool.query("ANALYZE workhorse.fast_task_runtime; ANALYZE workhorse.task_query");
    try {
      const first = await page({ search: "even" });
      const second = await page({ search: "even", cursor: first.nextCursor });
      const back = { search: "even", cursor: second.previousCursor, direction: "previous" };
      expect((await page(back)).tasks).toEqual(first.tasks);
      expect(await blocksRead(back)).toBeLessThan(commonNameBlocks);
    } finally {
      await database.pool.query(
        "DELETE FROM workhorse.fast_task_runtime WHERE queue_name = 'walk-fast'",
      );
      await database.pool.query("DELETE FROM workhorse.task WHERE queue_name = 'walk-fast'");
    }
  });
});

describe.each(["dashboard_tasks_v1", "dashboard_tasks_cursor_v1"])("task search of %s", (name) => {
  async function found(input: Record<string, unknown>): Promise<string[]> {
    const result = await database.pool.query<{
      page: { total: number; search: string; tasks: { id: string }[] };
    }>(`SELECT workhorse.${name}($1::jsonb) AS page`, [{ count: "exact", ...input }]);
    const { page } = result.rows[0]!;
    expect(page.search).toBe(input["search"]);
    expect(page.total).toBe(page.tasks.length);
    return page.tasks.map((task) => task.id).toSorted();
  }

  it.each([
    ["part of a queue name, without regard to case", "BILL", [invoice, receipt]],
    ["part of a task type", "voice.s", [invoice]],
    ["a name with a wildcard", "re*send", [receipt]],
    ["a queue name or a task type", "o", [invoice, symbols]],
    ["pattern characters as themselves", "0%_d", [symbols]],
    ["the escape character as itself", "done!", [symbols]],
    ["no pattern character as a wildcard", "in_oice", []],
    ["a full ID", invoice, [invoice]],
    ["an ID in upper case", invoice.toUpperCase(), [invoice]],
    ["the start of an ID", "0a1b2c3d", [invoice, receipt]],
    ["the start of an ID that ends at a hyphen", "0a1b2c3d-2222-", [receipt]],
    ["the start of an ID with a wildcard", "0a1b2c3d-1*", [invoice]],
    ["the last ID of the range", "f", [symbols]],
    ["no text from the middle of an ID", "1111-4111", []],
    ["no text from the end of an ID", "beef", []],
    ["no text longer than an ID", `${invoice}0`, []],
    ["every task for a wildcard alone", "*", [invoice, receipt, symbols]],
  ])("matches %s", async (_case, search, expected) => {
    await expect(found({ search })).resolves.toEqual(expected);
  });

  it("finds live and finished tasks of the fast tier", async () => {
    const live = "bbbbbbbb-0000-4000-8000-000000000001";
    const done = "bbbbbbbb-0000-4000-8000-000000000002";
    await database.pool.query(
      `INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts)
       SELECT unnest($1::uuid[]), 'speedy', 'speedy.run', '{}', 1`,
      [[live, done]],
    );
    await database.pool.query(
      `INSERT INTO workhorse.fast_task_runtime(
         task_id, queue_name, task_type, state, run_at, sequence, payload, result_max_bytes, redact,
         max_attempts, enqueued_at
       )
       VALUES ($1, 'speedy', 'speedy.run', 'ready', now(), 1, '{}', 1024, false, 1, now())`,
      [live],
    );
    await database.pool.query(
      `INSERT INTO workhorse.fast_task_outcome(
         task_id, queue_name, task_type, state, attempt, fence_token, worker_id, claimed_at, enqueued_at
       )
       VALUES ($1, 'speedy', 'speedy.run', 'succeeded', 1, 1, 'worker', now(), now())`,
      [done],
    );
    await expect(found({ search: "SPEEDY" })).resolves.toEqual([live, done]);
    await expect(found({ search: "bbbbbbbb" })).resolves.toEqual([live, done]);
    await expect(found({ search: "speedy", filter: "completed" })).resolves.toEqual([done]);
    await database.pool.query("DELETE FROM workhorse.fast_task_runtime WHERE task_id = $1", [live]);
    await database.pool.query("DELETE FROM workhorse.fast_task_outcome WHERE task_id = $1", [done]);
    await database.pool.query("DELETE FROM workhorse.task WHERE queue_name = 'speedy'");
  });

  it("applies the search together with each other filter", async () => {
    await expect(found({ search: "send", queue: "Billing" })).resolves.toEqual([invoice]);
    await expect(found({ search: "send", taskType: "receipt.send" })).resolves.toEqual([receipt]);
    await expect(found({ search: "send", tags: ["paid"] })).resolves.toEqual([invoice]);
    await expect(found({ search: "other", tags: ["paid"] })).resolves.toEqual([]);
    await expect(found({ search: "send", filter: "completed" })).resolves.toEqual([]);
  });
});
