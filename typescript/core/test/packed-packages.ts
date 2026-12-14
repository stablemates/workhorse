import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { auditPackedTree } from "../../../scripts/audit-npm-dependencies.js";
import { publishedPackages, workspacePackages } from "../../../scripts/packages.js";
import {
  hasReadmeCutoverNotice,
  hasRetiredLabel,
  hasAnyStabilityNotice,
} from "../../../scripts/readme-notice.js";
import {
  MINIMUM_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  WORKHORSE_SCHEMA_VERSION,
} from "../src/queue/sql-catalogue.generated.js";

const exec = promisify(execFile);
const repository = path.resolve(import.meta.dirname, "../../..");
const repositoryPackage = JSON.parse(
  await readFile(path.join(repository, "package.json"), "utf8"),
) as { packageManager?: unknown };
if (typeof repositoryPackage.packageManager !== "string") {
  throw new TypeError("The repository package.json must pin packageManager");
}
const packageManager = repositoryPackage.packageManager;
const exampleCoverage = JSON.parse(
  await readFile(path.join(repository, "docs", "examples-coverage.json"), "utf8"),
) as {
  scenarios: Record<string, { typescript?: { file?: string; exclusion?: { reason: string } } }>;
};
const typescriptExamples = Object.entries(exampleCoverage.scenarios)
  .flatMap(([scenario, coverage]) =>
    coverage.typescript?.file ? [{ scenario, file: coverage.typescript.file }] : [],
  )
  .toSorted((left, right) => left.scenario.localeCompare(right.scenario));
const scratchRoot = process.env.JCODE_SCRATCH_DIR ?? tmpdir();
const scratch = await mkdtemp(path.join(scratchRoot, "workhorse-packed-"));
const packedDatabaseUrl = process.env.DATABASE_URL_TEST_PACKED;
if (!packedDatabaseUrl) throw new Error("DATABASE_URL_TEST_PACKED is required");
const configuredTarballs = process.env.WORKHORSE_NPM_TARBALLS;
const typeCheckDependencies = { typescript: "5.8.3", "@types/node": "24.1.0" };
const compilerOptions = {
  target: "ES2022",
  module: "NodeNext",
  moduleResolution: "NodeNext",
  strict: true,
  noEmit: true,
};

/**
 * The range a workspace manifest declares for one dependency, from whichever section declares it.
 */
async function declaredRange(manifest: string, dependency: string): Promise<string> {
  const sections = JSON.parse(await readFile(path.join(repository, manifest), "utf8")) as Record<
    string,
    Record<string, string> | undefined
  >;
  for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
    const range = sections[section]?.[dependency];
    if (typeof range === "string") return range;
  }
  throw new Error(`${manifest} declares no range for ${dependency}`);
}

/**
 * Ranges the consumer shares with the repository, rather than pinned versions of its own.
 *
 * A packed package and the consumer have to agree on the libraries they exchange values and types
 * through. The type smoke calls `drizzle({ client: pool })`, where `Pool` comes from the packed
 * `@stablemates/workhorse` and `NodePgClient` comes from the consumer's own `drizzle-orm`, so that
 * call typechecks only while both sides see one `@types/pg`. The dashboard smoke imports a packed
 * component whose hooks need the React the dashboard declares. A pinned version here is a second
 * place to remember: dependency bumps moved the repository's ranges, left these pins behind, and
 * the skew broke both smokes. Declaring the manifests' own ranges makes one install resolve one
 * copy of each package, so the two cannot drift apart again.
 *
 * These are not a `peerDependencies` floor. `@stablemates/workhorse` declares `pg` and `@types/pg`
 * as dependencies rather than peers, and the floors its siblings do declare — `pg >=8.13 <9`,
 * `drizzle-orm >=0.45.0 <1`, `react >=19 <20` — admit every range below.
 */
const shared = {
  stripe: await declaredRange("typescript/frameworks/stripe-example/package.json", "stripe"),
  "drizzle-orm": await declaredRange("typescript/drizzle/package.json", "drizzle-orm"),
  pg: await declaredRange("typescript/core/package.json", "pg"),
  "@types/pg": await declaredRange("typescript/core/package.json", "@types/pg"),
  react: await declaredRange("typescript/dashboard/package.json", "react"),
  "react-dom": await declaredRange("typescript/dashboard/package.json", "react-dom"),
  "@types/react": await declaredRange("dashboard/app/package.json", "@types/react"),
  "@types/react-dom": await declaredRange("dashboard/app/package.json", "@types/react-dom"),
};

/**
 * The output of an example without the worker log records. ADR 0131 makes each worker write its
 * records to standard output as JSON lines, so the result that an example prints shares that stream.
 */
function exampleResult(output: string): unknown {
  const kept = output.split("\n").filter((line) => {
    if (!line.startsWith("{")) return true;
    try {
      const record = JSON.parse(line) as { scope?: { name?: unknown } };
      return record.scope?.name !== "workhorse";
    } catch {
      return true;
    }
  });
  return JSON.parse(kept.join("\n"));
}

