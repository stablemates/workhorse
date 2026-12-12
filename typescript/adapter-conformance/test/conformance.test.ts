import {
  createKnexAdapter,
  KnexQueryError,
  knexQueryable,
  type KnexExecutor,
} from "@stablemates/workhorse-knex";
import knex from "knex";
import {
  createDrizzleAdapter,
  DrizzleQueryError,
  drizzleQueryable,
  type DrizzleExecutor,
} from "@stablemates/workhorse-drizzle";
import {
  createKyselyAdapter,
  KyselyQueryError,
  kyselyQueryable,
  type KyselyExecutor,
} from "@stablemates/workhorse-kysely";
import {
  createPrismaAdapter,
  PrismaQueryError,
  prismaQueryable,
  type PrismaExecutor,
} from "@stablemates/workhorse-prisma";
import {
  createTypeOrmAdapter,
  TypeOrmQueryError,
  typeOrmQueryable,
  type TypeOrmExecutor,
} from "@stablemates/workhorse-typeorm";
import {
  type AdapterConnectionPool,
  Admin,
  EnqueueIdempotencyConflictError,
  PROTOCOL_VERSION,
  QueryError,
  RedriveIdempotencyConflictError,
  type Queryable,
  Queue,
  Worker,
  WORKHORSE_SCHEMA_VERSION,
  type WorkhorseAdapter,
} from "@stablemates/workhorse";
import { sql as drizzleSql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { randomUUID } from "node:crypto";
import { CamelCasePlugin, Kysely, PostgresDialect, sql as kyselySql } from "kysely";
import { Pool, type QueryResult, type QueryResultRow } from "pg";
import { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabaseTestHarness } from "../../core/test/support/db.js";
import { answerSchemaCheck } from "../../core/test/support/schema-check.js";
import { prismaMajors } from "./support/prisma.js";

const statement = "SELECT $1::text AS task_id, $2::int AS attempt";
// Every lexical context in which `$N` is text rather than a parameter, around one real parameter.
const lexicalStatement = [
  "SELECT $1::text AS value, '$2' AS literal, E'\\'$2' AS escaped, 1 AS \"$2\",",
  "  $tag$ $2 $$ $tag$ AS body -- $2",
  "/* $2 /* $2 */ $2 */",
].join("\n");
const values = ["task-1", 2] as const;

type Execute = (text: string, parameters: readonly unknown[]) => Promise<QueryResultRow[]>;

interface QueryableProvider {
  name: string;
  QueryError: new (...arguments_: never[]) => Error;
  error: Error;
  expectedCode: string;
  queryable(execute: Execute, pool?: AdapterConnectionPool): Queryable;
  adapter(
    execute: Execute,
    close: () => Promise<void>,
    pool?: AdapterConnectionPool,
  ): { adapter: WorkhorseAdapter<unknown>; transaction: unknown };
}

function pgResult(rows: QueryResultRow[]): QueryResult<QueryResultRow> {
  return { command: "SELECT", rowCount: rows.length, oid: 0, fields: [], rows };
}

function compileDrizzle(query: SQL): { sql: string; params: unknown[] } {
  return query.toQuery({
    casing: undefined as never,
    escapeName: (name) => `"${name}"`,
    escapeParam: (index) => `$${index + 1}`,
    escapeString: (value) => `'${value}'`,
    invokeSource: "indexes",
  });
}

function mockKnex(execute: Execute): KnexExecutor {
  return {
    client: { config: { client: "pg" } },
    raw: () => ({
      options: async (options: { text: string; values: unknown[] }) =>
        pgResult(await execute(options.text, options.values)),
    }),
  } as unknown as KnexExecutor;
}

const queryableProviders: QueryableProvider[] = [
  {
    name: "Knex",
    QueryError: KnexQueryError,
    error: Object.assign(new Error("duplicate secret@example.com"), { code: "23505" }),
    expectedCode: "23505",
    queryable: (execute, pool) => knexQueryable(mockKnex(execute), pool),
    adapter(execute, close, pool) {
      const executor = mockKnex(execute);
      const adapter = createKnexAdapter<KnexExecutor>(executor, {
        close,
        pool,
      }) as WorkhorseAdapter<unknown>;
      return { adapter, transaction: executor };
    },
  },
  {
    name: "Drizzle",
    QueryError: DrizzleQueryError,
    error: Object.assign(new Error("duplicate secret@example.com"), { code: "23505" }),
    expectedCode: "23505",
    queryable(execute, pool) {
      return drizzleQueryable(
        {
          execute: async (query) => {
            const compiled = compileDrizzle(query);
            return pgResult(await execute(compiled.sql, compiled.params));
          },
        } as DrizzleExecutor,
        pool,
      );
    },
    adapter(execute, close, pool) {
      const executor = {
        execute: async (query: SQL) => {
          const compiled = compileDrizzle(query);
          return pgResult(await execute(compiled.sql, compiled.params));
        },
      } as DrizzleExecutor;
      const adapter = createDrizzleAdapter(executor, { close, pool }) as WorkhorseAdapter<unknown>;
      return { adapter, transaction: executor };
    },
  },
  {
    name: "Prisma6",
    QueryError: PrismaQueryError,
    error: Object.assign(new Error("raw query failed for secret@example.com"), {
      code: "P2010",
      meta: { code: "P1001" },
    }),
    expectedCode: "P1001",
    queryable(execute, pool) {
      const executor: PrismaExecutor = {
        $queryRawUnsafe: async <T = unknown>(text: string, ...parameters: unknown[]) =>
          (await execute(text, parameters)) as T,
      };
      return prismaQueryable(executor, pool);
    },
    adapter(execute, close, pool) {
      const executor: PrismaExecutor = {
        $queryRawUnsafe: async <T = unknown>(text: string, ...parameters: unknown[]) =>
          (await execute(text, parameters)) as T,
      };
      const adapter = createPrismaAdapter(executor, { close, pool }) as WorkhorseAdapter<unknown>;
      return { adapter, transaction: executor };
    },
  },
  {
    name: "Prisma7",
    QueryError: PrismaQueryError,
    error: Object.assign(new Error("raw query failed for secret@example.com"), {
      code: "P2010",
      // Prisma 7 nests the driver adapter's error under `meta`, with its SQLSTATE and DETAIL.
      meta: {
        driverAdapterError: Object.assign(new Error("postgres"), {
          cause: { kind: "postgres", code: "P1001", message: "conflict", detail: "{}" },
        }),
      },
    }),
    expectedCode: "P1001",
    queryable(execute, pool) {
      const executor: PrismaExecutor = {
        $queryRawUnsafe: async <T = unknown>(text: string, ...parameters: unknown[]) =>
          (await execute(text, parameters)) as T,
      };
      return prismaQueryable(executor, pool);
    },
    adapter(execute, close, pool) {
      const executor: PrismaExecutor = {
        $queryRawUnsafe: async <T = unknown>(text: string, ...parameters: unknown[]) =>
          (await execute(text, parameters)) as T,
      };
      const adapter = createPrismaAdapter(executor, { close, pool }) as WorkhorseAdapter<unknown>;
      return { adapter, transaction: executor };
    },
  },
  {
    name: "TypeORM",
    QueryError: TypeOrmQueryError,
    error: Object.assign(new Error("query failed"), {
      driverError: Object.assign(new Error("duplicate secret@example.com"), { code: "23505" }),
    }),
    expectedCode: "23505",
    queryable(execute, pool) {
      return typeOrmQueryable(
        {
          query: async <T = unknown>(text: string, parameters: unknown[] = []) =>
            (await execute(text, parameters)) as T,
        },
        pool,
      );
    },
    adapter(execute, close, pool) {
      const executor: TypeOrmExecutor = {
        query: async <T = unknown>(text: string, parameters: unknown[] = []) =>
          (await execute(text, parameters)) as T,
      };
      const adapter = createTypeOrmAdapter(executor, { close, pool }) as WorkhorseAdapter<unknown>;
      return { adapter, transaction: executor };
    },
  },
  {
    name: "Kysely",
    QueryError: KyselyQueryError,
    error: Object.assign(new Error("query failed for secret@example.com"), {
      cause: Object.assign(new Error("database rejected query"), { code: "23505" }),
    }),
    expectedCode: "23505",
    queryable(execute, pool) {
      return kyselyQueryable(
        {
          executeQuery: async (query) => ({ rows: await execute(query.sql, query.parameters) }),
        } as KyselyExecutor,
        pool,
      );
    },
    adapter(execute, close, pool) {
      const executor = {
        executeQuery: async <R>(query: { sql: string; parameters: readonly unknown[] }) => ({
          rows: (await execute(query.sql, query.parameters)) as R[],
        }),
      } as KyselyExecutor;
      const adapter = createKyselyAdapter(executor, { close, pool }) as WorkhorseAdapter<unknown>;
      return { adapter, transaction: executor };
    },
  },
];

describe("Kysely plugin-free statements", () => {
  it.each([
    ["committed", { isCommitted: true, isRolledBack: false }, /already committed/],
    ["rolled back", { isCommitted: false, isRolledBack: true }, /already rolled back/],
  ])(
    "refuses a statement after the caller's transaction is %s, also when the plugin-free copy runs it",
    async (_case, state, message) => {
      // Kysely 0.29.0 to 0.29.6 give the plugin-free copy its own completion state.
      const copy = vi.fn<Execute>(async () => [{ task_id: "task-1" }]);
      const executor = {
        ...state,
        executeQuery: async () => {
          throw new Error("the adapter must not use the executor with plugins");
        },
        withoutPlugins: () => ({
          executeQuery: async <R>(query: { sql: string; parameters: readonly unknown[] }) => ({
            rows: (await copy(query.sql, query.parameters)) as R[],
          }),
        }),
      } as unknown as KyselyExecutor;

      const failure = await kyselyQueryable(executor)
        .query(statement, values)
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(KyselyQueryError);
      expect((failure as KyselyQueryError).cause).toMatchObject({
        message: expect.stringMatching(message),
      });
      expect(copy).not.toHaveBeenCalled();
    },
  );

  it("sends each statement through the plugin-free copy of the executor", async () => {
    const copy = vi.fn<Execute>(async () => [{ task_id: "task-1" }]);
    const withoutPlugins = vi.fn<() => KyselyExecutor>(
      () =>
        ({
          executeQuery: async <R>(query: { sql: string; parameters: readonly unknown[] }) => ({
            rows: (await copy(query.sql, query.parameters)) as R[],
          }),
        }) as KyselyExecutor,
    );
    const queryable = kyselyQueryable({
      executeQuery: async () => {
        throw new Error("the adapter must not use the executor with plugins");
      },
      withoutPlugins,
    } as unknown as KyselyExecutor);

    await queryable.query(statement, values);
    await queryable.query(statement, values);

    expect(withoutPlugins).toHaveBeenCalledOnce();
    expect(copy).toHaveBeenCalledTimes(2);
  });
});

const lendingPool = (max: number): AdapterConnectionPool => ({
  connect: vi.fn<() => Promise<void>>(async () => undefined),
  options: { max },
  query: async <R extends QueryResultRow = QueryResultRow>() => pgResult([]) as QueryResult<R>,
});

describe.each(queryableProviders)("$name queryable contract", (provider) => {
  const queue = (lent?: AdapterConnectionPool) =>
    new Queue(
      provider.queryable(
        vi.fn<Execute>(async () => []),
        lent,
      ),
    );

  it("preserves statements, positional values, row order, and result metadata", async () => {
    const execute = vi.fn<Execute>(async () => [{ task_id: "task-1" }, { task_id: "task-2" }]);

    const result = await provider.queryable(execute).query(statement, values);

    expect(execute).toHaveBeenCalledWith(statement, values);
    expect(result).toMatchObject({
      command: "",
      rowCount: 2,
      oid: 0,
      fields: [],
      rows: [{ task_id: "task-1" }, { task_id: "task-2" }],
    });
  });

  it("sends $N inside literals, identifiers, comments, and dollar quotes unmodified", async () => {
    const execute = vi.fn<Execute>(async () => []);

    await provider.queryable(execute).query(lexicalStatement, ["bound"]);

    expect(execute).toHaveBeenCalledWith(lexicalStatement, ["bound"]);
  });

  it("retains the driver error shape and does not expose parameter values", async () => {
    const execute = vi.fn<Execute>(async () => {
      throw provider.error;
    });

    const failure = await provider
      .queryable(execute)
      .query("SELECT $1::text", ["secret@example.com"])
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(provider.QueryError);
    expect(failure).toMatchObject({
      cause: provider.error,
      code: provider.expectedCode,
      statement: "SELECT $1::text",
    });
    expect((failure as Error).message).not.toContain("secret@example.com");
  });

  it("passes translated and caller errors through without wrapping them again", async () => {
    const failures = [
      new QueryError("conformance", statement, new Error("driver failure")),
      new RangeError("placeholder failure"),
    ];

    for (const expected of failures) {
      const execute = vi.fn<Execute>(async () => {
        throw expected;
      });

      await expect(provider.queryable(execute).query(statement, values)).rejects.toBe(expected);
    }
  });

  it("lets a worker reserve its heartbeat connection from an attached pool", () => {
    expect(() => new Worker(queue(lendingPool(4)))).not.toThrow();
    expect(() => new Worker(queue(lendingPool(2)))).toThrow(/allows 2 connections/);
    expect(() => new Worker(queue())).toThrow(/needs a pool of at least 3 connections/);
  });

  // Prisma 6 and Prisma 7 run the same adapter package.
  const adapterName = provider.name.replace(/\d+$/, "");

  it.each([
    ["no pool", undefined, /no connect\(\)/],
    ["a pool of 2", 2, /allows 2 connections and needs at least 3/],
  ])("refuses a worker on %s, and names the adapter and its pool step", (_case, max, size) => {
    const { adapter } = provider.adapter(
      vi.fn<Execute>(async () => []),
      async () => undefined,
      max === undefined ? undefined : lendingPool(max),
    );
    const failure = (() => {
      try {
        adapter.createWorker();
      } catch (error) {
        return error as Error;
      }
      throw new Error("expected createWorker() to throw");
    })();

    expect(failure.message).toMatch(new RegExp(`^${adapterName} adapter cannot create a worker: `));
    expect(failure.message).toMatch(size);
    expect(failure.message).toMatch(/pool option/);
    expect(failure.message).not.toMatch(/sharedHeartbeats/);
  });

  it("creates a worker on an explicit pool of 3", () => {
    const { adapter } = provider.adapter(
      vi.fn<Execute>(async () => []),
      async () => undefined,
      lendingPool(3),
    );

    expect(() => adapter.createWorker()).not.toThrow();
  });

  it("adapts transactions and closes configured resources once", async () => {
    const execute = vi.fn<Execute>(async (text) =>
      // The queue runs the compatibility check on the transaction before its first statement.
      text.includes("FROM workhorse.protocol_version")
        ? [
            { kind: "protocol", version: PROTOCOL_VERSION },
            { kind: "schema", version: WORKHORSE_SCHEMA_VERSION },
          ]
        : [
            {
              ordinal: 1,
              task_id: "00000000-0000-4000-8000-000000000001",
              outcome: "accepted",
            },
          ],
    );
    const close = vi.fn<() => Promise<void>>(async () => undefined);
    const { adapter, transaction } = provider.adapter(execute, close);

    await adapter.forTransaction(transaction).enqueue("test", { value: true });
    await Promise.all([adapter.close(), adapter.close()]);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenLastCalledWith(
      expect.stringContaining("enqueue_many_v1"),
      expect.anything(),
    );
    expect(close).toHaveBeenCalledOnce();
  });
});

const database = createDatabaseTestHarness(import.meta.url, {
  max: 8,
  extraSchemas: ["public"],
});
const { databaseUrl, pool } = database;
// Drizzle's own pool lends the worker its listener and heartbeat connections, so it needs room.
const drizzlePool = new Pool({ connectionString: databaseUrl, max: 4 });
const drizzleDatabase = drizzle({ client: drizzlePool });
const drizzleAdapter = createDrizzleAdapter(drizzleDatabase, { close: () => drizzlePool.end() });
const dmyOptions = {
  connectionString: databaseUrl,
  max: 1,
  options: "-c DateStyle=SQL,DMY -c TimeZone=UTC -c extra_float_digits=-3",
};
const dmyPg = new Pool(dmyOptions);
const dmyDrizzle = new Pool(dmyOptions);
const dmyAdapter = createDrizzleAdapter(drizzle({ client: dmyDrizzle }));
const kyselyPool = new Pool({ connectionString: databaseUrl, max: 2 });
const kyselyDatabase = new Kysely<Record<string, never>>({
  dialect: new PostgresDialect({ pool: kyselyPool }),
});
const kyselyAdapter = createKyselyAdapter(kyselyDatabase, {
  pool,
  close: () => kyselyDatabase.destroy(),
});
// A result plugin renames every row key and every nested JSON key, for example `task_id` to `taskId`.
// The adapter must run its statements without it.
const kyselyCamelCasePool = new Pool({ connectionString: databaseUrl, max: 2 });
const kyselyCamelCaseDatabase = new Kysely<Record<string, never>>({
  dialect: new PostgresDialect({ pool: kyselyCamelCasePool }),
  plugins: [new CamelCasePlugin()],
});
const kyselyCamelCaseAdapter = createKyselyAdapter(kyselyCamelCaseDatabase, {
  pool,
  close: () => kyselyCamelCaseDatabase.destroy(),
});
const knexDatabase = knex({ client: "pg", connection: databaseUrl, pool: { min: 0, max: 2 } });
const knexAdapter = createKnexAdapter(knexDatabase, { pool, close: () => knexDatabase.destroy() });
const prismaProviders = prismaMajors.map((major) => {
  const client = major.createClient(databaseUrl);
  const adapter = createPrismaAdapter(client, { pool, close: () => client.$disconnect() });
  return { name: major.name, client, adapter };
});
const typeOrmDatabase = new DataSource({
  type: "postgres",
  url: databaseUrl,
  entities: [],
  synchronize: false,
  // TypeORM's own pool (driver.master) lends the worker its dedicated connections.
  extra: { max: 4 },
});
const typeOrmAdapter = createTypeOrmAdapter(typeOrmDatabase, {
  close: () => typeOrmDatabase.destroy(),
});

interface IntegrationProvider {
  name: string;
  errorType: new (...arguments_: never[]) => Error;
  adapter: WorkhorseAdapter<unknown>;
  /**
   * What the provider's transaction call does when PostgreSQL answers its COMMIT with ROLLBACK,
   * because a statement aborted the transaction. Kysely checks the answer from 0.29.8; the others
   * do not.
   */
  abortedCommit: "resolves" | "rejects";
  transaction(value: string, run: (queue: Queue) => Promise<void>): Promise<void>;
}

const integrationProviders: IntegrationProvider[] = [
  {
    name: "Knex",
    errorType: KnexQueryError,
    adapter: knexAdapter as WorkhorseAdapter<unknown>,
    abortedCommit: "resolves",
    transaction: (value, run) =>
      knexDatabase.transaction(async (transaction) => {
        await transaction("public.adapter_conformance").insert({ provider: "Knex", value });
        await run(knexAdapter.forTransaction(transaction));
      }),
  },
  {
    name: "Drizzle",
    errorType: DrizzleQueryError,
    adapter: drizzleAdapter as WorkhorseAdapter<unknown>,
    abortedCommit: "resolves",
    transaction: (value, run) =>
      drizzleDatabase.transaction(async (transaction) => {
        await transaction.execute(
          drizzleSql`INSERT INTO public.adapter_conformance (provider, value) VALUES (${"Drizzle"}, ${value})`,
        );
        await run(drizzleAdapter.forTransaction(transaction));
      }),
  },
  ...prismaProviders.map(({ name, client, adapter }): IntegrationProvider => ({
    name,
    errorType: PrismaQueryError,
    adapter: adapter as WorkhorseAdapter<unknown>,
    abortedCommit: "resolves",
    transaction: (value, run) =>
      client.$transaction(async (transaction) => {
        await transaction.$executeRawUnsafe(
          "INSERT INTO public.adapter_conformance (provider, value) VALUES ($1, $2)",
          name,
          value,
        );
        await run(adapter.forTransaction(transaction));
      }),
  })),
  {
    name: "TypeORM",
    errorType: TypeOrmQueryError,
    adapter: typeOrmAdapter as WorkhorseAdapter<unknown>,
    abortedCommit: "resolves",
    transaction: (value, run) =>
      typeOrmDatabase.transaction(async (transaction) => {
        await transaction.query(
          "INSERT INTO public.adapter_conformance (provider, value) VALUES ($1, $2)",
          ["TypeORM", value],
        );
        await run(typeOrmAdapter.forTransaction(transaction));
      }),
  },
  {
    name: "Kysely",
    errorType: KyselyQueryError,
    adapter: kyselyAdapter as WorkhorseAdapter<unknown>,
    abortedCommit: "rejects",
    transaction: (value, run) =>
      kyselyDatabase.transaction().execute(async (transaction) => {
        await kyselySql`INSERT INTO public.adapter_conformance (provider, value) VALUES (${"Kysely"}, ${value})`.execute(
          transaction,
        );
        await run(kyselyAdapter.forTransaction(transaction));
      }),
  },
  {
    name: "KyselyCamelCase",
    errorType: KyselyQueryError,
    adapter: kyselyCamelCaseAdapter as WorkhorseAdapter<unknown>,
    abortedCommit: "rejects",
    transaction: (value, run) =>
      kyselyCamelCaseDatabase.transaction().execute(async (transaction) => {
        await kyselySql`INSERT INTO public.adapter_conformance (provider, value) VALUES (${"KyselyCamelCase"}, ${value})`.execute(
          transaction,
        );
        await run(kyselyCamelCaseAdapter.forTransaction(transaction));
      }),
  },
];

beforeAll(async () => {
  await database.setup();
  await typeOrmDatabase.initialize();
  await pool.query(
    "CREATE TABLE public.adapter_conformance (provider text NOT NULL, value text NOT NULL, PRIMARY KEY (provider, value))",
  );
});

beforeEach(async () => {
  await database.reset();
});

afterAll(async () => {
  await Promise.all([
    ...integrationProviders.map(({ adapter }) => adapter.close()),
    dmyPg.end(),
    dmyDrizzle.end(),
  ]);
  await database.teardown();
});

describe("TypeORM worker pool", () => {
  it("finds the node-postgres pool TypeORM creates as driver.master", () => {
    // TypeORM keeps the pool on a public but undocumented field; this pins the accessor.
    const master = (typeOrmDatabase.driver as unknown as { master?: unknown }).master;
    expect(master).toBeInstanceOf(Pool);
    expect(() => typeOrmAdapter.createWorker()).not.toThrow();
  });
});

describe.each([
  ["Kysely", kyselyDatabase, kyselyAdapter],
  ["KyselyCamelCase", kyselyCamelCaseDatabase, kyselyCamelCaseAdapter],
] as const)("%s controlled transaction", (name, kysely, adapter) => {
  it.each(["commit", "rollback"] as const)(
    "refuses an enqueue on a queue kept after %s",
    async (finish) => {
      const transaction = await kysely.startTransaction().execute();
      const queue = adapter.forTransaction(transaction);
      await queue.enqueue(`${name}.controlled.before`, { account_id: 7 });
      await transaction[finish]().execute();

      await expect(queue.enqueue(`${name}.controlled.after`, null)).rejects.toBeInstanceOf(
        KyselyQueryError,
      );
      expect((await pool.query("SELECT task_type FROM workhorse.task")).rows).toEqual(
        finish === "commit" ? [{ task_type: `${name}.controlled.before` }] : [],
      );
    },
  );
});

describe.each(integrationProviders)("$name built-package conformance", (provider) => {
  it("commits and rolls back queue writes with the caller-owned transaction", async () => {
    await provider.transaction("committed", (queue) =>
      queue
        .enqueue(`${provider.name}.transaction.commit`, { committed: true })
        .then(() => undefined),
    );
    await expect(
      provider.transaction("rolled-back", async (queue) => {
        await queue.enqueue(`${provider.name}.transaction.rollback`, { committed: false });
        throw new Error("rollback requested");
      }),
    ).rejects.toThrow("rollback requested");

    expect(
      (await pool.query("SELECT provider, value FROM public.adapter_conformance")).rows,
    ).toEqual([{ provider: provider.name, value: "committed" }]);
    expect((await pool.query("SELECT task_type FROM workhorse.task")).rows).toEqual([
      { task_type: `${provider.name}.transaction.commit` },
    ]);
  });

  it("returns the task id of an enqueue in the caller-owned transaction", async () => {
    let taskId: unknown;
    await provider.transaction("enqueued", async (queue) => {
      taskId = await queue.enqueue(`${provider.name}.transaction.id`, { account_id: 7 });
    });

    expect(taskId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect((await pool.query("SELECT id::text FROM workhorse.task")).rows).toEqual([
      { id: taskId },
    ]);
  });

  it("returns payload keys as the caller wrote them", async () => {
    const payload = { account_id: 7, nested: { user_name: "a", items: [{ line_total: 2 }] } };
    const taskId = await provider.adapter.queue.enqueue(`${provider.name}.payload.keys`, payload);

    const snapshot = await provider.adapter.admin.getTask(taskId);

    expect(snapshot?.id).toBe(taskId);
    expect(snapshot?.payload).toEqual(payload);
  });

  it("loses the business row when the callback catches an enqueue conflict", async () => {
    const type = `${provider.name}.transaction.conflict`;
    const idempotency = { key: `${provider.name}-transaction-conflict` };
    await provider.adapter.queue.enqueue(type, { version: 1 }, { idempotency });
    let caught: unknown;

    // The conflict aborts the transaction, so PostgreSQL answers the COMMIT with ROLLBACK.
    const committed = provider.transaction("caught-conflict", async (queue) => {
      try {
        await queue.enqueue(type, { version: 2 }, { idempotency });
      } catch (error) {
        caught = error;
      }
    });

    const settled = await committed.then(
      () => "resolves" as const,
      () => "rejects" as const,
    );

    expect(settled).toBe(provider.abortedCommit);
    expect(caught).toBeInstanceOf(EnqueueIdempotencyConflictError);
    expect(
      (await pool.query("SELECT provider, value FROM public.adapter_conformance")).rows,
    ).toEqual([]);
    expect((await pool.query("SELECT payload FROM workhorse.task")).rows).toEqual([
      { payload: { version: 1 } },
    ]);
  });

  it("uses the provider pool for concurrent queue operations", async () => {
    const ids = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        provider.adapter.queue.enqueue(`${provider.name}.pooled`, { index }),
      ),
    );

    expect(new Set(ids).size).toBe(6);
  });

  it("returns Date instances for every task snapshot timestamp", async () => {
    const workerId = `${provider.name}-snapshot-worker`;
    const taskId = await provider.adapter.queue.enqueue(
      `${provider.name}.snapshot`,
      { provider: provider.name },
      { deadline: new Date(Date.now() + 60_000) },
    );
    const claimed = await provider.adapter.queue.claim(workerId);
    expect(claimed?.id).toBe(taskId);
    await provider.adapter.queue.updateProgress(claimed!, workerId, { completed: 1 });
    await provider.adapter.queue.cancel(taskId, {
      requestedBy: `${provider.name}-operator`,
      reason: "timestamp conformance",
    });

    const snapshot = await provider.adapter.admin.getTask(taskId);

    expect(snapshot).not.toBeNull();
    expect(snapshot!.deadlineAt).toBeInstanceOf(Date);
    expect(snapshot!.runAt).toBeInstanceOf(Date);
    expect(snapshot!.cancelRequestedAt).toBeInstanceOf(Date);
    expect(snapshot!.progress?.createdAt).toBeInstanceOf(Date);
    expect(snapshot!.progress?.updatedAt).toBeInstanceOf(Date);
    expect(snapshot!.createdAt).toBeInstanceOf(Date);
    expect(snapshot!.updatedAt).toBeInstanceOf(Date);
  });

  it("uses the configured notification capability to wake a worker", async () => {
    const handled: string[] = [];
    const claim = vi.spyOn(provider.adapter.queue, "claimMany");
    const worker = provider.adapter
      .createWorker({
        workerName: `${provider.name}-notification-worker`,
        pollMs: 15_000,
        registryIntervalMs: 0,
      })
      .handle<{ message: string }>(`${provider.name}.notification`, ({ message }) => {
        handled.push(message);
        return null;
      });

    const running = worker.run();
    try {
      await vi.waitFor(() => expect(claim).toHaveBeenCalled());
      await provider.adapter.queue.enqueue(`${provider.name}.notification`, { message: "prompt" });
      await vi.waitFor(() => expect(handled).toEqual(["prompt"]), { timeout: 1_000 });
    } finally {
      worker.stop();
      await running;
      claim.mockRestore();
    }
  });

  it("binds only the parameters PostgreSQL sees outside literals and comments", async () => {
    const result = await provider.adapter.database.query(lexicalStatement, ["bound"]);

    expect(result.rows).toEqual([
      { value: "bound", literal: "$2", escaped: "'$2", $2: 1, body: " $2 $$ " },
    ]);
  });

  it("translates the real driver error shape and retains PostgreSQL's SQLSTATE", async () => {
    const failure = await provider.adapter.database
      .query("SELECT * FROM public.adapter_conformance_missing")
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(provider.errorType);
    expect(failure).toMatchObject({ code: "42P01" });
  });

  it("preserves Workhorse's typed conflicts through the provider wrapper", async () => {
    const idempotency = { key: `${provider.name}-provider-conflict` };
    await provider.adapter.queue.enqueue(
      `${provider.name}.conflict`,
      { version: 1 },
      { idempotency },
    );

    await expect(
      provider.adapter.queue.enqueue(`${provider.name}.conflict`, { version: 2 }, { idempotency }),
    ).rejects.toBeInstanceOf(EnqueueIdempotencyConflictError);
  });

  it("preserves typed redrive replay conflicts through the provider wrapper", async () => {
    const type = `${provider.name}.redrive`;
    const sourceTaskId = await provider.adapter.queue.enqueue(
      type,
      { provider: provider.name },
      { maxAttempts: 1 },
    );
    const claimed = await provider.adapter.queue.claim(`${provider.name}-redrive-worker`);
    expect(claimed?.id).toBe(sourceTaskId);
    expect(
      await provider.adapter.queue.fail(
        claimed!,
        `${provider.name}-redrive-worker`,
        new Error("redrive me"),
      ),
    ).toBe("failed");
    const request = {
      actor: `${provider.name}-operator`,
      reason: "conformance",
      requestId: `${provider.name}-redrive-request`,
    };

    await provider.adapter.admin.redrive(sourceTaskId, request);

    await expect(
      provider.adapter.admin.redrive(sourceTaskId, { ...request, reason: "different" }),
    ).rejects.toBeInstanceOf(RedriveIdempotencyConflictError);
  });
});

