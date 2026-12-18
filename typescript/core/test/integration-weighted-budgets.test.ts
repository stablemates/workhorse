import { describe, expect, it } from "vitest";
import { FastTierUnsupportedError } from "../src/index.js";
import { waitForStatementOnAdvisoryLock } from "./support/budget-race.js";
import { childReplayQueues, createAndCompleteChild, replayChild } from "./support/child-replay.js";
import { createIntegrationTestContext } from "./support/integration.js";
import { rowsOf, statsExport } from "./support/stats-export-seed.js";

const { admin, adminAudit, pool, queue } = createIntegrationTestContext(import.meta.url);
const budget = "provider";
const rate = (burst: number) => ({ limit: 1, intervalMs: 3_600_000, burst });
const configure = (burst: number, maxActive?: number) =>
  queue.syncBudgets("accounts", [{ name: budget, rate: rate(burst), maxActive }]);
const send = (budgetCost: number, queueName = "mail") => ({
  type: "send",
  payload: budgetCost,
  options: { queue: queueName, budget, budgetCost },
});
const single = "SELECT task_id FROM workhorse.claim_one_v1($1, 'legacy', 30000, true)";

async function leaveTwoTokens() {
  await configure(5);
  await queue.enqueueMany([send(3, "other")]);
  expect(await queue.claim("sender", { queue: "other" })).toMatchObject({ payload: 3 });
}

