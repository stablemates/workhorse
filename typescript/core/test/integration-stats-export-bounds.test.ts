import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  serializeExport,
  STATS_EXPORT_FILE_LIMIT_BYTES,
  type StatsExportDocument,
} from "../src/stats-export/index.js";
import { createDatabaseTestHarness } from "./support/db.js";
import {
  insertTask,
  insertWorker,
  resetStatsState,
  rowsOf,
  statsExport,
} from "./support/stats-export-seed.js";

// The bounds of dashboard_stats_export_v1 that do not depend on the size of one table: the queue
// cap and the pair membership of every table, the lease reads of the first 100 budgets, the error
// grouping, the UTC arithmetic of the windows, and the exact size count. Each seed is bounded.
const database = createDatabaseTestHarness(import.meta.url, { max: 2 });
const pool = database.pool;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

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

/** One export on a session with the given time zone and statement timeout. */
async function exportIn(
  timeZone: string,
  input: object = {},
  timeoutMs = 60_000,
): Promise<StatsExportDocument> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL TIME ZONE '${timeZone}'`);
    await client.query("SELECT set_config('statement_timeout', $1, true)", [String(timeoutMs)]);
    const result = await client.query<{ result: StatsExportDocument }>(
      "SELECT workhorse.dashboard_stats_export_v1($1::jsonb) AS result",
      [JSON.stringify(input)],
    );
    await client.query("COMMIT");
    return result.rows[0]!.result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** A label whose JSON form needs an escape for each character, longer than the 256-byte cut. */
function label(prefix: string): string {
  return `${prefix}${'"'.repeat(300)}`;
}

describe("statistics export queue cap", () => {
  it("folds the queues past 2,000 into one queueOverflow pair, so backlog rows stay bounded", async () => {
    // 70,000 queues with one live task each. Before the queue cap, each queue kept its own
    // exportOverflow pair, and the backlog had 70,000 rows.
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT $1 || lpad(n::text, 6, '0'), 'type', '{}', 3 FROM generate_series(1, 70000) n
         RETURNING id, queue_name
       )
       INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, ready_at, sequence)
       SELECT id, queue_name, 'ready', now(), now(), nextval('workhorse.ready_sequence_seq') FROM task`,
      [label("q")],
    );
    await pool.query("ANALYZE workhorse.task, workhorse.task_runtime");
    const document = await exportIn("UTC", {}, 15_000);
    const queues = rowsOf(document, "queues");
    expect(queues).toHaveLength(2000);
    expect(document.coverage.tables.queues.limitHit).toBe(true);
    const pairs = rowsOf(document, "pairs");
    expect(pairs.length).toBeLessThanOrEqual(50 + 2 * 2000 + 1);
    const overflow = pairs.filter((pair) => pair.pairKind === "queueOverflow");
    expect(overflow).toEqual([
      {
        pairId: pairs.length,
        queue: null,
        taskType: null,
        pairKind: "queueOverflow",
        queueId: null,
        taskTypeId: null,
      },
    ]);
    // Every other pair refers to a queues row.
    const queueIds = new Set(queues.map((queue) => queue.queueId));
    expect(
      pairs.filter((pair) => pair.pairKind !== "queueOverflow" && !queueIds.has(pair.queueId)),
    ).toEqual([]);
    const backlog = rowsOf(document, "backlog");
    expect(backlog.length).toBeLessThanOrEqual(50 + 2 * 2000 + 1);
    expect(backlog.reduce((sum, row) => sum + (row.ready as number), 0)).toBe(70_000);
    const overflowBacklog = backlog.find((row) => row.pairId === overflow[0]!.pairId)!;
    expect(overflowBacklog.ready).toBe(68_000);
    const file = serializeExport(document, { aliasLabels: true });
    expect(file.bytes.length).toBeLessThanOrEqual(STATS_EXPORT_FILE_LIMIT_BYTES);
  }, 240_000);

  it("marks a worker whose queue the cap dropped as truncated", async () => {
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT 'busy-' || lpad(n::text, 4, '0'), 'type', '{}', 3 FROM generate_series(1, 2000) n
         RETURNING id, queue_name
       )
       INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, ready_at, sequence)
       SELECT id, queue_name, 'ready', now(), now(), nextval('workhorse.ready_sequence_seq') FROM task`,
    );
    await pool.query(
      `INSERT INTO workhorse.worker_registry(
         worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
         poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
         queue_names, last_heartbeat_at
       ) VALUES
         ('dropped', gen_random_uuid(), 'host', 1, 'idle-only', 2, 30000, 10000, 1000, 1000, 1000,
          10000, ARRAY['idle-only'], clock_timestamp()),
         ('kept', gen_random_uuid(), 'host', 1, 'busy-0001', 2, 30000, 10000, 1000, 1000, 1000,
          10000, ARRAY['busy-0001'], clock_timestamp() - interval '1 second')`,
    );
    const document = await statsExport(pool);
    expect(rowsOf(document, "queues").some((queue) => queue.queue === "idle-only")).toBe(false);
    expect(
      rowsOf(document, "workers").map(({ worker, queueIds, queuesTruncated }) => ({
        worker,
        queueIds,
        queuesTruncated,
      })),
    ).toEqual([
      { worker: "w1", queueIds: [], queuesTruncated: true },
      { worker: "w2", queueIds: [1], queuesTruncated: false },
    ]);
  }, 120_000);
});

describe("statistics export live worker counts", () => {
  it("counts a worker in every queue of its list, also past position 256", async () => {
    // One worker with 300 queues. Queues 257 and 300 have a task each, so both are queues rows.
    await insertWorker(
      pool,
      "wide",
      Array.from({ length: 300 }, (_, index) => `wide-${String(index + 1).padStart(3, "0")}`),
      { concurrency: 7 },
    );
    for (const queue of ["wide-257", "wide-300"]) {
      await insertTask(pool, { queue, taskType: "fixture" });
    }
    const document = await statsExport(pool);
    const queues = new Map(rowsOf(document, "queues").map((queue) => [queue.queue, queue]));
    for (const queue of ["wide-001", "wide-033", "wide-256", "wide-257", "wide-300"]) {
      expect(queues.get(queue)).toMatchObject({ liveWorkers: 1, liveWorkerSlots: 7 });
    }
    expect(document.coverage.snapshot).not.toHaveProperty("workerQueuesLimitHit");
    const [worker] = rowsOf(document, "workers");
    expect(worker!.queueIds).toHaveLength(32);
    expect(worker!.queuesTruncated).toBe(true);
  });

  it("lists a worker-only queue past position 32 when the queues table has room", async () => {
    // No task, stats row or setting names these queues. Only the worker's list does.
    await insertWorker(
      pool,
      "only",
      Array.from({ length: 40 }, (_, index) => `only-${String(index + 1).padStart(2, "0")}`),
      { concurrency: 3 },
    );
    const document = await statsExport(pool);
    const queues = new Map(rowsOf(document, "queues").map((queue) => [queue.queue, queue]));
    expect(queues.size).toBe(40);
    expect(queues.get("only-33")).toMatchObject({ liveWorkers: 1, liveWorkerSlots: 3 });
    expect(queues.get("only-40")).toMatchObject({ liveWorkers: 1, liveWorkerSlots: 3 });
    expect(document.coverage.tables.queues.limitHit).toBe(false);
  });

  it("counts a worker once for a queue that its list names twice", async () => {
    await insertWorker(pool, "twice", ["twice-q", "twice-q", "other-q"], { concurrency: 5 });
    await insertWorker(pool, "other", ["twice-q"], { concurrency: 2, secondsAgo: 2 });
    const document = await statsExport(pool);
    expect(rowsOf(document, "queues").find((queue) => queue.queue === "twice-q")).toMatchObject({
      liveWorkers: 2,
      liveWorkerSlots: 7,
    });
  });
});

/** The deployed definition of dashboard_stats_export_v1. */
async function exportDefinition(): Promise<string> {
  const definition = await pool.query<{ body: string }>(
    `SELECT pg_get_functiondef('workhorse.dashboard_stats_export_v1(jsonb)'::regprocedure) AS body`,
  );
  return definition.rows[0]!.body;
}

/** Registers one worker with register_worker_v1, the call that a worker makes. */
async function registerWorker(workerId: string, queues: string): Promise<void> {
  await pool.query(
    `SELECT workhorse.register_worker_v1(
       $1, gen_random_uuid(), 'host', 1, $2::text[], '{}', 3, 30000, 10000, 1000, 1000, 1000, 5000,
       0, false, NULL, NULL, NULL)`,
    [workerId, queues],
  );
}

/** The queueId of each queues row, by the start of its queue name. */
function queueIdsByPrefix(document: StatsExportDocument): (prefix: string) => number {
  const queues = rowsOf(document, "queues");
  return (prefix) => {
    const found = queues.filter((queue) => (queue.queue as string).startsWith(prefix));
    expect(found).toHaveLength(1);
    return found[0]!.queueId as number;
  };
}

/** A queue name of 1,000 bytes and more for one worker and one position. */
function longQueueName(worker: number, position: number): string {
  return `long-${worker}-${String(position).padStart(2, "0")}-${"n".repeat(1000)}`;
}

describe("statistics export worker queue lists", () => {
  it("keeps the stored array order of a queue list with a lower bound that is not 1", async () => {
    await registerWorker("zero-based", "[0:1]={first-queue,second-queue}");
    const stored = await pool.query<{ bounds: string }>(
      `SELECT array_dims(queue_names) AS bounds FROM workhorse.worker_registry
        WHERE worker_id = 'zero-based'`,
    );
    expect(stored.rows).toEqual([{ bounds: "[0:1]" }]);
    const document = await statsExport(pool);
    const queueId = queueIdsByPrefix(document);
    const [worker] = rowsOf(document, "workers");
    expect({ queueIds: worker!.queueIds, queuesTruncated: worker!.queuesTruncated }).toEqual({
      queueIds: [queueId("first-queue"), queueId("second-queue")],
      queuesTruncated: false,
    });
  });

  it("gives the queue ids of long queue lists in array order", async () => {
    // Four workers with long queue names: 40, 32, 33 and 3 names of 1,000 bytes each. The seed
    // holds about 0.1 MB of names, well below every limit.
    const lengths = [40, 32, 33, 3];
    for (const [index, length] of lengths.entries()) {
      // The list runs backwards, so the array order is not the byte order of the names.
      await insertWorker(
        pool,
        `long-${index + 1}`,
        Array.from({ length }, (_, position) => longQueueName(index + 1, length - position)),
        { concurrency: index + 1, secondsAgo: index + 1 },
      );
    }
    const document = await statsExport(pool);
    const queueId = queueIdsByPrefix(document);
    expect(rowsOf(document, "queues")).toHaveLength(40 + 32 + 33 + 3);
    expect(
      rowsOf(document, "workers").map(({ worker, queueIds, queuesTruncated, concurrency }) => ({
        worker,
        queueIds,
        queuesTruncated,
        concurrency,
      })),
    ).toEqual(
      lengths.map((length, index) => ({
        worker: `w${index + 1}`,
        queueIds: Array.from({ length: Math.min(length, 32) }, (_, position) =>
          queueId(`long-${index + 1}-${String(length - position).padStart(2, "0")}-`),
        ),
        queuesTruncated: length > 32,
        concurrency: index + 1,
      })),
    );
  });

  it("puts no queue name and no worker ID into a jsonb value of the worker read", async () => {
    const body = await exportDefinition();
    // The first statement only counts the live workers.
    expect(body).toMatch(
      /SELECT LEAST\(count\(\*\), c_workers\)::integer, count\(\*\) > c_workers\s+INTO v_worker_rows, v_worker_hit\s+FROM workhorse\.worker_registry worker\s+WHERE/,
    );
    expect(body).not.toMatch(/v_workers\b/);
    expect(body).not.toMatch(/v_worker\w*\s+jsonb/);
    // A queue list is read in three places only: the worker_live columns, the unnest of a kept
    // worker's list, and its length. The worker ID is only a sort key.
    expect(body.match(/\S*queue_names\S*/g)).toEqual([
      "worker.queue_names,",
      "unnest(worker.queue_names)",
      "cardinality(worker.queue_names)",
    ]);
    expect(body.match(/\S*worker_id\S*/g)).toEqual(["worker.worker_id"]);
    // worker_queue turns each name into its queue id at once: its rows hold no name.
    const start = body.indexOf("), worker_live AS (");
    const end = body.indexOf("), pair_out AS (");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const workerPath = body.slice(start, end);
    expect(workerPath).toMatch(
      /SELECT worker\.position, names\.position AS queue_position,\s+\(v_queue_ids ->> workhorse\.stats_export_label_key_internal_v1\(names\.name\)\)::bigint\s+AS queue_id\s+FROM worker_live worker/,
    );
    expect(workerPath.match(/names\.name/g)).toHaveLength(1);
    // The only jsonb values are the queue ids and the output rows.
    expect(workerPath.match(/\b(?:to_jsonb|jsonb_\w+)\(\S*/g)).toEqual([
      "jsonb_agg(jsonb_build_array(",
      "jsonb_agg(worker_queue.queue_id",
    ]);
    // Both statements read the snapshot of the calling query only while the function is STABLE.
    const volatility = await pool.query<{ volatility: string }>(
      `SELECT provolatile AS volatility FROM pg_proc
        WHERE oid = 'workhorse.dashboard_stats_export_v1(jsonb)'::regprocedure`,
    );
    expect(volatility.rows).toEqual([{ volatility: "s" }]);
  });
});

/** A queue name of 200 characters for one worker and one position. */
function liveQueueName(worker: number, queue: number): string {
  return `live-${String(worker).padStart(2, "0")}-${String(queue).padStart(3, "0")}-${"n".repeat(180)}`;
}

describe("statistics export live queue names", () => {
  it("keeps the live queue names relational until the queue cap", async () => {
    // 30 live workers with 100 queues each: 3,000 distinct long names, more than the 2,000-queue
    // cap. A jsonb object over every live queue name grows with the names before the cap applies,
    // and many long names can pass the jsonb size limit of 268,435,455 bytes. The seed is bounded:
    // the names hold about 0.6 MB.
    for (let worker = 1; worker <= 30; worker += 1) {
      await insertWorker(
        pool,
        `names-${String(worker).padStart(2, "0")}`,
        Array.from({ length: 100 }, (_, index) => liveQueueName(worker, index + 1)),
        { concurrency: worker, secondsAgo: worker / 2 },
      );
    }
    const document = await statsExport(pool);
    const queues = rowsOf(document, "queues");
    expect(queues).toHaveLength(2000);
    expect(document.coverage.tables.queues.limitHit).toBe(true);
    // The cap keeps the first 2,000 names in byte order: all 100 queues of workers 1 to 20. Each
    // kept queue counts its one worker and that worker's slots.
    const wrong = queues.filter((queue) => {
      const worker = Number(/^live-(\d\d)-/.exec(queue.queue as string)![1]);
      return worker > 20 || queue.liveWorkers !== 1 || queue.liveWorkerSlots !== worker;
    });
    expect(wrong).toEqual([]);
    const workers = rowsOf(document, "workers");
    expect(workers).toHaveLength(30);
    // Workers 21 to 30 lost every queue to the cap.
    expect(workers.filter((worker) => (worker.queueIds as number[]).length === 0).length).toBe(10);

    // The counts come from a set-returning function: rows, not a jsonb value. stored_name is the
    // stored name of a name of more than 256 bytes, for the primary-key reads of the settings.
    const signature = await pool.query<{ retset: boolean; result: string }>(
      `SELECT proretset AS retset, pg_get_function_result(oid) AS result
         FROM pg_proc
        WHERE oid = 'workhorse.stats_export_worker_queues_internal_v1(timestamptz)'::regprocedure`,
    );
    expect(signature.rows).toEqual([
      {
        retset: true,
        result: "TABLE(queue_name text, workers bigint, slots bigint, stored_name text)",
      },
    ]);
    const grouped = await pool.query<{ names: number; workers: number }>(
      `SELECT count(*)::integer AS names, max(workers)::integer AS workers
         FROM workhorse.stats_export_worker_queues_internal_v1(statement_timestamp())`,
    );
    expect(grouped.rows).toEqual([{ names: 3000, workers: 1 }]);
    // PostgreSQL inlines the function into the calling statement, and the plan groups rows with
    // no jsonb aggregate.
    const plan = await pool.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (VERBOSE, COSTS OFF)
       SELECT * FROM workhorse.stats_export_worker_queues_internal_v1(statement_timestamp())`,
    );
    const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(text).toMatch(/Aggregate/);
    expect(text).toMatch(/Seq Scan on workhorse\.worker_registry/);
    expect(text).not.toMatch(/stats_export_worker_queues_internal_v1|jsonb_object_agg|jsonb_agg/);

    // The deployed export unnests the queue list of a kept worker only, for its queueIds. It reads
    // the grouped rows twice: as candidates of the queue cap, and joined to the kept queues of the
    // queues table.
    const body = await exportDefinition();
    expect(body.match(/unnest\(\w+\.queue_names\)/g)).toEqual(["unnest(worker.queue_names)"]);
    expect(body.match(/stats_export_worker_queues_internal_v1\(v_now\)/g)).toHaveLength(2);
    expect(body).toMatch(
      /UNION ALL SELECT served\.queue_name, 3, 0, served\.stored_name\s+FROM workhorse\.stats_export_worker_queues_internal_v1\(v_now\) served/,
    );
    expect(body).toMatch(
      /FROM queue_numbered queue\s+LEFT JOIN workhorse\.stats_export_worker_queues_internal_v1\(v_now\) served\s+ON served\.queue_name = queue\.name/,
    );
  }, 120_000);
});

