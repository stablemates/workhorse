import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RotatingFile, consoleLogFile } from "./console-log-file.js";

const directories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "workhorse-console-log-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("the console files of scripts/dev.ts", () => {
  it("names the file after the environment and the service", async () => {
    const directory = await temporaryDirectory();
    const file = consoleLogFile(directory, "test env", "workhorse-demo-worker-go");
    expect(file.path).toBe(join(directory, "test_env", "workhorse-demo-worker-go.console.log"));
    await file.append(["one\n", "two\n"]);
    expect(await readFile(file.path, "utf8")).toBe("one\ntwo\n");
  });

  it("rotates before a line goes past the limit and keeps the archive count", async () => {
    const directory = await temporaryDirectory();
    const file = new RotatingFile(join(directory, "w.console.log"), 250, 2);
    for (let sequence = 0; sequence < 20; sequence += 1) {
      void file.append([`${String(sequence).padStart(2, "0")} ${"x".repeat(96)}\n`]);
    }
    await file.flush();
    expect((await readdir(directory)).toSorted()).toEqual([
      "w.console.log",
      "w.console.log.1",
      "w.console.log.2",
    ]);
    const last = await readFile(join(directory, "w.console.log"), "utf8");
    expect(last.trimEnd().split("\n").at(-1)).toMatch(/^19 /);
  });
});
