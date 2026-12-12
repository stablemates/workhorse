/**
 * The child process of `stdout-log-process.test.ts`. The first argument selects the case. The
 * child writes worker records through the real writer of the process, so its standard output is
 * a real pipe of the test.
 */
import { appendFileSync, writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Queue } from "../../src/queue.js";
import {
  replaceProcessStdoutLogWriter,
  stdoutLogResource,
  StdoutLogWriter,
  WorkerLogSink,
  type StdoutLogOutput,
} from "../../src/stdout-log.js";
import { Worker } from "../../src/worker.js";
import {
  workerHeartbeatReservation,
  workerHeartbeatReservationProblem,
} from "../../src/worker-internal.js";
import { runWorkerProcess } from "../../src/worker-process.js";
import { fakeWorkerDatabase } from "../support/fake-worker-database.js";

const [mode = "", copyFile] = process.argv.slice(2);
const sink = new WorkerLogSink(5, stdoutLogResource("unknown_service:nodejs"));
// The body makes each line about 520 bytes long.
const BODY = "x".repeat(345);

function writeLine(index: number): void {
  sink.info("workhorse.worker.started", BODY, { "workhorse.task.count": index });
}

/** A Queue that lends no dedicated heartbeat connection, so a worker runs on a fake database. */
class PlainQueue extends Queue {
  override [workerHeartbeatReservationProblem](): string | undefined {
    return undefined;
  }

  override [workerHeartbeatReservation](): undefined {
    return undefined;
  }
}

/** A writer whose output fails each write with EPIPE, so it reports a closed standard output. */
function closedOutputWriter(): StdoutLogWriter {
  return new StdoutLogWriter({
    write(_chunk, callback) {
      callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      return false;
    },
    writableLength: 0,
    on() {
      return this;
    },
  });
}

/** Gives each line to process.stdout, and first writes a copy of it to `file`. */
function recordStandardOutput(file: string): void {
  const output: StdoutLogOutput = {
    write(chunk, callback) {
      appendFileSync(file, chunk);
      return process.stdout.write(chunk, callback);
    },
    get writableLength() {
      return process.stdout.writableLength;
    },
    on(event, listener) {
      return process.stdout.on(event, listener);
    },
  };
  replaceProcessStdoutLogWriter(new StdoutLogWriter(output));
}

const TASK = { id: "00000000-0000-4000-8000-0000000000a1", type: "child.task", queue: "child" };

switch (mode) {
  case "closed-reader": {
    // The parent closes the read end after the first line. The writes then fail with EPIPE.
    const startedAt = Date.now();
    let index = 0;
    while (Date.now() - startedAt < 400) {
      writeLine(index);
      index += 1;
      await sleep(10);
    }
    // An application write after the close does not stop the process.
    console.log("application line");
    await sleep(50);
    break;
  }
  case "stalled-reader": {
    // 5 lines every 5 ms for 5 s. The parent reads nothing for the first 3 s.
    let written = 0;
    let ticks = 0;
    let maxPending = 0;
    await new Promise<void>((resolve) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        ticks += 1;
        for (let line = 0; line < 5; line += 1) {
          writeLine(written);
          written += 1;
        }
        maxPending = Math.max(maxPending, process.stdout.writableLength);
        if (Date.now() - startedAt >= 5_000) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    process.stderr.write(`${JSON.stringify({ written, ticks, maxPending })}\n`);
    break;
  }
  case "closed-stderr": {
    // The parent closes the read end of standard error at the start.
    await sleep(300);
    const writer = closedOutputWriter();
    writer.write(Buffer.from("{}\n"), stdoutLogResource("unknown_service:nodejs"));
    // The application also writes to standard error after it is closed.
    console.error("application line");
    await sleep(200);
    writeSync(1, `${JSON.stringify({ closed: writer.closed })}\n`);
    break;
  }
  case "slow-exit": {
    for (let index = 0; index < 1_500; index += 1) writeLine(index);
    break;
  }
  case "one-shot": {
    recordStandardOutput(copyFile!);
    const { database } = fakeWorkerDatabase([TASK]);
    const worker = new Worker(new PlainQueue(database, "child"), {
      workerName: "child-worker",
      queue: "child",
      registryIntervalMs: 0,
    }).handle(TASK.type, () => null);
    if (!(await worker.runOnce())) throw new Error("the worker ran no handler");
    break;
  }
  case "process-runner": {
    recordStandardOutput(copyFile!);
    const { database } = fakeWorkerDatabase([]);
    const queue = new PlainQueue(database, "child");
    await runWorkerProcess({
      adapter: () => ({
        database,
        queue,
        admin: undefined as never,
        forTransaction: () => queue,
        adminForTransaction: () => undefined as never,
        createWorker: (options) => new Worker(queue, options),
        close: async () => {},
      }),
      workers: [
        {
          options: {
            workerName: "child-worker",
            queue: "child",
            registryIntervalMs: 0,
            pollMs: 20,
          },
          configure: (worker) => worker.handle(TASK.type, () => null),
        },
      ],
    });
    break;
  }
  default:
    throw new Error(`unknown mode ${mode}`);
}
