import { isIP } from "node:net";
import type { DatabaseUrlSource } from "./arguments.js";
import { hasConnectionOpenMark, markConnectionOpenFailure } from "../connection-open-failure.js";
import { describeDatabaseCause } from "./database-cause.js";

/**
 * Turn a failed connection into the sentence the reader can act on.
 *
 * An unreachable or wrong database URL is the most likely first mistake on a host installing
 * Workhorse, and the top-level handler used to answer it with six frames of `node_modules`
 * internals. The frames say nothing a reader can use: the fault is in the URL, not in the stack,
 * and the stack does not say which of the three sources the URL came from.
 *
 * Only this class is rewritten. Anything unrecognised keeps its stack, because a stack is the right
 * answer for a defect in this project and the wrong answer for a typo in a connection string.
 *
 * The URL itself is never printed. It routinely carries a password, and a CLI that echoes one into
 * a terminal has put it into shell history and CI logs. For an error that the CLI owns, no other
 * text of the URL is printed: not the user, the database name, a host name, an IPv6 zone, or a
 * path. A numeric IP address and a port are printed when the socket error carries them, because
 * they make the sentence actionable and the CLI checks that they are numeric. The native schema
 * runners follow the same rules.
 *
 * An error that the CLI owns has a mark: see {@link markCliFailure}. An error of
 * `workhorse worker` comes from the configuration module of the operator, with its own pools, so
 * it has no mark. The CLI formats such an error with the rules of 1.1.0, in
 * {@link describeModuleFailure}, and its output does not change.
 */

/** Socket and DNS failures: the database was never reached. */
const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);

/** The sentence for a database URL that the driver cannot parse. It quotes no part of the URL. */
export const INVALID_DATABASE_URL =
  "Could not connect to PostgreSQL: the database URL is not valid.";

/**
 * A database URL that the CLI refused before it connected. The message is a fixed sentence, and
 * the error keeps no `cause`, because the driver error can quote the URL or a path in it.
 */
export class DatabaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseUrlError";
  }
}

/** The fixed sentence of each marked error whose message quotes text of the URL, such as a path. */
const fixedSentences = new WeakMap<object, string>();

/**
 * The errors that a command of the CLI gave, where the command uses only the pools that the CLI
 * makes. See {@link markCliFailure}.
 */
const cliFailures = new WeakSet<object>();

/**
 * Record that `error` came from a command that uses only the pools that the CLI makes, and give it
 * back. These commands are `schema`, `admin`, `health`, `tui`, and `dashboard`. The CLI formats a
 * marked error with its own rules. `workhorse worker` runs the code of the operator, so its errors
 * get no mark. The mark does not change the error object.
 */
export function markCliFailure<T>(error: T): T {
  if (error !== null && typeof error === "object") cliFailures.add(error);
  return error;
}

/**
 * Record that `error` came from a connection attempt, and that the CLI prints `sentence` for it,
 * and give the error back. If `error` is not an object, this gives a {@link DatabaseUrlError} with
 * `sentence`, because a value that is not an object cannot carry a mark.
 */
export function markConnectionFailureSentence(error: unknown, sentence: string): unknown {
  if (error === null || typeof error !== "object") return new DatabaseUrlError(sentence);
  fixedSentences.set(error, sentence);
  return markConnectionOpenFailure(error);
}

/** A five-character SQLSTATE. A socket error code starts with `E` and is longer. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/** The code of a Node.js system error, for example `EINVAL`. It holds no text of the URL. */
const SYSTEM_ERROR_CODE = /^E[A-Z0-9_]+$/;

/**
 * The system calls of a socket. An error of one of them, with a code that no rule names, for
 * example `read ECONNABORTED fe80::1%eth0:5432`, can quote the address with the IPv6 zone of the
 * URL, also after the connection opened. The CLI gives a fixed sentence for it.
 */
const SOCKET_SYSCALLS = new Set(["connect", "read", "write", "writev", "shutdown", "getaddrinfo"]);

/**
 * The fixed reason for each SQLSTATE that PostgreSQL sends when it refuses a new connection. The
 * native schema runners use the same sentences. Each SQLSTATE here occurs only at connection
 * startup, so the CLI uses the fixed sentence also when it did not see the attempt start.
 */