async function run(
  command: string,
  args: string[],
  cwd = repository,
  environment: NodeJS.ProcessEnv = {},
): Promise<string> {
  const { stdout, stderr } = await exec(command, args, {
    cwd,
    env: { ...process.env, ...environment, CI: "1" },
    maxBuffer: 20 * 1024 * 1024,
  });
  if (stderr.trim()) process.stderr.write(stderr);
  return stdout;
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
}

async function waitForContainer(port: number, containerId: string): Promise<Response> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/login`);
      if (response.status === 200) return response;
    } catch {
      // The listener is not ready yet.
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  const logs = await run("docker", ["logs", containerId]);
  throw new Error(`Packed dashboard container did not start: ${logs}`);
}

async function filesBelow(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const target = path.join(directory, entry.name);
      return entry.isDirectory() ? filesBelow(target) : [target];
    }),
  );
  return nested.flat();
}

try {
  // Which packages get packed, and what each tarball is called, are read from the workspace rather
  // than listed here, so a new package is covered by this check the day it is added.
  const published = await publishedPackages();
  const tarballs = configuredTarballs
    ? path.resolve(repository, configuredTarballs)
    : path.join(scratch, "tarballs");
  if (configuredTarballs) {
    const actual = (await readdir(tarballs)).toSorted();
    const expected = published.map((entry) => entry.tarball).toSorted();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(
        `Expected exactly ${expected.join(", ")}; received ${actual.join(", ") || "no tarballs"}`,
      );
    }
  } else {
    await mkdir(tarballs);
    await run("pnpm", [
      "--silent",
      "--dir",
      "typescript/core",
      "pack",
      "--pack-destination",
      tarballs,
    ]);
    for (const entry of await workspacePackages()) {
      await run("pnpm", [
        "--silent",
        "--dir",
        entry.location,
        "pack",
        "--pack-destination",
        tarballs,
      ]);
    }
  }

  const tarballFor = (name: string): string => {
    const entry = published.find((candidate) => candidate.name === name);
    if (!entry) throw new Error(`${name} is not a published package`);
    return path.join(tarballs, entry.tarball);
  };
  const repositoryLicense = await readFile(path.join(repository, "LICENSE"));
  const repositoryNotice = await readFile(path.join(repository, "NOTICE"));
  for (const entry of published) {
    const releaseExtracted = path.join(scratch, `release-${entry.directory}`);
    await mkdir(releaseExtracted);
    await run("tar", ["-xzf", tarballFor(entry.name), "-C", releaseExtracted]);
    const packageRoot = path.join(releaseExtracted, "package");
    const readme = await readFile(path.join(packageRoot, "README.md"), "utf8");
    if (hasAnyStabilityNotice(readme)) {
      throw new Error(`${entry.name} README carries the stability notice that ADR 0127 removes`);
    }
    if (hasRetiredLabel(readme)) {
      throw new Error(`${entry.name} README still names the retired public beta label`);
    }
    if (!hasReadmeCutoverNotice(readme)) {
      throw new Error(
        `${entry.name} README states the additive promise without the migration 0025 exception and its offline steps`,
      );
    }
    const packageLicense = await readFile(path.join(packageRoot, "LICENSE"));
    if (!packageLicense.equals(repositoryLicense)) {
      throw new Error(`${entry.name} LICENSE does not match the repository LICENSE`);
    }
    const packageNotice = await readFile(path.join(packageRoot, "NOTICE"));
    if (!packageNotice.equals(repositoryNotice)) {
      throw new Error(`${entry.name} NOTICE does not match the repository NOTICE`);
    }
  }
  const coreTarball = tarballFor("@stablemates/workhorse");
  const dashboardTarball = tarballFor("@stablemates/workhorse-dashboard");
  const dashboardServerTarball = tarballFor("@stablemates/workhorse-dashboard-server");

  const auditConsumer = path.join(scratch, "audit-consumer");
  await mkdir(auditConsumer);
  await writeFile(
    path.join(auditConsumer, "package.json"),
    JSON.stringify({
      name: "workhorse-packed-audit-consumer",
      private: true,
      packageManager,
      dependencies: Object.fromEntries(
        published.map((entry) => [entry.name, `file:${tarballFor(entry.name)}`]),
      ),
      pnpm: {
        autoInstallPeers: false,
        overrides: Object.fromEntries(
          published.map((entry) => [entry.name, `file:${tarballFor(entry.name)}`]),
        ),
      },
    }),
  );
  await run("pnpm", ["install", "--ignore-scripts", "--frozen-lockfile=false"], auditConsumer);
  // Not a bare `pnpm audit`: that exits non-zero both when the tree carries an advisory and when
  // the advisory service never answered, and the two demand opposite responses. `auditPackedTree`
  // reads the report instead, and names either the advisory or the service.
  await auditPackedTree(auditConsumer);

  const dashboardContainer = await readFile(path.join(repository, "Dockerfile.dashboard"), "utf8");
  for (const artifact of [
    "workhorse-core.tgz",
    "workhorse-dashboard.tgz",
    "workhorse-dashboard-contract.tgz",
    "workhorse-dashboard-server.tgz",
  ]) {
    if (!dashboardContainer.includes(`/artifacts/${artifact}`)) {
      throw new Error(`Dashboard container does not install packed artifact ${artifact}`);
    }
  }
  const extracted = path.join(scratch, "core");
  await mkdir(extracted);
  await run("tar", ["-xzf", coreTarball, "-C", extracted]);

  const corePackage = JSON.parse(
    await readFile(path.join(extracted, "package", "package.json"), "utf8"),
  ) as Record<string, unknown>;
  const coreManifest = JSON.stringify(corePackage);
  const coreRuntimeDependencies = JSON.stringify({
    dependencies: corePackage.dependencies,
    optionalDependencies: corePackage.optionalDependencies,
    peerDependencies: corePackage.peerDependencies,
  });
  if (coreRuntimeDependencies.includes('"@opentelemetry/')) {
    throw new Error("The packed core package must not declare an OpenTelemetry dependency");
  }
  if (
    JSON.stringify(corePackage.bin) !== JSON.stringify({ workhorse: "./dist/src/cli/workhorse.js" })
  ) {
    throw new Error("The packed core package must expose only the workhorse binary");
  }
  if (
    coreManifest.includes('"drizzle-orm"') ||
    coreManifest.includes('"@prisma/client"') ||
    coreManifest.includes('"typeorm"') ||
    coreManifest.includes('"kysely"') ||
    coreManifest.includes('"knex"') ||
    coreManifest.includes('"objection"') ||
    coreManifest.includes('"hono"') ||
    coreManifest.includes('"@hono/node-server"')
  ) {
    throw new Error("The packed core package manifest must not reference an ORM or Hono");
  }
  for (const file of await filesBelow(path.join(extracted, "package", "dist"))) {
    if (!file.endsWith(".js")) continue;
    const source = await readFile(file, "utf8");
    if (
      file.includes(`${path.sep}dist${path.sep}src${path.sep}`) &&
      /from\s+["']@opentelemetry\//.test(source)
    ) {
      throw new Error(`The packed core package contains an OpenTelemetry import in ${file}`);
    }
    if (
      /^\s*(?:import|export)\s.+\sfrom\s+["'](?:drizzle-orm(?:\/|["'])|@prisma\/client(?:\/|["'])|typeorm(?:\/|["'])|kysely(?:\/|["'])|hono(?:\/|["']))/m.test(
        source,
      )
    ) {
      throw new Error(`The packed core package contains an ecosystem import in ${file}`);
    }
  }

  const coreOnlyConsumer = path.join(scratch, "core-only-consumer");
  await mkdir(coreOnlyConsumer);
  await writeFile(
    path.join(coreOnlyConsumer, "package.json"),
    JSON.stringify({
      name: "workhorse-core-only-consumer",
      private: true,
      type: "module",
      packageManager,
      devDependencies: typeCheckDependencies,
      dependencies: {
        "@stablemates/workhorse": `file:${coreTarball}`,
        "@stablemates/workhorse-dashboard-contract": `file:${tarballFor("@stablemates/workhorse-dashboard-contract")}`,
      },
      pnpm: {
        autoInstallPeers: false,
        overrides: {
          "@types/node": typeCheckDependencies["@types/node"],
          "@stablemates/workhorse-dashboard-contract": `file:${tarballFor("@stablemates/workhorse-dashboard-contract")}`,
        },
      },
    }),
  );
  await writeFile(
    path.join(coreOnlyConsumer, "smoke.mjs"),
    'import { Queue } from "@stablemates/workhorse";\nif (typeof Queue !== "function") throw new Error("core import failed");\n',
  );
  await run("pnpm", ["install", "--ignore-scripts", "--frozen-lockfile=false"], coreOnlyConsumer);
  await run("node", ["smoke.mjs"], coreOnlyConsumer);
  await writeFile(
    path.join(coreOnlyConsumer, "type-smoke.ts"),
    'import { Pool, Queue } from "@stablemates/workhorse";\nnew Queue(new Pool());\n',
  );
  await writeFile(
    path.join(coreOnlyConsumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { ...compilerOptions, types: ["node"], skipLibCheck: false },
    }),
  );
  await run("pnpm", ["exec", "tsc", "-p", "tsconfig.json"], coreOnlyConsumer);
  try {
    await readdir(path.join(coreOnlyConsumer, "node_modules", "@opentelemetry"));
    throw new Error("The core-only consumer installed OpenTelemetry");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // Every TypeScript surface tells a reader to install the schema with
  // `npm exec --no -- workhorse schema install`, on the strength of one property: the binary
  // resolves from the project's own node_modules, so its version matches the application by
  // construction. Declaring the binary in the manifest is a different thing from having it. The
  // package manager builds the shim at install time and skips it when the target file is missing,
  // so run the resolution the documented command performs and read back the version it prints.
  const packedVersion = corePackage.version;
  if (typeof packedVersion !== "string") {
    throw new TypeError("The packed core package declares no version");
  }
  const resolvedVersion = (
    await run("npm", ["exec", "--no", "--", "workhorse", "--version"], coreOnlyConsumer)
  ).trim();
  if (resolvedVersion !== packedVersion) {
    throw new Error(
      `The documented command printed ${resolvedVersion}; the packed core package is ${packedVersion}`,
    );
  }

  // `--no` is what keeps that resolution honest. Outside a project that depends on Workhorse there
  // is no such binary, and npm must refuse rather than install and run whatever the public registry
  // happens to publish under the name `workhorse`.
  const outsideConsumer = path.join(scratch, "outside-consumer");
  await mkdir(outsideConsumer);
  let unguarded: string | undefined;
  try {
    unguarded = await run("npm", ["exec", "--no", "--", "workhorse", "--version"], outsideConsumer);
  } catch (error) {
    // A numeric code is a non-zero exit, which is the refusal. A string code is npm itself failing
    // to start, which is not.
    if (typeof (error as NodeJS.ErrnoException).code !== "number") throw error;
  }
  if (unguarded !== undefined) {
    throw new Error(
      `"npm exec --no" ran a workhorse binary outside a consumer project and printed ${unguarded.trim()}`,
    );
  }
  // The pinned form a Python or Go pipeline runs,
  // `npx --package @stablemates/workhorse@<version> workhorse schema install`, is not covered here.
  // npx resolves the whole dependency tree from the registry and offers no override for a nested
  // edge, so it cannot be pointed at the tarballs under test. Verify that form against the registry
  // after publishing.

  const dashboardExtracted = path.join(scratch, "dashboard");
  await mkdir(dashboardExtracted);
  await run("tar", ["-xzf", dashboardTarball, "-C", dashboardExtracted]);
  for (const required of [
    "dist/index.js",
    "dist/index.d.ts",
    "dist/wire.js",
    "dist/wire.d.ts",
    "dist/presentation.js",
    "dist/presentation.d.ts",
    "dist/server.js",
    "dist/standalone.js",
    "dist/styles.css",
    "dist/assets/workhorse-mark.svg",
    "dist/assets/workhorse-comet-on-light.svg",
    "dist/assets/workhorse-comet-on-dark.svg",
    "dist/assets/workhorse-comet.png",
    "dist/assets/workhorse-northern-lights-on-light.svg",
    "dist/assets/workhorse-northern-lights-on-dark.svg",
    "dist/assets/workhorse-northern-lights.png",
    "dist/assets/workhorse-wordmark.svg",
    "development/browser/index.html",
    "development/src/browser.tsx",
  ]) {
    await readFile(path.join(dashboardExtracted, "package", required));
  }

  const dashboardServerExtracted = path.join(scratch, "dashboard-server");
  await mkdir(dashboardServerExtracted);
  await run("tar", ["-xzf", dashboardServerTarball, "-C", dashboardServerExtracted]);
  for (const required of [
    "dist/index.js",
    "dist/index.d.ts",
    "dist/wire.js",
    "dist/wire.d.ts",
    "dist/rpc-client.js",
    "dist/rpc-client.d.ts",
    "dist/server/index.js",
    "dist/server/index.d.ts",
    "dist/server/standalone.js",
    "dist/server/standalone.d.ts",
    "dist/app/index.html",
    "dist/app/THIRD_PARTY_NOTICES.txt",
    "dist/app/login.html",
  ]) {
    await readFile(path.join(dashboardServerExtracted, "package", required));
  }
  const [builtDashboardNotice, packedDashboardNotice] = await Promise.all([
    readFile(path.join(repository, "dashboard", "app", "dist", "app", "THIRD_PARTY_NOTICES.txt")),
    readFile(
      path.join(dashboardServerExtracted, "package", "dist", "app", "THIRD_PARTY_NOTICES.txt"),
    ),
  ]);
  if (!packedDashboardNotice.equals(builtDashboardNotice)) {
    throw new Error("Packed dashboard server contains stale third-party notices");
  }

  if (!configuredTarballs) {
    const pythonVersion = /^version = "([^"]+)"$/m.exec(
      await readFile(path.join(repository, "python", "pyproject.toml"), "utf8"),
    )?.[1];
    if (!pythonVersion) throw new Error("Python package declares no version");
    const pythonDistributions = (await readdir(path.join(repository, "python", "dist")))
      .filter((name) => name.startsWith(`stablemates_workhorse-${pythonVersion}`))
      .filter((name) => name.endsWith(".whl") || name.endsWith(".tar.gz"));
    if (pythonDistributions.length !== 2) {
      throw new Error("Python build must produce one wheel and one source distribution");
    }
    await run("uv", [
      "run",
      "--project",
      "python",
      "python/tests/support/check_dashboard_distribution.py",
      ...pythonDistributions.map((name) => path.join(repository, "python", "dist", name)),
    ]);
  }

  const consumer = path.join(scratch, "consumer");
  await mkdir(consumer);
  await writeFile(
    path.join(consumer, "package.json"),
    JSON.stringify(
      {
        name: "workhorse-packed-consumer",
        private: true,
        type: "module",
        packageManager,
        dependencies: {
          ...Object.fromEntries(
            published.map((entry) => [entry.name, `file:${path.join(tarballs, entry.tarball)}`]),
          ),
          "drizzle-orm": shared["drizzle-orm"],
          "@prisma/client": "6.19.3",
          prisma: "6.19.3",
          typeorm: "0.3.31",
          kysely: "0.29.5",
          knex: "3.3.0",
          objection: "3.9.2",
          pg: await declaredRange("typescript/knex/package.json", "pg"),
          stripe: shared.stripe,
          ...typeCheckDependencies,
          "@types/pg": shared["@types/pg"],
          react: shared.react,
          "react-dom": shared["react-dom"],
          "@types/react": shared["@types/react"],
          "@types/react-dom": shared["@types/react-dom"],
          "@opentelemetry/api": "1.9.1",
          "@opentelemetry/api-logs": "0.221.0",
          "@opentelemetry/sdk-metrics": "2.10.0",
          vite: "7.1.7",
        },
        pnpm: {
          // Published packages can depend on another package from the same unreleased lockstep set.
          // Force those nested edges through the tarballs under test instead of the public registry.
          overrides: Object.fromEntries(
            published.map((entry) => [entry.name, `file:${path.join(tarballs, entry.tarball)}`]),
          ),
        },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(consumer, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: { ...compilerOptions, skipLibCheck: true },
        // TypeScript examples run under Node type stripping, so only this compile checks their types.
        include: [
          "type-smoke.ts",
          ...typescriptExamples
            .map((example) => path.basename(example.file))
            .filter((file) => file.endsWith(".ts")),
        ],
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(consumer, "type-smoke.ts"),
    `import { createDrizzleAdapter } from "@stablemates/workhorse-drizzle";
