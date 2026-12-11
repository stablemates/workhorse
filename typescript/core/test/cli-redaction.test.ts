import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseError, type Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  DatabaseUrlError,
  describeDatabaseFailure,
  describeFailureLine,
  describeStepFailureCause,
  markCliFailure,
  numericAddressOf,
} from "../src/cli/database-failure.js";
import { markConnectionOpenFailure } from "../src/connection-open-failure.js";
import { translatableErrorCode } from "../src/errors.js";
import { describeDatabaseCause } from "../src/cli/database-cause.js";
import { applySchemaMigrationPlan, SchemaMigrationStepError } from "../src/schema-migrations.js";
import {
  redactDatabaseUrl,
  rememberDatabaseUrl,
  resolveDatabaseUrl,
  usageLine,
} from "../src/cli/arguments.js";
import { WorkhorseAdminClient } from "../src/cli/admin-client.js";
import { openDatabasePool } from "../src/cli/database-pool.js";
import { canonicalUuid } from "../src/cli/admin.js";
import { cliNodeArgs, runCliScript } from "./support/cli-process.js";

/**
 * The CLI never prints a database URL, a password, or other text of the URL. The native schema
 * runners in Python, Go, and Rust follow the same rules. Each test puts a marker in the place of
 * the password and checks that the output does not hold it.
 */

const repository = path.resolve(import.meta.dirname, "../../..");
const cli = path.join(repository, "typescript/core/src/cli/workhorse.ts");
const MARKER = "PW-MARKER-7731";
const MARKER_URL = `postgresql://marker-user:${MARKER}@marker-host.invalid/marker_db`;

function environment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
    WORKHORSE_DATABASE_URL: undefined,
  };
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [...cliNodeArgs, cli, ...args], {
    cwd: repository,
    env: { ...environment(), ...env },
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Assert that the output holds no text of {@link MARKER_URL}. */
function expectNoMarker(output: string): void {
  for (const part of [MARKER, "marker-user", "marker-host", "marker_db", "postgresql://"]) {
    expect(output).not.toContain(part);
  }
}

/**
 * The fixed sentence for an unreachable server, with any system error code. The code depends on
 * the platform, so the pattern does not name one.
 */
function unreachable(where: string): RegExp {
  return new RegExp(
    `^Error: Could not reach PostgreSQL \\(E[A-Z0-9_]+\\)\\. ${where.replaceAll(/[$.]/g, "\\$&")}\\n$`,
  );
}

const CURSOR_SENTENCE = '--cursor must be the "nextCursor" object that an earlier page printed';
const TASK_ID = "0190d5c6-8d3e-7c3a-9f6b-2c4d5e6f7a8b";
const CREATED_AT = "2026-12-07 20:23:51.123456+00";
const FINISHED_AT = "2026-12-07T20:23:51.123456Z";

const cursor = (value: Record<string, string>): string => JSON.stringify(value);

/**
 * The admin commands with a `--cursor`, each with a cursor that has the marker in a field that
 * must be a UUID. A time field is not checked before the query: `integration-admin-cli.test.ts`
 * tests a marker in a time field against a database.
 */
function cursorCases(): [string[], string][] {
  const human = '--human-cursor must be the "nextCursor" object that an earlier page printed';
  return [
    [
      [
        "admin",
        "tasks",
        "--cursor",
        cursor({ createdAt: CREATED_AT, taskId: MARKER_URL, signature: "0123456789abcdef" }),
      ],
      CURSOR_SENTENCE,
    ],
    [
      ["admin", "failures", "--cursor", cursor({ finishedAt: FINISHED_AT, taskId: MARKER_URL })],
      CURSOR_SENTENCE,
    ],
    [
      [
        "admin",
        "redrive-many",
        "--dry-run",
        "--reason",
        "test",
        "--cursor",
        cursor({ finishedAt: FINISHED_AT, taskId: MARKER_URL }),
      ],
      CURSOR_SENTENCE,
    ],
    [
      [
        "admin",
        "timeline",
        TASK_ID,
        "--cursor",
        cursor({ taskId: TASK_ID, occurredAt: CREATED_AT, kind: "event", recordId: MARKER_URL }),
      ],
      CURSOR_SENTENCE,
    ],
    [
      [
        "admin",
        "external-waits",
        "--human-cursor",
        cursor({ createdAt: CREATED_AT, taskId: MARKER_URL, name: "approval" }),
      ],
      human,
    ],
  ];
}

describe("usage errors never repeat a value", () => {
  it.each([
    [
      ["schema", MARKER_URL],
      'Unknown schema command. Use "workhorse schema --help" for the commands.',
    ],
    [[MARKER_URL], 'Unknown command. Use "workhorse --help" for the commands.'],
    [
      ["admin", MARKER_URL],
      'Unknown admin command. Use "workhorse admin --help" for the commands.',
    ],
    [["help", MARKER_URL], "Unexpected workhorse argument: argument"],
    [["schema", "status", MARKER_URL], "Unexpected schema status argument: argument"],
    [["schema", "migrate", "--", MARKER_URL], "Unexpected schema migrate argument: argument"],
    [["schema", "install", "--", "--help"], "Unexpected schema install argument: argument"],
    [["schema", "--help", MARKER_URL], "Unexpected schema argument: argument"],
    [["init", MARKER_URL], "Unexpected init argument: argument"],
    [["dashboard", MARKER_URL], "Unexpected dashboard argument: argument"],
    [["health", MARKER_URL], "Unexpected health argument: argument"],
    [["tui", MARKER_URL], "Unexpected tui argument: argument"],
    [["worker", MARKER_URL], "Unexpected worker argument: argument"],
    [["admin", "tasks", MARKER_URL], "Unexpected admin tasks argument: argument"],
    [["admin", "tasks", "--", MARKER_URL], "Unexpected admin tasks argument: argument"],
    [["admin", "task", "id", MARKER_URL], "Unexpected admin task argument: argument"],
    [["schema", "migrate", `--unknown=${MARKER_URL}`], "Unknown schema migrate option: --unknown"],
    [["schema", "migrate", "--unknown", MARKER_URL], "Unknown schema migrate option: --unknown"],
    [[`--unknown=${MARKER_URL}`], "Unknown workhorse option: --unknown"],
    [["admin", "tasks", "--state", MARKER_URL], "Unknown task state. Known states:"],
    [["admin", "task-groups", "--state", MARKER_URL], "Unknown task group state. Known states:"],
    [["admin", "set-tier", "q", "--tier", MARKER_URL], "--tier must be fast or full"],
    [
      ["admin", "set-history", "q", "--record-claims", MARKER_URL],
      "--record-claims must be on or off",
    ],
    [["admin", "task-group", MARKER_URL], "admin task-group requires a UUID <group-id>"],
    [["admin", "task", MARKER_URL], "admin task requires a UUID <task-id>"],
    [["admin", "cancel", MARKER_URL, "--yes"], "admin cancel requires a UUID <task-id>"],
    // A cursor field that PostgreSQL casts to uuid is checked before the query, because the cast
    // error quotes the value.
    ...cursorCases(),
    [
      ["dashboard", "--config", `/nonexistent/${MARKER}.json`],
      "Cannot read the --config file (ENOENT)",
    ],
    // The name ends at the first "=", so it is the URL up to the "=" of its query.
    [
      ["dashboard", "--workspace", `${MARKER_URL}?application_name=unused`],
      "A workspace name must have 1 to 64 letters, digits, hyphens, or underscores",
    ],
    [
      ["dashboard", "--workspace", `rpc=${MARKER_URL}`],
      "A workspace name must have 1 to 64 letters, digits, hyphens, or underscores",
    ],
  ])("rejects %j without the value", (args, message) => {
    const result = runCli(args);
    expect(result.code).toBe(64);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`Error: ${message}`);
    expectNoMarker(result.stderr);
  });
});

