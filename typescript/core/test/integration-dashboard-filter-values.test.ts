import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabaseTestHarness } from "./support/db.js";

const database = createDatabaseTestHarness(import.meta.url);

/** Each task is one finished task: queue, type, worker, and tag. */
const seeded = [
  ["billing", "invoice.send", "worker-a", "eu"],
  ["billing", "receipt.send", "worker-b", "us"],
  ["mail,eu", "invoice.send", "worker-b", "eu"],
  ["search", "index.build", "Worker-C", "us"],
] as const;

async function call<T>(name: string, input: Record<string, unknown>): Promise<T> {
  const result = await database.pool.query<{ page: T }>(
    `SELECT workhorse.${name}($1::jsonb) AS page`,
    [JSON.stringify(input)],
  );
  return result.rows[0]!.page;
}

const total = async (input: Record<string, unknown>) => {
  const page = await call<{ buckets: { counts: Record<string, number> }[] }>(
    "dashboard_activity_v1",
    { groupBy: "queue", ...input },
  );
  return page.buckets
    .flatMap((bucket) => Object.values(bucket.counts))
    .reduce((sum, count) => sum + count, 0);
};

const facets = (input: Record<string, unknown>) =>
  call<Record<string, unknown>>("dashboard_task_facets_v1", input);

