import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  encodeLogLine,
  LOG_LEVEL_ERROR_MESSAGE,
  readLogThreshold,
  readServiceName,
  standardErrorReport,
  STDERR_PENDING_LIMIT_BYTES,
  STDOUT_PENDING_LIMIT_BYTES,
  stdoutLogResource,
  StdoutLogWriter,
  WorkerLogSink,
  type StandardErrorOutput,
  type StdoutLogOutput,
  type StdoutLogResource,
  type StdoutLogSeverity,
} from "../src/stdout-log.js";

interface RecordVector {
  id: string;
  utf16Only?: boolean;
  rawUtf8Only?: boolean;
  record: {
    timeUnixNano: string;
    severity: StdoutLogSeverity;
    eventName?: string;
    body?: string;
    bodyUtf16?: number[];
    attributes: Array<{ key: string; type: string; value: unknown }>;
  };
  resource: StdoutLogResource;
  expected: string;
}

interface EnvironmentFixture {
  levels: Array<{ id: string; value: string | null; threshold?: number | null; error?: string }>;
  serviceNames: Array<{ id: string; value: string | null; expected: string }>;
  languages: Record<string, string>;
}

const fixtureDirectory = new URL("../../../protocol/log-format/", import.meta.url);
const records = JSON.parse(readFileSync(new URL("records.json", fixtureDirectory), "utf8")) as {
  vectors: RecordVector[];
};
const environment = JSON.parse(
  readFileSync(new URL("environment.json", fixtureDirectory), "utf8"),
) as EnvironmentFixture;

// A JavaScript string can hold a lone surrogate but not bytes that are not UTF-8.
const vectors = records.vectors.filter((vector) => vector.rawUtf8Only !== true);

describe("standard output log encoder", () => {
  it.each(vectors.map((vector) => [vector.id, vector] as const))(
    "gives the expected bytes for %s",
    (_id, vector) => {
      const { record } = vector;
      const line = encodeLogLine(
        {
          // The decimal text is parsed as an integer, never as a double.
          timeMs: Number(BigInt(record.timeUnixNano) / 1_000_000n),
          severity: record.severity,
          eventName: record.eventName,
          body:
            record.bodyUtf16 === undefined
              ? record.body!
              : String.fromCharCode(...record.bodyUtf16),
          attributes: record.attributes.map((attribute) => [
            attribute.key,
            attribute.value === null ? undefined : attribute.value,
          ]),
        },
        vector.resource,
      );
      expect(line.equals(Buffer.from(vector.expected, "utf8"))).toBe(true);
    },
  );

  it("skips only the vectors whose strings hold bytes that are not UTF-8", () => {
    expect(records.vectors.filter((vector) => vector.rawUtf8Only).map(({ id }) => id)).toEqual([
      "invalid-utf8",
      "invalid-utf8-key",
    ]);
  });
});

describe("standard output log environment", () => {
  it.each(
    environment.levels
      .filter((level) => level.error === undefined)
      .map((level) => [level.id, level] as const),
  )("reads WORKHORSE_LOG_LEVEL case %s", (_id, level) => {
    expect(readLogThreshold(level.value ?? undefined)).toBe(level.threshold);
  });

  it.each(
    environment.levels
      .filter((level) => level.error !== undefined)
      .map((level) => [level.id, level] as const),
  )("refuses WORKHORSE_LOG_LEVEL case %s", (_id, level) => {
    expect(level.error).toBe(LOG_LEVEL_ERROR_MESSAGE);
    expect(() => readLogThreshold(level.value ?? undefined)).toThrow(new Error(level.error));
  });

  it.each(environment.serviceNames.map((name) => [name.id, name] as const))(
    "reads OTEL_SERVICE_NAME case %s",
    (_id, name) => {
      const expected = name.expected.replace("<language>", environment.languages["typescript"]!);
      expect(readServiceName(name.value ?? undefined)).toBe(expected);
      expect(stdoutLogResource(readServiceName(name.value ?? undefined))).toEqual({
        "service.name": expected,
        "telemetry.sdk.language": "nodejs",
      });
    },
  );
});

/** A fake process.stdout that records each line. `fail` decides the answer to each write. */
class FakeOutput implements StdoutLogOutput {
  writableLength = 0;
  readonly lines: string[] = [];
  writes = 0;
  private readonly listeners: Array<(error: Error) => void> = [];

