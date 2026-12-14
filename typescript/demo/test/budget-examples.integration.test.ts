import { describe, expect, it } from "vitest";
import {
  DEMO_QUEUE,
  DEMO_RATE_LIMIT_SEED_NAME,
  DEMO_REPORT_EXPORT_QUEUE,
  DEMO_SCHEDULE_NAMESPACE,
  FAST_TIER_SEED_NAME,
  HISTORICAL_SEED_NAME,
  JVM_DOTNET_SEED_NAME,
  LONG_RUNNING_SEED_NAME,
  REPRESENTATIVE_SEED_NAME,
  RUBY_SEED_NAME,
  RUST_SEED_NAME,
  TASK_GROUP_SEED_NAME,
  seedDemoData,
  syncDemoBudgets,
  syncDemoSchedules,
} from "../src/app.js";
import {
  BUDGET_EXAMPLES_SEED_NAME,
  seedBudgetExamples,
  syncBudgetExamples,
} from "../src/budget-examples.js";
import { DEMO_FEATURE_SHOWCASE_SEED_NAME } from "../src/feature-showcase.js";
import { createDemoWorkerAdapter, createDemoWorkerDefinition } from "../src/worker-definition.js";
import { WORKFLOW_SEED_NAMES } from "../src/workflow-seeds.js";
import { createDemoIntegrationSuite } from "./support/demo-integration.js";

const { database, pool, createTestApplication, dashboardClient, taskResult } =
  createDemoIntegrationSuite(import.meta.url);

function exampleWorker() {
  const adapter = createDemoWorkerAdapter(pool);
  const definition = createDemoWorkerDefinition(database, adapter, {
    queues: [DEMO_QUEUE, DEMO_REPORT_EXPORT_QUEUE],
    scheduleNamespaces: [],
    concurrency: 6,
  });
  const worker = adapter.createWorker(definition.options);
  definition.configure(worker);
  return { worker, queue: adapter.queue };
}

async function setRefillAge(name: string, seconds: number) {
  await pool.query(
    `UPDATE workhorse.budget_bucket SET refilled_at = clock_timestamp() - $2 * interval '1 second'
      WHERE budget_name = $1`,
    [name, seconds],
  );
}

async function resumeInventoryTask(
  id: string,
  { queue, worker }: ReturnType<typeof exampleWorker>,
) {
  await setRefillAge("inventory-calls", 46);
  await pool.query(
    "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE task_id = $1",
    [id],
  );
  expect(await queue.promote()).toBe(1);
  expect(await worker.runOnce()).toBe(true);
}

