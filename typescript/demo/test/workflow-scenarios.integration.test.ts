import { setTimeout as sleep } from "node:timers/promises";
import {
  Queue,
  SignalIdempotencyConflictError,
  type SignalWait,
  type Worker,
} from "@stablemates/workhorse";
import { describe, expect, it, vi } from "vitest";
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
  enqueueWorkflowExample,
  seedWorkflows,
  workflowSchedules,
  WORKFLOW_SEED_NAMES,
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
  else registerWorkflowHandlers(worker, { ...adapter, database }, timeoutMs);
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
linkedTypes.add("demo.workflow.label");
linkedTypes.add("demo.workflow.release-reservation");
linkedTypes.add("demo.workflow.obsolete-export");

const originalMarkers = ["durable-workflows-v1", "durable-workflows-v2", "durable-workflows-v3"];
const seedCases = [
  { existing: [], added: 14 },
  { existing: originalMarkers.slice(0, 1), added: 7 },
  { existing: originalMarkers.slice(0, 2), added: 5 },
  { existing: originalMarkers, added: 4 },
];

describe("workflow examples", () => {
  it.each(seedCases)(
    "adds $added roots once across concurrent starts and a restart",
    async ({ existing, added }) => {
      await pool.query("INSERT INTO public.workhorse_demo_seed (name) SELECT unnest($1::text[])", [
        existing,
      ]);
      expect(await seedDemoData(database, false)).toEqual({
        seeded: false,
        taskIds: [],
        historicalTaskCount: 0,
      });
      expect((await admin.listTasks()).items).toEqual([]);
      const batches = await Promise.all([seedWorkflows(database), seedWorkflows(database)]);
      const expected = workflowScenarios.slice(-added);
      expect(batches.map((batch) => batch.length).toSorted()).toEqual([0, added]);
      expect(await seedWorkflows(database)).toEqual([]);
      const roots = await Promise.all(batches.flat().map((id) => admin.getTask(id)));
      expect(roots.map((task) => task?.payload)).toEqual(
        expected.map(({ key, label }) => ({
          scenario: key,
          label,
          source: "workflow-seed",
        })),
      );
      expect((await admin.listTasks()).items).toHaveLength(expected.length);
      const pins = await pool.query(
        "SELECT task_type, handler_version FROM workhorse.task WHERE handler_version IS NOT NULL ORDER BY task_type",
      );
      expect(pins.rows).toEqual(
        expected
          .filter((example) => "handlerVersion" in example)
          .map(({ type, handlerVersion }) => ({ task_type: type, handler_version: handlerVersion }))
          .toSorted((left, right) => left.task_type.localeCompare(right.task_type)),
      );
      const markers = await pool.query("SELECT name FROM public.workhorse_demo_seed ORDER BY name");
      expect(markers.rows.map(({ name }) => name)).toEqual(WORKFLOW_SEED_NAMES.toSorted());
    },
  );

  it.each(["checkpoint-retry", "compensation", "task-update", "termination"])(
    "adds only the missing %s scenario on an existing database",
    async (scenario) => {
      const missing = `workflow-${scenario}-v1`;
      await pool.query("INSERT INTO public.workhorse_demo_seed (name) SELECT unnest($1::text[])", [
        WORKFLOW_SEED_NAMES.filter((name) => name !== missing),
      ]);
      const roots = await seedWorkflows(database);
      expect(roots).toHaveLength(1);
      expect(await admin.getTask(roots[0]!)).toMatchObject({
        type: `demo.workflow.${scenario}`,
        payload: { scenario, source: "workflow-seed" },
      });
      expect(await seedWorkflows(database)).toEqual([]);
    },
  );

  it.each(seedCases)(
    "rolls back the new markers and $added roots if the enqueue fails",
    async ({ existing, added }) => {
      await pool.query("INSERT INTO public.workhorse_demo_seed (name) SELECT unnest($1::text[])", [
        existing,
      ]);
      const enqueue = Queue.prototype.enqueueMany;
      const failure = vi
        .spyOn(Queue.prototype, "enqueueMany")
        .mockImplementationOnce(async function (this: Queue, requests) {
          await enqueue.call(this, requests);
          throw new Error("Interrupted after enqueue");
        });
      try {
        await expect(seedWorkflows(database)).rejects.toThrow("Interrupted after enqueue");
      } finally {
        failure.mockRestore();
      }
      expect((await admin.listTasks()).items).toEqual([]);
      const markers = await pool.query("SELECT name FROM public.workhorse_demo_seed ORDER BY name");
      expect(markers.rows.map(({ name }) => name)).toEqual(existing);
      expect(await seedWorkflows(database)).toHaveLength(added);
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
    expect(seeded.taskIds).toHaveLength(14);
    const roots = await pool.query(
      `SELECT task.id FROM workhorse.task task JOIN public.workhorse_demo_seed marker
         ON marker.xmin = task.xmin WHERE marker.name = $1 AND 'workflow' = ANY(task.tags)`,
      ["durable-workflows-v3"],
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
    expect(enabled).toHaveLength(original.length + 14);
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
    expect(definitions.map(({ schedule }) => schedule)).toEqual(
      [3, 11, 19, 27, 35, 43, 51, 55, 59, 7, 15, 23, 31, 39].map((minute) => `${minute} * * * *`),
    );
    const scheduledTypes = definitions.map(({ task }) => task.type);
    for (const example of workflowScenarios.filter((entry) => "handlerVersion" in entry)) {
      expect(scheduledTypes).toContain(example.scheduleType);
      expect(scheduledTypes).not.toContain(example.type);
    }
    expect(definitions.every(({ catchupPolicy }) => catchupPolicy === "skip")).toBe(true);
    await queue.syncSchedules(namespace, definitions);
    await queue.syncSchedules(namespace, definitions);
    const schedules = await queue.schedules([namespace]);
    expect(schedules).toHaveLength(14);
    const occurrence = new Date();
    occurrence.setUTCHours(occurrence.getUTCHours() + 3, 0, 0, 0);
    const minutes = definitions.map(({ schedule }) => Number.parseInt(schedule));
    for (const minute of minutes.toSorted((left, right) => left - right)) {
      occurrence.setUTCMinutes(minute);
      await queue.fireDueSchedules([namespace], occurrence, 10, 1_000);
      await queue.fireDueSchedules([namespace], occurrence, 10, 1_000);
    }
    const { items } = await admin.listTasks();
    expect(items).toHaveLength(14);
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

  it("keeps each delivery on its version across suspensions and worker restarts", async () => {
    const alternative = await queue.enqueue("demo.workflow.delivery", null, {
      handlerVersion: "delivery-v2",
    });
    const other = adapter
      .createWorker({ queue: DEMO_QUEUE })
      .handleVersioned("demo.workflow.delivery", "delivery-v2", async (_payload, context) => {
        await context.waitForSignal("dispatch", { timeoutMs: 60_000 });
        return { registeredVersion: "delivery-v2" };
      });
    expect(await createWorker().runOnce()).toBe(false);
    await run(other);
    const { taskId } = await enqueueWorkflowExample(queue, "delivery", "compare");
    async function resume() {
      const before = await admin.getTaskTimeline(taskId);
      expect(await other.runOnce()).toBe(false);
      expect(await admin.getTask(taskId)).toMatchObject({ state: "ready", currentAttempt: 1 });
      expect(await admin.getTaskTimeline(taskId)).toEqual(before);
      await run(createWorker());
    }
    await resume();
    const quotes = (await admin.getChildLineage(taskId)).records;
    expect(quotes.map(({ name }) => name).toSorted()).toEqual([
      '["quotes", "rail"]',
      '["quotes", "road"]',
    ]);
    expect(await admin.getTask(taskId)).toMatchObject({ state: "blocked" });
    await run(createWorker(), 2);
    expect((await queue.sendSignal(alternative, "dispatch", true, delivery)).status).toBe(
      "delivered",
    );
    await run(other);
    expect(await admin.getTask(alternative)).toMatchObject({
      state: "succeeded",
      result: { registeredVersion: "delivery-v2" },
    });
    await resume();
    const edges = (await admin.getChildLineage(taskId)).records;
    expect(edges).toHaveLength(3);
    const booking = edges.find(({ name }) => name === '["booking", "reserve"]')!;
    expect(await admin.getTask(booking.childTaskId)).toMatchObject({
      payload: { carrier: "rail", cost: 12 },
    });
    await run(createWorker());
    await resume();
    expect(await admin.getTask(taskId)).toMatchObject({
      state: "succeeded",
      currentAttempt: 1,
      result: {
        registeredVersion: "delivery-v1",
        quotes: { road: 18, rail: 12 },
        booking: { carrier: "rail", cost: 12, reservation: booking.childTaskId },
      },
    });
    const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
    const detail = await dashboard.taskDetail({ id: taskId });
    expect(detail.childLineage.records.map(({ name }) => name).toSorted()).toEqual([
      '["booking", "reserve"]',
      '["quotes", "rail"]',
      '["quotes", "road"]',
    ]);
    expect(detail.childLineage.records.every(({ joinedAt }) => joinedAt !== null)).toBe(true);
    expect((await admin.listTasks()).items).toHaveLength(5);
  });

  it.each([
    { key: "delivery", resultField: "deliveryTaskId", total: 11 },
    { key: "payment-inbox", resultField: "inboxTaskId", total: 5 },
    { key: "checkpoint-retry", resultField: "taskId", total: 5 },
    { key: "compensation", resultField: "taskId", total: 7 },
    { key: "task-update", resultField: "taskId", total: 5 },
  ])(
    "starts one pinned $key per occurrence and rejects a copied starter payload",
    async ({ key, resultField, total }) => {
      const type = `demo.workflow.${key}`;
      const handlerVersion = `${key}-v1`;
      const namespace = DEMO_SCHEDULE_NAMESPACE;
      await queue.syncSchedules(namespace, workflowSchedules(true));
      const schedule = (await queue.schedules([namespace])).find(
        ({ name }) => name === `workflow.${key}`,
      )!;
      const first = new Date();
      first.setUTCHours(first.getUTCHours() - 2, Number.parseInt(schedule.schedule), 0, 0);
      const fire = (at: Date) =>
        queue.fireSchedule(namespace, schedule.name, schedule.revision, at);
      const driver = await fire(first);
      expect(await fire(first)).toBeNull();
      const second = await fire(new Date(first.getTime() + 3_600_000));
      const copy = await queue.enqueue(
        `demo.workflow.start-${key}`,
        (await admin.getTask(driver!))!.payload,
        { maxAttempts: 1 },
      );
      await run(createWorker(), 3);
      expect((await admin.getTask(driver!))!.error).toBeNull();
      expect(await admin.getTask(copy)).toMatchObject({ state: "failed" });
      const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
      const { tasks } = await dashboard.tasks({
        filter: "all",
        taskType: `demo.workflow.start-${key}`,
        page: 1,
        pageSize: 25,
      });
      expect(tasks.map(({ id }) => id).toSorted()).toEqual([driver, second, copy].toSorted());
      const pins = await pool.query(
        "SELECT id, handler_version FROM workhorse.task WHERE task_type = $1",
        [type],
      );
      expect(pins.rows).toHaveLength(2);
      for (const id of [driver!, second!]) {
        const taskId = (await admin.getCheckpoint(id, `start-${key}`))!.value;
        expect(await admin.getTask(id)).toMatchObject({
          state: "succeeded",
          result: { [resultField]: taskId },
        });
        expect(pins.rows).toContainEqual({ id: taskId, handler_version: handlerVersion });
        const replay = await queue.enqueueWithResult(type, (await admin.getTask(id))!.payload, {
          handlerVersion,
          maxAttempts: 1,
          queue: DEMO_QUEUE,
          idempotency: { scope: type, key: id },
        });
        expect(replay).toMatchObject({ outcome: "replayed", taskId });
      }
      if (key === "delivery") {
        await run(createWorker(), 12);
      } else if (key === "task-update") {
        await run(createWorker(), 2);
      } else {
        await run(createWorker(), 2);
        await sleep(200);
        await queue.tick();
        await run(createWorker(), 2);
      }
      expect((await admin.listTasks()).items).toHaveLength(total);
      for (const { id } of pins.rows) {
        expect(await admin.getTask(id)).toMatchObject({
          state: key === "compensation" ? "failed" : "succeeded",
          payload: { source: "workflow-recurring" },
        });
      }
    },
  );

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

  it.each([false, true])(
    "replays the first inbox receive after a restart and takes the next update (sends already committed: %s)",
    async (sent) => {
      const { taskId } = await enqueueWorkflowExample(queue, "payment-inbox", "inbox-request");
      const backlog = await pool.query(
        "SELECT * FROM workhorse.handler_version_backlog_v1('demo', '{}', NULL)",
      );
      expect(backlog.rows).toMatchObject([
        {
          task_type: "demo.workflow.payment-inbox",
          handler_version: "payment-inbox-v1",
          matched: false,
        },
      ]);
      const mailbox = "payment-updates";
      const requestedBy = "demo.workflow.payment-inbox";
      const updates = [{ stage: "authorized" }, { stage: "settled" }];
      const priorSends = [];
      for (const update of sent ? updates : []) {
        priorSends.push(
          await queue.sendInboxSignal(
            taskId,
            mailbox,
            update,
            { requestedBy, idempotencyKey: update.stage },
            "payment-inbox-v1",
          ),
        );
      }
      expect(priorSends).toEqual(sent ? ["accepted", "accepted"] : []);
      const sends = {
        legacy: "not_waiting",
        authorization: sent ? "duplicate" : "accepted",
        repeat: "duplicate",
        settlement: sent ? "duplicate" : "accepted",
      };
      const inbox = async () =>
        (
          await pool.query(
            `SELECT mailbox, requested_by, receive_id, payload FROM workhorse.task_signal_inbox
         WHERE task_id = $1 ORDER BY position`,
            [taskId],
          )
        ).rows;
      await run(createWorker());
      expect(await admin.getTask(taskId)).toMatchObject({ state: "scheduled", currentAttempt: 1 });
      expect(await admin.getCheckpoint(taskId, "early-signals")).toMatchObject({ value: sends });
      const first = {
        mailbox,
        requested_by: requestedBy,
        receive_id: "first-update",
        payload: updates[0],
      };
      const second = { mailbox, requested_by: requestedBy, receive_id: null, payload: updates[1] };
      expect(await inbox()).toEqual([first, second]);
      await sleep(200);
      await queue.tick();
      await run(createWorker());
      expect(await inbox()).toEqual([first, { ...second, receive_id: "second-update" }]);
      expect(await admin.getTask(taskId)).toMatchObject({ state: "succeeded", currentAttempt: 1 });
      const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
      const detail = await dashboard.taskDetail({ id: taskId });
      expect(detail.current.outcome?.result).toEqual({ sends, updates });
      const { items } = await admin.getTaskTimeline(taskId);
      const events = (type: string) =>
        items.filter((item) => item.kind === "event" && item.eventType === type);
      expect(events("signal_rejected")).toContainEqual(
        expect.objectContaining({
          details: expect.objectContaining({ name: "authorized", reason: "not_waiting" }),
        }),
      );
      const received = {
        attempt: sent ? null : 1,
        details: { mode: "inbox", name: mailbox, receive_id: null },
      };
      expect(events("signal_received")).toMatchObject([received, received]);
      expect(events("signal_replayed")).toMatchObject([
        { attempt: 1, details: { mode: "inbox", name: mailbox, receive_id: "first-update" } },
      ]);
      expect(events("signal_waiting")).toEqual([]);
    },
  );

  it("retries only the quote after a worker restart on the same attempt", async () => {
    const { taskId } = await enqueueWorkflowExample(queue, "checkpoint-retry", "quote-request");
    await run(createWorker());
    expect(await admin.getTask(taskId)).toMatchObject({ state: "scheduled", currentAttempt: 1 });
    const prepared = await admin.getCheckpoint(taskId, "prepare-quote");
    expect(prepared).toMatchObject({ value: { shipment: taskId } });
    expect(await admin.getCheckpoint(taskId, "quote")).toBeNull();
    expect(await admin.listWaits(taskId)).toMatchObject([{ attempt: 1, durationMs: 150 }]);
    await sleep(200);
    await queue.tick();
    await run(createWorker());
    expect(await admin.getCheckpoint(taskId, "prepare-quote")).toEqual(prepared);
    const retry = await pool.query(
      "SELECT checkpoint_name, starts, max_starts FROM workhorse.task_checkpoint_retry WHERE task_id = $1",
      [taskId],
    );
    expect(retry.rows).toEqual([{ checkpoint_name: "quote", starts: 2, max_starts: 2 }]);
    const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
    const saved = await admin.getCheckpoint(taskId, "quote");
    expect(saved!.fenceToken).not.toBe(prepared!.fenceToken);
    expect((await dashboard.taskDetail({ id: taskId })).current.outcome?.result).toEqual({
      shipment: taskId,
      quote: { carrier: "rail", cost: 12 },
      attempt: 1,
      firstFence: prepared!.fenceToken.toString(),
      resumedFence: saved!.fenceToken.toString(),
    });
  });

  it("releases stock once on a later tick after the reservation task fails", async () => {
    const { taskId } = await enqueueWorkflowExample(queue, "compensation", "reserve-1");
    const input = { sourceTaskId: taskId, reservation: `stock:${taskId}` };
    await run(createWorker());
    expect(await admin.getTask(taskId)).toMatchObject({
      state: "failed",
      maxAttempts: 1,
      error: { message: "Payment declined after stock reservation" },
      childTaskIds: [],
    });
    const checkpoint = await admin.getCheckpoint(taskId, "reserve-stock");
    expect(checkpoint).toMatchObject({ value: { ...input, status: "reserved" } });
    expect((await admin.listTasks()).items).toHaveLength(1);

    await queue.tick();
    const { rows } = await pool.query<{ cleanup_task_id: string }>(
      `SELECT checkpoint_name, input_fingerprint, cleanup_task_id
       FROM workhorse.task_compensation WHERE task_id = $1`,
      [taskId],
    );
    expect(rows).toEqual([
      {
        checkpoint_name: "reserve-stock",
        input_fingerprint: checkpoint!.inputFingerprint,
        cleanup_task_id: expect.any(String),
      },
    ]);
    await run(createWorker());
    await queue.tick();
    expect((await admin.listTasks()).items).toHaveLength(2);
    expect(await admin.getTask(rows[0]!.cleanup_task_id)).toMatchObject({
      type: "demo.workflow.release-reservation",
      parentTaskId: null,
      state: "succeeded",
      result: { ...input, status: "released" },
    });
    const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
    const release = await dashboard.taskDetail({ id: rows[0]!.cleanup_task_id });
    expect(release.current.outcome?.result).toEqual({ ...input, status: "released" });
  });

  it("applies a quantity update in one claim and keeps the receipt after completion", async () => {
    const { taskId } = await enqueueWorkflowExample(queue, "task-update", "quantity-request");
    await run(createWorker());
    const receipt = {
      status: "applied",
      result: { before: { quantity: 1 }, after: { quantity: 2 } },
      reason: null,
    };
    expect(await admin.getTask(taskId)).toMatchObject({
      state: "succeeded",
      currentAttempt: 1,
      maxAttempts: 1,
    });
    const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
    expect((await dashboard.taskDetail({ id: taskId })).current.outcome?.result).toEqual({
      update: {
        requestId: taskId,
        actor: "demo.workflow.task-update",
        input: { quantity: 2 },
        status: "delivered",
      },
      receipt,
      published: { state: { quantity: 2 }, revision: 1 },
    });
    expect(await queue.getTaskState(taskId)).toBeNull();
    expect(await queue.getTaskUpdate(taskId, taskId)).toEqual(receipt);
    expect((await admin.listTasks()).items).toHaveLength(1);
  });

  it("terminates only the obsolete export and records the request once", async () => {
    await queue.syncSchedules(DEMO_SCHEDULE_NAMESPACE, workflowSchedules(true));
    const schedule = (await queue.schedules([DEMO_SCHEDULE_NAMESPACE])).find(
      ({ name }) => name === "workflow.termination",
    )!;
    const occurrence = new Date();
    occurrence.setUTCHours(occurrence.getUTCHours() - 1, 39, 0, 0);
    const taskId = (await queue.fireSchedule(
      DEMO_SCHEDULE_NAMESPACE,
      schedule.name,
      schedule.revision,
      occurrence,
    ))!;
    const worker = createWorker();
    await run(worker);
    const { items } = await admin.listTasks();
    expect(items).toHaveLength(2);
    const target = items.find(({ type }) => type === "demo.workflow.obsolete-export")!;
    expect(target).toMatchObject({
      state: "canceled",
      prerequisiteTaskIds: [taskId],
      dependencyPolicy: { onSuccess: "cancel", onFailure: "cancel", onCancellation: "cancel" },
    });
    const actor = "demo.workflow.termination";
    const reason = "A newer report replaced this export";
    expect(await admin.getTask(taskId)).toMatchObject({
      state: "succeeded",
      maxAttempts: 1,
      payload: { source: "workflow-recurring", scenario: "termination" },
    });
    const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
    expect((await dashboard.taskDetail({ id: taskId })).current.outcome?.result).toEqual({
      targetTaskId: target.id,
      actor,
      reason,
      first: "terminated",
      replay: "replayed",
    });
    const records = await pool.query(
      "SELECT task_id, requested_by, reason FROM workhorse.task_termination",
    );
    expect(records.rows).toEqual([{ task_id: target.id, requested_by: actor, reason }]);
    const exportDetail = await dashboard.taskDetail({ id: target.id });
    expect(exportDetail.events.filter(({ type }) => type === "canceled")).toMatchObject([
      { details: { source: "immediate", requested_by: actor, reason } },
    ]);
    const timeline = await admin.getTaskTimeline(target.id);
    expect(timeline.items.filter(({ kind }) => kind === "attempt")).toEqual([]);
    expect(
      await admin.runTaskNow(target.id, {
        actor: "workflow-test",
        reason: "Check that the export cannot start",
        requestId: "run-obsolete-export",
      }),
    ).toMatchObject({ status: "not_scheduled", state: "canceled" });
    await queue.tick();
    expect(await worker.runOnce()).toBe(false);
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

  it("queues cancellation for the label only and delivers it on a later tick", async () => {
    const { taskId } = await enqueueWorkflowExample(queue, "canceled-delivery", "cancel-delivery");
    const worker = createWorker();
    await run(worker, 2);
    const { records } = await admin.getChildLineage(taskId);
    const label = records.find(({ name }) => name === "label")!.childTaskId;
    const receipt = records.find(({ name }) => name === "receipt")!.childTaskId;
    expect(await admin.getTask(label)).toMatchObject({ state: "scheduled" });
    expect(await admin.getTask(taskId)).toMatchObject({ state: "blocked" });
    await run(worker);
    expect(await admin.getTask(taskId)).toMatchObject({ state: "canceled" });
    expect(await admin.getTask(label)).toMatchObject({
      state: "scheduled",
      cancelRequestedAt: null,
    });
    const pending =
      "SELECT child_task_id, requested_by, reason FROM workhorse.pending_child_cancellation";
    expect((await pool.query(pending)).rows).toEqual([
      {
        child_task_id: label,
        requested_by: "demo.workflow.receipt",
        reason: "The customer canceled the order before the receipt was ready",
      },
    ]);
    await queue.tick();
    expect((await pool.query(pending)).rows).toEqual([]);
    expect(await admin.getTask(label)).toMatchObject({
      state: "canceled",
      error: {
        name: "CancellationRequested",
        requested_by: "demo.workflow.receipt",
        reason: "The customer canceled the order before the receipt was ready",
      },
    });
    expect(await admin.getTask(receipt)).toMatchObject({
      state: "succeeded",
      result: { canceledOrder: taskId },
    });
    expect(await admin.getTask(taskId)).toMatchObject({ state: "canceled" });
  });

  it("refuses to cancel a linked parent outside the two cancellation examples", async () => {
    const parent = await queue.enqueue("other-order", null);
    const other = adapter
      .createWorker({ queue: DEMO_QUEUE })
      .handle("other-order", (_payload, context) =>
        context.runChild("receipt", "demo.workflow.receipt", null, { maxAttempts: 1 }),
      );
    await run(other);
    await run(createWorker());
    const [receipt] = (await admin.getTask(parent))!.childTaskIds;
    expect(await admin.getTask(receipt!)).toMatchObject({
      state: "failed",
      error: { message: "The receipt requires a linked cancellation example" },
    });
    expect((await admin.getTask(parent))!.cancelRequestedAt).toBeNull();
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
      for (let activation = 0; activation < 44; activation += 1) {
        if (!(await worker.runOnce())) break;
      }
      await sleep(300);
      await queue.tick();
    }
    const { items } = await admin.listTasks({ limit: 30 });
    expect(items).toHaveLength(workflowScenarios.reduce((sum, example) => sum + example.tasks, 0));
    expect(items).toHaveLength(29);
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
    const retained = (await admin.listTasks({ limit: 40 })).items;
    expect(retained).toHaveLength(31);
    const { dashboard } = dashboardClient(createTestApplication({ workers: false }).app);
    for (const taskType of linkedTypes) {
      const { tasks } = await dashboard.tasks({ filter: "all", taskType, page: 1, pageSize: 25 });
      const expected = retained.filter(({ type }) => type === taskType).map(({ id }) => id);
      expect(expected.length).toBeGreaterThan(0);
      expect(tasks.map(({ id }) => id).toSorted()).toEqual(expected.toSorted());
    }
  });
});