describe("statistics export budget and namespace ids", () => {
  it("gives two budgets and two namespaces that are equal after the label cut their own ids", async () => {
    // 130 backslashes need 260 bytes of escapes, so the cut keeps the same prefix of both.
    const prefix = "\\".repeat(130);
    const [first, second] = [`${prefix}A`, `${prefix}B`];
    await pool.query(
      `INSERT INTO workhorse.budget(budget_name, namespace, max_active)
       VALUES ($1, $1, 4), ($2, $2, 9)`,
      [first, second],
    );
    // The rate limit policy of a queue shares the namespace of the second budget.
    await pool.query(
      `INSERT INTO workhorse.rate_limit_policy(queue_name, namespace, rate_limit, rate_interval_ms, rate_burst)
       VALUES ('budget-q', $1, 4, 1000, 4)`,
      [second],
    );
    // A task budget without a budgets row gets an id too.
    for (const budget of [first, second, second, `${prefix}C`]) {
      await insertTask(pool, { queue: "budget-q", taskType: "fixture", budget });
    }
    const document = await statsExport(pool);
    const budgets = rowsOf(document, "budgets");
    expect(new Set(budgets.map((row) => row.budget)).size).toBe(1);
    expect(budgets.map((row) => [row.budgetId, row.namespaceId, row.maxActive])).toEqual([
      [1, 1, 4],
      [2, 2, 9],
    ]);
    const queue = rowsOf(document, "queues").find((row) => row.queue === "budget-q")!;
    expect(queue.rateLimitNamespaceId).toBe(2);
    expect(queue.concurrencyNamespaceId).toBeNull();
    const settings = rowsOf(document, "taskSettings");
    expect(
      settings
        .map((row) => [row.budgetId, row.tasks])
        .toSorted((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [1, 1],
      [2, 2],
      [3, 1],
    ]);

    const file = serializeExport(document, { aliasLabels: true });
    const fileBudgets = rowsOf(file.file, "budgets");
    expect(new Set(fileBudgets.map((row) => row.budget)).size).toBe(2);
    expect(new Set(fileBudgets.map((row) => row.source)).size).toBe(2);
    // One budget has one alias in every table, and one namespace has one alias in every table.
    const budgetAlias = new Map(fileBudgets.map((row) => [row.budgetId, row.budget]));
    const shared = rowsOf(file.file, "taskSettings").filter((row) => budgetAlias.has(row.budgetId));
    expect(shared).toHaveLength(2);
    expect(shared.map((row) => row.budget)).toEqual(
      shared.map((row) => budgetAlias.get(row.budgetId)),
    );
    const secondSource = fileBudgets.find((row) => row.namespaceId === 2)!.source;
    expect(rowsOf(file.file, "queues").find((row) => row.rateLimitNamespaceId === 2)).toMatchObject(
      { rateLimitSource: secondSource },
    );
    expect(file.aliases.filter((alias) => alias.kind === "budget")).toHaveLength(3);
    expect(file.aliases.filter((alias) => alias.kind === "namespace")).toHaveLength(2);
    for (const value of [first, second])
      expect(file.json).not.toContain(JSON.stringify(value).slice(1, 40));
  });
});

describe("statistics export lease reads", () => {
  it("reads the leases of the first 100 budgets only", async () => {
    await pool.query(
      `INSERT INTO workhorse.budget(budget_name, namespace, max_active)
       SELECT 'lease-budget-' || lpad(b::text, 4, '0'), 'ns', 5 FROM generate_series(1, 150) b`,
    );
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, budget_name)
         SELECT 'lease-q', 'lease', '{}', 1, 'lease-budget-' || lpad(b::text, 4, '0')
           FROM generate_series(1, 150) b
         RETURNING id, budget_name
       )
       INSERT INTO workhorse.task_runtime(
         task_id, queue_name, state, run_at, worker_id, acquired_at, heartbeat_at, expires_at,
         fence_token, attempt_started_at, budget_name
       )
       SELECT id, 'lease-q', 'active', now(), 'w', now(), now(), now() + interval '1 hour', 1,
              now(), budget_name
         FROM task`,
    );
    const client = await pool.connect();
    // The scans of task_runtime in this transaction: the sequential scans of the table and the
    // scans of each of its indexes. A lateral read starts one scan for each budget that it runs
    // for, whichever plan it has; the live read adds one.
    const scans = async () => {
      const result = await client.query<{ scans: string }>(
        `SELECT (pg_stat_get_xact_numscans('workhorse.task_runtime'::regclass)
                 + (SELECT COALESCE(sum(pg_stat_get_xact_numscans(indexrelid)), 0)
                      FROM pg_index WHERE indrelid = 'workhorse.task_runtime'::regclass))::text
                  AS scans`,
      );
      return Number(result.rows[0]!.scans);
    };
    let failed = false;
    try {
      await client.query("BEGIN");
      const before = await scans();
      const result = await client.query<{ result: StatsExportDocument }>(
        "SELECT workhorse.dashboard_stats_export_v1('{}'::jsonb) AS result",
      );
      const after = await scans();
      await client.query("ROLLBACK");
      expect(after - before).toBeGreaterThanOrEqual(100);
      expect(after - before).toBeLessThanOrEqual(102);
      const budgets = rowsOf(result.rows[0]!.result, "budgets");
      expect(budgets).toHaveLength(150);
      expect(budgets.filter((budget) => budget.statusAvailable).length).toBe(100);
      expect(budgets.filter((budget) => budget.activeNow === 1).length).toBe(100);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      client.release(failed);
    }
  });
});

describe("statistics export error grouping", () => {
  it("groups 50,000 distinct error names of one folded pair without a join on the names", async () => {
    await pool.query(
      `INSERT INTO workhorse.task_stat_bucket_hour(bucket_start, queue_name, task_type, enqueued)
       SELECT hourly_rolled_up_through - interval '1 hour', 'errors-q', 'big', 100
         FROM workhorse.task_stat_state WHERE singleton`,
    );
    const task = await insertTask(pool, { queue: "errors-q", taskType: "small" });
    await pool.query(
      `INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
         error, occurred_at
       )
       SELECT $1::uuid, 1, 1, 'w', 'failed', now(), now(), now(),
              jsonb_build_object('name', 'DistinctError' || lpad(n::text, 6, '0')),
              clock_timestamp() - make_interval(secs => n / 10.0)
         FROM generate_series(1, 50000) n`,
      [task],
    );
    await pool.query("ANALYZE workhorse.attempt_history");
    const started = performance.now();
    // A join of each row to its name rank compared 50,000 rows with 50,000 names. The grouping
    // with window functions finishes far inside this bound.
    const document = await exportIn("UTC", { pairLimit: 1 }, 10_000);
    const ms = performance.now() - started;
    console.info(`50,000 error names in one pair: ${Math.round(ms)} ms`);
    const overflowPair = rowsOf(document, "pairs").find(
      (pair) => pair.pairKind === "exportOverflow",
    )!;
    const errors = rowsOf(document, "errors").filter((row) => row.pairId === overflowPair.pairId);
    // The top 10 names and one overflow identity.
    expect(errors).toHaveLength(11);
    expect(errors.reduce((sum, row) => sum + (row.attempts as number), 0)).toBe(50_000);
    const names = rowsOf(document, "errorNames");
    expect(names).toHaveLength(11);
    expect(names.at(-1)).toEqual({ errorId: 11, errorKind: "overflow", errorName: null });
    // The per-pair top 10 folds names, but the identity cap does not.
    expect(document.coverage.tables.errorNames.limitHit).toBe(false);
  }, 120_000);

  it("keeps at most 2,000 error identities in the export", async () => {
    // 200 named pairs (a live task each) with ten names each: 2,000 identities of the top 10 of
    // their pairs, and ten more in the overflow pair of the queue.
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT 'ids-q', 'type-' || lpad(t::text, 3, '0'), '{}', 3 FROM generate_series(1, 300) t
         RETURNING id, task_type
       ), live AS (
         INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, ready_at, sequence)
         SELECT id, 'ids-q', 'ready', now(), now(), nextval('workhorse.ready_sequence_seq')
           FROM task WHERE task_type <= 'type-200'
       )
       INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
         error, occurred_at
       )
       SELECT task.id, 1, 1, 'w', 'failed', now(), now(), now(),
              jsonb_build_object('name', task.task_type || '-E' || e),
              clock_timestamp() - interval '2 hours'
         FROM task, generate_series(1, 10) e`,
    );
    const document = await statsExport(pool, { pairLimit: 200 });
    const names = rowsOf(document, "errorNames");
    expect(names).toHaveLength(2000);
    expect(names.at(-1)).toEqual({ errorId: 2000, errorKind: "overflow", errorName: null });
    expect(rowsOf(document, "errors").reduce((sum, row) => sum + (row.attempts as number), 0)).toBe(
      3000,
    );
    // 2,010 identities: the cap keeps 1,999 and folds 11, and the coverage says so. The attempt
    // read did not hit its limit, so the flag comes from the cap.
    expect(document.coverage.observed.attemptLimitHit).toBe(false);
    expect(document.coverage.tables.errorNames.limitHit).toBe(true);
    expect(document.coverage.tables.errors.limitHit).toBe(false);
  }, 120_000);
});

