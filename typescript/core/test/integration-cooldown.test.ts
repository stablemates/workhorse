import { describe, expect, it } from "vitest";
import { CooldownLeaseLostError, Worker } from "../src/index.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import { waitForStatementOnAdvisoryLock } from "./support/budget-race.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);
const provider = { name: "provider", rate: { limit: 3, intervalMs: 60_001, burst: 5 } };
const statement = SQL_STATEMENTS.cooldown_v1;

async function activeClaim() {
  await queue.syncBudgets("accounts", [provider]);
  await queue.enqueue("send", null);
  const task = await queue.claim("owner", { leaseMs: 30_000 });
  return [task!.id, "owner", task!.fenceToken.toString(), provider.name, 60_000] as const;
}

describe("shared budget cooldown", () => {
  it("stops new starts on two queues without stopping active work or another budget", async () => {
    await queue.syncBudgets("accounts", [provider, { ...provider, name: "other" }]);
    const budget = provider.name;
    await queue.enqueue("send", null, { queue: "invoices", budget });
    const active = await queue.claim("active", { queue: "invoices" });
    await queue.enqueue("send", null, { queue: "invoices", budget });
    await queue.enqueue("send", null, { queue: "refunds", budget });
    await queue.enqueue("send", null, { queue: "caller", budget: "other" });
    const deadlines: (Date | null)[] = [];
    const caller = new Worker(queue, { queue: "caller", workerName: "caller" }).handle(
      "send",
      async (_value, context) => {
        deadlines.push(await context.cooldown(budget, 60_000));
        deadlines.push(await context.cooldown(budget, 1));
        deadlines.push(await context.cooldown(budget, 86_400_000));
        return null;
      },
    );
    expect(await caller.runOnce()).toBe(true);
    expect(deadlines).toEqual([expect.any(Date), deadlines[0], expect.any(Date)]);
    const until = deadlines[2]!;
    expect(until.getTime()).toBeGreaterThan(deadlines[0]!.getTime());
    const status = {
      name: budget,
      availableTokens: 0,
      active: 1,
      blockedReady: 2,
      saturated: true,
      cooldownUntil: until,
      nextEligibleAt: new Date(until.getTime() + 20_001),
    };
    expect(await queue.budgetStatuses([budget])).toMatchObject([status]);
    expect((await queue.health()).budgetPolicies.budgets).toContainEqual(
      expect.objectContaining(status),
    );
    const peer = new Worker(queue, { queue: "invoices", workerName: "peer" }).handle(
      "send",
      () => null,
    );
    expect(await peer.runOnce()).toBe(false);
    expect(await queue.claimMany("batch", 4, { queue: "refunds" })).toEqual([]);
    expect(
      (await pool.query("SELECT * FROM workhorse.claim_one_v1('invoices', 'old', 30000, true)"))
        .rows,
    ).toEqual([]);
    expect(await queue.complete(active!, "active", null)).toBe(true);
    const other = await queue.enqueue("send", null, { queue: "refunds", budget: "other" });
    expect(await queue.claimMany("batch", 4, { queue: "refunds" })).toMatchObject([{ id: other }]);
    await pool.query(
      "UPDATE workhorse.budget_bucket SET refilled_at = clock_timestamp() - interval '1 second' WHERE budget_name = 'provider'",
    );
    expect(await queue.budgetStatuses([budget])).toMatchObject([
      { cooldownUntil: null, saturated: true },
    ]);
    expect(await queue.claim("peer", { queue: "invoices" })).toBeNull();
    await pool.query(
      "UPDATE workhorse.budget_bucket SET refilled_at = clock_timestamp() - interval '21 seconds' WHERE budget_name = 'provider'",
    );
    expect(await peer.runOnce()).toBe(true);
    expect(await queue.claim("peer", { queue: "refunds" })).toBeNull();
  });

  it("starts refill after a short cooldown expires on the database clock", async () => {
    const args = await activeClaim();
    await pool.query(statement, [...args.slice(0, 4), 20]);
    await waitForDatabaseCondition(async () => {
      const [status] = await queue.budgetStatuses();
      return status!.cooldownUntil === null && status!.availableTokens! > 0;
    });
    expect(await queue.budgetStatuses()).toMatchObject([{ saturated: true }]);
  });

  it("checks the name and delay and returns null without a configured rate", async () => {
    await queue.syncBudgets("accounts", [provider, { name: "slots", maxActive: 2 }]);
    const id = await queue.enqueue("send", null);
    const worker = new Worker(queue, { workerName: "owner" }).handle(
      "send",
      async (_value, context) => {
        for (const delay of [0, -1, 0.5, NaN, Infinity, 86_400_001]) {
          await expect(context.cooldown("provider", delay)).rejects.toBeInstanceOf(RangeError);
        }
        for (const name of ["", "é".repeat(129), "bad\0name", "\ud800"]) {
          await expect(context.cooldown(name, 1)).rejects.toBeInstanceOf(TypeError);
        }
        expect(await context.cooldown("é".repeat(128), 1)).toBeNull();
        expect(await context.cooldown("slots", 1)).toBeNull();
        return null;
      },
    );
    expect(await worker.runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({ state: "succeeded" });
    expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
  });

  it("lets a batch member report a cooldown and rejects a stale member", async () => {
    await queue.syncBudgets("accounts", [provider]);
    await queue.enqueue("send", null);
    let refusal: unknown;
    const worker = new Worker(queue, { workerName: "owner" }).handleBatch(
      "send",
      { maxSize: 1, lingerMs: 0 },
      async (items) => {
        const { context } = items[0]!;
        await context.cooldown("provider", 60_000);
        await pool.query(
          "UPDATE workhorse.task_runtime SET fence_token = fence_token + 1 WHERE task_id = $1",
          [context.task.id],
        );
        refusal = await context.cooldown("provider", 86_400_000).catch((error: unknown) => error);
        return [{ status: "succeeded", result: null }];
      },
    );
    await worker.runOnce();
    expect(refusal).toBeInstanceOf(CooldownLeaseLostError);
    expect(
      (
        await pool.query(
          "SELECT refilled_at BETWEEN clock_timestamp() AND clock_timestamp() + interval '1 minute' AS held FROM workhorse.budget_bucket",
        )
      ).rows,
    ).toEqual([{ held: true }]);
  });

  it.each(["expires_at", "deadline_at", "attempt_timeout_at", "cancel_requested_at"])(
    "refuses the claim after %s",
    async (field) => {
      const args = await activeClaim();
      await pool.query(
        `UPDATE workhorse.task_runtime SET ${field} = clock_timestamp() WHERE task_id = $1`,
        [args[0]],
      );
      expect((await pool.query(statement, [...args])).rows).toEqual([
        { status: "stale", cooldown_until: null },
      ]);
      expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
    },
  );

  it("checks the lease after the budget lock", async () => {
    const args = await activeClaim();
    const holder = await pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('workhorse:budget:provider', 0))",
      );
      pending = pool.query(statement, [...args]);
      await waitForStatementOnAdvisoryLock(pool, "cooldown_v1", () => false);
      await holder.query(
        "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() WHERE task_id = $1",
        [args[0]],
      );
      await holder.query("COMMIT");
      await expect(pending).resolves.toMatchObject({
        rows: [{ status: "stale", cooldown_until: null }],
      });
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await pending;
    }
    expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
  });

  it("keeps the later deadline when two handlers report different delays", async () => {
    const args = await activeClaim();
    await queue.enqueue("send", null);
    const peer = await queue.claim("peer");
    const [long, short] = await Promise.all([
      pool.query<{ cooldown_until: Date }>(statement, [...args]),
      pool.query<{ cooldown_until: Date }>(statement, [
        peer!.id,
        "peer",
        peer!.fenceToken.toString(),
        "provider",
        100,
      ]),
    ]);
    const until = long.rows[0]!.cooldown_until;
    expect(short.rows[0]!.cooldown_until.getTime()).toBeLessThanOrEqual(until.getTime());
    expect(await queue.budgetStatuses()).toMatchObject([{ cooldownUntil: until }]);
  });

  it("reads the definition after a concurrent prune commits", async () => {
    const args = await activeClaim();
    const owner = await pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await owner.query("BEGIN");
      await owner.query(SQL_STATEMENTS.sync_budgets_v1, ["accounts", "[]", true]);
      pending = pool.query(statement, [...args]);
      await waitForStatementOnAdvisoryLock(pool, "cooldown_v1", () => false);
      await owner.query("COMMIT");
      await expect(pending).resolves.toMatchObject({
        rows: [{ status: "not_configured", cooldown_until: null }],
      });
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
      await pending;
    }
    expect(await queue.budgetStatuses()).toEqual([]);
  });

  it("keeps a future baseline through clock rollback and rate changes, but not recreation", async () => {
    const args = await activeClaim();
    const {
      rows: [future],
    } = await pool.query<{ refilled_at: Date }>(
      "INSERT INTO workhorse.budget_bucket VALUES ('provider', 4, clock_timestamp() + interval '2 days') RETURNING refilled_at",
    );
    expect((await pool.query(statement, [...args])).rows).toEqual([
      { status: "applied", cooldown_until: future!.refilled_at },
    ]);
    await queue.syncBudgets("accounts", [
      { name: "provider", rate: { limit: 1, intervalMs: 1_000, burst: 10 } },
    ]);
    expect(await queue.budgetStatuses()).toMatchObject([
      { availableTokens: 0, cooldownUntil: future!.refilled_at },
    ]);
    await queue.syncBudgets("accounts", [{ name: "provider", maxActive: 1 }]);
    expect((await pool.query(statement, [...args])).rows).toEqual([
      { status: "not_configured", cooldown_until: null },
    ]);
    await queue.syncBudgets("accounts", [provider]);
    expect(await queue.budgetStatuses()).toMatchObject([
      { availableTokens: 5, cooldownUntil: null },
    ]);
    await pool.query(statement, [...args]);
    await queue.syncBudgets("accounts", []);
    await queue.syncBudgets("accounts", [provider]);
    expect(await queue.budgetStatuses()).toMatchObject([
      { availableTokens: 5, cooldownUntil: null },
    ]);
  });

  it("rejects invalid SQL inputs and rolls the change back with its transaction", async () => {
    const args = await activeClaim();
    for (const delay of [0, 86_400_001, null]) {
      await expect(pool.query(statement, [...args.slice(0, 4), delay])).rejects.toThrow(
        "cooldown delay",
      );
    }
    for (const name of [null, "", "é".repeat(129)]) {
      await expect(pool.query(statement, [...args.slice(0, 3), name, 1])).rejects.toThrow(
        "budget name",
      );
    }
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN");
      expect((await owner.query(statement, [...args])).rows).toMatchObject([{ status: "applied" }]);
      await owner.query("ROLLBACK");
      await owner.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await expect(owner.query(statement, [...args])).rejects.toMatchObject({ code: "0A000" });
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
    }
    expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
  });
});
