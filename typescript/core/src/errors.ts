/**
 * The error vocabulary every Workhorse package shares.
 *
 * Two problems live here. The first is recognition: a caller who wants to handle "anything
 * Workhorse threw" should not have to enumerate sixteen class names, so every error this
 * library throws deliberately extends {@link WorkhorseError}. The second is extraction: a
 * PostgreSQL error reaches us wrapped in whatever the caller's ORM wraps it in, so reading a
 * SQLSTATE or a `DETAIL` payload means walking a chain someone else built.
 *
 * `databaseErrorCode()` and `databaseErrorDetails()` are the only two walkers. They are
 * breadth-first over `cause`, `driverError`, `meta`, and `driverAdapterError`, bounded in both
 * visit count and cycle exposure, because the ORM packages nest those keys in different orders
 * and a cyclic `cause` is a real shape a driver can produce. Prisma 7 hangs its driver adapter's
 * error off `meta.driverAdapterError`, and that error's `cause` carries the SQLSTATE.
 */

import { hasConnectionOpenMark } from "./connection-open-failure.js";

/** Longest wrapper chain either walker inspects before giving up. */
const MAX_ERROR_WRAPPERS = 16;

/** PostgreSQL SQLSTATE: five characters drawn from digits and uppercase letters. */
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

/** Keys an ORM uses to hang the underlying driver error off its own wrapper. */
const WRAPPER_KEYS = ["cause", "driverError", "meta", "driverAdapterError"] as const;

/**
 * Base class for every error Workhorse throws on purpose.
 *
 * Extending this does not change what a caller catches today — each subclass keeps its own name
 * and fields — it only adds one type that `instanceof` can test when the specific class does not
 * matter. Errors that escape from PostgreSQL or from a caller's handler are not converted to this
 * base; they stay whatever they were, so `instanceof WorkhorseError` means "Workhorse decided
 * this", not "this happened during a Workhorse call".
 */
export class WorkhorseError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkhorseError";
  }
}

/** Convert an unknown thrown value to text without throwing on hostile objects or revoked proxies. */
function safeErrorText(error: unknown): string {
  try {
    return String(error);
  } catch {
    return `[unprintable ${typeof error}]`;
  }
}

/** Return `error` when it is safely an Error instance, otherwise a safe string representation. */
export function safeException(error: unknown): Error | string {
  try {
    if (error instanceof Error) return error;
  } catch {
    // A revoked Proxy or hostile prototype trap throws on instanceof.
  }
  return safeErrorText(error);
}

/** Return an error type name without throwing on revoked proxies or hostile `name` getters. */
export function safeErrorType(error: unknown): string {
  let isError = false;
  try {
    isError = error instanceof Error;
  } catch {
    return typeof error;
  }
  if (!isError) return typeof error;
  try {
    const name = (error as Error).name;
    return typeof name === "string" && name.length > 0 ? name : "Error";
  } catch {
    return "Error";
  }
}

/**
 * Visit an error and the errors it wraps, nearest first, at most {@link MAX_ERROR_WRAPPERS}
 * objects. The `seen` set stops a cyclic `cause` from spinning; the queue is breadth-first so a
 * shallow wrapper cannot hide behind a deeply nested one.
 */
function* wrappedErrors(error: unknown): Generator<Record<string, unknown>> {
  const pending: unknown[] = [error];
  const seen = new Set<object>();

  for (let visited = 0; pending.length > 0 && visited < MAX_ERROR_WRAPPERS;) {
    const current = pending.shift();
    if (typeof current !== "object" || current === null || seen.has(current)) continue;
    seen.add(current);
    visited += 1;
    const record = current as Record<string, unknown>;
    yield record;
    for (const key of WRAPPER_KEYS) {
      if (key in record) pending.push(record[key]);
    }
  }
}

