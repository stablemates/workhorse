import { createRequire } from "node:module";
import {
  createKnexAdapter,
  KnexQueryError,
  knexQueryable,
  type KnexExecutor,
} from "@stablemates/workhorse-knex";
import { Pool, Queue, Worker, type Queryable } from "@stablemates/workhorse";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabaseTestHarness } from "../../core/test/support/db.js";

const require = createRequire(import.meta.url);
const database = createDatabaseTestHarness(import.meta.url, { max: 4, extraSchemas: ["public"] });
const { pool, databaseUrl } = database;
const connection = knex({ client: "pg", connection: databaseUrl, pool: { min: 0, max: 2 } });
const adapter = createKnexAdapter(connection);
const lexicalStatement = [
  "SELECT $2::text AS second, $1::text AS first, $2::text AS repeated, '$9 ? ??' AS literal,",
  "E'\\\'$8 ?' AS escaped, 1 AS \"$7 ?\", $tag$ $6 ? $$ $tag$ AS tagged, $$ $5 ? $$ AS body,",
  "'{\"key\":1}'::jsonb ? 'key' AS exists, '{\"key\":1}'::jsonb ?| ARRAY['key'] AS any_key,",
  "'{\"key\":1}'::jsonb ?& ARRAY['key'] AS all_keys -- $4 ?",
  "/* $3 ? /* $2 ?? */ ? */",
].join("\n");

async function tasks() {
  return (await pool.query("SELECT id FROM workhorse.task")).rows;
}

async function accounts() {
  return (await pool.query("SELECT email FROM public.knex_account")).rows;
}

