import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { STATS_EXPORT_TABLES, type StatsExportColumn } from "../src/stats-export/index.js";
import { createDatabaseTestHarness } from "./support/db.js";
import {
  hourWatermark,
  insertAttempt,
  insertHourBucket,
  insertRuntime,
  insertTask,
  insertWorker,
  pairOf,
  resetStatsState,
  rowsOf,
  statsExport,
} from "./support/stats-export-seed.js";

// dashboard_stats_export_v1 joins the rolling statistics with the current settings and their
// sources. These tests seed the base tables directly and check the windows, the pair rules, the
// folded measures, the coverage, and the limits of spec sections 5 to 7.
const database = createDatabaseTestHarness(import.meta.url, { max: 2 });
const pool = database.pool;
const HOUR = 3_600_000;

beforeAll(async () => {
  await database.setup();
});

afterAll(async () => {
  await database.teardown();
});

beforeEach(async ({ signal }) => {
  await database.reset({ signal });
  await resetStatsState(pool);
});

describe("statistics export columns", () => {
  it("matches the committed column fixture for every table", async () => {
    const fixture = JSON.parse(
      await readFile(
        new URL("../../../dashboard/v1/stats-export-v1.json", import.meta.url),
        "utf8",
      ),
    ) as { tables: { name: string; columns: (StatsExportColumn & { null: string })[] }[] };
    const document = await statsExport(pool);
    expect(Object.keys(document.tables).toSorted()).toEqual([...STATS_EXPORT_TABLES].toSorted());
    expect(fixture.tables.map((table) => table.name)).toEqual([...STATS_EXPORT_TABLES]);
    for (const table of fixture.tables) {
      expect(document.tables[table.name as (typeof STATS_EXPORT_TABLES)[number]].columns).toEqual(
        table.columns.map(({ name, type, unit, grain, nullable }) => ({
          name,
          type,
          unit,
          grain,
          nullable,
        })),
      );
    }
  });
});

