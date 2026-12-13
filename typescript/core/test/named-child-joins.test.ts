import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";
import { createHandlerContext } from "../src/handler-context.js";
import { ChildConflictError, Queue } from "../src/queue.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import type { TaskAttempt } from "../src/task-attempt.js";
import type { Queryable } from "../src/types.js";
import type { WorkerQueueApi } from "../src/worker.js";
import { fakeWorkerDatabase } from "./support/fake-worker-database.js";
import { answerSchemaCheck } from "./support/schema-check.js";

const parent = { id: "00000000-0000-4000-8000-0000000000a1", type: "order", queue: "default" };
const child = { name: "calculate", type: "price", payload: "two" };

function unexpectedRead(): never {
  throw new Error("Unexpected read");
}

async function contextFor(
  answer: (text: string, values: readonly unknown[]) => object[],
  readTier?: () => Promise<boolean>,
) {
  const { database } = fakeWorkerDatabase([parent]);
  const task = await new Queue(database).claim("worker");
  if (!task) throw new Error("Missing parent task");
  const requests: Queryable = {
    async query<Row extends QueryResultRow>(
      text: string,
      values: readonly unknown[] = [],
    ): Promise<QueryResult<Row>> {
      const rows = answer(text, values) as Row[];
      return { rows, command: "SELECT", rowCount: rows.length, oid: 0, fields: [] };
    },
  };
  const queue = new Queue(answerSchemaCheck(requests));
  const attempt = { requireLease() {} } as TaskAttempt;
  return createHandlerContext(
    queue as unknown as WorkerQueueApi,
    "worker",
    task,
    attempt,
    readTier,
  );
}