const STARTUP_REFUSALS: Readonly<Record<string, string>> = {
  "28P01": "password authentication failed",
  "28000": "the role is not authorized to connect",
  "3D000": "the database does not exist",
  "57P03": "the server does not accept connections now",
};

/**
 * Class 08 (connection exception) after the connection opened. The server sent this text about the
 * session, not about the connection string, so the CLI prints its first line.
 */
function isConnectionException(code: string): boolean {
  return code.startsWith("08");
}

/** Remove the terminal control characters and the line breaks from one line of server text. */
function printableLine(text: string): string {
  return (
    (text.split("\n", 1)[0] ?? "")
      // eslint-disable-next-line no-control-regex -- the class names the characters to remove.
      .replaceAll(/[\u0000-\u001f\u007f-\u009f]/g, "")
      .trim()
  );
}

interface ErrorShape {
  readonly code?: unknown;
  readonly severity?: unknown;
  readonly address?: unknown;
  readonly port?: unknown;
  readonly message?: unknown;
  readonly syscall?: unknown;
  readonly cause?: unknown;
  readonly errors?: unknown;
}

function shapeOf(error: unknown): ErrorShape | undefined {
  return error && typeof error === "object" ? (error as ErrorShape) : undefined;
}

/**
 * The failures a single connection attempt can carry, outermost first.
 *
 * Node's happy-eyeballs dialling reports every attempted address as one `AggregateError`, and a
 * driver may wrap either that or a bare socket error in a `cause`. Walking both means one shape
 * check handles all three rather than only the one a given driver and Node version happened to
 * produce.
 */
function* candidates(error: unknown, seen = new Set<unknown>()): Generator<ErrorShape> {
  if (!error || seen.has(error)) return;
  seen.add(error);
  const shape = shapeOf(error);
  if (!shape) return;
  yield shape;
  if (Array.isArray(shape.errors)) {
    for (const nested of shape.errors) yield* candidates(nested, seen);
  }
  yield* candidates(shape.cause, seen);
}

/**
 * `127.0.0.1:5432` when the failure names a numeric address, otherwise nothing.
 *
 * The text holds only the numeric IP address and the port. An IPv6 zone, such as `%eth0` or
 * `%0000000002`, is left out, because it is text of the URL and the URL can put the password in
 * its place. An IPv6 address has no brackets, as in the native schema runners. A Unix socket path
 * is not an IP address, so it is not printed.
 */
export function numericAddressOf(shape: {
  readonly address?: unknown;
  readonly port?: unknown;
}): string | undefined {
  if (typeof shape.address !== "string") return undefined;
  const separator = shape.address.indexOf("%");
  const ip = separator === -1 ? shape.address : shape.address.slice(0, separator);
  const family = isIP(ip);
  if (family === 0 || (separator !== -1 && family !== 6)) return undefined;
  return typeof shape.port === "number" && Number.isInteger(shape.port)
    ? `${ip}:${shape.port}`
    : ip;
}

/** Where the reader should look, phrased as the thing they would edit. */
function sourceSentence(source: DatabaseUrlSource | undefined): string {
  if (source === undefined) return "";
  const where = source === "--database-url" ? "the --database-url option" : `$${source}`;
  return ` The database URL came from ${where}.`;
}

/**
 * The `Cause:` line of a failed migration step whose cause is not a PostgreSQL error, or
 * `undefined` when the step has no cause.
 *
 * The output of a failed step keeps the step on its first line (SM-2048). A socket error or a closed
 * connection has no SQLSTATE, so `describeDatabaseCause` prints nothing for it, and this line gives
 * its reason. A socket error gets the sentence of `describeDatabaseFailure`. Another cause, for
 * example the `Connection terminated unexpectedly` error of the driver when the server closes the
 * socket, gives the first line of its message. Terminal control characters are removed from it.
 */