describe("the --config file of the dashboard", () => {
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "workhorse-redaction-"));
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it.each([
    [
      "a URL in urlEnv",
      { workspaces: { main: { urlEnv: MARKER_URL } } },
      'The --config file: a workspace names an unset variable in "urlEnv"',
    ],
    [
      "both url and urlEnv",
      { workspaces: { main: { url: MARKER_URL, urlEnv: MARKER } } },
      'The --config file: each workspace must state exactly one of "url" or "urlEnv"',
    ],
    [
      "a URL as the workspace name",
      { workspaces: { [MARKER_URL]: { url: MARKER_URL } } },
      "A workspace name must have 1 to 64 letters, digits, hyphens, or underscores",
    ],
    [
      "a URL as the default workspace",
      { workspaces: { main: { url: MARKER_URL } }, defaultWorkspace: MARKER_URL },
      'The --config file: "defaultWorkspace" must name a workspace in "workspaces" or --workspace',
    ],
  ])("refuses %s without the value", async (_name, config, message) => {
    const file = path.join(directory, `${MARKER}.json`);
    await writeFile(file, JSON.stringify(config));
    const result = runCli(["dashboard", "--config", file]);
    expect(result.code).toBe(64);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`Error: ${message}`);
    expect(result.stderr.split("\n")).toHaveLength(2);
    expectNoMarker(result.stderr);
  });

  // The default workspace can name a --workspace entry. The CLI checks it after it merges both
  // sources. --database-url then stops the command before the dashboard starts.
  it("accepts a default workspace that a --workspace entry defines", async () => {
    const file = path.join(directory, "default-from-flag.json");
    await writeFile(
      file,
      JSON.stringify({ workspaces: { main: { url: MARKER_URL } }, defaultWorkspace: "extra" }),
    );
    const result = runCli([
      "dashboard",
      "--config",
      file,
      "--workspace",
      `extra=${MARKER_URL}`,
      "--database-url",
      MARKER_URL,
    ]);
    expect(result).toEqual({
      code: 64,
      stdout: "",
      stderr: "Error: --database-url cannot be combined with workspaces\n",
    });
  });

  it("refuses a default workspace that neither source defines", async () => {
    const file = path.join(directory, "default-missing.json");
    await writeFile(
      file,
      JSON.stringify({ workspaces: { main: { url: MARKER_URL } }, defaultWorkspace: "other" }),
    );
    const result = runCli(["dashboard", "--config", file, "--workspace", `extra=${MARKER_URL}`]);
    expect(result).toEqual({
      code: 64,
      stdout: "",
      stderr:
        'Error: The --config file: "defaultWorkspace" must name a workspace in "workspaces" or --workspace\n',
    });
  });
});

describe("the --env refusal of the admin client", () => {
  it("removes the control characters of the database name from the server", async () => {
    const pool = {
      query: () => Promise.resolve({ rows: [{ database: "prod\u001b[2J\u0007\u009bdb" }] }),
    };
    const client = new WorkhorseAdminClient(
      pool as unknown as ConstructorParameters<typeof WorkhorseAdminClient>[0],
    );
    const error = await client.confirmEnvironment("staging").then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toMatchObject({ name: "AdminSafetyError" });
    expect((error as Error).message).toBe(
      '--env does not match the connected database "prod[2Jdb". ' +
        "Refusing to mutate a database the command did not name.",
    );
  });
});

describe("the usage error line", () => {
  it("has no terminal control characters", () => {
    expect(usageLine("Error", "a\u001b[2J\u0007b\nc\u009bd")).toBe("Error: a[2Jbcd\n");
    expect(usageLine("Refused", "x\ry")).toBe("Refused: xy\n");
  });

  it("cuts an option name at its first control character", () => {
    const result = runCli(["schema", "migrate", "--x\u001b[2J\u0007y"]);
    expect(result.code).toBe(64);
    expect(result.stderr).toBe("Error: Unknown schema migrate option: --x\n");
  });
});

