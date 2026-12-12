import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import { createIntegrationTestContext } from "./support/integration.js";
import { rowsOf, statsExport } from "./support/stats-export-seed.js";

const { pool, queue, admin, adminAudit, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);
const statement = SQL_STATEMENTS.checkpoint_permit_v1;
const provider = { name: "provider", maxActive: 1, rate: { limit: 2, intervalMs: 1000, burst: 5 } };
const slow = { limit: 1, intervalMs: 86_400_000, burst: 5 };
const digest = "a".repeat(64);
const empty = {
  checkpoint_value: null,
  attempt: null,
  fence_token: null,
  worker_id: null,
  created_at: null,
  input_fingerprint: null,
};

async function start() {
  await queue.syncBudgets("accounts", [provider, { name: "slots", maxActive: 1 }]);
  await queue.enqueue("send", null, { budget: "own", executionTimeoutMs: 60_000 });
  return claim("owner");
}

async function claim(worker: string, attempt = 1) {
  const task = await queue.claim(worker, { leaseMs: 30_000 });
  expect(task?.attempt).toBe(attempt);
  return [task!.id, worker, task!.fenceToken.toString()] as const;
}

type Owner = Awaited<ReturnType<typeof claim>>;

async function decide(owner: Owner, status: string, suspend = true, cost = 3, budget = "provider") {
  const result = await pool.query(statement, [...owner, "send", digest, budget, cost, suspend]);
  expect(result.rows).toEqual([{ status, ...empty }]);
}

async function hold(owner: Owner) {
  await pool.query(SQL_STATEMENTS.cooldown_v1, [...owner, "provider", 60_000]);
}

async function retry(owner: Owner) {
  const failure = await pool.query(SQL_STATEMENTS.fail_v2, [...owner, '{"name":"retry"}', 0]);
  expect(failure.rows).toEqual([{ state: "ready" }]);
  return claim("retry", 2);
}

async function expireDeadline() {
  await pool.query("UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp()");
  const recovery = await pool.query("SELECT workhorse.recover_expired_v1(1) AS closed");
  expect(recovery.rows).toEqual([{ closed: 1 }]);
}

async function promote() {
  await pool.query(
    "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE state = 'scheduled'",
  );
  expect((await pool.query(SQL_STATEMENTS.promote_v1, [1])).rows).toEqual([{ promoted: 1 }]);
  expect((await pool.query(SQL_STATEMENTS.promote_v1, [1])).rows).toEqual([{ promoted: 0 }]);
}

