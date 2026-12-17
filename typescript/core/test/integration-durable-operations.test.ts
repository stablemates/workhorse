import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { checkpointInputFingerprint, Worker, type TaskUpdateDelivery } from "../src/index.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { queue, admin, adminAudit, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);
const version = "orders-v2";
const options = { handlerVersion: version, maxAttempts: 1 };
const input = { order: 42, key: "charge:42" };
const cleanup = {
  queue: "cleanup",
  type: "refund",
  payload: { key: "refund:42" },
  handlerVersion: version,
};

describe("durable checkpoint operations", () => {
  it("replays registration, then dispatches cleanup in reverse order after failure", async () => {
    const id = await queue.enqueue("order", null, options);
    const positions: number[] = [];
    const wrongEffect = vi.fn<() => boolean>(() => false);
    const worker = new Worker(queue).handleVersioned("order", version, async (_, ctx) => {
      positions.push(await ctx.registerCompensation("charge", input, cleanup));
      positions.push(
        await ctx.registerCompensation("charge", { key: input.key, order: 42 }, cleanup),
      );
      await expect(ctx.checkpoint("charge", wrongEffect, { input: 43 })).rejects.toMatchObject({
        status: "input_conflict",
      });
      await ctx.checkpoint("charge", () => true, { input });
      positions.push(
        await ctx.registerCompensation("reserve", null, {
          ...cleanup,
          type: "release",
          payload: null,
        }),
      );
      await ctx.registerCompensation("charge", input, { ...cleanup, payload: null });
    });
    expect(await worker.runOnce()).toBe(true);
    expect(positions).toEqual([1, 1, 2]);
    expect(wrongEffect).not.toHaveBeenCalled();
    expect(await admin.getTask(id)).toMatchObject({
      state: "failed",
      error: { name: "DurableOperationError" },
    });
    const claim = { queue: "cleanup", handlerVersions: { refund: version, release: version } };
    await queue.tick({ recoverLimit: 1 });
    expect(await queue.claim("cleaner", claim)).toMatchObject({ type: "release", payload: null });
    expect(await queue.claim("cleaner", claim)).toBeNull();
    await queue.tick({ recoverLimit: 1 });
    expect(await queue.claim("cleaner", claim)).toMatchObject({
      type: "refund",
      payload: cleanup.payload,
    });
    await queue.tick();
    expect(await queue.claim("cleaner", claim)).toBeNull();
  });

  it("suspends once, resumes in the same attempt and replays a saved JSON null", async () => {
    const id = await queue.enqueue("order", null, options);
    const attempts: number[] = [];
    const worker = new Worker(queue).handleVersioned("order", version, async (_, ctx) => {
      await ctx.registerCompensation("charge", input, cleanup);
      const operation = () => {
        attempts.push(ctx.task.attempt);
        if (attempts.length === 1) throw new Error("try later");
      };
      const value = await ctx.retryCheckpoint("charge", input, 2, 5, operation);
      return [value, await ctx.retryCheckpoint("charge", input, 2, 5, operation)];
    });
    expect(await worker.runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({ state: "scheduled", currentAttempt: 1 });
    expect(await admin.listWaits(id)).toHaveLength(1);
    await waitForDatabaseCondition(async () => {
      await queue.tick();
      return (await admin.getTask(id))?.state === "ready";
    });
    expect(await worker.runOnce()).toBe(true);
    expect(attempts).toEqual([1, 1]);
    expect(await admin.getTask(id)).toMatchObject({ state: "succeeded", result: [null, null] });
    expect(await admin.listCheckpoints(id)).toMatchObject([
      { name: "charge", inputFingerprint: checkpointInputFingerprint(input), value: null },
    ]);
    await queue.tick();
    expect(
      await queue.claim("cleaner", { queue: "cleanup", handlerVersions: { refund: version } }),
    ).toBeNull();
  });

  it.each(["input_conflict", "policy_conflict", "conflict"])(
    "stops on a wrapped %s even with attempts left",
    async (status) => {
      const id = await queue.enqueue("order", null, { ...options, maxAttempts: 3 });
      const worker = new Worker(queue).handleVersioned("order", version, async (_, ctx) => {
        await ctx.registerCompensation("charge", input, cleanup);
        await ctx.retryCheckpoint("charge", input, 2, 10, () => true);
        try {
          if (status === "conflict") await ctx.registerCompensation("charge", null, cleanup);
          else
            await ctx.retryCheckpoint(
              "charge",
              status === "input_conflict" ? null : input,
              3,
              10,
              () => false,
            );
        } catch (error) {
          throw new Error("wrapped", { cause: error });
        }
      });
      await worker.runOnce();
      expect(await admin.getTask(id)).toMatchObject({
        state: "failed",
        currentAttempt: 1,
        error: { name: "DurableOperationError" },
      });
    },
  );

  it("preserves the original error on the last start and refuses a new start on a task retry", async () => {
    const id = await queue.enqueue("order", null, {
      ...options,
      maxAttempts: 3,
      retryPolicy: { type: "fixed", delayMs: 0 },
    });
    const failure = new Error("no more starts");
    const operation = vi.fn<() => never>(() => {
      throw failure;
    });
    const errors: unknown[] = [];
    const worker = new Worker(queue).handleVersioned("order", version, async (_, ctx) => {
      try {
        await ctx.retryCheckpoint("charge", input, 1, 10, operation);
      } catch (error) {
        errors.push(error);
        throw error;
      }
    });
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(true);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(errors[0]).toBe(failure);
    expect(errors[1]).toMatchObject({ status: "exhausted" });
    expect(await admin.getTask(id)).toMatchObject({ state: "failed", currentAttempt: 2 });
    expect(await admin.listWaits(id)).toEqual([]);
  });

  it("does not retry a failed save or schedule a second wait after handler suspension", async () => {
    const badSave = await queue.enqueue("bad-save", null, options);
    const suspended = await queue.enqueue("suspend", null, options);
    const requests = vi.spyOn(queue, "checkpointRetry");
    try {
      const worker = new Worker(queue)
        .handleVersioned("bad-save", version, (_, ctx) =>
          ctx.retryCheckpoint("save", null, 3, 1, () => NaN),
        )
        .handleVersioned("suspend", version, (_, ctx) =>
          ctx.retryCheckpoint("wait", null, 3, 1, () => ctx.sleep("pause", 60_000)),
        );
      await worker.runOnce();
      await worker.runOnce();
      expect(requests.mock.calls.map((call) => call.at(-1))).toEqual(["start", "start"]);
      expect(await admin.getTask(badSave)).toMatchObject({
        state: "failed",
        error: { name: "TypeError" },
      });
      expect(await admin.listWaits(badSave)).toEqual([]);
      expect(await admin.listWaits(suspended)).toMatchObject([{ name: "pause" }]);
    } finally {
      requests.mockRestore();
    }
  });

  it("does not run an operation after a lost start reply, a policy change, or an input change", async () => {
    const id = await queue.enqueue("order", null, options);
    const operation = vi.fn<() => boolean>(() => true);
    const original = queue.checkpointRetry.bind(queue);
    const requests = vi.spyOn(queue, "checkpointRetry").mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new Error("lost start reply");
    });
    const worker = new Worker(queue).handleVersioned("order", version, async (_, ctx) => {
      const retry = (value: number, maxStarts: number, delayMs: number) =>
        ctx.retryCheckpoint("charge", value, maxStarts, delayMs, operation);
      await expect(retry(42, 101, 1)).rejects.toThrow(RangeError);
      await expect(retry(42, 2, 0)).rejects.toThrow(RangeError);
      await expect(retry(42, 2, 10)).rejects.toThrow("lost start reply");
      await expect(retry(42, 2, 10)).rejects.toMatchObject({ status: "in_flight" });
      await expect(retry(42, 3, 10)).rejects.toMatchObject({ status: "policy_conflict" });
      await expect(retry(43, 2, 10)).rejects.toMatchObject({ status: "input_conflict" });
      return true;
    });
    try {
      await worker.runOnce();
      expect(await admin.getTask(id)).toMatchObject({ state: "succeeded", result: true });
      expect(requests).toHaveBeenCalledTimes(4);
      expect(operation).not.toHaveBeenCalled();
    } finally {
      requests.mockRestore();
    }
  });
});

