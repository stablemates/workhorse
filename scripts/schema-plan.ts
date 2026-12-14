// Renders `sql/schema-plan.json`, its copies in the Python, Go, and Rust packages, and the
// conformance fixture `protocol/v1/schema-runner.json` (ADR 0128).
//
// The plan holds everything that a schema runner of another SDK needs to install and migrate the
// schema, so that the runner makes no decision that the TypeScript runner makes in code. Each step
// holds the exact queries that `renderSchemaMigrationQueries` gives, which is the function that
// `migrateSchema` uses. `scripts/generate-sql-catalogues.ts` writes these files, and its `--check`
// fails when one is stale.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { renderCleanSchema } from "./clean-schema.js";
import { LAST_RELEASE_BELOW_BASELINE, SCHEMA_MIGRATIONS } from "../typescript/core/src/schema.js";
import {
  ABORT_FAILED_STEP,
  LOCK_NOT_AVAILABLE,
  MISSING_RELATION_SQLSTATES,
  renderSchemaMigrationQueries,
  SCHEMA_MIGRATION_LOCK,
  SCHEMA_MIGRATION_LOCK_TIMEOUT_MS,
  type SchemaMigrationStep,
} from "../typescript/core/src/schema-migrations.js";
import {
  describeSchemaMigrateReport,
  formatContractStop,
  formatSchemaMessage,
  SCHEMA_MESSAGES,
} from "../typescript/core/src/schema-messages.js";
import { MINIMUM_POSTGRES_MAJOR } from "../typescript/core/src/support.js";

/** The format of `sql/schema-plan.json`. A runner refuses a plan whose format it does not know. */
const SCHEMA_PLAN_FORMAT_VERSION = 1;

/**
 * The token in a transactional step that stands for the `lock_timeout` value in milliseconds. A
 * runner replaces it before it sends the script.
 */
const SCHEMA_PLAN_LOCK_TIMEOUT_PLACEHOLDER = "__WORKHORSE_LOCK_TIMEOUT_MS__";

/** The canonical plan, and each copy that a package embeds. */
const SCHEMA_PLAN_PATH = "sql/schema-plan.json";
const SCHEMA_PLAN_COPIES = [
  "python/src/workhorse/schema-plan.json",
  "go/schema/schema-plan.json",
  "rust/schema/schema-plan.json",
] as const;
const SCHEMA_RUNNER_FIXTURE_PATH = "protocol/v1/schema-runner.json";

/** Each file that {@link renderSchemaPlanFiles} writes. */
export const SCHEMA_PLAN_OUTPUTS = [
  SCHEMA_PLAN_PATH,
  ...SCHEMA_PLAN_COPIES,
  SCHEMA_RUNNER_FIXTURE_PATH,
] as const;

/** The parts of `protocol/v1/manifest.json` that the plan reads. */
interface ProtocolManifest {
  readonly protocolVersion: number;
  readonly schema: { readonly baselineVersion: number; readonly installedVersion: number };
  readonly statements?: readonly { readonly name: string; readonly contract: string }[];
}

/** One step of a plan, with the queries that apply it. */
export interface SchemaPlanStep {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly file: string;
  readonly description: string;
  readonly kind: "additive" | "contract";
  readonly execution: "transactional" | "nontransactional";
  readonly retiresProtocolVersions: readonly number[];
  /** Only on a contract step: the sentence of a run that stops before it. */
  readonly contractStop?: string;
  readonly queries: readonly string[];
}

/** The part of a plan that a migration run walks. A fixture plan has only this part. */
export interface SchemaPlanChain {
  readonly baselineVersion: number;
  readonly currentVersion: number;
  readonly lastReleaseBelowBaseline: string | null;
  readonly steps: readonly SchemaPlanStep[];
}

interface CatalogueQuery {
  /** The statement of the same SQL in `protocol/v1/manifest.json`. */
  readonly statement: string;
  readonly sql: string;
}

export interface SchemaPlan extends SchemaPlanChain {
  readonly formatVersion: number;
  readonly generatedBy: string;
  readonly postgres: { readonly minimumMajor: number; readonly supportQuery: CatalogueQuery };
  readonly reads: {
    readonly schemaVersion: CatalogueQuery;
    readonly compatibilityState: CatalogueQuery;
    readonly installationProbe: CatalogueQuery;
  };
  readonly install: { readonly script: string };
  readonly migrate: {
    readonly advisoryLock: string;
    readonly lockTimeout: { readonly placeholder: string; readonly defaultMs: number };
    readonly abortQuery: string;
    readonly lockNotAvailableSqlstate: string;
    readonly missingSchemaSqlstates: readonly string[];
  };
  readonly messages: typeof SCHEMA_MESSAGES;
}

/** A step and its body, as `applySchemaMigrationPlan` reads it. */
interface SchemaPlanSource {
  readonly step: SchemaMigrationStep;
  readonly body: string;
}

