import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";
import { defineConfig } from "wxt";

const sizes = [16, 32, 48, 128];
const icons = Object.fromEntries(sizes.map((size) => [size, `icons/${size}.png`]));
const brand = { mark: 96, wordmark: 400 };

export default defineConfig({
  outDir: "dist",
  imports: false,
  vite: () => ({ build: { license: { fileName: "third-party.md" } } }),
  zip: { artifactTemplate: "workhorse-devtools-{{version}}-{{browser}}.zip", zipSources: false },
  hooks: {
    async "build:done"({ config: { root, outDir } }) {
      const repository = path.resolve(root, "../..");
      for (const file of ["LICENSE", "NOTICE"]) {
        await copyFile(path.join(repository, file), path.join(outDir, file));
      }
      const mark = await readFile(
        path.join(repository, "dashboard/app/src/assets/workhorse-favicon.svg"),
        "utf8",
      );
      await mkdir(path.join(outDir, "icons"), { recursive: true });
      for (const [name, width] of Object.entries(brand)) {
        const svg = await readFile(
          path.join(repository, `dashboard/app/src/assets/workhorse-${name}.svg`),
        );
        const png = new Resvg(svg, {
          fitTo: { mode: "width", value: width },
          font: { loadSystemFonts: false },
        })
          .render()
          .asPng();
        await writeFile(path.join(outDir, `icons/${name}.png`), png);
      }
      for (const size of sizes) {
        const padding = size === 128 ? 16 : 0;
        const width = size - 2 * padding;
        const artwork = mark.replace(
          "<svg ",
          `<svg x="${padding}" y="${padding}" width="${width}" height="${width}" `,
        );
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${artwork}</svg>`;
        const png = new Resvg(svg, { font: { loadSystemFonts: false } }).render().asPng();
        await writeFile(path.join(outDir, icons[size]!), png);
      }
    },
    async "zip:extension:start"({ config: { outDir } }) {
      const expected = new Set([
        "LICENSE",
        "NOTICE",
        "third-party.md",
        "manifest.json",
        "devtools.html",
        "panel.html",
        ...Object.values(icons),
        ...Object.keys(brand).map((name) => `icons/${name}.png`),
      ]);
      for (const entry of await readdir(outDir, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) continue;
        const file = path
          .relative(outDir, path.join(entry.parentPath, entry.name))
          .split(path.sep)
          .join("/");
        if (
          !entry.isFile() ||
          (!expected.delete(file) && !/^(?:assets\/[\w-]+\.css|chunks\/[\w-]+\.js)$/.test(file))
        ) {
          throw new Error(`Unexpected extension file: ${file}`);
        }
      }
      if (expected.size) throw new Error(`Missing extension files: ${[...expected].join(", ")}`);
    },
  },
  manifest: {
    name: "Workhorse DevTools",
    version: "0.1.0",
    icons,
    description: "Inspect task metadata from an approved local Workhorse server.",
    optional_host_permissions: ["https://127.0.0.1/*"],
    content_security_policy: {
      extension_pages: "default-src 'self'; connect-src https://127.0.0.1:*; object-src 'none'",
    },
  },
});
