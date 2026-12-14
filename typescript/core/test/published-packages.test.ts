import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
/* oxlint-disable vitest/no-standalone-expect -- packageDeclarationsTest wraps a Vitest callback. */
import { describe, expect, it } from "vitest";
import {
  corePackage,
  publishedPackages,
  repositoryRoot,
  workspacePackages,
} from "../../../scripts/packages.js";

// The published-package list used to be spelled out in the release workflow, the packed-package
// check, the support matrix test, and the development build script. scripts/packages.ts derives it
// from the workspace instead; this file is what stops a consumer from quietly writing its own copy
// again, and what makes a package that opts out of the shared build scripts a failure.

const packages = await workspacePackages();
const core = await corePackage();
const packageDeclarationsTest = existsSync(
  path.join(repositoryRoot, "typescript/core/dist/src/queue.d.ts"),
)
  ? it
  : it.skip;
const packageDeclarationsTestName =
  "publishes operator methods only on Admin (requires built package declarations)";

async function read(relativePath: string): Promise<string> {
  return readFile(path.join(repositoryRoot, relativePath), "utf8");
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("the derived package list", () => {
  it("finds every publishable workspace package", async () => {
    expect(packages.length).toBeGreaterThan(0);
    expect(packages.map((entry) => entry.directory)).toEqual([
      ...new Set(packages.map((entry) => entry.directory)),
    ]);
    // Core is published too; publishedPackages() places it among the others by dependency order.
    expect(core.name).toBe("@stablemates/workhorse");
    expect(packages.map((entry) => entry.name)).toEqual([
      "@stablemates/workhorse-dashboard",
      "@stablemates/workhorse-dashboard-contract",
      "@stablemates/workhorse-dashboard-server",
      "@stablemates/workhorse-drizzle",
      "@stablemates/workhorse-knex",
      "@stablemates/workhorse-kysely",
      "@stablemates/workhorse-otel",
      "@stablemates/workhorse-prisma",
      "@stablemates/workhorse-typeorm",
    ]);
  });

  // A dependent that reaches npm before its dependency is uninstallable until the dependency
  // follows, so an interrupted release must never leave one behind. Core itself depends on the
  // dashboard contract, which is why "core first" stopped being a safe order.
  it("publishes every workspace dependency before the package that requires it", async () => {
    const order = (await publishedPackages()).map((entry) => entry.name);
    expect(order).toEqual([
      "@stablemates/workhorse-dashboard-contract",
      "@stablemates/workhorse",
      "@stablemates/workhorse-dashboard-server",
      "@stablemates/workhorse-dashboard",
      "@stablemates/workhorse-drizzle",
      "@stablemates/workhorse-knex",
      "@stablemates/workhorse-kysely",
      "@stablemates/workhorse-otel",
      "@stablemates/workhorse-prisma",
      "@stablemates/workhorse-typeorm",
    ]);
    expect(order.toSorted()).toEqual(
      [core.name, ...packages.map((entry) => entry.name)].toSorted(),
    );
    for (const entry of await publishedPackages()) {
      const manifest = JSON.parse(await read(entry.manifest)) as {
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      };
      const required = [
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}).filter(
          (name) => manifest.peerDependenciesMeta?.[name]?.optional !== true,
        ),
      ].filter((name) => order.includes(name));
      for (const name of required) {
        expect(order.indexOf(name), `${name} publishes before ${entry.name}`).toBeLessThan(
          order.indexOf(entry.name),
        );
      }
    }
  });

  it("names each tarball the way pnpm pack does", () => {
    for (const entry of [core, ...packages]) {
      expect(entry.tarball).toBe(
        `${entry.name.replace("@", "").replace("/", "-")}-${entry.version}.tgz`,
      );
    }
  });
});

