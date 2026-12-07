// Runs each scenario of `protocol/v1/schema-runner.json` through two runners (ADR 0128):
//
// - `typescript`: `installSchema`, `migrateSchema`, and `applySchemaMigrationPlan`, which render
//   each step from its migration file, as the CLI does. Its report is the line that
//   `workhorse schema install|migrate` writes.
// - `plan`: `support/schema-plan-runner.ts`, which reads only `sql/schema-plan.json`, as the
//   runners of the Python, Go, and Rust SDKs do.
//
// Before each scenario, the harness sends the statements of `scenarioReset`.
//
// The `typescript` runner reads no plan, so a fixture plan cannot change its format. A scenario
// whose runs name a fixture plan with `formatVersion` runs only through the `plan` runner.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Client, Pool, type QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  readReleasedSteps,
  SCHEMA_RUNNER_FIXTURE_PLAN_FIELDS,
  schemaRunnerFixturePlans,
  type SchemaPlan,
  type SchemaRunnerAction,
  type SchemaRunnerFixture,
  type SchemaRunnerFixturePlan,
  type SchemaRunnerRun,
} from "../../../scripts/schema-plan.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import {
  installSchema,
  migrateSchema,
  migrateSchemaWithReport,
  readSchemaVersion,
  runSchemaMigration,
  WORKHORSE_SCHEMA_VERSION,
} from "../src/schema.js";
import {
  describeSchemaMigrateReport,
  formatSchemaMessage,
  SCHEMA_MESSAGES,
} from "../src/schema-messages.js";
import type { SchemaMigrationPlan } from "../src/schema-migrations.js";
import { MINIMUM_POSTGRES_MAJOR } from "../src/support.js";
import type { Queryable } from "../src/types.js";
import { createDatabaseTestHarness } from "./support/db.js";
import {
  applyPlanStep,
  installFromPlan,
  migrateFromPlan,
  PLAN_FORMAT_UNSUPPORTED,
} from "./support/schema-plan-runner.js";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const readJson = async <T>(relative: string): Promise<T> =>
  JSON.parse(await readFile(path.join(repository, relative), "utf8")) as T;

const fixture = await readJson<SchemaRunnerFixture>("protocol/v1/schema-runner.json");
const plan = await readJson<SchemaPlan>(fixture.plan);
const protocolManifest = await readJson<Parameters<typeof schemaRunnerFixturePlans>[0]>(
  "protocol/v1/manifest.json",
);
const sourcePlans = schemaRunnerFixturePlans(protocolManifest, await readReleasedSteps(repository));

type Runner = "typescript" | "plan";

/** Whether a run of the scenario names a fixture plan that holds `formatVersion`. */
function changesTheFormat(scenario: SchemaRunnerFixture["scenarios"][number]): boolean {
  return scenario.actions
    .flatMap((action): readonly SchemaRunnerAction[] =>
      "concurrently" in action ? action.concurrently : [action],
    )
    .some(
      (action) =>
        "run" in action &&
        action.plan !== undefined &&
        fixture.plans[action.plan]?.formatVersion !== undefined,
    );
}

/** The fixture plan that a run names, if it names one. */
function fixturePlanOf(run: SchemaRunnerRun): SchemaRunnerFixturePlan | undefined {
  if (run.plan === undefined) return undefined;
  const fixturePlan = fixture.plans[run.plan];
  if (fixturePlan === undefined) throw new Error(`the fixture has no plan ${run.plan}`);
  return fixturePlan;
}

/**
 * The database as `installSchema` and `migrateSchema` see it when a fixture plan replaces
 * `postgres`: the support query of the fixture plan goes in place of the support query of the
 * runtime. Each other query goes to the database unchanged.
 */
function withFixtureSupportQuery(
  database: Queryable,
  postgres: SchemaRunnerFixturePlan["postgres"],
): Queryable {
  if (postgres === undefined) return database;
  // The TypeScript runner has one floor, so a fixture plan can replace only the query.
  if (postgres.minimumMajor !== MINIMUM_POSTGRES_MAJOR) {
    throw new Error(`a fixture plan cannot change the floor ${MINIMUM_POSTGRES_MAJOR}`);
  }
  return {
    query: <R extends QueryResultRow>(text: string, values?: readonly unknown[]) =>
      database.query<R>(
        text === SQL_STATEMENTS["postgres_support"] ? postgres.supportQuery.sql : text,
        values,
      ),
  };
}

