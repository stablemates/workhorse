import { describe, expect, it } from "vitest";
import type { DashboardTaskDetail } from "../../dashboard-server/src/wire.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue } = createIntegrationTestContext(import.meta.url);
const budget = "provider";
const rate = { limit: 3, intervalMs: 3_600_000, burst: 4 };

async function detail(id: string) {
  const result = await pool.query<{ detail: DashboardTaskDetail }>(
    "SELECT workhorse.dashboard_task_detail_v1($1::jsonb) AS detail",
    [{ id, redactErrorStacks: true }],
  );
  return result.rows[0]!.detail;
}

function claimDetails(task: DashboardTaskDetail) {
  return task.events.find((event) => event.type === "claimed")!.details;
}

describe("claim budget evidence in task detail", () => {
  it("keeps the ready time of the cheaper legacy task separate from the pinned task", async () => {
    await queue.syncBudgets("accounts", [{ name: budget, rate }]);
    const pinned = await queue.enqueue("send", null, {
      budget,
      budgetCost: 3,
      priority: 10,
      handlerVersion: "blue",
    });
    const cheaper = await queue.enqueue("send", null, { budget });
    await pool.query(
      `UPDATE workhorse.task_runtime SET ready_at = date_trunc('milliseconds', ready_at) -
         CASE WHEN task_id = $1 THEN interval '2 hours' ELSE interval '1 hour' END`,
      [pinned],
    );
    const ready = await pool.query<{ task_id: string; ready_at: Date }>(
      "SELECT task_id, ready_at FROM workhorse.task_runtime",
    );
    expect(await queue.claim("legacy")).toMatchObject({ id: cheaper });
    expect((await detail(pinned)).events.some((event) => event.type === "claimed")).toBe(false);
    expect(await queue.claim("blue", { handlerVersions: { send: "blue" } })).toMatchObject({
      id: pinned,
    });
    for (const { task_id: id, ready_at: readyAt } of ready.rows) {
      const lease = await pool.query<{ acquired_at: Date }>(
        "SELECT acquired_at FROM workhorse.task_runtime WHERE task_id = $1",
        [id],
      );
      expect(claimDetails(await detail(id))).toMatchObject({
        claim_budget: {
          cost: id === pinned ? 3 : 1,
          ready_wait_ms: lease.rows[0]!.acquired_at.getTime() - readyAt.getTime(),
          rate_wait_ms: null,
        },
      });
    }
  });

  it("records only admitted costs when a worker skips a different handler version", async () => {
    await queue.syncBudgets("accounts", [{ name: budget, rate }]);
    const skipped = await queue.enqueue("send", null, {
      budget,
      budgetCost: 4,
      handlerVersion: "green",
      priority: 10,
    });
    const pinned = await queue.enqueue("send", null, {
      budget,
      budgetCost: 3,
      handlerVersion: "blue",
    });
    const cheaper = await queue.enqueue("send", null, { budget });
    const before = await detail(skipped);
    const claimed = await queue.claimMany("sender", 3, {
      taskTypes: ["send"],
      handlerVersions: { send: "blue" },
    });
    expect(claimed.map((task) => task.id)).toEqual([pinned, cheaper]);
    for (const [id, cost] of [
      [pinned, 3],
      [cheaper, 1],
    ] as const) {
      expect(claimDetails(await detail(id))).toMatchObject({
        worker_id: "sender",
        claim_budget: { name: budget, cost, ready_wait_ms: expect.any(Number), rate_wait_ms: null },
      });
    }
    const waiting = await detail(skipped);
    expect(waiting.events).toEqual(before.events);
    expect(waiting.claimBudget).toMatchObject({
      cost: 4,
      current: { availableTokens: 0, tokensReadyAt: expect.any(String) },
    });
  });

  it.each([
    { readyMinutes: -10, policyChanged: false, rateWait: 3_600_000 },
    { readyMinutes: 30, policyChanged: false, rateWait: 1_800_000 },
    { readyMinutes: 70, policyChanged: false, rateWait: null },
    { readyMinutes: 30, policyChanged: true, rateWait: null },
  ])(
    "keeps only the confirmed refill overlap for $readyMinutes minutes from debit, policy changed: $policyChanged",
    async ({ readyMinutes, policyChanged, rateWait }) => {
      await queue.syncBudgets("accounts", [{ name: budget, rate }]);
      await queue.enqueue("send", null, { budget, budgetCost: 4 });
      const first = await queue.claim("sender");
      expect(claimDetails(await detail(first!.id))).toMatchObject({
        claim_budget: { rate_wait_ms: null },
      });
      const id = await queue.enqueue("send", null, { budget, budgetCost: 3 });
      const before = await detail(id);
      expect(await queue.claim("sender")).toBeNull();
      expect((await detail(id)).events).toEqual(before.events);

      await pool.query(`UPDATE workhorse.budget_bucket
                           SET refilled_at = date_trunc('hour', clock_timestamp()) - interval '2 hours'`);
      if (!policyChanged) {
        await pool.query(`UPDATE workhorse.budget SET updated_at = refilled_at - interval '1 second'
                            FROM workhorse.budget_bucket`);
      }
      const ready = await pool.query<{ ready_at: Date }>(
        `UPDATE workhorse.task_runtime SET ready_at = refilled_at + make_interval(mins => $2)
           FROM workhorse.budget_bucket WHERE task_id = $1 RETURNING ready_at`,
        [id, readyMinutes],
      );
      const task = await queue.claim("sender");
      expect(task?.id).toBe(id);
      const lease = await pool.query<{ acquired_at: Date }>(
        "SELECT acquired_at FROM workhorse.task_runtime WHERE task_id = $1",
        [id],
      );
      const readyWait = lease.rows[0]!.acquired_at.getTime() - ready.rows[0]!.ready_at.getTime();
      expect(await queue.complete(task!, "sender", null)).toBe(true);
      await queue.syncBudgets("accounts", [{ name: budget, rate: { ...rate, limit: 1 } }]);

      const completed = await detail(id);
      expect(completed.claimBudget).toEqual({ name: budget, cost: 3 });
      expect(claimDetails(completed)).toEqual({
        worker_id: "sender",
        fence_token: task!.fenceToken.toString(),
        expires_at: expect.any(String),
        claim_budget: {
          name: budget,
          cost: 3,
          rate_limit: rate.limit,
          rate_interval_ms: rate.intervalMs,
          burst: rate.burst,
          ready_wait_ms: readyWait,
          rate_wait_ms: rateWait,
        },
      });
    },
  );

  it("does not attribute ready time to earlier starts in the same claim", async () => {
    await queue.syncBudgets("accounts", [{ name: budget, rate }]);
    const first = await queue.enqueue("send", null, { budget, budgetCost: 3 });
    const second = await queue.enqueue("send", null, { budget });
    const plain = await queue.enqueue("send", null);
    await pool.query("UPDATE workhorse.task_runtime SET ready_at = ready_at - interval '1 hour'");
    const claimed = await queue.claimMany("sender", 3);
    expect(claimed.map((task) => task.id)).toEqual([first, second, plain]);
    expect(claimDetails(await detail(second))).toMatchObject({
      claim_budget: { cost: 1, rate_wait_ms: null },
    });
    const unbudgeted = await detail(plain);
    expect(unbudgeted).not.toHaveProperty("claimBudget");
    expect(claimDetails(unbudgeted)).not.toHaveProperty("claim_budget");
  });

  it("uses each locked ready time and reports no negative delay after a clock change", async () => {
    await queue.syncBudgets("accounts", [{ name: budget, rate }]);
    const first = await queue.enqueue("send", null, { budget });
    const second = await queue.enqueue("send", null, { budget });
    await pool.query(
      `UPDATE workhorse.task_runtime SET ready_at = clock_timestamp() +
         CASE WHEN task_id = $1 THEN interval '1 hour' ELSE interval '-1 hour' END`,
      [first],
    );
    expect(await queue.claimMany("sender", 2)).toHaveLength(2);
    expect(claimDetails(await detail(first))).toMatchObject({
      claim_budget: { ready_wait_ms: 0, rate_wait_ms: null },
    });
    const secondClaim = claimDetails(await detail(second)) as {
      claim_budget: { ready_wait_ms: number };
    };
    expect(secondClaim.claim_budget.ready_wait_ms).toBeGreaterThanOrEqual(3_600_000);
  });

  it("uses the full cost and cooldown of the ready task's budget across queues", async () => {
    await queue.syncBudgets("accounts", [{ name: budget, rate, maxActive: 1 }]);
    const id = await queue.enqueue("send", null, { budget, budgetCost: 3 });
    expect((await detail(id)).claimBudget).toEqual({
      name: budget,
      cost: 3,
      current: {
        defined: true,
        rateLimit: rate.limit,
        rateIntervalMs: rate.intervalMs,
        burst: rate.burst,
        availableTokens: 4,
        cooldownUntil: null,
        tokensReadyAt: null,
        maxActive: 1,
        atCapacity: false,
      },
    });
    await queue.enqueue("send", null, { queue: "other", budget, budgetCost: 2 });
    const active = await queue.claim("sender", { queue: "other" });
    expect((await detail(active!.id)).claimBudget).toEqual({ name: budget, cost: 2 });
    expect((await detail(id)).claimBudget?.current).toMatchObject({
      availableTokens: 2,
      tokensReadyAt: expect.any(String),
      atCapacity: true,
    });
    const result = await pool.query<{ cooldown_until: Date }>(SQL_STATEMENTS.cooldown_v1, [
      active!.id,
      "sender",
      active!.fenceToken.toString(),
      budget,
      60_000,
    ]);
    const until = result.rows[0]!.cooldown_until;
    expect((await detail(id)).claimBudget?.current).toMatchObject({
      availableTokens: 0,
      cooldownUntil: until.toISOString(),
      tokensReadyAt: new Date(until.getTime() + rate.intervalMs).toISOString(),
    });
    await queue.syncBudgets("accounts", [{ name: budget, rate: { ...rate, burst: 2 } }]);
    expect((await detail(id)).claimBudget?.current).toMatchObject({
      burst: 2,
      tokensReadyAt: null,
      atCapacity: null,
    });
    await queue.syncBudgets("accounts", [{ name: budget, maxActive: 2 }]);
    expect((await detail(id)).claimBudget?.current).toMatchObject({
      defined: true,
      availableTokens: null,
      cooldownUntil: null,
      tokensReadyAt: null,
      atCapacity: false,
    });
  });

  it("keeps an undefined name distinct from a task without a budget", async () => {
    const id = await queue.enqueue("send", null, { budget });
    expect((await detail(id)).claimBudget).toEqual({
      name: budget,
      cost: 1,
      current: {
        defined: false,
        rateLimit: null,
        rateIntervalMs: null,
        burst: null,
        availableTokens: null,
        cooldownUntil: null,
        tokensReadyAt: null,
        maxActive: null,
        atCapacity: null,
      },
    });
    expect(await queue.claim("sender")).toMatchObject({ id });
    expect(claimDetails(await detail(id))).toMatchObject({
      claim_budget: { name: budget, cost: 1, rate_limit: null, rate_wait_ms: null },
    });
  });

  it("reports unknown capacity when the lease sample cannot prove a free slot", async () => {
    await queue.syncBudgets("accounts", [{ name: budget, maxActive: 102 }]);
    const ids = await queue.enqueueMany(
      Array.from({ length: 102 }, () => ({ type: "send", payload: null, options: { budget } })),
    );
    expect(await queue.claimMany("sender", 100)).toHaveLength(100);
    expect(await queue.claim("sender")).toMatchObject({ id: ids[100] });
    const ready = ids[101]!;
    expect((await detail(ready)).claimBudget?.current?.atCapacity).toBeNull();
    await queue.syncBudgets("accounts", [{ name: budget, maxActive: 101 }]);
    expect((await detail(ready)).claimBudget?.current?.atCapacity).toBe(true);
  });
});
