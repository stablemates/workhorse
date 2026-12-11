import { randomUUID } from "node:crypto";
import readline from "node:readline/promises";
import { MAX_DEPENDENCY_DRIFT_LIMIT, PurgeIdempotencyConflictError } from "../admin.js";
import { FastTierUnsupportedError } from "../errors.js";
import type { QueueTier } from "../queue/queue-administration.js";
import {
  MAX_EXTERNAL_WAIT_LIST_SIZE,
  MAX_TASK_QUERY_PAGE_SIZE,
  MAX_REDRIVE_BATCH_SIZE,
} from "../types.js";
import type { DeadLetterFilter, TaskListQuery, TaskState } from "../types.js";
import type { ExternalWaitCursor } from "../queue/external-waits.js";
import { MAX_TASK_GROUP_PAGE_SIZE, type TaskGroupState } from "../queue/task-groups.js";
import {
  CliUsageError,
  parseCommandArgs,
  resolveDatabaseUrl,
  unexpectedArgument,
  unknownCommand,
} from "./arguments.js";
import { openDatabasePool } from "./database-pool.js";
import {
  AdminSafetyError,
  WorkhorseAdminClient,
  type ConfirmedEnvironment,
} from "./admin-client.js";
import {
  CHECKPOINTS_TABLE_HEADERS,
  EXTERNAL_WAITS_TABLE_HEADERS,
  FAILURES_TABLE_HEADERS,
  TASKS_TABLE_HEADERS,
  TASK_GROUPS_TABLE_HEADERS,
  TASK_GROUP_EVENTS_TABLE_HEADERS,
  TASK_GROUP_MEMBERS_TABLE_HEADERS,
  QUEUES_TABLE_HEADERS,
  SCHEDULES_TABLE_HEADERS,
  TIMELINE_TABLE_HEADERS,
  WAITS_TABLE_HEADERS,
  WORKERS_TABLE_HEADERS,
  checkpointDetailLines,
  checkpointsTableRows,
  externalWaitsTableRows,
  failuresTableRows,
  formatTable,
  taskDetailLines,
  taskGroupDetailLines,
  taskGroupEventsTableRows,
  taskGroupMembersTableRows,
  taskGroupsTableRows,
  tasksTableRows,
  maintenanceLines,
  queuesTableRows,
  schedulesTableRows,
  timelineTableRows,
  toAdminJson,
  waitDetailLines,
  waitsTableRows,
  workersTableRows,
} from "./admin-format.js";
import {
  checkCursorFormat,
  checkCursorTime,
  continuationHint,
  parseCursor,
  parseDateRange,
  readDeliveryPayload,
  UUID_PATTERN,
} from "./admin-input.js";
import {
  validateExternalWaitDeliveryRequest,
  validateExternalWaitName,
  encodeExternalWaitValue,
} from "../queue/external-waits.js";
import { ADMIN_COMMANDS, CLI_OPTIONS } from "./surface.js";
import {
  StatsExportTimeoutError,
  openStatsExportDestinations,
  parseStatsExportFlags,
  runStatsExport,
} from "./stats-export.js";
import { StatsExportTooLargeError } from "../stats-export/serialize.js";

