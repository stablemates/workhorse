import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

describe("consoleLogFile", () => {
  it("names a file in the logs directory of the repository", () => {
    expect(consoleLogFile("workhorse-demo-worker-go", "development")).toEqual({
      path: resolve("logs/development/workhorse-demo-worker-go.console.log"),
      maxBytes: 10 * 1_024 * 1_024,
      archives: 5,
    });
  });

  it("replaces each character that is not safe in a path", () => {
    expect(consoleLogFile("../server", "test env").path).toBe(
      resolve("logs/test_env/.._server.console.log"),
    );
  });
});

describe("RotatingFile", () => {
  it("appends the lines in order", async () => {
    const path = join(await temporaryDirectory(), "nested", "a.console.log");
    const file = new RotatingFile({ path, maxBytes: 1_000, archives: 2 });
    void file.append(["one\n"]);
    void file.append(["two\n", "three\n"]);
    await file.flush();
    expect(await readFile(path, "utf8")).toBe("one\ntwo\nthree\n");
  });

  it("rotates before a line would pass the limit and keeps the archives", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "a.console.log");
    const file = new RotatingFile({ path, maxBytes: 100, archives: 2 });
    for (let index = 0; index < 20; index += 1) {
      await file.append([`${String(index).padStart(2, "0")} ${"x".repeat(26)}\n`]);
    }
    expect((await readdir(directory)).toSorted()).toEqual([
      "a.console.log",
      "a.console.log.1",
      "a.console.log.2",
    ]);
    for (const name of await readdir(directory)) {
      expect((await stat(join(directory, name))).size).toBeLessThanOrEqual(100);
    }
    expect((await readFile(path, "utf8")).trimEnd().split("\n").at(-1)).toMatch(/^19 /);
  });
});