/** One call of the runner under test, on its own connection, as one CLI process makes it. */
async function runOnce(runner: Runner, databaseUrl: string, run: SchemaRunnerRun): Promise<string> {
  const fixturePlan = fixturePlanOf(run);
  if (runner === "plan") {
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      if (run.run === "install") return await installFromPlan(client, plan, fixturePlan);
      return await migrateFromPlan(client, plan, fixturePlan, { lockTimeoutMs: run.lockTimeoutMs });
    } finally {
      await client.end();
    }
  }

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const database = withFixtureSupportQuery(pool, fixturePlan?.postgres);
    if (run.run === "install") {
      await installSchema(database);
      return formatSchemaMessage(SCHEMA_MESSAGES.installed, {
        currentVersion: WORKHORSE_SCHEMA_VERSION,
      });
    }
    // The line that `workhorse schema migrate` writes.
    if (fixturePlan?.steps === undefined) {
      return await migrateSchemaWithReport(database, { lockTimeoutMs: run.lockTimeoutMs });
    }
    const source = sourcePlans[run.plan!];
    if (source === undefined) throw new Error(`the fixture has no source for plan ${run.plan}`);
    const sourcePlan: SchemaMigrationPlan = {
      baselineVersion: plan.baselineVersion,
      currentVersion: source.currentVersion,
      lastReleaseBelowBaseline: plan.lastReleaseBelowBaseline ?? undefined,
      steps: source.sources.map(({ step }) => step),
      readStep: (file) => {
        const body = source.sources.find(({ step }) => step.file === file)?.body;
        return body === undefined ? Promise.reject(new Error(file)) : Promise.resolve(body);
      },
      lockTimeoutMs: run.lockTimeoutMs,
    };
    const result = await runSchemaMigration(database, sourcePlan);
    return describeSchemaMigrateReport({
      beforeVersion: result.startVersion,
      finishedVersion: result.finishedVersion,
      currentVersion: source.currentVersion,
      contractStop: result.contractStop,
    });
  } finally {
    await pool.end();
  }
}

/** What one action observed, and what the fixture expects of it. */
interface Observation {
  readonly action: string;
  readonly actual: unknown;
  readonly expected: unknown;
}

/** Run once, and observe the report or the error. */
async function observeRun(
  runner: Runner,
  databaseUrl: string,
  run: SchemaRunnerRun,
): Promise<Observation> {
  const actual = await runOnce(runner, databaseUrl, run).then(
    (report) => ({ report }),
    (error: unknown) => {
      if (!(error instanceof Error)) throw error;
      if (run.driverError !== undefined) {
        const sqlstate = "code" in error ? error.code : undefined;
        return { driverError: { sqlstate, message: error.message } };
      }
      const cause = String((error.cause as Error | undefined)?.message);
      return {
        error: error.message,
        ...(run.causeContains === undefined
          ? {}
          : { cause: cause.includes(run.causeContains) ? run.causeContains : cause }),
      };
    },
  );
  const expected =
    run.driverError !== undefined
      ? { driverError: run.driverError }
      : run.error === undefined
        ? { report: run.report }
        : {
            error: run.error,
            ...(run.causeContains === undefined ? {} : { cause: run.causeContains }),
          };
  return { action: `${run.run} ${run.plan ?? ""}`.trim(), actual, expected };
}

/**
 * Wait until `waiters` sessions wait for an advisory lock. Stop early when a run already ended,
 * because that run cannot wait any more: the observations then show what it gave.
 */
async function waitForAdvisoryWaiters(
  pool: Pool,
  waiters: number,
  aRunEnded: () => boolean,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const { rows } = await pool.query<{ waiters: number }>(fixture.advisoryWaitersQuery);
    if ((rows[0]?.waiters ?? 0) >= waiters || aRunEnded()) return;
    if (Date.now() > deadline) throw new Error(`fewer than ${waiters} advisory lock waiters`);
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}

