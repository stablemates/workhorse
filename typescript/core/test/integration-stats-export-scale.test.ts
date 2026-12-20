import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabaseTestHarness } from "./support/db.js";
import { resetStatsState, statsExport } from "./support/stats-export-seed.js";

// Spec section 12, risk 1: one export finishes inside the 15,000 ms read bound on a large history,
// and each limited read plans as an index scan with its limit and no sort of its whole source. The
// seed is larger than every row limit, once, and the test reads it a few times. It is bounded: it
// generates no load beyond this seed.
const database = createDatabaseTestHarness(import.meta.url, { max: 2 });
const pool = database.pool;
const READ_BOUND_MS = 15_000;

beforeAll(async () => {
  await database.setup();
  await resetStatsState(pool, { retentionDays: 90 });
  // 2,000 pairs in 20 queues over 200 hours: 400,000 hour rows, twice the stats row limit.
  await pool.query(
    `INSERT INTO workhorse.task_stat_bucket_hour(
       bucket_start, queue_name, task_type, enqueued, attempt_succeeded, attempt_retry,
       attempt_duration_ms, wait_sketch
     )
     SELECT state.hourly_rolled_up_through - make_interval(hours => h), 'scale-q' || q, 'type-' || t,
            3, 2, 1, 900, jsonb_build_object((100 + t % 50)::text, 3)
       FROM workhorse.task_stat_state state, generate_series(1, 200) h, generate_series(1, 20) q,
            generate_series(1, 100) t
      WHERE state.singleton`,
  );
  // 400 days of day rows for the same pairs.
  await pool.query(
    `INSERT INTO workhorse.task_stat_bucket_day(bucket_start, queue_name, task_type, enqueued)
     SELECT state.daily_rolled_up_through - make_interval(days => d), 'scale-q' || q, 'type-' || t, 70
       FROM workhorse.task_stat_state state, generate_series(1, 400) d, generate_series(1, 20) q,
            generate_series(1, 100) t
      WHERE state.singleton`,
  );
  // 210,000 full-tier and 210,000 fast-tier live tasks, all created in the observed window: more
  // than the live row limit of each table and four times the task row limit.
  await pool.query(
    `WITH task AS (
       INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, concurrency_key, created_at)
       SELECT 'scale-q' || (n % 20), 'type-' || (n % 100), '{"k": 1}', 1 + n % 5, 'key-' || (n % 997),
              clock_timestamp() - make_interval(secs => n / 10.0)
         FROM generate_series(1, 210000) n
       RETURNING id, queue_name
     )
     INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, ready_at, sequence)
     SELECT id, queue_name, 'ready', now(), now(), nextval('workhorse.ready_sequence_seq') FROM task`,
  );
  await pool.query(
    `WITH task AS (
       INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, created_at)
       SELECT 'scale-fast' || (n % 5), 'fast-' || (n % 40), '{}', 3,
              clock_timestamp() - make_interval(secs => n / 10.0)
         FROM generate_series(1, 210000) n
       RETURNING id, queue_name, task_type
     )
     INSERT INTO workhorse.fast_task_runtime(
       task_id, queue_name, task_type, state, run_at, sequence, payload, result_max_bytes, redact,
       max_attempts, enqueued_at
     )
     SELECT id, queue_name, task_type, 'ready', now(), 1, '{}', 1000, false, 3, now() FROM task`,
  );
  // 120,000 failing attempts in the observed window, 2.4 times the attempt row limit.
  await pool.query(
    `INSERT INTO workhorse.attempt_history(
       task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
       error, occurred_at
     )
     SELECT task.id, 1, 1, 'w', CASE WHEN n % 3 = 0 THEN 'failed' ELSE 'retry' END, now(), now(), now(),
            jsonb_build_object('name', 'Error' || (n % 60), 'message', repeat('m', 200)),
            clock_timestamp() - make_interval(secs => n * 0.7)
       FROM (SELECT id, row_number() OVER () AS n FROM workhorse.task LIMIT 120000) task`,
  );
  // 3,000 budgets with a rate and a token bucket, 1,000 more than the budget row limit; the first
  // 20 hold 1,100 active leases each.
  await pool.query(
    `WITH budget AS (
       INSERT INTO workhorse.budget(budget_name, namespace, max_active, rate_limit, rate_interval_ms, rate_burst)
       SELECT 'budget-' || lpad(b::text, 4, '0'), 'ns-' || (b % 7), 100, 10, 1000, 10
         FROM generate_series(1, 3000) b
       RETURNING budget_name
     )
     INSERT INTO workhorse.budget_bucket(budget_name, tokens, refilled_at)
     SELECT budget_name, 0, clock_timestamp() FROM budget`,
  );
  await pool.query(
    `WITH task AS (
       INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, budget_name)
       SELECT 'scale-budget', 'lease', '{}', 1, 'budget-' || lpad((1 + n % 20)::text, 4, '0')
         FROM generate_series(1, 22000) n
       RETURNING id, budget_name
     )
     INSERT INTO workhorse.task_runtime(
       task_id, queue_name, state, run_at, worker_id, acquired_at, heartbeat_at, expires_at,
       fence_token, attempt_started_at, budget_name
     )
     SELECT id, 'scale-budget', 'active', now(), 'w', now(), now(), now() + interval '1 hour', 1,
            now(), budget_name
       FROM task`,
  );
  // 5,000 live workers with 50 queues each: one of the 20 stats queues and 49 of 10,000 worker
  // queues. Registry pruning keeps worker_registry small, so the worker read is a plain read of
  // the table, with no row limit. The 10-minute registry interval keeps the workers live for the
  // whole test.
  await pool.query(
    `INSERT INTO workhorse.worker_registry(
       worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
       poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
       queue_names, last_heartbeat_at
     )
     SELECT 'worker-' || n, gen_random_uuid(), 'host', 1, 'scale-q' || (1 + n % 20), 8, 30000,
            10000, 1000, 1000, 1000, 600000,
            ARRAY['scale-q' || (1 + n % 20)]
              || ARRAY(SELECT 'scale-w' || lpad(((n * 49 + k) % 10000)::text, 5, '0')
                         FROM generate_series(1, 49) k),
            clock_timestamp() - make_interval(secs => n / 1000.0)
       FROM generate_series(1, 5000) n`,
  );
  await pool.query(
    `INSERT INTO workhorse.rate_limit_policy(queue_name, namespace, rate_limit, rate_interval_ms, rate_burst)
     SELECT 'scale-q' || q, 'scale', 100, 1000, 50 FROM generate_series(1, 20) q`,
  );
  await pool.query("ANALYZE");
}, 600_000);