describe("dashboard filters with several values", () => {
  beforeAll(async () => {
    await database.setup();
    for (const [queue, type, worker, tag] of seeded) {
      await database.pool.query(
        `WITH seeded AS (
           INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, tags)
           VALUES ($1, $2, '{}', 1, ARRAY[$4]) RETURNING id
         ), outcome AS (
           INSERT INTO workhorse.task_outcome(
             task_id, queue_name, state, current_attempt, fence_token, run_at, finished_at, updated_at
           ) SELECT id, $1, 'succeeded', 1, 1, now(), now(), now() FROM seeded
         )
         INSERT INTO workhorse.attempt_history(
           task_id, attempt, fence_token, worker_id, outcome,
           started_at, claimed_at, finished_at, occurred_at
         ) SELECT id, 1, 1, $3, 'succeeded', now(), now(), now(), now() FROM seeded`,
        [queue, type, worker, tag],
      );
    }
  });

  afterAll(async () => database.teardown());

  const cases: [string, Record<string, unknown>, number[]][] = [
    ["several queues", { queues: ["billing", "mail,eu"] }, [0, 1, 2]],
    ["several task types", { taskTypes: ["receipt.send", "index.build"] }, [1, 3]],
    ["several workers", { workers: ["worker-a", "Worker-C"] }, [0, 3]],
    ["the single and the plural key together", { queue: "search", queues: ["billing"] }, [0, 1, 3]],
    ["filters of two kinds", { queues: ["billing", "mail,eu"], workers: ["worker-b"] }, [1, 2]],
    ["an unknown value next to a known one", { queues: ["none", "search"] }, [3]],
    ["only unknown values", { queues: ["none", "nothing"] }, []],
    ["an empty array as no filter", { queues: [], workers: [], taskTypes: [] }, [0, 1, 2, 3]],
    ["one value in the single key", { queue: "billing" }, [0, 1]],
  ];

  describe.each(["dashboard_tasks_v1", "dashboard_tasks_cursor_v1"])("%s", (name) => {
    it.each(cases)("selects %s", async (_case, input, expected) => {
      const page = await call<{ total: number; tasks: { queue: string; type: string }[] }>(name, {
        count: "exact",
        ...input,
      });
      const names = page.tasks.map((task) => `${task.queue}/${task.type}`);
      expect(names.toSorted()).toEqual(
        expected.map((index) => `${seeded[index]![0]}/${seeded[index]![1]}`).toSorted(),
      );
      expect(page.total).toBe(expected.length);
    });

    it("combines several values with a search and tags", async () => {
      const page = await call<{ tasks: { queue: string }[] }>(name, {
        queues: ["billing", "mail,eu"],
        search: "invoice",
        tags: ["eu"],
      });
      expect(page.tasks.map((task) => task.queue).toSorted()).toEqual(["billing", "mail,eu"]);
    });

    it("reports the values that it applied", async () => {
      await expect(call(name, { queues: ["b", "a", "a"], worker: "w" })).resolves.toMatchObject({
        queue: null,
        queues: ["a", "b"],
        worker: "w",
        workers: ["w"],
        taskType: null,
        taskTypes: [],
      });
    });
  });

  it.each(cases)("selects events by %s", async (_case, input, expected) => {
    const page = await call<{ events: { queue: string; taskType: string }[] }>(
      "dashboard_events_v1",
      { kind: "attempt", ...input },
    );
    expect(page.events.map((event) => `${event.queue}/${event.taskType}`).toSorted()).toEqual(
      expected.map((index) => `${seeded[index]![0]}/${seeded[index]![1]}`).toSorted(),
    );
  });

  it("counts the activity of several queues and workers", async () => {
    await expect(total({ queues: ["billing", "search"] })).resolves.toBe(3);
    await expect(total({ workers: ["worker-a", "worker-b"] })).resolves.toBe(3);
    await expect(total({ queues: ["billing", "search"], workers: ["Worker-C"] })).resolves.toBe(1);
  });

  describe("menu search", () => {
    it.each([
      ["queues", " BILL ", ["billing"]],
      ["taskTypes", "send", ["invoice.send", "receipt.send"]],
      ["workers", "worker-", ["Worker-C", "worker-a", "worker-b", "worker-z"]],
      ["tags", "e", ["eu"]],
      ["queues", "%", []],
      ["queues", "", ["billing", "mail,eu", "search"]],
    ])("finds the %s that contain %j", async (facet, search, expected) => {
      const answer = await facets({ facet, search, configuredWorkers: ["worker-z"] });
      expect((answer[facet] as string[]).toSorted()).toEqual(expected.toSorted());
      expect(answer).toMatchObject({ hasMore: false });
      const others = ["queues", "workers", "taskTypes", "tags"].filter((name) => name !== facet);
      expect(others.map((name) => answer[name])).toEqual([[], [], []]);
    });

    it("returns at most 50 values and says that more match", async () => {
      const configuredWorkers = Array.from({ length: 51 }, (_unused, index) => `bulk-${index}`);
      const answer = await facets({ facet: "workers", search: "bulk", configuredWorkers });
      expect(answer["workers"]).toHaveLength(50);
      expect(answer["hasMore"]).toBe(true);
      await expect(
        facets({ facet: "workers", search: "bulk", configuredWorkers: configuredWorkers.slice(1) }),
      ).resolves.toMatchObject({ hasMore: false });
    });

    it("stops after 10,000 names and says that more can match", async () => {
      const client = await database.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
           SELECT 'zz-' || lpad(n::text, 5, '0'), 'bulk', '{}', 1 FROM generate_series(1, 10001) n`,
        );
        const search = async (text: string) =>
          (
            await client.query<{ page: { queues: string[]; hasMore: boolean } }>(
              "SELECT workhorse.dashboard_task_facets_v1($1::jsonb) AS page",
              [JSON.stringify({ facet: "queues", search: text })],
            )
          ).rows[0]!.page;
        // A search of one menu must not run the scans of the other menus.
        const blocks = async (statement: string) => {
          const result = await client.query<{
            "QUERY PLAN": [{ Plan: { "Shared Hit Blocks": number; "Shared Read Blocks": number } }];
          }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`);
          const plan = result.rows[0]!["QUERY PLAN"][0].Plan;
          return plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
        };
        const menu = `SELECT workhorse.dashboard_task_facets_v1('{"facet":"workers","search":"x"}')`;
        const scan = `SELECT workhorse.dashboard_facet_search_internal_v1('queues', 'nothing', NULL)`;
        await blocks(menu);
        expect(await blocks(menu)).toBeLessThan((await blocks(scan)) / 10);
        await expect(search("zz-00042")).resolves.toMatchObject({ queues: ["zz-00042"] });
        await expect(search("zz-10001")).resolves.toMatchObject({ queues: [], hasMore: true });
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("keeps the complete lists without a search", async () => {
      const answer = await facets({ configuredWorkers: [] });
      expect(answer).toMatchObject({
        queues: ["billing", "mail,eu", "search"],
        tags: ["eu", "us"],
      });
      expect(answer).not.toHaveProperty("hasMore");
    });
  });
});