describe("statistics export windows", () => {
  it("reports a new database with no rows", async () => {
    const document = await statsExport(pool);
    expect(document.exportVersion).toBe(1);
    expect(document.request).toEqual({
      windowDays: 7,
      grain: "hour",
      pairLimit: 50,
      includeErrorMessages: false,
    });
    expect(document.coverage.stats.emptyReason).toBe("noRows");
    expect(document.coverage.stats.earliestBucket).toBeNull();
    expect(document.coverage.stats.from).toBe(document.coverage.stats.requestedFrom);
    expect(Date.parse(document.coverage.stats.to) - Date.parse(document.coverage.stats.from)).toBe(
      7 * 24 * HOUR,
    );
    expect(document.tables.stats.rows).toEqual([]);
    expect(rowsOf(document, "policies")).toHaveLength(24);
  });

  it("uses a half-open UTC window on the tier watermark", async () => {
    const watermark = await hourWatermark(pool);
    await insertHourBucket(pool, 0, "window", "inside.last", { enqueued: 1 });
    await insertHourBucket(pool, -1, "window", "after.to", { enqueued: 1 });
    await insertHourBucket(pool, 7 * 24, "window", "at.from", { enqueued: 1 });
    await insertHourBucket(pool, 7 * 24 + 1, "window", "before.from", { enqueued: 1 });
    const document = await statsExport(pool);
    expect(document.coverage.stats.to).toBe(watermark.toISOString());
    const types = rowsOf(document, "stats").map(
      (row) => rowsOf(document, "pairs").find((pair) => pair.pairId === row.pairId)!.taskType,
    );
    // The bucket at the watermark starts at `to`, so it is outside the half-open interval.
    expect(types.toSorted()).toEqual(["at.from"]);
  });

  it("applies the effective hour retention: at most 90 days, and 90 days for null", async () => {
    await resetStatsState(pool, { retentionDays: 120 });
    let document = await statsExport(pool, { windowDays: 90 });
    const generatedAt = Date.parse(document.generatedAt);
    let cutoff = Date.parse(document.coverage.stats.retentionCutoff!);
    expect(cutoff).toBeGreaterThanOrEqual(generatedAt - 90 * 24 * HOUR);
    expect(cutoff).toBeLessThan(generatedAt - 90 * 24 * HOUR + HOUR);
    expect(cutoff % HOUR).toBe(0);

    await resetStatsState(pool, { retentionDays: null });
    document = await statsExport(pool, { windowDays: 90 });
    cutoff = Date.parse(document.coverage.stats.retentionCutoff!);
    expect(cutoff).toBeLessThan(Date.parse(document.generatedAt) - 90 * 24 * HOUR + HOUR);
    // Day rows have no cutoff when the policy keeps statistics without a limit.
    const day = await statsExport(pool, { grain: "day", windowDays: 400 });
    expect(day.coverage.stats.retentionCutoff).toBeNull();
    expect(day.coverage.stats.from).toBe(day.coverage.stats.requestedFrom);
  });

  it("reads from the retention cutoff when the retention is short", async () => {
    await resetStatsState(pool, { retentionDays: 2 });
    await insertHourBucket(pool, 1, "short", "kept", { enqueued: 1 });
    await insertHourBucket(pool, 3 * 24, "short", "past.retention", { enqueued: 1 });
    const document = await statsExport(pool, { windowDays: 7 });
    expect(document.coverage.stats.from).toBe(document.coverage.stats.retentionCutoff);
    expect(Date.parse(document.coverage.stats.from)).toBeGreaterThan(
      Date.parse(document.coverage.stats.requestedFrom),
    );
    // The bucket past retention still exists, so earliestBucket shows it apart from the policy.
    expect(Date.parse(document.coverage.stats.earliestBucket!)).toBeLessThan(
      Date.parse(document.coverage.stats.from),
    );
    expect(rowsOf(document, "pairs").map((pair) => pair.taskType)).toEqual(["kept"]);
  });

  it("reports a raised retention after deletion with the first bucket that exists", async () => {
    await resetStatsState(pool, { retentionDays: 60 });
    await insertHourBucket(pool, 2, "raised", "recent", { enqueued: 1 });
    const document = await statsExport(pool, { windowDays: 30 });
    expect(document.coverage.stats.from).toBe(document.coverage.stats.requestedFrom);
    expect(Date.parse(document.coverage.stats.earliestBucket!)).toBeGreaterThan(
      Date.parse(document.coverage.stats.from),
    );
    expect(document.coverage.stats.emptyReason).toBeNull();
  });

  it("reports a stopped rollup behind retention as an empty window", async () => {
    await resetStatsState(pool, { retentionDays: 2, hoursBehind: 24 * 5 });
    await pool.query(
      "UPDATE workhorse.maintenance_policy SET statistics_rollup_interval_ms = 0 WHERE singleton",
    );
    const document = await statsExport(pool);
    expect(document.coverage.rollup.enabled).toBe(false);
    expect(document.coverage.rollup.tierLagMs).toBeGreaterThanOrEqual(5 * 24 * HOUR);
    expect(document.coverage.stats.emptyReason).toBe("rollupBehindRetention");
    expect(document.coverage.stats.from).toBe(document.coverage.stats.to);
  });

  it("reports a fresh rollup with a lag below one tier step", async () => {
    const document = await statsExport(pool);
    expect(document.coverage.rollup.enabled).toBe(true);
    expect(document.coverage.rollup.tierLagMs).toBeLessThan(HOUR);
    expect(document.coverage.rollup.minuteLagMs).toBeLessThan(60_000 * 2);
  });

  it("truncates and clamps each request number and reports it", async () => {
    const document = await statsExport(pool, { windowDays: 7.9, pairLimit: 1e9 });
    expect(document.request.windowDays).toBe(7);
    expect(document.request.pairLimit).toBe(200);
    expect(document.coverage.inputClamped).toEqual([
      { field: "windowDays", requested: 7.9, applied: 7 },
      { field: "pairLimit", requested: 1000000000, applied: 200 },
    ]);
    const day = await statsExport(pool, { grain: "day", windowDays: -1 });
    expect(day.request.windowDays).toBe(1);
    const exact = await statsExport(pool, { windowDays: 200.0, pairLimit: 3 });
    expect(exact.coverage.inputClamped).toEqual([
      { field: "windowDays", requested: 200, applied: 90 },
    ]);
    await expect(statsExport(pool, { windowDays: "7" })).rejects.toThrow(/windowDays/);
  });

  it("reads each request number as the nearest double, so the decimal text does not change the answer", async () => {
    // Go and .NET pass the decimal text of the request; the other hosts pass the shortest text
    // of the double that they parsed. Both texts must give one answer.
    const near = await statsExport(
      pool,
      '{"windowDays": 1.9999999999999999, "pairLimit": 7.50000000000000001}',
    );
    expect(near.request).toMatchObject({ windowDays: 2, pairLimit: 7 });
    expect(near.coverage.inputClamped).toEqual([
      { field: "pairLimit", requested: 7.5, applied: 7 },
    ]);
    const tiny = await statsExport(pool, '{"windowDays": 1e-400, "pairLimit": -2e-400}');
    expect(tiny.coverage.inputClamped).toEqual([
      { field: "windowDays", requested: 0, applied: 1 },
      { field: "pairLimit", requested: 0, applied: 1 },
    ]);
    await expect(statsExport(pool, '{"windowDays": 1e400}')).rejects.toMatchObject({
      code: "22023",
      message: expect.stringMatching(/windowDays/),
    });
    await expect(statsExport(pool, `{"pairLimit": -1${"0".repeat(400)}}`)).rejects.toMatchObject({
      code: "22023",
      message: expect.stringMatching(/pairLimit/),
    });
  });
});