const ADMIN_HELP = `Usage: workhorse admin <command> [options]

Inspection commands (safe, read-only):
  tasks         List tasks newest-first with lifecycle filters.
  task <id>     Show one task snapshot.
  timeline <id>
               Show one task's merged event and attempt timeline.
  checkpoints <task-id>
               List one task's restart-boundary checkpoints, or one of them with --name.
  waits <task-id>
               List one task's durable timer waits, or one of them with --name.
  external-waits
               List every pending human decision and signal wait across the fleet.
  failures     List terminal failures (dead letters).
  queues       List per-queue dispatch pressure, pause state, tier, and history settings.
  schedules    List enabled recurring schedules.
  workers      List durable worker registrations.
  maintenance  Show the maintenance and retention policies with provenance.
  task-groups  List task groups newest-first, optionally in one --state.
  task-group <group-id>
               Show one task group with its counts, one page of member tasks, and its
               newest 100 events.
  stats-export Write the statistics export: the rolling statistics, the current settings and
               the source of each setting as one JSON document, for analysis outside Workhorse.

Guarded commands (mutate; require --env and confirmation):
  cancel <task-id>     Request cooperative cancellation of one task.
  redrive <task-id>    Redrive one terminal failure as a new task.
  redrive-many       Recover one oldest-first page of failures; --dry-run previews without writes.
  signal <task-id>    Deliver JSON to the signal wait selected by --name.
  complete-human <task-id>
                     Answer the human decision selected by --name.
  pause <queue>       Pause claiming for one queue.
  resume <queue>      Resume claiming for one queue.
  purge <queue>       Delete one queue's non-active tasks.
  set-tier <queue>    Move one queue to the fast or full tier selected by --tier.
  set-history <queue>
                      Choose the history a fast-tier queue writes.
  pause-worker <worker-id>
                      Stop one registered worker from claiming.
  resume-worker <worker-id>
                      Let one registered worker claim again.
  repair-dependencies
                      Recount blocked dependents whose prerequisite counter drifted from their
                      edges; --dry-run lists the drift and each planned action without writes.
  cancel-task-group <group-id>
                      Seal one task group and cancel its member tasks that are not terminal.

Common options:
  --database-url <url>  Database URL. This takes precedence over all other sources.
  --json                Emit machine-readable JSON instead of tables.
  --help, -h            Show help for a command.

Guarded-command options:
  --env <database>   Required. Must equal the connected database's own name.
  --yes              Skip the interactive confirmation prompt.
  --actor <name>     Attribution recorded for the mutation (default: workhorse-admin).
  --reason <text>    Reason recorded for the mutation. Required for every guarded command except
                     cancel, signal, complete-human, and set-history, which records no reason.
                     cancel-task-group requires it.
  --request-id <id>  Request identity recorded with the mutation (default: a random UUID).
                     Redrive and purge additionally use it for idempotency. Required explicitly
                     for redrive-many execution, signal, and complete-human; reuse on retries.
  --dry-run         Preview redrive-many or repair-dependencies without --env or confirmation.
                     A redrive-many preview still requires --reason.
  --payload-json <json>
                     Signal or human decision value, including JSON null, false, and scalar values.
  --payload-file <path>
                     Read the delivery value from a JSON file instead of --payload-json.
  --tier <fast|full> Target tier for set-tier. The database refuses a queue with live tasks, and
                     refuses fast for a queue with a concurrency or rate-limit policy.
  --record-attempts <on|off>, --record-claims <on|off>
                     History for set-history: attempt rows and claimed events. An omitted flag
                     keeps its setting. A full-tier queue records both regardless.

Listing options:
  --queue <name>     Filter by queue.
  --type <type>      Filter by task type.
  --state <state>    Filter tasks by lifecycle state; repeatable or comma-separated. For
                     task-groups, one of open, sealed, or finished.
  --limit <count>    Page size, at most 1000 for tasks, timeline, failures, and redrive-many.
                     repair-dependencies examines at most 1000 rows by default and 100000 at most.
                     task-groups shows 50 groups by default and 100 at most. task-group shows
                     100 member tasks by default and 1000 at most.
  --page <number>    Show this task-groups page, from 1 through 1000. Read the next page when
                     the JSON "hasMore" is true.

Statistics export options (stats-export; the output is JSON with or without --json):
  --window-days <n>  Days of statistics: 1 to 90 for hour grain, 1 to 400 for day grain (default 7).
  --grain <hour|day> Bucket size of the stats table (default hour).
  --pair-limit <n>   (queue, task type) pairs kept by name, 1 to 200 (default 50).
  --alias-labels     Replace queue, task type, budget, and namespace names with aliases.
  --include-error-names
                     Keep application error names. By default they become AppError<n>.
  --include-error-messages
                     Add error messages. Workhorse does not clean them.
  --alias-map <file> Write the alias map to this regular file. It must not be the export file,
                     standard output, or standard error. Without it, no map is written.
  --timeout-ms <n>   Statement timeout of the read, 1000 to 600000 (default 15000).
  --output <file>    Write the export to this file instead of standard output. --output and
                     --alias-map refuse a symbolic link to a missing file and create no file.
  --after <position> Show the task-group member tasks after this position, the JSON "nextAfter".
  --search <text>    Show the task-groups whose name or ID contains this text, without regard to
                     case. * matches any text. At most 200 characters.
  --cursor <json>   Continue tasks, timeline, failures, or redrive-many from its own nextCursor.
                     Keep filters unchanged; failure listings descend and bulk recovery ascends.
  --created-after <timestamp>, --created-before <timestamp>
                     Filter tasks by creation time (inclusive lower, exclusive upper bound).
  --finished-after <timestamp>, --finished-before <timestamp>
                     Filter failures or redrive-many by finish time (same bounds).
                     Timestamps must include a timezone.
  --tag <tag>       Require every supplied tag on failures or redrive-many; repeatable.
  --error-name <name>
                     Filter failures or redrive-many by the exact error name.
  --namespace <ns>   Filter schedules by namespace; repeatable or comma-separated.
  --name <name>      Show one named checkpoint or wait instead of the list.
  --human-cursor <json>
                     Continue external-waits from a printed human "nextCursor" object.
  --signal-cursor <json>
                     Continue external-waits from a printed signal "nextCursor" object.

The fallback database URL order is WORKHORSE_DATABASE_URL, then DATABASE_URL. Guarded commands
exit 1 when they refuse or when the target does not exist; malformed usage exits 64.
`;

const TASK_STATES: readonly TaskState[] = [
  "blocked",
  "scheduled",
  "ready",
  "active",
  "succeeded",
  "failed",
  "canceled",
];

// Derived rather than restated, so removing or renaming a subcommand in `surface.ts` stops this
// dispatch from accepting it and `api/cli.txt` cannot describe a command that no longer runs.
const READ_COMMANDS = new Set<string>(
  ADMIN_COMMANDS.filter((entry) => !entry.mutates).map((entry) => entry.name),
);
const MUTATION_COMMANDS = new Set<string>(
  ADMIN_COMMANDS.filter((entry) => entry.mutates).map((entry) => entry.name),
);

interface AdminIo {
  out(text: string): void;
  error(text: string): void;
  /** Interactive confirmation. Returns the operator's exact answer, or null when not a TTY. */
  confirm(question: string): Promise<string | null>;
}

function defaultIo(): AdminIo {
  return {
    out: (text) => process.stdout.write(text),
    error: (text) => process.stderr.write(text),
    confirm: async (question) => {
      if (!process.stdin.isTTY || !process.stderr.isTTY) return null;
      const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await prompt.question(question);
      } finally {
        prompt.close();
      }
    },
  };
}

function parsePositiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new CliUsageError(`${flag} must be a positive safe integer`);
  }
  return parsed;
}

function splitRepeatable(values: readonly string[] | undefined): string[] {
  return (values ?? []).flatMap((value) => value.split(",")).filter((value) => value.length > 0);
}

function parseStates(values: readonly string[] | undefined): TaskState[] | undefined {
  const states = splitRepeatable(values);
  if (states.length === 0) return undefined;
  for (const state of states) {
    if (!TASK_STATES.includes(state as TaskState)) {
      throw new CliUsageError(`Unknown task state. Known states: ${TASK_STATES.join(", ")}`);
    }
  }
  return [...new Set(states)] as TaskState[];
}

