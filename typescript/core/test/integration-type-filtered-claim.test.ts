import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, adminAudit } = createIntegrationTestContext(import.meta.url);

// A claim with a task-type filter (SM-2085). The worker has a handler for order.ship only. A
// higher-priority order.ship-v2 task must not hide the order.ship tasks from it.
const HANDLED = "order.ship";
const UNHANDLED = "order.ship-v2";
const READ_BOUND = 1_000;

type ClaimRow = { task_id: string; task_type: string };

async function claimMany(
  queueName: string,
  workerId: string,
  limit: number,
  taskTypes: string[] | null,
): Promise<ClaimRow[]> {
  const result = await pool.query<ClaimRow>(SQL_STATEMENTS["claim_many_v2"], [
    queueName,
    workerId,
    limit,
    30_000,
    taskTypes,
  ]);
  return result.rows;
}

async function fusedClaim(
  queueName: string,
  workerId: string,
  limit: number,
  taskTypes: string[] | null,
): Promise<ClaimRow[]> {
  const result = await pool.query<ClaimRow>(SQL_STATEMENTS["complete_many_and_claim_v2"], [
    workerId,
    [],
    [],
    [],
    queueName,
    limit,
    30_000,
    taskTypes,
  ]);
  return result.rows.filter((row) => row.task_id !== null);
}

async function enqueueBlockedHead(
  queueName: string,
  unhandled: number,
  options: { concurrencyKey?: string; budget?: string } = {},
  unhandledDeadline?: Date,
): Promise<{ unhandledIds: string[]; handledIds: string[] }> {
  const unhandledIds: string[] = [];
  for (let offset = 0; offset < unhandled; offset += 1_000) {
    const count = Math.min(1_000, unhandled - offset);
    unhandledIds.push(
      ...(await queue.enqueueMany(
        Array.from({ length: count }, () => ({
          type: UNHANDLED,
          payload: null,
          options: { queue: queueName, priority: 5, ...options, deadline: unhandledDeadline },
        })),
      )),
    );
  }
  const handledIds = await queue.enqueueMany(
    Array.from({ length: 2 }, () => ({
      type: HANDLED,
      payload: null,
      options: { queue: queueName, priority: 0, ...options },
    })),
  );
  return { unhandledIds, handledIds };
}

async function untouched(ids: readonly string[]): Promise<boolean> {
  const result = await pool.query<{ ready: number; events: number }>(
    `SELECT (SELECT count(*)::int FROM workhorse.task_runtime runtime
              WHERE runtime.task_id = ANY($1::uuid[]) AND runtime.state = 'ready'
                AND runtime.current_attempt = 1)
          + (SELECT count(*)::int FROM workhorse.fast_task_runtime runtime
              WHERE runtime.task_id = ANY($1::uuid[]) AND runtime.state = 'ready'
                AND runtime.attempt = 1) AS ready,
            (SELECT count(*)::int FROM workhorse.task_event event
              WHERE event.task_id = ANY($1::uuid[])
                AND event.event_type IN ('claimed', 'released')) AS events`,
    [ids],
  );
  return result.rows[0]!.ready === ids.length && result.rows[0]!.events === 0;
}