describe("statistics export pairs", () => {
  it("ranks pairs with ties in byte order and folds the rest into one overflow pair per queue", async () => {
    await insertHourBucket(pool, 1, "rank", "b.type", { enqueued: 5 });
    await insertHourBucket(pool, 1, "rank", "a.type", { enqueued: 5 });
    await insertHourBucket(pool, 1, "rank", "c.type", { enqueued: 2, attemptSucceeded: 2 });
    await insertHourBucket(pool, 1, "rank", "d.type", { enqueued: 1 });
    await insertHourBucket(pool, 1, "rank", "__other__", { enqueued: 50 });
    const document = await statsExport(pool, { pairLimit: 2 });
    expect(document.coverage.stats.namedPairs).toBe(4);
    expect(document.coverage.stats.namedPairsExported).toBe(2);
    const pairs = rowsOf(document, "pairs");
    expect(pairs).toEqual([
      {
        pairId: 1,
        queue: "rank",
        taskType: null,
        pairKind: "exportOverflow",
        queueId: 1,
        taskTypeId: null,
      },
      {
        pairId: 2,
        queue: "rank",
        taskType: "a.type",
        pairKind: "named",
        queueId: 1,
        taskTypeId: 2,
      },
      {
        pairId: 3,
        queue: "rank",
        taskType: "b.type",
        pairKind: "named",
        queueId: 1,
        taskTypeId: 3,
      },
      {
        pairId: 4,
        queue: "rank",
        taskType: "__other__",
        pairKind: "rollupOverflow",
        queueId: 1,
        taskTypeId: 1,
      },
    ]);
    const overflow = rowsOf(document, "stats").find((row) => row.pairId === 1)!;
    expect(overflow.enqueued).toBe(3);
    expect(overflow.attempts).toBe(2);
  });

  it("keeps one overflow pairId across stats, backlog, task settings and errors", async () => {
    await insertHourBucket(pool, 1, "fold", "big", { enqueued: 100 });
    await insertHourBucket(pool, 1, "fold", "small", { enqueued: 1 });
    const live = await insertTask(pool, { queue: "fold", taskType: "small" });
    await insertRuntime(pool, live, "fold", "ready");
    const observedOnly = await insertTask(pool, { queue: "fold", taskType: "observed.only" });
    await insertAttempt(pool, observedOnly, "failed", 60, { name: "Boom", message: "x" });
    const document = await statsExport(pool, { pairLimit: 1 });
    const overflow = pairOf(document, "fold", null)!;
    expect(overflow.pairKind).toBe("exportOverflow");
    expect(rowsOf(document, "stats").some((row) => row.pairId === overflow.pairId)).toBe(true);
    expect(rowsOf(document, "backlog").map((row) => row.pairId)).toEqual([overflow.pairId]);
    expect(rowsOf(document, "errors").map((row) => row.pairId)).toEqual([overflow.pairId]);
    expect(new Set(rowsOf(document, "taskSettings").map((row) => row.pairId))).toEqual(
      new Set([overflow.pairId]),
    );
    expect(pairOf(document, "fold", "observed.only")).toBeUndefined();
  });

  it("keeps a backlog-only pair named because live tasks count in the rank", async () => {
    await insertHourBucket(pool, 1, "stuck", "busy", { enqueued: 3 });
    for (let index = 0; index < 5; index += 1) {
      const id = await insertTask(pool, { queue: "stuck", taskType: "stuck.type" });
      await insertRuntime(pool, id, "stuck", "ready");
    }
    const document = await statsExport(pool, { pairLimit: 1 });
    expect(pairOf(document, "stuck", "stuck.type")?.pairKind).toBe("named");
    expect(pairOf(document, "stuck", null)?.pairKind).toBe("exportOverflow");
  });

  it("keeps cut labels with the same prefix apart by pairId", async () => {
    const prefix = "q".repeat(300);
    await insertHourBucket(pool, 1, prefix, `${prefix}-one`, { enqueued: 2 });
    await insertHourBucket(pool, 1, prefix, `${prefix}-two`, { enqueued: 1 });
    const document = await statsExport(pool);
    const pairs = rowsOf(document, "pairs");
    expect(pairs).toHaveLength(2);
    expect(pairs[0]!.taskType).toBe(pairs[1]!.taskType);
    expect(pairs[0]!.pairId).not.toBe(pairs[1]!.pairId);
    for (const pair of pairs) {
      expect(Buffer.byteLength(JSON.stringify(pair.queue))).toBeLessThanOrEqual(256);
      expect(String(pair.taskType).endsWith("…")).toBe(true);
    }
    expect(rowsOf(document, "stats")).toHaveLength(2);
  });

  it("cuts a label that needs escapes by its serialized size", async () => {
    const label = `=cmd\n${'"'.repeat(200)}`;
    await insertHourBucket(pool, 1, label, "escaped", { enqueued: 1 });
    const document = await statsExport(pool);
    const queue = String(
      pairOf(document, rowsOf(document, "pairs")[0]!.queue as string, "escaped")!.queue,
    );
    expect(Buffer.byteLength(JSON.stringify(queue))).toBeLessThanOrEqual(256);
    expect(queue.startsWith("=cmd\n")).toBe(true);
    expect(queue.endsWith("…")).toBe(true);
  });
});