export function describeStepCause(
  error: unknown,
  source: DatabaseUrlSource | undefined,
): string | undefined {
  // Only `schema migrate` and `schema contract` give a failed step, and they use a pool that the
  // CLI made.
  const sentence = describeCliFailure(error, source);
  if (sentence !== undefined) return `Cause: ${sentence}\n`;
  const cause = error instanceof Error ? error.cause : undefined;
  if (!(cause instanceof Error)) return undefined;
  const message = printableLine(cause.message);
  return `Cause: ${message === "" ? cause.name : message}\n`;
}

/**
 * The lines after the first line of a failed migration step, or `undefined` when there are none.
 *
 * A step can need a new connection, for example when the server closed the idle connection of the
 * pool. If the server or a proxy refuses that connection, the cause of the step is a startup
 * error, and its message, DETAIL, and HINT can quote the password. So for a cause with the mark of
 * a connection attempt, the `Cause:` line holds the fixed sentence of
 * {@link describeDatabaseFailure}. Another driver error gives the lines of `describeDatabaseCause`.
 */
export function describeStepFailureCause(
  error: unknown,
  source: DatabaseUrlSource | undefined,
): string | undefined {
  if (isConnectionOpenFailure(error)) return describeStepCause(error, source);
  return describeDatabaseCause(error) ?? describeStepCause(error, source);
}

/**
 * One sentence for a connection this CLI could not use, or `undefined` to let the stack through.
 *
 * The caller decides what to do with `undefined`; this function only classifies, so the top-level
 * handler keeps one place that writes to stderr and sets an exit code.
 *
 * An error that the CLI owns gets the rules of {@link describeCliFailure}. Another error, for
 * example an error of the configuration module of `workhorse worker`, gets the rules of 1.1.0 in
 * {@link describeModuleFailure}.
 */
export function describeDatabaseFailure(
  error: unknown,
  source: DatabaseUrlSource | undefined,
): string | undefined {
  return isCliFailure(error)
    ? describeCliFailure(error, source)
    : describeModuleFailure(error, source);
}

/**
 * The sentence of {@link describeDatabaseFailure} for an error that the CLI owns.
 *
 * A sentence never holds text that the server sent before the connection opened, because a server
 * or a proxy can quote the password in a startup error. It holds a fixed reason for the SQLSTATE
 * instead. After the connection opened, a class 08 error keeps the first line of its server text.
 *
 * Each error of a connection attempt that did not open gets a sentence, whatever its code. Such an
 * error can have no code, a code that is not a SQLSTATE, or a system error code that no rule
 * names, and its message can hold the password or a socket path of the URL.
 */
function describeCliFailure(
  error: unknown,
  source: DatabaseUrlSource | undefined,
): string | undefined {
  const where = sourceSentence(source);
  const openFailure = isConnectionOpenFailure(error);
  for (const shape of candidates(error)) {
    if (shape instanceof DatabaseUrlError) return `${shape.message}${where}`;
    const fixed = fixedSentences.get(shape);
    if (fixed !== undefined) return `${fixed}${where}`;
    const code = typeof shape.code === "string" ? shape.code : undefined;
    if (code === undefined) continue;

    const socketError =
      typeof shape.syscall === "string" &&
      SOCKET_SYSCALLS.has(shape.syscall) &&
      SYSTEM_ERROR_CODE.test(code);
    if (UNREACHABLE_CODES.has(code) || socketError) {
      // A host name that did not resolve is text of the URL, so only a socket address shows.
      const at = code === "ENOTFOUND" || code === "EAI_AGAIN" ? undefined : numericAddressOf(shape);
      return `Could not reach PostgreSQL${at ? ` at ${at}` : ""} (${code}).${where}`;
    }
    if (code === "ERR_INVALID_URL") return `${INVALID_DATABASE_URL}${where}`;
    if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
      // The message of this error names the host of the URL.
      return `The TLS certificate of PostgreSQL does not name the host of the database URL (${code}).${where}`;
    }
    if (!SQLSTATE.test(code)) continue;
    const reason = STARTUP_REFUSALS[code];
    if (reason !== undefined) {
      return `PostgreSQL refused the connection: ${reason} (${code}).${where}`;
    }
    if (openFailure) return `PostgreSQL refused the connection.${where}`;
    if (isConnectionException(code)) {
      const message = typeof shape.message === "string" ? printableLine(shape.message) : "";
      return `PostgreSQL refused the connection: ${message || "connection refused"} (${code}).${where}`;
    }
  }
  return openFailure ? `${openFailureSentence(error)}${where}` : undefined;
}