function renderStep({ step, body }: SchemaPlanSource): SchemaPlanStep {
  const queries = renderSchemaMigrationQueries(step, body, SCHEMA_PLAN_LOCK_TIMEOUT_PLACEHOLDER);
  const execution = step.execution ?? "transactional";
  const placeholders = queries.join("\n").split(SCHEMA_PLAN_LOCK_TIMEOUT_PLACEHOLDER).length - 1;
  if (placeholders !== (execution === "transactional" ? 1 : 0)) {
    throw new Error(
      `Workhorse migration ${step.file} renders the lock timeout placeholder ${placeholders} times`,
    );
  }
  return {
    fromVersion: step.fromVersion,
    toVersion: step.toVersion,
    file: step.file,
    description: step.description,
    kind: step.kind,
    execution,
    retiresProtocolVersions: step.retiresProtocolVersions ?? [],
    ...(step.kind === "contract" ? { contractStop: formatContractStop(step) } : {}),
    queries,
  };
}

function catalogueQuery(manifest: ProtocolManifest, statement: string): CatalogueQuery {
  const entry = manifest.statements?.find((candidate) => candidate.name === statement);
  if (entry === undefined) throw new Error(`protocol/v1/manifest.json has no ${statement}`);
  return { statement, sql: entry.contract };
}

/** Each released migration step with its body, in chain order. */
export async function readReleasedSteps(repository: string): Promise<SchemaPlanSource[]> {
  return Promise.all(
    SCHEMA_MIGRATIONS.map(async (step) => ({
      step,
      body: await readFile(path.join(repository, "sql", "migrations", step.file), "utf8"),
    })),
  );
}

function assertContiguous(manifest: ProtocolManifest): void {
  let version = manifest.schema.baselineVersion;
  for (const step of SCHEMA_MIGRATIONS) {
    if (step.fromVersion !== version || step.toVersion !== version + 1) {
      throw new Error(
        `SCHEMA_MIGRATIONS does not continue from version ${version} at ${step.file}`,
      );
    }
    version = step.toVersion;
  }
  if (version !== manifest.schema.installedVersion) {
    throw new Error(
      `SCHEMA_MIGRATIONS reaches version ${version}, but protocol/v1/manifest.json installs ${manifest.schema.installedVersion}`,
    );
  }
}

async function renderSchemaPlan(
  repository: string,
  manifest: ProtocolManifest,
  released: readonly SchemaPlanSource[],
): Promise<SchemaPlan> {
  assertContiguous(manifest);
  const source = await readFile(path.join(repository, "sql", "schema", "current.sql"), "utf8");
  return {
    formatVersion: SCHEMA_PLAN_FORMAT_VERSION,
    generatedBy:
      "scripts/generate-sql-catalogues.ts from typescript/core/src/schema.ts, sql/schema/current.sql, and sql/migrations/. Do not edit this file.",
    baselineVersion: manifest.schema.baselineVersion,
    currentVersion: manifest.schema.installedVersion,
    lastReleaseBelowBaseline: LAST_RELEASE_BELOW_BASELINE,
    postgres: {
      minimumMajor: MINIMUM_POSTGRES_MAJOR,
      supportQuery: catalogueQuery(manifest, "postgres_support"),
    },
    reads: {
      schemaVersion: catalogueQuery(manifest, "schema_version"),
      compatibilityState: catalogueQuery(manifest, "compatibility_state"),
      installationProbe: catalogueQuery(manifest, "schema_installation_probe"),
    },
    install: { script: renderCleanSchema(source) },
    migrate: {
      advisoryLock: SCHEMA_MIGRATION_LOCK,
      lockTimeout: {
        placeholder: SCHEMA_PLAN_LOCK_TIMEOUT_PLACEHOLDER,
        defaultMs: SCHEMA_MIGRATION_LOCK_TIMEOUT_MS,
      },
      abortQuery: ABORT_FAILED_STEP,
      lockNotAvailableSqlstate: LOCK_NOT_AVAILABLE,
      missingSchemaSqlstates: MISSING_RELATION_SQLSTATES,
    },
    messages: SCHEMA_MESSAGES,
    steps: released.map(renderStep),
  };
}

// ---------------------------------------------------------------------------------------------
// The conformance fixture
// ---------------------------------------------------------------------------------------------

/** A call of the runner under test. Exactly one of `report`, `error`, and `driverError` is set. */
export interface SchemaRunnerRun {
  readonly run: "install" | "migrate";
  /**
   * A plan of the fixture's `plans`, whose fields replace those of `sql/schema-plan.json`. Without
   * it, the run uses `sql/schema-plan.json` alone.
   */
  readonly plan?: string;
  readonly lockTimeoutMs?: number;
  readonly report?: string;
  /** The sentence of the runner. */
  readonly error?: string;
  readonly causeContains?: string;
  /** The run fails with this error of the driver, unchanged: its SQLSTATE and primary message. */
  readonly driverError?: { readonly sqlstate: string; readonly message: string };
}

export type SchemaRunnerAction =
  | {
      readonly sql: string;
      readonly rows?: readonly Record<string, unknown>[];
      readonly errorContains?: string;
    }
  | { readonly installRelease: string }
  | SchemaRunnerRun
  | { readonly applyStep: number }
  | { readonly hold: string; readonly statements: readonly string[] }
  | { readonly release: string }
  | {
      readonly concurrently: readonly SchemaRunnerRun[];
      readonly releaseWhenWaiting: { readonly session: string; readonly waiters: number };
    }
  | { readonly expectVersion: number };

interface SchemaRunnerScenario {
  readonly id: string;
  readonly description: string;
  readonly actions: readonly SchemaRunnerAction[];
}