/** Do one action, and give what it observed. */
async function perform(
  runner: Runner,
  database: { readonly databaseUrl: string; readonly pool: Pool },
  sessions: Map<string, Client>,
  action: SchemaRunnerAction,
): Promise<Observation[]> {
  if ("run" in action) return [await observeRun(runner, database.databaseUrl, action)];
  if ("sql" in action) {
    const outcome = await database.pool.query(action.sql).then(
      ({ rows }) => ({ rows }),
      (error: unknown) => ({ error: String(error) }),
    );
    const actual =
      "error" in outcome
        ? {
            error:
              action.errorContains !== undefined && outcome.error.includes(action.errorContains)
                ? action.errorContains
                : outcome.error,
          }
        : { rows: action.rows === undefined ? undefined : outcome.rows };
    const expected =
      action.errorContains === undefined ? { rows: action.rows } : { error: action.errorContains };
    return [{ action: action.sql, actual, expected }];
  }
  if ("installRelease" in action) {
    await database.pool.query(await readFile(path.join(repository, action.installRelease), "utf8"));
    return [];
  }
  if ("expectVersion" in action) {
    const { rows } = await database.pool.query(plan.reads.schemaVersion.sql);
    return [
      { action: "expectVersion", actual: rows, expected: [{ version: action.expectVersion }] },
    ];
  }
  if ("applyStep" in action) {
    const client = new Client({ connectionString: database.databaseUrl });
    await client.connect();
    try {
      await applyPlanStep(client, plan, action.applyStep);
    } finally {
      await client.end();
    }
    return [];
  }
  if ("hold" in action) {
    const client = new Client({ connectionString: database.databaseUrl });
    await client.connect();
    sessions.set(action.hold, client);
    for (const statement of action.statements) await client.query(statement);
    return [];
  }
  if ("release" in action) {
    await release(sessions, action.release);
    return [];
  }
  let ended = 0;
  const runs = action.concurrently.map((run) =>
    observeRun(runner, database.databaseUrl, run).finally(() => {
      ended += 1;
    }),
  );
  // On each path, end the gate and wait for every run, so that no run changes the schema after
  // this scenario ends.
  try {
    await waitForAdvisoryWaiters(database.pool, action.releaseWhenWaiting.waiters, () => ended > 0);
  } finally {
    try {
      await release(sessions, action.releaseWhenWaiting.session);
    } finally {
      await Promise.allSettled(runs);
    }
  }
  return Promise.all(runs);
}

async function release(sessions: Map<string, Client>, name: string): Promise<void> {
  const client = sessions.get(name);
  if (client === undefined) throw new Error(`no session ${name}`);
  sessions.delete(name);
  await client.query("ROLLBACK").catch(() => undefined);
  await client.end();
}

describe.each<Runner>(["typescript", "plan"])("schema runner conformance: %s", (runner) => {
  const database = createDatabaseTestHarness(
    new URL(`?schema-runner-${runner}`, import.meta.url).href,
    { schemaProvisioning: "install" },
  );

  beforeAll(async () => {
    await database.setup();
  });

  afterAll(async () => {
    await database.teardown();
  });

  const scenarios = fixture.scenarios.filter(
    (scenario) => runner === "plan" || !changesTheFormat(scenario),
  );
  it.each(scenarios.map((scenario) => [scenario.id, scenario] as const))(
    "%s",
    async (_id, scenario) => {
      for (const statement of fixture.scenarioReset) await database.pool.query(statement);
      const sessions = new Map<string, Client>();
      const observations: Observation[] = [];
      try {
        for (const action of scenario.actions) {
          observations.push(...(await perform(runner, database, sessions, action)));
          // A later action reads the state that an earlier one left, so stop at the first miss.
          if (observations.some(({ actual, expected }) => !isDeepStrictEqual(actual, expected)))
            break;
        }
      } finally {
        for (const name of sessions.keys()) await release(sessions, name);
      }
      expect(observations.map(({ action, actual }) => ({ action, outcome: actual }))).toEqual(
        observations.map(({ action, expected }) => ({ action, outcome: expected })),
      );
    },
    180_000,
  );
});

describe("schema plan runner", () => {
  it("refuses a plan in an unknown format before it sends a query", async () => {
    const sent: string[] = [];
    const client = {
      query: (sql: string) => {
        sent.push(sql);
        return Promise.reject(new Error("the runner sent a query"));
      },
    } as unknown as Client;
    const future = { ...plan, formatVersion: 2 };
    const refusal = formatSchemaMessage(plan.messages.planFormatUnsupported, {
      formatVersion: 2,
      supportedFormatVersion: 1,
    });
    await expect(migrateFromPlan(client, future, future)).rejects.toThrow(refusal);
    await expect(installFromPlan(client, future)).rejects.toThrow(refusal);
    await expect(applyPlanStep(client, future, plan.currentVersion - 1)).rejects.toThrow(refusal);
    expect(sent).toEqual([]);
  });

  it("holds the same format refusal as the plan that it reads", () => {
    expect(PLAN_FORMAT_UNSUPPORTED).toBe(plan.messages.planFormatUnsupported);
  });
});

