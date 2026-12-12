import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  attachConnectionPool,
  checkpointInputFingerprint,
  CheckpointInputConflictError,
  createWorkhorseAdapter,
  FastTierUnsupportedError,
  Queue,
  Worker,
  type BatchHandlerContext,
  type CheckpointOptions,
  type HandlerContext,
  type Queryable,
} from "../src/index.js";
import { workerCheckpointPermit } from "../src/worker-internal.js";
import { waitForStatementOnAdvisoryLock } from "./support/budget-race.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, adminAudit, databaseUrl, deferred } = createIntegrationTestContext(
  import.meta.url,
);
const budget = "provider";
const provider = { name: budget, rate: { limit: 1, intervalMs: 86_400_000, burst: 2 } };
const options = { permit: { budget, cost: 2 }, input: null };

describe("checkpoint permits on a worker pool", () => {
  it("commits before the callback, reads stored null before own-budget refusal and rejects changed input", async () => {
    await queue.syncBudgets("accounts", [provider]);
    const id = await queue.enqueue("send", null, { budget: "own", maxAttempts: 3 });
    const observer = await pool.connect();
    const effects: unknown[] = [];
    const unexpected = vi.fn<() => number>(() => 0);
    const worker = new Worker(queue).handle("send", async (_, ctx) => {
      await ctx.checkpoint(
        "send",
        async () => {
          effects.push(
            (
              await observer.query(
                "SELECT tokens = 0 AS empty FROM workhorse.budget_bucket WHERE budget_name = 'provider'",
              )
            ).rows,
          );
        },
        options,
      );
      await observer.query("BEGIN");
      await observer.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('workhorse:budget:own', 0))",
      );
      const hit = ctx.checkpoint("send", unexpected, { input: null, permit: { budget: "own" } });
      try {
        await waitForStatementOnAdvisoryLock(pool, "checkpoint_permit_v1", () => false);
      } finally {
        await observer.query("ROLLBACK");
      }
      effects.push(await hit);
      return ctx.checkpoint("send", unexpected, { ...options, input: true });
    });
    try {
      await worker.runOnce();
    } finally {
      observer.release();
    }
    expect(effects).toEqual([[{ empty: true }], null]);
    expect(unexpected).not.toHaveBeenCalled();
    expect(await admin.getTask(id)).toMatchObject({
      state: "failed",
      error: { name: "CheckpointInputConflictError" },
    });
    expect(await admin.listCheckpoints(id)).toMatchObject([{ name: "send", value: null }]);
  });

  it.each([
    ["different", false],
    ["original", false],
    ["different", true],
  ] as const)("joins after a lost reply with input %s and permit %s", async (input, permitted) => {
    await queue.syncBudgets("accounts", [provider]);
    const id = await queue.enqueue("send", null, { maxAttempts: 3 });
    const transport = new Queue(pool);
    const admit = transport[workerCheckpointPermit].bind(transport);
    const lost = new Error("lost permit reply");
    const decisions: string[] = [];
    vi.spyOn(transport, workerCheckpointPermit).mockImplementation(async (...args) => {
      const result = await admit(...args);
      decisions.push(`${args[2]}:${args[6]}:${result.status}`);
      if (args[2] === "sibling") throw lost;
      return result;
    });
    const entered = deferred();
    const finish = deferred();
    const unexpected = vi.fn<() => string>(() => "unexpected");
    const permit = { budget };
    let joinedError: unknown;
    await new Worker(transport, { retryDelayMs: 60_000 })
      .handle("send", async (_, ctx) => {
        const first = ctx.checkpoint(
          "first",
          async () => {
            entered.resolve();
            await finish.promise;
            return "provider-result";
          },
          { input: "original", permit },
        );
        await entered.promise;
        await ctx.checkpoint("sibling", unexpected, { permit }).catch(() => null);
        try {
          return await ctx.checkpoint(
            "first",
            unexpected,
            permitted ? { input, permit } : { input },
          );
        } catch (error) {
          joinedError = error;
          throw error;
        } finally {
          finish.resolve();
          await first;
        }
      })
      .runOnce();
    const conflict = !permitted && input !== "original";
    expect(joinedError).toEqual(
      conflict
        ? new CheckpointInputConflictError(
            id,
            "first",
            checkpointInputFingerprint("original"),
            checkpointInputFingerprint(input),
          )
        : lost,
    );
    expect(await admin.getTask(id)).toMatchObject({ state: conflict ? "failed" : "scheduled" });
    expect(await admin.listCheckpoints(id)).toMatchObject([
      { name: "first", value: "provider-result" },
    ]);
    expect(unexpected).not.toHaveBeenCalled();
    expect(decisions).toEqual(["first:true:granted", "sibling:false:granted"]);
    expect(
      (await pool.query("SELECT tokens < 1 AS charged_twice FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ charged_twice: true }]);
  });

  it("keeps a wrapped oversized result terminal after a grant", async () => {
    await queue.syncBudgets("accounts", [provider]);
    const id = await queue.enqueue("send", null, { maxAttempts: 3 });
    await new Worker(queue)
      .handle("send", async (_, context) => {
        try {
          return await context.checkpoint("send", () => "a".repeat(1_048_576), options);
        } catch (cause) {
          throw new Error("send failed", { cause });
        }
      })
      .runOnce();
    expect(await admin.getTask(id)).toMatchObject({ state: "failed" });
    expect(await admin.listCheckpoints(id)).toEqual([]);
    expect(
      (await pool.query("SELECT tokens = 0 AS empty FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ empty: true }]);
  });

  it("never uses a bound transaction, a pool rebound with shared caches, or an attached heartbeat pool", async () => {
    await queue.syncBudgets("accounts", [provider]);
    await queue.enqueue("send", null);
    const task = (await queue.claim("owner"))!;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const adapter = createWorkhorseAdapter<Queryable>({
        database: pool,
        adaptTransaction: (transaction) => transaction,
      });
      const unknown = { query: vi.fn<() => never>(), connect: vi.fn<() => void>() };
      attachConnectionPool(unknown, pool);
      for (const bound of [
        new Queue(client),
        queue.forDatabase(pool),
        queue.forDatabase(client),
        adapter.forTransaction(client),
        new Queue(unknown),
      ]) {
        await expect(
          bound[workerCheckpointPermit](task, "owner", "send", null, budget, 1, true),
        ).rejects.toThrow("root node-postgres Pool");
      }
      expect(unknown.query).not.toHaveBeenCalled();
      expect((await client.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("refuses a root pool connection left inside a transaction", async () => {
    await queue.syncBudgets("accounts", [provider]);
    await queue.enqueue("send", null);
    const task = (await queue.claim("owner"))!;
    const dirty = new Pool({ connectionString: databaseUrl, max: 1 });
    try {
      await dirty.query("BEGIN");
      await expect(
        new Queue(dirty)[workerCheckpointPermit](task, "owner", "send", null, budget, 1, true),
      ).rejects.toThrow("idle node-postgres");
      expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
    } finally {
      await dirty.end();
    }
  });

  it("retries a known rollback but charges only once", async () => {
    await queue.syncBudgets("accounts", [provider]);
    await pool.query(`CREATE SEQUENCE public.permit_writes;
      CREATE FUNCTION public.reject_first_charge() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('public.permit_writes') = 1 THEN RAISE EXCEPTION USING ERRCODE = '40P01'; END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER reject_first_charge AFTER INSERT ON workhorse.budget_bucket
        FOR EACH ROW EXECUTE FUNCTION public.reject_first_charge()`);
    try {
      const id = await queue.enqueue("send", null);
      const operation = vi.fn<() => boolean>(() => true);
      await new Worker(queue)
        .handle("send", (_, ctx) => ctx.checkpoint("send", operation, options))
        .runOnce();
      expect(await admin.getTask(id)).toMatchObject({ state: "succeeded" });
      expect(operation).toHaveBeenCalledOnce();
      expect(
        (await pool.query("SELECT last_value::integer FROM public.permit_writes")).rows,
      ).toEqual([{ last_value: 2 }]);
    } finally {
      await pool.query(
        "DROP TRIGGER reject_first_charge ON workhorse.budget_bucket; DROP FUNCTION public.reject_first_charge(); DROP SEQUENCE public.permit_writes",
      );
    }
  });

  it("charges again after failure before save and keeps the provider key", async () => {
    await queue.syncBudgets("accounts", [provider]);
    const id = await queue.enqueue("send", null, {
      maxAttempts: 2,
      retryPolicy: { type: "fixed", delayMs: 0 },
    });
    const keys: string[] = [];
    const worker = new Worker(queue).handle("send", (_, ctx) =>
      ctx.checkpoint(
        "send",
        () => {
          keys.push(`${ctx.task.id}:send`);
          if (keys.length === 1) throw new Error("lost result");
          return true;
        },
        { permit: { budget } },
      ),
    );
    await worker.runOnce();
    await worker.runOnce();
    expect(keys).toEqual([`${id}:send`, `${id}:send`]);
    expect(
      (await pool.query("SELECT tokens < 1 AS charged_twice FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ charged_twice: true }]);
  });

  it("rejects batch and fast calls before any charge", async () => {
    await queue.syncBudgets("accounts", [provider]);
    await admin.setQueueTier("quick", "fast", adminAudit());
    await queue.enqueue("send", null, { queue: "quick" });
    await queue.enqueue("send", null);
    const errors: unknown[] = [];
    const effect = vi.fn<() => boolean>(() => true);
    const call = async (
      context: HandlerContext | BatchHandlerContext,
      request: CheckpointOptions,
    ) => {
      try {
        await context.checkpoint("send", effect, request);
      } catch (error) {
        errors.push(error);
      }
      return null;
    };
    await new Worker(queue, { queue: "quick" })
      .handle("send", (_, ctx) => call(ctx, options))
      .runOnce();
    await new Worker(queue)
      .handleBatch("send", { maxSize: 1, lingerMs: 0 }, async (items) => {
        await call(items[0]!.context, options);
        await items[0]!.context.checkpoint("ordinary", () => true);
        return [{ status: "succeeded", result: null }];
      })
      .runOnce();
    expect(errors[0]).toBeInstanceOf(FastTierUnsupportedError);
    expect(errors[1]).toBeInstanceOf(TypeError);
    expect(effect).not.toHaveBeenCalled();
    expect((await pool.query("SELECT * FROM workhorse.budget_bucket")).rows).toEqual([]);
    expect(
      (await pool.query("SELECT checkpoint_name FROM workhorse.task_checkpoint")).rows,
    ).toEqual([{ checkpoint_name: "ordinary" }]);
  });
});