/**
 * Read back the opaque continuation an earlier `--json` page printed.
 *
 * The cursor is the dashboard's own {@link ExternalWaitCursor}, so it round-trips as the exact
 * JSON object the previous page emitted rather than a CLI-private encoding.
 */
function parseExternalWaitCursor(
  value: string | undefined,
  flag: string,
): ExternalWaitCursor | undefined {
  if (value === undefined) return undefined;
  const malformed = new CliUsageError(
    `${flag} must be a JSON "nextCursor" object with string createdAt, taskId, and name fields`,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw malformed;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw malformed;
  const cursor = parsed as Record<string, unknown>;
  const fields = ["createdAt", "taskId", "name"] as const;
  if (Object.keys(cursor).length !== fields.length) throw malformed;
  for (const field of fields) {
    if (typeof cursor[field] !== "string" || cursor[field] === "") throw malformed;
  }
  checkCursorFormat(cursor as Record<string, string>, flag);
  return cursor as unknown as ExternalWaitCursor;
}

function parseTier(value: string | undefined): QueueTier {
  if (value === undefined) throw new CliUsageError("admin set-tier requires --tier <fast|full>");
  if (value !== "fast" && value !== "full") {
    throw new CliUsageError("--tier must be fast or full");
  }
  return value;
}

function parseSwitch(value: string | undefined, flag: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === "on") return true;
  if (value === "off") return false;
  throw new CliUsageError(`${flag} must be on or off`);
}

/**
 * States why the database refused a tier change. The generic fast-tier message names the queue as
 * fast-tier, which is wrong for a full-tier queue and drops the live-task cause.
 */
function tierRefusal(error: FastTierUnsupportedError, tier: QueueTier): string {
  if (error.feature === "tier change") {
    return "The queue has live tasks, so its tier cannot change.";
  }
  return `The queue cannot move to the ${tier} tier: the fast tier does not support ${printableFeature(error)}.`;
}

/**
 * The feature that a fast-tier queue does not support, as the database named it. It is a fixed
 * name, such as `tier change`, so the CLI prints it without control characters.
 */
