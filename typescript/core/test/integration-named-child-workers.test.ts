import { describe, expect, it } from "vitest";
import { Worker } from "../src/worker.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin } = createIntegrationTestContext(import.meta.url);
const child = { name: "calculate", type: "price", payload: 2 };

describe("named child joins on a worker", () => {
  it("allows the first named join after both empty sets finish", async () => {
    const parentId = await queue.enqueue("order", null, { handlerVersion: "parent-blue" });
    const parent = new Worker(queue).handleVersioned("order", "parent-blue", async (_, context) => {
      await context.runChildren([]);
      await context.runChildrenAll([]);
      return context.runChildIn("estimate", "calculate", "price", 2);
    });
    expect(await parent.runOnce()).toBe(true);
    expect(await admin.getTask(parentId)).toMatchObject({ state: "blocked" });
    expect(await admin.getChildLineage(parentId)).toMatchObject({
      records: [{ name: '["estimate", "calculate"]' }],
    });
  });

  it.each(["single", "settled", "all_success"])(
    "fails an unversioned parent on the first attempt without creating a child (%s)",
    async (mode) => {
      const parentId = await queue.enqueue("order", null, { maxAttempts: 3 });
      const parent = new Worker(queue).handleVersioned("order", "parent-blue", (_, context) => {
        if (mode === "single") return context.runChildIn("estimate", "calculate", "price", 2);
        if (mode === "settled") return context.runChildrenIn("estimate", [child]);
        return context.runChildrenAllIn("estimate", [child]);
      });

      expect(await parent.runOnce()).toBe(true);
      await expect(admin.getTask(parentId)).resolves.toMatchObject({
        state: "failed",
        currentAttempt: 1,
        error: { name: "ChildConflictError" },
        childTaskIds: [],
      });
      const edges = await pool.query(
        "SELECT 1 FROM workhorse.task_child WHERE parent_task_id = $1",
        [parentId],
      );
      const children = await pool.query("SELECT 1 FROM workhorse.task WHERE task_type = 'price'");
      expect(edges.rows).toEqual([]);
      expect(children.rows).toEqual([]);
    },
  );

  it("routes calculate independently in each join and does not inherit a version", async () => {
    const parentId = await queue.enqueue("order", null, { handlerVersion: "parent-blue" });
    const parent = new Worker(queue).handleVersioned("order", "parent-blue", async (_, context) => {
      const estimate = await context.runChildIn("estimate", "calculate", "price", 1, {
        handlerVersion: "calculate-green",
      });
      const confirm = await context.runChildrenAllIn("confirm", [child]);
      return { estimate, confirm };
    });
    const green = new Worker(queue).handleVersioned("price", "calculate-green", () => 10);
    const plain = new Worker(queue).handle("price", () => 20);

    expect(await parent.runOnce()).toBe(true);
    expect(await plain.runOnce()).toBe(false);
    expect(await green.runOnce()).toBe(true);
    expect(await parent.runOnce()).toBe(true);
    expect(await plain.runOnce()).toBe(true);
    expect(await parent.runOnce()).toBe(true);
    await expect(admin.getTask(parentId)).resolves.toMatchObject({
      state: "succeeded",
      currentAttempt: 1,
      result: { estimate: 10, confirm: { calculate: 20 } },
    });
    const routes = await pool.query(
      `SELECT edge.join_name, edge.member_name, task.handler_version
         FROM workhorse.task_child edge JOIN workhorse.task task ON task.id = edge.child_task_id
        WHERE edge.parent_task_id = $1 ORDER BY edge.join_position`,
      [parentId],
    );
    expect(routes.rows).toEqual([
      { join_name: "estimate", member_name: "calculate", handler_version: "calculate-green" },
      { join_name: "confirm", member_name: "calculate", handler_version: null },
    ]);
  });
});
