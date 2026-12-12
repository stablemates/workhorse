// Defines a dedicated worker process with defineWorkerProcess and runs it until SIGINT or SIGTERM,
// then drains its active tasks.
//
// Documentation: https://workhorse.run/docs/worker-processes

import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
import {
  Admin,
  createWorkhorseAdapter,
  defineWorkerProcess,
  Pool,
  Queue,
  runWorkerProcess,
  startWorkerProcess,
} from "@stablemates/workhorse";

// A guard against a stuck worker, not a performance bound. A busy PostgreSQL slows the claim, the
// checkpoint, and the completion, so the wait has a deadline that a loaded host meets.
const TASK_WAIT_MS = 30_000;

export function createDedicatedWorker(databaseUrl) {
  return defineWorkerProcess({
    adapter() {
      const pool = new Pool({ connectionString: databaseUrl, max: 11 });
      return createWorkhorseAdapter({
        database: pool,
        adaptTransaction: (transaction) => transaction,
        defaultQueue: "orders",
        close: () => pool.end(),
      });
    },
    workers: [
      {
        options: { concurrency: 8, workerName: "orders-worker" },
        configure(worker) {
          worker.handle("order.accepted", async (payload, context) =>
            context.checkpoint("prepare", async () => ({ payload, prepared: true })),
          );
        },
      },
    ],
    shutdownTimeoutMs: 20_000,
  });
}

export async function verifyDedicatedWorker(databaseUrl) {
  const runtime = await startWorkerProcess(createDedicatedWorker(databaseUrl));
  const observer = new Pool({ connectionString: databaseUrl });
  try {
    const taskId = await new Queue(observer, "orders").enqueue("order.accepted", {
      orderId: "order-42",
    });
    const admin = new Admin(observer);
    const deadline = performance.now() + TASK_WAIT_MS;
    let task;
    do {
      task = await admin.getTask(taskId);
      if (task?.state === "succeeded") return { taskId, result: task.result };
      if (task?.state === "failed" || task?.state === "canceled") {
        throw new Error(`Dedicated worker task finished in ${task.state} state`);
      }
      await delay(20);
    } while (performance.now() < deadline);
    throw new Error(
      `Dedicated worker did not finish ${taskId} within ${TASK_WAIT_MS} ms; ` +
        `its last state was ${task?.state ?? "missing"}`,
    );
  } finally {
    await runtime.shutdown();
    await observer.end();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (import.meta.url === invokedPath) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (process.argv.includes("--verify")) {
    process.stdout.write(`${JSON.stringify(await verifyDedicatedWorker(databaseUrl))}\n`);
  } else {
    await runWorkerProcess(createDedicatedWorker(databaseUrl));
  }
}
