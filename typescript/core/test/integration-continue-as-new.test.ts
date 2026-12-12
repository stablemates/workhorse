import { logs, type LogRecord } from "@opentelemetry/api-logs";
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ContinuationLeaseLostError,
  ContinuationLimitExceededError,
  Queue,
  SignalIdempotencyConflictError,
  Worker,
  type ClaimedTask,
  type Queryable,
} from "../src/index.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import { workerCheckpointPermit } from "../src/worker-internal.js";
import { waitForStatementOnAdvisoryLock } from "./support/budget-race.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { admin, adminAudit, pool, queue, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);
const statement = SQL_STATEMENTS.continue_as_new_v1;
const records: LogRecord[] = [];

beforeAll(() => {
  registerOpenTelemetry();
  logs.setGlobalLoggerProvider({
    getLogger: () => ({ enabled: () => true, emit: (record) => records.push(record) }),
  });
});

afterAll(() => logs.disable());

async function waitForBlockedWrite(client: Queryable) {
  await waitForDatabaseCondition(async () => {
    const blocked = await client.query(
      `SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))`,
    );
    return blocked.rows.length > 0;
  });
}

async function active() {
  await queue.enqueue(
    "report",
    { private: true },
    {
      deadline: new Date(Date.now() + 120_000),
      executionTimeoutMs: 60000,
      concurrencyKey: "account",
      priority: 9,
      tags: ["report"],
      maxAttempts: 4,
    },
  );
  return (await queue.claim("owner"))!;
}

async function claimInboxTask() {
  return (await queue.claim("owner", { handlerVersions: { report: "blue" } }))!;
}

function readFirstReview(task: ClaimedTask) {
  return queue.receiveSignal(task, "owner", "review", "first");
}

function parameters(task: ClaimedTask, input: unknown = null) {
  return [task.id, "owner", task.fenceToken.toString(), JSON.stringify(input)];
}

async function request(task: ClaimedTask, input: unknown = null) {
  return (
    await pool.query<{ status: string; successor_task_id: string | null }>(
      statement,
      parameters(task, input),
    )
  ).rows[0]!;
}

async function continueAcrossParentPurge(cancelWithParent: boolean) {
  const parent = await active();
  await queue.createChild(parent, "owner", "part", "part", null, {
    queue: "parts",
    cancelWithParent,
  });
  const child = (await queue.claim("owner", { queue: "parts" }))!;
  const locker = await pool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT task_id FROM workhorse.task_runtime WHERE task_id=$1 FOR UPDATE", [
      child.id,
    ]);
    const pending = request(child);
    await waitForBlockedWrite(locker);
    expect(await admin.purgeQueue("default", adminAudit())).toBe(1);
    expect((await admin.getChildLineage(child.id)).records).toEqual([]);
    await locker.query("COMMIT");
    return { parent, child, result: await pending };
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
}

