# Workhorse architecture: operations and CLI

This page is part of the [Workhorse architecture reference](../architecture.md). It owns
deployment synchronization, the worker process lifecycle, the command-line entry points, the
administrative CLI and TUI, the database roles, and operational limits.

## Deployment synchronization

A deployment synchronizes schedule definitions and concurrency policies into the target database.

### Schedule definitions

`Queue.syncSchedules(namespace, definitions, { prune })` is a desired-state reconciler:

1. It validates the stable namespace and schedule names. It also validates the queue task
   definitions, including optional retry policies.
2. It upserts the deployment intent atomically through `sync_schedule_definitions_v2`. By default,
   it deactivates the names that the deployment omits. It does not change a schedule pause.
3. A per-namespace advisory lock serializes concurrent deployments of the same namespace.

The definitions are only in the target database. Thus a deployment is one transaction. No second
metadata database exists that must converge.

Each material change to a definition increments a revision. When a worker fires a schedule, it
passes the revision that it loaded. Thus a stale in-process schedule becomes a no-op. It does not
run a new payload at an old cadence.

A deployment can deactivate a schedule while a fire of that schedule already runs. In that case,
definition row locking makes the deployment wait for the fire before the deployment returns.

### Contract stamping

Before the write, every SDK applies the current payload contract of each task type to the
definitions:

| SDK        | How it applies the contract                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| TypeScript | `syncSchedules` reads `get_contract_definition_v1` once per distinct type through `currentTaskAcceptances`             |
| Go         | `applyScheduleContracts`                                                                                               |
| Python     | `Queue.sync_schedules` and `AsyncQueue.sync_schedules` read `get_contract_definition_v1` once per distinct type        |
| Rust       | `Queue::sync_schedules` reads `get_contract_definition_v1` once per distinct type                                      |
| Ruby       | `Queue#sync_schedules` reads `get_contract_definition_v1` once per distinct type                                       |
| JVM        | `Queue.syncSchedules` reads `get_contract_definition_v1` once per distinct type through `Contracts.load`               |
| .NET       | `Queue.SyncSchedulesAsync` reads `get_contract_definition_v1` once per distinct type through `ContractStore.LoadAsync` |

Every SDK skips its payload contract cache and its local payload contract definitions. The reason
is that `fire_schedule_v1` never checks `contract_policy`. Thus a stale version would stay on every
occurrence. If PostgreSQL has no payload contract for a type, the schedule stores no contract
version.

If a payload fails the schema, the SDK raises its contract validation error and writes nothing.
The fixture `contracted-schedule-definition` in `protocol/v1/schedules.json` covers the stamped
fields.

### Concurrency policies

`Queue.syncConcurrencyPolicies(namespace, definitions, { prune })` reconciles the dispatch budgets
of queues in the same target database.

- A queue has one namespace owner.
- Workhorse serializes concurrent synchronizations before it checks ownership.
- A second namespace cannot replace the owner silently.
- Scheduled definitions keep their `concurrencyKey`. `fire_schedule_v1` sends it in the ordinary
  admission metadata of an enqueue.

## Worker process lifecycle

Three layers build a worker process:

- `defineWorkerProcess()` declares a process-owned adapter and one or more worker configurations.
- `startWorkerProcess()` gives framework-neutral orchestration that does not use global signals.
- `runWorkerProcess()` and `workhorse worker --config` add the standalone Node lifecycle.

### Graceful shutdown

When the process gets the first `SIGINT` or `SIGTERM`, it sets readiness to false. It then calls
`stop()` on every Worker. After that:

- The workers send no more claim requests.
- Active handlers continue. Their worker-level heartbeat batch also continues.
- The adapter resources close only after every run loop finishes.

A claim transaction that is already in progress can commit after the shutdown starts. The worker
drains that committed lease. It does not abandon the lease.