// Runs one claim in a transaction that it rolls back, and counts the index entries that the claim
// read from either ready index. The counter belongs to this session, so reads of other sessions do not
// change it. It can also hold the earlier reads of this session that PostgreSQL did not flush yet,
// so the count is the difference between a read before the claim and a read after it.
async function readyIndexReadsOfClaim(
  indexName: string,
  statement: string,
  parameters: unknown[],
): Promise<{ rows: ClaimRow[]; reads: number; taskLookups: number }> {
  const client = await pool.connect();
  try {
    const count = async () => {
      const result = await client.query<{ reads: string; lookups: string }>(
        `SELECT sum(pg_stat_get_xact_tuples_returned(('workhorse.' || name)::regclass))::text AS reads,
                pg_stat_get_xact_numscans('workhorse.task_pkey'::regclass) AS lookups
           FROM unnest($1::text[]) name`,
        [[indexName, indexName.replace("_unversioned", "")]],
      );
      return result.rows[0]!;
    };
    await client.query("BEGIN");
    const before = await count();
    const claimed = await client.query<ClaimRow>(statement, parameters);
    const after = await count();
    return {
      rows: claimed.rows.filter((row) => row.task_id !== null),
      reads: Number(after.reads) - Number(before.reads),
      taskLookups: Number(after.lookups) - Number(before.lookups),
    };
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

async function setFastTier(queueName: string): Promise<void> {
  await admin.setQueueTier(queueName, "fast", adminAudit("move to the fast tier"));
}

describe("type-filtered claim", () => {
  it("claims the handled tasks behind higher-priority tasks of another type on the full tier", async () => {
    const queueName = `filter-full-${randomUUID()}`;
    const { unhandledIds, handledIds } = await enqueueBlockedHead(queueName, 3);

    const claimed = await claimMany(queueName, "filter-worker", 10, [HANDLED]);

    expect(claimed.map((row) => row.task_id)).toEqual(handledIds);
    expect(claimed.every((row) => row.task_type === HANDLED)).toBe(true);
    await expect(untouched(unhandledIds)).resolves.toBe(true);
  });

  it("claims in priority order of every type when the filter is null, as claim_many_v1 does", async () => {
    const queueName = `filter-null-${randomUUID()}`;
    const { unhandledIds } = await enqueueBlockedHead(queueName, 3);

    const filtered = await claimMany(queueName, "null-worker", 2, null);
    expect(filtered.map((row) => row.task_id)).toEqual(unhandledIds.slice(0, 2));
    const legacy = await pool.query<ClaimRow>(SQL_STATEMENTS["claim_v1"], [
      queueName,
      "legacy-worker",
      30_000,
    ]);
    expect(legacy.rows.map((row) => row.task_id)).toEqual([unhandledIds[2]]);
  });

  it("claims nothing when the filter names no type", async () => {
    const queueName = `filter-empty-${randomUUID()}`;
    const { unhandledIds, handledIds } = await enqueueBlockedHead(queueName, 1);

    await expect(claimMany(queueName, "empty-worker", 10, [])).resolves.toEqual([]);
    await expect(untouched([...unhandledIds, ...handledIds])).resolves.toBe(true);
  });

  it("locks no row that the filter skips", async () => {
    const queueName = `filter-locks-${randomUUID()}`;
    const { unhandledIds } = await enqueueBlockedHead(queueName, 3);
    const claimer = await pool.connect();
    try {
      await claimer.query("BEGIN");
      const claimed = await claimer.query<ClaimRow>(SQL_STATEMENTS["claim_many_v2"], [
        queueName,
        "lock-worker",
        1,
        30_000,
        [HANDLED],
      ]);
      expect(claimed.rows).toHaveLength(1);
      const lockable = await pool.query<{ lockable: number }>(
        `SELECT count(*)::int AS lockable FROM (
           SELECT 1 FROM workhorse.task_runtime runtime
            WHERE runtime.task_id = ANY($1::uuid[]) FOR UPDATE SKIP LOCKED
         ) rows`,
        [unhandledIds],
      );
      expect(lockable.rows[0]!.lockable).toBe(unhandledIds.length);
    } finally {
      await claimer.query("ROLLBACK").catch(() => undefined);
      claimer.release();
    }
  });

  it("gives a skipped task no key rank under a per-key concurrency rule", async () => {
    const queueName = `filter-key-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("test", [
      { queue: queueName, maxActive: 10, maxActivePerKey: 1 },
    ]);
    const { unhandledIds, handledIds } = await enqueueBlockedHead(queueName, 3, {
      concurrencyKey: "customer-1",
    });

    const claimed = await claimMany(queueName, "key-worker", 10, [HANDLED]);

    expect(claimed.map((row) => row.task_id)).toEqual([handledIds[0]]);
    await expect(untouched(unhandledIds)).resolves.toBe(true);
  });

  it("charges the queue rate bucket only for the tasks that it claims", async () => {
    const queueName = `filter-rate-${randomUUID()}`;
    await queue.syncRateLimitPolicies("test", [
      { queue: queueName, rate: { limit: 1, intervalMs: 3_600_000, burst: 2 } },
    ]);
    const { unhandledIds, handledIds } = await enqueueBlockedHead(queueName, 3);

    const claimed = await claimMany(queueName, "rate-worker", 10, [HANDLED]);

    expect(claimed.map((row) => row.task_id)).toEqual(handledIds);
    await expect(untouched(unhandledIds)).resolves.toBe(true);
    const tokens = await pool.query<{ tokens: string }>(
      `SELECT floor(sum(tokens))::text AS tokens FROM workhorse.admission_shard
        WHERE queue_name = $1`,
      [queueName],
    );
    expect(Number(tokens.rows[0]!.tokens)).toBe(0);
  });

  it("leaves a shared budget's room to the task that it claims", async () => {
    const queueName = `filter-budget-${randomUUID()}`;
    const budget = `filter-budget-${randomUUID()}`;
    await queue.syncBudgets("test", [{ name: budget, maxActive: 1 }]);
    const { unhandledIds, handledIds } = await enqueueBlockedHead(queueName, 3, { budget });

    const claimed = await claimMany(queueName, "budget-worker", 10, [HANDLED]);

    expect(claimed.map((row) => row.task_id)).toEqual([handledIds[0]]);
    await expect(untouched(unhandledIds)).resolves.toBe(true);
  });

  it("claims the handled tasks behind higher-priority tasks of another type on the fast tier", async () => {
    const queueName = `filter-fast-${randomUUID()}`;
    await setFastTier(queueName);
    const { unhandledIds, handledIds } = await enqueueBlockedHead(queueName, 3);

    const fused = await fusedClaim(queueName, "fast-worker", 1, [HANDLED]);
    expect(fused.map((row) => row.task_id)).toEqual([handledIds[0]]);
    const batch = await claimMany(queueName, "fast-worker", 10, [HANDLED]);
    expect(batch.map((row) => row.task_id)).toEqual([handledIds[1]]);
    await expect(untouched(unhandledIds)).resolves.toBe(true);

    const unfiltered = await fusedClaim(queueName, "fast-worker", 1, null);
    expect(unfiltered.map((row) => row.task_id)).toEqual([unhandledIds[0]]);
  });

  it("does not claim a fast-tier retry that another worker delayed after the claim read it", async () => {
    // The filtered claim reads the head without a lock and locks later. A copy of fast_claim_v3
    // waits 500 ms between the two. In that time another worker claims the task, fails it, and
    // commits a retry 30 s later. The lock gets that newer version, so it must recheck run_at.
    const queueName = `filter-fast-race-${randomUUID()}`;
    await setFastTier(queueName);
    const [id] = await queue.enqueueMany([
      { type: HANDLED, payload: null, options: { queue: queueName } },
    ]);
    const signature = "workhorse.fast_claim_v3(text,text,integer,integer,boolean,text[],jsonb)";
    const original = (
      await pool.query<{ source: string }>(
        "SELECT pg_get_functiondef($1::regprocedure) AS source",
        [signature],
      )
    ).rows[0]!.source;
    const lockStep = "WHERE (p_task_types IS NULL OR head.task_type = ANY (p_task_types))\n";
    const paused = original.replace(lockStep, `${lockStep} AND (SELECT true FROM pg_sleep(0.5))\n`);
    expect(paused).not.toBe(original);
    await pool.query(paused);
    try {
      const late = claimMany(queueName, "late-worker", 1, [HANDLED]);
      await sleep(100);
      const [early] = await queue.claimFast("early-worker", 1, { queue: queueName });
      expect(early?.id).toBe(id);
      await queue.fail(early!, "early-worker", new Error("try again later"), 30_000);
      await expect(late).resolves.toEqual([]);
    } finally {
      await pool.query(original);
    }
    const runtime = await pool.query<{ state: string; attempt: number; due: boolean }>(
      `SELECT state, attempt, run_at > clock_timestamp() + interval '20 seconds' AS due
         FROM workhorse.fast_task_runtime WHERE task_id = $1`,
      [id],
    );
    expect(runtime.rows[0]).toEqual({ state: "ready", attempt: 2, due: true });
  });

  it("reads at most the first 1,000 ready rows of the full tier", async () => {
    const reachable = `filter-reach-${randomUUID()}`;
    const reached = await enqueueBlockedHead(reachable, READ_BOUND - 2);
    await expect(claimMany(reachable, "bound-worker", 1, [HANDLED])).resolves.toEqual([
      expect.objectContaining({ task_id: reached.handledIds[0] }),
    ]);

    const hidden = `filter-bound-${randomUUID()}`;
    const { handledIds } = await enqueueBlockedHead(hidden, 3 * READ_BOUND);
    const { rows, reads } = await readyIndexReadsOfClaim(
      "task_runtime_unversioned_ready_idx",
      SQL_STATEMENTS["claim_many_v2"],
      [hidden, "bound-worker", 1, 30_000, [HANDLED]],
    );
    expect(rows).toEqual([]);
    expect(reads).toBeGreaterThanOrEqual(READ_BOUND);
    expect(reads).toBeLessThanOrEqual(READ_BOUND + 10);
    await expect(untouched(handledIds)).resolves.toBe(true);
  });

  it("reads the filtered window once when statistics report an empty task table", async () => {
    const queueName = `filter-empty-stats-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("test", [
      { queue: queueName, maxActive: 10, maxActivePerKey: 1 },
    ]);
    await pool.query(`BEGIN;
      INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
      VALUES ('plan', 'plan', '{}', 1);
      ROLLBACK`);
    await pool.query("ANALYZE workhorse.task");
    const { handledIds } = await enqueueBlockedHead(queueName, 3 * READ_BOUND);
    const { rows, reads, taskLookups } = await readyIndexReadsOfClaim(
      "task_runtime_unversioned_ready_idx",
      SQL_STATEMENTS["claim_many_v2"],
      [queueName, "window-worker", 1, 30_000, [HANDLED]],
    );
    expect(rows).toEqual([]);
    expect(reads).toBeGreaterThanOrEqual(READ_BOUND);
    expect(reads).toBeLessThanOrEqual(READ_BOUND + 10);
    expect(taskLookups).toBe(READ_BOUND);
    await expect(untouched(handledIds)).resolves.toBe(true);
  });

  it.each([
    { path: "direct", policy: false },
    { path: "window", policy: true },
  ])(
    "reads at most 1,000 ready rows of the full tier on the $path path when their deadlines passed",
    async ({ policy }) => {
      const queueName = `filter-expired-${randomUUID()}`;
      if (policy) {
        await queue.syncConcurrencyPolicies("test", [
          { queue: queueName, maxActive: 10, maxActivePerKey: 1 },
        ]);
      }
      const deadline = new Date(Date.now() + 3_000);
      const { handledIds } = await enqueueBlockedHead(queueName, 3 * READ_BOUND, {}, deadline);
      // The deadlines pass while the tasks wait. Deadline recovery does not run here, so they stay
      // ready.
      await sleep(deadline.getTime() - Date.now() + 100);
      const { rows, reads } = await readyIndexReadsOfClaim(
        "task_runtime_unversioned_ready_idx",
        SQL_STATEMENTS["claim_many_v2"],
        [queueName, "expired-worker", 1, 30_000, [HANDLED]],
      );
      expect(rows).toEqual([]);
      expect(reads).toBeLessThanOrEqual(READ_BOUND + 10);
      await expect(untouched(handledIds)).resolves.toBe(true);
    },
  );

  it("reads at most 1,000 ready rows of the fast tier when their deadlines passed", async () => {
    const queueName = `filter-fast-expired-${randomUUID()}`;
    await setFastTier(queueName);
    const deadline = new Date(Date.now() + 3_000);
    const { handledIds } = await enqueueBlockedHead(queueName, 3 * READ_BOUND, {}, deadline);
    await sleep(deadline.getTime() - Date.now() + 100);
    const { rows, reads } = await readyIndexReadsOfClaim(
      "fast_task_runtime_unversioned_ready_idx",
      SQL_STATEMENTS["complete_many_and_claim_v2"],
      ["fast-expired-worker", [], [], [], queueName, 1, 30_000, [HANDLED]],
    );
    expect(rows).toEqual([]);
    expect(reads).toBeLessThanOrEqual(READ_BOUND + 10);
    await expect(untouched(handledIds)).resolves.toBe(true);
  });

  it("reads at most 2,000 ready rows in one round when the ready rows name a budget", async () => {
    // The budget sample reads the first 1,000 ready rows, finds no row of a handled type, and
    // locks no budget. The pick of the same round then reads those rows again.
    const queueName = `filter-budget-bound-${randomUUID()}`;
    const budget = `filter-budget-bound-${randomUUID()}`;
    await queue.syncBudgets("test", [{ name: budget, maxActive: 10 }]);
    const { handledIds } = await enqueueBlockedHead(queueName, 3 * READ_BOUND, { budget });
    const { rows, reads } = await readyIndexReadsOfClaim(
      "task_runtime_unversioned_ready_idx",
      SQL_STATEMENTS["claim_many_v2"],
      [queueName, "budget-bound-worker", 1, 30_000, [HANDLED]],
    );
    expect(rows).toEqual([]);
    expect(reads).toBeGreaterThan(READ_BOUND);
    expect(reads).toBeLessThanOrEqual(2 * READ_BOUND + 10);
    await expect(untouched(handledIds)).resolves.toBe(true);
  });

  it("reads at most the first 1,000 ready rows of the fast tier", async () => {
    const queueName = `filter-fast-bound-${randomUUID()}`;
    await setFastTier(queueName);
    const { handledIds } = await enqueueBlockedHead(queueName, 3 * READ_BOUND);
    const { rows, reads } = await readyIndexReadsOfClaim(
      "fast_task_runtime_unversioned_ready_idx",
      SQL_STATEMENTS["complete_many_and_claim_v2"],
      ["fast-bound-worker", [], [], [], queueName, 1, 30_000, [HANDLED]],
    );
    expect(rows).toEqual([]);
    expect(reads).toBeGreaterThanOrEqual(READ_BOUND);
    expect(reads).toBeLessThanOrEqual(READ_BOUND + 10);
    await expect(untouched(handledIds)).resolves.toBe(true);
  });
});
