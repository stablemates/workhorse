import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { context as otelContext, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Queue } from "../src/queue.js";
import { Worker } from "../src/worker.js";
import { createHandlerContext } from "../src/handler-context.js";
import type { TaskAttempt } from "../src/task-attempt.js";
import type { ClaimedTask, Queryable } from "../src/types.js";
import type { WorkerQueueApi } from "../src/worker.js";
import { readDashboardTaskDetail } from "../../dashboard-server/src/server/read-model.js";
import { dashboardDatabase } from "../../dashboard-server/src/server/sql.js";
import { readDependencyCounterDrift } from "./support/dependency-counter.js";
import {
  childReplayQueues,
  createAndCompleteChild,
  replayChild,
  storedChildPolicy,
  type ChildReplayCase,
} from "./support/child-replay.js";
import { createIntegrationTestContext } from "./support/integration.js";

registerOpenTelemetry();

const { pool, queue, admin } = createIntegrationTestContext(import.meta.url);
const contextManager = new AsyncLocalStorageContextManager();

beforeAll(() => {
  otelContext.setGlobalContextManager(contextManager.enable());
});

afterAll(() => {
  otelContext.disable();
  contextManager.disable();
});

const underTrace = <T>(traceId: string, spanId: string, operation: () => Promise<T>) =>
  otelContext.with(
    trace.setSpanContext(otelContext.active(), { traceId, spanId, traceFlags: 1 }),
    operation,
  );