describe("database URLs that the driver cannot use", () => {
  it.each([
    ["a host with a NUL", `postgres://u:${MARKER}@127.0.0.1:1/db?host=${MARKER}%00`],
    [
      "a socket directory with a NUL",
      `postgres://u:${MARKER}@127.0.0.1:1/db?host=/tmp/${MARKER}%00`,
    ],
    ["an IPv6 literal with no closing bracket", `postgres://u:${MARKER}@[::1/db`],
    ["a port above 65535", `postgres://u:${MARKER}@127.0.0.1:99999/db`],
    [
      "a port query value that is not a number",
      `postgres://u:${MARKER}@127.0.0.1:1/db?port=${MARKER}`,
    ],
  ])("gives a fixed sentence for %s", (_name, url) => {
    const result = runCli(["schema", "status", "--database-url", url]);
    expect(result).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "Error: Could not connect to PostgreSQL: the database URL is not valid. " +
        "The database URL came from the --database-url option.\n",
    });
  });

  it("does not print the path of a TLS file that the URL names", () => {
    const url = `postgres://u:p@127.0.0.1:1/db?sslrootcert=/nonexistent/${MARKER}.pem`;
    const result = runCli(["schema", "status", "--database-url", url]);
    expect(result.stderr).toBe(
      "Error: Could not connect to PostgreSQL: could not read a file that the database URL names (ENOENT). " +
        "The database URL came from the --database-url option.\n",
    );
  });

  it("does not print the Unix socket path of the URL", () => {
    const url = `postgres://u:p@/db?host=/nonexistent/${MARKER}`;
    const result = runCli(["schema", "status", "--database-url", url]);
    expect(result.stderr).toBe(
      "Error: Could not reach PostgreSQL (ENOENT). The database URL came from the --database-url option.\n",
    );
  });

  // A socket path longer than the limit of the system fails with the path and a code that depends
  // on the platform: EINVAL on one Linux host, ENOENT on the CI runner. No rule names the code. The
  // client marks the error, so the CLI gives a fixed sentence with the code for it.
  const longSocket = `postgres://u:${MARKER}@127.0.0.1:1/db?host=/${MARKER.repeat(12)}`;

  it.each([
    [["schema", "migrate"]],
    [["schema", "status"]],
    [["health", "--json"]],
    [["admin", "tasks", "--json"]],
  ])("does not print a long Unix socket path for %j", (group) => {
    const result = runCli([...group, "--database-url", longSocket]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      unreachable("The database URL came from the --database-url option."),
    );
    expectNoMarker(result.stderr);
  });

  it("does not print a long Unix socket path of an environment URL", () => {
    const result = runCli(["health", "--json"], { WORKHORSE_DATABASE_URL: longSocket });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      unreachable("The database URL came from $WORKHORSE_DATABASE_URL."),
    );
    expectNoMarker(result.stderr);
  });

  it("gives the TUI line for a long Unix socket path", async () => {
    const pool = openDatabasePool(longSocket);
    const error = await pool.connect().then(
      () => undefined,
      (failure: unknown) => failure,
    );
    await pool.end();
    expect(String((error as Error).message)).toContain(MARKER);
    expect(describeFailureLine(error)).toMatch(/^Could not reach PostgreSQL \(E[A-Z0-9_]+\)\.$/);
  });

  // The pool makes a client for each new connection, and the constructor reads the TLS files
  // again. A file that an operator removes after the start must not give its path. The error keeps
  // its fields, because the code of a worker configuration module can read them.
  it("does not print the path of a TLS file that was removed after the pool started", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "workhorse-redaction-"));
    const file = path.join(directory, `${MARKER}.pem`);
    await writeFile(file, "certificate\n", { mode: 0o600 });
    const pool = openDatabasePool(`postgres://u:p@127.0.0.1:1/db?sslrootcert=${file}`);
    await unlink(file);
    try {
      const failures = await Promise.all([
        pool.connect().then(
          () => undefined,
          (failure: unknown) => failure,
        ),
        pool.query("select 1").then(
          () => undefined,
          (failure: unknown) => failure,
        ),
      ]);
      for (const failure of failures) {
        expect(failure).toMatchObject({ code: "ENOENT", syscall: "open", path: file });
        expect(describeFailureLine(failure)).toBe(
          "Could not connect to PostgreSQL: could not read a file that the database URL names (ENOENT).",
        );
      }
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses the URL before the pool makes a client", () => {
    expect(() => openDatabasePool(`postgres://u:${MARKER}@[::1/db`)).toThrow(DatabaseUrlError);
    let thrown: unknown;
    try {
      openDatabasePool(`postgres://u:${MARKER}@127.0.0.1:1/db?port=x`);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DatabaseUrlError);
    expect((thrown as Error).cause).toBeUndefined();
    expect(String((thrown as Error).stack)).not.toContain(MARKER);
  });
});

function refused(address: string): Error {
  return Object.assign(new Error(`connect ECONNREFUSED ${address}:1`), {
    code: "ECONNREFUSED",
    address,
    port: 1,
  });
}

function driverError(code: string, text: string): DatabaseError {
  const error = new DatabaseError(text, text.length, "error");
  error.code = code;
  return error;
}

/** The first IPv6 link-local address of this host with its interface index, if there is one. */
function linkLocalAddress(): { address: string; scopeid: number } | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (
        entry.family === "IPv6" &&
        !entry.internal &&
        entry.address.startsWith("fe80:") &&
        entry.scopeid !== undefined &&
        entry.scopeid > 0
      ) {
        return { address: entry.address, scopeid: entry.scopeid };
      }
    }
  }
  return undefined;
}

describe("the address of an unreachable server", () => {
  it.each([
    ["127.0.0.1", "127.0.0.1:1"],
    ["::1", "::1:1"],
    ["fe80::8647:9ff:fe98:6140%0000000002", "fe80::8647:9ff:fe98:6140:1"],
    ["fe80::1%eth0", "fe80::1:1"],
    [`fe80::1%${MARKER}`, "fe80::1:1"],
    [`127.0.0.1%${MARKER}`, undefined],
    [`/tmp/${MARKER}/.s.PGSQL.5432`, undefined],
    [`${MARKER}.example`, undefined],
    ["", undefined],
  ])("formats %j as %j", (address, expected) => {
    expect(numericAddressOf({ address, port: 1 })).toBe(expected);
    const sentence = describeDatabaseFailure(markCliFailure(refused(address)), undefined);
    expect(sentence).toBe(
      `Could not reach PostgreSQL${expected === undefined ? "" : ` at ${expected}`} (ECONNREFUSED).`,
    );
    expect(sentence).not.toContain(MARKER);
    expect(sentence).not.toContain("%");
  });

  it("names no host for a name that did not resolve", () => {
    const notFound = Object.assign(new Error(`getaddrinfo ENOTFOUND ${MARKER}`), {
      code: "ENOTFOUND",
      hostname: MARKER,
    });
    expect(describeDatabaseFailure(markCliFailure(notFound), undefined)).toBe(
      "Could not reach PostgreSQL (ENOTFOUND).",
    );
  });

  // A socket error after the connection opened has no mark of a connection attempt. Its text can
  // name the address with the IPv6 zone of the URL, and its code can be one that no rule names.
  // The error comes from a pool of the CLI, so it has the mark of the CLI.
  it.each([
    ["ECONNABORTED", "read"],
    ["ENOBUFS", "write"],
    ["EPROTO", "writev"],
  ])("gives a fixed sentence for %s from %s without the zone", (code, syscall) => {
    const address = `fe80::1%${MARKER}`;
    const error = markCliFailure(
      Object.assign(new Error(`${syscall} ${code} ${address}:5432`), {
        code,
        syscall,
        address,
        port: 5432,
      }),
    );
    const sentence = `Could not reach PostgreSQL at fe80::1:5432 (${code}).`;
    expect(describeDatabaseFailure(error, undefined)).toBe(sentence);
    expect(describeFailureLine(error)).toBe(sentence);
    expect(describeDatabaseFailure(new Error("query failed", { cause: error }), undefined)).toBe(
      sentence,
    );
  });

  it("does not take a file that is missing for an unreachable server", () => {
    const missing = Object.assign(new Error("ENOENT: no such file or directory"), {
      code: "ENOENT",
      syscall: "open",
    });
    expect(describeDatabaseFailure(markCliFailure(missing), undefined)).toBeUndefined();
  });

  // A numeric zone is the case that a review reproduced: a numeric password used as the zone
  // appeared in the output. Node accepts the zone with leading zeros.
  const linkLocal = linkLocalAddress();
  it.skipIf(linkLocal === undefined)(
    "prints a refused zoned link-local address without its zone",
    () => {
      const { address, scopeid } = linkLocal!;
      const zone = String(scopeid).padStart(10, "0");
      const host = encodeURIComponent(`${address}%${zone}`);
      const url = `postgres://u:${zone}@127.0.0.1:1/db?host=${host}`;
      const result = runCli(["schema", "status", "--database-url", url]);
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr:
          `Error: Could not reach PostgreSQL at ${address}:1 (ECONNREFUSED). ` +
          "The database URL came from the --database-url option.\n",
      });
    },
  );
});

