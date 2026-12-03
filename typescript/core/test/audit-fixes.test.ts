import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { QueryResult, QueryResultRow } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkhorseAdapter } from "../src/adapter.js";
import { checkpointInputFingerprint } from "../src/checkpoint-fingerprint.js";
import { runAdminCommand } from "../src/cli/admin.js";
import { CliUsageError } from "../src/cli/arguments.js";
import { compileContractSchema, parseStoredContractSchema } from "../src/contract-schema.js";
import { safeErrorType, safeException } from "../src/errors.js";
import { createHandlerContext } from "../src/handler-context.js";
import { replayHandler } from "../src/handler-replay.js";
import { assertLocalResetHost, resolveEffectiveDatabaseHost } from "../src/local-database.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import { PROTOCOL_VERSION, WORKHORSE_SCHEMA_VERSION } from "../src/schema.js";
import {
  registerTelemetryProvider,
  withSpan,
  type WorkhorseTelemetryProvider,
  type WorkhorseTelemetrySpan,
} from "../src/telemetry.js";
import type { ClaimedTask, Json, Queryable } from "../src/types.js";
import { Worker, type WorkerQueueApi } from "../src/worker.js";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/cli/workhorse.ts", import.meta.url));

function makeClaimedTask(overrides: Partial<ClaimedTask> = {}): ClaimedTask {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    queue: "default",
    type: "demo",
    priority: 0,
    payload: {},
    contractVersion: null,
    resultMaxBytes: 1_048_576,
    redactErrorDetails: false,
    traceContext: null,
    attempt: 1,
    maxAttempts: 3,
    retryPolicy: null,
    deadlineAt: null,
    executionTimeoutMs: null,
    attemptTimeoutAt: null,
    fenceToken: 1n,
    leaseExpiresAt: new Date(Date.now() + 30_000),
    ...overrides,
  };
}

