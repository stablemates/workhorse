import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";
import { NameSizeLimitError } from "../src/errors.js";
import { Queue } from "../src/queue.js";
import { validateChildSetOptions } from "../src/queue/child-tasks.js";
import { createQueueModuleContext } from "../src/queue/module-context.js";
import { OperatorReadsModule } from "../src/queue/operator-reads.js";
import { MAX_QUEUE_NAME_BYTES, MAX_TASK_TYPE_BYTES } from "../src/types.js";
import type { Queryable } from "../src/types.js";
import { Worker } from "../src/worker.js";
import { unreservedQueue } from "../src/worker-internal.js";

// ADR 0133: a task type and a queue name have at most 256 UTF-8 bytes. PostgreSQL refuses a
// longer name, and each SDK refuses it first, with a typed error and before any statement. The
// three names below are the edge cases of protocol/v1/scenarios.json (name-byte-limits).

/** 256 bytes: 253 ASCII bytes and one three-byte character. */
const atTheLimit = `${"a".repeat(253)}€`;
/** 257 bytes in 255 characters, so a check that counts characters accepts it. */
const pastTheLimit = `${"a".repeat(254)}€`;

/** A database that records each statement and answers each one with no rows. */
function recordingDatabase() {
  const statements: string[] = [];
  const database: Queryable = {
    async query<R extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<R>> {
      statements.push(text);
      return { rows: [] as R[], rowCount: 0, command: "SELECT", oid: 0, fields: [] };
    },
  };
  return { database, statements };
}

function expectNameSizeLimit(action: () => unknown, kind: NameSizeLimitError["kind"]): void {
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(NameSizeLimitError);
  expect(thrown).toMatchObject({ kind, actualBytes: 257, maxBytes: 256 });
  expect((thrown as Error).message).toBe(
    `${kind} must contain at most 256 UTF-8 bytes, but it contains 257`,
  );
}

async function expectNameSizeLimitAsync(
  action: () => Promise<unknown>,
  kind: NameSizeLimitError["kind"],
): Promise<void> {
  const error = await action().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(NameSizeLimitError);
  expect(error).toMatchObject({ kind, actualBytes: 257, maxBytes: 256 });
}