describe("connection startup text", () => {
  const startupText = `proxy rejected password=${MARKER}\u001b[31m`;

  it.each([
    ["28P01", "PostgreSQL refused the connection: password authentication failed (28P01)."],
    ["28000", "PostgreSQL refused the connection: the role is not authorized to connect (28000)."],
    ["3D000", "PostgreSQL refused the connection: the database does not exist (3D000)."],
    [
      "57P03",
      "PostgreSQL refused the connection: the server does not accept connections now (57P03).",
    ],
    ["53300", "PostgreSQL refused the connection."],
    ["08004", "PostgreSQL refused the connection."],
    ["XX000", "PostgreSQL refused the connection."],
  ])("gives a fixed sentence for SQLSTATE %s at startup", (code, sentence) => {
    const error = markConnectionOpenFailure(driverError(code, startupText));
    expect(describeDatabaseFailure(error, undefined)).toBe(sentence);
  });

  it.each(["28P01", "28000", "3D000", "57P03"])(
    "gives the fixed sentence for SQLSTATE %s from a pool of the CLI with no mark of an attempt",
    (code) => {
      const error = markCliFailure(driverError(code, startupText));
      const sentence = describeDatabaseFailure(error, undefined);
      expect(sentence).toMatch(/^PostgreSQL refused the connection: [a-z ]+ \(\w{5}\)\.$/);
    },
  );

  it("keeps the first line of class 08 server text after the connection opened", () => {
    const error = markCliFailure(
      driverError("08P01", "\u001b[2Jprotocol\u0007 violation\nsecond line"),
    );
    expect(describeDatabaseFailure(error, undefined)).toBe(
      "PostgreSQL refused the connection: [2Jprotocol violation (08P01).",
    );
  });

  it.each([
    ["no SQLSTATE", undefined, "PostgreSQL refused the connection."],
    ["a SQLSTATE that is not valid", `C=${MARKER}`, "PostgreSQL refused the connection."],
  ])("gives a fixed sentence for a startup error with %s", (_name, code, sentence) => {
    const error = new DatabaseError(startupText, startupText.length, "error");
    error.severity = "FATAL";
    error.code = code;
    expect(describeDatabaseFailure(markConnectionOpenFailure(error), undefined)).toBe(sentence);
  });

  it("gives a fixed sentence for a socket error that no rule names", () => {
    const error = Object.assign(new Error(`connect EINVAL /${MARKER}/.s.PGSQL.1`), {
      code: "EINVAL",
      syscall: "connect",
      address: `/${MARKER}/.s.PGSQL.1`,
    });
    expect(describeDatabaseFailure(markConnectionOpenFailure(error), undefined)).toBe(
      "Could not reach PostgreSQL (EINVAL).",
    );
  });

  it("gives a fixed sentence for a failed attempt with no code", () => {
    const error = markConnectionOpenFailure(new Error(`timeout ${MARKER}`));
    expect(describeDatabaseFailure(error, undefined)).toBe(
      "Could not connect to PostgreSQL: the connection attempt failed.",
    );
  });

  it("declines other SQLSTATEs after the connection opened, so the stack shows", () => {
    const error = markCliFailure(driverError("XX000", "boom"));
    expect(describeDatabaseFailure(error, undefined)).toBeUndefined();
  });

  it("names no host for a certificate that does not match it", () => {
    const error = markConnectionOpenFailure(
      Object.assign(
        new Error(`Hostname/IP does not match certificate's altnames: Host: ${MARKER}.`),
        {
          code: "ERR_TLS_CERT_ALTNAME_INVALID",
        },
      ),
    );
    expect(describeDatabaseFailure(error, "DATABASE_URL")).toBe(
      "The TLS certificate of PostgreSQL does not name the host of the database URL " +
        "(ERR_TLS_CERT_ALTNAME_INVALID). The database URL came from $DATABASE_URL.",
    );
  });

  it("gives one printable line for a frame of the TUI", () => {
    expect(describeFailureLine(new Error("first\u001b[31m line\nsecond"))).toBe("first[31m line");
    expect(describeFailureLine(markConnectionOpenFailure(driverError("XX000", startupText)))).toBe(
      "PostgreSQL refused the connection.",
    );
  });
});

/**
 * A PostgreSQL protocol stub. It answers the startup message with `onStartup`, and the first
 * message after the startup with `onQuery`, if the startup did not end the session.
 */
async function startStub(behaviour: {
  onStartup: (socket: Socket) => void;
  onQuery?: (socket: Socket) => void;
}): Promise<{ port: number; server: Server }> {
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let started = false;
    let answered = false;
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      if (started) {
        if (!answered && behaviour.onQuery) {
          answered = true;
          behaviour.onQuery(socket);
        }
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8 && buffer.length >= buffer.readUInt32BE(0)) {
        const length = buffer.readUInt32BE(0);
        const code = buffer.readUInt32BE(4);
        buffer = buffer.subarray(length);
        if (code === 80_877_103) {
          socket.write("N"); // No TLS. The client then sends the startup message.
          continue;
        }
        started = true;
        behaviour.onStartup(socket);
        return;
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: (server.address() as AddressInfo).port, server };
}

function backendMessage(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "latin1");
  header.writeUInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

/**
 * An ErrorResponse. A stub of a proxy can leave out the SQLSTATE (`code` undefined). `extra` holds
 * more fields, each with its type letter, for example `D` for DETAIL and `H` for HINT.
 */
function errorResponse(
  severity: string,
  code: string | undefined,
  text: string,
  extra: readonly string[] = [],
): Buffer {
  const fields = [
    `S${severity}`,
    `V${severity}`,
    ...(code === undefined ? [] : [`C${code}`]),
    `M${text}`,
    ...extra,
  ]
    .map((field) => `${field}\0`)
    .join("");
  return backendMessage("E", Buffer.from(`${fields}\0`, "utf8"));
}

