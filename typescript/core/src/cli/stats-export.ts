import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import type { Pool } from "pg";
import { expectOneRow } from "../errors.js";
import { SQL_STATEMENTS } from "../queue/sql-catalogue.generated.js";
import { serializeExport } from "../stats-export/serialize.js";
import type { StatsExportDocument } from "../stats-export/document.js";
import { CliUsageError } from "./arguments.js";

/** The default and the bounds of `--timeout-ms`. */
const STATS_EXPORT_TIMEOUT_DEFAULT_MS = 15_000;
const TIMEOUT_MIN_MS = 1_000;
const TIMEOUT_MAX_MS = 600_000;

/** The flags of `admin stats-export`, as the shared admin parser gives them. */
export interface StatsExportFlags {
  "window-days"?: string;
  grain?: string;
  "pair-limit"?: string;
  "alias-labels"?: boolean;
  "alias-map"?: string;
  "include-error-names"?: boolean;
  "include-error-messages"?: boolean;
  "timeout-ms"?: string;
  output?: string;
}

/** The request after the flag checks. */
export interface StatsExportOptions {
  request: {
    windowDays?: number;
    grain?: "hour" | "day";
    pairLimit?: number;
    includeErrorMessages: boolean;
  };
  aliasLabels: boolean;
  includeErrorNames: boolean;
  timeoutMs: number;
  output?: string;
  aliasMap?: string;
}

function integerFlag(value: string | undefined, flag: string, minimum: number, maximum: number) {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new CliUsageError(`${flag} must be an integer from ${minimum} to ${maximum}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new CliUsageError(`${flag} must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

/**
 * Check the flags before SQL runs.
 *
 * The CLI refuses a value out of range with a usage error, where the dashboard procedure clamps it:
 * the clamp exists for the hosts, which check only types.
 */
export function parseStatsExportFlags(values: StatsExportFlags): StatsExportOptions {
  const grain = values.grain;
  if (grain !== undefined && grain !== "hour" && grain !== "day") {
    throw new CliUsageError("--grain must be hour or day");
  }
  return {
    request: {
      windowDays: integerFlag(
        values["window-days"],
        "--window-days",
        1,
        grain === "day" ? 400 : 90,
      ),
      grain,
      pairLimit: integerFlag(values["pair-limit"], "--pair-limit", 1, 200),
      includeErrorMessages: values["include-error-messages"] ?? false,
    },
    aliasLabels: values["alias-labels"] ?? false,
    includeErrorNames: values["include-error-names"] ?? false,
    timeoutMs:
      integerFlag(values["timeout-ms"], "--timeout-ms", TIMEOUT_MIN_MS, TIMEOUT_MAX_MS) ??
      STATS_EXPORT_TIMEOUT_DEFAULT_MS,
    output: values.output,
    aliasMap: values["alias-map"],
  };
}

/** One file that the command opened, and whether the command created it. */
interface OpenedFile {
  descriptor: number;
  path: string;
  created: boolean;
  stats: BigIntStats;
}

/** The error code of a failed file system call. */
function errorCode(error: unknown): unknown {
  return (error as { code?: unknown }).code;
}

/**
 * Open one destination for writing without truncating it, so that a refused check changes nothing.
 * O_NONBLOCK keeps a FIFO without a reader from blocking the open.
 *
 * The command creates a missing file only with O_CREAT | O_EXCL. Only a file that this open creates
 * counts as created, so the cleanup never removes a file that another writer created. If the
 * exclusive open finds a path, the command opens that path without O_CREAT and never removes it.
 * O_EXCL also refuses a symbolic link, also a link to a missing file. Then the second open fails
 * with ENOENT, and the command refuses the path and creates nothing.
 */
function openDestination(path: string, flag: string): OpenedFile {
  const write = constants.O_WRONLY | constants.O_NONBLOCK;
  let descriptor: number;
  let created = true;
  try {
    descriptor = openSync(path, write | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw new CliUsageError(`${flag} ${path} cannot be opened: ${(error as Error).message}`);
    }
    created = false;
    try {
      descriptor = openSync(path, write);
    } catch (existing) {
      if (errorCode(existing) === "ENOENT" && isSymbolicLink(path)) {
        throw new CliUsageError(
          `${flag} ${path} is a symbolic link to a missing file; give the path of the file`,
        );
      }
      throw new CliUsageError(`${flag} ${path} cannot be opened: ${(existing as Error).message}`);
    }
  }
  return { descriptor, path, created, stats: fstatSync(descriptor, { bigint: true }) };
}

/** Whether `path` names a symbolic link. If the check fails, the path counts as no link. */
function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  } catch {
    return false;
  }
}