describe("statistics export measures", () => {
  it("computes folded means and ratios from totals and merges the wait sketches", async () => {
    await insertHourBucket(pool, 1, "measure", "top", { enqueued: 100, attemptSucceeded: 1 });
    await insertHourBucket(pool, 1, "measure", "fold.a", {
      attemptSucceeded: 1,
      attemptRetry: 3,
      durationMs: 4000,
      waitSketch: { "100": 1 },
    });
    await insertHourBucket(pool, 1, "measure", "fold.b", {
      attemptSucceeded: 6,
      durationMs: 600,
      waitSketch: { "300": 9 },
    });
    const document = await statsExport(pool, { pairLimit: 1 });
    const overflow = pairOf(document, "measure", null)!;
    const row = rowsOf(document, "stats").find((entry) => entry.pairId === overflow.pairId)!;
    expect(row.attempts).toBe(10);
    // A mean of means would be (1000 + 100) / 2 = 550.
    expect(row.attemptDurationMeanMs).toBe(460);
    expect(row.retryRatio).toBe(0.3);
    // 10 samples: one in bin 100 and nine in bin 300, so p50 is in bin 300.
    expect(row.waitP50Ms).toBeCloseTo(Math.pow(1.02, 300.5) - 1, 2);
    expect(row.waitP99Ms).toBeCloseTo(Math.pow(1.02, 300.5) - 1, 2);
    const top = rowsOf(document, "stats").find(
      (entry) => entry.pairId === pairOf(document, "measure", "top")!.pairId,
    )!;
    expect(top.waitP50Ms).toBeNull();
    expect(top.retryRatio).toBe(0);
  });

  it("sets the mean and the ratio to null without attempts", async () => {
    await insertHourBucket(pool, 1, "idle", "enqueue.only", { enqueued: 4 });
    const document = await statsExport(pool);
    const [row] = rowsOf(document, "stats");
    expect(row!.attempts).toBe(0);
    expect(row!.attemptDurationMeanMs).toBeNull();
    expect(row!.retryRatio).toBeNull();
  });

  it("reads the day tier for day grain", async () => {
    await insertHourBucket(pool, 1, "daily", "type", { enqueued: 7 }, "task_stat_bucket_day");
    const document = await statsExport(pool, { grain: "day", windowDays: 30 });
    expect(rowsOf(document, "stats").map((row) => row.enqueued)).toEqual([7]);
    expect(Date.parse(document.coverage.stats.to) % (24 * HOUR)).toBe(0);
  });
});