const authenticationOk = backendMessage("R", Buffer.from([0, 0, 0, 0]));
const readyForQuery = backendMessage("Z", Buffer.from("I", "latin1"));

describe("a server that sends text at connection startup", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(async (server) => {
        server.close();
        await once(server, "close");
      }),
    );
  });

  const startupText = `proxy rejected password=${MARKER}\u001b[31m`;

  async function run(port: number, group: readonly string[] = ["schema", "status"]) {
    return runCliScript(
      cli,
      [...group, "--database-url", `postgres://u:${MARKER}@127.0.0.1:${port}/x`],
      { cwd: repository, env: environment() },
    );
  }

  it.each([
    [undefined, ["schema", "status"]],
    [undefined, ["health", "--json"]],
    [undefined, ["admin", "tasks", "--json"]],
    [`C=${MARKER}`, ["schema", "status"]],
    [`C=${MARKER}`, ["health", "--json"]],
    [`C=${MARKER}`, ["admin", "tasks", "--json"]],
  ])("prints a fixed sentence for the SQLSTATE %j in %j", async (code, group) => {
    const stub = await startStub({
      onStartup: (socket) => socket.end(errorResponse("FATAL", code, startupText)),
    });
    servers.push(stub.server);
    const result = await run(stub.port, group);
    expect(result).toEqual({
      code: 1,
      stdout: "",
      stderr:
        "Error: PostgreSQL refused the connection. " +
        "The database URL came from the --database-url option.\n",
    });
  });

  it.each([
    ["28P01", "PostgreSQL refused the connection: password authentication failed (28P01)."],
    ["28000", "PostgreSQL refused the connection: the role is not authorized to connect (28000)."],
    ["3D000", "PostgreSQL refused the connection: the database does not exist (3D000)."],
    [
      "57P03",
      "PostgreSQL refused the connection: the server does not accept connections now (57P03).",
    ],
    ["53300", "PostgreSQL refused the connection."],
    ["08004", "PostgreSQL refused the connection."],
    ["XX000", "PostgreSQL refused the connection."],
  ])("prints a fixed sentence and no server text for SQLSTATE %s", async (code, sentence) => {
    const stub = await startStub({
      onStartup: (socket) => socket.end(errorResponse("FATAL", code, startupText)),
    });
    servers.push(stub.server);
    const result = await run(stub.port);
    expect(result).toEqual({
      code: 1,
      stdout: "",
      stderr: `Error: ${sentence} The database URL came from the --database-url option.\n`,
    });
  });

  // The pool calls `connect` with a callback. A caller with no callback gets a promise, and its
  // error must have the same mark.
  it("marks the startup error of a client that connects without a callback", async () => {
    const stub = await startStub({
      onStartup: (socket) => socket.end(errorResponse("FATAL", "XX000", startupText)),
    });
    servers.push(stub.server);
    const url = `postgres://u:${MARKER}@127.0.0.1:${stub.port}/x`;
    const pool = openDatabasePool(url);
    const PoolClient = (pool as unknown as { Client: typeof Client }).Client;
    const client = new PoolClient({ connectionString: url });
    const error = await client.connect().then(
      () => undefined,
      (failure: unknown) => failure,
    );
    await pool.end();
    expect(error).toBeInstanceOf(DatabaseError);
    expect(describeDatabaseFailure(error, undefined)).toBe("PostgreSQL refused the connection.");
  });

  // `schema migrate` and `schema contract` run each step through the pool. If the pool needs a new
  // connection for a step and the server refuses it, the step error keeps the startup error as its
  // cause. Its `Cause:` line must have the fixed sentence, not the message, DETAIL, or HINT.
  it("gives a fixed Cause line for a step whose new connection was refused", async () => {
    let connections = 0;
    const stub = await startStub({
      onStartup: (socket) => {
        connections += 1;
        if (connections === 1) socket.write(Buffer.concat([authenticationOk, readyForQuery]));
        else {
          socket.end(
            errorResponse("FATAL", "XX000", startupText, [`Ddetail ${MARKER}`, `Hhint ${MARKER}`]),
          );
        }
      },
    });
    servers.push(stub.server);
    const pool = openDatabasePool(`postgres://u:${MARKER}@127.0.0.1:${stub.port}/x`);
    // The first connection stays busy, so the step needs a second connection.
    const held = await pool.connect();
    let error: unknown;
    try {
      error = await applySchemaMigrationPlan(
        pool,
        {
          baselineVersion: 1,
          currentVersion: 2,
          steps: [
            {
              fromVersion: 1,
              toVersion: 2,
              file: "0002-probe.sql",
              description: "probe",
              kind: "additive",
            },
          ],
          readStep: () => Promise.resolve('-- workhorse-migration: {"kind":"additive"}\nSELECT 1;'),
        },
        1,
      ).then(
        () => undefined,
        (failure: unknown) => failure,
      );
    } finally {
      held.release();
      await pool.end();
    }
    expect(error).toBeInstanceOf(SchemaMigrationStepError);
    expect(connections).toBeGreaterThan(1);
    // The cause is a driver error with the startup text, so the lines of the driver error would
    // print the marker.
    expect(describeDatabaseCause(error)).toContain(MARKER);
    expect(describeStepFailureCause(markCliFailure(error), "--database-url")).toBe(
      "Cause: PostgreSQL refused the connection. " +
        "The database URL came from the --database-url option.\n",
    );
  });

  // The admin library translates P1007, P1006, and P1002 into errors of Workhorse, and the CLI
  // prints fields of their DETAIL, such as the feature or the conflicting fields. A proxy can send
  // these SQLSTATEs at connection startup, with the password in the DETAIL. The library must not
  // translate an error with the mark of a connection attempt, so the CLI prints its fixed sentence.
  it.each([
    [
      "P1007",
      { queue: "q", feature: `password=${MARKER}` },
      (client: WorkhorseAdminClient) =>
        client.admin.setQueueTier("q", "fast", { actor: "a", reason: "r", requestId: "i" }),
    ],
    [
      "P1006",
      {
        queue: "q",
        requestIdPreview: MARKER,
        requestIdDigest: "d",
        requestIdLength: 1,
        conflictingFields: [`password=${MARKER}`],
        storedRequestDigest: "s",
        rejectedRequestDigest: "r",
      },
      (client: WorkhorseAdminClient) =>
        client.admin.purgeQueue("q", { actor: "a", reason: "r", requestId: "i" }),
    ],
    [
      "P1002",
      {
        sourceTaskId: "00000000-0000-4000-8000-000000000001",
        existingTargetTaskId: "00000000-0000-4000-8000-000000000002",
        requestIdPreview: MARKER,
        requestIdDigest: "0".repeat(12),
        requestIdLength: 1,
        conflictingFields: ["reason"],
        storedRequestDigest: "0".repeat(64),
        rejectedRequestDigest: "0".repeat(64),
      },
      (client: WorkhorseAdminClient) =>
        client.admin.redrive("00000000-0000-4000-8000-000000000001", {
          actor: "a",
          reason: "r",
          requestId: "i",
        }),
    ],
  ] as const)(
    "does not translate a %s that a new connection got at startup",
    async (code, detail, call) => {
      let connections = 0;
      const stub = await startStub({
        onStartup: (socket) => {
          connections += 1;
          if (connections === 1) socket.write(Buffer.concat([authenticationOk, readyForQuery]));
          else {
            socket.end(errorResponse("FATAL", code, startupText, [`D${JSON.stringify(detail)}`]));
          }
        },
      });
      servers.push(stub.server);
      const pool = openDatabasePool(`postgres://u:${MARKER}@127.0.0.1:${stub.port}/x`);
      // The first connection stays busy, so the admin call needs a second connection.
      const held = await pool.connect();
      let error: unknown;
      try {
        error = await call(new WorkhorseAdminClient(pool)).then(
          () => undefined,
          (failure: unknown) => failure,
        );
      } finally {
        held.release();
        await pool.end();
      }
      expect(connections).toBe(2);
      expect(error).toBeInstanceOf(DatabaseError);
      expect((error as DatabaseError).code).toBe(code);
      expect(describeDatabaseFailure(markCliFailure(error), "--database-url")).toBe(
        "PostgreSQL refused the connection. " +
          "The database URL came from the --database-url option.",
      );
    },
  );

  it("does not give the code of a marked error under a wrapper to a translator", () => {
    const startup = markConnectionOpenFailure(driverError("P1007", startupText));
    expect(translatableErrorCode(startup)).toBeUndefined();
    expect(translatableErrorCode(new Error("wrapper", { cause: startup }))).toBeUndefined();
    expect(translatableErrorCode(driverError("P1007", "after open"))).toBe("P1007");
  });

  // The commands of the CLI mark each error that they give. A 28P01 after the connection opened
  // has no mark of a connection attempt, and gets the fixed reason only through that mark.
  it.each([
    ["schema", "status"],
    ["health", "--json"],
    ["admin", "tasks", "--json"],
  ])("gives the fixed reason for a 28P01 after the connection opened in %j", async (...group) => {
    const stub = await startStub({
      onStartup: (socket) => socket.write(Buffer.concat([authenticationOk, readyForQuery])),
      onQuery: (socket) => socket.end(errorResponse("FATAL", "28P01", startupText)),
    });
    servers.push(stub.server);
    const result = await run(stub.port, group);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "Error: PostgreSQL refused the connection: password authentication failed (28P01). " +
        "The database URL came from the --database-url option.\n",
    );
  });

  it("keeps server text after the connection opened, without control characters", async () => {
    const stub = await startStub({
      onStartup: (socket) => socket.write(Buffer.concat([authenticationOk, readyForQuery])),
      onQuery: (socket) =>
        socket.write(
          Buffer.concat([
            errorResponse("ERROR", "XX000", "after open\u001b[31m marker\u0007 text"),
            readyForQuery,
          ]),
        ),
    });
    servers.push(stub.server);
    const result = await run(stub.port);
    expect(result.code).toBe(1);
    expect(result.stderr.split("\n")[0]).toBe("error: after open[31m marker text");
    // eslint-disable-next-line no-control-regex -- the class names the characters to find.
    expect(result.stderr).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(result.stderr).not.toContain(MARKER);
  });
});