Process termination does not create a durable task cancellation. The first signal does not abort a
handler. At the shutdown deadline, the process runner aborts each handler that still runs, as
[Shutdown deadline and failure](#shutdown-deadline-and-failure) states.

### Shutdown deadline and failure

A configurable deadline prevents an uncooperative handler from blocking termination forever. The
default deadline is 25 seconds. `shutdownTimeoutMs` sets the deadline. Its value is a safe integer
from 1 through 3,600,000, and its default is 25,000 ms. The process refuses zero.
`Worker.stop()` takes no deadline.

| Event                          | Exit                                                                     |
| ------------------------------ | ------------------------------------------------------------------------ |
| Second signal                  | Conventional signal code                                                 |
| Missed deadline, clean unwind  | Code 0, after the shutdown abort and the 250 ms unwind window            |
| Missed deadline, stuck handler | Code 1, after the shutdown abort and the 250 ms unwind window            |
| Unexpected worker-loop failure | Stops sibling workers, applies the same bounded drain, fails the process |

At the deadline, the process runner aborts the signal of each handler that still runs. The abort
reason is a `WorkerShutdownError`, and the heartbeat keeps the lease alive. Then the runner waits
250 ms, `HANDLER_UNWIND_MS`, or until the drain ends, and exits. The exit code follows from the
drain (SM-2073). If a signal started the shutdown and `completed` resolves in the window, the runner
logs `Shutdown grace ended; N active handlers stopped at the abort signal` at `info` and exits with
code 0. If the window ends first or `completed` rejects, it logs at `error` and exits with code 1. A
completion or release write that fails in the window rejects `run()`, so `completed` rejects too, as
the stop of every other SDK reports that error. A worker failure shutdown always exits with code 1. A second signal keeps code 130 or 143. If the
grace ends before `startWorkerProcess` resolves, the runner waits for that startup and its drain in
the same window, and aborts the handlers of the runtime once it exists. A drain that ends in that
window does not make `runWorkerProcess` return before the exit. In that window, the
worker settles each handler that returns, as Go `settleAfterShutdown` does:

1. If the handler returns a value, the worker completes the task.
2. If the handler throws, or the result cannot be stored, the worker releases the task through
   `release_owned_v1`. The task keeps its `current_attempt`. This applies only if the abort came
   before the handler returned. `TaskAttempt.markHandlerReturned` records that state, and a batch
   member records it when the batch callback returns (ADR 0117).
3. If the completion or the release fails, the worker logs
   `workhorse.worker.shutdown_settlement_failed` and rethrows the error, so `run()` rejects. Lease
   recovery then settles the task.

A handler that does not return in the window holds a lease that nobody renews. Ordinary fenced
expiry recovery settles its task and charges the attempt as `lease_expired`. If the process fails,
an external supervisor can restart it.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/worker-shutdown-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/worker-shutdown-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/worker-shutdown-dark.png">
  <img src="../../site/public/diagrams/worker-shutdown-light.png" width="960" alt="A worker process drains after the first signal and exits early only on a failure">
</picture>

### Database failures that stop a worker

A worker keeps running through some database failures and stops on others. The worker process
turns a stop into a process exit, so the supervisor decides when the work starts again. The
TypeScript `Worker` behaves as follows.

These failures stop the worker. `run()` rejects, and the process runner starts its drain:

- A startup refusal. The reserved heartbeat connection is not ready within the startup budget, or
  the schema compatibility check refuses the installed schema. The startup budget is the larger of
  `heartbeatMs` and 5 seconds.
- A failed claim statement. [Task lifecycle: Claim errors](lifecycle.md#claim-errors) states this
  rule for each SDK.
- A failed maintenance statement: `tick_v1`, the schedule firing, or a maintenance routine. Since
  schema version 94, an error of one schedule definition does not fail the schedule firing. The
  pass records it on the definition row
  ([Data model: Failed definitions](data-model.md#failed-definitions)).
- A failed settlement write of a handler result.

These failures do not stop the worker:

- A transaction error during a group callback retry. The tick records `callbackError` in the
  failed maintenance run. It does not advance `last_completed_at`, so repeated errors can make
  the tick overdue. Check the [callback recovery procedure](task-groups.md#create-and-callbacks).
- A failed registration write. The worker keeps its last pause value and calls
  `onRegistrationError`.
- A failed notification listener. The worker polls and calls `onNotificationError`.
- A failed heartbeat round. The handlers keep running, the next round retries, and
  `workhorse.worker.heartbeat.round_failure` counts the round. The lease watchdog aborts an attempt
  whose last accepted renewal is one full lease old.
- A late heartbeat renewal. PostgreSQL accepts the renewal, but the lease window before it had less
  than one heartbeat interval left. The handlers keep running. The worker writes the warning
  `workhorse.worker.heartbeat_late` and counts `workhorse.worker.heartbeat.late_renewal`
  ([Telemetry: Late heartbeat renewals](telemetry.md#late-heartbeat-renewals)).
- A lost heartbeat connection. The worker starts no claim until the reserved connection is ready
  again.

### Return to service after a failure

The worker process does not start a failed worker again. It drains and exits, and the supervisor
starts a new process. The time to return to service has three parts:

1. The drain. The active handlers settle, or the shutdown deadline ends the drain. The deadline is
   `shutdownTimeoutMs`. A failure shutdown that does not finish by the deadline exits with code 1.
2. The restart delay. The restart policy of the supervisor sets it, for example the back-off of a
   Kubernetes pod or the `RestartSec` of a systemd unit. A supervisor that does not restart the
   process leaves the work stopped.
3. The startup. The new process reports `starting` on readiness until every worker passes its
   startup checks. If the database is still not available, the startup check fails by the end of
   the startup budget. The process then exits with code 1, and the supervisor restarts it again.

A supervisor with an increasing back-off can thus wait longer than the database outage. Set the
largest back-off from the time that the queues can wait.

### Lease recovery after a restart

A restarted process does not continue the leases of the old process. Each claim of the new process
starts a new attempt.

- A process that drained before it exited settled each task that it ran.
- A process that exited at the deadline settled each handler that returned in the unwind window,
  if its completion or release finished. It leaves a lease active for each other task: a handler
  that did not return in the window, or a settlement write that failed or did not finish.
- A process that the host stopped, for example with `SIGKILL`, leaves all its leases active.
- Each active lease stays active until it expires. That is at most `leaseMs` after its last
  accepted renewal. Only these leases need recovery.
- After the expiry, a maintenance tick of any worker runs `recover_expired_v1`. It makes each
  expired attempt ready, scheduled, or terminal, as the retry policy selects. A scheduled retry
  starts after its retry delay.
- A late write of the old process matches no row, because recovery replaced its lease generation.

If `release_owned_v1` released a task in the unwind window, the task is `ready` at once. It waits
for no lease expiry and no retry delay. It keeps its `current_attempt`, so the shutdown charges no
attempt ([Task lifecycle: Owned release](lifecycle.md#owned-release)).

A task whose lease stays active after the shutdown can start again only after three events: its
lease expires, a tick recovers it, and its retry delay ends. This applies to a handler that did not
return in the window, a settlement write that failed or did not finish, and each task of a host
stop. Recovery can take more than one maintenance interval. It locks expired rows
in bounded batches, it skips a row that another transaction locks, and a tick skips the lease scan
if another tick ran it recently ([Task lifecycle: Expired-lease recovery](lifecycle.md#expired-lease-recovery)).

### Probe listener

The optional probe-only listener reports liveness while the process runs or drains. It does not
expose application HTTP ingress, queue data, or mutations.

Readiness means that the startup checks of every worker passed and that the process is not draining.
It does not mean that the process claims tasks now. Each worker passes its startup checks when its
run has the reserved heartbeat connection and a compatible schema, and its first registration write
has finished. A failed registration write does not stop the worker, so it does not hold readiness.

| State                                             | Readiness response                   |
| ------------------------------------------------- | ------------------------------------ |
| A worker has not passed its startup checks        | 503, `{"status":"starting"}`         |
| Every worker passed, and a worker is not paused   | 200, `{"status":"ok"}`               |
| Every worker passed, and every worker is paused   | 200, `{"status":"ok","paused":true}` |
| After a signal, a worker failure, or `shutdown()` | 503, `{"status":"draining"}`         |

A startup refusal rejects `run()` before the worker passes its startup checks. Thus the process
never reports ready before it drains.

A pause does not change readiness. A local `pause()` and an operator pause in the worker registry
are deliberate states, not faults. A failed probe during a pause could stop a rolling deployment or
start alerts while the operator is in control. A restarted worker starts unpaused, because each run
registers with a new `instance_id` ([Worker pause](#worker-pause)).

The liveness response is always 200, `{"status":"ok"}`.

## Command-line entry points

Workhorse has one command-line dispatcher. The repository also has scripts outside that dispatcher.

### Dispatcher and exit codes

The published `@stablemates/workhorse` package declares one `bin`, `workhorse`. It resolves to
`dist/src/cli/workhorse.js`.

That dispatcher owns every documented command: `init`, `schema`, `worker`, `dashboard`, `admin`,
`tui`, and `health`. `workhorse --help` lists them. `workhorse --version` prints the package
version.

All commands use the same exit codes:

| Code | Meaning                                                                        |
| ---- | ------------------------------------------------------------------------------ |
| 0    | Success                                                                        |
| 1    | Runtime failure or an unusable schema verdict                                  |
| 2    | Queue degradation reported by `health`                                         |
| 64   | Usage error, including an unknown command, an unknown flag, or a missing value |

### Schema command diagnostics

An operator must be able to repair a failed migration step from the output of the schema commands.
Two diagnostics give that output.

**Cause of a failed step.** `applySchemaMigrationPlan` throws `Workhorse migration <file> failed and
was rolled back`, or `failed part-way and rolled nothing back` for a non-transactional step. It keeps
the PostgreSQL error as the `cause`. `workhorse schema migrate` prints the outer error first, with
the same first line as before. Then `describeDatabaseCause` in
`typescript/core/src/cli/database-cause.ts` prints these lines on stderr:

- `Cause: <message> (SQLSTATE <code>)`;
- `Detail: <DETAIL>`, only when PostgreSQL gives a DETAIL;
- `Hint: <HINT>`, only when PostgreSQL gives a HINT.

A row of a Workhorse table can hold a task payload, and a payload can hold a credential. Thus the
function replaces a field that can quote stored data with
`withheld, because it can quote the values of a row or an input`:

| SQLSTATE starts with                  | Withheld fields                  | Why                                                 |
| ------------------------------------- | -------------------------------- | --------------------------------------------------- |
| `22` (data exception)                 | The error text, DETAIL, and HINT | The error text and DETAIL can quote the input value |
| `23` (integrity constraint violation) | DETAIL and HINT                  | DETAIL quotes the failing row or the key value      |

The SQLSTATE always shows, and the PostgreSQL server log keeps the full error.

The function follows `cause` for a maximum of 8 links, and it stops at a cycle. It reads only a
`DatabaseError` of the `pg` driver, which holds what the server sent about one statement. It adds
no connection URL, no connection parameter, and no environment value to the output. A trigger or a
function that an operator added to a Workhorse table can put stored data into the error text of
another SQLSTATE, and the function then prints that data. It removes terminal control
characters from the text. Outside a migration step, a socket error, a SQLSTATE that starts with
08 or 28, and `3D000` do not get these lines, because `describeDatabaseFailure` answers them first
with one sentence. Another SQLSTATE gets them, for example `57P01` when an administrator ends the
session. A failed step throws `SchemaMigrationStepError` from
`typescript/core/src/schema-migrations.ts`, and the CLI does not call `describeDatabaseFailure` for
it. Thus the first line names the step, and the cause lines follow for each SQLSTATE. That includes
`08006` when the server ends the session under the step (SM-2048). If the cause is not a PostgreSQL
error, `describeStepCause` writes the `Cause:` line. For a socket error, the line has the sentence
of `describeDatabaseFailure`. For another cause, it has the first line of the error text of the
cause, for example `Connection terminated unexpectedly` when the server closes the socket. The error keeps the
name `Error`, so the first line does not change.

**Invalid indexes.** `workhorse schema status` reads `pg_index` for each index in the `workhorse`
schema where `indisvalid` or `indisready` is false. A failed `CREATE INDEX CONCURRENTLY` leaves such
an index. `readInvalidSchemaIndexes` in `typescript/core/src/cli/schema-status.ts` runs the query.
The query reads only `pg_catalog`, so it works on each schema version and on a database with no
Workhorse schema. On a healthy database it returns no row, and the command reads no migration file.

For each index, `--json` gives an entry in `schema.invalidIndexes`:

| Field           | Value                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------- |
| `name`          | The schema-qualified index name                                                             |
| `table`         | The schema-qualified table                                                                  |
| `valid`         | `pg_index.indisvalid`                                                                       |
| `ready`         | `pg_index.indisready`                                                                       |
| `dropStatement` | `DROP INDEX CONCURRENTLY IF EXISTS <name>;`, without `CONCURRENTLY` for a partitioned index |
| `buildStep`     | The newest step whose body has a `CREATE INDEX` of that name, or `null`                     |

`buildStep.applied` is true when the installed version is at or past `buildStep.toVersion`. Then
`workhorse schema migrate` does not run the step again, and the operator runs its `CREATE INDEX`
statement. The text output gives two lines for each index: the drop statement, then how the index
is built again. A last line says that a running concurrent build also shows as not valid. A healthy database gets `[]` and no text line.

An invalid index does not change `schema.compatible` or the exit code. Exit code 1 of
`schema status` means that this runtime refuses the schema or the server, and an invalid index
refuses nothing.

### Repository scripts outside the dispatcher

`typescript/core/src/cli/benchmark.ts` and `typescript/core/src/cli/reset-db.ts` are repository
scripts. They are not commands of that dispatcher.

- `tsconfig.build.json` excludes both. Thus neither module gets into `dist` or the npm tarball.
- That exclusion also removes `typescript/core/benchmarks/`. The benchmark script is its only
  importer.
- Both files stay under `typescript/core/src/cli/`. `typescript/core/tsconfig.source.json` still
  typechecks them.

A contributor runs the two scripts from source through the root package scripts `pnpm benchmark`
and `pnpm db:reset:*`. For this reason, `docs/benchmarking.md` writes the benchmark command as
`pnpm benchmark -- --help`. It never writes `workhorse benchmark`.

### `workhorse init`

`workhorse init` creates a worker configuration for an existing project.

#### Project detection

The command reads the `package.json` file in the target directory. `detectProject` in
`typescript/core/src/cli/init.ts` gets three facts from its dependencies:

- **ORM:** `drizzle`, `prisma`, `typeorm`, `kysely`, or plain `pg`.
- **Web framework:** `hono`, `express`, `fastify`, `next`, or `none`.
- **Package manager:** `pnpm`, `npm`, `yarn`, or `bun`.

`detectPackageManager` decides the package manager in this order:

1. The `packageManager` field.
2. The lockfile in the directory. `detectPackageManager` checks the lockfiles in this order:
   `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`, `yarn.lock`, `package-lock.json`,
   `npm-shrinkwrap.json`. Thus Bun's own lockfile decides before the `yarn.lock` that Bun can also
   write.
3. `pnpm`, only when the project declares neither.

For a `prisma` project, `initializeProject` also reads the major of the installed `@prisma/client`.
It reads `node_modules/@prisma/client/package.json` in the target directory, then in each parent
directory, as Node.js resolution does. It does not read the version range in `package.json`.

| Installed `@prisma/client` | Client constructor in the template                                               | Extra output                                                  |
| -------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Major 6 or lower           | `new PrismaClient({ datasources: { db: { url: databaseUrl } } })`                | None                                                          |
| Major 7 or higher          | `new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) })` | The install command for `@prisma/adapter-pg`, if it is absent |
| Not found, or no version   | The Prisma 6 constructor                                                         | A note that links the Prisma 7 constructor                    |

Both constructors keep the same dedicated `pool` and the same `close`, which disconnects the client
and then ends the pool. The install command uses the detected package manager: `npm install` for
`npm`, and `<manager> add` for the others.

#### Output

The command writes `workhorse.config.ts`. If the project declares no TypeScript dependency, it
writes `workhorse.config.js` instead.

It then prints three things:

- the schema install command;
- the worker command;
- a dashboard mount snippet in the shape of the framework.

For an `npm` project, the command prints the commands in the form `npm exec --no --`. That form
runs the local binary or fails. Bare `npx` would fetch an unrelated registry package with that
name.

The command only prints the snippet. `init` writes no route file and edits no existing file.

#### Options

`workhorse init` takes two options in addition to `--help`:

- `--dir <path>` names the project directory. The command resolves the path against the current
  working directory. The default is the current directory.
- If a generated configuration already exists, `--force` writes it again. Without it, the command
  does not change an existing `workhorse.config.ts` or `workhorse.config.js`. The command reports
  this. It still prints the detection result and the next steps.

## Administrative CLI and TUI

Operators inspect and change Workhorse state through the administrative CLI and the TUI.

### Shared admin client

`workhorse admin` and `workhorse tui` are thin front ends over one shared client. That client is
`WorkhorseAdminClient` in `typescript/core/src/cli/admin-client.ts`.

| Backing API | Client operations                                                                                                                                                                                                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Admin`     | `listTasks`, `getTask`, `getTaskTimeline`, `listDeadLetters`, `queueMetricSnapshot`, `schedules`, `listWorkers`, `listCheckpoints`, `getCheckpoint`, `listWaits`, `getWait`, `listHumanWaits`, `listSignalWaits`, policy reads, `redrive`, `redriveMany`, `pauseQueue`, `resumeQueue`, `purgeQueue`, `setWorkerPaused`, `health`, `getTaskGroup`, `listTaskGroupMembers`, `cancelTaskGroup` |
| `Queue`     | `cancel`, `sendSignal`, `completeHumanWait`                                                                                                                                                                                                                                                                                                                                                 |

Queue status still merges metric snapshots with `workhorse.queue_control`. Namespace discovery
reads `workhorse.schedule_definition`. No `Admin` call lists task groups or reads the newest events
of a group. Thus the client calls `dashboard_task_groups_v1` and `list_newest_task_group_events_v1`
through the `admin` statement catalogue, the same functions that the dashboard calls.

### Inspection commands

The inspection commands are:

- `admin tasks`
- `admin task <id>`
- `admin timeline <id>`
- `admin checkpoints <task-id>`
- `admin waits <task-id>`
- `admin external-waits`
- `admin failures`
- `admin queues`
- `admin schedules`
- `admin workers`
- `admin maintenance`
- `admin task-groups`
- `admin task-group <group-id>`

By default, each command renders an aligned text table or a key/value list. With `--json`, each
command emits the result of the API call that it makes. The JSON output gives bigint fence tokens
and schedule revisions as strings. `adminJsonReplacer` in `typescript/core/src/cli/admin-format.ts`
does that serialization. That file owns all the row projection that the CLI and the TUI share.

The list commands accept these filters:

- `--queue`
- `--type`
- `--state`, which you can repeat or separate with commas. The CLI validates it against the
  `TaskState` union.
- `--limit`
- `--namespace`, for schedules

#### Checkpoints and waits

`admin checkpoints <task-id>` renders `Admin.listCheckpoints`. `admin waits <task-id>` renders
`Admin.listWaits` over `workhorse.task_wait`.

Both accept `--name <name>`. With this option, the command renders the single `Admin.getCheckpoint`
or `Admin.getWait` read instead of the list. If the task never recorded the name, the command prints
to stderr and exits 1. `admin task` does the same.

#### External waits

`admin external-waits` is the fleet-wide read. It only lists boundaries. `admin signal` and
`admin complete-human` answer them.

It runs `Admin.listHumanWaits` and `Admin.listSignalWaits` concurrently through
`WorkhorseAdminClient.externalWaits`. With `--json`, it emits
`{"human": {"items", "nextCursor"}, "signal": {"items", "nextCursor"}}`.

The table merges both lists, oldest first, and adds a `KIND` column. Only a human decision has a
`CONTEXT` value.

`--limit` applies to both lists. Its maximum is `MAX_EXTERNAL_WAIT_LIST_SIZE` (1,000).

Each list has its own pages, because the scope of `ExternalWaitCursor` is one list.
`--human-cursor` and `--signal-cursor` each take the exact JSON `nextCursor` object that the
previous page printed. If the value is not an object with string `createdAt`, `taskId`, and `name`
fields, the command reports a usage error and exits 64.

#### Task groups

`admin task-groups` calls `WorkhorseAdminClient.listTaskGroups` over `dashboard_task_groups_v1`. It
lists groups newest first. With `--json`, it emits `AdminTaskGroupPage`:
`{state, search, page, pageSize, hasMore, groups}`. Each group has the `TaskGroup` shape of
`Admin.getTaskGroup`, with `name` and with dates as ISO strings. `search` is `null` when the
command has no search. The text table has the columns `GROUP`, `NAME`, `STATE`, `RESULT`, `DONE`,
`SUCCEEDED`, `FAILED`, `CANCELED`, `PENDING`, and `CREATED`. `NAME` shows `-` for a group with no
name.

| Flag       | Values                                                     | Default |
| ---------- | ---------------------------------------------------------- | ------- |
| `--state`  | One of `open`, `sealed`, or `finished`. Omit it for all.   | All     |
| `--search` | At most 200 characters as typed, before the trim           | None    |
| `--limit`  | 1 through 100                                              | 50      |
| `--page`   | 1 through 1,000. Read `page + 1` when `hasMore` is `true`. | 1       |

`--search` keeps each group whose name or ID contains the text, without regard to case. `*`
matches any text, and `%`, `_`, and `!` match only themselves. The search applies together with
`--state`. The command trims the text first, and an empty search lists every group. A search of
more than 200 characters is a usage error and exits 64. `dashboard_task_groups_v1` applies the
search, as [Task groups: Reads](task-groups.md#reads) describes.

The function pages by number, not by cursor. Thus a group that is created between two reads moves
the later pages by one group.

`admin task-group <group-id>` calls `WorkhorseAdminClient.getTaskGroupDetail`. It reads the
group through `Admin.getTaskGroup`. Then it reads one member page through
`Admin.listTaskGroupMembers` and the newest 101 events through
`list_newest_task_group_events_v1`, concurrently. With `--json`, it emits `AdminTaskGroupDetail`:

- `group`, the `TaskGroup` snapshot with its name, counts, and callbacks;
- `members`, at most `--limit` members after the position `--after` (default 0);
- `nextAfter`, the `--after` value of the next member page, or `null` on the last page;
- `events`, the newest 100 events, newest first;
- `eventsTruncated`, `true` when the group has older events than these 100.

`--limit` is from 1 through `MAX_TASK_GROUP_PAGE_SIZE` (1,000). Its default is 100. `--after` is from
0 through 2,147,483,647, the range of a PostgreSQL `integer`. `nextAfter` is the `nextAfter` of
`Admin.listTaskGroupMembers`, which is `null` when no member follows the page, also after a full
page. [Task groups: Reads](task-groups.md#reads) states how the SDK finds it. The reads are separate
statements, so the detail is not one snapshot.

The group id must be a UUID. Any other value is a usage error and exits 64. An unknown group prints
`was not found` to stderr and exits 1.

### Pagination and range filters

`admin tasks`, `admin timeline`, and `admin failures` accept `--cursor` with their exact JSON
`nextCursor`. The text output also prints the continuation. `parseCursor` keeps timestamp strings
as strings. It does not convert them to JavaScript dates.

Each cursor must have these fields:

| Command          | Required fields                            |
| ---------------- | ------------------------------------------ |
| `admin tasks`    | `createdAt`, `taskId`, `signature`         |
| `admin failures` | `finishedAt`, `taskId`                     |
| `admin timeline` | `taskId`, `occurredAt`, `kind`, `recordId` |

For a timeline cursor, `kind` must be `event` or `attempt`, and the task must match. If a cursor
has a malformed shape, the command exits 64.

PostgreSQL casts `taskId` and `recordId` to `uuid`, and `createdAt`, `occurredAt`, and `finishedAt`
to `timestamptz`. Its cast error quotes the value, and an operator can put a database URL in a
field by mistake. Thus `parseCursor` and the external wait cursors check that a task id or a record
id is a UUID before the query.

The CLI does not check the form of a time field. PostgreSQL prints a time in the form of the
`DateStyle` of the session, for example `07/12/2026 20:23:51.123456 UTC` for `SQL, DMY`. A cursor
holds that form, and the next page gives it back. Thus, before the query of the command,
`checkCursorTime` casts the time field to `timestamptz` in a separate query. The server casts it
with the `DateStyle` of the session. If this cast fails with a SQLSTATE that starts with 22 (data
exception), for example 22007 or 22008, the CLI replaces the server text. The CLI sends this query
only when the operator gave a cursor.

If a task id or a record id is not a UUID, or if the cast of the time field fails, the command
exits 64. It prints `--cursor must be the "nextCursor" object that an earlier page printed`, or the
same sentence with `--human-cursor` or `--signal-cursor`. The sentence quotes no value.

The query of the command then has the usual error handling. If a data row holds a value that
PostgreSQL cannot cast, the command exits 1 with the error of the row. If the server refuses the
connection with a SQLSTATE that starts with 22, the command exits 1 with the sentence for a refused
connection.

PostgreSQL still verifies the task-list signatures against the normalized filters. These pages stay
weakly consistent. CLI continuation adds no snapshot guarantee.

Range filters:

- Tasks accept `--created-after` and `--created-before`.
- Failure listings and bulk recovery accept `--finished-after`, `--finished-before`, repeated
  `--tag` (all required), and `--error-name`.

`parseDateRange` requires finite ISO timestamps with explicit timezones. It also requires
increasing bounds. Lower bounds are inclusive, and upper bounds are exclusive.

For tasks, timelines, failures, and bulk recovery, the maximum `--limit` is 1,000. Its default
value is 100.

If a command gets a selection, delivery, or dry-run flag that does not apply to it, the command
exits 64. It does not ignore the flag.

### Guarded commands

The guarded commands are:

- `admin cancel <task-id>`
- `admin redrive <task-id>`
- `admin pause <queue>`
- `admin resume <queue>`
- `admin purge <queue>`
- `admin set-tier <queue>`
- `admin set-history <queue>`
- `admin pause-worker <worker-id>`
- `admin resume-worker <worker-id>`
- `admin redrive-many`
- `admin repair-dependencies`
- `admin cancel-task-group <group-id>`
- `admin signal <task-id>`
- `admin complete-human <task-id>`

#### Safety checks

Two independent checks protect every mutation:

1. **Explicit target environment.** The command requires `--env <database>`.
   `WorkhorseAdminClient.confirmEnvironment` compares it with `current_database()` on the live
   connection.
   - A mismatch throws `AdminSafetyError`. The CLI reports `Refused:` and exits 1.
   - The check is necessary because ambient `WORKHORSE_DATABASE_URL`/`DATABASE_URL` values can
     connect a shell to a database that the operator did not intend.
   - If the check succeeds, it returns a `ConfirmedEnvironment` token. Every mutation method on the
     client requires that token as its first parameter. Thus no front end can get to a destructive
     operation without the check.
2. **Confirmation.** Without `--yes`, an interactive session must type the exact target again at a
   prompt on stderr. The target is a task id, a queue name, a worker id, or a group id.
   `admin repair-dependencies` asks for the literal target `dependencies`.
   - A mismatched answer changes nothing and exits 1.
   - A non-interactive session without `--yes` is a usage error.

#### Audit fields and request identity

Every guarded command except `admin cancel`, `admin signal`, `admin complete-human`, and
`admin set-history` requires `--reason`. These commands record `--actor` (default
`workhorse-admin`).

For the existing controls, `--request-id` defaults to a random UUID. Bulk recovery execution and
external-wait delivery require an explicit value.

Redrive and purge use the request identity for idempotency. Scripts must keep it the same when they
retry.

Queue pause and worker pause keep a safe request preview, digest, and length, together with the
actor and the reason.

For `admin cancel`, attribution is optional.

#### Purge

`admin purge` prints the number of tasks that the purge deleted or canceled. With `--json`, it emits
that number as `deletedCount` next to `queue`. The purge cancels a task instead of a delete when a
dependent outside the purge waits for it, as [Data model: Queue purge](data-model.md#queue-purge)
describes. Thus the count includes the canceled tasks, although its name says deleted.

If a reused request identity has different audit fields, Workhorse raises
`PurgeIdempotencyConflictError`. The CLI reports it as `Refused:` and exits 1.

#### Bulk redrive

`admin redrive-many` calls `Admin.redriveMany` once per invocation. With `--json`, it emits
`BulkRedrivePage`. It selects sources oldest first through PostgreSQL. It uses the same filters as
the failure listing.

`Admin.redriveMany` accepts a `limit` from 1 through 1,000 (`MAX_REDRIVE_BATCH_SIZE`). The default
is 100. `redrive_many_v1` rejects any other limit.

Preview and execution are different:

| Mode                  | Behavior                                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preview (`--dry-run`) | Calls `WorkhorseAdminClient.previewRedrive`, which always passes `dryRun: true` and writes no database state. Requires `--reason` but no `--env`, confirmation, or request ID. The default request ID is `workhorse-admin-preview`. |
| Execution             | Requires an explicit `--request-id` and the usual environment and confirmation checks.                                                                                                                                              |

If the selection has no queue filter, the interactive confirmation requires the text `all queues`.

Use the cursor of a previous bulk page. The failure listing orders the same cursor fields
newest first. Do not use its page cursor. To continue after a source that exceeds the type limit,
use [the exact position of that source](../guides/340-redrive.md#recover-work-when-a-task-type-is-too-long).

If you keep the same request identity and audit fields, the command replays the original target of
each selected source.

A preview does not reserve candidates. Each execution processes only its bounded page.

#### Dependency drift repair

`admin repair-dependencies` examines at most `--limit` drifted dependents. The default is 1,000.
The limit is at most `MAX_DEPENDENCY_DRIFT_LIMIT` (100,000).

| Mode                  | Behavior                                                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Preview (`--dry-run`) | Calls `WorkhorseAdminClient.listDependencyDrift` and writes nothing. Requires no `--reason`, `--env`, or confirmation.     |
| Execution             | Calls `WorkhorseAdminClient.repairDependencyDrift`. Requires `--reason` and the usual environment and confirmation checks. |

During execution, `--request-id` defaults to a random UUID. The request id correlates the repair.
It is not an idempotency key.
[Data model: Governed drift repair](data-model.md#governed-drift-repair-schema-version-40) owns the
functions and audit fields.

#### Task group cancel

`admin cancel-task-group <group-id>` requires `--reason`. It calls
`WorkhorseAdminClient.cancelTaskGroup` with `--actor` and `--request-id`, which defaults to a
random UUID. The request id correlates the `canceled` event. It is not an idempotency key.

`cancel_task_group_v2` returns the unchanged snapshot of a finished group. An earlier cancel can
also set `canceledAt` on that snapshot. Thus the snapshot does not show whether this call changed
the group. The function writes a `canceled` event only when it does work, and the event records
`request_id_digest`, the first 12 hex digits of the SHA-256 of the request id. The client uses this
event:

1. It reads the newest 1,000 events through `list_newest_task_group_events_v1`, and keeps the ids
   of the `canceled` events.
2. It calls `Admin.cancelTaskGroup`.
3. It reads the newest 1,000 events again. If a new `canceled` event has the digest of its request
   id, the call canceled the group.

With `--json`, the command emits `AdminTaskGroupCancelResult`, `{status, group}`:

| `status`           | Meaning                                                           | Exit |
| ------------------ | ----------------------------------------------------------------- | ---- |
| `canceled`         | The cancel sealed the group and canceled each pending member task | 0    |
| `already_finished` | The group was finished when the cancel ran, so nothing changed    | 1    |
| `not_found`        | No group has this id. `group` is `null`.                          | 1    |

If the group finishes after the first read and before the cancel, the function writes no event.
The command then reports `already_finished`, also for a group that an earlier cancel canceled.

The check has two limits. The digest names the request, not the call. Thus two calls with the same
`--request-id` at the same time can both report `canceled`. If more than 1,000 events follow the
new `canceled` event before the second read, the command reports `already_finished` for a call
that canceled the group.

After a `canceled` result, an active member task gets a cancel request. The group stays `sealed`
until that task stops, and the text output gives the number of pending member tasks.
[Task groups: Cancel](task-groups.md#cancel) owns the function.

#### Signal and human-wait delivery

`admin signal <task-id>` and `admin complete-human <task-id>` require:

- `--name`;
- `--request-id`;
- exactly one of `--payload-json` or `--payload-file`. The latter reads UTF-8 JSON from a file.

`readDeliveryPayload` accepts every JSON shape, including `null`. It reports malformed input, but
it does not show the payload content.

Before the confirmation, the CLI validates the existing external-wait bounds for the name, the
value size, the actor, and the idempotency key.

The CLI passes the actor as `requestedBy` and the request ID as `idempotencyKey` to
`Queue.sendSignal` or `Queue.completeHumanWait`. The database records the delivery attribution.
These commands do not record a reason.

The JSON output is `SignalDeliveryResult` or `HumanWaitCompletionResult`. It gives dates as ISO
strings.

| Outcome                                                                       | Exit    |
| ----------------------------------------------------------------------------- | ------- |
| `delivered`, `completed`, `duplicate`                                         | Success |
| `not_found`, `not_waiting`, `already_delivered`, `already_completed`, `stale` | 1       |

A conflict also fails. It does not replace the accepted answer.

#### Queue tier

`admin set-tier <queue> --tier <fast|full>` calls `Admin.setQueueTier` with `--actor` and
`--reason`. With `--json`, it emits `{queue, tier}`.

It rejects `--request-id` with exit 64, because `set_queue_tier_v1` records no request id.

If `set_queue_tier_v1` refuses with `P1007`, the command prints `Refused:` and exits 1. The command
writes its own text for the refusal. It does not print the `FastTierUnsupportedError` message,
because the `FastTierUnsupportedError` message calls every refused queue fast-tier. The text depends on the feature:

- Feature `tier change`: the queue has live tasks.
- A policy feature: the queue cannot move to the fast tier.

#### Queue history

`admin set-history <queue>` takes `--record-attempts <on|off>`, `--record-claims <on|off>`, or
both. It calls `Admin.setQueueHistory`. An omitted flag keeps its setting. With `--json`, it emits
`{queue, tier, recordAttempts, recordClaims}`.

`set_queue_history_v1` records no audit. Thus the command rejects `--actor`, `--reason`, and
`--request-id` with exit 64.

`set_queue_history_v1` accepts any queue name and upserts its `queue_control` row. Thus the command
reads `queue_control` and `Admin.queueMetricSnapshot` before the change. Then it writes to
stderr:

- a `Note:` if the queue is on the full tier. The switches do not change the history of a full-tier
  queue.
- a `Warning:` if the queue had no control row and no live task. This usually means a misspelled
  name.

Neither message changes the exit code.

#### Queue status columns

`admin queues` reads `tier`, `record_attempts`, and `record_claims` from `queue_control` into
`AdminQueueStatus`. A queue without a control row reports `full` with both switches off.

Its table adds the `TIER` and `HISTORY` columns. The TUI queues view shows the same columns.
`HISTORY` is `all` for a full-tier queue. For other queues, it is `none` or the enabled switches,
such as `attempts,claims`.

#### Worker pause

The SDK generates the worker ID. A worker name is an optional display label, not a selector.
`workhorse admin workers` shows the full ID and name. Read the current ID before each pause or
resume. If a script needs one live worker with a name, stop on zero or multiple matches. Never
use the name in place of the ID. A replacement does not inherit a pause. Pause the queue to stop
claims across deployments.

`admin pause-worker` and `admin resume-worker` write `workhorse.worker_registry.paused` through
`Admin.setWorkerPaused`. With `--json`, they emit the stored `WorkerPauseResult`:

- `workerId`
- `paused`
- `pausedBy`
- `reason`
- `pausedAt`
- `lastHeartbeatAt`

If a worker id has no registration row, the command exits 1 with `is not registered`.

The pause is the registry row. It is not a message to a live process. A worker reads the pause on
its next `register_worker_v2` call. If a different `instance_id` claims the worker id, that same
function clears the pause. Thus a restarted worker starts unpaused.

If maintenance prunes the row of a paused worker, `workhorse.worker_pause_tombstone` keeps the
pause for that `instance_id`. If the same instance registers again before the kept pause expires,
`register_worker_v2` restores the pause and its attribution. `admin resume-worker` on a pruned
worker ends the kept pause. The command still exits 1 with `is not registered`, because no row
exists to report. The data model page states the expiry
([Pause after a prune](data-model.md#pause-after-a-prune)).

#### Non-mutating outcomes

The outcome statuses `not_found`, `already_terminal`, `already_finished`, and `not_failed` mean
that the command changed nothing. These statuses exit 1. Malformed usage exits 64. This agrees with the CLI-wide
convention in `typescript/core/src/cli/arguments.ts`.

### TUI

`workhorse tui` renders six views over the same client: tasks, queues, schedules, failures,
workers, and health.

| Key     | Action       |
| ------- | ------------ |
| `1`–`6` | Switch views |
| `r`     | Refresh      |
| `q`     | Quit         |

The current view fetches its data again every `TUI_REFRESH_INTERVAL_MS` (5,000 ms). List views
fetch `TUI_PAGE_SIZE` (50) rows.

The session is read-only unless you start it with `--env <database>`. That flag runs the same
`confirmEnvironment` check at startup. Only then can the queues view stage a pause or resume of the
selected queue. The TUI applies the staged change only after an explicit `y` confirmation.

Frame rendering (`renderTuiFrame`) and key handling (`handleTuiKey`) in
`typescript/core/src/cli/tui.ts` are pure functions over `TuiState`. Thus the unit tests test both
without a terminal.

If stdin or stdout is not interactive, the TUI refuses to start and exits 1.

## Queue administration transactions

Run each queue administration call in its own transaction. Do not put two of these calls, or one of
these calls and an enqueue, in one transaction:

- pause and resume (`set_queue_paused_v1`)
- a change of the history settings (`set_queue_history_v1`)
- a tier change (`set_queue_tier_v1`)
- a purge (`purge_queue_v1`)
- a change of the default retry policy (`set_queue_retry_policy_v1`)

The rule applies when a caller gives an `Admin` call its own connection or transaction, or calls
the SQL functions directly.

The calls take their locks in different orders: the queue tier lock, the `queue_control` row of the
queue, the purge lock, and the idempotency key lock of an enqueue. Each call alone takes its locks in
one order, and the tier lock comes before the row in each call that takes both. A transaction that
holds the locks of one call and then makes a second call can wait for a second transaction that
waits for it. PostgreSQL then ends one of the two transactions with SQLSTATE `40P01`. These cases
occur at read committed, with transactions A and B on the same queue:

| Transaction A, first call                   | Transaction B                                                   | Transaction A, second call   |
| ------------------------------------------- | --------------------------------------------------------------- | ---------------------------- |
| Pause, or a change of the history settings  | A tier change, which holds the tier lock and waits for the row  | Set the default retry policy |
| Set the default retry policy of a new queue | A purge, which holds the purge lock and waits for the new row   | A purge                      |
| An enqueue with an idempotency key          | Set the default retry policy, then an enqueue with the same key | Set the default retry policy |

A transaction that pauses a queue and then enqueues into it can deadlock with a tier change in the
same way. That case occurred before the default retry policy too. When each call commits before the next call starts, the
second transaction waits for the commit and then continues. The tests
`queue administration calls at read committed` in
`typescript/core/test/integration-enqueue-lock-order.test.ts` pin each case in both forms.
[ADR 0130](../decisions/0130-add-a-default-retry-policy-for-each-queue.md) records why the functions
keep their lock orders.

## Database roles

Workhorse creates no database role and installs no `GRANT` or `REVOKE`. The operator creates the
roles and gives the privileges. This section gives the smallest grant set for four roles: the
installation role, the read-only dashboard, the writable dashboard, and the worker.
`typescript/dashboard-server/test/database-roles-integration.test.ts` runs the SQL blocks of this section, as
written, on a scratch database.

### Limits of the read-only role

Read these limits before you give the read-only role to a person or a service.

- The read-only role reads every table in the `workhorse` schema. Each Workhorse function is
  `SECURITY INVOKER`, so it runs with the privileges of the role that calls it. The dashboard read
  functions read base tables, such as `workhorse.task`, not only the `dashboard_*_v1` views. Thus
  the role needs `SELECT` on each table.
- These grants are not a redaction boundary. A person with the read-only credentials and a SQL
  client can read each payload, result, checkpoint value, progress value, and human-wait context as
  stored. The payload and result redaction keys change only what the dashboard shows. [Dashboard: Redaction
  scope](dashboard.md#redaction-scope) states what the dashboard redacts.
- The schema gives no function privilege, so PostgreSQL gives `EXECUTE` on each function to
  `PUBLIC`. The read-only role can call each action function. A call that writes a table fails with
  SQLSTATE `42501` (`insufficient_privilege`), because the role has no write privilege.
- The read-only dashboard mode is an application check. The grants add a second check in
  PostgreSQL, which applies also when the dashboard is writable or misconfigured.
- Workhorse offers no narrower read role that reads only the governed `dashboard_*_v1` views.
  [ADR 0113](../decisions/0113-keep-one-dashboard-database-role-setup.md) records this decision and
  its reason. Thus treat the credentials of each dashboard role as confidential.

### Create the roles

A database administrator with the `CREATEROLE` attribute runs this block. Replace `app` with the
name of the database. Then set a password for each role with `ALTER ROLE … PASSWORD` or `\password`.

```sql
CREATE ROLE workhorse_owner LOGIN;
CREATE ROLE workhorse_dashboard_read LOGIN;
CREATE ROLE workhorse_dashboard_write LOGIN;
CREATE ROLE workhorse_worker LOGIN;
GRANT CONNECT, CREATE ON DATABASE app TO workhorse_owner;
GRANT CONNECT ON DATABASE app
  TO workhorse_dashboard_read, workhorse_dashboard_write, workhorse_worker;
GRANT workhorse_owner TO workhorse_worker;
ALTER ROLE workhorse_worker SET role = workhorse_owner;
```

### Installation role

`workhorse_owner` runs `workhorse schema install` and each `workhorse schema migrate`. The `CREATE`
privilege on the database lets it create the `workhorse` schema. It then owns each table, view,
sequence, and function in that schema. Only the owner can give privileges on these objects, so
`workhorse_owner` runs the `GRANT` blocks below.

### Read-only dashboard role

`workhorse_owner` runs this block after the installation and after each migration:

```sql
GRANT USAGE ON SCHEMA workhorse TO workhorse_dashboard_read;
GRANT SELECT ON ALL TABLES IN SCHEMA workhorse TO workhorse_dashboard_read;
```

With these grants, each dashboard read and the schema compatibility check succeed. Each action
fails with SQLSTATE `42501`, and a direct `INSERT`, `UPDATE`, or `DELETE` fails the same way. A
health read of this role stores no walk start in `terminal_retention_walk_start`, so it reads as on
a schema before version 103.

### Writable dashboard role

`workhorse_owner` runs this block after the installation and after each migration:

```sql
GRANT USAGE ON SCHEMA workhorse TO workhorse_dashboard_write;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA workhorse
  TO workhorse_dashboard_write;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA workhorse TO workhorse_dashboard_write;
```

With these grants, each dashboard read succeeds, and the dashboard actions succeed. The role can
also enqueue tasks, so an application that only enqueues can use the same grants. The role cannot
run maintenance, as the next section explains.

### Worker role

`workhorse_worker` is a member of `workhorse_owner`, and each of its sessions starts with
`SET ROLE workhorse_owner`. Thus a worker has the privileges of the owner, and each object that it
creates belongs to the owner. A worker needs this because each `Worker` runs maintenance, and no
worker option turns maintenance off.

- `prepare_history_partitions_v1` calls `create_history_day_v1`, which creates the daily partitions
  of `workhorse.task_event` and `workhorse.attempt_history`. `retain_history_v1` calls
  `retire_history_partitions_v1`, which drops old partitions. Only the owner of a table can create
  or drop its partitions.
- The installation creates the partitions of the first days. Thus on the day of the installation,
  maintenance succeeds also with the writable grants. On a later day, partition preparation records
  SQLSTATE `42501` in the `error` column of its result.
- If a worker partition belongs to `workhorse_worker`, not to the owner, the next `GRANT … ON ALL
  TABLES` of the owner fails with SQLSTATE `42501`. The `SET role` setting prevents this. Do not
  remove it.
- The writable grants let a process enqueue, claim, and complete tasks. No supported worker
  configuration runs without maintenance, so this section does not give a narrower worker role.

### Grants after a migration

Before you migrate, check the existing default privileges for new tables and functions of
the role that creates them. If those privileges and the existing grants do not cover a caller,
pause it before migration. Grant and verify the required access after the objects exist and
before you resume the caller. Workers that assume `workhorse_owner` need no extra grant when
that role creates the objects.

Migration 0135 requires `INSERT` on `workhorse.task_fork_barrier` for checkpoint permit grants,
child and dependency records, group members and callbacks, and lease changes that replace a
nonzero fence on attempt 1 and keep the same attempt. Group writes also need `SELECT (id)` on
`workhorse.task`. This applies even to 1.3.x callers with `EXECUTE` through `PUBLIC`.
Include writable dashboard and maintenance roles that can finish a group. A missing grant can
cause SQLSTATE `42501` or a `callback_failed` event instead of a callback task.
See the [upgrade grants](../upgrading.md#function-grants-for-restricted-callers) for the checks.

Migration 0140 lets a tick enqueue a missing callback. Check the [tick caller's grants](../upgrading.md#upgrade-from-141-to-142)
even if you keep the earlier worker version.

For migration 0137, check column grants for full-tier outcome writers. For migration 0138,
check the [column and function grants](../upgrading.md#function-grants-for-restricted-callers)
for both read-only and writable dashboard roles. Grant access even on a small installation.
The dashboard starts to call the new functions when PostgreSQL estimates at least 50,000 tasks.

`GRANT … ON ALL TABLES IN SCHEMA` and `GRANT … ON ALL SEQUENCES IN SCHEMA` apply only to the objects
that exist when the statement runs. A migration can add a table. Thus run the read-only and writable
blocks again after each migration. A history partition that maintenance creates needs no grant,
because PostgreSQL checks the privileges of the partitioned table when a query names it.

A custom worker role that continues tasks needs `SELECT` on `task_signal_inbox` even when
the handler never receives a signal.

## Operational limits

This section states the limits and defaults that operators must know.

### Schema and PostgreSQL

- The canonical artifact installs version 140, the whole current schema. The SDKs require schema
  version 134 or later and use SQL protocol 5.
- Version 6 is the migration baseline. Its frozen copy is `sql/releases/0006.sql`.
- A schema change is an upgrade, not a reinstall. `migrateSchema` applies the ordered steps under
  `sql/migrations/`, which run from 6 to 140.
- Workhorse does not upgrade a database below 6
  ([ADR 0073](../decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)).
- Workhorse requires only plain PostgreSQL 15+. Workhorse installs no extension beyond the default
  `plpgsql`.
- `uuid_v7_v1()` uses core UUID and byte functions. It does not use `pgcrypto` or `uuid-ossp`.
- Runtime updates put their churn in one relation. They require validation of vacuum and HOT
  updates under sustained heartbeat load.

### Schedules

- Schedules fire only while one worker has matching `scheduleNamespaces` or
  `schedule_namespaces`.
- `maintenanceIntervalMs` or `maintenance_interval_ms` limits the drift.
- `scheduleCatchupLimit` or `schedule_catchup_limit` limits each `all` catch-up pass after
  downtime.
- Definitions default to `skip`. `latest` combines missed occurrences into one task.
- Schedules have one-second precision.
- Workhorse evaluates cron expressions in the validated IANA timezone of the definition.

### Retention and cold export

- The retention of tasks, outcomes, events, attempts, and schedule occurrences defaults to 14
  days. You can configure each one independently.
- Enqueue-idempotency bindings expire after their request TTL. Workhorse removes them before it
  prunes terminal identities.
- Retention uses minimum windows. Daily granularity, bounded passes, and retained attribution can
  keep data in storage after a configured cutoff.
- Terminal cleanup repeats its batch while each batch is full, for up to one second per pass. The
  full and fast tiers share every batch. Thus neither tier starves the other.
- If a terminal cleanup pass ends with a full batch, its follow-up is due after 5,000 ms.
  `terminal_cleanup_follow_up_delay_ms_v1()` returns that delay. The follow-up does not wait for
  `terminal_cleanup_interval_ms`. With 60-second offers from one worker and the default limit,
  cleanup removes at least 1,000 tasks a minute while a backlog remains.
- `terminal_cleanup_backlog_since` in the `queue_health_v1` document shows when a terminal cleanup
  backlog started. It is null while cleanup has no backlog. If a backlog is older than
  `terminal_cleanup_backlog_ms`, Workhorse raises the degraded health reason
  `terminal-cleanup-backlog`.
- `terminal_cleanup_backlog_ms` defaults to 21,600,000 ms (6 h). From schema 64, it is independent
  of `row_retention_lag_ms`. `sync_queue_health_policy_v2` sets it together with the other five
  budgets. A five-value `sync_queue_health_policy_v1` call no longer changes it. Thus a deployment
  that tunes row retention through v1 sets the backlog budget through v2 or
  `override_queue_health_policy_v1`.
- Cold export is off by default. While it is on:
  - Event and attempt retention never go past the `cold_export_dataset.exported_through` value of
    that dataset.
  - A day is exportable only after the day ends and the minute rollup passes it.
  - One exporter claim covers one UTC day of one dataset.
  - A claim lease is from 1,000 through 86,400,000 ms. `claim_cold_export_segment_v1` requires
    `p_lease_ms` and has no default.

### Maintenance and health bounds

The default work bounds are:

| Work                   | Default bound               |
| ---------------------- | --------------------------- |
| Terminal tasks         | 1,000 per batch             |
| History partitions     | four per category           |
| Default-partition rows | 10,000 per category         |
| Schedule occurrences   | 10,000 per maintenance pass |

When a health snapshot counts, it scans at most 100,001 terminal outcomes and 100,001 statistic
buckets. The snapshot flags a capped count. A capped count is exact until the cap, and it is a
lower bound.

Each of the two terminal retention walks of the snapshot examines at most
`terminal_retention_walk_rows_internal_v1()` index rows, 1,000, after its start. A walk that reaches
the cap with no eligible row reports no boundary, so its row lag is null. A walk that found an
eligible row reports the earliest due instant among the rows that it examined, so the lag is then a
lower bound. Since schema version 103, a walk starts after the held rows that an earlier poll passed,
while none of them can become eligible, so the next poll does not read them again. When cleanup falls
behind, `terminal-cleanup-backlog` reports it: a terminal cleanup pass that ends with a full batch, or
that deleted rows and ends with a main position after its time budget, records
`terminal_cleanup_backlog_since`. A pass that deletes nothing records no backlog. When terminal
cleanup has work and does not complete a pass for longer than `row_retention_lag_ms` plus
`terminal_cleanup_interval_ms`, `terminal-cleanup-stalled` reports it. That reason reads no walk.

One terminal cleanup batch examines at most `terminal_prune_slice_rows_internal_v1(p_limit)` outcome
rows for each tier batch that it runs: four times its share of the limit, at least 1,000 and at most
100,000. One `prune_terminal_tasks_v1` call runs at most three tier batches. It deletes at most
`terminal_task_prune_limit` tasks. The `terminal_tasks` phase of one pass repeats batches while a
batch fills or a main position remains, and it starts no batch after one second. Thus one pass
runs for about one second plus one batch.

The health snapshot and the dashboard reads that embed it disable JIT for themselves. The reason
is that compiling their plan costs much more than executing them. Their remaining cost follows the
live depth of `task_runtime`. It is approximately tens of milliseconds at a few thousand ready
rows. It is a few hundred milliseconds at 200,000 ready rows.

`dashboard_task_detail_v1` disables JIT for the same reason. It reads one task.

### Planner statistics of an empty task table

Each task insert runs foreign key checks on `workhorse.task`. For example, a trigger inserts the
`task_query` row of each task, and that row references `task.id`. PostgreSQL checks the reference
with `SELECT 1 FROM ONLY workhorse.task x WHERE id = $1 FOR KEY SHARE OF x`. The check runs once for
each task row, inside the task insert statement. The plan of that check depends on the size of
`task` that `pg_class` stores. One stored state can make the check slow (SM-2084):

1. A routine or an operator deletes every row of `task`. The table keeps its pages.
2. An `ANALYZE` runs before a `VACUUM` removes the empty pages. It stores `reltuples` 0 and
   `relpages` above 0. `vacuumdb --analyze-only` does the same.
3. A `VACUUM` that cannot truncate the table also stores that state. A lock conflict, an old
   snapshot, or `vacuum_truncate` set to off stops the truncation.
4. The planner multiplies the stored density of 0 rows for each page by the current pages. Thus it
   estimates 0 rows for `task` at every size, until the next `ANALYZE` or `VACUUM`.

With an estimate of 0 rows, `task_pkey` and `task_created_retention_idx (created_at, id)` can have the
same cost for the check. The planner examines the index with the newest OID first, and it keeps the
first path of an exact tie. In an installation from the schema, the retention index is newer than
`task_pkey`, so PostgreSQL 15 to 18 choose it in a tie. The column statistics of `created_at` give the
retention index a higher cost, but only when `task` has enough pages. In tests, the retention index
won on each version when `task` had no column statistics. With column statistics, it won after a
`DELETE` of 10,000 tasks on PostgreSQL 15 to 17 and of 5,000 tasks on PostgreSQL 18.

A check that uses the retention index reads all of that index, and the index also holds the rows of
the current statement. A session keeps the plan of the check until the statistics of `task` change.
Thus each insert reads more index pages than the one before it. The time of one statement grows
with the square of its rows. Each next `enqueue_batch_v1` call of the session takes longer than the
one before it. On PostgreSQL 18.7, after a `DELETE` of 20,000 tasks and an `ANALYZE`, one `INSERT`
of 20,000 tasks took 11.7 s. On a table without that state, the same `INSERT` took 1.0 s.

The threshold for automatic analysis is `autovacuum_analyze_threshold` plus
`autovacuum_analyze_scale_factor` times the stored rows. With the defaults and 0 stored rows,
more than 50 committed row changes make `task` eligible for automatic analysis. The threshold
does not specify when PostgreSQL updates the statistics. A batch accepts at most 1,000 requests.
Many batches can share one transaction. Their changes do not count until that transaction commits.

**Check the risk.** `workhorse health` reads `pg_class` separately from the health snapshot.
If `reltuples` is 0 and `relpages` is above 0, the CLI warns on standard error, also with `--json`.
It checks no task rows, so it can warn before the first batch and after a refill. If the read fails,
the CLI warns that it could not check the statistics. Neither warning changes the exit code, the
`QueueHealth` object, or the verdict that the SDKs and the dashboard read.

Compare the stored estimate with the first 1,000 visible rows. On a nearly empty table, this query
can read all the pages. Use it for diagnosis, not for each health poll.

```sql
SELECT c.reltuples, c.relpages, s.last_analyze, s.last_autoanalyze,
       (SELECT count(*) FROM (SELECT 1 FROM ONLY workhorse.task LIMIT 1000) AS sample)
         AS visible_rows_up_to_1000
  FROM pg_catalog.pg_class AS c
  LEFT JOIN pg_catalog.pg_stat_user_tables AS s ON s.relid = c.oid
 WHERE c.oid = 'workhorse.task'::regclass;
```

If the query finds 1,000 rows and `reltuples` is 0 or very small, the stored count is too low.
The CLI checks only the zero density, not a small positive estimate. A value of -1 means that
PostgreSQL has no estimate yet. Neither the counts nor the times identify the index.

**Check the plan.** In a separate session, ask PostgreSQL for the generic plan of the same lookup.
Use the same role and planner settings as the producer.

```sql
BEGIN;
SET LOCAL plan_cache_mode = force_generic_plan;
PREPARE task_key_check(uuid) AS
  SELECT 1 FROM ONLY workhorse.task AS x WHERE id = $1 FOR KEY SHARE OF x;
EXPLAIN EXECUTE task_key_check('00000000-0000-0000-0000-000000000000');
DEALLOCATE task_key_check;
COMMIT;
```

Look for an index scan or a bitmap index scan on `task_created_retention_idx` instead of `task_pkey`.
This shows a new plan, not the plan that a producer already uses. To check the actual scans, run
this query before and after an isolated enqueue in the same transaction on a test database:

```sql
SELECT pg_stat_get_xact_numscans('workhorse.task_pkey'::regclass) AS primary_key,
       pg_stat_get_xact_numscans('workhorse.task_created_retention_idx'::regclass) AS retention;
```

Subtract the first counts from the second. With one retention scan per inserted task and no primary
key scans, the check uses the retention index. Other reads of these indexes can change the counts.

**Correct the statistics.** If the table holds rows again, run `ANALYZE workhorse.task` and check
the plan again. Keep autovacuum on for `workhorse.task`. If the table is empty:

1. After you delete every task, run `VACUUM (ANALYZE) workhorse.task`, not only `ANALYZE`.
2. Make sure that `relpages` of `workhorse.task` is 0 after the `VACUUM`.
3. If `relpages` is above 0, find what stops the truncation. Look for a session that holds a lock
   on `task`, and for an old snapshot in `pg_stat_activity.backend_xmin`, `pg_prepared_xacts`, or
   `pg_replication_slots.xmin`. Also look at the `vacuum_truncate` setting.
4. When nothing stops the truncation, run the `VACUUM` again.

After the `VACUUM` truncates the table, `relpages` is 0. The planner then estimates the rows from
the current pages and the column widths, and the check uses `task_pkey`.
`typescript/core/test/integration-task-foreign-key-plan.test.ts` records the plan choice in each of
these states.

### Task notifications

`NOTIFY` is a wake hint. Polling stays the mechanism that gives correctness.

#### Shared listener

`Worker.run()` subscribes through a process-local `TaskNotificationHub`. The key of the hub is the
exact identity of the notification connection.

- `Queue.supportsTaskNotifications()` checks that capability.
- `Queue.subscribeToTaskNotifications()` returns a `TaskNotificationSubscription`.
- Its `close()` removes that worker. After the final subscriber closes, it also closes the hub.

Thus a node-postgres pool reserves one shared connection for `LISTEN workhorse_tasks`. This is
true for any number of subscribing `Queue` or `Worker` objects.

The hub takes its connection from the pool of the queryable:

| Adapter              | Pool source                            |
| -------------------- | -------------------------------------- |
| Drizzle              | `pool` option, or else `$client`       |
| TypeORM              | `pool` option, or else `driver.master` |
| Prisma, Kysely, Knex | `pool` option                          |

The key of the hub is that pool object. Its capacity is `options.max`.

#### Polling-only cases

- `listeningPool` supports notifications only for a pool with a known `options.max` above 1. A
  queryable without a pool, or a pool with no `options.max`, has no listener.
- A `Worker` on a Workhorse `Queue` needs a pool with a known `options.max` of at least 3, so its
  queue always supports notifications. A worker never polls because its pool is small.
- A custom `WorkerQueueApi` that returns no subscription has no listener. It has no
  `subscribeToTaskNotifications`, or the method returns `null` for every queue.
- If `Worker.run()` starts with no subscription, it logs `workhorse.worker.polling_only` at warn
  level once after `workhorse.worker.started`.
- If `Worker.run()` starts with a subscription, it waits up to a 5,000 ms startup grace period for
  `LISTEN` to succeed. If the listener is still not listening after 5,000 ms, the worker logs
  `workhorse.worker.polling_only` once for that outage. If the listener drops after it connected,
  the worker logs `workhorse.worker.polling_only` at once, once for each disconnect.

The capability check sees the shape of the pool, not its pooling mode. A transaction-mode pooler
accepts `LISTEN` but never delivers a notification. In that case, the check still reports the
capability, and the fallback poll does the work (see
[Connection poolers](overview.md#connection-poolers)).

#### Wake routing

- A queue-name payload wakes the matching subscribers. `*` wakes all subscribers.
- `promote_v1`, `run_task_now_v1`, `recover_expired_v1`, `sync_concurrency_policies_v1`, and
  `sync_rate_limit_policies_v1` notify once per distinct affected queue.
- Task notifications abort only the `dispatchWakeController` of the dispatch loop.
- Maintenance and registration keep their configured sleep cadence through `wakeController`.
- Lifecycle changes abort both controllers.
- Repeated notifications never create concurrent claim loops.

#### Listener failure and reconnect

If the listener gets an error or end event, it releases the failed client and wakes all
subscribers. It then connects again after exponential delays from 100 ms through 5,000 ms with
±10% jitter.

The initial connection and every reconnect also wake all subscribers. Thus work that commits
during the gap gets an immediate claim.

`WorkerOptions.onNotificationError` observes failures. These failures never cause dispatch to fail.
If `onNotificationError` throws, that never stops the listener.

The final subscriber sends `UNLISTEN` and releases the shared connection. Then the normal worker
drain can finish. That subscriber still observes an `UNLISTEN` failure. The listener keeps its
`error` handler until the release. `UNLISTEN` has 1,000 ms to finish. After that deadline, the
listener reports a failure and releases the client with the error. This release destroys the
connection.

### Polling cadence

| Case                                        | Wait                                                |
| ------------------------------------------- | --------------------------------------------------- |
| Active listener, `Worker.run()`             | 5,000 ms default fallback poll, ±10% jitter         |
| Notification after an empty claim           | Random delay from 0 through 50 ms before claiming   |
| Claim that released every task              | None; the release run claims again at once          |
| End of a release run                        | The next empty wait; a notification does not end it |
| Explicit `pollMs`                           | Replaces both bases; no cap with an active listener |
| No active listener, first empty wait        | 250 ms, ±10% jitter                                 |
| No active listener, consecutive empty waits | Double through a 5,000 ms cap, ±10% jitter          |
| `runOnce()`                                 | No wait; never opens a listener                     |

A release run ends at a claim that returns a task that the run already released, at its tenth
claim, or at a claim that returns no task
([Task lifecycle: Continuous loop](lifecycle.md#continuous-loop)).

Every pass uses authoritative `claim_many_v2` transitions.

`nextDispatchPollMs()` computes each wait in this order, which
[ADR 0112](../decisions/0112-define-the-poll-wait-order-and-the-worker-interval-range.md) sets for
every SDK:

1. It takes the base: `pollMs` if the caller set it, else 5,000 ms with a live subscription and
   250 ms without one.
2. With a live subscription, the wait is the base, without backoff or cap. Thus an explicit
   `pollMs` above 5,000 ms keeps its value.
3. Without a live subscription, it doubles the base once for each empty claim after the first, and
   caps the result at 5,000 ms. The cap also applies to an explicit `pollMs`.
4. It applies ±10% jitter after the cap, and the wait is at least 1 ms. Thus the longest wait
   without a live subscription is 5,500 ms. The TypeScript worker also bounds the wait at
   `MAX_TIMER_DELAY_MS`, 2,147,483,647 ms.

Python, Ruby, the JVM, and .NET refresh the registry from the dispatch loop. After the jitter, they
cut the wait to the registry interval, unless registration is off. With the default 5,000 ms
registry interval, their longest wait is 5,000 ms. The .NET worker also cuts the wait to the time
until its next maintenance tick. TypeScript, Go, and Rust refresh the registry and run maintenance
on their own timers, so their dispatch wait does not depend on these intervals.

Each SDK writes the configured poll interval to `worker_registry`, not the wait it computes.
Without an explicit value, Go writes 5,000 ms unless `PollingOnly` is set, Rust writes 5,000 ms
when it expects a listener, and the other SDKs write 250 ms.

`nextDispatchPollMs()` reads `isListening()` of the subscriptions before each wait. Thus a listener
that has not run `LISTEN` yet, or that reconnects after a lost connection, counts as no active
listener. A query-only adapter never has one. When `LISTEN` succeeds again, the next wait uses the
5,000 ms base.

When a live subscription is lost, the listener clears its listening state and then wakes the
worker. Thus a 5,000 ms wait that started while the subscription was live ends at once. When the
worker chooses a wait without a live subscription, and its previous wait had one, the backoff
restarts: the count of consecutive empty claims becomes at most 1. Thus the empty claims of the
live period do not count, and the first wait after a loss is 250 ms. Go, Rust, Python, Ruby, the
JVM, and .NET follow the same rules. The `subscription-recovery` runtime fixture checks them in
every SDK.

### Dashboard refresh and build reuse

The dashboard SPA shares reads and pauses auto refresh in some cases. The build records
fingerprints so that tests can reuse it.

#### Request sharing

The SPA shares identical in-flight reads by route and filter.

- Background refreshes skip an identical pending page request.
- After a mutation, a foreground refresh waits for an older read and then fetches the committed
  result.
- A failure releases the pending entry, so a later refresh can try again.

#### Auto refresh pauses

Auto refresh pauses while a refresh could replace data that the operator reads or edits.
[Dashboard: Pause conditions](dashboard.md#pause-conditions) lists every condition, its source, and
its priority. That page also owns the resume countdown and manual refresh.

A pinned task listing is one of these conditions. The listing is pinned to a cursor or to a page
after the first page. Update-time ordering moves tasks out of the pinned window, and a refresh
reports exactly those tasks.

#### `dashboard_system_v1`

`dashboard_system_v1` captures one timestamp. It uses that timestamp for its window bounds and for
its response timestamp.

A materialized CTE reads the current statistics window once. That read gives the outcomes,
summaries, queue-wait percentiles, queue rates, and failing types. A separate read gets the
previous comparison window.

Older clients can still call the retained `dashboard_system_v1`.

#### Build fingerprints

After `pnpm build` completes the full build, it records source and output fingerprints.

- `pnpm build:check` rejects missing or stale artifacts.
- The `test:packed:built`, `test:site-smoke:built`, and `test:demo-smoke:built` commands check
  those fingerprints before they run tests.
- Standalone test commands build first. `pnpm check` and smoke CI reuse one full build.
- If you pass `--reuse-build`, the demo smoke harness copies those verified outputs into its
  isolated source checkout. It keeps its clean dependency installation and does not compile again.
