import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { verifySqlProtocolFixtures } from "../../../scripts/verify-sql-protocol.js";
import {
  findSignatureDrift,
  formatSignatureDrift,
  readSignatureSources,
} from "../../../scripts/sql-released-signatures.js";
import { randomUUID } from "node:crypto";
import {
  contractSchema,
  migrateSchema,
  readWorkerClientProtocols,
  SCHEMA_MIGRATIONS,
  WORKHORSE_SCHEMA_BASELINE_VERSION,
  WORKHORSE_SCHEMA_VERSION,
} from "../src/schema.js";
import {
  applySchemaMigrationPlan,
  parseSchemaMigrationMetadata,
  planSchemaContract,
  splitSqlStatements,
} from "../src/schema-migrations.js";
import type { Queryable } from "../src/types.js";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { createDatabaseTestHarness } from "./support/db.js";
import { readDependencyCounterDrift } from "./support/dependency-counter.js";
import {
  createHistoryFixtureDay,
  readSeededRows,
  seedReleasedSchema,
} from "./support/populated-schema.js";
import {
  childReplayQueues,
  createAndCompleteChild,
  replayChild,
  storedChildPolicy,
  type ChildReplayCase,
} from "./support/child-replay.js";

const cleanDatabase = createDatabaseTestHarness(new URL("?clean-install", import.meta.url).href, {
  schemaProvisioning: "install",
});
const fixtureDatabase = createDatabaseTestHarness(new URL("?fixture", import.meta.url).href, {
  schemaProvisioning: "install",
});
const fixtureCleanDatabase = createDatabaseTestHarness(
  new URL("?fixture-clean", import.meta.url).href,
  { schemaProvisioning: "install" },
);
const releaseDatabase = createDatabaseTestHarness(new URL("?release", import.meta.url).href, {
  schemaProvisioning: "install",
});
const lockDatabase = createDatabaseTestHarness(new URL("?lock", import.meta.url).href, {
  schemaProvisioning: "install",
});
/**
 * Bring a database to the current schema the way an operator does across a contract step: migrate,
 * apply the pending contract step once confirmed, and migrate again until nothing is pending.
 */
async function migrateThroughContracts(database: Queryable): Promise<void> {
  for (;;) {
    const { contractStop } = await migrateSchema(database);
    if (contractStop === null) return;
    const outcome = await contractSchema(database, { confirmed: true });
    if (outcome.kind !== "applied") throw new Error(`expected ${contractStop.file} to apply`);
  }
}

async function installBeforeInbox() {
  const database = releaseDatabase.pool;
  await database.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
  await database.query(
    await readFile(path.join(repository, "sql", "releases", "0112.sql"), "utf8"),
  );
  await applySchemaMigrationPlan(database, {
    baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
    currentVersion: 131,
    steps: SCHEMA_MIGRATIONS.filter((step) => step.toVersion <= 131),
    readStep: (file) => readFile(path.join(repository, "sql", "migrations", file), "utf8"),
  });
  return database;
}

const contractDatabase = createDatabaseTestHarness(new URL("?contract", import.meta.url).href, {
  schemaProvisioning: "install",
});
const concurrentDatabase = createDatabaseTestHarness(new URL("?concurrent", import.meta.url).href, {
  schemaProvisioning: "install",
});
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const releasedArtifacts = readdirSync(path.join(repository, "sql", "releases"))
  .filter((file) => file.endsWith(".sql"))
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
  .sort();
const executeFile = promisify(execFile);

/**
 * Projects a JSON value onto its shape: every key with the type of its value, and an array onto
 * the shape of its first element. Generated identifiers and clocks then fall out of a comparison.
 */
function jsonShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.length === 0 ? [] : [jsonShape(value[0])];
  if (value === null || typeof value !== "object") return value === null ? null : typeof value;
  return Object.fromEntries(
    Object.entries(value)
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, jsonShape(entry)]),
  );
}

async function dumpNormalizedSchema(databaseUrl: string): Promise<string> {
  const dumpArguments = [
    "--schema-only",
    "--schema=workhorse",
    "--no-owner",
    "--no-privileges",
    "--no-comments",
    "--no-security-labels",
    "--no-publications",
    "--no-subscriptions",
    databaseUrl,
  ];
  const postgresContainer = process.env.WORKHORSE_TEST_POSTGRES_CONTAINER;
  const { stdout } = postgresContainer
    ? await executeFile("docker", ["exec", postgresContainer, "pg_dump", ...dumpArguments], {
        maxBuffer: 10 * 1024 * 1024,
      })
    : await executeFile("pg_dump", dumpArguments, { maxBuffer: 10 * 1024 * 1024 });

  return stdout
    .split("\n")
    .filter(
      (line) =>
        line !== "" &&
        !line.startsWith("--") &&
        !line.startsWith("\\restrict ") &&
        !line.startsWith("\\unrestrict "),
    )
    .join("\n");
}

/** The enqueue requests of `count` member tasks, as `create_task_group_v1` takes them. */
function taskGroupRequests(count: number): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, index) => ({
      queue: "migrated-members",
      type: "member",
      payload: index + 1,
    })),
  );
}

/** The index the non-transactional step tests build and drop again. */
const probeIndex = "task_runtime_concurrent_probe_idx";
const concurrentBody = `-- workhorse-migration: {"kind":"additive","execution":"nontransactional"}
CREATE INDEX CONCURRENTLY IF NOT EXISTS ${probeIndex}
  ON workhorse.task_runtime (queue_name, task_id);`;

/** One step at the installed version, carrying the body and execution a test wants to exercise. */
function probeStep(
  body: string,
  execution?: "transactional" | "nontransactional",
): Parameters<typeof applySchemaMigrationPlan>[1] {
  return {
    baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
    currentVersion: WORKHORSE_SCHEMA_VERSION + 1,
    steps: [
      {
        fromVersion: WORKHORSE_SCHEMA_VERSION,
        toVersion: WORKHORSE_SCHEMA_VERSION + 1,
        file: "probe.sql",
        description: "concurrent probe",
        kind: "additive" as const,
        ...(execution === undefined ? {} : { execution }),
      },
    ],
    readStep: () => Promise.resolve(body),
  };
}

async function registerContractWorker(
  workerId: string,
  clientProtocolVersion: number | null,
): Promise<void> {
  await contractDatabase.pool.query(
    `SELECT workhorse.register_worker_v1(
       $1::text, $2::uuid, 'contract-host', 4242, ARRAY['contract']::text[], ARRAY[]::text[],
       1, 30000, 10000, 250, 1000, 60000, 5000, 0, false, $3::integer, 'fixture', '9.9.9')`,
    [workerId, randomUUID(), clientProtocolVersion],
  );
}

async function deregisterContractWorker(workerId: string): Promise<void> {
  await contractDatabase.pool.query(`SELECT workhorse.deregister_worker_v1($1)`, [workerId]);
}

async function setSchemaVersion(version: number): Promise<void> {
  await contractDatabase.pool.query("UPDATE workhorse.schema_version SET version = $1", [version]);
}

/** A statement that removes or renames a released object, which only a contract step may write. */
const subtractiveStatement =
  /^\s*(?:DROP\s+(?:TABLE|VIEW|FUNCTION|PROCEDURE|TYPE|DOMAIN|SEQUENCE|SCHEMA)\b|ALTER\s+\w+\s+[\s\S]*?\b(?:DROP\s+(?:COLUMN|CONSTRAINT|DEFAULT|NOT\s+NULL)|RENAME)\b)/im;