describe("name size limits (ADR 0133)", () => {
  it("generates a separate ID for each worker and checks its display name", () => {
    const queue = unreservedQueue(new Queue(recordingDatabase().database, "mail"));
    const make = (workerName: string | null) => new Worker(queue, { workerName });
    const worker = make(atTheLimit);
    expect(worker.id).toMatch(
      /^[A-Za-z0-9_.-]+-\d+-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    );
    expect(worker.id.length).toBeLessThanOrEqual(200);
    expect(worker.id).not.toBe(make(atTheLimit).id);
    expect(() => make(null)).not.toThrow();
    for (const name of ["", "\0", "\ud800", `${pastTheLimit}\0`]) {
      expect(() => make(name)).toThrow(TypeError);
    }
    expectNameSizeLimit(() => make(pastTheLimit), "worker name");
    const legacy = { workerId: null, workerName: "mail" };
    expect(() => new Worker(queue, legacy)).toThrow(
      "The SDK generates the worker ID. Remove workerId. Use workerName for a display label.",
    );
  });

  it("translates only a redrive refusal with a source UUID and a byte count above the limit", async () => {
    const source = "5cb86344-f58f-4f83-9b20-257000000001";
    const request = { requestedBy: "operator", reason: "repair", requestId: "request" };
    const failure = Object.assign(new Error("refused"), { code: "P0001", detail: "" });
    const database = {
      async query(): Promise<never> {
        throw failure;
      },
    };
    const reads = new OperatorReadsModule(createQueueModuleContext(database, "default", {}));
    for (const detail of [
      "",
      { actualBytes: 257 },
      { redriveSourceTaskId: "not an ID", actualBytes: 257 },
      { redriveSourceTaskId: source, actualBytes: 256 },
    ]) {
      failure.detail = JSON.stringify(detail);
      await expect(reads.redrive(source, request)).rejects.toBe(failure);
    }
    failure.detail = JSON.stringify({ redriveSourceTaskId: source, actualBytes: 257 });
    await expect(reads.redriveMany({}, request, { dryRun: true })).rejects.toMatchObject({
      name: "NameSizeLimitError",
      sourceTaskId: source,
      kind: "task type",
      actualBytes: 257,
      maxBytes: 256,
    });
  });

  it("measures the limit in UTF-8 bytes", () => {
    expect(MAX_TASK_TYPE_BYTES).toBe(256);
    expect(MAX_QUEUE_NAME_BYTES).toBe(256);
    expect(Buffer.byteLength(atTheLimit)).toBe(256);
    expect(Buffer.byteLength(pastTheLimit)).toBe(257);
    expect([...pastTheLimit]).toHaveLength(255);
  });

  it("refuses a task type of 257 bytes on enqueue before any statement", async () => {
    const fake = recordingDatabase();
    const queue = new Queue(fake.database, "mail");

    await expectNameSizeLimitAsync(() => queue.enqueue(pastTheLimit, {}), "task type");
    await expectNameSizeLimitAsync(
      () =>
        queue.enqueueMany([
          { type: "ok", payload: {} },
          { type: pastTheLimit, payload: {} },
        ]),
      "task type",
    );
    expect(fake.statements).toEqual([]);
  });

  it("sends a task type of exactly 256 bytes to PostgreSQL", async () => {
    const fake = recordingDatabase();
    const queue = new Queue(fake.database, "mail");

    // The fake answers no rows, so the call fails later. It must not fail on the name.
    const error = await queue.enqueue(atTheLimit, {}).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).not.toBeInstanceOf(NameSizeLimitError);
    expect(fake.statements.length).toBeGreaterThan(0);
  });

  it("refuses a queue name of 257 bytes on enqueue before any statement", async () => {
    const fake = recordingDatabase();
    const queue = new Queue(fake.database, "mail");

    await expectNameSizeLimitAsync(
      () => queue.enqueue("mail.send", {}, { queue: pastTheLimit }),
      "queue name",
    );
    expect(fake.statements).toEqual([]);
  });

  it("refuses a task type of 257 bytes in a task group callback and member", async () => {
    const fake = recordingDatabase();
    const queue = new Queue(fake.database, "mail");

    await expectNameSizeLimitAsync(
      () => queue.createTaskGroup({ onFinish: { type: pastTheLimit, payload: {} } }),
      "task type",
    );
    await expectNameSizeLimitAsync(
      () =>
        queue.addToTaskGroup("00000000-0000-4000-8000-000000000001", [
          { type: pastTheLimit, payload: {} },
        ]),
      "task type",
    );
    expect(fake.statements).toEqual([]);
  });

  it("refuses a schedule task type or queue name of 257 bytes before any statement", async () => {
    const fake = recordingDatabase();
    const queue = new Queue(fake.database, "mail");
    const schedule = { name: "nightly", schedule: "0 0 * * *" };

    await expectNameSizeLimitAsync(
      () =>
        queue.syncSchedules("app", [{ ...schedule, task: { type: pastTheLimit, payload: null } }]),
      "task type",
    );
    await expectNameSizeLimitAsync(
      () =>
        queue.syncSchedules("app", [
          { ...schedule, task: { type: "ok", payload: null, queue: pastTheLimit } },
        ]),
      "queue name",
    );
    expect(fake.statements).toEqual([]);
  });

  it("refuses a contract task type or a default queue name of 257 bytes", () => {
    const fake = recordingDatabase();

    expectNameSizeLimit(
      () =>
        new Queue(fake.database, "mail", {
          contracts: { [pastTheLimit]: { currentVersion: "v1", versions: { v1: {} } } },
        }),
      "task type",
    );
    expectNameSizeLimit(() => new Queue(fake.database, pastTheLimit), "queue name");
    expect(() => new Queue(fake.database, atTheLimit)).not.toThrow();
    expect(fake.statements).toEqual([]);
  });

  it("refuses a worker with a secondary queue name of 257 bytes before it starts", () => {
    const fake = recordingDatabase();
    const queue = unreservedQueue(new Queue(fake.database, "mail"));

    expectNameSizeLimit(
      () => new Worker(queue, { workerName: "names", queues: ["mail", pastTheLimit] }),
      "queue name",
    );
    expect(
      () => new Worker(queue, { workerName: "names", queues: ["mail", atTheLimit] }),
    ).not.toThrow();
    expect(fake.statements).toEqual([]);
  });

  it("refuses a registration queue name of 257 bytes before the compatibility check", async () => {
    const fake = recordingDatabase();
    const queue = new Queue(fake.database, "mail");
    const registration = { workerId: "names", instanceId: "i", hostname: "h", pid: 1 };

    await expectNameSizeLimitAsync(
      () =>
        queue.registerWorker({
          ...registration,
          queues: ["mail", pastTheLimit],
          concurrency: 1,
          activeSlots: 0,
          draining: false,
        }),
      "queue name",
    );
    expect(fake.statements).toEqual([]);
  });

  it("checks the contract map again when it changed after the queue was created", async () => {
    const fake = recordingDatabase();
    const contracts: Record<string, { currentVersion: string; versions: { v1: object } }> = {};
    const queue = new Queue(fake.database, "mail", { contracts });
    contracts[pastTheLimit] = { currentVersion: "v1", versions: { v1: {} } };

    await expectNameSizeLimitAsync(() => queue.syncContracts(), "task type");
    expect(fake.statements).toEqual([]);
  });

  it("leaves the task type of a child to PostgreSQL, so a replay can return a stored child", () => {
    // A parent that an earlier release started can have a stored child with a longer type. The
    // replay sends the same request, and PostgreSQL returns that child.
    expect(() =>
      validateChildSetOptions([{ name: "c", type: pastTheLimit, payload: {} }]),
    ).not.toThrow();
    expectNameSizeLimit(
      () =>
        validateChildSetOptions([
          { name: "c", type: "ok", payload: {}, options: { queue: pastTheLimit } },
        ]),
      "queue name",
    );
  });
});