describe("statistics export snapshot", () => {
  it("counts each live state once and counts a parent of a child as blocked", async () => {
    const states = ["ready", "ready", "scheduled", "waiting", "blocked", "active"] as const;
    for (const state of states) {
      const id = await insertTask(pool, { queue: "live", taskType: "live.type" });
      await insertRuntime(pool, id, "live", state, { readySecondsAgo: 30 });
    }
    // A future fast-tier retry is scheduled.
    const fast = await insertTask(pool, { queue: "live-fast", taskType: "fast.type" });
    await pool.query(
      `INSERT INTO workhorse.fast_task_runtime(
         task_id, queue_name, task_type, state, run_at, sequence, payload, result_max_bytes, redact,
         max_attempts, attempt, enqueued_at
       ) VALUES ($1, 'live-fast', 'fast.type', 'ready', clock_timestamp() + interval '10 minutes', 1,
                 '{}', 1000, false, 3, 2, clock_timestamp())`,
      [fast],
    );
    const document = await statsExport(pool);
    const backlog = rowsOf(document, "backlog");
    expect(
      backlog.find((row) => row.pairId === pairOf(document, "live", "live.type")!.pairId),
    ).toMatchObject({
      ready: 2,
      scheduled: 1,
      waiting: 1,
      blocked: 1,
      active: 1,
    });
    const age = backlog.find((row) => row.pairId === pairOf(document, "live", "live.type")!.pairId)!
      .oldestReadyAgeMs as number;
    expect(age).toBeGreaterThanOrEqual(29_000);
    expect(
      backlog.find((row) => row.pairId === pairOf(document, "live-fast", "fast.type")!.pairId),
    ).toMatchObject({
      ready: 0,
      scheduled: 1,
      waiting: 0,
      blocked: 0,
      active: 0,
      oldestReadyAgeMs: null,
    });
    expect(document.coverage.snapshot).toMatchObject({
      liveRowsRead: 7,
      liveLimitHit: false,
    });
  });

  it("reports queue settings with their sources, tier coverage and live workers", async () => {
    await insertHourBucket(pool, 2, "plain", "type", { enqueued: 1 });
    await pool.query(
      `INSERT INTO workhorse.queue_control(queue_name, tier, record_attempts, record_claims, updated_at)
       VALUES ('fast-old', 'fast', true, false, clock_timestamp() - interval '30 days'),
              ('paused-now', 'full', false, false, clock_timestamp())`,
    );
    await pool.query(
      `UPDATE workhorse.queue_control SET paused = true WHERE queue_name = 'paused-now'`,
    );
    await pool.query(
      `INSERT INTO workhorse.rate_limit_policy(queue_name, namespace, rate_limit, rate_interval_ms, rate_burst,
         per_key_limit, per_key_interval_ms, per_key_burst)
       VALUES ('plain', 'billing', 10, 1000, 20, 1, 1000, 2)`,
    );
    await pool.query(
      `INSERT INTO workhorse.concurrency_policy(queue_name, namespace, max_active, max_active_per_key)
       VALUES ('plain', 'billing', 8, 2)`,
    );
    await pool.query(
      `INSERT INTO workhorse.admission_shard(queue_name, shard, tokens, refilled_at)
       VALUES ('plain', 0, 0, clock_timestamp())`,
    );
    await insertWorker(pool, "worker-1", ["plain", "worker-only"], { concurrency: 5 });
    await insertWorker(pool, "worker-2", ["plain"], { concurrency: 3, paused: true });
    await insertWorker(pool, "stale", ["plain"], { secondsAgo: 3600 });
    const document = await statsExport(pool);
    const queues = rowsOf(document, "queues");
    expect(queues.map((row) => row.queue)).toEqual([
      "fast-old",
      "paused-now",
      "plain",
      "worker-only",
    ]);
    const plain = queues.find((row) => row.queue === "plain")!;
    expect(plain).toMatchObject({
      tier: "full",
      tierInWindow: "full",
      attemptCoverage: "complete",
      waitCoverage: "missesLongDelays",
      controlSource: "default",
      controlUpdatedAt: null,
      recordAttempts: null,
      rateLimit: 10,
      perKeyLimit: 1,
      rateLimitSource: "sync:billing",
      maxActive: 8,
      maxActivePerKey: 2,
      concurrencySource: "sync:billing",
      liveWorkers: 2,
      liveWorkerSlots: 8,
    });
    expect(plain.availableTokens as number).toBeLessThan(1);
    expect(queues.find((row) => row.queue === "fast-old")).toMatchObject({
      tier: "fast",
      tierInWindow: "fast",
      attemptCoverage: "mayUndercount",
      waitCoverage: "mayUndercount",
      recordAttempts: true,
      recordClaims: false,
      controlSource: "operator",
    });
    // A pause in the window makes the tier unprovable.
    expect(queues.find((row) => row.queue === "paused-now")).toMatchObject({
      paused: true,
      tierInWindow: "unknown",
      attemptCoverage: "unknown",
      waitCoverage: "unknown",
    });
    const workers = rowsOf(document, "workers");
    expect(workers.map((row) => row.worker)).toEqual(["w1", "w2"]);
    const queueId = (name: string) => queues.find((row) => row.queue === name)!.queueId;
    expect(workers.find((row) => row.concurrency === 5)!.queueIds).toEqual([
      queueId("plain"),
      queueId("worker-only"),
    ]);
    expect(workers.find((row) => row.concurrency === 3)).toMatchObject({
      paused: true,
      pausedSource: "operator",
      reportSource: "worker-report",
    });
    expect(JSON.stringify(document)).not.toContain("worker-1");
    expect(JSON.stringify(document)).not.toContain("host-secret");
  });

  it("counts a tier change after the window end as unknown", async () => {
    await resetStatsState(pool, { hoursBehind: 5 });
    await insertHourBucket(pool, 6, "moved", "type", { enqueued: 1 });
    await pool.query(
      `INSERT INTO workhorse.queue_control(queue_name, tier, updated_at)
       VALUES ('moved', 'fast', clock_timestamp() - interval '1 hour')`,
    );
    const document = await statsExport(pool);
    expect(rowsOf(document, "queues")[0]).toMatchObject({ tier: "fast", tierInWindow: "unknown" });
  });

  it("reports the default retry policy of each queue and the copied default of a task", async () => {
    const policy = { type: "fixed", delayMs: 5000 };
    await pool.query(
      "SELECT workhorse.set_queue_retry_policy_v1('retry-default', $1::jsonb, 'operator', 'slow')",
      [JSON.stringify(policy)],
    );
    await pool.query(
      "SELECT workhorse.set_queue_retry_policy_v1('retry-cleared', $1::jsonb, 'operator', 'set')",
      [JSON.stringify(policy)],
    );
    await pool.query(
      "SELECT workhorse.set_queue_retry_policy_v1('retry-cleared', NULL, 'operator', 'clear')",
    );
    // An enqueue copies the queue default into a task whose request has no policy.
    await pool.query("SELECT task_id FROM workhorse.enqueue_batch_v1($1::jsonb)", [
      JSON.stringify([
        { queue: "retry-default", type: "copied", payload: {} },
        { queue: "retry-none", type: "none", payload: {} },
      ]),
    ]);
    const document = await statsExport(pool);
    const queues = new Map(rowsOf(document, "queues").map((row) => [row.queue, row]));
    expect(queues.get("retry-default")).toMatchObject({
      defaultRetryPolicy: policy,
      defaultRetryPolicySource: "operator",
      controlSource: "operator",
    });
    const updatedAt = queues.get("retry-default")!.defaultRetryPolicyUpdatedAt as string;
    expect(Date.parse(updatedAt)).toBeLessThanOrEqual(Date.parse(document.generatedAt));
    // A cleared default keeps the time of the call that cleared it.
    expect(queues.get("retry-cleared")).toMatchObject({
      defaultRetryPolicy: null,
      defaultRetryPolicySource: null,
      defaultRetryPolicyUpdatedAt: expect.stringMatching(/Z$/),
    });
    expect(queues.get("retry-none")).toMatchObject({
      defaultRetryPolicy: null,
      defaultRetryPolicySource: null,
      defaultRetryPolicyUpdatedAt: null,
      controlSource: "default",
    });
    const settings = rowsOf(document, "taskSettings");
    const settingsOf = (queue: string, taskType: string) =>
      settings.find((row) => row.pairId === pairOf(document, queue, taskType)!.pairId);
    expect(settingsOf("retry-default", "copied")).toMatchObject({
      combination: "top",
      retryPolicy: policy,
    });
    expect(settingsOf("retry-none", "none")).toMatchObject({
      combination: "top",
      retryPolicy: null,
    });
  });

  it("caps worker queue ids at 32 and keeps every named queue", async () => {
    const names = Array.from({ length: 40 }, (_, index) => `wq-${String(index).padStart(2, "0")}`);
    await insertWorker(pool, "wide", names);
    const document = await statsExport(pool);
    const [worker] = rowsOf(document, "workers");
    expect((worker!.queueIds as number[]).length).toBe(32);
    expect(worker!.queuesTruncated).toBe(true);
    const ids = new Set(rowsOf(document, "queues").map((row) => row.queueId));
    for (const id of worker!.queueIds as number[]) expect(ids.has(id)).toBe(true);
  });
});

