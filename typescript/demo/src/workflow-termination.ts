import type { Admin, Queue, Worker } from "@stablemates/workhorse";
import { DEMO_QUEUE } from "./constants.js";

const exportType = "demo.workflow.obsolete-export";

export function registerTerminationWorkflow(worker: Worker, queue: Queue, admin: Admin) {
  worker.handle("demo.workflow.termination", async (_payload, { task }) => {
    const targetTaskId = await queue.enqueue(
      exportType,
      { scenario: "termination", controllerTaskId: task.id },
      {
        queue: DEMO_QUEUE,
        maxAttempts: 1,
        idempotency: { scope: exportType, key: task.id },
        dependencies: {
          prerequisiteTaskIds: [task.id],
          onSuccess: "cancel",
          onFailure: "cancel",
          onCancellation: "cancel",
        },
      },
    );
    const target = await admin.getTask(targetTaskId);
    if (
      target?.type !== exportType ||
      target.queue !== DEMO_QUEUE ||
      target.prerequisiteTaskIds.length !== 1 ||
      target.prerequisiteTaskIds[0] !== task.id
    ) {
      throw new Error("The export must depend on this controller");
    }
    const audit = {
      actor: task.type,
      reason: "A newer report replaced this export",
      requestId: task.id,
    };
    const first = await admin.terminateTask(targetTaskId, audit);
    const replay = await admin.terminateTask(targetTaskId, audit);
    if ((first !== "terminated" && first !== "replayed") || replay !== "replayed") {
      throw new Error(`Unexpected export termination results: ${first}, ${replay}`);
    }
    return { targetTaskId, actor: audit.actor, reason: audit.reason, first, replay };
  });
  worker.handle(exportType, () => {
    throw new Error("An obsolete export must not start");
  });
}