/**
 * `workhorse worker` runs the configuration module of the operator, with its own pools and logger.
 * The CLI cannot know where an error of that code came from, so it gives the definition, the
 * pools, and the errors of the module to `runWorkerProcess` as they are. Only the text that the
 * CLI itself makes, such as the message of a failed import, quotes no path and no URL.
 */
describe("workhorse worker", () => {
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "workhorse-redaction-worker-"));
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  /** Write the module `name` with `text`, and run `workhorse worker` with it. */
  async function runWorker(name: string, text: string) {
    const config = path.join(directory, `${name}.mjs`);
    await writeFile(config, text);
    return runCliScript(cli, ["worker", "--config", config], {
      cwd: directory,
      env: environment(),
    });
  }

  /** The fields of a definition whose worker throws `WORKER_RAN` after it starts. */
  const workerFields = `
  shutdownTimeoutMs: 1000,
  adapter: () => {
    const keepalive = setInterval(() => {}, 1000);
    return {
      createWorker: () => ({ run: async () => { throw new Error("WORKER_RAN"); }, stop() {} }),
      close: async () => { clearInterval(keepalive); },
    };
  },`;

  it("does not repeat the --config value when the import fails", () => {
    const result = runCli(["worker", "--config", MARKER_URL]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.split("\n")[0]).toBe(
      "Error: Failed to import the worker configuration of --config (ERR_MODULE_NOT_FOUND)",
    );
    expectNoMarker(result.stderr);
  });

  // The error of the import comes from the module, and its text can be startup text of the
  // server. The CLI prints its own sentence with the Node.js error code, and not that text.
  it("prints no path and no URL when the module throws while it is imported", async () => {
    const result = await runWorker(
      `import-${MARKER}`,
      `throw Object.assign(new Error("could not connect to ${MARKER_URL}"), { code: "ECONNREFUSED" });\n`,
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    // ECONNREFUSED is not a code of module loading, so the sentence does not name it.
    expect(result.stderr.split("\n")[0]).toBe(
      "Error: Failed to import the worker configuration of --config",
    );
    expectNoMarker(result.stderr);
    expect(result.stderr).not.toContain(directory);
  });

  // A PostgreSQL ErrorResponse sets `code` to the text of its `C` field, so a server or a proxy can
  // give a code that has the form of a Node.js error code. The sentence names only the codes of
  // module loading.
  it("does not print a code that the server sent while the module is imported", async () => {
    const stub = await startStub({
      onStartup: (socket) =>
        socket.end(errorResponse("FATAL", "ERR_PW_MARKER_7731", `password=${MARKER}`)),
    });
    try {
      const pg = pathToFileURL(createRequire(import.meta.url).resolve("pg")).href;
      const result = await runWorker(
        "import-server-code",
        `import pg from ${JSON.stringify(pg)};
const pool = new pg.Pool({ connectionString: "postgres://u:p@127.0.0.1:${stub.port}/x" });
try { await pool.connect(); } finally { await pool.end(); }
export default {};
`,
      );
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.split("\n")[0]).toBe(
        "Error: Failed to import the worker configuration of --config",
      );
      expect(result.stderr).not.toContain("PW_MARKER_7731");
      expect(result.stderr).not.toContain(MARKER);
    } finally {
      stub.server.close();
      await once(stub.server, "close");
    }
  });

  it("does not repeat the path when the module has no default export", async () => {
    const result = await runWorker(`no-default-${MARKER}`, "export const value = 1;\n");
    expect(result.code).toBe(1);
    expect(result.stderr.split("\n")[0]).toBe(
      "Error: The worker configuration of --config must default-export defineWorkerProcess({...})",
    );
    expect(result.stderr).not.toContain(MARKER);
  });

  // A class can keep its workers in a private field and give them through a getter. The getter
  // must run on the object of the module, as on main.
  it("starts a class definition whose workers getter reads a private field", async () => {
    const result = await runWorker(
      "private-getter",
      `const keepalive = setInterval(() => {}, 1000);
class Definition {
  #workers = [{ configure() {} }];
  shutdownTimeoutMs = 1000;
  get workers() { return this.#workers; }
  adapter() {
    return {
      createWorker: () => ({ run: async () => { throw new Error("WORKER_RAN"); }, stop() {} }),
      close: async () => { clearInterval(keepalive); },
    };
  }
}
export default new Definition();
`,
    );
    expect(result.code).toBe(1);
    // The process runner writes its messages to standard error (ADR 0131 section 3.3).
    expect(result.stderr).toContain("[workhorse] Started 1 worker");
    expect(result.stderr).toContain("Error: WORKER_RAN");
  });

  it("starts a definition with inherited workers", async () => {
    const result = await runWorker(
      "inherited",
      `const base = {
  workers: [{ configure() {} }],${workerFields}
};
export default Object.create(base);
`,
    );
    expect(result.code).toBe(1);
    // The process runner writes its messages to standard error (ADR 0131 section 3.3).
    expect(result.stderr).toContain("[workhorse] Started 1 worker");
    expect(result.stderr).toContain("Error: WORKER_RAN");
  });

  // The logger of the module gets the error object that the worker threw, not a copy.
  it("gives the logger of the module the error object of the worker", async () => {
    const result = await runWorker(
      "identity",
      `const thrown = Object.assign(new Error("worker failed"), { code: "XX000", detail: "kept" });
const keepalive = setInterval(() => {}, 1000);
export default {
  workers: [{ configure() {} }],
  shutdownTimeoutMs: 1000,
  adapter: () => ({
    createWorker: () => ({ run: async () => { throw thrown; }, stop() {} }),
    close: async () => { clearInterval(keepalive); },
  }),
  logger: {
    info() {},
    error(_message, error) {
      if (error !== undefined) process.stdout.write(\`SAME=\${error === thrown} DETAIL=\${error.detail}\\n\`);
    },
  },
};
`,
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("SAME=true DETAIL=kept");
  });
});