function printableFeature(error: FastTierUnsupportedError): string {
  // eslint-disable-next-line no-control-regex -- the class names the characters to remove.
  return error.feature.replaceAll(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/**
 * The text of an admin refusal. A message of the library can quote a queue name or a request id
 * that the operator gave, so the CLI writes its own sentence for each of these errors.
 */
function refusalMessage(
  error: AdminSafetyError | PurgeIdempotencyConflictError | FastTierUnsupportedError,
): string {
  if (error instanceof PurgeIdempotencyConflictError) {
    return (
      "An earlier purge of the queue used this request id with different fields: " +
      `${error.details.conflictingFields.map(printableField).join(", ")}.`
    );
  }
  if (error instanceof FastTierUnsupportedError) {
    return `The fast tier does not support ${printableFeature(error)}.`;
  }
  return error.message;
}

/** A field name of a purge conflict, which the database gives, without control characters. */
function printableField(field: string): string {
  // eslint-disable-next-line no-control-regex -- the class names the characters to remove.
  return field.replaceAll(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** The largest page `dashboard_task_groups_v1` returns, and the largest page number it accepts. */
const MAX_TASK_GROUP_LIST_PAGE_SIZE = 100;
const MAX_TASK_GROUP_LIST_PAGE = 1_000;

const TASK_GROUP_STATES: readonly TaskGroupState[] = ["open", "sealed", "finished"];

/** `dashboard_task_groups_v1` selects one state or every state, so the filter takes one value. */
function parseTaskGroupState(values: readonly string[] | undefined): TaskGroupState | undefined {
  const states = [...new Set(splitRepeatable(values))];
  if (states.length === 0) return undefined;
  if (states.length > 1) {
    throw new CliUsageError("admin task-groups accepts one --state: open, sealed, or finished");
  }
  const state = states[0] as TaskGroupState;
  if (!TASK_GROUP_STATES.includes(state)) {
    throw new CliUsageError(
      `Unknown task group state. Known states: ${TASK_GROUP_STATES.join(", ")}`,
    );
  }
  return state;
}

function parseTaskGroupPage(value: string): number {
  const page = parsePositiveInteger(value, "--page");
  if (page > MAX_TASK_GROUP_LIST_PAGE) {
    throw new CliUsageError(`--page must be at most ${MAX_TASK_GROUP_LIST_PAGE}`);
  }
  return page;
}

/**
 * The group list search, as the dashboard sends it. The length counts code points before the
 * trim, and the trim removes the space characters that `dashboard_task_groups_v1` removes. An
 * empty search selects every group.
 */
function parseTaskGroupSearch(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if ([...value].length > MAX_TASK_GROUP_SEARCH_LENGTH) {
    throw new CliUsageError(
      `--search must have at most ${MAX_TASK_GROUP_SEARCH_LENGTH} characters`,
    );
  }
  return value.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "") || undefined;
}

/** The dashboard accepts a group list search of at most 200 code points. */
const MAX_TASK_GROUP_SEARCH_LENGTH = 200;

/** A member position is a PostgreSQL `integer`, so a larger value is a usage error. */
const MAX_TASK_GROUP_POSITION = 2_147_483_647;

function parseAfter(value: string): number {
  const after = Number(value);
  if (!/^\d+$/.test(value) || after > MAX_TASK_GROUP_POSITION) {
    throw new CliUsageError(`--after must be an integer from 0 through ${MAX_TASK_GROUP_POSITION}`);
  }
  return after;
}

/**
 * The other UUID spellings that PostgreSQL's uuid input accepts: upper case, braces around the
 * digits, no hyphens, or a hyphen after any group of four digits. 1.1.0 passed them to the cast.
 */
const POSTGRES_UUID_INPUT =
  /^(?:\{[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}\}|[0-9a-f]{4}(?:-?[0-9a-f]{4}){7})$/iu;

/**
 * The canonical lower-case form of a UUID in any spelling that PostgreSQL accepts, or undefined.
 * The canonical form goes on, so a cursor that a command builds from the id parses again.
 */
export function canonicalUuid(id: string): string | undefined {
  if (!UUID_PATTERN.test(id) && !POSTGRES_UUID_INPUT.test(id)) return undefined;
  const digits = id.replaceAll(/[{}-]/gu, "").toLowerCase();
  return [
    digits.slice(0, 8),
    digits.slice(8, 12),
    digits.slice(12, 16),
    digits.slice(16, 20),
    digits.slice(20),
  ].join("-");
}

/**
 * A malformed group id or task id is a usage error, not a PostgreSQL cast failure. The cast
 * failure quotes the value, and the value can be a database URL by mistake.
 */
function requireUuid(
  positionals: readonly string[],
  command: string,
  name: "group-id" | "task-id",
): string {
  const id = requirePositional(positionals, command, name);
  const canonical = canonicalUuid(id);
  if (canonical === undefined) {
    throw new CliUsageError(`admin ${command} requires a UUID <${name}>`);
  }
  return canonical;
}

function requirePositional(positionals: readonly string[], command: string, name: string): string {
  const target = positionals[0];
  if (target === undefined) throw new CliUsageError(`admin ${command} requires a <${name}>`);
  if (positionals.length > 1) {
    throw new CliUsageError(unexpectedArgument(`admin ${command}`));
  }
  return target;
}

/**
 * The shared confirmation gate for guarded commands.
 *
 * The environment check runs inside the client; this adds the human confirmation: the operator
 * either passed --yes or retypes the target identifier at an interactive prompt.
 */
async function confirmMutation(
  client: WorkhorseAdminClient,
  io: AdminIo,
  options: { env?: string; yes?: boolean },
  action: string,
  target: string,
): Promise<ConfirmedEnvironment | null> {
  if (options.env === undefined) {
    throw new CliUsageError(
      `admin ${action} requires --env <database> naming the target database explicitly`,
    );
  }
  const environment = await client.confirmEnvironment(options.env);
  if (options.yes) return environment;
  const answer = await io.confirm(
    `About to ${action} "${target}" in database "${environment.database}". ` +
      `Type "${target}" to confirm: `,
  );
  if (answer === null) {
    throw new CliUsageError(`admin ${action} requires --yes when not running interactively`);
  }
  if (answer.trim() !== target) {
    io.error("Confirmation did not match; nothing was changed.\n");
    process.exitCode = 1;
    return null;
  }
  return environment;
}

export async function runAdminCommand(
  args: readonly string[],
  io: AdminIo = defaultIo(),
): Promise<void> {
  const command = args[0];
  if (!command || command === "--help" || command === "-h" || command === "help") {
    io.out(ADMIN_HELP);
    return;
  }
  if (!READ_COMMANDS.has(command) && !MUTATION_COMMANDS.has(command)) {
    throw new CliUsageError(unknownCommand("admin"));
  }
  const { values, positionals } = parseCommandArgs(`admin ${command}`, {
    args: args.slice(1),
    options: CLI_OPTIONS.admin,
    strict: true,
    allowPositionals: true,
  });
  if (values.help) {
    io.out(ADMIN_HELP);
    return;
  }
  // Never silently ignore a preview, mutation, or selection flag on an unsupported command.
  const mutationCommands = [...MUTATION_COMMANDS];
  const scopedOptions: Record<string, readonly string[]> = {
    env: mutationCommands,
    yes: mutationCommands,
    actor: mutationCommands.filter((entry) => entry !== "set-history"),
    reason: mutationCommands.filter(
      (entry) => entry !== "signal" && entry !== "complete-human" && entry !== "set-history",
    ),
    "request-id": mutationCommands.filter(
      (entry) => entry !== "cancel" && entry !== "set-tier" && entry !== "set-history",
    ),
    cursor: ["tasks", "timeline", "failures", "redrive-many"],
    "created-after": ["tasks"],
    "created-before": ["tasks"],
    "finished-after": ["failures", "redrive-many"],
    "finished-before": ["failures", "redrive-many"],
    tag: ["failures", "redrive-many"],
    "error-name": ["failures", "redrive-many"],
    "dry-run": ["redrive-many", "repair-dependencies"],
    "payload-json": ["signal", "complete-human"],
    "payload-file": ["signal", "complete-human"],
    state: ["tasks", "task-groups"],
    page: ["task-groups"],
    search: ["task-groups"],
    after: ["task-group"],
    namespace: ["schedules"],
    limit: [
      "tasks",
      "timeline",
      "failures",
      "redrive-many",
      "external-waits",
      "repair-dependencies",
      "task-groups",
      "task-group",
    ],
    queue: ["tasks", "failures", "redrive-many"],
    type: ["tasks", "failures", "redrive-many"],
    name: ["checkpoints", "waits", "signal", "complete-human"],
    "human-cursor": ["external-waits"],
    "signal-cursor": ["external-waits"],
    tier: ["set-tier"],
    "record-attempts": ["set-history"],
    "record-claims": ["set-history"],
    "window-days": ["stats-export"],
    grain: ["stats-export"],
    "pair-limit": ["stats-export"],
    "alias-labels": ["stats-export"],
    "alias-map": ["stats-export"],
    "include-error-names": ["stats-export"],
    "include-error-messages": ["stats-export"],
    "timeout-ms": ["stats-export"],
    output: ["stats-export"],
  };
  for (const [flag, commands] of Object.entries(scopedOptions)) {
    if (values[flag as keyof typeof values] !== undefined && !commands.includes(command)) {
      throw new CliUsageError(`admin ${command} does not support --${flag}`);
    }
  }
  const definition = ADMIN_COMMANDS.find((entry) => entry.name === command)!;
  if (definition.positionals.length === 0 && positionals.length > 0) {
    throw new CliUsageError(unexpectedArgument(`admin ${command}`));
  }
  const limit =
    values.limit === undefined ? undefined : parsePositiveInteger(values.limit, "--limit");
  const maximum =
    command === "external-waits"
      ? MAX_EXTERNAL_WAIT_LIST_SIZE
      : command === "redrive-many"
        ? MAX_REDRIVE_BATCH_SIZE
        : command === "repair-dependencies"
          ? MAX_DEPENDENCY_DRIFT_LIMIT
          : command === "task-groups"
            ? MAX_TASK_GROUP_LIST_PAGE_SIZE
            : command === "task-group"
              ? MAX_TASK_GROUP_PAGE_SIZE
              : MAX_TASK_QUERY_PAGE_SIZE;
  if (limit !== undefined && limit > maximum) {
    throw new CliUsageError(`admin ${command} --limit must be at most ${maximum}`);
  }
  const [createdAfter, createdBefore] = parseDateRange(
    values["created-after"],
    values["created-before"],
    "created",
  );
  const [finishedAfter, finishedBefore] = parseDateRange(
    values["finished-after"],
    values["finished-before"],
    "finished",
  );
  const failureFilter: DeadLetterFilter = {
    queue: values.queue,
    type: values.type,
    tags: values.tag,
    errorName: values["error-name"],
    finishedAfter,
    finishedBefore,
  };
  if (command === "stats-export") {
    // A read-only command: no target check, confirmation, or audit flags.
    for (const flag of ["env", "yes", "actor", "reason", "request-id"] as const) {
      if (values[flag] !== undefined) {
        throw new CliUsageError(`admin ${command} does not support --${flag}`);
      }
    }
    const options = parseStatsExportFlags(values);
    // The pool opens before the files, because openDatabasePool can refuse the URL. Then a refused
    // URL leaves no file and no open descriptor. The pool connects only when the export reads, and
    // the command borrows one connection of it.
    const exportPool = openDatabasePool(resolveDatabaseUrl(values));
    try {
      const destinations = openStatsExportDestinations(options);
      await runStatsExport(exportPool, options, destinations, io);
    } catch (error) {
      if (error instanceof StatsExportTimeoutError || error instanceof StatsExportTooLargeError) {
        io.error(`${error.message}\n`);
        process.exitCode = 1;
        return;
      }
      throw error;
    } finally {
      await exportPool.end();
    }
    return;
  }
  const json = values.json ?? false;
  const pool = openDatabasePool(resolveDatabaseUrl(values));
  const client = new WorkhorseAdminClient(pool);
  try {
    if (command === "tasks") {
      const cursor = parseCursor(values.cursor, ["createdAt", "taskId", "signature"]);
      const query: TaskListQuery = {
        queue: values.queue,
        type: values.type,
        states: parseStates(values.state),
        createdAfter,
        createdBefore,
        cursor,
        limit,
      };
      await checkCursorTime(pool, "--cursor", cursor?.createdAt);
      const page = await client.listTasks(query);
      io.out(
        json
          ? toAdminJson("admin tasks", page)
          : `${formatTable(TASKS_TABLE_HEADERS, tasksTableRows(page.items))}\n${continuationHint(page.nextCursor)}`,
      );
      return;
    }
    if (command === "task") {
      const taskId = requireUuid(positionals, command, "task-id");
      const snapshot = await client.getTask(taskId);
      if (snapshot === null) {
        io.error("The task was not found.\n");
        process.exitCode = 1;
        return;
      }
      io.out(
        json ? toAdminJson("admin task", snapshot) : `${taskDetailLines(snapshot).join("\n")}\n`,
      );
      return;
    }
    if (command === "timeline") {
      const taskId = requireUuid(positionals, command, "task-id");
      const cursor = parseCursor(values.cursor, ["taskId", "occurredAt", "kind", "recordId"]);
      if (
        cursor !== undefined &&
        (cursor.taskId !== taskId || (cursor.kind !== "event" && cursor.kind !== "attempt"))
      ) {
        throw new CliUsageError("--cursor must belong to this task and have kind event or attempt");
      }
      await checkCursorTime(pool, "--cursor", cursor?.occurredAt);
      const page = await client.getTaskTimeline(taskId, {
        limit,
        cursor:
          cursor === undefined
            ? undefined
            : { ...cursor, kind: cursor.kind as "event" | "attempt" },
      });
      io.out(
        json
          ? toAdminJson("admin timeline", page)
          : `${formatTable(TIMELINE_TABLE_HEADERS, timelineTableRows(page.items))}\n${continuationHint(page.nextCursor)}`,
      );
      return;
    }
    if (command === "checkpoints") {
      const taskId = requireUuid(positionals, command, "task-id");
      if (values.name !== undefined) {
        const checkpoint = await client.getCheckpoint(taskId, values.name);
        if (checkpoint === null) {
          io.error("The task has no checkpoint with this name.\n");
          process.exitCode = 1;
          return;
        }
        io.out(
          json
            ? toAdminJson("admin checkpoints", checkpoint)
            : `${checkpointDetailLines(checkpoint).join("\n")}\n`,
        );
        return;
      }
      const checkpoints = await client.listCheckpoints(taskId);
      io.out(
        json
          ? toAdminJson("admin checkpoints", checkpoints)
          : `${formatTable(CHECKPOINTS_TABLE_HEADERS, checkpointsTableRows(checkpoints))}\n`,
      );
      return;
    }
    if (command === "waits") {
      const taskId = requireUuid(positionals, command, "task-id");
      if (values.name !== undefined) {
        const wait = await client.getWait(taskId, values.name);
        if (wait === null) {
          io.error("The task has no wait with this name.\n");
          process.exitCode = 1;
          return;
        }
        io.out(json ? toAdminJson("admin waits", wait) : `${waitDetailLines(wait).join("\n")}\n`);
        return;
      }
      const waits = await client.listWaits(taskId);
      io.out(
        json
          ? toAdminJson("admin waits", waits)
          : `${formatTable(WAITS_TABLE_HEADERS, waitsTableRows(waits))}\n`,
      );
      return;
    }
    if (command === "external-waits") {
      const humanCursor = parseExternalWaitCursor(values["human-cursor"], "--human-cursor");
      const signalCursor = parseExternalWaitCursor(values["signal-cursor"], "--signal-cursor");
      await checkCursorTime(pool, "--human-cursor", humanCursor?.createdAt);
      await checkCursorTime(pool, "--signal-cursor", signalCursor?.createdAt);
      const waits = await client.externalWaits({ limit, humanCursor, signalCursor });
      io.out(
        json
          ? toAdminJson("admin external-waits", waits)
          : `${formatTable(EXTERNAL_WAITS_TABLE_HEADERS, externalWaitsTableRows(waits))}\n`,
      );
      return;
    }
    if (command === "failures") {
      const cursor = parseCursor(values.cursor, ["finishedAt", "taskId"]);
      await checkCursorTime(pool, "--cursor", cursor?.finishedAt);
      const page = await client.listDeadLetters({ ...failureFilter, limit, cursor });
      io.out(
        json
          ? toAdminJson("admin failures", page)
          : `${formatTable(FAILURES_TABLE_HEADERS, failuresTableRows(page.items))}\n${continuationHint(page.nextCursor)}`,
      );
      return;
    }
    if (command === "queues") {
      const queues = await client.queues();
      io.out(
        json
          ? toAdminJson("admin queues", queues)
          : `${formatTable(QUEUES_TABLE_HEADERS, queuesTableRows(queues))}\n`,
      );
      return;
    }
    if (command === "schedules") {
      const namespaces = splitRepeatable(values.namespace);
      const schedules = await client.schedules(namespaces.length === 0 ? undefined : namespaces);
      io.out(
        json
          ? toAdminJson("admin schedules", schedules)
          : `${formatTable(SCHEDULES_TABLE_HEADERS, schedulesTableRows(schedules))}\n`,
      );
      return;
    }
    if (command === "workers") {
      const workers = await client.workers();
      io.out(
        json
          ? toAdminJson("admin workers", workers)
          : `${formatTable(WORKERS_TABLE_HEADERS, workersTableRows(workers))}\n`,
      );
      return;
    }
    if (command === "maintenance") {
      const state = await client.maintenance();
      io.out(
        json ? toAdminJson("admin maintenance", state) : `${maintenanceLines(state).join("\n")}\n`,
      );
      return;
    }
    if (command === "task-groups") {
      const page = await client.listTaskGroups({
        state: parseTaskGroupState(values.state),
        page: values.page === undefined ? undefined : parseTaskGroupPage(values.page),
        pageSize: limit,
        search: parseTaskGroupSearch(values.search),
      });
      io.out(
        json
          ? toAdminJson("admin task-groups", page)
          : `${formatTable(TASK_GROUPS_TABLE_HEADERS, taskGroupsTableRows(page.groups))}\n` +
              (page.hasMore ? `Next page: pass --page ${page.page + 1}\n` : ""),
      );
      return;
    }
    if (command === "task-group") {
      const groupId = requireUuid(positionals, command, "group-id");
      const detail = await client.getTaskGroupDetail(groupId, {
        after: values.after === undefined ? undefined : parseAfter(values.after),
        limit,
      });
      if (detail === null) {
        io.error("The task group was not found.\n");
        process.exitCode = 1;
        return;
      }
      if (json) {
        io.out(toAdminJson("admin task-group", detail));
        return;
      }
      io.out(
        `${taskGroupDetailLines(detail.group).join("\n")}\n\n` +
          `${formatTable(TASK_GROUP_MEMBERS_TABLE_HEADERS, taskGroupMembersTableRows(detail.members))}\n` +
          (detail.nextAfter === null
            ? ""
            : `Next member page: pass --after ${detail.nextAfter}\n`) +
          `\n${formatTable(TASK_GROUP_EVENTS_TABLE_HEADERS, taskGroupEventsTableRows(detail.events))}\n` +
          (detail.eventsTruncated ? "Older events are not shown.\n" : ""),
      );
      return;
    }

    // Every mutation passes through confirmMutation. Bulk preview is the read-only exception.
    const actor = values.actor ?? "workhorse-admin";
    if (command === "redrive-many") {
      if (!values.reason?.trim())
        throw new CliUsageError("admin redrive-many requires --reason <text>");
      if (!values["dry-run"] && !values["request-id"]?.trim()) {
        throw new CliUsageError(
          "admin redrive-many requires --request-id <id> for replayable recovery",
        );
      }
      const request = {
        requestedBy: actor,
        reason: values.reason,
        requestId: values["request-id"] ?? "workhorse-admin-preview",
      };
      const options = { limit, cursor: parseCursor(values.cursor, ["finishedAt", "taskId"]) };
      await checkCursorTime(pool, "--cursor", options.cursor?.finishedAt);
      const environment = values["dry-run"]
        ? null
        : await confirmMutation(client, io, values, command, values.queue ?? "all queues");
      if (!values["dry-run"] && environment === null) return;
      const page =
        environment === null
          ? await client.previewRedrive(failureFilter, request, options)
          : await client.redriveMany(environment, failureFilter, request, options);
      io.out(
        json
          ? toAdminJson("admin redrive-many", page)
          : `${formatTable(
              ["SOURCE", "TARGET", "STATUS"],
              page.results.map((result) => [
                result.sourceTaskId,
                result.targetTaskId ?? "-",
                result.status,
              ]),
            )}\n${continuationHint(page.nextCursor)}`,
      );
      if (
        page.results.some(
          (result) => result.status === "not_found" || result.status === "not_failed",
        )
      )
        process.exitCode = 1;
      return;
    }
    if (command === "repair-dependencies") {
      if (values["dry-run"]) {
        const drift = await client.listDependencyDrift(limit);
        io.out(
          json
            ? toAdminJson("admin repair-dependencies", drift)
            : `${formatTable(
                ["TASK", "QUEUE", "RECORDED", "PENDING EDGES", "REJECTED EDGES", "ACTION"],
                drift.map((row) => [
                  row.taskId,
                  row.queueName,
                  String(row.pendingPrerequisites),
                  String(row.pendingEdges),
                  String(row.rejectedEdges),
                  row.action,
                ]),
              )}\n`,
        );
        return;
      }
      if (!values.reason?.trim()) {
        throw new CliUsageError("admin repair-dependencies requires --reason <text>");
      }
      const environment = await confirmMutation(client, io, values, command, "dependencies");
      if (environment === null) return;
      const repairs = await client.repairDependencyDrift(environment, limit, {
        requestedBy: actor,
        reason: values.reason,
        requestId: values["request-id"] ?? randomUUID(),
      });
      io.out(
        json
          ? toAdminJson("admin repair-dependencies", repairs)
          : `${formatTable(
              ["TASK", "RECORDED", "PENDING EDGES", "ACTION"],
              repairs.map((row) => [
                row.taskId,
                String(row.recordedPendingPrerequisites),
                String(row.pendingEdges),
                row.action,
              ]),
            )}\n`,
      );
      return;
    }
    if (command === "signal" || command === "complete-human") {
      const taskId = requireUuid(positionals, command, "task-id");
      if (!values.name) throw new CliUsageError(`admin ${command} requires --name <name>`);
      if (!values["request-id"]?.trim())
        throw new CliUsageError(`admin ${command} requires --request-id <id>`);
      const payload = await readDeliveryPayload(values["payload-json"], values["payload-file"]);
      const request = { requestedBy: actor, idempotencyKey: values["request-id"] };
      try {
        validateExternalWaitName(values.name, "Delivery");
        validateExternalWaitDeliveryRequest(request, "Delivery");
        encodeExternalWaitValue(payload, "Delivery payload");
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError)
          throw new CliUsageError(error.message);
        throw error;
      }
      const environment = await confirmMutation(client, io, values, command, taskId);
      if (environment === null) return;
      const result =
        command === "signal"
          ? await client.sendSignal(environment, taskId, values.name, payload, request)
          : await client.completeHumanWait(environment, taskId, values.name, payload, request);
      const accepted =
        result.status === "delivered" ||
        result.status === "completed" ||
        result.status === "duplicate";
      if (json) {
        if ("deliveredAt" in result) io.out(toAdminJson("admin signal", result));
        else io.out(toAdminJson("admin complete-human", result));
      } else {
        const message = `${command}: ${result.status}.\n`;
        if (accepted) io.out(message);
        else io.error(message);
      }
      if (!accepted) process.exitCode = 1;
      return;
    }
    if (command === "cancel") {
      const taskId = requireUuid(positionals, command, "task-id");
      const environment = await confirmMutation(client, io, values, "cancel", taskId);
      if (environment === null) return;
      const result = await client.cancel(environment, taskId, {
        requestedBy: actor,
        reason: values.reason,
      });
      if (json) io.out(toAdminJson("admin cancel", result));
      else if (result.status === "canceled") io.out("Canceled the task.\n");
      else if (result.status === "cancel_requested") {
        io.out("Requested cooperative cancellation of the active task.\n");
      } else if (result.status === "already_terminal") {
        io.out(`The task is already terminal (${result.state ?? "unknown"}).\n`);
      } else io.error("The task was not found.\n");
      if (result.status === "already_terminal" || result.status === "not_found") {
        process.exitCode = 1;
      }
      return;
    }
    if (command === "redrive") {
      const taskId = requireUuid(positionals, command, "task-id");
      if (!values.reason?.trim()) throw new CliUsageError("admin redrive requires --reason <text>");
      const environment = await confirmMutation(client, io, values, "redrive", taskId);
      if (environment === null) return;
      const result = await client.redrive(environment, taskId, {
        requestedBy: actor,
        reason: values.reason,
        requestId: values["request-id"] ?? randomUUID(),
      });
      if (json) io.out(toAdminJson("admin redrive", result));
      else if (result.status === "redriven" || result.status === "replayed") {
        io.out(`Redrove the task as ${result.targetTaskId ?? "unknown"} (${result.status}).\n`);
      } else if (result.status === "not_failed") {
        io.error(
          `The task is not a terminal failure (state ${result.sourceState ?? "unknown"}).\n`,
        );
      } else io.error("The task was not found.\n");
      if (result.status === "not_found" || result.status === "not_failed") process.exitCode = 1;
      return;
    }
    if (command === "cancel-task-group") {
      const groupId = requireUuid(positionals, command, "group-id");
      if (!values.reason?.trim())
        throw new CliUsageError(`admin ${command} requires --reason <text>`);
      const environment = await confirmMutation(client, io, values, command, groupId);
      if (environment === null) return;
      const result = await client.cancelTaskGroup(environment, groupId, {
        requestedBy: actor,
        reason: values.reason,
        requestId: values["request-id"] ?? randomUUID(),
      });
      if (json) io.out(toAdminJson("admin cancel-task-group", result));
      else if (result.status === "canceled") {
        const pending = result.group!.counts.pending;
        io.out(
          result.group!.state === "finished"
            ? `Canceled the task group. It finished with the result ${result.group!.result ?? "-"}.\n`
            : `Canceled the task group. ${pending} active member task(s) must stop before it finishes.\n`,
        );
      } else if (result.status === "already_finished") {
        io.out(`The task group is already finished (${result.group!.result ?? "-"}).\n`);
      } else io.error("The task group was not found.\n");
      if (result.status !== "canceled") process.exitCode = 1;
      return;
    }
    if (command === "pause-worker" || command === "resume-worker") {
      const workerId = requirePositional(positionals, command, "worker-id");
      if (!values.reason?.trim())
        throw new CliUsageError(`admin ${command} requires --reason <text>`);
      const environment = await confirmMutation(client, io, values, command, workerId);
      if (environment === null) return;
      const paused = command === "pause-worker";
      // The registry row is the pause, so the command reports the row the database now holds
      // rather than the intent it sent. A worker that already aged out has no row to report.
      const result = await client.setWorkerPaused(environment, workerId, paused, {
        requestedBy: actor,
        reason: values.reason,
        requestId: values["request-id"] ?? randomUUID(),
      });
      if (result === null) {
        io.error("The worker is not registered.\n");
        process.exitCode = 1;
        return;
      }
      if (json) {
        io.out(toAdminJson(paused ? "admin pause-worker" : "admin resume-worker", result));
      } else io.out(`${paused ? "Paused" : "Resumed"} the worker.\n`);
      return;
    }
    if (command === "set-tier") {
      const queueName = requirePositional(positionals, command, "queue");
      const tier = parseTier(values.tier);
      if (!values.reason?.trim())
        throw new CliUsageError(`admin ${command} requires --reason <text>`);
      // The tier change records its actor and reason but no request id.
      if (values["request-id"] !== undefined) {
        throw new CliUsageError(`admin ${command} does not support --request-id`);
      }
      const environment = await confirmMutation(client, io, values, command, queueName);
      if (environment === null) return;
      let changed: QueueTier;
      try {
        changed = await client.setQueueTier(environment, queueName, tier, {
          requestedBy: actor,
          reason: values.reason,
        });
      } catch (error) {
        if (!(error instanceof FastTierUnsupportedError)) throw error;
        io.error(`Refused: ${tierRefusal(error, tier)}\n`);
        process.exitCode = 1;
        return;
      }
      if (json) io.out(toAdminJson("admin set-tier", { queue: queueName, tier: changed }));
      else io.out(`The queue is on the ${changed} tier.\n`);
      return;
    }
    if (command === "set-history") {
      const queueName = requirePositional(positionals, command, "queue");
      const recordAttempts = parseSwitch(values["record-attempts"], "--record-attempts");
      const recordClaims = parseSwitch(values["record-claims"], "--record-claims");
      if (recordAttempts === undefined && recordClaims === undefined) {
        throw new CliUsageError(
          `admin ${command} requires --record-attempts <on|off> or --record-claims <on|off>`,
        );
      }
      // The history function records no audit, so attribution flags would be silently dropped.
      for (const flag of ["actor", "reason", "request-id"] as const) {
        if (values[flag] !== undefined) {
          throw new CliUsageError(`admin ${command} does not support --${flag}`);
        }
      }
      const environment = await confirmMutation(client, io, values, command, queueName);
      if (environment === null) return;
      const { knownBefore, ...change } = await client.setQueueHistory(environment, queueName, {
        recordAttempts,
        recordClaims,
      });
      if (json) io.out(toAdminJson("admin set-history", { queue: queueName, ...change }));
      else {
        io.out(
          `The queue records attempts ${change.recordAttempts ? "on" : "off"}, ` +
            `claims ${change.recordClaims ? "on" : "off"}.\n`,
        );
      }
      if (change.tier === "full") {
        io.error(
          "Note: the queue is on the full tier, which records all history. " +
            "These settings take effect if the queue moves to the fast tier.\n",
        );
      }
      if (!knownBefore) {
        io.error(
          "Warning: the queue had no control row and no live tasks; check the name. " +
            "This command created its control row.\n",
        );
      }
      return;
    }
    const queueName = requirePositional(positionals, command, "queue");
    if (!values.reason?.trim())
      throw new CliUsageError(`admin ${command} requires --reason <text>`);
    const environment = await confirmMutation(client, io, values, command, queueName);
    if (environment === null) return;
    const request = {
      requestedBy: actor,
      reason: values.reason,
      requestId: values["request-id"] ?? randomUUID(),
    };
    if (command === "purge") {
      const deletedCount = await client.purgeQueue(environment, queueName, request);
      if (json) io.out(toAdminJson("admin purge", { queue: queueName, deletedCount }));
      else io.out(`Purged ${deletedCount} task(s) from the queue.\n`);
      return;
    }
    if (command === "pause") await client.pauseQueue(environment, queueName, request);
    else await client.resumeQueue(environment, queueName, request);
    const paused = command === "pause";
    if (json) {
      io.out(toAdminJson(paused ? "admin pause" : "admin resume", { queue: queueName, paused }));
    } else io.out(`${paused ? "Paused" : "Resumed"} the queue.\n`);
  } catch (error) {
    if (
      error instanceof AdminSafetyError ||
      error instanceof PurgeIdempotencyConflictError ||
      error instanceof FastTierUnsupportedError
    ) {
      io.error(`Refused: ${refusalMessage(error)}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  } finally {
    await pool.end();
  }
}