describe("published state and update receipts", () => {
  it("waits, applies null, replays the decision and rejects without changing the revision", async () => {
    const id = await queue.enqueue("order", null, options);
    const first = randomUUID();
    const second = randomUUID();
    const forged = { actor: "forged", requestId: second };
    const deliveries: TaskUpdateDelivery[] = [];
    const worker = new Worker(queue).handleVersioned("order", version, async (_, ctx) => {
      await ctx.publishState({ order: 42 });
      for (const receiveId of ["first", "second"]) {
        const delivery = await ctx.receiveUpdate(receiveId);
        deliveries.push(delivery);
        if (delivery.status !== "delivered") continue;
        const current = await ctx.getTaskState();
        if (!current) throw new Error("Expected live state");
        await ctx.acknowledgeUpdate(
          receiveId,
          delivery.requestId,
          current.revision,
          receiveId === "first"
            ? { decision: "applied", state: null, result: null }
            : { decision: "rejected", result: "not allowed" },
        );
      }
      const current = await ctx.getTaskState();
      return [current?.revision ?? -1, current?.state ?? null];
    });
    expect(await queue.getTaskUpdate(id, first)).toBeNull();
    expect(await queue.requestTaskUpdate(id, version, first, "buyer", forged)).toBe("unavailable");
    expect(await worker.runOnce()).toBe(true);
    expect(await queue.getTaskState(id)).toBeNull();
    expect(await queue.requestTaskUpdate(id, "old", first, "buyer", forged)).toBe("stale");
    expect(await queue.requestTaskUpdate(id, version, first, "buyer", forged)).toBe("pending");
    expect(await queue.requestTaskUpdate(id, version, first, "other", forged)).toBe("conflict");
    expect(await queue.getTaskUpdate(id, first)).toEqual({
      status: "pending",
      reason: null,
      result: null,
    });
    expect(await worker.runOnce()).toBe(true);
    expect(await queue.getTaskUpdate(id, first)).toEqual({
      status: "applied",
      result: null,
      reason: null,
    });
    expect(await queue.requestTaskUpdate(id, version, first, "buyer", forged)).toBe("applied");
    expect(await queue.requestTaskUpdate(id, version, second, "operator", null)).toBe("pending");
    expect(await worker.runOnce()).toBe(true);
    expect(deliveries).toEqual([
      { status: "delivered", requestId: first, actor: "buyer", input: forged },
      { status: "applied", requestId: first, actor: "buyer", input: forged },
      { status: "delivered", requestId: second, actor: "operator", input: null },
    ]);
    expect(await queue.getTaskUpdate(id, second)).toEqual({
      status: "rejected",
      result: "not allowed",
      reason: null,
    });
    expect(await admin.getTask(id)).toMatchObject({ state: "succeeded", result: [1, null] });
    expect(await queue.getTaskState(id)).toBeNull();
  });
});

