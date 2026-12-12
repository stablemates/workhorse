import { setTimeout as sleep } from "node:timers/promises";
import {
  SignalIdempotencyConflictError,
  type SignalWait,
  type Worker,
} from "@stablemates/workhorse";
import { describe, expect, it } from "vitest";
import {
  DEMO_QUEUE,
  DEMO_RATE_LIMIT_SEED_NAME,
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
  syncDemoSchedules,
} from "../src/app.js";
import { seedBudgetExamples } from "../src/budget-examples.js";
import { DEMO_FEATURE_SHOWCASE_SEED_NAME } from "../src/feature-showcase.js";
import { createDemoWorkerAdapter, createDemoWorkerDefinition } from "../src/worker-definition.js";
import { registerWorkflowHandlers, workflowScenarios } from "../src/workflow-scenarios.js";
import {
  WORKFLOW_SEED_NAME,
  enqueueWorkflowExample,
  seedWorkflows,
  workflowSchedules,
} from "../src/workflow-seeds.js";
import { createDemoIntegrationSuite } from "./support/demo-integration.js";

const { database, pool, createTestApplication, dashboardClient } = createDemoIntegrationSuite(
  import.meta.url,
);
const adapter = createDemoWorkerAdapter(pool);
const { queue, admin } = adapter;

function createWorker(timeoutMs?: number) {
  const definition = createDemoWorkerDefinition(database, adapter, {
    concurrency: 1,
    scheduleNamespaces: [],
  });
  const worker = adapter.createWorker(definition.options);
  if (timeoutMs === undefined) definition.configure(worker);
  else registerWorkflowHandlers(worker, adapter, timeoutMs);
  return worker;
}

async function run(worker: Worker, count = 1) {
  for (let activation = 0; activation < count; activation += 1) {
    expect(await worker.runOnce()).toBe(true);
  }
}

async function expectSignalTimeout(wait: SignalWait, timeoutMs: number) {
  const task = await admin.getTask(wait.taskId);
  const startedAt = wait.deadlineAt.getTime() - timeoutMs;
  expect(startedAt).toBeGreaterThanOrEqual(task!.createdAt.getTime());
  expect(startedAt).toBeLessThanOrEqual(wait.createdAt.getTime());
}

const delivery = { requestedBy: "workflow-test", idempotencyKey: "customs-1" };
const linkedTypes = new Set<string>(workflowScenarios.map(({ type }) => type));
linkedTypes.add("demo.workflow.customs");

