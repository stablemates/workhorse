import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { assertFixtureValue, type JsonValue } from "./verify-sql-protocol.js";

// The `optional` matcher accepts any value, and the object member that has it can be absent. The
// statsExport type-error exchange uses it for `data`, so that each host must answer the same
// error code while only the TypeScript host lists the validation issues.
const expected = {
  defined: false,
  code: "BAD_REQUEST",
  status: 400,
  message: { $type: "string" },
  data: { $type: "optional" },
} as const;

function check(actual: JsonValue): void {
  assertFixtureValue(expected as unknown as JsonValue, actual, "body", new Map());
}

describe("the optional matcher", () => {
  it("accepts the member with any value, and accepts it absent", () => {
    expect(() =>
      check({
        defined: false,
        code: "BAD_REQUEST",
        status: 400,
        message: "Input validation failed",
        data: { issues: [] },
      }),
    ).not.toThrow();
    expect(() =>
      check({
        defined: false,
        code: "BAD_REQUEST",
        status: 400,
        message: "$.windowDays: expected number",
      }),
    ).not.toThrow();
  });

  it("still checks every other member and refuses an extra member", () => {
    expect(() =>
      check({ defined: false, code: "INTERNAL_SERVER_ERROR", status: 400, message: "x" }),
    ).toThrow(/body.code/);
    expect(() =>
      check({ defined: false, code: "BAD_REQUEST", status: 400, message: "x", extra: 1 }),
    ).toThrow(/keys differ/);
    expect(() => check({ defined: false, code: "BAD_REQUEST", status: 400 })).toThrow(
      /keys differ/,
    );
  });

  it("is how the statsExport type-error exchange checks the error code", async () => {
    const fixtures = JSON.parse(
      await readFile(new URL("../dashboard/v1/conformance.json", import.meta.url), "utf8"),
    ) as {
      scenarios: { exchanges?: { id: string; expect: { status: number; body: unknown } }[] }[];
    };
    const exchange = fixtures.scenarios
      .flatMap((scenario) => scenario.exchanges ?? [])
      .find((entry) => entry.id === "stats-export-window-text")!;
    expect(exchange.expect).toEqual({ status: 400, body: { json: expected } });
  });
});
