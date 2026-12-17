import { setTimeout as sleep } from "node:timers/promises";
import { Client, DatabaseError, type PoolClient, type QueryResultRow } from "pg";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  DEFAULT_IDEMPOTENCY_SCOPE,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  DependencyLimitExceededError,
  EnqueueIdempotencyConflictError,
  type EnqueueOptions,
  installSchema,
  type Json,
  MAX_ENQUEUE_BATCH_SIZE,
  MAX_EXECUTION_TIMEOUT_MS,
  MAX_IDEMPOTENCY_KEY_BYTES,
  MAX_IDEMPOTENCY_SCOPE_BYTES,
  MAX_IDEMPOTENCY_TTL_MS,
  MAX_TASK_DEPENDENTS,
  MAX_THROTTLE_WINDOW_MS,
  TaskContractValidationError,
  TaskTypeContracts,
  TaskValueSizeLimitError,
  Queue,
  type Queryable,
  Worker,
  WORKHORSE_SCHEMA_VERSION,
} from "../src/index.js";
import { jsonbTextBytes } from "../src/queue/enqueue-contracts.js";
import { createIntegrationTestContext } from "./support/integration.js";

const {
  pool,
  queue,
  databaseUrl,
  safeKeyDigest,
  safeKeyPreview,
  admin,
  adminAudit,
  waitForDatabaseCondition,
} = createIntegrationTestContext(import.meta.url);

/**
 * Makes a debounced task ready while its debounce identity stays live. That is the state a manual
 * release left behind before schema version 11, so it pins what replacement does with it.
 */
async function releaseInsideDebounceWindow(taskId: string): Promise<void> {
  const released = await pool.query(
    `UPDATE workhorse.task_runtime
        SET state = 'ready', run_at = clock_timestamp(), ready_at = clock_timestamp(),
            sequence = nextval('workhorse.ready_sequence_seq'), updated_at = clock_timestamp()
      WHERE task_id = $1 AND state = 'scheduled'`,
    [taskId],
  );
  expect(released.rowCount).toBe(1);
}

/** The task definition, runtime row, and debounce identity, whole. */
async function debouncedTaskRows(taskId: string): Promise<Record<string, unknown>> {
  const result = await pool.query<Record<string, unknown>>(
    `SELECT to_jsonb(task) AS task, to_jsonb(runtime) AS runtime,
            (SELECT jsonb_agg(to_jsonb(identity) - 'idempotency_key_hash')
               FROM workhorse.enqueue_idempotency identity
              WHERE identity.task_id = task.id) AS identity
       FROM workhorse.task task
       JOIN workhorse.task_runtime runtime ON runtime.task_id = task.id
      WHERE task.id = $1`,
    [taskId],
  );
  return result.rows[0]!;
}

/** The contract fields that schedule sync stored on one schedule of the override tests. */
async function storedSchedule(name: string): Promise<Record<string, unknown>[]> {
  const result = await pool.query<Record<string, unknown>>(
    `SELECT contract_version, payload_max_bytes, result_max_bytes,
            payload_redact_keys, result_redact_keys
       FROM workhorse.schedule_definition
      WHERE namespace = 'contract-override' AND schedule_name = $1`,
    [name],
  );
  return result.rows;
}

