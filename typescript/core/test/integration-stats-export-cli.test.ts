import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliNodeArgs, runCliScript } from "./support/cli-process.js";
import { createIntegrationTestContext } from "./support/integration.js";
import {
  insertAttempt,
  insertHourBucket,
  insertTask,
  resetStatsState,
} from "./support/stats-export-seed.js";

const repository = path.resolve(import.meta.dirname, "../../..");
const cli = path.join(repository, "typescript/core/src/cli/workhorse.ts");
const { databaseUrl, pool } = createIntegrationTestContext(import.meta.url);

function runExport(args: readonly string[]) {
  return runCliScript(cli, ["admin", "stats-export", ...args, "--database-url", databaseUrl], {
    cwd: repository,
    env: process.env,
    timeoutMs: 18_000,
  });
}

/** Run the export with standard output written to a file. */
async function runExportToFile(
  args: readonly string[],
  stdoutPath: string,
): Promise<{ code: number | null; stderr: string }> {
  const descriptor = openSync(stdoutPath, "w");
  try {
    const child = spawn(
      process.execPath,
      [...cliNodeArgs, cli, "admin", "stats-export", ...args, "--database-url", databaseUrl],
      { cwd: repository, env: process.env, stdio: ["ignore", descriptor, "pipe"] },
    );
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { code, stderr };
  } finally {
    closeSync(descriptor);
  }
}

let directory: string;

