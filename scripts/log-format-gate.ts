// The log format gate of ADR 0131 section 8. It runs the log probe of each landed SDK against the
// test database, one SDK at a time, reads the standard output of each run, and compares the records
// with protocol/log-format/gate-expected.json.
//
//   tsx scripts/with-env.ts tsx scripts/log-format-gate.ts [--prepare]
//
// `--prepare` fetches the dependencies of each landed probe, and then exits. The default mode builds
// and runs each probe without a network fetch.
//
// Exit status: 0 when each probe passes, 1 when a probe fails, 2 when a tool does not answer as its
// `mise.toml` pin, and 128 plus the signal number after SIGINT or SIGTERM. A signal stops the
// process group of the command that runs, and the gate exits after the group has stopped and the
// gate has dropped its database.
import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { constants } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { encodeLogLine, type StdoutLogSeverity } from "../typescript/core/src/stdout-log.js";
import { createDatabaseTestHarness } from "../typescript/core/test/support/db.js";
import { repositoryRoot } from "./packages.js";
import { defaultExecutable, readPins, verifyTools } from "./verify-toolchain.js";

/** One command of a probe, run from `cwd`, a path relative to the repository root. */
export interface ProbeCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
}

/** One landed probe. Each SDK change adds its entry to {@link LANDED_PROBES}. */
export interface LogProbe {
  readonly sdk: "typescript" | "python" | "go" | "rust" | "ruby" | "jvm" | "dotnet";
  /** The `telemetry.sdk.language` value of the SDK (protocol/log-format/environment.json). */
  readonly language: string;
  /** The `mise.toml` tools that the probe needs. The gate checks each against its pin. */
  readonly tools: readonly string[];
  /** The file that the probe runs or builds, relative to the repository root. */
  readonly target: string;
  /** Fetches the dependencies of the probe. Only `--prepare` runs it. */
  readonly prepare?: ProbeCommand;
  /** Builds the probe without a network fetch, before the first run. */
  readonly build?: ProbeCommand;
  /** Runs the gate scenario. It reads `WORKHORSE_LOG_PROBE_DATABASE_URL`. */
  readonly run: ProbeCommand;
}

const tsx = createRequire(import.meta.url).resolve("tsx");

/**
 * The identity attributes that an SDK adds to a record of the unordered set, and that the rule in
 * `gate-expected.json` does not have. `docs/parity.md` documents each one: the JVM and Ruby add
 * `workhorse.worker.id` to each record of the worker, also to the maintenance and recovery records.
 * The shape check ignores such a key only for these SDKs and only when the rule does not name it.
 */
export const DOCUMENTED_EXTRA_ATTRIBUTES: Readonly<
  Partial<Record<LogProbe["sdk"], readonly string[]>>
> = {
  jvm: ["workhorse.worker.id"],
  ruby: ["workhorse.worker.id"],
};

/**
 * The probes that the prepare, build, and run steps use, and only these. The list has the seven
 * SDKs, and `scripts/log-format-gate.test.ts` requires each of them.
 */
