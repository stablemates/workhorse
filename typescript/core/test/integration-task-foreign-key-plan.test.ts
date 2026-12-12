import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runCliScript } from "./support/cli-process.js";
import { createIntegrationTestContext } from "./support/integration.js";

// SM-2084. Each task insert writes a task_query row, and the foreign key check of that row looks up
// the task by id. After an ANALYZE of an emptied task table, the planner estimates 0 task rows. Then
// task_pkey and task_created_retention_idx (created_at, id) have the same cost for that lookup, and
// the planner can choose the retention index. Each check then reads all of that index, so the time
// of an enqueue grows with the rows that the table holds, until the next ANALYZE. These tests record
// that plan choice and the two operator remedies that docs/architecture/operations.md states. If a
// schema change makes the check use task_pkey after a plain ANALYZE, update the first test and that
// section.

const database = createIntegrationTestContext(import.meta.url);

function health(...options: string[]) {
  return runCliScript(
    path.resolve(import.meta.dirname, "../src/cli/workhorse.ts"),
    ["health", "--database-url", database.databaseUrl, ...options],
    { cwd: path.resolve(import.meta.dirname, "../../.."), env: process.env },
  );
}

// 1,000 narrow rows fill fewer heap pages than the point where the column statistics of created_at
// make the retention index cost more. Thus the plan choice does not depend on earlier statistics.
const seedRows = 1000;
const refillRows = 1000;

async function insertTasks(rows: number, client: Pool | PoolClient = database.pool): Promise<void> {
  await client.query(
    `INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
     SELECT 'foreign-key-plan', 'foreign-key-plan.test', '{}'::jsonb, 1
       FROM generate_series(1, $1::integer)`,
    [rows],
  );
}

// Inserts the tasks in one statement and returns the index scans of that statement on the two task
// indexes that can serve the check. The counters show the plan that the foreign key checks used,
// not a plan of a copy of their query. The pending counters also hold the scans of earlier
// transactions of the backend, and they cannot flush inside a transaction, so the difference
// counts only this statement.
async function refillScans(): Promise<{ primaryKey: number; retention: number }> {
  const scans = `SELECT pg_stat_get_xact_numscans('workhorse.task_pkey'::regclass) AS primary_key,
                        pg_stat_get_xact_numscans('workhorse.task_created_retention_idx'::regclass)
                          AS retention`;
  const client = await database.pool.connect();
  try {
    await client.query("BEGIN");
    const before = await client.query<{ primary_key: string; retention: string }>(scans);
    await insertTasks(refillRows, client);
    const after = await client.query<{ primary_key: string; retention: string }>(scans);
    await client.query("COMMIT");
    return {
      primaryKey: Number(after.rows[0]!.primary_key) - Number(before.rows[0]!.primary_key),
      retention: Number(after.rows[0]!.retention) - Number(before.rows[0]!.retention),
    };
  } catch (error) {
    // An aborted transaction must not go back to the pool, or the next test fails on it.
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// A VACUUM truncates the empty pages only when no snapshot can still see the deleted rows.
// Autovacuum stays on for task_query and the history partitions that the cascade changes. If it
// analyzes one of them during the VACUUM, its snapshot can stop the truncation, so a few attempts
// run before the test fails.
async function vacuumUntilTruncated(): Promise<void> {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await database.pool.query("VACUUM (ANALYZE) workhorse.task");
    if ((await storedSize()).relpages === 0) return;
    await sleep(200);
  }
}

async function storedSize(): Promise<{ reltuples: number; relpages: number }> {
  const result = await database.pool.query<{ reltuples: number; relpages: number }>(
    "SELECT reltuples, relpages FROM pg_class WHERE oid = 'workhorse.task'::regclass",
  );
  return result.rows[0]!;
}

describe("task_query foreign key check after the task table empties", () => {
  beforeAll(async () => {
    // Autovacuum stays off for task, so only the statements of each test change its statistics.
    await database.pool.query("ALTER TABLE workhorse.task SET (autovacuum_enabled = false)");
  });

  beforeEach(async () => {
    await insertTasks(seedRows);
    await database.pool.query("DELETE FROM workhorse.task");
  });

  it("warns before and after a refill without changing the health verdict", async () => {
    await database.pool.query("ANALYZE workhorse.task");
    const empty = await health();
    expect(empty.code).toBe(0);
    expect(empty.stdout).toBe("Workhorse queue is healthy.\n");
    expect(empty.stderr).toContain("VACUUM (ANALYZE) workhorse.task");

    await insertTasks(refillRows);
    const result = await health("--json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).status).toEqual({ level: "healthy", reasons: [] });
    expect(result.stderr).toContain("ANALYZE workhorse.task");
    expect(result.stderr).toContain("enqueue");
  });

  it("clears the health warning after ANALYZE counts the new tasks", async () => {
    await database.pool.query("ANALYZE workhorse.task");
    await insertTasks(refillRows);
    await database.pool.query("ANALYZE workhorse.task");
    const result = await health();
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("reads the retention index after an ANALYZE stores 0 rows on the old pages", async () => {
    await database.pool.query("ANALYZE workhorse.task");
    const stored = await storedSize();
    expect(stored.reltuples).toBe(0);
    expect(stored.relpages).toBeGreaterThan(0);

    expect(await refillScans()).toEqual({ primaryKey: 0, retention: refillRows });
  });

  it("reads task_pkey after a VACUUM removes the empty pages", async () => {
    await vacuumUntilTruncated();
    expect(await storedSize()).toEqual({ reltuples: 0, relpages: 0 });

    expect(await refillScans()).toEqual({ primaryKey: refillRows, retention: 0 });
    const result = await health();
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("reads task_pkey again after an ANALYZE that counts rows", async () => {
    await database.pool.query("ANALYZE workhorse.task");
    await insertTasks(refillRows);
    await database.pool.query("ANALYZE workhorse.task");
    expect((await storedSize()).reltuples).toBe(refillRows);

    expect(await refillScans()).toEqual({ primaryKey: refillRows, retention: 0 });
  });
});