describe("statistics export budgets", () => {
  it("counts active leases with the limit before the expiry filter and stops after 100 budgets", async () => {
    await pool.query(
      `INSERT INTO workhorse.budget(budget_name, namespace, max_active)
       SELECT 'budget-' || lpad(n::text, 3, '0'), 'ns', 5 FROM generate_series(1, 101) n`,
    );
    await pool.query(
      `INSERT INTO workhorse.budget(budget_name, namespace, rate_limit, rate_interval_ms, rate_burst)
       VALUES ('aaa-rate', 'ns', 10, 1000, 10)`,
    );
    // 1,001 expired, unreaped leases on budget-001, and 1,005 live leases on budget-002.
    await pool.query(
      `WITH task AS (
         INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts, budget_name)
         SELECT 'budgeted', 'lease', '{}', 1, CASE WHEN n <= 1001 THEN 'budget-001' ELSE 'budget-002' END
           FROM generate_series(1, 2006) n
         RETURNING id, budget_name
       )
       INSERT INTO workhorse.task_runtime(
         task_id, queue_name, state, run_at, worker_id, acquired_at, heartbeat_at, expires_at,
         fence_token, attempt_started_at, budget_name
       )
       SELECT id, 'budgeted', 'active', clock_timestamp(), 'worker-a', clock_timestamp(),
              clock_timestamp(),
              CASE WHEN budget_name = 'budget-001' THEN clock_timestamp() - interval '1 hour'
                   ELSE clock_timestamp() + interval '1 hour' END,
              1, clock_timestamp(), budget_name
         FROM task`,
    );
    const document = await statsExport(pool);
    const budgets = rowsOf(document, "budgets");
    expect(budgets).toHaveLength(102);
    expect(budgets[0]).toMatchObject({
      budget: "aaa-rate",
      availableTokens: 10,
      statusAvailable: true,
    });
    expect(budgets.find((row) => row.budget === "budget-001")).toMatchObject({
      activeNow: 0,
      activeNowLowerBound: true,
    });
    expect(budgets.find((row) => row.budget === "budget-002")).toMatchObject({
      activeNow: 1001,
      activeNowLowerBound: true,
    });
    expect(budgets.find((row) => row.budget === "budget-003")).toMatchObject({
      activeNow: 0,
      activeNowLowerBound: false,
      statusAvailable: true,
    });
    expect(budgets.find((row) => row.budget === "budget-101")).toMatchObject({
      activeNow: null,
      statusAvailable: false,
      source: "sync:ns",
    });
  });
});