export const LANDED_PROBES: readonly LogProbe[] = [
  {
    sdk: "typescript",
    language: "nodejs",
    tools: ["node"],
    target: "typescript/core/test/log-probe.ts",
    // The probe imports the built package @stablemates/workhorse, and refuses to run on the
    // sources. The gate does not build it: CI runs the gate after `pnpm build`, and a local run
    // needs `pnpm build:runtime` first.
    run: {
      command: process.execPath,
      args: ["--import", tsx, "typescript/core/test/log-probe.ts"],
      cwd: ".",
    },
  },
  {
    sdk: "go",
    language: "go",
    tools: ["go"],
    target: "go/internal/logprobe/main.go",
    prepare: { command: "go", args: ["-C", "go", "mod", "download"], cwd: "." },
    // The build reads only the module cache that the prepare step filled. `.build/` is ignored by
    // git.
    build: {
      command: "go",
      args: ["build", "-o", ".build/log-probe", "./internal/logprobe"],
      cwd: "go",
      env: { GOFLAGS: "-mod=readonly", GOPROXY: "off" },
    },
    run: { command: path.join(repositoryRoot, "go", ".build", "log-probe"), args: [], cwd: "go" },
  },
  {
    sdk: "ruby",
    language: "ruby",
    tools: ["ruby"],
    target: "ruby/spec/support/log_probe.rb",
    // `bundle check` fails when a gem of the lockfile is not installed. The gate does not install
    // one: `pnpm ruby:install` or `pnpm worktree:setup` installs the gems first.
    prepare: { command: "bundle", args: ["check"], cwd: "ruby" },
    // The probe needs no build. Bundler reads only the installed gems of the frozen lockfile.
    run: {
      command: "bundle",
      args: ["exec", "ruby", "spec/support/log_probe.rb"],
      cwd: "ruby",
      env: { BUNDLE_FROZEN: "true" },
    },
  },
  {
    sdk: "python",
    language: "python",
    tools: ["uv"],
    target: "python/tests/log_probe.py",
    prepare: { command: "uv", args: ["sync", "--project", "python", "--frozen"], cwd: "." },
    // The prepare step syncs the environment. The run fetches nothing and changes no lock.
    run: {
      command: "uv",
      args: [
        "run",
        "--offline",
        "--frozen",
        "--project",
        "python",
        "python",
        "python/tests/log_probe.py",
      ],
      cwd: ".",
    },
  },
  {
    sdk: "rust",
    language: "rust",
    tools: ["rust"],
    target: "rust/tests/support/log_probe.rs",
    prepare: { command: "cargo", args: ["fetch", "--locked"], cwd: "." },
    // The build reads only the registry cache that the prepare step filled. The target directory
    // is explicit, so the run step finds the binary also when the environment sets another one.
    build: {
      command: "cargo",
      args: ["build", "--offline", "--locked", "--package", "workhorse", "--example", "log_probe"],
      cwd: ".",
      env: { CARGO_TARGET_DIR: path.join(repositoryRoot, "target") },
    },
    run: {
      command: path.join(repositoryRoot, "target", "debug", "examples", "log_probe"),
      args: [],
      cwd: ".",
    },
  },
  {
    sdk: "jvm",
    language: "java",
    tools: ["java", "gradle"],
    target:
      "jvm/examples/programs/src/main/java/run/workhorse/examples/programs/LogProbeProgram.java",
    // The prepare step fetches the dependencies, and the build step then copies the jars of the
    // probe without a network fetch. The run step starts no Gradle.
    prepare: {
      command: "gradle",
      args: ["--quiet", "-p", "jvm", ":examples:programs:logProbeClassPath"],
      cwd: ".",
    },
    build: {
      command: "gradle",
      args: ["--offline", "--quiet", "-p", "jvm", ":examples:programs:logProbeClassPath"],
      cwd: ".",
    },
    run: {
      command: "java",
      args: [
        "-cp",
        "jvm/examples/programs/build/log-probe/*",
        "run.workhorse.examples.programs.LogProbeProgram",
      ],
      cwd: ".",
    },
  },
  {
    sdk: "dotnet",
    language: "dotnet",
    tools: ["dotnet"],
    target: "dotnet/tests/Workhorse.LogProbe/Workhorse.LogProbe.csproj",
    prepare: {
      command: "dotnet",
      args: ["restore", "dotnet/tests/Workhorse.LogProbe"],
      cwd: ".",
      env: { DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" },
    },
    // The build reads only the packages that the prepare step restored.
    build: {
      command: "dotnet",
      args: [
        "build",
        "dotnet/tests/Workhorse.LogProbe",
        "--no-restore",
        "--configuration",
        "Debug",
      ],
      cwd: ".",
      env: { DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" },
    },
    // The probe runs from its build output, so no build tool writes to its standard output.
    run: {
      command: "dotnet",
      args: ["dotnet/tests/Workhorse.LogProbe/bin/Debug/net10.0/Workhorse.LogProbe.dll"],
      cwd: ".",
    },
  },
];

/** The longest time that one run of a probe can take. */
const RUN_TIMEOUT_MS = 120_000;
/** The longest time that one prepare or build command can take. */
const BUILD_TIMEOUT_MS = 15 * 60_000;
/** The time that a command has after a signal before the gate sends SIGKILL to its group. */
const CANCEL_GRACE_MS = 10_000;
const GROUP_POLL_MS = 50;

const TASK_TYPES: Readonly<Record<string, "A" | "B">> = {
  "log-probe.succeed": "A",
  "log-probe.fail": "B",
};
const TOP_LEVEL_KEYS = [
  "timestamp",
  "observedTimestamp",
  "severityText",
  "severityNumber",
  "eventName",
  "body",
  "attributes",
  "resource",
  "scope",
] as const;
const SEVERITIES: Readonly<Record<string, readonly [number, StdoutLogSeverity]>> = {
  DEBUG: [5, "debug"],
  INFO: [9, "info"],
  WARN: [13, "warn"],
  ERROR: [17, "error"],
};
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
type SequenceName = "worker" | "A" | "B";

interface ShapeRule {
  readonly severityText: string;
  readonly severityNumber: number;
  readonly body: string;
  readonly attributes: Readonly<Record<string, string>>;
}

export interface GateExpected {
  readonly workerId: string;
  readonly queue: string;
  readonly typedKeys: readonly string[];
  readonly unordered: Readonly<Record<string, ShapeRule>>;
  readonly sequences: Readonly<Record<SequenceName, readonly JsonObject[]>>;
}

/** One difference of check 8. `expected` and `actual` are normalized values, or null. */
export interface GateMismatch {
  readonly sequence: SequenceName;
  readonly index: number;
  /** `eventName`, `attributes.<key>`, and so on, or null for a missing or extra record. */
  readonly key: string | null;
  readonly expected: Json;
  readonly actual: Json;
}

function jsonType(value: Json | undefined): string {
  if (value === null) return "<null>";
  if (Array.isArray(value)) return "<array>";
  return `<${typeof value}>`;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The own value of `key`, or undefined. A probe controls each key, so the gate never reads an
 * inherited property such as `constructor`.
 */
function own<T>(object: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** Adds an own property. An assignment to `__proto__` changes the prototype and adds no key. */
function setOwn<T>(object: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(object, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Structural equality of two JSON values. The order of the members of an object is not part. */
function jsonEqual(left: Json | undefined, right: Json | undefined): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => jsonEqual(value, right[index]))
    );
  }
  if (isObject(left) && isObject(right)) {
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]))
    );
  }
  return left === right;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** Checks 1 to 5 of one run, and returns the parsed records. Each failure goes to `failures`. */