/**
 * The formatter of `main` (1.1.0), as it was before this change. An error that the CLI does not
 * own, for example an error of the configuration module of `workhorse worker`, must give the same
 * sentence as with this formatter.
 */
function mainDescribeDatabaseFailure(
  error: unknown,
  source: "--database-url" | "DATABASE_URL" | undefined,
): string | undefined {
  const unreachableCodes = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ENOTFOUND",
    "EPIPE",
    "ETIMEDOUT",
    "EAI_AGAIN",
  ]);
  type Shape = {
    readonly code?: unknown;
    readonly address?: unknown;
    readonly port?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
    readonly errors?: unknown;
  };
  function* candidates(value: unknown, seen = new Set<unknown>()): Generator<Shape> {
    if (!value || seen.has(value)) return;
    seen.add(value);
    if (typeof value !== "object") return;
    const shape = value as Shape;
    yield shape;
    if (Array.isArray(shape.errors)) {
      for (const nested of shape.errors) yield* candidates(nested, seen);
    }
    yield* candidates(shape.cause, seen);
  }
  const where =
    source === undefined
      ? ""
      : ` The database URL came from ${source === "--database-url" ? "the --database-url option" : `$${source}`}.`;
  for (const shape of candidates(error)) {
    const code = typeof shape.code === "string" ? shape.code : undefined;
    if (code === undefined) continue;
    if (unreachableCodes.has(code)) {
      const at =
        typeof shape.address !== "string" || shape.address === ""
          ? undefined
          : typeof shape.port === "number"
            ? `${shape.address}:${shape.port}`
            : shape.address;
      return `Could not reach PostgreSQL${at ? ` at ${at}` : ""} (${code}).${where}`;
    }
    if (code.startsWith("08") || code.startsWith("28") || code === "3D000") {
      const message = typeof shape.message === "string" ? shape.message : "connection refused";
      return `PostgreSQL refused the connection: ${message} (${code}).${where}`;
    }
  }
  return undefined;
}

/** An error with `message` and the extra `fields`, as a driver or a module gives it. */
function withCode(message: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(message), fields);
}