/**
 * A plan of the fixture. A run takes each field that the fixture plan holds in place of the same
 * field of the schema plan, and each other field from the schema plan.
 */
export interface SchemaRunnerFixturePlan extends Partial<SchemaPlanChain> {
  /**
   * A plan format in place of `formatVersion` of the schema plan. The run takes it before the
   * runner checks the format, so a scenario can give a plan of a format that no runner reads.
   */
  readonly formatVersion?: number;
  /** A floor that the run checks with this query in place of `postgres` of the schema plan. */
  readonly postgres?: {
    readonly minimumMajor: number;
    readonly supportQuery: { readonly sql: string };
  };
}

/** The fields of the schema plan that a fixture plan can hold. */
export const SCHEMA_RUNNER_FIXTURE_PLAN_FIELDS = [
  "formatVersion",
  "baselineVersion",
  "currentVersion",
  "lastReleaseBelowBaseline",
  "steps",
  "postgres",
] as const satisfies readonly (keyof SchemaRunnerFixturePlan)[];

export interface SchemaRunnerFixture {
  readonly formatVersion: number;
  readonly generatedBy: string;
  readonly plan: string;
  /** The statements that the harness sends before each scenario, in order. */
  readonly scenarioReset: readonly string[];
  readonly advisoryWaitersQuery: string;
  readonly plans: Readonly<Record<string, SchemaRunnerFixturePlan>>;
  readonly scenarios: readonly SchemaRunnerScenario[];
}

const SHARD_INDEX = "workhorse.task_runtime_active_queue_shard_idx";

/** The fixture plan that makes a run read a server version below the floor. */
const OLD_SERVER_PLAN = "old-server";

/**
 * A fixture plan whose support query reports a PostgreSQL major below the floor. The query gives
 * text columns, as `current_setting` does.
 */
function oldServerPlan(plan: SchemaPlan): {
  readonly plan: SchemaRunnerFixturePlan;
  readonly version: string;
} {
  const major = plan.postgres.minimumMajor - 1;
  const version = `${major}.10`;
  return {
    version,
    plan: {
      postgres: {
        minimumMajor: plan.postgres.minimumMajor,
        supportQuery: {
          sql: `SELECT '${major * 10_000 + 10}' AS number, '${version}' AS version`,
        },
      },
    },
  };
}

/** The fixture plan in a format that no runner reads. */
const FUTURE_FORMAT_PLAN = "future-format";

/**
 * The sequence that the support query of the plan `future-format` advances. The scenarios create
 * it, and `scenarioReset` drops it.
 */
const PREMATURE_QUERY_MARK = "public.schema_runner_premature_query";

/**
 * A fixture plan in the format after the format of the schema plan. The runner must refuse it
 * before it sends a query. If a runner sends the support query of this plan, the query advances
 * the sequence `PREMATURE_QUERY_MARK` and then fails with a division by zero. Thus the run gives
 * another error, and the sequence shows the query. The plan detects only the support query. A
 * query that changes nothing, such as the installation probe, can come before the check and not
 * change the outcome. A test of each runner with a recording connection must show that the runner
 * sends no query before the check.
 */
function futureFormatPlan(plan: SchemaPlan): SchemaRunnerFixturePlan {
  return {
    formatVersion: plan.formatVersion + 1,
    postgres: {
      minimumMajor: plan.postgres.minimumMajor,
      supportQuery: {
        sql: `SELECT (pg_catalog.nextval('${PREMATURE_QUERY_MARK}') / 0)::text AS number, 'unreachable' AS version`,
      },
    },
  };
}

/** The SQLSTATE and message of the error that the version read gives after the step `unreadable-version`. */
const UNREADABLE_VERSION_ERROR = {
  sqlstate: "P0001",
  message: "schema runner fixture: the schema version is unreadable",
} as const;

/**
 * The plans of the fixture that are not `sql/schema-plan.json`, with their sources. The
 * TypeScript conformance test runs each source through `applySchemaMigrationPlan`.
 */
