import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serializeExport } from "../src/stats-export/index.js";
import { createDatabaseTestHarness } from "./support/db.js";
import {
  insertAttempt,
  insertHourBucket,
  insertRuntime,
  insertTask,
  resetStatsState,
  rowsOf,
  statsExport,
} from "./support/stats-export-seed.js";

// Long stored names in dashboard_stats_export_v1. Worker registration keeps the secondary queue
// names at any length, a task type has no length limit, and a direct write can put a long name into
// the statistics buckets, the settings tables and the error envelopes. The export reads each name
// through stats_export_label_key_internal_v1, so no jsonb value or aggregate key holds more than a
// 321-byte key. Each seed holds one or two long names.
const database = createDatabaseTestHarness(import.meta.url, { max: 2 });
const pool = database.pool;
const LONG_BYTES = 140_000;
const KEY_BYTES = 321;
const JSONB_LIMIT_BYTES = 268_435_455;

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

/** The 256-byte label cut that the export gives a name. */
async function cut(text: string): Promise<string> {
  const result = await pool.query<{ label: string }>(
    "SELECT workhorse.stats_export_text_internal_v1($1, 256) AS label",
    [text],
  );
  return result.rows[0]!.label;
}

/** The deployed export function, without its comments. */
async function exportBody(): Promise<string> {
  const result = await pool.query<{ body: string }>(
    `SELECT pg_get_functiondef('workhorse.dashboard_stats_export_v1(jsonb)'::regprocedure) AS body`,
  );
  return result.rows[0]!.body.replace(/--[^\n]*/g, "");
}

