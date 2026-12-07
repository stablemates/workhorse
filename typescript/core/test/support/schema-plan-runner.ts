/**
 * A schema runner that reads only `sql/schema-plan.json`, as the runners of the other SDKs do.
 *
 * It imports nothing from the TypeScript runner. Thus, when it passes every scenario of
 * `protocol/v1/schema-runner.json`, the plan alone holds what a runner needs. It is also the
 * reference that the Python, Go, and Rust runners follow, one action for each rule of ADR 0128.
 */
import type { Client } from "pg";
import type {
  SchemaPlan,
  SchemaPlanStep,
  SchemaRunnerFixturePlan,
} from "../../../../scripts/schema-plan.js";

/** The one plan format that this runner reads. */
const SUPPORTED_SCHEMA_PLAN_FORMAT = 1;

/**
 * The refusal of a plan in another format. The runner holds its own copy of this template,
 * because it cannot trust the messages of a format that it does not know. The copy must equal
 * `messages.planFormatUnsupported` of the plan that the runner embeds.
 */
export const PLAN_FORMAT_UNSUPPORTED =
  "Workhorse schema plan format {formatVersion} is not supported. This runner reads format {supportedFormatVersion}.";

/**
 * Put the values into a template: an integer in decimal digits, a string as it is, and a null
 * value as the word `null`.
 */
function fill(template: string, values: Readonly<Record<string, string | number | null>>): string {
  return template.replaceAll(/\{(\w+)\}/g, (placeholder, name: string) => {
    if (!Object.hasOwn(values, name)) throw new Error(`no value for ${placeholder}`);
    const value = values[name];
    return value === null ? "null" : String(value);
  });
}

