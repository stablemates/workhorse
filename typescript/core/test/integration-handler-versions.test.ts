import { describe, expect, it } from "vitest";
import { Worker } from "../src/index.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { queue, admin, adminAudit } = createIntegrationTestContext(import.meta.url);

describe("handler versions", () => {
  it.each(["full", "fast"])("routes a mixed batch on the %s tier", async (tier) => {
    const name = `versions-${tier}`;
    if (tier === "fast") await admin.setQueueTier(name, "fast", adminAudit());
    const version = "🦋".repeat(64);
    const [old, other, current, any] = await queue.enqueueMany([
      {
        type: "send",
        payload: null,
        options: { queue: name, handlerVersion: "old", priority: 10 },
      },
      { type: "save", payload: null, options: { queue: name, handlerVersion: version } },
      { type: "send", payload: null, options: { queue: name, handlerVersion: version } },
      { type: "send", payload: null, options: { queue: name } },
    ]);
    const seen: string[] = [];
    const worker = new Worker(queue, { queue: name, concurrency: 4 })
      .handleVersioned("send", version, (_, { task }) => {
        seen.push(task.id);
      })
      .handle("save", (_, { task }) => {
        seen.push(task.id);
      });
    expect(await worker.runOnce()).toBe(true);
    expect(new Set(seen)).toEqual(new Set([current, any]));
    expect(await worker.runOnce()).toBe(false);
    expect(await queue.claim("legacy", { queue: name })).toBeNull();
    expect(
      await queue.claimMany("legacy", 2, { queue: name, taskTypes: ["send", "save"] }),
    ).toEqual([]);
    expect(
      await queue.claim("older", { queue: name, handlerVersions: { send: "old" } }),
    ).toMatchObject({ id: old, attempt: 1 });
    expect(
      await queue.claimMany("other", 2, { queue: name, handlerVersions: { save: version } }),
    ).toMatchObject([{ id: other, attempt: 1 }]);
  });

  it("keeps the same version after a retry and a signal wait", async () => {
    class Options {
      handlerVersion = "blue";
      maxAttempts = 2;
      get retryPolicy() {
        return { type: "fixed" as const, delayMs: 0 };
      }
    }
    const id = await queue.enqueue("send", null, new Options());
    expect((await admin.getTask(id))?.retryPolicy).toEqual({ type: "fixed", delayMs: 0 });
    const blue = new Worker(queue).handleVersioned("send", "blue", async (_, context) => {
      if (context.task.attempt === 1) throw new Error("retry");
      return context.waitForSignal("approval");
    });
    const green = new Worker(queue).handleVersioned("send", "green", () => null);
    expect(await blue.runOnce()).toBe(true);
    expect(await green.runOnce()).toBe(false);
    expect(await blue.runOnce()).toBe(true);
    await expect(
      queue.sendSignal(id, "approval", true, {
        idempotencyKey: "approval",
        requestedBy: "operator",
      }),
    ).resolves.toMatchObject({ status: "delivered" });
    expect(await green.runOnce()).toBe(false);
    expect(await queue.claim("legacy")).toBeNull();
    expect(await blue.runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({
      state: "succeeded",
      currentAttempt: 2,
      result: true,
    });
  });

  it("runs a batch handler only for its version and tasks without a version", async () => {
    const [old, current, unpinned] = await queue.enqueueMany([
      { type: "send", payload: null, options: { handlerVersion: "old" } },
      { type: "send", payload: null, options: { handlerVersion: "current" } },
      { type: "send", payload: null },
    ]);
    const seen: string[] = [];
    const worker = new Worker(queue, { concurrency: 3 }).handleBatch(
      "send",
      { maxSize: 2, lingerMs: 100, handlerVersion: "current" },
      (items) =>
        items.map(({ context }) => {
          seen.push(context.task.id);
          return { status: "succeeded", result: null };
        }),
    );
    expect(await worker.runOnce()).toBe(true);
    expect(new Set(seen)).toEqual(new Set([current, unpinned]));
    expect(await queue.claim("older", { handlerVersions: { send: "old" } })).toMatchObject({
      id: old,
      attempt: 1,
    });
  });

  it("keeps concurrent fast completions with different versions in separate claims", async () => {
    const name = "fused";
    await admin.setQueueTier(name, "fast", adminAudit());
    const [first, second, replacementA, replacementB] = await queue.enqueueMany(
      ["start", "start", "A", "B"].map((handlerVersion) => ({
        type: "send",
        payload: null,
        options: { queue: name, handlerVersion },
      })),
    );
    const initial = await queue.claimFast("worker", 4, {
      queue: name,
      handlerVersions: { send: "start" },
    });
    expect(initial.map((task) => task.id)).toEqual([first, second]);
    const results = await Promise.all(
      initial.map((task, index) =>
        queue.completeAndClaim(task, "worker", null, {
          queue: name,
          limit: 1,
          taskTypes: ["send"],
          handlerVersions: { send: index === 0 ? "B" : "A" },
        }),
      ),
    );
    expect(results).toMatchObject([
      { accepted: true, claimed: [{ id: replacementB }] },
      { accepted: true, claimed: [{ id: replacementA }] },
    ]);
  });

  it("reports a changed pin as an idempotency conflict", async () => {
    const options = { idempotency: { key: "invoice" }, handlerVersion: "V1" };
    const id = await queue.enqueue("send", null, options);
    expect(await queue.enqueue("send", null, options)).toBe(id);
    await expect(
      queue.enqueue("send", null, { ...options, handlerVersion: "v1" }),
    ).rejects.toMatchObject({
      existingTaskId: id,
      conflictingFields: ["handlerVersion"],
    });
  });
});