/** The stats of an open descriptor of the process, or undefined when it is closed. */
function descriptorStats(descriptor: number): BigIntStats | undefined {
  try {
    return fstatSync(descriptor, { bigint: true });
  } catch {
    return undefined;
  }
}

/**
 * Whether two stats name one file. The stats are bigint stats, because a number cannot hold every
 * inode exactly: inodes 2**53 and 2**53 + 1 are one number.
 */
function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Close one destination. If `remove` is true, also remove a file that the command created, but only
 * while the path still names the file of the open descriptor. If another writer replaced or removed
 * the path, the command keeps the path as it is.
 *
 * A replacement of the path after this check and before the unlink can still remove the file of
 * another writer. The command accepts this, because Node.js cannot remove a file by its descriptor.
 */
function release(file: OpenedFile | undefined, remove: boolean): void {
  if (file === undefined) return;
  try {
    if (remove && file.created && namesDescriptor(file)) unlinkSync(file.path);
  } finally {
    closeSync(file.descriptor);
  }
}

/** Whether the path of `file` is not a link and names the same file as its open descriptor. */
function namesDescriptor(file: OpenedFile): boolean {
  let current: BigIntStats | undefined;
  try {
    current = lstatSync(file.path, { bigint: true, throwIfNoEntry: false });
  } catch {
    return false;
  }
  if (current === undefined || current.isSymbolicLink()) return false;
  return sameFile(current, fstatSync(file.descriptor, { bigint: true }));
}

function writeAll(descriptor: number, text: string): void {
  ftruncateSync(descriptor, 0);
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length)
    offset += writeSync(descriptor, bytes, offset, bytes.length - offset, offset);
}

/** What the command writes to: the export destination and the optional alias map. */
interface Destinations {
  output?: OpenedFile;
  aliasMap?: OpenedFile;
}

/**
 * Open the destinations and check the alias map before any byte is written.
 *
 * The alias map must be a regular file, and its (device, inode) must differ from the `--output`
 * file, from standard output and from standard error. Standard output is checked also when the
 * export goes to `--output`. The check catches a symbolic link, a hard link, `/dev/stdout`, and a
 * shell redirection of standard output or standard error to the same file.
 */
export function openStatsExportDestinations(options: StatsExportOptions): Destinations {
  const destinations: Destinations = {};
  try {
    if (options.output !== undefined) {
      destinations.output = openDestination(options.output, "--output");
      if (!destinations.output.stats.isFile()) {
        throw new CliUsageError(`--output ${options.output} must be a regular file`);
      }
    }
    if (options.aliasMap !== undefined) {
      const path = options.aliasMap;
      // A FIFO, a device or a socket is refused before it is opened. A link resolves to its target.
      const existing = statSync(path, { throwIfNoEntry: false });
      if (existing !== undefined && !existing.isFile()) {
        throw new CliUsageError(`--alias-map ${path} must be a regular file`);
      }
      destinations.aliasMap = openDestination(path, "--alias-map");
      const map = destinations.aliasMap.stats;
      if (!map.isFile()) throw new CliUsageError(`--alias-map ${path} must be a regular file`);
      // Check every destination of the process, whatever the export destination is: the
      // `--output` file, standard output and standard error. A map on standard output is refused
      // also when the export goes to `--output`, because the caller can redirect standard output
      // to a file that it shares.
      const refused: [BigIntStats | undefined, string][] = [
        [destinations.output?.stats, "the export destination"],
        [descriptorStats(1), destinations.output ? "standard output" : "the export destination"],
        [descriptorStats(2), "standard error"],
      ];
      for (const [stats, name] of refused) {
        if (stats !== undefined && sameFile(map, stats)) {
          throw new CliUsageError(
            `--alias-map ${path} is ${name}; write the alias map to another file`,
          );
        }
      }
    }
    return destinations;
  } catch (error) {
    release(destinations.aliasMap, true);
    release(destinations.output, true);
    throw error;
  }
}