async function createAccount(transaction: Knex.Transaction, email: string) {
  const [account] = await transaction("knex_account")
    .insert({ email })
    .returning<{ id: number }[]>("id");
  if (!account) throw new Error("Knex did not return an account");
  const taskId = await adapter
    .forTransaction(transaction)
    .enqueue("account.created", { accountId: account.id });
  return { account, taskId };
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

describe("released Knex native route", () => {
  it("pins the released fixture and the pg driver actually resolved by Knex", () => {
    expect(require("knex/package.json").version).toBe("3.3.0");
    expect(require("pg/package.json").version).toBe("8.23.1");
    expect(createRequire(require.resolve("knex"))("pg/package.json").version).toBe("8.23.1");
  });

  it("executes original native text and values despite Knex question-mark rewriting", async () => {
    await connection.transaction(async (transaction) => {
      const parameters = Object.freeze(["first", "second"]);
      const native = transaction
        .raw(lexicalStatement)
        .options({ text: lexicalStatement, values: [...parameters] });
      expect(native.toSQL().toNative().sql).not.toBe(lexicalStatement);
      const result = await knexQueryable(transaction).query(lexicalStatement, parameters);
      expect(result).toEqual({
        command: "",
        rowCount: 1,
        oid: 0,
        fields: [],
        rows: [
          {
            second: "second",
            first: "first",
            repeated: "second",
            literal: "$9 ? ??",
            escaped: "'$8 ?",
            "$7 ?": 1,
            tagged: " $6 ? $$ ",
            body: " $5 ? ",
            exists: true,
            any_key: true,
            all_keys: true,
          },
        ],
      });
    });
  });

  it("preserves native array, JSON, date, null, bytea and empty result values", async () => {
    const instant = new Date("2026-10-02T12:00:00.000Z");
    const result = await adapter.database.query(
      "SELECT $1::int[] AS numbers, $2::jsonb AS document, $3::timestamptz AS instant, $4::text AS empty, $5::bytea AS bytes",
      [[2, 1], { key: "? $1" }, instant, null, Buffer.from("native")],
    );
    expect(result.rows).toEqual([
      {
        numbers: [2, 1],
        document: { key: "? $1" },
        instant,
        empty: null,
        bytes: Buffer.from("native"),
      },
    ]);
    expect(await adapter.database.query("SELECT 1 WHERE false")).toMatchObject({
      rowCount: 0,
      rows: [],
    });
  });

  it("preserves the SQLSTATE on a failed query", async () => {
    await expect(
      adapter.database.query("SELECT * FROM public.knex_missing", ["secret"]),
    ).rejects.toMatchObject({ name: "KnexQueryError", code: "42P01", cause: { code: "42P01" } });
  });

  it.each(["commit", "rollback"])(
    "rejects a completed %s handle rather than reusing its connection",
    async (completion) => {
      let borrowed!: Queryable;
      const run = connection.transaction(async (transaction) => {
        borrowed = knexQueryable(transaction);
        await borrowed.query("SELECT 1");
        if (completion === "rollback") throw new Error("rollback");
      });
      const result = await run.then(
        () => "commit",
        () => "rollback",
      );
      expect(result).toBe(completion);
      const failure: unknown = await borrowed
        .query("SELECT $1::int", [1])
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(KnexQueryError);
      expect(failure).toMatchObject({
        cause: { message: expect.stringContaining("Transaction query already complete") },
      });
      expect((await adapter.database.query("SELECT 2 AS value")).rows).toEqual([{ value: 2 }]);
    },
  );

  it("keeps borrowed resource ownership and accepts caller-managed manual completion", async () => {
    const transaction = await connection.transaction();
    const destroy = vi.spyOn(connection, "destroy");
    const commit = vi.spyOn(transaction, "commit");
    const rollback = vi.spyOn(transaction, "rollback");
    try {
      const borrowed = createKnexAdapter(transaction);
      await createAccount(transaction, "manual@example.test");
      await Promise.all([borrowed.close(), adapter.close(), adapter.close()]);
      expect(destroy).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(rollback).not.toHaveBeenCalled();
      expect(await accounts()).toEqual([]);
      expect(await tasks()).toEqual([]);
      await transaction.commit();
      expect(await tasks()).toHaveLength(1);
    } finally {
      if (!transaction.isCompleted()) await transaction.rollback();
      destroy.mockRestore();
      commit.mockRestore();
      rollback.mockRestore();
    }
  });

  it("runs a worker on a separately owned pg pool only after the application commits", async () => {
    const workerPool = new Pool({ connectionString: databaseUrl, max: 4 });
    const handled = vi.fn<(payload: { accountId: number }) => Promise<{ accountId: number }>>(
      async (payload) => ({
        accountId: payload.accountId,
      }),
    );
    const worker = new Worker(new Queue(workerPool), {
      workerName: "separate-knex-worker",
      pollMs: 1,
    }).handle("account.created", handled);
    try {
      const created = await connection.transaction(async (transaction) => {
        const result = await createAccount(transaction, "worker@example.test");
        expect(await worker.runOnce()).toBe(false);
        expect(handled).not.toHaveBeenCalled();
        return result;
      });
      expect(await worker.runOnce()).toBe(true);
      expect(handled).toHaveBeenCalledWith({ accountId: created.account.id }, expect.anything());
      expect((await adapter.admin.getTask(created.taskId))?.state).toBe("succeeded");
    } finally {
      await workerPool.end();
    }
    expect((await adapter.database.query("SELECT 1 AS value")).rows).toEqual([{ value: 1 }]);
  });

  it("demonstrates why the pool queue must not escape into an application transaction", async () => {
    await expect(
      connection.transaction(async (transaction) => {
        await transaction("knex_account").insert({ email: "escape@example.test" });
        await adapter.queue.enqueue("escaped.task", {});
        expect(await tasks()).toHaveLength(1);
        throw new Error("caller rollback");
      }),
    ).rejects.toThrow("caller rollback");
    expect(await accounts()).toEqual([]);
    expect(await tasks()).toHaveLength(1);
  });

  it("preserves ordered batch IDs and transaction-local queue configuration", async () => {
    const configured = createKnexAdapter(connection, { defaultQueue: "knex-batch" });
    await connection.transaction(async (transaction) => {
      const ids = await configured.forTransaction(transaction).enqueueMany([
        { type: "batch.first", payload: { index: 1 } },
        { type: "batch.second", payload: { index: 2 } },
      ]);
      const result = await transaction("workhorse.task")
        .select("id", "task_type", "queue_name")
        .whereIn("id", ids);
      expect(ids.map((id) => result.find((row) => row.id === id)?.task_type)).toEqual([
        "batch.first",
        "batch.second",
      ]);
      expect(result.every((row) => row.queue_name === "knex-batch")).toBe(true);
      expect(await tasks()).toEqual([]);
    });
    expect(await tasks()).toHaveLength(2);
  });

  it("borrows a transaction from another caller-owned Knex instance without closing it", async () => {
    const foreign = knex({ client: "pg", connection: databaseUrl, pool: { min: 0, max: 1 } });
    const destroy = vi.spyOn(foreign, "destroy");
    try {
      await foreign.transaction(async (transaction) => {
        await adapter.forTransaction(transaction).enqueue("foreign.transaction", {});
        expect(await tasks()).toEqual([]);
        expect(
          (await knexQueryable(transaction).query("SELECT pg_backend_pid() AS pid")).rows,
        ).toEqual((await transaction.raw("SELECT pg_backend_pid() AS pid")).rows);
        await adapter.close();
        expect(destroy).not.toHaveBeenCalled();
      });
      expect(await tasks()).toHaveLength(1);
    } finally {
      destroy.mockRestore();
      await foreign.destroy();
    }
  });

  it("rejects response hooks and foreign dialects before execution, including later config mutation", async () => {
    const transformed = knex({
      client: "pg",
      connection: databaseUrl,
      postProcessResponse: (result) => result.rows,
    });
    try {
      expect(() => knexQueryable(transformed)).toThrow(/without postProcessResponse/);
    } finally {
      await transformed.destroy();
    }
    expect(() =>
      knexQueryable({ client: { config: { client: "mysql2" } } } as unknown as KnexExecutor),
    ).toThrow(/client: pg/);
    const queryable = knexQueryable(connection);
    connection.client.config.postProcessResponse = (result: unknown) => result;
    try {
      await expect(queryable.query("SELECT 1")).rejects.toMatchObject({
        cause: { message: expect.stringContaining("postProcessResponse") },
      });
    } finally {
      delete connection.client.config.postProcessResponse;
    }
  });

  it.each([null, [], { rows: null }, { rows: [[1]] }, { rows: [null] }])(
    "rejects malformed native results: %j",
    async (result) => {
      const executor = {
        client: { config: { client: "pg" } },
        raw: () => ({ options: async () => result }),
      } as unknown as KnexExecutor;
      await expect(knexQueryable(executor).query("SELECT 1")).rejects.toMatchObject({
        name: "KnexQueryError",
        cause: { message: expect.stringContaining("object rows") },
      });
    },
  );

  it("returns the last statement's rows for multi-statement result arrays", async () => {
    const result = await adapter.database.query<{ last_value: number }>(
      "SELECT 1; SELECT 2 AS last_value",
    );
    expect(result.rows).toEqual([{ last_value: 2 }]);
  });
});
