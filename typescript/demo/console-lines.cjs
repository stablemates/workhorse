"use strict";

// Splits the output of a demo process into lines for the two launchers, `scripts/dev.ts` and
// `container-entrypoint.mjs`. They write each line with the name of the process in front, apart from
// a whole line that is a worker record (ADR 0131, section 7).

const { StringDecoder } = require("node:string_decoder");

/**
 * A longer line goes out in parts of at most this many UTF-16 code units, so a line without an end
 * cannot fill memory.
 */
const MAX_LINE_LENGTH = 64 * 1024;

/**
 * A line that starts as a worker record stays whole up to this many UTF-16 code units, so a JSON
 * log reader gets the full record. A longer line goes out in parts of `MAX_LINE_LENGTH`. Thus the
 * reader keeps at most this length of one line in memory for each stream.
 */
const MAX_RECORD_LENGTH = 1024 * 1024;

/**
 * Each SDK writes the keys of a worker record in a fixed order, and `timestamp` is the first key
 * (ADR 0131, section 4.1).
 */
const RECORD_START = '{"timestamp":"';

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The values of `severityText` in a worker record (ADR 0131, section 4.1). */
const SEVERITY_TEXTS = new Set(["DEBUG", "INFO", "WARN", "ERROR"]);

/**
 * Whether `line` has the shape of one worker record of the Workhorse SDK standard output writer
 * (ADR 0131, section 4.1). This is a shape check, not a full check of the format. The record must
 * be one JSON object with a string `timestamp`, a `severityText` of `DEBUG`, `INFO`, `WARN`, or
 * `ERROR`, a string `eventName` or `body`, a `resource` with a string `service.name`, and the scope
 * `workhorse`.
 *
 * @param {string} line
 * @returns {boolean}
 */
function isWorkerRecord(line) {
  if (!line.startsWith("{")) return false;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return false;
  }
  return (
    isObject(record) &&
    typeof record.timestamp === "string" &&
    SEVERITY_TEXTS.has(record.severityText) &&
    (typeof record.eventName === "string" || typeof record.body === "string") &&
    isObject(record.resource) &&
    typeof record.resource["service.name"] === "string" &&
    isObject(record.scope) &&
    record.scope.name === "workhorse"
  );
}

/**
 * Calls `onLine` for each line of `stream`, without the line end. A line longer than
 * `MAX_LINE_LENGTH` comes in parts, and a part does not cut a character in two. A line that starts
 * as a worker record (`{"timestamp":"`) comes whole up to `MAX_RECORD_LENGTH`, and in parts after
 * that length. A last line without a line end comes when the stream ends or fails. A failed stream
 * gives no error to the caller, because the process that wrote it still stops in the usual way.
 *
 * The second argument of `onLine` is `true` only for a whole line, and `false` for each part of a
 * longer line. A caller must apply the worker record rule to a whole line only, because a part
 * after the first part can look like a record.
 *
 * When `onLine` returns `false`, the output is full. The reader then stops the stream until `output`
 * emits `drain`, so the process waits as it did when it wrote to the output itself. Only the chunk
 * that the reader already has goes on. If `output` fails instead, the reader goes on and does not
 * stop again, so the caller still gets the last lines of the process.
 *
 * @param {import("node:stream").Readable} stream
 * @param {import("node:events").EventEmitter} output
 * @param {(line: string, whole: boolean) => boolean} onLine
 */
function readLines(stream, output, onLine) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  // Whether `pending` starts at the start of a line, not after a part that the reader gave.
  let lineStart = true;
  let waiting = false;
  let outputFailed = false;
  let ended = false;
  const resume = () => {
    output.off("drain", resume);
    output.off("error", fail);
    waiting = false;
    stream.resume();
  };
  const fail = () => {
    outputFailed = true;
    resume();
  };
  const emit = (line, whole) => {
    if (onLine(line, whole) !== false || waiting || outputFailed) return;
    waiting = true;
    stream.pause();
    output.once("drain", resume);
    output.once("error", fail);
  };
  // Gives the parts of `text` that are longer than the limit, and returns the rest.
  const emitParts = (text) => {
    if (lineStart && text.startsWith(RECORD_START) && text.length <= MAX_RECORD_LENGTH) return text;
    let rest = text;
    while (rest.length > MAX_LINE_LENGTH) {
      const last = rest.charCodeAt(MAX_LINE_LENGTH - 1);
      const cut = last >= 0xd800 && last <= 0xdbff ? MAX_LINE_LENGTH - 1 : MAX_LINE_LENGTH;
      emit(rest.slice(0, cut), false);
      rest = rest.slice(cut);
      lineStart = false;
    }
    return rest;
  };
  const take = (text, end) => {
    if (ended) return;
    pending += text;
    let start = 0;
    for (let index = pending.indexOf("\n"); index !== -1; index = pending.indexOf("\n", start)) {
      const line = pending.slice(start, index);
      const rest = emitParts(line.endsWith("\r") ? line.slice(0, -1) : line);
      emit(rest, lineStart);
      start = index + 1;
      lineStart = true;
    }
    pending = emitParts(pending.slice(start));
    if (end) {
      ended = true;
      if (pending !== "") emit(pending, lineStart);
      pending = "";
    }
  };
  stream.on("data", (chunk) => take(decoder.write(chunk), false));
  stream.on("end", () => take(decoder.end(), true));
  stream.on("error", () => take(decoder.end(), true));
}

module.exports = { MAX_LINE_LENGTH, MAX_RECORD_LENGTH, isWorkerRecord, readLines };