export function schemaRunnerFixturePlans(
  manifest: ProtocolManifest,
  released: readonly SchemaPlanSource[],
): Record<string, { readonly currentVersion: number; readonly sources: SchemaPlanSource[] }> {
  const current = manifest.schema.installedVersion;
  const shardIndexStep = released.find(
    ({ step }) => step.file === "0102-index-the-active-leases-of-each-admission-shard.sql",
  );
  if (shardIndexStep === undefined) throw new Error("migration 0102 is missing");
  return {
    // One step after the current version that takes ACCESS EXCLUSIVE on a table.
    "lock-probe": {
      currentVersion: current + 1,
      sources: [
        {
          step: {
            fromVersion: current,
            toVersion: current + 1,
            file: "schema-runner-lock-probe.sql",
            description: "schema runner lock probe",
            kind: "additive",
          },
          body: '-- workhorse-migration: {"kind":"additive"}\nALTER TABLE workhorse.protocol_version ADD COLUMN schema_runner_probe integer;\n',
        },
      ],
    },
    // Two transactional steps after the current version, for two migrators that race. They do
    // not depend on the kind of the next released migration.
    race: {
      currentVersion: current + 2,
      sources: [1, 2].map((offset) => ({
        step: {
          fromVersion: current + offset - 1,
          toVersion: current + offset,
          file: `schema-runner-race-${offset}.sql`,
          description: `schema runner race step ${offset}`,
          kind: "additive",
        },
        body: `-- workhorse-migration: {"kind":"additive"}\nCREATE TABLE workhorse.schema_runner_race_${offset} (id integer);\n`,
      })),
    },
    // One step that adds a second schema_version row, so the version read after the step gives
    // two rows. The guard runs before the body, so the guard passes.
    "extra-version-row": {
      currentVersion: current + 1,
      sources: [
        {
          step: {
            fromVersion: current,
            toVersion: current + 1,
            file: "schema-runner-extra-version-row.sql",
            description: "schema runner extra version row",
            kind: "additive",
          },
          body: `-- workhorse-migration: {"kind":"additive"}\nINSERT INTO workhorse.schema_version(version) VALUES (${current + 5});\n`,
        },
      ],
    },
    // One step that puts a view in place of schema_version. The view gives its rows only inside
    // the transaction of the step, so the bookkeeping of the step succeeds and each later read
    // fails with an error of PostgreSQL.
    "unreadable-version": {
      currentVersion: current + 1,
      sources: [
        {
          step: {
            fromVersion: current,
            toVersion: current + 1,
            file: "schema-runner-unreadable-version.sql",
            description: "schema runner unreadable version",
            kind: "additive",
          },
          body: `-- workhorse-migration: {"kind":"additive"}
ALTER TABLE workhorse.schema_version RENAME TO schema_runner_version_store;
CREATE FUNCTION workhorse.schema_runner_version_readable() RETURNS boolean LANGUAGE plpgsql AS $schema_runner$
BEGIN
  IF current_setting('schema_runner.in_step', true) = 'on' THEN
    RETURN true;
  END IF;
  RAISE EXCEPTION '${UNREADABLE_VERSION_ERROR.message}';
END
$schema_runner$;
CREATE VIEW workhorse.schema_version AS
  SELECT version, installed_at FROM workhorse.schema_runner_version_store
   WHERE workhorse.schema_runner_version_readable();
SET LOCAL schema_runner.in_step = 'on';
`,
        },
      ],
    },
    // The released non-transactional step 0102 alone, so a database rewound to version 100 can
    // apply it again.
    "admission-shard-index": {
      currentVersion: shardIndexStep.step.toVersion,
      sources: [shardIndexStep],
    },
  };
}

function migrateReport(
  plan: SchemaPlanChain,
  beforeVersion: number,
  finishedVersion: number,
  contractStop: SchemaPlanStep | null,
): string {
  return describeSchemaMigrateReport({
    beforeVersion,
    finishedVersion,
    currentVersion: plan.currentVersion,
    contractStop,
  });
}

/** Migrate from a released clean installation to the current version, across each contract step. */
function releaseScenario(plan: SchemaPlanChain, release: string): SchemaRunnerScenario {
  const releasedVersion = Number(path.basename(release, ".sql"));
  const actions: SchemaRunnerAction[] = [{ installRelease: release }];
  let version = releasedVersion;
  for (;;) {
    const contract = plan.steps.find(
      (step) => step.kind === "contract" && step.fromVersion >= version,
    );
    const finished = contract?.fromVersion ?? plan.currentVersion;
    actions.push(
      { run: "migrate", report: migrateReport(plan, version, finished, contract ?? null) },
      { expectVersion: finished },
    );
    if (contract === undefined) break;
    // `workhorse schema contract --yes` sends these queries. Contract steps stay in the Node CLI,
    // so the harness sends them and the runner under test then continues the chain.
    actions.push({ applyStep: contract.fromVersion }, { expectVersion: contract.toVersion });
    version = contract.toVersion;
  }
  return {
    id: `migrate-from-release-${path.basename(release, ".sql")}`,
    description:
      releasedVersion === plan.currentVersion
        ? `Migrate the clean installation of ${release}, which is current, and change nothing.`
        : `Migrate the clean installation of ${release} to the current version. Stop before each contract step, apply it as the operator does, and migrate again.`,
    actions,
  };
}

