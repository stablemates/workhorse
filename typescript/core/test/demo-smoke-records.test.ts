import { describe, expect, it } from "vitest";
import { collectDemoOutput } from "./demo-smoke-records.js";

/** A worker record of the SDK standard output writer with the keys of ADR 0131, section 4.1. */
function record(service: string, body = "Worker started"): string {
  return JSON.stringify({
    timestamp: "2026-12-11T10:00:00.000Z",
    observedTimestamp: "2026-12-11T10:00:00.000Z",
    severityText: "INFO",
    severityNumber: 9,
    eventName: "workhorse.worker.started",
    body,
    attributes: {},
    resource: { "service.name": service, "telemetry.sdk.language": "go" },
    scope: { name: "workhorse" },
  });
}

describe("collectDemoOutput", () => {
  // `scripts/dev.ts` writes a worker record without the short name of its process (ADR 0131).
  it("finds a worker record without a name in front from its service name", () => {
    const output = collectDemoOutput();
    output.stdout(Buffer.from("> workhorse@1.3.0 demo\n"));
    output.stdout(Buffer.from(`${record("workhorse-demo-worker-go")}\n`));
    output.stdout(Buffer.from("python | Worker started\n"));
    output.stdout(Buffer.from(`${record("workhorse-demo-worker-dotnet")}\n`));
    expect(output.workersWithRecords()).toEqual(new Set(["go", "dotnet"]));
  });

  it("finds a record with ' | ' in its text", () => {
    const output = collectDemoOutput();
    output.stdout(Buffer.from(`${record("workhorse-demo-worker-jvm", "a | b")}\n`));
    expect(output.workersWithRecords()).toEqual(new Set(["jvm"]));
  });

  // `scripts/dev.ts` writes the standard error of a process to its own standard error, so the two
  // streams of the demo arrive as separate chunks in any order.
  it("keeps a record when a chunk of standard error comes between two of its chunks", () => {
    const output = collectDemoOutput();
    const line = Buffer.from(`${record("workhorse-demo-worker-python")}\n`);
    output.stdout(line.subarray(0, 40));
    output.stderr(Buffer.from("server | Listening\n"));
    output.stdout(line.subarray(40));
    expect(output.workersWithRecords()).toEqual(new Set(["python"]));
    expect(output.text).toContain("server | Listening\n");
  });

  it("does not count a record on standard error", () => {
    const output = collectDemoOutput();
    output.stderr(Buffer.from(`${record("workhorse-demo-worker-go")}\n`));
    expect(output.workersWithRecords()).toEqual(new Set());
  });

  it("does not count a record that is not complete yet", () => {
    const output = collectDemoOutput();
    output.stdout(Buffer.from(record("workhorse-demo-worker-ruby")));
    expect(output.workersWithRecords()).toEqual(new Set());
    output.stdout(Buffer.from("\n"));
    expect(output.workersWithRecords()).toEqual(new Set(["ruby"]));
  });

  it("keeps a character that two chunks split", () => {
    const output = collectDemoOutput();
    const line = Buffer.from(`${record("workhorse-demo-worker-rust", "Wörker started")}\n`);
    const split = line.indexOf("ö") + 1;
    expect(output.stdout(line.subarray(0, split)) + output.stdout(line.subarray(split))).toBe(
      line.toString(),
    );
    expect(output.workersWithRecords()).toEqual(new Set(["rust"]));
  });

  it("ignores lines that are not worker records", () => {
    const output = collectDemoOutput();
    output.stdout(
      Buffer.from(
        [
          'go | {"time":"2026-12-11T10:00:00Z","level":"INFO","msg":"Waiting"}',
          "go | {not json",
          'go | {"scope":{"name":"workhorse"}}',
          '{"scope":{"name":"workhorse"},"resource":{"service.name":"workhorse-demo-worker-go"}}',
          "typescript | Worker started",
          "",
        ].join("\n"),
      ),
    );
    expect(output.workersWithRecords()).toEqual(new Set());
  });

  it("fails when a record names a service that is not a demo worker", () => {
    const output = collectDemoOutput();
    output.stdout(Buffer.from(`${record("unknown_service:go")}\n`));
    expect(() => output.workersWithRecords()).toThrow(
      "A worker record names the service unknown_service:go, not a demo worker",
    );
  });

  it("ignores a labelled line, also when it looks like a record, and counts a later record", () => {
    const output = collectDemoOutput();
    // The last part of a long line can look like a record. The launcher keeps its label.
    output.stdout(Buffer.from(`go     | ${record("workhorse-demo-worker-go")}\n`));
    expect(output.workersWithRecords()).toEqual(new Set());
    output.stdout(Buffer.from(`${record("workhorse-demo-worker-go")}\n`));
    expect(output.workersWithRecords()).toEqual(new Set(["go"]));
  });
});
