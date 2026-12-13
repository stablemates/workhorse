import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabaseTestHarness } from "./support/db.js";

const database = createDatabaseTestHarness(import.meta.url);

interface PlanNode {
  "Node Type": string;
  "Index Name"?: string;
  "Index Cond"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  Plans?: PlanNode[];
}

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

describe("dashboard task detail plan", () => {
  beforeAll(async () => database.setup());
  afterAll(async () => database.teardown());

  it("plans the task detail body below the JIT threshold on unanalyzed tables", async () => {
    // The body cross joins every section with the task row. The harness truncates between files,
    // so the planner sees tables without statistics, as a young demo database does. It estimated
    // several task rows there, and the joins multiplied that into a cost that compiled the
    // statement with JIT on every call (SM-965). Plan the body with the JIT settings at their
    // defaults and require a cost below the compilation threshold.
    const task = await database.pool.query<{ id: string }>(
      `INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
       VALUES ('dashboard-detail-plan', 'dashboard.detail', '{}'::jsonb, 1)
       RETURNING id`,
    );
    const source = await database.pool.query<{ prosrc: string }>(
      `SELECT routine.prosrc
         FROM pg_proc routine
         JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
        WHERE namespace.nspname = 'workhorse' AND routine.proname = 'dashboard_task_detail_v1'`,
    );
    const input = JSON.stringify({ id: task.rows[0]!.id });
    const body = source.rows[0]!.prosrc.replaceAll(/\bp_input\b/g, `'${input}'::jsonb`);
    const plan = await database.pool.query<{
      "QUERY PLAN": Array<{ Plan: { "Total Cost": number } }>;
    }>(`EXPLAIN (FORMAT JSON) ${body}`);
    const threshold = await database.pool.query<{ jit_above_cost: string }>(
      "SELECT current_setting('jit_above_cost') AS jit_above_cost",
    );

    expect(plan.rows[0]!["QUERY PLAN"][0]!.Plan["Total Cost"]).toBeLessThan(
      Number(threshold.rows[0]!.jit_above_cost),
    );
  });

  it("seeks both ends of each lineage in task detail", async () => {
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`
        INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts)
        SELECT md5('plan-' || position)::uuid, 'lineage', 'plan', '{}', 1
          FROM generate_series(1, 801) position;
        INSERT INTO workhorse.task_dependency(
          dependent_task_id, prerequisite_task_id, on_success, on_failure, on_cancellation,
          created_at, released_at, resolution
        )
        SELECT md5('plan-' || position)::uuid, md5('plan-' || (position - 1))::uuid,
               'release', 'release', 'release', now(), now(), 'release'
          FROM generate_series(2, 801) position WHERE position % 10 <> 0;
        INSERT INTO workhorse.task_child(parent_task_id, child_task_id, child_name, request_fingerprint)
        SELECT prerequisite_task_id, dependent_task_id, 'child', '{}' FROM workhorse.task_dependency;
        ANALYZE workhorse.task;
        ANALYZE workhorse.task_dependency;
        ANALYZE workhorse.task_child;
      `);
      const source = await client.query<{ id: string; prosrc: string; proconfig: string[] }>(`
        SELECT md5('plan-151')::uuid AS id, prosrc, proconfig FROM pg_proc
         WHERE oid = 'workhorse.dashboard_task_detail_v1(jsonb)'::regprocedure`);
      const { id, prosrc, proconfig } = source.rows[0]!;
      for (const setting of proconfig) {
        await client.query("SELECT set_config($1, $2, true)", setting.split("="));
      }
      const plan = await client.query<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>(
        `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${prosrc.replaceAll(/\bp_input\b/g, "$1::jsonb")}`,
        [{ id, health: { concurrency_policies: [] } }],
      );
      const nodes = planNodes(plan.rows[0]!["QUERY PLAN"][0]!.Plan);
      const branches = nodes
        .filter((node) => node["Node Type"] === "BitmapOr")
        .flatMap((node) => node.Plans ?? []);
      for (const index of [
        "task_dependency_pkey",
        "task_dependency_prerequisite_idx",
        "task_child_pkey",
        "task_child_child_task_id_key",
      ]) {
        expect(branches.find((node) => node["Index Name"] === index)).toMatchObject({
          "Node Type": "Bitmap Index Scan",
          "Actual Rows": 1,
          "Actual Loops": 1,
        });
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("reads 101 of 150 leases in one ordered scan before and after ANALYZE", async () => {
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`
        WITH tasks AS (
          INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, budget_name)
          SELECT 'leases', 'plan', '{}', 1,
                 CASE WHEN position <= 150 THEN 'shared' ELSE 'other-' || (position % 24) END
            FROM generate_series(1, 600) position
          RETURNING id, queue_name, budget_name
        )
        INSERT INTO workhorse.task_runtime(
          task_id, queue_name, state, budget_name, run_at, fence_token, worker_id,
          acquired_at, heartbeat_at, attempt_started_at, expires_at
        )
        SELECT id, queue_name, 'active', budget_name, now(), 1, 'worker',
               now(), now(), now(), now() + interval '1 hour' FROM tasks`);
      const source = await client.query<{
        prosrc: string;
        proconfig: string[];
        prosecdef: boolean;
      }>(`
        SELECT prosrc, proconfig, prosecdef FROM pg_proc
         WHERE oid = 'workhorse.dashboard_budget_at_capacity_v1(text,integer,timestamptz)'::regprocedure`);
      const { prosrc, proconfig, prosecdef } = source.rows[0]!;
      expect(prosecdef).toBe(false);
      const body = prosrc
        .replaceAll(/\bp_budget_name\b/g, "$1")
        .replaceAll(/\bp_max_active\b/g, "$2")
        .replaceAll(/\bp_now\b/g, "$3");
      const reads = async () => {
        const result = await client.query<{ rows: number }>(`
          SELECT (seq_tup_read + COALESCE(idx_tup_fetch, 0))::integer AS rows
            FROM pg_stat_xact_user_tables WHERE relid = 'workhorse.task_runtime'::regclass`);
        return result.rows[0]!.rows;
      };
      for (const analyzed of [false, true]) {
        if (analyzed) await client.query("ANALYZE workhorse.task_runtime");
        const before = await reads();
        const capacity = await client.query(`
          SELECT workhorse.dashboard_budget_at_capacity_v1('shared', 102, now()) AS capacity`);
        expect(capacity.rows[0].capacity).toBeNull();
        expect((await reads()) - before).toBe(101);
        await client.query("SAVEPOINT lease_plan");
        for (const setting of proconfig) {
          await client.query("SELECT set_config($1, $2, true)", setting.split("="));
        }
        for (const mode of ["force_generic_plan", "force_custom_plan"]) {
          await client.query(`SET LOCAL plan_cache_mode = ${mode}`);
          await client.query(`PREPARE lease_sample(text, integer, timestamptz) AS ${body}`);
          const plan = await client.query<{ "QUERY PLAN": Array<{ Plan: PlanNode }> }>(`
            EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) EXECUTE lease_sample('shared', 102, now())`);
          await client.query("DEALLOCATE lease_sample");
          const nodes = planNodes(plan.rows[0]!["QUERY PLAN"][0]!.Plan);
          expect(nodes.find((node) => node["Node Type"] === "Limit")?.Plans).toMatchObject([
            {
              "Node Type": "Index Scan",
              "Index Name": "task_runtime_active_budget_expiry_idx",
              "Index Cond": expect.stringContaining("budget_name ="),
              "Actual Rows": 101,
              "Actual Loops": 1,
            },
          ]);
        }
        await client.query("ROLLBACK TO lease_plan");
      }
      const edges = await client.query(`
        SELECT workhorse.dashboard_budget_at_capacity_v1('shared', 101, now()) AS full,
               workhorse.dashboard_budget_at_capacity_v1('shared', NULL, now()) AS unlimited,
               workhorse.dashboard_budget_at_capacity_v1('other-1', 101, now()) AS available,
               workhorse.dashboard_budget_at_capacity_v1('shared', 1, now() + interval '1 hour') AS expired`);
      expect(edges.rows[0]).toEqual({
        full: true,
        unlimited: null,
        available: false,
        expired: null,
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
