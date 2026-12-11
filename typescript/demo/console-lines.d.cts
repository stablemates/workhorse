import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";

/** A longer line goes out in parts of this length, so a line without an end cannot fill memory. */
export declare const MAX_LINE_LENGTH: number;

/** A line that starts as a worker record stays whole up to this length. */
export declare const MAX_RECORD_LENGTH: number;

/**
 * Whether `line` has the shape of one worker record of the SDK standard output writer (ADR 0131,
 * section 4.1). This is a shape check, not a full check of the format.
 */
export declare function isWorkerRecord(line: string): boolean;

/**
 * Calls `onLine` for each line of `stream`, without the line end. A longer line comes in parts of
 * `MAX_LINE_LENGTH`, apart from a worker record up to `MAX_RECORD_LENGTH`. `whole` is `true` only for
 * a whole line, not for a part of a line. When `onLine` returns `false`, the reader stops the stream
 * until `output` emits `drain`.
 */
export declare function readLines(
  stream: Readable,
  output: EventEmitter,
  onLine: (line: string, whole: boolean) => boolean,
): void;
