import type { Admin, Json, Queue, Worker } from "@stablemates/workhorse";
import { DEMO_QUEUE, DEMO_RECURRING_WAIT_TIMEOUT_MS } from "./constants.js";

export const workflowScenarios = [
  { key: "order", type: "demo.workflow.order", label: "Fulfill an order after a retry", tasks: 3 },
  {
    key: "declined-order",
    type: "demo.workflow.order",
    label: "Release stock after a decline",
    tasks: 3,
  },
  {
    key: "shipment",
    type: "demo.workflow.shipment",
    label: "Clear a shipment through customs",
    tasks: 4,
  },
  {
    key: "payment",
    type: "demo.workflow.payment",
    label: "Confirm a payment in two stages",
    tasks: 1,
  },
  {
    key: "pipeline",
    type: "demo.workflow.pipeline",
    label: "Inspect a failed publication",
    tasks: 1,
  },
  {
    key: "canceled-order",
    type: "demo.workflow.canceled-order",
    label: "Cancel an order but retain its receipt",
    tasks: 2,
  },
  {
    key: "onboarding",
    type: "demo.workflow.onboarding",
    label: "Approve a workspace request",
    tasks: 1,
  },
] as const;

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
  { queue, admin }: { queue: Queue; admin: Admin },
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

  worker.handle("demo.workflow.pipeline", async (_payload, context) => {
    const snapshot = await context.checkpoint("snapshot", () => ({ rows: [12, 18, 24] }));
    await context.checkpoint("render", () => snapshot.rows.join(","), { input: snapshot });
    throw new Error("Publication failed after render: the destination rejected the report");
  });

  worker.handle<WorkflowPayload>("demo.workflow.canceled-order", (payload, context) =>
    context.runChild("receipt", "demo.workflow.receipt", payload, childOptions),
  );
  worker.handle("demo.workflow.receipt", async (_payload, context) => {
    const canceledOrder = await context.checkpoint("cancel-order", async () => {
      const child = await admin.getTask(context.task.id);
      const order = child?.parentTaskId ? await admin.getTask(child.parentTaskId) : null;
      if (order?.type !== "demo.workflow.canceled-order" || order.queue !== DEMO_QUEUE) {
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