function renderFixture(
  plan: SchemaPlan,
  protocolVersion: number,
  fixturePlans: Readonly<Record<string, SchemaPlanChain>>,
  releases: readonly string[],
): SchemaRunnerFixture {
  const current = plan.currentVersion;
  const lockProbe = fixturePlans["lock-probe"]!;
  const shardIndex = fixturePlans["admission-shard-index"]!;
  const shardStep = shardIndex.steps[0]!;
  const race = fixturePlans["race"]!;
  const installed = formatSchemaMessage(SCHEMA_MESSAGES.installed, { currentVersion: current });
  const installNotClean = formatSchemaMessage(SCHEMA_MESSAGES.installNotClean, {
    currentVersion: current,
  });
  const oldServer = oldServerPlan(plan);
  const unsupportedPostgres = formatSchemaMessage(SCHEMA_MESSAGES.unsupportedPostgres, {
    minimumPostgresMajor: plan.postgres.minimumMajor,
    serverVersion: oldServer.version,
  });
  const olderRelease = releases.at(-2)!;
  const olderVersion = Number(path.basename(olderRelease, ".sql"));
  const futureFormat = futureFormatPlan(plan);
  const planFormatUnsupported = formatSchemaMessage(SCHEMA_MESSAGES.planFormatUnsupported, {
    formatVersion: futureFormat.formatVersion!,
    supportedFormatVersion: plan.formatVersion,
  });
  const noPrematureQuery = {
    sql: `SELECT is_called FROM ${PREMATURE_QUERY_MARK}`,
    rows: [{ is_called: false }],
  };
  const typescriptRunnerReadsNoPlan =
    "The TypeScript runner reads no plan, so the TypeScript conformance test runs this scenario only through its reference runner.";
  const extraVersionRow = fixturePlans["extra-version-row"]!.steps[0]!;

  const scenarios: SchemaRunnerScenario[] = [
    {
      id: "install-on-a-blank-database",
      description: "Install the current schema into a database that has no workhorse schema.",
      actions: [
        { run: "install", report: installed },
        { expectVersion: current },
        {
          sql: "SELECT version FROM workhorse.protocol_version ORDER BY version",
          rows: [{ version: protocolVersion }],
        },
        {
          sql: "SELECT count(*)::integer AS steps, min(version) AS first, max(version) AS last FROM workhorse.schema_migration",
          rows: [
            {
              steps: current - plan.baselineVersion + 1,
              first: plan.baselineVersion,
              last: current,
            },
          ],
        },
      ],
    },
    {
      id: "install-again-on-the-current-schema",
      description:
        "Install into a database that already has the current schema. The install script runs again and changes no version.",
      actions: [
        { run: "install", report: installed },
        { run: "install", report: installed },
        { expectVersion: current },
      ],
    },
    {
      id: "install-refuses-an-older-schema",
      description:
        "Refuse to install over a schema at another version, because installation is not a migration.",
      actions: [
        { installRelease: olderRelease },
        { run: "install", error: installNotClean },
        { expectVersion: olderVersion },
      ],
    },
    {
      id: "install-refuses-a-current-schema-with-a-legacy-relation",
      description:
        "Refuse to install over a current schema that also holds a relation of the legacy layout, because the schema is mixed.",
      actions: [
        { run: "install", report: installed },
        { sql: "CREATE TABLE workhorse.lease (id integer)" },
        { run: "install", error: installNotClean },
        {
          sql: "SELECT to_regclass('workhorse.lease') IS NOT NULL AS exists",
          rows: [{ exists: true }],
        },
      ],
    },
    {
      id: "install-refuses-an-empty-version-table",
      description: "Refuse to install over a schema whose schema_version table holds no row.",
      actions: [
        { run: "install", report: installed },
        { sql: "DELETE FROM workhorse.schema_version" },
        { run: "install", error: installNotClean },
        {
          sql: "SELECT count(*)::integer AS versions FROM workhorse.schema_version",
          rows: [{ versions: 0 }],
        },
      ],
    },
    {
      id: "install-refuses-more-than-one-version",
      description:
        "Refuse to install over a schema whose schema_version table holds the current version and one more row. The first row in version order is the current version.",
      actions: [
        { run: "install", report: installed },
        { sql: `INSERT INTO workhorse.schema_version(version) VALUES (${current + 1})` },
        { run: "install", error: installNotClean },
        {
          sql: "SELECT count(*)::integer AS versions FROM workhorse.schema_version",
          rows: [{ versions: 2 }],
        },
      ],
    },
    {
      id: "install-refuses-an-unversioned-schema",
      description: "Refuse to install into a workhorse schema that has no schema_version table.",
      actions: [
        { sql: "CREATE SCHEMA workhorse" },
        { run: "install", error: SCHEMA_MESSAGES.installUnversioned },
        {
          sql: "SELECT to_regclass('workhorse.schema_version') AS relation",
          rows: [{ relation: null }],
        },
      ],
    },
    {
      id: "install-refuses-an-unsupported-postgres",
      description:
        "Refuse to install when the server reports a PostgreSQL major below the floor. The database holds an unversioned workhorse schema, so a runner that sends the installation probe before it checks the server gives another refusal.",
      actions: [
        { sql: "CREATE SCHEMA workhorse" },
        { run: "install", plan: OLD_SERVER_PLAN, error: unsupportedPostgres },
        {
          sql: "SELECT to_regclass('workhorse.schema_version') AS relation",
          rows: [{ relation: null }],
        },
      ],
    },
    {
      id: "install-refuses-a-plan-in-an-unknown-format",
      description: `Refuse to install with a plan of format ${futureFormat.formatVersion}, and send no query. The support query of the plan advances a sequence and then fails, so a runner that sends it before the format check gives another error. The scenario detects only that query. A test of each runner with a recording connection shows that the runner sends no other query before the check. ${typescriptRunnerReadsNoPlan}`,
      actions: [
        { sql: `CREATE SEQUENCE ${PREMATURE_QUERY_MARK}` },
        { run: "install", plan: FUTURE_FORMAT_PLAN, error: planFormatUnsupported },
        noPrematureQuery,
        {
          sql: "SELECT to_regnamespace('workhorse') AS schema",
          rows: [{ schema: null }],
        },
      ],
    },
    {
      id: "migrate-refuses-a-plan-in-an-unknown-format",
      description: `Refuse to migrate an older schema with a plan of format ${futureFormat.formatVersion}, and send no query. The run applies no step. The support query of the plan advances a sequence and then fails, so a runner that sends it before the format check gives another error. The scenario detects only that query. A test of each runner with a recording connection shows that the runner sends no other query before the check. ${typescriptRunnerReadsNoPlan}`,
      actions: [
        { installRelease: olderRelease },
        { sql: `CREATE SEQUENCE ${PREMATURE_QUERY_MARK}` },
        { run: "migrate", plan: FUTURE_FORMAT_PLAN, error: planFormatUnsupported },
        noPrematureQuery,
        { expectVersion: olderVersion },
      ],
    },
    {
      id: "migrate-refuses-a-blank-database",
      description: "Refuse to migrate a database that has no workhorse schema.",
      actions: [{ run: "migrate", error: SCHEMA_MESSAGES.migrateNotInstalled }],
    },
    {
      id: "migrate-an-already-current-schema",
      description: "Migrate a current schema. The run applies no step and adds no history row.",
      actions: [
        { run: "install", report: installed },
        { run: "migrate", report: migrateReport(plan, current, current, null) },
        { expectVersion: current },
        {
          sql: "SELECT count(*)::integer AS steps FROM workhorse.schema_migration",
          rows: [{ steps: current - plan.baselineVersion + 1 }],
        },
      ],
    },
    {
      id: "migrate-refuses-an-empty-version-table",
      description: "Refuse to migrate a schema whose schema_version table holds no row.",
      actions: [
        { run: "install", report: installed },
        { sql: "DELETE FROM workhorse.schema_version" },
        { run: "migrate", error: SCHEMA_MESSAGES.migrateVersionAmbiguous },
        {
          sql: "SELECT count(*)::integer AS versions FROM workhorse.schema_version",
          rows: [{ versions: 0 }],
        },
      ],
    },
    {
      id: "migrate-refuses-more-than-one-version",
      description:
        "Refuse to migrate a schema whose schema_version table holds more than one row. The first row in version order is the current version.",
      actions: [
        { run: "install", report: installed },
        { sql: `INSERT INTO workhorse.schema_version(version) VALUES (${current + 1})` },
        { run: "migrate", error: SCHEMA_MESSAGES.migrateVersionAmbiguous },
        {
          sql: "SELECT count(*)::integer AS versions FROM workhorse.schema_version",
          rows: [{ versions: 2 }],
        },
      ],
    },
    {
      id: "migrate-refuses-a-version-below-the-baseline",
      description: "Refuse a schema below the baseline and name the last release that migrates it.",
      actions: [
        { run: "install", report: installed },
        { sql: `UPDATE workhorse.schema_version SET version = ${plan.baselineVersion - 1}` },
        {
          run: "migrate",
          error:
            formatSchemaMessage(SCHEMA_MESSAGES.belowBaseline, {
              installedVersion: plan.baselineVersion - 1,
              baselineVersion: plan.baselineVersion,
            }) +
            formatSchemaMessage(SCHEMA_MESSAGES.belowBaselineRoute, {
              lastReleaseBelowBaseline: plan.lastReleaseBelowBaseline,
            }),
        },
        { expectVersion: plan.baselineVersion - 1 },
      ],
    },
    {
      id: "migrate-refuses-a-negative-version",
      description:
        "Refuse a schema whose version is negative. The sentence writes the version with a leading minus sign.",
      actions: [
        { run: "install", report: installed },
        { sql: "UPDATE workhorse.schema_version SET version = -1" },
        {
          run: "migrate",
          error:
            formatSchemaMessage(SCHEMA_MESSAGES.belowBaseline, {
              installedVersion: -1,
              baselineVersion: plan.baselineVersion,
            }) +
            formatSchemaMessage(SCHEMA_MESSAGES.belowBaselineRoute, {
              lastReleaseBelowBaseline: plan.lastReleaseBelowBaseline,
            }),
        },
        { expectVersion: -1 },
      ],
    },
    {
      id: "migrate-refuses-a-schema-newer-than-the-runner",
      description: "Refuse a schema newer than the current version of the plan.",
      actions: [
        { run: "install", report: installed },
        { sql: `UPDATE workhorse.schema_version SET version = ${current + 1}` },
        {
          run: "migrate",
          error: formatSchemaMessage(SCHEMA_MESSAGES.newerThanRuntime, {
            installedVersion: current + 1,
            currentVersion: current,
          }),
        },
        { expectVersion: current + 1 },
      ],
    },
    {
      id: "migrate-refuses-an-unsupported-postgres",
      description:
        "Refuse to migrate when the server reports a PostgreSQL major below the floor. The database has no workhorse schema, so a runner that reads the version before it checks the server gives another refusal.",
      actions: [
        { run: "migrate", plan: OLD_SERVER_PLAN, error: unsupportedPostgres },
        {
          sql: "SELECT to_regnamespace('workhorse') AS schema",
          rows: [{ schema: null }],
        },
      ],
    },
    {
      id: "migrate-refuses-an-unsupported-postgres-before-a-step",
      description:
        "Refuse to migrate an older schema when the server reports a PostgreSQL major below the floor. The run applies no step.",
      actions: [
        { installRelease: olderRelease },
        { run: "migrate", plan: OLD_SERVER_PLAN, error: unsupportedPostgres },
        { expectVersion: olderVersion },
      ],
    },
    {
      id: "migrate-refuses-an-unreadable-version",
      description:
        "Refuse to migrate when the version read before the first step fails with an error that does not show a missing schema. The refusal keeps the error of the driver as its cause.",
      actions: [
        { run: "install", report: installed },
        {
          sql: "ALTER TABLE workhorse.schema_version RENAME COLUMN version TO schema_runner_version",
        },
        {
          run: "migrate",
          error: SCHEMA_MESSAGES.migrateVersionUnreadable,
          causeContains: 'column "version" does not exist',
        },
        {
          sql: "SELECT schema_runner_version AS version FROM workhorse.schema_version",
          rows: [{ version: current }],
        },
      ],
    },
    {
      id: "a-failed-version-read-after-a-step-gives-the-driver-error",
      description:
        "A step commits, and then the version read after the step fails. The run fails with the error of the driver, unchanged, and not with a sentence of the plan.",
      actions: [
        { run: "install", report: installed },
        { run: "migrate", plan: "unreadable-version", driverError: UNREADABLE_VERSION_ERROR },
        {
          sql: "SELECT version FROM workhorse.schema_runner_version_store",
          rows: [{ version: current + 1 }],
        },
      ],
    },
    {
      id: "a-step-that-leaves-two-versions-finishes-short",
      description:
        "A step commits, and the version read after the step gives two rows. The run fails with stepFinishedShort, and the finished version is null.",
      actions: [
        { run: "install", report: installed },
        {
          run: "migrate",
          plan: "extra-version-row",
          error: formatSchemaMessage(SCHEMA_MESSAGES.stepFinishedShort, {
            file: extraVersionRow.file,
            finishedVersion: null,
            toVersion: extraVersionRow.toVersion,
          }),
        },
        {
          sql: "SELECT version FROM workhorse.schema_version ORDER BY version",
          rows: [{ version: current + 1 }, { version: current + 5 }],
        },
      ],
    },
    ...releases.map((release) => releaseScenario(plan, release)),
    {
      id: "backfill-outcome-queue",
      description:
        "Migrate a finished task from schema 109. The backfill commits a batch before it builds the indexes.",
      actions: [
        { installRelease: "sql/releases/0109.sql" },
        {
          sql: `WITH task AS (
  INSERT INTO workhorse.task(queue_name, task_type, payload, max_attempts)
  VALUES ('mail', 'send', '{}', 1) RETURNING id
)
INSERT INTO workhorse.task_outcome(task_id, state, current_attempt, fence_token, run_at)
SELECT id, 'succeeded', 1, 1, now() FROM task`,
        },
        { run: "migrate", report: migrateReport(plan, 109, current, null) },
        { sql: "SELECT queue_name FROM workhorse.task_outcome", rows: [{ queue_name: "mail" }] },
      ],
    },
    {
      id: "two-migrators-race",
      description:
        "Start two migrators on the current schema with the race plan while a third session holds the advisory lock, then release it. One migrator applies a step, and the other finds that its peer applied the step. Both reach the version of the plan, and neither fails.",
      actions: [
        { run: "install", report: installed },
        {
          hold: "gate",
          statements: [
            "BEGIN",
            `SELECT pg_advisory_xact_lock(hashtext('${SCHEMA_MIGRATION_LOCK}'))`,
          ],
        },
        {
          concurrently: [
            {
              run: "migrate",
              plan: "race",
              report: migrateReport(race, current, race.currentVersion, null),
            },
            {
              run: "migrate",
              plan: "race",
              report: migrateReport(race, current, race.currentVersion, null),
            },
          ],
          releaseWhenWaiting: { session: "gate", waiters: 2 },
        },
        { expectVersion: race.currentVersion },
        {
          sql: `SELECT count(*)::integer AS steps, count(DISTINCT version)::integer AS versions FROM workhorse.schema_migration WHERE version > ${current}`,
          rows: [{ steps: race.currentVersion - current, versions: race.currentVersion - current }],
        },
      ],
    },
    {
      id: "a-lock-timeout-rolls-the-step-back",
      description:
        "A step waits longer than the lock timeout for a table lock that another session holds. The step rolls back, and a rerun after the lock ends succeeds.",
      actions: [
        { run: "install", report: installed },
        {
          hold: "blocker",
          statements: ["BEGIN", "SELECT version FROM workhorse.protocol_version"],
        },
        {
          run: "migrate",
          plan: "lock-probe",
          lockTimeoutMs: 250,
          error:
            formatSchemaMessage(SCHEMA_MESSAGES.stepRolledBack, {
              file: lockProbe.steps[0]!.file,
            }) + formatSchemaMessage(SCHEMA_MESSAGES.stepLockTimeout, { lockTimeoutMs: 250 }),
          causeContains: "lock timeout",
        },
        { expectVersion: current },
        {
          sql: "SELECT count(*)::integer AS columns FROM pg_attribute WHERE attrelid = 'workhorse.protocol_version'::regclass AND attname = 'schema_runner_probe'",
          rows: [{ columns: 0 }],
        },
        { release: "blocker" },
        {
          run: "migrate",
          plan: "lock-probe",
          lockTimeoutMs: 250,
          report: migrateReport(lockProbe, current, current + 1, null),
        },
        { expectVersion: current + 1 },
        {
          sql: "SELECT count(*)::integer AS columns FROM pg_attribute WHERE attrelid = 'workhorse.protocol_version'::regclass AND attname = 'schema_runner_probe'",
          rows: [{ columns: 1 }],
        },
      ],
    },
    {
      id: "a-failed-non-transactional-step-recovers-on-rerun",
      description: `A failed concurrent build leaves an invalid index, and the released step ${shardStep.file} stops at it. The operator drops the index as the error says, and the rerun builds it and records the step.`,
      actions: [
        { run: "install", report: installed },
        { sql: `DROP INDEX ${SHARD_INDEX}` },
        { sql: `DELETE FROM workhorse.schema_migration WHERE version = ${shardStep.toVersion}` },
        { sql: `UPDATE workhorse.schema_version SET version = ${shardStep.fromVersion}` },
        {
          sql: `INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts)
SELECT md5('schema-runner' || i)::uuid, 'schema-runner', 'index.step', '{}', 3
  FROM generate_series(1, 2) AS series(i)`,
        },
        {
          sql: `INSERT INTO workhorse.task_runtime(
  task_id, queue_name, state, run_at, current_attempt, fence_token, worker_id,
  acquired_at, heartbeat_at, expires_at, attempt_started_at, admission_shard
)
SELECT md5('schema-runner' || i)::uuid, 'schema-runner', 'active', clock_timestamp(), 1, 1,
       'index-worker', clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '1 hour',
       clock_timestamp(), 2
  FROM generate_series(1, 2) AS series(i)`,
        },
        {
          sql: `CREATE UNIQUE INDEX CONCURRENTLY task_runtime_active_queue_shard_idx ON workhorse.task_runtime (queue_name, admission_shard) WHERE state = 'active'`,
          errorContains: "could not create unique index",
        },
        {
          sql: `SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = '${SHARD_INDEX}'::regclass`,
          rows: [{ valid: false }],
        },
        {
          run: "migrate",
          plan: "admission-shard-index",
          error: formatSchemaMessage(SCHEMA_MESSAGES.stepFailedPartWay, { file: shardStep.file }),
          causeContains: `Run DROP INDEX CONCURRENTLY IF EXISTS ${SHARD_INDEX}, then run the migration again.`,
        },
        { expectVersion: shardStep.fromVersion },
        { sql: `DROP INDEX CONCURRENTLY IF EXISTS ${SHARD_INDEX}` },
        {
          run: "migrate",
          plan: "admission-shard-index",
          report: migrateReport(shardIndex, shardStep.fromVersion, shardStep.toVersion, null),
        },
        { expectVersion: shardStep.toVersion },
        {
          sql: `SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = '${SHARD_INDEX}'::regclass`,
          rows: [{ valid: true }],
        },
      ],
    },
  ];
  return {
    formatVersion: 1,
    generatedBy:
      "scripts/generate-sql-catalogues.ts from scripts/schema-plan.ts. Do not edit this file.",
    plan: SCHEMA_PLAN_PATH,
    scenarioReset: [
      "DROP SCHEMA IF EXISTS workhorse CASCADE",
      `DROP SEQUENCE IF EXISTS ${PREMATURE_QUERY_MARK}`,
    ],
    advisoryWaitersQuery:
      "SELECT count(*)::integer AS waiters FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    plans: {
      ...fixturePlans,
      [OLD_SERVER_PLAN]: oldServer.plan,
      [FUTURE_FORMAT_PLAN]: futureFormat,
    },
    scenarios,
  };
}

