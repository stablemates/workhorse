import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { orderedJson } from "../src/stats-export/json.js";
import { serializeExport, STATS_EXPORT_FILE_LIMIT_BYTES } from "../src/stats-export/index.js";
import type { StatsExportDocument, StatsExportTableName } from "../src/stats-export/index.js";
import { createDatabaseTestHarness } from "./support/db.js";
import { resetStatsState, rowsOf, statsExport } from "./support/stats-export-seed.js";

// Each read of dashboard_stats_export_v1 has a hard row limit, and the document has a size budget
// (spec section 7). These tests hit each limit with seeded rows.
const database = createDatabaseTestHarness(import.meta.url, { max: 2 });
const pool = database.pool;
const HOUR = 3_600_000;

beforeAll(async () => {
  await database.setup();
}, 120_000);

afterAll(async () => {
  await database.teardown();
});

beforeEach(async ({ signal }) => {
  await database.reset({ signal });
  await resetStatsState(pool, { retentionDays: 90 });
});

/** The rows of one table that one call of the function read, by the table statistics. */
async function rowsRead(table: string, input: object): Promise<number> {
  const client = await pool.connect();
  const counter = async () => {
    const result = await client.query<{ read: string }>(
      `SELECT COALESCE(sum(seq_tup_read + COALESCE(idx_tup_fetch, 0)), 0)::text AS read
         FROM pg_stat_xact_user_tables
        WHERE schemaname = 'workhorse' AND (relname = $1 OR relname LIKE $1 || '\\_%')`,
      [table],
    );
    return Number(result.rows[0]!.read);
  };
  try {
    await client.query("BEGIN");
    const before = await counter();
    await client.query("SELECT workhorse.dashboard_stats_export_v1($1::jsonb)", [
      JSON.stringify(input),
    ]);
    const after = await counter();
    await client.query("ROLLBACK");
    return after - before;
  } finally {
    client.release();
  }
}