import { createPrismaAdapter } from "@stablemates/workhorse-prisma";
import { createTypeOrmAdapter } from "@stablemates/workhorse-typeorm";
import { createKyselyAdapter } from "@stablemates/workhorse-kysely";
import { createKnexAdapter, knexQueryable } from "@stablemates/workhorse-knex";
import type { Knex } from "knex";
import { defineWorkerProcess, Pool } from "@stablemates/workhorse";
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";
import type { DashboardClient, DashboardProps } from "@stablemates/workhorse-dashboard";
import { createDashboardHost, dashboardNodeMiddleware } from "@stablemates/workhorse-dashboard/server";
import type { DashboardNodeMiddleware } from "@stablemates/workhorse-dashboard/server";
import { startDashboardServer as startStandaloneDashboard } from "@stablemates/workhorse-dashboard/standalone";
import type { DashboardCommandOptions, DashboardStandaloneModule } from "@stablemates/workhorse-dashboard-contract";
import type { DashboardTaskCounts } from "@stablemates/workhorse-dashboard/wire";
import { describeRetryPolicy } from "@stablemates/workhorse-dashboard/presentation";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PrismaClient, Prisma } from "@prisma/client";
import type { DataSource, EntityManager } from "typeorm";
import type { Kysely, Transaction } from "kysely";

