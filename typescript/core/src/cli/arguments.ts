import { parseArgs, type ParseArgsConfig } from "node:util";

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

/**
 * The line that the top-level handler prints for a usage error or a refusal, for example
 * `Error: Unknown command.` No message of the CLI quotes a value now. The line removes the terminal
 * control characters also so, because a later message can quote an option name or a value.
 */
export function usageLine(prefix: "Error" | "Refused", message: string): string {
  // eslint-disable-next-line no-control-regex -- the class names the characters to remove.
  return `${prefix}: ${message.replaceAll(/[\u0000-\u001f\u007f-\u009f]/g, "")}\n`;
}

export interface DatabaseOptions {
  readonly "database-url"?: string;
}

/** Which of the three inputs a database URL came from, named as the reader would set it again. */
export type DatabaseUrlSource = "--database-url" | "WORKHORSE_DATABASE_URL" | "DATABASE_URL";

/**
 * The source the running command resolved its database URL from.
 *
 * A failed connection is reported by the top-level handler, which is far from the resolution and
 * holds no options. One CLI process runs one command, so the last resolution is that command's,
 * and recording it here is what lets the failure name the input the reader would edit rather than
 * leaving them to guess which of the three won.
 */
let lastResolvedSource: DatabaseUrlSource | undefined;

/** The URL {@link resolveDatabaseUrl} returned last, which {@link redactDatabaseUrl} removes. */
const knownUrls = new Set<string>();

/**
 * Record a database URL whose text and password {@link redactDatabaseUrl} removes. The dashboard
 * records each workspace URL, and {@link resolveDatabaseUrl} records the URL it returns.
 */
export function rememberDatabaseUrl(url: string): void {
  if (url.length > 0) knownUrls.add(url);
}

/**
 * `text` without the database URLs the command uses.
 *
 * A server can quote any text in an error it sends after the connection opens, also a connection
 * string that it received. The top-level handler prints such errors, so it replaces each whole URL
 * first. A password alone in server text stays: a password is often an ordinary word, such as the
 * name of the database, and replacing every copy of it would garble the message.
 */
export function redactDatabaseUrl(text: string): string {
  let redacted = text;
  // A longer URL goes first, so a URL that holds another one is replaced whole.
  for (const url of [...knownUrls].toSorted((left, right) => right.length - left.length)) {
    redacted = redacted.replaceAll(url, "[database URL]");
  }
  return redacted;
}

/** The source {@link resolveDatabaseUrl} chose, or `undefined` before any command resolved one. */
export function resolvedDatabaseUrlSource(): DatabaseUrlSource | undefined {
  return lastResolvedSource;
}

/**
 * Parse one command's declared options and replace Node's parser text with stable CLI messages.
 *
 * A message never holds the value of a positional argument or of an option, because the value can
 * be a database URL with its password. It names an option by the start of its name that matches
 * `--?[\w-]+`, and a positional argument by the word `argument`. The native schema runners give
 * the same messages.
 */
export function parseCommandArgs<const T extends ParseArgsConfig>(
  command: string,
  config: T,
): ReturnType<typeof parseArgs<T>> {
  try {
    return parseArgs(config);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
    const message = error instanceof Error ? error.message : String(error);
    const option = message.match(/'(--?[\w-]+)/)?.[1];
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
      throw new CliUsageError(`Unknown ${command} option: ${option ?? "option"}`);
    }
    if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      throw new CliUsageError(option ? `${option} requires a value` : `Invalid ${command} option`);
    }
    if (code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
      throw new CliUsageError(unexpectedArgument(command));
    }
    throw new CliUsageError(`Invalid ${command} arguments`);
  }
}

/**
 * The usage error for a positional argument that `command` does not accept. It does not repeat the
 * argument, because the argument can be a database URL.
 */
export function unexpectedArgument(command: string): string {
  return `Unexpected ${command} argument: argument`;
}

/**
 * The usage error for an unknown command word of `group`, for example `schema`. It does not repeat
 * the word, because the word can be a database URL.
 */
export function unknownCommand(group: string | undefined): string {
  const name = group === undefined ? "workhorse" : `workhorse ${group}`;
  return `Unknown ${group === undefined ? "" : `${group} `}command. Use "${name} --help" for the commands.`;
}

/** Resolve every database-backed command through the packaged CLI's shared precedence order. */
export function resolveDatabaseUrl(options: DatabaseOptions): string {
  if (options["database-url"] !== undefined) {
    if (options["database-url"].length === 0) {
      throw new CliUsageError("--database-url requires a value");
    }
    lastResolvedSource = "--database-url";
    rememberDatabaseUrl(options["database-url"]);
    return options["database-url"];
  }
  // `??` rather than a truthiness chain: WORKHORSE_DATABASE_URL set to an empty string is a
  // deliberate value that wins and then fails the check below, rather than falling through to
  // DATABASE_URL and connecting somewhere the operator did not name.
  const preferred = process.env.WORKHORSE_DATABASE_URL;
  const url = preferred ?? process.env.DATABASE_URL;
  if (!url) {
    throw new CliUsageError(
      "No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL.",
    );
  }
  lastResolvedSource = preferred === undefined ? "DATABASE_URL" : "WORKHORSE_DATABASE_URL";
  rememberDatabaseUrl(url);
  return url;
}