const checkReplacement =
  /^ALTER\s+TABLE\s+(?:ONLY\s+)?[\w."]+\s+DROP\s+CONSTRAINT\s+(\w+)\s*,\s*ADD\s+CONSTRAINT\s+(\w+)\s+CHECK\s*\(([\s\S]*)\)$/i;

/** The index just past the quoted text, the comment, or the dollar-quoted body that starts at `index`. */
function skipQuoted(sql: string, index: number, quote: string): number {
  // An E'' string takes backslash escapes; a standard-conforming one doubles the quote.
  const escaping = quote === "'" && /[Ee]$/.test(sql.slice(0, index));
  let at = index + 1;
  while (at < sql.length) {
    if (escaping && sql[at] === "\\") at += 2;
    else if (sql[at] === quote && sql[at + 1] === quote) at += 2;
    else if (sql[at] === quote) return at + 1;
    else at += 1;
  }
  return at;
}

/**
 * A statement's code: comments become a space, and string literals and dollar-quoted bodies become
 * `''`. A dollar-quoted body is data, not statements: a plpgsql function may contain DROP inside the
 * code it defines. A comment between two keywords would otherwise hide them from the guard.
 */
function statementCode(statement: string): string {
  let code = "";
  let index = 0;
  while (index < statement.length) {
    if (statement.startsWith("--", index)) {
      const end = statement.indexOf("\n", index);
      index = end === -1 ? statement.length : end;
      code += " ";
    } else if (statement.startsWith("/*", index)) {
      // PostgreSQL block comments nest.
      let depth = 0;
      while (index < statement.length) {
        if (statement.startsWith("/*", index)) {
          depth += 1;
          index += 2;
        } else if (statement.startsWith("*/", index)) {
          depth -= 1;
          index += 2;
          if (depth === 0) break;
        } else index += 1;
      }
      code += " ";
    } else if (statement[index] === "'") {
      index = skipQuoted(statement, index, "'");
      code += "''";
    } else if (statement[index] === '"') {
      const end = skipQuoted(statement, index, '"');
      code += statement.slice(index, end);
      index = end;
    } else {
      const tag =
        statement[index] === "$" ? /^\$([A-Za-z_]\w*)?\$/.exec(statement.slice(index)) : null;
      if (tag === null) {
        code += statement[index];
        index += 1;
      } else {
        const close = statement.indexOf(tag[0], index + tag[0].length);
        index = close === -1 ? statement.length : close + tag[0].length;
        code += "''";
      }
    }
  }
  return code.trim();
}

/**
 * Whether one statement's code replaces a CHECK constraint in place: it drops a constraint and
 * re-adds one of the same name on the same table, in one ALTER TABLE, as a validated CHECK and
 * nothing else.
 *
 * SM-1197 widened `queue_health_policy_operator_overrides_check`, and PostgreSQL cannot alter a CHECK
 * expression. A widened CHECK accepts every value it accepted before, so no released caller can
 * start failing, and the released-artifact rehearsal proves the migrated shape equals a clean
 * install. The syntax cannot tell a widened CHECK from a narrowed one, so review owns that judgement.
 * `NOT VALID` is refused, because it is the only way a narrowed CHECK slips past existing rows.
 */
function isCheckReplacement(code: string): boolean {
  const match = checkReplacement.exec(code);
  if (match === null || match[1] !== match[2]) return false;
  if (/\bNOT\s+VALID\b/i.test(code)) return false;
  return !/\b(?:DROP|RENAME)\b/i.test(match[3]!);
}

function isStagedPriorityWidening(code: string, nextStep: string): boolean {
  const normalized = code.replaceAll(/\s+/g, " ");
  const match =
    /^ALTER TABLE workhorse\.(task|task_runtime|fast_task_runtime|schedule_definition) DROP CONSTRAINT \1_priority_check, ADD CONSTRAINT \1_priority_check CHECK \(priority BETWEEN -100 AND 100\) NOT VALID$/.exec(
      normalized,
    );
  if (!match) return false;
  const table = match[1];
  return splitSqlStatements(nextStep).some(
    (statement) =>
      statementCode(statement) ===
      `ALTER TABLE workhorse.${table} VALIDATE CONSTRAINT ${table}_priority_check`,
  );
}

/** The statements of a non-contract migration body that remove or rename a released object. */
function findSubtractiveStatements(body: string, nextStep = ""): string[] {
  return splitSqlStatements(body)
    .map(statementCode)
    .filter(
      (code) =>
        subtractiveStatement.test(code) &&
        !isCheckReplacement(code) &&
        !isStagedPriorityWidening(code, nextStep),
    )
    .map((code) => code.replaceAll(/\s+/g, " ").slice(0, 80));
}

describe("subtractive statement guard", () => {
  const replacement = `-- Widen the allowed names.
ALTER TABLE workhorse.policy
  DROP CONSTRAINT policy_names_check,
  ADD CONSTRAINT policy_names_check CHECK (names <@ ARRAY['a', 'b']::text[]);`;

  it("accepts a CHECK replaced in place within one statement", () => {
    expect(findSubtractiveStatements(replacement)).toEqual([]);
  });

  it("requires the wider priority check and validation on the same table in the next step", () => {
    const widen = `ALTER TABLE workhorse.task DROP CONSTRAINT task_priority_check,
      ADD CONSTRAINT task_priority_check CHECK (priority BETWEEN -100 AND 100) NOT VALID;`;
    const validate = "ALTER TABLE workhorse.task VALIDATE CONSTRAINT task_priority_check;";
    expect(findSubtractiveStatements(widen, validate)).toEqual([]);
    expect(findSubtractiveStatements(widen)).toHaveLength(1);
    expect(
      findSubtractiveStatements(
        widen,
        validate.replace("workhorse.task", "workhorse.task_runtime"),
      ),
    ).toHaveLength(1);
    expect(findSubtractiveStatements(widen.replace("AND 100", "AND 99"), validate)).toHaveLength(1);
  });

  it.each([
    ["a bare drop", "ALTER TABLE workhorse.policy DROP CONSTRAINT policy_names_check;"],
    [
      "a drop with no matching add",
      "ALTER TABLE workhorse.policy DROP CONSTRAINT policy_names_check, ADD COLUMN extra integer;",
    ],
    [
      "a re-add under another name",
      `ALTER TABLE workhorse.policy DROP CONSTRAINT policy_names_check,
         ADD CONSTRAINT policy_other_check CHECK (names <@ ARRAY['a']::text[]);`,
    ],
    [
      "a drop and re-add in separate statements",
      `ALTER TABLE workhorse.policy DROP CONSTRAINT policy_names_check;
       ALTER TABLE workhorse.policy
         ADD CONSTRAINT policy_names_check CHECK (names <@ ARRAY['a']::text[]);`,
    ],
    [
      "a re-add marked NOT VALID",
      `ALTER TABLE workhorse.policy DROP CONSTRAINT policy_names_check,
         ADD CONSTRAINT policy_names_check CHECK (names <@ ARRAY['a']::text[]) NOT VALID;`,
    ],
    ["a block comment between keywords", "ALTER TABLE workhorse.policy DROP/**/CONSTRAINT c;"],
    [
      "a line comment between keywords",
      "ALTER TABLE workhorse.policy DROP -- note\n  CONSTRAINT c;",
    ],
    ["a statement after a literal that holds --", "SELECT '--'; DROP TABLE workhorse.policy;"],
    [
      "a replacement that also drops a column",
      `ALTER TABLE workhorse.policy DROP CONSTRAINT policy_names_check,
         ADD CONSTRAINT policy_names_check CHECK (names <@ ARRAY['a']::text[]),
         DROP COLUMN extra, ADD CONSTRAINT policy_extra_check CHECK (true);`,
    ],
  ])("rejects %s", (_case, body) => {
    expect(findSubtractiveStatements(body)).not.toEqual([]);
  });
});

async function installBeforeFork(version: number) {
  const { pool } = releaseDatabase;
  await pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
  await pool.query(await readFile(path.join(repository, "sql", "releases", "0112.sql"), "utf8"));
  await applySchemaMigrationPlan(pool, {
    baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
    currentVersion: version,
    steps: SCHEMA_MIGRATIONS.filter((step) => step.toVersion <= version),
    readStep: (file) => readFile(path.join(repository, "sql", "migrations", file), "utf8"),
  });
  expect((await pool.query("SELECT version FROM workhorse.schema_version")).rows).toEqual([
    { version },
  ]);
  return pool;
}

type ForkCallerAccess = {
  grantBarrierInsert: () => Promise<void>;
  revokeBarrierInsert: () => Promise<void>;
  revokeTaskRead: () => Promise<void>;
  grantTaskIdRead: () => Promise<void>;
};

async function withLegacyForkCaller(
  pool: typeof releaseDatabase.pool,
  run: (client: PoolClient, access: ForkCallerAccess) => Promise<string[]>,
) {
  const { tables, superuser } = (
    await pool.query<{ tables: string; superuser: boolean }>(`
      SELECT (SELECT string_agg(format('workhorse.%I', tablename), ', ')
                FROM pg_tables WHERE schemaname = 'workhorse') AS tables,
             rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`)
  ).rows[0]!;
  expect((await migrateSchema(pool)).finishedVersion).toBe(WORKHORSE_SCHEMA_VERSION);
  const role = superuser ? `fork_writer_${randomUUID().replaceAll("-", "")}` : "CURRENT_USER";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (superuser) {
      await client.query(`CREATE ROLE ${role} NOLOGIN`);
      await client.query(`GRANT USAGE ON SCHEMA workhorse TO ${role}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tables} TO ${role}`);
      await client.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA workhorse TO ${role}`);
    } else {
      await client.query(`REVOKE ALL ON workhorse.task_fork_barrier,
        workhorse.task_checkpoint_fork FROM CURRENT_USER`);
    }
    const asCaller = async () => {
      if (superuser) await client.query(`SET LOCAL ROLE ${role}`);
    };
    const asOwner = async (sql: string) => {
      if (superuser) await client.query("RESET ROLE");
      await client.query(sql);
      await asCaller();
    };
    await asCaller();
    expect(
      (
        await client.query(`SELECT has_function_privilege(
         'workhorse.checkpoint_permit_v1(uuid,text,bigint,text,text,text,integer,boolean)',
         'EXECUTE') AS execute, has_table_privilege('workhorse.task_fork_barrier','INSERT') AS insert`)
      ).rows,
    ).toEqual([{ execute: true, insert: false }]);
    const barriers = await run(client, {
      grantBarrierInsert: () => asOwner(`GRANT INSERT ON workhorse.task_fork_barrier TO ${role}`),
      revokeBarrierInsert: () =>
        asOwner(`REVOKE INSERT ON workhorse.task_fork_barrier FROM ${role}`),
      revokeTaskRead: () => asOwner(`REVOKE SELECT ON workhorse.task FROM ${role}`),
      grantTaskIdRead: () => asOwner(`GRANT SELECT (id) ON workhorse.task TO ${role}`),
    });
    expect(
      (
        await client.query(`SELECT has_table_privilege('workhorse.task_fork_barrier', 'SELECT') AS can_read,
      has_table_privilege('workhorse.task_checkpoint_fork', 'INSERT') AS can_fork`)
      ).rows,
    ).toEqual([{ can_read: false, can_fork: false }]);
    if (superuser) await client.query("RESET ROLE");
    else await client.query("GRANT SELECT ON workhorse.task_fork_barrier TO CURRENT_USER");
    const { rows } = await client.query<{ task_id: string }>(
      "SELECT task_id FROM workhorse.task_fork_barrier",
    );
    expect(rows.map((row) => row.task_id)).toEqual(expect.arrayContaining(barriers));
    expect(rows).toHaveLength(barriers.length);
  } finally {
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  }
}

async function deniedWrite(
  client: PoolClient,
  write: () => Promise<unknown>,
  table = "task_fork_barrier",
) {
  await client.query("SAVEPOINT denied");
  await expect(write()).rejects.toMatchObject({
    code: "42501",
    message: expect.stringMatching(new RegExp(`\\b${table}\\b`)),
  });
  await client.query("ROLLBACK TO denied");
}

async function claimForForkGrant(client: Queryable, queue: string) {
  await client.query("SELECT workhorse.enqueue_v1($1,'receipt','{}')", [queue]);
  return (
    await client.query<{ task_id: string; fence_token: string }>(
      "SELECT task_id, fence_token FROM workhorse.claim_v1($1,'worker',300000)",
      [queue],
    )
  ).rows[0]!;
}

describe("schema migrations", () => {
  beforeAll(async () => {
    await Promise.all([
      cleanDatabase.setup(),
      fixtureDatabase.setup(),
      fixtureCleanDatabase.setup(),
      releaseDatabase.setup(),
      lockDatabase.setup(),
      contractDatabase.setup(),
      concurrentDatabase.setup(),
    ]);
    await Promise.all([
      fixtureDatabase.pool.query("DROP SCHEMA workhorse CASCADE"),
      fixtureCleanDatabase.pool.query("DROP SCHEMA workhorse CASCADE"),
    ]);
    await contractDatabase.pool.query("DELETE FROM workhorse.schema_migration WHERE version > 1");
    await contractDatabase.pool.query("UPDATE workhorse.schema_version SET version = 1");
    // The released-artifact tests seed history rows into a fixed history day, and a partition is a
    // schema object. The clean installation the tests compare dumps against creates the same day so
    // the comparison stays byte-for-byte on everything else.
    await createHistoryFixtureDay(cleanDatabase.pool);
  });

  afterAll(async () => {
    await Promise.all([
      cleanDatabase.teardown(),
      fixtureDatabase.teardown(),
      fixtureCleanDatabase.teardown(),
      releaseDatabase.teardown(),
      lockDatabase.teardown(),
      contractDatabase.teardown(),
      concurrentDatabase.teardown(),
    ]);
  });

  it("produces the same schema through a synthetic forward migration and clean installation", async () => {
    const directory = path.join(
      repository,
      "typescript",
      "core",
      "test",
      "fixtures",
      "schema-migrations",
    );
    await fixtureDatabase.pool.query(await readFile(path.join(directory, "0001.sql"), "utf8"));
    await fixtureCleanDatabase.pool.query(
      await readFile(path.join(directory, "current.sql"), "utf8"),
    );

    await applySchemaMigrationPlan(fixtureDatabase.pool, {
      baselineVersion: 1,
      currentVersion: 3,
      steps: [
        {
          fromVersion: 1,
          toVersion: 2,
          file: "0002-add-name.sql",
          description: "add name",
          kind: "additive",
        },
        {
          fromVersion: 2,
          toVersion: 3,
          file: "0003-add-created-at.sql",
          description: "add created_at",
          kind: "additive",
        },
      ],
      readStep: (file) => readFile(path.join(directory, file), "utf8"),
    });

    expect(await dumpNormalizedSchema(fixtureDatabase.databaseUrl)).toBe(
      await dumpNormalizedSchema(fixtureCleanDatabase.databaseUrl),
    );

    const migrations = await fixtureDatabase.pool.query<{ version: number; description: string }>(
      "SELECT version, description FROM workhorse.schema_migration ORDER BY version",
    );
    expect(migrations.rows).toEqual([
      { version: 1, description: "fixture baseline" },
      { version: 2, description: "add name" },
      { version: 3, description: "add created_at" },
    ]);
  });

  it("rejects a gap in a synthetic forward migration plan", async () => {
    await fixtureDatabase.pool.query("UPDATE workhorse.schema_version SET version = 1");
    try {
      await expect(
        applySchemaMigrationPlan(fixtureDatabase.pool, {
          baselineVersion: 1,
          currentVersion: 3,
          steps: [
            {
              fromVersion: 2,
              toVersion: 3,
              file: "unused.sql",
              description: "unused",
              kind: "additive",
            },
          ],
          readStep: () => Promise.reject(new Error("a missing step must fail before reading SQL")),
        }),
      ).rejects.toThrow("No Workhorse schema migration starts at version 1");
    } finally {
      await fixtureDatabase.pool.query("UPDATE workhorse.schema_version SET version = 3");
    }
  });

  it("rejects a migration body that manages its own transaction", async () => {
    await expect(
      applySchemaMigrationPlan(
        fixtureDatabase.pool,
        {
          baselineVersion: 1,
          currentVersion: 4,
          steps: [
            {
              fromVersion: 3,
              toVersion: 4,
              file: "0004.sql",
              description: "self commit",
              kind: "additive",
            },
          ],
          readStep: () =>
            Promise.resolve(
              '-- workhorse-migration: {"kind":"additive"}\nCOMMIT;\nALTER TABLE workhorse.example ADD y integer;',
            ),
        },
        3,
      ),
    ).rejects.toThrow("must not contain transaction control statements");
  });

  it("rolls a failed migration back atomically", async () => {
    await expect(
      applySchemaMigrationPlan(
        fixtureDatabase.pool,
        {
          baselineVersion: 1,
          currentVersion: 4,
          steps: [
            {
              fromVersion: 3,
              toVersion: 4,
              file: "0004.sql",
              description: "broken",
              kind: "additive",
            },
          ],
          readStep: () =>
            Promise.resolve(
              '-- workhorse-migration: {"kind":"additive"}\nCREATE TABLE workhorse.should_not_exist (id integer);\nSELECT 1 / 0;',
            ),
        },
        3,
      ),
    ).rejects.toThrow("Workhorse migration 0004.sql failed and was rolled back");

    const state = await fixtureDatabase.pool.query<{ version: number; leaked: string | null }>(
      `SELECT version, to_regclass('workhorse.should_not_exist')::text AS leaked
         FROM workhorse.schema_version`,
    );
    expect(state.rows).toEqual([{ version: 3, leaked: null }]);
  });

  it("gives up a migration that waits too long for a table lock, and rolls it back", async () => {
    // An ALTER TABLE takes ACCESS EXCLUSIVE, and PostgreSQL queues every later statement on that
    // table behind the waiting acquisition. A worker holds long transactions by design, so an
    // unbounded wait would stall the queue instead of failing the deployment.
    const blocker = await lockDatabase.pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT version FROM workhorse.protocol_version");

      await expect(
        applySchemaMigrationPlan(
          lockDatabase.pool,
          {
            baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
            currentVersion: WORKHORSE_SCHEMA_VERSION + 1,
            steps: [
              {
                fromVersion: WORKHORSE_SCHEMA_VERSION,
                toVersion: WORKHORSE_SCHEMA_VERSION + 1,
                file: "blocked.sql",
                description: "blocked",
                kind: "additive",
              },
            ],
            readStep: () =>
              Promise.resolve(
                '-- workhorse-migration: {"kind":"additive"}\nALTER TABLE workhorse.protocol_version ADD COLUMN probe integer;',
              ),
            lockTimeoutMs: 250,
          },
          WORKHORSE_SCHEMA_VERSION,
        ),
      ).rejects.toThrow("waited longer than 250ms for a lock");
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }

    const state = await lockDatabase.pool.query<{ version: number; probe: string | null }>(
      `SELECT version,
              (SELECT attname::text
                 FROM pg_attribute
                WHERE attrelid = 'workhorse.protocol_version'::regclass AND attname = 'probe') AS probe
         FROM workhorse.schema_version`,
    );
    expect(state.rows).toEqual([{ version: WORKHORSE_SCHEMA_VERSION, probe: null }]);
  });

  it("waits without a deadline for a peer migrator that holds the advisory lock", async () => {
    // lock_timeout is disabled while the advisory lock is acquired: another migrator finishing its
    // step is expected, and its result is indistinguishable from this one's success.
    const peer = await lockDatabase.pool.connect();
    try {
      await peer.query("BEGIN");
      await peer.query("SELECT pg_advisory_xact_lock(hashtext('workhorse:schema-migration'))");
      const migration = applySchemaMigrationPlan(
        lockDatabase.pool,
        {
          baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
          currentVersion: WORKHORSE_SCHEMA_VERSION + 1,
          steps: [
            {
              fromVersion: WORKHORSE_SCHEMA_VERSION,
              toVersion: WORKHORSE_SCHEMA_VERSION + 1,
              file: "queued.sql",
              description: "queued",
              kind: "additive",
            },
          ],
          readStep: () => Promise.resolve('-- workhorse-migration: {"kind":"additive"}\nSELECT 1;'),
          lockTimeoutMs: 250,
        },
        WORKHORSE_SCHEMA_VERSION,
      );
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 750);
      });
      await peer.query("ROLLBACK");
      await migration;
    } finally {
      peer.release();
    }

    const version = await lockDatabase.pool.query<{ version: number }>(
      "SELECT version FROM workhorse.schema_version",
    );
    expect(version.rows).toEqual([{ version: WORKHORSE_SCHEMA_VERSION + 1 }]);
  });

  it("rejects schema versions below the migration baseline, naming the release that still carries them", async () => {
    // Pruning the chain to the 0.2.0 baseline stranded every database below it
    // (ADR 0073), and this release ships no step that reaches one. So the refusal has to name the
    // release an operator installs instead; telling them to rerun would send them nowhere.
    // A 0.1.x install is schema 1, which is the version this stands in for.
    await fixtureDatabase.pool.query("UPDATE workhorse.schema_version SET version = 1");
    try {
      await expect(migrateSchema(fixtureDatabase.pool)).rejects.toThrow(
        `Workhorse schema version 1 predates the supported migration baseline ${WORKHORSE_SCHEMA_BASELINE_VERSION}. Workhorse 0.2.1 is the last release that migrates a schema this old: migrate to the baseline with it, then upgrade to this release`,
      );
    } finally {
      await fixtureDatabase.pool.query("UPDATE workhorse.schema_version SET version = 3");
    }
  });

  it("ships no migration that removes or renames a released object", async () => {
    // ADR 0053: inside a major line a migration only adds, which is what lets a client accept a
    // schema newer than the one it was built against. A removal belongs to a contract step, which
    // the file's first line declares and SCHEMA_MIGRATIONS repeats — the two must agree for the
    // released record to mean anything, so this checks the declaration before it checks the body.
    const migrations = (await readdir(path.join(repository, "sql", "migrations")))
      .filter((file) => file.endsWith(".sql"))
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
      .sort();
    const offenders: string[] = [];
    for (const file of migrations) {
      const body = await readFile(path.join(repository, "sql", "migrations", file), "utf8");
      const step = SCHEMA_MIGRATIONS.find((candidate) => candidate.file === file);
      let declared;
      try {
        declared = parseSchemaMigrationMetadata(file, body);
      } catch {
        offenders.push(`${file}: missing or malformed -- workhorse-migration declaration`);
        continue;
      }
      if (step === undefined) {
        offenders.push(`${file}: has no SCHEMA_MIGRATIONS entry`);
        continue;
      }
      if (declared.kind !== step.kind) {
        offenders.push(
          `${file}: declares "${declared.kind}" but SCHEMA_MIGRATIONS says "${step.kind}"`,
        );
        continue;
      }
      const declaredExecution = declared.execution ?? "transactional";
      const recordedExecution = step.execution ?? "transactional";
      if (declaredExecution !== recordedExecution) {
        offenders.push(
          `${file}: declares "${declaredExecution}" execution but SCHEMA_MIGRATIONS says "${recordedExecution}"`,
        );
        continue;
      }
      if (declared.kind === "contract") continue;
      const next = SCHEMA_MIGRATIONS.find((candidate) => candidate.fromVersion === step.toVersion);
      const validation =
        next && body.includes("DROP CONSTRAINT")
          ? await readFile(path.join(repository, "sql", "migrations", next.file), "utf8")
          : "";
      for (const statement of findSubtractiveStatements(body, validation))
        offenders.push(`${file}: ${statement}`);
    }
    expect(offenders).toEqual([]);
  });

  it("ships no migration that redefines a released function's signature", async () => {
    // The check above reads the statements a migration writes; this one reads what they define. A
    // `CREATE OR REPLACE FUNCTION` is how a released defect is fixed, so a replaced body is
    // allowed, while a replaced argument list or returned column set breaks the caller that bound
    // to it. `scripts/sql-released-signatures.test.ts` covers the shapes this must reject.
    const drift = findSignatureDrift(await readSignatureSources(repository));
    expect(drift.map((finding) => formatSignatureDrift(finding))).toEqual([]);
  });

  it("preserves an old inbox and refuses to retry after a pre-upgrade permit grant", async () => {
    const database = await installBeforeFork(142);
    const request = randomUUID();
    await database.query("SELECT * FROM workhorse.enqueue_many_v2($1)", [
      JSON.stringify([{ queue: "orders", type: "order", handlerVersion: "blue", payload: {} }]),
    ]);
    const claimed = await database.query(
      `SELECT task_id, fence_token FROM workhorse.claim_many_v3('orders', 'owner', 1, 60000, NULL, '{"order":"blue"}')`,
    );
    const { task_id, fence_token } = claimed.rows[0];
    const owner = [task_id, fence_token];
    await database.query("SELECT * FROM workhorse.sync_budgets_v1('orders', $1, true)", [
      JSON.stringify([{ name: "api", rate: { limit: 1, intervalMs: 60000, burst: 1 } }]),
    ]);
    const grant = await database.query(
      "SELECT status FROM workhorse.checkpoint_permit_v1($1,'owner',$2,'charge',repeat('a',64),'api',1,false)",
      owner,
    );
    expect(grant.rows).toEqual([{ status: "granted" }]);
    const send = await database.query(
      `SELECT status FROM workhorse.send_inbox_signal_v1($1,'workhorse.update','1',$2,'sender','blue')`,
      [task_id, request],
    );
    expect(send.rows).toEqual([{ status: "accepted" }]);
    expect((await migrateSchema(database)).finishedVersion).toBe(WORKHORSE_SCHEMA_VERSION);
    const start = await database.query(
      `SELECT status FROM workhorse.checkpoint_retry_v1($1,'owner',$2,'charge',repeat('a',64),2,100,'start')`,
      owner,
    );
    expect(start.rows).toEqual([{ status: "unsupported" }]);
    await database.query("SELECT workhorse.publish_task_state_v1($1,'owner',$2,'{}')", owner);
    const update = await database.query(
      `SELECT workhorse.request_task_update_v1($1,'blue',$2,'sender','2') AS status`,
      [task_id, request],
    );
    expect(update.rows).toEqual([{ status: "pending" }]);
    const delivery = await database.query(
      `SELECT input FROM workhorse.receive_task_update_v1($1,'owner',$2,'new')`,
      owner,
    );
    expect(delivery.rows).toEqual([{ input: 2 }]);
    const original = await database.query(
      `SELECT payload FROM workhorse.receive_signal_v1($1,'owner',$2,'workhorse.update','old')`,
      owner,
    );
    expect(original.rows).toEqual([{ payload: 1 }]);
  });

  it("continues active versioned and unversioned tasks after a populated upgrade", async () => {
    const database = releaseDatabase.pool;
    await database.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await database.query(await readFile(path.join(repository, "sql/releases/0112.sql"), "utf8"));
    await applySchemaMigrationPlan(database, {
      baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
      currentVersion: 132,
      steps: SCHEMA_MIGRATIONS.filter((step) => step.toVersion <= 132),
      readStep: (file) => readFile(path.join(repository, "sql/migrations", file), "utf8"),
    });
    await database.query("SELECT * FROM workhorse.enqueue_many_v2($1)", [
      JSON.stringify([
        { queue: "pages", type: "pinned", payload: 1, handlerVersion: "blue" },
        { queue: "pages", type: "legacy", payload: 1 },
        { queue: "reports", type: "parent", payload: 1, handlerVersion: "green" },
      ]),
    ]);
    const claim = `SELECT task_id, task_type, fence_token FROM workhorse.claim_many_v3('pages','owner',2,60000,NULL,'{"pinned":"blue"}')`;
    const active = await database.query(claim);
    expect(active.rows).toHaveLength(2);
    const pinned = active.rows.find((task) => task.task_type === "pinned");
    const send = () =>
      database.query(
        "SELECT status FROM workhorse.send_inbox_signal_v1($1,'review','42','key','sender','blue')",
        [pinned.task_id],
      );
    expect((await send()).rows).toEqual([{ status: "accepted" }]);
    const parent = (
      await database.query(
        `SELECT task_id, fence_token FROM workhorse.claim_many_v3('reports','owner',1,60000,NULL,'{"parent":"green"}')`,
      )
    ).rows[0];
    const child = (
      await database.query(
        "SELECT child_task_id FROM workhorse.create_child_v3($1,'owner',$2,'part',$3::jsonb,'estimate')",
        [
          parent.task_id,
          parent.fence_token,
          JSON.stringify({ queue: "parts", type: "part", payload: 1, cancelWithParent: true }),
        ],
      )
    ).rows[0];
    await database.query("SELECT * FROM workhorse.cancel_v1($1,'operator','stop')", [
      parent.task_id,
    ]);
    const pending = async () =>
      (
        await database.query(
          `SELECT edge.child_task_id, edge.join_name, pending.reason FROM workhorse.task_child edge
       JOIN workhorse.pending_child_cancellation pending USING (child_task_id)`,
        )
      ).rows;
    const expected = [
      { child_task_id: child.child_task_id, join_name: "estimate", reason: "stop" },
    ];
    expect(await pending()).toEqual(expected);
    await migrateSchema(database);
    expect(await pending()).toEqual(expected);
    expect((await database.query("SELECT * FROM workhorse.task_continuation")).rows).toEqual([]);
    expect((await send()).rows).toEqual([{ status: "duplicate" }]);
    const lease = [pinned.task_id, pinned.fence_token];
    expect(
      (
        await database.query(
          "SELECT status FROM workhorse.continue_as_new_v1($1,'owner',$2,'2')",
          lease,
        )
      ).rows,
    ).toEqual([{ status: "unsupported" }]);
    expect(
      (
        await database.query(
          "SELECT status, payload FROM workhorse.receive_signal_v1($1,'owner',$2,'review','first')",
          lease,
        )
      ).rows,
    ).toEqual([{ status: "delivered", payload: 42 }]);
    for (const task of active.rows) {
      const result = await database.query(
        "SELECT status FROM workhorse.continue_as_new_v1($1,'owner',$2,'2')",
        [task.task_id, task.fence_token],
      );
      expect(result.rows).toEqual([{ status: "continued" }]);
    }
    expect(
      (
        await database.query(
          "SELECT task_type FROM workhorse.claim_many_v2('pages','old',2,30000,NULL)",
        )
      ).rows,
    ).toEqual([{ task_type: "legacy" }]);
    expect((await database.query(claim)).rows).toMatchObject([{ task_type: "pinned" }]);
  });

  it("keeps prepared 1.3 claims off pinned work after a populated upgrade", async () => {
    const database = releaseDatabase.pool;
    await database.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await database.query(
      await readFile(path.join(repository, "sql", "releases", "0112.sql"), "utf8"),
    );
    const legacy = await database.connect();
    try {
      const claim = {
        name: "legacy-claim",
        text: "SELECT task_id FROM workhorse.claim_many_v2('rollout', 'legacy', 1, 30000, '{ship}')",
      };
      const request = { queue: "rollout", type: "ship", payload: null };
      const pinned = JSON.stringify([
        { ...request, handlerVersion: "blue", priority: 90, budget: "api", budgetCost: 3 },
      ]);
      await expect(
        legacy.query("SELECT * FROM workhorse.enqueue_many_v2($1)", [pinned]),
      ).rejects.toMatchObject({ code: "42883" });
      expect((await legacy.query(claim)).rows).toEqual([]);
      const enqueue = {
        name: "legacy-enqueue",
        text: "SELECT task_id FROM workhorse.enqueue_many_v1($1)",
        values: [
          JSON.stringify([
            { ...request, idempotency: { scope: "test", key: "legacy", ttlMs: 60000 } },
          ]),
        ],
      };
      const original = await legacy.query(enqueue);
      const oldBodies = await legacy.query<{
        definition: string;
      }>(`SELECT pg_get_functiondef(oid) AS definition
        FROM pg_proc WHERE pronamespace = 'workhorse'::regnamespace
        AND proname IN ('fast_claim_v2', 'claim_policy_batch_v2', 'complete_many_and_claim_v2')`);
      await applySchemaMigrationPlan(database, {
        baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
        currentVersion: 124,
        steps: SCHEMA_MIGRATIONS.filter((step) => step.toVersion <= 124),
        readStep: (file) => readFile(path.join(repository, "sql", "migrations", file), "utf8"),
      });
      const evidenceBody = await legacy.query<{ definition: string }>(
        `SELECT pg_get_functiondef('workhorse.claim_policy_batch_v2'::regproc) AS definition`,
      );
      await legacy.query(
        `SELECT * FROM workhorse.sync_budgets_v1('test',
          '[{"name":"api","rate":{"limit":1,"intervalMs":3600000,"burst":3}}]')`,
      );
      await migrateThroughContracts(database);
      await legacy.query(
        evidenceBody.rows[0]!.definition.replace(
          "workhorse.claim_policy_batch_v2(",
          "workhorse.inflight_evidence_v2(",
        ),
      );
      for (const { definition } of oldBodies.rows) {
        await legacy.query(
          definition.replaceAll(
            /workhorse\.(fast_claim_v2|claim_policy_batch_v2|complete_many_and_claim_v2)\(/g,
            "workhorse.inflight_$1(",
          ),
        );
      }
      const routed = await database.query("SELECT task_id FROM workhorse.enqueue_many_v2($1)", [
        pinned,
      ]);
      expect((await legacy.query(enqueue)).rows).toEqual(original.rows);
      expect((await legacy.query(claim)).rows).toEqual(original.rows);
      expect((await legacy.query(claim)).rows).toEqual([]);
      await expect(
        legacy.query(
          "SELECT * FROM workhorse.inflight_claim_policy_batch_v2('rollout','old',1,30000,true,NULL)",
        ),
      ).rejects.toMatchObject({ code: "P1019" });
      await expect(
        legacy.query(
          "SELECT * FROM workhorse.inflight_evidence_v2('rollout','old',1,30000,true,NULL)",
        ),
      ).rejects.toMatchObject({ code: "P1019" });
      const current = await database.query(
        `SELECT task_id FROM workhorse.claim_many_v3('rollout', 'blue', 1, 30000, '{ship}', '{"ship":"blue"}')`,
      );
      expect(current.rows).toEqual(routed.rows);
      const evidence = await database.query(
        `SELECT details->'claim_budget'->'cost' AS cost FROM workhorse.task_event
          WHERE task_id = $1 AND event_type = 'claimed'`,
        [routed.rows[0]!.task_id],
      );
      expect(evidence.rows).toEqual([{ cost: 3 }]);
      await legacy.query(
        "INSERT INTO workhorse.queue_control(queue_name,tier) VALUES ('refill','fast')",
      );
      await legacy.query("SELECT * FROM workhorse.enqueue_many_v1($1)", [
        JSON.stringify([{ ...request, queue: "refill" }]),
      ]);
      const [active] = (
        await legacy.query(
          "SELECT task_id, fence_token FROM workhorse.claim_many_v2('refill','old',1,30000,NULL)",
        )
      ).rows;
      await legacy.query("SELECT * FROM workhorse.enqueue_many_v2($1)", [
        JSON.stringify([{ ...request, queue: "refill", handlerVersion: "blue" }]),
      ]);
      const completion = [[active.task_id], [active.fence_token]];
      await expect(
        legacy.query(
          `SELECT * FROM workhorse.inflight_complete_many_and_claim_v2('old',$1,$2,'{null}','refill',1,30000,NULL)`,
          completion,
        ),
      ).rejects.toMatchObject({ code: "P1019" });
      await legacy.query(
        `SELECT * FROM workhorse.complete_many_and_claim_v2('old',$1,$2,'{null}','refill',1,30000,NULL)`,
        completion,
      );
      expect(
        (
          await legacy.query("SELECT state FROM workhorse.fast_task_outcome WHERE task_id=$1", [
            active.task_id,
          ])
        ).rows,
      ).toEqual([{ state: "succeeded" }]);
      await legacy.query(
        "ALTER INDEX workhorse.task_runtime_versioned_ready_idx RENAME TO original_ready_idx",
      );
      await expect(
        legacy.query(
          "CREATE UNIQUE INDEX CONCURRENTLY task_runtime_versioned_ready_idx ON workhorse.task_runtime (queue_name)",
        ),
      ).rejects.toMatchObject({ code: "23505" });
      const activation = await readFile(
        path.join(repository, "sql/migrations/0128-activate-handler-version-routing.sql"),
        "utf8",
      );
      await legacy.query("BEGIN");
      await expect(legacy.query(activation)).rejects.toMatchObject({
        code: "55000",
        message: expect.stringContaining("task_runtime_versioned_ready_idx is missing or invalid"),
      });
    } finally {
      await legacy.query("ROLLBACK");
      legacy.release();
    }
  });

  it("refuses activation if any routing index is missing", async () => {
    const client = await cleanDatabase.pool.connect();
    try {
      const activation = await readFile(
        path.join(repository, "sql/migrations/0128-activate-handler-version-routing.sql"),
        "utf8",
      );
      for (const tier of ["task_runtime", "fast_task_runtime"]) {
        for (const index of ["versioned_ready", "unversioned_ready", "handler_backlog"]) {
          await client.query("BEGIN");
          await client.query(`ALTER INDEX workhorse.${tier}_${index}_idx RENAME TO missing_index`);
          await expect(client.query(activation)).rejects.toMatchObject({
            code: "55000",
            message: expect.stringContaining(`${tier}_${index}_idx is missing or invalid`),
          });
          await client.query("ROLLBACK");
        }
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  // The first frozen artifact is `0006.sql`, the 0.2.0 clean install and the baseline this release
  // migrates from. Each later release freezes its own, and these tests prove every one of them
  // migrates to a schema byte-identical to a clean installation of the current artifact, on a
  // database populated first. Each artifact has its own test, so one test migrates one release.
  // The time of a test does not grow when a release adds an artifact, and a slow database makes
  // each test wait for one migration only.
  it.each(releasedArtifacts)(
    "migrates the released schema %s to a clean-installation schema and keeps its rows",
    async (release) => {
      const releasedVersion = Number.parseInt(release, 10);
      await releaseDatabase.pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
      await releaseDatabase.pool.query(
        await readFile(path.join(repository, "sql", "releases", release), "utf8"),
      );
      const installed = await releaseDatabase.pool.query<{ version: number }>(
        "SELECT version FROM workhorse.schema_version",
      );
      expect(installed.rows).toEqual([{ version: releasedVersion }]);
      // The lineage the artifact itself recorded, read before anything migrates it. An artifact
      // frozen before the chain was pruned carries versions below the current baseline, which is
      // the history that database really has.
      const installedLineage = await releaseDatabase.pool
        .query<{ version: number }>(
          "SELECT version FROM workhorse.schema_migration ORDER BY version",
        )
        .then((result) => result.rows.map((row) => row.version));
      expect(installedLineage.at(-1)).toBe(releasedVersion);

      // A dump speaks for shape, so the artifact is populated first and every seeded row is
      // compared by value afterwards. A count would pass a migration that rewrote a column.
      await seedReleasedSchema(releaseDatabase.pool);
      const states = await releaseDatabase.pool.query<{ state: string }>(
        `SELECT state FROM workhorse.task_runtime
         UNION SELECT state FROM workhorse.task_outcome ORDER BY state`,
      );
      expect(states.rows.map((row) => row.state)).toEqual([
        "active",
        "blocked",
        "canceled",
        "failed",
        "ready",
        "scheduled",
        "succeeded",
      ]);
      const partitions = await releaseDatabase.pool.query<{ partitions: string }>(
        "SELECT count(DISTINCT tableoid)::text AS partitions FROM workhorse.task_event",
      );
      expect(Number(partitions.rows[0]?.partitions)).toBeGreaterThan(1);
      const seeded = await readSeededRows(releaseDatabase.pool);
      const populated = new Set(
        seeded.filter((table) => table.rows.length > 0).map((table) => table.table),
      );
      // Naming the tables keeps an empty snapshot from passing the comparison below by holding
      // nothing to compare.
      for (const table of [
        "attempt_history",
        "concurrency_policy",
        "task",
        "task_checkpoint",
        "task_child",
        "task_dependency",
        "task_event",
        "task_outcome",
        "task_progress",
        "task_runtime",
        "task_wait",
        "queue_control",
        "queue_purge_request",
        "rate_limit_policy",
        "schedule_definition",
        "schedule_occurrence",
        "worker_registry",
      ])
        expect(populated).toContain(table);

      await migrateThroughContracts(releaseDatabase.pool);

      expect(await readSeededRows(releaseDatabase.pool, seeded)).toEqual(seeded);
      const forkPreview = await releaseDatabase.pool.query(
        `SELECT task.fork_history_tracked, preview.status
           FROM workhorse.task task JOIN workhorse.task_outcome outcome ON outcome.task_id = task.id
           CROSS JOIN LATERAL workhorse.preview_checkpoint_fork_v1(task.id, 'legacy') preview
          WHERE outcome.state = 'failed'`,
      );
      expect(forkPreview.rows).toEqual([
        releasedVersion < 134
          ? { fork_history_tracked: null, status: "unsupported_history" }
          : { fork_history_tracked: true, status: "unverified_checkpoint" },
      ]);
      const wrongQueue = await releaseDatabase.pool.query(`
        SELECT outcome.task_id FROM workhorse.task_outcome outcome
        JOIN workhorse.task task ON task.id = outcome.task_id
        WHERE outcome.queue_name IS DISTINCT FROM task.queue_name`);
      expect(wrongQueue.rows).toEqual([]);
      // The counter migration backfills every blocked row from the edges it summarizes.
      expect(await readDependencyCounterDrift(releaseDatabase.pool)).toEqual([]);
      const counted = await releaseDatabase.pool.query<{ count: number }>(
        `SELECT count(*)::integer AS count
           FROM workhorse.task_runtime WHERE pending_prerequisites > 0`,
      );
      expect(counted.rows[0]?.count).toBeGreaterThan(0);

      expect(await dumpNormalizedSchema(releaseDatabase.databaseUrl)).toBe(
        await dumpNormalizedSchema(cleanDatabase.databaseUrl),
      );
      const versions = await releaseDatabase.pool.query<{ version: number }>(
        "SELECT version FROM workhorse.schema_version",
      );
      expect(versions.rows).toEqual([{ version: WORKHORSE_SCHEMA_VERSION }]);
      const protocols = await releaseDatabase.pool.query<{ version: number }>(
        "SELECT version FROM workhorse.protocol_version ORDER BY version",
      );
      expect(protocols.rows).toEqual([{ version: 5 }]);
      const migrations = await releaseDatabase.pool.query<{ version: number }>(
        "SELECT version FROM workhorse.schema_migration ORDER BY version",
      );
      // The artifact recorded its own lineage when it installed, and every step the run applied
      // appended one row, so the two together are the whole history and nothing is missing between
      // them. The artifact's part may reach below the current baseline, because this release adds
      // to the history a database already has rather than rewriting it.
      expect(migrations.rows.map((row) => row.version)).toEqual([
        ...installedLineage,
        ...Array.from(
          { length: WORKHORSE_SCHEMA_VERSION - releasedVersion },
          (unused, index) => releasedVersion + index + 1,
        ),
      ]);
      // Whatever the artifact carried below it, the supported range is covered end to end.
      expect(releasedVersion).toBeGreaterThanOrEqual(WORKHORSE_SCHEMA_BASELINE_VERSION);
    },
  );

  // A dump proves the migrated functions are defined identically. It says nothing about what they
  // answer on rows a migration rewrote, and an operator read is where a rewritten column shows up
  // as a missing key or a changed type. So both schemas are seeded the same way and the shape of
  // every read is compared, rather than its values, which carry generated identifiers and clocks.
  it("answers the operator reads with the same shape on a migrated schema as on a clean one", async () => {
    const reads = [
      "dashboard_tasks_v1",
      "dashboard_tasks_cursor_v1",
      "dashboard_activity_v1",
      "dashboard_events_v1",
      "dashboard_task_counts_v1",
      "dashboard_task_facets_v1",
      "dashboard_workers_v1",
      "dashboard_system_v1",
    ];

    async function readShapes(): Promise<Record<string, unknown>> {
      const shapes: Record<string, unknown> = {};
      for (const read of reads) {
        const answer = await releaseDatabase.pool.query<{ result: unknown }>(
          `SELECT workhorse.${read}('{}'::jsonb) AS result`,
        );
        shapes[read] = jsonShape(answer.rows[0]!.result);
      }
      return shapes;
    }

    // The newest artifact seeds everything a clean installation seeds, so the two databases differ
    // only in how they reached the current schema.
    const newest = (await readdir(path.join(repository, "sql", "releases")))
      .filter((file) => file.endsWith(".sql"))
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
      .sort()
      .at(-1)!;
    await releaseDatabase.pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await releaseDatabase.pool.query(
      await readFile(path.join(repository, "sql", "releases", newest), "utf8"),
    );
    await seedReleasedSchema(releaseDatabase.pool);
    await migrateThroughContracts(releaseDatabase.pool);
    const migrated = await readShapes();

    await releaseDatabase.pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await releaseDatabase.pool.query(
      await readFile(path.join(repository, "sql", "schema", "current.sql"), "utf8"),
    );
    await seedReleasedSchema(releaseDatabase.pool);

    expect(migrated).toEqual(await readShapes());
    // A read that answered nothing on both schemas would pass the comparison holding nothing.
    expect(Object.values(migrated).filter((shape) => shape === null)).toEqual([]);
  });

  it("resumes the callback migration after a failed concurrent index build", async () => {
    const pool = await installBeforeFork(138);
    await pool.query(`ALTER TABLE workhorse.task_group ADD COLUMN callback_failures smallint,
      ADD COLUMN callback_retry_at timestamptz`);
    await pool.query("SELECT * FROM workhorse.create_task_group_v1('{}', '[]', true)");
    await pool.query("SELECT * FROM workhorse.create_task_group_v1('{}', '[]', true)");
    await expect(
      pool.query(
        "CREATE UNIQUE INDEX CONCURRENTLY task_group_callback_retry_idx ON workhorse.task_group (state)",
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await expect(migrateSchema(pool)).rejects.toMatchObject({
      cause: {
        message: expect.stringContaining(
          "DROP INDEX CONCURRENTLY IF EXISTS workhorse.task_group_callback_retry_idx",
        ),
      },
    });
    expect((await pool.query("SELECT version FROM workhorse.schema_version")).rows).toEqual([
      { version: 138 },
    ]);
    await pool.query("DROP INDEX CONCURRENTLY workhorse.task_group_callback_retry_idx");
    await migrateSchema(pool);
    const index = await pool.query(`SELECT indisvalid, indisready FROM pg_index
      WHERE indexrelid = 'workhorse.task_group_callback_retry_idx'::regclass`);
    expect(index.rows).toEqual([{ indisvalid: true, indisready: true }]);
  });

  it("retries a pre-upgrade callback failure only on operator request", async () => {
    const pool = await installBeforeFork(138);
    const { rows } = await pool.query<{ group_id: string; task_id: string }>(
      `SELECT group_id, task_id FROM workhorse.create_task_group_v1(
        '{"onFailure":{"queue":"notify","type":"done","payload":{},"concurrencyKey":"org"}}',
        '[{"queue":"work","type":"member","payload":{}}]', true)`,
    );
    const { group_id, task_id } = rows[0]!;
    await pool.query("SELECT workhorse.set_queue_tier_v1('notify','fast','operator','change')");
    await pool.query("SELECT workhorse.cancel_v1($1,'operator','stop')", [task_id]);
    await migrateSchema(pool);
    await pool.query("SELECT workhorse.set_queue_tier_v1('notify','full','operator','restore')");
    await pool.query("SELECT * FROM workhorse.tick_v1()");
    const snapshot = () =>
      pool.query("SELECT callbacks FROM workhorse.get_task_group_v1($1)", [group_id]);
    await expect(snapshot()).resolves.toMatchObject({
      rows: [{ callbacks: { on_failure: { taskId: null, failure: { code: "P1007" } } } }],
    });
    const schedule = () =>
      pool.query("SELECT workhorse.retry_task_group_callbacks_v1($1) AS scheduled", [group_id]);
    await expect(schedule()).resolves.toMatchObject({ rows: [{ scheduled: true }] });
    await expect(schedule()).resolves.toMatchObject({ rows: [{ scheduled: false }] });
    await pool.query("SELECT * FROM workhorse.tick_v1()");
    expect((await snapshot()).rows).toEqual([
      { callbacks: { on_failure: { taskId: expect.any(String) } } },
    ]);
  });

  it.each([134, 135, 136, 137, 138])(
    "keeps a checkpoint fork confirmation valid across upgrades from schema %i",
    async (version) => {
      const pool = await installBeforeFork(version);
      const { task_id, fence_token } = await claimForForkGrant(pool, "cursor-upgrade");
      await pool.query(
        "SELECT workhorse.save_checkpoint_v3($1,'worker',$2,'receipt','{}',repeat('a',64))",
        [task_id, fence_token],
      );
      await pool.query("SELECT workhorse.fail_v1($1,'worker',$2,'{}',-1)", [task_id, fence_token]);
      const preview = await pool.query<{ status: string; confirmation: string }>(
        "SELECT status, confirmation FROM workhorse.preview_checkpoint_fork_v1($1,'receipt')",
        [task_id],
      );
      expect(preview.rows[0]?.status).toBe("eligible");

      expect((await migrateSchema(pool)).finishedVersion).toBe(WORKHORSE_SCHEMA_VERSION);
      const fork = await pool.query(
        "SELECT status FROM workhorse.fork_checkpoint_v1($1,'receipt',$2,'operator','repair','retry')",
        [task_id, preview.rows[0]!.confirmation],
      );
      expect(fork.rows).toEqual([{ status: "forked" }]);
    },
  );

  it("requires a barrier grant for an old permit caller after the checkpoint fork upgrade", async () => {
    const pool = await installBeforeFork(133);
    await pool.query(`SELECT * FROM workhorse.sync_budgets_v1('accounts',
        '[{"name":"provider","rate":{"limit":1,"intervalMs":3600000,"burst":1}}]', true)`);
    const { task_id, fence_token } = await claimForForkGrant(pool, "permit");
    await withLegacyForkCaller(pool, async (client, access) => {
      const permit = () =>
        client.query(
          `SELECT status FROM workhorse.checkpoint_permit_v1(
        $1,'worker',$2,'receipt',repeat('a',64),'provider',1,false)`,
          [task_id, fence_token],
        );
      await deniedWrite(client, permit);
      await access.grantBarrierInsert();
      expect((await permit()).rows).toEqual([{ status: "granted" }]);
      const suspend = () =>
        client.query(
          `SELECT status FROM workhorse.checkpoint_permit_v1(
          $1,'worker',$2,'second',repeat('b',64),'provider',1,true)`,
          [task_id, fence_token],
        );
      await access.revokeBarrierInsert();
      await deniedWrite(client, suspend);
      await access.grantBarrierInsert();
      expect((await suspend()).rows).toEqual([{ status: "scheduled" }]);
      return [task_id];
    });
  });

  it("requires a checkpoint fork barrier grant for child and dependency edges", async () => {
    await withLegacyForkCaller(await installBeforeFork(133), async (client, access) => {
      const parent = await claimForForkGrant(client, "parent");
      const child = () =>
        client.query<{ child_task_id: string }>(
          `SELECT child_task_id FROM workhorse.create_child_v2($1, 'worker', $2, 'item',
          '{"queue":"children","type":"item","payload":{}}')`,
          [parent.task_id, parent.fence_token],
        );
      const dependent = () =>
        client.query<{ task_id: string }>("SELECT task_id FROM workhorse.enqueue_many_v1($1)", [
          JSON.stringify([
            { queue: "output", type: "send", payload: {}, prerequisiteTaskId: parent.task_id },
          ]),
        ]);
      await deniedWrite(client, child);
      await deniedWrite(client, dependent);
      await access.grantBarrierInsert();
      const childId = (await child()).rows[0]!.child_task_id;
      const dependentId = (await dependent()).rows[0]!.task_id;
      expect(
        (
          await client.query(
            "SELECT prerequisite_task_id FROM workhorse.task_dependency WHERE dependent_task_id = $1",
            [dependentId],
          )
        ).rows,
      ).toEqual([{ prerequisite_task_id: parent.task_id }]);
      return [parent.task_id, childId, dependentId];
    });
  });

  it("requires checkpoint fork barrier inserts and task ID reads for members and callbacks", async () => {
    await withLegacyForkCaller(await installBeforeFork(133), async (client, access) => {
      const member = () =>
        client.query<{ task_id: string }>(
          `SELECT task_id FROM workhorse.create_task_group_v1('{}',
          '[{"queue":"group","type":"member","payload":{}}]',true)`,
        );
      const callback = async () => {
        const { rows } = await client.query<{ group_id: string }>(
          `SELECT group_id FROM workhorse.create_task_group_v1(
            '{"onFinish":{"queue":"group","type":"done","payload":{}}}', '[]', true)`,
        );
        return (
          await client.query<{
            event_type: string;
            code: string | null;
            message: string | null;
            task_id: string | null;
          }>(
            `SELECT event_type, details->>'code' AS code, details->>'message' AS message, callback.task_id
           FROM workhorse.task_group_event LEFT JOIN workhorse.task_group_callback callback USING (group_id)
           WHERE group_id=$1 AND event_type IN ('callback_failed','callback_enqueued')`,
            [rows[0]!.group_id],
          )
        ).rows[0]!;
      };
      await deniedWrite(client, member);
      expect(await callback()).toMatchObject({
        event_type: "callback_failed",
        code: "42501",
        message: expect.stringContaining("task_fork_barrier"),
        task_id: null,
      });
      await access.grantBarrierInsert();
      await access.revokeTaskRead();
      for (const table of ["task_group_member", "task_group_callback"]) {
        const fireStatementTrigger = () =>
          client.query(`INSERT INTO workhorse.${table} (task_id) SELECT NULL::uuid WHERE false`);
        await deniedWrite(client, fireStatementTrigger, "task");
      }
      await access.grantTaskIdRead();
      const enqueued = await callback();
      expect(enqueued.event_type).toBe("callback_enqueued");
      expect(enqueued.task_id).toBeTypeOf("string");
      return [(await member()).rows[0]!.task_id, enqueued.task_id!];
    });
  });

  it("writes a checkpoint fork barrier on lease release but not a retry on the next attempt", async () => {
    await withLegacyForkCaller(await installBeforeFork(133), async (client, access) => {
      const active = await claimForForkGrant(client, "release");
      const expired = await claimForForkGrant(client, "expired");
      const release = () =>
        client.query("SELECT workhorse.release_owned_v1($1,'worker',$2) AS status", [
          active.task_id,
          active.fence_token,
        ]);
      await deniedWrite(client, release);
      await client.query(
        "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 second' WHERE task_id=$1",
        [expired.task_id],
      );
      expect(
        (await client.query("SELECT workhorse.recover_expired_v1(1,0) AS recovered")).rows,
      ).toEqual([{ recovered: 1 }]);
      expect(
        (await client.query("SELECT task_id, attempt FROM workhorse.claim_v1('expired','retry')"))
          .rows,
      ).toEqual([{ task_id: expired.task_id, attempt: 2 }]);
      await access.grantBarrierInsert();
      expect((await release()).rows).toEqual([{ status: "released" }]);
      return [active.task_id];
    });
  });

  it("preserves inbox reservations, deliveries and continuation receipts across the checkpoint fork upgrade", async () => {
    const database = await installBeforeFork(133);
    const claim = async (queue: string) => {
      const result = await database.query<{ task_id: string; fence_token: string }>(
        `SELECT task_id, fence_token FROM workhorse.claim_many_v3($1,'owner',1,60000,NULL,'{"receipt":"blue"}')`,
        [queue],
      );
      return result.rows[0]!;
    };
    await database.query("SELECT * FROM workhorse.enqueue_many_v2($1)", [
      JSON.stringify(
        ["reserved", "consumed", "chain"].map((queue) => ({
          queue,
          type: "receipt",
          payload: {},
          handlerVersion: "blue",
          maxAttempts: 1,
        })),
      ),
    ]);
    const reserved = await claim("reserved");
    const consumed = await claim("consumed");
    const root = await claim("chain");
    const receive = (task: typeof reserved) =>
      database.query(
        "SELECT status FROM workhorse.receive_signal_v1($1,'owner',$2,'review','first')",
        [task.task_id, task.fence_token],
      );
    expect((await receive(reserved)).rows).toEqual([{ status: "waiting" }]);
    expect(
      (
        await database.query(
          "SELECT status FROM workhorse.send_inbox_signal_v1($1,'review','42','one','sender','blue')",
          [consumed.task_id],
        )
      ).rows,
    ).toEqual([{ status: "accepted" }]);
    expect((await receive(consumed)).rows).toEqual([{ status: "delivered" }]);
    const next = () =>
      database.query("SELECT * FROM workhorse.continue_as_new_v1($1,'owner',$2,'1')", [
        root.task_id,
        root.fence_token,
      ]);
    const continued = await next();
    const successor = await claim("chain");
    expect(continued.rows).toEqual([{ status: "continued", successor_task_id: successor.task_id }]);
    const snapshot = async () => ({
      inbox: (await database.query("SELECT * FROM workhorse.task_signal_inbox ORDER BY task_id"))
        .rows,
      generations: (
        await database.query("SELECT * FROM workhorse.task_continuation ORDER BY generation")
      ).rows,
    });
    const before = await snapshot();
    expect(before.inbox).toHaveLength(2);
    expect(before.generations).toHaveLength(2);
    await migrateSchema(database);
    expect((await next()).rows).toEqual([
      { status: "replayed", successor_task_id: successor.task_id },
    ]);
    for (const task of [consumed, successor]) {
      const lease = [task.task_id, task.fence_token];
      expect(
        (
          await database.query(
            "SELECT status FROM workhorse.save_checkpoint_v3($1,'owner',$2,'receipt','{}',repeat('a',64))",
            lease,
          )
        ).rows,
      ).toEqual([{ status: "saved" }]);
      expect(
        (await database.query("SELECT workhorse.fail_v1($1,'owner',$2,'{}',0) AS state", lease))
          .rows,
      ).toEqual([{ state: "failed" }]);
    }
    for (const task of [root, reserved, consumed, successor]) {
      const status = task === root || task === reserved ? "not_full_failed" : "unsupported_history";
      expect(
        (
          await database.query(
            "SELECT status FROM workhorse.preview_checkpoint_fork_v1($1,'receipt')",
            [task.task_id],
          )
        ).rows,
      ).toEqual([{ status }]);
      expect(
        (
          await database.query(
            "SELECT * FROM workhorse.fork_checkpoint_v1($1,'receipt',repeat('a',64),'operator','repair','retry')",
            [task.task_id],
          )
        ).rows,
      ).toEqual([{ status, target_task_id: null }]);
    }
    expect(
      (
        await database.query(
          "SELECT count(*)::int AS total, count(fork_history_tracked)::int AS tracked FROM workhorse.task",
        )
      ).rows,
    ).toEqual([{ total: 4, tracked: 0 }]);
    expect((await database.query("SELECT FROM workhorse.task_checkpoint_fork")).rows).toEqual([]);
    expect(await snapshot()).toEqual({
      ...before,
      inbox: before.inbox.map((row) => Object.assign({}, row, { is_task_update: false })),
    });
  });

  it.each(["named", "legacy"])(
    "keeps a pending %s child cancellation across the checkpoint fork upgrade",
    async (shape) => {
      const pool = await installBeforeFork(131);
      await pool.query(
        `SELECT * FROM workhorse.enqueue_many_v2('[{"queue":"parent","type":"invoice","payload":{},"handlerVersion":"blue"}]')`,
      );
      const parent = (
        await pool.query(
          `SELECT task_id, fence_token FROM workhorse.claim_many_v3('parent','worker',1,60000,'{invoice}','{"invoice":"blue"}')`,
        )
      ).rows[0];
      const request = {
        queue: "child",
        type: "receipt",
        payload: {},
        maxAttempts: 1,
        cancelWithParent: true,
      };
      const edge = await pool.query(
        shape === "named"
          ? "SELECT child_task_id FROM workhorse.create_child_v3($1,'worker',$2,'charge',$3::jsonb,'estimate')"
          : "SELECT child_task_id FROM workhorse.create_child_v2($1,'worker',$2,'charge',$3::jsonb)",
        [parent.task_id, parent.fence_token, JSON.stringify(request)],
      );
      const child = (
        await pool.query(
          "SELECT task_id, fence_token FROM workhorse.claim_v1('child','worker',60000)",
        )
      ).rows[0];
      expect(child.task_id).toBe(edge.rows[0].child_task_id);
      await pool.query("SELECT * FROM workhorse.cancel_v1($1,'operator','stop')", [parent.task_id]);
      const snapshot = async () =>
        (
          await pool.query(`SELECT pg_relation_filenode('workhorse.task') AS file,
      to_jsonb(edge) AS edge, to_jsonb(pending) AS pending FROM workhorse.task_child edge
      JOIN workhorse.pending_child_cancellation pending USING (child_task_id)`)
        ).rows;
      const before = await snapshot();
      expect(before).toMatchObject([
        {
          edge: { join_name: shape === "named" ? "estimate" : null },
          pending: { child_task_id: child.task_id, reason: "stop" },
        },
      ]);
      await migrateSchema(pool);
      expect(await snapshot()).toEqual(before);
      const owner = [child.task_id, child.fence_token];
      expect(
        (
          await pool.query(
            "SELECT status FROM workhorse.save_checkpoint_v3($1,'worker',$2,'receipt','{}',repeat('a',64))",
            owner,
          )
        ).rows,
      ).toEqual([{ status: "saved" }]);
      expect(
        (await pool.query("SELECT workhorse.fail_v1($1,'worker',$2,'{}',0) AS state", owner)).rows,
      ).toEqual([{ state: "failed" }]);
      for (const [id, status] of [
        [parent.task_id, "not_full_failed"],
        [child.task_id, "unsupported_history"],
      ]) {
        expect(
          (
            await pool.query(
              "SELECT status FROM workhorse.preview_checkpoint_fork_v1($1,'receipt')",
              [id],
            )
          ).rows,
        ).toEqual([{ status }]);
        expect(
          (
            await pool.query(
              "SELECT * FROM workhorse.fork_checkpoint_v1($1,'receipt',repeat('a',64),'operator','repair','retry')",
              [id],
            )
          ).rows,
        ).toEqual([{ status, target_task_id: null }]);
      }
      expect((await pool.query("SELECT fork_history_tracked FROM workhorse.task")).rows).toEqual([
        { fork_history_tracked: null },
        { fork_history_tracked: null },
      ]);
      expect(await snapshot()).toEqual(before);
    },
  );

  it.each([
    [123, "no permit", "before enqueue"],
    [123, "no permit", "after enqueue"],
    [123, "no permit", "after save"],
    [123, "granted", "after failure"],
    [123, "granted", "after grant"],
    [123, "lost reply", "after grant"],
    [128, "no permit", "before enqueue"],
    [128, "no permit", "after enqueue"],
    [128, "no permit", "after save"],
    [128, "granted", "after failure"],
    [128, "granted", "after grant"],
    [128, "lost reply", "after grant"],
    [131, "no permit", "before enqueue"],
    [131, "no permit", "after enqueue"],
    [131, "no permit", "after save"],
    [131, "granted", "after failure"],
    [131, "granted", "after grant"],
    [131, "lost reply", "after grant"],
    [133, "no permit", "before enqueue"],
    [133, "no permit", "after enqueue"],
    [133, "no permit", "after save"],
    [133, "granted", "after failure"],
    [133, "granted", "after grant"],
    [133, "lost reply", "after grant"],
  ] as const)(
    "checks fork eligibility across schema %i (%s, upgrade %s)",
    async (version, permit, upgrade) => {
      const pool = await installBeforeFork(version);
      const tracked = upgrade === "before enqueue";
      if (tracked) await migrateSchema(pool);
      const routed = version >= 128;
      const handlerVersion = routed ? "blue" : undefined;
      await pool.query(
        routed
          ? "SELECT * FROM workhorse.enqueue_many_v2($1)"
          : "SELECT * FROM workhorse.enqueue_many_v1($1)",
        [
          JSON.stringify([
            { queue: "old", type: "receipt", payload: {}, maxAttempts: 1, handlerVersion },
          ]),
        ],
      );
      if (upgrade === "after enqueue") await migrateSchema(pool);
      const claim = await pool.query<{ task_id: string; fence_token: string }>(
        routed
          ? `SELECT task_id, fence_token FROM workhorse.claim_many_v3('old', 'worker', 1, 300000, '{receipt}', '{"receipt":"blue"}')`
          : "SELECT task_id, fence_token FROM workhorse.claim_v1('old', 'worker', 300000)",
      );
      const { task_id, fence_token } = claim.rows[0]!;
      const owner = [task_id, fence_token];
      const bucket = async () =>
        (
          await pool.query(
            "SELECT tokens = 0 AS spent, refilled_at FROM workhorse.budget_bucket WHERE budget_name = 'provider'",
          )
        ).rows;
      let reply: string | undefined;
      if (permit !== "no permit") {
        await pool.query("SELECT * FROM workhorse.sync_budgets_v1('accounts', $1, true)", [
          JSON.stringify([
            { name: "provider", rate: { limit: 1, intervalMs: 86_400_000, burst: 3 } },
          ]),
        ]);
        const grant = `SELECT status FROM workhorse.checkpoint_permit_v1(
        $1, 'worker', $2, $3, repeat('a',64), 'provider', 3, false)`;
        if (permit === "lost reply") {
          await pool.query(grant, [...owner, "other"]);
        } else {
          reply = (await pool.query(grant, [...owner, "receipt"])).rows[0].status;
        }
      }
      expect(reply).toBe(permit === "granted" ? "granted" : undefined);
      const charged = await bucket();
      expect(charged).toMatchObject(permit === "no permit" ? [] : [{ spent: true }]);
      if (upgrade === "after grant") await migrateSchema(pool);
      const saved = await pool.query(
        "SELECT status FROM workhorse.save_checkpoint_v3($1,'worker',$2,'receipt','{}',repeat('a',64))",
        owner,
      );
      expect(saved.rows).toEqual([{ status: "saved" }]);
      if (upgrade === "after save") await migrateSchema(pool);
      const failed = await pool.query(
        "SELECT workhorse.fail_v1($1, 'worker', $2, '{}', 0) AS state",
        owner,
      );
      expect(failed.rows).toEqual([{ state: "failed" }]);
      if (upgrade === "after failure") await migrateSchema(pool);

      const history = await pool.query(
        `SELECT task.fork_history_tracked, task.handler_version, history.outcome, history.attempt, history.fence_token,
              history.worker_id, checkpoint.checkpoint_name, checkpoint.input_fingerprint,
              workhorse.sha256_hex_v1(jsonb_build_array(task.id, checkpoint.checkpoint_name,
                checkpoint.input_fingerprint, history.attempt, history.fence_token,
                history.worker_id, task.budget_name, task.budget_cost,
                task.queue_name, task.task_type, task.handler_version)::text) AS confirmation
         FROM workhorse.task task JOIN workhorse.attempt_history history ON history.task_id = task.id
         JOIN workhorse.task_checkpoint checkpoint USING (task_id, attempt, fence_token, worker_id)`,
      );
      expect(history.rows).toEqual([
        {
          fork_history_tracked: tracked ? true : null,
          handler_version: handlerVersion ?? null,
          outcome: "failed",
          attempt: 1,
          fence_token,
          worker_id: "worker",
          checkpoint_name: "receipt",
          input_fingerprint: "a".repeat(64),
          confirmation: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      ]);
      expect((await pool.query("SELECT task_id FROM workhorse.task_fork_barrier")).rows).toEqual(
        [],
      );
      expect(
        (await pool.query("SELECT task_id FROM workhorse.task_permit_suspension")).rows,
      ).toEqual([]);
      const preview = await pool.query(
        "SELECT * FROM workhorse.preview_checkpoint_fork_v1($1, 'receipt')",
        [task_id],
      );
      const { confirmation, input_fingerprint } = history.rows[0];
      expect(preview.rows).toEqual([
        tracked
          ? { status: "eligible", input_fingerprint, confirmation }
          : { status: "unsupported_history", input_fingerprint: null, confirmation: null },
      ]);
      if (tracked) return;
      const fork = await pool.query(
        "SELECT * FROM workhorse.fork_checkpoint_v1($1, 'receipt', $2, 'operator', 'repair', 'retry')",
        [task_id, confirmation],
      );
      expect(fork.rows).toEqual([{ status: "unsupported_history", target_task_id: null }]);
      expect(await bucket()).toEqual(charged);
      expect((await pool.query("SELECT id FROM workhorse.task")).rows).toEqual([{ id: task_id }]);
      expect((await pool.query("SELECT task_id FROM workhorse.task_runtime")).rows).toEqual([]);
      expect(
        (await pool.query("SELECT owner_task_id FROM workhorse.task_checkpoint_fork")).rows,
      ).toEqual([]);
    },
  );

  it("checks the redrive byte limit for new copies but replays a request from schema 112", async () => {
    const { pool } = releaseDatabase;
    await pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await pool.query(await readFile(path.join(repository, "sql", "releases", "0112.sql"), "utf8"));
    const sources: string[] = [];
    for (const bytes of [256, 257]) {
      const request = {
        queue: "old",
        type: `${"x".repeat(bytes - 3)}界`,
        payload: {},
        maxAttempts: 1,
      };
      await pool.query("SELECT * FROM workhorse.enqueue_many_v1($1)", [JSON.stringify([request])]);
      const claim = await pool.query<{ task_id: string; fence_token: string }>(
        "SELECT task_id, fence_token FROM workhorse.claim_v1('old', 'worker', 30000)",
      );
      const { task_id, fence_token } = claim.rows[0]!;
      await pool.query("SELECT workhorse.fail_v1($1, 'worker', $2, '{}', 0)", [
        task_id,
        fence_token,
      ]);
      sources.push(task_id);
    }
    const page = async (
      dryRun: boolean,
      requestId: string,
      limit = 2,
      reason = "repair",
      type?: string,
    ) =>
      (
        await pool.query<{ status: string; source_task_id: string; target_task_id: string | null }>(
          `SELECT status, source_task_id, target_task_id FROM workhorse.redrive_many_v1(
           $5, $1, $2, 'operator', $4, $3)`,
          [limit, dryRun, requestId, reason, JSON.stringify({ queue: "old", type })],
        )
      ).rows;
    const original = await page(false, "before");
    expect(original.map((row) => row.source_task_id)).toEqual(sources);
    expect(original.every((row) => row.status === "redriven" && row.target_task_id)).toBe(true);
    await migrateThroughContracts(pool);
    const counts = async () =>
      (
        await pool.query(`SELECT
      (SELECT count(*) FROM workhorse.task) AS tasks,
      (SELECT count(*) FROM workhorse.task_redrive) AS records,
      (SELECT count(*) FROM workhorse.task_event) AS events`)
      ).rows;
    const before = await counts();
    expect(await page(true, "before")).toMatchObject([
      { status: "eligible" },
      { status: "eligible" },
    ]);
    expect(await page(false, "before")).toEqual(
      original.map(({ source_task_id, target_task_id }) => ({
        source_task_id,
        target_task_id,
        status: "replayed",
      })),
    );
    expect(await counts()).toEqual(before);
    for (const dryRun of [false, true]) {
      await expect(page(dryRun, "after")).rejects.toMatchObject({
        code: "P0001",
        message: "task type must contain at most 256 UTF-8 bytes",
        detail: expect.stringContaining(sources[1]!),
        hint: expect.stringContaining('"actualBytes": 257'),
      });
      for (const [index, type] of [undefined, `${"x".repeat(254)}界`].entries()) {
        await expect(page(dryRun, "before", 2, "changed", type)).rejects.toMatchObject({
          code: "P1002",
          detail: expect.stringContaining(sources[index]!),
          hint: expect.stringContaining(original[index]!.target_task_id!),
        });
      }
      expect(await counts()).toEqual(before);
    }
    expect(await page(true, "after", 1)).toMatchObject([
      { source_task_id: sources[0], status: "eligible" },
    ]);
    expect(await page(false, "after", 1)).toMatchObject([
      { source_task_id: sources[0], status: "redriven" },
    ]);
  });

  it("keeps pending cancellation and replay from schema 129 when it adds named joins", async () => {
    const database = releaseDatabase.pool;
    await database.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await database.query(
      await readFile(path.join(repository, "sql", "releases", "0112.sql"), "utf8"),
    );
    await applySchemaMigrationPlan(database, {
      baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
      currentVersion: 129,
      steps: SCHEMA_MIGRATIONS.filter((step) => step.toVersion <= 129),
      readStep: (file) => readFile(path.join(repository, "sql", "migrations", file), "utf8"),
    });
    const queues = childReplayQueues("selected");
    const replay: ChildReplayCase = {
      ...queues,
      shape: "set",
      request: { queue: queues.childQueue, type: "calculate", payload: {}, cancelWithParent: true },
    };
    const completed = await createAndCompleteChild(database, replay);
    await database.query("SELECT workhorse.enqueue_v1('parent', 'invoice', '{}')");
    const parent = (
      await database.query(
        "SELECT task_id, fence_token FROM workhorse.claim_v1('parent', 'worker', 60000)",
      )
    ).rows[0];
    const created = await database.query(
      "SELECT child_task_id FROM workhorse.create_child_v2($1, 'worker', $2, 'calculate', $3::jsonb)",
      [parent.task_id, parent.fence_token, JSON.stringify(replay.request)],
    );
    const childId = created.rows[0].child_task_id;
    await database.query("SELECT * FROM workhorse.cancel_v1($1, 'operator', 'stop')", [
      parent.task_id,
    ]);
    const pending = async () =>
      (
        await database.query(
          "SELECT child_task_id, requested_by, reason FROM workhorse.pending_child_cancellation",
        )
      ).rows;
    const expected = [{ child_task_id: childId, requested_by: "operator", reason: "stop" }];
    expect(await pending()).toEqual(expected);
    await migrateThroughContracts(database);
    expect(await pending()).toEqual(expected);
    expect(
      (
        await database.query(
          "SELECT convalidated FROM pg_constraint WHERE conrelid = 'workhorse.task_child'::regclass AND conname = 'task_child_join_shape'",
        )
      ).rows,
    ).toEqual([{ convalidated: true }]);
    expect(
      (
        await database.query(
          "SELECT join_name, cancel_with_parent, request_fingerprint FROM workhorse.task_child WHERE child_task_id = $1",
          [childId],
        )
      ).rows,
    ).toEqual([{ join_name: null, cancel_with_parent: true, request_fingerprint: replay.request }]);
    expect(await replayChild(database, replay, completed)).toMatchObject({ status: "completed" });
    await database.query("SELECT * FROM workhorse.tick_v1(10, 10)");
    expect(await pending()).toEqual([]);
    expect(
      (
        await database.query("SELECT state FROM workhorse.task_outcome WHERE task_id = $1", [
          childId,
        ])
      ).rows,
    ).toEqual([{ state: "canceled" }]);
    await database.query(
      `SELECT * FROM workhorse.enqueue_many_v2('[{"queue":"parent","type":"invoice","payload":{},"handlerVersion":"blue"}]')`,
    );
    const pinned = (
      await database.query(
        `SELECT task_id, fence_token FROM workhorse.claim_many_v3('parent', 'worker', 1, 60000, '{invoice}', '{"invoice":"blue"}')`,
      )
    ).rows[0];
    const named = await database.query(
      "SELECT child_task_id FROM workhorse.create_child_v3($1, 'worker', $2, 'calculate', $3::jsonb, 'estimate')",
      [
        pinned.task_id,
        pinned.fence_token,
        JSON.stringify({ ...replay.request, handlerVersion: "green" }),
      ],
    );
    expect(
      (
        await database.query(
          `SELECT join_name, cancel_with_parent, handler_version FROM workhorse.task_child JOIN workhorse.task ON id = child_task_id WHERE child_task_id = $1`,
          [named.rows[0].child_task_id],
        )
      ).rows,
    ).toEqual([{ join_name: "estimate", cancel_with_parent: true, handler_version: "green" }]);
  });

  it("keeps a released single child or set separate from named joins after upgrade", async () => {
    const database = releaseDatabase.pool;
    await database.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await database.query(
      await readFile(path.join(repository, "sql", "releases", "0112.sql"), "utf8"),
    );
    const cases = [];
    for (const shape of ["single", "set"] as const) {
      const queues = childReplayQueues(shape);
      const replay = {
        shape,
        ...queues,
        request: { queue: queues.childQueue, type: "calculate", payload: {} },
      };
      cases.push({ replay, created: await createAndCompleteChild(database, replay) });
    }
    await migrateThroughContracts(database);
    for (const { replay, created } of cases) {
      const claim = await database.query(
        "SELECT fence_token FROM workhorse.claim_v1($1, 'parent-worker', 60000)",
        [replay.parentQueue],
      );
      const args = [created.parentId, claim.rows[0].fence_token];
      const single = JSON.stringify(replay.request);
      const set = JSON.stringify([{ name: "preferred", request: replay.request }]);
      const named = await database.query(
        `SELECT status FROM workhorse.create_child_v3($1, 'parent-worker', $2, 'preferred', $3::jsonb, 'new')
         UNION ALL SELECT status FROM workhorse.create_children_v3($1, 'parent-worker', $2, $4::jsonb, 'settled', 'new')`,
        [...args, single, set],
      );
      expect(named.rows).toEqual([{ status: "conflict" }, { status: "conflict" }]);
      const old =
        replay.shape === "single"
          ? await database.query(
              "SELECT status FROM workhorse.create_child_v2($1, 'parent-worker', $2, $3, $4::jsonb)",
              [...args, "preferred", single],
            )
          : await database.query(
              "SELECT status FROM workhorse.create_children_v2($1, 'parent-worker', $2, $3::jsonb, 'settled')",
              [...args, set],
            );
      expect(old.rows).toEqual([{ status: "completed" }]);
      expect(
        (
          await database.query(
            "SELECT child_task_id, join_name FROM workhorse.task_child WHERE parent_task_id = $1",
            [created.parentId],
          )
        ).rows,
      ).toEqual([{ child_task_id: created.childId, join_name: null }]);
    }
  });

  // A durable child stores the request as the caller sent it, and a replay compares the same
  // request with it. A child that schema 109 (1.1.0) created must replay to its result after
  // migrations 0111 and 0112, also when its queue gets a default retry policy (ADR 0130). The
  // queue default goes into the child task, not into the stored request.
  it("replays a schema 109 child with a unit budget cost after the queue gets a retry policy", async () => {
    await releaseDatabase.pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await releaseDatabase.pool.query(
      await readFile(path.join(repository, "sql", "releases", "0109.sql"), "utf8"),
    );
    const exponential = {
      type: "exponential",
      initialDelayMs: 1_000,
      multiplier: 2,
      maxDelayMs: 60_000,
    };
    const cases = (["single", "set"] as const).flatMap((shape) =>
      [
        { label: "exponential", policy: exponential },
        { label: "no-policy", policy: null },
      ].map(({ label, policy }) => {
        const queues = childReplayQueues(`release-109-${shape}-${label}`);
        const replay: ChildReplayCase = {
          shape,
          ...queues,
          request: {
            queue: queues.childQueue,
            budget: "provider",
            type: "test",
            payload: {},
            ...(policy === null ? {} : { retryPolicy: policy }),
          },
        };
        return { replay, policy };
      }),
    );
    const created = [];
    for (const { replay } of cases) {
      created.push(await createAndCompleteChild(releaseDatabase.pool, replay));
    }

    await migrateThroughContracts(releaseDatabase.pool);
    const version = await releaseDatabase.pool.query<{ version: number }>(
      "SELECT max(version) AS version FROM workhorse.schema_version",
    );
    expect(version.rows[0]!.version).toBe(WORKHORSE_SCHEMA_VERSION);
    for (const { replay } of cases) {
      await releaseDatabase.pool.query(
        `SELECT workhorse.set_queue_retry_policy_v1(
           $1, '{"type":"fixed","delayMs":5000}'::jsonb, 'operator', 'slow the retries'
         )`,
        [replay.childQueue],
      );
    }

    for (const [index, { replay, policy }] of cases.entries()) {
      const edge = await releaseDatabase.pool.query(
        `SELECT cancel_with_parent, request_fingerprint FROM workhorse.task_child
          WHERE child_task_id = $1`,
        [created[index]!.childId],
      );
      expect(edge.rows).toEqual([
        { cancel_with_parent: false, request_fingerprint: replay.request },
      ]);
      replay.request.budgetCost = policy ? 1 : null;
      const replayed = await replayChild(releaseDatabase.pool, replay, created[index]!);
      expect(replayed).toEqual({
        status: "completed",
        result:
          replay.shape === "single"
            ? { answer: "single" }
            : { status: "succeeded", result: { answer: "set" } },
      });
      await expect(
        storedChildPolicy(releaseDatabase.pool, created[index]!.childId),
      ).resolves.toEqual(policy);
    }
  });

  // The fleet read is the evidence `workhorse schema contract` gates on, and the columns behind it
  // belong to the frozen baseline rather than to a step on top of it. Reintroducing them as a
  // migration would put a schema the minimum accepts back into the "cannot answer" branch, so the
  // baseline is asserted to answer directly.
  it("answers the fleet read on the frozen baseline, with no migration applied", async () => {
    await releaseDatabase.pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await releaseDatabase.pool.query(
      await readFile(path.join(repository, "sql", "releases", "0006.sql"), "utf8"),
    );

    await expect(readWorkerClientProtocols(releaseDatabase.pool)).resolves.toEqual([]);

    await migrateSchema(releaseDatabase.pool);

    await expect(readWorkerClientProtocols(releaseDatabase.pool)).resolves.toEqual([]);
  });

  it("keeps prepared claims and leaves old child waits unattributed until the next claim", async () => {
    const database = await installBeforeInbox();
    const worker = await database.connect();
    try {
      const claim = (queue: string) =>
        worker.query({
          name: "claim-before-inbox",
          text: `SELECT * FROM workhorse.claim_many_v3($1,'owner',1,30000,NULL,'{"invoice":"blue"}')`,
          values: [queue],
        });
      const createParent = async (queue: string) => {
        await worker.query("SELECT * FROM workhorse.enqueue_many_v2($1)", [
          JSON.stringify([{ queue, type: "invoice", payload: {}, handlerVersion: "blue" }]),
        ]);
        const parent = (await claim(queue)).rows[0];
        const child = await worker.query({
          name: "join-before-inbox",
          text: `SELECT * FROM workhorse.create_child_v3($1,'owner',$2,'calculate',$3,'estimate')`,
          values: [
            parent.task_id,
            parent.fence_token,
            JSON.stringify({ queue: "children", type: "calculate", payload: 1 }),
          ],
        });
        expect(child.rows[0].status).toBe("created");
        return parent.task_id;
      };
      const finishChild = async () => {
        const child = (await claim("children")).rows[0];
        const result = await worker.query("SELECT workhorse.complete_v1($1,'owner',$2) AS done", [
          child.task_id,
          child.fence_token,
        ]);
        expect(result.rows).toEqual([{ done: true }]);
      };
      const send = async (id: string, name: string, attempt: number | null) => {
        const result = await worker.query(
          "SELECT status FROM workhorse.send_inbox_signal_v1($1,$2,'1','key','sender','blue')",
          [id, name],
        );
        expect(result.rows).toEqual([{ status: "accepted" }]);
        const events = await worker.query(
          `SELECT attempt FROM workhorse.task_event
            WHERE task_id = $1 AND event_type = 'signal_received' AND details->>'name' = $2`,
          [id, name],
        );
        expect(events.rows).toEqual([{ attempt }]);
      };
      const storage = () =>
        worker.query("SELECT pg_relation_filenode('workhorse.task_runtime') AS storage");
      const released = await createParent("released");
      await finishChild();
      const blocked = await createParent("blocked");
      const before = await storage();
      await migrateSchema(database);
      expect((await storage()).rows).toEqual(before.rows);
      await send(released, "released", null);
      await send(blocked, "blocked", null);
      await finishChild();
      await send(blocked, "released", null);
      for (const [queue, id] of [
        ["released", released],
        ["blocked", blocked],
      ]) {
        expect((await claim(queue)).rows[0]).toMatchObject({ task_id: id, attempt: 1 });
        await send(id, "active", 1);
      }
      const fresh = await createParent("fresh");
      await send(fresh, "blocked", 1);
      await finishChild();
      await send(fresh, "released", 1);
    } finally {
      worker.release();
    }
  });

  it("keeps a legacy signal and a named child with queued cancellation during the inbox upgrade", async () => {
    const database = await installBeforeInbox();
    await database.query(`SELECT * FROM workhorse.enqueue_many_v2(
      '[{"queue":"upgrade","type":"approval","payload":{},"handlerVersion":"inbox-v1"}]')`);
    const claim = await database.query<{ task_id: string; fence_token: string }>(
      `SELECT task_id,fence_token FROM workhorse.claim_many_v3('upgrade','old',1,30000,NULL,'{"approval":"inbox-v1"}')`,
    );
    const { task_id: id, fence_token: fence } = claim.rows[0]!;
    await database.query("SELECT * FROM workhorse.wait_for_signal_v1($1, 'old', $2, 'approval')", [
      id,
      fence,
    ]);
    await database.query(`SELECT * FROM workhorse.enqueue_many_v2(
      '[{"queue":"parents","type":"invoice","payload":{},"handlerVersion":"blue"}]')`);
    const parent = (
      await database.query(
        `SELECT task_id,fence_token FROM workhorse.claim_many_v3('parents','owner',1,30000,NULL,'{"invoice":"blue"}')`,
      )
    ).rows[0];
    const request = {
      queue: "children",
      type: "calculate",
      payload: 1,
      handlerVersion: "green",
      cancelWithParent: true,
    };
    const child = (
      await database.query(
        "SELECT child_task_id FROM workhorse.create_child_v3($1,'owner',$2,'calculate',$3::jsonb,'estimate')",
        [parent.task_id, parent.fence_token, JSON.stringify(request)],
      )
    ).rows[0].child_task_id;
    await database.query("SELECT * FROM workhorse.cancel_v1($1)", [parent.task_id]);
    await migrateSchema(database);
    expect(
      (
        await database.query(
          `SELECT edge.join_name, edge.request_fingerprint, edge.cancel_with_parent, runtime.handler_route
         FROM workhorse.task_child edge JOIN workhorse.pending_child_cancellation USING (child_task_id)
         JOIN workhorse.task_runtime runtime ON runtime.task_id = edge.child_task_id
        WHERE edge.child_task_id = $1`,
          [child],
        )
      ).rows,
    ).toEqual([
      {
        join_name: "estimate",
        request_fingerprint: request,
        cancel_with_parent: true,
        handler_route: ["calculate", "green"],
      },
    ]);
    const send = () =>
      database.query(
        "SELECT status FROM workhorse.send_inbox_signal_v1($1,'review','1','key','sender','green')",
        [child],
      );
    expect((await send()).rows).toEqual([{ status: "accepted" }]);
    await database.query("SELECT workhorse.deliver_child_cancellations_internal_v1(32)");
    expect((await send()).rows).toEqual([{ status: "stale" }]);
    expect(
      (
        await database.query(
          "SELECT status FROM workhorse.send_inbox_signal_v1($1,'other','1','key','sender','inbox-v1')",
          [id],
        )
      ).rows,
    ).toEqual([{ status: "accepted" }]);
    expect(
      (
        await database.query(
          "SELECT status FROM workhorse.send_inbox_signal_v1($1,'approval','1','key','sender','inbox-v1')",
          [id],
        )
      ).rows,
    ).toEqual([{ status: "stale" }]);
    expect(
      (
        await database.query(
          "SELECT status FROM workhorse.send_signal_v2($1,'approval','1','key','sender')",
          [id],
        )
      ).rows,
    ).toEqual([{ status: "delivered" }]);
  });

  it("carries the row retention budget and its override to the terminal cleanup backlog budget", async () => {
    // Schema 63 judged terminal-cleanup-backlog by row_retention_lag_ms, so migration 0065 starts
    // the new budget from it and keeps an operator's override of it.
    await releaseDatabase.pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await releaseDatabase.pool.query(
      await readFile(path.join(repository, "sql", "releases", "0052.sql"), "utf8"),
    );
    await applySchemaMigrationPlan(releaseDatabase.pool, {
      baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
      currentVersion: 63,
      steps: SCHEMA_MIGRATIONS.filter((step) => step.toVersion <= 63),
      readStep: (file) => readFile(path.join(repository, "sql", "migrations", file), "utf8"),
    });
    await releaseDatabase.pool.query(
      "SELECT workhorse.sync_queue_health_policy_v1(10000, 1800000, 10800000, 172800000, 2)",
    );
    await releaseDatabase.pool.query(
      `SELECT workhorse.override_queue_health_policy_v1('{"row_retention_lag_ms": 7200000}')`,
    );

    await migrateSchema(releaseDatabase.pool);

    const policy = async () =>
      (
        await releaseDatabase.pool.query<{
          terminal_cleanup_backlog_ms: number;
          application_terminal_cleanup_backlog_ms: number;
          operator_overrides: string[];
        }>(
          `SELECT terminal_cleanup_backlog_ms, application_terminal_cleanup_backlog_ms,
                  operator_overrides
             FROM workhorse.get_queue_health_policy_v1()`,
        )
      ).rows[0];
    expect(await policy()).toEqual({
      terminal_cleanup_backlog_ms: 7_200_000,
      application_terminal_cleanup_backlog_ms: 10_800_000,
      operator_overrides: ["row_retention_lag_ms", "terminal_cleanup_backlog_ms"],
    });

    // From then on the two are independent: reverting row retention keeps the backlog override.
    await releaseDatabase.pool.query(
      "SELECT workhorse.revert_queue_health_policy_v1(ARRAY['row_retention_lag_ms'])",
    );
    expect(await policy()).toEqual({
      terminal_cleanup_backlog_ms: 7_200_000,
      application_terminal_cleanup_backlog_ms: 10_800_000,
      operator_overrides: ["terminal_cleanup_backlog_ms"],
    });
  });

  it("moves the counts of existing task groups into counter shards", async () => {
    // Schema 65 counts each group on its row. Migration 0067 counts the membership rows into 32
    // shard rows for each group (ADR 0096), and keeps the counts on the row only for a finished
    // group.
    const db = releaseDatabase.pool;
    await db.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
    await db.query(await readFile(path.join(repository, "sql", "releases", "0064.sql"), "utf8"));
    await applySchemaMigrationPlan(db, {
      baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
      currentVersion: 65,
      steps: SCHEMA_MIGRATIONS.filter((step) => step.toVersion <= 65),
      readStep: (file) => readFile(path.join(repository, "sql", "migrations", file), "utf8"),
    });
    const create = async (count: number, seal: boolean) => {
      const rows = (
        await db.query<{ group_id: string; task_id: string | null }>(
          "SELECT group_id, task_id FROM workhorse.create_task_group_v1('{}', $1, $2) ORDER BY ordinal",
          [taskGroupRequests(count), seal],
        )
      ).rows;
      return { id: rows[0]!.group_id, tasks: rows.map((row) => row.task_id!) };
    };
    const cancel = (taskIds: readonly string[]) =>
      Promise.all(
        taskIds.map((id) => db.query("SELECT workhorse.cancel_v1($1, 'test', 'stop')", [id])),
      );

    // Positions 1 and 33 select shard 0, and position 2 selects shard 1.
    const sealed = await create(40, true);
    await cancel([sealed.tasks[0]!, sealed.tasks[32]!, sealed.tasks[1]!]);
    const finished = await create(2, true);
    await cancel(finished.tasks);
    // A lost count: the member has an outcome row, but the group never counted it.
    const lost = await create(1, false);
    await cancel(lost.tasks);
    await db.query(
      "UPDATE workhorse.task_group_member SET outcome = NULL, counted_at = NULL WHERE group_id = $1",
      [lost.id],
    );
    await db.query("UPDATE workhorse.task_group SET canceled_count = 0 WHERE id = $1", [lost.id]);

    await migrateSchema(db);

    const shards = async (groupId: string) =>
      (
        await db.query<{ shard: number; total: number; canceled: number }>(
          `SELECT shard, total_count AS total, canceled_count AS canceled
             FROM workhorse.task_group_shard WHERE group_id = $1 ORDER BY shard`,
          [groupId],
        )
      ).rows;
    const row = async (groupId: string) =>
      (
        await db.query(
          `SELECT state, shard_count, pending_shard_count, total_count, canceled_count
             FROM workhorse.task_group WHERE id = $1`,
          [groupId],
        )
      ).rows[0];
    const snapshot = async (groupId: string) =>
      (
        await db.query("SELECT total, canceled, pending FROM workhorse.get_task_group_v1($1)", [
          groupId,
        ])
      ).rows[0];

    const sealedShards = await shards(sealed.id);
    expect(sealedShards).toHaveLength(32);
    expect(sealedShards.slice(0, 3)).toEqual([
      { shard: 0, total: 2, canceled: 2 },
      { shard: 1, total: 2, canceled: 1 },
      { shard: 2, total: 2, canceled: 0 },
    ]);
    expect(await row(sealed.id)).toEqual({
      state: "sealed",
      shard_count: 32,
      pending_shard_count: 31,
      total_count: 0,
      canceled_count: 0,
    });
    expect(await snapshot(sealed.id)).toEqual({ total: 40, canceled: 3, pending: 37 });
    expect(await row(finished.id)).toMatchObject({
      state: "finished",
      pending_shard_count: 0,
      total_count: 2,
      canceled_count: 2,
    });
    expect(await snapshot(finished.id)).toEqual({ total: 2, canceled: 2, pending: 0 });

    // The migration moves counts and does not repair drift. The drift listing reports the group.
    expect(await row(lost.id)).toMatchObject({ state: "open", pending_shard_count: 1 });
    const drift = await db.query<{ group_id: string; recorded_canceled: number; canceled: number }>(
      "SELECT group_id, recorded_canceled, canceled FROM workhorse.list_task_group_drift_v1(100)",
    );
    expect(drift.rows).toEqual([{ group_id: lost.id, recorded_canceled: 0, canceled: 1 }]);

    // The shard functions continue the migrated groups.
    await cancel(sealed.tasks.slice(2).filter((id) => id !== sealed.tasks[32]));
    expect(await row(sealed.id)).toMatchObject({
      state: "finished",
      pending_shard_count: 0,
      total_count: 40,
      canceled_count: 40,
    });
  });

  it("satisfies the SQL protocol fixtures on the pre-release baseline", async () => {
    const report = await verifySqlProtocolFixtures(cleanDatabase.pool, repository);
    expect(report.coverage).toEqual(
      new Set(
        report.manifest.coverage.filter(
          (capability) => !report.manifest.runtimeCoverage.includes(capability),
        ),
      ),
    );
  });

  // The contract-step machinery is exercised against the installed schema itself: the refusal
  // gate reads workhorse.worker_registry, which only the real baseline carries. Every test leaves
  // schema_version at 1 and an empty registry behind for the next one.
  describe("contract steps", () => {
    // A two-step chain whose second step is a contract step, so one forward run can stop before
    // it and one contract run can apply it.
    const stopPlan = {
      baselineVersion: 1,
      currentVersion: 3,
      steps: [
        {
          fromVersion: 1,
          toVersion: 2,
          file: "0002-add-probe.sql",
          description: "add probe table",
          kind: "additive" as const,
        },
        {
          fromVersion: 2,
          toVersion: 3,
          file: "0003-retire-probe.sql",
          description: "drop the probe table",
          kind: "contract" as const,
          retiresProtocolVersions: [1],
        },
      ],
      readStep: (file: string) =>
        Promise.resolve(
          file === "0002-add-probe.sql"
            ? '-- workhorse-migration: {"kind":"additive"}\nCREATE TABLE workhorse.contract_probe (id integer);'
            : '-- workhorse-migration: {"kind":"contract","retiresProtocolVersions":[1]}\nDROP TABLE workhorse.contract_probe;',
        ),
    };

    it("stops a forward migration before a contract step and reports it", async () => {
      try {
        const result = await applySchemaMigrationPlan(contractDatabase.pool, stopPlan);

        expect(result.finishedVersion).toBe(2);
        expect(result.contractStop?.file).toBe("0003-retire-probe.sql");
        const state = await contractDatabase.pool.query<{ version: number; probe: string | null }>(
          `SELECT version, to_regclass('workhorse.contract_probe')::text AS probe
             FROM workhorse.schema_version`,
        );
        // The additive step committed and the contract step never ran.
        expect(state.rows).toEqual([{ version: 2, probe: "contract_probe" }]);
      } finally {
        await contractDatabase.pool.query("DROP TABLE IF EXISTS workhorse.contract_probe");
        await contractDatabase.pool.query(
          "DELETE FROM workhorse.schema_migration WHERE version > 1",
        );
        await setSchemaVersion(1);
      }
    });

    it("applies exactly one pending contract step once confirmed", async () => {
      try {
        await applySchemaMigrationPlan(contractDatabase.pool, stopPlan);

        const outcome = await planSchemaContract(contractDatabase.pool, stopPlan, {
          confirmed: true,
        });

        expect(outcome.kind).toBe("applied");
        if (outcome.kind !== "applied") throw new Error("expected the contract step to be applied");
        expect(outcome.step.file).toBe("0003-retire-probe.sql");
        const state = await contractDatabase.pool.query<{
          version: number;
          probe: string | null;
          recorded: string | null;
        }>(
          `SELECT version, to_regclass('workhorse.contract_probe')::text AS probe,
                  (SELECT description FROM workhorse.schema_migration WHERE version = 3) AS recorded
             FROM workhorse.schema_version`,
        );
        expect(state.rows).toEqual([{ version: 3, probe: null, recorded: "drop the probe table" }]);
      } finally {
        await contractDatabase.pool.query("DROP TABLE IF EXISTS workhorse.contract_probe");
        await contractDatabase.pool.query(
          "DELETE FROM workhorse.schema_migration WHERE version > 1",
        );
        await setSchemaVersion(1);
      }
    });

    it("refuses an unconfirmed contract step, naming the workers it would stop", async () => {
      const retiring = `contract-live-${randomUUID()}`;
      const surviving = `contract-surviving-${randomUUID()}`;
      const lapsed = `contract-lapsed-${randomUUID()}`;
      const plan = {
        baselineVersion: 1,
        currentVersion: 2,
        steps: [
          {
            fromVersion: 1,
            toVersion: 2,
            file: "0002-retire-v1.sql",
            description: "retire protocol v1",
            kind: "contract" as const,
            retiresProtocolVersions: [1],
          },
        ],
        readStep: () =>
          Promise.resolve(
            '-- workhorse-migration: {"kind":"contract","retiresProtocolVersions":[1]}\nDELETE FROM workhorse.protocol_version WHERE version = 1;',
          ),
      };
      try {
        await registerContractWorker(retiring, 1);
        await registerContractWorker(surviving, 2);
        await registerContractWorker(lapsed, 1);
        await contractDatabase.pool.query(
          `UPDATE workhorse.worker_registry
              SET last_heartbeat_at = clock_timestamp() - interval '1 hour'
            WHERE worker_id = $1`,
          [lapsed],
        );

        const outcome = await planSchemaContract(contractDatabase.pool, plan);

        expect(outcome.kind).toBe("unconfirmed");
        if (outcome.kind !== "unconfirmed") {
          throw new Error("expected the contract step to be refused");
        }
        // The live worker on the retiring protocol is named; the one outside its lease and the
        // one on a surviving protocol are not.
        expect(outcome.workers.map((worker) => worker.workerId)).toEqual([retiring]);
        expect(
          await contractDatabase.pool
            .query<{ version: number }>("SELECT version FROM workhorse.schema_version")
            .then((result) => result.rows[0]?.version),
        ).toBe(1);
      } finally {
        for (const workerId of [retiring, surviving, lapsed]) {
          await deregisterContractWorker(workerId);
        }
      }
    });

    it("applies a contract step past live workers once confirmed", async () => {
      const retiring = `contract-live-${randomUUID()}`;
      const plan = {
        baselineVersion: 1,
        currentVersion: 2,
        steps: [
          {
            fromVersion: 1,
            toVersion: 2,
            file: "0002-retire-v1.sql",
            description: "retire protocol v1",
            kind: "contract" as const,
            retiresProtocolVersions: [1],
          },
        ],
        readStep: () =>
          Promise.resolve(
            '-- workhorse-migration: {"kind":"contract","retiresProtocolVersions":[1]}\nDELETE FROM workhorse.protocol_version WHERE version = 1;',
          ),
      };
      try {
        await registerContractWorker(retiring, 1);

        const outcome = await planSchemaContract(contractDatabase.pool, plan, {
          confirmed: true,
        });

        expect(outcome.kind).toBe("applied");
        if (outcome.kind !== "applied") {
          throw new Error("expected the contract step to be applied");
        }
        // The workers the step was applied past are still reported, not silently ignored.
        expect(outcome.workers.map((worker) => worker.workerId)).toEqual([retiring]);
      } finally {
        await deregisterContractWorker(retiring);
        await contractDatabase.pool.query(
          "INSERT INTO workhorse.protocol_version (version) VALUES (1) ON CONFLICT DO NOTHING",
        );
        await contractDatabase.pool.query(
          "DELETE FROM workhorse.schema_migration WHERE version > 1",
        );
        await setSchemaVersion(1);
      }
    });

    it("rolls a failed contract step back atomically", async () => {
      const plan = {
        baselineVersion: 1,
        currentVersion: 2,
        steps: [
          {
            fromVersion: 1,
            toVersion: 2,
            file: "0002-broken.sql",
            description: "broken contract step",
            kind: "contract" as const,
            retiresProtocolVersions: [1],
          },
        ],
        readStep: () =>
          Promise.resolve(
            '-- workhorse-migration: {"kind":"contract","retiresProtocolVersions":[1]}\nCREATE TABLE workhorse.contract_leak (id integer);\nSELECT 1 / 0;',
          ),
      };

      await expect(
        planSchemaContract(contractDatabase.pool, plan, { confirmed: true }),
      ).rejects.toThrow("Workhorse migration 0002-broken.sql failed and was rolled back");

      const state = await contractDatabase.pool.query<{ version: number; leaked: string | null }>(
        `SELECT version, to_regclass('workhorse.contract_leak')::text AS leaked
           FROM workhorse.schema_version`,
      );
      expect(state.rows).toEqual([{ version: 1, leaked: null }]);
    });

    it("requires a migration file's own declaration to match its SCHEMA_MIGRATIONS entry", async () => {
      const undeclared = {
        baselineVersion: 1,
        currentVersion: 2,
        steps: [
          {
            fromVersion: 1,
            toVersion: 2,
            file: "0002-undeclared.sql",
            description: "undeclared",
            kind: "additive" as const,
          },
        ],
        readStep: () => Promise.resolve("SELECT 1;"),
      };
      await expect(applySchemaMigrationPlan(contractDatabase.pool, undeclared)).rejects.toThrow(
        "must open with a '-- workhorse-migration:",
      );

      const mislabeled = {
        baselineVersion: 1,
        currentVersion: 2,
        steps: [
          {
            fromVersion: 1,
            toVersion: 2,
            file: "0002-mislabeled.sql",
            description: "mislabeled",
            kind: "additive" as const,
          },
        ],
        readStep: () =>
          Promise.resolve(
            '-- workhorse-migration: {"kind":"contract","retiresProtocolVersions":[1]}\nSELECT 1;',
          ),
      };
      await expect(applySchemaMigrationPlan(contractDatabase.pool, mislabeled)).rejects.toThrow(
        'declares "contract" but SCHEMA_MIGRATIONS says "additive"',
      );
    });
  });

  // A non-transactional step exists for the statements PostgreSQL refuses to run inside a
  // transaction block. It runs against the installed schema, on real tables, because the point is
  // what the lock does to a table that carries rows rather than what the runner believes.
  describe("non-transactional steps", () => {
    afterEach(async () => {
      await concurrentDatabase.pool.query(`DROP INDEX IF EXISTS workhorse.${probeIndex}`);
      await concurrentDatabase.pool.query("DROP TABLE IF EXISTS workhorse.concurrent_probe");
      await concurrentDatabase.pool.query(
        `DELETE FROM workhorse.schema_migration WHERE version > ${WORKHORSE_SCHEMA_VERSION}`,
      );
      await concurrentDatabase.pool.query(
        `UPDATE workhorse.schema_version SET version = ${WORKHORSE_SCHEMA_VERSION}`,
      );
    });

    it("runs CREATE INDEX CONCURRENTLY and records the step", async () => {
      await applySchemaMigrationPlan(
        concurrentDatabase.pool,
        probeStep(concurrentBody, "nontransactional"),
        WORKHORSE_SCHEMA_VERSION,
      );

      // An index that exists but is invalid is what a half-finished concurrent build leaves, so
      // validity is the assertion rather than existence.
      const index = await concurrentDatabase.pool.query<{ valid: boolean }>(
        `SELECT indisvalid AS valid FROM pg_index
          WHERE indexrelid = 'workhorse.${probeIndex}'::regclass`,
      );
      expect(index.rows).toEqual([{ valid: true }]);

      const recorded = await concurrentDatabase.pool.query<{
        version: number;
        description: string;
      }>(
        `SELECT version, description FROM workhorse.schema_migration
          WHERE version = ${WORKHORSE_SCHEMA_VERSION + 1}`,
      );
      expect(recorded.rows).toEqual([
        { version: WORKHORSE_SCHEMA_VERSION + 1, description: "concurrent probe" },
      ]);
      const version = await concurrentDatabase.pool.query<{ version: number }>(
        "SELECT version FROM workhorse.schema_version",
      );
      expect(version.rows).toEqual([{ version: WORKHORSE_SCHEMA_VERSION + 1 }]);
    });

    it("cannot run the same body as a transactional step", async () => {
      // This is why the class exists: inside the runner's transaction PostgreSQL refuses the
      // statement outright, so an availability-preserving index build had no way to ship.
      await expect(
        applySchemaMigrationPlan(
          concurrentDatabase.pool,
          probeStep(concurrentBody.replace(',"execution":"nontransactional"', "")),
          WORKHORSE_SCHEMA_VERSION,
        ),
      ).rejects.toThrow("failed and was rolled back");

      const index = await concurrentDatabase.pool.query(
        `SELECT to_regclass('workhorse.${probeIndex}') AS present`,
      );
      expect(index.rows).toEqual([{ present: null }]);
    });

    it("leaves the statements it already ran behind, and says so", async () => {
      await expect(
        applySchemaMigrationPlan(
          concurrentDatabase.pool,
          probeStep(
            `-- workhorse-migration: {"kind":"additive","execution":"nontransactional"}
CREATE TABLE IF NOT EXISTS workhorse.concurrent_probe (id integer);
SELECT 1 / 0;`,
            "nontransactional",
          ),
          WORKHORSE_SCHEMA_VERSION,
        ),
      ).rejects.toThrow("failed part-way and rolled nothing back");

      const state = await concurrentDatabase.pool.query<{ version: number; kept: string | null }>(
        `SELECT version, to_regclass('workhorse.concurrent_probe')::text AS kept
           FROM workhorse.schema_version`,
      );
      expect(state.rows).toEqual([{ version: WORKHORSE_SCHEMA_VERSION, kept: "concurrent_probe" }]);
    });

    it("refuses a body whose execution disagrees with its SCHEMA_MIGRATIONS entry", async () => {
      await expect(
        applySchemaMigrationPlan(
          concurrentDatabase.pool,
          probeStep(concurrentBody),
          WORKHORSE_SCHEMA_VERSION,
        ),
      ).rejects.toThrow(
        'declares "nontransactional" execution but SCHEMA_MIGRATIONS says "transactional"',
      );
    });

    it.each([
      ["END", "END;"],
      ["END TRANSACTION", "END TRANSACTION;"],
      ["ABORT", "ABORT;"],
      ["PREPARE TRANSACTION", "PREPARE TRANSACTION 'x';"],
    ])("rejects a body that manages the transaction with %s", async (unused, statement) => {
      await expect(
        applySchemaMigrationPlan(
          concurrentDatabase.pool,
          probeStep(`-- workhorse-migration: {"kind":"additive"}\n${statement}\nSELECT 1;`),
          WORKHORSE_SCHEMA_VERSION,
        ),
      ).rejects.toThrow("must not contain transaction control statements");
    });

    it("leaves a plpgsql body that ends its own blocks alone", async () => {
      // END closes a plpgsql block as well as a transaction, and the widened check must not read
      // the one as the other.
      await applySchemaMigrationPlan(
        concurrentDatabase.pool,
        probeStep(`-- workhorse-migration: {"kind":"additive"}
CREATE OR REPLACE FUNCTION workhorse.concurrent_probe_v1() RETURNS integer
LANGUAGE plpgsql AS $body$
BEGIN
  RETURN 1;
END
$body$;
DROP FUNCTION workhorse.concurrent_probe_v1();`),
        WORKHORSE_SCHEMA_VERSION,
      );

      const version = await concurrentDatabase.pool.query<{ version: number }>(
        "SELECT version FROM workhorse.schema_version",
      );
      expect(version.rows).toEqual([{ version: WORKHORSE_SCHEMA_VERSION + 1 }]);
    });
  });

  // Migration 0102 builds task_runtime_active_queue_shard_idx outside a transaction (SM-1991). A
  // failed build leaves an invalid index, and the step must then stop instead of recording success.
  describe("the admission shard index step", () => {
    const shardIndex = "task_runtime_active_queue_shard_idx";
    const indexStep = SCHEMA_MIGRATIONS.find((step) => step.toVersion === 101)!;
    const indexPlan = {
      baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
      currentVersion: indexStep.toVersion,
      steps: [indexStep],
      readStep: (file: string) =>
        readFile(path.join(repository, "sql", "migrations", file), "utf8"),
    };

    /** Puts the database at version 100, as a database where the step did not run yet. */
    async function rewindStep(options: { dropIndex: boolean }): Promise<void> {
      if (options.dropIndex)
        await concurrentDatabase.pool.query(`DROP INDEX IF EXISTS workhorse.${shardIndex}`);
      await concurrentDatabase.pool.query(
        "DELETE FROM workhorse.schema_migration WHERE version = 101",
      );
      await concurrentDatabase.pool.query("UPDATE workhorse.schema_version SET version = 100");
    }

    async function indexState(): Promise<{ version: number; valid: boolean | null }> {
      const result = await concurrentDatabase.pool.query<{
        version: number;
        valid: boolean | null;
      }>(
        `SELECT (SELECT version FROM workhorse.schema_version) AS version,
                (SELECT indisvalid FROM pg_index
                  WHERE indexrelid = to_regclass('workhorse.${shardIndex}')) AS valid`,
      );
      return result.rows[0]!;
    }

    /**
     * Leaves an invalid index under the name of the step. A unique build over two leases of the
     * same shard fails part-way, as a canceled build does.
     */
    async function leaveInvalidIndex(): Promise<void> {
      await concurrentDatabase.pool.query(
        `INSERT INTO workhorse.task(id, queue_name, task_type, payload, max_attempts)
         SELECT md5('shard-index-step' || i)::uuid, 'shard-index-step', 'index.step', '{}', 3
           FROM generate_series(1, 2) AS series(i)`,
      );
      await concurrentDatabase.pool.query(
        `INSERT INTO workhorse.task_runtime(
           task_id, queue_name, state, run_at, current_attempt, fence_token, worker_id,
           acquired_at, heartbeat_at, expires_at, attempt_started_at, admission_shard
         )
         SELECT md5('shard-index-step' || i)::uuid, 'shard-index-step', 'active',
                clock_timestamp(), 1, 1, 'index-worker', clock_timestamp(), clock_timestamp(),
                clock_timestamp() + interval '1 hour', clock_timestamp(), 2
           FROM generate_series(1, 2) AS series(i)`,
      );
      await expect(
        concurrentDatabase.pool.query(
          `CREATE UNIQUE INDEX CONCURRENTLY ${shardIndex}
             ON workhorse.task_runtime (queue_name, admission_shard) WHERE state = 'active'`,
        ),
      ).rejects.toThrow("could not create unique index");
    }

    afterEach(async () => {
      await concurrentDatabase.pool.query(
        "DELETE FROM workhorse.task WHERE queue_name = 'shard-index-step'",
      );
      if ((await indexState()).valid !== true) {
        await concurrentDatabase.pool.query(`DROP INDEX IF EXISTS workhorse.${shardIndex}`);
        await concurrentDatabase.pool.query(
          `CREATE INDEX ${shardIndex} ON workhorse.task_runtime (queue_name, admission_shard)
            WHERE state = 'active'`,
        );
      }
      await concurrentDatabase.pool.query(
        `INSERT INTO workhorse.schema_migration(version, description) VALUES (101, $1)
         ON CONFLICT DO NOTHING`,
        [indexStep.description],
      );
      await concurrentDatabase.pool.query("UPDATE workhorse.schema_version SET version = 101");
    });

    it("builds a valid index on a database at version 100", async () => {
      await rewindStep({ dropIndex: true });

      await applySchemaMigrationPlan(concurrentDatabase.pool, indexPlan, 100);

      expect(await indexState()).toEqual({ version: 101, valid: true });
    });

    it("runs again when the index is already in place", async () => {
      // A peer migrator or an operator built the index, and this run did not record the step.
      await rewindStep({ dropIndex: false });

      await applySchemaMigrationPlan(concurrentDatabase.pool, indexPlan, 100);

      expect(await indexState()).toEqual({ version: 101, valid: true });
    });

    it("stops at an invalid index of a failed build, and builds it after the drop", async () => {
      await rewindStep({ dropIndex: true });
      await leaveInvalidIndex();
      expect(await indexState()).toEqual({ version: 100, valid: false });

      const failure = await applySchemaMigrationPlan(concurrentDatabase.pool, indexPlan, 100).then(
        () => null,
        (error: unknown) => error,
      );
      if (!(failure instanceof Error)) throw new TypeError("expected the step to fail");
      expect(failure.message).toContain("failed part-way");
      expect(String(failure.cause)).toContain(
        `Run DROP INDEX CONCURRENTLY IF EXISTS workhorse.${shardIndex}, then run the migration again.`,
      );
      expect(await indexState()).toEqual({ version: 100, valid: false });

      await concurrentDatabase.pool.query(
        `DROP INDEX CONCURRENTLY IF EXISTS workhorse.${shardIndex}`,
      );
      await applySchemaMigrationPlan(concurrentDatabase.pool, indexPlan, 100);

      expect(await indexState()).toEqual({ version: 101, valid: true });
    });

    it("does not record the step when a failed peer build leaves the index after the first check", async () => {
      await rewindStep({ dropIndex: true });
      // A peer migrator passes the first check too, starts its build, and fails. This migrator
      // then reaches its own build, and IF NOT EXISTS skips it because the name is taken.
      const peerFailsFirst: Queryable = {
        async query<R extends QueryResultRow = QueryResultRow>(
          text: string,
          values?: readonly unknown[],
        ): Promise<QueryResult<R>> {
          if (text.startsWith("CREATE INDEX CONCURRENTLY")) await leaveInvalidIndex();
          return concurrentDatabase.pool.query<R>(text, values === undefined ? [] : [...values]);
        },
      };

      const failure = await applySchemaMigrationPlan(peerFailsFirst, indexPlan, 100).then(
        () => null,
        (error: unknown) => error,
      );
      if (!(failure instanceof Error)) throw new TypeError("expected the step to fail");
      expect(String(failure.cause)).toContain(
        `Run DROP INDEX CONCURRENTLY IF EXISTS workhorse.${shardIndex}, then run the migration again.`,
      );
      expect(await indexState()).toEqual({ version: 100, valid: false });
    });
  });

  it("leaves an already-current schema unchanged", async () => {
    const before = await cleanDatabase.pool.query<{ version: number; applied_at: Date }>(
      "SELECT version, applied_at FROM workhorse.schema_migration ORDER BY version",
    );
    expect(before.rows.map((row) => row.version)).toEqual(
      Array.from(
        { length: WORKHORSE_SCHEMA_VERSION - WORKHORSE_SCHEMA_BASELINE_VERSION + 1 },
        (unused, index) => WORKHORSE_SCHEMA_BASELINE_VERSION + index,
      ),
    );

    await migrateSchema(cleanDatabase.pool);

    const after = await cleanDatabase.pool.query<{ version: number; applied_at: Date }>(
      "SELECT version, applied_at FROM workhorse.schema_migration ORDER BY version",
    );
    expect(after.rows).toEqual(before.rows);
  });
});