describe("demo budget examples", () => {
  it("adds one set and its marker together on an existing demo", async () => {
    await pool.query("INSERT INTO public.workhorse_demo_seed (name) SELECT unnest($1::text[])", [
      [
        DEMO_RATE_LIMIT_SEED_NAME,
        LONG_RUNNING_SEED_NAME,
        DEMO_FEATURE_SHOWCASE_SEED_NAME,
        REPRESENTATIVE_SEED_NAME,
        HISTORICAL_SEED_NAME,
        FAST_TIER_SEED_NAME,
        RUST_SEED_NAME,
        RUBY_SEED_NAME,
        JVM_DOTNET_SEED_NAME,
        TASK_GROUP_SEED_NAME,
        ...WORKFLOW_SEED_NAMES,
      ],
    ]);
    const seeded = await seedDemoData(database);
    expect(seeded.taskIds).toHaveLength(7);
    expect(await seedDemoData(database)).toEqual({
      seeded: false,
      taskIds: [],
      historicalTaskCount: 0,
    });
    const rows = await pool.query(
      `SELECT task.id FROM workhorse.task task JOIN public.workhorse_demo_seed marker
         ON marker.xmin = task.xmin WHERE marker.name = $1 AND 'budget-demo' = ANY(task.tags)`,
      [BUDGET_EXAMPLES_SEED_NAME],
    );
    expect(rows.rows.map(({ id }) => id).toSorted()).toEqual(seeded.taskIds.toSorted());
  });

  it("runs the latest scheduled set without the seed and keeps the vendor budget", async () => {
    await syncDemoSchedules(pool);
    await syncDemoBudgets(pool);
    const { worker, queue } = exampleWorker();
    await pool.query(
      `UPDATE workhorse.schedule_definition SET last_evaluated_at = CASE
        WHEN schedule_name = 'budget-examples' THEN '2026-09-14T10:00:00Z'::timestamptz
        ELSE '2026-09-14T10:13:30Z'::timestamptz END`,
    );
    const now = new Date("2026-09-14T10:13:30Z");
    await queue.fireDueSchedules([DEMO_SCHEDULE_NAMESPACE], now, 10, 60_000);
    await queue.fireDueSchedules([DEMO_SCHEDULE_NAMESPACE], now, 10, 60_000);
    const occurrences = await pool.query(
      "SELECT occurrence_at, task_id FROM workhorse.schedule_occurrence WHERE schedule_name = 'budget-examples'",
    );
    expect(occurrences.rows).toMatchObject([{ occurrence_at: new Date("2026-09-14T10:13:00Z") }]);
    expect(await worker.runOnce()).toBe(true);
    const dashboard = dashboardClient(createTestApplication({ workers: false }).app).dashboard;
    const { tasks } = await dashboard.tasks({
      filter: "all",
      tags: ["budget-demo"],
      page: 1,
      pageSize: 25,
    });
    expect(tasks.map(({ type }) => type).toSorted()).toEqual([
      "demo.paginated-inventory",
      "demo.provider-429",
      "demo.spaced-catalog-page",
      "demo.spaced-catalog-page",
      "demo.spaced-catalog-page",
      "demo.weighted-import",
      "demo.weighted-import",
    ]);
    expect(await taskResult(occurrences.rows[0].task_id)).toEqual({
      taskIds: expect.arrayContaining(tasks.map(({ id }) => id)),
    });
    expect((await dashboard.queues()).budgets).toMatchObject([
      { name: "catalog-pages", rate: { limit: 1, intervalMs: 15_000, burst: 1 } },
      { name: "contact-imports", rate: { limit: 4, intervalMs: 60_000, burst: 4 } },
      { name: "inventory-calls", rate: { limit: 1, intervalMs: 45_000, burst: 1 } },
      { name: "provider-429", rate: { limit: 1, intervalMs: 15_000, burst: 1 } },
      { name: "vendor-api" },
    ]);
  });

  it("spaces page claims and delays the larger import until all four tokens fit", async () => {
    await seedBudgetExamples(database);
    const { queue } = exampleWorker();
    const pages = { taskTypes: ["demo.spaced-catalog-page"] };
    const imports = { taskTypes: ["demo.weighted-import"] };
    expect(await queue.claimMany("reader", 3, pages)).toMatchObject([{ payload: { page: 1 } }]);
    await setRefillAge("catalog-pages", 10);
    expect(await queue.claim("reader", pages)).toBeNull();
    await setRefillAge("catalog-pages", 16);
    expect(await queue.claimMany("reader", 2, pages)).toMatchObject([{ payload: { page: 2 } }]);
    expect(await queue.claimMany("importer", 2, imports)).toMatchObject([
      { payload: { contacts: 200, budgetCost: 2 } },
    ]);
    await setRefillAge("contact-imports", 16);
    expect(await queue.claim("importer", imports)).toBeNull();
    const [budget] = await queue.budgetStatuses(["contact-imports"]);
    expect(budget!.availableTokens).toBeGreaterThanOrEqual(3);
    expect(budget!.blockedReady).toBe(1);
    await setRefillAge("contact-imports", 31);
    expect(await queue.claim("importer", imports)).toMatchObject({
      payload: { contacts: 400, budgetCost: 4 },
    });
  });

  it("holds both queues after the simulated 429, then refills from zero", async () => {
    await seedBudgetExamples(database);
    const { worker, queue } = exampleWorker();
    expect(await worker.runOnce()).toBe(true);
    const [status] = await queue.budgetStatuses(["provider-429"]);
    expect(status).toMatchObject({
      cooldownUntil: expect.any(Date),
      availableTokens: 0,
      blockedReady: 2,
    });
    const dashboard = dashboardClient(createTestApplication({ workers: false }).app).dashboard;
    const { tasks } = await dashboard.tasks({
      filter: "all",
      tags: ["shared-cooldown"],
      page: 1,
      pageSize: 25,
    });
    expect(tasks).toHaveLength(3);
    const caller = tasks.find(({ type }) => type === "demo.provider-429")!;
    expect(await taskResult(caller.id)).toEqual({
      simulatedStatus: 429,
      cooldownUntil: status!.cooldownUntil!.toISOString(),
      taskIds: expect.arrayContaining(
        tasks.filter(({ id }) => id !== caller.id).map(({ id }) => id),
      ),
    });
    const followUp = (target: string) =>
      queue.claim("sender", { queue: target, taskTypes: ["demo.provider-follow-up"] });
    expect(await followUp(DEMO_QUEUE)).toBeNull();
    expect(await followUp(DEMO_REPORT_EXPORT_QUEUE)).toBeNull();
    await setRefillAge("provider-429", 1);
    expect(await followUp(DEMO_QUEUE)).toBeNull();
    await setRefillAge("provider-429", 16);
    expect(await followUp(DEMO_REPORT_EXPORT_QUEUE)).toMatchObject({
      queue: DEMO_REPORT_EXPORT_QUEUE,
    });
    expect(await followUp(DEMO_QUEUE)).toBeNull();
    await setRefillAge("provider-429", 16);
    expect(await followUp(DEMO_QUEUE)).toMatchObject({ queue: DEMO_QUEUE });
  });

  it("follows inventory cursors and charges only new pages across two permit waits", async () => {
    await seedBudgetExamples(database);
    const { worker, queue } = exampleWorker();
    expect(await worker.runOnce()).toBe(true);
    const dashboard = dashboardClient(createTestApplication({ workers: false }).app).dashboard;
    const { tasks } = await dashboard.tasks({
      filter: "scheduled",
      tags: ["checkpoint-permit"],
      page: 1,
      pageSize: 25,
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.type).toBe("demo.paginated-inventory");
    const id = tasks[0]!.id;
    const resume = async (page: number) => {
      const suspended = await dashboard.taskDetail({ id });
      expect(suspended.current.runtime).toMatchObject({
        workerId: null,
        attempt: 1,
        checkpointPermit: {
          name: `fetch-page-${page}`,
          budget: "inventory-calls",
          cost: 1,
          denialCount: 1,
        },
      });
      expect(suspended.checkpoints).toHaveLength(page - 1);
      await resumeInventoryTask(id, { queue, worker });
      return suspended.checkpoints.at(-1)!;
    };
    const first = await resume(2);
    const second = await resume(3);
    const completed = await dashboard.taskDetail({ id });
    expect(completed.checkpoints).toMatchObject([first, second, { name: "fetch-page-3" }]);
    expect(completed.checkpoints).toMatchObject([
      { name: "fetch-page-1", attempt: 1 },
      { name: "fetch-page-2", attempt: 1 },
      { name: "fetch-page-3", attempt: 1 },
    ]);
    const fences = completed.checkpoints.map(({ fenceToken }) => fenceToken);
    expect(new Set(fences).size).toBe(3);
    expect(completed.events.filter(({ type }) => type === "claimed")).toHaveLength(3);
    expect(
      completed.events.filter(({ type }) => type === "checkpoint_permit_elapsed"),
    ).toHaveLength(2);
    expect(completed.current.outcome).toMatchObject({
      state: "succeeded",
      attempt: 1,
      result: {
        totalItems: 5,
        pages: [
          {
            cursor: null,
            nextCursor: "SKU-1042",
            fence: fences[0],
            items: ["SKU-1041", "SKU-1042"],
          },
          {
            cursor: "SKU-1042",
            nextCursor: "SKU-1044",
            fence: fences[1],
            items: ["SKU-1043", "SKU-1044"],
          },
          { cursor: "SKU-1044", nextCursor: null, fence: fences[2], items: ["SKU-1045"] },
        ],
      },
    });
  });

  it("resumes stock syncs that were queued before the paginated example", async () => {
    const { worker, queue } = exampleWorker();
    await syncBudgetExamples(queue);
    const id = await queue.enqueue(
      "demo.permitted-sync",
      { run: "previous", sku: "SKU-1042", permitBudget: "inventory-calls" },
      { queue: DEMO_QUEUE, maxAttempts: 1 },
    );
    expect(await worker.runOnce()).toBe(true);
    const dashboard = dashboardClient(createTestApplication({ workers: false }).app).dashboard;
    const suspended = await dashboard.taskDetail({ id });
    expect(suspended.current.runtime?.checkpointPermit).toMatchObject({ name: "publish-stock" });
    expect(suspended.checkpoints).toMatchObject([{ name: "read-stock", attempt: 1 }]);
    await resumeInventoryTask(id, { queue, worker });
    expect(await taskResult(id)).toMatchObject({
      attempt: 1,
      stock: { operationKey: `${id}:read-stock`, fence: suspended.checkpoints[0]!.fenceToken },
      publication: { operationKey: `${id}:publish-stock`, published: 12 },
    });
  });
});