describe("schema runner fixture", () => {
  it("gives a plan of an unknown format to the reference runner only, on install and on migrate", () => {
    const formatScenarios = fixture.scenarios.filter(changesTheFormat);
    expect(formatScenarios.map((scenario) => scenario.id)).toEqual([
      "install-refuses-a-plan-in-an-unknown-format",
      "migrate-refuses-a-plan-in-an-unknown-format",
    ]);
  });

  it("installs each released clean installation from the baseline", async () => {
    const installed = fixture.scenarios
      .flatMap((scenario) => scenario.actions)
      .flatMap((action) => ("installRelease" in action ? [action.installRelease] : []));
    const released = (await readdir(path.join(repository, "sql", "releases")))
      .filter((file) => file.endsWith(".sql") && Number(file.slice(0, 4)) >= plan.baselineVersion)
      .map((file) => `sql/releases/${file}`);
    expect(released.length).toBeGreaterThan(0);
    expect(new Set(installed)).toEqual(new Set(released));
  });
});

describe("schema runner fixture plans", () => {
  it("hold only the fields that the procedure lets a fixture plan replace", () => {
    const allowed: readonly string[] = SCHEMA_RUNNER_FIXTURE_PLAN_FIELDS;
    for (const [id, fixturePlan] of Object.entries(fixture.plans)) {
      expect({
        [id]: Object.keys(fixturePlan).filter((field) => !allowed.includes(field)),
      }).toEqual({ [id]: [] });
    }
  });
});

describe("installSchema on a dedicated client", () => {
  const database = createDatabaseTestHarness(
    new URL("?schema-install-rollback", import.meta.url).href,
    { schemaProvisioning: "install" },
  );

  beforeAll(async () => {
    await database.setup();
  });

  afterAll(async () => {
    await database.teardown();
  });

  it("ends the transaction of a failed install script, so that the client is usable again", async () => {
    await database.pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    const client = new Client({ connectionString: database.databaseUrl });
    await client.connect();
    try {
      // The install script starts its transaction, and its first statement that writes fails.
      await client.query("SET default_transaction_read_only = on");
      const failure: unknown = await installSchema(client).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: "25006" });
      // Without the rollback, this query fails with 25P02.
      await expect(client.query("SELECT 1 AS one")).resolves.toMatchObject({ rows: [{ one: 1 }] });
      await client.query("SET default_transaction_read_only = off");
      await installSchema(client);
      await expect(readSchemaVersion(client)).resolves.toBe(WORKHORSE_SCHEMA_VERSION);
    } finally {
      await client.end();
    }
  });
});

describe("workhorse schema migrate report", () => {
  const database = createDatabaseTestHarness(
    new URL("?schema-migrate-report", import.meta.url).href,
    { schemaProvisioning: "install" },
  );

  beforeAll(async () => {
    await database.setup();
  });

  afterAll(async () => {
    await database.teardown();
  });

  it("says that the schema is already current when a peer migrator finishes before the run reads the version", async () => {
    await database.pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await database.pool.query(
      await readFile(path.join(repository, "sql", "releases", "0106.sql"), "utf8"),
    );
    const connection = new Pool({ connectionString: database.databaseUrl });
    let peer: Promise<unknown> | undefined;
    // When the migration starts its own checks, with the support query, a peer migrator takes the
    // schema from 106 to the current version. The run thus applies no step. A read of the version
    // before that point, as the CLI did before, sees 106 and reports a migration from 106.
    const withPeer: Queryable = {
      query: async <R extends QueryResultRow>(text: string, values?: readonly unknown[]) => {
        if (text === SQL_STATEMENTS["postgres_support"]) {
          peer ??= migrateSchema(database.pool);
          await peer;
        }
        return connection.query<R>(text, values as unknown[] | undefined);
      },
    };
    try {
      await expect(migrateSchemaWithReport(withPeer)).resolves.toBe(
        formatSchemaMessage(SCHEMA_MESSAGES.alreadyCurrent, {
          currentVersion: WORKHORSE_SCHEMA_VERSION,
        }),
      );
    } finally {
      await connection.end();
    }
    expect(peer).toBeDefined();
    await expect(readSchemaVersion(database.pool)).resolves.toBe(WORKHORSE_SCHEMA_VERSION);
  });
});
