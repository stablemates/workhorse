import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "wxt";

const root = import.meta.dirname;
const companion = path.resolve(root, "../devtools");
const destination = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(root, "../../.build");
const staging = await mkdtemp(path.join(tmpdir(), "workhorse-devtools-"));

try {
  const source = JSON.parse(await readFile(path.join(companion, "package.json"), "utf8"));
  const manifest = {
    name: source.name,
    version: "0.0.0-preview",
    private: true,
    license: "Apache-2.0",
    files: [
      "NOTICE",
      "dist/*.js",
      "dist/*.d.ts",
      "chrome-mv3/LICENSE",
      "chrome-mv3/NOTICE",
      "chrome-mv3/third-party.md",
      "chrome-mv3/manifest.json",
      "chrome-mv3/devtools.html",
      "chrome-mv3/panel.html",
      "chrome-mv3/chunks/*.js",
      "chrome-mv3/assets/*.css",
    ],
    type: source.type,
    engines: source.engines,
    bin: source.bin,
    dependencies: source.dependencies,
    exports: Object.fromEntries(
      Object.entries<{ types: string; import: string }>(source.exports).map(([key, entry]) => [
        key,
        { types: entry.types, import: entry.import },
      ]),
    ),
  };
  await writeFile(path.join(staging, "package.json"), JSON.stringify(manifest, null, 2));
  await copyFile(path.join(root, "PREVIEW.md"), path.join(staging, "README.md"));
  execFileSync(
    process.execPath,
    [
      createRequire(import.meta.url).resolve("typescript/bin/tsc"),
      "-p",
      companion,
      "--outDir",
      path.join(staging, "dist"),
      "--sourceMap",
      "false",
      "--declarationMap",
      "false",
    ],
    { stdio: "inherit" },
  );
  await build({
    root,
    browser: "chrome",
    outDir: staging,
    vite: () => ({ build: { license: { fileName: "third-party.md" } } }),
  });
  for (const file of ["LICENSE", "NOTICE"]) {
    const original = path.resolve(root, "../..", file);
    await copyFile(original, path.join(staging, file));
    await copyFile(original, path.join(staging, "chrome-mv3", file));
  }
  await mkdir(destination, { recursive: true });
  const filename = execFileSync(
    "npm",
    ["pack", "--silent", "--ignore-scripts", "--pack-destination", destination],
    {
      cwd: staging,
      encoding: "utf8",
    },
  ).trim();
  const archive = path.join(destination, filename);
  console.log(
    `${createHash("sha256")
      .update(await readFile(archive))
      .digest("hex")}  ${archive}`,
  );
} finally {
  await rm(staging, { recursive: true, force: true });
}