describe("named child joins", () => {
  it("rebuilds calculate under the contract and queue of each join after local rejection or a write conflict", async () => {
    const lookups: unknown[] = [];
    const writes: unknown[] = [];
    const context = await contextFor((text, values) => {
      if (text.includes(SQL_STATEMENTS.get_contract_definition_v1)) {
        const version = values[1] ?? "v3";
        return [
          {
            version,
            schema: { payload: { type: version === "v1" ? "integer" : "string" } },
            payload_max_bytes: 1024,
            result_max_bytes: 1024,
            payload_redact_keys: [],
            result_redact_keys: [],
          },
        ];
      }
      if (text === SQL_STATEMENTS.task_child_in) {
        lookups.push(values);
        return [
          {
            parent_task_id: parent.id,
            child_task_id: values[1],
            child_name: "calculate",
            child_type: "price",
          },
        ];
      }
      if (text === SQL_STATEMENTS.get_task) {
        return [
          { contract_version: values[0] === "estimate" ? "v1" : "v2", queue_name: values[0] },
        ];
      }
      if (text === SQL_STATEMENTS.create_child_v3) {
        writes.push([values[5], JSON.parse(String(values[4]))]);
        return [
          {
            status: "completed",
            child_task_id: "estimate",
            child_type: "price",
            created_at: new Date(),
            joined_at: new Date(),
            result: 1,
          },
        ];
      }
      if (text === SQL_STATEMENTS.create_children_v3) {
        const [{ request }] = JSON.parse(String(values[3]));
        writes.push([values[5], request]);
        if (request.contractVersion === "v3") return [{ status: "conflict" }];
        return [
          {
            status: "completed",
            children: [
              {
                ...child,
                childTaskId: "confirm",
                createdAt: new Date(),
                joinedAt: new Date(),
                outcome: { status: "succeeded", result: 2 },
              },
            ],
          },
        ];
      }
      throw new Error(`Unexpected statement: ${text}`);
    });
    const estimate = {
      budget: "vendor",
      budgetCost: 2,
      handlerVersion: "calculate-green",
      cancelWithParent: true,
      retryPolicy: { type: "fixed", delayMs: 10 },
    } as const;
    const confirm = {
      budget: "vendor",
      budgetCost: 5,
      handlerVersion: "calculate-blue",
      cancelWithParent: true,
    };
    const reads = { version: 0, cancellation: 0, retry: 0 };
    class EstimateOptions {
      budget = estimate.budget;
      budgetCost = estimate.budgetCost;
      get handlerVersion() {
        reads.version += 1;
        return estimate.handlerVersion;
      }
      get cancelWithParent() {
        reads.cancellation += 1;
        return estimate.cancelWithParent;
      }
      get retryPolicy() {
        reads.retry += 1;
        return estimate.retryPolicy;
      }
    }
    expect(
      await context.runChildIn("estimate", "calculate", "price", 1, new EstimateOptions()),
    ).toBe(1);
    expect(reads).toEqual({ version: 1, cancellation: 1, retry: 1 });
    const options = { ...confirm };
    const pending = context.runChildrenIn("confirm", [{ ...child, options }]);
    options.handlerVersion = "changed";
    options.cancelWithParent = false;
    options.budgetCost = 7;
    expect(await pending).toEqual({
      calculate: { status: "succeeded", result: 2 },
    });
    expect(lookups).toEqual([
      [parent.id, "estimate"],
      [parent.id, "confirm"],
    ]);
    expect(writes).toMatchObject([
      ["estimate", { ...estimate, contractVersion: "v1", queue: "estimate", payload: 1 }],
      ["confirm", { ...confirm, contractVersion: "v3", queue: parent.queue, payload: "two" }],
      ["confirm", { ...confirm, contractVersion: "v2", queue: "confirm", payload: "two" }],
    ]);
  });

  it("shares a contract read and results only for equal costs, versions and cancellation policies", async () => {
    const reads: unknown[] = [];
    const writes: unknown[] = [];
    const context = await contextFor((text, values) => {
      if (text.includes(SQL_STATEMENTS.get_contract_definition_v1)) {
        reads.push(values);
        return [];
      }
      if (text !== SQL_STATEMENTS.create_children_v3) throw new Error("Unexpected statement");
      writes.push(JSON.parse(String(values[3])));
      return [
        {
          status: "completed",
          children: ["calculate", "verify"].map((name, index) => ({
            childTaskId: name,
            name,
            type: child.type,
            createdAt: new Date(),
            joinedAt: new Date(),
            result: index,
          })),
        },
      ];
    });
    const version = "🦋".repeat(64);
    const run = (
      budgetCost: number,
      unit?: number,
      handlerVersion = version,
      cancelWithParent = true,
    ) =>
      context.runChildrenAllIn(" ", [
        { ...child, options: { budget: "vendor", budgetCost, handlerVersion, cancelWithParent } },
        {
          ...child,
          name: "verify",
          options: { budget: "vendor", budgetCost: unit, cancelWithParent: false },
        },
      ]);
    const result = { calculate: 0, verify: 1 };
    const calls = [run(3), run(3, 1), run(4), run(3, 1, "other"), run(3, 1, version, false)];
    expect(await Promise.allSettled(calls)).toEqual([
      { status: "fulfilled", value: result },
      { status: "fulfilled", value: result },
      { status: "rejected", reason: expect.any(ChildConflictError) },
      { status: "rejected", reason: expect.any(ChildConflictError) },
      { status: "rejected", reason: expect.any(ChildConflictError) },
    ]);
    expect(reads).toEqual([[child.type, null]]);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toHaveProperty("0.request.handlerVersion", version);
    expect(writes[0]).not.toHaveProperty("1.request.handlerVersion");
    expect(writes[0]).toHaveProperty("0.request.cancelWithParent", true);
    expect(writes[0]).not.toHaveProperty("1.request.cancelWithParent");
  });

  it("checks cancellation on every named child before a tier read or statement", async () => {
    const context = await contextFor(unexpectedRead, unexpectedRead);
    for (const value of [0, "true", null, {}]) {
      const options = { handlerVersion: "green", cancelWithParent: value as unknown as boolean };
      const members = [child, { ...child, name: "verify", options }];
      const error = "cancelWithParent must be a boolean";
      await expect(
        context.runChildIn("estimate", "calculate", "price", 1, options),
      ).rejects.toThrow(error);
      await expect(context.runChildrenIn("estimate", members)).rejects.toThrow(error);
      await expect(context.runChildrenAllIn("estimate", members)).rejects.toThrow(error);
    }
  });

  it("checks each handler version before a tier read or statement", async () => {
    const context = await contextFor(unexpectedRead, unexpectedRead);
    for (const value of ["", "a\0b", "\ud800", "🦋".repeat(64) + "a", null, 7, {}]) {
      const options = {
        handlerVersion: value as string,
        cancelWithParent: 0 as unknown as boolean,
      };
      const members = [child, { ...child, name: "verify", options }];
      await expect(
        context.runChildIn("estimate", "calculate", "price", 1, options),
      ).rejects.toThrow(/handlerVersion/);
      await expect(context.runChildrenIn("estimate", members)).rejects.toThrow(/handlerVersion/);
      await expect(context.runChildrenAllIn("estimate", members)).rejects.toThrow(/handlerVersion/);
    }
    const legacy = { queue: "children", handlerVersion: "calculate-green" };
    await expect(context.runChild("calculate", "price", 1, legacy)).rejects.toThrow(
      /handlerVersion/,
    );
    await expect(context.runChildren([{ ...child, options: legacy }])).rejects.toThrow(
      /handlerVersion/,
    );
  });

  it("refuses a version before other invalid options on unnamed calls", async () => {
    const options = {
      handlerVersion: "calculate-green",
      budgetCost: 2,
      cancelWithParent: 0 as unknown as boolean,
    };
    const error = "Child tasks cannot use handlerVersion";
    for (const tier of [undefined, unexpectedRead]) {
      const context = await contextFor(unexpectedRead, tier);
      await expect(context.runChild("calculate", "price", 1, options)).rejects.toThrow(error);
      await expect(context.runChildren([{ ...child, options }])).rejects.toThrow(error);
      await expect(context.runChildrenAll([{ ...child, options }])).rejects.toThrow(error);
    }
  });

  it("checks join names and nonempty sets before a statement", async () => {
    const context = await contextFor(() => {
      throw new Error("Unexpected statement");
    });
    for (const join of ["", "😁".repeat(201), "\u0000", "\uD800", undefined as unknown as string]) {
      await expect(context.runChildIn(join, "calculate", "price", 1)).rejects.toThrow(TypeError);
    }
    await expect(context.runChildrenIn("estimate", [])).rejects.toThrow(TypeError);
    await expect(context.runChildrenAllIn("estimate", [])).rejects.toThrow(TypeError);
    await expect(context.runChildrenIn("estimate", [child, child])).rejects.toThrow("unique");
  });

  it("shares only equal calls and maps the result limit for a single child", async () => {
    const joinName = " " + "😁".repeat(199);
    const joins: unknown[] = [];
    const context = await contextFor((text, values) => {
      if (text.includes(SQL_STATEMENTS.get_contract_definition_v1)) return [];
      if (text !== SQL_STATEMENTS.create_child_v3) throw new Error("Unexpected statement");
      expect(JSON.parse(String(values[4]))).not.toHaveProperty("cancelWithParent");
      joins.push(values[5]);
      return [{ status: "result_too_large", result_bytes: 9, result_limit_bytes: 8 }];
    });
    const reads = { version: 0, cancellation: 0 };
    const run = (
      budgetCost?: number,
      handlerVersion = "calculate-green",
      cancelWithParent?: boolean,
    ) =>
      context.runChildIn(joinName, "calculate", "price", 1, {
        budget: "vendor",
        budgetCost,
        get handlerVersion() {
          reads.version += 1;
          return handlerVersion;
        },
        get cancelWithParent() {
          reads.cancellation += 1;
          return cancelWithParent;
        },
      });
    const results = await Promise.allSettled([
      run(undefined, "calculate-green", false),
      run(1),
      run(2),
      run(1, "other"),
      run(1, "calculate-green", true),
      context.runChildrenIn("confirm", [child]),
    ]);
    const limit = {
      status: "rejected",
      reason: { name: "ChildResultLimitExceededError", resultBytes: 9, resultLimitBytes: 8 },
    };
    expect(results).toMatchObject([
      limit,
      limit,
      { status: "rejected", reason: expect.any(ChildConflictError) },
      { status: "rejected", reason: expect.any(ChildConflictError) },
      { status: "rejected", reason: expect.any(ChildConflictError) },
      { status: "rejected", reason: expect.any(ChildConflictError) },
    ]);
    expect(reads).toEqual({ version: 5, cancellation: 5 });
    expect(joins).toEqual([joinName]);
  });
});