describe("operator termination", () => {
  it("closes the active attempt and pending receipt and fences late writes", async () => {
    const id = await queue.enqueue("order", null, options);
    const task = await queue.claim("owner", { handlerVersions: { order: version } });
    if (!task) throw new Error("Expected a claim");
    const audit = adminAudit("stop this order");
    const requestId = randomUUID();
    expect(await queue.publishTaskState(task, "owner", null)).toBe("published");
    expect(await queue.getTaskState(id)).toEqual({ state: null, revision: 0 });
    expect(await queue.requestTaskUpdate(id, version, requestId, "buyer", null)).toBe("pending");
    expect(await queue.receiveTaskUpdate(task, "owner", "change")).toMatchObject({
      status: "delivered",
      requestId,
    });
    const apply = (revision: number) =>
      queue.acknowledgeTaskUpdate(task, "owner", "change", requestId, revision, {
        decision: "applied",
        state: 1,
        result: "ok",
      });
    expect(await apply(1)).toBe("conflict");
    expect(await admin.terminateTask(id, audit)).toBe("terminated");
    expect(await admin.terminateTask(id, audit)).toBe("replayed");
    expect(await admin.terminateTask(id, { ...audit, reason: "changed" })).toBe("request_conflict");
    expect(await admin.terminateTask(id, adminAudit())).toBe("already_terminal");
    expect(await admin.terminateTask(randomUUID(), audit)).toBe("not_found");
    expect(await apply(0)).toBe("stale");
    expect(await queue.getTaskUpdate(id, requestId)).toEqual({
      status: "closed",
      result: null,
      reason: "canceled",
    });
    expect(await queue.getTaskState(id)).toBeNull();
    expect(await queue.complete(task, "owner", true)).toBe(false);
    const digest = checkpointInputFingerprint(input);
    expect(await queue.registerCompensation(task, "owner", "charge", digest, cleanup)).toEqual({
      status: "stale",
      position: null,
    });
    expect(
      await queue.checkpointRetry(task, "owner", "charge", digest, 2, 10, "start"),
    ).toMatchObject({ status: "stale" });
    expect(await admin.getTask(id)).toMatchObject({ state: "canceled" });
    const timeline = await admin.getTaskTimeline(id);
    expect(timeline.items.filter((item) => item.kind === "attempt")).toMatchObject([
      { outcome: "canceled" },
    ]);
  });

  it("requires an audit and refuses fast-tier tasks", async () => {
    await admin.setQueueTier("fast", "fast", adminAudit());
    const id = await queue.enqueue("order", null, { queue: "fast" });
    await expect(admin.terminateTask(id, { ...adminAudit(), requestId: "" })).rejects.toThrow(
      RangeError,
    );
    expect(await admin.terminateTask(id, adminAudit())).toBe("unsupported");
  });
});
