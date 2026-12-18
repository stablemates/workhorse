import type { Admin, Json, Queue, Worker } from "@stablemates/workhorse";
import { sql } from "drizzle-orm";
import {
  DEMO_QUEUE,
  DEMO_RECURRING_WAIT_TIMEOUT_MS,
  DEMO_SCHEDULE_NAMESPACE,
} from "./constants.js";
import type { DemoDatabase } from "./database.js";
import { registerCompensationWorkflow } from "./workflow-compensation.js";
import { registerTerminationWorkflow } from "./workflow-termination.js";
import { registerUpdateWorkflow } from "./workflow-update.js";

const originalScenarios = [
  {
    key: "order",
    type: "demo.workflow.order",
    label: "Fulfill an order after a retry",
    tasks: 3,
    minute: 3,
  },
  {
    key: "declined-order",
    type: "demo.workflow.order",
    label: "Release stock after a decline",
    tasks: 3,
    minute: 11,
  },
  {
    key: "shipment",
    type: "demo.workflow.shipment",
    label: "Clear a shipment through customs",
    tasks: 4,
    minute: 19,
  },
  {
    key: "payment",
    type: "demo.workflow.payment",
    label: "Confirm a payment in two stages",
    tasks: 1,
    minute: 27,
  },
  {
    key: "pipeline",
    type: "demo.workflow.pipeline",
    label: "Inspect a failed publication",
    tasks: 1,
    minute: 35,
  },
  {
    key: "canceled-order",
    type: "demo.workflow.canceled-order",
    label: "Cancel an order but retain its receipt",
    tasks: 2,
    minute: 43,
  },
  {
    key: "onboarding",
    type: "demo.workflow.onboarding",
    label: "Approve a workspace request",
    tasks: 1,
    minute: 51,
  },
] as const;

const delivery = {
  key: "delivery",
  type: "demo.workflow.delivery",
  label: "Compare quotes and book a delivery",
  tasks: 4,
  minute: 55,
  handlerVersion: "delivery-v1",
  scheduleType: "demo.workflow.start-delivery",
} as const;

const deliveryScenarios = [
  delivery,
  {
    key: "canceled-delivery",
    type: "demo.workflow.canceled-delivery",
    label: "Cancel a shipping label but retain the receipt",
    tasks: 3,
    minute: 59,
  },
] as const;

const paymentInbox = {
  key: "payment-inbox",
  type: "demo.workflow.payment-inbox",
  label: "Read early payment updates in order",
  tasks: 1,
  minute: 7,
  handlerVersion: "payment-inbox-v1",
  scheduleType: "demo.workflow.start-payment-inbox",
} as const;

const checkpointRetry = {
  key: "checkpoint-retry",
  type: "demo.workflow.checkpoint-retry",
  label: "Retry a quote on the same task attempt",
  tasks: 1,
  minute: 15,
  handlerVersion: "checkpoint-retry-v1",
  scheduleType: "demo.workflow.start-checkpoint-retry",
} as const;

const compensation = {
  key: "compensation",
  type: "demo.workflow.compensation",
  label: "Release a reservation after payment fails",
  tasks: 2,
  minute: 23,
  handlerVersion: "compensation-v1",
  scheduleType: "demo.workflow.start-compensation",
} as const;

const taskUpdate = {
  key: "task-update",
  type: "demo.workflow.task-update",
  label: "Change the order quantity and check the receipt",
  tasks: 1,
  minute: 31,
  handlerVersion: "task-update-v1",
  scheduleType: "demo.workflow.start-task-update",
} as const;

const termination = {
  key: "termination",
  type: "demo.workflow.termination",
  label: "Terminate an obsolete export and repeat the request",
  tasks: 2,
  minute: 39,
} as const;

export const workflowSeeds = {
  "durable-workflows-v1": originalScenarios,
  "durable-workflows-v2": deliveryScenarios,
  "durable-workflows-v3": [paymentInbox],
  "workflow-checkpoint-retry-v1": [checkpointRetry],
  "workflow-compensation-v1": [compensation],
  "workflow-task-update-v1": [taskUpdate],
  "workflow-termination-v1": [termination],
};
export const workflowScenarios = Object.values(workflowSeeds).flat();

type WorkflowPayload = {
  scenario: (typeof workflowScenarios)[number]["key"];
  source: "workflow-seed" | "workflow-recurring" | "workflow-operator";
  label: string;
};

const childOptions = { queue: DEMO_QUEUE, maxAttempts: 1, tags: ["workflow-child"] };

function confirmed(value: Json, field: string): boolean {
  return (
    value !== null && typeof value === "object" && !Array.isArray(value) && value[field] === true
  );
}