describe("statistics export observed tables", () => {
  it("summarizes the stored task settings and the key spread", async () => {
    // Stats rows make the two pairs named; an observed-only pair would fold into the overflow.
    await insertHourBucket(pool, 1, "settings", "set.type", { enqueued: 8 });
    await insertHourBucket(pool, 1, "settings", "many.combos", { enqueued: 6 });
    for (let index = 0; index < 8; index += 1) {
      await insertTask(pool, {
        queue: "settings",
        taskType: "set.type",
        maxAttempts: index < 5 ? 3 : 10,
        retryPolicy: index < 5 ? { type: "fixed", delayMs: 1000 } : null,
        key: index < 6 ? `tenant-${index % 2}` : null,
        budget: index === 0 ? "spend" : null,
        deadline: index === 7,
      });
    }
    for (let index = 0; index < 6; index += 1) {
      await insertTask(pool, {
        queue: "settings",
        taskType: "many.combos",
        maxAttempts: index + 1,
      });
    }
    const document = await statsExport(pool);
    const setType = pairOf(document, "settings", "set.type")!.pairId;
    const settings = rowsOf(document, "taskSettings").filter((row) => row.pairId === setType);
    expect(settings[0]).toMatchObject({
      combination: "top",
      maxAttempts: 3,
      retryPolicy: { type: "fixed", delayMs: 1000 },
      budget: null,
      tasks: 4,
      source: "enqueue-value",
    });
    expect(settings.reduce((sum, row) => sum + (row.tasks as number), 0)).toBe(8);
    const combos = rowsOf(document, "taskSettings").filter(
      (row) => row.pairId === pairOf(document, "settings", "many.combos")!.pairId,
    );
    expect(combos.filter((row) => row.combination === "top")).toHaveLength(5);
    expect(combos.find((row) => row.combination === "other")).toMatchObject({
      maxAttempts: null,
      retryPolicy: null,
      priority: null,
      tasks: 1,
    });
    expect(rowsOf(document, "keySpread").find((row) => row.pairId === setType)).toEqual({
      pairId: setType,
      tasks: 8,
      tasksWithoutKey: 2,
      distinctKeys: 2,
      topKeyShare: 0.375,
    });
    expect(JSON.stringify(document)).not.toContain("tenant-");
  });

  it("names error identities, keeps the edge hours out, and gives each full name its own id", async () => {
    const task = await insertTask(pool, { queue: "errs", taskType: "err.type" });
    const shared = "E".repeat(300);
    await insertAttempt(pool, task, "failed", 120, { name: `${shared}-one`, message: "first" });
    await insertAttempt(pool, task, "retry", 130, { name: `${shared}-two`, message: "second" });
    await insertAttempt(pool, task, "retry", 140, { name: "OtherError", message: "app" });
    await insertAttempt(pool, task, "failed", 150, {
      name: "RedactedTaskError",
      message: "Task handler failed; details redacted",
    });
    await insertAttempt(pool, task, "lease_expired", 160, {
      name: "LeaseExpired",
      message: "lease",
    });
    await insertAttempt(pool, task, "succeeded", 170, null);
    // The two edge hours of the rolling day.
    await insertAttempt(pool, task, "failed", 23.9 * 3600, { name: "OtherError", message: "old" });
    const document = await statsExport(pool, { includeErrorMessages: true });
    const names = rowsOf(document, "errorNames");
    const kinds = Object.fromEntries(names.map((row) => [row.errorId, row.errorKind]));
    const byName = (name: string) => names.filter((row) => row.errorName === name);
    expect(byName("OtherError")[0]!.errorKind).toBe("application");
    expect(byName("RedactedTaskError")[0]!.errorKind).toBe("builtin");
    expect(byName("LeaseExpired")[0]!.errorKind).toBe("builtin");
    const cut = names.filter((row) => String(row.errorName).startsWith("EEE"));
    expect(cut).toHaveLength(2);
    expect(cut[0]!.errorName).toBe(cut[1]!.errorName);
    expect(cut[0]!.errorId).not.toBe(cut[1]!.errorId);
    // OtherError has two attempts, so it gets the first id.
    expect(byName("OtherError")[0]!.errorId).toBe(1);
    expect(Object.values(kinds)).not.toContain("overflow");
    const errors = rowsOf(document, "errors");
    expect(errors.reduce((sum, row) => sum + (row.attempts as number), 0)).toBe(6);
    expect(errors.find((row) => row.errorId === 1 && row.outcome === "retry")!.message).toBe("app");
    expect(errors.find((row) => row.errorId === 1 && row.outcome === "failed")!.message).toBe(
      "old",
    );
    const hours = document.coverage.observed.errorHours;
    expect(Date.parse(hours.to) % HOUR).toBe(0);
    expect(Date.parse(hours.from) % HOUR).toBe(0);
    expect(Date.parse(hours.from)).toBeGreaterThanOrEqual(
      Date.parse(document.coverage.observed.from),
    );
    expect(Date.parse(hours.to)).toBeLessThanOrEqual(Date.parse(document.generatedAt));
    for (const row of rowsOf(document, "errorsHourly")) {
      const hour = Date.parse(row.hourStart as string);
      expect(hour).toBeGreaterThanOrEqual(Date.parse(hours.from));
      expect(hour).toBeLessThan(Date.parse(hours.to));
    }
    const hourlyTotal = rowsOf(document, "errorsHourly").reduce(
      (sum, row) => sum + (row.attempts as number),
      0,
    );
    // The attempt 23.9 hours ago is in the first, partial hour of the window.
    expect(hourlyTotal).toBeLessThan(6);
    const withoutMessages = await statsExport(pool);
    expect(rowsOf(withoutMessages, "errors").every((row) => row.message === null)).toBe(true);
  });

  it("folds the error names past the top 10 of a pair into one overflow identity", async () => {
    const task = await insertTask(pool, { queue: "many-errors", taskType: "type" });
    for (let index = 0; index < 12; index += 1) {
      for (let repeat = 0; repeat <= index; repeat += 1) {
        await insertAttempt(pool, task, "failed", 60 + index, {
          name: `Error${index}`,
          message: "m",
        });
      }
    }
    const document = await statsExport(pool);
    const names = rowsOf(document, "errorNames");
    expect(names).toHaveLength(11);
    expect(names.at(-1)).toMatchObject({ errorKind: "overflow", errorName: null, errorId: 11 });
    expect(rowsOf(document, "errors").find((row) => row.errorId === 11)).toMatchObject({
      attempts: 3,
      message: null,
    });
  });
});