describe("child tasks", () => {
  it.each([false, true])(
    "distinguishes a renamed replay from a second child (second=%s)",
    async (second) => {
      const parentId = await queue.enqueue("rename-parent", null, { queue: "rename-parents" });
      let name = "a";
      let refusal: unknown;
      const worker = new Worker(queue, {
        queue: "rename-parents",
        workerName: "rename-parent-worker",
      });
      worker.handle("rename-parent", async (_payload, context) => {
        try {
          if (second)
            await context.runChild("a", "rename-child", null, { queue: "rename-children" });
          await context.runChild(name, "rename-child", null, { queue: "rename-children" });
        } catch (error) {
          if (name === "b") refusal = error;
          else throw error;
        }
        return null;
      });
      expect(await worker.runOnce()).toBe(true);
      await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "blocked" });
      const child = await queue.claim("rename-child-worker", { queue: "rename-children" });
      expect(await queue.complete(child!, "rename-child-worker", null)).toBe(true);
      name = "b";
      expect(await worker.runOnce()).toBe(true);
      expect(refusal).toMatchObject({
        name: second ? "ChildLimitExceededError" : "ChildConflictError",
      });
      expect((refusal as Error).message).toContain(
        second ? "exceeds the supported child limit" : 'stored child "a", requested child "b"',
      );
      await expect(admin.getChildLineage(parentId)).resolves.toMatchObject({
        records: [{ name: "a" }],
      });
    },
  );

  it("creates bounded fan-out and joins results by stable child name", async () => {
    const parentId = await queue.enqueue("fan-out-parent", null, { queue: "fan-out-parents" });
    let activations = 0;
    const worker = new Worker(queue, {
      queue: "fan-out-parents",
      workerName: "fan-out-parent-worker",
    });
    worker.handle("fan-out-parent", async (_payload, context) => {
      activations += 1;
      return context.runChildren<{ first: { value: number }; second: { value: number } }>([
        {
          name: "first",
          type: "fan-out-child",
          payload: { value: 1 },
          options: { queue: "fan-out-children" },
        },
        {
          name: "second",
          type: "fan-out-child",
          payload: { value: 2 },
          options: { queue: "fan-out-children" },
        },
      ]);
    });

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "blocked" });
    await expect(
      pool.query(
        `SELECT pending_prerequisites, dependency_rejected
           FROM workhorse.task_runtime WHERE task_id = $1`,
        [parentId],
      ),
    ).resolves.toMatchObject({ rows: [{ pending_prerequisites: 2, dependency_rejected: false }] });
    expect(await readDependencyCounterDrift(pool)).toEqual([]);
    const lineage = await admin.getChildLineage(parentId);
    expect(new Set(lineage.records.map((record) => record.name))).toEqual(
      new Set(["first", "second"]),
    );

    const values = new Map(
      lineage.records.map((record) => [record.childTaskId, record.name === "first" ? 1 : 2]),
    );
    for (let index = 0; index < lineage.records.length; index += 1) {
      const child = await queue.claim("fan-out-child-worker", { queue: "fan-out-children" });
      expect(
        await queue.complete(child!, "fan-out-child-worker", {
          value: values.get(child!.id)! * 10,
        }),
      ).toBe(true);
    }

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "succeeded",
      result: {
        first: { status: "succeeded", result: { value: 10 } },
        second: { status: "succeeded", result: { value: 20 } },
      },
    });
    expect(activations).toBe(2);
  });

  it("completes an empty fan-out without suspending or replaying the parent", async () => {
    const parentId = await queue.enqueue("empty-fan-out-parent", null, {
      queue: "empty-fan-out-parents",
    });
    let activations = 0;
    const worker = new Worker(queue, {
      queue: "empty-fan-out-parents",
      workerName: "empty-fan-out-worker",
    });
    worker.handle("empty-fan-out-parent", async (_payload, context) => {
      activations += 1;
      return context.runChildren([]);
    });

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "succeeded",
      result: {},
    });
    expect(activations).toBe(1);
    await expect(admin.getChildLineage(parentId)).resolves.toEqual({
      records: [],
      truncated: false,
    });
  });

  it.each(["runChildren", "runChildrenAll"] as const)(
    "allows a fallback after empty %s only before the child is stored",
    async (method) => {
      const parentId = await queue.enqueue("parent", null, { queue: "parents", maxAttempts: 3 });
      const worker = new Worker(queue, { queue: "parents", workerName: "parent-worker" });
      worker.handle("parent", async (_, context) => {
        await context[method]([]);
        return context.runChild("fallback", "work", null, { queue: "children" });
      });
      expect(await worker.runOnce()).toBe(true);
      expect(await admin.getTask(parentId)).toMatchObject({ state: "blocked" });
      const child = await queue.claim("child-worker", { queue: "children" });
      expect(await queue.complete(child!, "child-worker", 1)).toBe(true);
      expect(await worker.runOnce()).toBe(true);
      expect(await admin.getTask(parentId)).toMatchObject({
        state: "failed",
        error: { name: "ChildConflictError" },
      });
      expect(await admin.getChildLineage(parentId)).toMatchObject({
        records: [{ name: "fallback" }],
      });
    },
  );

  it("returns mixed settled outcomes in request order and lets the parent decide", async () => {
    const parentId = await queue.enqueue("settled-parent", null, { queue: "settled-parents" });
    const worker = new Worker(queue, {
      queue: "settled-parents",
      workerName: "settled-parent-worker",
    });
    let joinedNames: string[] = [];
    worker.handle("settled-parent", async (_payload, context) => {
      const outcomes = await context.runChildren<{
        accepted: { value: number };
        rejected: null;
        skipped: null;
      }>([
        { name: "accepted", type: "settled-child", payload: null, options: { maxAttempts: 1 } },
        { name: "rejected", type: "settled-child", payload: null, options: { maxAttempts: 1 } },
        { name: "skipped", type: "settled-child", payload: null, options: { maxAttempts: 1 } },
      ]);
      joinedNames = Object.keys(outcomes);
      return outcomes;
    });

    expect(await worker.runOnce()).toBe(true);
    const accepted = await queue.claim("settled-child-worker", { queue: "settled-parents" });
    expect(await queue.complete(accepted!, "settled-child-worker", { value: 1 })).toBe(true);
    const rejected = await queue.claim("settled-child-worker", { queue: "settled-parents" });
    expect(await queue.fail(rejected!, "settled-child-worker", new Error("rejected"))).toBe(
      "failed",
    );
    const skipped = await queue.claim("settled-child-worker", { queue: "settled-parents" });
    expect((await queue.cancel(skipped!.id)).status).toBe("cancel_requested");
    expect(await queue.acknowledgeCancel(skipped!, "settled-child-worker")).toBe(true);

    expect(await worker.runOnce()).toBe(true);
    expect(joinedNames).toEqual(["accepted", "rejected", "skipped"]);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "succeeded",
      result: {
        accepted: { status: "succeeded", result: { value: 1 } },
        rejected: { status: "failed", error: expect.any(Object) },
        skipped: { status: "canceled", error: expect.any(Object) },
      },
    });
  });

  it("puts a child request without a queue on the queue of the parent task", async () => {
    const parentId = await queue.enqueue("default-child-parent", null, {
      queue: "default-child-parents",
    });
    const worker = new Worker(queue, {
      queue: "default-child-parents",
      workerName: "default-child-parent-worker",
    });
    worker.handle("default-child-parent", async (_payload, context) =>
      context.runChildren([
        // The request names no queue, so the child goes to the queue of the parent task.
        { name: "unnamed", type: "default-child", payload: null, options: { maxAttempts: 1 } },
        { name: "empty", type: "default-child", payload: null, options: { queue: "" } },
        {
          name: "named",
          type: "default-child",
          payload: null,
          options: { queue: "default-child-named", maxAttempts: 1 },
        },
      ]),
    );
    expect(await worker.runOnce()).toBe(true);

    const lineage = await admin.getChildLineage(parentId);
    const queues = await Promise.all(
      lineage.records.map(async (record) => [
        record.name,
        (await admin.getTask(record.childTaskId))?.queue,
      ]),
    );
    expect(Object.fromEntries(queues)).toEqual({
      unnamed: "default-child-parents",
      empty: "default-child-parents",
      named: "default-child-named",
    });
  });

  it("creates a child with no execution timeout for a zero value", async () => {
    const parentQueue = "timeout-child-parents";
    const parentId = await queue.enqueue("timeout-child-parent", null, { queue: parentQueue });
    const parent = await queue.claim("timeout-parent-worker", { queue: parentQueue });
    await queue.createChildren(parent!, "timeout-parent-worker", [
      { name: "zero", type: "timeout-child", payload: null, options: { executionTimeoutMs: 0 } },
      { name: "one", type: "timeout-child", payload: null, options: { executionTimeoutMs: 1 } },
    ]);

    const lineage = await admin.getChildLineage(parentId);
    const stored = await Promise.all(
      lineage.records.map(async (record) => [
        record.name,
        (await admin.getTask(record.childTaskId))?.executionTimeoutMs,
      ]),
    );
    expect(Object.fromEntries(stored)).toEqual({ zero: null, one: 1 });
  });

  it("creates a child with 25 attempts for a zero maxAttempts", async () => {
    const parentQueue = "attempts-child-parents";
    const parentId = await queue.enqueue("attempts-child-parent", null, { queue: parentQueue });
    const parent = await queue.claim("attempts-parent-worker", { queue: parentQueue });
    await queue.createChildren(parent!, "attempts-parent-worker", [
      { name: "zero", type: "attempts-child", payload: null, options: { maxAttempts: 0 } },
      { name: "one", type: "attempts-child", payload: null, options: { maxAttempts: 1 } },
    ]);
    await expect(
      queue.createChildren(parent!, "attempts-parent-worker", [
        { name: "high", type: "attempts-child", payload: null, options: { maxAttempts: 101 } },
      ]),
    ).rejects.toThrow("maxAttempts must be an integer between 1 and 100, or 0 for the default");

    const lineage = await admin.getChildLineage(parentId);
    const stored = await Promise.all(
      lineage.records.map(async (record) => [
        record.name,
        (await admin.getTask(record.childTaskId))?.maxAttempts,
      ]),
    );
    expect(Object.fromEntries(stored)).toEqual({ zero: 25, one: 1 });
  });

  it("checks every child option of a child set before any statement", async () => {
    const parentQueue = "checked-child-parents";
    await queue.enqueue("checked-child-parent", null, { queue: parentQueue });
    const parent = await queue.claim("checked-parent-worker", { queue: parentQueue });
    let queryCount = 0;
    const countedDatabase: Queryable = {
      query(statement, values) {
        queryCount += 1;
        return pool.query(statement, values as unknown[]);
      },
    };
    // A new queue has no compatibility answer and no cached contract, so each read is a statement.
    const countedQueue = new Queue(countedDatabase, "default");
    const valid = { name: "valid", type: "checked-child", payload: null };
    for (const [options, error] of [
      [{ maxAttempts: 101 }, RangeError],
      [{ priority: 101 }, RangeError],
      // A JavaScript caller can pass null.
      [{ runAt: null as unknown as Date }, TypeError],
    ] as const) {
      const children = [valid, { name: "invalid", type: "checked-child", payload: null, options }];
      await expect(
        countedQueue.createChildren(parent!, "checked-parent-worker", children),
      ).rejects.toThrow(error);
      await expect(
        countedQueue.createChildrenAll(parent!, "checked-parent-worker", children),
      ).rejects.toThrow(error);
    }
    await expect(
      countedQueue.createChild(parent!, "checked-parent-worker", "one", "checked-child", null, {
        maxAttempts: 101,
      }),
    ).rejects.toThrow("maxAttempts must be an integer between 1 and 100, or 0 for the default");
    expect(queryCount).toBe(0);
  });

  it("checks every child option of a set before the handler reads the queue tier", async () => {
    const task = { id: "00000000-0000-4000-8000-000000001883", queue: "default" } as ClaimedTask;
    // The tier read can query PostgreSQL, so the option check must run before it.
    const context = createHandlerContext(
      {} as WorkerQueueApi,
      "worker",
      task,
      {} as TaskAttempt,
      () => Promise.reject(new Error("the tier read must not run")),
    );
    const children = [
      { name: "valid", type: "checked-child", payload: null },
      { name: "invalid", type: "checked-child", payload: null, options: { maxAttempts: 101 } },
    ];
    const message = "maxAttempts must be an integer between 1 and 100, or 0 for the default";
    await expect(context.runChildren(children)).rejects.toThrow(message);
    await expect(context.runChildrenAll(children)).rejects.toThrow(message);
    const nullRunAt = [
      { name: "valid", type: "checked-child", payload: null },
      {
        name: "invalid",
        type: "checked-child",
        payload: null,
        options: { runAt: null as unknown as Date },
      },
    ];
    await expect(context.runChildren(nullRunAt)).rejects.toThrow(TypeError);
  });

  it.each([
    [false, {}],
    [true, {}],
    [false, { queue: "" }],
    [true, { queue: "" }],
  ] as const)(
    "keeps the stored queue on child replay (set=%s, options=%j)",
    async (set, queueOption) => {
      // An earlier SDK put a child with no queue on the queue `default`.
      const parentQueue = `legacy-child-parents-${set}`;
      const parentId = await queue.enqueue("legacy-child-parent", null, { queue: parentQueue });
      const parent = await queue.claim("legacy-parent-worker", { queue: parentQueue });
      const stored = { queue: "default", maxAttempts: 1 };
      if (set) {
        await queue.createChildren(parent!, "legacy-parent-worker", [
          { name: "charge", type: "legacy-child", payload: null, options: stored },
        ]);
      } else {
        await queue.createChild(
          parent!,
          "legacy-parent-worker",
          "charge",
          "legacy-child",
          null,
          stored,
        );
      }
      const child = await queue.claim("legacy-child-worker", { queue: "default" });
      expect(await queue.complete(child!, "legacy-child-worker", { receipt: 1 })).toBe(true);

      const worker = new Worker(queue, { queue: parentQueue, workerName: "legacy-parent-worker" });
      worker.handle("legacy-child-parent", async (_payload, context) => {
        // The replay names no queue. It keeps the queue of the stored child.
        const options = { maxAttempts: 1, ...queueOption };
        if (set) {
          return context.runChildren([
            { name: "charge", type: "legacy-child", payload: null, options },
          ]);
        }
        return context.runChild("charge", "legacy-child", null, options);
      });
      expect(await worker.runOnce()).toBe(true);
      await expect(admin.getTask(parentId)).resolves.toMatchObject({
        state: "succeeded",
        result: set ? { charge: { status: "succeeded", result: { receipt: 1 } } } : { receipt: 1 },
      });
    },
  );

  it.each([
    ["failed", "failed"],
    ["canceled", "canceled"],
  ] as const)("makes a fan-out parent %s when one child is %s", async (childState, parentState) => {
    const parentId = await queue.enqueue(`partial-${childState}-parent`, null);
    const parent = await queue.claim(`partial-${childState}-parent-worker`);
    const created = await queue.createChildrenAll(parent!, `partial-${childState}-parent-worker`, [
      { name: "accepted", type: "partial-child", payload: null, options: { maxAttempts: 1 } },
      { name: "rejected", type: "partial-child", payload: null, options: { maxAttempts: 1 } },
    ]);
    expect(created.status).toBe("created");
    const first = await queue.claim("partial-child-worker");
    expect(await queue.complete(first!, "partial-child-worker", { value: "ok" })).toBe(true);
    const second = await queue.claim("partial-child-worker");
    let childOutcome: string;
    if (childState === "failed") {
      childOutcome = await queue.fail(second!, "partial-child-worker", new Error("rejected"));
    } else {
      const request = await queue.cancel(second!.id);
      const acknowledged = await queue.acknowledgeCancel(second!, "partial-child-worker");
      if (request.status !== "cancel_requested" || !acknowledged) {
        throw new Error("active child cancellation was not acknowledged");
      }
      childOutcome = "canceled";
    }
    expect(childOutcome).toBe(childState);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: parentState });
  });

  it("reuses one joined fan-out across retries and ignores duplicate wakeups", async () => {
    const parentId = await queue.enqueue("retrying-fan-out-parent", null, {
      queue: "retrying-fan-out-parents",
      maxAttempts: 2,
    });
    let joinedAttempts = 0;
    const worker = new Worker(queue, {
      queue: "retrying-fan-out-parents",
      workerName: "retrying-fan-out-worker",
      retryDelayMs: 0,
    });
    worker.handle("retrying-fan-out-parent", async (_payload, context) => {
      const results = await context.runChildren<{ child: { value: number } }>([
        { name: "child", type: "retrying-fan-out-child", payload: null },
      ]);
      joinedAttempts += 1;
      if (joinedAttempts === 1) throw new Error("retry after join");
      return results;
    });

    expect(await worker.runOnce()).toBe(true);
    const child = await queue.claim("retrying-fan-out-child-worker", {
      queue: "retrying-fan-out-parents",
    });
    expect(await queue.complete(child!, "retrying-fan-out-child-worker", { value: 7 })).toBe(true);
    await expect(
      pool.query(`SELECT workhorse.release_dependents_v1($1::uuid) AS count`, [child!.id]),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "succeeded",
      result: { child: { status: "succeeded", result: { value: 7 } } },
    });
    const timeline = await admin.getTaskTimeline(parentId, { limit: 100 });
    expect(
      timeline.items.filter(
        (item) => item.kind === "event" && item.eventType === "children_joined",
      ),
    ).toHaveLength(1);
  });

  it("does not replay a one-child set through the single-child contract", async () => {
    const parentId = await queue.enqueue("one-child-set-parent", null);
    const parent = await queue.claim("one-child-set-parent-worker");
    const created = await queue.createChildren(parent!, "one-child-set-parent-worker", [
      { name: "child", type: "one-child-set-child", payload: null },
    ]);
    expect(created.status).toBe("created");
    const child = await queue.claim("one-child-set-child-worker");
    expect(await queue.complete(child!, "one-child-set-child-worker", { value: 1 })).toBe(true);
    const resumed = await queue.claim("one-child-set-parent-worker");

    await expect(
      queue.createChildren(resumed!, "one-child-set-parent-worker", []),
    ).rejects.toMatchObject({ name: "ChildConflictError", parentTaskId: parentId });
    await expect(
      queue.createChild(
        resumed!,
        "one-child-set-parent-worker",
        "child",
        "one-child-set-child",
        null,
      ),
    ).rejects.toMatchObject({ name: "ChildLimitExceededError", parentTaskId: parentId });

    const singleParentId = await queue.enqueue("single-contract-parent", null);
    const singleParent = await queue.claim("single-contract-parent-worker");
    const single = await queue.createChild(
      singleParent!,
      "single-contract-parent-worker",
      "child",
      "single-contract-child",
      null,
    );
    const singleChild = await queue.claim("single-contract-child-worker");
    expect(await queue.complete(singleChild!, "single-contract-child-worker", { value: 1 })).toBe(
      true,
    );
    const resumedSingle = await queue.claim("single-contract-parent-worker");
    await expect(
      queue.createChildren(resumedSingle!, "single-contract-parent-worker", [
        { name: "child", type: "single-contract-child", payload: null },
      ]),
    ).rejects.toMatchObject({ name: "ChildConflictError", parentTaskId: singleParentId });
    expect(single.status).toBe("created");
  });

  it("replays a settled child set for a parent that had its own prerequisite", async () => {
    const prerequisiteId = await queue.enqueue("child-parent-prerequisite", null);
    const parentId = await queue.enqueue("dependent-child-parent", null, {
      dependencies: {
        prerequisiteTaskIds: [prerequisiteId],
        onSuccess: "release",
        onFailure: "fail",
        onCancellation: "cancel",
      },
    });
    const prerequisite = await queue.claim("child-parent-prerequisite-worker");
    expect(await queue.complete(prerequisite!, "child-parent-prerequisite-worker", null)).toBe(
      true,
    );
    const parent = await queue.claim("dependent-child-parent-worker");
    expect(parent?.id).toBe(parentId);
    const request = [{ name: "child", type: "dependent-parent-child", payload: null }] as const;
    expect(
      await queue.createChildren(parent!, "dependent-child-parent-worker", request),
    ).toMatchObject({ status: "created" });
    const child = await queue.claim("dependent-parent-child-worker");
    expect(await queue.complete(child!, "dependent-parent-child-worker", { value: 1 })).toBe(true);
    const resumed = await queue.claim("dependent-child-parent-worker");
    await expect(
      queue.createChildren<{ child: { value: number } }>(
        resumed!,
        "dependent-child-parent-worker",
        request,
      ),
    ).resolves.toMatchObject({
      status: "completed",
      results: { child: { status: "succeeded", result: { value: 1 } } },
    });
  });

  it("attributes a late fan-out failure to the child that failed", async () => {
    const parentId = await queue.enqueue("late-failure-parent", null);
    const parent = await queue.claim("late-failure-parent-worker");
    const created = await queue.createChildrenAll(parent!, "late-failure-parent-worker", [
      { name: "rejected", type: "late-failure-child", payload: null, options: { maxAttempts: 1 } },
      { name: "accepted", type: "late-failure-child", payload: null, options: { maxAttempts: 1 } },
    ]);
    if (created.status !== "created") throw new Error("fan-out was not created");
    const rejected = await queue.claim("late-failure-child-worker");
    expect(await queue.fail(rejected!, "late-failure-child-worker", new Error("rejected"))).toBe(
      "failed",
    );
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "blocked" });
    const accepted = await queue.claim("late-failure-child-worker");
    expect(await queue.complete(accepted!, "late-failure-child-worker", null)).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "failed",
      error: {
        prerequisite_task_id: rejected!.id,
        prerequisite_state: "failed",
        policy_action: "fail",
      },
    });
  });

  it("bounds child count and aggregate joined result size", async () => {
    const oneByteQueue = new Queue(pool, "default", { defaultMaxResultBytes: 1 });
    const oneByteParentId = await oneByteQueue.enqueue("one-byte-empty-parent", null);
    const oneByteParent = await oneByteQueue.claim("one-byte-empty-parent-worker");
    await expect(
      oneByteQueue.createChildren(oneByteParent!, "one-byte-empty-parent-worker", []),
    ).rejects.toMatchObject({
      name: "ChildResultLimitExceededError",
      parentTaskId: oneByteParentId,
      resultBytes: 2,
      resultLimitBytes: 1,
    });

    const limitedQueue = new Queue(pool, "default", { defaultMaxResultBytes: 32 });
    const parentId = await limitedQueue.enqueue("limited-fan-out-parent", null);
    const parent = await limitedQueue.claim("limited-fan-out-parent-worker");
    await expect(
      limitedQueue.createChildren(
        parent!,
        "limited-fan-out-parent-worker",
        Array.from({ length: 101 }, (_, index) => ({
          name: `child-${index}`,
          type: "limited-child",
          payload: null,
        })),
      ),
    ).rejects.toMatchObject({ name: "ChildLimitExceededError", parentTaskId: parentId });

    const created = await limitedQueue.createChildren(parent!, "limited-fan-out-parent-worker", [
      { name: "first", type: "limited-child", payload: null },
      { name: "second", type: "limited-child", payload: null },
    ]);
    expect(created.status).toBe("created");
    for (let index = 0; index < 2; index += 1) {
      const child = await limitedQueue.claim("limited-child-worker");
      expect(await limitedQueue.complete(child!, "limited-child-worker", "1234567890")).toBe(true);
    }
    const resumed = await limitedQueue.claim("limited-fan-out-parent-worker");
    await expect(
      limitedQueue.createChildren(resumed!, "limited-fan-out-parent-worker", [
        { name: "first", type: "limited-child", payload: null },
        { name: "second", type: "limited-child", payload: null },
      ]),
    ).rejects.toMatchObject({
      name: "ChildResultLimitExceededError",
      parentTaskId: parentId,
      resultLimitBytes: 32,
    });
  });

  it("releases parent policy capacity and admits children under their own policy", async () => {
    await queue.syncConcurrencyPolicies("child-policy-test", [
      { queue: "policy-parents", maxActive: 1 },
      { queue: "policy-children", maxActive: 1 },
    ]);
    await queue.syncRateLimitPolicies("child-policy-test", [
      {
        queue: "policy-rate-children",
        rate: { limit: 1, intervalMs: 60_000, burst: 1 },
      },
    ]);
    const parentId = await queue.enqueue("policy-parent", null, { queue: "policy-parents" });
    const siblingId = await queue.enqueue("policy-sibling", null, { queue: "policy-parents" });
    const parent = await queue.claim("policy-parent-worker", { queue: "policy-parents" });
    expect(parent?.id).toBe(parentId);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const transactionalQueue = new Queue(client);
      await transactionalQueue.createChildren(parent!, "policy-parent-worker", [
        { name: "rolled-back", type: "policy-child", payload: null },
      ]);
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
    await expect(
      queue.claim("policy-sibling-worker", { queue: "policy-parents" }),
    ).resolves.toBeNull();

    await queue.createChildren(parent!, "policy-parent-worker", [
      { name: "first", type: "policy-child", payload: null, options: { queue: "policy-children" } },
      {
        name: "second",
        type: "policy-child",
        payload: null,
        options: { queue: "policy-children" },
      },
      {
        name: "rate-first",
        type: "policy-child",
        payload: null,
        options: { queue: "policy-rate-children" },
      },
      {
        name: "rate-second",
        type: "policy-child",
        payload: null,
        options: { queue: "policy-rate-children" },
      },
    ]);
    await expect(
      queue.claim("policy-sibling-worker", { queue: "policy-parents" }),
    ).resolves.toMatchObject({
      id: siblingId,
    });
    const first = await queue.claim("policy-child-worker", { queue: "policy-children" });
    expect(first).not.toBeNull();
    await expect(
      queue.claim("other-policy-child-worker", { queue: "policy-children" }),
    ).resolves.toBeNull();
    expect(await queue.complete(first!, "policy-child-worker", null)).toBe(true);
    await expect(
      queue.claim("policy-child-worker", { queue: "policy-children" }),
    ).resolves.not.toBeNull();
    const rateFirst = await queue.claim("policy-rate-child-worker", {
      queue: "policy-rate-children",
    });
    expect(rateFirst).not.toBeNull();
    expect(await queue.complete(rateFirst!, "policy-rate-child-worker", null)).toBe(true);
    await expect(
      queue.claim("policy-rate-child-worker", { queue: "policy-rate-children" }),
    ).resolves.toBeNull();
  });

  it("settles a parent whose single child passed its deadline at creation", async () => {
    const parentId = await queue.enqueue("expired-child-parent", null, {
      queue: "expired-child-parents",
    });
    const parent = await queue.claim("expired-child-worker", { queue: "expired-child-parents" });
    expect(parent?.id).toBe(parentId);

    const created = await queue.createChild(
      parent!,
      "expired-child-worker",
      "late",
      "expired-child",
      null,
      { queue: "expired-children", deadline: new Date(Date.now() - 60_000) },
    );

    expect(created.status).toBe("created");
    await expect(admin.getTask(created.child.childTaskId)).resolves.toMatchObject({
      state: "failed",
    });
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "failed" });
    expect(await readDependencyCounterDrift(pool)).toEqual([]);
  });

  it("counts a settled child set's expired children as already resolved", async () => {
    const parentId = await queue.enqueue("expired-set-parent", null, {
      queue: "expired-set-parents",
    });
    const worker = new Worker(queue, {
      queue: "expired-set-parents",
      workerName: "expired-set-worker",
    });
    const deadline = new Date(Date.now() - 60_000);
    let joined: unknown = null;
    worker.handle("expired-set-parent", async (_payload, context) => {
      joined = await context.runChildren([
        {
          name: "late",
          type: "expired-set-child",
          payload: null,
          options: { queue: "expired-set-children", deadline },
        },
        {
          name: "live",
          type: "expired-set-child",
          payload: null,
          options: { queue: "expired-set-children" },
        },
      ]);
      return null;
    });

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "blocked" });
    await expect(
      pool.query(`SELECT pending_prerequisites FROM workhorse.task_runtime WHERE task_id = $1`, [
        parentId,
      ]),
    ).resolves.toMatchObject({ rows: [{ pending_prerequisites: 1 }] });
    expect(await readDependencyCounterDrift(pool)).toEqual([]);

    const live = await queue.claim("expired-set-child-worker", { queue: "expired-set-children" });
    expect(await queue.complete(live!, "expired-set-child-worker", null)).toBe(true);
    expect(await worker.runOnce()).toBe(true);
    expect(joined).toMatchObject({
      late: { status: "failed" },
      live: { status: "succeeded", result: null },
    });
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "succeeded" });
  });

  it("releases a parent at once when every child in its set passed its deadline", async () => {
    const parentId = await queue.enqueue("expired-all-parent", null, {
      queue: "expired-all-parents",
    });
    const parent = await queue.claim("expired-all-worker", { queue: "expired-all-parents" });
    const deadline = new Date(Date.now() - 60_000);

    const created = await queue.createChildren(parent!, "expired-all-worker", [
      { name: "first", type: "expired-all-child", payload: null, options: { deadline } },
      { name: "second", type: "expired-all-child", payload: null, options: { deadline } },
    ]);

    expect(created.status).toBe("created");
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "ready" });
    expect(await readDependencyCounterDrift(pool)).toEqual([]);
  });

  it("repairs a parent left blocked on a child that was terminal at creation", async () => {
    const migrations = fileURLToPath(new URL("../../../sql/migrations/", import.meta.url));
    const before = await readFile(
      path.join(migrations, "0030-release-dependents-through-a-pending-prerequisite-counter.sql"),
      "utf8",
    );
    const start = before.indexOf("CREATE OR REPLACE FUNCTION workhorse.create_single_child_v1(");
    const end = before.indexOf("\n$$;", start) + "\n$$;".length;
    const repair = await readFile(
      path.join(migrations, "0032-a-child-terminal-at-creation-settles-its-parent.sql"),
      "utf8",
    );

    const parentId = await queue.enqueue("stuck-child-parent", null, {
      queue: "stuck-child-parents",
    });
    const parent = await queue.claim("stuck-child-worker", { queue: "stuck-child-parents" });
    // Reinstate the version-31 child path, which strands the parent this way.
    await pool.query(before.slice(start, end));
    try {
      // This rehearsal must call the retained v1 path whose historical definition was restored.
      await pool.query(
        "SELECT * FROM workhorse.create_child_v1($1::uuid, $2, $3::bigint, $4, $5::jsonb)",
        [
          parent!.id,
          "stuck-child-worker",
          parent!.fenceToken.toString(),
          "late",
          JSON.stringify({
            queue: "stuck-children",
            type: "stuck-child",
            payload: null,
            deadline: new Date(Date.now() - 60_000).toISOString(),
          }),
        ],
      );
      await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "blocked" });
      await expect(
        pool.query(`SELECT pending_prerequisites FROM workhorse.task_runtime WHERE task_id = $1`, [
          parentId,
        ]),
      ).resolves.toMatchObject({ rows: [{ pending_prerequisites: 1 }] });
    } finally {
      await pool.query(repair);
    }

    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "failed" });
    expect(await readDependencyCounterDrift(pool)).toEqual([]);
  });

  it("creates one linked child and suspends its active parent atomically", async () => {
    const parentId = await queue.enqueue("parent", { orderId: "order-1" });
    const parent = await queue.claim("parent-worker");
    expect(parent?.id).toBe(parentId);

    const created = await queue.createChild(parent!, "parent-worker", "charge", "charge-card", {
      amount: 42,
    });

    expect(created).toMatchObject({
      status: "created",
      child: {
        parentTaskId: parentId,
        name: "charge",
        type: "charge-card",
        result: null,
      },
    });
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "blocked",
      childTaskIds: [created.child.childTaskId],
      parentTaskId: null,
    });
    await expect(
      pool.query(
        `SELECT pending_prerequisites, dependency_rejected
           FROM workhorse.task_runtime WHERE task_id = $1`,
        [parentId],
      ),
    ).resolves.toMatchObject({ rows: [{ pending_prerequisites: 1, dependency_rejected: false }] });
    expect(await readDependencyCounterDrift(pool)).toEqual([]);
    await expect(admin.getTask(created.child.childTaskId)).resolves.toMatchObject({
      state: "ready",
      childTaskIds: [],
      parentTaskId: parentId,
    });
    await expect(admin.getChildLineage(parentId)).resolves.toMatchObject({
      records: [
        expect.objectContaining({
          parentTaskId: parentId,
          childTaskId: created.child.childTaskId,
          name: "charge",
        }),
      ],
      truncated: false,
    });
    const listed = await admin.listTasks({ states: ["blocked", "ready"] });
    expect(listed.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: parentId, childTaskIds: [created.child.childTaskId] }),
        expect.objectContaining({ id: created.child.childTaskId, parentTaskId: parentId }),
      ]),
    );
    await expect(
      readDashboardTaskDetail(dashboardDatabase(pool), created.child.childTaskId),
    ).resolves.toMatchObject({
      childLineage: {
        records: [
          expect.objectContaining({
            parentTaskId: parentId,
            childTaskId: created.child.childTaskId,
          }),
        ],
        truncated: false,
      },
    });
  });

  it("replays a handler after child success and joins the retained result", async () => {
    const parentId = await queue.enqueue("checkout", { orderId: "order-2" }, { queue: "parents" });
    let activations = 0;
    const worker = new Worker(queue, { queue: "parents", workerName: "joining-parent-worker" });
    worker.handle("checkout", async (_payload, context) => {
      activations += 1;
      const charge = await context.runChild<{ amount: number }, { receiptId: string }>(
        "charge",
        "charge-card",
        { amount: 42 },
        { queue: "children" },
      );
      return { receiptId: charge.receiptId };
    });

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "blocked" });
    const lineage = await admin.getChildLineage(parentId);
    const childId = lineage.records[0]!.childTaskId;
    const child = await queue.claim("child-worker", { queue: "children" });
    expect(child?.id).toBe(childId);
    expect(await queue.complete(child!, "child-worker", { receiptId: "receipt-1" })).toBe(true);

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "succeeded",
      result: { receiptId: "receipt-1" },
    });
    expect(activations).toBe(2);
    await expect(admin.getChildLineage(parentId)).resolves.toMatchObject({
      records: [expect.objectContaining({ joinedAt: expect.any(Date) })],
    });
    const timeline = await admin.getTaskTimeline(parentId, { limit: 100 });
    expect(timeline.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "event", eventType: "child_created" }),
        expect.objectContaining({ kind: "event", eventType: "child_joined" }),
      ]),
    );
  });

  it("rolls back the child, lineage, and parent suspension with a caller transaction", async () => {
    const parentId = await queue.enqueue("transactional-parent", null);
    const parent = await queue.claim("transactional-parent-worker");
    const client = await pool.connect();
    let rolledBackChildId: string;
    try {
      await client.query("BEGIN");
      const transactionalQueue = new Queue(client);
      const created = await transactionalQueue.createChild(
        parent!,
        "transactional-parent-worker",
        "only-child",
        "transactional-child",
        null,
      );
      rolledBackChildId = created.child.childTaskId;
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }

    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "active" });
    await expect(admin.getTask(rolledBackChildId!)).resolves.toBeNull();
    await expect(admin.getChildLineage(parentId)).resolves.toEqual({
      records: [],
      truncated: false,
    });
  });

  it("rejects a stale fence without creating a child", async () => {
    const parentId = await queue.enqueue("stale-parent", null, { maxAttempts: 2 });
    const stale = await queue.claim("stale-parent-worker", { leaseMs: 100 });
    await sleep(130);
    expect(await queue.recoverExpired(100, 0)).toBe(1);

    await expect(
      queue.createChild(stale!, "stale-parent-worker", "child", "stale-child", null),
    ).rejects.toMatchObject({ name: "ChildLeaseLostError", parentTaskId: parentId });
    await expect(admin.getChildLineage(parentId)).resolves.toEqual({
      records: [],
      truncated: false,
    });
  });

  it("rolls back child creation when the parent lease expires during the transition", async () => {
    const parentId = await queue.enqueue("expiring-transition-parent", null);
    const parent = await queue.claim("expiring-transition-worker", { leaseMs: 100 });
    await pool.query(`
      CREATE FUNCTION workhorse.test_delay_child_link() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_sleep(0.2);
        RETURN NEW;
      END
      $$;
      CREATE TRIGGER test_delay_child_link
      BEFORE INSERT ON workhorse.task_child
      FOR EACH ROW EXECUTE FUNCTION workhorse.test_delay_child_link()
    `);
    try {
      await expect(
        queue.createChild(parent!, "expiring-transition-worker", "child", "orphan-candidate", null),
      ).rejects.toMatchObject({ name: "ChildLeaseLostError", parentTaskId: parentId });
    } finally {
      await pool.query(`
        DROP TRIGGER test_delay_child_link ON workhorse.task_child;
        DROP FUNCTION workhorse.test_delay_child_link()
      `);
    }

    await expect(admin.getChildLineage(parentId)).resolves.toEqual({
      records: [],
      truncated: false,
    });
    const children = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM workhorse.task WHERE task_type = 'orphan-candidate'`,
    );
    expect(children.rows[0]?.count).toBe("0");
  });

  it("keeps a trace-less parent child request stable across active handler traces", async () => {
    const parentId = await queue.enqueue("trace-stable-parent", null);
    const firstParent = await queue.claim("trace-stable-worker");
    const created = await underTrace("11111111111111111111111111111111", "1111111111111111", () =>
      queue.createChild(firstParent!, "trace-stable-worker", "child", "trace-child", null),
    );
    const child = await queue.claim("trace-child-worker");
    expect(await queue.complete(child!, "trace-child-worker", { value: 1 })).toBe(true);
    const resumed = await queue.claim("trace-stable-worker");
    expect(resumed?.id).toBe(parentId);

    await expect(
      underTrace("22222222222222222222222222222222", "2222222222222222", () =>
        queue.createChild(resumed!, "trace-stable-worker", "child", "trace-child", null),
      ),
    ).resolves.toMatchObject({
      status: "completed",
      child: { childTaskId: created.child.childTaskId, result: { value: 1 } },
    });
  });

  it("preserves a child's scheduled run time", async () => {
    const parentId = await queue.enqueue("scheduled-child-parent", null);
    const parent = await queue.claim("scheduled-child-parent-worker");
    const runAt = new Date(Date.now() + 60_000);
    const created = await queue.createChild(
      parent!,
      "scheduled-child-parent-worker",
      "child",
      "scheduled-child",
      null,
      { runAt },
    );

    await expect(admin.getTask(created.child.childTaskId)).resolves.toMatchObject({
      state: "scheduled",
      runAt,
      parentTaskId: parentId,
    });
  });

  it("rejects concurrent child calls with the same name but different requests", async () => {
    const parentId = await queue.enqueue("concurrent-child-parent", null, {
      queue: "concurrent-child-parents",
    });
    let conflict: unknown;
    const worker = new Worker(queue, {
      queue: "concurrent-child-parents",
      workerName: "concurrent-child-parent-worker",
    });
    worker.handle("concurrent-child-parent", async (_payload, childContext) => {
      const first = childContext.runChild("child", "concurrent-child", { version: 1 });
      try {
        await childContext.runChild("child", "concurrent-child", { version: 2 });
      } catch (error) {
        conflict = error;
      }
      await first;
      return null;
    });

    expect(await worker.runOnce()).toBe(true);
    expect(conflict).toMatchObject({ name: "ChildConflictError", parentTaskId: parentId });
    await expect(admin.getChildLineage(parentId)).resolves.toMatchObject({
      records: [expect.objectContaining({ name: "child" })],
    });
  });

  it("completes a typed handler that does not create a child", async () => {
    const parentId = await queue.enqueue("no-child-parent", { value: 4 }, { queue: "no-child" });
    const worker = new Worker(queue, { queue: "no-child", workerName: "no-child-worker" });
    worker.handle<{ value: number }, { doubled: number }>("no-child-parent", async (payload) => ({
      doubled: payload.value * 2,
    }));

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "succeeded",
      result: { doubled: 8 },
      childTaskIds: [],
    });
    const timeline = await admin.getTaskTimeline(parentId, { limit: 100 });
    expect(timeline.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "event", eventType: "succeeded" })]),
    );
  });

  it("reuses one joined child across a parent retry", async () => {
    const parentId = await queue.enqueue("retrying-parent", null, {
      queue: "retrying-parents",
      maxAttempts: 2,
    });
    let joinedAttempts = 0;
    const worker = new Worker(queue, {
      queue: "retrying-parents",
      workerName: "retrying-parent-worker",
      retryDelayMs: 0,
    });
    worker.handle("retrying-parent", async (_payload, context) => {
      const result = await context.runChild<null, { value: number }>("one", "retry-child", null, {
        queue: "retry-children",
      });
      joinedAttempts += 1;
      if (joinedAttempts === 1) throw new Error("retry after join");
      return result;
    });

    expect(await worker.runOnce()).toBe(true);
    const childId = (await admin.getChildLineage(parentId)).records[0]!.childTaskId;
    const child = await queue.claim("retry-child-worker", { queue: "retry-children" });
    expect(await queue.complete(child!, "retry-child-worker", { value: 7 })).toBe(true);
    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "ready" });
    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "succeeded",
      result: { value: 7 },
    });
    expect(await admin.getChildLineage(parentId)).toMatchObject({
      records: [expect.objectContaining({ childTaskId: childId })],
    });
    const timeline = await admin.getTaskTimeline(parentId, { limit: 100 });
    expect(
      timeline.items.filter((item) => item.kind === "event" && item.eventType === "child_joined"),
    ).toHaveLength(1);
  });

  it("does not resurrect a canceled parent when its child later succeeds", async () => {
    const parentId = await queue.enqueue("cancel-parent", null);
    const parent = await queue.claim("cancel-parent-worker");
    const created = await queue.createChild(
      parent!,
      "cancel-parent-worker",
      "child",
      "cancel-child",
      null,
    );
    await expect(queue.cancel(parentId, { requestedBy: "operator" })).resolves.toMatchObject({
      status: "canceled",
    });
    const child = await queue.claim("cancel-child-worker");
    expect(child?.id).toBe(created.child.childTaskId);
    expect(await queue.complete(child!, "cancel-child-worker", null)).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "canceled" });
  });

  it("settles active-child cancellation once and leaves terminal descendants unchanged", async () => {
    const activeParentId = await queue.enqueue("active-cancel-parent", null);
    const activeParent = await queue.claim("active-cancel-parent-worker");
    const activeCreated = await queue.createChild(
      activeParent!,
      "active-cancel-parent-worker",
      "child",
      "active-cancel-child",
      null,
    );
    const activeChild = await queue.claim("active-cancel-child-worker");
    expect(activeChild?.id).toBe(activeCreated.child.childTaskId);

    await expect(queue.cancel(activeChild!.id, { requestedBy: "operator" })).resolves.toMatchObject(
      {
        status: "cancel_requested",
      },
    );
    await expect(admin.getTask(activeParentId)).resolves.toMatchObject({ state: "blocked" });
    expect(await queue.acknowledgeCancel(activeChild!, "active-cancel-child-worker")).toBe(true);
    await expect(admin.getTask(activeParentId)).resolves.toMatchObject({ state: "canceled" });

    const terminalParentId = await queue.enqueue("terminal-cancel-parent", null);
    const terminalParent = await queue.claim("terminal-cancel-parent-worker");
    const terminalCreated = await queue.createChild(
      terminalParent!,
      "terminal-cancel-parent-worker",
      "child",
      "terminal-cancel-child",
      null,
    );
    const terminalChild = await queue.claim("terminal-cancel-child-worker");
    expect(await queue.complete(terminalChild!, "terminal-cancel-child-worker", { value: 1 })).toBe(
      true,
    );
    await expect(
      queue.cancel(terminalCreated.child.childTaskId, { requestedBy: "operator" }),
    ).resolves.toMatchObject({ status: "already_terminal", state: "succeeded" });
    await expect(admin.getTask(terminalParentId)).resolves.toMatchObject({ state: "ready" });
  });

  it("retains a canceled parent while its child is live and later reclaims the expired tree", async () => {
    const parentId = await queue.enqueue("retained-cancel-parent", null);
    const parent = await queue.claim("retained-cancel-parent-worker");
    const created = await queue.createChild(
      parent!,
      "retained-cancel-parent-worker",
      "child",
      "retained-cancel-child",
      null,
    );
    await queue.cancel(parentId, { requestedBy: "operator" });
    const expiredAt = new Date("2020-01-01T00:00:00.000Z");
    await pool.query("UPDATE workhorse.task SET created_at = $2 WHERE id = ANY($1::uuid[])", [
      [parentId, created.child.childTaskId],
      expiredAt,
    ]);
    await pool.query(
      `UPDATE workhorse.task_outcome
          SET finished_at = $2, history_through_at = $2
        WHERE task_id = $1::uuid`,
      [parentId, expiredAt],
    );

    await expect(
      pool.query("SELECT workhorse.prune_terminal_tasks_v1($1, $1, $1, 100) AS count", [
        new Date("2021-01-01T00:00:00.000Z"),
      ]),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await expect(admin.getChildLineage(parentId)).resolves.toMatchObject({
      records: [expect.objectContaining({ childTaskId: created.child.childTaskId })],
    });

    expect((await queue.cancel(created.child.childTaskId)).status).toBe("canceled");
    await pool.query(
      `UPDATE workhorse.task_outcome
          SET finished_at = $2, history_through_at = $2
        WHERE task_id = $1::uuid`,
      [created.child.childTaskId, expiredAt],
    );
    await pool.query("DELETE FROM workhorse.task_event WHERE task_id = ANY($1::uuid[])", [
      [parentId, created.child.childTaskId],
    ]);
    await pool.query("DELETE FROM workhorse.attempt_history WHERE task_id = ANY($1::uuid[])", [
      [parentId, created.child.childTaskId],
    ]);
    const firstPass = await pool.query<{ count: number }>(
      "SELECT workhorse.prune_terminal_tasks_v1($1, $1, $1, 100) AS count",
      [new Date("2021-01-01T00:00:00.000Z")],
    );
    const secondPass = await pool.query<{ count: number }>(
      "SELECT workhorse.prune_terminal_tasks_v1($1, $1, $1, 100) AS count",
      [new Date("2021-01-01T00:00:00.000Z")],
    );
    expect(firstPass.rows[0]!.count + secondPass.rows[0]!.count).toBe(2);
    await expect(admin.getTask(parentId)).resolves.toBeNull();
    await expect(admin.getTask(created.child.childTaskId)).resolves.toBeNull();
  });

  it("redrives a failed parent into a fresh identity without rewriting its child tree", async () => {
    const parentId = await queue.enqueue("redriven-child-parent", null, { maxAttempts: 1 });
    const parent = await queue.claim("redriven-child-parent-worker");
    const created = await queue.createChild(
      parent!,
      "redriven-child-parent-worker",
      "child",
      "redriven-child",
      null,
      { maxAttempts: 1 },
    );
    const child = await queue.claim("redriven-child-worker");
    expect(await queue.fail(child!, "redriven-child-worker", new Error("child failed"))).toBe(
      "failed",
    );
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "failed" });

    const redrive = await admin.redrive(parentId, {
      actor: "operator",
      reason: "child dependency repaired",
      requestId: `child-parent-redrive-${parentId}`,
    });
    expect(redrive.status).toBe("redriven");
    const targetId = redrive.targetTaskId!;
    await expect(admin.getChildLineage(parentId)).resolves.toMatchObject({
      records: [expect.objectContaining({ childTaskId: created.child.childTaskId })],
    });
    await expect(admin.getChildLineage(targetId)).resolves.toEqual({
      records: [],
      truncated: false,
    });
    await expect(admin.getRedriveLineage(parentId)).resolves.toMatchObject({
      records: [expect.objectContaining({ sourceTaskId: parentId, targetTaskId: targetId })],
      truncated: false,
    });
    await expect(readDashboardTaskDetail(dashboardDatabase(pool), parentId)).resolves.toMatchObject(
      {
        childLineage: {
          records: [expect.objectContaining({ childTaskId: created.child.childTaskId })],
        },
        redriveLineage: {
          records: [expect.objectContaining({ sourceTaskId: parentId, targetTaskId: targetId })],
          truncated: false,
        },
      },
    );
    await expect(readDashboardTaskDetail(dashboardDatabase(pool), targetId)).resolves.toMatchObject(
      {
        childLineage: { records: [], truncated: false },
        redriveLineage: {
          records: [expect.objectContaining({ sourceTaskId: parentId, targetTaskId: targetId })],
          truncated: false,
        },
      },
    );
  });

  it("returns complete dashboard lineage for a child that owns a full child set", async () => {
    const rootId = await queue.enqueue("lineage-root", null);
    const root = await queue.claim("lineage-root-worker");
    const middleResult = await queue.createChild(
      root!,
      "lineage-root-worker",
      "middle",
      "lineage-middle",
      null,
    );
    const middle = await queue.claim("lineage-middle-worker");
    expect(middle?.id).toBe(middleResult.child.childTaskId);
    await queue.createChildren(
      middle!,
      "lineage-middle-worker",
      Array.from({ length: 100 }, (_, index) => ({
        name: `leaf-${index}`,
        type: "lineage-leaf",
        payload: { index },
      })),
    );

    const detail = await readDashboardTaskDetail(
      dashboardDatabase(pool),
      middleResult.child.childTaskId,
    );
    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      childLineage: {
        records: expect.arrayContaining([
          expect.objectContaining({
            parentTaskId: rootId,
            childTaskId: middleResult.child.childTaskId,
          }),
        ]),
        truncated: false,
      },
    });
    expect(detail?.childLineage.records).toHaveLength(101);
  });

  it("reports bounded child pressure and retained failure evidence by parent queue", async () => {
    const parentId = await queue.enqueue("observed-child-parent", null, {
      queue: "observed-parents",
    });
    const parent = await queue.claim("observed-child-parent-worker", {
      queue: "observed-parents",
    });
    await queue.createChildrenAll(parent!, "observed-child-parent-worker", [
      { name: "success", type: "observed-child", payload: null, options: { maxAttempts: 1 } },
      { name: "failure", type: "observed-child", payload: null, options: { maxAttempts: 1 } },
    ]);
    await expect(queue.health()).resolves.toMatchObject({
      children: {
        waitingParents: 1,
        pendingChildren: 2,
        unjoinedResults: 0,
        failedParents: 0,
        canceledParents: 0,
        capped: false,
      },
    });

    const first = await queue.claim("observed-child-worker", { queue: "observed-parents" });
    expect(await queue.complete(first!, "observed-child-worker", { value: 1 })).toBe(true);
    const second = await queue.claim("observed-child-worker", { queue: "observed-parents" });
    expect(await queue.fail(second!, "observed-child-worker", new Error("failed"))).toBe("failed");
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: "failed" });
    await expect(queue.health()).resolves.toMatchObject({
      children: {
        waitingParents: 0,
        pendingChildren: 0,
        unjoinedResults: 1,
        failedParents: 1,
        canceledParents: 0,
        capped: false,
      },
    });
    await expect(queue.queueMetricSnapshot()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          queue: "observed-parents",
          childWaitingParents: 0,
          childPendingChildren: 0,
          childUnjoinedResults: 1,
          childFailedParents: 1,
          childCanceledParents: 0,
          childCountsCapped: false,
        }),
      ]),
    );
  });

  it("replays the same child and rejects changed or second-child requests", async () => {
    const parentId = await queue.enqueue("duplicate-parent", null);
    const firstParent = await queue.claim("duplicate-parent-worker");
    const created = await queue.createChild(
      firstParent!,
      "duplicate-parent-worker",
      "only",
      "duplicate-child",
      { value: 1 },
    );
    const child = await queue.claim("duplicate-child-worker");
    expect(await queue.complete(child!, "duplicate-child-worker", { answer: 1 })).toBe(true);
    const resumed = await queue.claim("duplicate-parent-worker");
    expect(resumed?.id).toBe(parentId);

    await expect(
      queue.createChild(resumed!, "duplicate-parent-worker", "only", "duplicate-child", {
        value: 1,
      }),
    ).resolves.toMatchObject({
      status: "completed",
      child: { childTaskId: created.child.childTaskId, result: { answer: 1 } },
    });
    await expect(
      queue.createChild(resumed!, "duplicate-parent-worker", "only", "duplicate-child", {
        value: 2,
      }),
    ).rejects.toMatchObject({ name: "ChildConflictError" });
    await expect(
      queue.createChild(resumed!, "duplicate-parent-worker", "second", "duplicate-child", {
        value: 1,
      }),
    ).rejects.toMatchObject({ name: "ChildLimitExceededError" });
    expect((await admin.getChildLineage(parentId)).records).toHaveLength(1);
  });

  it.each([
    ["failed", "failed"],
    ["canceled", "canceled"],
  ] as const)("makes the parent %s when its child is %s", async (childState, parentState) => {
    const parentId = await queue.enqueue(`${childState}-child-parent`, null);
    const parent = await queue.claim(`${childState}-child-parent-worker`);
    const created = await queue.createChild(
      parent!,
      `${childState}-child-parent-worker`,
      "child",
      `${childState}-child`,
      null,
      { maxAttempts: 1 },
    );

    let childOutcome: string;
    if (childState === "failed") {
      const child = await queue.claim("failing-child-worker");
      childOutcome = await queue.fail(child!, "failing-child-worker", new Error("child failed"));
    } else {
      childOutcome = (await queue.cancel(created.child.childTaskId)).status;
    }
    expect(childOutcome).toBe(childState);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({ state: parentState });
    await expect(admin.getChildLineage(parentId)).resolves.toMatchObject({
      records: [expect.objectContaining({ outcomeState: childState, error: expect.anything() })],
    });
    await expect(readDashboardTaskDetail(dashboardDatabase(pool), parentId)).resolves.toMatchObject(
      {
        childLineage: {
          records: [
            expect.objectContaining({ outcomeState: childState, error: expect.anything() }),
          ],
        },
      },
    );
  });
});

const set = (name: string, payload: number) =>
  JSON.stringify([
    { name, request: { queue: "agent-tools", type: "tool", payload: { q: payload } } },
  ]);
const createChildren = async (
  version: 1 | 2,
  parent: ClaimedTask,
  children: string,
): Promise<string> => {
  const { rows } = await pool.query<{ status: string }>(
    `SELECT status FROM workhorse.create_children_v${version}($1, $2, $3, $4::jsonb, 'settled')`,
    [parent.id, "agent-worker", parent.fenceToken.toString(), children],
  );
  return rows[0]!.status;
};
const completeTool = async () => {
  const child = (await queue.claim("tool-worker", { queue: "agent-tools" }))!;
  expect(await queue.complete(child, "tool-worker", { answer: 42 })).toBe(true);
};

// A second child set was a terminal replay conflict before create_children_v2 named it a limit,
// so it stays terminal. Each other child limit refusal follows the retry policy.
const runParent = async (
  shape: "second-set" | "second-single" | "large-set" | "changed-set",
): Promise<{ state: string; attempt: number; name: unknown }> => {
  const queueName = `${shape}-parents`;
  const parentId = await queue.enqueue("agent.loop", null, { queue: queueName, maxAttempts: 5 });
  let payload = 1;
  const worker = new Worker(queue, { queue: queueName, workerName: `${shape}-worker` });
  worker.handle("agent.loop", async (_payload, context) => {
    const options = { queue: "agent-tools" };
    const tool = (name: string, value: number) => ({ name, type: "tool", payload: value, options });
    if (shape === "large-set") {
      await context.runChildren(Array.from({ length: 101 }, (_, index) => tool(`t${index}`, 1)));
    } else if (shape === "second-single") {
      await context.runChild("research", "tool", 1, options);
      await context.runChild("calculate", "tool", 2, options);
    } else {
      await context.runChildren([tool("research", payload)]);
      if (shape === "second-set") await context.runChildren([tool("calculate", 2)]);
    }
    return null;
  });
  expect(await worker.runOnce()).toBe(true);
  if (shape !== "large-set") {
    await completeTool();
    if (shape === "changed-set") payload = 2;
    expect(await worker.runOnce()).toBe(true);
  }
  const task = (await admin.getTask(parentId))!;
  return {
    state: task.state,
    attempt: task.currentAttempt,
    name: (task.error as { name?: unknown } | null)?.name,
  };
};

describe("a second child set in one activation", () => {
  it("ends the parent at attempt 1 with the limit error for a second child set", async () => {
    await expect(runParent("second-set")).resolves.toEqual({
      state: "failed",
      attempt: 1,
      name: "ChildLimitExceededError",
    });
  });

  // A handler replays the same child calls on each attempt, so a retry gets the same refusal
  // (SM-2025).
  it("ends the parent at attempt 1 for a second single child and a set with too many children", async () => {
    for (const shape of ["second-single", "large-set"] as const) {
      await expect(runParent(shape)).resolves.toEqual({
        state: "failed",
        attempt: 1,
        name: "ChildLimitExceededError",
      });
    }
  });

  it("ends the parent at attempt 1 with the conflict error for a changed set", async () => {
    await expect(runParent("changed-set")).resolves.toEqual({
      state: "failed",
      attempt: 1,
      name: "ChildConflictError",
    });
  });

  it("answers limit_exceeded after the activation joins the first set", async () => {
    await queue.enqueue("agent.loop", null, { queue: "agent-loops" });
    const first = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    await expect(createChildren(2, first, set("research", 1))).resolves.toBe("created");
    await completeTool();

    const joined = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    await expect(createChildren(2, joined, set("research", 1))).resolves.toBe("completed");
    await expect(createChildren(2, joined, set("calculate", 2))).resolves.toBe("limit_exceeded");
    await expect(createChildren(2, joined, "[]")).resolves.toBe("limit_exceeded");
    // The stored names with a changed request are a replay conflict, so an SDK can replay the set
    // under the stored contract versions.
    await expect(createChildren(2, joined, set("research", 2))).resolves.toBe("conflict");
    // create_children_v1 keeps its answer.
    await expect(createChildren(1, joined, set("calculate", 2))).resolves.toBe("conflict");
    // The same set in the same activation still joins.
    await expect(createChildren(2, joined, set("research", 1))).resolves.toBe("completed");
  });

  it("answers limit_exceeded for a set after a single child in the same activation", async () => {
    await queue.enqueue("agent.loop", null, { queue: "agent-loops" });
    const first = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    await pool.query("SELECT * FROM workhorse.create_child_v2($1, $2, $3, 'research', $4::jsonb)", [
      first.id,
      "agent-worker",
      first.fenceToken.toString(),
      JSON.stringify({ queue: "agent-tools", type: "tool", payload: { q: 1 } }),
    ]);
    await completeTool();
    const joined = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    await pool.query("SELECT * FROM workhorse.create_child_v2($1, $2, $3, 'research', $4::jsonb)", [
      joined.id,
      "agent-worker",
      joined.fenceToken.toString(),
      JSON.stringify({ queue: "agent-tools", type: "tool", payload: { q: 1 } }),
    ]);
    await expect(createChildren(2, joined, set("calculate", 2))).resolves.toBe("limit_exceeded");
    await expect(createChildren(1, joined, set("calculate", 2))).resolves.toBe("conflict");
  });

  it("joins the same set in a later activation and starts a redrive with no edges", async () => {
    const parentId = await queue.enqueue("agent.loop", null, {
      queue: "agent-loops",
      maxAttempts: 1,
    });
    const first = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    await expect(createChildren(2, first, set("research", 1))).resolves.toBe("created");
    await completeTool();
    // The parent joins in a later activation, then the activation after it joins again.
    const joined = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    await expect(createChildren(2, joined, set("research", 1))).resolves.toBe("completed");
    await pool.query("SELECT workhorse.release_owned_v1($1, $2, $3)", [
      joined.id,
      "agent-worker",
      joined.fenceToken.toString(),
    ]);
    const later = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    expect(later.fenceToken).not.toBe(joined.fenceToken);
    await expect(createChildren(2, later, set("research", 1))).resolves.toBe("completed");
    await expect(createChildren(2, later, set("calculate", 2))).resolves.toBe("limit_exceeded");
    await pool.query("SELECT workhorse.fail_v1($1, $2, $3, $4::jsonb, -1)", [
      later.id,
      "agent-worker",
      later.fenceToken.toString(),
      JSON.stringify({ name: "ChildLimitExceededError", message: "second set" }),
    ]);

    // A redrive is a new task, so it has no child edge and no fence of the old activations.
    const redrive = await admin.redrive(parentId, {
      actor: "integration-test",
      reason: "redrive the loop",
      requestId: `child-set-redrive-${parentId}`,
    });
    expect(redrive.status).toBe("redriven");
    const target = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    expect(target.id).toBe(redrive.targetTaskId);
    await expect(createChildren(2, target, set("calculate", 2))).resolves.toBe("created");
  });

  it("still answers conflict for a changed set in another activation", async () => {
    await queue.enqueue("agent.loop", null, { queue: "agent-loops" });
    const first = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    // A set that v1 created has no recorded fence, as on a database before this release.
    await expect(createChildren(1, first, set("research", 1))).resolves.toBe("created");
    await completeTool();
    const joined = (await queue.claim("agent-worker", { queue: "agent-loops" }))!;
    // The handler code changed before this activation, so it never asked for the first set.
    await expect(createChildren(2, joined, set("research", 2))).resolves.toBe("conflict");
    await expect(createChildren(2, joined, set("calculate", 2))).resolves.toBe("conflict");
    // A join through v2 records this activation.
    await expect(createChildren(2, joined, set("research", 1))).resolves.toBe("completed");
    await expect(createChildren(2, joined, set("calculate", 2))).resolves.toBe("limit_exceeded");
  });
});

// A durable child stores the request as the caller sent it, and a replay compares the same request
// with it. The enqueue copies the queue default into the child task, not into the stored request,
// so a later change of the default does not make a replay conflict (ADR 0130).
describe("durable child replay with a queue default retry policy", () => {
  it.each(["single", "set"] as const)(
    "replays a %s child after its queue default changes and keeps the first default",
    async (shape) => {
      const queues = childReplayQueues(`child-default-${shape}`);
      const replay: ChildReplayCase = {
        shape,
        ...queues,
        request: { queue: queues.childQueue, type: "test", payload: {} },
      };
      const first = { type: "fixed", delayMs: 5_000 } as const;
      await admin.setQueueRetryPolicy(queues.childQueue, first, {
        actor: "operator",
        reason: "first default",
        requestId: `first-${shape}`,
      });
      const created = await createAndCompleteChild(pool, replay);
      await expect(storedChildPolicy(pool, created.childId)).resolves.toEqual(first);
      const stored = await pool.query<{ request_fingerprint: unknown }>(
        "SELECT request_fingerprint FROM workhorse.task_child WHERE child_task_id = $1",
        [created.childId],
      );
      expect(stored.rows).toEqual([{ request_fingerprint: replay.request }]);

      await admin.setQueueRetryPolicy(
        queues.childQueue,
        { type: "exponential", initialDelayMs: 1_000, multiplier: 2, maxDelayMs: 60_000 },
        { actor: "operator", reason: "second default", requestId: `second-${shape}` },
      );
      await expect(replayChild(pool, replay, created)).resolves.toEqual({
        status: "completed",
        result:
          shape === "single"
            ? { answer: "single" }
            : { status: "succeeded", result: { answer: "set" } },
      });
      await expect(storedChildPolicy(pool, created.childId)).resolves.toEqual(first);
    },
  );

  it.each(["single", "set"] as const)(
    "rejects a %s child request with exponential jitter and creates no child",
    async (shape) => {
      const queues = childReplayQueues(`child-jitter-${shape}`);
      const replay: ChildReplayCase = {
        shape,
        ...queues,
        request: {
          queue: queues.childQueue,
          type: "test",
          payload: {},
          retryPolicy: {
            type: "exponential",
            initialDelayMs: 1_000,
            multiplier: 2,
            maxDelayMs: 60_000,
            jitter: true,
          },
        },
      };
      await expect(createAndCompleteChild(pool, replay)).rejects.toThrow(
        /exponential retryPolicy requires exactly type, initialDelayMs, multiplier, and maxDelayMs$/,
      );
      const edges = await pool.query(
        `SELECT 1 FROM workhorse.task_child edge
           JOIN workhorse.task_runtime runtime ON runtime.task_id = edge.parent_task_id
          WHERE runtime.queue_name = $1`,
        [queues.parentQueue],
      );
      expect(edges.rows).toEqual([]);
    },
  );
});
