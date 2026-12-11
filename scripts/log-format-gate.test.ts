import { spawn } from "node:child_process";
import { once } from "node:events";
import { access } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeLogLine } from "../typescript/core/src/stdout-log.js";
import {
  checkDefaultRun,
  compareDebugRun,
  DOCUMENTED_EXTRA_ATTRIBUTES,
  LANDED_PROBES,
  main,
  readExpected,
  readProbeOutput,
  type GateExpected,
} from "./log-format-gate.js";
import { repositoryRoot } from "./packages.js";
import { hasVersionProbe } from "./verify-toolchain.js";

// The tool keys of each SDK probe, from the table of the SM-2105 implementation plan.
const PLANNED_TOOL_KEYS: Readonly<Record<string, readonly string[]>> = {
  typescript: ["node"],
  python: ["uv"],
  go: ["go"],
  rust: ["rust"],
  ruby: ["ruby"],
  jvm: ["java", "gradle"],
  dotnet: ["dotnet"],
};

const expected = await readExpected(
  path.join(repositoryRoot, "protocol/log-format/gate-expected.json"),
);

/** The lines that a probe that matches gate-expected.json writes, with task IDs `a` and `b`. */
function matchingOutput(gate: GateExpected): Buffer {
  const lines: string[] = [];
  const ids = {
    A: "0193b3f2-0000-7000-8000-00000000000a",
    B: "0193b3f2-0000-7000-8000-00000000000b",
  };
  const typed: Record<string, unknown> = {
    "workhorse.handler.duration_ms": 3,
    "workhorse.worker.active_slots": 0,
  };
  for (const sequence of ["worker", "A", "B"] as const) {
    for (const record of gate.sequences[sequence]) {
      const attributes = Object.fromEntries(
        Object.entries(record["attributes"] as Record<string, unknown>).map(([key, value]) => [
          key,
          key === "workhorse.task.id" ? ids[value as "A" | "B"] : (typed[key] ?? value),
        ]),
      );
      lines.push(
        JSON.stringify({
          timestamp: "2026-12-10T08:15:30.123Z",
          observedTimestamp: "2026-12-10T08:15:30.123Z",
          severityText: record["severityText"],
          severityNumber: record["severityNumber"],
          eventName: record["eventName"],
          body: record["body"],
          attributes,
          resource: {
            "service.name": "unknown_service:nodejs",
            "telemetry.sdk.language": "nodejs",
          },
          scope: { name: "workhorse" },
        }),
      );
    }
  }
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

/**
 * Adds attributes to the first record whose event name is `eventName`, and encodes the record
 * again, so the line stays the encoding of its own record.
 */
function withAttributes(
  output: Buffer,
  eventName: string,
  extra: readonly (readonly [string, unknown])[],
): Buffer {
  let done = false;
  const lines = output
    .toString("utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (done || record["eventName"] !== eventName) return `${line}\n`;
      done = true;
      return encodeLogLine(
        {
          timeMs: Date.parse(record["timestamp"] as string),
          severity: (record["severityText"] as string).toLowerCase() as "info",
          eventName,
          body: record["body"] as string,
          attributes: [...Object.entries(record["attributes"] as object), ...extra],
        },
        { "service.name": "unknown_service:nodejs", "telemetry.sdk.language": "nodejs" },
      ).toString("utf8");
    });
  expect(done).toBe(true);
  return Buffer.from(lines.join(""), "utf8");
}

const taskIds = new Map<string, "A" | "B">([
  ["0193b3f2-0000-7000-8000-00000000000a", "A"],
  ["0193b3f2-0000-7000-8000-00000000000b", "B"],
]);