async function contend<Result>(
  acquire: (holder: PoolClient) => Promise<unknown>,
  run: () => Promise<Result>,
  beforeRelease?: (holder: PoolClient) => Promise<unknown>,
) {
  const holder = await pool.connect();
  let pending: Promise<Result> | undefined;
  try {
    await holder.query("BEGIN");
    const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await acquire(holder);
    pending = run();
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await waitForDatabaseCondition(async () => {
      const blocked = await pool.query(
        `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
        [rows[0]!.pid],
      );
      if (blocked.rowCount) return true;
      if (settled) throw new Error("Expected the second session to block");
      return false;
    });
    await beforeRelease?.(holder);
    await holder.query("COMMIT");
    return await pending;
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await Promise.allSettled([pending]);
  }
}

const lockBudget = (holder: PoolClient) =>
  holder.query("SELECT pg_advisory_xact_lock(hashtextextended('workhorse:budget:provider', 0))");

async function blockUntilExpiry(owner: Owner, acquire: string) {
  await contend(
    async (holder) => {
      await holder.query(acquire);
      await pool.query(
        "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() + interval '1 second'",
      );
    },
    () => decide(owner, "stale"),
    async (holder) => {
      expect(
        (await holder.query("SELECT 1 FROM workhorse.task_runtime FOR UPDATE SKIP LOCKED")).rows,
      ).toEqual([]);
      expect(
        (
          await holder.query(
            "SELECT expires_at > clock_timestamp() AS valid FROM workhorse.task_runtime",
          )
        ).rows,
      ).toEqual([{ valid: true }]);
      await holder.query("SELECT pg_sleep_until(expires_at) FROM workhorse.task_runtime");
    },
  );
}

async function withDecisionInputs(run: (client: PoolClient) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("CREATE SCHEMA permit_test");
    await client.query("SET LOCAL search_path TO permit_test, pg_catalog");
    await run(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

async function externalWait(owner: Owner, kind: "signal" | "human", name: string) {
  const waiting =
    kind === "signal"
      ? await pool.query(SQL_STATEMENTS.wait_for_signal_v1, [...owner, name, 60_000])
      : await pool.query(SQL_STATEMENTS.wait_for_human_v1, [...owner, name, "{}", 60_000]);
  expect(waiting.rows).toMatchObject([{ status: "waiting" }]);
  const finish =
    kind === "signal" ? SQL_STATEMENTS.send_signal_v2 : SQL_STATEMENTS.complete_human_wait_v1;
  const result = await pool.query(finish, [owner[0], name, "true", "request", "actor"]);
  expect(result.rows).toMatchObject([{ status: kind === "signal" ? "delivered" : "completed" }]);
}

describe("checkpoint permit SQL", () => {
  it("checks ownership, replay and configuration before it charges the full cost", async () => {
    const owner = await start();
    await decide([owner[0], "other", owner[2]], "stale");
    await decide(owner, "own_budget", true, 1, "own");
    await decide(owner, "missing_budget", true, 1, "missing");
    await decide(owner, "no_rate", true, 1, "slots");
    await decide(owner, "over_burst", true, 6);
    expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
    await decide(owner, "granted", false);
    expect((await pool.query("SELECT tokens FROM workhorse.budget_bucket")).rows).toEqual([
      { tokens: "2" },
    ]);
    await pool.query(
      "UPDATE workhorse.budget_bucket SET refilled_at = clock_timestamp() + interval '1 minute'",
    );
    await decide(owner, "granted", true, 2);
    await pool.query(SQL_STATEMENTS.save_checkpoint_v3, [...owner, "send", "null", digest]);
    for (const suspend of [true, false]) {
      for (const fingerprint of [null, digest, "b".repeat(64)]) {
        const result = await pool.query(
          `SELECT stored.*, jsonb_typeof(checkpoint_value) AS kind FROM (${statement}) stored`,
          [...owner, "send", fingerprint, "own", 10, suspend],
        );
        expect(result.rows).toEqual([
          {
            status: fingerprint?.startsWith("b") ? "input_conflict" : "existing",
            checkpoint_value: null,
            kind: "null",
            input_fingerprint: digest,
            attempt: 1,
            worker_id: "owner",
            fence_token: owner[2],
            created_at: expect.any(Date),
          },
        ]);
      }
    }
    expect(
      (await pool.query("SELECT tokens = 0 AS empty FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ empty: true }]);
  });

  it("rejects bad arguments and isolation even without an owner", async () => {
    const args = [null, null, null, "send", digest, "provider", 1, true];
    for (const [index, value] of [
      [3, null],
      [3, ""],
      [3, "a".repeat(201)],
      [4, "a".repeat(63)],
      [4, digest.toUpperCase()],
      [5, null],
      [5, ""],
      [5, "é".repeat(129)],
      [6, null],
      [6, 0],
      [6, 1_000_001],
      [7, null],
    ] as const) {
      const invalid = [...args];
      invalid[index] = value;
      await expect(pool.query(statement, invalid)).rejects.toMatchObject({ code: "22023" });
    }
    const client = await pool.connect();
    try {
      for (const isolation of ["REPEATABLE READ", "SERIALIZABLE"]) {
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await expect(client.query(statement, args)).rejects.toMatchObject({ code: "0A000" });
        await client.query("ROLLBACK");
      }
      await client.query("BEGIN ISOLATION LEVEL READ UNCOMMITTED");
      expect((await client.query(statement, args)).rows).toEqual([{ status: "stale", ...empty }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it.each(["advisory", "runtime"])("checks expiry after the %s lock", async (lock) => {
    const owner = await start();
    await contend(
      lock === "advisory"
        ? lockBudget
        : (holder) => holder.query("SELECT 1 FROM workhorse.task_runtime FOR UPDATE"),
      () => decide(owner, "stale"),
      async (holder) => {
        const probe = await holder.query(
          lock === "advisory"
            ? "SELECT true AS acquired FROM workhorse.task_runtime FOR UPDATE NOWAIT"
            : "SELECT pg_try_advisory_xact_lock(hashtextextended('workhorse:budget:provider', 0)) AS acquired",
        );
        expect(probe.rows).toEqual([{ acquired: lock === "advisory" }]);
        await holder.query("UPDATE workhorse.task_runtime SET expires_at = clock_timestamp()");
      },
    );
    expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
  });

  it.each([
    ["bucket", "SELECT 1 FROM workhorse.budget_bucket FOR UPDATE"],
    ["checkpoint", "LOCK workhorse.task_checkpoint IN ACCESS EXCLUSIVE MODE"],
    ["debit", "LOCK workhorse.budget_bucket IN SHARE MODE"],
  ])("does not debit after expiry during a %s lock wait", async (_lock, acquire) => {
    const owner = await start();
    await decide(owner, "granted", false, 1);
    await blockUntilExpiry(owner, acquire);
    expect((await pool.query("SELECT tokens FROM workhorse.budget_bucket")).rows).toEqual([
      { tokens: "4" },
    ]);
  });

  it.each(["deadline_at", "attempt_timeout_at", "expires_at", "cancel_requested_at"])(
    "rejects %s on hits and misses",
    async (field) => {
      const owner = await start();
      await pool.query(SQL_STATEMENTS.save_checkpoint_v3, [...owner, "hit", "null", null]);
      await pool.query(`UPDATE workhorse.task_runtime SET ${field} = clock_timestamp()`);
      await decide(owner, "stale");
      expect(
        (await pool.query(statement, [...owner, "hit", digest, "provider", 1, false])).rows,
      ).toEqual([{ status: "stale", ...empty }]);
      expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
    },
  );

  it("does not schedule after expiry while checking marker collisions", async () => {
    const owner = await start();
    await hold(owner);
    await blockUntilExpiry(owner, "LOCK workhorse.task_wait IN ACCESS EXCLUSIVE MODE");
    expect(
      (await pool.query("SELECT state, permit_wait_fence FROM workhorse.task_runtime")).rows,
    ).toEqual([{ state: "active", permit_wait_fence: null }]);
    expect((await pool.query("SELECT * FROM workhorse.task_permit_suspension")).rows).toEqual([]);
    expect(
      (
        await pool.query(
          "SELECT * FROM workhorse.task_event WHERE event_type LIKE 'checkpoint_permit_%'",
        )
      ).rows,
    ).toEqual([]);
  });

  it("cannot use a different fence or a fast task", async () => {
    const owner = await start();
    await decide([owner[0], owner[1], "0"], "stale");
    await admin.setQueueTier("fast", "fast", adminAudit());
    await queue.enqueue("send", null, { queue: "fast" });
    const task = (await queue.claim("fast", { queue: "fast" }))!;
    await decide([task.id, "fast", task.fenceToken.toString()], "stale");
    expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
  });

  it("reads the committed checkpoint after waiting for its save", async () => {
    const owner = await start();
    const result = await contend(
      (holder) => holder.query(SQL_STATEMENTS.save_checkpoint_v3, [...owner, "send", "42", null]),
      () => pool.query(statement, [...owner, "send", digest, "provider", 1, true]),
    );
    expect(result.rows).toMatchObject([
      { status: "existing", checkpoint_value: 42, input_fingerprint: null },
    ]);
    expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
  });

  it.each(["completion", "recovery"])(
    "does not mutate after %s wins the runtime row",
    async (action) => {
      const owner = await start();
      await contend(
        async (holder) => {
          if (action === "recovery") {
            await holder.query("UPDATE workhorse.task_runtime SET expires_at = clock_timestamp()");
          }
          const result =
            action === "completion"
              ? await holder.query(SQL_STATEMENTS.complete_v1, [...owner, "null"])
              : await holder.query("SELECT workhorse.recover_expired_v1(1, 0) AS recovered");
          expect(result.rows).toEqual(
            action === "completion" ? [{ accepted: true }] : [{ recovered: 1 }],
          );
        },
        () => decide(owner, "stale"),
      );
      expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
      expect((await pool.query("SELECT * FROM workhorse.task_permit_suspension")).rows).toEqual([]);
    },
  );

  it("uses the rate, not a concurrency slot, and preserves fractional tokens across clock reversal", async () => {
    const owner = await start();
    await queue.enqueue("other", null, { queue: "other", budget: "provider" });
    expect(await queue.claim("other", { queue: "other" })).not.toBeNull();
    await pool.query(`UPDATE workhorse.budget_bucket SET tokens = 3.125,
      refilled_at = clock_timestamp() + interval '1 hour'`);
    await decide(owner, "granted");
    await decide(owner, "denied", false, 1);
    expect(
      (
        await pool.query(`SELECT tokens = 0.125 AS exact, refilled_at > clock_timestamp() AS held
        FROM workhorse.budget_bucket`)
      ).rows,
    ).toEqual([{ exact: true, held: true }]);
    expect(await queue.budgetStatuses(["provider"])).toMatchObject([{ active: 1 }]);
    await pool.query(
      `UPDATE workhorse.budget_bucket SET refilled_at = clock_timestamp() - interval '500 milliseconds'`,
    );
    await decide(owner, "granted", false, 1);
    expect(
      (await pool.query("SELECT tokens >= 0.125 AS refilled FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ refilled: true }]);
  });

  it("uses a committed cooldown and keeps the hold across rate changes, not recreation", async () => {
    const owner = await start();
    await hold(owner);
    await contend(
      (holder) => holder.query(SQL_STATEMENTS.cooldown_v1, [...owner, "provider", 120_000]),
      () => decide(owner, "denied", false),
    );
    const until = (await pool.query("SELECT refilled_at FROM workhorse.budget_bucket")).rows;
    await hold(owner);
    await queue.syncBudgets("accounts", [{ name: "provider", rate: slow }]);
    expect((await pool.query("SELECT refilled_at FROM workhorse.budget_bucket")).rows).toEqual(
      until,
    );
    await decide(owner, "denied", false);
    await contend(
      (holder) => holder.query(SQL_STATEMENTS.sync_budgets_v1, ["accounts", "[]", true]),
      () => decide(owner, "missing_budget"),
    );
    await queue.syncBudgets("accounts", [provider]);
    await decide(owner, "granted", true, 5);
    expect((await pool.query("SELECT tokens FROM workhorse.budget_bucket")).rows).toEqual([
      { tokens: "0" },
    ]);
  });

  it.each(["single", "batch"])(
    "shares a five-token balance with a weighted %s claim",
    async (mode) => {
      const owner = await start();
      await queue.syncBudgets("accounts", [{ name: "provider", rate: slow }]);
      const options = { queue: "other", budget: "provider", budgetCost: 3 };
      const first = await queue.enqueue("other", null, options);
      await queue.enqueue("other", null, { ...options, budgetCost: 1 });
      const take = (client: PoolClient | typeof pool) =>
        mode === "single"
          ? client.query("SELECT task_id FROM workhorse.claim_one_v1('other','single',30000,true)")
          : client.query(SQL_STATEMENTS.claim_many_v2, ["other", "batch", 2, 30_000, null]);
      const refused = await contend(
        async (holder) => {
          expect(
            (await holder.query(statement, [...owner, "send", digest, "provider", 3, true])).rows,
          ).toEqual([{ status: "granted", ...empty }]);
        },
        () => take(pool),
      );
      expect(refused.rows).toEqual([]);
      await pool.query("UPDATE workhorse.budget_bucket SET tokens = 5");
      await contend(
        async (holder) => {
          const claimed = await take(holder);
          expect(claimed.rows[0]).toMatchObject({ task_id: first });
          expect(claimed.rowCount).toBe(mode === "single" ? 1 : 2);
        },
        () => decide(owner, "denied", false),
      );
      expect(
        (await pool.query("SELECT floor(tokens)::int AS remaining FROM workhorse.budget_bucket"))
          .rows,
      ).toEqual([{ remaining: mode === "single" ? 2 : 1 }]);
    },
  );

  it.each([
    { previous: 0, random: 0, jitter: 0 },
    { previous: 0, random: 0.9999999, jitter: 50 },
    { previous: 1, random: 0.9999999, jitter: 100 },
    { previous: 2_147_483_647, random: 0.9999999, jitter: 30_000 },
  ])(
    "uses $jitter ms of jitter after $previous suspensions",
    async ({ previous, random, jitter }) => {
      let owner = await start();
      await queue.syncBudgets("accounts", [
        { name: "provider", rate: { limit: 100, intervalMs: 1000, burst: 100 } },
      ]);
      await hold(owner);
      if (previous) {
        await decide(owner, "scheduled");
        await pool.query("UPDATE workhorse.task_permit_suspension SET denial_count = $1", [
          previous,
        ]);
        await promote();
        owner = await claim("next");
      }
      await pool.query("UPDATE workhorse.budget_bucket SET tokens = 0.25");
      await withDecisionInputs(async (client) => {
        await client.query(`CREATE FUNCTION permit_test.random() RETURNS double precision
        LANGUAGE sql AS $$ SELECT ${random}::double precision $$`);
        expect(
          (await client.query(statement, [...owner, "send", digest, "provider", 3, true])).rows,
        ).toEqual([{ status: "scheduled", ...empty }]);
        expect(
          (
            await client.query(`SELECT denial_count,
        (extract(epoch FROM wake_at - refilled_at) * 1000)::integer AS delay
        FROM workhorse.task_permit_suspension JOIN workhorse.budget_bucket USING(budget_name)`)
          ).rows,
        ).toEqual([{ denial_count: Math.min(2_147_483_647, previous + 1), delay: 28 + jitter }]);
      });
    },
  );

  it("bounds rechecks even when refill starts near the end of the timestamp range", async () => {
    const owner = await start();
    await hold(owner);
    await pool.query("UPDATE workhorse.budget_bucket SET refilled_at = '294276-12-31 23:59:59+00'");
    await decide(owner, "scheduled");
    expect(
      (
        await pool.query(
          "SELECT wake_at = created_at + interval '1 hour' AS capped FROM workhorse.task_permit_suspension",
        )
      ).rows,
    ).toEqual([{ capped: true }]);
  });

  it("leaves no denial writes, then schedules a jittered recheck without a timer or charge", async () => {
    const owner = await start();
    await pool.query(SQL_STATEMENTS.save_checkpoint_v3, [...owner, "earlier", "42", null]);
    await hold(owner);
    const snapshot = `SELECT runtime.xmin, bucket.xmin AS bucket_version,
      (SELECT count(*) FROM workhorse.task_event) AS events,
      (SELECT count(*) FROM workhorse.task_permit_suspension) AS evidence
      FROM workhorse.task_runtime runtime CROSS JOIN workhorse.budget_bucket bucket`;
    const before = (await pool.query(snapshot)).rows;
    await decide(owner, "denied", false);
    expect((await pool.query(snapshot)).rows).toEqual(before);
    await decide(owner, "scheduled");
    await decide(owner, "stale");
    const runtime = await pool.query(`SELECT runtime.state, runtime.worker_id, runtime.fence_token,
      runtime.permit_wait_fence, runtime.wait_name, runtime.attempt_timeout_at, permit.denial_count,
      runtime.run_at = permit.wake_at AND permit.wake_at - bucket.refilled_at
        BETWEEN interval '1500 milliseconds' AND interval '3000 milliseconds' AS in_window,
      bucket.tokens = 0 AS empty, bucket.xmin AS bucket_version
      FROM workhorse.task_runtime runtime JOIN workhorse.task_permit_suspension permit USING(task_id)
      CROSS JOIN workhorse.budget_bucket bucket`);
    expect(runtime.rows).toEqual([
      {
        state: "scheduled",
        worker_id: null,
        fence_token: "0",
        permit_wait_fence: owner[2],
        wait_name: `permit:${owner[2]}`,
        attempt_timeout_at: null,
        denial_count: 1,
        in_window: true,
        empty: true,
        bucket_version: before[0].bucket_version,
      },
    ]);
    expect((await pool.query("SELECT * FROM workhorse.task_wait")).rows).toEqual([]);
    await expect(queue.health()).resolves.toMatchObject({
      sleepingTasks: 0,
      overdueWaits: 0,
      nextWakeAt: null,
    });
    expect(
      (
        await pool.query(
          "SELECT status FROM workhorse.run_task_now_v1($1,'operator','test','request')",
          [owner[0]],
        )
      ).rows,
    ).toEqual([{ status: "waiting" }]);
    await promote();
    const next = await claim("next");
    expect(next[2]).not.toBe(owner[2]);
    const evidence = "SELECT xmin, * FROM workhorse.task_permit_suspension";
    const previous = (await pool.query(evidence)).rows;
    await decide(next, "denied", false);
    expect(
      (await pool.query(statement, [...next, "earlier", null, "provider", 1, true])).rows,
    ).toMatchObject([
      { status: "existing", checkpoint_value: 42, worker_id: owner[1], fence_token: owner[2] },
    ]);
    expect((await pool.query(evidence)).rows).toEqual(previous);
    await decide(next, "scheduled");
    expect(
      (await pool.query("SELECT denial_count FROM workhorse.task_permit_suspension")).rows,
    ).toEqual([{ denial_count: 2 }]);
    expect((await pool.query("SELECT * FROM workhorse.attempt_history")).rows).toEqual([]);
    const events = await pool.query(`SELECT event_type, attempt, details - 'wake_at' AS details
      FROM workhorse.task_event WHERE event_type LIKE 'checkpoint_permit_%' OR event_type LIKE 'wait_%'
      ORDER BY occurred_at, event_id`);
    const details = {
      name: "send",
      budget: "provider",
      cost: 3,
      denial_count: 1,
      fence_token: owner[2],
    };
    expect(events.rows).toEqual([
      { event_type: "checkpoint_permit_scheduled", attempt: 1, details },
      {
        event_type: "checkpoint_permit_elapsed",
        attempt: 1,
        details: { ...details, reason: "due" },
      },
      {
        event_type: "checkpoint_permit_scheduled",
        attempt: 1,
        details: { ...details, denial_count: 2, fence_token: next[2] },
      },
    ]);
  });

  it.each(["checkpoint", "budget", "cost", "attempt"])(
    "resets the denial count on a different %s",
    async (change) => {
      const owner = await start();
      await queue.syncBudgets("accounts", [provider, { ...provider, name: "other" }]);
      await hold(owner);
      await pool.query(SQL_STATEMENTS.cooldown_v1, [...owner, "other", 60_000]);
      await decide(owner, "scheduled");
      await promote();
      let next = await claim("next");
      await decide(next, "denied", false);
      expect(
        (await pool.query("SELECT denial_count, worker_id FROM workhorse.task_permit_suspension"))
          .rows,
      ).toEqual([{ denial_count: 1, worker_id: "owner" }]);
      if (change === "attempt") next = await retry(next);
      const name = change === "checkpoint" ? "publish" : "send";
      const budget = change === "budget" ? "other" : "provider";
      const cost = change === "cost" ? 2 : 3;
      expect(
        (await pool.query(statement, [...next, name, digest, budget, cost, true])).rows,
      ).toEqual([{ status: "scheduled", ...empty }]);
      expect(
        (
          await pool.query(`SELECT checkpoint_name, budget_name, cost, attempt, denial_count, fence_token
      FROM workhorse.task_permit_suspension`)
        ).rows,
      ).toEqual([
        {
          checkpoint_name: name,
          budget_name: budget,
          cost,
          attempt: change === "attempt" ? 2 : 1,
          denial_count: 1,
          fence_token: next[2],
        },
      ]);
    },
  );

  it.each(["human", "signal"] as const)("avoids a completed %s name", async (kind) => {
    const first = await start();
    const marker = `permit:${BigInt(first[2]) + 1n}`;
    await externalWait(first, kind, marker);
    const owner = await claim("next");
    expect(`permit:${owner[2]}`).toBe(marker);
    await hold(owner);
    await decide(owner, "scheduled");
    expect((await pool.query("SELECT wait_name FROM workhorse.task_runtime")).rows).toEqual([
      { wait_name: expect.stringMatching(new RegExp(`^${marker}:[a-f0-9-]{36}$`)) },
    ]);
    expect(
      (await pool.query("SELECT * FROM workhorse.dashboard_checkpoint_permit_v1")).rowCount,
    ).toBe(1);
  });

  it("aborts a second marker collision without replacing earlier evidence", async () => {
    const first = await start();
    await hold(first);
    await decide(first, "scheduled");
    await promote();
    const owner = await claim("next");
    const marker = `permit:${owner[2]}`;
    const suffix = "00000000-0000-4000-8000-000000000000";
    await withDecisionInputs(async (client) => {
      await client.query(`CREATE FUNCTION permit_test.gen_random_uuid() RETURNS uuid
        LANGUAGE sql AS $$ SELECT '${suffix}'::uuid $$`);
      await client.query(
        `INSERT INTO workhorse.task_wait(task_id, wait_name, mode, duration_ms,
        wake_at, attempt, fence_token, worker_id, claimed_at)
        SELECT $1, name, 'relative', 1, clock_timestamp(), 1, $2, 'timer', clock_timestamp()
          FROM unnest($3::text[]) name`,
        [owner[0], first[2], [marker, `${marker}:${suffix}`]],
      );
      await client.query("SAVEPOINT before_permit");
      await expect(
        client.query(statement, [...owner, "send", digest, "provider", 3, true]),
      ).rejects.toMatchObject({ code: "P0001", message: "Checkpoint permit marker conflict" });
      await client.query("ROLLBACK TO SAVEPOINT before_permit");
      expect(
        (
          await client.query(`SELECT runtime.state, permit.denial_count, permit.fence_token,
        (SELECT count(*)::int FROM workhorse.task_event WHERE event_type = 'checkpoint_permit_scheduled') AS scheduled
        FROM workhorse.task_runtime runtime JOIN workhorse.task_permit_suspension permit USING(task_id)`)
        ).rows,
      ).toEqual([{ state: "active", denial_count: 1, fence_token: first[2], scheduled: 1 }]);
    });
  });

  it("avoids an old timer name and permits its own marker as a later timer", async () => {
    const owner = await start();
    await hold(owner);
    const marker = `permit:${owner[2]}`;
    await pool.query(
      `INSERT INTO workhorse.task_wait(task_id, wait_name, mode, duration_ms, wake_at,
        attempt, fence_token, worker_id, claimed_at)
       VALUES ($1, $2, 'relative', 1, clock_timestamp(), 1, $3, 'timer', clock_timestamp())`,
      [owner[0], marker, owner[2]],
    );
    await decide(owner, "scheduled");
    const result = await pool.query<{ wait_name: string }>(
      "SELECT wait_name FROM workhorse.task_runtime",
    );
    const fallback = result.rows[0]!.wait_name;
    expect(fallback).toMatch(new RegExp(`^${marker}:[a-f0-9-]{36}$`));
    await promote();
    const replay = await claim("timer");
    await pool.query(SQL_STATEMENTS.schedule_wait_v1, [...replay, fallback, 60_000, null]);
    expect(
      (await pool.query("SELECT * FROM workhorse.dashboard_checkpoint_permit_v1")).rows,
    ).toEqual([]);
    await expect(queue.health()).resolves.toMatchObject({ sleepingTasks: 1 });
    await pool.query(
      "UPDATE workhorse.task_permit_suspension SET created_at = clock_timestamp() + interval '1 hour'",
    );
    await pool.query("SELECT * FROM workhorse.cancel_v1($1)", [owner[0]]);
    expect(
      (await pool.query("SELECT worker_id, fence_token FROM workhorse.attempt_history")).rows,
    ).toEqual([{ worker_id: replay[1], fence_token: replay[2] }]);
  });

  it("caps an extreme refill estimate at one hour", async () => {
    const owner = await start();
    await queue.syncBudgets("accounts", [
      { name: "provider", rate: { limit: 1, intervalMs: 86_400_000, burst: 1_000_000 } },
    ]);
    await hold(owner);
    await decide(owner, "scheduled", true, 1_000_000);
    expect(
      (
        await pool.query(
          "SELECT wake_at = created_at + interval '1 hour' AS capped FROM workhorse.task_permit_suspension",
        )
      ).rows,
    ).toEqual([{ capped: true }]);
  });

  it("keeps a permit suspension out of debounce and external wait actions", async () => {
    await queue.syncBudgets("accounts", [provider]);
    const debounce = { key: "delivery", windowMs: 60_000, schedule: "reset" } as const;
    const id = await queue.enqueue("send", null, { debounce });
    await promote();
    const owner = await claim("owner");
    await hold(owner);
    await decide(owner, "scheduled");
    const marker = `permit:${owner[2]}`;
    for (const action of [SQL_STATEMENTS.send_signal_v2, SQL_STATEMENTS.complete_human_wait_v1]) {
      expect(
        (await pool.query(action, [id, marker, "true", "request", "actor"])).rows,
      ).toMatchObject([{ status: "not_waiting" }]);
    }
    expect(await queue.enqueueWithResult("send", 1, { debounce })).toMatchObject({
      taskId: id,
      outcome: "non_replaceable",
      reason: "not_pending",
    });
    expect(
      (
        await pool.query(`SELECT runtime.state, runtime.run_at = permit.wake_at AS unchanged
      FROM workhorse.task_runtime runtime JOIN workhorse.task_permit_suspension permit USING(task_id)`)
      ).rows,
    ).toEqual([{ state: "scheduled", unchanged: true }]);
  });

  it("releases queue, key and budget slots, then pays each admission charge on replay", async () => {
    await queue.syncBudgets("accounts", [provider, { name: "own", maxActive: 1, rate: slow }]);
    await queue.syncRateLimitPolicies("accounts", [{ queue: "default", rate: slow, perKey: slow }]);
    await queue.syncConcurrencyPolicies("accounts", [
      { queue: "default", maxActive: 1, maxActivePerKey: 1 },
    ]);
    const id = await queue.enqueue("send", null, {
      concurrencyKey: "key",
      budget: "own",
      budgetCost: 2,
      priority: 7,
      executionTimeoutMs: 60_000,
      deadline: new Date(Date.now() + 600_000),
    });
    const owner = await claim("owner");
    await pool.query(`UPDATE workhorse.task_runtime SET acquired_at = acquired_at - interval '2 seconds',
      attempt_started_at = attempt_started_at - interval '2 seconds'`);
    await hold(owner);
    await decide(owner, "scheduled");
    expect(await queue.budgetStatuses(["own"])).toMatchObject([{ active: 0 }]);
    expect(
      (
        await pool.query(`SELECT runtime.execution_used_ms >= 2000 AND runtime.execution_used_ms =
          floor(extract(epoch FROM permit.created_at - permit.claimed_at) * 1000) AS timed,
        runtime.attempt_started_at = permit.claimed_at AS original_start,
        runtime.deadline_at = task.deadline_at AS same_deadline, runtime.priority,
        runtime.concurrency_key, runtime.budget_name, runtime.budget_cost
      FROM workhorse.task_runtime runtime JOIN workhorse.task_permit_suspension permit USING(task_id)
      JOIN workhorse.task task ON task.id = runtime.task_id`)
      ).rows,
    ).toEqual([
      {
        timed: true,
        original_start: true,
        same_deadline: true,
        priority: 7,
        concurrency_key: "key",
        budget_name: "own",
        budget_cost: 2,
      },
    ]);
    const otherId = await queue.enqueue("other", null, { concurrencyKey: "key", budget: "own" });
    const other = (await queue.claim("other"))!;
    expect(other.id).toBe(otherId);
    await promote();
    expect(await queue.claim("blocked")).toBeNull();
    await admin.pauseQueue("default", adminAudit());
    expect(await queue.complete(other, "other", null)).toBe(true);
    expect(await queue.claim("paused")).toBeNull();
    await admin.resumeQueue("default", adminAudit());
    const replay = await claim("replay");
    expect(replay[0]).toBe(id);
    expect(replay[2]).not.toBe(owner[2]);
    await decide(replay, "denied", false);
    expect(
      (
        await pool.query(`SELECT runtime.attempt_started_at = permit.claimed_at AS original_start,
        extract(epoch FROM runtime.attempt_timeout_at - runtime.acquired_at) * 1000
          = 60000 - runtime.execution_used_ms AS resumed,
        runtime.permit_wait_fence, runtime.wait_name,
        (SELECT floor(sum(tokens))::int FROM workhorse.admission_shard) AS queue_left,
        (SELECT floor(tokens)::int FROM workhorse.rate_limit_bucket WHERE bucket_scope = 'key') AS key_left,
        (SELECT floor(tokens)::int FROM workhorse.budget_bucket WHERE budget_name = 'own') AS budget_left,
        (SELECT tokens = 0 AND refilled_at > clock_timestamp() FROM workhorse.budget_bucket WHERE budget_name = 'provider') AS held
      FROM workhorse.task_runtime runtime JOIN workhorse.task_permit_suspension permit USING(task_id)`)
      ).rows,
    ).toEqual([
      {
        original_start: true,
        resumed: true,
        permit_wait_fence: null,
        wait_name: null,
        queue_left: 2,
        key_left: 2,
        budget_left: 0,
        held: true,
      },
    ]);
  });

  it("purges the evidence with a scheduled task", async () => {
    const owner = await start();
    await hold(owner);
    await decide(owner, "scheduled");
    expect(await admin.purgeQueue("default", adminAudit())).toBe(1);
    expect((await pool.query("SELECT * FROM workhorse.task_permit_suspension")).rows).toEqual([]);
  });

  it("keeps the evidence on the failed source and does not copy it to a redrive", async () => {
    const owner = await start();
    await hold(owner);
    await decide(owner, "scheduled");
    await promote();
    const next = await claim("replay");
    expect(
      (await pool.query(SQL_STATEMENTS.fail_v2, [...next, '{"name":"terminal"}', -1])).rows,
    ).toEqual([{ state: "failed" }]);
    const redrive = await admin.redrive(owner[0], adminAudit());
    expect(redrive.targetTaskId).toBeTruthy();
    expect((await pool.query("SELECT task_id FROM workhorse.task_permit_suspension")).rows).toEqual(
      [{ task_id: owner[0] }],
    );
    expect(await admin.purgeQueue("default", adminAudit())).toBe(1);
    expect((await pool.query("SELECT task_id FROM workhorse.task_permit_suspension")).rows).toEqual(
      [{ task_id: owner[0] }],
    );
  });

  it("keeps evidence after history removal until retention prunes the task", async () => {
    const owner = await start();
    await hold(owner);
    await decide(owner, "scheduled");
    await pool.query("SELECT * FROM workhorse.cancel_v1($1)", [owner[0]]);
    await pool.query("DELETE FROM workhorse.task_event");
    await pool.query("DELETE FROM workhorse.attempt_history");
    expect((await pool.query("SELECT task_id FROM workhorse.task_permit_suspension")).rows).toEqual(
      [{ task_id: owner[0] }],
    );
    expect(
      (
        await pool.query(`SELECT workhorse.prune_terminal_tasks_v1(
      clock_timestamp(), clock_timestamp(), clock_timestamp(), 10) AS pruned`)
      ).rows,
    ).toEqual([{ pruned: 1 }]);
    expect((await pool.query("SELECT * FROM workhorse.task_permit_suspension")).rows).toEqual([]);
  });

  it.each(["cancel", "deadline"])(
    "prefers a later signal over a permit when the clock moves back on %s",
    async (action) => {
      const owner = await start();
      await hold(owner);
      await decide(owner, "scheduled");
      await promote();
      const next = await claim("signal");
      await externalWait(next, "signal", `permit:${owner[2]}`);
      await pool.query(
        "UPDATE workhorse.task_permit_suspension SET created_at = clock_timestamp() + interval '1 day'",
      );
      if (action === "cancel") {
        await pool.query("SELECT * FROM workhorse.cancel_v1($1)", [owner[0]]);
      } else {
        await pool.query("UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp()");
        await pool.query("SELECT workhorse.terminalize_deadline_v1($1)", [owner[0]]);
      }
      expect(
        (
          await pool.query(`SELECT history.worker_id, history.fence_token,
        history.claimed_at = signal.claimed_at AND history.started_at = permit.claimed_at AS attributed
      FROM workhorse.attempt_history history JOIN workhorse.task_signal_wait signal USING(task_id)
      JOIN workhorse.task_permit_suspension permit USING(task_id)`)
        ).rows,
      ).toEqual([{ worker_id: next[1], fence_token: next[2], attributed: true }]);
    },
  );

  it("attributes the suspension without showing active ownership or a timer", async () => {
    const first = await start();
    await pool.query(SQL_STATEMENTS.fail_v2, [...first, '{"name":"retry"}', 0]);
    const owner = await claim("suspending", 2);
    await hold(owner);
    await decide(owner, "scheduled");
    await expect(admin.getWait(owner[0], `permit:${owner[2]}`)).resolves.toBeNull();
    await expect(admin.listWaits(owner[0])).resolves.toEqual([]);
    expect(rowsOf(await statsExport(pool), "backlog")).toMatchObject([
      { scheduled: 0, waiting: 1 },
    ]);
    const detail = `SELECT workhorse.dashboard_task_detail_v1(jsonb_build_object('id',$1::text)) #> '{current,runtime}' AS runtime`;
    expect((await pool.query(detail, [owner[0]])).rows).toMatchObject([
      {
        runtime: {
          workerId: null,
          checkpointPermit: {
            name: "send",
            budget: "provider",
            cost: 3,
            denialCount: 1,
            wakeAt: expect.any(String),
          },
        },
      },
    ]);
    for (const name of ["dashboard_tasks_v1", "dashboard_tasks_cursor_v1"]) {
      const page = await pool.query(
        `SELECT workhorse.${name}('{"worker":"suspending","filter":"scheduled"}') -> 'tasks' AS tasks`,
      );
      expect(page.rows).toMatchObject([
        {
          tasks: [
            {
              state: "scheduled",
              workerId: null,
              lastWorkerId: owner[1],
              waitName: `permit:${owner[2]}`,
              runAt: expect.any(String),
              wait: null,
              signalWait: null,
              humanWait: null,
            },
          ],
        },
      ]);
      expect(page.rows[0].tasks[0]).not.toHaveProperty("checkpointPermit");
      expect(
        (
          await pool.query(`SELECT workhorse.${name}('{"worker":"owner"}') -> 'tasks' AS older,
        workhorse.${name}('{"filter":"waiting"}') -> 'tasks' AS waiting`)
        ).rows,
      ).toEqual([{ older: [], waiting: [] }]);
    }
    expect(
      (
        await pool.query(
          `SELECT workhorse.dashboard_activity_v1('{"groupBy":"worker"}') -> 'groups' AS groups`,
        )
      ).rows,
    ).toEqual([{ groups: [owner[1]] }]);
    expect(
      (
        await pool.query(
          `SELECT workhorse.dashboard_activity_v1('{"groupBy":"worker","worker":"owner"}') -> 'groups' AS groups`,
        )
      ).rows,
    ).toEqual([{ groups: [] }]);
    const { rows } = await pool.query(
      `SELECT event->'details' AS details
      FROM (VALUES (workhorse.dashboard_task_detail_v1(jsonb_build_object('id', $1::text, 'redactErrorStacks', true))),
                   (workhorse.dashboard_events_v1(jsonb_build_object('taskId', $1::text, 'redactErrorStacks', true)))) report(body)
      CROSS JOIN LATERAL jsonb_array_elements(body->'events') event
      WHERE event->>'type' = 'checkpoint_permit_scheduled'`,
      [owner[0]],
    );
    const details = {
      name: "send",
      budget: "provider",
      cost: 3,
      denial_count: 1,
      fence_token: owner[2],
      wake_at: expect.any(String),
    };
    expect(rows).toEqual([{ details }, { details }]);
    await pool.query("DELETE FROM workhorse.task_event");
    expect((await pool.query(detail, [owner[0]])).rows[0].runtime).toHaveProperty(
      "checkpointPermit",
    );
    await promote();
    expect((await pool.query(detail, [owner[0]])).rows[0].runtime).not.toHaveProperty(
      "checkpointPermit",
    );
  });

  it.each(["cancel", "deadline", "cancel after promotion", "deadline after promotion"])(
    "closes the attempt once on %s",
    async (action) => {
      const timer = await start();
      await pool.query(SQL_STATEMENTS.schedule_wait_v1, [...timer, "earlier", 60_000, null]);
      await promote();
      const owner = await claim("last");
      await hold(owner);
      await decide(owner, "scheduled");
      await pool.query(
        "UPDATE workhorse.task_wait SET created_at = clock_timestamp() + interval '1 day'",
      );
      if (action.endsWith("promotion")) await promote();
      if (action.startsWith("cancel")) {
        await pool.query("SELECT * FROM workhorse.cancel_v1($1)", [owner[0]]);
      } else {
        await expireDeadline();
      }
      await pool.query("SELECT * FROM workhorse.cancel_v1($1)", [owner[0]]);
      expect(
        (
          await pool.query(`SELECT history.attempt, history.worker_id, history.fence_token,
      history.claimed_at = permit.claimed_at AND history.started_at = timer.claimed_at AS attributed
      FROM workhorse.attempt_history history JOIN workhorse.task_wait timer USING(task_id)
      JOIN workhorse.task_permit_suspension permit USING(task_id)`)
        ).rows,
      ).toEqual([{ attempt: 1, worker_id: owner[1], fence_token: owner[2], attributed: true }]);
    },
  );
});