describe("statistics export UTC arithmetic", () => {
  // America/New_York moved from UTC-5 to UTC-4 on 2026-03-08. A calendar day added in that zone to
  // 2026-03-08T00:00Z (2026-03-07 19:00 EST) ends at 2026-03-08T23:00Z, not at a UTC midnight.
  const dstDay = Date.parse("2026-03-08T00:00:00.000Z");

  it("rounds the day retention cutoff to a UTC midnight across a daylight saving change", async () => {
    const generated = Date.now();
    // A retention that puts the cutoff inside the UTC day 2026-03-08.
    const days = Math.floor((generated - dstDay) / DAY);
    await pool.query(
      "UPDATE workhorse.retention_policy SET statistics_retention_days = $1 WHERE singleton",
      [days],
    );
    const document = await exportIn("America/New_York", { grain: "day", windowDays: 400 });
    const cutoff = document.coverage.stats.retentionCutoff!;
    expect(cutoff).toBe("2026-03-09T00:00:00.000Z");
    expect(Date.parse(document.coverage.stats.from) % DAY).toBe(0);
  });

  it("moves the stats start to a UTC midnight after a cut across a daylight saving change", async () => {
    await pool.query("UPDATE workhorse.retention_policy SET statistics_retention_days = NULL");
    // 2,000 queues with a named or overflow pair and a rollup overflow pair: 4,000 rows in each of
    // the five days after 2026-03-08, so the output row limit of 20,000 cuts 2026-03-08.
    await pool.query(
      `INSERT INTO workhorse.task_stat_bucket_day(bucket_start, queue_name, task_type, enqueued)
       SELECT timestamptz '2026-03-08T00:00:00Z' + make_interval(hours => 24 * d),
              'dst-q' || lpad(q::text, 4, '0'), t, 1
         FROM generate_series(0, 5) d, generate_series(1, 2000) q,
              (VALUES ('type'), ('__other__')) types(t)`,
    );
    const document = await exportIn("America/New_York", { grain: "day", windowDays: 400 });
    expect(document.coverage.stats.limitHit).toBe(true);
    expect(document.coverage.stats.from).toBe("2026-03-09T00:00:00.000Z");
    const buckets = new Set(rowsOf(document, "stats").map((row) => row.bucketStart));
    expect([...buckets].toSorted()[0]).toBe("2026-03-09T00:00:00.000Z");
  }, 120_000);

  it("leaves out the hour of the probe when the last kept attempt and the probe are on its boundary", async () => {
    const task = await insertTask(pool, { queue: "probe-q", taskType: "probe" });
    // 49,999 attempts in the last two hours, then two attempts exactly on the boundary of the
    // hour three hours back. The limit keeps one of the two; the hour is partial.
    await pool.query(
      `WITH boundary AS (
         SELECT date_bin('1 hour', now(), timestamptz '2000-01-01T00:00:00Z') - interval '3 hours' AS at
       )
       INSERT INTO workhorse.attempt_history(
         task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
         error, occurred_at
       )
       SELECT $1::uuid, 1, 1, 'w', 'failed', now(), now(), now(), '{"name": "Boom"}'::jsonb,
              clock_timestamp() - make_interval(secs => n / 100.0)
         FROM generate_series(1, 49999) n
       UNION ALL
       SELECT $1::uuid, 1, 1, 'w', 'failed', now(), now(), now(), '{"name": "Boom"}'::jsonb,
              boundary.at
         FROM boundary, generate_series(1, 2)`,
      [task],
    );
    const document = await exportIn("America/New_York");
    const observed = document.coverage.observed;
    expect(observed.attemptLimitHit).toBe(true);
    const boundary = Date.parse(observed.attemptRowsOldest!);
    expect(boundary % HOUR).toBe(0);
    expect(Date.parse(observed.errorHours.from)).toBe(boundary + HOUR);
    const hours = rowsOf(document, "errorsHourly").map((row) =>
      Date.parse(row.hourStart as string),
    );
    expect(hours.every((hour) => hour >= boundary + HOUR)).toBe(true);
  }, 120_000);

  it("says cutBySize when a cut removes the last stats rows before an idle tail", async () => {
    // Stats rows only 6 to 10 hours back, and about 20 MB of error messages, so the size budget
    // cuts the error hours and every stats bucket. The newest 5 hours had no rows.
    await pool.query(
      `INSERT INTO workhorse.task_stat_bucket_hour(bucket_start, queue_name, task_type, enqueued)
       SELECT state.hourly_rolled_up_through - make_interval(hours => h), 'tail-q' || q, 'type', 1
         FROM workhorse.task_stat_state state, generate_series(6, 10) h, generate_series(1, 1000) q
        WHERE state.singleton`,
    );
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
         SELECT 'tail-q' || q, 'type', '{}', 3 FROM generate_series(1, 1000) q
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
    const document = await exportIn("America/New_York", { includeErrorMessages: true });
    expect(document.tables.stats.rows).toEqual([]);
    expect(document.coverage.size.truncated.map((cut) => cut.table)).toContain("stats");
    expect(Date.parse(document.coverage.stats.from)).toBeLessThan(
      Date.parse(document.coverage.stats.to),
    );
    expect(document.coverage.stats.emptyReason).toBe("cutBySize");
  }, 180_000);
});

describe("statistics export size count", () => {
  it("counts the exact bytes of the document as jsonb writes it", async () => {
    for (const queues of [1, 40]) {
      await pool.query(
        `INSERT INTO workhorse.task_stat_bucket_hour(bucket_start, queue_name, task_type, enqueued)
         SELECT hourly_rolled_up_through - interval '1 hour', 'size-q' || q, 'type', 1
           FROM workhorse.task_stat_state, generate_series(1, $1::integer) q
          WHERE singleton
         ON CONFLICT DO NOTHING`,
        [queues],
      );
      const result = await pool.query<{ bytes: number; text_bytes: number }>(
        `SELECT (document->'coverage'->'size'->>'bytes')::integer AS bytes,
                octet_length(document::text) AS text_bytes
           FROM (SELECT workhorse.dashboard_stats_export_v1('{}'::jsonb) AS document) export`,
      );
      expect(result.rows[0]!.bytes).toBe(result.rows[0]!.text_bytes);
    }
  });
});