export function registerWorkflowHandlers(
  worker: Worker,
  { queue, admin, database }: { queue: Queue; admin: Admin; database: DemoDatabase },
  waitTimeoutMs?: number,
) {
  function waitOptions(payload: WorkflowPayload) {
    const timeoutMs =
      payload.source === "workflow-recurring" ? DEMO_RECURRING_WAIT_TIMEOUT_MS : 86_400_000;
    return { timeoutMs: waitTimeoutMs ?? timeoutMs };
  }

  worker.handle<WorkflowPayload>("demo.workflow.order", async (payload, context): Promise<Json> => {
    const { "reserve-stock": stock, "authorize-payment": payment } = await context.runChildren<{
      "reserve-stock": { reservation: string };
      "authorize-payment": { authorizedOnAttempt: number };
    }>([
      { name: "reserve-stock", type: "demo.workflow.stock", payload, options: childOptions },
      {
        name: "authorize-payment",
        type: "demo.workflow.authorize",
        payload,
        options: { ...childOptions, maxAttempts: 2, retryPolicy: { type: "fixed", delayMs: 250 } },
      },
    ]);
    if (stock.status !== "succeeded") throw new Error("No stock reservation is available");
    if (payment.status !== "succeeded") {
      const released = await context.checkpoint("release-stock", () => stock.result.reservation, {
        input: stock.result,
      });
      return { status: "compensated", released, payment: payment.status };
    }
    return { status: "fulfilled", ...stock.result, ...payment.result };
  });
  worker.handle("demo.workflow.stock", (_payload, { task }) => ({ reservation: task.id }));
  worker.handle<WorkflowPayload>("demo.workflow.authorize", ({ scenario }, { task }) => {
    if (task.attempt === 1) throw new Error("Payment authorization timed out");
    if (scenario === "declined-order") throw new Error("Payment declined");
    return { authorizedOnAttempt: task.attempt };
  });

  worker.handle<WorkflowPayload>("demo.workflow.shipment", (payload, context) =>
    context.runChild("export", "demo.workflow.export", payload, childOptions),
  );
  worker.handle<WorkflowPayload>("demo.workflow.export", (payload, context) =>
    context.runChild("border", "demo.workflow.border", payload, childOptions),
  );
  worker.handle<WorkflowPayload>("demo.workflow.border", (payload, context) =>
    context.runChild("customs", "demo.workflow.customs", payload, childOptions),
  );
  worker.handle<WorkflowPayload>("demo.workflow.customs", async (payload, context) => {
    const clearance = await context.waitForSignal("customs-clearance", waitOptions(payload));
    if (!confirmed(clearance, "cleared")) throw new Error("Customs did not clear the shipment");
    return { cleared: true, customsTask: context.task.id };
  });

  worker.handle<WorkflowPayload>("demo.workflow.payment", async (payload, context) => {
    const authorization = await context.waitForSignal("authorized", waitOptions(payload));
    if (!confirmed(authorization, "authorized")) throw new Error("Payment not authorized");
    const settlement = await context.waitForSignal("settled", waitOptions(payload));
    if (!confirmed(settlement, "settled")) throw new Error("Payment not settled");
    return { authorized: true, settled: true };
  });

  worker.handleVersioned(
    paymentInbox.type,
    paymentInbox.handlerVersion,
    async (_payload, context) => {
      if (context.task.queue !== DEMO_QUEUE) throw new Error("The payment requires the demo queue");
      const mailbox = "payment-updates";
      const sends = await context.checkpoint("early-signals", async () => {
        const requestedBy = paymentInbox.type;
        const { status: legacy } = await queue.sendSignal(
          context.task.id,
          "authorized",
          { authorized: true },
          { requestedBy, idempotencyKey: "legacy-authorization" },
        );
        const send = (stage: "authorized" | "settled") =>
          queue.sendInboxSignal(
            context.task.id,
            mailbox,
            { stage },
            { requestedBy, idempotencyKey: stage },
            paymentInbox.handlerVersion,
          );
        const authorization = await send("authorized");
        const repeat = await send("authorized");
        const settlement = await send("settled");
        if (
          legacy !== "not_waiting" ||
          repeat !== "duplicate" ||
          (authorization !== "accepted" && authorization !== "duplicate") ||
          (settlement !== "accepted" && settlement !== "duplicate")
        )
          throw new Error("Unexpected early payment signal status");
        return { legacy, authorization, repeat, settlement };
      });
      const options = { timeoutMs: DEMO_RECURRING_WAIT_TIMEOUT_MS };
      const first = await context.receiveSignal(mailbox, "first-update", options);
      await context.sleep("before-settlement", 150);
      const second = await context.receiveSignal(mailbox, "second-update", options);
      return { sends, updates: [first, second] };
    },
  );

  worker.handle("demo.workflow.pipeline", async (_payload, context) => {
    const snapshot = await context.checkpoint("snapshot", () => ({ rows: [12, 18, 24] }));
    await context.checkpoint("render", () => snapshot.rows.join(","), { input: snapshot });
    throw new Error("Publication failed after render: the destination rejected the report");
  });

  worker.handle<WorkflowPayload>("demo.workflow.canceled-order", (payload, context) =>
    context.runChild("receipt", "demo.workflow.receipt", payload, childOptions),
  );
  worker.handle<WorkflowPayload>("demo.workflow.canceled-delivery", (payload, context) =>
    context.runChildren([
      {
        name: "label",
        type: "demo.workflow.label",
        payload,
        options: { ...childOptions, priority: 1, cancelWithParent: true },
      },
      { name: "receipt", type: "demo.workflow.receipt", payload, options: childOptions },
    ]),
  );
  worker.handle("demo.workflow.label", async (_payload, context) => {
    await context.sleep("print-window", 60_000);
    return { printed: true };
  });
  worker.handle("demo.workflow.receipt", async (_payload, context) => {
    const canceledOrder = await context.checkpoint("cancel-order", async () => {
      const child = await admin.getTask(context.task.id);
      const order = child?.parentTaskId ? await admin.getTask(child.parentTaskId) : null;
      if (
        child?.queue !== DEMO_QUEUE ||
        order?.queue !== DEMO_QUEUE ||
        (order.type !== "demo.workflow.canceled-order" &&
          order.type !== "demo.workflow.canceled-delivery")
      ) {
        throw new Error("The receipt requires a linked cancellation example");
      }
      const result = await queue.cancel(order.id, {
        requestedBy: "demo.workflow.receipt",
        reason: "The customer canceled the order before the receipt was ready",
      });
      if (result.state !== "canceled") throw new Error("The order was not canceled");
      return order.id;
    });
    return { canceledOrder, receipt: context.task.id };
  });

  for (const example of workflowScenarios) {
    if (!("scheduleType" in example)) continue;
    worker.handle(example.scheduleType, async (_payload, context): Promise<Json> => {
      const taskId = await context.checkpoint(`start-${example.key}`, async () => {
        const occurrence = await database.execute(sql`
          SELECT 1 FROM workhorse.schedule_occurrence
          WHERE task_id = ${context.task.id} AND namespace = ${DEMO_SCHEDULE_NAMESPACE}
            AND schedule_name = ${`workflow.${example.key}`}
        `);
        if (context.task.queue !== DEMO_QUEUE || !occurrence.rows.length) {
          throw new Error(`Only the ${example.key} schedule can start this task`);
        }
        return queue.enqueue(
          example.type,
          { source: "workflow-recurring", scenario: example.key, label: example.label },
          {
            queue: DEMO_QUEUE,
            maxAttempts: 1,
            handlerVersion: example.handlerVersion,
            idempotency: { scope: example.type, key: context.task.id },
          },
        );
      });
      if (example === delivery) return { deliveryTaskId: taskId };
      if (example === paymentInbox) return { inboxTaskId: taskId };
      return { taskId };
    });
  }
  worker.handleVersioned(
    checkpointRetry.type,
    checkpointRetry.handlerVersion,
    async (_, context) => {
      const currentFence = context.task.fenceToken.toString();
      const request = await context.checkpoint("prepare-quote", () => ({
        shipment: context.task.id,
        firstFence: currentFence,
      }));
      const quote = await context.retryCheckpoint("quote", request, 2, 150, () => {
        if (request.firstFence === currentFence)
          throw new Error("The first quote request timed out");
        return { carrier: "rail", cost: 12 };
      });
      return { ...request, quote, resumedFence: currentFence, attempt: context.task.attempt };
    },
  );
  registerCompensationWorkflow(worker);
  registerUpdateWorkflow(worker, queue);
  registerTerminationWorkflow(worker, queue, admin);

  worker.handleVersioned(delivery.type, delivery.handlerVersion, async (_payload, context) => {
    const quotes = await context.runChildrenAllIn<{ road: number; rail: number }>("quotes", [
      { name: "road", type: "demo.workflow.quote", payload: "road", options: childOptions },
      { name: "rail", type: "demo.workflow.quote", payload: "rail", options: childOptions },
    ]);
    const carrier = quotes.road <= quotes.rail ? "road" : "rail";
    const booking = await context.runChildIn(
      "booking",
      "reserve",
      "demo.workflow.book",
      { carrier, cost: quotes[carrier] },
      childOptions,
    );
    return { registeredVersion: delivery.handlerVersion, quotes, booking };
  });
  worker.handle("demo.workflow.quote", (carrier) => (carrier === "road" ? 18 : 12));
  worker.handle<{ carrier: string; cost: number }>("demo.workflow.book", (quote, { task }) => ({
    ...quote,
    reservation: task.id,
  }));

  worker.handle<WorkflowPayload>("demo.workflow.onboarding", async (payload, context) => {
    const decision = await context.waitForHuman(
      "approve-workspace",
      {
        summary: "Approve the workspace request for the sample team?",
        dashboard: { quickAction: { label: "Approve", result: { approved: true } } },
      },
      waitOptions(payload),
    );
    return { approved: confirmed(decision, "approved") };
  });
}
