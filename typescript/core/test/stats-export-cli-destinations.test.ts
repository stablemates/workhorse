import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAdminCommand } from "../src/cli/admin.js";
import { CliUsageError } from "../src/cli/arguments.js";
import {
  openStatsExportDestinations,
  parseStatsExportFlags,
  runStatsExport,
} from "../src/cli/stats-export.js";

// A test sets `race.beforeOpen` to act as another writer just before the command opens a file. The
// hook runs one time, so the test does not depend on timing.
const race = vi.hoisted(() => ({ beforeOpen: undefined as (() => void) | undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const openSync = ((...args: Parameters<typeof fs.openSync>) => {
    const hook = race.beforeOpen;
    race.beforeOpen = undefined;
    hook?.();
    return fs.openSync(...args);
  }) as typeof fs.openSync;
  return { ...fs, default: { ...fs, openSync }, openSync };
});

// The stats-export command opens its destination files and the database pool. If the pool refuses
// the URL, the command must leave no file and no open descriptor behind.
const io = { out() {}, error() {}, confirm: async () => "yes" };

function openDescriptors(): number {
  return readdirSync("/proc/self/fd").length;
}

describe.runIf(process.platform === "linux")("admin stats-export destinations", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "workhorse-stats-export-"));
  });

  afterEach(async () => {
    race.beforeOpen = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it("creates no file and keeps no descriptor when the pool refuses the database URL", async () => {
    const output = path.join(directory, "export.json");
    const aliasMap = path.join(directory, "aliases.csv");
    const before = openDescriptors();
    await expect(
      runAdminCommand(
        [
          "stats-export",
          "--output",
          output,
          "--alias-map",
          aliasMap,
          "--database-url",
          "postgresql://workhorse@localhost:99999/workhorse",
        ],
        io,
      ),
    ).rejects.toThrow("the database URL is not valid");
    expect(existsSync(output)).toBe(false);
    expect(existsSync(aliasMap)).toBe(false);
    expect(openDescriptors()).toBe(before);
  });

  it("refuses two dangling links to one missing target and creates no file", () => {
    const target = path.join(directory, "missing.json");
    const output = path.join(directory, "output-link");
    const aliasMap = path.join(directory, "alias-link");
    symlinkSync(target, output);
    symlinkSync(target, aliasMap);
    const before = openDescriptors();

    expect(() =>
      openStatsExportDestinations(parseStatsExportFlags({ output, "alias-map": aliasMap })),
    ).toThrow(
      new CliUsageError(
        `--output ${output} is a symbolic link to a missing file; give the path of the file`,
      ),
    );
    expect(existsSync(target)).toBe(false);
    expect(lstatSync(output).isSymbolicLink()).toBe(true);
    expect(lstatSync(aliasMap).isSymbolicLink()).toBe(true);
    expect(openDescriptors()).toBe(before);
  });

  it("keeps the file of another writer that the target of two dangling links becomes", () => {
    const target = path.join(directory, "missing.json");
    const output = path.join(directory, "output-link");
    const aliasMap = path.join(directory, "alias-link");
    symlinkSync(target, output);
    symlinkSync(target, aliasMap);
    // Another writer creates the target after the command looked at the links.
    race.beforeOpen = () => writeFileSync(target, "other writer\n");

    expect(() =>
      openStatsExportDestinations(parseStatsExportFlags({ output, "alias-map": aliasMap })),
    ).toThrow(CliUsageError);
    expect(readFileSync(target, "utf8")).toBe("other writer\n");
    expect(lstatSync(output).isSymbolicLink()).toBe(true);
    expect(lstatSync(aliasMap).isSymbolicLink()).toBe(true);
  });

  it("keeps the file of another writer that appears before the open", () => {
    const output = path.join(directory, "export.json");
    // Another writer creates the file between any check of the path and the open.
    race.beforeOpen = () => writeFileSync(output, "other writer\n");

    expect(() =>
      openStatsExportDestinations(parseStatsExportFlags({ output, "alias-map": output })),
    ).toThrow(CliUsageError);
    expect(readFileSync(output, "utf8")).toBe("other writer\n");
  });

  it("keeps a file that replaced the created file before the cleanup", async () => {
    const output = path.join(directory, "export.json");
    const options = parseStatsExportFlags({ output });
    const destinations = openStatsExportDestinations(options);
    expect(destinations.output?.created).toBe(true);
    // Another writer replaces the path after the open, and then the database read fails.
    const replacement = path.join(directory, "replacement.json");
    writeFileSync(replacement, "other writer\n");
    renameSync(replacement, output);
    const pool = {
      connect: () => Promise.reject(new Error("connection refused")),
    } as unknown as Pool;

    await expect(
      runStatsExport(pool, options, destinations, { out() {}, error() {} }),
    ).rejects.toThrow("connection refused");
    expect(readFileSync(output, "utf8")).toBe("other writer\n");
  });

  it("removes the file that it created when the database read fails", async () => {
    const output = path.join(directory, "export.json");
    const options = parseStatsExportFlags({ output });
    const destinations = openStatsExportDestinations(options);
    const pool = {
      connect: () => Promise.reject(new Error("connection refused")),
    } as unknown as Pool;

    await expect(
      runStatsExport(pool, options, destinations, { out() {}, error() {} }),
    ).rejects.toThrow("connection refused");
    expect(existsSync(output)).toBe(false);
  });
});
