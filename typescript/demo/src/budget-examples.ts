import { RateLimit, type Queue, type Worker } from "@stablemates/workhorse";
import { createDrizzleAdapter } from "@stablemates/workhorse-drizzle";
import { sql } from "drizzle-orm";
import { DEMO_IDEMPOTENCY_TTL_MS, DEMO_QUEUE, DEMO_REPORT_EXPORT_QUEUE } from "./constants.js";
import { DEMO_QUEUE_OPTIONS } from "./contracts.js";
import type { DemoDatabase } from "./database.js";

export const BUDGET_EXAMPLES_SEED_NAME = "budget-examples-dashboard-v1";
const namespace = "workhorse-demo-budget-examples";
const spacing = { name: "catalog-pages", rate: RateLimit.every(15_000) };
const weighted = { name: "contact-imports", rate: { limit: 4, intervalMs: 60_000, burst: 4 } };
const shared = { name: "provider-429", rate: RateLimit.every(15_000) };
const permits = { name: "inventory-calls", rate: RateLimit.every(45_000) };
const cooldownMs = 45_000;

export function syncBudgetExamples(queue: Queue) {
  return queue.syncBudgets(namespace, [spacing, weighted, shared, permits]);
}

export const budgetExampleSchedule = {
  name: "budget-examples",
  schedule: "3-59/5 * * * *",
  catchupPolicy: "latest",
  enabled: true,
  task: {
    type: "demo.budget-examples",
    queue: DEMO_QUEUE,
    payload: { source: "schedule" },
    maxAttempts: 1,
  },
} as const;

function exampleOptions(run: string, key: string) {
  return {
    queue: DEMO_QUEUE,
    maxAttempts: 1,
    idempotency: { scope: namespace, key: `${run}:${key}`, ttlMs: DEMO_IDEMPOTENCY_TTL_MS },
  };
}

function enqueueExamples(queue: Queue, run: string) {
  return queue.enqueueMany([
    ...[1, 2, 3].map((page) => ({
      type: "demo.spaced-catalog-page",
      payload: { run, page, minimumClaimSpacingMs: spacing.rate.intervalMs },
      options: { ...exampleOptions(run, `page-${page}`), budget: spacing.name },
      tags: ["budget-demo", "claim-spacing"],
    })),
    ...[2, 4].map((budgetCost) => ({
      type: "demo.weighted-import",
      payload: { run, contacts: budgetCost * 100, budgetCost },
      options: {
        ...exampleOptions(run, `import-${budgetCost}`),
        budget: weighted.name,
        budgetCost,
      },
      tags: ["budget-demo", "weighted-cost"],
    })),
    {
      type: "demo.provider-429",
      payload: { run, simulatedStatus: 429, cooldownMs, budget: shared.name },
      options: exampleOptions(run, "429"),
      tags: ["budget-demo", "shared-cooldown", "simulated-429"],
    },
    {
      type: "demo.paginated-inventory",
      payload: { run, permitBudget: permits.name, pageSize: 2 },
      options: exampleOptions(run, "sync"),
      tags: ["budget-demo", "checkpoint-permit"],
    },
  ]);
}

export function seedBudgetExamples(database: DemoDatabase) {
  return database.transaction(async (transaction) => {
    const marker = await transaction.execute(sql`
      INSERT INTO public.workhorse_demo_seed (name) VALUES (${BUDGET_EXAMPLES_SEED_NAME})
      ON CONFLICT (name) DO NOTHING RETURNING name
    `);
    if (marker.rows.length === 0) return [];
    const { queue } = createDrizzleAdapter(transaction, {
      defaultQueue: DEMO_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    await syncBudgetExamples(queue);
    return enqueueExamples(queue, BUDGET_EXAMPLES_SEED_NAME);
  });
}

type InventoryRequest = { cursor: string | null; pageSize: number };

function fetchInventoryPage({ cursor, pageSize }: InventoryRequest) {
  const inventory = ["SKU-1041", "SKU-1042", "SKU-1043", "SKU-1044", "SKU-1045"];
  const start = cursor === null ? 0 : inventory.indexOf(cursor) + 1;
  if (cursor !== null && start === 0) throw new Error("Unknown inventory cursor");
  const items = inventory.slice(start, start + pageSize);
  return {
    cursor,
    items,
    nextCursor: start + items.length < inventory.length ? items.at(-1)! : null,
  };
}

export function registerBudgetExamples(worker: Worker, queue: Queue) {
  worker.handle(budgetExampleSchedule.task.type, async (_payload, { task }) => {
    const taskIds = await enqueueExamples(queue, task.id);
    return { taskIds };
  });
  worker.handle<{ page: number }>("demo.spaced-catalog-page", ({ page }) => ({ page, read: true }));
  worker.handle<{ contacts: number; budgetCost: number }>(
    "demo.weighted-import",
    ({ contacts, budgetCost }) => ({ imported: contacts, budgetCost }),
  );
  worker.handle("demo.provider-429", async (_payload, context) => {
    const until = await context.cooldown(shared.name, cooldownMs);
    if (!until) throw new Error(`Missing rate for ${shared.name}`);
    const taskIds = await queue.enqueueMany(
      [DEMO_QUEUE, DEMO_REPORT_EXPORT_QUEUE].map((target) => ({
        type: "demo.provider-follow-up",
        payload: { providerTaskId: context.task.id, queue: target },
        options: { ...exampleOptions(context.task.id, target), queue: target, budget: shared.name },
        tags: ["budget-demo", "shared-cooldown"],
      })),
    );
    return { simulatedStatus: 429, cooldownUntil: until.toISOString(), taskIds };
  });
  worker.handle("demo.provider-follow-up", (_payload, { task }) => ({
    queue: task.queue,
    sent: true,
  }));
  worker.handle<{ pageSize: number }>("demo.paginated-inventory", async ({ pageSize }, context) => {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error("Invalid page size");
    const permit = { budget: permits.name };
    const pages: (ReturnType<typeof fetchInventoryPage> & { fetchedAt: string; fence: string })[] =
      [];
    let cursor: string | null = null;
    do {
      const input: InventoryRequest = { cursor, pageSize };
      const page = await context.checkpoint(
        `fetch-page-${pages.length + 1}`,
        () => ({
          ...fetchInventoryPage(input),
          fetchedAt: new Date().toISOString(),
          fence: context.task.fenceToken.toString(),
        }),
        { input, permit },
      );
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return {
      attempt: context.task.attempt,
      totalItems: pages.reduce((total, page) => total + page.items.length, 0),
      pages,
    };
  });
  worker.handle<{ sku: string }>("demo.permitted-sync", async ({ sku }, context) => {
    const permit = { budget: permits.name };
    const read = "read-stock";
    const publish = "publish-stock";
    const stock = await context.checkpoint(
      read,
      () => ({
        operationKey: `${context.task.id}:${read}`,
        sku,
        quantity: 12,
        fence: context.task.fenceToken.toString(),
      }),
      { input: sku, permit },
    );
    const publication = await context.checkpoint(
      publish,
      () => ({
        operationKey: `${context.task.id}:${publish}`,
        published: stock.quantity,
        fence: context.task.fenceToken.toString(),
      }),
      { input: { sku, quantity: stock.quantity }, permit },
    );
    return { stock, publication, attempt: context.task.attempt };
  });
}
