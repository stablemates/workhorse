/**
 * The child process of the `[stalled stderr]` case of `stdout-log-process.test.ts`. Its descriptor 2
 * is a blocking pipe that the parent does not read. It runs on plain Node.js with the built writer,
 * because a loader such as tsx opens process.stderr before the first line of a fixture runs. That
 * makes descriptor 2 non-blocking.
 *
 * A thread fills descriptor 2. Then the main thread makes the writer report a closed standard
 * output, and measures how long the report and a 50 ms timer take. It writes the result to
 * standard output.
 */
import { writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";

const [writerModule] = process.argv.slice(2);
const { StdoutLogWriter, stdoutLogResource } = await import(writerModule);

// Blocking writes of 4 MiB of newlines. The thread does not use process.stderr, so the main thread
// reports to a full descriptor that no stream of Node.js holds yet. After a write gets EAGAIN, the
// thread waits 5 ms and writes again.
const FILLER = `
const { writeSync } = require("node:fs");
const chunk = Buffer.alloc(65536, 10);
const pause = new Int32Array(new SharedArrayBuffer(4));
let written = 0;
while (written < 4 * 1048576) {
  try {
    written += writeSync(2, chunk);
  } catch (error) {
    if (error.code !== "EAGAIN") throw error;
    Atomics.wait(pause, 0, 0, 5);
  }
}
`;

// With stdout and stderr true, Node.js does not pipe the streams of the thread into process.stdout
// and process.stderr. That pipe opens process.stderr, which makes descriptor 2 non-blocking.
const filler = new Worker(FILLER, { eval: true, stdout: true, stderr: true });
const exited = new Promise((resolve) => {
  filler.once("exit", resolve);
});
await sleep(500);

// Each write of this output fails with EPIPE, so the writer reports a closed standard output.
const writer = new StdoutLogWriter({
  write(_chunk, callback) {
    callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    return false;
  },
  writableLength: 0,
  on() {
    return this;
  },
});
const startedAt = performance.now();
writer.write(Buffer.from("{}\n"), stdoutLogResource("unknown_service:nodejs"));
const writeMs = performance.now() - startedAt;
await sleep(50);
const timerMs = performance.now() - startedAt;
writeSync(1, `${JSON.stringify({ writeMs, timerMs, closed: writer.closed })}\n`);
await exited;
