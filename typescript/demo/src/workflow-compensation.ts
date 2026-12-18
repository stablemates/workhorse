import type { Worker } from "@stablemates/workhorse";
import { DEMO_QUEUE } from "./constants.js";

type Reservation = { sourceTaskId: string; reservation: string };

export function registerCompensationWorkflow(worker: Worker) {
  worker.handleVersioned(
    "demo.workflow.compensation",
    "compensation-v1",
    async (_payload, context) => {
      const sourceTaskId = context.task.id;
      const input = { sourceTaskId, reservation: `stock:${sourceTaskId}` };
      await context.registerCompensation("reserve-stock", input, {
        queue: DEMO_QUEUE,
        type: "demo.workflow.release-reservation",
        payload: input,
      });
      await context.checkpoint("reserve-stock", () => ({ ...input, status: "reserved" }), {
        input,
      });
      throw new Error("Payment declined after stock reservation");
    },
  );

  worker.handle<Reservation>(
    "demo.workflow.release-reservation",
    ({ sourceTaskId, reservation }) => {
      if (reservation !== `stock:${sourceTaskId}`) throw new Error("Unexpected stock reservation");
      return { sourceTaskId, reservation, status: "released" };
    },
  );
}