/** Registers one worker with register_worker_v1, the call that a worker makes. */
async function registerWorker(workerId: string, queues: readonly string[]): Promise<void> {
  await pool.query(
    `SELECT workhorse.register_worker_v1(
       $1, gen_random_uuid(), 'host', 1, $2::text[], '{}', 3, 30000, 10000, 1000, 1000, 1000, 5000,
       0, false, NULL, NULL, NULL)`,
    [workerId, queues],
  );
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("statistics export label key", () => {
  it("keeps a short name, and bounds a long name with a prefix and a digest", async () => {
    const long = "x".repeat(LONG_BYTES);
    const result = await pool.query<{
      short: string;
      limit: string;
      key: string;
      bytes: number;
      other: string;
    }>(
      `SELECT workhorse.stats_export_label_key_internal_v1('queue-a') AS short,
              workhorse.stats_export_label_key_internal_v1(repeat('y', 256)) AS limit,
              workhorse.stats_export_label_key_internal_v1($1) AS key,
              octet_length(workhorse.stats_export_label_key_internal_v1($1)) AS bytes,
              workhorse.stats_export_label_key_internal_v1($1 || 'z') AS other`,
      [long],
    );
    const row = result.rows[0]!;
    expect(row.short).toBe("queue-a");
    expect(row.limit).toBe("y".repeat(256));
    expect(row.key).toBe(`${"x".repeat(256)}:${sha256(long)}`);
    expect(row.bytes).toBe(KEY_BYTES);
    // Two long names with the same first 256 bytes have two keys.
    expect(row.other).toBe(`${"x".repeat(256)}:${sha256(`${long}z`)}`);
    expect(row.other).not.toBe(row.key);
  });

  it("gives the label cut of the full name for every character width and escape", async () => {
    // Each case starts with 0 to 8 ASCII bytes, so a cut and a prefix end fall at each byte of a
    // character of up to four bytes, and at each escape of up to six bytes.
    const result = await pool.query<{
      cases: number;
      wrong: number;
      shortest: number;
      longest: number;
    }>(
      `SELECT count(*)::integer AS cases,
              count(*) FILTER (
                WHERE workhorse.stats_export_text_internal_v1(
                        workhorse.stats_export_label_key_internal_v1(source.name), 256)
                      IS DISTINCT FROM workhorse.stats_export_text_internal_v1(source.name, 256)
              )::integer AS wrong,
              min(octet_length(workhorse.stats_export_label_key_internal_v1(source.name)))::integer
                AS shortest,
              max(octet_length(workhorse.stats_export_label_key_internal_v1(source.name)))::integer
                AS longest
         FROM (
           SELECT repeat('a', shift) || repeat(unit, 400) || 'tail' AS name
             FROM generate_series(0, 8) shift,
                  unnest(ARRAY[
                    'b', '"', E'\\\\', E'\\n', chr(1), chr(127), 'é', '€', '😀',
                    'a"', 'é😀', '€' || chr(2), '😀"', 'ab€'
                  ]) unit
         ) source`,
    );
    expect(result.rows[0]).toEqual({ cases: 126, wrong: 0, shortest: 318, longest: KEY_BYTES });
  });

  it("is inlined into the calling statement", async () => {
    const plan = await pool.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (VERBOSE, COSTS OFF)
       SELECT workhorse.stats_export_label_key_internal_v1(stored.queue_name)
         FROM workhorse.queue_control stored`,
    );
    const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(text).toMatch(
      /Output: CASE WHEN \(octet_length\(queue_name\) <= 256\) THEN queue_name ELSE/,
    );
    expect(text).not.toMatch(/stats_export_label_key_internal_v1/);
  });
});

describe("statistics export long queue names", () => {
  it("bounds a 140,000-byte secondary queue name of a worker and finds its settings", async () => {
    // Since schema version 114, registration refuses a queue name of more than 256 bytes (ADR 0133).
    // A row that an earlier release wrote can still hold one, so the test writes it directly.
    const long = "x".repeat(LONG_BYTES);
    await registerWorker("worker-long", ["a", "b"]);
    await pool.query(
      "UPDATE workhorse.worker_registry SET queue_names = ARRAY['a', $1] WHERE worker_id = 'worker-long'",
      [long],
    );
    const stored = await pool.query<{ bytes: number }>(
      "SELECT octet_length(queue_names[2]) AS bytes FROM workhorse.worker_registry",
    );
    expect(stored.rows).toEqual([{ bytes: LONG_BYTES }]);
    // Direct writes of the settings of the long name. The export finds each row by the name.
    await pool.query("INSERT INTO workhorse.queue_control(queue_name, paused) VALUES ($1, true)", [
      long,
    ]);
    await pool.query(
      `INSERT INTO workhorse.rate_limit_policy(
         queue_name, namespace, rate_limit, rate_interval_ms, rate_burst
       ) VALUES ($1, 'rate-ns', 10, 1000, 20)`,
      [long],
    );
    await pool.query(
      `INSERT INTO workhorse.admission_shard(queue_name, shard, tokens, refilled_at)
       VALUES ($1, 0, 4, clock_timestamp() + interval '1 hour'),
              ($1, 1, 6, clock_timestamp() + interval '1 hour')`,
      [long],
    );
    await pool.query(
      `INSERT INTO workhorse.concurrency_policy(queue_name, namespace, max_active)
       VALUES ($1, 'concurrency-ns', 5)`,
      [long],
    );

    const document = await statsExport(pool);
    const queues = rowsOf(document, "queues");
    expect(queues.map((queue) => [queue.queueId, queue.queue])).toEqual([
      [1, "a"],
      [2, await cut(long)],
    ]);
    expect(Buffer.byteLength(JSON.stringify(queues[1]!.queue))).toBeLessThanOrEqual(256);
    expect(queues[0]).toMatchObject({
      paused: false,
      controlSource: "default",
      rateLimit: null,
      maxActive: null,
      liveWorkers: 1,
      liveWorkerSlots: 3,
    });
    expect(queues[1]).toMatchObject({
      paused: true,
      controlSource: "operator",
      rateLimit: 10,
      rateBurst: 20,
      availableTokens: 10,
      rateLimitSource: "sync:rate-ns",
      maxActive: 5,
      concurrencySource: "sync:concurrency-ns",
      liveWorkers: 1,
      liveWorkerSlots: 3,
    });
    expect(queues[1]!.rateLimitNamespaceId).not.toBe(queues[1]!.concurrencyNamespaceId);
    expect(rowsOf(document, "workers")).toMatchObject([
      { worker: "w1", queueIds: [1, 2], queuesTruncated: false },
    ]);
    expect(rowsOf(document, "pairs")).toEqual([]);

    // The grouped worker rows, which feed the queue cap, v_kept, v_queue_ids and v_queues, hold the
    // key of the long name, not the name.
    const grouped = await pool.query<{ name: string; bytes: number; workers: number }>(
      `SELECT left(queue_name, 1) AS name, octet_length(queue_name) AS bytes,
              workers::integer AS workers
         FROM workhorse.stats_export_worker_queues_internal_v1(statement_timestamp())
        ORDER BY queue_name COLLATE "C"`,
    );
    expect(grouped.rows).toEqual([
      { name: "a", bytes: 1, workers: 1 },
      { name: "x", bytes: KEY_BYTES, workers: 1 },
    ]);
    // Every other queue name that becomes a queue candidate is a key too.
    const body = await exportBody();
    for (const read of [
      "FROM workhorse.queue_control stored ORDER BY stored.queue_name",
      "FROM workhorse.rate_limit_policy stored ORDER BY stored.queue_name",
      "FROM workhorse.concurrency_policy stored ORDER BY stored.queue_name",
    ]) {
      expect(body).toContain(
        `SELECT workhorse.stats_export_label_key_internal_v1(stored.queue_name) AS queue_name,\n` +
          `           CASE WHEN octet_length(stored.queue_name) > c_key_bytes THEN stored.queue_name END\n` +
          `             AS stored_q\n      ${read}`,
      );
    }
  }, 60_000);
});

describe("statistics export long task types", () => {
  it("bounds a 140,000-byte task type in hourly buckets, task rows and live rows", async () => {
    const longType = "t".repeat(LONG_BYTES);
    const longQueue = `L${"q".repeat(LONG_BYTES)}`;
    for (const [hours, enqueued] of [
      [1, 3],
      [2, 5],
      [3, 7],
    ] as const) {
      await insertHourBucket(pool, hours, "q", longType, {
        enqueued,
        attemptSucceeded: enqueued,
      });
    }
    // A historical bucket can hold a long queue name too.
    await insertHourBucket(pool, 1, longQueue, "short", { enqueued: 2, attemptSucceeded: 2 });
    for (const key of ["k1", "k2"]) {
      await insertTask(pool, { queue: "q", taskType: longType, budget: "budget-a", key });
    }
    const live = await insertTask(pool, { queue: "q", taskType: longType, ageSeconds: 7200 });
    await insertRuntime(pool, live, "q", "ready");

    const document = await statsExport(pool, { includeErrorMessages: true });
    const typeLabel = await cut(longType);
    const queueLabel = await cut(longQueue);
    const pairs = rowsOf(document, "pairs");
    expect(pairs).toEqual([
      {
        pairId: 1,
        queue: queueLabel,
        taskType: "short",
        pairKind: "named",
        queueId: 1,
        taskTypeId: 1,
      },
      { pairId: 2, queue: "q", taskType: typeLabel, pairKind: "named", queueId: 2, taskTypeId: 2 },
    ]);
    expect(rowsOf(document, "queues").map((queue) => queue.queue)).toEqual([queueLabel, "q"]);
    const stats = rowsOf(document, "stats").map((row) => [row.pairId, row.enqueued, row.attempts]);
    expect(stats.toSorted()).toEqual([
      [1, 2, 2],
      [2, 3, 3],
      [2, 5, 5],
      [2, 7, 7],
    ]);
    expect(rowsOf(document, "taskSettings")).toMatchObject([
      { pairId: 2, combination: "top", budget: "budget-a", tasks: 2, budgetId: 1 },
      { pairId: 2, combination: "top", budget: null, tasks: 1, budgetId: null },
    ]);
    expect(rowsOf(document, "keySpread")).toMatchObject([
      { pairId: 2, tasks: 3, tasksWithoutKey: 1, distinctKeys: 2 },
    ]);
    expect(rowsOf(document, "backlog")).toMatchObject([{ pairId: 2, ready: 1, scheduled: 0 }]);
    expect(document.coverage.size.truncated).toEqual([]);

    // Each read of a task type or a queue name of the stats, live, task and attempt rows takes the
    // key at once.
    const body = await exportBody();
    for (const read of [
      "stats_export_label_key_internal_v1(bucket.queue_name) AS queue_name",
      "stats_export_label_key_internal_v1(bucket.task_type) AS task_type",
      "stats_export_label_key_internal_v1(runtime.queue_name) AS queue_name",
      "stats_export_label_key_internal_v1(runtime.task_type) AS task_type",
      "SELECT workhorse.stats_export_label_key_internal_v1(task.task_type)\n              FROM workhorse.task task WHERE task.id = kept.task_id",
      "stats_export_label_key_internal_v1(task.queue_name) AS queue_name",
      "stats_export_label_key_internal_v1(task.task_type) AS task_type",
      "workhorse.stats_export_label_key_internal_v1(task.queue_name),\n                     workhorse.stats_export_label_key_internal_v1(task.task_type)",
    ]) {
      expect(body).toContain(read);
    }
    // A bucket name is read through the key, and a queue name of more than 256 bytes is also read as
    // stored_q for the settings reads: 4 keys, 2 length tests and 2 stored names.
    expect(body.match(/bucket\.(?:queue_name|task_type)/g)).toHaveLength(8);
  }, 60_000);
});

describe("statistics export names with one prefix", () => {
  it("gives two long names with the same first 256 bytes two ids and two aliases", async () => {
    const queueA = `${"p".repeat(300)}A`;
    const queueB = `${"p".repeat(300)}B`;
    const typeA = `${"t".repeat(300)}A`;
    const typeB = `${"t".repeat(300)}B`;
    await insertHourBucket(pool, 1, queueA, typeA, { enqueued: 5 });
    await insertHourBucket(pool, 1, queueB, typeB, { enqueued: 7 });
    const document = await statsExport(pool);

    // The ids follow the byte order of the keys: the same prefix, then the digest.
    const queueFirst = sha256(queueA) < sha256(queueB) ? queueA : queueB;
    const typeFirst = sha256(typeA) < sha256(typeB) ? typeA : typeB;
    // A task type alias goes by load, largest first: typeB has 7 tasks.
    const typeAlias = (name: string) => (name === typeB ? "t1" : "t2");
    const queueId = (name: string) => (name === queueFirst ? 1 : 2);
    const typeId = (name: string) => (name === typeFirst ? 1 : 2);
    const queues = rowsOf(document, "queues");
    expect(queues.map((queue) => queue.queueId)).toEqual([1, 2]);
    expect(new Set(queues.map((queue) => queue.queue))).toEqual(new Set([await cut(queueA)]));
    const pairs = rowsOf(document, "pairs");
    expect(pairs).toHaveLength(2);
    expect(new Set(pairs.map((pair) => pair.taskType))).toEqual(new Set([await cut(typeA)]));
    const stats = rowsOf(document, "stats");
    const enqueuedOf = (queue: string, type: string) => {
      const pair = pairs.find(
        (row) => row.queueId === queueId(queue) && row.taskTypeId === typeId(type),
      )!;
      return stats.find((row) => row.pairId === pair.pairId)!.enqueued;
    };
    expect(enqueuedOf(queueA, typeA)).toBe(5);
    expect(enqueuedOf(queueB, typeB)).toBe(7);

    const { aliases, file } = serializeExport(document, { aliasLabels: true });
    expect(aliases.filter((alias) => alias.kind === "queue").map((alias) => alias.alias)).toEqual([
      "q1",
      "q2",
    ]);
    expect(
      aliases.filter((alias) => alias.kind === "taskType").map((alias) => alias.alias),
    ).toEqual(["t1", "t2"]);
    const filePairs = file.tables.pairs.rows.map((row) => [row[1], row[2]]);
    expect(new Set(filePairs.map((pair) => pair.join("/")))).toEqual(
      new Set([
        `q${queueId(queueA)}/${typeAlias(typeA)}`,
        `q${queueId(queueB)}/${typeAlias(typeB)}`,
      ]),
    );
  }, 60_000);
});

describe("statistics export long budget and error names", () => {
  it("keeps a budget name at the 256-byte limit, and the table refuses a longer one", async () => {
    const budget = `${"b".repeat(250)}-00001`;
    const namespace = `${"n".repeat(250)}-00001`;
    expect(Buffer.byteLength(budget)).toBe(256);
    await pool.query(
      "INSERT INTO workhorse.budget(budget_name, namespace, max_active) VALUES ($1, $2, 3)",
      [budget, namespace],
    );
    await insertTask(pool, { queue: "q", taskType: "t", budget });
    await expect(
      pool.query(
        "INSERT INTO workhorse.budget(budget_name, namespace, max_active) VALUES ($1, 'n', 3)",
        [`${budget}x`],
      ),
    ).rejects.toThrow(/budget_budget_name_check/);
    await expect(
      insertTask(pool, { queue: "q", taskType: "t", budget: `${budget}x` }),
    ).rejects.toThrow(/task_budget_name_check/);
    const document = await statsExport(pool);
    expect(rowsOf(document, "budgets")).toMatchObject([
      { budget: await cut(budget), source: await cut(`sync:${namespace}`), budgetId: 1 },
    ]);
    expect(rowsOf(document, "taskSettings")).toMatchObject([
      { budget: await cut(budget), budgetId: 1 },
    ]);
  }, 60_000);

  it("bounds two 140,000-byte error names with one prefix and keeps two identities", async () => {
    const nameA = `${"e".repeat(LONG_BYTES)}A`;
    const nameB = `${"e".repeat(LONG_BYTES)}B`;
    const task = await insertTask(pool, { queue: "q", taskType: "t" });
    // Two hours ago, so the attempts are in complete hours of errorsHourly.
    await insertAttempt(pool, task, "failed", 7230, {
      name: nameA,
      message: "m".repeat(LONG_BYTES),
    });
    await insertAttempt(pool, task, "retry", 7220, { name: nameA, message: "short" });
    await insertAttempt(pool, task, "failed", 7210, { name: nameB, message: "other" });
    const document = await statsExport(pool, { includeErrorMessages: true });

    const label = await cut(nameA);
    const names = rowsOf(document, "errorNames");
    expect(names).toEqual([
      { errorId: 1, errorKind: "application", errorName: label },
      { errorId: 2, errorKind: "application", errorName: label },
    ]);
    // Name A has two attempts, so it has the first identity.
    const errors = rowsOf(document, "errors").map((row) => [
      row.errorId,
      row.outcome,
      row.attempts,
      row.message,
    ]);
    expect(errors.toSorted()).toEqual([
      [
        1,
        "failed",
        1,
        await pool
          .query<{ m: string }>(
            "SELECT workhorse.stats_export_text_internal_v1(repeat('m', 2048), 2048) AS m",
          )
          .then((result) => result.rows[0]!.m),
      ],
      [1, "retry", 1, "short"],
      [2, "failed", 1, "other"],
    ]);
    expect(
      rowsOf(document, "errorsHourly").reduce((sum, row) => sum + (row.attempts as number), 0),
    ).toBe(3);
    const { aliases } = serializeExport(document);
    expect(
      aliases.filter((alias) => alias.kind === "errorName").map((alias) => alias.alias),
    ).toEqual(["AppError1", "AppError2"]);
    const body = await exportBody();
    expect(body).toContain("workhorse.stats_export_label_key_internal_v1(limited.error_name)");
  }, 60_000);
});

describe("statistics export source audit", () => {
  it("reads each stored name through the label key or compares the stored name in a lookup", async () => {
    const body = await exportBody();
    // Every read of a stored text column of a base table, with the helper that wraps it. A read
    // without the key is a lookup that compares the stored name, a test for null, a fixed check
    // value (state, outcome, tier), or a per-row label cut that never enters an aggregate.
    // A stored name of more than c_key_bytes bytes is also read as stored_q: the queue cap carries
    // it in rows to the primary-key reads of the settings, and it never enters a jsonb value.
    const reads = [
      ...body.matchAll(
        /(stats_export_label_key_internal_v1\(|stats_export_text_internal_v1\(|octet_length\()?\b(runtime|bucket|stored|task|recorded|budget|budget_read|budget_kept|control|rate|concurrency|worker|names|limited)\.(queue_names?|task_type|budget_name|namespace|concurrency_key|name|error_name|worker_id|wait_name)\b/g,
      ),
    ].map((match) => `${match[1] ?? ""}${match[2]}.${match[3]}`);
    expect(reads).toEqual([
      // Live rows.
      "stats_export_label_key_internal_v1(runtime.queue_name",
      "octet_length(runtime.queue_name",
      "runtime.queue_name",
      "runtime.wait_name",
      "stats_export_label_key_internal_v1(runtime.queue_name",
      "octet_length(runtime.queue_name",
      "runtime.queue_name",
      "stats_export_label_key_internal_v1(runtime.task_type",
      "stats_export_label_key_internal_v1(task.task_type",
      // Stats rows, hour and day.
      "stats_export_label_key_internal_v1(bucket.queue_name",
      "octet_length(bucket.queue_name",
      "bucket.queue_name",
      "stats_export_label_key_internal_v1(bucket.task_type",
      "stats_export_label_key_internal_v1(bucket.queue_name",
      "octet_length(bucket.queue_name",
      "bucket.queue_name",
      "stats_export_label_key_internal_v1(bucket.task_type",
      // Queue candidates of the settings tables, in primary key order.
      "stats_export_label_key_internal_v1(stored.queue_name",
      "octet_length(stored.queue_name",
      "stored.queue_name",
      "stored.queue_name",
      "stats_export_label_key_internal_v1(stored.queue_name",
      "octet_length(stored.queue_name",
      "stored.queue_name",
      "stored.queue_name",
      "stats_export_label_key_internal_v1(stored.queue_name",
      "octet_length(stored.queue_name",
      "stored.queue_name",
      "stored.queue_name",
      // The kept long names that have a settings row: primary-key lookups.
      "stored.queue_name",
      "stored.queue_name",
      "stored.queue_name",
      // Task rows, and the new long names that have a settings row.
      "stats_export_label_key_internal_v1(task.queue_name",
      "octet_length(task.queue_name",
      "task.queue_name",
      "stats_export_label_key_internal_v1(task.task_type",
      "stats_export_label_key_internal_v1(task.budget_name",
      "task.budget_name",
      "stats_export_label_key_internal_v1(task.concurrency_key",
      "stored.queue_name",
      "stored.queue_name",
      "stored.queue_name",
      // Attempt rows: the error name of the limited read, the task of a failing attempt, and the new
      // long names that have a settings row.
      "stats_export_label_key_internal_v1(limited.error_name",
      "stats_export_label_key_internal_v1(task.queue_name",
      "stats_export_label_key_internal_v1(task.task_type",
      "octet_length(task.queue_name",
      "task.queue_name",
      "stored.queue_name",
      "stored.queue_name",
      "stored.queue_name",
      // Budgets: lookups of the leases and the token bucket by the stored name.
      "budget.budget_name",
      "budget_read.budget_name",
      "budget_read.budget_name",
      "runtime.budget_name",
      "budget_read.budget_name",
      "runtime.budget_name",
      "stored.budget_name",
      "budget_kept.budget_name",
      "budget_kept.budget_name",
      // Queues: the keys of the namespaces, the label cuts of a row, and the primary-key lookups by
      // the stored name.
      "stats_export_label_key_internal_v1(rate.namespace",
      "stats_export_label_key_internal_v1(concurrency.namespace",
      "control.queue_name",
      "rate.namespace",
      "rate.queue_name",
      "concurrency.namespace",
      "stored.queue_name",
      "stored.queue_name",
      "stored.queue_name",
      "stored.queue_name",
      "rate.queue_name",
      "rate.queue_name",
      // budgetId and namespaceId number the keys of the budget and queue rows.
      "names.name",
      "names.name",
      "names.name",
      "names.name",
      // Workers: the queue lists stay rows, the worker ID is a sort key only.
      "worker.queue_names",
      "worker.worker_id",
      "stats_export_label_key_internal_v1(names.name",
      "worker.queue_names",
      "worker.queue_names",
    ]);
    // The jsonb objects of the budgets take the keys of the unqualified budget columns.
    expect(body).toContain("'n', workhorse.stats_export_label_key_internal_v1(budget_name),");
    expect(body).toContain("'s', workhorse.stats_export_label_key_internal_v1(namespace),");
    // A message is cut before any aggregate, and no aggregate jsonb value holds it.
    expect(body).toContain(
      "THEN workhorse.stats_export_text_internal_v1(\n                 left(recorded.error->>'message', c_message_bytes), c_message_bytes",
    );
    expect(body).not.toMatch(/'m', message/);
    expect(body).toContain("(SELECT array_agg(message ORDER BY position) FROM error_row)");
    // No jsonb value holds a row for each live pair.
    expect(body).not.toMatch(/v_live\b/);
  });
});

describe("statistics export intermediate sizes", () => {
  it("keeps every intermediate jsonb value far under the jsonb limit", async () => {
    // One widest element of each jsonb value of dashboard_stats_export_v1, with the shape of the
    // function: label keys of 321 bytes, labels of 254 bytes (the JSON form of 256 bytes less the
    // quotes), counts of 9,007,199,254,740,991, and the longest retry policy. A mean duration has
    // at most 9,007,199,254,740,991 ms; a ratio or a wait percentile is a double precision value,
    // so it has at most 309 digits before the point. Ten copies give the bytes of one element with
    // its array entry, and the row limit gives the count. A jsonb object gets distinct keys of 321
    // bytes.
    const result = await pool.query<{ name: string; rows: number; element: number; bytes: number }>(
      `WITH p AS (
         SELECT repeat('k', 256) || ':' || workhorse.sha256_hex_v1('k') AS k,
                repeat('l', 251) || U&'\\2026' AS l,
                clock_timestamp() AS ts,
                workhorse.dashboard_iso_v1(clock_timestamp()) AS iso,
                9007199254740991::numeric AS big,
                round((9007199254740991::double precision)::numeric, 3) AS mean,
                round(('1.7976931348623157e308'::double precision)::numeric, 6) AS wide,
                workhorse.normalize_retry_policy_v1(jsonb_build_object(
                  'type', 'exponential', 'initialDelayMs', 31536000000, 'multiplier', 100,
                  'maxDelayMs', 31536000000
                )) AS policy
       ), shape(name, rows, element) AS (
         SELECT 'v_stats', 20000, jsonb_build_object(
                  'b', ts, 'q', k, 'k', 'exportOverflow', 't', k, 'v', jsonb_build_array(
                    big, big, big, big, big, big, big, big, big, big, big,
                    mean, wide, wide, wide, wide
                  ), 'm', big)
           FROM p
         UNION ALL
         SELECT 'v_backlog', 4201, jsonb_build_object(
                  'q', k, 'k', 'exportOverflow', 't', k, 'ready', big, 'scheduled', big,
                  'waiting', big, 'blocked', big, 'active', big, 'oldest', ts)
           FROM p
         UNION ALL
         SELECT 'v_settings', 4201 * 6, jsonb_build_object(
                  'q', k, 'k', 'exportOverflow', 't', k, 'o', 6, 'bn', k, 'v', jsonb_build_array(
                    'other', 100, policy, 31536000000, true, 100, l, big, 'enqueue-value'))
           FROM p
         UNION ALL
         SELECT 'v_spread', 4201, jsonb_build_object(
                  'q', k, 'k', 'exportOverflow', 't', k, 'v', jsonb_build_array(
                    big, big, big, 0.123456))
           FROM p
         UNION ALL
         SELECT 'v_errors', 50000, jsonb_build_object(
                  'q', k, 'k', 'exportOverflow', 't', k, 'e', 2000, 'o', 'deadline_exceeded',
                  'a', big, 'f', ts, 'l', ts)
           FROM p
         UNION ALL
         SELECT 'v_hourly', 50000, jsonb_build_object(
                  'h', ts, 'q', k, 'k', 'exportOverflow', 't', k, 'e', 2000, 'a', big)
           FROM p
         UNION ALL
         SELECT 'v_error_names', 2000, jsonb_build_array(2000, 'application', l) FROM p
         UNION ALL
         SELECT 'v_queues', 2000, jsonb_build_object(
                  'id', 2000, 'q', k, 'tier', 'full', 'controlAt', ts, 'rn', k, 'cn', k,
                  'v', jsonb_build_array(
                    2000, l, 'full', NULL, NULL, NULL, false, 'operator', iso, true, true,
                    1000000, 86400000, 1000000, 1000000, 86400000, 1000000, l, iso,
                    1000000.000, 1000000, 1000000, l, iso, big, big
                  ),
                  'r', jsonb_build_array(policy, 'operator', iso))
           FROM p
         UNION ALL
         SELECT 'v_budgets', 2000, jsonb_build_object(
                  'n', k, 's', k, 'v', jsonb_build_array(
                    l, 1000000, 1000000, 86400000, 1000000, l, iso, 1000000.000, big, true, true))
           FROM p
       ), measured AS (
         SELECT shape.name, shape.rows,
                (SELECT pg_column_size(jsonb_agg(copy.element))
                   FROM generate_series(1, 10), LATERAL (SELECT shape.element) copy) / 10.0
                  AS element
           FROM shape
         UNION ALL
         -- Objects with distinct keys: v_kept, v_task_queues and v_attempt_queues ({key: true}),
         -- v_queue_ids ({key: id}), and v_named ({queue: {taskType: true}}, 200 pairs).
         SELECT object.name, object.rows, object.element FROM p, LATERAL (
           SELECT 'v_kept' AS name, 2000 AS rows, (
                    SELECT pg_column_size(jsonb_object_agg(left(p.k, 317) || lpad(n::text, 4, '0'), true))
                      FROM generate_series(1, 10) n
                  ) / 10.0 AS element
           UNION ALL
           SELECT 'v_queue_ids', 2000, (
                    SELECT pg_column_size(jsonb_object_agg(left(p.k, 317) || lpad(n::text, 4, '0'), 2000))
                      FROM generate_series(1, 10) n
                  ) / 10.0
           UNION ALL
           SELECT 'v_named', 200, (
                    SELECT pg_column_size(jsonb_object_agg(
                             left(p.k, 317) || lpad(n::text, 4, '0'), jsonb_build_object(p.k, true)))
                      FROM generate_series(1, 10) n
                  ) / 10.0
         ) object
       )
       SELECT name, rows, ceil(element)::integer AS element, ceil(element * rows)::integer AS bytes
         FROM measured ORDER BY bytes DESC`,
    );
    console.info(
      `worst-case intermediate jsonb bytes:\n${result.rows
        .map((row) => `  ${row.name}: ${row.rows} x ${row.element} = ${row.bytes}`)
        .join("\n")}`,
    );
    expect(result.rows).toHaveLength(12);
    // Each value stays under a quarter of the jsonb limit.
    expect(result.rows.filter((row) => row.bytes >= JSONB_LIMIT_BYTES / 4)).toEqual([]);
    // The messages are a text array: 50,000 messages of at most 2,046 bytes, under 1 GB.
    expect(50_000 * (2046 + 4)).toBeLessThan(1024 ** 3);
  });
});

/**
 * The rows of the three settings tables that one call of the export read, by table. On a small
 * table the planner can read a whole table for each primary-key lookup, because a sequential scan
 * of a few pages costs less. With enable_seqscan off, every read that has an index path takes it,
 * so a sequential scan that is left is a read with no index path.
 */
async function settingsRowsRead(): Promise<Record<string, number>> {
  const client = await pool.connect();
  const counter = async () => {
    const result = await client.query<{ relname: string; read: string; scans: string }>(
      `SELECT relname, (seq_tup_read + COALESCE(idx_tup_fetch, 0))::text AS read,
              seq_scan::text AS scans
         FROM pg_stat_xact_user_tables
        WHERE schemaname = 'workhorse'
          AND relname IN ('queue_control', 'rate_limit_policy', 'concurrency_policy')`,
    );
    return Object.fromEntries(
      result.rows.flatMap((row) => [
        [row.relname, Number(row.read)],
        [`${row.relname} scans`, Number(row.scans)],
      ]),
    );
  };
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL enable_seqscan = off");
    const before = await counter();
    await client.query("SELECT workhorse.dashboard_stats_export_v1('{}'::jsonb)");
    const after = await counter();
    await client.query("ROLLBACK");
    return Object.fromEntries(
      Object.keys(after).map((name) => [name, after[name]! - (before[name] ?? 0)]),
    );
  } finally {
    client.release();
  }
}

describe("statistics export settings of a long queue name", () => {
  it("finds the settings of a long queue name by primary key, with no scan of a settings table", async () => {
    // 200 short rows in each settings table. A scan for the long name reads all of them.
    await pool.query(
      `INSERT INTO workhorse.queue_control(queue_name, paused)
       SELECT 'set-' || lpad(n::text, 3, '0'), false FROM generate_series(1, 200) n`,
    );
    await pool.query(
      `INSERT INTO workhorse.rate_limit_policy(
         queue_name, namespace, rate_limit, rate_interval_ms, rate_burst
       ) SELECT 'set-' || lpad(n::text, 3, '0'), 'ns', 10, 1000, 20 FROM generate_series(1, 200) n`,
    );
    await pool.query(
      `INSERT INTO workhorse.concurrency_policy(queue_name, namespace, max_active)
       SELECT 'set-' || lpad(n::text, 3, '0'), 'ns', 5 FROM generate_series(1, 200) n`,
    );
    await pool.query(
      "ANALYZE workhorse.queue_control, workhorse.rate_limit_policy, workhorse.concurrency_policy",
    );
    const before = await settingsRowsRead();

    // One long queue name, in a stats bucket and in each settings table.
    const long = `Z${"q".repeat(299)}`;
    await insertHourBucket(pool, 1, long, "job", { enqueued: 3, attemptSucceeded: 3 });
    await pool.query("INSERT INTO workhorse.queue_control(queue_name, paused) VALUES ($1, true)", [
      long,
    ]);
    await pool.query(
      `INSERT INTO workhorse.rate_limit_policy(
         queue_name, namespace, rate_limit, rate_interval_ms, rate_burst
       ) VALUES ($1, 'rate-ns', 7, 1000, 9)`,
      [long],
    );
    await pool.query(
      `INSERT INTO workhorse.concurrency_policy(queue_name, namespace, max_active)
       VALUES ($1, 'concurrency-ns', 4)`,
      [long],
    );
    const after = await settingsRowsRead();

    // The long name adds one candidate row, one primary-key test in the queue cap and one
    // primary-key read of the settings: a few rows, not a scan of 201 rows. Before the fix, a long
    // kept key made the export read every settings row with a long name, in a scan of each table.
    expect(after).toMatchObject({
      "queue_control scans": 0,
      "rate_limit_policy scans": 0,
      "concurrency_policy scans": 0,
    });
    const added = ["queue_control", "rate_limit_policy", "concurrency_policy"].map(
      (table) => after[table]! - before[table]!,
    );
    expect(added.filter((rows) => rows > 4)).toEqual([]);
    const document = await statsExport(pool);
    const label = await cut(long);
    expect(rowsOf(document, "queues").find((row) => row.queue === label)).toMatchObject({
      paused: true,
      controlSource: "operator",
      rateLimit: 7,
      rateBurst: 9,
      rateLimitSource: "sync:rate-ns",
      maxActive: 4,
      concurrencySource: "sync:concurrency-ns",
    });
  }, 60_000);
});

describe("statistics export tie order of long names", () => {
  it("breaks a tie by the byte order of the label key, not of the full name", async () => {
    // Two task types with equal load. The prefix of the first one ends before the three-byte
    // character, so ':' is byte 255 of its key; byte 255 of the second key is 'z'. As full names,
    // the first one sorts after the second one, because the first byte of the euro sign is 0xE2.
    const first = `${"a".repeat(254)}€a`;
    const second = `${"a".repeat(254)}zza`;
    expect(Buffer.compare(Buffer.from(first), Buffer.from(second))).toBe(1);
    await insertHourBucket(pool, 1, "q", first, { enqueued: 1 });
    await insertHourBucket(pool, 1, "q", second, { enqueued: 1 });
    await insertTask(pool, { queue: "q", taskType: first, maxAttempts: 3 });
    await insertTask(pool, { queue: "q", taskType: second, maxAttempts: 4 });

    const document = await statsExport(pool, { pairLimit: 1 });
    // The pair with the first key stays named; the other one folds into the overflow pair.
    const named = rowsOf(document, "pairs").filter((pair) => pair.pairKind === "named");
    expect(named).toEqual([expect.objectContaining({ queue: "q", taskType: await cut(first) })]);
    const settings = rowsOf(document, "taskSettings").filter(
      (row) => row.pairId === named[0]!.pairId,
    );
    expect(settings.map((row) => row.maxAttempts)).toEqual([3]);
  });
});

describe("statistics export text cut", () => {
  it("cuts a long time zone name to its label before it serializes the name", async () => {
    // The table has no length check on the time zone name. One direct write of 1,000,000 bytes.
    await pool.query("UPDATE workhorse.maintenance_policy SET timezone = repeat('z', 1000000)");
    const document = await statsExport(pool);
    const timezone = rowsOf(document, "policies").find((row) => row.field === "timezone");
    expect(timezone!.value).toBe(`${"z".repeat(251)}…`);
    expect(Buffer.byteLength(JSON.stringify(timezone!.value))).toBeLessThanOrEqual(256);
    // The cut reads only the first 256 characters as JSON. A text of any length never becomes one
    // jsonb value, so a text over the jsonb limit cannot make the export fail.
    const body = await pool.query<{ body: string }>(
      `SELECT pg_get_functiondef(
                'workhorse.stats_export_text_internal_v1(text, integer)'::regprocedure) AS body`,
    );
    expect(body.rows[0]!.body).toContain("v_head := left(p_text, GREATEST(p_max_bytes, 0));");
    expect(body.rows[0]!.body).toContain("to_jsonb(v_head)");
    expect(body.rows[0]!.body).not.toContain("to_jsonb(p_text)");
    // The cut of a text that fits, of a text one character too long, and of escapes is the same.
    const cuts = await pool.query<{ fits: string; over: string; escaped: string }>(
      `SELECT workhorse.stats_export_text_internal_v1(repeat('a', 254), 256) AS fits,
              workhorse.stats_export_text_internal_v1(repeat('a', 255), 256) AS over,
              workhorse.stats_export_text_internal_v1(repeat('"', 200), 256) AS escaped`,
    );
    expect(cuts.rows[0]).toEqual({
      fits: "a".repeat(254),
      over: `${"a".repeat(251)}…`,
      escaped: `${'"'.repeat(125)}…`,
    });
  });
});

describe("statistics export means and ratios", () => {
  it("computes means and ratios in double precision with the numeric rounding", async () => {
    // 1,234,567 ms over 3 attempts, 1 retry of 7 attempts, and a whole mean.
    await insertHourBucket(pool, 1, "q", "a", { attemptSucceeded: 3, durationMs: 1_234_567 });
    await insertHourBucket(pool, 1, "q", "b", {
      attemptSucceeded: 6,
      attemptRetry: 1,
      durationMs: 7_000,
    });
    const result = await pool.query<{ cells: string }>(
      `SELECT (SELECT string_agg(
                        (row->>13) || ' ' || (row->>14), ',' ORDER BY row->>1)
                 FROM jsonb_array_elements(
                        workhorse.dashboard_stats_export_v1('{}'::jsonb)->'tables'->'stats'->'rows'
                      ) row) AS cells`,
    );
    // The jsonb text keeps the scale of the numeric rounding, as before.
    expect(result.rows[0]!.cells).toBe("411522.333 0.000000,1000.000 0.142857");
  });

  it("gives a stored duration sum of any size a bounded cell and raises the count error", async () => {
    await insertHourBucket(pool, 1, "q", "a", { attemptSucceeded: 1 });
    // A schema-valid direct write of a 130,000-digit sum. The numeric mean cell had 65,020 bytes,
    // so 5,000 such rows passed the jsonb limit. Now the mean gets no cell and the export refuses.
    await pool.query(
      "UPDATE workhorse.task_stat_bucket_hour SET attempt_duration_ms = repeat('9', 130000)::numeric",
    );
    await expect(statsExport(pool)).rejects.toThrow(
      "a statistics count or mean duration exceeds the safe JSON integer range",
    );
    // The largest mean that gets a cell: 9,007,199,254,740,991 ms over one attempt, with the 15
    // significant digits of double precision.
    await pool.query(
      "UPDATE workhorse.task_stat_bucket_hour SET attempt_duration_ms = 9007199254740991",
    );
    const largest = await pool.query<{ cell: string }>(
      `SELECT workhorse.dashboard_stats_export_v1('{}'::jsonb)
                ->'tables'->'stats'->'rows'->0->>13 AS cell`,
    );
    expect(largest.rows[0]!.cell).toBe("9007199254740990.000");
  });
});
