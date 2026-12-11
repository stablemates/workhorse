import {
  execFileSync,
  spawn,
  type ChildProcess,
  type ChildProcessByStdio,
} from "node:child_process";
import { closeSync, constants, existsSync, openSync, readSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { STDOUT_PENDING_LIMIT_BYTES } from "../src/stdout-log.js";

// Each case starts the child with a real pipe on its standard output (ADR 0131 section 5.6).
const tsx = createRequire(import.meta.url).resolve("tsx");
const child = fileURLToPath(new URL("./fixtures/stdout-log-child.ts", import.meta.url));
const stalledStderrChild = fileURLToPath(
  new URL("./fixtures/stalled-stderr-child.mjs", import.meta.url),
);
const builtWriter = fileURLToPath(new URL("../dist/src/stdout-log.js", import.meta.url));
const TIMEOUT_MS = 30_000;

type Line = {
  severityText: string;
  eventName?: string;
  body: string;
  attributes: Record<string, unknown>;
};

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

function start(
  args: readonly string[],
  environment: NodeJS.ProcessEnv = {},
): ChildProcessByStdio<null, Readable, Readable> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("OTEL_") && key !== "WORKHORSE_LOG_LEVEL") env[key] = value;
  }
  return spawn(process.execPath, ["--import", tsx, child, ...args], {
    env: { ...env, ...environment },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function collect(stream: Readable): () => string {
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString("utf8");
}

async function exitOf(
  process: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (process.exitCode !== null || process.signalCode !== null) {
    return { code: process.exitCode, signal: process.signalCode };
  }
  return new Promise((resolve) => {
    process.once("close", (code, signal) => resolve({ code, signal }));
  });
}

function parseLines(text: string): Line[] {
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Line);
}

function longest(selected: readonly Line[]): number {
  return Math.max(0, ...selected.map((line) => Buffer.byteLength(`${JSON.stringify(line)}\n`)));
}

async function copyFile(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "workhorse-stdout-log-"));
  directories.push(directory);
  return path.join(directory, "copy.ndjson");
}

// The copy holds each line that the writer got. Standard output must end with the same lines.
async function expectCompleteOutput(stdout: string, copy: string): Promise<Line[]> {
  const copied = await readFile(copy, "utf8");
  expect(stdout.endsWith("\n")).toBe(true);
  expect(stdout).toBe(copied);
  return parseLines(copied);
}

async function runOnceChild(level: string | undefined): Promise<Line[]> {
  const copy = await copyFile();
  const running = start(
    ["one-shot", copy],
    level === undefined ? {} : { WORKHORSE_LOG_LEVEL: level },
  );
  const stdout = collect(running.stdout);
  collect(running.stderr);
  expect(await exitOf(running)).toEqual({ code: 0, signal: null });
  const lines = await expectCompleteOutput(stdout(), copy);
  const finished = lines.find((line) => line.eventName === "workhorse.task.execution_finished");
  expect(finished?.attributes["workhorse.handler.outcome"]).toBe("succeeded");
  return lines;
}