describe("workflow examples", () => {
  it.each([false, true])(
    "seeds once across concurrent starts and a restart (upgrade: %s)",
    async (upgrade) => {
      if (upgrade) {
        await pool.query("INSERT INTO public.workhorse_demo_seed (name) VALUES ($1)", [
          DEMO_FEATURE_SHOWCASE_SEED_NAME,
        ]);
      }
      expect(await seedDemoData(database, false)).toEqual({
        seeded: false,
        taskIds: [],
        historicalTaskCount: 0,
      });
      expect((await admin.listTasks()).items).toEqual([]);
      const batches = await Promise.all([seedWorkflows(database), seedWorkflows(database)]);
      expect(batches.map((batch) => batch.length).toSorted()).toEqual([0, 7]);
      expect(await seedWorkflows(database)).toEqual([]);
      const roots = await Promise.all(batches.flat().map((id) => admin.getTask(id)));
      expect(roots.map((task) => task?.payload)).toEqual(
        workflowScenarios.map(({ key, label }) => ({
          scenario: key,
          label,
          source: "workflow-seed",
        })),
      );
      expect((await admin.listTasks()).items).toHaveLength(7);
      const markers = await pool.query("SELECT name FROM public.workhorse_demo_seed ORDER BY name");
      expect(markers.rows.map(({ name }) => name)).toEqual(
        upgrade
          ? ["durable-workflows-v1", DEMO_FEATURE_SHOWCASE_SEED_NAME]
          : ["durable-workflows-v1"],
      );
    },
  );

  it("adds only the workflow roots after the budget seed and keeps both sets on restart", async () => {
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
      ],
    ]);
    const budgets = await seedBudgetExamples(database);
    expect(budgets).toHaveLength(7);
    const seeded = await seedDemoData(database);
    expect(seeded).toMatchObject({ seeded: true, historicalTaskCount: 0 });
    expect(seeded.taskIds).toHaveLength(7);
    const roots = await pool.query(
      `SELECT task.id FROM workhorse.task task JOIN public.workhorse_demo_seed marker
         ON marker.xmin = task.xmin WHERE marker.name = $1 AND 'workflow' = ANY(task.tags)`,
      [WORKFLOW_SEED_NAME],
    );
    expect(roots.rows.map(({ id }) => id).toSorted()).toEqual(seeded.taskIds.toSorted());
    expect((await seedDemoData(database)).seeded).toBe(false);
    expect((await admin.listTasks()).items.map(({ id }) => id).toSorted()).toEqual(
      [...budgets, ...seeded.taskIds].toSorted(),
    );
  });

  it("removes only workflow schedules when disabled and restores them when enabled", async () => {
    const schedules = () => queue.schedules([DEMO_SCHEDULE_NAMESPACE]);
    await syncDemoSchedules(pool, false);
    const original = await schedules();
    expect(original.some(({ name }) => name === "budget-examples")).toBe(true);
    expect(original.some(({ name }) => name.startsWith("workflow."))).toBe(false);
    await syncDemoSchedules(pool, true);
    const enabled = await schedules();
    expect(enabled).toHaveLength(original.length + 7);
    expect(enabled).toEqual(expect.arrayContaining(original));
    const payment = enabled.find(({ name }) => name === "workflow.payment")!;
    const occurrence = new Date();
    occurrence.setUTCHours(occurrence.getUTCHours() - 1, Number.parseInt(payment.schedule), 0, 0);
    const taskId = await queue.fireSchedule(
      DEMO_SCHEDULE_NAMESPACE,
      payment.name,
      payment.revision,
      occurrence,
    );
    await run(createWorker());
    await syncDemoSchedules(pool, false);
    expect(await schedules()).toEqual(original);
    const { items } = await admin.listSignalWaits();
    expect(items).toMatchObject([{ taskId, name: "authorized" }]);
    await expectSignalTimeout(items[0]!, 600_000);
    await syncDemoSchedules(pool, true);
    expect(await schedules()).toHaveLength(enabled.length);
  });

  it("staggered schedules do not backfill or duplicate an occurrence", async () => {
    const namespace = "workflow-test";
    const definitions = workflowSchedules(true);
    expect(new Set(definitions.map(({ schedule }) => schedule)).size).toBe(7);
    expect(definitions.every(({ catchupPolicy }) => catchupPolicy === "skip")).toBe(true);
    await queue.syncSchedules(namespace, definitions);
    await queue.syncSchedules(namespace, definitions);
    const schedules = await queue.schedules([namespace]);
    expect(schedules).toHaveLength(7);
    const occurrence = new Date();
    occurrence.setUTCHours(occurrence.getUTCHours() + 3, 0, 0, 0);
    for (const definition of definitions) {
      occurrence.setUTCMinutes(Number.parseInt(definition.schedule));
      await queue.fireDueSchedules([namespace], occurrence, 10, 1_000);
      await queue.fireDueSchedules([namespace], occurrence, 10, 1_000);
    }
    const { items } = await admin.listTasks();
    expect(items).toHaveLength(7);
    for (const { id } of items) {
      expect(await admin.getTask(id)).toMatchObject({
        payload: { source: "workflow-recurring", scenario: expect.any(String) },
        tags: [],
      });
    }
    await queue.syncSchedules(namespace, workflowSchedules(false));
    expect(await queue.schedules([namespace])).toEqual([]);
  });

  it("limits a launch to one declared example and replays its request ID", async () => {
    await expect(enqueueWorkflowExample(queue, "__proto__", "invalid")).rejects.toThrow(
      "Unknown workflow example",
    );
    const first = await enqueueWorkflowExample(queue, "pipeline", "launch", 4);
    expect(first.outcome).toBe("accepted");
    expect(await enqueueWorkflowExample(queue, "pipeline", "launch", 4)).toMatchObject({
      taskId: first.taskId,
      outcome: "replayed",
    });
    expect((await admin.listTasks()).items).toHaveLength(1);
    await run(createWorker());
    expect(await admin.getTask(first.taskId)).toMatchObject({
      state: "failed",
      currentAttempt: 1,
      priority: 4,
    });
    expect(await admin.getCheckpoint(first.taskId, "snapshot")).toMatchObject({
      value: { rows: [12, 18, 24] },
    });
    expect(await admin.getCheckpoint(first.taskId, "render")).toMatchObject({ value: "12,18,24" });
  });

  it.each(["order", "declined-order"])(
    "joins both children after an independent retry: %s",
    async (scenario) => {
      const { taskId } = await enqueueWorkflowExample(queue, scenario, "order-request");
      const worker = createWorker();
      await run(worker);
      const { records } = await admin.getChildLineage(taskId);
      expect(records).toHaveLength(2);
      const stock = records.find(({ name }) => name === "reserve-stock")!.childTaskId;
      const payment = records.find(({ name }) => name === "authorize-payment")!.childTaskId;
      await run(worker, 2);
      expect(await admin.getTask(taskId)).toMatchObject({ state: "blocked", currentAttempt: 1 });
      expect(await admin.getTask(stock)).toMatchObject({ state: "succeeded", currentAttempt: 1 });
      await sleep(300);
      await queue.tick();
      await run(createWorker(), 2);
      const declined = scenario === "declined-order";
      expect(await admin.getTask(payment)).toMatchObject({
        currentAttempt: 2,
        state: declined ? "failed" : "succeeded",
      });
      expect(await admin.getTask(taskId)).toMatchObject({
        state: "succeeded",
        currentAttempt: 1,
        result: declined
          ? { status: "compensated", released: stock, payment: "failed" }
          : { status: "fulfilled", reservation: stock, authorizedOnAttempt: 2 },
      });
      expect((await admin.getCheckpoint(taskId, "release-stock"))?.value).toBe(
        declined ? stock : undefined,
      );
      expect((await admin.listTasks()).items).toHaveLength(3);
    },
  );

  it("links the blocked shipment to customs and resumes each parent after clearance", async () => {
    const { taskId } = await enqueueWorkflowExample(queue, "shipment", "shipment-request");
    await run(createWorker(), 4);
    const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
    let parent = taskId;
    for (const name of ["export", "border", "customs"]) {
      expect(await admin.getTask(parent)).toMatchObject({ state: "blocked" });
      const { records } = await admin.getChildLineage(parent);
      expect(records).toHaveLength(parent === taskId ? 1 : 2);
      const edge = records.find((record) => record.parentTaskId === parent)!;
      expect(edge.name).toBe(name);
      expect(await dashboard.taskDetail({ id: edge.childTaskId })).toMatchObject({
        childLineage: {
          records: expect.arrayContaining([expect.objectContaining({ parentTaskId: parent })]),
        },
      });
      parent = edge.childTaskId;
    }
    const customs = parent;
    const { tasks } = await dashboard.tasks({
      filter: "all",
      queue: DEMO_QUEUE,
      taskType: "demo.workflow.customs",
      page: 1,
      pageSize: 25,
    });
    expect(tasks).toMatchObject([{ id: customs, signalWait: { name: "customs-clearance" } }]);
    expect(await dashboard.humanWaits()).toMatchObject({
      signalWaits: [{ taskId: customs, name: "customs-clearance", deadlineAt: expect.any(String) }],
    });
    const { items } = await admin.listSignalWaits();
    expect(items).toMatchObject([{ taskId: customs, name: "customs-clearance" }]);
    await expectSignalTimeout(items[0]!, 86_400_000);
    expect(
      (await queue.sendSignal(customs, "customs-clearance", { cleared: true }, delivery)).status,
    ).toBe("delivered");
    await run(createWorker(), 4);
    expect(await admin.getTask(taskId)).toMatchObject({
      state: "succeeded",
      currentAttempt: 1,
      result: { cleared: true, customsTask: customs },
    });
    expect((await admin.listTasks()).items).toHaveLength(4);
  });

  it("fails the shipment when customs receives no answer by the deadline", async () => {
    const { taskId } = await enqueueWorkflowExample(queue, "shipment", "timeout");
    await run(createWorker(10), 4);
    await sleep(30);
    await queue.tick();
    expect((await admin.listSignalWaits()).items).toEqual([]);
    expect(await admin.getTask(taskId)).toMatchObject({ state: "failed" });
  });

  it("rejects early settlement and retains a duplicate authorization only once", async () => {
    const { taskId } = await enqueueWorkflowExample(queue, "payment", "payment-request");
    const send = (name: string) =>
      queue.sendSignal(
        taskId,
        name,
        { [name]: true },
        {
          requestedBy: "workflow-test",
          idempotencyKey: name,
        },
      );
    const worker = createWorker();
    expect((await send("authorized")).status).toBe("not_waiting");
    await run(worker);
    expect((await send("settled")).status).toBe("not_waiting");
    expect((await send("authorized")).status).toBe("delivered");
    expect((await send("authorized")).status).toBe("duplicate");
    expect(
      (
        await queue.sendSignal(
          taskId,
          "authorized",
          { authorized: true },
          {
            requestedBy: "workflow-test",
            idempotencyKey: "different",
          },
        )
      ).status,
    ).toBe("already_delivered");
    await expect(
      queue.sendSignal(
        taskId,
        "authorized",
        { authorized: false },
        {
          requestedBy: "workflow-test",
          idempotencyKey: "authorized",
        },
      ),
    ).rejects.toBeInstanceOf(SignalIdempotencyConflictError);
    await run(worker);
    expect((await admin.listSignalWaits()).items).toMatchObject([{ taskId, name: "settled" }]);
    expect((await send("settled")).status).toBe("delivered");
    await run(createWorker());
    expect(await admin.getTask(taskId)).toMatchObject({
      state: "succeeded",
      currentAttempt: 1,
      result: { authorized: true, settled: true },
    });
    const { items } = await admin.getTaskTimeline(taskId);
    expect(
      items.filter((item) => item.kind === "event" && item.eventType === "signal_received"),
    ).toHaveLength(2);
  });

  it("leaves the receipt running only for its own canceled parent", async () => {
    const { taskId } = await enqueueWorkflowExample(queue, "canceled-order", "cancel-request");
    const worker = createWorker();
    await run(worker);
    const [receipt] = (await admin.getTask(taskId))!.childTaskIds;
    await run(worker);
    expect(await admin.getTask(taskId)).toMatchObject({ state: "canceled" });
    expect(await admin.getTask(receipt!)).toMatchObject({
      state: "succeeded",
      result: { canceledOrder: taskId, receipt },
    });
    expect(await admin.getCheckpoint(receipt!, "cancel-order")).toMatchObject({ value: taskId });
    const other = await enqueueWorkflowExample(queue, "onboarding", "unrelated");
    const unrelated = await queue.enqueue(
      "demo.workflow.receipt",
      { parentTaskId: other.taskId },
      { maxAttempts: 1 },
    );
    await run(worker, 2);
    expect(await admin.getTask(unrelated)).toMatchObject({ state: "failed" });
    expect(await admin.getTask(other.taskId)).toMatchObject({ state: "scheduled" });
  });

  it("shows the human decision and resumes onboarding with the recorded answer", async () => {
    const { taskId } = await enqueueWorkflowExample(queue, "onboarding", "workspace-request");
    await run(createWorker());
    const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
    expect((await dashboard.humanWaits()).waits).toMatchObject([
      {
        taskId,
        name: "approve-workspace",
        deadlineAt: expect.any(String),
        context: { dashboard: { quickAction: { label: "Approve", result: { approved: true } } } },
      },
    ]);
    const { tasks } = await dashboard.tasks({ filter: "waiting", page: 1, pageSize: 25 });
    expect(tasks).toMatchObject([
      { id: taskId, humanWait: { name: "approve-workspace", quickAction: { label: "Approve" } } },
    ]);
    const result = await queue.completeHumanWait(
      taskId,
      "approve-workspace",
      { approved: true },
      {
        requestedBy: "workflow-test",
        idempotencyKey: "decision-1",
      },
    );
    expect(result.status).toBe("completed");
    await run(createWorker());
    expect(await admin.getTask(taskId)).toMatchObject({
      state: "succeeded",
      result: { approved: true },
    });
  });

  it("bounds a seed generation and refreshes an example without replacing retained evidence", async () => {
    await seedWorkflows(database);
    const worker = createWorker(20);
    for (let pass = 0; pass < 2; pass += 1) {
      for (let activation = 0; activation < 24; activation += 1) {
        if (!(await worker.runOnce())) break;
      }
      await sleep(300);
      await queue.tick();
    }
    const { items } = await admin.listTasks({ limit: 30 });
    expect(items).toHaveLength(workflowScenarios.reduce((sum, example) => sum + example.tasks, 0));
    expect(items).toHaveLength(15);
    expect(items.every(({ state }) => ["failed", "succeeded", "canceled"].includes(state))).toBe(
      true,
    );
    const failed = items.find(({ type }) => type === "demo.workflow.pipeline")!;
    expect(failed.state).toBe("failed");
    await queue.syncRetentionPolicy({
      taskIdentityRetentionDays: 1,
      terminalOutcomeRetentionDays: 1,
      taskEventRetentionDays: 1,
      attemptHistoryRetentionDays: 1,
      scheduleOccurrenceRetentionDays: 1,
      statisticsRetentionDays: 1,
    });
    await queue.syncSchedules("refresh", workflowSchedules(true));
    const pipeline = (await queue.schedules(["refresh"])).find(
      ({ name }) => name === "workflow.pipeline",
    )!;
    const occurrence = new Date();
    occurrence.setUTCHours(occurrence.getUTCHours() - 1, Number.parseInt(pipeline.schedule), 0, 0);
    const previous = new Date(occurrence);
    previous.setUTCDate(previous.getUTCDate() - 3);
    const oldTask = await queue.fireSchedule("refresh", pipeline.name, pipeline.revision, previous);
    expect(oldTask).not.toBeNull();
    await run(worker);
    const phases = await queue.retainHistory({ force: true });
    expect(phases.find(({ phase }) => phase === "schedule_occurrences")).toMatchObject({
      rowsAffected: 1,
      error: null,
    });
    expect(await seedWorkflows(database)).toEqual([]);
    const refreshed = await queue.fireSchedule(
      "refresh",
      pipeline.name,
      pipeline.revision,
      occurrence,
    );
    expect(refreshed).not.toBe(oldTask);
    expect(refreshed).not.toBe(failed.id);
    await run(worker);
    expect(await admin.getTask(refreshed!)).toMatchObject({
      state: "failed",
      payload: { source: "workflow-recurring" },
    });
    expect(await admin.getCheckpoint(failed.id, "render")).toMatchObject({ value: "12,18,24" });
    const retained = (await admin.listTasks({ limit: 30 })).items;
    expect(retained).toHaveLength(17);
    const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
    for (const taskType of linkedTypes) {
      const { tasks } = await dashboard.tasks({ filter: "all", taskType, page: 1, pageSize: 25 });
      const expected = retained.filter(({ type }) => type === taskType).map(({ id }) => id);
      expect(expected.length).toBeGreaterThan(0);
      expect(tasks.map(({ id }) => id).toSorted()).toEqual(expected.toSorted());
    }
  });
});
