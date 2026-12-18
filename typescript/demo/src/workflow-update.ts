import type { Queue, Worker } from "@stablemates/workhorse";

export function registerUpdateWorkflow(worker: Worker, queue: Queue) {
  const version = "task-update-v1";
  worker.handleVersioned("demo.workflow.task-update", version, async (_payload, context) => {
    const { id, type } = context.task;
    await context.publishState({ quantity: 1 });
    const status = await queue.requestTaskUpdate(id, version, id, type, { quantity: 2 });
    if (status !== "pending" && status !== "applied") {
      throw new Error(`The quantity update returned ${status}`);
    }

    const update = await context.receiveUpdate("quantity");
    if (update.requestId !== id) throw new Error("Unexpected quantity update");
    if (update.status === "delivered") {
      const current = await context.getTaskState();
      if (!current) throw new Error("No published quantity");
      await context.acknowledgeUpdate("quantity", update.requestId, current.revision, {
        decision: "applied",
        state: update.input,
        result: { before: current.state, after: update.input },
      });
    }

    const receipt = await queue.getTaskUpdate(id, update.requestId);
    const published = await context.getTaskState();
    if (receipt?.status !== "applied" || !published) throw new Error("Quantity update not applied");
    return { update: { ...update }, receipt: { ...receipt }, published: { ...published } };
  });
}