  constructor(
    private readonly fail: (write: number) => Error | "throw" | undefined = () => undefined,
  ) {}

  write(chunk: Buffer, callback: (error?: Error | null) => void): boolean {
    this.writes += 1;
    const failure = this.fail(this.writes);
    if (failure === "throw") throw new Error("unexpected output failure");
    if (failure !== undefined) {
      // Node.js reports a write error at the callback and as an error event.
      callback(failure);
      for (const listener of this.listeners) listener(failure);
      return false;
    }
    this.lines.push(chunk.toString("utf8"));
    callback();
    return true;
  }

  on(_event: "error", listener: (error: Error) => void): this {
    this.listeners.push(listener);
    return this;
  }

  get errorListeners(): number {
    return this.listeners.length;
  }
}

function codeError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

const resource = stdoutLogResource("billing-worker");

function sinkFor(writer: StdoutLogWriter, threshold: number | null = 5): WorkerLogSink {
  return new WorkerLogSink(threshold, resource, () => writer);
}

function parsed(lines: readonly string[]): Array<Record<string, unknown>> {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("standard output log writer", () => {
  it("[closed output] stops at EPIPE, reports once, and encodes no later record", () => {
    const output = new FakeOutput((write) => (write === 2 ? codeError("EPIPE") : undefined));
    const reports: string[] = [];
    const writer = new StdoutLogWriter(output, (message) => reports.push(message));
    const sink = sinkFor(writer);

    sink.info("workhorse.worker.started", "Worker started");
    sink.info("workhorse.worker.started", "Worker started");
    expect(writer.closed).toBe(true);
    // A record after the close costs no encode: an attribute getter would run in the encode.
    let read = false;
    const attributes = {
      get "workhorse.worker.id"() {
        read = true;
        return "worker-a";
      },
    };
    sink.info("workhorse.worker.stopped", "Worker stopped", attributes);

    expect(read).toBe(false);
    expect(output.writes).toBe(2);
    expect(output.lines).toHaveLength(1);
    expect(output.errorListeners).toBe(1);
    expect(reports).toEqual([
      "Workhorse stopped writing log records because standard output is closed",
    ]);
  });

  it.each(["EBADF", "ERR_STREAM_DESTROYED"])(
    "[closed output] turns the route off for %s",
    (code) => {
      const output = new FakeOutput(() => codeError(code));
      const writer = new StdoutLogWriter(output, () => {});
      sinkFor(writer).info("workhorse.worker.started", "Worker started");
      expect(writer.closed).toBe(true);
    },
  );

  it("[other error] drops that line, writes the next line, and reports once", () => {
    const output = new FakeOutput((write) => (write === 1 ? codeError("EIO") : undefined));
    const reports: string[] = [];
    const writer = new StdoutLogWriter(output, (message) => reports.push(message));
    const sink = sinkFor(writer);

    sink.info("workhorse.worker.started", "Worker started");
    sink.info("workhorse.worker.stopped", "Worker stopped");

    expect(writer.closed).toBe(false);
    expect(parsed(output.lines).map((line) => line["eventName"])).toEqual([
      "workhorse.worker.stopped",
    ]);
    expect(reports).toEqual(["Workhorse could not write a log record to standard output (EIO)"]);
  });

  it("[no throw] returns normally when the output throws", () => {
    const output = new FakeOutput(() => "throw");
    const reports: string[] = [];
    const writer = new StdoutLogWriter(output, (message) => reports.push(message));
    expect(() => sinkFor(writer).info("workhorse.worker.started", "Worker started")).not.toThrow();
    expect(reports).toHaveLength(1);
  });

  it("[no throw] returns normally when the report throws", () => {
    const writer = new StdoutLogWriter(new FakeOutput(() => codeError("EPIPE")), () => {
      throw new Error("standard error failed");
    });
    expect(() => sinkFor(writer).info("workhorse.worker.started", "Worker started")).not.toThrow();
    expect(writer.closed).toBe(true);
  });

  it("[pending limit] drops lines above the limit and reports them before the next line", () => {
    const output = new FakeOutput();
    const writer = new StdoutLogWriter(output, () => {});
    const sink = sinkFor(writer);

    output.writableLength = STDOUT_PENDING_LIMIT_BYTES + 1;
    sink.info("workhorse.worker.started", "Worker started");
    sink.info("workhorse.worker.started", "Worker started");
    expect(output.writes).toBe(0);

    // Exactly the limit is not above it.
    output.writableLength = STDOUT_PENDING_LIMIT_BYTES;
    const lineResource = stdoutLogResource("next-line-service");
    new WorkerLogSink(5, lineResource, () => writer).info(
      "workhorse.worker.stopped",
      "Worker stopped",
    );

    const [dropped, next] = parsed(output.lines);
    expect(output.lines).toHaveLength(2);
    expect(dropped).toEqual({
      timestamp: expect.any(String),
      observedTimestamp: dropped!["timestamp"],
      severityText: "WARN",
      severityNumber: 13,
      eventName: "workhorse.log.records_dropped",
      body: "Workhorse dropped log records because standard output did not accept them",
      attributes: { "workhorse.log.dropped_records": 2 },
      resource: { "service.name": "next-line-service", "telemetry.sdk.language": "nodejs" },
      scope: { name: "workhorse" },
    });
    expect(next!["eventName"]).toBe("workhorse.worker.stopped");

    // The count starts again at 0.
    sink.info("workhorse.worker.started", "Worker started");
    expect(output.lines).toHaveLength(3);
  });
});

// A fake process.stderr. Each write goes to `written`, and `listeners` counts the error
// listeners.
function fakeStandardError(state: { writableLength?: number; destroyed?: boolean } = {}) {
  const output = {
    written: [] as string[],
    listeners: 0,
    writableLength: state.writableLength ?? 0,
    destroyed: state.destroyed ?? false,
    write(chunk: string, _callback: (error?: Error | null) => void): boolean {
      output.written.push(chunk);
      return true;
    },
    on(): unknown {
      output.listeners += 1;
      return output;
    },
  } satisfies StandardErrorOutput & Record<string, unknown>;
  return output;
}

describe("standard error report", () => {
  it("[stderr report] writes one line, adds one error listener, and never waits", () => {
    const output = fakeStandardError();
    const report = standardErrorReport(() => output);
    report("first");
    report("second");
    expect(output.written).toEqual(["first\n", "second\n"]);
    expect(output.listeners).toBe(1);
  });

  it("[stderr report] skips the report when standard error holds more than the limit", () => {
    const output = fakeStandardError({ writableLength: STDERR_PENDING_LIMIT_BYTES + 1 });
    standardErrorReport(() => output)("lost");
    expect(output.written).toEqual([]);
    output.writableLength = STDERR_PENDING_LIMIT_BYTES;
    standardErrorReport(() => output)("kept");
    expect(output.written).toEqual(["kept\n"]);
  });

  it("[stderr report] skips the report when standard error is destroyed", () => {
    const output = fakeStandardError({ destroyed: true });
    standardErrorReport(() => output)("lost");
    expect(output.written).toEqual([]);
  });

  it("[stderr report] returns normally when standard error throws", () => {
    const report = standardErrorReport(() => {
      throw new Error("no standard error");
    });
    expect(() => report("lost")).not.toThrow();
    const output = fakeStandardError();
    output.write = () => {
      throw new Error("write failed");
    };
    expect(() => standardErrorReport(() => output)("lost")).not.toThrow();
  });
});

describe("worker log sink", () => {
  it("writes a record at or above the threshold only", () => {
    const output = new FakeOutput();
    const writer = new StdoutLogWriter(output, () => {});
    sinkFor(writer, 9).debug("workhorse.task.claimed", "Task claimed");
    sinkFor(writer, 9).info("workhorse.worker.started", "Worker started");
    sinkFor(writer, 13).info("workhorse.worker.started", "Worker started");
    sinkFor(writer, 13).warn("workhorse.worker.polling_only", "Polling");
    sinkFor(writer, null).warn("workhorse.worker.polling_only", "Polling");
    expect(parsed(output.lines).map((line) => line["severityText"])).toEqual(["INFO", "WARN"]);
  });

  it("refuses an invalid level in fromEnvironment", () => {
    expect(() => WorkerLogSink.fromEnvironment({ WORKHORSE_LOG_LEVEL: "warning" })).toThrow(
      LOG_LEVEL_ERROR_MESSAGE,
    );
    const sink = WorkerLogSink.fromEnvironment({
      WORKHORSE_LOG_LEVEL: "Debug",
      OTEL_SERVICE_NAME: " billing ",
    });
    expect(sink.threshold).toBe(5);
    expect(sink.resource).toEqual({
      "service.name": " billing ",
      "telemetry.sdk.language": "nodejs",
    });
  });
});