function sqlstate(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

/** Refuse a plan whose format this runner does not know, before the runner sends a query. */
function assertKnownFormat(plan: SchemaPlan): void {
  if (plan.formatVersion !== SUPPORTED_SCHEMA_PLAN_FORMAT) {
    throw new Error(
      fill(PLAN_FORMAT_UNSUPPORTED, {
        formatVersion: JSON.stringify(plan.formatVersion ?? null),
        supportedFormatVersion: SUPPORTED_SCHEMA_PLAN_FORMAT,
      }),
    );
  }
}

/**
 * The plan of one run: the schema plan, with each field that the fixture plan holds in its place.
 * A fixture plan can hold only `formatVersion`, the chain, and `postgres`. The runner checks the
 * format of this plan, so a fixture plan can give a format that the runner does not read.
 */
function planOfRun(plan: SchemaPlan, fixturePlan: SchemaRunnerFixturePlan | undefined): SchemaPlan {
  if (fixturePlan === undefined) return plan;
  return {
    ...plan,
    formatVersion: fixturePlan.formatVersion ?? plan.formatVersion,
    baselineVersion: fixturePlan.baselineVersion ?? plan.baselineVersion,
    currentVersion: fixturePlan.currentVersion ?? plan.currentVersion,
    lastReleaseBelowBaseline:
      fixturePlan.lastReleaseBelowBaseline === undefined
        ? plan.lastReleaseBelowBaseline
        : fixturePlan.lastReleaseBelowBaseline,
    steps: fixturePlan.steps ?? plan.steps,
    postgres:
      fixturePlan.postgres === undefined
        ? plan.postgres
        : {
            minimumMajor: fixturePlan.postgres.minimumMajor,
            supportQuery: { ...plan.postgres.supportQuery, ...fixturePlan.postgres.supportQuery },
          },
  };
}

/** The single schema version, or null when the table holds no row or more than one. */
async function readVersion(client: Client, plan: SchemaPlan): Promise<number | null> {
  const { rows } = await client.query<{ version: number }>(plan.reads.schemaVersion.sql);
  return rows.length === 1 ? rows[0]!.version : null;
}

async function assertSupportedPostgres(client: Client, plan: SchemaPlan): Promise<void> {
  const { rows } = await client.query<{ number: string; version: string }>(
    plan.postgres.supportQuery.sql,
  );
  const major = Math.floor(Number(rows[0]!.number) / 10_000);
  if (major < plan.postgres.minimumMajor) {
    throw new Error(
      fill(plan.messages.unsupportedPostgres, {
        minimumPostgresMajor: plan.postgres.minimumMajor,
        serverVersion: rows[0]!.version,
      }),
    );
  }
}

/**
 * Install the current schema into a clean database, and give the report line. A fixture plan can
 * replace fields of the plan for this run.
 */
export async function installFromPlan(
  client: Client,
  schemaPlan: SchemaPlan,
  fixturePlan?: SchemaRunnerFixturePlan,
): Promise<string> {
  const plan = planOfRun(schemaPlan, fixturePlan);
  assertKnownFormat(plan);
  await assertSupportedPostgres(client, plan);
  const { rows } = await client.query<{
    schema_exists: boolean;
    version_table_exists: boolean;
    legacy_relation_exists: boolean;
  }>(plan.reads.installationProbe.sql);
  const probe = rows[0]!;
  if (probe.schema_exists) {
    if (!probe.version_table_exists) throw new Error(plan.messages.installUnversioned);
    const versions = await client.query<{ version: number }>(plan.reads.schemaVersion.sql);
    if (
      versions.rows.length !== 1 ||
      versions.rows[0]!.version !== plan.currentVersion ||
      probe.legacy_relation_exists
    ) {
      throw new Error(fill(plan.messages.installNotClean, { currentVersion: plan.currentVersion }));
    }
  }
  try {
    await client.query(plan.install.script);
  } catch (error) {
    // The script holds its own BEGIN. End its failed transaction, so that the connection of the
    // caller is usable again, and give the error of the driver unchanged.
    await client.query(plan.migrate.abortQuery).catch(() => undefined);
    throw error;
  }
  return fill(plan.messages.installed, { currentVersion: plan.currentVersion });
}

/** Send the queries of one step, and give the version the database finished at. */
async function applyStep(
  client: Client,
  plan: SchemaPlan,
  step: SchemaPlanStep,
  lockTimeoutMs: number,
): Promise<number> {
  try {
    for (const query of step.queries) {
      await client.query(
        query.replace(plan.migrate.lockTimeout.placeholder, String(lockTimeoutMs)),
      );
    }
  } catch (error) {
    await client.query(plan.migrate.abortQuery).catch(() => undefined);
    const concurrent = await readVersion(client, plan).catch(() => null);
    // A peer migrator applied this step: the outcome is the same as our own success.
    if (concurrent === null || concurrent < step.toVersion) {
      const outcome = fill(
        step.execution === "nontransactional"
          ? plan.messages.stepFailedPartWay
          : plan.messages.stepRolledBack,
        { file: step.file },
      );
      const reason =
        sqlstate(error) === plan.migrate.lockNotAvailableSqlstate
          ? fill(plan.messages.stepLockTimeout, { lockTimeoutMs })
          : "";
      throw new Error(`${outcome}${reason}`, { cause: error });
    }
  }
  // A failed read gives the error of the driver, unchanged.
  const finished = await readVersion(client, plan);
  if (finished === null || finished < step.toVersion) {
    throw new Error(
      fill(plan.messages.stepFinishedShort, {
        file: step.file,
        finishedVersion: finished,
        toVersion: step.toVersion,
      }),
    );
  }
  return finished;
}

/**
 * Migrate along the plan, and give the report line. A fixture plan can replace fields of the plan
 * for this run. The run stops before a contract step.
 */
export async function migrateFromPlan(
  client: Client,
  schemaPlan: SchemaPlan,
  fixturePlan?: SchemaRunnerFixturePlan,
  options: { readonly lockTimeoutMs?: number } = {},
): Promise<string> {
  const plan = planOfRun(schemaPlan, fixturePlan);
  assertKnownFormat(plan);
  const lockTimeoutMs = options.lockTimeoutMs ?? plan.migrate.lockTimeout.defaultMs;
  await assertSupportedPostgres(client, plan);
  let version: number | null;
  try {
    version = await readVersion(client, plan);
  } catch (error) {
    const code = sqlstate(error);
    throw new Error(
      code !== undefined && plan.migrate.missingSchemaSqlstates.includes(code)
        ? plan.messages.migrateNotInstalled
        : plan.messages.migrateVersionUnreadable,
      { cause: error },
    );
  }
  if (version === null) throw new Error(plan.messages.migrateVersionAmbiguous);
  const values = {
    installedVersion: version,
    baselineVersion: plan.baselineVersion,
    currentVersion: plan.currentVersion,
    lastReleaseBelowBaseline: plan.lastReleaseBelowBaseline,
  };
  if (version < plan.baselineVersion) {
    const route =
      plan.lastReleaseBelowBaseline === null ? "" : fill(plan.messages.belowBaselineRoute, values);
    throw new Error(`${fill(plan.messages.belowBaseline, values)}${route}`);
  }
  if (version > plan.currentVersion) throw new Error(fill(plan.messages.newerThanRuntime, values));

  const before = version;
  let stop: SchemaPlanStep | null = null;
  while (version < plan.currentVersion) {
    const step = plan.steps.find((candidate) => candidate.fromVersion === version);
    if (step === undefined) throw new Error(fill(plan.messages.noStepStarts, { version }));
    if (step.kind === "contract") {
      stop = step;
      break;
    }
    version = await applyStep(client, plan, step, lockTimeoutMs);
  }
  const report = {
    beforeVersion: before,
    finishedVersion: version,
    currentVersion: plan.currentVersion,
  };
  if (stop !== null) {
    return fill(
      before === version ? plan.messages.stoppedWithoutStep : plan.messages.migratedThenStopped,
      { ...report, contractStop: stop.contractStop ?? "" },
    );
  }
  return fill(
    before === plan.currentVersion ? plan.messages.alreadyCurrent : plan.messages.migrated,
    report,
  );
}

/** Send the queries of one step as `workhorse schema contract --yes` does. */
export async function applyPlanStep(
  client: Client,
  plan: SchemaPlan,
  fromVersion: number,
): Promise<void> {
  assertKnownFormat(plan);
  const step = plan.steps.find((candidate) => candidate.fromVersion === fromVersion);
  if (step === undefined) throw new Error(`the plan has no step from version ${fromVersion}`);
  await applyStep(client, plan, step, plan.migrate.lockTimeout.defaultMs);
}
