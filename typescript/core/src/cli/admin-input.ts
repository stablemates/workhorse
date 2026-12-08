import { readFile } from "node:fs/promises";
import { SQL_STATEMENTS } from "../queue/sql-catalogue.generated.js";
import type { Json } from "../types.js";
import { CliUsageError } from "./arguments.js";
import { isConnectionOpenFailure } from "./database-failure.js";

/** A UUID in its text form, for example a task id or the record id of a timeline cursor. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The format of each cursor field that PostgreSQL casts to `uuid`. A cast error quotes the value,
 * and an operator can put a database URL in a field by mistake. So the CLI refuses a field in
 * another format with a fixed sentence before the query.
 *
 * The time fields have no check here. PostgreSQL prints a time in the form of the `DateStyle` of
 * the session, and the CLI gives the printed form back. A check of one form refuses a cursor that
 * the CLI printed under another `DateStyle`. {@link checkCursorTime} covers these fields.
 */
const CURSOR_FIELD_FORMATS: Readonly<Record<string, RegExp>> = {
  taskId: UUID_PATTERN,
  recordId: UUID_PATTERN,
};

/** The sentence for a cursor that is not the `nextCursor` of an earlier page. */
function cursorSentence(flag: string): string {
  return `${flag} must be the "nextCursor" object that an earlier page printed`;
}

/** Refuse a cursor whose fields do not have the format of a printed `nextCursor`. */
export function checkCursorFormat(cursor: Readonly<Record<string, string>>, flag: string): void {
  for (const [field, value] of Object.entries(cursor)) {
    const format = CURSOR_FIELD_FORMATS[field];
    if (format !== undefined && !format.test(value)) {
      throw new CliUsageError(cursorSentence(flag));
    }
  }
}

/** The part of a pool that {@link checkCursorTime} uses. */
interface CursorCheckDatabase {
  query(text: string, values: unknown[]): Promise<unknown>;
}

/**
 * Refuse a cursor whose time field PostgreSQL cannot cast, before the query of the command.
 *
 * Each cursor has one time field, and the query of each cursor command casts it to `timestamptz`.
 * If the value is not a time, the cast fails with a SQLSTATE of class 22, for example 22007 or
 * 22008, and the message quotes the value. An operator can put a database URL in the field by
 * mistake. So this function casts the value in a separate query first. If that query fails with
 * class 22, the CLI gives the fixed cursor sentence and not the server text.
 *
 * The server casts the value with the `DateStyle` of the session, so a cursor that the CLI printed
 * under any `DateStyle` passes. The query of the command then runs with the usual error handling,
 * so an error of a data row keeps its own message. An error of the connection attempt keeps its
 * own sentence, because its SQLSTATE does not come from the cursor. If the operator gave no
 * cursor, `time` is `undefined` and this function sends no query.
 */
export async function checkCursorTime(
  database: CursorCheckDatabase,
  flag: string,
  time: string | undefined,
): Promise<void> {
  if (time === undefined) return;
  try {
    await database.query(SQL_STATEMENTS["cast_cursor_time"], [time]);
  } catch (error) {
    if (isConnectionOpenFailure(error) || !isDataException(error)) throw error;
    // oxlint-disable-next-line preserve-caught-error -- the cause quotes the value of the cursor.
    throw new CliUsageError(cursorSentence(flag));
  }
}

/** Whether `error` has a SQLSTATE of class 22 (data exception). */
function isDataException(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { code } = error as { readonly code?: unknown };
  return typeof code === "string" && /^22[0-9A-Z]{3}$/.test(code);
}

/** Preserve PostgreSQL timestamp precision by treating cursor fields as opaque strings. */
export function parseCursor<const K extends string>(
  value: string | undefined,
  fields: readonly K[],
): Record<K, string> | undefined {
  if (value === undefined) return undefined;
  const malformed = new CliUsageError(
    `--cursor must be a JSON nextCursor object with non-empty string fields: ${fields.join(", ")}`,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw malformed;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw malformed;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).length !== fields.length) throw malformed;
  for (const field of fields) {
    if (typeof record[field] !== "string" || record[field] === "") throw malformed;
  }
  checkCursorFormat(record as Record<string, string>, "--cursor");
  return record as Record<K, string>;
}

/** Reject ambiguous local timestamps so scripts select the same interval on every host. */
export function parseDateRange(
  after: string | undefined,
  before: string | undefined,
  prefix: "created" | "finished",
): [Date | undefined, Date | undefined] {
  const parse = (value: string | undefined, suffix: string): Date | undefined => {
    if (value === undefined) return undefined;
    const date = new Date(value);
    if (
      !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ||
      !Number.isFinite(date.getTime())
    ) {
      throw new CliUsageError(`--${prefix}-${suffix} must be an ISO timestamp with a timezone`);
    }
    return date;
  };
  const lower = parse(after, "after");
  const upper = parse(before, "before");
  if (lower !== undefined && upper !== undefined && lower >= upper) {
    throw new CliUsageError(`--${prefix}-after must be earlier than --${prefix}-before`);
  }
  return [lower, upper];
}

export async function readDeliveryPayload(
  json: string | undefined,
  file: string | undefined,
): Promise<Json> {
  if ((json === undefined) === (file === undefined)) {
    throw new CliUsageError("Supply exactly one of --payload-json <json> or --payload-file <path>");
  }
  let source = json;
  if (file !== undefined) {
    try {
      source = await readFile(file, "utf8");
    } catch {
      throw new CliUsageError("Could not read --payload-file");
    }
  }
  try {
    return JSON.parse(source!, (_key, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new TypeError("Non-finite JSON number");
      }
      return value;
    }) as Json;
  } catch {
    throw new CliUsageError("Delivery payload must be valid JSON");
  }
}

export function continuationHint(cursor: object | null): string {
  return cursor === null
    ? ""
    : `Next cursor (pass as --cursor with the same filters): ${JSON.stringify(cursor)}\n`;
}
