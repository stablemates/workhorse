import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  MAX_LINE_LENGTH,
  MAX_RECORD_LENGTH,
  isWorkerRecord,
  readLines,
} from "../console-lines.cjs";

function nextTurn() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** A worker record of the SDK standard output writer with the keys of ADR 0131, section 4.1. */
function workerRecord(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    timestamp: "2026-12-11T10:00:00.000Z",
    observedTimestamp: "2026-12-11T10:00:00.000Z",
    severityText: "INFO",
    severityNumber: 9,
    eventName: "workhorse.worker.started",
    body: "Worker started",
    attributes: {},
    resource: { "service.name": "workhorse-demo-worker-go", "telemetry.sdk.language": "go" },
    scope: { name: "workhorse" },
    ...fields,
  };
}

describe("isWorkerRecord", () => {
  it("accepts a record with the keys of the standard output writer", () => {
    expect(isWorkerRecord(JSON.stringify(workerRecord()))).toBe(true);
    expect(isWorkerRecord(JSON.stringify(workerRecord({ eventName: undefined })))).toBe(true);
  });

  it.each(["DEBUG", "INFO", "WARN", "ERROR"])("accepts the severity %s", (severityText) => {
    expect(isWorkerRecord(JSON.stringify(workerRecord({ severityText })))).toBe(true);
  });

  it.each([
    ["only the scope", '{"scope":{"name":"workhorse"}}'],
    ["no event name and no body", JSON.stringify(workerRecord({ eventName: undefined, body: 1 }))],
    ["no severity", JSON.stringify(workerRecord({ severityText: undefined }))],
    ["the severity TRACE", JSON.stringify(workerRecord({ severityText: "TRACE" }))],
    ["a severity in lower case", JSON.stringify(workerRecord({ severityText: "info" }))],
    ["no timestamp", JSON.stringify(workerRecord({ timestamp: undefined }))],
    ["a number as timestamp", JSON.stringify(workerRecord({ timestamp: 1_765_447_200_000 }))],
    ["no resource", JSON.stringify(workerRecord({ resource: undefined }))],
    ["no service name", JSON.stringify(workerRecord({ resource: { "service.name": 1 } }))],
    ["another scope", JSON.stringify(workerRecord({ scope: { name: "another" } }))],
    ["an array", "[]"],
    ["null", "null"],
    ["text that is not JSON", "{not json"],
  ])("refuses %s", (_name, line) => {
    expect(isWorkerRecord(line)).toBe(false);
  });
});

