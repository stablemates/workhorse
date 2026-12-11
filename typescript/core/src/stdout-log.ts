import {
  emitLog,
  telemetryProviderRegistered,
  type TelemetryAttributes,
  type WorkhorseLogEvent,
} from "./telemetry.js";

/**
 * The standard output route of the worker records (ADR 0131).
 *
 * A worker writes its records to standard output as JSON lines when no telemetry provider is
 * registered. Four parts do this: an encoder (one record to the bytes of one line), an environment
 * reader (`WORKHORSE_LOG_LEVEL` and `OTEL_SERVICE_NAME`), one writer for each process, and one
 * sink for each worker. The package index exports none of them.
 */

export type StdoutLogSeverity = "debug" | "info" | "warn" | "error";

/** The `resource` object of each line. */
export interface StdoutLogResource {
  readonly "service.name": string;
  readonly "telemetry.sdk.language": string;
}

/** One record as the encoder reads it. */
export interface StdoutLogRecord {
  /** The time of the record, in whole milliseconds since the Unix epoch. */
  readonly timeMs: number;
  readonly severity: StdoutLogSeverity;
  /** The event name. A record without one has no `eventName` key. */
  readonly eventName?: string | undefined;
  readonly body: string;
  /** The attributes in the order that the SDK gives them. A later key replaces an earlier one. */
  readonly attributes: Iterable<readonly [string, unknown]>;
}

const SEVERITIES: Readonly<Record<StdoutLogSeverity, readonly [string, number]>> = {
  debug: ["DEBUG", 5],
  info: ["INFO", 9],
  warn: ["WARN", 13],
  error: ["ERROR", 17],
};

/** The `telemetry.sdk.language` value of the TypeScript SDK. Bun and Deno also give it. */
const LANGUAGE = "nodejs";

/** The text of an invalid `WORKHORSE_LOG_LEVEL`. Each SDK uses the same text. */
export const LOG_LEVEL_ERROR_MESSAGE = "WORKHORSE_LOG_LEVEL must be debug, info, warn, or off";

/**
 * The lowest severity number that the writer writes for a `WORKHORSE_LOG_LEVEL` value, or null for
 * `off`. No value and an empty value give 9 (info). The comparison ignores the case of ASCII
 * letters only. Each other value throws.
 */
export function readLogThreshold(value: string | undefined): number | null {
  if (value === undefined || value === "") return 9;
  const lower = value.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
  switch (lower) {
    case "debug":
      return 5;
    case "info":
      return 9;
    case "warn":
      return 13;
    case "off":
      return null;
    default:
      throw new Error(LOG_LEVEL_ERROR_MESSAGE);
  }
}

/** The `service.name` of the resource: `OTEL_SERVICE_NAME` as it is, or the default name. */
export function readServiceName(value: string | undefined): string {
  return value === undefined || value === "" ? `unknown_service:${LANGUAGE}` : value;
}

export function stdoutLogResource(serviceName: string): StdoutLogResource {
  return { "service.name": serviceName, "telemetry.sdk.language": LANGUAGE };
}

// A truncated number outside this range has no exact text in each SDK, so the writer drops it.
const MAX_INTEGER = Number.MAX_SAFE_INTEGER;

function encodeNumber(value: number): string | undefined {
  if (!Number.isFinite(value)) return undefined;
  const truncated = Math.trunc(value);
  if (!Number.isSafeInteger(truncated)) return undefined;
  // String(-0) is "0", so negative zero needs no case of its own.
  return String(truncated);
}

function encodeScalar(value: unknown): string | undefined {
  switch (typeof value) {
    case "string":
      // JSON.stringify of a string is the string rule of ADR 0131 section 4.6.
      return JSON.stringify(value);
    case "number":
      return encodeNumber(value);
    case "boolean":
      return value ? "true" : "false";
    case "bigint":
      return value >= -BigInt(MAX_INTEGER) && value <= BigInt(MAX_INTEGER)
        ? value.toString()
        : undefined;
    default:
      return undefined;
  }
}

/** The JSON text of one attribute value, or undefined when the value cannot be written. */
function encodeValue(value: unknown): string | undefined {
  if (!Array.isArray(value)) return encodeScalar(value);
  const items: string[] = [];
  for (const item of value as unknown[]) {
    const encoded = encodeScalar(item);
    if (encoded === undefined) return undefined;
    items.push(encoded);
  }
  return `[${items.join(",")}]`;
}

/**
 * Compares two strings by Unicode code point. The default comparison of JavaScript compares UTF-16
 * code units, which puts U+1F600 before U+FF61. A lone surrogate counts as its own value.
 */