// Transaction control of the export read. A statement timeout set with `set_config(..., true)` ends
// with the transaction, so the connection keeps no session state.
const BEGIN_READ_ONLY = "BEGIN READ ONLY";
const SET_STATEMENT_TIMEOUT = "SELECT set_config('statement_timeout', $1, true)";
const COMMIT = "COMMIT";
const ROLLBACK = "ROLLBACK";

/** A statement timeout of the export read. */
export class StatsExportTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(
      `The statistics export exceeded its time bound of ${timeoutMs} ms. ` +
        "Pass a larger --timeout-ms, or a smaller --window-days or --pair-limit.",
    );
    this.name = "StatsExportTimeoutError";
  }
}

/**
 * Read the export document on one connection, in a read-only transaction with its own statement
 * timeout. A bare pool query would run without a timeout.
 */
async function readStatsExport(
  pool: Pool,
  request: StatsExportOptions["request"],
  timeoutMs: number,
): Promise<StatsExportDocument> {
  const client = await pool.connect();
  let failed = false;
  try {
    await client.query(BEGIN_READ_ONLY);
    await client.query(SET_STATEMENT_TIMEOUT, [String(timeoutMs)]);
    const result = await client.query<{ result: StatsExportDocument }>(
      SQL_STATEMENTS["dashboard_stats_export_v1"],
      [JSON.stringify(request)],
    );
    await client.query(COMMIT);
    return expectOneRow(result, "workhorse.dashboard_stats_export_v1").result;
  } catch (error) {
    failed = true;
    await client.query(ROLLBACK).catch(() => undefined);
    if ((error as { code?: unknown }).code === "57014")
      throw new StatsExportTimeoutError(timeoutMs);
    throw error;
  } finally {
    client.release(failed);
  }
}

/** Where the command writes text. */
export interface StatsExportIo {
  out(text: string): void;
  error(text: string): void;
}

/**
 * `workhorse admin stats-export`: read the export once and write `serializeExport` of it.
 *
 * The export goes to `--output` or to standard output. The alias map goes only to `--alias-map`.
 * Without `--alias-map`, the command writes no map and says on standard error that the aliases
 * cannot be reversed. A partial answer exits 0; a statement timeout exits 1.
 */
export async function runStatsExport(
  pool: Pool,
  options: StatsExportOptions,
  destinations: Destinations,
  io: StatsExportIo,
): Promise<void> {
  let written = false;
  try {
    const document = await readStatsExport(pool, options.request, options.timeoutMs);
    const serialized = serializeExport(document, {
      aliasLabels: options.aliasLabels,
      includeErrorNames: options.includeErrorNames,
    });
    if (destinations.output) writeAll(destinations.output.descriptor, serialized.json);
    else io.out(serialized.json);
    if (destinations.aliasMap) {
      writeAll(destinations.aliasMap.descriptor, serialized.aliasMap || "kind,alias,value\r\n");
    } else if (serialized.aliases.length > 0) {
      io.error(
        `Note: the export holds ${serialized.aliases.length} alias(es) and no alias map was ` +
          "written. Pass --alias-map <file> to keep a map; without it the aliases cannot be " +
          "reversed.\n",
      );
    }
    written = true;
  } finally {
    release(destinations.aliasMap, !written);
    release(destinations.output, !written);
  }
}