/** The number of identity rows that bind `key` in the `time-zone` scope. */
async function timeZoneBindings(key: string): Promise<number> {
  const counted = await pool.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM workhorse.enqueue_idempotency
      WHERE idempotency_scope = 'time-zone'
        AND idempotency_key_hash = workhorse.idempotency_key_hash_v1('time-zone', $1)`,
    [key],
  );
  return counted.rows[0]!.count;
}

const dependencyCoalescingCases = [
  ["debounce", "prerequisiteTaskId"],
  ["debounce", "dependencies"],
  ["throttle", "prerequisiteTaskId"],
  ["throttle", "dependencies"],
] as const;

function dependencyBearingCoalescingOptions(
  coalescingMode: (typeof dependencyCoalescingCases)[number][0],
  dependencyOption: (typeof dependencyCoalescingCases)[number][1],
  prerequisiteTaskId: string,
  scope: string,
): EnqueueOptions {
  const dependency =
    dependencyOption === "prerequisiteTaskId"
      ? { prerequisiteTaskId }
      : {
          dependencies: {
            prerequisiteTaskIds: [prerequisiteTaskId],
            onSuccess: "release" as const,
            onFailure: "fail" as const,
            onCancellation: "cancel" as const,
          },
        };
  const coalescing =
    coalescingMode === "debounce"
      ? {
          debounce: {
            key: dependencyOption,
            scope,
            windowMs: 60_000,
            schedule: "reset" as const,
          },
        }
      : { throttle: { key: dependencyOption, scope, windowMs: 60_000 } };
  return { ...coalescing, ...dependency } as unknown as EnqueueOptions;
}

/** Fills a new prerequisite with MAX_TASK_DEPENDENTS dependents, so one more edge overflows. */
async function fullPrerequisite(label: string): Promise<string> {
  const prerequisiteId = await queue.enqueue(`multi-invalid-${label}`, null);
  await queue.enqueueMany(
    Array.from({ length: MAX_TASK_DEPENDENTS }, (_unused, index) => ({
      type: `multi-invalid-${label}-dependent`,
      payload: { index },
      options: { prerequisiteTaskId: prerequisiteId },
    })),
  );
  return prerequisiteId;
}

async function batchTaskCount(): Promise<number> {
  const counted = await pool.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM workhorse.task WHERE task_type LIKE 'batch-%'",
  );
  return counted.rows[0]!.count;
}

const runBatch = async (order: readonly [string, string]) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '2s'");
    const ids = await queue.enqueueMany(
      order.map((key) => ({
        type: `deadlock-${key}`,
        payload: { key },
        options: { idempotency: { key, scope: "deadlock", ttlMs: 60_000 } },
      })),
      client,
    );
    await client.query("COMMIT");
    return ids;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

async function storedExecutionTimeout(id: string): Promise<string | null> {
  const result = await pool.query<{ execution_timeout_ms: string | null }>(
    "SELECT execution_timeout_ms::text FROM workhorse.task WHERE id = $1::uuid",
    [id],
  );
  return result.rows[0]!.execution_timeout_ms;
}

describe("enqueue contracts", () => {
  it("keeps the pg error when a new cost exceeds the configured burst", async () => {
    const budget = "invoices";
    await queue.syncBudgets("payments", [
      { name: budget, rate: { limit: 1, intervalMs: 1000, burst: 1 } },
    ]);
    const result = queue.enqueue("invoice.send", null, { budget, budgetCost: 2 });
    await expect(result).rejects.toBeInstanceOf(DatabaseError);
    await expect(result).rejects.toMatchObject({
      code: "P0001",
      message: "budgetCost exceeds the configured budget burst",
    });
  });

  it.each([undefined, 1, 2])(
    "leaves the budget name byte limit to PostgreSQL for cost %s",
    async (budgetCost) => {
      const budget = "é".repeat(128);
      const options = budgetCost === undefined ? { budget } : { budget, budgetCost };
      const taskId = await queue.enqueue("invoice.send", null, options);
      expect(await admin.getTask(taskId)).toMatchObject({ budget, budgetCost: budgetCost ?? 1 });
      await expect(
        queue.enqueue("invoice.send", null, { ...options, budget: `${budget}a` }),
      ).rejects.toMatchObject({
        code: "P0001",
        message: "budget must contain between 1 and 256 UTF-8 bytes",
      });
    },
  );

  it("keeps the server check for an empty budget without a cost", async () => {
    await expect(queue.enqueue("invoice.send", null, { budget: "" })).rejects.toMatchObject({
      code: "P0001",
      message: "budget must contain between 1 and 256 UTF-8 bytes",
    });
  });

  it("uses the synchronized contract cache for one-statement batch enqueue", async () => {
    let queryCount = 0;
    const countedDatabase: Queryable = {
      query(statement, values) {
        queryCount += 1;
        return pool.query(statement, values as unknown[]);
      },
    };
    const contractedQueue = new Queue(countedDatabase, "default", {
      contracts: {
        "cached.batch": {
          currentVersion: "1",
          versions: { "1": { payloadSchema: { type: "object" } } },
        },
      },
    });
    await contractedQueue.syncContracts();
    queryCount = 0;

    await contractedQueue.enqueueMany(
      Array.from({ length: 100 }, (_, value) => ({
        type: "cached.batch",
        payload: { value },
      })),
    );

    expect(queryCount).toBe(1);
  });

  it("serializes an enqueue payload once before sending the batch", async () => {
    const toJSON = vi.fn<() => { value: number }>(() => ({ value: 1 }));
    let serializedInput = "";
    const transaction: Queryable = {
      async query(_statement, values) {
        serializedInput = String(values?.[0]);
        return {
          rows: [
            {
              ordinal: 1,
              task_id: "123e4567-e89b-42d3-a456-426614174000",
              outcome: "accepted",
              reason: null,
              contract_mismatch: null,
            },
          ],
        } as never;
      },
    };

    await queue.enqueue("serialize-once", { toJSON } as unknown as Json, {}, transaction);

    expect(toJSON).toHaveBeenCalledOnce();
    expect(JSON.parse(serializedInput)).toMatchObject([{ payload: { value: 1 } }]);
  });

  it("serializes a completion result once before sending it", async () => {
    const taskId = await queue.enqueue("serialize-result-once", {});
    const claimed = await queue.claim("serialize-result-worker");
    expect(claimed?.id).toBe(taskId);
    const toJSON = vi.fn<() => { value: number }>(() => ({ value: 1 }));

    await queue.complete(claimed!, "serialize-result-worker", { toJSON } as unknown as Json);

    expect(toJSON).toHaveBeenCalledOnce();
    await expect(admin.getTask(taskId)).resolves.toMatchObject({ result: { value: 1 } });
  });

  it("makes keyed ingress modes and dependency forms mutually exclusive in EnqueueOptions", () => {
    type IdempotencyAndDebounce = {
      idempotency: { key: string };
      debounce: { key: string; windowMs: number; schedule: "reset" };
    } extends EnqueueOptions
      ? true
      : false;
    type DebounceWithDependencies = {
      debounce: { key: string; windowMs: number; schedule: "reset" };
      dependencies: {
        prerequisiteTaskIds: readonly string[];
        onSuccess: "release";
        onFailure: "fail";
        onCancellation: "cancel";
      };
    } extends EnqueueOptions
      ? true
      : false;
    type DualDependencyForms = {
      prerequisiteTaskId: string;
      dependencies: {
        prerequisiteTaskIds: readonly string[];
        onSuccess: "release";
        onFailure: "fail";
        onCancellation: "cancel";
      };
    } extends EnqueueOptions
      ? true
      : false;

    expectTypeOf<IdempotencyAndDebounce>().toEqualTypeOf<false>();
    expectTypeOf<DebounceWithDependencies>().toEqualTypeOf<false>();
    expectTypeOf<DualDependencyForms>().toEqualTypeOf<false>();
  });

  it("rejects invalid and oversized payloads before accepting a durable task", async () => {
    const contractedQueue = new Queue(pool, "default", {
      contracts: {
        "mail.send": {
          currentVersion: "2026-08-10",
          versions: {
            "2026-08-10": {
              payloadSchema: {
                type: "object",
                required: ["recipient"],
                properties: { recipient: { type: "string" } },
              },
              maxPayloadBytes: 64,
            },
          },
        },
      },
    });

    await expect(contractedQueue.enqueue("mail.send", { recipient: 42 })).rejects.toBeInstanceOf(
      TaskContractValidationError,
    );
    await expect(
      contractedQueue.enqueue("mail.send", { recipient: `${"a".repeat(80)}@example.test` }),
    ).rejects.toThrow(/payload exceeds its configured size limit/);
    await expect(
      pool.query("SELECT count(*)::integer AS count FROM workhorse.task"),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });

    await expect(
      pool.query(
        `SELECT workhorse.enqueue_v1(
          'default', 'mail.send', $1::jsonb, clock_timestamp(), 1, '{}', NULL,
          'sql-client', 16, 1048576, '{}', '{}'
        )`,
        [JSON.stringify({ recipient: "too-large-for-sql" })],
      ),
    ).rejects.toThrow(/payload exceeds its configured size limit/);
    await expect(
      pool.query("SELECT count(*)::integer AS count FROM workhorse.task"),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });

    const id = await contractedQueue.enqueue("mail.send", { recipient: "a@example.test" });
    await expect(admin.getTask(id)).resolves.toMatchObject({
      id,
      contractVersion: "2026-08-10",
      payload: { recipient: "a@example.test" },
    });
  });

  it("stores immutable contract documents and preserves operator current-version overrides", async () => {
    const first = new Queue(pool, "default", {
      defaultMaxPayloadBytes: 512,
      defaultMaxResultBytes: 768,
      contracts: {
        "contract.policy": {
          currentVersion: "one",
          versions: {
            one: {
              payloadSchema: {
                type: "object",
                required: ["one"],
                properties: { one: true },
              },
            },
            two: {
              payloadSchema: {
                type: "object",
                required: ["two"],
                properties: { two: true },
              },
            },
          },
        },
      },
    });
    await first.syncContracts();
    await expect(
      pool.query(
        "SELECT payload_max_bytes, result_max_bytes FROM workhorse.get_contract_definition_v1('contract.policy', 'one')",
      ),
    ).resolves.toMatchObject({ rows: [{ payload_max_bytes: 512, result_max_bytes: 768 }] });
    await pool.query("SELECT workhorse.override_contract_version_v1('contract.policy', 'two')");
    await expect(first.enqueue("contract.policy", { one: true })).rejects.toBeInstanceOf(
      TaskContractValidationError,
    );
    await expect(first.enqueue("contract.policy", { two: true })).resolves.toBeTypeOf("string");

    const nextDeploy = new Queue(pool, "default", {
      defaultMaxPayloadBytes: 512,
      defaultMaxResultBytes: 768,
      contracts: {
        "contract.policy": {
          currentVersion: "one",
          versions: {
            one: {
              payloadSchema: {
                type: "object",
                required: ["one"],
                properties: { one: true },
              },
            },
            two: {
              payloadSchema: {
                type: "object",
                required: ["two"],
                properties: { two: true },
              },
            },
          },
        },
      },
    });
    await nextDeploy.syncContracts();
    await expect(nextDeploy.enqueue("contract.policy", { one: true })).rejects.toBeInstanceOf(
      TaskContractValidationError,
    );
    const id = await nextDeploy.enqueue("contract.policy", { two: true });
    await expect(admin.getTask(id)).resolves.toMatchObject({ contractVersion: "two" });

    const changedDocument = new Queue(pool, "default", {
      contracts: {
        "contract.policy": {
          currentVersion: "one",
          versions: { one: { payloadSchema: { type: "string" } } },
        },
      },
    });
    await expect(changedDocument.syncContracts()).rejects.toThrow(
      /contract documents are immutable/,
    );
    await expect(
      pool.query(
        "UPDATE workhorse.contract_definition SET source = 'operator' WHERE task_type = 'contract.policy' AND version = 'one'",
      ),
    ).rejects.toThrow(/contract documents are immutable/);
    await expect(
      pool.query(
        "DELETE FROM workhorse.contract_definition WHERE task_type = 'contract.policy' AND version = 'one'",
      ),
    ).rejects.toThrow(/contract documents are immutable/);
  });

  it("retries an unsynchronized producer's enqueue under the contract another producer installed", async () => {
    await new Queue(pool, "default", {
      contracts: {
        "contract.unsynchronized": {
          currentVersion: "installed",
          versions: {
            installed: {
              payloadSchema: { type: "object", required: ["id"], properties: { id: true } },
            },
          },
        },
      },
    }).syncContracts();
    const producer = new Queue(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE TEMPORARY TABLE caller_write (id integer) ON COMMIT DROP");
      await client.query("INSERT INTO caller_write VALUES (1)");
      const id = await producer.enqueue("contract.unsynchronized", { id: 1 }, {}, client);
      const stored = await client.query<{ contract_version: string; written: number }>(
        `SELECT task.contract_version, (SELECT count(*)::integer FROM caller_write) AS written
           FROM workhorse.task task WHERE task.id = $1`,
        [id],
      );
      expect(stored.rows).toEqual([{ contract_version: "installed", written: 1 }]);
      await expect(
        producer.enqueue("contract.unsynchronized", { other: 1 }, {}, client),
      ).rejects.toMatchObject({
        name: "TaskContractValidationError",
        contractVersion: "installed",
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  describe("a stale cached contract", () => {
    const shapes: TaskTypeContracts["versions"] = {
      one: { payloadSchema: { type: "object", required: ["one"], properties: { one: true } } },
      two: { payloadSchema: { type: "object", required: ["two"], properties: { two: true } } },
      roomy: {
        maxPayloadBytes: 4096,
        payloadSchema: { type: "object", required: ["one"], properties: { one: true } },
      },
    };
    const staleQueue = async (taskType: string): Promise<Queue> => {
      const synced = new Queue(pool, "default", {
        defaultMaxPayloadBytes: 128,
        contracts: { [taskType]: { currentVersion: "one", versions: shapes } },
      });
      await synced.syncContracts();
      return synced;
    };

    it("refreshes the selection when a payload fails the cached version", async () => {
      const synced = await staleQueue("stale.version");
      await pool.query("SELECT workhorse.override_contract_version_v1('stale.version', 'two')");

      const id = await synced.enqueue("stale.version", { two: true });

      await expect(admin.getTask(id)).resolves.toMatchObject({ contractVersion: "two" });
      await expect(synced.enqueue("stale.version", { one: true })).rejects.toBeInstanceOf(
        TaskContractValidationError,
      );
    });

    it("refreshes the selection when a payload exceeds the cached size limit", async () => {
      const synced = await staleQueue("stale.limit");
      const payload = { one: "x".repeat(512) };
      await expect(synced.enqueue("stale.limit", payload)).rejects.toBeInstanceOf(
        TaskValueSizeLimitError,
      );
      await pool.query("SELECT workhorse.override_contract_version_v1('stale.limit', 'roomy')");

      const id = await synced.enqueue("stale.limit", payload);

      await expect(admin.getTask(id)).resolves.toMatchObject({ contractVersion: "roomy" });
    });

    it("reads the refreshed selection through the caller's transaction", async () => {
      const synced = await staleQueue("stale.transaction");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          "SELECT workhorse.override_contract_version_v1('stale.transaction', 'two')",
        );
        const id = await synced.enqueue("stale.transaction", { two: true }, {}, client);
        const stored = await client.query<{ contract_version: string }>(
          "SELECT contract_version FROM workhorse.task WHERE id = $1",
          [id],
        );
        expect(stored.rows).toEqual([{ contract_version: "two" }]);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });

    it("refreshes once before rejecting a payload the current version also rejects", async () => {
      const synced = await staleQueue("stale.invalid");
      let contractReads = 0;
      const spied: Queryable = {
        query: <R extends QueryResultRow>(text: string, values?: readonly unknown[]) => {
          if (text.includes("get_contract_definition_v1")) contractReads += 1;
          return pool.query<R>(text, values === undefined ? undefined : [...values]);
        },
      };

      await expect(
        synced.enqueue("stale.invalid", { neither: true }, {}, spied),
      ).rejects.toMatchObject({ name: "TaskContractValidationError", contractVersion: "one" });
      expect(contractReads).toBe(1);

      await pool.query("SELECT workhorse.override_contract_version_v1('stale.invalid', 'two')");
      await expect(
        synced.enqueue("stale.invalid", { neither: true }, {}, spied),
      ).rejects.toMatchObject({ name: "TaskContractValidationError", contractVersion: "two" });
      expect(contractReads).toBe(2);
    });
  });

  // PostgreSQL enforces a size limit on the value's jsonb text, which spaces its separators and
  // expands exponent notation. The client must measure that text, not the compact JSON it sends.
  it("measures a value as PostgreSQL's jsonb text", async () => {
    const values: Json[] = [
      null,
      true,
      false,
      0,
      -12.5,
      1e21,
      -1.5e-7,
      1.2345678901234567e300,
      5e-324,
      Number.MAX_SAFE_INTEGER,
      "",
      'quote " slash \\ tab \t newline \n bell \u0007 delete \u007f',
      "caf\u00e9 \u{1f40e} \u2028",
      [],
      {},
      [1, [2, [3, []]], {}],
      { a: 1, b: [true, null, "x"], c: { d: {}, e: [] } },
      { "k:with,separators": "v, w: x", nested: [{ n: 1e-7 }, { n: 2e22 }] },
    ];
    const { rows } = await pool.query<{ bytes: number }>(
      "SELECT octet_length(value::jsonb::text) AS bytes FROM unnest($1::text[]) WITH ORDINALITY AS input(value, ordinal) ORDER BY ordinal",
      [values.map((value) => JSON.stringify(value))],
    );
    expect(values.map((value) => jsonbTextBytes(JSON.stringify(value)))).toEqual(
      rows.map((row) => row.bytes),
    );
  });

  // A JSON.rawJSON number keeps the scale and exponent of its token, and JSON text can repeat a
  // key. PostgreSQL keeps the scale, expands the exponent, and keeps the last member of each key.
  it("measures number tokens and repeated keys as PostgreSQL's jsonb text", async () => {
    const texts = [
      "0.0",
      "-0.0",
      "-0",
      "1.50",
      "-12.500",
      "1e2",
      "1E+2",
      "1.5e1",
      "1.25e1",
      "100e-1",
      "0.001e2",
      "0.00100e-3",
      "-1.0e-5",
      "123.456e-10",
      "0e5",
      "0.0e-3",
      "7e0",
      '[0.0, 1.00, -2.000e1, {"a": 1.0e-2}]',
      '{"a": 1, "a": 22.50}',
      '{"a": {"b": 1, "b": [0.0, 0.00]}, "c": "x", "a": {"b": 1e3, "b": "\\u00e9\\n"}}',
      '[{"k": [{"k": 0.10}, {"k": 1, "k": 2.0e-1}]}, "\\/", "\\u0041"]',
    ];
    const { rows } = await pool.query<{ bytes: number }>(
      "SELECT octet_length(value::jsonb::text) AS bytes FROM unnest($1::text[]) WITH ORDINALITY AS input(value, ordinal) ORDER BY ordinal",
      [texts],
    );
    expect(texts.map((text) => jsonbTextBytes(text))).toEqual(rows.map((row) => row.bytes));
  });

  it("rejects a value whose compact JSON fits but whose jsonb text does not", async () => {
    const contractedQueue = new Queue(pool, "default", {
      contracts: {
        "list.sum": {
          currentVersion: "1",
          versions: { "1": { maxPayloadBytes: 18 } },
        },
      },
    });
    // The compact JSON is 17 bytes; PostgreSQL stores {"items": [1, 2, 3]}, which is 20.
    await expect(contractedQueue.enqueue("list.sum", { items: [1, 2, 3] })).rejects.toMatchObject({
      name: "TaskValueSizeLimitError",
      actualBytes: 20,
      maxBytes: 18,
    });
    await expect(contractedQueue.enqueue("list.sum", { items: [1] })).resolves.toEqual(
      expect.any(String),
    );
  });

  it("fails a handler attempt when its result violates the accepted contract", async () => {
    const contractedQueue = new Queue(pool, "default", {
      contracts: {
        "invoice.total": {
          currentVersion: "1",
          versions: {
            "1": {
              payloadSchema: { type: "object" },
              resultSchema: {
                type: "object",
                required: ["total"],
                properties: { total: { type: "number" } },
              },
              maxResultBytes: 32,
            },
          },
        },
      },
    });
    const invalidId = await contractedQueue.enqueue("invoice.total", {}, { maxAttempts: 1 });
    const oversizedId = await contractedQueue.enqueue("invoice.total", {}, { maxAttempts: 1 });
    const worker = new Worker(contractedQueue, { workerName: "contract-result-worker" }).handle(
      "invoice.total",
      async (_payload, context): Promise<Json> => {
        if (context.task.id === invalidId) return { amount: 10 };
        return { total: 10, note: "x".repeat(40) };
      },
    );

    await worker.runOnce();
    await worker.runOnce();

    await expect(admin.getTask(invalidId)).resolves.toMatchObject({
      state: "failed",
      error: { name: "TaskContractValidationError" },
      result: null,
    });
    await expect(admin.getTask(oversizedId)).resolves.toMatchObject({
      state: "failed",
      error: { name: "TaskValueSizeLimitError" },
      result: null,
    });

    const sqlLimitedId = await contractedQueue.enqueue("invoice.total", {}, { maxAttempts: 1 });
    const sqlLimited = await contractedQueue.claim("contract-sql-result-worker");
    await expect(
      pool.query("SELECT workhorse.complete_v1($1, $2, $3, $4::jsonb)", [
        sqlLimitedId,
        "contract-sql-result-worker",
        sqlLimited!.fenceToken.toString(),
        JSON.stringify({ total: 10, note: "x".repeat(40) }),
      ]),
    ).rejects.toThrow(/result exceeds its configured size limit/);
    await expect(admin.getTask(sqlLimitedId)).resolves.toMatchObject({
      state: "active",
      result: null,
    });
  });

  // SM-2011: the value check runs before the contract check, so a non-finite number fails with the
  // TypeError that names its path, also where the contract would refuse it.
  it("rejects a non-finite number before the contract check", async () => {
    const contractedQueue = new Queue(pool, "default", {
      contracts: {
        "meter.read": {
          currentVersion: "1",
          versions: {
            "1": {
              payloadSchema: { type: "object", properties: { count: { type: "number" } } },
              resultSchema: { type: "number" },
            },
          },
        },
      },
    });

    for (const count of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(contractedQueue.enqueue("meter.read", { count })).rejects.toThrow(
        new TypeError(
          `Payload of task type meter.read must contain only finite numbers, but $.count is ${String(count)}`,
        ),
      );
    }
    await expect(
      pool.query("SELECT count(*)::integer AS count FROM workhorse.task"),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });

    const id = await contractedQueue.enqueue("meter.read", { count: 1 }, { maxAttempts: 1 });
    const worker = new Worker(contractedQueue, { workerName: "contract-non-finite-worker" }).handle(
      "meter.read",
      async (): Promise<Json> => Number.POSITIVE_INFINITY,
    );
    await worker.runOnce();

    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "failed",
      error: { name: "TypeError" },
      result: null,
    });
  });

  it("removes sensitive handler details before durable operator views", async () => {
    const secret = "operator-view-secret";
    const contractedQueue = new Queue(pool, "default", {
      contracts: {
        "contract.failure": {
          currentVersion: "1",
          versions: { "1": { sensitivePayloadKeys: ["token"] } },
        },
      },
    });
    const id = await contractedQueue.enqueue(
      "contract.failure",
      { token: secret },
      { maxAttempts: 1 },
    );
    const claimed = await contractedQueue.claim("contract-error-worker");
    await pool.query("SELECT workhorse.fail_v1($1, $2, $3, $4::jsonb)", [
      id,
      "contract-error-worker",
      claimed!.fenceToken.toString(),
      JSON.stringify({ name: "Error", message: `could not use ${secret}`, stack: secret }),
    ]);

    const snapshot = await admin.getTask(id);
    const timeline = await admin.getTaskTimeline(id);
    const deadLetters = await admin.listDeadLetters({ type: "contract.failure" });
    expect(
      JSON.stringify({ snapshot, timeline, deadLetters }, (_key, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    ).not.toContain(secret);
    expect(snapshot?.error).toEqual({
      name: "RedactedTaskError",
      message: "Task handler failed; details redacted",
    });
  });

  it("uses the accepted version and redacts its sensitive fields from operator reads", async () => {
    const versionOne = {
      payloadSchema: {
        type: "object",
        required: ["revision"],
        properties: { revision: { const: 1 } },
      },
      resultSchema: {
        type: "object",
        required: ["ok"],
        properties: { ok: { const: true } },
      },
      sensitivePayloadKeys: ["token"],
      sensitiveResultKeys: ["receiptSecret"],
    };
    const firstDeployment = new Queue(pool, "default", {
      contracts: {
        "contract.versioned": { currentVersion: "1", versions: { "1": versionOne } },
      },
    });
    const id = await firstDeployment.enqueue("contract.versioned", {
      revision: 1,
      token: "payload-secret",
      visible: "payload-visible",
    });
    const secondDeployment = new Queue(pool, "default", {
      contracts: {
        "contract.versioned": {
          currentVersion: "2",
          versions: {
            "1": versionOne,
            "2": {
              payloadSchema: {
                type: "object",
                required: ["revision"],
                properties: { revision: { const: 2 } },
              },
            },
          },
        },
      },
    });
    const claimed = await secondDeployment.claim("contract-version-worker");
    expect(claimed).toMatchObject({ id, contractVersion: "1", payload: { revision: 1 } });
    expect(
      await secondDeployment.complete(claimed!, "contract-version-worker", {
        ok: true,
        receiptSecret: "result-secret",
        visible: "result-visible",
      }),
    ).toBe(true);

    const snapshot = await admin.getTask(id);
    expect(snapshot).toMatchObject({
      contractVersion: "1",
      payload: { revision: 1, visible: "payload-visible" },
      result: { ok: true, visible: "result-visible" },
    });
    const listed = await admin.listTasks({
      type: "contract.versioned",
      payload: { include: true },
    });
    expect(listed.items[0]).toMatchObject({
      id,
      payload: { revision: 1, visible: "payload-visible" },
    });
    expect(snapshot?.payload).not.toHaveProperty("token");
    expect(snapshot?.result).not.toHaveProperty("receiptSecret");
    expect(listed.items[0]?.payload).not.toHaveProperty("token");
  });

  it("captures the current contract when synchronizing and firing a recurring task", async () => {
    const contractedQueue = new Queue(pool, "default", {
      contracts: {
        "contract.scheduled": {
          currentVersion: "schedule-current",
          versions: {
            "schedule-current": {
              payloadSchema: {
                type: "object",
                required: ["kind"],
                properties: { kind: { const: "scheduled" } },
              },
              sensitivePayloadKeys: ["token"],
            },
          },
        },
      },
    });
    await contractedQueue.syncContracts();
    await contractedQueue.syncSchedules("contract-tests", [
      {
        name: "scheduled-contract",
        schedule: "0 * * * *",
        task: {
          type: "contract.scheduled",
          priority: 75,
          payload: { kind: "scheduled", token: "schedule-secret" },
        },
      },
    ]);
    const schedule = (await contractedQueue.schedules(["contract-tests"]))[0]!;
    const id = await contractedQueue.fireSchedule(
      schedule.namespace,
      schedule.name,
      schedule.revision,
      new Date("2026-08-10T12:00:00Z"),
    );

    await expect(contractedQueue.claim("scheduled-contract-worker")).resolves.toMatchObject({
      id,
      contractVersion: "schedule-current",
      priority: 75,
      payload: { kind: "scheduled", token: "schedule-secret" },
    });
    await expect(admin.getTask(id!)).resolves.toMatchObject({
      priority: 75,
      payload: { kind: "scheduled" },
    });
    expect((await admin.getTask(id!))?.payload).not.toHaveProperty("token");
  });

  describe("schedule synchronization after an operator override", () => {
    const versions: TaskTypeContracts["versions"] = {
      old: {
        maxPayloadBytes: 256,
        maxResultBytes: 512,
        payloadSchema: { type: "object", required: ["kind"], properties: { kind: true } },
        sensitivePayloadKeys: ["oldSecret"],
        sensitiveResultKeys: ["oldReceipt"],
      },
      current: {
        maxPayloadBytes: 2048,
        maxResultBytes: 4096,
        payloadSchema: {
          type: "object",
          required: ["kind", "region"],
          properties: { kind: true, region: true },
        },
        sensitivePayloadKeys: ["token"],
        sensitiveResultKeys: ["receipt"],
      },
    };
    const warmedQueue = async (taskType: string): Promise<Queue> => {
      const synced = new Queue(pool, "default", {
        contracts: { [taskType]: { currentVersion: "old", versions } },
      });
      await synced.syncContracts();
      // Warm the cached acceptance under the old version before the operator changes the policy.
      await synced.enqueue(taskType, { kind: "warm" });
      return synced;
    };

    it("stores and fires the current contract instead of the cached one", async () => {
      const synced = await warmedQueue("schedule.override");
      await pool.query(
        "SELECT workhorse.override_contract_version_v1('schedule.override', 'current')",
      );

      await synced.syncSchedules("contract-override", [
        {
          name: "override-report",
          schedule: "0 * * * *",
          task: {
            type: "schedule.override",
            payload: { kind: "report", region: "eu", token: "schedule-secret" },
          },
        },
      ]);

      const expected = {
        contract_version: "current",
        payload_max_bytes: 2048,
        result_max_bytes: 4096,
        payload_redact_keys: ["token"],
        result_redact_keys: ["receipt"],
      };
      await expect(storedSchedule("override-report")).resolves.toEqual([expected]);
      const schedule = (await synced.schedules(["contract-override"]))[0]!;
      const id = await synced.fireSchedule(
        schedule.namespace,
        schedule.name,
        schedule.revision,
        new Date("2026-08-10T12:00:00Z"),
      );
      const fired = await pool.query(
        `SELECT contract_version, payload_max_bytes, result_max_bytes,
                payload_redact_keys, result_redact_keys
           FROM workhorse.task WHERE id = $1`,
        [id],
      );
      expect(fired.rows).toEqual([expected]);
      expect((await admin.getTask(id!))?.payload).toEqual({ kind: "report", region: "eu" });
    });

    it("rejects a payload the current contract rejects before it stores the schedule", async () => {
      const synced = await warmedQueue("schedule.override.invalid");
      await pool.query(
        "SELECT workhorse.override_contract_version_v1('schedule.override.invalid', 'current')",
      );

      await expect(
        synced.syncSchedules("contract-override", [
          {
            name: "override-invalid",
            schedule: "0 * * * *",
            task: { type: "schedule.override.invalid", payload: { kind: "report" } },
          },
        ]),
      ).rejects.toMatchObject({
        name: "TaskContractValidationError",
        contractVersion: "current",
      });
      await expect(storedSchedule("override-invalid")).resolves.toEqual([]);
    });

    it("ignores a local contract that PostgreSQL does not have", async () => {
      const unsynced = new Queue(pool, "default", {
        contracts: { "schedule.local-only": { currentVersion: "old", versions } },
      });

      await unsynced.syncSchedules("contract-override", [
        {
          name: "local-only",
          schedule: "0 * * * *",
          task: { type: "schedule.local-only", payload: { other: true } },
        },
      ]);

      await expect(storedSchedule("local-only")).resolves.toEqual([
        {
          contract_version: null,
          payload_max_bytes: 1048576,
          result_max_bytes: 1048576,
          payload_redact_keys: [],
          result_redact_keys: [],
        },
      ]);
    });
  });

  it("refuses to turn an existing v1 schema into a mixed installation", async () => {
    await pool.query("DROP SCHEMA workhorse CASCADE");
    try {
      await pool.query(`
        CREATE SCHEMA workhorse;
        CREATE TABLE workhorse.schema_version (version integer PRIMARY KEY);
        INSERT INTO workhorse.schema_version(version) VALUES (1);
        CREATE TABLE workhorse.task_current (id uuid PRIMARY KEY)`);
      await expect(installSchema(pool)).rejects.toThrow(
        new RegExp(`non-v${WORKHORSE_SCHEMA_VERSION} or mixed workhorse schema`),
      );
      const version = await pool.query<{ version: number }>(
        "SELECT version FROM workhorse.schema_version",
      );
      expect(version.rows).toEqual([{ version: 1 }]);
      expect(
        (await pool.query("SELECT to_regclass('workhorse.task_runtime') AS relation")).rows[0],
      ).toEqual({ relation: null });
    } finally {
      await pool.query("DROP SCHEMA IF EXISTS workhorse CASCADE");
      await installSchema(pool);
    }
  });

  it("uses the client default for an empty queue name in a transaction", async () => {
    const client = await pool.connect();
    const mail = new Queue(pool, "mail");
    try {
      await client.query("BEGIN");
      const single = await mail.enqueue("single", null, { queue: "" }, client);
      const batch = await mail.enqueueMany(
        [
          { type: "empty", payload: null, options: { queue: "" } },
          { type: "named", payload: null, options: { queue: "other" } },
        ],
        client,
      );
      const tasks = await client.query<{ queue_name: string }>(
        "SELECT queue_name FROM workhorse.task WHERE id = ANY($1::uuid[]) ORDER BY task_type",
        [[single, ...batch]],
      );
      expect(tasks.rows.map((task) => task.queue_name)).toEqual(["mail", "other", "mail"]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("uses the client default for an empty queue name in a schedule", async () => {
    await new Queue(pool, "mail").syncSchedules("mail", [
      { name: "daily", schedule: "0 0 * * *", task: { type: "digest", payload: null, queue: "" } },
    ]);
    const scheduled = await pool.query<{ queue_name: string }>(
      "SELECT queue_name FROM workhorse.schedule_definition WHERE namespace = 'mail'",
    );
    expect(scheduled.rows).toEqual([{ queue_name: "mail" }]);
  });

  it("enqueues a mixed batch atomically while preserving result and ready FIFO order", async () => {
    const runAt = new Date(Date.now() + 60_000);
    const ids = await queue.enqueueMany([
      { type: "first", payload: { order: 1 } },
      { type: "later", payload: { order: 2 }, options: { runAt } },
      { type: "third", payload: { order: 3 }, options: { maxAttempts: 5 } },
    ]);

    expect(ids).toHaveLength(3);
    expect((await admin.getTask(ids[0]!))?.type).toBe("first");
    expect((await admin.getTask(ids[1]!))?.state).toBe("scheduled");
    expect((await admin.getTask(ids[2]!))?.maxAttempts).toBe(5);
    expect((await queue.claim("worker-a"))?.id).toBe(ids[0]);
    expect((await queue.claim("worker-b"))?.id).toBe(ids[2]);

    const events = await pool.query<{ task_id: string; event_type: string }>(
      "SELECT task_id, event_type FROM workhorse.task_event WHERE event_type = 'enqueued' ORDER BY occurred_at, event_id",
    );
    expect(events.rows).toEqual(ids.map((taskId) => ({ task_id: taskId, event_type: "enqueued" })));
  });

  it("writes a mixed batch in input order", async () => {
    const prerequisite = await queue.enqueue("prerequisite", null, { queue: "buffer-other" });
    const ids = await queue.enqueueMany([
      { type: "first", payload: { order: 1 } },
      { type: "keyed", payload: { order: 2 }, options: { idempotency: { key: "buffered" } } },
      {
        type: "expired",
        payload: { order: 3 },
        options: { deadline: new Date(Date.now() - 1_000), maxAttempts: 5 },
      },
      { type: "dependent", payload: { order: 4 }, options: { prerequisiteTaskId: prerequisite } },
      { type: "keyed", payload: { order: 2 }, options: { idempotency: { key: "buffered" } } },
      { type: "last", payload: { order: 5 } },
    ]);

    expect(ids[4]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(5);
    expect((await admin.getTask(ids[2]!))?.state).toBe("failed");
    expect((await admin.getTask(ids[3]!))?.state).toBe("blocked");
    expect((await queue.claim("buffer-1"))?.id).toBe(ids[0]);
    expect((await queue.claim("buffer-2"))?.id).toBe(ids[1]);
    expect((await queue.claim("buffer-3"))?.id).toBe(ids[5]);
    expect(await queue.claim("buffer-4")).toBeNull();

    const events = await pool.query<{ task_id: string }>(
      `SELECT task_id FROM workhorse.task_event
        WHERE event_type = 'enqueued' AND task_id <> $1 ORDER BY occurred_at, event_id`,
      [prerequisite],
    );
    expect(events.rows.map((row) => row.task_id)).toEqual([ids[0], ids[1], ids[2], ids[3], ids[5]]);
    const projected = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM workhorse.task_query WHERE task_id = ANY($1::uuid[])",
      [ids],
    );
    expect(projected.rows[0]).toEqual({ count: 5 });
  });

  describe("a batch with more than one invalid member", () => {
    // The request loop rejects a member as it reaches it, so the first such member in input order
    // decides the error. Dependency limits are checked once, after the loop, by the statement
    // trigger on task_dependency. It sees every edge of the batch and names the lowest task ID.

    it("reports the first member the request loop rejects", async () => {
      await queue.enqueue("keyed", { version: 1 }, { idempotency: { key: "multi-invalid" } });
      const missing = { prerequisiteTaskId: "00000000-0000-7000-8000-000000000000" };
      const conflicting = { idempotency: { key: "multi-invalid" } };

      await expect(
        queue.enqueueMany([
          { type: "batch-valid", payload: null },
          { type: "batch-missing", payload: null, options: missing },
          { type: "keyed", payload: { version: 2 }, options: conflicting },
        ]),
      ).rejects.toThrow(/prerequisite task does not exist/);
      await expect(
        queue.enqueueMany([
          { type: "batch-valid", payload: null },
          { type: "keyed", payload: { version: 2 }, options: conflicting },
          { type: "batch-missing", payload: null, options: missing },
        ]),
      ).rejects.toBeInstanceOf(EnqueueIdempotencyConflictError);
      expect(await batchTaskCount()).toBe(0);
    });

    it("reports a later loop rejection before an earlier dependency limit", async () => {
      const full = await fullPrerequisite("full");

      await expect(
        queue.enqueueMany([
          { type: "batch-overflow", payload: null, options: { prerequisiteTaskId: full } },
          {
            type: "batch-missing",
            payload: null,
            options: { prerequisiteTaskId: "00000000-0000-7000-8000-000000000000" },
          },
        ]),
      ).rejects.toThrow(/prerequisite task does not exist/);
      expect(await batchTaskCount()).toBe(0);
    });

    it("names the lowest prerequisite ID when members overflow different prerequisites", async () => {
      const [lower, higher] = [await fullPrerequisite("a"), await fullPrerequisite("b")].toSorted();

      for (const order of [
        [higher!, lower!],
        [lower!, higher!],
      ]) {
        const error = await queue
          .enqueueMany(
            order.map((prerequisiteTaskId) => ({
              type: "batch-overflow",
              payload: null,
              options: { prerequisiteTaskId },
            })),
          )
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(DependencyLimitExceededError);
        expect(error).toMatchObject({
          taskId: lower,
          limit: "dependents",
          max: MAX_TASK_DEPENDENTS,
        });
      }
      expect(await batchTaskCount()).toBe(0);
    });
  });

  it("persists bounded priority and claims higher priorities before FIFO peers", async () => {
    const firstBackground = await queue.enqueue("first-background", null, { priority: -100 });
    const ids = await queue.enqueueMany([
      { type: "normal", payload: { order: 1 } },
      { type: "urgent-first", payload: { order: 2 }, options: { priority: 100 } },
      { type: "urgent-second", payload: { order: 3 }, options: { priority: 100 } },
      { type: "background", payload: { order: 4 }, options: { priority: 1 } },
      { type: "second-background", payload: null, options: { priority: -100 } },
      { type: "below-default", payload: null, options: { priority: -1 } },
    ]);

    await expect(admin.getTask(ids[1]!)).resolves.toMatchObject({ priority: 100 });
    await expect(admin.listTasks({ limit: 10 })).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: ids[0], priority: 0 }),
        expect.objectContaining({ id: ids[1], priority: 100 }),
      ]),
    });
    await expect(queue.claim("priority-worker-1")).resolves.toMatchObject({
      id: ids[1],
      priority: 100,
    });
    await expect(queue.claim("priority-worker-2")).resolves.toMatchObject({
      id: ids[2],
      priority: 100,
    });
    await expect(queue.claim("priority-worker-3")).resolves.toMatchObject({
      id: ids[3],
      priority: 1,
    });
    await expect(queue.claim("priority-worker-4")).resolves.toMatchObject({
      id: ids[0],
      priority: 0,
    });

    await expect(queue.claimMany("background-worker", 3)).resolves.toMatchObject([
      { id: ids[5], priority: -1 },
      { id: firstBackground, priority: -100 },
      { id: ids[4], priority: -100 },
    ]);
    await expect(queue.enqueue("invalid-low-priority", null, { priority: -101 })).rejects.toThrow(
      "priority must be an integer between -100 and 100",
    );
    await expect(queue.enqueue("invalid-high-priority", null, { priority: 101 })).rejects.toThrow(
      "priority must be an integer between -100 and 100",
    );
    await expect(
      queue.enqueue("invalid-decimal-priority", null, { priority: 1.5 }),
    ).rejects.toThrow("priority must be an integer between -100 and 100");
  });

  it("stores the default for a zero maxAttempts and a zero idempotency TTL", async () => {
    const attempts = await queue.enqueue("attempts-zero", null, { maxAttempts: 0 });
    const keyed = await queue.enqueue("ttl-zero", null, {
      idempotency: { key: "zero-ttl", ttlMs: 0 },
    });
    await queue.syncSchedules("attempts-zero", [
      {
        name: "zero",
        schedule: "0 0 * * *",
        task: { type: "attempts-zero", payload: null, maxAttempts: 0 },
      },
    ]);

    await expect(admin.getTask(attempts)).resolves.toMatchObject({ maxAttempts: 25 });
    const scheduled = await pool.query<{ max_attempts: number }>(
      "SELECT max_attempts FROM workhorse.schedule_definition WHERE namespace = 'attempts-zero'",
    );
    expect(scheduled.rows).toEqual([{ max_attempts: 25 }]);
    const retained = await pool.query<{ ttl_ms: string }>(
      "SELECT request_fingerprint ->> 'ttlMs' AS ttl_ms FROM workhorse.enqueue_idempotency WHERE task_id = $1::uuid",
      [keyed],
    );
    expect(retained.rows).toEqual([{ ttl_ms: String(DEFAULT_IDEMPOTENCY_TTL_MS) }]);
  });

  it("refuses a maxAttempts outside 1 through 100 before any statement", async () => {
    let queryCount = 0;
    const countedDatabase: Queryable = {
      query(statement, values) {
        queryCount += 1;
        return pool.query(statement, values as unknown[]);
      },
    };
    const countedQueue = new Queue(countedDatabase, "default");
    const message = "maxAttempts must be an integer between 1 and 100, or 0 for the default";
    for (const maxAttempts of [-1, 101, 1.5]) {
      await expect(countedQueue.enqueue("attempts-refused", null, { maxAttempts })).rejects.toThrow(
        message,
      );
      await expect(
        countedQueue.syncSchedules("attempts-refused", [
          {
            name: "refused",
            schedule: "0 0 * * *",
            task: { type: "attempts-refused", payload: null, maxAttempts },
          },
        ]),
      ).rejects.toThrow(message);
    }
    expect(queryCount).toBe(0);
  });

  it("refuses each invalid enqueue option before any statement", async () => {
    let queryCount = 0;
    const countedDatabase: Queryable = {
      query(statement, values) {
        queryCount += 1;
        return pool.query(statement, values as unknown[]);
      },
    };
    const countedQueue = new Queue(countedDatabase, "default");
    const taskId = "00000000-0000-4000-8000-000000000001";
    const dependencies = {
      onSuccess: "release",
      onFailure: "cancel",
      onCancellation: "cancel",
    } as const;
    // The types reject some of these combinations, so the casts reach the runtime checks.
    const refused = [
      [{ priority: -101 }, "priority must be an integer"],
      [{ runAt: new Date(Number.NaN) }, "Invalid time value"],
      [{ deadline: new Date(Number.NaN) }, "Invalid time value"],
      [
        { idempotency: { key: "both" }, throttle: { key: "both", windowMs: 1_000 } },
        "cannot combine idempotency, debounce, or throttle",
      ],
      [
        { debounce: { key: "late", windowMs: 1_000, schedule: "reset" }, runAt: new Date() },
        "instead of runAt",
      ],
      [
        {
          prerequisiteTaskId: taskId,
          dependencies: { ...dependencies, prerequisiteTaskIds: [taskId] },
        },
        "cannot combine prerequisiteTaskId and dependencies",
      ],
      [{ dependencies: { ...dependencies, prerequisiteTaskIds: [] } }, "requires between 1 and"],
      [
        { dependencies: { ...dependencies, prerequisiteTaskIds: [taskId, taskId] } },
        "prerequisiteTaskIds must be unique",
      ],
    ] as unknown as [EnqueueOptions, string][];
    for (const [options, message] of refused) {
      await expect(countedQueue.enqueue("options-refused", null, options)).rejects.toThrow(message);
      await expect(
        countedQueue.enqueueWithResult("options-refused", null, options),
      ).rejects.toThrow(message);
    }
    expect(queryCount).toBe(0);
  });

  it("stores no execution timeout for an omitted or zero value", async () => {
    expect(await storedExecutionTimeout(await queue.enqueue("timeout-omitted", null))).toBeNull();
    expect(
      await storedExecutionTimeout(
        await queue.enqueue("timeout-zero", null, { executionTimeoutMs: 0 }),
      ),
    ).toBeNull();
    expect(
      await storedExecutionTimeout(
        await queue.enqueue("timeout-one", null, { executionTimeoutMs: 1 }),
      ),
    ).toBe("1");
    expect(
      await storedExecutionTimeout(
        await queue.enqueue("timeout-limit", null, {
          executionTimeoutMs: MAX_EXECUTION_TIMEOUT_MS,
        }),
      ),
    ).toBe(String(MAX_EXECUTION_TIMEOUT_MS));
    for (const executionTimeoutMs of [0.4, -1, MAX_EXECUTION_TIMEOUT_MS + 1]) {
      await expect(queue.enqueue("timeout-refused", null, { executionTimeoutMs })).rejects.toThrow(
        "executionTimeoutMs must be an integer between 1 and 31536000000",
      );
    }
  });

  it("replays an equivalent scoped key without duplicate task, event, FIFO, or notify effects", async () => {
    const queueName = "idempotency-replay";
    const rawKey = "sensitive-request-key-that-must-never-leak";
    const scope = "tenant-a";
    const listener = await pool.connect();
    const notifications: string[] = [];
    listener.on("notification", (message) => notifications.push(message.payload ?? ""));
    try {
      await listener.query("LISTEN workhorse_tasks");
      const options = {
        queue: queueName,
        tags: ["durable"],
        retryPolicy: { type: "fixed" as const, delayMs: 25 },
        idempotency: { key: rawKey, scope, ttlMs: 60_000 },
      };
      const first = await queue.enqueue("invoice.capture", { invoiceId: "inv-1" }, options);
      const firstRuntime = await pool.query<{ sequence: string }>(
        "SELECT sequence::text FROM workhorse.task_runtime WHERE task_id = $1",
        [first],
      );
      const firstSequenceState = await pool.query<{ last_value: string; is_called: boolean }>(
        "SELECT last_value::text, is_called FROM workhorse.ready_sequence_seq",
      );
      await sleep(10);
      const replay = await queue.enqueue("invoice.capture", { invoiceId: "inv-1" }, options);
      await sleep(50);

      expect(replay).toBe(first);
      expect(
        (
          await pool.query(`SELECT
            (SELECT count(*)::integer FROM workhorse.task) AS tasks,
            (SELECT count(*)::integer FROM workhorse.task_event) AS events,
            (SELECT count(*)::integer FROM workhorse.task_runtime) AS runtimes`)
        ).rows[0],
      ).toEqual({ tasks: 1, events: 1, runtimes: 1 });
      expect(
        (
          await pool.query<{ sequence: string }>(
            "SELECT sequence::text FROM workhorse.task_runtime WHERE task_id = $1",
            [first],
          )
        ).rows,
      ).toEqual(firstRuntime.rows);
      expect(
        (
          await pool.query<{ last_value: string; is_called: boolean }>(
            "SELECT last_value::text, is_called FROM workhorse.ready_sequence_seq",
          )
        ).rows,
      ).toEqual(firstSequenceState.rows);
      expect(notifications.filter((payload) => payload === queueName)).toHaveLength(1);
      const event = await pool.query<{ details: Record<string, unknown> }>(
        "SELECT details FROM workhorse.task_event WHERE task_id = $1 AND event_type = 'enqueued'",
        [first],
      );
      const storedDigest = await pool.query<{ request_digest: string }>(
        `SELECT workhorse.sha256_hex_v1(request_fingerprint::text) AS request_digest
           FROM workhorse.enqueue_idempotency WHERE task_id = $1`,
        [first],
      );
      expect(event.rows[0]?.details).toMatchObject({
        idempotency: {
          scope,
          key_preview: safeKeyPreview(rawKey),
          key_digest: safeKeyDigest(scope, rawKey),
          key_length: [...rawKey].length,
          ttl_ms: 60_000,
          expires_at: expect.any(String),
          request_digest: storedDigest.rows[0]?.request_digest,
        },
      });
      expect(JSON.stringify(event.rows[0]?.details)).not.toContain(rawKey);
    } finally {
      await listener.query("UNLISTEN workhorse_tasks");
      listener.release();
    }
  });

  it("isolates keys by scope and applies documented defaults", async () => {
    const first = await queue.enqueue("scoped", {}, { idempotency: { key: "shared" } });
    const replay = await queue.enqueue(
      "scoped",
      {},
      {
        idempotency: {
          key: "shared",
          scope: DEFAULT_IDEMPOTENCY_SCOPE,
          ttlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
        },
      },
    );
    const otherScope = await queue.enqueue(
      "scoped",
      {},
      {
        idempotency: { key: "shared", scope: "other" },
      },
    );

    expect(replay).toBe(first);
    expect(otherScope).not.toBe(first);
    expect(
      (
        await pool.query(
          `SELECT idempotency_scope, task_id
             FROM workhorse.enqueue_idempotency ORDER BY idempotency_scope`,
        )
      ).rows,
    ).toEqual([
      { idempotency_scope: "default", task_id: first },
      { idempotency_scope: "other", task_id: otherScope },
    ]);
  });

  it("raises a typed conflict for material request or retention-window mismatch", async () => {
    const rawKey = "private-conflict-key-that-must-not-leak";
    const scope = "tenant";
    const first = await queue.enqueue(
      "conflict",
      { version: 1 },
      {
        queue: "critical",
        maxAttempts: 3,
        idempotency: { key: rawKey, scope, ttlMs: 60_000 },
      },
    );
    const conflict = await queue
      .enqueue(
        "conflict",
        { version: 2 },
        {
          queue: "critical",
          maxAttempts: 3,
          idempotency: { key: rawKey, scope, ttlMs: 60_000 },
        },
      )
      .catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(EnqueueIdempotencyConflictError);
    expect(conflict).toMatchObject({
      scope,
      keyPreview: safeKeyPreview(rawKey),
      keyDigest: safeKeyDigest(scope, rawKey),
      keyLength: [...rawKey].length,
      existingTaskId: first,
      ordinal: 1,
      conflictingFields: ["payload"],
      storedRequestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      rejectedRequestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(conflict).not.toHaveProperty("key");
    expect(JSON.stringify(conflict)).not.toContain(rawKey);
    expect((conflict as Error).message).not.toContain(rawKey);
    const expectedDigests = await pool.query<{
      stored_request_digest: string;
      rejected_request_digest: string;
    }>(
      `SELECT workhorse.sha256_hex_v1(request_fingerprint::text) AS stored_request_digest,
              workhorse.sha256_hex_v1(
                jsonb_set(request_fingerprint, '{payload}', '{"version": 2}'::jsonb)::text
              ) AS rejected_request_digest
         FROM workhorse.enqueue_idempotency WHERE task_id = $1`,
      [first],
    );
    expect(conflict).toMatchObject({
      storedRequestDigest: expectedDigests.rows[0]?.stored_request_digest,
      rejectedRequestDigest: expectedDigests.rows[0]?.rejected_request_digest,
    });

    const rawSqlError = await pool
      .query("SELECT * FROM workhorse.enqueue_batch_v1($1::jsonb)", [
        JSON.stringify([
          {
            queue: "critical",
            type: "conflict",
            payload: { version: 2 },
            maxAttempts: 3,
            retryPolicy: null,
            tags: [],
            idempotency: { key: rawKey, scope, ttlMs: 60_000 },
          },
        ]),
      ])
      .catch((error: unknown) => error);
    expect(rawSqlError).toMatchObject({ code: "P1001" });
    expect(JSON.stringify(rawSqlError)).not.toContain(rawKey);
    await expect(
      queue.enqueue(
        "conflict",
        { version: 1 },
        {
          queue: "critical",
          maxAttempts: 3,
          idempotency: { key: rawKey, scope, ttlMs: 60_001 },
        },
      ),
    ).rejects.toMatchObject({ conflictingFields: ["ttlMs"] });
    expect(
      (await pool.query("SELECT count(*)::integer AS count FROM workhorse.task")).rows[0],
    ).toEqual({ count: 1 });
  });

  it("treats the concurrency key as material enqueue identity", async () => {
    const idempotency = { key: "keyed-concurrency", scope: "tenant", ttlMs: 60_000 };
    const first = await queue.enqueue(
      "keyed",
      { version: 1 },
      { concurrencyKey: "tenant-a", idempotency },
    );

    await expect(
      queue.enqueue("keyed", { version: 1 }, { concurrencyKey: "tenant-a", idempotency }),
    ).resolves.toBe(first);
    await expect(
      queue.enqueue("keyed", { version: 1 }, { concurrencyKey: "tenant-b", idempotency }),
    ).rejects.toMatchObject({ conflictingFields: ["concurrencyKey"] });
    await expect(admin.getTask(first)).resolves.toMatchObject({ concurrencyKey: "tenant-a" });
  });

  it("treats tags as a set for replay while preserving the first task's stored tag order", async () => {
    const first = await queue.enqueue(
      "tag-equivalence",
      {},
      {
        tags: ["zeta", "alpha", "zeta"],
        idempotency: { key: "tag-equivalence" },
      },
    );
    const replay = await queue.enqueue(
      "tag-equivalence",
      {},
      {
        tags: ["alpha", "zeta"],
        idempotency: { key: "tag-equivalence" },
      },
    );
    expect(replay).toBe(first);
    expect((await admin.getTask(first))?.tags).toEqual(["zeta", "alpha", "zeta"]);
  });

  it("keeps omitted keyed runAt replayable but treats explicit runAt as material", async () => {
    const omitted = await queue.enqueue(
      "run-at-omitted",
      {},
      {
        idempotency: { key: "run-at-omitted" },
      },
    );
    await sleep(10);
    await expect(
      queue.enqueue("run-at-omitted", {}, { idempotency: { key: "run-at-omitted" } }),
    ).resolves.toBe(omitted);

    const firstRunAt = new Date(Date.now() + 60_000);
    await queue.enqueue(
      "run-at-explicit",
      {},
      {
        runAt: firstRunAt,
        idempotency: { key: "run-at-explicit" },
      },
    );
    await expect(
      queue.enqueue(
        "run-at-explicit",
        {},
        {
          runAt: new Date(firstRunAt.getTime() + 1),
          idempotency: { key: "run-at-explicit" },
        },
      ),
    ).rejects.toMatchObject({ conflictingFields: ["runAt"] });
  });

  describe("a replay from another session time zone", () => {
    const runAt = new Date("2099-03-01T10:00:00.123Z");
    const deadline = new Date("2099-03-01T12:30:00Z");
    const keyed = (key: string, deadlineAt = deadline): EnqueueOptions => ({
      runAt,
      deadline: deadlineAt,
      idempotency: { key, scope: "time-zone" },
    });

    /** Enqueue through one connection whose session `TimeZone` is `timeZone`. */
    async function enqueueIn(timeZone: string, key: string, deadlineAt = deadline) {
      const client = await pool.connect();
      try {
        await client.query("SELECT set_config('TimeZone', $1, false)", [timeZone]);
        return await queue.enqueue("time-zone", { order: 1 }, keyed(key, deadlineAt), client);
      } finally {
        await client.query("RESET TimeZone");
        client.release();
      }
    }

    it("matches the fingerprint and stores its instants as UTC text", async () => {
      const first = await enqueueIn("UTC", "new-form");

      await expect(enqueueIn("Europe/Berlin", "new-form")).resolves.toBe(first);
      await expect(enqueueIn("Asia/Kolkata", "new-form")).resolves.toBe(first);
      expect(await timeZoneBindings("new-form")).toBe(1);
      const stored = await pool.query<{ run_at: unknown; deadline: unknown }>(
        `SELECT request_fingerprint->'runAt' AS run_at, request_fingerprint->'deadline' AS deadline
           FROM workhorse.enqueue_idempotency WHERE task_id = $1`,
        [first],
      );
      expect(stored.rows[0]).toEqual({
        run_at: "2099-03-01T10:00:00.123000Z",
        deadline: "2099-03-01T12:30:00.000000Z",
      });
    });

    it("matches a fingerprint stored in the earlier offset form", async () => {
      const first = await enqueueIn("UTC", "old-form");
      // Before schema version 79, the fingerprint stored the to_jsonb text of the writing session.
      const client = await pool.connect();
      try {
        await client.query("SET TimeZone = 'Asia/Kolkata'");
        await client.query(
          `UPDATE workhorse.enqueue_idempotency
              SET request_fingerprint = request_fingerprint
                || jsonb_build_object('runAt', to_jsonb($2::timestamptz),
                                      'deadline', to_jsonb($3::timestamptz))
            WHERE task_id = $1`,
          [first, runAt.toISOString(), deadline.toISOString()],
        );
      } finally {
        await client.query("RESET TimeZone");
        client.release();
      }
      const stored = await pool.query<{ run_at: string }>(
        `SELECT request_fingerprint->>'runAt' AS run_at
           FROM workhorse.enqueue_idempotency WHERE task_id = $1`,
        [first],
      );
      expect(stored.rows[0]!.run_at).toBe("2099-03-01T15:30:00.123+05:30");

      await expect(enqueueIn("UTC", "old-form")).resolves.toBe(first);
      await expect(enqueueIn("Europe/Berlin", "old-form")).resolves.toBe(first);
      expect(await timeZoneBindings("old-form")).toBe(1);
      await expect(
        enqueueIn("Europe/Berlin", "old-form", new Date(deadline.getTime() + 1)),
      ).rejects.toMatchObject({ conflictingFields: ["deadline"] });
    });

    it("still conflicts when an instant differs", async () => {
      await enqueueIn("UTC", "different-instant");
      const client = await pool.connect();
      try {
        await client.query("SET TimeZone = 'Europe/Berlin'");
        await expect(
          queue.enqueue(
            "time-zone",
            { order: 1 },
            { ...keyed("different-instant"), runAt: new Date(runAt.getTime() + 1) },
            client,
          ),
        ).rejects.toMatchObject({ conflictingFields: ["runAt"] });
        await expect(
          queue.enqueue(
            "time-zone",
            { order: 1 },
            keyed("different-instant", new Date(deadline.getTime() - 1)),
            client,
          ),
        ).rejects.toMatchObject({ conflictingFields: ["deadline"] });
      } finally {
        await client.query("RESET TimeZone");
        client.release();
      }
    });

    /** Debounce through one connection whose session `TimeZone` is `timeZone`. */
    async function debounceIn(timeZone: string, key: string) {
      const client = await pool.connect();
      try {
        await client.query("SELECT set_config('TimeZone', $1, false)", [timeZone]);
        return await queue.enqueueWithResult(
          "debounced-time-zone",
          { revision: 1 },
          {
            debounce: { key, scope: "debounce-time-zone", windowMs: 60_000, schedule: "preserve" },
            deadline,
          },
          client,
        );
      } finally {
        await client.query("RESET TimeZone");
        client.release();
      }
    }

    it("gives a debounce replacement the same fingerprint in every time zone", async () => {
      const accepted = await debounceIn("UTC", "new-form");
      await expect(debounceIn("UTC", "new-form")).resolves.toEqual({
        taskId: accepted.taskId,
        outcome: "replaced",
      });
      await expect(debounceIn("Europe/Berlin", "new-form")).resolves.toEqual({
        taskId: accepted.taskId,
        outcome: "replaced",
      });

      const events = await pool.query<{ stored: string; request: string }>(
        `SELECT details->>'stored_request_digest' AS stored, details->>'request_digest' AS request
           FROM workhorse.task_event
          WHERE task_id = $1 AND event_type = 'debounced'
          ORDER BY occurred_at, event_id`,
        [accepted.taskId],
      );
      expect(events.rows).toHaveLength(2);
      expect(events.rows[1]!.stored).toBe(events.rows[1]!.request);
      const stored = await pool.query<{ deadline: unknown }>(
        `SELECT request_fingerprint->'deadline' AS deadline
           FROM workhorse.enqueue_idempotency WHERE task_id = $1`,
        [accepted.taskId],
      );
      expect(stored.rows[0]!.deadline).toBe("2099-03-01T12:30:00.000000Z");
    });

    it("replaces a debounced task whose fingerprint has the earlier offset form", async () => {
      const accepted = await debounceIn("UTC", "old-form");
      // Before schema version 79, the fingerprint stored the to_jsonb text of the writing session.
      const client = await pool.connect();
      try {
        await client.query("SET TimeZone = 'Asia/Kolkata'");
        await client.query(
          `UPDATE workhorse.enqueue_idempotency
              SET request_fingerprint = request_fingerprint
                || jsonb_build_object('runAt', to_jsonb((request_fingerprint->>'runAt')::timestamptz),
                                      'deadline', to_jsonb($2::timestamptz))
            WHERE task_id = $1`,
          [accepted.taskId, deadline.toISOString()],
        );
      } finally {
        await client.query("RESET TimeZone");
        client.release();
      }

      await expect(debounceIn("Europe/Berlin", "old-form")).resolves.toEqual({
        taskId: accepted.taskId,
        outcome: "replaced",
      });
      const stored = await pool.query<{ run_at: string; deadline: string }>(
        `SELECT request_fingerprint->>'runAt' AS run_at,
                request_fingerprint->>'deadline' AS deadline
           FROM workhorse.enqueue_idempotency WHERE task_id = $1`,
        [accepted.taskId],
      );
      expect(stored.rows).toHaveLength(1);
      expect(stored.rows[0]).toEqual({
        run_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
        deadline: "2099-03-01T12:30:00.000000Z",
      });
    });
  });

  it("preserves v9 default runAt serialization only for unkeyed requests", async () => {
    let serialized: Array<Record<string, unknown>> = [];
    const transaction: Queryable = {
      async query() {
        serialized = JSON.parse(String(arguments[1]?.[0])) as Array<Record<string, unknown>>;
        return {
          rows: [
            { ordinal: 1, task_id: "unkeyed", outcome: "accepted" },
            { ordinal: 2, task_id: "keyed", outcome: "replayed" },
          ],
        } as never;
      },
    };
    await queue.enqueueMany(
      [
        { type: "unkeyed", payload: {} },
        { type: "keyed", payload: {}, options: { idempotency: { key: "keyed" } } },
      ],
      transaction,
    );
    expect(serialized[0]?.runAt).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/));
    expect(serialized[1]).not.toHaveProperty("runAt");
  });

  it("sanitizes syntactically valid malformed PostgreSQL conflict details", async () => {
    const transaction: Queryable = {
      async query() {
        throw { code: "P1001", detail: JSON.stringify({ scope: "partial" }) };
      },
    };
    const error = await queue
      .enqueue("malformed-conflict", {}, { idempotency: { key: "secret" } }, transaction)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EnqueueIdempotencyConflictError);
    expect(error).toMatchObject({
      details: {
        scope: "unknown",
        keyPreview: "unknown",
        keyDigest: "000000000000",
        keyLength: 0,
        existingTaskId: "unknown",
        ordinal: 0,
        conflictingFields: [],
        storedRequestDigest: "0".repeat(64),
        rejectedRequestDigest: "0".repeat(64),
      },
    });
    expect((error as Error).message).not.toContain("undefined");
  });

  it("preserves safe PostgreSQL conflict details through adapter error causes", async () => {
    const details = {
      scope: "tenant-safe",
      keyPreview: "wrapped-key",
      keyDigest: "0123456789ab",
      keyLength: 11,
      existingTaskId: "123e4567-e89b-42d3-a456-426614174000",
      ordinal: 2,
      conflictingFields: ["payload", "ttlMs"],
      storedRequestDigest: "a".repeat(64),
      rejectedRequestDigest: "b".repeat(64),
    };
    const postgresError = Object.assign(new Error("PostgreSQL conflict"), {
      detail: JSON.stringify(details),
    });
    const adapterError = Object.assign(
      new Error("Adapter query failed", { cause: postgresError }),
      {
        code: "P1001",
      },
    );
    const transaction: Queryable = {
      async query() {
        throw adapterError;
      },
    };

    const error = await queue
      .enqueue("wrapped-conflict", {}, { idempotency: { key: "wrapped-key" } }, transaction)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(EnqueueIdempotencyConflictError);
    expect(error).toMatchObject({ details, ...details });
  });

  it("validates idempotency UTF-8 byte and TTL bounds in PostgreSQL", async () => {
    expect(Buffer.byteLength("é".repeat(256))).toBe(MAX_IDEMPOTENCY_KEY_BYTES);
    expect(Buffer.byteLength("é".repeat(128))).toBe(MAX_IDEMPOTENCY_SCOPE_BYTES);
    await expect(
      queue.enqueue(
        "bounds",
        {},
        {
          idempotency: {
            key: "é".repeat(256),
            scope: "é".repeat(128),
            ttlMs: MAX_IDEMPOTENCY_TTL_MS,
          },
        },
      ),
    ).resolves.toEqual(expect.any(String));
    await expect(
      queue.enqueue("bounds-minimum", {}, { idempotency: { key: "minimum-ttl", ttlMs: 1 } }),
    ).resolves.toEqual(expect.any(String));
    await expect(
      queue.enqueue("bounds", {}, { idempotency: { key: "é".repeat(257) } }),
    ).rejects.toThrow(/512 UTF-8 bytes/);
    await expect(
      queue.enqueue("bounds", {}, { idempotency: { key: "scope", scope: "é".repeat(129) } }),
    ).rejects.toThrow(/256 UTF-8 bytes/);
    for (const ttlMs of [-1, 1.5, MAX_IDEMPOTENCY_TTL_MS + 1]) {
      await expect(
        queue.enqueue(
          "bounds",
          {},
          {
            idempotency: { key: `ttl-${ttlMs}`, ttlMs } as never,
          },
        ),
      ).rejects.toThrow(/ttlMs must be an integer/);
    }
    await expect(
      pool.query(
        `SELECT * FROM workhorse.enqueue_batch_v1(
          '[{"queue":"default","type":"direct","idempotency":{"key":""}}]'::jsonb
        )`,
      ),
    ).rejects.toThrow(/1 and 512 UTF-8 bytes/);
    await expect(
      pool.query(
        `SELECT * FROM workhorse.enqueue_batch_v1(
          '[{"queue":"default","type":"direct","idempotency":{}}]'::jsonb
        )`,
      ),
    ).rejects.toThrow(/requires a string key/);
  });

  it("replaces a pending debounced task and explicitly resets or preserves its run time", async () => {
    const reset = { key: "reset", scope: "debounce", windowMs: 60_000, schedule: "reset" } as const;
    const accepted = await queue.enqueueWithResult(
      "debounced-reset",
      { revision: 1 },
      { debounce: reset },
    );
    const acceptedSnapshot = await admin.getTask(accepted.taskId);

    await sleep(10);
    const equivalent = await queue.enqueueWithResult(
      "debounced-reset",
      { revision: 1 },
      { debounce: reset },
    );
    const equivalentSnapshot = await admin.getTask(equivalent.taskId);

    await sleep(10);
    const replaced = await queue.enqueueWithResult(
      "debounced-reset-v2",
      { revision: 2 },
      {
        queue: "debounce-updated",
        debounce: reset,
        maxAttempts: 4,
        retryPolicy: { type: "fixed", delayMs: 250 },
        tags: ["material-change"],
      },
    );
    const replacedSnapshot = await admin.getTask(replaced.taskId);

    expect(accepted).toMatchObject({ outcome: "accepted" });
    expect(equivalent).toEqual({ taskId: accepted.taskId, outcome: "replaced" });
    expect(equivalentSnapshot).toMatchObject({
      id: accepted.taskId,
      payload: { revision: 1 },
    });
    expect(equivalentSnapshot!.runAt.getTime()).toBeGreaterThan(acceptedSnapshot!.runAt.getTime());
    expect(replaced).toEqual({ taskId: accepted.taskId, outcome: "replaced" });
    expect(replacedSnapshot).toMatchObject({
      id: accepted.taskId,
      state: "scheduled",
      payload: { revision: 2 },
      maxAttempts: 4,
      retryPolicy: { type: "fixed", delayMs: 250 },
      tags: ["material-change"],
    });
    expect(replacedSnapshot!.runAt.getTime()).toBeGreaterThan(equivalentSnapshot!.runAt.getTime());
    await expect(
      admin.listTasks({ queue: "debounce-updated", type: "debounced-reset-v2" }),
    ).resolves.toMatchObject({ items: [expect.objectContaining({ id: accepted.taskId })] });

    const preserve = {
      key: "preserve",
      scope: "debounce",
      windowMs: 60_000,
      schedule: "preserve",
    } as const;
    const preservedAccepted = await queue.enqueueWithResult(
      "debounced-preserve",
      { revision: 1 },
      { debounce: preserve },
    );
    const originalRunAt = (await admin.getTask(preservedAccepted.taskId))!.runAt;
    await sleep(10);
    const preservedReplacement = await queue.enqueueWithResult(
      "debounced-preserve",
      { revision: 2 },
      { debounce: preserve },
    );

    expect(preservedReplacement).toEqual({
      taskId: preservedAccepted.taskId,
      outcome: "replaced",
    });
    expect((await admin.getTask(preservedAccepted.taskId))!.runAt).toEqual(originalRunAt);
    const timeline = await admin.getTaskTimeline(accepted.taskId);
    expect(
      timeline.items.filter((item) => item.kind === "event" && item.eventType === "debounced"),
    ).toHaveLength(2);
    expect(timeline.items).toContainEqual(
      expect.objectContaining({ kind: "event", eventType: "enqueued" }),
    );
  });

  it("returns non-replaceable outcomes for active, terminal, and elapsed pending tasks", async () => {
    const debounce = {
      key: "lifecycle",
      scope: "debounce",
      windowMs: 60_000,
      schedule: "reset",
    } as const;
    const accepted = await queue.enqueueWithResult(
      "debounce-lifecycle",
      { revision: 1 },
      { debounce },
    );
    await releaseInsideDebounceWindow(accepted.taskId);
    const claimed = await queue.claim("debounce-lifecycle-worker");
    expect(claimed).toMatchObject({ id: accepted.taskId, payload: { revision: 1 } });

    await expect(
      queue.enqueueWithResult("debounce-lifecycle", { revision: 2 }, { debounce }),
    ).resolves.toEqual({
      taskId: accepted.taskId,
      outcome: "non_replaceable",
      reason: "not_pending",
    });
    await expect(queue.complete(claimed!, "debounce-lifecycle-worker", { ok: true })).resolves.toBe(
      true,
    );
    await expect(
      queue.enqueueWithResult("debounce-lifecycle", { revision: 3 }, { debounce }),
    ).resolves.toEqual({
      taskId: accepted.taskId,
      outcome: "non_replaceable",
      reason: "not_pending",
    });
    await expect(admin.getTask(accepted.taskId)).resolves.toMatchObject({
      state: "succeeded",
      payload: { revision: 1 },
    });

    const elapsed = {
      key: "elapsed",
      scope: "debounce",
      windowMs: 1,
      schedule: "reset",
    } as const;
    const elapsedAccepted = await queue.enqueueWithResult(
      "debounce-elapsed",
      { revision: 1 },
      { debounce: elapsed },
    );
    await sleep(10);
    await expect(
      queue.enqueueWithResult("debounce-elapsed", { revision: 2 }, { debounce: elapsed }),
    ).resolves.toEqual({
      taskId: elapsedAccepted.taskId,
      outcome: "non_replaceable",
      reason: "window_elapsed_pending",
    });

    const incompatibleKey = { key: "incompatible", scope: "debounce", ttlMs: 60_000 };
    const incompatibleAccepted = await queue.enqueueWithResult(
      "debounce-incompatible",
      { revision: 1 },
      { idempotency: incompatibleKey },
    );
    await expect(
      queue.enqueueWithResult(
        "debounce-incompatible",
        { revision: 2 },
        {
          debounce: {
            key: incompatibleKey.key,
            scope: incompatibleKey.scope,
            windowMs: 60_000,
            schedule: "reset",
          },
        },
      ),
    ).resolves.toEqual({
      taskId: incompatibleAccepted.taskId,
      outcome: "non_replaceable",
      reason: "incompatible_key_mode",
    });
  });

  it.each(["waiting", "woken", "retrying"] as const)(
    "refuses to replace a %s debounced task whose window is still open",
    async (lifecycle) => {
      const queueName = `debounce-started-${lifecycle}`;
      const debounce = {
        key: lifecycle,
        scope: "debounce-started",
        windowMs: 60_000,
        schedule: "reset",
      } as const;
      const accepted = await queue.enqueueWithResult(
        "debounce-started",
        { revision: 1 },
        { queue: queueName, debounce },
      );
      await releaseInsideDebounceWindow(accepted.taskId);
      const claimed = await queue.claim("debounce-started-worker", { queue: queueName });
      expect(claimed).toMatchObject({ id: accepted.taskId });
      await expect(
        queue.waitForSignal(claimed!, "debounce-started-worker", "approval", {
          timeoutMs: 600_000,
        }),
      ).resolves.toMatchObject({ status: "waiting" });
      if (lifecycle !== "waiting") {
        await queue.sendSignal(
          accepted.taskId,
          "approval",
          { approved: true },
          {
            idempotencyKey: `debounce-started-${lifecycle}`,
            requestedBy: "operator",
          },
        );
      }
      // A retrying task resumes from its wait and fails into retry backoff.
      const retried =
        lifecycle === "retrying"
          ? await queue.fail(
              (await queue.claim("debounce-started-worker", { queue: queueName }))!,
              "debounce-started-worker",
              new Error("retry later"),
              600_000,
            )
          : null;
      expect(retried).toBe(lifecycle === "retrying" ? "scheduled" : null);
      const before = await debouncedTaskRows(accepted.taskId);
      expect(before.runtime).toMatchObject({
        state: lifecycle === "woken" ? "ready" : "scheduled",
      });

      await expect(
        queue.enqueueWithResult(
          "debounce-started-replacement",
          { revision: 2 },
          { queue: queueName, debounce, maxAttempts: 9 },
        ),
      ).resolves.toEqual({
        taskId: accepted.taskId,
        outcome: "non_replaceable",
        reason: "not_pending",
      });
      await expect(debouncedTaskRows(accepted.taskId)).resolves.toEqual(before);
    },
  );

  it("ends the debounce window when an operator runs the task now", async () => {
    const queueName = "debounce-run-now";
    const debounce = { key: "run-now", windowMs: 60_000, schedule: "reset" } as const;
    const first = await queue.enqueueWithResult(
      "debounce-run-now",
      { revision: 1 },
      { queue: queueName, debounce },
    );
    await expect(
      admin.runTaskNow(first.taskId, adminAudit("run debounced task now")),
    ).resolves.toMatchObject({ status: "released" });

    const second = await queue.enqueueWithResult(
      "debounce-run-now",
      { revision: 2 },
      { queue: queueName, debounce },
    );
    expect(second).toMatchObject({ outcome: "accepted" });
    expect(second.taskId).not.toBe(first.taskId);
    await expect(admin.getTask(first.taskId)).resolves.toMatchObject({
      state: "ready",
      payload: { revision: 1 },
    });
    await expect(admin.getTask(second.taskId)).resolves.toMatchObject({
      state: "scheduled",
      payload: { revision: 2 },
    });
  });

  it("accepts a fresh debounced task after the retained task is purged", async () => {
    const queueName = "debounce-purge";
    const debounce = { key: "purged", windowMs: 60_000, schedule: "reset" } as const;
    const first = await queue.enqueueWithResult(
      "debounce-purged",
      { revision: 1 },
      { queue: queueName, debounce },
    );
    await expect(admin.purgeQueue(queueName, adminAudit("purge debounce"))).resolves.toBe(1);
    const second = await queue.enqueueWithResult(
      "debounce-purged",
      { revision: 2 },
      { queue: queueName, debounce },
    );
    expect(second).toMatchObject({ outcome: "accepted" });
    expect(second.taskId).not.toBe(first.taskId);
  });

  it.each(["active", "terminal"] as const)(
    "accepts a fresh debounced task after an expired %s identity",
    async (lifecycle) => {
      const debounce = {
        key: lifecycle,
        scope: "debounce-expired-lifecycle",
        windowMs: 1,
        schedule: "reset",
      } as const;
      const first = await queue.enqueueWithResult(
        "debounce-expired-lifecycle",
        { revision: 1 },
        { debounce },
      );
      await expect(
        admin.runTaskNow(first.taskId, adminAudit("run coalesced task")),
      ).resolves.toMatchObject({
        status: expect.stringMatching(/^(released|already_ready)$/),
      });
      const claimed = await queue.claim(`debounce-expired-${lifecycle}-worker`);
      expect(claimed).toMatchObject({ id: first.taskId });
      let completed: boolean | undefined;
      if (lifecycle === "terminal") {
        completed = await queue.complete(claimed!, `debounce-expired-${lifecycle}-worker`, {
          ok: true,
        });
      }
      expect(completed).toBe(lifecycle === "terminal" ? true : undefined);
      await sleep(10);

      const second = await queue.enqueueWithResult(
        "debounce-expired-lifecycle",
        { revision: 2 },
        { debounce },
      );

      expect(second).toMatchObject({ outcome: "accepted" });
      expect(second.taskId).not.toBe(first.taskId);
    },
  );

  it.each(["claim", "cancel"] as const)(
    "serializes a concurrent %s before deciding whether a pending task is replaceable",
    async (transition) => {
      const debounce = {
        key: transition,
        scope: "debounce-transition-race",
        windowMs: 60_000,
        schedule: "reset",
      } as const;
      const accepted = await queue.enqueueWithResult(
        "debounce-transition-race",
        { revision: 1 },
        { debounce },
      );
      if (transition === "claim") {
        await releaseInsideDebounceWindow(accepted.taskId);
      }

      const transitionClient = await pool.connect();
      try {
        await transitionClient.query("BEGIN");
        await transitionClient.query(
          "SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE",
          [accepted.taskId],
        );
        const replacement = queue.enqueueWithResult(
          "debounce-transition-race",
          { revision: 2 },
          { debounce },
        );
        await sleep(25);
        if (transition === "claim") {
          await transitionClient.query(
            "SELECT task_id FROM workhorse.claim_v1('default', 'debounce-race-worker', 30000)",
          );
        } else {
          await transitionClient.query(
            "SELECT status FROM workhorse.cancel_v1($1::uuid, NULL, 'debounce race')",
            [accepted.taskId],
          );
        }
        await transitionClient.query("COMMIT");

        await expect(replacement).resolves.toEqual({
          taskId: accepted.taskId,
          outcome: "non_replaceable",
          reason: "not_pending",
        });
      } finally {
        await transitionClient.query("ROLLBACK").catch(() => undefined);
        transitionClient.release();
      }

      await expect(admin.getTask(accepted.taskId)).resolves.toMatchObject({
        state: transition === "claim" ? "active" : "canceled",
        payload: { revision: 1 },
      });
    },
  );

  it("serializes concurrent debounce replacements to one pending identity", async () => {
    const debounce = {
      key: "concurrent",
      scope: "debounce-race",
      windowMs: 60_000,
      schedule: "reset",
    } as const;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, revision) =>
        queue.enqueueWithResult("debounce-race", { revision }, { debounce }),
      ),
    );
    expect(new Set(results.map((result) => result.taskId)).size).toBe(1);
    expect(results.filter((result) => result.outcome === "accepted")).toHaveLength(1);
    expect(results.filter((result) => result.outcome === "replaced")).toHaveLength(11);
    await expect(admin.getTask(results[0]!.taskId)).resolves.toMatchObject({ state: "scheduled" });
  });

  it("validates debounce bounds and keeps mixed batches atomic", async () => {
    const base = { key: "bounded", windowMs: 1, schedule: "reset" } as const;
    await expect(
      queue.enqueueWithResult("debounce-bounds", {}, { debounce: base }),
    ).resolves.toMatchObject({
      outcome: "accepted",
    });
    for (const debounce of [
      { ...base, key: "" },
      { ...base, scope: "é".repeat(129) },
      { ...base, windowMs: 0 },
      { ...base, windowMs: 1.5 },
      { ...base, schedule: "later" },
    ]) {
      await expect(
        queue.enqueueWithResult("debounce-bounds", {}, { debounce: debounce as never }),
      ).rejects.toThrow(/debounce/);
    }
    await expect(
      queue.enqueueWithResult("debounce-bounds", {}, {
        debounce: base,
        idempotency: { key: "combined" },
      } as unknown as EnqueueOptions),
    ).rejects.toThrow(/cannot combine/);

    const before = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM workhorse.task",
    );
    await expect(
      queue.enqueueManyWithResults([
        {
          type: "debounce-batch",
          payload: { valid: true },
          options: {
            debounce: { key: "batch", scope: "debounce", windowMs: 60_000, schedule: "reset" },
          },
        },
        { type: "", payload: {} },
      ]),
    ).rejects.toThrow(/non-empty queue\/type/);
    await expect(
      pool.query<{ count: number }>("SELECT count(*)::integer AS count FROM workhorse.task"),
    ).resolves.toMatchObject({ rows: before.rows });
  });

  it.each(dependencyCoalescingCases)(
    "rejects %s combined with %s",
    async (coalescingMode, dependencyOption) => {
      const prerequisiteTaskId = await queue.enqueue("coalescing-prerequisite", {});
      const options = dependencyBearingCoalescingOptions(
        coalescingMode,
        dependencyOption,
        prerequisiteTaskId,
        "coalescing-dependencies",
      );

      await expect(queue.enqueueWithResult("coalescing-dependent", {}, options)).rejects.toThrow(
        /cannot combine debounce or throttle with prerequisiteTaskId or dependencies/,
      );
    },
  );

  it.each(dependencyCoalescingCases)(
    "rejects direct SQL %s combined with %s",
    async (coalescingMode, dependencyOption) => {
      const prerequisiteTaskId = await queue.enqueue("direct-coalescing-prerequisite", {});
      const options = dependencyBearingCoalescingOptions(
        coalescingMode,
        dependencyOption,
        prerequisiteTaskId,
        "direct-coalescing-dependencies",
      );

      await expect(
        pool.query("SELECT * FROM workhorse.enqueue_many_v1($1::jsonb)", [
          JSON.stringify([
            {
              queue: "default",
              type: "direct-coalescing-dependent",
              payload: {},
              ...options,
            },
          ]),
        ]),
      ).rejects.toThrow(
        /cannot combine debounce or throttle with prerequisiteTaskId or dependencies/,
      );
    },
  );

  it("coalesces an equivalent throttled request into one accepted task with audit evidence", async () => {
    const throttle = { key: "account-42", scope: "email-digest", windowMs: 60_000 };

    const accepted = await queue.enqueueWithResult("digest.send", { accountId: 42 }, { throttle });
    const coalesced = await queue.enqueueWithResult("digest.send", { accountId: 42 }, { throttle });

    expect(accepted).toMatchObject({ outcome: "accepted" });
    expect(coalesced).toEqual({ taskId: accepted.taskId, outcome: "coalesced" });
    await expect(
      pool.query<{ tasks: number; events: number; enqueued_events: number }>(
        `SELECT
           (SELECT count(*)::integer FROM workhorse.task) AS tasks,
           (SELECT count(*)::integer FROM workhorse.task_event) AS events,
           (SELECT count(*)::integer FROM workhorse.task_event WHERE event_type = 'enqueued')
             AS enqueued_events`,
      ),
    ).resolves.toMatchObject({ rows: [{ tasks: 1, events: 2, enqueued_events: 1 }] });
  });

  it("coalesces throttled work without another FIFO placement or notification", async () => {
    const queueName = "throttle-effects";
    const throttle = { key: "effects", scope: "throttle", windowMs: 60_000 };
    const listener = await pool.connect();
    const notifications: string[] = [];
    listener.on("notification", (message) => notifications.push(message.payload ?? ""));
    try {
      await listener.query("LISTEN workhorse_tasks");
      const accepted = await queue.enqueueWithResult(
        "throttle-effects",
        {},
        { queue: queueName, throttle },
      );
      const sequence = await pool.query<{ sequence: string }>(
        "SELECT sequence::text FROM workhorse.task_runtime WHERE task_id = $1",
        [accepted.taskId],
      );
      const sequenceState = await pool.query<{ last_value: string; is_called: boolean }>(
        "SELECT last_value::text, is_called FROM workhorse.ready_sequence_seq",
      );
      await expect(
        queue.enqueueWithResult("throttle-effects", {}, { queue: queueName, throttle }),
      ).resolves.toEqual({ taskId: accepted.taskId, outcome: "coalesced" });
      await sleep(50);

      await expect(
        pool.query<{ sequence: string }>(
          "SELECT sequence::text FROM workhorse.task_runtime WHERE task_id = $1",
          [accepted.taskId],
        ),
      ).resolves.toMatchObject({ rows: sequence.rows });
      await expect(
        pool.query<{ last_value: string; is_called: boolean }>(
          "SELECT last_value::text, is_called FROM workhorse.ready_sequence_seq",
        ),
      ).resolves.toMatchObject({ rows: sequenceState.rows });
      expect(notifications.filter((payload) => payload === queueName)).toHaveLength(1);
    } finally {
      await listener.query("UNLISTEN workhorse_tasks");
      listener.release();
    }
  });

  it("rejects a materially different throttled request inside the retained window", async () => {
    const throttle = { key: "material", scope: "throttle", windowMs: 60_000 };
    const accepted = await queue.enqueueWithResult(
      "throttle-material",
      { revision: 1 },
      { priority: 25, throttle },
    );

    await expect(
      queue.enqueueWithResult("throttle-material", { revision: 2 }, { priority: 25, throttle }),
    ).rejects.toMatchObject({
      existingTaskId: accepted.taskId,
      conflictingFields: ["payload"],
    });
    await expect(admin.getTask(accepted.taskId)).resolves.toMatchObject({
      payload: { revision: 1 },
      priority: 25,
    });
  });

  it("coalesces active and terminal tasks until the throttle window expires", async () => {
    const throttle = { key: "lifecycle", scope: "throttle", windowMs: 60_000 };
    const accepted = await queue.enqueueWithResult("throttle-lifecycle", {}, { throttle });
    const claimed = await queue.claim("throttle-lifecycle-worker");
    expect(claimed).toMatchObject({ id: accepted.taskId });
    await expect(queue.enqueueWithResult("throttle-lifecycle", {}, { throttle })).resolves.toEqual({
      taskId: accepted.taskId,
      outcome: "coalesced",
    });
    await expect(queue.complete(claimed!, "throttle-lifecycle-worker", null)).resolves.toBe(true);
    await expect(queue.enqueueWithResult("throttle-lifecycle", {}, { throttle })).resolves.toEqual({
      taskId: accepted.taskId,
      outcome: "coalesced",
    });
  });

  it("accepts fresh throttled work after window expiry or purge", async () => {
    const expiredThrottle = { key: "expired", scope: "throttle", windowMs: 1 };
    const expiredFirst = await queue.enqueueWithResult(
      "throttle-expired",
      {},
      { throttle: expiredThrottle },
    );
    await sleep(10);
    const expiredSecond = await queue.enqueueWithResult(
      "throttle-expired",
      {},
      { throttle: expiredThrottle },
    );
    expect(expiredSecond).toMatchObject({ outcome: "accepted" });
    expect(expiredSecond.taskId).not.toBe(expiredFirst.taskId);

    const queueName = "throttle-purge";
    const purgeThrottle = { key: "purged", scope: "throttle", windowMs: 60_000 };
    const purgedFirst = await queue.enqueueWithResult(
      "throttle-purged",
      {},
      { queue: queueName, throttle: purgeThrottle },
    );
    await expect(admin.purgeQueue(queueName, adminAudit("purge throttle"))).resolves.toBe(1);
    const purgedSecond = await queue.enqueueWithResult(
      "throttle-purged",
      {},
      { queue: queueName, throttle: purgeThrottle },
    );
    expect(purgedSecond).toMatchObject({ outcome: "accepted" });
    expect(purgedSecond.taskId).not.toBe(purgedFirst.taskId);
  });

  it("keeps throttled batches and caller-owned transactions atomic", async () => {
    const throttle = { key: "batch", scope: "throttle", windowMs: 60_000 };
    const results = await queue.enqueueManyWithResults([
      { type: "throttle-batch", payload: { stable: true }, options: { throttle } },
      { type: "throttle-batch", payload: { stable: true }, options: { throttle } },
      { type: "ordinary-batch", payload: {} },
    ]);
    expect(results).toEqual([
      { taskId: results[0]!.taskId, outcome: "accepted" },
      { taskId: results[0]!.taskId, outcome: "coalesced" },
      { taskId: results[2]!.taskId, outcome: "accepted" },
    ]);
    const throttleTimeline = await admin.getTaskTimeline(results[0]!.taskId);
    expect(throttleTimeline.items).toContainEqual(
      expect.objectContaining({
        kind: "event",
        eventType: "enqueued",
        details: expect.objectContaining({
          throttle: expect.objectContaining({
            scope: throttle.scope,
            key_digest: safeKeyDigest(throttle.scope, throttle.key),
            key_length: throttle.key.length,
            window_ms: throttle.windowMs,
          }),
        }),
      }),
    );
    expect(throttleTimeline.items).toContainEqual(
      expect.objectContaining({
        kind: "event",
        eventType: "throttled",
        details: expect.objectContaining({
          throttle: expect.objectContaining({
            scope: throttle.scope,
            key_digest: safeKeyDigest(throttle.scope, throttle.key),
            key_length: throttle.key.length,
            window_ms: throttle.windowMs,
          }),
        }),
      }),
    );

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const rolledBack = await queue.enqueueWithResult(
        "throttle-transaction",
        {},
        { throttle: { key: "rollback", scope: "throttle", windowMs: 60_000 } },
        client,
      );
      await client.query("ROLLBACK");
      await expect(admin.getTask(rolledBack.taskId)).resolves.toBeNull();
    } finally {
      client.release();
    }

    const before = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM workhorse.task",
    );
    await expect(
      queue.enqueueManyWithResults([
        {
          type: "throttle-atomic",
          payload: { stable: true },
          options: {
            throttle: { key: "atomic", scope: "throttle", windowMs: 60_000 },
          },
        },
        { type: "", payload: {} },
      ]),
    ).rejects.toThrow(/non-empty queue\/type/);
    await expect(
      pool.query<{ count: number }>("SELECT count(*)::integer AS count FROM workhorse.task"),
    ).resolves.toMatchObject({ rows: before.rows });

    const crossModeKey = "batch-cross-mode";
    await expect(
      queue.enqueueManyWithResults([
        {
          type: "throttle-cross-mode",
          payload: {},
          options: {
            throttle: { key: crossModeKey, scope: "throttle", windowMs: 60_000 },
          },
        },
        {
          type: "throttle-cross-mode",
          payload: {},
          options: {
            idempotency: { key: crossModeKey, scope: "throttle", ttlMs: 60_000 },
          },
        },
      ]),
    ).rejects.toThrow(/incompatible coalescing modes/);
    await expect(
      pool.query<{ count: number }>("SELECT count(*)::integer AS count FROM workhorse.task"),
    ).resolves.toMatchObject({ rows: before.rows });
  });

  it("serializes concurrent throttled requests to one accepted identity", async () => {
    const throttle = { key: "concurrent", scope: "throttle-race", windowMs: 60_000 };
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        queue.enqueueWithResult("throttle-race", { stable: true }, { throttle }),
      ),
    );
    expect(new Set(results.map((result) => result.taskId)).size).toBe(1);
    expect(results.filter((result) => result.outcome === "accepted")).toHaveLength(1);
    expect(results.filter((result) => result.outcome === "coalesced")).toHaveLength(11);
  });

  it("validates throttle bounds and keeps key modes incompatible", async () => {
    const throttle = { key: "bounded", scope: "throttle-mode", windowMs: 60_000 };
    await expect(queue.enqueueWithResult("throttle-mode", {}, { throttle })).resolves.toMatchObject(
      { outcome: "accepted" },
    );
    await expect(
      queue.enqueueWithResult(
        "throttle-mode",
        {},
        { idempotency: { key: throttle.key, scope: throttle.scope, ttlMs: throttle.windowMs } },
      ),
    ).rejects.toThrow(/incompatible coalescing mode/);
    const idempotencyFirst = {
      key: "idempotency-first",
      scope: "throttle-mode",
      ttlMs: 60_000,
    };
    await queue.enqueue("throttle-mode", {}, { idempotency: idempotencyFirst });
    await expect(
      queue.enqueueWithResult(
        "throttle-mode",
        {},
        {
          throttle: {
            key: idempotencyFirst.key,
            scope: idempotencyFirst.scope,
            windowMs: idempotencyFirst.ttlMs,
          },
        },
      ),
    ).rejects.toThrow(/incompatible coalescing mode/);
    for (const invalid of [
      { ...throttle, key: "" },
      { ...throttle, scope: "é".repeat(129) },
      { ...throttle, windowMs: 0 },
      { ...throttle, windowMs: 1.5 },
      { ...throttle, windowMs: MAX_THROTTLE_WINDOW_MS + 1 },
    ]) {
      await expect(
        queue.enqueueWithResult("throttle-bounds", {}, { throttle: invalid }),
      ).rejects.toThrow(/throttle/);
    }
    await expect(
      queue.enqueueWithResult("throttle-combined", {}, {
        throttle,
        idempotency: { key: "combined" },
      } as unknown as EnqueueOptions),
    ).rejects.toThrow(/cannot combine/);
    await expect(
      pool.query("SELECT * FROM workhorse.enqueue_many_v1($1::jsonb)", [
        JSON.stringify([
          {
            debounce: { key: "direct-debounce", windowMs: 60_000, schedule: "reset" },
            throttle: { key: "direct-throttle", windowMs: 60_000 },
          },
        ]),
      ]),
    ).rejects.toThrow(/cannot combine/);

    const ordinalThrottle = {
      key: "ordinal-conflict",
      scope: "throttle-ordinal",
      windowMs: 60_000,
    };
    await queue.enqueueWithResult(
      "throttle-ordinal",
      { version: 1 },
      { throttle: ordinalThrottle },
    );
    await expect(
      queue.enqueueMany([
        { type: "throttle-before-conflict", payload: {} },
        {
          type: "throttle-ordinal",
          payload: { version: 2 },
          options: { throttle: ordinalThrottle },
        },
      ]),
    ).rejects.toMatchObject({ name: "EnqueueIdempotencyConflictError", ordinal: 2 });

    const ordinalIdempotency = {
      key: "ordinal-idempotency-conflict",
      scope: "throttle-ordinal",
      ttlMs: 60_000,
    };
    await queue.enqueue("idempotency-ordinal", { version: 1 }, { idempotency: ordinalIdempotency });
    await expect(
      queue.enqueueMany([
        {
          type: "throttle-ordinal",
          payload: { version: 1 },
          options: { throttle: ordinalThrottle },
        },
        {
          type: "idempotency-ordinal",
          payload: { version: 2 },
          options: { idempotency: ordinalIdempotency },
        },
      ]),
    ).rejects.toMatchObject({ name: "EnqueueIdempotencyConflictError", ordinal: 2 });
  });

  it("serializes concurrent throttle and idempotency modes for one key", async () => {
    for (let index = 0; index < 8; index += 1) {
      const key = `cross-mode-${index}`;
      const scope = "throttle-mode-race";
      const results = await Promise.allSettled([
        queue.enqueueWithResult(
          "throttle-mode-race",
          { stable: true },
          { throttle: { key, scope, windowMs: 60_000 } },
        ),
        queue.enqueueWithResult(
          "throttle-mode-race",
          { stable: true },
          { idempotency: { key, scope, ttlMs: 60_000 } },
        ),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(
        results.find((result): result is PromiseRejectedResult => result.status === "rejected")
          ?.reason,
      ).toMatchObject({ message: expect.stringMatching(/incompatible coalescing mode/) });
    }
  });

  it("serializes concurrent exact replays through the scoped unique index", async () => {
    const ids = await Promise.all(
      Array.from({ length: 12 }, () =>
        queue.enqueue(
          "concurrent",
          { stable: true },
          {
            idempotency: { key: "concurrent-key", scope: "tenant", ttlMs: 60_000 },
          },
        ),
      ),
    );
    expect(new Set(ids).size).toBe(1);
    expect(
      (
        await pool.query(`SELECT
          (SELECT count(*)::integer FROM workhorse.task) AS tasks,
          (SELECT count(*)::integer FROM workhorse.enqueue_idempotency) AS keys,
          (SELECT count(*)::integer FROM workhorse.task_event) AS events`)
      ).rows[0],
    ).toEqual({ tasks: 1, keys: 1, events: 1 });
  });

  it("prevents reverse-order overlapping keyed batches from deadlocking", async () => {
    const [forward, reverse] = await Promise.all([
      runBatch(["alpha", "omega"]),
      runBatch(["omega", "alpha"]),
    ]);
    expect(forward[0]).toBe(reverse[1]);
    expect(forward[1]).toBe(reverse[0]);
    expect(new Set([...forward, ...reverse]).size).toBe(2);
  });

  it("preserves same-batch ordering for keyed and unkeyed requests and rolls back conflicts", async () => {
    const ids = await queue.enqueueMany([
      { type: "keyed-a", payload: { order: 1 }, options: { idempotency: { key: "a" } } },
      { type: "keyed-a", payload: { order: 1 }, options: { idempotency: { key: "a" } } },
      { type: "unkeyed", payload: { order: 2 } },
      { type: "keyed-b", payload: { order: 3 }, options: { idempotency: { key: "b" } } },
    ]);
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(3);
    expect((await queue.claim("batch-1"))?.id).toBe(ids[0]);
    expect((await queue.claim("batch-2"))?.id).toBe(ids[2]);
    expect((await queue.claim("batch-3"))?.id).toBe(ids[3]);

    await expect(
      queue.enqueueMany([
        { type: "before", payload: {}, options: { idempotency: { key: "rollback-before" } } },
        { type: "same", payload: { value: 1 }, options: { idempotency: { key: "collision" } } },
        { type: "same", payload: { value: 2 }, options: { idempotency: { key: "collision" } } },
      ]),
    ).rejects.toMatchObject({ name: "EnqueueIdempotencyConflictError", ordinal: 3 });
    expect(
      (
        await pool.query(
          "SELECT count(*)::integer AS count FROM workhorse.enqueue_idempotency WHERE task_id IN (SELECT id FROM workhorse.task WHERE task_type IN ('before', 'same'))",
        )
      ).rows[0],
    ).toEqual({ count: 0 });
  });

  it("rolls back keyed enqueue with caller transactions and permits expiry reuse", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await queue.enqueue("transactional", {}, { idempotency: { key: "rolled-back" } }, client);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(
      (await pool.query("SELECT count(*)::integer AS count FROM workhorse.enqueue_idempotency"))
        .rows[0],
    ).toEqual({ count: 0 });

    const first = await queue.enqueue(
      "expiring",
      { version: 1 },
      {
        idempotency: { key: "reuse", ttlMs: 5 },
      },
    );
    await sleep(15);
    const reused = await queue.enqueue(
      "expiring",
      { version: 2 },
      {
        idempotency: { key: "reuse", ttlMs: 5 },
      },
    );
    expect(reused).not.toBe(first);
    expect((await admin.getTask(first))?.payload).toEqual({ version: 1 });
    expect((await admin.getTask(reused))?.payload).toEqual({ version: 2 });
  });

  it("keeps omitted-key enqueue behavior fully non-deduplicating", async () => {
    const first = await queue.enqueue("ordinary", { same: true });
    const second = await queue.enqueue("ordinary", { same: true });
    expect(second).not.toBe(first);
    expect(
      (await pool.query("SELECT count(*)::integer AS count FROM workhorse.task")).rows[0],
    ).toEqual({ count: 2 });
    expect(
      (await pool.query("SELECT count(*)::integer AS count FROM workhorse.enqueue_idempotency"))
        .rows[0],
    ).toEqual({ count: 0 });
    const events = await pool.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM workhorse.task_event ORDER BY occurred_at, event_id",
    );
    expect(events.rows).toHaveLength(2);
    expect(events.rows.every((row) => !("idempotency" in row.details))).toBe(true);
  });

  it("round-trips tags and supports indexed overlap filtering", async () => {
    const billingId = await queue.enqueue(
      "invoice.capture",
      { invoiceId: "inv-1" },
      { tags: ["billing", "priority"] },
    );
    const reportId = (
      await queue.enqueueMany([
        { type: "report.weekly", payload: {}, tags: ["reports", "weekly"] },
        { type: "email.send", payload: {}, tags: ["email", "transactional"] },
      ])
    )[0]!;

    await expect(admin.getTask(billingId)).resolves.toMatchObject({
      id: billingId,
      tags: ["billing", "priority"],
    });
    await expect(admin.getTask(reportId)).resolves.toMatchObject({
      id: reportId,
      tags: ["reports", "weekly"],
    });
    const tagged = await pool.query<{ id: string }>(
      "SELECT id FROM workhorse.task WHERE tags && $1::text[] ORDER BY id",
      [["billing", "weekly"]],
    );
    expect(new Set(tagged.rows.map((row) => row.id))).toEqual(new Set([billingId, reportId]));

    await expect(queue.enqueue("invalid", {}, { tags: [""] })).rejects.toThrow(/non-empty tags/);
    await expect(
      queue.enqueue(
        "too-many",
        {},
        { tags: Array.from({ length: 21 }, (_, index) => `tag-${index}`) },
      ),
    ).rejects.toThrow(/at most 20/);
  });

  it("treats an empty enqueue batch as a query-free no-op", async () => {
    const transaction = { query: async () => Promise.reject(new Error("query must not run")) };
    await expect(queue.enqueueMany([], transaction)).resolves.toEqual([]);
  });

  it("bounds batch size client-side and classifies a batch against one timestamp", async () => {
    const transaction = { query: async () => Promise.reject(new Error("query must not run")) };
    const tooMany = Array.from({ length: MAX_ENQUEUE_BATCH_SIZE + 1 }, () => ({
      type: "bounded",
      payload: {},
    }));
    await expect(queue.enqueueMany(tooMany, transaction)).rejects.toThrow(
      `at most ${MAX_ENQUEUE_BATCH_SIZE}`,
    );

    const runAt = new Date(Date.now() + 20);
    const ids = await queue.enqueueMany(
      Array.from({ length: MAX_ENQUEUE_BATCH_SIZE }, (_, order) => ({
        type: "same-boundary",
        payload: { order },
        options: { runAt },
      })),
    );
    const states = await pool.query<{ state: string }>(
      "SELECT DISTINCT state FROM workhorse.task_runtime WHERE task_id = ANY($1::uuid[])",
      [ids],
    );
    expect(states.rows).toHaveLength(1);
  });

  it("rolls back the entire batch for invalid input and participates in caller transactions", async () => {
    await expect(
      queue.enqueueMany([
        { type: "valid", payload: {} },
        { type: "", payload: {} },
      ]),
    ).rejects.toThrow("each request requires");
    expect(
      (await pool.query("SELECT count(*)::integer AS count FROM workhorse.task")).rows[0].count,
    ).toBe(0);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await queue.enqueueMany([{ type: "rolled-back", payload: {} }], client);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(
      (await pool.query("SELECT count(*)::integer AS count FROM workhorse.task")).rows[0].count,
    ).toBe(0);
  });

  it("notifies once per distinct queue containing ready tasks", async () => {
    const alpha = "enqueue-many-integration-alpha";
    const beta = "enqueue-many-integration-beta";
    const listener = await pool.connect();
    const notifications: string[] = [];
    listener.on("notification", (message) => notifications.push(message.payload ?? ""));
    try {
      await listener.query("LISTEN workhorse_tasks");
      await queue.enqueueMany([
        { type: "a", payload: {}, options: { queue: alpha } },
        { type: "b", payload: {}, options: { queue: alpha } },
        { type: "c", payload: {}, options: { queue: beta } },
        {
          type: "later",
          payload: {},
          options: { queue: "scheduled-only", runAt: new Date(Date.now() + 60_000) },
        },
      ]);
      await sleep(50);
      const relevant = notifications.filter((payload) => payload === alpha || payload === beta);
      expect(relevant).toHaveLength(2);
      expect(new Set(relevant)).toEqual(new Set([alpha, beta]));
    } finally {
      await listener.query("UNLISTEN workhorse_tasks");
      listener.release();
    }
  });

  it("participates in a caller transaction", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await queue.enqueue("email", { to: "a@example.com" }, {}, client);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(
      (await pool.query("SELECT count(*)::integer AS count FROM workhorse.task")).rows[0].count,
    ).toBe(0);
  });

  it("defaults enqueued tasks to 25 attempts in both client and SQL entry points", async () => {
    const clientId = await queue.enqueue("client-default", {});
    const sqlResult = await pool.query<{ task_id: string }>(
      "SELECT workhorse.enqueue_v1('default', 'sql-default', '{}'::jsonb) AS task_id",
    );
    const batchResult = await pool.query<{ task_id: string }>(
      "SELECT task_id FROM workhorse.enqueue_batch_v1($1::jsonb)",
      [
        JSON.stringify([
          {
            queue: "default",
            type: "batch-default",
            payload: {},
            runAt: new Date().toISOString(),
          },
        ]),
      ],
    );

    const attempts = await pool.query<{ task_type: string; max_attempts: number }>(
      "SELECT task_type, max_attempts FROM workhorse.task WHERE id = ANY($1::uuid[]) ORDER BY task_type",
      [[clientId, sqlResult.rows[0]!.task_id, batchResult.rows[0]!.task_id]],
    );
    expect(attempts.rows).toEqual([
      { task_type: "batch-default", max_attempts: 25 },
      { task_type: "client-default", max_attempts: 25 },
      { task_type: "sql-default", max_attempts: 25 },
    ]);
  });

  it("separates scheduled work and promotes only when due", async () => {
    const id = await queue.enqueue(
      "email",
      { to: "a@example.com" },
      { runAt: new Date(Date.now() + 120) },
    );
    expect((await admin.getTask(id))?.state).toBe("scheduled");
    expect(await queue.claim("worker-a")).toBeNull();
    await sleep(150);
    expect(await queue.promote()).toBe(1);
    expect((await admin.getTask(id))?.state).toBe("ready");
    expect((await queue.claim("worker-a"))?.id).toBe(id);
  });
});

interface EnqueueManyRow {
  readonly ordinal: number;
  readonly task_id: string;
  readonly outcome: string;
  readonly reason: string | null;
}

async function enqueueMany(
  client: Queryable,
  requests: readonly Record<string, unknown>[],
): Promise<EnqueueManyRow[]> {
  const result = await client.query<EnqueueManyRow>(
    "SELECT ordinal, task_id, outcome, reason FROM workhorse.enqueue_many_v1($1::jsonb) ORDER BY ordinal",
    [JSON.stringify(requests)],
  );
  return result.rows;
}

async function backendPid(client: PoolClient): Promise<number> {
  const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return result.rows[0]!.pid;
}

/** Waits until the backend waits on a heavyweight lock, which proves that a statement is blocked. */
async function waitForLockWait(pid: number): Promise<void> {
  await waitForDatabaseCondition(async () => {
    const result = await pool.query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'
       ) AS waiting`,
      [pid],
    );
    return result.rows[0]!.waiting;
  });
}