function compareCodePoints(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length;) {
    const a = left.codePointAt(index)!;
    const b = right.codePointAt(index)!;
    if (a !== b) return a - b;
    index += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

/** The bytes of one line: the JSON object of the record and one `\n` (ADR 0131 section 4). */
export function encodeLogLine(record: StdoutLogRecord, resource: StdoutLogResource): Buffer {
  const [severityText, severityNumber] = SEVERITIES[record.severity];
  const values = new Map<string, string>();
  for (const [key, value] of record.attributes) {
    // The event name has its own key, so the attribute that some SDKs carry is dropped.
    if (key === "event.name") continue;
    // The last occurrence of a key decides, also when its value cannot be written.
    values.delete(key);
    const encoded = encodeValue(value);
    if (encoded !== undefined) values.set(key, encoded);
  }
  const keys = [...values.keys()];
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
  keys.sort(compareCodePoints);
  const attributes = keys.map((key) => `${JSON.stringify(key)}:${values.get(key)!}`).join(",");
  const timestamp = JSON.stringify(new Date(Math.trunc(record.timeMs)).toISOString());
  const eventName =
    record.eventName === undefined ? "" : `"eventName":${JSON.stringify(record.eventName)},`;
  return Buffer.from(
    `{"timestamp":${timestamp},"observedTimestamp":${timestamp},` +
      `"severityText":"${severityText}","severityNumber":${severityNumber},${eventName}` +
      `"body":${JSON.stringify(record.body)},"attributes":{${attributes}},` +
      `"resource":{"service.name":${JSON.stringify(resource["service.name"])},` +
      `"telemetry.sdk.language":${JSON.stringify(resource["telemetry.sdk.language"])}},` +
      `"scope":{"name":"workhorse"}}\n`,
    "utf8",
  );
}

/**
 * The bytes that `process.stdout` can hold for a reader that does not keep up. Above this value
 * the writer drops each line and counts it (ADR 0131 section 5.6).
 */
export const STDOUT_PENDING_LIMIT_BYTES = 1_048_576;

const RECORDS_DROPPED_EVENT = "workhorse.log.records_dropped";
const RECORDS_DROPPED_BODY =
  "Workhorse dropped log records because standard output did not accept them";
const CLOSED_REPORT = "Workhorse stopped writing log records because standard output is closed";

// The error codes that tell the writer that standard output accepts no more bytes.
const CLOSED_CODES = new Set([
  "EPIPE",
  "EBADF",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
]);

/** The part of `process.stdout` that the writer uses. A test gives a fake output. */
export interface StdoutLogOutput {
  write(chunk: Buffer, callback: (error?: Error | null) => void): boolean;
  readonly writableLength: number;
  on(event: "error", listener: (error: Error) => void): unknown;
}

function errorCode(error: unknown): string | undefined {
  try {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The bytes that `process.stderr` can hold before the writer skips a report. A report is a
 * diagnostic, so the writer loses it before it lets standard error grow.
 */
export const STDERR_PENDING_LIMIT_BYTES = 65_536;

/** The part of `process.stderr` that a report uses. A test gives a fake stream. */
export interface StandardErrorOutput {
  write(chunk: string, callback: (error?: Error | null) => void): boolean;
  readonly writableLength: number;
  readonly destroyed?: boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/**
 * Makes the report function of a writer: it writes one line to standard error and never waits
 * (ADR 0131 section 5.2). It does not use a synchronous write to descriptor 2, because a full
 * blocking pipe stops the event loop in that write until the reader takes bytes. The stream write
 * returns at once, and Node.js keeps the line in memory for a reader that does not keep up. The
 * report is skipped when the stream is destroyed or already holds more than
 * {@link STDERR_PENDING_LIMIT_BYTES}. An error listener makes a failed write lose the report, so a
 * closed standard error never stops the process. A failure of the report is ignored.
 */
export function standardErrorReport(output: () => StandardErrorOutput): (message: string) => void {
  let listening = false;
  return (message) => {
    try {
      const stream = output();
      if (!listening) {
        // Without a listener, an EPIPE error event of process.stderr stops the process. The
        // listener also receives the errors of the application's own writes to the stream.
        listening = true;
        stream.on("error", () => {});
      }
      if (stream.destroyed === true || stream.writableLength > STDERR_PENDING_LIMIT_BYTES) return;
      stream.write(`${message}\n`, () => {});
    } catch {
      // The report is lost.
    }
  };
}

const reportToStandardError = standardErrorReport(() => process.stderr);

/**
 * The standard output writer of one process (ADR 0131 section 5). It gives each line to
 * `output.write` with a `Buffer`, so Node.js keeps the order of every write to the stream. It has
 * no queue of its own: above {@link STDOUT_PENDING_LIMIT_BYTES} in the stream buffer it drops the
 * line and counts it, and the next line that it writes follows one
 * `workhorse.log.records_dropped` record.
 */
export class StdoutLogWriter {
  private routeClosed = false;
  private failureReported = false;
  private dropped = 0;
  private listening = false;

  constructor(
    private readonly output: StdoutLogOutput,
    private readonly report: (message: string) => void = reportToStandardError,
  ) {}

  /** True after standard output closed. Later records cost no encode and no write. */
  get closed(): boolean {
    return this.routeClosed;
  }

  /** Writes one encoded line. It never throws. */
  write(line: Buffer, resource: StdoutLogResource): void {
    if (this.routeClosed) return;
    try {
      if (!this.listening) {
        // Without a listener, an EPIPE error event of process.stdout stops the process. The
        // listener also receives the errors of the application's own writes to the stream.
        this.listening = true;
        this.output.on("error", (error) => this.failed(error));
      }
      if (this.output.writableLength > STDOUT_PENDING_LIMIT_BYTES) {
        this.dropped += 1;
        return;
      }
      if (this.dropped > 0) {
        const count = this.dropped;
        this.dropped = 0;
        this.send(
          encodeLogLine(
            {
              timeMs: Date.now(),
              severity: "warn",
              eventName: RECORDS_DROPPED_EVENT,
              body: RECORDS_DROPPED_BODY,
              attributes: [["workhorse.log.dropped_records", count]],
            },
            resource,
          ),
        );
        if (this.routeClosed) return;
      }
      this.send(line);
    } catch (error) {
      this.failed(error);
    }
  }

  private send(line: Buffer): void {
    this.output.write(line, (error) => {
      if (error !== undefined && error !== null) this.failed(error);
    });
  }

  // Each error can arrive twice: at the callback of the write and as an error event.
  private failed(error: unknown): void {
    try {
      const code = errorCode(error);
      if (code !== undefined && CLOSED_CODES.has(code)) {
        if (this.routeClosed) return;
        this.routeClosed = true;
        this.report(CLOSED_REPORT);
        return;
      }
      if (this.failureReported) return;
      this.failureReported = true;
      this.report(
        `Workhorse could not write a log record to standard output (${code ?? "unknown error"})`,
      );
    } catch {
      // A failure of the report is ignored.
    }
  }
}

let processWriter: StdoutLogWriter | undefined;

/** The writer of this process, created at its first use. */
function processStdoutLogWriter(): StdoutLogWriter {
  processWriter ??= new StdoutLogWriter(process.stdout);
  return processWriter;
}

/**
 * @internal Replace the writer of this process, for tests only. Returns the earlier writer, which
 * the test gives back to restore it.
 */
export function replaceProcessStdoutLogWriter(
  writer: StdoutLogWriter | undefined,
): StdoutLogWriter | undefined {
  const previous = processWriter;
  processWriter = writer;
  return previous;
}

/**
 * The log sink of one worker. Worker code gives each worker record to it. For each record, a
 * registered telemetry provider wins: the record goes to the provider only. Else the sink checks
 * the `WORKHORSE_LOG_LEVEL` threshold and gives the line to the writer of the process. A failure of
 * either route never reaches the caller.
 */
export class WorkerLogSink {
  constructor(
    /** The lowest severity number that standard output gets, or null for `off`. */
    readonly threshold: number | null,
    readonly resource: StdoutLogResource,
    private readonly writer: () => StdoutLogWriter = processStdoutLogWriter,
  ) {}

  /** Reads `WORKHORSE_LOG_LEVEL` and `OTEL_SERVICE_NAME`. An invalid level throws. */
  static fromEnvironment(environment: NodeJS.ProcessEnv = process.env): WorkerLogSink {
    const threshold = readLogThreshold(environment["WORKHORSE_LOG_LEVEL"]);
    return new WorkerLogSink(
      threshold,
      stdoutLogResource(readServiceName(environment["OTEL_SERVICE_NAME"])),
    );
  }

  debug(eventName: WorkhorseLogEvent, body: string, attributes: TelemetryAttributes = {}): void {
    this.emit("debug", eventName, body, attributes);
  }

  info(eventName: WorkhorseLogEvent, body: string, attributes: TelemetryAttributes = {}): void {
    this.emit("info", eventName, body, attributes);
  }

  warn(eventName: WorkhorseLogEvent, body: string, attributes: TelemetryAttributes = {}): void {
    this.emit("warn", eventName, body, attributes);
  }

  emit(
    severity: "debug" | "info" | "warn",
    eventName: WorkhorseLogEvent,
    body: string,
    attributes: TelemetryAttributes = {},
  ): void {
    try {
      // The provider is read for each record, so a provider that the application registers after
      // the worker constructor gets the next record.
      if (telemetryProviderRegistered()) {
        emitLog(severity, eventName, body, attributes);
        return;
      }
      if (this.threshold === null || SEVERITIES[severity][1] < this.threshold) return;
      const writer = this.writer();
      if (writer.closed) return;
      const line = encodeLogLine(
        { timeMs: Date.now(), severity, eventName, body, attributes: Object.entries(attributes) },
        this.resource,
      );
      writer.write(line, this.resource);
    } catch {
      // A failed record never changes the result of an operation.
    }
  }
}

/**
 * Writes one record of a queue module. With the sink of a worker, the record is a worker record.
 * Without a sink, it is a record of a `Queue`, `Admin`, or dashboard object, and it goes to the
 * registered provider or nowhere, as before ADR 0131.
 */
export function writeLog(
  sink: WorkerLogSink | undefined,
  severity: "debug" | "info" | "warn",
  eventName: WorkhorseLogEvent,
  body: string,
  attributes: TelemetryAttributes = {},
): void {
  if (sink === undefined) emitLog(severity, eventName, body, attributes);
  else sink.emit(severity, eventName, body, attributes);
}