describe("statistics export row limits", () => {
  it("drops the partial oldest bucket at the stats row limit and keeps whole buckets under the output limit", async () => {
    // 100 queues with 10 task types each, in 201 hour buckets: 201,000 rows.
    await pool.query(
      `INSERT INTO workhorse.task_stat_bucket_hour(bucket_start, queue_name, task_type, enqueued)
       SELECT state.hourly_rolled_up_through - make_interval(hours => h), 'limit-q' || q, 'type-' || t, 1
         FROM workhorse.task_stat_state state, generate_series(1, 201) h,
              generate_series(1, 100) q, generate_series(1, 10) t
        WHERE state.singleton`,
    );
    await pool.query("ANALYZE workhorse.task_stat_bucket_hour");
    const document = await statsExport(pool, { windowDays: 90 });
    const stats = document.coverage.stats;
    expect(stats.limitHit).toBe(true);
    expect(stats.sourceRowsRead).toBe(200_000);
    const rows = rowsOf(document, "stats");
    expect(rows.length).toBeLessThanOrEqual(20_000);
    const buckets = new Map<string, number>();
    for (const row of rows)
      buckets.set(row.bucketStart as string, (buckets.get(row.bucketStart as string) ?? 0) + 1);
    // The 50 named pairs fill the first five queues in byte order, so each of the other 95 queues
    // has one overflow pair: 145 rows in each whole bucket.
    for (const count of buckets.values()) expect(count).toBe(145);
    const oldest = [...buckets.keys()].toSorted()[0]!;
    expect(stats.from).toBe(oldest);
    expect(Date.parse(stats.from)).toBeGreaterThan(Date.parse(stats.requestedFrom));
    expect(document.coverage.tables.stats.limitHit).toBe(true);
    // The limited read and the one-row probe of the earliest bucket.
    expect(await rowsRead("task_stat_bucket_hour", { windowDays: 90 })).toBeLessThanOrEqual(
      200_010,
    );
  }, 120_000);

  it("bounds the live rows, the task rows and the attempt rows", async () => {
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, concurrency_key, created_at)
         SELECT 'live-limit', 'type-' || (n % 3), '{}', 3, 'key-' || (n % 7),
                clock_timestamp() - make_interval(secs => n / 10.0)
           FROM generate_series(1, 200001) n
         RETURNING id, task_type
       )
       INSERT INTO workhorse.fast_task_runtime(
         task_id, queue_name, task_type, state, run_at, sequence, payload, result_max_bytes, redact,
         max_attempts, enqueued_at
       )
       SELECT id, 'live-limit', task_type, 'ready', clock_timestamp() - interval '1 minute', 1, '{}',
              1000, false, 3, clock_timestamp()
         FROM task`,
    );
    await pool.query(
      `INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
         error, occurred_at
       )
       SELECT task.id, 1, 1, 'w', 'retry', now(), now(), now(),
              jsonb_build_object('name', 'E' || (row_number() OVER () % 4), 'message', 'm'),
              clock_timestamp() - make_interval(secs => (row_number() OVER ())::double precision)
         FROM (SELECT id FROM workhorse.task LIMIT 50001) task`,
    );
    await pool.query(
      "ANALYZE workhorse.task, workhorse.fast_task_runtime, workhorse.attempt_history",
    );
    const document = await statsExport(pool);
    expect(document.coverage.snapshot).toMatchObject({ liveRowsRead: 200_000, liveLimitHit: true });
    const backlog = rowsOf(document, "backlog");
    expect(backlog.every((row) => row.oldestReadyAgeMs === null)).toBe(true);
    expect(backlog.reduce((sum, row) => sum + (row.ready as number), 0)).toBe(200_000);
    expect(document.coverage.observed).toMatchObject({
      taskRowsRead: 100_000,
      taskLimitHit: true,
      attemptRowsRead: 50_000,
      attemptLimitHit: true,
    });
    const spread = rowsOf(document, "keySpread");
    expect(spread.reduce((sum, row) => sum + (row.tasks as number), 0)).toBe(100_000);
    const hours = document.coverage.observed.errorHours;
    const oldest = Date.parse(document.coverage.observed.attemptRowsOldest!);
    expect(Date.parse(hours.from)).toBeGreaterThanOrEqual(oldest);
    expect(Date.parse(hours.from) - oldest).toBeLessThan(HOUR);
    const hourly = rowsOf(document, "errorsHourly");
    expect(hourly.reduce((sum, row) => sum + (row.attempts as number), 0)).toBeLessThanOrEqual(
      50_000,
    );
    // The merge of the history partitions reads at most one more row in each partition.
    expect(await rowsRead("attempt_history", {})).toBeLessThanOrEqual(50_001 + 20);
    expect(await rowsRead("fast_task_runtime", {})).toBeLessThanOrEqual(200_001);
  }, 180_000);

  it.each([
    {
      table: "task_runtime",
      insert: `INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, ready_at, sequence)
               SELECT id, queue_name, 'ready', now(), now(), nextval('workhorse.ready_sequence_seq')
                 FROM task`,
    },
    {
      table: "fast_task_runtime",
      insert: `INSERT INTO workhorse.fast_task_runtime(
                 task_id, queue_name, task_type, state, run_at, sequence, payload, result_max_bytes,
                 redact, max_attempts, enqueued_at
               )
               SELECT id, queue_name, 'job', 'ready', now(), 1, '{}', 1000, false, 1, now()
                 FROM task`,
    },
  ])(
    "keeps the same $table rows at the live row limit when the physical order changes",
    async ({ table, insert }) => {
      // A function with a live row limit of 2 replaces the export in this transaction only. Three
      // live tasks go in with the highest task_id first, and CLUSTER then puts them in task_id
      // order. The read keeps the two lowest task_ids before and after: queues a and m.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(liveLimitExport(2));
        // created_at is out of the observed window, so only the live read names the queues.
        await client.query(
          `WITH task AS (
             INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts, created_at)
             VALUES ('00000000-0000-0000-0000-000000000003', 'z', 'job', '{}', 1, now() - interval '2 days'),
                    ('00000000-0000-0000-0000-000000000002', 'm', 'job', '{}', 1, now() - interval '2 days'),
                    ('00000000-0000-0000-0000-000000000001', 'a', 'job', '{}', 1, now() - interval '2 days')
             RETURNING id, queue_name
           )
           ${insert}`,
        );
        const read = async () => {
          const document = (
            await client.query<{ document: StatsExportDocument }>(
              `SELECT workhorse.dashboard_stats_export_v1('{"pairLimit": 1}'::jsonb) AS document`,
            )
          ).rows[0]!.document;
          return {
            read: document.coverage.snapshot.liveRowsRead,
            limitHit: document.coverage.snapshot.liveLimitHit,
            named: rowsOf(document, "pairs")
              .filter((row) => row.pairKind === "named")
              .map((row) => row.queue),
            queues: rowsOf(document, "queues").map((row) => [row.queueId, row.queue]),
          };
        };
        const expected = {
          read: 2,
          limitHit: true,
          named: ["a"],
          queues: [
            [1, "a"],
            [2, "m"],
          ],
        };
        expect(await read()).toEqual(expected);
        await client.query(`CLUSTER workhorse.${table} USING ${table}_pkey`);
        expect(await read()).toEqual(expected);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );

  it("keeps 1,000 workers, the most recently seen first", async () => {
    await pool.query(
      `INSERT INTO workhorse.worker_registry(
         worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
         poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
         queue_names, last_heartbeat_at
       )
       SELECT 'worker-' || n, gen_random_uuid(), 'host', 1, 'workers-q', 2, 30000, 10000, 1000, 1000,
              1000, 10000, ARRAY['workers-q'], clock_timestamp() - make_interval(secs => n / 100.0)
         FROM generate_series(1, 1001) n`,
    );
    const document = await statsExport(pool);
    const workers = rowsOf(document, "workers");
    expect(workers).toHaveLength(1000);
    expect(workers[0]!.worker).toBe("w1");
    expect(document.coverage.tables.workers.limitHit).toBe(true);
    // The queue counts every live worker, also the one that the workers table does not keep.
    expect(rowsOf(document, "queues")[0]).toMatchObject({
      liveWorkers: 1001,
      liveWorkerSlots: 2002,
    });
  });
});

/** `count` stale registrations with the registry interval, one hour without a heartbeat. */
async function staleWorkers(prefix: string, count: number, intervalMs: number): Promise<void> {
  await pool.query(
    `INSERT INTO workhorse.worker_registry(
       worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
       poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
       queue_names, last_heartbeat_at
     )
     SELECT $1 || n, gen_random_uuid(), 'host', 1, 'stale-q', 4, 30000, 10000, 1000, 1000,
            1000, $3, ARRAY['stale-q'], clock_timestamp() - interval '1 hour'
       FROM generate_series(1, $2::integer) n`,
    [prefix, count, intervalMs],
  );
}

describe("statistics export live workers", () => {
  it("sets workers.limitHit only when more than 1,000 workers are live", async () => {
    // 1,000 live workers and 1,500 stale registrations with a 60,000 ms interval. The stale rows
    // are not live, so the export keeps every live worker and no limit hits.
    await pool.query(
      `INSERT INTO workhorse.worker_registry(
         worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
         poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
         queue_names, last_heartbeat_at
       )
       SELECT 'live-' || n, gen_random_uuid(), 'host', 1, 'live-q', 2, 30000, 10000, 1000, 1000,
              1000, 5000, ARRAY['live-q'], clock_timestamp() - make_interval(secs => n / 100.0)
         FROM generate_series(1, 1000) n`,
    );
    await staleWorkers("stale-long-", 1500, 60_000);
    let document = await statsExport(pool);
    expect(rowsOf(document, "workers")).toHaveLength(1000);
    expect(document.coverage.tables.workers.limitHit).toBe(false);

    // One more live worker, with a 3,000,000 ms interval and a heartbeat 2 hours ago: it is live
    // for 9,000 seconds and is older than every stale registration. It is the 1,001st live
    // worker, so the workers table misses it, but its queue counts it.
    await pool.query(
      `INSERT INTO workhorse.worker_registry(
         worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
         poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
         queue_names, last_heartbeat_at
       ) VALUES ('slow', gen_random_uuid(), 'host', 1, 'slow-q', 6, 30000, 10000, 1000, 1000, 1000,
                 3000000, ARRAY['slow-q'], clock_timestamp() - interval '2 hours')`,
    );
    document = await statsExport(pool);
    expect(rowsOf(document, "workers")).toHaveLength(1000);
    expect(document.coverage.tables.workers.limitHit).toBe(true);
    const queues = new Map(rowsOf(document, "queues").map((queue) => [queue.queue, queue]));
    expect(queues.get("slow-q")).toMatchObject({ liveWorkers: 1, liveWorkerSlots: 6 });
    expect(queues.get("live-q")).toMatchObject({ liveWorkers: 1000, liveWorkerSlots: 2000 });
    expect(queues.get("stale-q")).toBeUndefined();
  });

  it("keeps a live worker with a long registry interval behind stale registrations", async () => {
    // The review reproduction: 1,500 stale registrations with a 60,000 ms interval, and one live
    // worker with a 3,000,000 ms interval whose heartbeat is older than all of them.
    await staleWorkers("stale-long-", 1500, 60_000);
    await pool.query(
      `INSERT INTO workhorse.worker_registry(
         worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
         poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
         queue_names, last_heartbeat_at
       ) VALUES ('slow', gen_random_uuid(), 'host', 1, 'slow-q', 6, 30000, 10000, 1000, 1000, 1000,
                 3000000, ARRAY['slow-q'], clock_timestamp() - interval '2 hours')`,
    );
    const document = await statsExport(pool);
    expect(rowsOf(document, "workers")).toMatchObject([{ worker: "w1", concurrency: 6 }]);
    expect(document.coverage.tables.workers.limitHit).toBe(false);
  });

  it("orders workers with an equal heartbeat by the byte order of the worker ID", async () => {
    // 1,500 live workers with one heartbeat time, inserted in a shuffled order. leaseMs tells the
    // workers apart. The IDs mix cases and punctuation, so a linguistic collation orders them in a
    // different way from byte order.
    const ids = Array.from({ length: 1500 }, (_, index) =>
      index % 3 === 0 ? `Tie_${index}` : index % 3 === 1 ? `tie-${index}` : `TIE.${index}`,
    );
    const shuffled = ids
      .map((id, index) => ({ id, key: (index * 7919) % 1500 }))
      .toSorted((left, right) => left.key - right.key)
      .map(({ id }) => id);
    await pool.query(
      `INSERT INTO workhorse.worker_registry(
         worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
         poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
         queue_names, last_heartbeat_at
       )
       SELECT id, gen_random_uuid(), 'host', 1, 'tie-q', 2, 30000 + position::integer, 10000, 1000,
              1000, 1000, 5000, ARRAY['tie-q'], date_trunc('second', clock_timestamp())
         FROM unnest($1::text[]) WITH ORDINALITY ids(id, position)`,
      [shuffled],
    );
    const leaseOf = new Map(shuffled.map((id, index) => [id, 30000 + index + 1]));
    const expected = ids
      .toSorted((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
      .slice(0, 1000)
      .map((id, index) => ({ worker: `w${index + 1}`, leaseMs: leaseOf.get(id) }));
    const first = await statsExport(pool);
    const second = await statsExport(pool);
    for (const document of [first, second]) {
      expect(
        rowsOf(document, "workers").map(({ worker, leaseMs }) => ({ worker, leaseMs })),
      ).toEqual(expected);
      expect(document.coverage.tables.workers.limitHit).toBe(true);
    }
  });
});

describe("statistics export bounded reads of the budget buckets", () => {
  it("looks up the token bucket of the exported budgets only", async () => {
    // 3,000 budgets with a rate and a bucket: the export keeps 2,000. A join can read all 3,000
    // buckets.
    await pool.query(
      `WITH budget AS (
         INSERT INTO workhorse.budget(budget_name, namespace, rate_limit, rate_interval_ms, rate_burst)
         SELECT 'bucket-' || lpad(n::text, 4, '0'), 'ns', 4, 1000, 4 FROM generate_series(1, 3000) n
         RETURNING budget_name
       )
       INSERT INTO workhorse.budget_bucket(budget_name, tokens, refilled_at)
       SELECT budget_name, 0, clock_timestamp() FROM budget`,
    );
    await pool.query("ANALYZE workhorse.budget_bucket");
    await pool.query("ANALYZE workhorse.budget");
    expect(await rowsRead("budget_bucket", {})).toBeLessThanOrEqual(2000);
    const document = await statsExport(pool);
    const budgets = rowsOf(document, "budgets");
    expect(budgets).toHaveLength(2000);
    expect(document.coverage.tables.budgets.limitHit).toBe(true);
    // Each bucket refilled from 0 at its rate, capped at the burst of 4.
    for (const budget of budgets) {
      expect(budget.availableTokens).toBeGreaterThanOrEqual(0);
      expect(budget.availableTokens).toBeLessThanOrEqual(4);
    }
  });
});

/** A label whose JSON form needs an escape for each character, longer than the 256-byte cut. */
function label(prefix: string): string {
  return `${prefix}${'"'.repeat(300)}`;
}

/** The compact serialized size of one table's rows. */
function tableBytes(
  document: Awaited<ReturnType<typeof statsExport>>,
  table: StatsExportTableName,
) {
  return Buffer.byteLength(orderedJson(document.tables[table]));
}

describe("statistics export size budget", () => {
  it("cuts error hours, then stats, then errors in the fixed order and moves the coverage", async () => {
    // 1,000 queues, each with ten error names whose messages are cut to 2,048 bytes: about 20 MB of
    // errors. Stats rows and error hours exist too, so the budget cuts them first.
    await pool.query(
      `INSERT INTO workhorse.task_stat_bucket_hour(bucket_start, queue_name, task_type, enqueued)
       SELECT state.hourly_rolled_up_through - make_interval(hours => h), 'size-q' || q, 'type', 1
         FROM workhorse.task_stat_state state, generate_series(1, 5) h, generate_series(1, 1000) q
        WHERE state.singleton`,
    );
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT 'size-q' || q, 'type', '{}', 3 FROM generate_series(1, 1000) q
         RETURNING id
       )
       INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
         error, occurred_at
       )
       SELECT task.id, 1, 1, 'w', 'failed', now(), now(), now(),
              jsonb_build_object('name', 'Error' || e, 'message', repeat('x', 3000)),
              clock_timestamp() - interval '2 hours'
         FROM task, generate_series(1, 10) e`,
    );
    const document = await statsExport(pool, { includeErrorMessages: true });
    const truncated = document.coverage.size.truncated;
    expect(truncated.map((cut) => cut.table)).toEqual(["errorsHourly", "stats", "errors"]);
    expect(truncated.every((cut) => cut.stage === "sql")).toBe(true);
    expect(document.tables.errorsHourly.rows).toEqual([]);
    expect(document.tables.stats.rows).toEqual([]);
    expect(document.coverage.stats.emptyReason).toBe("cutBySize");
    expect(document.coverage.stats.from).toBe(document.coverage.stats.to);
    // Each hour up to the newest cut hour leaves the interval; the hours after it had no failing
    // attempt, so they stay inside it as zero.
    const attemptsHour = Math.floor((Date.now() - 2 * HOUR) / HOUR) * HOUR;
    expect(Date.parse(document.coverage.observed.errorHours.from)).toBeGreaterThan(attemptsHour);
    expect(document.coverage.size.bytes).toBeLessThanOrEqual(15_000_000);
    const errors = rowsOf(document, "errors");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.length).toBeLessThan(10_000);
    // The cut removes the rows with the fewest attempts first, then the highest pairId, so the kept
    // rows have the lowest pair ids.
    const kept = new Set(errors.map((row) => row.pairId as number));
    expect(Math.max(...kept)).toBeLessThan(1000);
    // No pair or error name without a kept row stays.
    const usedPairs = new Set(
      (
        ["stats", "backlog", "taskSettings", "keySpread", "errors", "errorsHourly"] as const
      ).flatMap((table) => rowsOf(document, table).map((row) => row.pairId)),
    );
    expect(rowsOf(document, "pairs").every((pair) => usedPairs.has(pair.pairId))).toBe(true);
    const serialized = serializeExport(document, { includeErrorNames: true });
    expect(serialized.bytes.length).toBeLessThanOrEqual(STATS_EXPORT_FILE_LIMIT_BYTES);
  }, 180_000);

  it("keeps every never-cut table under the worst-case bound at its row limits with escaped labels", async () => {
    await pool.query(
      `INSERT INTO workhorse.queue_control(queue_name)
       SELECT $1 || lpad(q::text, 4, '0') FROM generate_series(1, 2000) q`,
      [label("")],
    );
    // A rollup overflow row and an observed-only pair for each queue, and 200 named pairs.
    await pool.query(
      `INSERT INTO workhorse.task_stat_bucket_hour(bucket_start, queue_name, task_type, enqueued)
       SELECT state.hourly_rolled_up_through - interval '1 hour', $1 || lpad(q::text, 4, '0'),
              '__other__', 1
         FROM workhorse.task_stat_state state, generate_series(1, 2000) q
        WHERE state.singleton
       UNION ALL
       SELECT state.hourly_rolled_up_through - interval '1 hour', $1 || '0001',
              $1 || lpad(t::text, 4, '0'), 2
         FROM workhorse.task_stat_state state, generate_series(1, 200) t
        WHERE state.singleton`,
      [label("")],
    );
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT $1 || lpad(q::text, 4, '0'), 'observed', '{}', 3 FROM generate_series(1, 2000) q
         RETURNING id, queue_name
       )
       INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, ready_at, sequence)
       SELECT id, queue_name, 'ready', now(), now(), nextval('workhorse.ready_sequence_seq') FROM task`,
      [label("")],
    );
    // 2,000 budgets and namespaces with labels at the 256-byte limit.
    await pool.query(
      `INSERT INTO workhorse.budget(budget_name, namespace, max_active)
       SELECT left($1, 252) || lpad(b::text, 4, '0'), left($1, 252) || lpad(b::text, 4, '0'), 1
         FROM generate_series(1, 2000) b`,
      [label("")],
    );
    // 1,000 workers with more than 32 queues each.
    await pool.query(
      `INSERT INTO workhorse.worker_registry(
         worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
         poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
         queue_names, last_heartbeat_at
       )
       SELECT 'worker-' || n, gen_random_uuid(), 'host', 1, $1 || '0001', 100, 30000, 10000, 1000,
              1000, 1000, 10000,
              ARRAY(SELECT $1 || lpad(q::text, 4, '0') FROM generate_series(1, 40) q),
              clock_timestamp()
         FROM generate_series(1, 1000) n`,
      [label("")],
    );
    // 2,000 error names of 1,024 bytes that need escapes: ten in each of 200 pairs.
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT $1 || '0001', $1 || lpad(t::text, 4, '0'), '{}', 3 FROM generate_series(1, 200) t
         RETURNING id
       )
       INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
         error, occurred_at
       )
       SELECT task.id, 1, 1, 'w', 'failed', now(), now(), now(),
              jsonb_build_object(
                'name', repeat('"', 1000) || lpad((row_number() OVER ())::text, 6, '0')
              ),
              clock_timestamp() - interval '2 hours'
         FROM task, generate_series(1, 10) e`,
      [label("")],
    );
    const document = await statsExport(pool, { pairLimit: 200 });
    expect(document.coverage.tables.queues).toMatchObject({ rows: 2000, limitHit: false });
    expect(rowsOf(document, "budgets")).toHaveLength(2000);
    expect(rowsOf(document, "workers")).toHaveLength(1000);
    expect(rowsOf(document, "errorNames")).toHaveLength(2000);
    expect(rowsOf(document, "pairs").length).toBeGreaterThanOrEqual(4000);
    const bytes = Object.fromEntries(
      (["pairs", "queues", "backlog", "budgets", "policies", "workers", "errorNames"] as const).map(
        (table) => [table, tableBytes(document, table)],
      ),
    );
    const total = Object.values(bytes).reduce((sum, value) => sum + value, 0);
    console.info(`never-cut table bytes: ${JSON.stringify(bytes)} total ${total}`);
    // The worst case of these tables is 7,257,824 bytes (stats-export.test.ts builds it).
    expect(total).toBeLessThanOrEqual(7_257_824);
    for (const row of rowsOf(document, "budgets")) {
      expect(Buffer.byteLength(JSON.stringify(row.budget))).toBeLessThanOrEqual(256);
      expect(Buffer.byteLength(JSON.stringify(row.source))).toBeLessThanOrEqual(256);
    }
    expect(document.coverage.size.truncated).toEqual([]);
    // The final file with every alias stays under the client limit.
    const serialized = serializeExport(document, { aliasLabels: true });
    expect(serialized.bytes.length).toBeLessThanOrEqual(STATS_EXPORT_FILE_LIMIT_BYTES);
  }, 240_000);
});

/** dashboard_stats_export_v1 from migration 0114, with the live row limit set to `limit`. */
function liveLimitExport(limit: number): string {
  const source = readFileSync(
    new URL("../../../sql/migrations/0114-export-statistics-and-settings.sql", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("CREATE OR REPLACE FUNCTION workhorse.dashboard_stats_export_v1");
  const end = source.indexOf("\n$$;", start);
  const constant = "c_live_rows constant integer := 200000;";
  const text = source.slice(start, end + 4);
  if (start < 0 || end < start || !text.includes(constant))
    throw new Error("the live row limit is not in migration 0114");
  return text.replace(constant, `c_live_rows constant integer := ${limit};`);
}