/**
 * The sentence for an error of a connection attempt that no rule above names. It holds only a
 * system error code, because the message of the error can quote the URL or the server text.
 */
function openFailureSentence(error: unknown): string {
  let serverRefused = false;
  for (const shape of candidates(error)) {
    // For example `EINVAL` from `connect` with a socket path that is too long. The syscall rules
    // out a code of the server or the driver that has the form of a system error code.
    if (
      typeof shape.syscall === "string" &&
      typeof shape.code === "string" &&
      SYSTEM_ERROR_CODE.test(shape.code)
    ) {
      return `Could not reach PostgreSQL (${shape.code}).`;
    }
    // The driver gives a `severity` only to an ErrorResponse that the server sent.
    if (typeof shape.severity === "string") serverRefused = true;
  }
  return serverRefused
    ? "PostgreSQL refused the connection."
    : "Could not connect to PostgreSQL: the connection attempt failed.";
}

/** Whether `error`, or an error under it, came from a connection attempt that did not open. */
export function isConnectionOpenFailure(error: unknown): boolean {
  for (const shape of candidates(error)) {
    if (hasConnectionOpenMark(shape)) return true;
  }
  return false;
}

/**
 * Whether the CLI owns `error`: it, or an error under it, has a mark of the CLI, or it is a
 * {@link DatabaseUrlError}. A connection attempt of a pool that the CLI made marks its errors.
 */
function isCliFailure(error: unknown): boolean {
  for (const shape of candidates(error)) {
    if (
      shape instanceof DatabaseUrlError ||
      cliFailures.has(shape) ||
      hasConnectionOpenMark(shape) ||
      fixedSentences.has(shape)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * PostgreSQL answered and refused. Class 08 is connection exception, 28 is authorization, and
 * `3D000` is a database name that does not exist. This is the rule of 1.1.0 for an error that the
 * CLI does not own.
 */
function isRefusalSqlState(code: string): boolean {
  return code.startsWith("08") || code.startsWith("28") || code === "3D000";
}

/** `127.0.0.1:5432` when the failure names an address, as in 1.1.0, otherwise nothing. */
function addressOf(shape: ErrorShape): string | undefined {
  if (typeof shape.address !== "string" || shape.address === "") return undefined;
  return typeof shape.port === "number" ? `${shape.address}:${shape.port}` : shape.address;
}

/**
 * The sentence of {@link describeDatabaseFailure} for an error that the CLI does not own, for
 * example an error of the configuration module of `workhorse worker`.
 *
 * This is the formatter of 1.1.0 with no change. The module of the operator owns its pools and its
 * text, and the CLI gives its errors the same output as before. A test runs this function and the
 * formatter of `main` on the same errors and compares the output.
 */
function describeModuleFailure(
  error: unknown,
  source: DatabaseUrlSource | undefined,
): string | undefined {
  for (const shape of candidates(error)) {
    const code = typeof shape.code === "string" ? shape.code : undefined;
    if (code === undefined) continue;

    if (UNREACHABLE_CODES.has(code)) {
      const at = addressOf(shape);
      return (
        `Could not reach PostgreSQL${at ? ` at ${at}` : ""} (${code}).` + sourceSentence(source)
      );
    }
    if (isRefusalSqlState(code)) {
      const message = typeof shape.message === "string" ? shape.message : "connection refused";
      return `PostgreSQL refused the connection: ${message} (${code}).` + sourceSentence(source);
    }
  }
  return undefined;
}

/**
 * One line for a failure that the CLI shows inside its own output, for example in a frame of
 * `workhorse tui`: the sentence of {@link describeDatabaseFailure}, or else the first line of the
 * message without terminal control characters.
 */
export function describeFailureLine(error: unknown): string {
  // Only the CLI calls this function, for an error of a pool that the CLI made.
  const sentence = describeCliFailure(error, undefined);
  if (sentence !== undefined) return sentence;
  const line = printableLine(error instanceof Error ? error.message : String(error));
  return line === "" ? "unknown error" : line;
}