describe("audit regression fixes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("worker authoritative succeeded outcome (item 2)", () => {
    it("records succeeded when PostgreSQL accepts completion after a local lease_expired race", async () => {
      const outcomes: string[] = [];
      const durationOutcomes: unknown[] = [];
      const spanAttributes: Record<string, unknown>[] = [];
      const provider: WorkhorseTelemetryProvider = {
        emitLog() {},
        createCounter: () => ({
          add(_value, attributes) {
            if (attributes && typeof attributes["workhorse.handler.outcome"] === "string") {
              outcomes.push(attributes["workhorse.handler.outcome"]);
            }
          },
        }),
        createHistogram: (name) => ({
          record(_value, attributes) {
            if (name === "workhorse.handler.duration") {
              durationOutcomes.push(attributes?.["workhorse.handler.outcome"]);
            }
          },
        }),
        createGauge: () => ({ record() {} }),
        registerObservations: () => () => {},
        activeContext: () => undefined,
        injectTraceContext: () => null,
        extractTraceContext: () => undefined,
        withSpan: async (_name, _attributes, operation) => {
          const attrs: Record<string, unknown> = {};
          spanAttributes.push(attrs);
          const span: WorkhorseTelemetrySpan = {
            setAttribute(key, value) {
              attrs[key] = value;
              return this;
            },
            setAttributes(values) {
              Object.assign(attrs, values);
              return this;
            },
            setStatus() {
              return this;
            },
            recordException() {},
          };
          return operation(span);
        },
      };
      const unregister = registerTelemetryProvider(provider);
      try {
        const queue = {
          defaultQueue: "default",
          claim: async () => makeClaimedTask({ leaseExpiresAt: new Date(Date.now() + 40) }),
          complete: async () => {
            // Wait past leaseExpiresAt so the local lease watchdog submits "lease_expired"
            // before PostgreSQL returns accepted === true.
            await sleep(100);
            return true;
          },
          heartbeatStatus: async () => "stale",
          tick: async () => [],
          runMaintenance: async () => [],
        } as unknown as WorkerQueueApi;

        const worker = new Worker(queue, {
          queues: ["default"],
          registryIntervalMs: 0,
          leaseMs: 100,
          heartbeatMs: 50,
        }).handle("demo", async () => ({ ok: true }));

        await expect(worker.runOnce()).resolves.toBe(true);

        expect(outcomes).toContain("succeeded");
        expect(durationOutcomes).toEqual(["succeeded"]);
        expect(
          spanAttributes.some((attrs) => attrs["workhorse.handler.outcome"] === "succeeded"),
        ).toBe(true);
      } finally {
        unregister();
      }
    });
  });

  describe("reset-db effective host guard (item 3)", () => {
    it("prefers ?host= over URL.hostname and refuses remote targets", () => {
      expect(
        resolveEffectiveDatabaseHost(
          "postgres://workhorse:workhorse@localhost:5432/workhorse_test?host=db.example.com",
        ),
      ).toBe("db.example.com");
      expect(() =>
        assertLocalResetHost(
          "postgres://workhorse:workhorse@localhost:5432/workhorse_test?host=db.example.com",
          {},
        ),
      ).toThrow(/Refusing to reset a remote database/);
      expect(
        assertLocalResetHost(
          "postgres://workhorse:workhorse@localhost:5432/workhorse_test?host=db.example.com",
          { WORKHORSE_ALLOW_REMOTE_RESET: "1" },
        ),
      ).toBe("db.example.com");
    });

    it("accepts IPv6 loopback with brackets and rejects multi-host lists", () => {
      expect(
        assertLocalResetHost("postgres://workhorse:workhorse@[::1]:5432/workhorse_test", {}),
      ).toBe("::1");
      expect(
        assertLocalResetHost(
          "postgres://workhorse:workhorse@localhost:5432/workhorse_test?host=[::1]",
          {},
        ),
      ).toBe("::1");
      expect(() =>
        assertLocalResetHost(
          "postgres://workhorse:workhorse@localhost:5432/workhorse_test?host=localhost,db.example.com",
          {},
        ),
      ).toThrow(/multi-host/);
      expect(() =>
        assertLocalResetHost(
          "postgres://workhorse:workhorse@localhost:5432/workhorse_test?host=localhost&host=db.example.com",
          {},
        ),
      ).toThrow(/multi-host/);
    });

    it("falls back to PGHOST then localhost when URL hostname is empty", () => {
      expect(
        resolveEffectiveDatabaseHost("postgres:///workhorse_test", { PGHOST: "remote.internal" }),
      ).toBe("remote.internal");
      expect(resolveEffectiveDatabaseHost("postgres:///workhorse_test", {})).toBe("localhost");
    });
  });

  describe("CLI credential redaction and --port bounds (items 5 & 10)", () => {
    it("does not echo raw --workspace entries containing credentials to stderr", () => {
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          cliPath,
          "dashboard",
          "--workspace",
          "postgres://admin:supersecretpw@localhost:5432/workhorse_dev_primary",
        ],
        { cwd: repositoryRoot, encoding: "utf8" },
      );
      expect(result.status).toBe(64);
      expect(result.stderr).toContain("--workspace requires <name>=<database-url>");
      expect(result.stderr).not.toContain("supersecretpw");
    });

    it("rejects --port above 65535", () => {
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          cliPath,
          "dashboard",
          "--database-url",
          "postgres://workhorse:workhorse@localhost:5432/workhorse_dev_primary",
          "--port",
          "65536",
        ],
        { cwd: repositoryRoot, encoding: "utf8" },
      );
      expect(result.status).toBe(64);
      expect(result.stderr).toContain("--port must be an integer from 1 through 65535");
    });
  });

  describe("handler context cache recovery, toJSON payloads, and canonical waitForHuman (items 7 & 8)", () => {
    it("clears memoized promise caches on rejection so subsequent calls retry", async () => {
      let checkpointsCalls = 0;
      let waitsCalls = 0;
      let progressCalls = 0;
      let groupCalls = 0;
      const queue = {
        listCheckpoints: async () => {
          checkpointsCalls += 1;
          if (checkpointsCalls === 1) throw new Error("transient checkpoints failure");
          return [{ name: "step-1", value: 42, inputFingerprint: null, createdAt: new Date() }];
        },
        listWaits: async () => {
          waitsCalls += 1;
          if (waitsCalls === 1) throw new Error("transient waits failure");
          return [];
        },
        getProgress: async () => {
          progressCalls += 1;
          if (progressCalls === 1) throw new Error("transient progress failure");
          return { value: { pct: 50 }, updatedAt: new Date() };
        },
        findTaskGroup: async () => {
          groupCalls += 1;
          if (groupCalls === 1) throw new Error("transient group failure");
          return null;
        },
      } as unknown as WorkerQueueApi;
      const attempt = {
        signal: new AbortController().signal,
        requireLease() {},
        suspend() {
          throw new Error("suspended");
        },
      };
      const context = createHandlerContext(
        queue,
        "worker-1",
        makeClaimedTask(),
        attempt as unknown as Parameters<typeof createHandlerContext>[3],
      );

      await expect(context.getCheckpoint("step-1")).rejects.toThrow(
        "transient checkpoints failure",
      );
      await expect(context.getCheckpoint("step-1")).resolves.toMatchObject({ value: 42 });

      await expect(context.getWait("w")).rejects.toThrow("transient waits failure");
      await expect(context.getWait("w")).resolves.toBeNull();

      await expect(context.getProgress()).rejects.toThrow("transient progress failure");
      await expect(context.getProgress()).resolves.toMatchObject({ value: { pct: 50 } });

      await expect(context.taskGroup.get()).rejects.toThrow("transient group failure");
      await expect(context.taskGroup.get()).resolves.toBeNull();
    });

    it("supports toJSON payloads in runChild/runChildren and canonical waitForHuman comparison", async () => {
      let humanWaitCalls = 0;
      const queue = {
        createChild: async () => ({
          status: "completed" as const,
          child: { status: "succeeded" as const, result: "child-ok" },
        }),
        createChildren: async () => ({
          status: "completed" as const,
          results: { a: { status: "succeeded", result: 1 } },
        }),
        waitForHuman: async () => {
          humanWaitCalls += 1;
          await sleep(10);
          return { status: "completed" as const, payload: { approved: true } };
        },
      } as unknown as WorkerQueueApi;
      const attempt = {
        signal: new AbortController().signal,
        requireLease() {},
        suspend() {
          throw new Error("suspended");
        },
      };
      const context = createHandlerContext(
        queue,
        "worker-1",
        makeClaimedTask(),
        attempt as unknown as Parameters<typeof createHandlerContext>[3],
      );

      const toJsonPayload = { toJSON: () => ({ id: 7 }) } as unknown as Json;
      await expect(context.runChild("c1", "child-type", toJsonPayload)).resolves.toBe("child-ok");
      await expect(
        context.runChildren([{ name: "a", type: "child-type", payload: toJsonPayload }]),
      ).resolves.toEqual({ a: { status: "succeeded", result: 1 } });

      const [first, second] = await Promise.all([
        context.waitForHuman("approval", { a: 1, b: 2 }),
        context.waitForHuman("approval", { b: 2, a: 1 }),
      ]);
      expect(first).toEqual({ approved: true });
      expect(second).toEqual({ approved: true });
      expect(humanWaitCalls).toBe(1);

      // Distinct exact JSON.rawJSON numbers that round to the same IEEE-754 double must conflict.
      const rawJson = Reflect.get(JSON, "rawJSON") as (text: string) => unknown;
      const firstRaw = context.waitForHuman("raw-approval", {
        id: rawJson("9007199254740992") as Json,
      });
      await expect(
        context.waitForHuman("raw-approval", { id: rawJson("9007199254740993") as Json }),
      ).rejects.toThrow(/already in flight with different context/);
      await firstRaw;
    });

    it("supports toJSON payloads and key-order-insensitive waitForHuman in replayHandler", async () => {
      const toJsonPayload = { toJSON: () => ({ id: 7 }) } as unknown as Json;
      const report = await replayHandler(
        async (_payload, ctx) => {
          const [h1, h2] = await Promise.all([
            ctx.waitForHuman("review", { a: 1, b: 2 }),
            ctx.waitForHuman("review", { b: 2, a: 1 }),
          ]);
          const child = await ctx.runChild("c1", "child-type", toJsonPayload);
          return { h1, h2, child };
        },
        {},
        {
          humanWaits: { review: { context: { b: 2, a: 1 }, result: "ok" } },
          children: {
            c1: {
              type: "child-type",
              payload: { id: 7 },
              outcome: { status: "succeeded", result: 99 },
            },
          },
        },
      );
      expect(report.outcome).toEqual({
        status: "completed",
        result: { h1: "ok", h2: "ok", child: 99 },
      });
    });
  });

  describe("checkpointInputFingerprint rawJSON and boxed Number (item 9)", () => {
    it("rejects non-finite and unsafe-integer JSON.rawJSON tokens and unboxes Number objects", () => {
      const rawJson = Reflect.get(JSON, "rawJSON") as (text: string) => unknown;
      expect(typeof rawJson).toBe("function");
      expect(() => checkpointInputFingerprint(rawJson("1e309") as Json)).toThrow(/finite numbers/);
      expect(() => checkpointInputFingerprint(rawJson("9007199254740993") as Json)).toThrow(
        /2\^53 - 1/,
      );
      // eslint-disable-next-line no-new-wrappers
      expect(checkpointInputFingerprint(new Number(42) as unknown as Json)).toBe(
        createHash("sha256").update("42", "utf8").digest("hex"),
      );
    });
  });

  describe("safe error helpers against hostile values (item 11)", () => {
    it("never throws on revoked proxies, null-prototype objects, or throwing getters", async () => {
      const revoked = Proxy.revocable({}, {});
      revoked.revoke();
      const nullProto = Object.create(null) as unknown;
      const throwingToString = {
        toString() {
          throw new Error("toString failed");
        },
      };
      const throwingNameError = new Error("boom");
      Object.defineProperty(throwingNameError, "name", {
        get() {
          throw new Error("name getter failed");
        },
      });

      expect(typeof safeException(revoked.proxy)).toBe("string");
      expect(typeof safeException(nullProto)).toBe("string");
      expect(typeof safeException(throwingToString)).toBe("string");
      expect(safeException(throwingNameError)).toBe(throwingNameError);

      expect(safeErrorType(revoked.proxy)).toBe("object");
      expect(safeErrorType(nullProto)).toBe("object");
      expect(safeErrorType(throwingNameError)).toBe("Error");

      const recorded: unknown[] = [];
      const unregister = registerTelemetryProvider({
        emitLog() {},
        createCounter: () => ({ add() {} }),
        createHistogram: () => ({ record() {} }),
        createGauge: () => ({ record() {} }),
        registerObservations: () => () => {},
        activeContext: () => undefined,
        injectTraceContext: () => null,
        extractTraceContext: () => undefined,
        withSpan: async (_name, _attrs, op) =>
          op({
            setAttribute() {
              return this;
            },
            setAttributes() {
              return this;
            },
            setStatus() {
              return this;
            },
            recordException(err) {
              recorded.push(err);
            },
          }),
      });
      try {
        await expect(
          withSpan("test", {}, async () => {
            throw revoked.proxy;
          }),
        ).rejects.toBe(revoked.proxy);
        await expect(
          withSpan("test", {}, async () => {
            throw nullProto;
          }),
        ).rejects.toBe(nullProto);
        expect(recorded).toHaveLength(2);
      } finally {
        unregister();
      }
    });
  });

  describe("adapter adminForTransaction, admin CLI flags, and contract decimals (item 12)", () => {
    it("shares the parent Admin schema compatibility check across adminForTransaction", async () => {
      let compatibilityQueries = 0;
      const compatibilitySql = SQL_STATEMENTS["compatibility_state"];
      const makeQueryable = (): Queryable => ({
        query: async <R extends QueryResultRow = QueryResultRow>(
          text: string,
        ): Promise<QueryResult<R>> => {
          if (text === compatibilitySql) {
            compatibilityQueries += 1;
            return {
              rows: [
                { kind: "schema", version: WORKHORSE_SCHEMA_VERSION },
                { kind: "protocol", version: PROTOCOL_VERSION },
              ] as unknown as R[],
              rowCount: 2,
              command: "SELECT",
              oid: 0,
              fields: [],
            };
          }
          return { rows: [] as R[], rowCount: 0, command: "SELECT", oid: 0, fields: [] };
        },
      });
      const adapter = createWorkhorseAdapter({
        database: makeQueryable(),
        adaptTransaction: (tx: Queryable) => tx,
      });

      await adapter.admin.getTask("00000000-0000-0000-0000-000000000001");
      expect(compatibilityQueries).toBe(1);

      const txAdmin = adapter.adminForTransaction(makeQueryable());
      await txAdmin.getTask("00000000-0000-0000-0000-000000000002");
      expect(compatibilityQueries).toBe(1);
    });

    it("rejects mutation-only flags on read commands and whitespace-only --reason on mutations", async () => {
      const io = { out() {}, error() {}, confirm: async () => "yes" };
      await expect(runAdminCommand(["tasks", "--env", "workhorse_test"], io)).rejects.toThrow(
        CliUsageError,
      );
      await expect(runAdminCommand(["tasks", "--yes"], io)).rejects.toThrow(CliUsageError);
      await expect(runAdminCommand(["tasks", "--actor", "alice"], io)).rejects.toThrow(
        CliUsageError,
      );
      await expect(runAdminCommand(["tasks", "--reason", "why"], io)).rejects.toThrow(
        CliUsageError,
      );
      await expect(runAdminCommand(["tasks", "--request-id", "req-1"], io)).rejects.toThrow(
        CliUsageError,
      );
      await expect(
        runAdminCommand(["cancel", "task-1", "--request-id", "req-1"], io),
      ).rejects.toThrow(CliUsageError);
      await expect(
        runAdminCommand(["signal", "task-1", "--reason", "not-supported"], io),
      ).rejects.toThrow(CliUsageError);
      await expect(
        runAdminCommand(
          [
            "pause",
            "default",
            "--reason",
            "   ",
            "--database-url",
            "postgres://localhost/workhorse_test",
          ],
          io,
        ),
      ).rejects.toThrow(/requires --reason/);
    });

    it("short-circuits extreme decimal exponents in contract-schema without BigInt blowup", () => {
      const largeMax = compileContractSchema(
        parseStoredContractSchema('{"type":"number","maximum":1e10000000}'),
      );
      expect(largeMax(42)).toBe(true);
      expect(largeMax(-42)).toBe(true);

      const tinyMultiple = compileContractSchema(
        parseStoredContractSchema('{"type":"number","multipleOf":1e-10000000}'),
      );
      expect(tinyMultiple(1)).toBe(true);
      expect(tinyMultiple(0)).toBe(true);

      const hugeMultiple = compileContractSchema(
        parseStoredContractSchema('{"type":"number","multipleOf":1e10000000}'),
      );
      expect(hugeMultiple(1)).toBe(false);
      expect(hugeMultiple(0)).toBe(true);
    });
  });
});