describe("published package manifests", () => {
  // Two exports existed only so the dashboard server could convert a raw health row, and three
  // only so the worker tests could inject a crash. WH-592 removed all five from the index; this
  // keeps a convenience re-export from putting a raw row shape or a test hook back on the surface.
  it("exports no dashboard-only or test-only identifier from the index", async () => {
    const index = await read("typescript/core/src/index.ts");
    for (const identifier of [
      "queueHealthFromDocument",
      "QueueHealthDocument",
      "Failpoint",
      "InjectedCrashError",
    ]) {
      expect(index, `index.ts exports ${identifier}`).not.toContain(identifier);
    }
  });

  packageDeclarationsTest(
    "strips the crash-injection hook from the published declarations (requires built package declarations)",
    async () => {
      const workerDeclaration = await read("typescript/core/dist/src/worker.d.ts");
      const indexDeclaration = await read("typescript/core/dist/src/index.d.ts");
      // `stripInternal` is what removes them, so a dropped `@internal` marker fails here.
      for (const identifier of ["Failpoint", "InjectedCrashError", "failpoint"]) {
        expect(workerDeclaration, `worker.d.ts declares ${identifier}`).not.toContain(identifier);
      }
      for (const identifier of ["queueHealthFromDocument", "QueueHealthDocument"]) {
        expect(indexDeclaration, `index.d.ts declares ${identifier}`).not.toContain(identifier);
      }
    },
  );

  packageDeclarationsTest(packageDeclarationsTestName, async () => {
    const queueDeclaration = await read("typescript/core/dist/src/queue.d.ts");
    const adminDeclaration = await read("typescript/core/dist/src/admin.d.ts");
    const operatorMethods = [
      "getTask",
      "listTasks",
      "getTaskTimeline",
      "listDeadLetters",
      "redrive",
      "redriveMany",
      "getRedriveLineage",
      "getDependencyLineage",
      "getChildLineage",
      "getCheckpoint",
      "listCheckpoints",
      "getProgress",
      "getWait",
      "listWaits",
      "listSignalWaits",
      "listHumanWaits",
      "listWorkers",
      "setWorkerPaused",
      "pauseQueue",
      "resumeQueue",
      "purgeQueue",
      "runTaskNow",
    ];

    expect(queueDeclaration).not.toMatch(/load(?:Checkpoints|Progress|Waits)/);
    expect(queueDeclaration).not.toContain("loadHandlerState");
    expect(queueDeclaration).toContain("[workerCheckpointsRead]");
    expect(queueDeclaration).toContain("[workerProgressRead]");
    expect(queueDeclaration).toContain("[workerWaitsRead]");
    for (const method of operatorMethods) {
      const declaration = new RegExp(`\\b${method}(?:<[^>]+>)?\\s*\\(`);
      expect(queueDeclaration, `Queue.${method}`).not.toMatch(declaration);
      expect(adminDeclaration, `Admin.${method}`).toMatch(declaration);
    }
  });

  it.each(packages.map((entry) => [entry.name, entry] as const))(
    "%s builds under both the full and the development build",
    async (_name, entry) => {
      const manifest = JSON.parse(await read(entry.manifest)) as {
        scripts?: Record<string, string>;
      };
      // `build:runtime` and `build:runtime:dev` both select packages under `typescript/`.
      // pnpm skips a package that does not declare the script, so a missing one would silently
      // ship a stale dist instead of failing the build.
      expect(manifest.scripts?.build).toBeDefined();
      expect(manifest.scripts?.["build:dev"]).toBeDefined();
      expect(manifest.scripts?.typecheck).toBeDefined();
    },
  );

  it("declares the standalone dashboard boundary without a core-dashboard compile cycle", async () => {
    const coreManifest = JSON.parse(await read("typescript/core/package.json")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    const contractManifest = JSON.parse(
      await read("typescript/dashboard-contract/package.json"),
    ) as {
      private?: boolean;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const dashboardManifest = JSON.parse(
      await read("typescript/dashboard-server/package.json"),
    ) as {
      exports?: Record<string, unknown>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const coreDashboardSource = await read("typescript/core/src/cli/dashboard.ts");
    const standaloneSource = await read("typescript/dashboard-server/src/server/standalone.ts");

    expect(contractManifest.private).not.toBe(true);
    expect(contractManifest.dependencies).toBeUndefined();
    expect(contractManifest.devDependencies).toEqual({ typescript: "^5.8.3" });
    expect(coreManifest.dependencies?.["@stablemates/workhorse-dashboard-contract"]).toBe(
      "workspace:*",
    );
    expect(coreManifest.peerDependencies?.["@stablemates/workhorse-dashboard"]).toBe(
      ">=1.0.0 <2.0.0",
    );
    expect(coreManifest.peerDependenciesMeta?.["@stablemates/workhorse-dashboard"]?.optional).toBe(
      true,
    );
    expect(dashboardManifest.dependencies?.["@stablemates/workhorse-dashboard-contract"]).toBe(
      "workspace:*",
    );
    expect(dashboardManifest.exports?.["./standalone"]).toEqual({
      "workhorse-source": "./src/server/standalone.ts",
      types: "./dist/server/standalone.d.ts",
      import: "./dist/server/standalone.js",
    });
    expect(coreDashboardSource).toContain('from "@stablemates/workhorse-dashboard-contract"');
    expect(coreDashboardSource).toContain('"@stablemates/workhorse-dashboard/standalone"');
    expect(coreDashboardSource).not.toContain('.join("/")');
    expect(coreDashboardSource).not.toContain("interface DashboardServerModule");
    expect(standaloneSource).toContain("DashboardStandaloneModule<Queryable>");
  });

  it("keeps source exports ahead of the published dist exports", async () => {
    for (const entry of [core, ...packages]) {
      const manifest = JSON.parse(await read(entry.manifest)) as {
        exports?: Record<string, unknown>;
      };
      if (!manifest.exports) continue;

      for (const [subpath, target] of Object.entries(manifest.exports)) {
        if (!isRecord(target) || typeof target.import !== "string") continue;
        const types = target.types;
        const source = target["workhorse-source"];
        if (typeof types !== "string" || typeof source !== "string") {
          throw new TypeError(`${entry.name}${subpath} needs types and workhorse-source exports`);
        }
        expect(types, `${entry.name}${subpath} types export`).toMatch(/^\.\/dist\/.*\.d\.ts$/);
        expect(target.import, `${entry.name}${subpath} import export`).toMatch(
          /^\.\/dist\/.*\.js$/,
        );
        expect(source, `${entry.name}${subpath} workhorse-source export`).toMatch(
          /^\.\/src\/.*\.ts$/,
        );

        const conditions = Object.keys(target);
        expect(conditions.indexOf("workhorse-source")).toBeLessThan(conditions.indexOf("types"));
        expect(conditions.indexOf("workhorse-source")).toBeLessThan(conditions.indexOf("import"));
        await access(path.join(repositoryRoot, entry.location, source));
      }
    }
  });

  /**
   * A published package ships `dist`, not `src`. Vite resolves the conventional `development`
   * condition on its own, so naming a source path under it would send every consumer's development
   * server to a directory the tarball does not contain. `workhorse-source` is private to this
   * repository, and nothing outside it asks for that condition.
   */
  it("names no source condition a bundler applies by itself", async () => {
    const applied = new Set(["development", "production", "browser", "module", "node", "default"]);
    for (const entry of [core, ...packages]) {
      const manifest = JSON.parse(await read(entry.manifest)) as {
        exports?: Record<string, unknown>;
        files?: string[];
      };
      expect(manifest.files ?? [], `${entry.name} files`).not.toContain("src");

      for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
        if (!isRecord(target)) continue;
        for (const [condition, value] of Object.entries(target)) {
          if (typeof value !== "string" || !value.startsWith("./src/")) continue;
          expect(applied.has(condition), `${entry.name}${subpath} ${condition} export`).toBe(false);
        }
      }
    }
  });

  it("allows dashboard and core patch releases to move independently", async () => {
    const dashboardManifest = JSON.parse(
      await read("typescript/dashboard-server/package.json"),
    ) as {
      version?: string;
      peerDependencies?: Record<string, string>;
    };

    expect(dashboardManifest.peerDependencies?.["@stablemates/workhorse"]).toBe(">=1.0.0 <2.0.0");
    expect(dashboardManifest.version).toBe(core.version);
  });

  it("ships the chart styles and the statistics export with the React package", async () => {
    const dashboard = "typescript/dashboard";
    const source = "dashboard/app/src";
    const files = await readdir(path.join(repositoryRoot, source), { recursive: true });
    for (const file of files.filter((name) => name.endsWith(".css"))) {
      const styles = await read(path.join(source, file));
      expect(await read(path.join(dashboard, "dist", file))).toBe(styles);
      expect(await read(path.join(dashboard, "development/src", file))).toBe(styles);
    }
    const manifest = JSON.parse(await read(`${dashboard}/package.json`)) as {
      imports: { "#stats-export": { types: string; default: string } };
    };
    const serializer = manifest.imports["#stats-export"];
    for (const target of [serializer.types, serializer.default]) {
      expect(target).toMatch(/^\.\/dist\//);
      await access(path.join(repositoryRoot, dashboard, target));
    }
  });

  it("loads both dashboard packages with the core exports available in 1.0.0", () => {
    const consumer = `
      import assert from "node:assert/strict";
      import { mock } from "node:test";
      import * as core from "@stablemates/workhorse";

      mock.module("@stablemates/workhorse", {
        namedExports: {
          Admin: core.Admin,
          Queue: core.Queue,
          assertSchemaCompatible: core.assertSchemaCompatible,
          SchemaCompatibilityError: core.SchemaCompatibilityError,
          FastTierUnsupportedError: core.FastTierUnsupportedError,
          SignalIdempotencyConflictError: class extends Error {},
          connectionPoolOf: core.connectionPoolOf,
          databaseErrorCode: core.databaseErrorCode,
          rowsToQueryResult: core.rowsToQueryResult,
          expectOneRow: core.expectOneRow,
        },
      });

      const peer = await import("@stablemates/workhorse");
      assert.equal(peer.NameSizeLimitError, undefined);
      assert.equal(peer.SignalIdempotencyConflictError.retainedDelivery, undefined);
      const server = await import("@stablemates/workhorse-dashboard-server/server");
      const standalone = await import("@stablemates/workhorse-dashboard-server/standalone");
      const facade = await import("@stablemates/workhorse-dashboard/server");
      const cli = await import("@stablemates/workhorse-dashboard/standalone");
      assert.equal(typeof standalone.startDashboardServer, "function");
      assert.equal(cli.startDashboardServer, standalone.startDashboardServer);
      assert.equal(facade.createDashboardOperatorControllers, server.createDashboardOperatorControllers);

      const refusal = new Error("redrive failed");
      const conflict = new peer.SignalIdempotencyConflictError();
      const { taskController } = server.createDashboardOperatorControllers({
        run: (_, operation) => operation({
          admin: { redrive: async () => { throw refusal; } },
          queue: { sendSignal: async () => { throw conflict; } },
        }),
      });
      const audit = { actor: "operator", reason: "retry", requestId: "request-1" };
      await assert.rejects(taskController.redriveTask("task-1", audit), error => error === refusal);
      await assert.rejects(
        taskController.signalTask("task-1", "approval", {}, "key", audit),
        error => error === conflict,
      );
    `;
    expect(() =>
      execFileSync(
        process.execPath,
        ["--experimental-test-module-mocks", "--input-type=module", "--eval", consumer],
        { cwd: path.join(repositoryRoot, "typescript/dashboard"), timeout: 10_000, stdio: "pipe" },
      ),
    ).not.toThrow();
  });

  it("keeps the dashboard read model on versioned core SQL surfaces", async () => {
    const source = await read("typescript/dashboard-server/src/server/read-model.ts");
    const references = [...source.matchAll(/workhorse\.([a-z0-9_]+)/g)].map((match) => match[1]);

    expect(references.length).toBeGreaterThan(0);
    expect(references.filter((reference) => !/_v\d+$/.test(reference ?? ""))).toEqual([]);
  });
});

describe("ORM adapter entry points", () => {
  const adapters = ["drizzle", "prisma", "typeorm", "kysely", "knex"];

  it.each(adapters)("keeps %s as thin glue over the public core adapter API", async (adapter) => {
    const source = await read(`typescript/${adapter}/src/index.ts`);
    // 51 lines: an adapter also names itself for the refusal of a worker without a pool (SM-1899).
    expect(source.trimEnd().split("\n").length).toBeLessThanOrEqual(51);
    expect(source).not.toMatch(/from ["']@stablemates\/workhorse\//);
    expect(source).not.toMatch(/from ["'](?:\.\.\/)+\.\.\/src\//);
  });
});

describe("consumers of the package list", () => {
  it("packs and publishes every derived package from its TypeScript workspace location", async () => {
    const workflow = await read(".github/workflows/release.yml");
    const releaseCheck = await read("scripts/check-npm-release.ts");
    const versionCheck = await read("scripts/check-release.ts");
    const publish = await read("scripts/publish-npm.ts");
    expect(releaseCheck).toContain("const packages = await publishedPackages()");
    expect(releaseCheck).toContain("for (const entry of packages)");
    expect(releaseCheck).toContain("entry.location");
    expect(releaseCheck).toContain('"pack",');
    expect(versionCheck).toContain("const packages = await publishedPackages(files.root)");
    expect(versionCheck).toContain("for (const entry of packages)");
    expect(versionCheck).toContain("entry.manifest");
    expect(publish).toContain("const packages = await publishedPackages()");
    expect(publish).toContain("entry.tarball");
    expect(publish).toContain('"publish", "--provenance", "--access", "public", tarball');
    expect(workflow).toContain("run: pnpm npm:publish");
    expect(workflow).not.toContain("packages/$package");
    expect(workflow).not.toContain("workhorse-js-");
  });

  it("moves scoped dashboard tarballs to stable container artifact names", async () => {
    const dockerfile = await read("Dockerfile.dashboard");
    expect(dockerfile).toContain(`/artifacts/${core.tarball.replace(core.version, "*")}`);
    for (const directory of ["dashboard-contract", "dashboard-server"]) {
      const entry = packages.find((candidate) => candidate.directory === directory);
      expect(entry).toBeDefined();
      expect(dockerfile).toContain(`/artifacts/${entry!.tarball.replace(entry!.version, "*")}`);
    }
    expect(dockerfile).toContain("/artifacts/stablemates-workhorse-dashboard-[0-9]*.tgz");
  });

  it("keeps the development build script free of a hand-written package list", async () => {
    const manifest = JSON.parse(await read("package.json")) as {
      scripts: Record<string, string>;
    };
    for (const script of ["build:runtime", "build:runtime:dev"]) {
      for (const entry of packages) {
        expect(manifest.scripts[script]).not.toContain(entry.name);
      }
    }
  });

  it("lists every published package in the changelog preamble", async () => {
    const changelog = await read("CHANGELOG.md");
    const preamble = changelog.slice(0, changelog.indexOf("\n## "));
    const published = [core, ...packages];
    for (const entry of published) expect(preamble).toContain(`\`${entry.name}\``);
    // The preamble also counts them in words, which is the part most easily forgotten.
    const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
    expect(preamble.toLowerCase()).toContain(
      `${words[published.length] ?? String(published.length)} published packages`,
    );
  });
});
