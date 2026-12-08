import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkCursorTime,
  parseCursor,
  parseDateRange,
  readDeliveryPayload,
} from "../src/cli/admin-input.js";
import { CliUsageError } from "../src/cli/arguments.js";
import { markConnectionOpenFailure } from "../src/connection-open-failure.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";

describe("admin continuation input", () => {
  it("preserves microsecond timestamps exactly", () => {
    const cursor = {
      finishedAt: "2026-09-07 12:00:00.123456+00",
      taskId: "0190d5c6-8d3e-7c3a-9f6b-2c4d5e6f7a8b",
    };
    expect(parseCursor(JSON.stringify(cursor), ["finishedAt", "taskId"])).toEqual(cursor);
  });

  // PostgreSQL prints a time in the form of the DateStyle of the session. The CLI does not check
  // the form, and it gives a fixed sentence if the cast of the query fails.
  it.each([
    "2026-09-07T12:00:00.123456Z",
    "2026-09-07 12:00:00+05:30",
    "2026-09-07 12:00:00.1-08",
    "0044-03-15 12:00:00+00:01:15 BC",
    "07/09/2026 12:00:00.123456 UTC",
    "07.09.2026 12:00:00.123456 UTC",
    "Mon Sep 07 12:00:00.123456 2026 UTC",
  ])("accepts the timestamp %s that PostgreSQL prints", (finishedAt) => {
    const cursor = { finishedAt, taskId: "0190D5C6-8D3E-7C3A-9F6B-2C4D5E6F7A8B" };
    expect(parseCursor(JSON.stringify(cursor), ["finishedAt", "taskId"])).toEqual(cursor);
  });

  // PostgreSQL casts the task id to uuid, and its cast error quotes the value.
  it.each([
    { finishedAt: "2026-09-07 12:00:00+00", taskId: "task" },
    { finishedAt: "2026-09-07 12:00:00+00", taskId: "postgres://u:pw@h/db" },
  ])("refuses the cursor %j before the query", (cursor) => {
    expect(() => parseCursor(JSON.stringify(cursor), ["finishedAt", "taskId"])).toThrow(
      '--cursor must be the "nextCursor" object that an earlier page printed',
    );
  });

  it.each([
    "null",
    "[]",
    "false",
    "{",
    '{"taskId":"task"}',
    '{"finishedAt":"time","taskId":"task","extra":"value"}',
    '{"finishedAt":"time","taskId":12}',
  ])("rejects malformed cursor %s", (value) => {
    expect(() => parseCursor(value, ["finishedAt", "taskId"])).toThrow("--cursor must be a JSON");
  });

  it("normalizes timezone offsets in date filters", () => {
    const [after, before] = parseDateRange(
      "2026-09-07T12:00:00-04:00",
      "2026-09-07T17:00:00Z",
      "created",
    );
    expect(after?.toISOString()).toBe("2026-09-07T16:00:00.000Z");
    expect(before?.toISOString()).toBe("2026-09-07T17:00:00.000Z");
  });
});

/** A database whose query gives `failure`, and that records each query it gets. */
function database(failure?: unknown) {
  const queries: [string, unknown[]][] = [];
  return {
    queries,
    query: (text: string, values: unknown[]) => {
      queries.push([text, values]);
      return failure === undefined ? Promise.resolve({ rows: [] }) : Promise.reject(failure);
    },
  };
}

describe("a cursor that PostgreSQL cannot cast", () => {
  const marker = "postgres://u:PW-MARKER-5122@marker-host/x";
  const castError = (code: string) =>
    Object.assign(
      new Error(`invalid input syntax for type timestamp with time zone: "${marker}"`),
      {
        code,
      },
    );

  it("casts the time to timestamptz in a separate query", async () => {
    const check = database();
    await checkCursorTime(check, "--cursor", "07/12/2026 20:23:51.123456 UTC");
    expect(SQL_STATEMENTS["cast_cursor_time"]).toBe("SELECT $1::timestamptz AS time");
    expect(check.queries).toEqual([
      [SQL_STATEMENTS["cast_cursor_time"], ["07/12/2026 20:23:51.123456 UTC"]],
    ]);
  });

  it("sends no query when the operator gave no cursor", async () => {
    const check = database(castError("22007"));
    await checkCursorTime(check, "--cursor", undefined);
    expect(check.queries).toEqual([]);
  });

  it.each(["22007", "22008", "22P02"])(
    "gives the fixed sentence for SQLSTATE %s and not the server text",
    async (code) => {
      const failure = await checkCursorTime(
        database(castError(code)),
        "--human-cursor",
        marker,
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CliUsageError);
      expect((failure as Error).message).toBe(
        '--human-cursor must be the "nextCursor" object that an earlier page printed',
      );
      expect((failure as Error).cause).toBeUndefined();
      expect(String((failure as Error).stack)).not.toContain(marker);
    },
  );

  it("gives back an error that is not class 22", async () => {
    const other = Object.assign(new Error("boom"), { code: "XX000" });
    await expect(checkCursorTime(database(other), "--cursor", "2026")).rejects.toBe(other);
  });

  // A server can refuse the connection with a class 22 SQLSTATE, for example for a DateStyle in
  // the URL that it does not know. That error does not come from the cursor.
  it("gives back a class 22 error of the connection attempt", async () => {
    const refusal = markConnectionOpenFailure(castError("22023"));
    await expect(checkCursorTime(database(refusal), "--cursor", "2026")).rejects.toBe(refusal);
  });
});

describe("external-wait payload input", () => {
  it.each(["null", "false", "0", '""', "[]", '{"approved":true}'])(
    "accepts JSON value %s without treating it as missing",
    async (value) => {
      expect(await readDeliveryPayload(value, undefined)).toEqual(JSON.parse(value));
    },
  );

  it("reads JSON from a file and reports errors without disclosing its content", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "workhorse-delivery-"));
    const file = path.join(root, "decision.json");
    try {
      await writeFile(file, '{"approved":true}');
      expect(await readDeliveryPayload(undefined, file)).toEqual({ approved: true });
      await writeFile(file, "invalid private value");
      await expect(readDeliveryPayload(undefined, file)).rejects.toThrow(
        "Delivery payload must be valid JSON",
      );
      await expect(readDeliveryPayload(undefined, path.join(root, "missing"))).rejects.toThrow(
        "Could not read --payload-file",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects numeric overflow instead of delivering a silently substituted null", async () => {
    await expect(readDeliveryPayload('{"amount":1e400}', undefined)).rejects.toThrow(
      "Delivery payload must be valid JSON",
    );
  });

  it("requires exactly one payload source", async () => {
    await expect(readDeliveryPayload(undefined, undefined)).rejects.toThrow("exactly one");
    await expect(readDeliveryPayload("null", "file.json")).rejects.toThrow("exactly one");
  });
});