describe("errors that the CLI does not own", () => {
  /** The reviewer cases of round 5, and other errors that a worker module can give. */
  const moduleErrors: [string, unknown][] = [
    ["ERR_INVALID_URL", withCode("USER_URL_DIAGNOSTIC", { code: "ERR_INVALID_URL" })],
    [
      "ECONNABORTED from read",
      withCode("USER_SOCKET_DIAGNOSTIC", { code: "ECONNABORTED", syscall: "read" }),
    ],
    [
      "ERR_TLS_CERT_ALTNAME_INVALID",
      withCode("USER_TLS_DIAGNOSTIC", { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
    ],
    ["28P01", withCode("USER_AUTH_DIAGNOSTIC", { code: "28P01" })],
    ["28000", withCode("USER_ROLE_DIAGNOSTIC", { code: "28000" })],
    ["3D000", withCode("USER_DATABASE_DIAGNOSTIC", { code: "3D000" })],
    ["57P03", withCode("USER_STARTING_DIAGNOSTIC", { code: "57P03" })],
    ["08006", withCode("USER_SESSION_DIAGNOSTIC\nsecond line", { code: "08006" })],
    ["XX000", withCode("USER_INTERNAL_DIAGNOSTIC", { code: "XX000", severity: "FATAL" })],
    [
      "ECONNREFUSED at a zoned address",
      withCode("connect ECONNREFUSED", {
        code: "ECONNREFUSED",
        syscall: "connect",
        address: "fe80::1%eth0",
        port: 5432,
      }),
    ],
    ["ENOTFOUND", withCode("getaddrinfo ENOTFOUND host", { code: "ENOTFOUND", hostname: "host" })],
    [
      "EINVAL from connect",
      withCode("connect EINVAL /tmp/x", { code: "EINVAL", syscall: "connect" }),
    ],
    ["no code", new Error("USER_PLAIN_DIAGNOSTIC")],
    [
      "a cause chain",
      new Error("wrapper", { cause: withCode("USER_AUTH_DIAGNOSTIC", { code: "28P01" }) }),
    ],
    ["a string", "USER_STRING_DIAGNOSTIC"],
  ];

  it.each(moduleErrors)("formats %s exactly as main does", (_name, error) => {
    for (const source of [undefined, "DATABASE_URL", "--database-url"] as const) {
      expect(describeDatabaseFailure(error, source)).toBe(
        mainDescribeDatabaseFailure(error, source),
      );
    }
  });

  // The same errors from a command that uses only the pools of the CLI get the rules of the CLI.
  it("formats an error with the mark of the CLI with the rules of the CLI", () => {
    const error = markCliFailure(withCode("USER_AUTH_DIAGNOSTIC", { code: "28P01" }));
    expect(describeDatabaseFailure(error, undefined)).toBe(
      "PostgreSQL refused the connection: password authentication failed (28P01).",
    );
  });

  describe("from the configuration module of workhorse worker", () => {
    let directory: string;
    beforeAll(async () => {
      directory = await mkdtemp(path.join(tmpdir(), "workhorse-redaction-module-"));
    });
    afterAll(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    /**
     * The reviewer cases: `adapter()` throws an error with `fields`. The first line of the output
     * is the sentence of the formatter of main, or else the first line of the stack.
     */
    it.each([
      ["badurl", "USER_URL_DIAGNOSTIC", { code: "ERR_INVALID_URL" }],
      ["socket", "USER_SOCKET_DIAGNOSTIC", { code: "ECONNABORTED", syscall: "read" }],
      ["tls", "USER_TLS_DIAGNOSTIC", { code: "ERR_TLS_CERT_ALTNAME_INVALID" }],
      ["auth", "USER_AUTH_DIAGNOSTIC", { code: "28P01" }],
    ])("prints the %s error of adapter() as main does", async (name, message, fields) => {
      const config = path.join(directory, `${name}.mjs`);
      await writeFile(
        config,
        `export default { workers: [{ configure() {} }], adapter() { throw Object.assign(new Error(${JSON.stringify(message)}), ${JSON.stringify(fields)}); } };\n`,
      );
      const result = await runCliScript(cli, ["worker", "--config", config], {
        cwd: directory,
        env: environment(),
      });
      const sentence = mainDescribeDatabaseFailure(
        Object.assign(new Error(message), fields),
        undefined,
      );
      expect(result.code).toBe(1);
      expect(result.stderr.split("\n")[0]).toBe(`Error: ${sentence ?? message}`);
    });
  });
});

describe("values of dashboard options", () => {
  // The port is out of range, so the dashboard stops when it builds its pool. The --actor warning
  // comes before that.
  const unusable = `postgresql://marker-user:${MARKER}@127.0.0.1:99999/marker_db`;
  // A valid URL reaches the trusted proxy check, which stops the dashboard before it connects.
  const valid = `postgresql://marker-user:${MARKER}@127.0.0.1:1/marker_db`;

  it("does not repeat a URL passed in --actor", () => {
    const result = runCli([
      "dashboard",
      "--database-url",
      unusable,
      "--allow-mutations",
      "--actor",
      unusable,
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("attributed to the --actor value");
    expectNoMarker(result.stdout + result.stderr);
  });

  it.each([
    ["--trusted-proxy", ["--trusted-proxy", valid], {}],
    ["WORKHORSE_DASHBOARD_TRUSTED_PROXIES", [], { WORKHORSE_DASHBOARD_TRUSTED_PROXIES: valid }],
  ] as const)("does not repeat a URL passed in %s", (_name, flags, env) => {
    const result = runCli(["dashboard", "--database-url", valid, ...flags], env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Invalid dashboard trusted proxy (entry 1)");
    expectNoMarker(result.stdout + result.stderr);
  });

  it("still names an actor that looks like a name", () => {
    const result = runCli([
      "dashboard",
      "--database-url",
      unusable,
      "--allow-mutations",
      "--actor",
      "ops@example.com",
    ]);
    expect(result.stderr).toContain('attributed to "ops@example.com"');
  });
});

describe("redactDatabaseUrl", () => {
  it("replaces the resolved URL and a remembered workspace URL whole", () => {
    const resolved = resolveDatabaseUrl({
      "database-url": "postgresql://user:hunter22@host.invalid/db?sslmode=require",
    });
    rememberDatabaseUrl("host=w.invalid password=keypass8");
    expect(redactDatabaseUrl(`server said ${resolved} and host=w.invalid password=keypass8`)).toBe(
      "server said [database URL] and [database URL]",
    );
  });

  it("leaves a password that is an ordinary word in the rest of the text", () => {
    resolveDatabaseUrl({ "database-url": "postgresql://workhorse:workhorse@host.invalid/db" });
    expect(redactDatabaseUrl("workhorse.task_runtime_active_queue_shard_idx is invalid")).toBe(
      "workhorse.task_runtime_active_queue_shard_idx is invalid",
    );
  });
});

describe("task ids in the other spellings of PostgreSQL's uuid input", () => {
  it.each([
    "A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11",
    "a0eebc999c0b4ef8bb6d6bb9bd380a11",
    "{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}",
    "a0ee-bc99-9c0b-4ef8-bb6d-6bb9-bd38-0a11",
  ])("passes %s to the database, as 1.1.0 did", (id) => {
    // The database URL names a closed port, so a passed id ends at the connection with exit 1.
    const result = runCli(["admin", "task", id]);
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain("requires a UUID");
  });

  it.each(["{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11", "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a1"])(
    "refuses %s before the query",
    (id) => {
      const result = runCli(["admin", "task", id]);
      expect(result.code).toBe(64);
    },
  );
});

describe("canonicalUuid", () => {
  it.each([
    "A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11",
    "a0eebc999c0b4ef8bb6d6bb9bd380a11",
    "{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}",
    "a0ee-bc99-9c0b-4ef8-bb6d-6bb9-bd38-0a11",
  ])("gives the canonical form of %s, which a cursor accepts", (id) => {
    expect(canonicalUuid(id)).toBe("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11");
  });

  it("refuses an id that PostgreSQL refuses", () => {
    expect(canonicalUuid("{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11")).toBeUndefined();
  });
});