/** The tasks of one queue with their runtime state, oldest first. */
async function queueTasks(
  queueName: string,
): Promise<{ id: string; payload: unknown; state: string | null }[]> {
  const result = await pool.query<{ id: string; payload: unknown; state: string | null }>(
    `SELECT task.id, task.payload, runtime.state
       FROM workhorse.task task
       LEFT JOIN workhorse.task_runtime runtime ON runtime.task_id = task.id
      WHERE task.queue_name = $1
      ORDER BY task.created_at, task.id`,
    [queueName],
  );
  return result.rows;
}

/** The key row of a debounce key in the default scope, if one exists. */
async function debounceKeyRow(
  key: string,
): Promise<{ task_id: string; coalescing_mode: string } | undefined> {
  const result = await pool.query<{ task_id: string; coalescing_mode: string }>(
    `SELECT task_id, coalescing_mode FROM workhorse.enqueue_idempotency
      WHERE idempotency_scope = 'default'
        AND idempotency_key_hash = workhorse.idempotency_key_hash_v1('default', $1)`,
    [key],
  );
  return result.rows[0];
}

function debounceRequest(
  queueName: string,
  key: string,
  revision: number,
  options: { windowMs: number; schedule: "reset" | "preserve" },
): Record<string, unknown> {
  return {
    queue: queueName,
    type: "sync",
    payload: { rev: revision },
    debounce: { key, windowMs: options.windowMs, schedule: options.schedule },
  };
}

