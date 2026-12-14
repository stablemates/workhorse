import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createKnexAdapter, knexQueryable } from "@stablemates/workhorse-knex";
import { Queue } from "@stablemates/workhorse";
import knex, { type Knex } from "knex";
import type { QueryContext } from "objection";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Account, createAccount } from "../examples/objection.js";
import { createDatabaseTestHarness } from "../../../core/test/support/db.js";

const require = createRequire(import.meta.url);
const database = createDatabaseTestHarness(import.meta.url, { max: 4, extraSchemas: ["public"] });
const { pool, databaseUrl } = database;
const connection = knex({ client: "pg", connection: databaseUrl, pool: { min: 0, max: 2 } });
const adapter = createKnexAdapter(connection);

async function pairs() {
  const accounts = (await pool.query("SELECT email FROM public.knex_account ORDER BY id")).rows;
  const tasks = (
    await pool.query("SELECT task_type, payload FROM workhorse.task ORDER BY created_at, id")
  ).rows;
  return { accounts, tasks };
}

beforeAll(async () => {
  await database.setup();
  await pool.query(
    "CREATE TABLE public.knex_account (id serial PRIMARY KEY, email text NOT NULL UNIQUE)",
  );
});
beforeEach(() => database.reset());
afterAll(async () => {
  await connection.destroy();
  await database.teardown();
});

describe("Objection recipe", () => {
  it("pins the released fixture and the pg driver actually resolved by Knex", () => {
    expect(require("knex/package.json").version).toBe("3.3.0");
    expect(require("objection/package.json").version).toBe("3.9.6");
    expect(require("pg/package.json").version).toBe("8.23.1");
    expect(createRequire(require.resolve("knex"))("pg/package.json").version).toBe("8.23.1");
  });

  it("proves physical identity, independent invisibility and joint commit of the recipe", async () => {
    await connection.transaction(async (transaction) => {
      const identity =
        "SELECT pg_backend_pid() AS pid, txid_current() AS txid, current_database() AS database";
      const original = (await transaction.raw(identity)).rows;
      expect((await knexQueryable(transaction).query(identity)).rows).toEqual(original);
      const observer = (await pool.query(identity)).rows;
      expect(observer[0].database).toBe(original[0].database);
      expect(observer[0].pid).not.toBe(original[0].pid);
      expect(observer[0].txid).not.toBe(original[0].txid);
      const created = await createAccount(transaction, "committed@example.test");
      expect(await pairs()).toEqual({ accounts: [], tasks: [] });
      expect((await knexQueryable(transaction).query(identity)).rows).toEqual(original);
      expect(
        (await adapter.adminForTransaction(transaction).getTask(created.taskId))?.payload,
      ).toEqual({ accountId: created.account.id });
    });
    expect(await pairs()).toEqual({
      accounts: [{ email: "committed@example.test" }],
      tasks: [{ task_type: "account.created", payload: { accountId: 1 } }],
    });
  });

  it("rolls the recipe pair back when the caller throws", async () => {
    await expect(
      connection.transaction(async (transaction) => {
        await createAccount(transaction, "rolled-back@example.test");
        throw new Error("caller rollback");
      }),
    ).rejects.toThrow("caller rollback");
    expect(await pairs()).toEqual({ accounts: [], tasks: [] });
  });

  it("enqueues from a new producer against a contract another process installed", async () => {
    // The deployment that owns the contract synchronizes it. The recipe builds a new adapter per
    // transaction that never synchronizes, so its first enqueue meets a contract mismatch.
    await new Queue(pool, "default", {
      contracts: {
        "account.created": {
          currentVersion: "v1",
          versions: {
            v1: {
              payloadSchema: {
                type: "object",
                required: ["accountId"],
                properties: { accountId: { type: "integer" } },
              },
            },
          },
        },
      },
    }).syncContracts();

    const created = await connection.transaction((transaction) =>
      createAccount(transaction, "contracted@example.test"),
    );

    expect(await pairs()).toEqual({
      accounts: [{ email: "contracted@example.test" }],
      tasks: [{ task_type: "account.created", payload: { accountId: created.account.id } }],
    });
    const stored = await pool.query<{ contract_version: string | null }>(
      "SELECT contract_version FROM workhorse.task WHERE id = $1",
      [created.taskId],
    );
    expect(stored.rows).toEqual([{ contract_version: "v1" }]);
  });

  it("runs the disposable example CLI and observes the committed pair after Knex shutdown", async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "--conditions=workhorse-source",
        "typescript/frameworks/objection-example/examples/objection.ts",
      ],
      {
        env: { ...process.env, DATABASE_URL: databaseUrl },
      },
    );
    const result = JSON.parse(stdout) as { accountId: number; taskId: string };
    expect(result).toEqual({ accountId: 1, taskId: expect.any(String) });
    expect(await pairs()).toEqual({
      accounts: [{ email: "cli@example.test" }],
      tasks: [{ task_type: "account.created", payload: { accountId: result.accountId } }],
    });
  });

  it("rolls back an inner savepoint while committing the outer pair", async () => {
    await connection.transaction(async (outer) => {
      await createAccount(outer, "outer@example.test");
      await expect(
        outer.transaction(async (inner) => {
          await createAccount(inner, "inner@example.test");
          throw new Error("inner rollback");
        }),
      ).rejects.toThrow("inner rollback");
      expect(await pairs()).toEqual({ accounts: [], tasks: [] });
    });
    expect((await pairs()).accounts).toEqual([{ email: "outer@example.test" }]);
    expect((await pairs()).tasks).toHaveLength(1);
  });

  it("rolls a released savepoint back with its outer transaction", async () => {
    await expect(
      connection.transaction(async (outer) => {
        await outer.transaction((inner) => createAccount(inner, "released@example.test"));
        throw new Error("outer rollback");
      }),
    ).rejects.toThrow("outer rollback");
    expect(await pairs()).toEqual({ accounts: [], tasks: [] });
  });

  it("preserves SQLSTATE and rolls back a later Objection write failure", async () => {
    const failure: unknown = await connection
      .transaction(async (transaction) => {
        await createAccount(transaction, "duplicate@example.test");
        await Account.query(transaction).insert({ email: "duplicate@example.test" });
      })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ nativeError: { code: "23505" } });
    expect(await pairs()).toEqual({ accounts: [], tasks: [] });
    await expect(
      adapter.database.query("SELECT * FROM public.knex_missing", ["secret"]),
    ).rejects.toMatchObject({ name: "KnexQueryError", code: "42P01", cause: { code: "42P01" } });
  });

  it("uses the transaction in an Objection model hook and rolls back its enqueue on failure", async () => {
    class HookAccount extends Account {
      override async $afterInsert(context: QueryContext) {
        await createKnexAdapter(connection)
          .forTransaction(context.transaction as Knex.Transaction)
          .enqueue("hook.created", { accountId: this.id });
        throw new Error("hook failure");
      }
    }
    await expect(
      connection.transaction(
        async (transaction) =>
          await HookAccount.query(transaction).insert({ email: "hook@example.test" }),
      ),
    ).rejects.toThrow("hook failure");
    expect(await pairs()).toEqual({ accounts: [], tasks: [] });
  });
});