export function readProbeOutput(
  stdout: Buffer,
  language: string,
  failures: string[],
): JsonObject[] {
  // A record line never starts with a byte order mark (ADR 0131 section 4.8). TextDecoder removes
  // a leading one unless ignoreBOM is true, so the gate checks the bytes and keeps the mark in the
  // text. A mark at the start of a later line stays in the text, and that line is not JSON.
  if (stdout.subarray(0, 3).equals(UTF8_BOM)) {
    failures.push("standard output starts with a UTF-8 byte order mark");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
  } catch {
    failures.push("standard output is not valid UTF-8");
    return [];
  }
  if (text.length > 0 && !text.endsWith("\n")) failures.push("the last line has no \\n");
  const lines = text.split("\n");
  lines.pop();
  const records: JsonObject[] = [];
  const resource = {
    "service.name": `unknown_service:${language}`,
    "telemetry.sdk.language": language,
  };
  for (const [index, line] of lines.entries()) {
    const where = `line ${index + 1}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      failures.push(`${where} is not JSON: ${line.slice(0, 200)}`);
      continue;
    }
    if (!isObject(parsed)) {
      failures.push(`${where} is not a JSON object`);
      continue;
    }
    const keys = Object.keys(parsed);
    const expectedKeys = TOP_LEVEL_KEYS.filter(
      (key) => key !== "eventName" || Object.hasOwn(parsed, key),
    );
    if (!isDeepStrictEqual(keys, expectedKeys)) {
      failures.push(`${where} has the keys ${keys.join(", ")}`);
      continue;
    }
    const severity = own(SEVERITIES, String(parsed["severityText"]));
    if (
      typeof parsed["timestamp"] !== "string" ||
      !TIMESTAMP.test(parsed["timestamp"]) ||
      parsed["observedTimestamp"] !== parsed["timestamp"] ||
      severity === undefined ||
      parsed["severityNumber"] !== severity[0] ||
      typeof parsed["body"] !== "string" ||
      (parsed["eventName"] !== undefined && typeof parsed["eventName"] !== "string") ||
      !isObject(parsed["attributes"]) ||
      !isDeepStrictEqual(parsed["scope"], { name: "workhorse" })
    ) {
      failures.push(`${where} is not a record of format 1: ${line.slice(0, 200)}`);
      continue;
    }
    // Check 3: the TypeScript encoder gives the same bytes, so the key order, each escape, and
    // each number text are those of format 1.
    try {
      const encoded = encodeLogLine(
        {
          timeMs: Date.parse(parsed["timestamp"]),
          severity: severity[1],
          eventName: parsed["eventName"] as string | undefined,
          body: parsed["body"],
          attributes: Object.entries(parsed["attributes"]),
        },
        {
          "service.name": String((parsed["resource"] as JsonObject)["service.name"]),
          "telemetry.sdk.language": String(
            (parsed["resource"] as JsonObject)["telemetry.sdk.language"],
          ),
        },
      );
      if (!encoded.equals(Buffer.from(`${line}\n`, "utf8"))) {
        failures.push(`${where} is not the encoding of its own record: ${line.slice(0, 200)}`);
        continue;
      }
    } catch (error) {
      failures.push(`${where} cannot be encoded again: ${String(error)}`);
      continue;
    }
    if (!isDeepStrictEqual(parsed["resource"], resource)) {
      failures.push(`${where} has the resource ${JSON.stringify(parsed["resource"])}`);
    }
    const poolSize = own(parsed["attributes"], "workhorse.worker.pool_max_size");
    if (poolSize !== undefined && poolSize !== 4) {
      failures.push(`${where} has workhorse.worker.pool_max_size ${JSON.stringify(poolSize)}`);
    }
    records.push(parsed);
  }
  return records;
}

/** Check 6: the normalized form of one record. */
export function normalizeRecord(
  record: JsonObject,
  taskIds: ReadonlyMap<string, "A" | "B">,
  typedKeys: readonly string[],
): JsonObject {
  const attributes: JsonObject = {};
  for (const [key, value] of Object.entries(record["attributes"] as JsonObject)) {
    if (key === "workhorse.task.id" && typeof value === "string") {
      setOwn(attributes, key, taskIds.get(value) ?? `<unknown task ${value}>`);
    } else if (typedKeys.includes(key)) {
      setOwn(attributes, key, jsonType(value));
    } else {
      setOwn(attributes, key, value);
    }
  }
  const normalized: JsonObject = {};
  for (const key of TOP_LEVEL_KEYS) {
    if (key === "timestamp" || key === "observedTimestamp" || key === "resource") continue;
    if (!Object.hasOwn(record, key)) continue;
    setOwn(normalized, key, key === "attributes" ? attributes : record[key]!);
  }
  return normalized;
}

/** The shape of a record. It leaves out each key of `ignored`. */
function shapeOf(record: JsonObject, ignored: readonly string[] = []): ShapeRule {
  const attributes: Record<string, string> = {};
  for (const [key, value] of Object.entries(record["attributes"] as JsonObject)) {
    if (ignored.includes(key)) continue;
    setOwn(attributes, key, jsonType(value));
  }
  return {
    severityText: String(record["severityText"]),
    severityNumber: Number(record["severityNumber"]),
    body: String(record["body"]),
    attributes,
  };
}

/**
 * Checks 6 to 8 of the debug run. Check 7 failures go to `failures`. The return value is the full
 * set of check 8 mismatches. `extraAttributes` are the documented identity keys of the SDK
 * ({@link DOCUMENTED_EXTRA_ATTRIBUTES}) that the shape check ignores when a rule does not name them.
 */
export function compareDebugRun(
  records: readonly JsonObject[],
  taskIds: ReadonlyMap<string, "A" | "B">,
  expected: GateExpected,
  failures: string[],
  extraAttributes: readonly string[] = [],
): GateMismatch[] {
  const actual: Record<SequenceName, JsonObject[]> = { worker: [], A: [], B: [] };
  let workerId: string | undefined;
  for (const record of records) {
    const normalized = normalizeRecord(record, taskIds, expected.typedKeys);
    const attributes = normalized["attributes"] as JsonObject;
    const id = attributes["workhorse.worker.id"];
    if (
      typeof id === "string" &&
      /^[\w.-]+-\d+-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id)
    ) {
      workerId ??= id;
      if (id === workerId) attributes["workhorse.worker.id"] = expected.workerId;
    }
    const eventName = record["eventName"];
    const rule = typeof eventName === "string" ? own(expected.unordered, eventName) : undefined;
    if (rule !== undefined) {
      // The shape reads the record before check 6 replaced a value with its type.
      const shape = shapeOf(
        record,
        extraAttributes.filter((key) => !Object.hasOwn(rule.attributes, key)),
      );
      if (!jsonEqual(shape as unknown as Json, rule as unknown as Json)) {
        failures.push(
          `the shape of ${String(eventName)} is ${JSON.stringify(shape)}, not ${JSON.stringify(rule)}`,
        );
      }
      continue;
    }
    const taskId = own(normalized["attributes"] as JsonObject, "workhorse.task.id");
    const sequence: SequenceName = taskId === "A" ? "A" : taskId === "B" ? "B" : "worker";
    if (taskId !== undefined && sequence === "worker") {
      failures.push(`a record has the unknown task ID ${JSON.stringify(taskId)}`);
      continue;
    }
    actual[sequence].push(normalized);
  }
  const mismatches: GateMismatch[] = [];
  for (const sequence of ["worker", "A", "B"] as const) {
    const want = expected.sequences[sequence];
    const got = actual[sequence];
    for (let index = 0; index < Math.max(want.length, got.length); index += 1) {
      const wanted = want[index];
      const record = got[index];
      if (wanted === undefined || record === undefined) {
        mismatches.push({
          sequence,
          index,
          key: null,
          expected: wanted ?? null,
          actual: record ?? null,
        });
        continue;
      }
      const keys = new Set([...Object.keys(wanted), ...Object.keys(record)]);
      for (const key of keys) {
        if (key === "attributes") continue;
        if (!jsonEqual(own(wanted, key), own(record, key))) {
          mismatches.push({
            sequence,
            index,
            key,
            expected: own(wanted, key) ?? null,
            actual: own(record, key) ?? null,
          });
        }
      }
      const wantedAttributes = (own(wanted, "attributes") ?? {}) as JsonObject;
      const gotAttributes = (own(record, "attributes") ?? {}) as JsonObject;
      const attributeKeys = [
        ...new Set([...Object.keys(wantedAttributes), ...Object.keys(gotAttributes)]),
      ].toSorted();
      for (const key of attributeKeys) {
        if (!jsonEqual(own(wantedAttributes, key), own(gotAttributes, key))) {
          mismatches.push({
            sequence,
            index,
            key: `attributes.${key}`,
            expected: own(wantedAttributes, key) ?? null,
            actual: own(gotAttributes, key) ?? null,
          });
        }
      }
    }
  }
  return mismatches;
}

/** The checks of the run without `WORKHORSE_LOG_LEVEL`, after checks 1 to 5. */
export function checkDefaultRun(
  records: readonly JsonObject[],
  taskIds: ReadonlyMap<string, "A" | "B">,
  failures: string[],
): void {
  for (const record of records) {
    if (record["severityText"] === "DEBUG") {
      failures.push(`the run without WORKHORSE_LOG_LEVEL wrote ${String(record["eventName"])}`);
    }
  }
  const infoOfA = records.filter((record) => {
    const taskId = own(record["attributes"] as JsonObject, "workhorse.task.id");
    return (
      typeof taskId === "string" && taskIds.get(taskId) === "A" && record["severityText"] === "INFO"
    );
  });
  const only = infoOfA[0];
  if (
    infoOfA.length !== 1 ||
    only?.["eventName"] !== "workhorse.task.execution_finished" ||
    own(only["attributes"] as JsonObject, "workhorse.handler.outcome") !== "succeeded"
  ) {
    failures.push(
      `the run without WORKHORSE_LOG_LEVEL wrote these INFO records for task A: ${infoOfA
        .map((record) => String(record["eventName"]))
        .join(", ")}`,
    );
  }
}

export async function readExpected(file: string): Promise<GateExpected> {
  return JSON.parse(await readFile(file, "utf8")) as GateExpected;
}

type CancelSignal = "SIGINT" | "SIGTERM";

function isNoSuchProcess(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ESRCH";
}

function groupExists(groupId: number): boolean {
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (error) {
    if (isNoSuchProcess(error)) return false;
    throw error;
  }
}

/** Sends a signal to a process group, and ignores a group that has already stopped. */
function signalGroup(groupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-groupId, signal);
  } catch (error) {
    if (!isNoSuchProcess(error)) throw error;
  }
}

class CanceledError extends Error {
  constructor(readonly signal: CancelSignal) {
    super(`canceled by ${signal}`);
  }
}

/**
 * The cancel state of one gate run, as in scripts/cross-sdk-replay.ts. A signal stops the command
 * that runs, and the gate starts no other command after it.
 */
class Cancellation {
  #signal: CancelSignal | undefined;
  #group: number | undefined;
  #killTimer: NodeJS.Timeout | undefined;
  readonly #graceMs: number;

  constructor(graceMs: number) {
    this.#graceMs = graceMs;
  }

  /** Records a signal, and sends it to the group of the command that runs. */
  cancel(signal: CancelSignal): void {
    if (this.#signal !== undefined) {
      // A second signal does not wait for the grace. If no group runs, the gate is between
      // commands or in its teardown. Then it exits at once and leaves its database to
      // `pnpm db:sweep`.
      if (this.#group !== undefined) signalGroup(this.#group, "SIGKILL");
      else process.exit(128 + constants.signals[signal]);
      return;
    }
    this.#signal = signal;
    console.error(`received ${signal}; stopping the running command`);
    if (this.#group !== undefined) this.#stopGroup(this.#group);
  }

  /** Throws if a signal has canceled the run. */
  throwIfCanceled(): void {
    if (this.#signal !== undefined) throw new CanceledError(this.#signal);
  }

  /** Records the group of a command that starts. A signal that came before it stops it at once. */
  startGroup(groupId: number): void {
    this.#group = groupId;
    if (this.#signal !== undefined) this.#stopGroup(groupId);
  }

  /** Waits until the group has no process, and then forgets it. */
  async endGroup(groupId: number): Promise<void> {
    if (this.#signal !== undefined) {
      // The leader can stop before the processes that it started, so wait for the whole group.
      while (groupExists(groupId)) {
        await sleep(GROUP_POLL_MS);
      }
    }
    clearTimeout(this.#killTimer);
    this.#killTimer = undefined;
    this.#group = undefined;
  }

  #stopGroup(groupId: number): void {
    signalGroup(groupId, this.#signal ?? "SIGTERM");
    this.#killTimer = setTimeout(() => signalGroup(groupId, "SIGKILL"), this.#graceMs);
  }
}

/**
 * Runs one command in a process group of its own, and returns its status and standard output.
 * Throws {@link CanceledError} after a signal, when the group has stopped.
 */
async function runCommand(
  command: ProbeCommand,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  captureStdout: boolean,
  cancellation: Cancellation,
): Promise<{ status: number | string; stdout: Buffer; timedOut: boolean }> {
  cancellation.throwIfCanceled();
  const child = spawn(command.command, [...command.args], {
    cwd: path.join(repositoryRoot, command.cwd),
    env: { ...env, ...command.env },
    stdio: ["ignore", captureStdout ? "pipe" : "inherit", "inherit"],
    // A process group of its own, so the timeout and a signal also stop each process that the
    // command starts.
    detached: true,
  });
  const group = child.pid;
  if (group !== undefined) cancellation.startGroup(group);
  const chunks: Buffer[] = [];
  child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (group !== undefined) signalGroup(group, "SIGKILL");
  }, timeoutMs);
  try {
    const status = await new Promise<number | string>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? signal ?? 1));
    });
    if (group !== undefined) await cancellation.endGroup(group);
    cancellation.throwIfCanceled();
    return { status, stdout: Buffer.concat(chunks), timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/** The environment of a probe run: no `OTEL_` variable, and the level of the run. */
function probeEnvironment(databaseUrl: string, level: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("OTEL_") || key === "WORKHORSE_LOG_LEVEL") continue;
    env[key] = value;
  }
  env["WORKHORSE_LOG_PROBE_DATABASE_URL"] = databaseUrl;
  if (level !== undefined) env["WORKHORSE_LOG_LEVEL"] = level;
  return env;
}

/** Options that a test can replace. The defaults run the real probes. */
export interface GateOptions {
  readonly probes?: readonly LogProbe[];
  readonly verifyTools?: (tools: readonly string[]) => Promise<string[]>;
  readonly cancelGraceMs?: number;
}

const verifyPinnedTools = async (tools: readonly string[]): Promise<string[]> =>
  await verifyTools(
    tools.map((tool) => ({
      tool,
      // The probe runs on the Node.js of this process, so that one must answer as the pin.
      executable: tool === "node" ? process.execPath : defaultExecutable(tool),
    })),
    { mode: "pinned", pins: await readPins(repositoryRoot), checkoutRoot: repositoryRoot },
  );

/** Runs the gate, and returns its exit status. */
export async function main(argv: readonly string[], options: GateOptions = {}): Promise<number> {
  const prepareOnly = argv.includes("--prepare");
  const unknown = argv.filter((argument) => argument !== "--prepare");
  if (unknown.length > 0) throw new Error(`unknown argument ${unknown.join(" ")}`);
  const cancellation = new Cancellation(options.cancelGraceMs ?? CANCEL_GRACE_MS);
  const onSignal = (signal: CancelSignal) => cancellation.cancel(signal);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    return await runGate(prepareOnly, options, cancellation);
  } catch (error) {
    if (!(error instanceof CanceledError)) throw error;
    console.error(`stopped the gate after ${error.signal}`);
    return 128 + constants.signals[error.signal];
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function runGate(
  prepareOnly: boolean,
  options: GateOptions,
  cancellation: Cancellation,
): Promise<number> {
  const probes = options.probes ?? LANDED_PROBES;

  // Step 1: each tool of each listed probe answers as its pin.
  const tools = [...new Set(["node", ...probes.flatMap((probe) => probe.tools)])];
  const refusals = await (options.verifyTools ?? verifyPinnedTools)(tools);
  // A signal can arrive while no command runs, so each step checks for it before it goes on.
  cancellation.throwIfCanceled();
  if (refusals.length > 0) {
    console.error(refusals.join("\n\n"));
    return 2;
  }

  // Step 2: a listed probe whose target is missing fails the gate in each mode.
  const missing: string[] = [];
  for (const probe of probes) {
    try {
      await access(path.join(repositoryRoot, probe.target));
    } catch {
      missing.push(`${probe.sdk}: ${probe.target} is missing`);
    }
  }
  cancellation.throwIfCanceled();
  if (missing.length > 0) {
    console.error(missing.join("\n"));
    return 1;
  }

  // Step 3: fetch the dependencies, and stop.
  if (prepareOnly) {
    for (const probe of probes) {
      if (probe.prepare === undefined) continue;
      const result = await runCommand(
        probe.prepare,
        process.env,
        BUILD_TIMEOUT_MS,
        false,
        cancellation,
      );
      if (result.status !== 0) {
        console.error(`${probe.sdk}: the prepare command failed with ${String(result.status)}`);
        return 1;
      }
    }
    cancellation.throwIfCanceled();
    console.log(`prepared ${probes.map((probe) => probe.sdk).join(", ")}`);
    return 0;
  }

  const expected = await readExpected(
    path.join(repositoryRoot, "protocol/log-format/gate-expected.json"),
  );

  // Step 5: build each probe before the first run, so a run writes no build output.
  for (const probe of probes) {
    if (probe.build === undefined) continue;
    const result = await runCommand(
      probe.build,
      process.env,
      BUILD_TIMEOUT_MS,
      false,
      cancellation,
    );
    if (result.status !== 0) {
      console.error(`${probe.sdk}: the build failed with ${String(result.status)}`);
      return 1;
    }
  }

  // Step 4: the harness refuses a URL that is not a test database.
  cancellation.throwIfCanceled();
  const database = createDatabaseTestHarness(import.meta.url, { max: 2 });
  const failuresBySdk = new Map<string, string[]>();
  try {
    // Inside the try: a setup that creates the database and then fails still gets the teardown.
    await database.setup();
    for (const probe of probes) {
      const failures: string[] = [];
      failuresBySdk.set(probe.sdk, failures);
      for (const level of ["debug", undefined] as const) {
        const run = level === undefined ? "the run without WORKHORSE_LOG_LEVEL" : "the debug run";
        cancellation.throwIfCanceled();
        await database.reset();
        const result = await runCommand(
          probe.run,
          probeEnvironment(database.databaseUrl, level),
          RUN_TIMEOUT_MS,
          true,
          cancellation,
        );
        if (result.timedOut) {
          failures.push(`${run} did not end within ${RUN_TIMEOUT_MS} ms`);
          continue;
        }
        if (result.status !== 0) {
          failures.push(`${run} exited with ${String(result.status)}`);
          continue;
        }
        const tasks = await database.pool.query<{ id: string; task_type: string }>(
          "SELECT id::text AS id, task_type FROM workhorse.task",
        );
        const taskIds = new Map<string, "A" | "B">();
        for (const row of tasks.rows) {
          const name = own(TASK_TYPES, row.task_type);
          if (name !== undefined) taskIds.set(row.id, name);
        }
        const runFailures: string[] = [];
        const records = readProbeOutput(result.stdout, probe.language, runFailures);
        if (level === "debug") {
          const mismatches = compareDebugRun(
            records,
            taskIds,
            expected,
            runFailures,
            DOCUMENTED_EXTRA_ATTRIBUTES[probe.sdk],
          );
          if (mismatches.length > 0) {
            runFailures.push(
              `${probe.sdk} differs from gate-expected.json:\n${JSON.stringify(mismatches, null, 2)}`,
            );
          }
        } else {
          checkDefaultRun(records, taskIds, runFailures);
        }
        failures.push(...runFailures.map((failure) => `${run}: ${failure}`));
      }
    }
  } finally {
    await database.teardown();
  }
  // A signal can also come while the gate drops its database, so the check comes after it.
  cancellation.throwIfCanceled();

  let failed = false;
  for (const [sdk, failures] of failuresBySdk) {
    if (failures.length === 0) {
      console.log(`${sdk}: passed`);
      continue;
    }
    failed = true;
    console.error(`${sdk}: failed\n${failures.map((failure) => `  ${failure}`).join("\n")}`);
  }
  return failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}
