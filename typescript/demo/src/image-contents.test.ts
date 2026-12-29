import { readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The demo image carries what `pnpm deploy --prod` resolves for this package. The dashboard facade
// brings Vite and the React UI libraries, which tripled the image's file count and slowed every
// deploy's push and unpack (SM-852). These checks keep it out.
const facade = "@stablemates/workhorse-dashboard";

describe("demo image contents", () => {
  it("serves the dashboard from the server package and keeps the facade for development", async () => {
    const manifest = JSON.parse(
      await readFile(resolve("typescript/demo/package.json"), "utf8"),
    ) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      files: string[];
    };

    expect(manifest.dependencies).not.toHaveProperty(facade);
    expect(manifest.dependencies).toHaveProperty("@stablemates/workhorse-dashboard-server");
    expect(manifest.devDependencies).toHaveProperty(facade);
    for (const file of manifest.files.filter((entry) => entry !== "dist")) {
      expect(file).not.toContain("/");
      expect((await stat(resolve("typescript/demo", file))).isFile()).toBe(true);
    }
  });

  it("imports the facade only on demand, in development mode", async () => {
    const directory = resolve("typescript/demo/src");
    const sources = (await readdir(directory)).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
    );
    const staticImporters: string[] = [];
    for (const name of sources) {
      const source = await readFile(resolve(directory, name), "utf8");
      if (new RegExp(`from "${facade}[/"]`).test(source)) staticImporters.push(name);
    }
    expect(staticImporters).toEqual([]);
    const index = await readFile(resolve(directory, "index.ts"), "utf8");
    expect(index).toContain(`mode === "development"`);
    expect(index).toContain(`await import("${facade}/dev")`);
  });

  it("reuses production dependencies when only the demo source changes", async () => {
    const dockerfile = await readFile(resolve("Dockerfile"), "utf8");
    const deploy = dockerfile.indexOf("pnpm --filter @stablemates/workhorse-demo deploy --prod");
    const source = dockerfile.indexOf("COPY typescript/demo/src/");
    const build = dockerfile.search(/^FROM \S+ AS build$/m);
    expect(build).toBeGreaterThan(-1);
    expect(deploy).toBeGreaterThan(build);
    const inputs = dockerfile.slice(build, deploy).replace(/\\\r?\n/g, " ");
    expect(inputs.match(/^RUN pnpm install/gm)).toHaveLength(1);

    // Before deploy, only the filtered checkout may copy more than install inputs.
    const copies = (inputs.match(/^[ \t]*(?:COPY|ADD)\s+.+$/gim) ?? []).map((line) =>
      line.trim().split(/\s+/),
    );
    const checkout = copies.pop();
    for (const copy of copies) {
      for (const input of copy.slice(1, -1)) {
        expect(input).toMatch(
          /^(?:[\w-]+\/)*(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|schema\.prisma)$/,
        );
      }
    }
    expect(checkout?.slice(-2)).toEqual([".", "."]);
    expect(checkout).toContain("--exclude=typescript/demo/src");
    expect(checkout).toContain("--exclude=typescript/core/benchmarks");
    expect(checkout).toContain("--exclude=typescript/devtools");
    expect(checkout).toContain("--exclude=typescript/devtools-extension");
    expect(source).toBeGreaterThan(deploy);
    expect(dockerfile.indexOf("pnpm --filter @stablemates/workhorse-demo build")).toBeGreaterThan(
      source,
    );
    const output = dockerfile.indexOf("COPY --from=build /workhorse/typescript/demo/dist/ ./dist/");
    expect(output).toBeGreaterThan(source);
    expect(output).toBeLessThan(dockerfile.indexOf("USER node"));
  });

  it("removes development dependencies before the deploy that fills the image", async () => {
    // `--prod` still lets a development dependency satisfy core's optional peer on the facade.
    const dockerfile = await readFile(resolve("Dockerfile"), "utf8");
    const removal = dockerfile.indexOf("npm pkg delete devDependencies");
    const deploy = dockerfile.indexOf("pnpm --filter @stablemates/workhorse-demo deploy --prod");
    expect(removal).toBeGreaterThan(-1);
    expect(deploy).toBeGreaterThan(removal);
  });
});