describe("bounded continuation", () => {
  it("settles once, retains the effective policy and carries only explicit input", async () => {
    const task = await active();
    await queue.saveCheckpoint(task, "owner", "done", { secret: true });
    await admin.setQueueRetryPolicy("default", { type: "fixed", delayMs: 1000 }, adminAudit());
    const replies = await Promise.all([request(task, { page: 2 }), request(task, { page: 2 })]);
    expect(replies.map((row) => row.status).toSorted()).toEqual(["continued", "replayed"]);
    const successor = replies[0]!.successor_task_id!;
    expect(replies[1]!.successor_task_id).toBe(successor);
    expect(await queue.continueAsNew(task, "owner", { page: 2 })).toBe(successor);
    expect(await request(task)).toEqual({ status: "conflict", successor_task_id: null });
    await expect(queue.continueAsNew(task, "other", { page: 2 })).rejects.toThrow("stale");
    expect((await request({ ...task, fenceToken: task.fenceToken + 1n })).status).toBe("stale");
    const metadata = await pool.query(
      `SELECT to_jsonb(task) - ARRAY['id','created_at','payload'] AS settings FROM workhorse.task task`,
    );
    expect(metadata.rows).toHaveLength(2);
    expect(metadata.rows[0]).toEqual(metadata.rows[1]);
    const outcome = () =>
      pool.query("SELECT * FROM workhorse.task_outcome WHERE task_id=$1", [task.id]);
    const before = await outcome();
    expect(before.rows).toMatchObject([{ state: "succeeded", result: null }]);
    const next = (await queue.claim("next"))!;
    expect(next).toMatchObject({ id: successor, payload: { page: 2 }, attempt: 1 });
    expect(
      (await pool.query("SELECT * FROM workhorse.task_checkpoint WHERE task_id=$1", [next.id]))
        .rows,
    ).toEqual([]);
    expect(await queue.complete(next, "next", "finished")).toBe(true);
    expect((await outcome()).rows).toEqual(before.rows);
  });

  it.each([false, true])(
    "does not settle a second time when the handler catches the signal: %s",
    async (caught) => {
      const source = await queue.enqueue("report", { page: 1 });
      const worker = new Worker(queue, { workerName: "owner" });
      let returned = false;
      worker.handle("report", async (_payload, context) => {
        if (context.task.id !== source) return null;
        try {
          await context.continueAsNew(null);
          returned = true;
        } catch (error) {
          if (!caught) throw error;
        }
        return "wrong";
      });
      expect(await worker.runOnce()).toBe(true);
      expect(returned).toBe(false);
      const events = records.filter(
        (record) => record.attributes?.["workhorse.task.id"] === source,
      );
      const finished = events.filter(
        (record) => record.eventName === "workhorse.task.execution_finished",
      );
      const swallowed = events.filter(
        (record) => record.eventName === "workhorse.handler.signal_swallowed",
      );
      expect(finished).toHaveLength(1);
      expect(swallowed).toHaveLength(caught ? 1 : 0);
      for (const record of [...finished, ...swallowed]) {
        expect(record.attributes?.["workhorse.handler.outcome"]).toBe("succeeded");
        expect(record.attributes?.["workhorse.worker.id"]).toBe(worker.id);
      }
      expect(
        (
          await pool.query(`SELECT outcome.state, outcome.result, task.payload FROM workhorse.task_continuation line
      JOIN workhorse.task_outcome outcome USING (task_id) JOIN workhorse.task task ON task.id=line.successor_task_id`)
        ).rows,
      ).toEqual([{ state: "succeeded", result: null, payload: null }]);
    },
  );

  it("refuses continuation during a permit decision and callback, then allows it after save", async () => {
    await queue.syncBudgets("test", [
      { name: "api", rate: { limit: 1, intervalMs: 86400000, burst: 1 } },
    ]);
    const source = await queue.enqueue("report", null);
    const worker = new Worker(queue).handle("report", async (_, ctx) => {
      if (ctx.task.id !== source) return null;
      const observer = await pool.connect();
      try {
        await observer.query("BEGIN");
        await observer.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('workhorse:budget:api', 0))",
        );
        const page = ctx.checkpoint(
          "page",
          async () => {
            await expect(ctx.continueAsNew("early")).rejects.toThrow("during a checkpoint permit");
            return "saved";
          },
          { permit: { budget: "api" } },
        );
        try {
          await waitForStatementOnAdvisoryLock(pool, "checkpoint_permit_v1", () => false);
          await expect(ctx.continueAsNew("early")).rejects.toThrow("during a checkpoint permit");
        } finally {
          await observer.query("ROLLBACK");
          await page;
        }
      } finally {
        observer.release();
      }
      return ctx.continueAsNew("next");
    });
    await worker.runOnce();
    expect(await admin.listCheckpoints(source)).toMatchObject([{ name: "page", value: "saved" }]);
    expect((await queue.claim("next"))?.payload).toBe("next");
  });

  it("does not settle after an unknown permit result", async () => {
    await queue.syncBudgets("test", [
      { name: "api", rate: { limit: 1, intervalMs: 86400000, burst: 1 } },
    ]);
    const source = await queue.enqueue("report", null, { maxAttempts: 1 });
    const transport = new Queue(pool);
    const admit = transport[workerCheckpointPermit].bind(transport);
    const lost = new Error("lost permit reply");
    vi.spyOn(transport, workerCheckpointPermit).mockImplementationOnce(async (...args) => {
      await admit(...args);
      throw lost;
    });
    const write = vi.spyOn(transport, "continueAsNew");
    let refused: unknown;
    await new Worker(transport)
      .handle("report", async (_, ctx) => {
        await ctx.checkpoint("page", () => 1, { permit: { budget: "api" } }).catch(() => null);
        await ctx.continueAsNew("early").catch((error: unknown) => {
          refused = error;
        });
        return null;
      })
      .runOnce();
    expect(refused).toBe(lost);
    expect(write).not.toHaveBeenCalled();
    expect(await admin.getTask(source)).toMatchObject({ state: "failed" });
  });

  it("recovers a lost reply only for the generated worker ID, fence and input", async () => {
    const source = await queue.enqueue("report", null, { handlerVersion: "blue" });
    const transport = new Queue(pool);
    const write = vi.spyOn(transport, "continueAsNew").mockImplementationOnce(async (...args) => {
      await queue.continueAsNew(...args);
      return queue.continueAsNew(...args);
    });
    const worker = new Worker(transport, { workerName: "reports" }).handleVersioned(
      "report",
      "blue",
      (_, ctx) => ctx.continueAsNew("next"),
    );
    const peer = new Worker(queue, { workerName: "reports" });
    expect(await worker.runOnce()).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    const [task, owner] = write.mock.calls[0]!;
    expect(task.id).toBe(source);
    expect(owner).toBe(worker.id);
    const replay = async (id: string, fence = task.fenceToken) =>
      (await pool.query(statement, [source, id, fence.toString(), '"next"'])).rows;
    const successor = await write.mock.results[0]!.value;
    expect(await replay(worker.id)).toEqual([{ status: "replayed", successor_task_id: successor }]);
    expect(await replay(worker.id, task.fenceToken + 1n)).toEqual([
      { status: "stale", successor_task_id: null },
    ]);
    for (const wrong of [peer.id, "reports"]) {
      expect(await replay(wrong)).toEqual([{ status: "stale", successor_task_id: null }]);
    }
    expect(await queue.claim("legacy")).toBeNull();
    expect(await queue.claimMany("next", 2, { handlerVersions: { report: "blue" } })).toMatchObject(
      [{ id: successor }],
    );
  });

  it("requires the exact type and version at every generation", async () => {
    const type = "Report";
    const version = "Blúe";
    const root = await queue.enqueue(type, 0, { handlerVersion: version });
    const matching = new Worker(queue).handleVersioned(type, version, (page, context) =>
      context.continueAsNew(Number(page) + 1),
    );
    const incompatible = new Worker(queue).handleVersioned(type, "blúe", () => null);
    for (const generation of [1, 2]) {
      expect(await matching.runOnce()).toBe(true);
      const ready = await pool.query(
        `SELECT task.task_type, task.handler_version, task.payload, runtime.handler_route,
                runtime.claimed_handler_version, line.generation
         FROM workhorse.task_runtime runtime JOIN workhorse.task task ON task.id=runtime.task_id
         JOIN workhorse.task_continuation line USING (task_id) WHERE line.root_task_id=$1`,
        [root],
      );
      expect(ready.rows).toEqual([
        {
          task_type: type,
          handler_version: version,
          payload: generation,
          handler_route: [type, version],
          claimed_handler_version: null,
          generation,
        },
      ]);
      expect(
        (
          await pool.query(
            "SELECT task_id FROM workhorse.claim_many_v2('default','legacy',1,30000,NULL)",
          )
        ).rows,
      ).toEqual([]);
      expect(await incompatible.runOnce()).toBe(false);
      expect(
        await queue.claim("other", {
          handlerVersions: { report: version, Report: version.normalize("NFD") },
        }),
      ).toBeNull();
    }
    expect(
      (await pool.query("SELECT status FROM workhorse.cancel_continuation_v1($1)", [root])).rows,
    ).toEqual([{ status: "canceled" }]);
    expect(await matching.runOnce()).toBe(false);
  });

  it("does not pin an unversioned task to the worker that continued it", async () => {
    await queue.enqueue("report", null);
    const worker = new Worker(queue).handleVersioned("report", "blue", (_, context) =>
      context.continueAsNew("next"),
    );
    expect(await worker.runOnce()).toBe(true);
    expect(await queue.claim("legacy")).toMatchObject({ type: "report", payload: "next" });
  });

  it("accepts only the new fence after retry and records both ends of the link", async () => {
    const traceContext = { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" };
    await pool.query("SELECT * FROM workhorse.enqueue_many_v1($1::jsonb)", [
      JSON.stringify([
        { queue: "default", type: "report", payload: 1, traceContext, maxAttempts: 2 },
      ]),
    ]);
    const original = (await queue.claim("owner"))!;
    expect(await queue.fail(original, "owner", new Error("retry"), 0)).toBe("ready");
    const retry = (await queue.claim("owner"))!;
    expect(retry.attempt).toBe(2);
    expect((await request(original, 2)).status).toBe("stale");
    const successor = await queue.continueAsNew(retry, "owner", 2);
    expect((await request(original, 2)).status).toBe("stale");
    const links = await pool.query(
      `SELECT event_type, attempt, details, trace_context
      FROM workhorse.task_event event JOIN workhorse.task task ON event.task_id=task.id
      WHERE event_type='continued_as_new' OR (event_type='enqueued' AND task.id=$1)
      ORDER BY event_type`,
      [successor],
    );
    expect(links.rows).toMatchObject([
      {
        event_type: "continued_as_new",
        attempt: 2,
        details: { successor_task_id: successor },
        trace_context: traceContext,
      },
      {
        event_type: "enqueued",
        details: { predecessor_task_id: retry.id },
        trace_context: traceContext,
      },
    ]);
    expect(await queue.claim("next")).toMatchObject({ id: successor, attempt: 1 });
  });

  it("refuses an isolation level that can hide a concurrent link", async () => {
    const task = await active();
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await expect(client.query(statement, parameters(task))).rejects.toMatchObject({
        code: "0A000",
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect((await request(task)).status).toBe("continued");
  });

  it("rolls settlement back if the successor insert fails", async () => {
    const task = await active();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "ALTER TABLE workhorse.task ADD CONSTRAINT reject_successor CHECK (payload <> 'null'::jsonb)",
      );
      await expect(client.query(statement, parameters(task))).rejects.toThrow("reject_successor");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect((await request(task)).status).toBe("continued");
  });

  it.each(["expires_at", "deadline_at", "attempt_timeout_at"])(
    "checks %s after locking",
    async (column) => {
      const task = await active();
      await pool.query(
        `UPDATE workhorse.task_runtime SET ${column} = clock_timestamp() WHERE task_id=$1`,
        [task.id],
      );
      expect((await request(task)).status).toBe("stale");
      expect((await pool.query("SELECT * FROM workhorse.task")).rows).toHaveLength(1);
    },
  );

  it("acknowledges pending cancellation when a handler tries to continue", async () => {
    const source = await queue.enqueue("report", null);
    const worker = new Worker(queue, { workerName: "owner" });
    let refusal: unknown;
    worker.handle("report", async (_payload, context) => {
      await queue.cancel(source);
      try {
        return await context.continueAsNew("next");
      } catch (error) {
        refusal = error;
        throw error;
      }
    });
    expect(await worker.runOnce()).toBe(true);
    expect(refusal).toBeInstanceOf(ContinuationLeaseLostError);
    expect(refusal).toMatchObject({ taskId: source });
    expect(await admin.getTask(source)).toMatchObject({ state: "canceled" });
    expect((await pool.query("SELECT id FROM workhorse.task")).rows).toEqual([{ id: source }]);
  });

  it("does not forward a signal or a human decision to the successor", async () => {
    const task = await active();
    const successor = await queue.continueAsNew(task, "owner", "next");
    const delivery = { idempotencyKey: "decision", requestedBy: "operator" };
    expect((await queue.sendSignal(task.id, "decision", true, delivery)).status).toBe("stale");
    expect((await queue.completeHumanWait(task.id, "decision", true, delivery)).status).toBe(
      "not_waiting",
    );
    expect(await queue.claim("next")).toMatchObject({ id: successor, payload: "next" });
  });

  it("keeps a redrive outside the original continuation lineage", async () => {
    const root = await queue.enqueue("report", null, { maxAttempts: 1 });
    const failed = await queue.continueAsNew((await queue.claim("owner"))!, "owner", 1);
    expect(await queue.fail((await queue.claim("owner"))!, "owner", new Error("stop"))).toBe(
      "failed",
    );
    const target = (await admin.redrive(failed, adminAudit())).targetTaskId!;
    const lineage = (id: string) => pool.query(SQL_STATEMENTS.continuation_lineage_v1, [id]);
    expect((await lineage(target)).rows).toEqual([]);
    const successor = await queue.continueAsNew((await queue.claim("owner"))!, "owner", 2);
    expect((await lineage(target)).rows).toMatchObject([
      { task_id: target, root_task_id: target, generation: 0 },
      { task_id: successor, root_task_id: target, generation: 1 },
    ]);
    expect(
      (await pool.query(SQL_STATEMENTS.cancel_continuation_v1, [root, "operator", "stop"])).rows,
    ).toMatchObject([{ task_id: failed, status: "already_terminal" }]);
    expect(await queue.claim("next")).toMatchObject({ id: successor });
  });

  describe("signal inbox", () => {
    const options = { idempotencyKey: "key", requestedBy: "reviewer" };
    const send = (id: string, payload: number | null, target = queue) =>
      target.sendInboxSignal(id, "review", payload, options, "blue");

    it("sees an unread send that commits while continuation waits for the runtime lock", async () => {
      const id = await queue.enqueue("report", 0, { handlerVersion: "blue", maxAttempts: 3 });
      const task = await claimInboxTask();
      const client = await pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        expect(await send(id, null, queue.forDatabase(client))).toBe("accepted");
        const pending = request(task);
        await waitForBlockedWrite(client);
        await client.query("COMMIT");
        expect(await pending).toEqual({ status: "unsupported", successor_task_id: null });
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
      expect((await pool.query("SELECT FROM workhorse.task_continuation")).rows).toEqual([]);
      expect(
        (await pool.query("SELECT FROM workhorse.task_event WHERE event_type='continued_as_new'"))
          .rows,
      ).toEqual([]);
      expect(await send(id, null)).toBe("duplicate");
      await expect(send(id, 1)).rejects.toBeInstanceOf(SignalIdempotencyConflictError);
      expect(await queue.sendInboxSignal(id, "other", 2, options, "blue")).toBe("accepted");
      expect(await readFirstReview(task)).toEqual({ status: "delivered", payload: null });
      await expect(queue.continueAsNew(task, "owner", 1)).rejects.toThrow(/unsupported/);
      expect(await queue.fail(task, "owner", new Error("retry"), 0)).toBe("ready");
      const retry = await claimInboxTask();
      expect((await request(task)).status).toBe("stale");
      expect(await readFirstReview(retry)).toEqual({ status: "delivered", payload: null });
      expect((await request(retry)).status).toBe("unsupported");
      expect(await queue.receiveSignal(retry, "owner", "other", "second")).toEqual({
        status: "delivered",
        payload: 2,
      });
      const successor = await queue.continueAsNew(retry, "owner", 1);
      expect(await request(retry, 1)).toEqual({ status: "replayed", successor_task_id: successor });
      expect(await send(id, null)).toBe("stale");
      expect(await send(successor, null)).toBe("accepted");
      expect(
        (
          await pool.query(
            "SELECT task_id, receive_id FROM workhorse.task_signal_inbox ORDER BY position",
          )
        ).rows,
      ).toEqual([
        { task_id: id, receive_id: "first" },
        { task_id: id, receive_id: "second" },
        { task_id: successor, receive_id: null },
      ]);
    });

    it("makes a blocked send stale when continuation commits first", async () => {
      const id = await queue.enqueue("report", 0, { handlerVersion: "blue" });
      const task = await claimInboxTask();
      const client = await pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const successor = await queue.forDatabase(client).continueAsNew(task, "owner", 1);
        const pending = send(id, 1);
        await waitForBlockedWrite(client);
        await client.query("COMMIT");
        expect(await pending).toBe("stale");
        expect((await pool.query("SELECT FROM workhorse.task_signal_inbox")).rows).toEqual([]);
        expect(
          (
            await pool.query("SELECT event_type FROM workhorse.task_event WHERE task_id=$1", [
              successor,
            ])
          ).rows,
        ).toEqual([{ event_type: "enqueued" }]);
        expect(await request(task, 1)).toEqual({
          status: "replayed",
          successor_task_id: successor,
        });
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("keeps a filled reservation and its receive ID on the source only", async () => {
      const id = await queue.enqueue("report", 0, { handlerVersion: "blue" });
      const task = await claimInboxTask();
      expect((await readFirstReview(task)).status).toBe("waiting");
      expect((await request(task)).status).toBe("stale");
      expect(await send(id, 1)).toBe("accepted");
      const resumed = await claimInboxTask();
      const successor = await queue.continueAsNew(resumed, "owner", 1);
      expect(
        (
          await pool.query(
            `SELECT state, current_attempt, fence_token::int, worker_id, expires_at,
        wait_name, attempt_started_at, child_wait_attempt, permit_wait_fence, claimed_handler_version,
        handler_route FROM workhorse.task_runtime WHERE task_id=$1`,
            [successor],
          )
        ).rows,
      ).toEqual([
        {
          state: "ready",
          current_attempt: 1,
          fence_token: 0,
          worker_id: null,
          expires_at: null,
          wait_name: null,
          attempt_started_at: null,
          child_wait_attempt: null,
          permit_wait_fence: null,
          claimed_handler_version: null,
          handler_route: ["report", "blue"],
        },
      ]);
      expect((await readFirstReview(await claimInboxTask())).status).toBe("waiting");
      expect(await send(successor, 2)).toBe("accepted");
      expect(await readFirstReview(await claimInboxTask())).toEqual({
        status: "delivered",
        payload: 2,
      });
      expect(
        (
          await pool.query(
            "SELECT task_id, receive_id, payload FROM workhorse.task_signal_inbox ORDER BY position",
          )
        ).rows,
      ).toEqual([
        { task_id: id, receive_id: "first", payload: 1 },
        { task_id: successor, receive_id: "first", payload: 2 },
      ]);
    });
  });

  it("does not overtake an uncommitted cancellation request", async () => {
    const task = await active();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      expect((await queue.forDatabase(client).cancel(task.id)).status).toBe("cancel_requested");
      const pending = request(task);
      await waitForBlockedWrite(client);
      await client.query("COMMIT");
      expect((await pending).status).toBe("stale");
      expect((await pool.query("SELECT * FROM workhorse.task_continuation")).rows).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("follows the successor when a continuation commits during cancellation", async () => {
    const task = await active();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const successor = await queue.forDatabase(client).continueAsNew(task, "owner", null);
      const pending = pool.query(
        "SELECT * FROM workhorse.cancel_continuation_v1($1, 'operator', 'stop')",
        [task.id],
      );
      await waitForBlockedWrite(client);
      await client.query("COMMIT");
      expect((await pending).rows).toEqual([
        { task_id: successor, status: "canceled", state: "canceled" },
      ]);
      expect((await queue.cancel(task.id)).status).toBe("already_terminal");
      expect((await request(task)).successor_task_id).toBe(successor);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("sees a dependent committed while waiting for the source lock", async () => {
    const task = await active();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const dependent = await queue
        .forDatabase(client)
        .enqueue("dependent", null, { prerequisiteTaskId: task.id });
      const pending = request(task);
      await waitForBlockedWrite(client);
      await client.query("COMMIT");
      expect((await pending).status).toBe("unsupported");
      expect(await queue.claim("other")).toBeNull();
      expect(await queue.complete(task, "owner", null)).toBe(true);
      expect((await queue.claim("other"))?.id).toBe(dependent);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("keeps a delivered signal on the resumed generation", async () => {
    const task = await active();
    await queue.waitForSignal(task, "owner", "approval");
    await queue.sendSignal(
      task.id,
      "approval",
      { approved: true },
      { idempotencyKey: "approved", requestedBy: "reviewer" },
    );
    const resumed = (await queue.claim("owner"))!;
    expect((await request(resumed)).status).toBe("unsupported");
    expect(await queue.waitForSignal(resumed, "owner", "approval")).toMatchObject({
      payload: { approved: true },
    });
  });

  it("does not bypass a contract installed after enqueue", async () => {
    const task = await active();
    const contracted = new Queue(pool, "default", {
      contracts: {
        report: { currentVersion: "one", versions: { one: { payloadSchema: { type: "object" } } } },
      },
    });
    await contracted.syncContracts();
    expect((await request(task)).status).toBe("unsupported");
  });

  it("rechecks admission for the same named budget", async () => {
    const rate = { limit: 1, intervalMs: 86_400_000, burst: 5 };
    await queue.syncBudgets("reports", [{ name: "account", maxActive: 1, rate }]);
    const route = { handlerVersions: { report: "blue" } };
    await queue.enqueue("report", null, {
      budget: "account",
      budgetCost: 3,
      handlerVersion: "blue",
    });
    const task = (await queue.claim("owner", route))!;
    await queue.enqueue("peer", null, { budget: "account" });
    const nextId = await queue.continueAsNew(task, "owner", null);
    expect(
      (
        await pool.query(
          `SELECT task.budget_cost AS definition, runtime.budget_cost AS runtime
      FROM workhorse.task task JOIN workhorse.task_runtime runtime ON task.id=runtime.task_id
      WHERE task.id=$1`,
          [nextId],
        )
      ).rows,
    ).toEqual([{ definition: 3, runtime: 3 }]);
    const peer = (await queue.claim("peer"))!;
    expect(peer.type).toBe("peer");
    expect(await queue.claim("next", route)).toBeNull();
    expect(await queue.complete(peer, "peer", null)).toBe(true);
    expect(await queue.claim("next", route)).toBeNull();
    await pool.query(
      "UPDATE workhorse.budget_bucket SET tokens=3, refilled_at=clock_timestamp() WHERE budget_name='account'",
    );
    expect(await queue.claim("legacy")).toBeNull();
    expect((await queue.claim("next", route))?.id).toBe(nextId);
    expect(
      (
        await pool.query(
          "SELECT details->'claim_budget' AS evidence FROM workhorse.task_event WHERE task_id=$1 AND event_type='claimed'",
          [nextId],
        )
      ).rows,
    ).toMatchObject([{ evidence: { cost: 3 } }]);
    expect(
      (
        await pool.query(
          "SELECT floor(tokens)::int AS remaining FROM workhorse.budget_bucket WHERE budget_name='account'",
        )
      ).rows,
    ).toEqual([{ remaining: 0 }]);
  });

  it("checks the current burst before settling, but not when replaying a receipt", async () => {
    const setBurst = (burst: number) =>
      queue.syncBudgets("reports", [
        { name: "account", rate: { limit: 1, intervalMs: 86_400_000, burst } },
      ]);
    await setBurst(3);
    await queue.enqueue("report", null, { budget: "account", budgetCost: 3 });
    const task = (await queue.claim("owner"))!;
    await setBurst(2);
    await expect(request(task)).rejects.toThrow("budgetCost exceeds the configured budget burst");
    expect((await admin.getTask(task.id))?.state).toBe("active");
    await setBurst(3);
    const successor = await queue.continueAsNew(task, "owner", null);
    await setBurst(2);
    expect(await request(task)).toEqual({ status: "replayed", successor_task_id: successor });
  });

  it("charges the successor again for the same checkpoint and keeps permit evidence on the source", async () => {
    await queue.syncBudgets("reports", [
      { name: "provider", rate: { limit: 1, intervalMs: 86_400_000, burst: 2 } },
    ]);
    const source = await queue.enqueue("report", null);
    const first = (await queue.claim("owner"))!;
    await pool.query(SQL_STATEMENTS.cooldown_v1, [
      first.id,
      "owner",
      first.fenceToken.toString(),
      "provider",
      60000,
    ]);
    const permit = async (task: ClaimedTask) =>
      (
        await pool.query(SQL_STATEMENTS.checkpoint_permit_v1, [
          task.id,
          "owner",
          task.fenceToken.toString(),
          "send",
          null,
          "provider",
          2,
          true,
        ])
      ).rows[0].status;
    expect(await permit(first)).toBe("scheduled");
    expect((await request(first)).status).toBe("stale");
    await pool.query(
      "UPDATE workhorse.task_runtime SET run_at=clock_timestamp() WHERE task_id=$1",
      [source],
    );
    await pool.query(SQL_STATEMENTS.promote_v1, [1]);
    const resumed = (await queue.claim("owner"))!;
    await pool.query(
      "UPDATE workhorse.budget_bucket SET tokens=2, refilled_at=clock_timestamp() WHERE budget_name='provider'",
    );
    expect(await permit(resumed)).toBe("granted");
    await queue.saveCheckpoint(resumed, "owner", "send", true);
    const next = await queue.continueAsNew(resumed, "owner", "next");
    expect(await permit(resumed)).toBe("stale");
    expect((await pool.query("SELECT task_id FROM workhorse.task_permit_suspension")).rows).toEqual(
      [{ task_id: source }],
    );
    expect(
      (await pool.query("SELECT task_id,permit_wait_fence,wait_name FROM workhorse.task_runtime"))
        .rows,
    ).toEqual([{ task_id: next, permit_wait_fence: null, wait_name: null }]);
    expect(await permit((await queue.claim("owner"))!)).toBe("scheduled");
  });

  it("refuses a fast queue and a task that owns a key", async () => {
    await admin.setQueueTier("fast", "fast", adminAudit());
    await queue.enqueue("report", null, { queue: "fast" });
    const fast = (await queue.claim("owner", { queue: "fast" }))!;
    expect((await request(fast)).status).toBe("unsupported");
    await queue.enqueue("report", null, { idempotency: { key: "publish" } });
    expect((await request((await queue.claim("owner"))!)).status).toBe("unsupported");
  });

  it("requires an explicit payload and limits its encoded size", async () => {
    const task = await active();
    await expect(pool.query(statement, [...parameters(task).slice(0, 3), null])).rejects.toThrow(
      "explicit JSON",
    );
    expect((await request(task, "x".repeat(1048576))).status).toBe("too_large");
    expect((await request(task)).status).toBe("continued");
  });

  it("preserves dependencies, child joins and group callbacks", async () => {
    const task = await active();
    await queue.enqueue("dependent", null, { prerequisiteTaskId: task.id });
    expect((await request(task)).status).toBe("unsupported");
    await queue.enqueue("parent", null);
    const parent = (await queue.claim("owner"))!;
    await queue.createChild(parent, "owner", "part", "child", {});
    const child = (await queue.claim("owner"))!;
    expect((await request(parent)).status).toBe("stale");
    expect((await request(child)).status).toBe("unsupported");
    expect(await queue.complete(child, "owner", null)).toBe(true);
    const resumed = (await queue.claim("owner"))!;
    expect(resumed.id).toBe(parent.id);
    expect((await request(resumed)).status).toBe("unsupported");
    const group = await queue.createTaskGroup({ onFinish: { type: "callback", payload: null } });
    await queue.addToTaskGroup(group.id, [{ type: "member", payload: null }]);
    await queue.sealTaskGroup(group.id);
    const member = (await queue.claim("owner"))!;
    expect((await request(member)).status).toBe("unsupported");
    expect(await queue.complete(member, "owner", null)).toBe(true);
    const callback = (await queue.claim("owner"))!;
    expect(callback.type).toBe("callback");
    expect((await request(callback)).status).toBe("unsupported");
  });

  it("refuses both ends of named joins before and after replay on a successor", async () => {
    const route = { handlerVersions: { report: "blue", part: "green" } };
    const claim = async () => (await queue.claim("owner", route))!;
    const options = { cancelWithParent: true, handlerVersion: "green" };
    const first = (task: ClaimedTask) =>
      queue.createChildIn(task, "owner", "estimate", "part", "part", 1, options);
    const second = (task: ClaimedTask) =>
      queue.createChildrenIn(task, "owner", "confirm", [
        { name: "part", type: "part", payload: 2, options },
      ]);
    await queue.enqueue("report", 0, { handlerVersion: "blue" });
    const source = await claim();
    const successor = await queue.continueAsNew(source, "owner", 1);
    const parent = await claim();
    expect(parent.id).toBe(successor);
    expect((await first(parent)).status).toBe("created");
    expect(
      (
        await pool.query("SELECT child_wait_attempt FROM workhorse.task_runtime WHERE task_id=$1", [
          successor,
        ])
      ).rows,
    ).toEqual([{ child_wait_attempt: 1 }]);
    expect((await request(parent)).status).toBe("stale");
    expect(await request(source, 1)).toEqual({ status: "replayed", successor_task_id: successor });
    const child = await claim();
    expect((await request(child)).status).toBe("unsupported");
    expect(await queue.complete(child, "owner", 10)).toBe(true);
    const resumed = await claim();
    expect((await request(resumed)).status).toBe("unsupported");
    expect((await first(resumed)).status).toBe("completed");
    expect((await request(resumed)).status).toBe("unsupported");
    expect((await second(resumed)).status).toBe("created");
    const member = await claim();
    expect(member.id).not.toBe(child.id);
    expect((await request(member)).status).toBe("unsupported");
    expect(await queue.complete(member, "owner", 20)).toBe(true);
    const last = await claim();
    expect((await first(last)).child.childTaskId).toBe(child.id);
    expect(await second(last)).toMatchObject({
      status: "completed",
      results: { part: { result: 20 } },
    });
    expect((await request(last)).status).toBe("unsupported");
    expect(await queue.complete(last, "owner", null)).toBe(true);
    expect((await pool.query("SELECT task_id FROM workhorse.task_continuation")).rows).toHaveLength(
      2,
    );
  });

  it("delivers run cancellation only to the selected children of the newest generation", async () => {
    const root = await active();
    const successor = await queue.continueAsNew(root, "owner", 1);
    const parent = (await queue.claim("owner"))!;
    await queue.createChildren(parent, "owner", [
      { name: "stop", type: "selected", payload: null, options: { cancelWithParent: true } },
      { name: "keep", type: "independent", payload: null },
    ]);
    const selected = (await queue.claim("owner", { taskTypes: ["selected"] }))!;
    const independent = (await queue.claim("owner", { taskTypes: ["independent"] }))!;
    const canceled = await pool.query("SELECT * FROM workhorse.cancel_continuation_v1($1)", [
      root.id,
    ]);
    expect(canceled.rows).toEqual([{ task_id: successor, status: "canceled", state: "canceled" }]);
    expect((await request(selected)).status).toBe("unsupported");
    await queue.tick();
    expect((await request(selected)).status).toBe("stale");
    expect(await queue.acknowledgeCancel(selected, "owner")).toBe(true);
    expect((await request(independent)).status).toBe("unsupported");
    expect(await queue.complete(independent, "owner", null)).toBe(true);
    expect(await admin.getTask(root.id)).toMatchObject({ state: "succeeded" });
  });

  it("continues an independent child after a purge removes its last link", async () => {
    const { parent, result } = await continueAcrossParentPurge(false);
    expect(result.status).toBe("continued");
    expect((await queue.cancel(parent.id)).status).toBe("not_found");
    expect((await queue.claim("owner", { queue: "parts" }))?.id).toBe(result.successor_task_id);
  });

  it("sees a cancellation queued by a purge while waiting for the child lock", async () => {
    const { child, result } = await continueAcrossParentPurge(true);
    expect(result).toEqual({ status: "unsupported", successor_task_id: null });
    await expect(queue.continueAsNew(child, "owner", null)).rejects.toThrow("unsupported");
    await queue.tick();
    expect((await request(child)).status).toBe("stale");
    expect(await queue.acknowledgeCancel(child, "owner")).toBe(true);
    expect(await admin.getTask(child.id)).toMatchObject({ state: "canceled" });
    expect((await pool.query("SELECT * FROM workhorse.task_continuation")).rows).toEqual([]);
  });

  it("allows ordinary completion before a queued child cancellation takes effect", async () => {
    const parent = await active();
    await queue.createChild(parent, "owner", "part", "part", null, { cancelWithParent: true });
    const child = (await queue.claim("owner"))!;
    expect(await admin.purgeQueue("default", adminAudit())).toBe(1);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(statement, parameters(child));
      expect(result.rows).toEqual([{ status: "unsupported", successor_task_id: null }]);
      await queue.tick();
      expect(
        (await client.query("SELECT child_task_id FROM workhorse.pending_child_cancellation")).rows,
      ).toEqual([{ child_task_id: child.id }]);
      expect(await queue.forDatabase(client).complete(child, "owner", null)).toBe(true);
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    await queue.tick();
    expect(await admin.getTask(child.id)).toMatchObject({ state: "succeeded" });
    expect((await pool.query("SELECT * FROM workhorse.pending_child_cancellation")).rows).toEqual(
      [],
    );
  });

  it("keeps a receipt if a purge removes its ready successor", async () => {
    const source = await active();
    expect(await admin.purgeQueue("default", adminAudit())).toBe(0);
    const successor = await queue.continueAsNew(source, "owner", 1);
    expect(await admin.purgeQueue("default", adminAudit())).toBe(1);
    expect(await admin.getTask(successor)).toBeNull();
    expect(await request(source, 1)).toEqual({ status: "replayed", successor_task_id: successor });
    expect(await queue.claim("owner")).toBeNull();
  });

  it("keeps the root and bound after earlier generations expire", async () => {
    const root = await active();
    const middle = await queue.continueAsNew(root, "owner", 1);
    const last = await queue.continueAsNew((await queue.claim("owner"))!, "owner", 2);
    const lineage = () =>
      pool.query("SELECT * FROM workhorse.continuation_lineage_v1($1)", [root.id]);
    expect((await lineage()).rows).toMatchObject([
      { generation: 0 },
      { generation: 1 },
      { generation: 2 },
    ]);
    await pool.query("DELETE FROM workhorse.task_event; DELETE FROM workhorse.attempt_history");
    await pool.query("SELECT workhorse.prune_terminal_tasks_v1($1,$1,$1,100)", [
      new Date(Date.now() + 60000),
    ]);
    expect((await lineage()).rows).toEqual([
      {
        task_id: last,
        generation: 2,
        root_task_id: root.id,
        predecessor_task_id: middle,
        successor_task_id: null,
      },
    ]);
    expect((await request(root, 1)).status).toBe("stale");
    for (let generation = 3; generation <= 100; generation++) {
      await queue.continueAsNew((await queue.claim("owner"))!, "owner", generation);
    }
    const final = (await queue.claim("owner"))!;
    expect((await lineage()).rows.at(-1)).toMatchObject({
      task_id: final.id,
      generation: 100,
      root_task_id: root.id,
    });
    expect((await request(final)).status).toBe("limit_exceeded");
    await expect(queue.continueAsNew(final, "owner", null)).rejects.toBeInstanceOf(
      ContinuationLimitExceededError,
    );
    expect(await queue.complete(final, "owner", null)).toBe(true);
  });
});