describe("log format gate", () => {
  it("lists only probes whose target file exists", async () => {
    for (const probe of LANDED_PROBES) {
      await expect(access(path.join(repositoryRoot, probe.target))).resolves.toBeUndefined();
    }
  });

  it("lists the probes of all seven SDKs, with the tool keys of the plan", () => {
    // ADR 0131 section 8: the gate runs each SDK. A change that removes a probe fails here.
    expect(LANDED_PROBES.map((probe) => probe.sdk)).toEqual([
      "typescript",
      "go",
      "ruby",
      "python",
      "rust",
      "jvm",
      "dotnet",
    ]);
    for (const probe of LANDED_PROBES) {
      expect(probe.tools).toEqual(PLANNED_TOOL_KEYS[probe.sdk]);
    }
  });

  it("knows a version probe for each tool key of the plan", () => {
    // verifyTools accepts a tool without a probe, so a missing probe would check no pin.
    for (const tool of Object.values(PLANNED_TOOL_KEYS).flat()) {
      expect({ tool, probe: hasVersionProbe(tool) }).toEqual({ tool, probe: true });
    }
  });

  it("normalizes the keys that ADR 0131 section 8 names, and no other", () => {
    expect(expected.typedKeys.toSorted()).toEqual([
      "error.type",
      "workhorse.handler.duration_ms",
      "workhorse.worker.active_slots",
      "workhorse.worker.elapsed_ms",
    ]);
  });

  it("accepts output that matches the expected file", () => {
    const failures: string[] = [];
    const records = readProbeOutput(matchingOutput(expected), "nodejs", failures);
    expect(failures).toEqual([]);
    expect(compareDebugRun(records, taskIds, expected, failures)).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("ignores the documented worker ID of the JVM and Ruby only in their maintenance shapes", () => {
    const maintenance = {
      timestamp: "2026-12-10T08:15:30.123Z",
      observedTimestamp: "2026-12-10T08:15:30.123Z",
      severityText: "INFO",
      severityNumber: 9,
      eventName: "workhorse.maintenance.completed",
      body: "Maintenance phase completed",
      attributes: {
        "workhorse.maintenance.operation": "tick",
        "workhorse.maintenance.phase": "recover",
        "workhorse.maintenance.rows_affected": 1,
        "workhorse.maintenance.skipped_lock": false,
        "workhorse.worker.id": "gate-worker",
      },
      resource: {},
      scope: { name: "workhorse" },
    };
    const records = [...readProbeOutput(matchingOutput(expected), "nodejs", []), maintenance];
    expect(DOCUMENTED_EXTRA_ATTRIBUTES.jvm).toEqual(["workhorse.worker.id"]);
    expect(DOCUMENTED_EXTRA_ATTRIBUTES.ruby).toEqual(["workhorse.worker.id"]);
    expect(DOCUMENTED_EXTRA_ATTRIBUTES.typescript).toBeUndefined();

    const ruby: string[] = [];
    expect(
      compareDebugRun(records, taskIds, expected, ruby, DOCUMENTED_EXTRA_ATTRIBUTES.ruby),
    ).toEqual([]);
    expect(ruby).toEqual([]);

    const typescript: string[] = [];
    compareDebugRun(records, taskIds, expected, typescript);
    expect(typescript).toEqual([
      expect.stringContaining("the shape of workhorse.maintenance.completed is"),
    ]);
  });

  it("refuses a line that is not the encoding of its record", () => {
    const failures: string[] = [];
    const line =
      '{"timestamp":"2026-12-10T08:15:30.123Z","observedTimestamp":"2026-12-10T08:15:30.123Z",' +
      '"severityText":"INFO","severityNumber":9,"body":"x","attributes":{"b":1,"a":2},' +
      '"resource":{"service.name":"unknown_service:nodejs","telemetry.sdk.language":"nodejs"},' +
      '"scope":{"name":"workhorse"}}\n';
    expect(readProbeOutput(Buffer.from(line), "nodejs", failures)).toEqual([]);
    expect(failures).toEqual([expect.stringContaining("is not the encoding of its own record")]);
  });

  it("refuses a UTF-8 byte order mark at the start of the output and of a later line", () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const failures: string[] = [];
    readProbeOutput(Buffer.concat([bom, matchingOutput(expected)]), "nodejs", failures);
    expect(failures).toEqual([
      "standard output starts with a UTF-8 byte order mark",
      expect.stringMatching(/^line 1 is not JSON: /),
    ]);

    const later: string[] = [];
    const [first, ...rest] = matchingOutput(expected)
      .toString("utf8")
      .split(/(?<=\n)/);
    readProbeOutput(
      Buffer.concat([Buffer.from(first!), bom, Buffer.from(rest.join(""))]),
      "nodejs",
      later,
    );
    expect(later).toEqual([expect.stringMatching(/^line 2 is not JSON: /)]);
  });

  it("refuses a pool size that is not the integer 4, and a line that is not JSON", () => {
    const failures: string[] = [];
    const text = matchingOutput(expected)
      .toString("utf8")
      .replace('"workhorse.worker.pool_max_size":4', '"workhorse.worker.pool_max_size":"unknown"');
    readProbeOutput(Buffer.from(`${text}Worker ready\n`), "nodejs", failures);
    expect(failures).toEqual([
      expect.stringContaining('workhorse.worker.pool_max_size "unknown"'),
      expect.stringContaining("is not JSON: Worker ready"),
    ]);
  });

  it("reports each mismatch with its sequence, index, and key", () => {
    const failures: string[] = [];
    const text = matchingOutput(expected)
      .toString("utf8")
      .replace(
        '"severityText":"DEBUG","severityNumber":5,"eventName":"workhorse.task.completed"',
        '"severityText":"INFO","severityNumber":9,"eventName":"workhorse.task.completed"',
      );
    const records = readProbeOutput(Buffer.from(text), "nodejs", failures);
    expect(compareDebugRun(records, taskIds, expected, failures)).toEqual([
      { sequence: "A", index: 2, key: "severityText", expected: "DEBUG", actual: "INFO" },
      { sequence: "A", index: 2, key: "severityNumber", expected: 5, actual: 9 },
    ]);
  });

  it("keeps the keys __proto__, constructor, and toString of a record", () => {
    const keys = ["__proto__", "constructor", "toString"];
    const extra = keys.map((key) => [key, "extra"] as const);
    const firstOfA = expected.sequences.A[0]!["eventName"] as string;
    const failures: string[] = [];
    // An unordered record: the gate compares only its shape.
    const registered = encodeLogLine(
      {
        timeMs: Date.parse("2026-12-10T08:15:30.123Z"),
        severity: "debug",
        eventName: "workhorse.worker.registered",
        body: "Worker registration changed",
        attributes: [
          ["workhorse.worker.active_slots", 0],
          ["workhorse.worker.concurrency", 1],
          ["workhorse.worker.draining", false],
          ["workhorse.worker.id", "log-probe-worker"],
          ["workhorse.worker.paused", false],
          ["workhorse.worker.queues", ["log-probe"]],
          ...extra,
        ],
      },
      { "service.name": "unknown_service:nodejs", "telemetry.sdk.language": "nodejs" },
    );
    const output = Buffer.concat([
      withAttributes(matchingOutput(expected), firstOfA, extra),
      registered,
    ]);
    const records = readProbeOutput(output, "nodejs", failures);
    expect(failures).toEqual([]);
    expect(compareDebugRun(records, taskIds, expected, failures)).toEqual(
      keys.map((key) => ({
        sequence: "A",
        index: 0,
        key: `attributes.${key}`,
        expected: null,
        actual: "extra",
      })),
    );
    expect(failures).toEqual([expect.stringContaining('"__proto__":"<string>"')]);
  });

  it("puts a record with an event name such as toString in its sequence", () => {
    const failures: string[] = [];
    const text = matchingOutput(expected)
      .toString("utf8")
      .replace('"eventName":"workhorse.worker.started"', '"eventName":"toString"');
    const records = readProbeOutput(Buffer.from(text), "nodejs", failures);
    expect(compareDebugRun(records, taskIds, expected, failures)).toEqual([
      expect.objectContaining({ sequence: "worker", key: "eventName", actual: "toString" }),
    ]);
    expect(failures).toEqual([]);
  });

  it("requires one INFO record for task A in the run without the variable", () => {
    const failures: string[] = [];
    const records = readProbeOutput(matchingOutput(expected), "nodejs", failures);
    checkDefaultRun(records, taskIds, failures);
    expect(failures).toEqual(
      expect.arrayContaining([
        "the run without WORKHORSE_LOG_LEVEL wrote workhorse.handler.registered",
      ]),
    );
    const infoOnly: string[] = [];
    checkDefaultRun(
      records.filter((record) => record["severityText"] !== "DEBUG"),
      taskIds,
      infoOnly,
    );
    expect(infoOnly).toEqual([]);
  });
});

// A signal to the gate must stop the probe command that runs. The command runs in a process group
// of its own, so a signal to the gate does not reach it. The test starts the real gate in a child
// process, with a prepare command that starts a grandchild, and signals the gate.
const commandScript = [
  "trap 'echo log-format-gate-fake-probe-received-SIGINT; exit 3' INT",
  "trap 'echo log-format-gate-fake-probe-received-SIGTERM; exit 3' TERM",
  "sleep 619 &",
  'echo "log-format-gate-fake-probe-started $$ $!"',
  "wait",
].join("\n");

const gateUrl = pathToFileURL(path.join(repositoryRoot, "scripts/log-format-gate.ts")).href;
const driver = `
import { main } from ${JSON.stringify(gateUrl)};
const command = { command: "sh", args: ["-c", ${JSON.stringify(commandScript)}], cwd: "." };
process.exitCode = await main(["--prepare"], {
  probes: [{ sdk: "typescript", language: "nodejs", tools: [], target: "scripts/log-format-gate.ts", prepare: command, run: command }],
  verifyTools: async () => [],
  cancelGraceMs: 1000,
});
`;

const groupExists = (groupId: number): boolean => {
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
};

let started: { group: number; grandchild: number } | undefined;

afterEach(() => {
  // A failed test must not leave `sleep 619` on the machine.
  if (started !== undefined && groupExists(started.group)) process.kill(-started.group, "SIGKILL");
  started = undefined;
});

describe("log format gate cancel", () => {
  it.each([
    { signal: "SIGINT", status: 130 },
    { signal: "SIGTERM", status: 143 },
  ] as const)(
    "does not report a prepare after $signal during the tool check, and exits $status",
    async ({ signal, status }) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const result = await main(["--prepare"], {
          // A probe without a prepare command, as the TypeScript probe is.
          probes: [
            {
              sdk: "typescript",
              language: "nodejs",
              tools: [],
              target: "scripts/log-format-gate.ts",
              run: { command: "true", args: [], cwd: "." },
            },
          ],
          verifyTools: async () => {
            process.emit(signal, signal);
            return [];
          },
          cancelGraceMs: 1000,
        });
        expect(result).toBe(status);
        expect(log.mock.calls.flat().join("\n")).not.toContain("prepared");
        expect(error.mock.calls.flat().join("\n")).toContain(`stopped the gate after ${signal}`);
      } finally {
        log.mockRestore();
        error.mockRestore();
      }
    },
  );

  it.each([
    { signal: "SIGINT", status: 130 },
    { signal: "SIGTERM", status: 143 },
  ] as const)(
    "stops the group of the prepare command, and exits $status on $signal",
    async ({ signal, status }) => {
      const gate = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", driver],
        { cwd: repositoryRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      const output = { stdout: "", stderr: "" };
      gate.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk.toString()));
      const commandStarted = new Promise<string[]>((resolve, reject) => {
        gate.stdout.on("data", (chunk: Buffer) => {
          output.stdout += chunk.toString();
          const line = /^log-format-gate-fake-probe-started (.*)\n/m.exec(output.stdout)?.[1];
          if (line !== undefined) resolve(line.split(" "));
        });
        gate.once("exit", (code) =>
          reject(new Error(`the gate exited with ${String(code)}:\n${output.stderr}`)),
        );
      });
      const [group, grandchild] = await commandStarted;
      started = { group: Number(group), grandchild: Number(grandchild) };
      expect(groupExists(started.group)).toBe(true);

      const exit = once(gate, "exit");
      gate.kill(signal);
      const [code, exitSignal] = await exit;

      // The gate exits only after the whole group stopped, so no process of it is left.
      expect({ code, exitSignal, stderr: output.stderr }).toMatchObject({
        code: status,
        exitSignal: null,
        stderr: expect.stringContaining(`stopped the gate after ${signal}`),
      });
      expect(output.stdout).toContain(`log-format-gate-fake-probe-received-${signal}`);
      expect(groupExists(started.group)).toBe(false);
      expect(() => process.kill(started!.grandchild, 0)).toThrow(/ESRCH/);
    },
    30_000,
  );
});
