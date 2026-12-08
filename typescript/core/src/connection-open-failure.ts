/**
 * The errors that a connection attempt gave before the connection opened.
 *
 * Only the pools that the CLI makes mark their errors (see `openDatabasePool`). The text, the
 * SQLSTATE, and the DETAIL of a marked error came from the server or a proxy before the connection
 * opened. A proxy can put any SQLSTATE there, also a code of Workhorse such as P1007, and it can
 * quote the password in the DETAIL. So the library translates no marked error into an error of
 * Workhorse, and the CLI prints a fixed sentence for it. The mark does not change the error object.
 */
const connectionOpenFailures = new WeakSet<object>();

/**
 * Record that `error` came from a connection attempt before the connection opened, and give it
 * back.
 */
export function markConnectionOpenFailure<T>(error: T): T {
  if (error !== null && typeof error === "object") connectionOpenFailures.add(error);
  return error;
}

/** Whether `value` itself has the mark of {@link markConnectionOpenFailure}. */
export function hasConnectionOpenMark(value: unknown): boolean {
  return value !== null && typeof value === "object" && connectionOpenFailures.has(value);
}