interface Session {
  client: Client;
  pid: number;
}

/** A connection of its own, outside the pool, and its backend process ID. */
async function openSession(): Promise<Session> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return { client, pid: result.rows[0]!.pid };
}

async function closeSessions(sessions: readonly Session[]): Promise<void> {
  for (const session of sessions) {
    await session.client.query("ROLLBACK").catch(() => undefined);
    await session.client.end().catch(() => undefined);
  }
}

/** Waits until the backend waits for the transaction that holds a row it locks. */
async function waitForRowLock(pid: number): Promise<void> {
  await waitForDatabaseCondition(async () => {
    const result = await pool.query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_locks
          WHERE pid = $1 AND NOT granted AND locktype IN ('transactionid', 'tuple')
       ) AS waiting`,
      [pid],
    );
    return result.rows[0]!.waiting;
  });
}

type Settled = { ok: true; rows: unknown[] } | { ok: false; code: string | undefined };

/** The rows of a statement, or the SQLSTATE that ended it. */
function settle(promise: Promise<{ rows: unknown[] }>): Promise<Settled> {
  return promise.then(
    (result) => ({ ok: true as const, rows: result.rows }),
    (error: { code?: string }) => ({ ok: false as const, code: error.code }),
  );
}

interface DebouncedPair {
  prerequisiteId: string;
  dependentId: string;
  key: string;
}

/**
 * A debounced task P and a blocked dependent D of P, with D before P in identity order. Each
 * attempt makes a new pair, so each attempt succeeds with a chance of one half or more. With
 * `rejectOnSuccess`, a success of P cancels D.
 */
async function debouncedPair(
  queueName: string,
  options: { rejectOnSuccess?: boolean; dependentBelow?: string; prerequisiteAbove?: string } = {},
): Promise<DebouncedPair> {
  for (let attempt = 0; attempt < 128; attempt += 1) {
    const key = `${queueName}-${attempt}`;
    const [prerequisite] = await enqueueMany(pool, [
      debounceRequest(queueName, key, 1, { windowMs: 60_000, schedule: "reset" }),
    ]);
    const prerequisiteId = prerequisite!.task_id;
    const [dependent] = await enqueueMany(pool, [
      options.rejectOnSuccess
        ? {
            queue: queueName,
            type: "after",
            payload: {},
            dependencies: {
              prerequisiteTaskIds: [prerequisiteId],
              onSuccess: "cancel",
              onFailure: "fail",
              onCancellation: "cancel",
            },
          }
        : { queue: queueName, type: "after", payload: {}, prerequisiteTaskId: prerequisiteId },
    ]);
    const dependentId = dependent!.task_id;
    if (
      dependentId < prerequisiteId &&
      dependentId < (options.dependentBelow ?? "g") &&
      prerequisiteId > (options.prerequisiteAbove ?? "")
    ) {
      return { prerequisiteId, dependentId, key };
    }
  }
  throw new Error(`no dependent sorted before its prerequisite in ${queueName}`);
}

/** A same-key debounce request for P and a plain request whose prerequisite is D. */
function batchRequests(queueName: string, key: string, dependentId: string) {
  return [
    debounceRequest(queueName, key, 2, { windowMs: 60_000, schedule: "reset" }),
    {
      queue: `${queueName}-next`,
      type: "after-dependent",
      payload: {},
      prerequisiteTaskId: dependentId,
    },
  ];
}

/** The batch rows after P became terminal: P is not replaceable, and the plain member is accepted. */
function terminalBatchRows(pair: DebouncedPair) {
  return {
    ok: true,
    rows: [
      {
        ordinal: 1,
        task_id: pair.prerequisiteId,
        outcome: "non_replaceable",
        reason: "not_pending",
      },
      { ordinal: 2, outcome: "accepted" },
    ],
  };
}

/**
 * Runs a terminal transition of P while a batch waits for P. The operation holds the runtime row of
 * P first, as its own first statement takes it. Then its resolver locks the dependent D.
 */
async function runAgainstDebouncedTask(operation: "cancel" | "purge" | "completion") {
  const queueName = `dependent-batch-${operation}`;
  const pair = await debouncedPair(queueName, { rejectOnSuccess: operation === "completion" });
  if (operation === "completion") await releaseInsideDebounceWindow(pair.prerequisiteId);
  const liveTasks = (await queueTasks(queueName)).filter((task) => task.state !== null).length;
  const holder = await openSession();
  const requester = await openSession();
  try {
    await holder.client.query("BEGIN");
    await holder.client.query(
      "SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE",
      [pair.prerequisiteId],
    );
    const pending = settle(
      requester.client.query(
        "SELECT ordinal, task_id, outcome, reason FROM workhorse.enqueue_many_v1($1::jsonb) ORDER BY ordinal",
        [JSON.stringify(batchRequests(queueName, pair.key, pair.dependentId))],
      ),
    );
    await waitForRowLock(requester.pid);
    let operated: { rows: unknown[] };
    if (operation === "cancel") {
      operated = await holder.client.query("SELECT status FROM workhorse.cancel_v1($1::uuid)", [
        pair.prerequisiteId,
      ]);
    } else if (operation === "purge") {
      operated = await holder.client.query(
        "SELECT deleted_count FROM workhorse.purge_queue_v1($1, 'operator', 'purge', 'dependent-purge')",
        [queueName],
      );
    } else {
      const claimed = await holder.client.query<{ task_id: string; fence_token: string }>(
        "SELECT task_id, fence_token FROM workhorse.claim_v1($1, 'dependent-worker', 30000)",
        [queueName],
      );
      if (claimed.rows[0]?.task_id !== pair.prerequisiteId) {
        throw new Error("the claim did not return the debounced task");
      }
      operated = await holder.client.query(
        "SELECT workhorse.complete_v1($1, 'dependent-worker', $2, 'null'::jsonb) AS completed",
        [pair.prerequisiteId, claimed.rows[0].fence_token],
      );
    }
    await holder.client.query("COMMIT");
    return { pair, liveTasks, operated: operated.rows, settled: await pending };
  } finally {
    await closeSessions([holder, requester]);
  }
}

describe("debounce and enqueue under lock waits", () => {
  it("decides a debounce request after its lock wait and writes no second task", async () => {
    const window = { windowMs: 1_000, schedule: "preserve" } as const;
    const [first] = await enqueueMany(pool, [
      debounceRequest("debounce-clock", "doc-42", 1, window),
    ]);
    expect(first).toMatchObject({ outcome: "accepted" });

    const holder = await pool.connect();
    const requester = await pool.connect();
    const requesterPid = await backendPid(requester);
    try {
      // An open application transaction enqueues a dependent of the debounced task. Its
      // prerequisite lock blocks the runtime row lock of the debounce request.
      await holder.query("BEGIN");
      await enqueueMany(holder, [
        {
          queue: "debounce-clock-other",
          type: "after",
          payload: {},
          prerequisiteTaskId: first!.task_id,
        },
      ]);
      const pending = enqueueMany(requester, [
        debounceRequest("debounce-clock", "doc-42", 2, window),
      ]);
      pending.catch(() => undefined);
      await waitForLockWait(requesterPid);

      const remaining = await pool.query<{ ms: number }>(
        `SELECT GREATEST(0, extract(epoch FROM (expires_at - clock_timestamp())) * 1000)::float8 AS ms
           FROM workhorse.enqueue_idempotency WHERE task_id = $1`,
        [first!.task_id],
      );
      await sleep(remaining.rows[0]!.ms + 100);
      await holder.query("COMMIT");

      await expect(pending).resolves.toEqual([
        {
          ordinal: 1,
          task_id: first!.task_id,
          outcome: "non_replaceable",
          reason: "window_elapsed_pending",
        },
      ]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      requester.release();
    }

    await expect(queueTasks("debounce-clock")).resolves.toEqual([
      { id: first!.task_id, payload: { rev: 1 }, state: "scheduled" },
    ]);
    await expect(debounceKeyRow("doc-42")).resolves.toEqual({
      task_id: first!.task_id,
      coalescing_mode: "debounce",
    });
  });

  it("writes no task, no enqueued event, and no key change for a replaced result", async () => {
    const window = { windowMs: 60_000, schedule: "reset" } as const;
    const [first] = await enqueueMany(pool, [
      debounceRequest("debounce-replace", "doc-7", 1, window),
    ]);
    for (const revision of [2, 2, 3]) {
      await expect(
        enqueueMany(pool, [debounceRequest("debounce-replace", "doc-7", revision, window)]),
      ).resolves.toEqual([
        { ordinal: 1, task_id: first!.task_id, outcome: "replaced", reason: null },
      ]);
    }

    await expect(queueTasks("debounce-replace")).resolves.toEqual([
      { id: first!.task_id, payload: { rev: 3 }, state: "scheduled" },
    ]);
    const enqueued = await pool.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM workhorse.task_event event
         JOIN workhorse.task task ON task.id = event.task_id
        WHERE task.queue_name = 'debounce-replace' AND event.event_type = 'enqueued'`,
    );
    expect(enqueued.rows[0]!.count).toBe(1);
    await expect(debounceKeyRow("doc-7")).resolves.toEqual({
      task_id: first!.task_id,
      coalescing_mode: "debounce",
    });
  });

  it("keeps the key of a pending debounced task through maintenance on a paused queue", async () => {
    const window = { windowMs: 200, schedule: "reset" } as const;
    await pool.query(
      "SELECT workhorse.set_queue_paused_v1('debounce-paused', true, 'operator', 'incident', 'pause-1')",
    );
    const [canceled] = await enqueueMany(pool, [
      debounceRequest("debounce-paused", "doc-canceled", 1, window),
    ]);
    const [claimed] = await enqueueMany(pool, [
      debounceRequest("debounce-paused", "doc-claimed", 1, window),
    ]);
    await sleep(400);

    for (let pass = 0; pass < 2; pass += 1) {
      await pool.query("SELECT * FROM workhorse.prune_terminal_storage_v1(true)");
      await expect(debounceKeyRow("doc-canceled")).resolves.toEqual({
        task_id: canceled!.task_id,
        coalescing_mode: "debounce",
      });
      await expect(
        enqueueMany(pool, [debounceRequest("debounce-paused", "doc-canceled", pass + 2, window)]),
      ).resolves.toEqual([
        {
          ordinal: 1,
          task_id: canceled!.task_id,
          outcome: "non_replaceable",
          reason: "window_elapsed_pending",
        },
      ]);
    }
    await expect(queueTasks("debounce-paused")).resolves.toEqual([
      { id: canceled!.task_id, payload: { rev: 1 }, state: "scheduled" },
      { id: claimed!.task_id, payload: { rev: 1 }, state: "scheduled" },
    ]);

    // A terminal task and an active task no longer hold their expired keys.
    await pool.query("SELECT workhorse.cancel_v1($1::uuid)", [canceled!.task_id]);
    await pool.query(
      "SELECT workhorse.set_queue_paused_v1('debounce-paused', false, 'operator', 'recovered', 'resume-1')",
    );
    await expect(queue.promote()).resolves.toBe(1);
    const active = await pool.query<{ task_id: string }>(
      "SELECT task_id FROM workhorse.claim_v1('debounce-paused', 'debounce-paused-worker', 30000)",
    );
    expect(active.rows.map((row) => row.task_id)).toEqual([claimed!.task_id]);
    await pool.query("SELECT * FROM workhorse.prune_terminal_storage_v1(true)");
    await expect(debounceKeyRow("doc-canceled")).resolves.toBeUndefined();
    await expect(debounceKeyRow("doc-claimed")).resolves.toBeUndefined();
  });

  it.each([
    {
      operator: "run now",
      lockFirst: "SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE",
      run: "SELECT status FROM workhorse.run_task_now_v1($1::uuid, 'operator', 'run now', 'req-1')",
      expected: [{ status: "released" }],
    },
    {
      operator: "queue purge",
      lockFirst: `SELECT 1 FROM workhorse.task_runtime
                   WHERE queue_name = (SELECT queue_name FROM workhorse.task WHERE id = $1)
                     AND state IN ('blocked', 'ready', 'scheduled')
                   ORDER BY task_id FOR UPDATE`,
      run: `SELECT deleted_count FROM workhorse.purge_queue_v1(
              (SELECT queue_name FROM workhorse.task WHERE id = $1), 'operator', 'purge', 'purge-req-1'
            )`,
      expected: [{ deleted_count: 1 }],
    },
  ])(
    "lets a same-key debounce request wait for $operator without a deadlock",
    async ({ operator, lockFirst, run, expected }) => {
      const queueName = `debounce-lock-order-${operator.replace(" ", "-")}`;
      const window = { windowMs: 60_000, schedule: "reset" } as const;
      const [first] = await enqueueMany(pool, [debounceRequest(queueName, "dl-key", 1, window)]);

      const holder = await pool.connect();
      const requester = await pool.connect();
      const requesterPid = await backendPid(requester);
      try {
        // The operator holds its first lock, as its own first statement takes it. The request then
        // waits, and the operator continues to its key row delete.
        await holder.query("BEGIN");
        await holder.query(lockFirst, [first!.task_id]);
        const pending = enqueueMany(requester, [debounceRequest(queueName, "dl-key", 2, window)]);
        pending.catch(() => undefined);
        await waitForLockWait(requesterPid);
        const operated = await holder.query(run, [first!.task_id]);
        expect(operated.rows).toEqual(expected);
        await holder.query("COMMIT");

        const [replacement] = await pending;
        expect(replacement).toMatchObject({ ordinal: 1, outcome: "accepted", reason: null });
        expect(replacement!.task_id).not.toBe(first!.task_id);
        await expect(debounceKeyRow("dl-key")).resolves.toEqual({
          task_id: replacement!.task_id,
          coalescing_mode: "debounce",
        });
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
        requester.release();
      }
    },
  );

  it("lets a batch of debounce members in reverse task order wait for a purge without a deadlock", async () => {
    const queueName = "debounce-lock-order-batch";
    const window = { windowMs: 60_000, schedule: "reset" } as const;
    const accepted = await enqueueMany(pool, [
      debounceRequest(queueName, "batch-a", 1, window),
      debounceRequest(queueName, "batch-b", 1, window),
    ]);
    const [low, high] = accepted
      .map((row, index) => ({ taskId: row.task_id, key: index === 0 ? "batch-a" : "batch-b" }))
      .toSorted((left, right) => left.taskId.localeCompare(right.taskId));

    const holder = await pool.connect();
    const requester = await pool.connect();
    const requesterPid = await backendPid(requester);
    try {
      // The purge holds the lower task first. The batch names the higher task first.
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [
        low!.taskId,
      ]);
      const pending = enqueueMany(requester, [
        debounceRequest(queueName, high!.key, 2, window),
        debounceRequest(queueName, low!.key, 2, window),
      ]);
      pending.catch(() => undefined);
      await waitForLockWait(requesterPid);
      const purged = await holder.query<{ deleted_count: number }>(
        "SELECT deleted_count FROM workhorse.purge_queue_v1($1, 'operator', 'purge', 'purge-batch-1')",
        [queueName],
      );
      expect(purged.rows).toEqual([{ deleted_count: 2 }]);
      await holder.query("COMMIT");

      const replacements = await pending;
      expect(replacements.map((row) => row.outcome)).toEqual(["accepted", "accepted"]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      requester.release();
    }
  });

  it("does not lock an idempotency-keyed dependent early when a debounce member reuses its key", async () => {
    // The dependent must sort before its prerequisite, so an identity-ordered lock takes it first.
    // Each attempt makes a new pair, so each attempt succeeds with a chance of one half.
    let pair: { prerequisiteId: string; dependentId: string; key: string } | undefined;
    for (let attempt = 0; attempt < 64 && pair === undefined; attempt += 1) {
      const candidateId = await queue.enqueue("prerequisite", { attempt });
      const key = `keyed-dependent-${attempt}`;
      const [row] = await enqueueMany(pool, [
        {
          queue: "debounce-keyed-dependent",
          type: "after",
          payload: {},
          prerequisiteTaskId: candidateId,
          idempotency: { key },
        },
      ]);
      if (row!.task_id < candidateId) {
        pair = { prerequisiteId: candidateId, dependentId: row!.task_id, key };
      }
    }
    expect(pair).toBeDefined();
    const { prerequisiteId } = pair!;
    const dependent = { taskId: pair!.dependentId, key: pair!.key };

    const holder = await pool.connect();
    const requester = await pool.connect();
    const requesterPid = await backendPid(requester);
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [
        prerequisiteId,
      ]);
      const pending = enqueueMany(requester, [
        debounceRequest("debounce-keyed-dependent", dependent.key, 1, {
          windowMs: 60_000,
          schedule: "reset",
        }),
        {
          queue: "debounce-keyed-dependent",
          type: "after",
          payload: { second: true },
          prerequisiteTaskId: prerequisiteId,
        },
      ]);
      pending.catch(() => undefined);
      await waitForLockWait(requesterPid);
      // The cancel resolves the dependents of the prerequisite, so it locks the keyed dependent.
      await holder.query("SELECT status FROM workhorse.cancel_v1($1::uuid)", [prerequisiteId]);
      await holder.query("COMMIT");

      const [keyed] = await pending;
      expect(keyed).toEqual({
        ordinal: 1,
        task_id: dependent.taskId,
        outcome: "non_replaceable",
        reason: "incompatible_key_mode",
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      requester.release();
    }
  });

  it("takes the batch timestamp after a wait for a purge that deletes the key", async () => {
    const key = { key: "purged-key", ttlMs: 1_000 };
    const [purged] = await enqueueMany(pool, [
      { queue: "batch-clock-purged", type: "keyed", payload: {}, idempotency: key },
    ]);
    const request = { queue: "batch-clock-new", type: "keyed", payload: {}, idempotency: key };

    const holder = await pool.connect();
    const requester = await pool.connect();
    const requesterPid = await backendPid(requester);
    try {
      // The purge deletes the key row and stays open longer than the key TTL.
      await holder.query("BEGIN");
      const deleted = await holder.query<{ deleted_count: number }>(
        "SELECT deleted_count FROM workhorse.purge_queue_v1('batch-clock-purged', 'operator', 'purge', 'purge-key-1')",
      );
      expect(deleted.rows).toEqual([{ deleted_count: 1 }]);
      const pending = enqueueMany(requester, [request]);
      pending.catch(() => undefined);
      await waitForLockWait(requesterPid);
      await sleep(1_500);
      await holder.query("COMMIT");

      const [accepted] = await pending;
      expect(accepted).toMatchObject({ outcome: "accepted" });
      expect(accepted!.task_id).not.toBe(purged!.task_id);
      // The key holds, because its TTL starts after the wait.
      await expect(enqueueMany(pool, [request])).resolves.toEqual([
        { ordinal: 1, task_id: accepted!.task_id, outcome: "replayed", reason: null },
      ]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      requester.release();
    }
  });

  it("takes the batch timestamp after the prerequisite lock wait", async () => {
    const prerequisiteId = await queue.enqueue("prerequisite", {});
    const claimed = await queue.claim("batch-clock-worker");
    expect(claimed?.id).toBe(prerequisiteId);
    await expect(queue.complete(claimed!, "batch-clock-worker", null)).resolves.toBe(true);
    const requests = ["first", "second"].map((key) => ({
      queue: "batch-clock",
      type: "after",
      payload: { key },
      prerequisiteTaskId: prerequisiteId,
      idempotency: { key: `batch-clock-${key}`, ttlMs: 1_000 },
    }));

    const holder = await pool.connect();
    const requester = await pool.connect();
    const requesterPid = await backendPid(requester);
    let lockReleasedAt: Date;
    try {
      // The prerequisite lock of the batch waits longer than the key TTL.
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM workhorse.task WHERE id = $1 FOR UPDATE", [prerequisiteId]);
      const pending = enqueueMany(requester, requests);
      pending.catch(() => undefined);
      await waitForLockWait(requesterPid);
      await sleep(1_500);
      const released = await holder.query<{ now: Date }>("SELECT clock_timestamp() AS now");
      lockReleasedAt = released.rows[0]!.now;
      await holder.query("COMMIT");

      const accepted = await pending;
      expect(accepted.map((row) => row.outcome)).toEqual(["accepted", "accepted"]);
      // The keys still hold, because their TTL starts after the lock wait.
      await expect(enqueueMany(pool, requests)).resolves.toEqual([
        { ordinal: 1, task_id: accepted[0]!.task_id, outcome: "replayed", reason: null },
        { ordinal: 2, task_id: accepted[1]!.task_id, outcome: "replayed", reason: null },
      ]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      requester.release();
    }

    const runtimes = await pool.query<{ ready_at: Date; run_at: Date }>(
      `SELECT runtime.ready_at, runtime.run_at FROM workhorse.task_runtime runtime
        WHERE runtime.queue_name = 'batch-clock' ORDER BY runtime.task_id`,
    );
    expect(runtimes.rows).toHaveLength(2);
    const [one, two] = runtimes.rows;
    expect(one!.ready_at.getTime()).toBeGreaterThanOrEqual(lockReleasedAt.getTime());
    expect(two!.ready_at.getTime()).toBe(one!.ready_at.getTime());
    expect(two!.run_at.getTime()).toBe(one!.run_at.getTime());
  });

  // SM-2004: a batch with a debounce member for task P and a plain member whose prerequisite D is a
  // dependent of P. D sorts before P. The batch locks the keyed task P before the blocked
  // prerequisite D, as the resolver of a terminal transition of P locks P before D.
  describe("a batch that names a dependent of its debounced task", () => {
    it("lets the batch wait for a cancel of the debounced task without a deadlock", async () => {
      const run = await runAgainstDebouncedTask("cancel");
      expect(run.operated).toEqual([{ status: "canceled" }]);
      expect(run.settled).toMatchObject(terminalBatchRows(run.pair));
      await expect(admin.getTask(run.pair.dependentId)).resolves.toMatchObject({
        state: "canceled",
      });
    });

    it("lets the batch wait for a purge of the debounced task without a deadlock", async () => {
      const run = await runAgainstDebouncedTask("purge");
      // Each pair attempt leaves its tasks in the queue, so the purge deletes all of them.
      expect(run.operated).toEqual([{ deleted_count: run.liveTasks }]);
      // The purge deleted D, so the plain member names a task that does not exist.
      expect(run.settled).toEqual({ ok: false, code: "P0001" });
    });

    it("lets the batch wait for a completion that rejects the dependent without a deadlock", async () => {
      const run = await runAgainstDebouncedTask("completion");
      expect(run.operated).toEqual([{ completed: true }]);
      expect(run.settled).toMatchObject(terminalBatchRows(run.pair));
      await expect(admin.getTask(run.pair.dependentId)).resolves.toMatchObject({
        state: "canceled",
      });
    });

    // Two batches, each with a debounce member and a plain member whose prerequisite is the keyed
    // task of the other batch. Neither task is blocked, so both batches lock them in identity
    // order, and both finish.
    it("lets two batches that name each other's debounced task finish", async () => {
      const window = { windowMs: 60_000, schedule: "reset" } as const;
      const roots = await enqueueMany(pool, [
        debounceRequest("dependent-batch-cross", "cross-p", 1, window),
        debounceRequest("dependent-batch-cross", "cross-q", 1, window),
      ]);
      const [p, q] = roots.map((row) => row.task_id);
      const holder = await openSession();
      const first = await openSession();
      const second = await openSession();
      try {
        await holder.client.query("BEGIN");
        await holder.client.query(
          "SELECT 1 FROM workhorse.task_runtime WHERE task_id = ANY($1::uuid[]) ORDER BY task_id FOR UPDATE",
          [[p, q]],
        );
        const firstBatch = settle(
          first.client.query(
            "SELECT outcome FROM workhorse.enqueue_many_v1($1::jsonb) ORDER BY ordinal",
            [
              JSON.stringify([
                debounceRequest("dependent-batch-cross", "cross-p", 2, window),
                {
                  queue: "dependent-batch-cross-p",
                  type: "after",
                  payload: {},
                  prerequisiteTaskId: q,
                },
              ]),
            ],
          ),
        );
        await waitForRowLock(first.pid);
        const secondBatch = settle(
          second.client.query(
            "SELECT outcome FROM workhorse.enqueue_many_v1($1::jsonb) ORDER BY ordinal",
            [
              JSON.stringify([
                debounceRequest("dependent-batch-cross", "cross-q", 2, window),
                {
                  queue: "dependent-batch-cross-q",
                  type: "after",
                  payload: {},
                  prerequisiteTaskId: p,
                },
              ]),
            ],
          ),
        );
        await waitForRowLock(second.pid);
        await holder.client.query("COMMIT");

        const expected = { ok: true, rows: [{ outcome: "replaced" }, { outcome: "accepted" }] };
        await expect(firstBatch).resolves.toEqual(expected);
        await expect(secondBatch).resolves.toEqual(expected);
      } finally {
        await closeSessions([holder, first, second]);
      }
    });

    // A known case that stays open (ADR 0124, case 1). A purge locks the rows of its queue in identity
    // order, and a resolver locks a prerequisite before its dependents. If D sorts before P in the
    // purged queue, no order of the batch agrees with both. The purge holds D and waits for a row X
    // between D and P. The batch locks P and waits for D, and the purge then waits for P.
    // PostgreSQL ends one transaction with 40P01. Before SM-2004 the batch locked D first and
    // waited for the purge, and the same batch deadlocked with a cancel of P instead.
    it("ends one transaction with a deadlock when a purge holds the dependent before the debounced task", async () => {
      const queueName = "dependent-batch-purge-order";
      const pair = await debouncedPair(queueName, { dependentBelow: "4", prerequisiteAbove: "b" });
      let betweenId: string | undefined;
      for (let attempt = 0; attempt < 128 && betweenId === undefined; attempt += 1) {
        const id = await queue.enqueue("between", { attempt }, { queue: queueName });
        if (id > pair.dependentId && id < pair.prerequisiteId) betweenId = id;
      }
      expect(betweenId).toBeDefined();
      const tasksBefore = await queueTasks(queueName);

      const holder = await openSession();
      const purger = await openSession();
      const requester = await openSession();
      try {
        await holder.client.query("BEGIN");
        await holder.client.query(
          "SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR KEY SHARE",
          [betweenId],
        );
        // The purge locks D and waits for X.
        const purge = settle(
          purger.client.query(
            "SELECT deleted_count FROM workhorse.purge_queue_v1($1, 'operator', 'purge', 'order-purge')",
            [queueName],
          ),
        );
        await waitForRowLock(purger.pid);
        // The batch locks P and waits for D.
        const pending = settle(
          requester.client.query(
            "SELECT ordinal, task_id, outcome FROM workhorse.enqueue_many_v1($1::jsonb) ORDER BY ordinal",
            [JSON.stringify(batchRequests(queueName, pair.key, pair.dependentId))],
          ),
        );
        await waitForRowLock(requester.pid);
        await holder.client.query("ROLLBACK");

        const results = [await purge, await pending];
        expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, code: "40P01" }]);
        // No task state is wrong. If the purge committed, it removed every task of the queue. If
        // it ended, every task stays, and the batch replaced the definition of P.
        const remaining = await queueTasks(queueName);
        const replaced = { id: pair.prerequisiteId, payload: { rev: 2 }, state: "scheduled" };
        expect(remaining).toEqual(
          results[0]!.ok
            ? []
            : tasksBefore.map((task) => (task.id === pair.prerequisiteId ? replaced : task)),
        );
      } finally {
        await closeSessions([holder, purger, requester]);
      }
    });
  });
});