it.each([null, 0, "", " ", "1.0", "1e3", "0x10", "8640000000000001", "9007199254740992"])(
  "rejects invalid worker registry timestamps from an adapter: %j",
  async (value) => {
    const queryable = drizzleQueryable({
      execute: async () =>
        pgResult([{ paused: false, paused_at_ms: null, last_heartbeat_at_ms: value }]),
    });
    const admin = new Admin(answerSchemaCheck(queryable));
    await expect(admin.listWorkers()).rejects.toThrow(/invalid last_heartbeat_at timestamp/);
  },
);

const workerRegistryProviders = [
  { name: "pg", queue: new Queue(pool), admin: new Admin(pool) },
  { name: "pg SQL,DMY", queue: new Queue(dmyPg), admin: new Admin(dmyPg) },
  { name: "Drizzle SQL,DMY", queue: dmyAdapter.queue, admin: dmyAdapter.admin },
  ...integrationProviders.map(({ name, adapter }) => ({
    name,
    queue: adapter.queue,
    admin: adapter.admin,
  })),
];

describe.each(workerRegistryProviders)("$name worker registry timestamps", (provider) => {
  it.each(["2026-05-04", "2026-05-13"])(
    "preserves instants through pause and resume on %s",
    async (day) => {
      const workerId = `${provider.name}-registry-worker`;
      const audit = (requestId: string) => ({
        actor: `${provider.name}-operator`,
        reason: "timestamp conformance",
        requestId,
      });
      await provider.queue.registerWorker({
        workerId,
        instanceId: randomUUID(),
        hostname: "conformance-host",
        pid: 4242,
        concurrency: 1,
        activeSlots: 0,
        draining: false,
      });

      const startedAt = new Date(`${day}T01:02:03.456Z`);
      const lastHeartbeatAt = new Date(`${day}T12:34:56.789Z`);
      await pool.query(
        `UPDATE workhorse.worker_registry
          SET started_at = $2, last_heartbeat_at = $3::timestamptz + interval '999 microseconds'
        WHERE worker_id = $1`,
        [workerId, startedAt, lastHeartbeatAt],
      );
      const running = { workerId, paused: false, pausedAt: null, lastHeartbeatAt };
      expect(await provider.admin.listWorkers()).toMatchObject([{ ...running, startedAt }]);

      const paused = await provider.admin.setWorkerPaused(
        workerId,
        true,
        audit(`${workerId}-pause`),
      );
      const { rows } = await pool.query<{ paused_at: Date }>(
        "SELECT paused_at FROM workhorse.worker_registry WHERE worker_id = $1",
        [workerId],
      );
      const pausedAt = rows[0]!.paused_at;
      expect(pausedAt).toBeInstanceOf(Date);
      const pausedWorker = { workerId, paused: true, pausedAt, lastHeartbeatAt };
      expect(paused).toMatchObject(pausedWorker);
      expect(await provider.admin.listWorkers()).toMatchObject([{ ...pausedWorker, startedAt }]);

      const resumed = await provider.admin.setWorkerPaused(
        workerId,
        false,
        audit(`${workerId}-resume`),
      );
      expect(resumed).toMatchObject(running);
      expect(await provider.admin.listWorkers()).toMatchObject([{ ...running, startedAt }]);
    },
  );
});