beforeEach(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "workhorse-stats-export-"));
  await resetStatsState(pool);
  await insertHourBucket(pool, 1, "billing-secret", "invoice.send", {
    enqueued: 5,
    attemptSucceeded: 5,
  });
  await insertHourBucket(pool, 1, "billing-secret", "invoice.cancel", { enqueued: 1 });
  const task = await insertTask(pool, { queue: "billing-secret", taskType: "invoice.send" });
  await insertAttempt(pool, task, "failed", 60, { name: "CustomerMailError", message: "x" });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("admin stats-export", () => {
  it("writes the export document with the dictionary and aliases the application error names", async () => {
    const result = await runExport(["--json"]);
    expect(result.code).toBe(0);
    expect(result.stdout.endsWith("}\n")).toBe(true);
    const file = JSON.parse(result.stdout) as {
      request: Record<string, unknown>;
      tables: { errorNames: { rows: unknown[][] }; pairs: { rows: unknown[][] } };
      dictionary: { tables: Record<string, unknown> };
    };
    expect(Object.keys(file)).toEqual([
      "exportVersion",
      "generatedAt",
      "schemaVersion",
      "request",
      "coverage",
      "tables",
      "dictionary",
    ]);
    expect(file.request).toEqual({
      windowDays: 7,
      grain: "hour",
      pairLimit: 50,
      includeErrorMessages: false,
      aliasLabels: false,
      includeErrorNames: false,
    });
    expect(result.stdout).toContain("billing-secret");
    expect(result.stdout).not.toContain("CustomerMailError");
    expect(file.tables.errorNames.rows).toEqual([[1, "application", "AppError1"]]);
    expect(result.stderr).toMatch(/1 alias\(es\).*cannot be\s+reversed/s);
  }, 20_000);

  it("exits 0 for a partial answer", async () => {
    const result = await runExport(["--pair-limit", "1", "--window-days", "1"]);
    expect(result.code).toBe(0);
    const file = JSON.parse(result.stdout) as {
      coverage: { stats: { namedPairs: number; namedPairsExported: number } };
    };
    expect(file.coverage.stats).toMatchObject({ namedPairs: 2, namedPairsExported: 1 });
  }, 20_000);

  it("exits 1 with a message that names the timeout", async () => {
    await pool.query(`ALTER FUNCTION workhorse.dashboard_stats_export_v1(jsonb)
                        RENAME TO dashboard_stats_export_v1_before_slow_cli`);
    await pool.query(`CREATE FUNCTION workhorse.dashboard_stats_export_v1(p_input jsonb)
                      RETURNS jsonb LANGUAGE plpgsql AS $fn$
                      BEGIN
                        PERFORM pg_sleep(10);
                        RETURN workhorse.dashboard_stats_export_v1_before_slow_cli(p_input);
                      END $fn$`);
    try {
      const result = await runExport(["--timeout-ms", "1000"]);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("time bound of 1000 ms");
      expect(result.stderr).toContain("--timeout-ms");
    } finally {
      await pool.query("DROP FUNCTION workhorse.dashboard_stats_export_v1(jsonb)");
      await pool.query(`ALTER FUNCTION workhorse.dashboard_stats_export_v1_before_slow_cli(jsonb)
                          RENAME TO dashboard_stats_export_v1`);
    }
  }, 20_000);

  it.each([
    [["--grain", "week"], /--grain must be hour or day/],
    [["--window-days", "91"], /--window-days must be an integer from 1 to 90/],
    [["--window-days", "401", "--grain", "day"], /--window-days must be an integer from 1 to 400/],
    [["--window-days", "0"], /--window-days/],
    [["--window-days", "7.5"], /--window-days/],
    [["--pair-limit", "0"], /--pair-limit must be an integer from 1 to 200/],
    [["--pair-limit", "201"], /--pair-limit/],
    [["--timeout-ms", "999"], /--timeout-ms must be an integer from 1000 to 600000/],
    [["--timeout-ms", "600001"], /--timeout-ms/],
    [["--reason", "x"], /does not support --reason/],
    [["--queue", "x"], /does not support --queue/],
  ])(
    "refuses %j as a usage error",
    async (args, message) => {
      const result = await runExport(args);
      expect(result.code).toBe(64);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(message);
    },
    20_000,
  );

  it("writes the alias map only to --alias-map and keeps it out of the export", async () => {
    const map = path.join(directory, "aliases.csv");
    const output = path.join(directory, "export.json");
    const result = await runExport(["--alias-labels", "--alias-map", map, "--output", output]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    const exported = readFileSync(output, "utf8");
    expect(exported).not.toContain("billing-secret");
    expect(exported).not.toContain("invoice.send");
    expect(exported).not.toContain("CustomerMailError");
    const aliasMap = readFileSync(map, "utf8");
    expect(aliasMap.split("\r\n")).toEqual([
      "kind,alias,value",
      "queue,q1,billing-secret",
      "taskType,t1,invoice.send",
      "taskType,t2,invoice.cancel",
      "errorName,AppError1,CustomerMailError",
      "",
    ]);
  }, 20_000);

  it("refuses an alias map that is the export destination, before it writes a byte", async () => {
    const output = path.join(directory, "export.json");
    writeFileSync(output, "keep");
    const link = path.join(directory, "link.csv");
    symlinkSync(output, link);
    const hard = path.join(directory, "hard.csv");
    linkSync(output, hard);
    for (const map of [output, link, hard]) {
      const result = await runExport(["--alias-labels", "--alias-map", map, "--output", output]);
      expect(result.code).toBe(64);
      expect(result.stderr).toContain("is the export destination");
      expect(readFileSync(output, "utf8")).toBe("keep");
    }
  }, 60_000);

  it("refuses standard output as the alias map", async () => {
    // Standard output is a pipe here, so /dev/stdout is not a regular file.
    const piped = await runExport(["--alias-map", "/dev/stdout"]);
    expect(piped.code).toBe(64);
    expect(piped.stdout).toBe("");
    // Standard output is a file, and /dev/stdout and the file itself both name it.
    const stdoutFile = path.join(directory, "stdout.json");
    for (const map of ["/dev/stdout", stdoutFile]) {
      const result = await runExportToFile(["--alias-map", map], stdoutFile);
      expect(result.code).toBe(64);
      expect(result.stderr).toMatch(/export destination|regular file/);
      expect(readFileSync(stdoutFile, "utf8")).toBe("");
    }
  }, 60_000);

  it("refuses standard output as the alias map also when the export goes to --output", async () => {
    // Regression: the identity check skipped standard output when --output was given, so the raw
    // alias map went to a redirected standard output.
    const output = path.join(directory, "export.json");
    const stdoutFile = path.join(directory, "stdout.csv");
    for (const map of ["/dev/stdout", stdoutFile]) {
      const result = await runExportToFile(
        ["--alias-labels", "--output", output, "--alias-map", map],
        stdoutFile,
      );
      expect(result.code).toBe(64);
      expect(result.stderr).toContain("is standard output");
      expect(readFileSync(stdoutFile, "utf8")).toBe("");
      expect(existsSync(output)).toBe(false);
    }
  }, 60_000);

  it("refuses standard error as the alias map", async () => {
    const stderrFile = path.join(directory, "stderr.txt");
    const descriptor = openSync(stderrFile, "w");
    try {
      const child = spawn(
        process.execPath,
        [
          ...cliNodeArgs,
          cli,
          "admin",
          "stats-export",
          "--alias-labels",
          "--alias-map",
          stderrFile,
          "--database-url",
          databaseUrl,
        ],
        { cwd: repository, env: process.env, stdio: ["ignore", "pipe", descriptor] },
      );
      let stdout = "";
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      expect(code).toBe(64);
      expect(stdout).toBe("");
      expect(readFileSync(stderrFile, "utf8")).toContain("is standard error");
      expect(readFileSync(stderrFile, "utf8")).not.toContain("billing-secret");
    } finally {
      closeSync(descriptor);
    }
  }, 20_000);

  it("refuses a FIFO as the alias map", async () => {
    const fifo = path.join(directory, "map.fifo");
    execFileSync("mkfifo", [fifo]);
    const result = await runExport(["--alias-map", fifo]);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("must be a regular file");
    expect(result.stdout).toBe("");
  }, 20_000);

  it("does not create an alias map file when it refuses the run", async () => {
    const map = path.join(directory, "new-map.csv");
    const result = await runExport(["--alias-map", map, "--grain", "week"]);
    expect(result.code).toBe(64);
    expect(existsSync(map)).toBe(false);
  }, 20_000);
});