describe("weighted named budgets", () => {
  it("does not skip a whole budget when it has tokens but cannot pay the first cost", async () => {
    await leaveTwoTokens();
    await queue.enqueueMany(Array.from({ length: 100 }, () => send(3)));
    await queue.enqueue("notify", null, { queue: "mail" });
    expect(await queue.claim("sender", { queue: "mail" })).toBeNull();
  });

  it("does not count a weighted hold as exhausted concurrency in a later round", async () => {
    await leaveTwoTokens();
    await queue.syncConcurrencyPolicies("accounts", [
      { queue: "mail", maxActive: 10, maxActivePerKey: 1 },
    ]);
    const head = await queue.enqueue("notify", null, { queue: "mail" });
    await queue.enqueueMany(Array.from({ length: 100 }, () => send(3)));
    await queue.enqueue("notify", null, { queue: "mail" });

    const claimed = await queue.claimMany("sender", 3, { queue: "mail" });
    expect(claimed.map((task) => task.id)).toEqual([head]);
    expect(
      (await pool.query("SELECT floor(tokens)::int AS left FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ left: 2 }]);
  });

  it.each(["single", "batch"])(
    "leaves the key free during a %s claim that cannot pay the cost",
    async (path) => {
      await leaveTwoTokens();
      await queue.syncConcurrencyPolicies("accounts", [
        { queue: "mail", maxActive: 10, maxActivePerKey: 1 },
      ]);
      const key = { queue: "mail", concurrencyKey: "customer" };
      await queue.enqueue("send", 3, { ...key, budget, budgetCost: 3, priority: 10 });
      const next = await queue.enqueue("send", 1, key);
      await queue.enqueue("send", 2, key);

      const claimed =
        path === "single"
          ? (await pool.query<{ task_id: string }>(single, ["mail"])).rows.map((row) => row.task_id)
          : (await queue.claimMany("batch", 3, { queue: "mail" })).map((task) => task.id);
      expect(claimed).toEqual([next]);
      expect(await queue.claim("batch", { queue: "mail" })).toBeNull();
      expect(
        (await pool.query("SELECT floor(tokens)::int AS left FROM workhorse.budget_bucket")).rows,
      ).toEqual([{ left: 2 }]);
    },
  );

  it("keeps cheaper tasks behind the waiting cost without using the key token", async () => {
    await leaveTwoTokens();
    await queue.syncBudgets("independent", [{ name: "other", rate: rate(4) }]);
    await queue.syncRateLimitPolicies("accounts", [
      { queue: "mail", rate: rate(5), perKey: rate(1) },
    ]);
    const key = { queue: "mail", concurrencyKey: "customer" };
    await queue.enqueue("send", 3, { ...key, budget, budgetCost: 3, priority: 10 });
    await queue.enqueue("send", 1, { ...key, budget });
    await queue.enqueue("send", 1, { ...key, budget, concurrencyKey: "second" });
    const next = await queue.enqueue("send", 2, { ...key, budget: "other", budgetCost: 2 });
    await queue.enqueue("send", 1, key);
    const second = await queue.enqueue("send", 1, { ...key, concurrencyKey: "second" });

    expect(await queue.claimMany("batch", 6, { queue: "mail" })).toMatchObject([
      { id: next },
      { id: second },
    ]);
    expect(
      (await pool.query("SELECT floor(tokens)::int AS left FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ left: 2 }, { left: 2 }]);
    expect(
      (
        await pool.query(`SELECT bucket_key, floor(tokens)::int AS left
                            FROM workhorse.rate_limit_bucket
                           WHERE bucket_scope = 'key' ORDER BY bucket_key`)
      ).rows,
    ).toEqual([
      { bucket_key: "customer", left: 0 },
      { bucket_key: "second", left: 0 },
    ]);
  });

  it("keeps the other key behind a waiting cost across rounds of one claim", async () => {
    await leaveTwoTokens();
    await queue.syncConcurrencyPolicies("accounts", [
      { queue: "mail", maxActive: 10, maxActivePerKey: 1 },
    ]);
    const key = { queue: "mail", concurrencyKey: "customer" };
    await queue.enqueue("send", 3, { ...key, budget, budgetCost: 3 });
    const next = await queue.enqueue("send", 1, key);
    const cheap = await queue.enqueue("send", 1, { ...key, budget, concurrencyKey: "second" });

    expect(await queue.claimMany("batch", 3, { queue: "mail" })).toMatchObject([{ id: next }]);
    expect(await queue.claim("batch", { queue: "mail" })).toMatchObject({ id: cheap });
  });

  it("does not hold a budget behind a task whose key fills earlier in the window", async () => {
    await leaveTwoTokens();
    await queue.syncConcurrencyPolicies("accounts", [
      { queue: "mail", maxActive: 10, maxActivePerKey: 1 },
    ]);
    const key = { queue: "mail", concurrencyKey: "customer" };
    const first = await queue.enqueue("send", 1, key);
    await queue.enqueue("send", 3, { ...key, budget, budgetCost: 3 });
    const next = await queue.enqueue("send", 1, { ...key, budget, concurrencyKey: "second" });
    await queue.enqueue("send", 1, { ...key, concurrencyKey: "third" });

    expect(await queue.claimMany("batch", 2, { queue: "mail" })).toMatchObject([
      { id: first },
      { id: next },
    ]);
  });

  it("holds the cheaper tail behind a feasible start and counts only individual shortages", async () => {
    await configure(5);
    const first = send(3);
    const ids = await queue.enqueueMany([
      send(1),
      { ...first, options: { ...first.options, priority: 10 } },
      { ...first, options: { ...first.options, priority: 5 } },
    ]);
    expect((await queue.claimMany("worker", 3, { queue: "mail" })).map((task) => task.id)).toEqual([
      ids[1],
    ]);
    expect((await pool.query(single, ["mail"])).rowCount).toBe(0);
    expect(await queue.budgetStatuses()).toMatchObject([
      {
        blockedReady: 1,
        waitingForTokens: 1,
        aboveBurst: 0,
        saturated: false,
        nextEligibleAt: null,
      },
    ]);
    expect(
      (await pool.query("SELECT blocked_ready FROM workhorse.budget_status_v1('{}')")).rows,
    ).toEqual([{ blocked_ready: "0" }]);
    expect((await queue.health()).status.reasons).toContainEqual(
      expect.objectContaining({ code: "budget-blocked", budgetName: budget, observed: 1 }),
    );
    await pool.query(
      "UPDATE workhorse.budget_bucket SET refilled_at = refilled_at - interval '1 hour'",
    );
    expect((await pool.query(single, ["mail"])).rows).toEqual([{ task_id: ids[2] }]);
    expect((await queue.budgetStatuses())[0]!.availableTokens).toBeLessThan(1);
  });

  it("charges actual starts, not skipped locks, and releases the charge on rollback", async () => {
    await configure(7);
    const ids = await queue.enqueueMany([send(4), send(3)]);
    const holder = await pool.connect();
    const claimant = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT task_id FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE",
        [ids[0]],
      );
      await claimant.query("BEGIN");
      expect((await claimant.query(single, ["mail"])).rows).toEqual([{ task_id: ids[1] }]);
      expect(
        (await claimant.query("SELECT floor(tokens)::int AS left FROM workhorse.budget_bucket"))
          .rows,
      ).toEqual([{ left: 4 }]);
    } finally {
      await claimant.query("ROLLBACK");
      await holder.query("ROLLBACK");
      claimant.release();
      holder.release();
    }
    expect(await queue.claimMany("batch", 2, { queue: "mail" })).toHaveLength(2);
    expect((await queue.budgetStatuses())[0]!.availableTokens).toBeLessThan(1);
  });

  it("serializes the retained single claim and the current batch on different queues", async () => {
    await configure(5);
    await queue.enqueueMany([send(3), send(3, "other"), send(1, "other")]);
    const holder = await pool.connect();
    let batch: Promise<unknown[]> | undefined;
    try {
      await holder.query("BEGIN");
      expect((await holder.query(single, ["mail"])).rowCount).toBe(1);
      batch = queue.claimMany("batch", 2, { queue: "other" });
      await waitForStatementOnAdvisoryLock(pool, "claim_many_v2", () => false);
      await holder.query("COMMIT");
      expect(await batch).toEqual([]);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await Promise.allSettled([batch]);
    }
  });

  it("counts one queue token, one key token and one slot per start", async () => {
    await configure(12, 2);
    await queue.syncRateLimitPolicies("accounts", [
      { queue: "mail", rate: rate(2), perKey: rate(1) },
    ]);
    const requests = ["a", "a", "b", "c"].map((concurrencyKey) => ({
      type: "send",
      payload: 4,
      options: { queue: "mail", budget, budgetCost: 4, concurrencyKey },
    }));
    const ids = await queue.enqueueMany(requests);
    expect((await queue.claimMany("batch", 4, { queue: "mail" })).map((task) => task.id)).toEqual([
      ids[0],
      ids[2],
    ]);
    expect(await queue.budgetStatuses()).toMatchObject([
      { active: 2, saturated: true, blockedReady: 2 },
    ]);
    expect(
      (await pool.query("SELECT floor(tokens)::int AS remaining FROM workhorse.budget_bucket"))
        .rows,
    ).toEqual([{ remaining: 4 }]);
    expect(
      (
        await pool.query(
          "SELECT floor(sum(tokens))::int AS remaining FROM workhorse.admission_shard",
        )
      ).rows,
    ).toEqual([{ remaining: 0 }]);
  });

  it("keeps replay ahead of a burst reduction and skips an impossible task", async () => {
    await configure(7);
    const options = { ...send(7).options, idempotency: { key: "invoice" } };
    const id = await queue.enqueue("send", 7, options);
    await configure(3);
    expect(await queue.enqueueWithResult("send", 7, options)).toMatchObject({
      outcome: "replayed",
      taskId: id,
    });
    await expect(queue.enqueue("send", 7, { ...options, budgetCost: 1 })).rejects.toMatchObject({
      details: { conflictingFields: ["budget"] },
    });
    await expect(queue.enqueueMany([send(2), send(4)])).rejects.toThrow(
      /exceeds the configured budget burst/,
    );
    const smaller = await queue.enqueue("send", 3, send(3).options);
    expect(await queue.budgetStatuses()).toMatchObject([
      { aboveBurst: 1, waitingForTokens: 0, blockedReady: 1 },
    ]);
    expect((await pool.query(single, ["mail"])).rows).toEqual([{ task_id: smaller }]);
    expect(await admin.getTask(id)).toMatchObject({ budget, budgetCost: 7, state: "ready" });
  });

  it("keeps the claim window and status sample bounded when the burst falls", async () => {
    await queue.enqueueMany(Array.from({ length: 102 }, () => send(2)));
    await configure(1);
    expect(await queue.budgetStatuses()).toMatchObject([
      { aboveBurst: 101, sampleCapped: true, blockedReady: 101 },
    ]);
    await queue.enqueueMany([send(1)]);
    expect(await queue.claim("worker", { queue: "mail" })).toBeNull();
    await configure(2);
    expect(await queue.claim("worker", { queue: "mail" })).toMatchObject({ payload: 2 });
  });

  it("respects the cooldown baseline and waits for all tokens after a rate change", async () => {
    await configure(5);
    await queue.enqueueMany([send(1), send(4)]);
    const owner = (await queue.claim("owner", { queue: "mail" }))!;
    await pool.query("SELECT * FROM workhorse.cooldown_v1($1, 'owner', $2, $3, 60000)", [
      owner.id,
      owner.fenceToken,
      budget,
    ]);
    await configure(6);
    expect(await queue.budgetStatuses()).toMatchObject([
      { cooldownUntil: expect.any(Date), waitingForTokens: 1 },
    ]);
    expect((await pool.query(single, ["mail"])).rowCount).toBe(0);
    await pool.query(
      "UPDATE workhorse.budget_bucket SET refilled_at = clock_timestamp() - interval '3 hours'",
    );
    expect(await queue.claim("worker", { queue: "mail" })).toBeNull();
    await pool.query(
      "UPDATE workhorse.budget_bucket SET refilled_at = refilled_at - interval '1 hour'",
    );
    expect(await queue.claim("worker", { queue: "mail" })).toMatchObject({ payload: 4 });
  });

  it("charges the full cost again for a retry without refunding a failed start", async () => {
    await configure(5);
    await queue.enqueueMany([send(3)]);
    const first = (await queue.claim("sender", { queue: "mail" }))!;
    expect(await queue.fail(first, "sender", new Error("retry"), 0)).toBe("ready");
    expect(await queue.claim("sender", { queue: "mail" })).toBeNull();
    expect(await queue.budgetStatuses()).toMatchObject([{ waitingForTokens: 1, active: 0 }]);
    await pool.query(
      "UPDATE workhorse.budget_bucket SET refilled_at = refilled_at - interval '1 hour'",
    );
    expect(await queue.claim("sender", { queue: "mail" })).toMatchObject({
      id: first.id,
      attempt: 2,
    });
    expect((await queue.budgetStatuses())[0]!.availableTokens).toBeLessThan(1);
  });

  it("checks replacements and preserves costs in task details and settings", async () => {
    await configure(5);
    const debounce = { key: "change", windowMs: 60_000, schedule: "preserve" as const };
    const options = { ...send(2).options, debounce };
    const id = await queue.enqueue("send", 2, options);
    await expect(
      queue.enqueueWithResult("send", 3, { ...options, budgetCost: 3 }),
    ).resolves.toMatchObject({ taskId: id, outcome: "replaced" });
    await expect(queue.enqueue("send", 6, { ...options, budgetCost: 6 })).rejects.toThrow(
      /exceeds the configured budget burst/,
    );
    expect(await admin.getTask(id)).toMatchObject({ budget, budgetCost: 3 });
    const throttle = { key: "first", windowMs: 60_000 };
    const initial = await queue.enqueue("send", 1, { ...send(1).options, throttle });
    expect(await admin.getTask(initial)).toMatchObject({ budget, budgetCost: 1 });
    await expect(queue.enqueue("send", 1, { ...send(2).options, throttle })).rejects.toMatchObject({
      details: { conflictingFields: ["budget"] },
    });
    expect(rowsOf(await statsExport(pool), "taskSettings").map((row) => row.budgetCost)).toEqual([
      1, 3,
    ]);
  });

  it.each(["single", "set"] as const)("checks and replays a weighted %s child", async (shape) => {
    await configure(6);
    const child = (budgetCost: number) => {
      const queues = childReplayQueues(shape);
      return {
        shape,
        ...queues,
        request: { queue: queues.childQueue, type: "send", payload: {}, budget, budgetCost },
      };
    };
    const original = child(3);
    const other = child(3);
    const created = await createAndCompleteChild(pool, original);
    const changed = await createAndCompleteChild(pool, other);
    expect((await queue.budgetStatuses())[0]!.availableTokens).toBeLessThan(1);
    await configure(2);
    await expect(replayChild(pool, original, created)).resolves.toMatchObject({
      status: "completed",
    });
    other.request.budgetCost = 2;
    await expect(replayChild(pool, other, changed)).resolves.toMatchObject({ status: "conflict" });
    await expect(createAndCompleteChild(pool, child(3))).rejects.toThrow(
      /exceeds the configured budget burst/,
    );
  });

  it("copies group member cost on redrive and refuses only a new redrive above burst", async () => {
    await configure(5);
    await expect(queue.createTaskGroup({ onFinish: send(6) })).rejects.toThrow(
      /exceeds the configured budget burst/,
    );
    const group = await queue.createTaskGroup();
    await expect(queue.addToTaskGroup(group.id, [send(6)])).rejects.toThrow(
      /exceeds the configured budget burst/,
    );
    await queue.addToTaskGroup(group.id, [
      { ...send(4), options: { ...send(4).options, maxAttempts: 1 } },
    ]);
    const task = (await queue.claim("worker", { queue: "mail" }))!;
    expect(await queue.fail(task, "worker", new Error("stop"))).toBe("failed");
    const audit = adminAudit("redrive");
    const redrive = await admin.redrive(task.id, audit);
    expect(await admin.getTask(redrive.targetTaskId!)).toMatchObject({ budget, budgetCost: 4 });
    await configure(3);
    expect(await admin.redrive(task.id, audit)).toMatchObject({
      status: "replayed",
      targetTaskId: redrive.targetTaskId,
    });
    await expect(admin.redrive(task.id, adminAudit("new"))).rejects.toThrow(
      /exceeds the configured budget burst/,
    );
  });

  it("checks the burst only for new copies on the redrive page, including a dry run", async () => {
    await configure(6);
    const filter = { queue: "mail" };
    const sources = [];
    for (const budgetCost of [2, 4]) {
      await queue.enqueue("send", budgetCost, { ...filter, budget, budgetCost, maxAttempts: 1 });
      const task = (await queue.claim("worker", filter))!;
      expect(await queue.fail(task, "worker", new Error("stop"))).toBe("failed");
      sources.push(task.id);
    }
    const retained = adminAudit("retained");
    const original = await admin.redriveMany(filter, retained);
    expect(original.results.map((row) => row.sourceTaskId)).toEqual(sources);
    for (const [index, row] of original.results.entries()) {
      expect(await admin.getTask(row.targetTaskId!)).toMatchObject({
        budget,
        budgetCost: [2, 4][index],
      });
    }
    await configure(3);
    const counts = async () =>
      (
        await pool.query(`SELECT
      (SELECT count(*) FROM workhorse.task) AS tasks,
      (SELECT count(*) FROM workhorse.task_runtime) AS runtime,
      (SELECT count(*) FROM workhorse.task_redrive) AS records,
      (SELECT count(*) FROM workhorse.task_event) AS events`)
      ).rows;
    const before = await counts();
    const fresh = adminAudit("fresh");
    expect(await admin.redriveMany(filter, fresh, { dryRun: true, limit: 1 })).toMatchObject({
      results: [{ sourceTaskId: sources[0], status: "eligible" }],
      nextCursor: expect.any(Object),
    });
    for (const dryRun of [true, false]) {
      const replay = await admin.redriveMany(filter, retained, { dryRun });
      expect(replay.results).toMatchObject(
        original.results.map((row) => ({
          sourceTaskId: row.sourceTaskId,
          status: dryRun ? "eligible" : "replayed",
          targetTaskId: dryRun ? null : row.targetTaskId,
        })),
      );
      await expect(admin.redriveMany(filter, fresh, { dryRun })).rejects.toMatchObject({
        code: "P0001",
        message: "budgetCost exceeds the configured budget burst",
      });
      expect(await counts()).toEqual(before);
    }
    await pool.query("UPDATE workhorse.task SET task_type = $2 WHERE id = $1", [
      sources[1],
      "x".repeat(257),
    ]);
    for (const dryRun of [true, false]) {
      await expect(admin.redriveMany(filter, fresh, { dryRun })).rejects.toMatchObject({
        name: "NameSizeLimitError",
        sourceTaskId: sources[1],
        actualBytes: 257,
      });
      expect(await counts()).toEqual(before);
    }
  });

  it("refuses fast tasks but permits a missing budget or a budget with no rate", async () => {
    await admin.setQueueTier("fast", "fast", adminAudit());
    await expect(queue.enqueueMany([send(2, "fast")])).rejects.toBeInstanceOf(
      FastTierUnsupportedError,
    );
    await queue.enqueueMany([send(1_000_000, "other")]);
    const ungoverned = (await queue.claim("other-worker", { queue: "other" }))!;
    expect(ungoverned.payload).toBe(1_000_000);
    expect(await queue.complete(ungoverned, "other-worker", null)).toBe(true);
    await queue.syncBudgets("accounts", [{ name: budget, maxActive: 1 }]);
    await queue.enqueueMany([send(1_000_000), send(1)]);
    expect(await queue.claimMany("worker", 2, { queue: "mail" })).toMatchObject([
      { payload: 1_000_000 },
    ]);
  });
});
