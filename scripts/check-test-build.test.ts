import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requiredTestBuildOutputs } from "./test-build-outputs.js";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const scriptPath = path.join(repositoryRoot, "scripts/check-test-build.ts");
const fixtureRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    fixtureRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

async function makeBuiltFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "workhorse-test-build-"));
  fixtureRoots.push(root);
  await Promise.all(
    requiredTestBuildOutputs.map(async (output) => {
      const absolutePath = path.join(root, output);
      await mkdir(path.dirname(absolutePath), { recursive: true });
      await writeFile(absolutePath, "built");
    }),
  );
  return root;
}

async function runCheck(root: string) {
  const child = spawn(process.execPath, [
    "--import",
    path.join(repositoryRoot, "node_modules/tsx/dist/loader.mjs"),
    scriptPath,
    root,
  ]);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  return { exitCode, stderr };
}

describe("test build prerequisite", () => {
  it("accepts a complete runtime build", async () => {
    const result = await runCheck(await makeBuiltFixture());

    expect(result).toEqual({ exitCode: 0, stderr: "" });
  });

  // Each output is a file that a test file checks before it runs its cases.
  it.each([
    "typescript/dashboard-server/dist/app/index.html",
    "typescript/dashboard-server/dist/app/login.html",
    "typescript/core/dist/src/queue.d.ts",
    "typescript/core/dist/src/stdout-log.js",
    "typescript/devtools/dist/index.js",
    "typescript/devtools/dist/cli.js",
    "typescript/devtools/dist/index.d.ts",
    "typescript/devtools-extension/dist/chrome-mv3/manifest.json",
  ])("names the build command when %s is missing", async (output) => {
    const root = await makeBuiltFixture();
    await rm(path.join(root, output));

    const result = await runCheck(root);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("pnpm build:runtime");
    expect(result.stderr).toContain(output);
  });
});