const pool = new Pool();
const unregisterOpenTelemetry = registerOpenTelemetry();
void describeRetryPolicy(null);
const db = drizzle({ client: pool });
const adapter = createDrizzleAdapter(db);
declare const prisma: PrismaClient;
declare const prismaTransaction: Prisma.TransactionClient;
const prismaAdapter = createPrismaAdapter(prisma);
declare const dataSource: DataSource;
declare const entityManager: EntityManager;
const typeOrmAdapter = createTypeOrmAdapter(dataSource);
declare const kysely: Kysely<Record<string, never>>;
declare const kyselyTransaction: Transaction<Record<string, never>>;
const kyselyAdapter = createKyselyAdapter(kysely);
declare const knexDatabase: Knex;
declare const knexTransaction: Knex.Transaction;
const knexAdapter = createKnexAdapter(knexDatabase);
void knexAdapter.forTransaction(knexTransaction);
void knexAdapter.adminForTransaction(knexTransaction);
void knexQueryable(knexTransaction);
const workerProcess = defineWorkerProcess({
  adapter: () => adapter,
  workers: [{ configure: (worker) => void worker.handle("typed", async () => ({ ok: true })) }],
  probes: { port: 9090 },
});
const dashboardHost = createDashboardHost({ database: pool, authorize: () => true });
const nodeMiddleware: DashboardNodeMiddleware = dashboardNodeMiddleware(dashboardHost);
const standaloneStart: DashboardStandaloneModule<Pool>["startDashboardServer"] = startStandaloneDashboard;
const standaloneOptions: DashboardCommandOptions = {
  port: 3000,
  hostname: "127.0.0.1",
  allowMutations: false,
  actor: "packed-test",
  authentication: {
    username: "operator",
    passwordHash: "scrypt-v1$c2FsdC1sb25nLWVub3VnaA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  },
};
void nodeMiddleware;
void standaloneStart;
void standaloneOptions;
void db.transaction(async (tx) => adapter.forTransaction(tx).enqueue("typed", { ok: true }));
void prismaAdapter.forTransaction(prismaTransaction).enqueue("typed", { ok: true });
void typeOrmAdapter.forTransaction(entityManager).enqueue("typed", { ok: true });
void kyselyAdapter.forTransaction(kyselyTransaction).enqueue("typed", { ok: true });
declare const dashboardClient: DashboardClient;
const dashboardProps: DashboardProps = { client: dashboardClient };
const dashboardCountsPromise: Promise<DashboardTaskCounts> = dashboardClient.taskCounts();
void dashboardProps;
void dashboardCountsPromise;
void workerProcess;
unregisterOpenTelemetry();
`,
  );
  const prismaDirectory = path.join(consumer, "prisma");
  await mkdir(prismaDirectory);
  await writeFile(
    path.join(prismaDirectory, "schema.prisma"),
    `generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
`,
  );
  await writeFile(
    path.join(consumer, "integration.mjs"),
    await readFile(
      path.join(repository, "typescript", "core", "test", "fixtures", "packed-consumer.mjs"),
      "utf8",
    ),
  );
  await writeFile(
    path.join(consumer, "knex-integration.mjs"),
    await readFile(
      path.join(repository, "typescript/core/test/fixtures/packed-knex-consumer.mjs"),
      "utf8",
    ),
  );
  for (const example of typescriptExamples) {
    await writeFile(
      path.join(consumer, path.basename(example.file)),
      await readFile(path.join(repository, example.file), "utf8"),
    );
    if (example.scenario === "slack-approvals") {
      await writeFile(
        path.join(consumer, "slack-approvals.sql"),
        await readFile(path.join(repository, "typescript/examples/slack-approvals.sql"), "utf8"),
      );
    }
  }
  await writeFile(
    path.join(consumer, "otel-smoke.mjs"),
    `import assert from "node:assert/strict";
import { metrics } from "@opentelemetry/api";
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { installSchema, Pool, Queue } from "@stablemates/workhorse";
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";

// Queue checks the schema version before its first statement, so the smoke needs a real schema.
const pool = new Pool({ connectionString: process.env.DATABASE_URL_TEST, max: 1 });
await pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
await installSchema(pool);
const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const provider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60000 })] });
metrics.setGlobalMeterProvider(provider);
const unregister = registerOpenTelemetry();
const queue = new Queue(pool);
await queue.enqueue("packed.telemetry", null);
await provider.forceFlush();
const names = exporter.getMetrics().flatMap((resource) => resource.scopeMetrics).flatMap((scope) => scope.metrics).map((metric) => metric.descriptor.name);
assert.ok(names.includes("workhorse.tasks.enqueued"));
unregister();
await provider.shutdown();
metrics.disable();
await pool.end();
`,
  );
  // The host refuses a database that does not serve the protocol this build speaks, so the stand-in
  // database reports every served version rather than a literal that a protocol bump would strand.
  const servedProtocolRows = Array.from(
    { length: PROTOCOL_VERSION - MINIMUM_PROTOCOL_VERSION + 1 },
    (_unused, offset) => `  { kind: "protocol", version: ${MINIMUM_PROTOCOL_VERSION + offset} },`,
  ).join("\n");
  await writeFile(
    path.join(consumer, "dashboard-auth.mjs"),
    `import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { createDashboardClient } from "@stablemates/workhorse-dashboard/client";