/**
 * Read the SQLSTATE PostgreSQL reported, through any ORM wrapper that carried it.
 *
 * The shape check matters as much as the traversal. Prisma reports its own `P2010`-style codes on
 * the same `code` field, and those share the five-character shape, so a caller comparing against a
 * Workhorse SQLSTATE such as `P1001` would otherwise match the wrong error. Prisma keeps the real
 * SQLSTATE on `meta`, which this walker visits, and a nested match wins because a P-code is only
 * returned once nothing else in the chain supplied one.
 *
 * A Prisma 7 driver adapter reports most SQLSTATEs as `originalCode` and has no `code`, so the
 * walker reads `originalCode` only when an object has no `code`.
 */
export function databaseErrorCode(error: unknown): string | undefined {
  let prismaCode: string | undefined;

  for (const wrapper of wrappedErrors(error)) {
    const code = "code" in wrapper ? wrapper.code : wrapper.originalCode;
    if (typeof code !== "string" || !SQLSTATE_PATTERN.test(code)) continue;
    if (/^P\d{4}$/.test(code) && wrapper.meta !== undefined) prismaCode ??= code;
    else return code;
  }

  return prismaCode;
}

/**
 * The SQLSTATE of `error` that the library can translate into an error of Workhorse, or
 * `undefined`.
 *
 * Each translator reads its SQLSTATE here, for example P1007 for {@link fastTierRejection}. If
 * `error`, or an error that it wraps, came from a connection attempt before the connection opened,
 * this gives `undefined`. A proxy can send any SQLSTATE and DETAIL at connection startup, and the
 * DETAIL can quote the password, so the CLI must print its fixed sentence for that error. Only the
 * pools of the CLI mark such errors (see `connection-open-failure.ts`).
 */
export function translatableErrorCode(error: unknown): string | undefined {
  for (const wrapper of wrappedErrors(error)) {
    if (hasConnectionOpenMark(wrapper)) return undefined;
  }
  return databaseErrorCode(error);
}

/**
 * Read every `DETAIL` payload PostgreSQL attached along the wrapper chain, nearest first.
 *
 * Workhorse encodes conflict diagnostics as JSON in `DETAIL`. All of them are returned rather
 * than the nearest one, because the caller validates the parsed shape and an ORM wrapper can
 * carry its own unrelated `detail` string in front of the one PostgreSQL wrote. The caller parses
 * and validates, because only the caller knows which shape it expects, and an unrecognized shape
 * has to degrade to sanitized defaults rather than propagate.
 */
export function databaseErrorDetails(error: unknown): string[] {
  const details: string[] = [];
  for (const wrapper of wrappedErrors(error)) {
    if (typeof wrapper.detail === "string") details.push(wrapper.detail);
  }
  return details;
}

/**
 * Why a runtime refuses to talk to an installed schema.
 *
 * The five codes are the SQL protocol's own vocabulary. `protocol/v1/compatibility.json` is the
 * language-neutral list, and Python's `CompatibilityCode` (`python/src/workhorse/errors.py`) and
 * Go's `CompatibilityCode` (`go/compatibility.go`) spell the same five strings, so a caller that
 * branches on `code` branches the same way in all three languages.
 */
export type SchemaCompatibilityCode =
  | "schema-not-installed"
  | "schema-too-old"
  | "schema-too-new"
  | "client-protocol-too-old"
  | "client-protocol-too-new";

/** The installed schema version a refusal was decided against, and the one this build expects. */
export interface SchemaCompatibilityVersions {
  /** The single `workhorse.schema_version` row, or null when it is absent or ambiguous. */
  readonly installedVersion: number | null;
  /** The schema version this build was compiled against. */
  readonly expectedVersion: number;
}

/**
 * This runtime refuses the installed schema or the client protocol it speaks.
 *
 * The message is the sentence an operator reads; `code` is the same value a Python caller reads
 * from `ProtocolCompatibilityError.code` and a Go caller from `CompatibilityError.Code`. Catch the
 * type to distinguish "Workhorse and this database disagree about versions" from every other
 * startup failure, which stays whatever it was.
 */
export class SchemaCompatibilityError extends WorkhorseError {
  readonly code: SchemaCompatibilityCode;
  readonly installedVersion: number | null;
  readonly expectedVersion: number;

