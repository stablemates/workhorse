import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("packs the same Chrome extension in the store ZIP and the private preview", async () => {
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
    const extension = path.join(root, "chrome-mv3");
    const chrome = JSON.parse(await readFile(path.join(extension, "manifest.json"), "utf8"));
    expect(chrome).toEqual({
      manifest_version: 3,
      name: "Workhorse DevTools",
      description: "Inspect task metadata from an approved local Workhorse server.",
      version: "0.1.0",
      icons: { 16: "icons/16.png", 32: "icons/32.png", 48: "icons/48.png", 128: "icons/128.png" },
      devtools_page: "devtools.html",
      optional_host_permissions: ["https://127.0.0.1/*"],
      content_security_policy: {
        extension_pages: "default-src 'self'; connect-src https://127.0.0.1:*; object-src 'none'",
      },
    });
    for (const size of [16, 32, 48, 128]) {
      const image = await readFile(path.join(extension, chrome.icons[size]));
      expect(image.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([size, size]);
    }
    for (const [name, width] of Object.entries({ mark: 96, wordmark: 400 })) {
      const image = await readFile(path.join(extension, `icons/${name}.png`));
      expect(image.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(image.readUInt32BE(16)).toBe(width);
    }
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
        /^package\/(?:README\.md|LICENSE|NOTICE|package\.json|dist\/[\w-]+\.(?:js|d\.ts)|chrome-mv3\/(?:LICENSE|NOTICE|third-party\.md|manifest\.json|(?:devtools|panel)\.html|icons\/(?:16|32|48|128|mark|wordmark)\.png|assets\/[\w-]+\.css|chunks\/[\w-]+\.js))$/,
      );
      const contents = await readFile(path.join(directory, name), "utf8");
      expect(contents).not.toContain("sourceMappingURL");
      expect(contents).not.toContain("data:image/");
    }
    const zip = path.join(directory, `workhorse-devtools-${chrome.version}-chrome.zip`);
    const checksum = createHash("sha256")
      .update(await readFile(zip))
      .digest("hex");
    expect(output).toContain(`${checksum}  ${zip}`);
    const entries = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).trim().split("\n");
    const prefix = "package/chrome-mv3/";
    const panelFiles = names
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length));
    expect(entries.toSorted()).toEqual(panelFiles.toSorted());
    for (const name of entries) {
      const content = execFileSync("unzip", ["-p", zip, name]);
      expect(content.equals(await readFile(path.join(extension, name)))).toBe(true);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 50_000);
