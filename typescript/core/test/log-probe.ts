/**
 * The TypeScript probe of the log format gate (ADR 0131 section 8, `scripts/log-format-gate.ts`).
 *
 * The probe runs the gate scenario with no telemetry provider, so the worker writes its records to
 * standard output. The probe itself writes nothing to standard output.
 *
 * The probe imports the built package `@stablemates/workhorse`, so the gate checks the packaged
 * worker. The name refers to the package that holds this file. Node.js resolves it through the
 * `import` condition of `exports` to `dist/src/index.js`. tsx adds no condition and the root
 * `tsconfig.json` has no `paths`, so nothing maps the name to the sources. The probe checks the
 * resolved file before it imports it. Run `pnpm build:runtime` or `pnpm build` before the gate.
 *
 *   WORKHORSE_LOG_PROBE_DATABASE_URL=<test database> tsx typescript/core/test/log-probe.ts
 */
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const built = fileURLToPath(new URL("../dist/src/index.js", import.meta.url));
const resolved = import.meta.resolve("@stablemates/workhorse");
if (resolved.startsWith("file:") ? fileURLToPath(resolved) !== built : true) {
  throw new Error(`@stablemates/workhorse resolves to ${resolved}, not to the built ${built}`);
}
if (!existsSync(built)) {
  throw new Error(`${built} is missing. Run pnpm build:runtime before the log format gate`);
}
const { Admin, Queue, Worker } = await import("@stablemates/workhorse");

const QUEUE = "log-probe";
const WORKER_NAME = "log-probe-worker";
const FINAL_STATES = new Set(["succeeded", "failed", "canceled"]);
const SETTLE_TIMEOUT_MS = 30_000;

const databaseUrl = process.env["WORKHORSE_LOG_PROBE_DATABASE_URL"];
if (databaseUrl === undefined || databaseUrl === "") {
  throw new Error("WORKHORSE_LOG_PROBE_DATABASE_URL is required");
}

// The worker reports this maximum as workhorse.worker.pool_max_size.
const pool = new Pool({ connectionString: databaseUrl, max: 4 });
try {
  const queue = new Queue(pool, QUEUE);
  const succeed = await queue.enqueue("log-probe.succeed", {}, { queue: QUEUE });
  const fail = await queue.enqueue("log-probe.fail", {}, { queue: QUEUE, maxAttempts: 1 });

  // The gate turns off only the notification subscription, so the worker runs polling-only. Each
  // other method is the built-in method of Queue.prototype, so its records reach the worker sink.
  Object.defineProperties(queue, {
    supportsTaskNotifications: { value: () => false, configurable: true, writable: true },
    subscribeToTaskNotifications: { value: undefined, configurable: true, writable: true },
  });
  const worker = new Worker(queue, { queue: QUEUE, concurrency: 1, workerName: WORKER_NAME })
    .handle("log-probe.succeed", () => ({}))
    .handle("log-probe.fail", () => {
      throw new Error("log probe failure");
    });

  // An Admin record is not a worker record, so these reads write nothing to standard output.
  const admin = new Admin(pool, QUEUE);
  const running = worker.run();
  try {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    for (;;) {
      const tasks = await Promise.all([admin.getTask(succeed), admin.getTask(fail)]);
      if (tasks.every((task) => task !== null && FINAL_STATES.has(task.state))) break;
      if (Date.now() > deadline) throw new Error("the probe tasks did not reach a final state");
      await sleep(50);
    }
  } finally {
    worker.stop();
    await running;
  }
} finally {
  await pool.end();
}
