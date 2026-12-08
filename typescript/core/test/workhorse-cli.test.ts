import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  MINIMUM_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  schemaCompatibilityRefusal,
  WORKHORSE_SCHEMA_VERSION,
} from "../src/schema.js";
import { createSchemaStatusReport, FLEET_EVIDENCE_NOTE } from "../src/cli/schema-status.js";
import { SchemaMigrationStepError } from "../src/schema-migrations.js";
import {
  describeDatabaseFailure,
  describeStepCause,
  markCliFailure,
} from "../src/cli/database-failure.js";
import { cliNodeArgs } from "./support/cli-process.js";

const repository = path.resolve(import.meta.dirname, "../../..");
const cli = path.join(repository, "typescript/core/src/cli/workhorse.ts");
const scratchRoots: string[] = [];

function runCli(args: readonly string[]) {
  const result = spawnSync(process.execPath, [...cliNodeArgs, cli, ...args], {
    cwd: repository,
    env: {
      ...process.env,
      DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
      WORKHORSE_DATABASE_URL: undefined,
    },
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

afterAll(async () => {
  await Promise.all(
    scratchRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("workhorse CLI parser", () => {
  it.each([
    [["--unknown"], "--unknown"],
    [["init", "--unknown"], "--unknown"],
    // The first word of "schema" is its command, and an unknown command is not repeated.
    [["schema", "--unknown"], "Unknown schema command."],
    [["schema", "install", "--unknown"], "--unknown"],
    [["schema", "migrate", "--unknown"], "--unknown"],
    [["schema", "contract", "--unknown"], "--unknown"],
    [["schema", "status", "--unknown"], "--unknown"],
    [["worker", "--unknown"], "--unknown"],
    [["dashboard", "--unknown"], "--unknown"],
    [["admin", "tasks", "--unknown"], "--unknown"],
    [["tui", "--unknown"], "--unknown"],
    [["health", "--unknown"], "--unknown"],
  ])("rejects an unknown option in %j", (args, flag) => {
    const result = runCli(args);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain(flag);
  });

  it("uses the usage exit code for a missing option value", () => {
    const result = runCli(["dashboard", "--port"]);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("--port requires a value");
  });

  it.each([
    [[], "Commands:"],
    [["--help"], "Commands:"],
    [["init", "--help"], "Usage: workhorse init"],
    [["schema", "--help"], "workhorse schema install"],
    [["schema", "install", "--help"], "Usage: workhorse schema install"],
    [["schema", "migrate", "--help"], "Usage: workhorse schema migrate"],
    [["schema", "contract", "--help"], "Usage: workhorse schema contract"],
    [["schema", "status", "--help"], "Usage: workhorse schema status"],
    [["worker", "--help"], "Usage: workhorse worker"],
    [["dashboard", "--help"], "Usage: workhorse dashboard"],
    [["admin", "--help"], "Usage: workhorse admin"],
    [["admin"], "Usage: workhorse admin"],
    [["admin", "tasks", "--help"], "Usage: workhorse admin"],
    [["tui", "--help"], "Usage: workhorse tui"],
    [["health", "--help"], "Usage: workhorse health"],
  ])("prints help without connecting for %j", (args, expected) => {
    const result = runCli(args);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain(expected);
  });

  it("accepts separated and equals-form option values", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "workhorse-args-"));
    scratchRoots.push(root);
    const separated = path.join(root, "separated");
    const equals = path.join(root, "equals");
    await Promise.all([mkdir(separated), mkdir(equals)]);

    expect(runCli(["init", "--dir", separated]).code).toBe(0);
    expect(runCli(["init", `--dir=${equals}`]).code).toBe(0);

    await expect(readFile(path.join(separated, "workhorse.config.js"), "utf8")).resolves.toBe(
      await readFile(path.join(equals, "workhorse.config.js"), "utf8"),
    );
  });

  it("prints the package version", async () => {
    const manifest = JSON.parse(
      await readFile(path.join(repository, "typescript/core/package.json"), "utf8"),
    ) as { version: string };
    expect(runCli(["--version"])).toEqual({
      code: 0,
      stdout: `${manifest.version}\n`,
      stderr: "",
    });
  });

  it("rejects options after an argument terminator as positionals", () => {
    const result = runCli(["schema", "status", "--", "--help"]);
    expect(result.code).toBe(64);
    // The message names no argument, because an argument can be a database URL.
    expect(result.stderr).toContain("Unexpected schema status argument: argument\n");
  });

  it("uses the usage exit code when no database source is available", () => {
    const result = spawnSync(process.execPath, [...cliNodeArgs, cli, "schema", "status"], {
      cwd: repository,
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    expect(result.status).toBe(64);
    expect(result.stderr).toContain("No database URL");
  });

  it("rejects an empty explicit database URL instead of falling back to the environment", () => {
    const result = runCli(["schema", "status", "--database-url="]);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("--database-url requires a value");
  });

  // The first mistake on a new host is a wrong database URL, and the answer used to be six frames
  // of `node_modules` internals that named neither the fault nor which of the three sources won.
  it("answers an unreachable database with a sentence rather than a stack", () => {
    const result = runCli(["schema", "status"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Could not reach PostgreSQL");
    expect(result.stderr).toContain("$DATABASE_URL");
    expect(result.stderr).not.toMatch(/^\s*at /m);
    expect(result.stderr).not.toContain("node_modules");
  });

  it("names the option rather than the environment when the URL was passed explicitly", () => {
    const result = runCli([
      "schema",
      "status",
      "--database-url",
      "postgres://someone:hunter2@127.0.0.1:1/nowhere",
    ]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("the --database-url option");
    // The URL routinely carries a password, so a CLI that echoes one has put it into shell history.
    expect(result.stderr).not.toContain("hunter2");
    expect(result.stderr).not.toContain("someone");
  });

  it("prefers WORKHORSE_DATABASE_URL and says so", () => {
    const result = spawnSync(process.execPath, [...cliNodeArgs, cli, "schema", "status"], {
      cwd: repository,
      env: {
        ...process.env,
        WORKHORSE_DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
        DATABASE_URL: "postgres://other:other@127.0.0.1:2/other",
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("$WORKHORSE_DATABASE_URL");
  });
});

describe("database failure messages", () => {
  const unreachable = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
    code: "ECONNREFUSED",
    address: "127.0.0.1",
    port: 5432,
  });

  it("names the address and the source", () => {
    expect(describeDatabaseFailure(unreachable, "DATABASE_URL")).toBe(
      "Could not reach PostgreSQL at 127.0.0.1:5432 (ECONNREFUSED). " +
        "The database URL came from $DATABASE_URL.",
    );
  });

  // Node dials every resolved address at once and reports the set as one AggregateError, so the
  // socket error is never the outermost one. A driver may wrap either shape in a `cause`.
  it("finds the failure inside an AggregateError and inside a cause", () => {
    const aggregate = new AggregateError([new Error("first"), unreachable], "all attempts failed");
    expect(describeDatabaseFailure(aggregate, undefined)).toContain("ECONNREFUSED");

    const wrapped = new Error("connection terminated", { cause: unreachable });
    expect(describeDatabaseFailure(wrapped, undefined)).toContain("ECONNREFUSED");
  });

  // A server or a proxy can quote the password in a startup error, so for an error of a pool of
  // the CLI the sentence has a fixed reason for the SQLSTATE and not the text of the server.
  it("reports a server that answered and refused, with its SQLSTATE", () => {
    const refused = markCliFailure(
      Object.assign(new Error('password authentication failed for user "app"'), {
        code: "28P01",
      }),
    );
    expect(describeDatabaseFailure(refused, "--database-url")).toBe(
      "PostgreSQL refused the connection: password authentication failed (28P01). " +
        "The database URL came from the --database-url option.",
    );
  });

  // The point of the classifier is that it declines. A defect in this project is worth a stack, and
  // rewriting one into a sentence would hide the only evidence of it.
  it("declines anything that is not a connection failure", () => {
    expect(describeDatabaseFailure(new Error("boom"), "DATABASE_URL")).toBeUndefined();
    expect(
      describeDatabaseFailure(Object.assign(new Error("bad"), { code: "42P01" }), "DATABASE_URL"),
    ).toBeUndefined();
    expect(describeDatabaseFailure("not an error", "DATABASE_URL")).toBeUndefined();
    expect(describeDatabaseFailure(undefined, undefined)).toBeUndefined();
  });

  // A step that fails because the socket closed has no SQLSTATE, so the step error gets the
  // connection sentence as its cause line, after the first line that names the step (SM-2048).
  it("gives a failed step a cause line for a socket error and a closed connection", () => {
    const step = new SchemaMigrationStepError(
      "Workhorse migration 0102-x.sql failed and was rolled back",
      {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      },
    );
    expect(describeStepCause(step, "DATABASE_URL")).toBe(
      "Cause: Could not reach PostgreSQL (ECONNRESET). The database URL came from $DATABASE_URL.\n",
    );
    expect(describeStepCause(new SchemaMigrationStepError("x"), undefined)).toBeUndefined();
    // The driver ends a query on a closed socket with a fixed message and no code.
    const closed = new SchemaMigrationStepError("Workhorse migration 0102-x.sql failed", {
      cause: new Error("Connection terminated unexpectedly\u001b[2J\nsecond line"),
    });
    expect(describeStepCause(closed, undefined)).toBe(
      "Cause: Connection terminated unexpectedly[2J\n",
    );
  });

  it("omits the source clause when no command resolved a URL", () => {
    expect(describeDatabaseFailure(unreachable, undefined)).toBe(
      "Could not reach PostgreSQL at 127.0.0.1:5432 (ECONNREFUSED).",
    );
  });
});

const supportedPostgres = {
  major: 17,
  version: "17.2",
  supported: true,
  tested: true,
} as const;

describe("schema status JSON", () => {
  it("reports a schema below the runtime's floor as incompatible", () => {
    expect(
      createSchemaStatusReport(
        MINIMUM_SCHEMA_VERSION - 1,
        [PROTOCOL_VERSION],
        supportedPostgres,
        [],
      ),
    ).toEqual({
      schema: {
        installedVersion: MINIMUM_SCHEMA_VERSION - 1,
        expectedVersion: WORKHORSE_SCHEMA_VERSION,
        minimumVersion: MINIMUM_SCHEMA_VERSION,
        clientProtocolVersion: PROTOCOL_VERSION,
        installedProtocolVersions: [PROTOCOL_VERSION],
        // The step to the floor is additive, so no contract step is pending one version below it.
        pendingContractSteps: [],
        state: "behind",
        compatible: false,
        refusal: expect.stringContaining("below the minimum"),
        refusalCode: "schema-too-old",
        invalidIndexes: [],
      },
      fleet: { clientProtocolVersions: [], note: FLEET_EVIDENCE_NOTE },
      postgres: {
        major: 17,
        version: "17.2",
        supported: true,
        tested: true,
        minimumMajor: 15,
        level: "supported-tested",
      },
    });
  });

  // A deployment gate reads "state" to place the schema; a contract step must never reach it as an
  // ordinary pending migration, so the report names it in its own field instead.
  it("reports pending contract steps in their own field", () => {
    const report = createSchemaStatusReport(
      WORKHORSE_SCHEMA_VERSION - 1,
      [PROTOCOL_VERSION],
      supportedPostgres,
      [],
      [
        {
          fromVersion: WORKHORSE_SCHEMA_VERSION - 1,
          toVersion: WORKHORSE_SCHEMA_VERSION,
          file: "0009-retire-v1.sql",
          description: "retire protocol v1",
          kind: "contract",
          retiresProtocolVersions: [1],
        },
        {
          fromVersion: WORKHORSE_SCHEMA_VERSION - 2,
          toVersion: WORKHORSE_SCHEMA_VERSION - 1,
          file: "0008-already-applied.sql",
          description: "applied contract step",
          kind: "contract",
          retiresProtocolVersions: [1],
        },
      ],
    );

    expect(report.schema.pendingContractSteps).toEqual([
      {
        file: "0009-retire-v1.sql",
        fromVersion: WORKHORSE_SCHEMA_VERSION - 1,
        toVersion: WORKHORSE_SCHEMA_VERSION,
        retiresProtocolVersions: [1],
      },
    ]);
  });

  // The whole point of the additive rule: a node still running the old release meets a schema the
  // new release migrated past, and keeps working.
  it("accepts a schema ahead of this build inside the same major line", () => {
    expect(
      createSchemaStatusReport(
        WORKHORSE_SCHEMA_VERSION + 1,
        [PROTOCOL_VERSION],
        supportedPostgres,
        [],
      ),
    ).toMatchObject({
      schema: { state: "ahead", compatible: true, refusal: null, refusalCode: null },
    });
  });

  it("refuses a schema that no longer serves this runtime's protocol", () => {
    expect(
      createSchemaStatusReport(
        WORKHORSE_SCHEMA_VERSION + 4,
        [PROTOCOL_VERSION + 1],
        supportedPostgres,
        [],
      ),
    ).toMatchObject({
      schema: {
        state: "ahead",
        compatible: false,
        refusal: expect.stringContaining("no longer serves protocol"),
        refusalCode: "schema-too-new",
      },
    });
  });

  it("reports a missing schema without calling it drift", () => {
    expect(createSchemaStatusReport(null, null, supportedPostgres, null)).toMatchObject({
      schema: {
        installedVersion: null,
        state: "not-installed",
        compatible: false,
        refusal: expect.stringContaining("No Workhorse schema is installed"),
        refusalCode: "schema-not-installed",
      },
      // A database with no registry cannot be asked what its fleet speaks, and reporting an empty
      // fleet would read as "nothing is running" rather than "nothing was asked". A schema too old
      // to hold the columns reaches the same field the same way.
      fleet: null,
    });
  });

  // The counts gate a step that stops every process speaking the removed protocol, so the caveat
  // travels in the payload instead of relying on the operator having read the manual.
  it("carries the reason the worker counts are not an inventory", () => {
    const report = createSchemaStatusReport(
      WORKHORSE_SCHEMA_VERSION,
      [PROTOCOL_VERSION],
      supportedPostgres,
      [
        { version: PROTOCOL_VERSION, workers: 3 },
        { version: null, workers: 1 },
      ],
    );

    expect(report.fleet).toEqual({
      clientProtocolVersions: [
        { version: PROTOCOL_VERSION, workers: 3 },
        { version: null, workers: 1 },
      ],
      note: FLEET_EVIDENCE_NOTE,
    });
    expect(report.fleet?.note).toContain("Producers do not");
  });

  it("represents unsupported PostgreSQL separately from a current schema", () => {
    expect(
      createSchemaStatusReport(
        WORKHORSE_SCHEMA_VERSION,
        [PROTOCOL_VERSION],
        { major: 14, version: "14.12", supported: false, tested: false },
        [],
      ),
    ).toMatchObject({
      schema: { state: "current", compatible: true, installedProtocolVersions: [PROTOCOL_VERSION] },
      postgres: { supported: false, level: "unsupported" },
    });
  });

  // One sentence, two readers: the deployment gate that runs "schema status" and the process that
  // starts after it must not disagree about the same database.
  it("prints the sentence the runtime itself would throw", () => {
    const report = createSchemaStatusReport(
      MINIMUM_SCHEMA_VERSION - 1,
      [PROTOCOL_VERSION],
      supportedPostgres,
      [],
    );

    const refusal = schemaCompatibilityRefusal({
      schemaVersion: MINIMUM_SCHEMA_VERSION - 1,
      servedProtocolVersions: [PROTOCOL_VERSION],
    });

    expect(report.schema.refusal).toBe(refusal?.message);
    expect(report.schema.refusalCode).toBe(refusal?.code);
  });
});