/** The released clean-install artifacts at or above the baseline, oldest first. */
async function readReleases(repository: string, baselineVersion: number): Promise<string[]> {
  const files = await readdir(path.join(repository, "sql", "releases"));
  return files
    .filter((file) => /^\d{4}\.sql$/.test(file) && Number(file.slice(0, 4)) >= baselineVersion)
    .toSorted()
    .map((file) => `sql/releases/${file}`);
}

/** The plan, its package copies, and the conformance fixture, as path and JSON value. */
export async function renderSchemaPlanFiles(
  repository: string,
  manifest: ProtocolManifest,
  options: { readonly copies: boolean },
): Promise<{ readonly path: string; readonly value: unknown }[]> {
  const released = await readReleasedSteps(repository);
  const plan = await renderSchemaPlan(repository, manifest, released);
  const fixturePlans = Object.fromEntries(
    Object.entries(schemaRunnerFixturePlans(manifest, released)).map(([id, definition]) => [
      id,
      {
        baselineVersion: plan.baselineVersion,
        currentVersion: definition.currentVersion,
        lastReleaseBelowBaseline: plan.lastReleaseBelowBaseline,
        steps: definition.sources.map(renderStep),
      } satisfies SchemaPlanChain,
    ]),
  );
  const fixture = renderFixture(
    plan,
    manifest.protocolVersion,
    fixturePlans,
    await readReleases(repository, plan.baselineVersion),
  );
  return [
    { path: SCHEMA_PLAN_PATH, value: plan },
    ...(options.copies ? SCHEMA_PLAN_COPIES.map((copy) => ({ path: copy, value: plan })) : []),
    { path: SCHEMA_RUNNER_FIXTURE_PATH, value: fixture },
  ];
}