describe("readLines", () => {
  it("gives each line without its line end, and the last line when the stream ends", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, new EventEmitter(), (line) => (lines.push(line), true));
    stream.write("first\r\nsec");
    stream.write("ond\n\nfatal: no line end");
    await nextTurn();
    expect(lines).toEqual(["first", "second", ""]);
    stream.end();
    await nextTurn();
    expect(lines).toEqual(["first", "second", "", "fatal: no line end"]);
  });

  it("keeps a character that two chunks split", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, new EventEmitter(), (line) => (lines.push(line), true));
    const text = Buffer.from("café\n");
    stream.write(text.subarray(0, 4));
    stream.write(text.subarray(4));
    await nextTurn();
    expect(lines).toEqual(["café"]);
  });

  it("gives a line without an end in parts, so it cannot fill memory", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, new EventEmitter(), (line) => (lines.push(line), true));
    stream.write("x".repeat(MAX_LINE_LENGTH * 2 + 5));
    await nextTurn();
    expect(lines.map((line) => line.length)).toEqual([MAX_LINE_LENGTH, MAX_LINE_LENGTH]);
    stream.end();
    await nextTurn();
    expect(lines.map((line) => line.length)).toEqual([MAX_LINE_LENGTH, MAX_LINE_LENGTH, 5]);
  });

  it("cuts a line with a line end at the same length", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, new EventEmitter(), (line) => (lines.push(line), true));
    stream.write("x".repeat(MAX_LINE_LENGTH));
    stream.end("1234567\n");
    await nextTurn();
    expect(lines.map((line) => line.length)).toEqual([MAX_LINE_LENGTH, 7]);
  });

  it("does not cut a character in two", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, new EventEmitter(), (line) => (lines.push(line), true));
    stream.end("x".repeat(MAX_LINE_LENGTH - 1) + "😀");
    await nextTurn();
    expect(lines.map((line) => Buffer.from(line).toString()).join("")).toBe(
      "x".repeat(MAX_LINE_LENGTH - 1) + "😀",
    );
    expect(lines.at(-1)).toBe("😀");
  });

  it("gives the last line and does not throw when the stream fails", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, new EventEmitter(), (line) => (lines.push(line), true));
    stream.write("fatal: no line end");
    await nextTurn();
    stream.destroy(new Error("read EIO"));
    await nextTurn();
    expect(lines).toEqual(["fatal: no line end"]);
  });

  it("goes on reading when the full output fails instead of draining", async () => {
    const stream = new PassThrough();
    const output = new EventEmitter();
    const lines: string[] = [];
    readLines(stream, output, (line) => (lines.push(line), false));
    stream.write("first\n");
    await nextTurn();
    output.emit("error", new Error("write EPIPE"));
    stream.end("final diagnostic\n");
    await nextTurn();
    expect(lines).toEqual(["first", "final diagnostic"]);
    expect(output.listenerCount("drain")).toBe(0);
  });

  it("stops the stream once while the output is full, and goes on after drain", async () => {
    const stream = new PassThrough();
    const output = new EventEmitter();
    const lines: string[] = [];
    readLines(stream, output, (line) => (lines.push(line), false));
    stream.write("x\n".repeat(12));
    await nextTurn();
    expect(lines).toHaveLength(12);
    expect(stream.isPaused()).toBe(true);
    expect(output.listenerCount("drain")).toBe(1);

    stream.write("after\n");
    await nextTurn();
    expect(lines).toHaveLength(12);
    output.emit("drain");
    await nextTurn();
    expect(lines.at(-1)).toBe("after");
  });

  it("gives a worker record longer than the line limit as one line", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, new EventEmitter(), (line) => (lines.push(line), true));
    const record = JSON.stringify(workerRecord({ body: "😀".repeat(MAX_LINE_LENGTH) }));
    expect(record.length).toBeGreaterThan(2 * MAX_LINE_LENGTH);
    const bytes = Buffer.from(`${record}\n`);
    for (let start = 0; start < bytes.length; start += 4093) {
      stream.write(bytes.subarray(start, start + 4093));
    }
    await nextTurn();
    expect(lines).toEqual([record]);
    expect(isWorkerRecord(lines[0]!)).toBe(true);
  });

  it("gives a line in parts when it only starts as a worker record after a part", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, new EventEmitter(), (line) => (lines.push(line), true));
    stream.write("x".repeat(MAX_LINE_LENGTH));
    stream.write(`{"timestamp":"${"y".repeat(MAX_LINE_LENGTH)}\n`);
    await nextTurn();
    expect(lines.map((line) => line.length)).toEqual([MAX_LINE_LENGTH, MAX_LINE_LENGTH, 14]);
  });

  it("tells which lines are whole and which are parts of a longer line", async () => {
    const stream = new PassThrough();
    const lines: [number, boolean][] = [];
    readLines(
      stream,
      new EventEmitter(),
      (line, whole) => (lines.push([line.length, whole]), true),
    );
    stream.write("short\n");
    stream.write(`${"x".repeat(MAX_LINE_LENGTH + 3)}\n`);
    stream.write("x".repeat(MAX_LINE_LENGTH));
    stream.write("\n");
    stream.end("last");
    await nextTurn();
    expect(lines).toEqual([
      [5, true],
      [MAX_LINE_LENGTH, false],
      [3, false],
      [MAX_LINE_LENGTH, true],
      [4, true],
    ]);
  });

  // A record after an ordinary part must not lose the name of its process in a launcher.
  it("gives a record after a part of a longer line as a part", async () => {
    const stream = new PassThrough();
    const lines: [string, boolean][] = [];
    readLines(stream, new EventEmitter(), (line, whole) => (lines.push([line, whole]), true));
    const record = JSON.stringify(workerRecord());
    stream.write(`${"x".repeat(MAX_LINE_LENGTH)}${record}\n`);
    await nextTurn();
    expect(lines).toEqual([
      ["x".repeat(MAX_LINE_LENGTH), false],
      [record, false],
    ]);
  });

  it("gives a worker record longer than the record limit in parts, so it cannot fill memory", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    readLines(stream, new EventEmitter(), (line) => (lines.push(line), true));
    stream.write(`{"timestamp":"${"x".repeat(MAX_RECORD_LENGTH)}`);
    await nextTurn();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => line.length === MAX_LINE_LENGTH)).toBe(true);
  });
});