afterAll(async () => {
  await database.teardown();
}, 120_000);

/** The plan of one statement, with jit and enable_bitmapscan off as the function runs. */
async function plan(statement: string, parameters: unknown[] = [], options = ""): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL jit = off");
    await client.query("SET LOCAL enable_bitmapscan = off");
    const result = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN ${options ? `(${options}) ` : ""}${statement}`,
      parameters,
    );
    await client.query("ROLLBACK");
    return result.rows.map((row) => row["QUERY PLAN"]).join("\n");
  } finally {
    client.release();
  }
}

/** A sort node that reads its whole source before the limit. A Merge Append only names a key. */
const fullSort = /(^|->)\s*(Incremental )?Sort\s+\(/m;

/** The text of migration 0114. */
function migrationSource(): string {
  return readFileSync(
    new URL("../../../sql/migrations/0114-export-statistics-and-settings.sql", import.meta.url),
    "utf8",
  );
}

/** One part of migration 0114, from a start marker to an end marker, with the constants in place. */
function workerPart(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < start) throw new Error(`"${startMarker}" is not in migration 0114`);
  return source
    .slice(start, end)
    .replaceAll("c_workers", "1000")
    .replaceAll("c_worker_queues", "32")
    .replaceAll("v_now", "statement_timestamp()")
    .replaceAll("v_queue_ids", "$1::jsonb");
}

/**
 * The two worker statements of dashboard_stats_export_v1, taken from migration 0114 as the
 * function runs them: the count of the live workers, and the workers rows that worker_out builds
 * from the first 1,000 live workers.
 */
function workerStatements(): { count: string; rows: string } {
  const source = migrationSource();
  const count = workerPart(
    source,
    "  SELECT LEAST(count(*), c_workers)::integer, count(*) > c_workers\n",
    "         );\n",
  ).replace("    INTO v_worker_rows, v_worker_hit\n", "");
  const rows = workerPart(source, "  ), worker_live AS (\n", "  ), pair_out AS (\n");
  return {
    count: `${count}         )`,
    rows: `WITH ${rows.slice("  ), ".length)}) SELECT jsonb_array_length(rows) AS rows FROM worker_out`,
  };
}

/** The queue ids that the queue cap keeps: the 20 stats queues and 1,980 worker queues. */
const keptQueueIds = JSON.stringify(
  Object.fromEntries(
    [
      ...Array.from({ length: 20 }, (_, index) => `scale-q${index + 1}`),
      ...Array.from({ length: 1980 }, (_, index) => `scale-w${String(index).padStart(5, "0")}`),
    ].map((name, index) => [name, index + 1]),
  ),
);

/** The worker statements and the grouped live queue names, as the export reads them. */
async function timedWorkerRead(): Promise<{ ms: number; served: number; rows: number }> {
  const statements = workerStatements();
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL jit = off");
    await client.query("SET LOCAL enable_bitmapscan = off");
    const started = performance.now();
    await client.query(statements.count);
    const rows = await client.query<{ rows: number }>(statements.rows, [keptQueueIds]);
    const result = await client.query<{ served: number }>(
      `SELECT count(*)::integer AS served
         FROM workhorse.stats_export_worker_queues_internal_v1(statement_timestamp())`,
    );
    const ms = performance.now() - started;
    await client.query("ROLLBACK");
    client.release();
    return { ms, served: result.rows[0]!.served, rows: rows.rows[0]!.rows };
  } catch (error) {
    // A failed statement leaves the transaction open, so the pool must not reuse the client.
    client.release(true);
    throw error;
  }
}

async function timed(input: object): Promise<{ ms: number; bytes: number }> {
  const started = performance.now();
  const document = await statsExport(pool, input);
  const ms = performance.now() - started;
  return { ms, bytes: document.coverage.size.bytes };
}

describe("statistics export on a large history", () => {
  it("finishes each read inside the 15,000 ms bound", async () => {
    const runs = {
      defaultHour: await timed({}),
      defaultHourAgain: await timed({}),
      ninetyDaysAllPairs: await timed({
        windowDays: 90,
        pairLimit: 200,
        includeErrorMessages: true,
      }),
      dayGrain400: await timed({ grain: "day", windowDays: 400, pairLimit: 200 }),
    };
    console.info(`statistics export timings: ${JSON.stringify(runs)}`);
    for (const run of Object.values(runs)) expect(run.ms).toBeLessThan(READ_BOUND_MS);
    // The worker part on its own: 5,000 live workers with 50 queues each.
    const workerRuns = [await timedWorkerRead(), await timedWorkerRead(), await timedWorkerRead()];
    console.info(`statistics export worker read timings: ${JSON.stringify(workerRuns)}`);
    for (const run of workerRuns) {
      expect(run.served).toBe(10_020);
      expect(run.rows).toBe(1000);
      expect(run.ms).toBeLessThan(READ_BOUND_MS);
    }
    const document = await statsExport(pool, { windowDays: 90 });
    expect(document.coverage.stats.limitHit).toBe(true);
    expect(document.coverage.snapshot.liveLimitHit).toBe(true);
    expect(document.coverage.observed.taskLimitHit).toBe(true);
    expect(document.coverage.observed.attemptLimitHit).toBe(true);
    expect(document.coverage.tables.workers.limitHit).toBe(true);
    expect(document.tables.workers.rows).toHaveLength(1000);
  }, 300_000);

  it("plans each limited read as an index scan with its limit and no sort of the source", async () => {
    const window = `now() - interval '7 days'`;
    const cases: {
      name: string;
      statement: string;
      parameters?: unknown[];
      scan: RegExp;
    }[] = [
      {
        name: "stats rows",
        statement: `SELECT bucket_start, queue_name, task_type, enqueued, wait_sketch
                      FROM workhorse.task_stat_bucket_hour
                     WHERE bucket_start >= ${window} AND bucket_start < now()
                     ORDER BY bucket_start DESC LIMIT 200001`,
        scan: /Limit[\s\S]*Index Scan Backward using task_stat_bucket_hour_pkey/,
      },
      {
        name: "day rows",
        statement: `SELECT bucket_start FROM workhorse.task_stat_bucket_day
                     WHERE bucket_start >= now() - interval '400 days' AND bucket_start < now()
                     ORDER BY bucket_start DESC LIMIT 200001`,
        scan: /Limit[\s\S]*Index (Only )?Scan Backward using task_stat_bucket_day_pkey/,
      },
      {
        name: "earliest bucket",
        statement: "SELECT min(bucket_start) FROM workhorse.task_stat_bucket_hour",
        scan: /Index Only Scan using task_stat_bucket_hour_pkey/,
      },
      {
        name: "task rows",
        statement: `SELECT queue_name, task_type, max_attempts, retry_policy FROM workhorse.task
                     WHERE created_at >= now() - interval '24 hours' AND created_at < now()
                     ORDER BY created_at DESC, id DESC LIMIT 100001`,
        scan: /Limit[\s\S]*Index Scan Backward using task_created_retention_idx/,
      },
      {
        name: "attempt rows",
        statement: `SELECT task_id, outcome, error->>'name' FROM workhorse.attempt_history
                     WHERE occurred_at >= now() - interval '24 hours' AND occurred_at < now()
                     ORDER BY occurred_at DESC, attempt_id DESC LIMIT 50001`,
        scan: /Limit[\s\S]*(Merge Append[\s\S]*)?Index Scan Backward using attempt_history_\w*pkey/,
      },
      {
        name: "task lookups for attempts",
        statement: `SELECT (SELECT ARRAY[task.queue_name, task.task_type] FROM workhorse.task task
                             WHERE task.id = attempt.task_id)
                      FROM (
                        SELECT task_id FROM workhorse.attempt_history
                         WHERE occurred_at >= now() - interval '24 hours'
                         ORDER BY occurred_at DESC, attempt_id DESC LIMIT 50001
                      ) attempt`,
        scan: /SubPlan[\s\S]*Index Scan using task_pkey/,
      },
      {
        name: "task lookups for full-tier live rows",
        statement: `WITH full_read AS MATERIALIZED (
                      SELECT task_id, queue_name, state, wait_name, ready_at FROM workhorse.task_runtime
                       ORDER BY task_id LIMIT 200001
                    )
                    SELECT kept.queue_name, kept.state, kept.wait_name, kept.ready_at,
                           (SELECT task.task_type FROM workhorse.task task WHERE task.id = kept.task_id)
                      FROM full_read kept`,
        scan: /Limit[\s\S]*Index Scan using task_runtime_pkey[\s\S]*SubPlan[\s\S]*Index Scan using task_pkey/,
      },
      {
        name: "budget active leases",
        statement: `SELECT expires_at FROM workhorse.task_runtime
                     WHERE state = 'active' AND budget_name = $1
                     ORDER BY budget_name, task_id LIMIT 1001`,
        parameters: ["budget-0001"],
        scan: /Limit[\s\S]*Index Scan using task_runtime_active_budget_expiry_idx/,
      },
      {
        name: "admission shards",
        statement: "SELECT tokens FROM workhorse.admission_shard WHERE queue_name = $1",
        parameters: ["scale-q1"],
        scan: /Index Scan using admission_shard_pkey|Seq Scan on admission_shard/,
      },
      {
        name: "budgets",
        statement: "SELECT * FROM workhorse.budget ORDER BY budget_name LIMIT 2001",
        scan: /Limit[\s\S]*Index Scan using budget_pkey/,
      },
      {
        name: "budget token buckets",
        statement: `SELECT bucket.tokens
                      FROM (SELECT budget_name, rate_limit FROM workhorse.budget
                             ORDER BY budget_name LIMIT 2000) kept
                      LEFT JOIN LATERAL (
                        SELECT stored.tokens FROM workhorse.budget_bucket stored
                         WHERE kept.rate_limit IS NOT NULL AND stored.budget_name = kept.budget_name
                         LIMIT 1
                      ) bucket ON true`,
        scan: /Nested Loop Left Join[\s\S]*Index Scan using budget_bucket_pkey/,
      },
      {
        name: "live rows",
        statement: `SELECT task_id, queue_name, state FROM workhorse.task_runtime
                     ORDER BY task_id LIMIT 200001`,
        scan: /Limit[\s\S]*Index Scan using task_runtime_pkey/,
      },
      {
        name: "fast live rows",
        statement: `SELECT task_id, queue_name, task_type, state FROM workhorse.fast_task_runtime
                     ORDER BY task_id LIMIT 200001`,
        scan: /Limit[\s\S]*Index Scan using fast_task_runtime_pkey/,
      },
    ];
    const plans: Record<string, string> = {};
    for (const entry of cases) {
      const text = await plan(entry.statement, entry.parameters);
      plans[entry.name] = text;
      expect({ name: entry.name, matches: entry.scan.test(text) }).toEqual({
        name: entry.name,
        matches: true,
      });
      const sorted = fullSort.test(text);
      expect({ name: entry.name, fullSort: sorted }).toEqual({
        name: entry.name,
        fullSort: false,
      });
      expect({
        name: entry.name,
        seqScan: /Seq Scan on budget_bucket/.test(text),
      }).toEqual({ name: entry.name, seqScan: false });
    }
    // The lease reads run for the first 100 budgets only: the lateral read is inside a set that
    // the budget position limits first.
    const leases = await plan(
      `WITH budget_read AS MATERIALIZED (
         SELECT budget_name, row_number() OVER (ORDER BY budget_name) AS position
           FROM (SELECT budget_name FROM workhorse.budget ORDER BY budget_name LIMIT 2001) budget
       )
       SELECT budget_read.budget_name, lease.read_entries
         FROM (SELECT budget_name FROM budget_read WHERE position <= 100) budget_read
         CROSS JOIN LATERAL (
           SELECT count(*) AS read_entries
             FROM (
               SELECT runtime.expires_at FROM workhorse.task_runtime runtime
                WHERE runtime.state = 'active' AND runtime.budget_name = budget_read.budget_name
                ORDER BY runtime.budget_name, runtime.task_id LIMIT 1001
             ) entry
         ) lease`,
      [],
      "ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF",
    );
    plans["budget lease reads"] = leases;
    expect(leases).toMatch(
      /Index (Only )?Scan using task_runtime_active_budget_expiry_idx[^\n]*loops=100\)/,
    );
    console.info(
      `statistics export plans:\n${Object.entries(plans)
        .map(([name, text]) => `## ${name}\n${text}`)
        .join("\n")}`,
    );
  }, 120_000);
});
