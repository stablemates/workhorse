import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("packs the matching Chrome panel and private companion without workspace files", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "workhorse-preview-test-"));
  try {
    const output = execFileSync(
      process.execPath,
      ["--import", "tsx", path.resolve(import.meta.dirname, "../pack-preview.ts"), directory],
      { encoding: "utf8", timeout: 45_000 },
    );
    const archive = path.join(directory, "stablemates-workhorse-devtools-0.0.0-preview.tgz");
    const digest = createHash("sha256")
      .update(await readFile(archive))
      .digest("hex");
    expect(output).toContain(`${digest}  ${archive}`);
    execFileSync("tar", ["-xzf", archive, "-C", directory]);
    const root = path.join(directory, "package");
    const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    expect(manifest).toMatchObject({
      name: "@stablemates/workhorse-devtools",
      private: true,
      license: "Apache-2.0",
      type: "module",
      dependencies: { pg: expect.any(String), zod: expect.any(String) },
      bin: { "workhorse-devtools": "./dist/cli.js" },
    });
    expect(manifest).not.toHaveProperty("scripts");
    expect(manifest).not.toHaveProperty("devDependencies");
    for (const [key, file] of [
      [".", "index"],
      ["./adapter", "adapter"],
      ["./browser", "browser"],
    ] as const) {
      expect(manifest.exports[key]).toEqual({
        types: `./dist/${file}.d.ts`,
        import: `./dist/${file}.js`,
      });
      for (const suffix of ["js", "d.ts"]) {
        expect((await stat(path.join(root, `dist/${file}.${suffix}`))).size).toBeGreaterThan(0);
      }
    }
    expect(await readFile(path.join(root, "dist/cli.js"), "utf8")).toMatch(
      /^#!\/usr\/bin\/env node/,
    );
    expect(
      JSON.parse(await readFile(path.join(root, "chrome-mv3/manifest.json"), "utf8")),
    ).toMatchObject({
      manifest_version: 3,
      devtools_page: "devtools.html",
      optional_host_permissions: ["https://127.0.0.1/*"],
    });
    const notices = await readFile(path.join(root, "chrome-mv3/third-party.md"), "utf8");
    for (const dependency of ["react", "react-dom", "scheduler", "zod"]) {
      expect(notices).toContain(dependency);
    }
    const names = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trim().split("\n");
    expect(names).toEqual(
      expect.arrayContaining([
        "package/README.md",
        "package/LICENSE",
        "package/NOTICE",
        "package/chrome-mv3/LICENSE",
        "package/chrome-mv3/NOTICE",
        "package/chrome-mv3/panel.html",
        "package/chrome-mv3/devtools.html",
      ]),
    );
    for (const name of names) {
      expect(name).toMatch(
        /^package\/(?:README\.md|LICENSE|NOTICE|package\.json|dist\/[\w-]+\.(?:js|d\.ts)|chrome-mv3\/(?:LICENSE|NOTICE|third-party\.md|manifest\.json|(?:devtools|panel)\.html|assets\/[\w-]+\.css|chunks\/[\w-]+\.js))$/,
      );
      expect(await readFile(path.join(directory, name), "utf8")).not.toContain("sourceMappingURL");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 50_000);