describe("standard output writer in a child process", () => {
  it(
    "[closed reader] exits 0 with one report when the reader closes",
    async () => {
      const running = start(["closed-reader"]);
      const stderr = collect(running.stderr);
      await new Promise<void>((resolve) => {
        running.stdout.once("data", () => resolve());
      });
      running.stdout.destroy();
      expect(await exitOf(running)).toEqual({ code: 0, signal: null });
      expect(
        stderr()
          .split("\n")
          .filter((line) => line.includes("Workhorse")),
      ).toEqual(["Workhorse stopped writing log records because standard output is closed"]);
    },
    TIMEOUT_MS,
  );

  it(
    "[stalled reader] holds at most the limit, keeps the timers, and reports each drop",
    async () => {
      const running = start(["stalled-reader"]);
      const stderr = collect(running.stderr);
      // The parent reads nothing for 3 s, and then reads to the end.
      await sleep(3_000);
      const stdout = collect(running.stdout);
      expect(await exitOf(running)).toEqual({ code: 0, signal: null });

      const report = JSON.parse(stderr().trim().split("\n").at(-1)!) as {
        written: number;
        ticks: number;
        maxPending: number;
      };
      const text = stdout();
      expect(text.endsWith("\n")).toBe(true);
      const lines = parseLines(text);
      const dropRecords = lines.filter(
        (line) => line.eventName === "workhorse.log.records_dropped",
      );
      const arrived = lines
        .filter((line) => line.eventName !== "workhorse.log.records_dropped")
        .map((line) => line.attributes["workhorse.task.count"] as number);
      expect(dropRecords.length).toBeGreaterThan(0);
      expect(report.maxPending).toBeLessThanOrEqual(
        STDOUT_PENDING_LIMIT_BYTES +
          longest(lines.filter((line) => !dropRecords.includes(line))) +
          longest(dropRecords),
      );
      // About 1,000 ticks of 5 ms in 5 s. A blocked event loop runs almost none. The bound is
      // low, so a busy machine that delays timers does not fail the test.
      expect(report.ticks).toBeGreaterThanOrEqual(200);
      // The lines arrive in order, and each one is complete.
      expect(arrived).toEqual(arrived.toSorted((a, b) => a - b));
      expect(new Set(arrived).size).toBe(arrived.length);
      // Each drop before the last line that arrived is in a drop record. The drops after it have
      // no later line, so no record reports them.
      const last = arrived.at(-1)!;
      const reported = dropRecords.reduce(
        (total, line) => total + (line.attributes["workhorse.log.dropped_records"] as number),
        0,
      );
      expect(reported).toBe(last + 1 - arrived.length);
      expect(report.written - 1 - last).toBeGreaterThanOrEqual(0);
    },
    TIMEOUT_MS,
  );

  it.skipIf(!existsSync(builtWriter))(
    "[stalled stderr] reports a closed standard output without waiting for standard error (requires the built runtime)",
    async () => {
      // Standard error of the child is a FIFO: a real pipe, in blocking mode. A pipe that Node.js
      // makes for a child is a socket, and a full socket still accepts a short write.
      const directory = await mkdtemp(path.join(tmpdir(), "workhorse-stalled-stderr-"));
      directories.push(directory);
      const fifo = path.join(directory, "stderr.fifo");
      execFileSync("mkfifo", [fifo]);
      const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
      const stderrChunks: Buffer[] = [];
      let running: ChildProcess;
      try {
        const writer = openSync(fifo, constants.O_WRONLY);
        try {
          // Plain Node.js keeps descriptor 2 of the child blocking (see the fixture).
          running = spawn(process.execPath, [stalledStderrChild, pathToFileURL(builtWriter).href], {
            stdio: ["ignore", "pipe", writer],
          });
        } finally {
          closeSync(writer);
        }
        const stdout = collect(running.stdout!);
        // The parent reads nothing of standard error for 3 s, and then reads to the end.
        await sleep(3_000);
        const buffer = Buffer.alloc(65_536);
        for (;;) {
          let count: number;
          try {
            count = readSync(reader, buffer);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
            await sleep(5);
            continue;
          }
          if (count === 0) break;
          stderrChunks.push(Buffer.from(buffer.subarray(0, count)));
        }
        expect(await exitOf(running)).toEqual({ code: 0, signal: null });
        const report = JSON.parse(stdout().trim()) as {
          writeMs: number;
          timerMs: number;
          closed: boolean;
        };
        expect(report.closed).toBe(true);
        // A report that waits for the reader of standard error takes about 2.5 s.
        expect(report.writeMs).toBeLessThan(250);
        expect(report.timerMs).toBeLessThan(1_000);
      } finally {
        closeSync(reader);
      }
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      expect(stderr.split("\n").filter((line) => line.length > 0)).toEqual([
        "Workhorse stopped writing log records because standard output is closed",
      ]);
    },
    TIMEOUT_MS,
  );

  it(
    "[closed stderr] continues with exit status 0 when standard error is closed",
    async () => {
      const running = start(["closed-stderr"]);
      const stdout = collect(running.stdout);
      running.stderr.destroy();
      expect(await exitOf(running)).toEqual({ code: 0, signal: null });
      expect(JSON.parse(stdout().trim())).toEqual({ closed: true });
    },
    TIMEOUT_MS,
  );

  it(
    "[slow exit] delivers each line to a slow reader before the process ends",
    async () => {
      const running = start(["slow-exit"]);
      const exited = exitOf(running);
      const chunks: Buffer[] = [];
      // The parent reads about 16 KiB every 10 ms: after each chunk, it pauses 10 ms for each
      // 16 KiB of that chunk. It reads to the end of the stream.
      const ended = new Promise<void>((resolve) => {
        running.stdout.once("end", resolve);
      });
      running.stdout.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        running.stdout.pause();
        setTimeout(() => running.stdout.resume(), 10 * Math.ceil(chunk.length / 16_384));
      });
      await ended;
      expect(await exited).toEqual({ code: 0, signal: null });
      const lines = parseLines(Buffer.concat(chunks).toString("utf8"));
      expect(lines.map((line) => line.attributes["workhorse.task.count"])).toEqual(
        Array.from({ length: 1_500 }, (_, index) => index),
      );
    },
    TIMEOUT_MS,
  );

  it(
    "[one-shot exit] writes the last records of runOnce at the default threshold",
    async () => {
      const lines = await runOnceChild(undefined);
      expect(lines.filter((line) => line.severityText === "DEBUG")).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "[one-shot exit] writes the last records of runOnce at debug",
    async () => {
      const events = (await runOnceChild("debug")).map((line) => line.eventName);
      const at = events.indexOf("workhorse.task.execution_finished");
      expect(events.indexOf("workhorse.handler.finished")).toBeGreaterThan(at);
    },
    TIMEOUT_MS,
  );

  it(
    "[one-shot exit] writes workhorse.worker.stopped before runWorkerProcess ends after SIGTERM",
    async () => {
      const copy = await copyFile();
      const running = start(["process-runner", copy]);
      const stdout = collect(running.stdout);
      const stderr = collect(running.stderr);
      while (!stdout().includes('"workhorse.worker.started"')) {
        if (running.exitCode !== null) break;
        await sleep(20);
      }
      running.kill("SIGTERM");
      expect(await exitOf(running)).toEqual({ code: 0, signal: null });
      const lines = await expectCompleteOutput(stdout(), copy);
      expect(lines.map((line) => line.eventName)).toContain("workhorse.worker.stopped");
      // The messages of the process runner go to standard error, so standard output holds only
      // JSON lines.
      expect(stderr()).toContain("[workhorse] Received SIGTERM");
    },
    TIMEOUT_MS,
  );
});