  constructor(
    code: SchemaCompatibilityCode,
    message: string,
    versions: SchemaCompatibilityVersions,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SchemaCompatibilityError";
    this.code = code;
    this.installedVersion = versions.installedVersion;
    this.expectedVersion = versions.expectedVersion;
  }
}

/** A query that must return exactly one row returned none. */
export class MissingRowError extends WorkhorseError {
  constructor(readonly source: string) {
    super(`${source} returned no rows`);
    this.name = "MissingRowError";
  }
}

/**
 * Take the single row a statement is defined to return.
 *
 * Every set-returning function in `sql/schema.sql` that this is used with returns exactly one row,
 * so an empty result means the schema and this client disagree — usually a partial upgrade. The
 * non-null assertion it replaces turned that into a `TypeError` about an undefined property three
 * lines later, naming neither the statement nor the real cause.
 */
export function expectOneRow<TRow>(
  result: { readonly rows: readonly TRow[] },
  source: string,
): TRow {
  const row = result.rows[0];
  if (row === undefined) throw new MissingRowError(source);
  return row;
}

/** AbortSignal reason used when PostgreSQL reports a cancellation request for an owned task. */
export class CancellationRequestedError extends WorkhorseError {
  constructor(readonly taskId: string) {
    super(`Cancellation was requested for task ${taskId}`);
    this.name = "CancellationRequestedError";
  }
}

/** AbortSignal reason used when a task's immutable absolute deadline is reached. */
export class DeadlineExceededError extends WorkhorseError {
  constructor(readonly taskId: string) {
    super(`Deadline was exceeded for task ${taskId}`);
    this.name = "DeadlineExceededError";
  }
}

/** AbortSignal reason used when one logical attempt consumes its active execution budget. */
export class ExecutionTimeoutError extends WorkhorseError {
  constructor(
    readonly taskId: string,
    readonly attempt: number,
  ) {
    super(`Execution timeout was exceeded for task ${taskId} attempt ${attempt}`);
    this.name = "ExecutionTimeoutError";
  }
}

/**
 * A request and a queue's tier disagree. Either a fast-tier queue refused a full-tier feature, or
 * a call that only the fast tier supports named a full-tier queue.
 */
export class FastTierUnsupportedError extends WorkhorseError {
  constructor(
    readonly queue: string,
    readonly feature: string,
    /** The 1-based position of the rejected request in an enqueue batch. */
    readonly ordinal?: number,
  ) {
    super(`Fast-tier queue ${queue} does not support ${feature}`);
    this.name = "FastTierUnsupportedError";
  }
}

/**
 * A task type, queue name or worker name has more UTF-8 bytes than Workhorse accepts (ADR 0133). Workhorse
 * reports `sourceTaskId` for a refused redrive. `kind` identifies the name, and `actualBytes` and
 * `maxBytes` give the UTF-8 size and the limit.
 */
export class NameSizeLimitError extends WorkhorseError {
  constructor(
    readonly kind: "task type" | "queue name" | "worker name",
    readonly actualBytes: number,
    readonly maxBytes: number,
    readonly sourceTaskId?: string,
  ) {
    super(`${kind} must contain at most ${maxBytes} UTF-8 bytes, but it contains ${actualBytes}`);
    this.name = "NameSizeLimitError";
  }
}

/** Translate PostgreSQL's P1007 into {@link FastTierUnsupportedError}, or return null. */
export function fastTierRejection(error: unknown): FastTierUnsupportedError | null {
  if (translatableErrorCode(error) !== "P1007") return null;
  for (const detail of databaseErrorDetails(error)) {
    try {
      const parsed = JSON.parse(detail) as Record<string, unknown>;
      if (typeof parsed.queue !== "string" || typeof parsed.feature !== "string") continue;
      const ordinal = typeof parsed.ordinal === "number" ? parsed.ordinal : undefined;
      return new FastTierUnsupportedError(parsed.queue, parsed.feature, ordinal);
    } catch {
      // PostgreSQL's DETAIL may sit behind an adapter wrapper's own detail string.
    }
  }
  return new FastTierUnsupportedError("unknown", "unknown");
}
