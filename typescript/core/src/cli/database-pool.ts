import { Client, Pool } from "pg";
import { markConnectionOpenFailure } from "../connection-open-failure.js";
import {
  DatabaseUrlError,
  INVALID_DATABASE_URL,
  markConnectionFailureSentence,
} from "./database-failure.js";

/**
 * Open the connection pool of a CLI command, so that no failure of the URL or of the connection
 * startup prints text of the URL.
 *
 * The driver parses the URL when the pool makes its first client. A URL that it cannot parse then
 * fails with a stack, a missing `sslrootcert` file fails with its path, and a port that is not a
 * number stops the process with no message. This function parses the URL first, and gives a
 * {@link DatabaseUrlError} with a fixed sentence for each of these failures.
 *
 * Each client of the pool marks an error of its connection attempt with
 * {@link markConnectionOpenFailure}. The top-level handler then prints a fixed sentence and not
 * the text that the server or a proxy sent before the connection opened. The mark does not change
 * the error object.
 */
export function openDatabasePool(url: string): Pool {
  checkDatabaseUrl(url);
  return new Pool({ connectionString: url, Client: MarkingClient });
}

type ConnectCallback = ((error: Error) => void) | ((error: null, client: Client) => void);

/**
 * A client that marks each error of its connection attempt as a failure before the open.
 *
 * The constructor reads the TLS files that the URL names. The pool makes a client each time it
 * needs a new connection, so a file that was removed after {@link checkDatabaseUrl} makes a later
 * construction fail with an error that quotes the path. The pool makes the client inside
 * `connect` and inside a callback of `process.nextTick`, where an error of the constructor stops
 * the process. So this class makes a client that does not connect, and its `connect` gives the
 * error of the constructor. The mark of {@link markConnectionFailureSentence} gives the CLI a
 * fixed sentence for it.
 */
class MarkingClient extends Client {
  /** The error of the constructor of `Client`, which `connect` gives in place of a connection. */
  readonly #constructionError: { readonly error: unknown } | undefined;

  constructor(config?: ConstructorParameters<typeof Client>[0]) {
    let constructionError: { readonly error: unknown } | undefined;
    try {
      super(config);
    } catch (error) {
      constructionError = {
        error: markConnectionFailureSentence(error, urlFailureSentence(error)),
      };
      // The first call did not make the object, so this call is the only one that does. The
      // empty configuration reads no file, and `connect` below never uses it.
      super({});
    }
    this.#constructionError = constructionError;
  }

  override connect(): Promise<Client>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<Client> | void {
    if (this.#constructionError !== undefined) {
      const { error } = this.#constructionError;
      if (callback === undefined) return Promise.reject(error);
      process.nextTick(() => (callback as (failure: unknown) => void)(error));
      return;
    }
    if (callback === undefined) {
      return super.connect().catch((error: unknown) => {
        throw markConnectionOpenFailure(error);
      });
    }
    const report = callback as (error: Error | null, client?: Client) => void;
    super.connect((error: Error | null, client?: Client) => {
      report(error ? markConnectionOpenFailure(error) : null, client);
    });
  }
}

/** The sentence for a file that the URL names and that the CLI could not read. */
function unreadableFile(code: string): string {
  return `Could not connect to PostgreSQL: could not read a file that the database URL names (${code}).`;
}

/**
 * The fixed sentence for an error of the driver while it parsed the URL. The driver error can
 * quote the URL or a path in it, so the sentence holds only a system error code.
 */
function urlFailureSentence(error: unknown): string {
  const code =
    error && typeof error === "object" && "syscall" in error && "code" in error
      ? String(error.code)
      : undefined;
  return code !== undefined && /^E[A-Z]+$/.test(code) ? unreadableFile(code) : INVALID_DATABASE_URL;
}

/**
 * The {@link DatabaseUrlError} for an error of the driver while it parsed the URL. The CLI makes
 * this check before it gives the pool to other code, so the error keeps no `cause`.
 */
function databaseUrlError(error: unknown): DatabaseUrlError {
  return new DatabaseUrlError(urlFailureSentence(error));
}

/** Parse `url` as the driver does, and throw a {@link DatabaseUrlError} if it is not valid. */
function checkDatabaseUrl(url: string): void {
  let client: Client;
  try {
    // The constructor parses the URL and reads its TLS files. It does not connect.
    client = new Client({ connectionString: url });
  } catch (error) {
    throw databaseUrlError(error);
  }
  const { host, port } = client;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new DatabaseUrlError(INVALID_DATABASE_URL);
  }
  // A NUL in the host makes the socket layer fail with no settled promise, and the process then
  // stops with exit code 13 and a warning.
  if (typeof host === "string" && host.includes("\0")) {
    throw new DatabaseUrlError(INVALID_DATABASE_URL);
  }
}