describe("statistics export policies", () => {
  it("states the source and the change time with the rule of dashboard_settings_v1", async () => {
    await pool.query(
      `UPDATE workhorse.retention_policy
          SET operator_overrides = ARRAY['statistics_retention_days'],
              operator_audit = jsonb_build_object(
                'statistics_retention_days', jsonb_build_object(
                  'action', 'override', 'actor', 'ops-person', 'changedAt', '2026-12-01T00:00:00Z'),
                'task_event_retention_days', jsonb_build_object(
                  'action', 'override', 'actor', 'ops-person', 'changedAt', '2026-11-01T00:00:00Z'))
        WHERE singleton`,
    );
    const document = await statsExport(pool);
    const policies = rowsOf(document, "policies");
    expect(policies.find((row) => row.field === "statisticsRetentionDays")).toMatchObject({
      policy: "retention",
      value: 30,
      source: "operator",
      changedAt: "2026-12-01T00:00:00.000Z",
      rowUpdatedAt: null,
    });
    // An override entry does not describe an application value.
    expect(policies.find((row) => row.field === "taskEventRetentionDays")).toMatchObject({
      source: "application",
      changedAt: null,
    });
    const health = policies.find((row) => row.field === "promotionLagMs")!;
    expect(health.policy).toBe("queueHealth");
    expect(health.changedAt).toBeNull();
    expect(typeof health.rowUpdatedAt).toBe("string");
    expect(JSON.stringify(document)).not.toContain("ops-person");
  });
});