import { createDashboardHost } from "@stablemates/workhorse-dashboard/server";

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const { Dashboard } = await import("@stablemates/workhorse-dashboard");
assert.equal(typeof Dashboard, "function");
const salt = Buffer.from("packed-dashboard-auth-salt");
const passwordHash = \`scrypt-v1$\${salt.toString("base64url")}$\${scryptSync("correct horse", salt, 32).toString("base64url")}\`;
const database = { query: async () => ({ rows: [\n${servedProtocolRows}\n  { kind: "schema", version: ${WORKHORSE_SCHEMA_VERSION} },\n] }) };
const audits = [];
const host = createDashboardHost({
  database,
  path: "/",
  singleAdmin: { username: "operator", passwordHash, sessionTtlSeconds: 60 },
  operator: { mode: "writable" },
  queueController: {
    setQueuePaused: async (_queue, paused, audit) => {
      audits.push(audit);
      return { paused };
    },
  },
});

const protectedResponse = await host.handle(new Request("https://dashboard.test/tasks"));
assert.equal(protectedResponse.status, 302);
assert.equal(protectedResponse.headers.get("location"), "/login");
const protectedAsset = await host.handle(new Request("https://dashboard.test/assets/index.js"));
assert.equal(protectedAsset.status, 401);
const protectedRpc = await host.handle(new Request("https://dashboard.test/rpc/dashboard/meta"));
assert.equal(protectedRpc.status, 401);

globalThis.window = { location: { origin: "https://dashboard.test" } };
const realFetch = globalThis.fetch;
const mutationInput = {
  queue: "payments",
  paused: true,
  audit: { actor: "forged-browser-actor", reason: "deploy", requestId: "request-1" },
};
const mutationClient = (headers) => {
  globalThis.fetch = async (request) => {
    const forwarded = new Request(request, { headers: new Headers(request.headers) });
    for (const [name, value] of Object.entries(headers)) forwarded.headers.set(name, value);
    return await host.handle(forwarded);
  };
  return createDashboardClient("/rpc");
};
await assert.rejects(
  () => mutationClient({ origin: "https://dashboard.test" }).setQueuePaused(mutationInput),
  /Unauthorized/,
);

const realNow = Date.now;
Date.now = () => 1_000_000;
const login = await host.handle(new Request("https://dashboard.test/login", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://dashboard.test" },
  body: new URLSearchParams({ username: "operator", password: "correct horse" }),
}));
assert.equal(login.status, 303);
const setCookie = login.headers.get("set-cookie");
assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict$/);
const cookie = setCookie.split(";", 1)[0];
const authenticated = await host.handle(new Request("https://dashboard.test/", {
  headers: { cookie },
}));
assert.equal(authenticated.status, 302);
assert.equal(authenticated.headers.get("location"), "/tasks");

await assert.rejects(() => mutationClient({ cookie }).setQueuePaused(mutationInput), /Forbidden/);
await assert.rejects(
  () => mutationClient({ cookie, origin: "https://attacker.test" }).setQueuePaused(mutationInput),
  /Forbidden/,
);
assert.equal(audits.length, 0);
const client = mutationClient({ cookie, origin: "https://dashboard.test" });
assert.deepEqual(await client.setQueuePaused(mutationInput), { paused: true });
assert.equal(audits[0].actor, "operator");
globalThis.fetch = realFetch;

Date.now = () => 1_060_001;
const expired = await host.handle(new Request("https://dashboard.test/tasks", { headers: { cookie } }));
assert.equal(expired.status, 302);

Date.now = realNow;
const secondLogin = await host.handle(new Request("https://dashboard.test/login", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://dashboard.test" },
  body: new URLSearchParams({ username: "operator", password: "correct horse" }),
}));
const secondCookie = secondLogin.headers.get("set-cookie").split(";", 1)[0];
const logoutWithoutOrigin = await host.handle(new Request("https://dashboard.test/logout", {
  method: "POST",
  headers: { cookie: secondCookie },
}));
assert.equal(logoutWithoutOrigin.status, 403);
const stillLoggedIn = await host.handle(new Request("https://dashboard.test/", {
  headers: { cookie: secondCookie },
}));
assert.equal(stillLoggedIn.headers.get("location"), "/tasks");
const logout = await host.handle(new Request("https://dashboard.test/logout", {
  method: "POST",
  headers: { cookie: secondCookie, origin: "https://dashboard.test" },
}));
assert.equal(logout.status, 303);
const loggedOut = await host.handle(new Request("https://dashboard.test/tasks", {
  headers: { cookie: secondCookie },
}));
assert.equal(loggedOut.status, 302);
`,
  );
  await writeFile(
    path.join(consumer, "dashboard-development.mjs"),
    `import assert from "node:assert/strict";
import { createDashboardDevServer } from "@stablemates/workhorse-dashboard/dev";

const development = await createDashboardDevServer();
try {
  const template = await development.readTemplate();
  assert.match(template, /<div id="root"><\\/div>/);
  const transformed = await development.transformHtml("/tasks", template);
  assert.match(transformed, /\\/@vite\\/client/);
  assert.match(transformed, /\\/src\\/browser.tsx/);
} finally {
  await development.close();
}
`,
  );
  await writeFile(
    path.join(consumer, "dashboard-standalone.mjs"),
    `import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { scryptSync } from "node:crypto";
import { createServer } from "node:net";

const portServer = createServer();
await new Promise((resolve, reject) => {
  portServer.once("error", reject);
  portServer.listen(0, "127.0.0.1", resolve);
});
const address = portServer.address();
const port = typeof address === "object" && address ? address.port : 0;
await new Promise((resolve) => portServer.close(resolve));

const salt = Buffer.from("packed-standalone-auth-salt");
const passwordHash = \`scrypt-v1$\${salt.toString("base64url")}$\${scryptSync("correct horse", salt, 32).toString("base64url")}\`;
const child = spawn(process.execPath, [
  "node_modules/@stablemates/workhorse/dist/src/cli/workhorse.js",
  "dashboard",
  "--database-url",
  "postgres://unused:unused@127.0.0.1:1/unused",
  "--host",
  "0.0.0.0",
  "--port",
  String(port),
], {
  env: {
    ...process.env,
    WORKHORSE_DASHBOARD_USERNAME: "operator",
    WORKHORSE_DASHBOARD_PASSWORD_HASH: passwordHash,
    WORKHORSE_DASHBOARD_PUBLIC_ORIGIN: "https://dashboard.example",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let output = "";
try {
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Packed dashboard did not start: " + output)), 5_000);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (!output.includes("Workhorse dashboard on")) return;
      clearTimeout(timeout);
      resolve();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error("Packed dashboard exited with " + code + ": " + output));
    });
  });
  const protectedResponse = await fetch("http://127.0.0.1:" + port + "/tasks", { redirect: "manual" });
  assert.equal(protectedResponse.status, 302);
  assert.equal(protectedResponse.headers.get("location"), "/login");
  const loginResponse = await fetch("http://127.0.0.1:" + port + "/login");
  assert.equal(loginResponse.status, 200);
  assert.match(await loginResponse.text(), /Sign in/);
} finally {
  child.kill("SIGKILL");
}
`,
  );

  await run("pnpm", ["install", "--ignore-scripts", "--frozen-lockfile=false"], consumer);
  await run("pnpm", ["exec", "prisma", "generate", "--schema", "prisma/schema.prisma"], consumer);
  await run("pnpm", ["exec", "tsc", "-p", "tsconfig.json"], consumer);
  const cliHelp = await run(
    "node",
    ["node_modules/@stablemates/workhorse/dist/src/cli/workhorse.js", "--help"],
    consumer,
  );
  const expectedCliCommands = ["init", "schema", "worker", "dashboard", "admin", "tui", "health"];
  const missingCliCommands = expectedCliCommands.filter(
    (command) => !new RegExp(`^  ${command}\\s`, "m").test(cliHelp),
  );
  if (missingCliCommands.length > 0) {
    throw new Error(`The packed Workhorse CLI omitted commands: ${missingCliCommands.join(", ")}`);
  }
  await run("node", ["integration.mjs"], consumer, {
    DATABASE_URL_TEST: packedDatabaseUrl,
  });
  await run("node", ["knex-integration.mjs"], consumer, {
    DATABASE_URL_TEST: packedDatabaseUrl,
  });
  await run("node", ["otel-smoke.mjs"], consumer, {
    DATABASE_URL_TEST: packedDatabaseUrl,
  });
  await run("node", ["dashboard-development.mjs"], consumer);
  for (const example of typescriptExamples) {
    // Examples are independent published-consumer entry points. Reset between them so a ready task
    // left by one example cannot be claimed by the next example's default-queue worker.
    await run("pnpm", ["db:reset:test-packed"]);
    const verify = [
      "dedicated-worker",
      "demo-worker",
      "stripe-invoice-paid",
      "slack-approvals",
      "github-triage",
    ].includes(example.scenario)
      ? ["--verify"]
      : [];
    const output = await run("node", [path.basename(example.file), ...verify], consumer, {
      DATABASE_URL: packedDatabaseUrl,
    });
    if (example.scenario === "slack-approvals") {
      const approval = exampleResult(output) as { result?: { decision?: string } };
      if (approval.result?.decision !== "approve") {
        throw new Error("The packed Slack recipe did not retain its verified approval");
      }
    }
    if (example.scenario === "agentic-flow") {
      const agenticFlow = exampleResult(output) as {
        result?: { status?: string };
        progress?: { stage?: string };
      };
      if (
        agenticFlow.result?.status !== "completed" ||
        agenticFlow.progress?.stage !== "finalizing"
      ) {
        throw new Error("The packed agentic flow did not complete its durable lifecycle");
      }
    }
  }
  await run("node", ["dashboard-auth.mjs"], consumer);
  await run("node", ["dashboard-standalone.mjs"], consumer);

  if (!configuredTarballs) {
    const image = `workhorse-dashboard-packed-test:${process.pid}`;
    const containerName = `workhorse-dashboard-packed-${process.pid}`;
    let containerId: string | undefined;
    try {
      await run("docker", ["build", "-f", "Dockerfile.dashboard", "-t", image, "."]);
      const port = await availablePort();
      containerId = (
        await run("docker", [
          "run",
          "--rm",
          "-d",
          "--name",
          containerName,
          "-p",
          `127.0.0.1:${port}:3000`,
          "-e",
          "DATABASE_URL=postgres://unused:unused@127.0.0.1:1/unused",
          "-e",
          "WORKHORSE_DASHBOARD_USERNAME=operator",
          "-e",
          "WORKHORSE_DASHBOARD_PASSWORD_HASH=scrypt-v1$d29ya2hvcnNlLWF1dGgtc2FsdA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          "-e",
          "WORKHORSE_DASHBOARD_PUBLIC_ORIGIN=https://dashboard.example",
          image,
        ])
      ).trim();
      const loginResponse = await waitForContainer(port, containerId);
      if (!(await loginResponse.text()).includes("Sign in")) {
        throw new Error("Packed dashboard container did not serve the login page");
      }
      const protectedResponse = await fetch(`http://127.0.0.1:${port}/tasks`, {
        redirect: "manual",
      });
      if (
        protectedResponse.status !== 302 ||
        protectedResponse.headers.get("location") !== "/login"
      ) {
        throw new Error("Packed dashboard container did not protect the application route");
      }
      if ((await run("docker", ["exec", containerId, "id", "-u"])).trim() === "0") {
        throw new Error("Packed dashboard container must not run as root");
      }
    } finally {
      if (containerId) await exec("docker", ["stop", containerId]).catch(() => undefined);
      await exec("docker", ["image", "rm", image]).catch(() => undefined);
    }
  }
  process.stdout.write("Packed core, ORM providers, and dashboard consumer tests passed.\n");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
