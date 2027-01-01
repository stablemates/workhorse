# JVM changelog

The versions and release notes of the three JVM artifacts live here: `run.workhorse:workhorse`,
`run.workhorse:workhorse-kotlin`, and `run.workhorse:workhorse-spring-boot-starter`. The three
artifacts always carry one version. It is the version that the other SDKs carry, because every
release tag names one commit.

Workhorse is stable from 1.0.0 and follows Semantic Versioning: a 1.x minor or patch release does
not break a governed surface. The 0.x releases were a public beta, and any 0.x minor release could
change behaviour. From `0.1.0` the schema upgrades in place: every release ships ordered
migrations, and inside a major line a migration only adds.

## Unreleased

### Added

- The queue, worker, and task type filters of the embedded dashboard accept several values on the Tasks page and on the Events
  page. A filter menu reads only the values that contain the text that the operator types.
  Several values need schema 148.

### Changed

- The starter requires Spring Boot 4.1 or newer. Spring Boot 4.0 reached the end of open-source
  support on 2026-12-31. Upgrade Spring Boot before you install the next minor release of the starter.
  CI tests the starter on Spring Boot 4.1 and 4.2.

## 1.5.0 — 2026-12-18

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v143**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.4.2 to 1.5.0

If you restrict grants, pause affected callers before migration. Existing workers also use the new functions.

1. Run `workhorse schema migrate` with the new CLI before deployment.
   Migrations 0141 through 0145 move the schema from version 139 to **144**. SQL protocol 5 does not change.
   Migration 0144 raises the minimum to 143. Complete migration 0145 for the weighted budget fix.
2. Verify [the required grants](../docs/upgrading.md#enable-the-new-task-operations) before you resume callers.
   Keep termination permission separate from cancellation permission.
3. Upgrade all workers, producers and dashboard hosts before you use negative priorities.
   Reload open dashboards. Older hosts reject page cursors with negative priorities.

### Task operations on the full tier

Use read committed isolation for these writes. For the first three operations, use a new handler version.
Start matching workers before you enqueue the tasks.

- **Checkpoint retries.** Workhorse counts each start before the operation. A timer releases the
  lease between starts without a new task attempt. Do not combine retries with checkpoint permits.
- **Compensation.** Register cleanup before the operation. If the task fails or ends canceled,
  Workhorse records pending cleanup with the outcome. A later tick enqueues the cleanup task.
- **Published state and task updates.** Publish state on each claim. Workhorse saves the decision,
  result and any state change together. The update receipt stays with the task after the claim ends.
- **Termination.** An operator can call `Admin.terminateTask` or `Admin.terminateTaskSuspend`
  even if the task has no handler version. Workhorse ends the task as canceled and rejects later
  writes from the claim. It does not stop the process. Cancellation of active work stays cooperative.

Keep a worker running ticks at read committed to dispatch cleanup.
See [ADR 0147](../docs/decisions/0147-keep-durable-operations-with-the-task.md).

### Claim past exhausted named budgets

Migration 0141 lets a claim retry once without exhausted named budgets if a full window of ready tasks starts nothing.
This lets a worker claim unrelated tasks in the same queue without a priority change.
The retry checks up to 100 candidates among the first 1,000 ready tasks with a compatible route.

If the first task costs more than the remaining tokens, it waits. With migration 0145, a later
claim round no longer treats this wait as exhausted concurrency.

### Set priorities below zero

Set a task or recurring schedule priority from -100 through 100. The default stays 0.
Workers claim higher priorities first. A steady supply of ready tasks at 0 can delay a task at -1 indefinitely.
Migrations 0142 and 0143 widen and validate the priority checks.

### Inspect task details in the dashboard

The task drawer and task page distinguish **Reported progress** from **Saved checkpoints**.
Each progress update replaces the previous one. Later attempts can reuse checkpoint results.
The overview separates task settings from current queue limits.

The execution tree uses compact rows for more than five children. For more than 20 children,
search the available links by name, type or ID, or filter by recorded outcome.
The join count still covers all children.

## 1.4.2 — 2026-12-15

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v134**, Java **21** or newer, and PostgreSQL **15** or newer.

### Retry missing task group callbacks

A worker tick now retries a failed callback enqueue up to 10 times. The group stays finished.
Workhorse skips each callback that already has a task. A callback can run late, so make any
cleanup action safe to repeat with the callback before you migrate.

Run `npx --package @stablemates/workhorse@1.4.2 workhorse schema migrate` to apply migration 0140
(schema 139). SQL protocol 5 does not change. Earlier failures need an explicit recovery request.
See the [upgrade notes](../docs/upgrading.md#upgrade-from-141-to-142).

## 1.4.1 — 2026-12-15

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v134**, Java **21** or newer, and PostgreSQL **15** or newer.

### Limit activity chart reads

The dashboard can time out when the activity chart covers many tasks or the database keeps a long history.
Run `npx --package @stablemates/workhorse@1.4.1 workhorse schema migrate` to apply migration 0139 (schema 138).
The chart now matches outcomes
to recent attempts and task types in the selected period. It still finds older rows when necessary.
The SDK still requires schema 134 and SQL protocol 5.

Before migration, [check the grants for custom dashboard roles](../docs/upgrading.md#upgrade-from-140-to-141).

## 1.4.0 — 2026-12-14

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v134**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.3.x to 1.4.0

**Check grants before migration.** Follow the [upgrade order](../docs/upgrading.md#upgrade-from-13x-to-140).
Check the default privileges of the role that creates the objects. If grants are missing, pause affected callers before migration.
Include workers, maintenance processes and both read-only and writable dashboard hosts.
If you grant access by column, check the queue name grants for outcome writers and dashboard readers.

1. Run `workhorse schema migrate` before you start any 1.4.0 process.
   Migrations 0114 through 0138 move the schema from version 112 to **137**.
   Migration 0138 commits batches of up to 5,000 outcomes. If it stops, the schema stays at 136.
   Check for invalid indexes before you retry. The migration skips completed batches.
   The SDK requires at least version **134**. SQL protocol 5 does not change.
2. Grant and verify the required table and function privileges as described in the
   [upgrade notes](../docs/upgrading.md#function-grants-for-restricted-callers).
3. Resume the affected callers. Then deploy the new processes.

### Dashboard counts show estimates and lower bounds

Apply migrations 0137 and 0138 to install schema 137. The sidebar and Queues page count
rare outcomes exactly. If you restrict `EXECUTE`, check the three new
[dashboard grants](../docs/upgrading.md#function-grants-for-restricted-callers) before migration.

### Checkpoint forks

Migration 0135 installs schema version 134. All seven SDKs require it because they share the
SQL statements. Only the TypeScript operator client exposes the checkpoint fork methods.

Workers in all seven SDKs can run the new task. If the handler supplies the same input, it reuses the copied result.
If the input differs, the task fails without a retry. Neither case runs the checkpoint operation or charges its permit budget.

After migration 0135, affected writers need `INSERT` on `workhorse.task_fork_barrier` even on 1.3.x with `EXECUTE` through `PUBLIC`.
Group member and callback writers also need `SELECT (id)` on `workhorse.task`.
Without these grants, a group can finish without its callback. Check for a `callback_failed` event with code `42501`.
A later grant does not retry the callback. Check whether the work is still necessary before you enqueue a replacement.

### Require PgJDBC 42.7.15 or later

Upgrade `org.postgresql:postgresql` to 42.7.15 or later for the
[PgJDBC security fixes](https://github.com/pgjdbc/pgjdbc/releases/tag/REL42.7.15).
`Queue`, `Admin`, and `Worker` reject older drivers at startup. If Spring Boot manages an older
driver, [override its version](../docs/compatibility.md#supported-versions) in Maven or Gradle.

### Receive signals in order

Use `sendInboxSignal` to send a signal before or during a wait on a full-tier task.
Set a handler version at enqueue. Pass that exact version on every inbox send.
Give `receiveSignal` a stable ID for each signal. A retry returns the same payload
for that ID. A send to a legacy signal wait still requires an open wait.
Migration 0133 adds the inbox. The SDK requires schema version 134 and SQL protocol 5.

### Named child joins

Set a handler version on the parent. A parent without one fails on a named join. Each child
can have its own handler version. It does not inherit the version of the parent.

Java and Kotlin handlers can call `runChildIn`, `runChildrenIn`, and `runChildrenAllIn` in sequence.
Pass a join name of 1 to 200 characters first. Replay the joins in the same order. Do not mix
named and unnamed joins in one task. Each join needs at least one child. Child names must be
unique within a join but can repeat in another join. A task can create at most 100 children in all.

Set `cancelWithParent` to true for each child that needs a cancellation request from its parent.
A tick delivers the request. Do not change this option on replay.

Migration 0131 adds named joins at schema version 130. Migration 0132 checks the stored rows at
version 131. The SDK requires version 134 or later.
Run `workhorse schema migrate` before you deploy this release.

### Handler versions

Set `handlerVersion` on a direct enqueue to require an exact version on either tier. Register
`handleVersioned` or use `handleBatchVersioned` for a batch. The worker also accepts tasks without a
version. Apply migrations 0126 through 0138 before deployment. The SDK requires schema 134 and
SQL protocol 5. See [the rollout steps](../docs/decisions/0139-route-tasks-by-handler-version.md#rollout-and-recovery).

### Breaking change: the SDK generates the worker ID (SM-2138)

1.4.0 makes a one-time exception to SemVer. There is no deprecation period.
Each worker gets a read-only ID at construction, even without registration. Do not parse its suffix.

- Remove the worker ID option or change it to a display name. Rebuild applications that use the
  removed members. Use `workerName` in TypeScript, Java and Kotlin, `worker_name` in Python, Ruby
  and Rust, and `WorkerName` in Go and .NET. Use `workhorse.worker.worker-name` in Spring Boot and
  `Workhorse:Worker:WorkerName` in .NET configuration. Shorten labels to 1 through 256 UTF-8 bytes.
- In Java, add `workerName` after `workerId` in `WorkerInfo` record patterns before you recompile.
  The earlier constructor still works.
- In Python, pass `worker_name` instead of assigning to `Worker.worker_id`. In Python and Ruby,
  construct a worker in the child after a fork. In TypeScript, add `worker name` to exhaustive
  checks of `NameSizeLimitError.kind`.
- Before each pause or resume, read the exact ID from the worker or registry. Do not save a
  replacement ID in deployment configuration. Names can repeat. Stop a script that needs one
  live match if it finds none or more than one. Pause the queue to stop claims across deployments.
- Remove old IDs from `configuredWorkers` as workers leave. Supply a generated ID to show a
  worker before registration. For dashboards and alerts, find current IDs by name or filter by
  queue. Keep historical ID and name pairs outside Workhorse. After a crash, allow for a temporary
  `offline` count in `workhorse.worker.count`.

Give old workers and direct SQL callers distinct IDs. Before reusing an old ID, stop its worker
and wait for all writes to finish, also after a rollback. Run `workhorse schema migrate` before
starting new processes. Migration 0122 adds `worker_name` and `register_worker_v2`. The new SDKs
require schema 134. Migration 0123 validates the constraint at schema 122.
Old callers can still use `register_worker_v1`, which writes a null name.

### Checkpoint permits

Java and Kotlin handlers on the full tier can give `checkpoint` a `CheckpointPermit` outside a batch.
The worker charges the named budget before the operation starts. A saved result costs nothing.
If the budget has too few tokens, the task can suspend and restart in the same attempt.
The first valid overlapping call for a name selects the permit. The cost defaults to one token.
Kotlin suspend calls keep their entry order even if a later call starts on its virtual thread first.
This order also applies when neither checkpoint call uses a permit.
If the permit check or the save after a grant reports a stale fence, no new checkpoint operation
starts on that fence, even without a permit. A handler can still read a saved value.

Use a worker pool that gives idle connections and exposes the pgjdbc transaction state. The worker
checks that state before and after each permit decision and the save after a grant. A pool can
start with autocommit off. Do not use a data source bound to an application transaction.

Do not call checkpoint, suspension or child methods from the operation. Do not wait for another
checkpoint in the same activation. A crash before the save can cause another charge and another call.
Use the task ID and checkpoint name as the idempotency key at the provider.

### Identify a failed task that blocks redrive (SM-2135)

Migration 0119 moves the schema to version 118.
Run `workhorse schema migrate` before you roll out the new processes.
If a new copy needs a task type above 256 UTF-8 bytes, a dry run and execution both refuse the
page. The SDK reports `NameSizeLimitException`
with the source ID. The dashboard returns 400 `BAD_REQUEST` with that ID for a single redrive,
a page, or a dry run through `previewRedriveDeadLetters`. No copy or event on the page remains.
An unchanged retained request still replays its original target. A dry run also reports a conflict
if the actor or reason changed.

### Request cancellation of a child when the parent is canceled

Set `cancelWithParent` to true on a single child or on each child you select in a set.
By default the child keeps running. A tick delivers the request. A child can finish before
delivery. An active child keeps its lease until it stops or the lease expires.

The 14-, 15- and 16-argument `EnqueueOptions` constructors still work. If you use a Java record pattern
to read `EnqueueOptions` from 1.3.x, add `budgetCost`, `handlerVersion` and `cancelWithParent` at the end, in that order.

Migration 0130 adds this policy. The SDK requires schema version 134 and SQL protocol 5.
Run `workhorse schema migrate` before you deploy this release.

### Continue with a new task ID

A single full-tier handler can end with `context.continueAsNew(payload)`.
The source succeeds with JSON null. The successor keeps the handler version and deadline, but starts without the
source history. See [bounded continuation](../docs/architecture/lifecycle.md#bounded-continuation)
for restrictions and cancellation. Migration 0134 adds this option. The SDK requires schema
version 134 and SQL protocol 5. Run `workhorse schema migrate` before rollout.

### Cooldown for a named budget

Full-tier handlers, including batch handlers, can call `context.cooldown(budgetName, delay)`.
The SDK rounds the `Duration` to the nearest millisecond, half up. Use 1 through 86,400,000 ms.
The call returns the `Instant` when the budget starts to refill. If the budget does not exist or
has no rate limit, Java returns `Optional.empty()` and a Kotlin suspend handler gets `null`.

Migration 0118 adds cooldown. Migrations 0120 and 0121 add and validate the cost of a named budget.
Migration 0124 adds checkpoint permits. The SDK requires schema version 134.
Run `workhorse schema migrate` before you deploy this release.

### The worker reads the clock once for each schedule result

The worker reads the clock once after `fire_due_schedules_v2` returns. Time to process earlier
rows no longer increases `workhorse.schedule.lag` for later rows. No schema change or upgrade step
is necessary.

### Breaking: a task type or a worker queue name of more than 256 bytes is an error

A dashboard read had to handle a task type or a worker queue name of any length. Now each write
refuses a name of more than 256 UTF-8 bytes. **This breaks a name that the earlier release
accepted.** A task type of 257 bytes or more, and a worker queue name of 257 bytes or more, the
first or another one, are now errors
([ADR 0133](../docs/decisions/0133-limit-task-types-and-worker-queue-names-to-256-bytes-on-write.md)). A name of exactly 256 bytes still works. A non-ASCII character has more
than one byte, so count bytes, not characters.

- Migration 0115 moves the schema to version 114 and changes no stored row. `enqueue_batch_v1`,
  `enqueue_debounce_v1`, `enqueue_throttle_v1`, `sync_schedule_definitions_internal_v1`,
  `sync_contract_definitions_v1`, `register_worker_v1`, and `redrive_v1` refuse a longer name
  with SQLSTATE `P0001`. The new SDK also needs the redrive checks of migration 0119.
- The JVM SDK throws `run.workhorse.NameSizeLimitException` (a `WorkhorseException`, with
  `kind()`, `actualBytes()`, and `maxBytes()`) before any statement. An enqueue, a task group
  callback or member, the queue of a child task, `syncSchedules`, `syncContracts`, `QueueOptions` with a longer
  default queue, and `Worker.Builder.queues` throw it. The Kotlin and Spring Boot modules use the
  same checks. Before, a longer queue name of an enqueue threw `IllegalArgumentException`. Catch
  `NameSizeLimitException` for that case now.
- The task type of a child task is the exception. The SDK does not check it first, so the replay
  of a parent that started before the upgrade still gets its stored child. PostgreSQL refuses a new
  child with a longer task type.
- During the rolling deployment, a process of an earlier release that writes a longer name gets
  the plain database error, not the typed error.
- If a parent can replay a stored child request, keep the old task type for that replay.
  Wait until the parent is terminal before you rename the type. A different type causes a replay
  conflict for a single child or a child set. The [upgrade notes](../docs/upgrading.md) show
  how to find these parents and use a different handler for new parents.
- For new tasks, use task types of at most 256 UTF-8 bytes. Check schedule definitions and payload
  contracts too. Apply the same limit to each queue name of a worker. A schedule name does not have
  this limit. The dashboard still reads stored rows with longer names. A new redrive of a failed
  task with a longer task type is an error.

### Breaking: stricter dashboard requests

The dashboard now refuses a duplicate key in any request object, including a payload. Before, it
kept the last value. The limit of 1,000 characters per number after an optional minus sign stays.
A number past the double range now gets the same message as in the other hosts.

### Set a minimum interval between claims

In Java and Kotlin, use the Java factory `RateLimit.every(interval)` with a `java.time.Duration`.
The rate has one token per interval and a burst of one for a queue, a key, or a named budget.
Before the sync statement, the SDK rounds to the nearest millisecond, half up, then checks the range.
A retry needs another token. The interval separates claims, not handler starts or HTTP requests.
No schema change is necessary.

### Set the cost of a task for a named budget

On the full tier, use `EnqueueOptions.builder().budget("vendor").budgetCost(2).build()` in Java
and Kotlin to set a cost of 2. The earlier `EnqueueOptions` constructor still works.
The cost must be an integer from 1 to 1,000,000 and requires a named budget. The default is 1.
If the cost is 1 or you omit it, the SDK sends the same request as before.

### Schedule catch-up and the dashboard activity chart

- Migration 0116 moves the schema to version 115. Across a daylight-saving gap, `latest` selects
  the greatest due instant, even if its wall-clock time comes earlier.
- Migration 0117 moves the schema to version 116. During a retry or a durable wait, the dashboard
  activity chart now uses the same worker as the task list.

### The failure record gets the context of the retry span

The worker now writes `workhorse.task.failure_processed` inside the `workhorse.retry` span
(SM-2133). A logger that reads the current trace context gets the span ID of the retry instead of
the span ID of the handler.

### The worker spans mark an error, and the routine metrics get their own loop label

A trace query on the error status now finds each failed statement in a worker span. If an error
leaves a `workhorse.claim`, `workhorse.complete`, `workhorse.retry`, `workhorse.recovery`, or
`workhorse.maintenance` span, the span gets the error status and one `exception` event (SM-2113,
SM-2117). The event has only `exception.type`, the full name of the exception class, the name that
the handler span records, and `exception.escaped`. Before, these spans ended without a mark. The
TypeScript worker marks these spans in the same way.

The maintenance metrics `workhorse.maintenance.runs`, `.rows`, `.duration`, and `.errors` of a
background routine now have a `workhorse.maintenance.loop` value of their own, as in TypeScript
(SM-2112). The value is `background_routines`, or `statistics_rollup` for a `stat_` phase. Before,
each phase had the value `tick`. A dashboard query or an alert that filters on `tick` now counts
only the phases of the tick. If it must also count the routines, add the two new values to the
filter.

### The dashboard host serves the statistics export

The dashboard host serves the new read procedure `statsExport`. It passes the validated input to
`dashboard_stats_export_v1` and returns its document: the rolling statistics, the current settings
of the queues, budgets, policies, and workers, and the source of each setting, with a `coverage`
section. The bundled dashboard offers the export as a download in the last section of the Settings
page. Migration 0114 moves the schema to version 113.

The host reads `windowDays` and `pairLimit` as the nearest doubles, as `JSON.parse` does in the
TypeScript host, and sends those doubles to SQL. A value past the double range, such as `1e400`, is
`BAD_REQUEST`. A value reads as 0 when it is closer to 0 than to the smallest subnormal double,
about `4.9e-324`, or exactly halfway (ties to even). `1e-20000` is such a value. The next section
extends the rule to each number of a request.

### The dashboard host reads each request number as `JSON.parse` does

The dashboard host reads each number of a request as `JSON.parse` reads it in the TypeScript host
([ADR
0132](../docs/decisions/0132-read-each-request-number-as-json-parse-reads-it-in-each-dashboard-host.md)).
A token with a fraction or an exponent reads as the nearest double in each field. A declared
integer field accepts an integral double, such as `2.0` or `1e0`, and the host sends it to SQL as an
integer. A number past the double range is `BAD_REQUEST` in each field, also in a signal payload, a
human decision, or a field that the procedure does not declare. The browser app cannot send such a
number, so the dashboard does not change for it.

- Before, the host refused an integral float, such as `1.0` or `1e0`, in an integer field such as
  `page`. Now it accepts it and sends the `Long` to SQL.
- An integer past the double range in a signal payload or a human decision is now `BAD_REQUEST`.
  Before, the host stored it. A smaller integer keeps its exact value.
- A number token of more than 1,000 characters is still `BAD_REQUEST`, as before.
- The host writes a double with the digits of `JSON.stringify` when `Double.toString` writes other
  digits, such as `5E-324` in place of `4.9E-324`. So PostgreSQL stores the same decimal from each
  host, and a signal retry through another host gets the same fingerprint.

### A worker writes its log records to standard output as JSON lines

Before, a worker without a logger wrote each record to `System.getLogger("run.workhorse.Worker")`
as text, and an event of the TypeScript catalogue also to OpenTelemetry. Now a worker writes each
record to one destination
([ADR 0131](../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
Without a logger and without an OpenTelemetry logs bridge, that destination is standard output, one
JSON object on each line, in the format that each Workhorse SDK writes. To write no record, set
`WORKHORSE_LOG_LEVEL=off`. A process that writes data to standard output and also runs a worker
must set `WORKHORSE_LOG_LEVEL=off` or call `Worker.Builder.logger`.

- The worker selects the destination for each record. If the application called
  `Worker.Builder.logger`, the record goes to that `System.Logger` only. Else, if the OpenTelemetry
  instance of the worker telemetry has a logs bridge, the record goes to OpenTelemetry only. Else it
  goes to standard output. A root handler of `java.util.logging` does not count as a logger. To keep
  the text records of before, call
  `Worker.Builder.logger(System.getLogger("run.workhorse.Worker"))`.
- A worker with `Worker.Builder.logger` and an OpenTelemetry logs bridge no longer writes to
  OpenTelemetry. A worker with only an OpenTelemetry logs bridge no longer writes to
  `System.Logger`, also for `workhorse.worker.run_failed` after a failed run of `start()`.
- `WORKHORSE_LOG_LEVEL` sets the threshold of standard output: `debug`, `info`, `warn`, or `off`.
  The default is `info`. `Worker.Builder.build()` now throws `IllegalStateException` with the
  message `WORKHORSE_LOG_LEVEL must be debug, info, warn, or off` for another value, also with a
  logger.
- `workhorse.task.completed` is now a debug record in each channel. A successful task gives one
  info record, `workhorse.task.execution_finished`.
- A failed heartbeat round writes the new warning `workhorse.worker.heartbeat_round_failed`, once
  for each worker of the round, with `workhorse.heartbeat.failure_reason` and `error.type`.
- The five worker events that only the JVM writes now also go to OpenTelemetry:
  `workhorse.task.release_failed`, `workhorse.worker.claim_isolation`,
  `workhorse.worker.claims_abandoned`, `workhorse.worker.run_failed`, and
  `workhorse.worker.stop_step_abandoned`.
- The body of `workhorse.worker.reporter_failed` names the reporter with its shared value, such as
  `Workhorse worker registration_error reporter failed`. Standard output and OpenTelemetry get the
  record at warn, and a logger gets it at `ERROR`.
- The worker writes `workhorse.handler.registered` in the order of registration, not in the order of
  the task type names.
- The enqueue records of a task group add in a handler context are worker records. They go to the
  destination of the worker. So does `workhorse.connection.release_failed` when the internal queue
  of the worker writes it.
- A `System.Logger` from `Worker.Builder.logger` gets each record through
  `log(level, null, text, attributes)`. The text is the same as before. The one parameter is an
  unmodifiable map of the attributes, with `event.name` first.
- If the application calls `System.out.close()`, the worker stops writing lines and reports this
  once to standard error.
- The Spring Boot starter gives the worker a logger on the SLF4J logger `run.workhorse.Worker` when
  the context has no `OpenTelemetry` bean and no `WorkhorseTelemetry` bean. The records then go to
  the logging of the application, such as Logback, at their levels, with each attribute as a
  key-value pair. With one of these beans, the starter gives no logger. The worker uses the
  `WorkhorseTelemetry` bean if the context has one. Else, if the context has one `OpenTelemetry`
  bean that Spring can select (the only one, or the `@Primary` one), the starter makes the telemetry
  on that bean. Else the worker uses the default telemetry, which reads `GlobalOpenTelemetry`.
  OpenTelemetry gets the records only when the instance of that telemetry has a logs bridge. Without
  one, the records go to standard output. A `WorkerCustomizer` bean that calls `builder.logger(...)`
  still sets the logger.

### The dashboard shows the task group name in its own column

This entry is about the dashboard that this SDK serves. Before, its Task groups page showed the
name of a group above the short ID, in the Group column. Now the list has a Name column after the
Group column, and the Group column shows only the short ID. The short ID is now the last eight
characters of the group ID. A group ID is a UUIDv7, so its first eight characters are a time, and
groups that were created at almost the same time had the same short ID. The Name column shows the
name in at most two lines, or a dash when the group has no name. The detail page of a named group
shows "Task group" above the name, and shows the name in at most three lines. The full name and the
full ID show when the pointer is on them.

## 1.3.0 — 2026-12-10

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v112**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.2.x to 1.3.0

**Migrate the schema before any 1.3.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.3.0 artifacts. Migration 0113 moves the schema from version
111 to version **112**, and the SDK compatibility floor rises from **110** to **112**, so
`Queue.assertCompatible()` refuses a schema below version 112. A 1.2.x process keeps working on
schema 112, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-12x-to-130) give each migration and step.

### Give a task group a name

Before, a task group had only an ID. Now new overloads of `Queue.createTaskGroup` and
`Queue.taskGroup` take a `String name` after the callbacks, with or without a caller's
`Connection`. The Kotlin module has the same overloads of `createTaskGroupSuspend` and
`taskGroupSuspend`, with a `name: String` parameter after the callbacks. Each overload from before
stays, so code that compiles against 1.2.0 compiles and runs without a change. The name is a label
for a person, for example `nightly import 2026-12-09`. It is not unique, and no call changes it.
Workhorse trims space characters from the name. The trimmed name must have 1 to 200 characters, or
the create call fails with a `DatabaseException` (SQLSTATE `P0001`) and creates no group. The SDK
does not trim or check the length of the name, so each SDK rejects the same names. In Java, a
`null` name gives a group with no name.

The `TaskGroup` record gets a last component, `name`. It holds the name, or `null` for a group
that has no name. The constructor from before stays and gives a group with no name. Each call that
returns a group gives the name: `getTaskGroup`, `sealTaskGroup`, `findTaskGroup`, the create calls,
`Admin.getTaskGroup`, `Admin.cancelTaskGroup`, and `ctx.taskGroup().get()` in a handler.
[ADR 0095](../docs/decisions/0095-add-task-groups-with-completion-callbacks.md) gives the reasons.

The SDK now calls `create_task_group_v2`, `get_task_group_v2`, `seal_task_group_v2`,
`cancel_task_group_v2`, and `task_group_for_task_v2`. The `_v1` functions stay in the schema.

### The embedded dashboard searches the task group list

The dashboard that this SDK serves has a search box on its Task groups page, and the `q` address
parameter holds the search. The search matches the name or the ID of a group. Each row of the list
shows the name of the group above its short ID, and the detail page of a group shows the name as
its title.
[The 1.3.0 entry of `CHANGELOG.md`](../CHANGELOG.md#search-the-task-group-list-in-the-dashboard-and-the-cli)
gives the rules of the search.

## 1.2.0 — 2026-12-08

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v110**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.1.x to 1.2.0

**Migrate the schema before any 1.2.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.2.0 artifacts. Migrations 0111 and 0112 move the schema
from version 109 to version **111**, and the SDK compatibility floor rises from **109** to **110**,
so `Queue.assertCompatible()` refuses a schema below version 110. A 1.1.x process keeps working on
schema 111, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-11x-to-120) give each migration and step.

### The worker warns about a late heartbeat renewal

A worker container can get too little CPU, for example during a deploy. Then its heartbeat rounds
run late, and a lease can expire while its task still runs. Before this change, the operator saw
the problem only in the `lease_expired` attempts. A renewal that PostgreSQL accepted late left no
record (SM-2103).

Now the worker reports a late renewal. A renewal is late when PostgreSQL accepts it and the local
lease window before it had less than one heartbeat interval (`Worker.Builder.heartbeat`) left when
the answer arrived. For each heartbeat round with a late renewal, the worker writes one warning,
`workhorse.worker.heartbeat_late`. The record carries `workhorse.worker.id`, `workhorse.task.count`,
the smallest remaining time in `workhorse.heartbeat.margin_ms`, and the threshold in
`workhorse.heartbeat.interval_ms`.

The worker also counts each late renewal in the new counter
`workhorse.worker.heartbeat.late_renewal`, with the unit `{renewal}` and no attributes. The worker
measures both times on its monotonic clock. Every SDK uses the same names and the same rule. The new
log event and the new instrument are additions.

### Set a default retry policy for a queue

Before, each task carried its own retry policy, and a task without one used the default of each
path. Now `Admin.setQueueRetryPolicy(queue, policy, audit)` sets a default retry policy for a queue,
and `Admin.getQueueRetryPolicy(queue)` reads it. An enqueue copies the default into each task of the
queue that has no retry policy of its own. A later change of the default does not change a task that
Workhorse accepted before it. A `null` policy clears the default. Each has an overload that takes a
`Connection`, and Kotlin adds `setQueueRetryPolicySuspend` and `getQueueRetryPolicySuspend`. The read
returns an empty `Optional` when the queue has no default.

Run the setter in its own transaction, as each queue administration call. A transaction that
composes it with another queue administration call or with an enqueue can end with SQLSTATE
`40P01`.

### The retry after an execution timeout does not change

A task without a retry policy still retries at once after an execution timeout, and the new attempt
can run while the handler of the timed-out attempt still runs. To delay that retry, give the task a
retry policy, or set a default retry policy for its queue.
[ADR 0130](../docs/decisions/0130-add-a-default-retry-policy-for-each-queue.md)
gives the reasons.

## 1.1.0 — 2026-12-05

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v109**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.0.x to 1.1.0

**Migrate the schema before any 1.1.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.1.0 artifacts. Migrations 0108, 0109, and 0110 move the
schema from version 106 to version **109**, and the SDK compatibility floor rises from **99** to
**109**, so `Queue.assertCompatible()` refuses an older schema. A 1.0.x process keeps working on
schema 109, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-10x-to-110) give each migration and step.

### A worker claims only the task types that it has handlers for

Before, a claim took the ready tasks of every type. A higher-priority task without a handler thus
came first in each claim, and the worker released it each time. The lower-priority tasks that the
worker could run waited behind it (SM-2085). Now each claim of `Worker.run()` and
`Worker.runOnce()` names the task types of the handlers and batch handlers of the worker. The
full-tier claim uses `claim_many_v2`, and the fast-tier claim uses `complete_many_and_claim_v2`. A
task of another type stays ready, keeps its attempt, and gets no `claimed` or `released` event. The
handlers of a worker do not change after `Worker.Builder.build()`, so each claim names the same
types. A worker without a handler claims no task.

The worker still releases a task that a claim returns without a handler. A claim without a filter,
as an older worker sends, can return one. The release run of [ADR
0126](../docs/decisions/0126-claim-past-the-tasks-that-no-handler-serves-before-the-release-wait.md)
does not change.

### Startup grace period before `workhorse.worker.polling_only`

A continuous worker with a notification subscription now waits 5,000 ms for `LISTEN` to connect
before it logs `workhorse.worker.polling_only`. If a connected listener drops later, the worker
logs the warning at once for that disconnect (SM-1835).

### Producer and schedule telemetry parity

`Queue` now records `workhorse.tasks.enqueue.outcomes` for every enqueue outcome and
`workhorse.tasks.enqueued` for each accepted task. `Queue.syncSchedules` now wraps synchronization
in the `workhorse.schedule.synchronize` span with `workhorse.schedule.definition_count` (SM-1609,
#1362).

### Connection cleanup, Spring Boot configuration, and dashboard host fixes

- Close the underlying PgJDBC connection when `UNLISTEN` fails, preserve heartbeat round deadlines
  across cleanup errors, and skip late heartbeat expiry settlements after an attempt ends (#1342).
- Add `workhorse.dashboard.statement-timeout` and `workhorse.dashboard.redact-error-stacks` to the
  Spring Boot starter (#1342).
- The JVM dashboard host adds queue mutation capability flags (`canPause`, `canPurge`,
  `canSetTier`, `canSetHistory`) (SM-1610), enforces request depth and cross-field validation
  rules, adds `Allow: POST` on 405 responses, translates canceled reads as 408 before connection
  release, and passes the cached queue health snapshot to `settings` and `system` reads (#1342).

## 1.0.0 — 2026-11-25

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Java **21** or newer, and PostgreSQL **15** or newer.

1.0.0 is the first stable release. It changes the promise of the release, not the code. The three
JVM artifacts have no API or behaviour changes in 1.0.0. The only change to the software is a label:
the dashboard of the JVM SDK no longer shows the "Public beta" badge beside the version.

The READMEs of the JVM artifacts no longer carry a release notice. [What SemVer
governs](../docs/versioning.md) states the promise of the stable line ([ADR
0127](../docs/decisions/0127-remove-the-stability-notice-from-the-readmes.md)).

### Upgrade from 0.17.x to 1.0.0

**Run the usual two steps.** Run `workhorse schema migrate` from the deployment pipeline, then roll
out the 1.0.0 packages. These are the same two steps as each 0.x minor since 0.1.0. 1.0.0 adds no
migration, so the command finds a current schema and changes nothing. The schema stays at version
**106**, and the SDK compatibility floor stays at **99**. 0.17 and 1.0 processes can use one
database at the same time, so the upgrade is a rolling deployment.

**1.0.0 removes nothing.** It removes no superseded SQL function, export, name, CLI flag, or
telemetry name, and it does not narrow `workhorse.protocol_version`. The entry of each 0.x minor
below lists the breaking changes of that release, with its upgrade steps.

**What 1.0.0 accepts.** The 1.0.0 SDKs use client protocol **5**. They accept an installed schema at
version **99** or higher. A clean installation of 1.0.0 installs schema version **106**, from
`sql/releases/0106.sql`, the same artifact as 0.16.0 and 0.17.0.

[The upgrade notes](../docs/upgrading.md#upgrade-from-017x-to-100) give each step.

### The public beta label retires, and SemVer governs twelve surfaces

1.0.0 retires the "public beta" label of the 0.x releases, and "stable" replaces it. From 1.0.0,
Semantic Versioning governs twelve surfaces: the SQL protocol and schema, the TypeScript, Python,
Go, Rust, Ruby, Java, Kotlin, and C# APIs, the `workhorse` CLI, the `dashboard/v1` wire contract,
and the OpenTelemetry instrument, span, and attribute names. A minor or patch release of the 1.x
line does not break a governed surface. [What SemVer governs](../docs/versioning.md) states what a
breaking change is for each surface. No API is experimental.

The seven lines stay in lockstep. If one line needs a major release, every line publishes that major
([ADR 0106](../docs/decisions/0106-keep-the-release-lines-in-lockstep-after-1-0-0.md)).

## 0.17.0 — 2026-11-24

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade from 0.16.x to 0.17.0

**Roll out the new processes. The schema does not change.** 0.17.0 adds no migration. The schema
stays at version **106**, and the SDK compatibility floor stays at **99**. A 0.16.0 database needs
no `workhorse schema migrate`. 0.16 and 0.17 processes can run on one database at the same time, so
the upgrade is a rolling deployment.

**Telemetry changes in every SDK.** In each SDK, 0.17.0 aligns the signals below with the TypeScript
records. Thus an alert or a dashboard that you built on 0.16.0 numbers can move after the upgrade.
Examine each alert and dashboard that reads these signals. Some differences between the SDKs stay,
such as the `error.type` value of each language. [`docs/parity.md`](../docs/parity.md) lists them:

- The error status of the `workhorse.handler` span. A lost lease alone no longer gives the span the
  error status with the type `LeaseLostException`. The span now records the handler error and then
  the error of a failed settlement statement. A refused acknowledgement gives the span the outcome
  `stale`, not `unknown`.
- `workhorse.tasks.retried`. The JVM count does not change. The TypeScript worker now also counts a
  retry that an attempt timeout schedules after a refused completion.
- The redrive and cancellation counts. The admin now counts `workhorse.tasks.redrive`, and the queue
  now counts `workhorse.tasks.cancellation`. Before, the JVM SDK counted neither.
- `workhorse.handler.executions`. An attempt without an outcome is no longer counted with the
  outcome `unknown`.
- Metrics and spans that were missing. The default telemetry reads the current `GlobalOpenTelemetry`
  instance at each use. With the OpenTelemetry API 1.57.0 or later, an application that sets the
  instance after the first use of the SDK now gets the telemetry. On an older API, such as the
  1.55.0 of the Spring Boot 4.0 BOM, the first use still installs the no-op instance, so set the
  instance before the first use.
- Log events. The SDK now writes more TypeScript log events, such as the enqueue events at debug.
  `workhorse.worker.registered` comes only when the registration changes.

**The .NET log records use new keys.** This is a breaking change for each query of .NET log records.
Each record of the .NET `Workhorse` package now carries its values under the `workhorse.*` keys of
the TypeScript record and under `error.type`. Before, it carried them under the names of its log
template, such as `WorkerId` and `ErrorType`. A query that reads a template name finds no .NET
record after the upgrade. [`dotnet/CHANGELOG.md`](../dotnet/CHANGELOG.md) gives each old and new
key. A query that reads only JVM records does not change for this reason.

**Fast-tier dispatch changes for a worker with a concurrency of 5 or more.** ADR 0076 changes two
rules for the worker of each SDK (SM-1833). At a concurrency of 5 or more, the refill batch is 2 or
more. Rule 13: while a plain claim is in flight, a fused completion below the refill batch now
claims the slot of its own task. Before, it claimed 0 tasks, and the worker could stay in plain
claims. Rule 17: a worker with more than one queue skips one fused refill when another queue had no
claim for one fairness interval. The interval is `pollInterval`, but at least 250 ms. Thus the
number of plain claims and of fused claims for each completion changes, and a claim rate on a
dashboard can move. A worker with more than one queue now claims from its other queues during a
fast-tier backlog.

[The upgrade notes](../docs/upgrading.md#upgrade-from-016x-to-0170) give each step.

### A worker reaches a task that it can run behind tasks that it cannot run

A worker with one slot claimed a ready task that it had no handler for. It released the task and
waited one poll interval before it claimed again. Each release put the task behind the other ready
tasks, but the worker waited again for each such task. Thus a task behind four such tasks waited
about 20 s with the default poll interval (SM-1905).

The worker now claims again at once after a claim that released every task, in `Worker.run()`. This
release run ends at a claim that gets back a task that the run released, at its tenth claim, or at a
claim that returns no task. Then the worker starts the release wait, as before. All seven SDKs do
the same (ADR 0126).

- A worker that has no handler for its only ready task now releases that task at most twice in each
  poll interval, not once. With one slot, the second claim gets the task back and ends the run.
- `Worker.runOnce()` does not change.
- A task without a handler at a higher priority still keeps the worker from the lower-priority
  tasks, because the release keeps the priority. SM-2085 records the schema change for this case.

### A busy fast-tier queue no longer keeps the worker from its other queues

While one fast-tier queue had a backlog, the fused refill of each completion kept every slot. Thus
the worker did not claim from its other queues until the backlog ended. Now, if another queue had no
claim for one fairness interval, the next fast-tier completion claims no task, and the next plain
claim continues the queue rotation. The fairness interval is `pollInterval`, but at least 250 ms. A
worker with one queue does not skip a refill (ADR 0076 rule 17, SM-1676, SM-1833).

A fused completion also no longer claims with limit 0 while a plain claim for its cohort is in
flight. At a concurrency of 5 or more, its slot then waited for the next plain claim, and after one
free slot the worker could stay in plain claims. Now the completion always refills the slot of its
own task. The change needs no migration.

### The handler span records the handler error and the error of a failed settlement

If a handler fails and a statement of the settlement then fails, the `workhorse.handler` span kept
only the handler error. The statement can be `fail_v1`, the reconciliation after a `stale` answer,
or the acknowledgement after a `cancel_requested` answer. The span now records the handler error
first and the error of the statement second, as in TypeScript, Python, Go, and Ruby. The worker
also records the handler error before it reads the retry delay. Thus if the retry delay throws, the
span records the handler error first and the error of the retry delay second. Before, it recorded
only the error of the retry delay.

### A lost lease is not an error of the handler span

A heartbeat delivers a cancellation, and PostgreSQL then refuses `acknowledge_cancel_v1`. Or the
lease is lost while no handler error came first, for example after a refused completion or a stale
release after the shutdown. The worker gave the `workhorse.handler` span the error status with the
type `LeaseLostException`. A lost lease alone now gives the span no error status and no exception
event, as in TypeScript and .NET. A handler error keeps the error status, also when PostgreSQL then
reports a lost lease. A failed statement also keeps it.

### The SDK records through a global instance that the application sets later

An application builds a `Queue`, an `Admin`, or a `Worker` with the default telemetry and uses it.
Then it calls `GlobalOpenTelemetry.set`. The first use of the SDK called
`GlobalOpenTelemetry.get()`, which installed the no-op global instance. So the `set` call threw
`IllegalStateException`, and the SDK never recorded.

The default telemetry now reads the current global instance at each use and installs none, as
TypeScript reads its provider at each use. Until `GlobalOpenTelemetry.isSet()` is true, the SDK
records nothing. After the application sets the instance, the SDK records through it from the next
use. `WorkhorseTelemetry.of(OpenTelemetry)` does not change.

This needs the OpenTelemetry API 1.57.0 or later, which has `isSet`. On an older API, the first use
still installs the no-op instance. An example is the 1.55.0 of the Spring Boot 4.0 BOM. If the
global autoconfiguration of OpenTelemetry is on, the SDK calls `get()`, which configures the global
instance.

### A telemetry failure no longer changes an operation result

An OpenTelemetry instance, an instrument, or a span that threw reached the operation that it
observed. For example, a counter that threw after a completion replaced the result of the
completion. A failed span start stopped a claim before it ran. The SDK now discards the signal of
a `RuntimeException`, and a span that fails to start is the no-op span. If the trace context cannot
be read, the queue stores none. An error of the operation itself still reaches the caller.

### Log records work on the OpenTelemetry API 1.55.0

The API 1.55.0 of the Spring Boot 4.0 BOM has no `Logger.isEnabled`. Before, the check of a log
record threw `NoSuchMethodError` on that API, and the error reached the queue, `Admin`, or worker
operation. The SDK now reports each severity as enabled on that API, and the logger of the
OpenTelemetry SDK decides.

### The handler span says stale after a refused acknowledgement

A heartbeat delivers a cancellation, and `acknowledge_cancel_v1` then fails or PostgreSQL refuses
it. The worker settled nothing, and lease recovery settles the task later. The JVM
worker gave the `workhorse.handler` span the outcome `unknown` also when PostgreSQL refused the
acknowledgement. A refusal is a lost lease, so the span now gets `stale`, as in TypeScript. A failed
acknowledgement keeps `unknown`. The handler metrics do not change.

### The admin counts each redrive result

An operator charts `workhorse.tasks.redrive` by `workhorse.redrive.status`. The chart shows how many
dead letters a redrive sends back to work. TypeScript counts each result of a single redrive and
each row of a bulk redrive, also of a dry run. Its dashboard calls the admin. The Java SDK counted
none, so the chart showed only TypeScript redrives. `Admin.redrive`, `Admin.redriveMany`, the Kotlin
admin, and a dashboard redrive now count each result once. The name, unit, description, and status
values are those of TypeScript. A bulk redrive adds each status once, with the number of its rows.
As in TypeScript, the admin counts the raw status before it checks the result. Thus a status of a
newer protocol is also counted. If the meter fails, the count is lost and the redrive result does
not change.

### The queue counts each cancellation request

An operator charts `workhorse.tasks.cancellation` by `workhorse.cancellation.status` to see how many
cancellation requests stop a task. TypeScript counts each `cancel_v1` result, and its dashboard
calls the queue. The Java SDK counted none, so the chart showed only TypeScript requests.
`Queue.cancel`, the Kotlin queue, and a cancel from the dashboard now count each result once, with the same name, unit, description, and status values as
TypeScript. A task group cancel does not count its member tasks, as in TypeScript. If the meter
fails, the count is lost and the cancel result does not change.

### An attempt without an outcome is not an execution

An attempt whose settlement fails has no outcome. The TypeScript worker records its
`workhorse.handler.duration` with the outcome `unknown`, and `workhorse.handler.executions` does not
count it. The JVM worker counted it as an execution with the outcome `unknown`, so a dashboard of
the execution count showed an outcome that the documented list does not have. The worker now
counts no execution for such an attempt. The duration and `workhorse.handler.runtime` stay.

### A logger failure no longer changes an operation result

A log record observes an operation, so it must not change the operation. Before this change, an
OpenTelemetry log processor or a `System.Logger` that threw replaced the result of the operation
with that error. For example, `Queue.cancel` committed the cancel and then threw. The OpenTelemetry
path and the `System.Logger` path of the worker now stop the error, and the record is lost.

- The queue now checks `Logger.isEnabled` before it builds the attributes of a record. Without
  OpenTelemetry, or with a disabled logger, a record costs no work.
- `workhorse.worker.run_failed` no longer gives the error to `System.Logger`. It writes `error.type`
  only, because the error text and the stack trace can hold application data. The
  `workhorse.connection.release_failed` warning of the queue and `Admin`, and the warning for a
  failed cancellation callback, also write the error type only.
- A worker built with `pollingOnly(true)` now writes `workhorse.worker.polling_only` when `start()`
  or `run()` begins, as the TypeScript worker does for a run without a subscription. The worker now
  writes the warning after `workhorse.worker.started`.
- `Worker.runOnce()` no longer writes `workhorse.worker.started` and `workhorse.worker.stopped`. A
  one-pass call is not a run, and the TypeScript `runOnce()` writes neither record.
- A run that ends with an error, such as an incomplete stop, no longer writes
  `workhorse.worker.stopped`, as in TypeScript.
- If the settlement of an attempt fails, the worker no longer writes
  `workhorse.task.execution_finished` with the outcome `unknown`. The TypeScript worker writes no
  execution record for that attempt. The worker still writes `workhorse.handler.finished`.
- If a heartbeat delivers a cancellation and `acknowledge_cancel_v1` then fails or PostgreSQL refuses
  it, the worker no longer writes `workhorse.task.execution_finished` with the outcome `canceled`.
  The attempt settled nothing, so the handler metrics record the outcome `unknown`. The TypeScript
  worker writes the `canceled` record only after PostgreSQL accepts the acknowledgement.
- `Worker.run()` now writes `workhorse.worker.started` first, before the readiness check and before the first
  `workhorse.worker.registered`, as in TypeScript. A run that fails its readiness check thus has a
  start record. A run that a stop ends before the readiness check ends writes
  `workhorse.worker.stopped`.
- The worker writes `workhorse.worker.polling_only` only for a run without a notification
  subscription, as in TypeScript. A subscription whose `LISTEN` stalls no longer gives the warning.
- The dashboard no longer lets a `System.Logger` that throws change a reply. A failed
  compatibility query still answers 503, and a failed procedure still answers 500.

### The worker log records match the TypeScript records

A worker log record must be the same in each SDK, so that one alert reads the workers of all seven
SDKs. An audit compared each Java record with the TypeScript record.

- Each run writes its first `workhorse.worker.registered`, also after a deregistration that did not
  end before the stop deadline.
- `Admin.setWorkerPaused` now writes `workhorse.worker.paused` or `workhorse.worker.resumed` when it
  finds the worker.
- The worker now writes `workhorse.maintenance.completed` for each phase of the background
  routines that changes rows or returns an error, with the operation `background_routines`. The
  record no longer carries `error.type` `PostgreSQLError`.
- The dashboard now writes `workhorse.task.cancellation_processed`,
  `workhorse.task.signal_processed`, and `workhorse.task.human_wait_processed` for its actions, as
  the queue does.

### The Java SDK writes more worker log events

An alert or a dashboard that reads a worker log event must find the same record from each SDK.
The Java SDK did not write 16 events of the TypeScript `WorkhorseLogEvent` union. It now writes
them with the TypeScript name, severity, body, attributes, and condition:

- `Queue` writes `workhorse.task.enqueued`, `workhorse.task.enqueue_replayed`,
  `workhorse.task.debounced`, `workhorse.task.debounce_rejected`, and `workhorse.task.throttled`
  for each enqueue and each task group member. It also writes
  `workhorse.task.cancellation_processed` and `workhorse.schedules.synchronized`.
- `Admin` writes `workhorse.queue.paused`, `workhorse.queue.resumed`, `workhorse.queue.purged`,
  `workhorse.queue.tier_set`, `workhorse.task.redrive_processed`, and
  `workhorse.tasks.redrive_processed`.
- The worker writes `workhorse.task.heartbeat_accepted` for each accepted lease renewal, and
  `workhorse.leases.recovered` when the recovery phase of maintenance changes rows. If the
  completion or the release after the shutdown cancellation fails, the worker writes
  `workhorse.worker.shutdown_settlement_failed` before the run ends with the error.

The queue and the admin write their records only to OpenTelemetry. The new constructor
`Admin(ConnectionSource, WorkhorseTelemetry)` selects the OpenTelemetry instance. Without it,
`Admin` uses `GlobalOpenTelemetry`, as a `Queue` with the default options does. No record holds a
payload, a result, an error message, a cancellation reason, an idempotency key, or an audit field.

The Java SDK has no promote operation and no worker registry prune operation. Thus it writes no
`workhorse.tasks.promoted` and no `workhorse.worker_registry.pruned`.

## 0.16.0 — 2026-11-22

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema, then roll out the new processes.** Run `workhorse schema migrate`. Migration
0107 moves the schema from version 105 to version **106**. It replaces one function body and changes
no stored rows. The SDK compatibility floor stays at **99**, so a 0.15 process keeps working on
version 106, and the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-015x-to-0160) give each step.

### Each task filter of the dashboard loads its own list

The dashboard host forwards the new optional `taskFacets` input key `facet` (`queues`, `workers`,
`taskTypes`, or `tags`) to `dashboard_task_facets_v1`, and the bundled dashboard reads one list for
each filter menu. The worker list read each fast-tier row once for each worker, so the read bound
of the host could end it, and no filter showed a value. It now reads each fast-tier row once,
and the list keeps each worker that it gave before. Migration 0107 moves the schema to version 106, and the floor stays 99.

### The dashboard has a task page

The dashboard has a task page at `/task?id=<task id>`. It shows the detail of the task drawer, and
an operator can keep it open in a separate window. The task drawer, the event detail drawer, and the
callback links of a task group open it. An id that is not valid, or a task that does not exist,
shows the error page.

The task group pages show one badge for each group. The list has a pager above and below the table,
and a page size selector with 25 groups as the default. Each row has a menu that opens or cancels
the group. The theme switch is one icon button with a menu at each width.

## 0.15.0 — 2026-11-21

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema, then roll out the new processes.** Run `workhorse schema migrate`. Migration
0106 moves the schema from version 104 to version **105**. It replaces two function bodies and changes
no stored rows. The SDK compatibility floor stays at **99**, so a 0.14 process keeps working on
version 105, and the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-014x-to-0150) give each step.

### Cleanup no longer reads the whole key and dependency tables

Under a generic plan, `prune_enqueue_idempotency_v1` and `prune_released_dependencies_v1` read the
whole `enqueue_idempotency` or `task_dependency` table to delete the rows of one pass (issue 1263).
They now delete the rows that they locked by their `ctid`. The result does not change, and this SDK
does not change. Migration 0106 moves the schema to version 105, and the floor stays 99.

## 0.14.0 — 2026-11-13

There is no 0.13.0. A task queue does not tempt fate.

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0093 through 0105 move the schema from
version 91 to version **104**. The SDK compatibility floor rises from 76 to **99**, so a process of
this release refuses every mutation on a schema below version 99. A 0.12 process keeps working on
version 104, because a migration inside a major line only adds.

If you run cold exporters, stop each one before the migration and let it finish its uploads.
Migration 0096 fences each export segment that is exporting. It is the only migration that changes
stored rows.

Migration 0102 builds `task_runtime_active_queue_shard_idx` with `CREATE INDEX CONCURRENTLY`,
outside a transaction. Its time grows with the size of `task_runtime`. If the build fails,
PostgreSQL keeps an invalid index, and the schema stays at version 100. Drop the index with
`DROP INDEX CONCURRENTLY IF EXISTS workhorse.task_runtime_active_queue_shard_idx`, and run
`workhorse schema migrate` again.

[The upgrade notes](../docs/upgrading.md#upgrade-from-012x-to-0140) give each step and each change that needs a
change in application code.

### Behavior changes

These changes can make code that worked on 0.12 act differently:

1. Each read of the embedded dashboard has a statement timeout. See "The embedded dashboard bounds
   each read and drops undeclared input keys".
2. The dashboard answers an exception of an application procedure with 500 and a fixed message. See
   "The dashboard keeps the text of an application exception out of its answer".
3. An enqueue refuses a queue name above 256 UTF-8 bytes, and a stored schedule with such a name no
   longer fires. See "Queue purge, tier read, queue name, and claim lease use their locks".
4. At repeatable read or serializable, an enqueue can fail with SQLSTATE `40001` after a tier change,
   and `set_queue_tier_v1` refuses these levels with `0A000`. See "Queue purge, tier read, queue
   name, and claim lease use their locks".
5. Schedule synchronization refuses an enabled schedule with a concurrency key on a fast-tier queue,
   with SQLSTATE `P1007`. See "One failed schedule no longer stops the schedule pass".
6. A signal to a terminal task with no wait of that name answers `stale`, not `not_waiting`. See
   "Three replay answers move to new function versions".
7. The worker cuts a long failure envelope and adds `"truncated": true`. See "A failure envelope has
   a size limit".
8. An oversized checkpoint value and each child limit refusal fail the task at once, with no retry.
   See "An oversized checkpoint value fails the task without a retry" and "Each child limit refusal
   ends the task".
9. Queue health reports the new degraded reasons `maintenance-failing`, `schedule-failing`, and
   `terminal-cleanup-stalled`. Code that switches on reason codes should accept them.

### Debounce and enqueue decide with the clock after their locks

Migration 0093 (`0093-decide-debounce-with-one-clock-and-keep-pending-debounce-keys.sql`) moves the
schema to version 92. A debounce request that waits for a lock past its window no longer writes a
second task, and it no longer deadlocks with run-now or a queue purge of its task. Maintenance keeps
the key of a pending debounced task, so a late request on a paused queue gets
`window_elapsed_pending`. An enqueue batch reads its timestamp after its locks. The migration does
not raise the SDK compatibility floor.

### Each failure in the shutdown unwind window releases its task

A JVM worker stops, and at the end of the shutdown grace it cancels a handler with `SHUTDOWN`.
Before, only a `CancelledException(SHUTDOWN)`, an `InterruptedException`, or an I/O error that the
drain interrupt caused returned the task to its queue. Each other exception, and each result that
the task could not store, failed the attempt through `fail_v1`. Now the cancellation decides, not
the type of the exception. The worker reads the token when the handler region ends, and a batch
member reads it when the batch handler returns. If the token holds `SHUTDOWN` then, each
`Exception` releases the task through `release_owned_v1`. A result that cannot be stored also
releases it (SM-1933, ADR 0117). The worker no longer reads the type or the message of an
interrupted I/O error. A handler that fails before the cancellation keeps its usual settlement.

### Queue purge, tier read, queue name, and claim lease use their locks

Migration 0094 (`0094-purge-locked-tasks-lock-stale-tiers-and-start-leases-after-locks.sql`) moves
the schema to version 93. A queue purge removes only the tasks that it locked, so a task that a
producer commits during the purge stays and its worker can complete it. An enqueue at repeatable
read or serializable fails with SQLSTATE `40001` after a newer tier change, and a tier change
outside read committed fails with SQLSTATE `0A000`. An enqueue to a queue name above 256 UTF-8
bytes now fails, and schedule synchronization refuses such a name. A stored schedule with such a
name no longer fires. A claim computes its lease from a clock sample taken after
its row locks. The migration does not raise the SDK compatibility floor.

### A failed expiry request keeps the handler running

A task reached its deadline or its execution timeout, and the JVM worker asked PostgreSQL to
expire the attempt. If that request failed, for example during a failover, the worker cancelled the
handler, wrote nothing for the attempt, and ended its run with the error. Now a failed request does
not confirm the expiry. The worker logs `workhorse.worker.expiration_request_failed` at warning
level, keeps the handler running, and asks again with the backoff that it uses for `not_due`. The
lease watchdog still ends an attempt that nobody renews (SM-1934).

### One failed schedule no longer stops the schedule pass

Migration 0095 (`0095-isolate-each-schedule-in-a-pass-and-match-two-wildcard-day-fields.sql`) moves
the schema to version 94. Before it, one schedule whose fire failed in the enqueue rolled back the
schedule pass of every offered namespace, and the worker run ended. Now each schedule runs in a subtransaction. A
failed schedule keeps its position and stores its error in `last_error_at`, `last_error_code`, and
`last_error_message` of `schedule_definition`. The other schedules fire, and a later pass that fires
the schedule clears the error. An error of SQLSTATE class `40` or `57` still fails the whole pass.
Schedule synchronization refuses an enabled schedule with a concurrency key on a fast-tier queue,
with SQLSTATE `P1007`. The dashboard schedule read returns `lastErrorAt`, `lastErrorCode`, and
`lastErrorMessage`. A cron expression with `?` in day-of-week and a wildcard day-of-month now
matches each day. The migration does not raise the SDK compatibility floor (SM-1927, SM-1947,
ADR 0118).

### Cold export waits for the transactions that can still write into a day

A history row gets its time when it is written, but other sessions see it only after its
transaction commits. Cold export gave out a day when the day had ended and the statistics rollup
had passed it. If a transaction wrote into the day and committed later, its row was in no export
object, and history retention later deleted it. `claim_cold_export_segment_v1` now waits for a
snapshot frontier. At least 60 s after the end of the day, the claim records a new transaction ID
in the new `cold_export_dataset` columns `frontier_day_end` and `frontier_xid`. It gives out the
day only after each transaction older than that ID has ended. A long write transaction in any
database of the server delays the export of a day until it ends. An exporter calls the claim in a transaction of its own. It
reads all pages of a day in one `REPEATABLE READ` transaction that starts after the claim. A re-lease passes the same frontier. The migration fences each segment that is exporting.
A completion from before the migration then fails, and the day is given out again. `send_signal_v1` and `complete_human_wait_v1`, when no wait exists, and
`record_batch_event_v1` take their transaction ID before they write their event (SM-1928,
ADR 0121).

After a stop of the statistics rollup of more than two days, each catch-up pass deleted some
minute buckets that it had just written. The hour and day tiers lost those counts. Statistics retention now keeps each minute bucket and each hour bucket until no later pass
rebuilds a coarser tier from it (SM-1978). A history retention pass that the rollup or the
export held back recorded `succeeded` and waited for the next local date. It now records
`incomplete` and runs again on the next offer (SM-1979). The statistics guide states that the
rollup does not count a history row whose transaction commits after the recompute window passed
its minute (SM-1959).

Migration 0096 (`0096-export-a-day-after-its-snapshot-frontier-and-keep-held-retention-due.sql`)
moves the schema to version 95. It adds the two nullable columns and
`cold_export_frontier_margin_ms_v1`, and replaces the bodies of `claim_cold_export_segment_v1`,
`send_signal_v1`, `complete_human_wait_v1`, `record_batch_event_v1`, `rollup_stats_v1`, and
`retain_history_v1`. It does not raise the SDK compatibility floor and changes only the exporting
rows of `cold_export_segment`. Run `workhorse schema migrate`.

### A dashboard read and `ConnectionSource.of` close the connection after an `Error`

A dashboard read that threw an `Error`, such as `OutOfMemoryError`, did not give its connection back,
and the `ConnectionSource.of` `acquire` did not close its connection when `getAutoCommit()` or
`setAutoCommit(true)` threw an `Error`. Each such `Error` took one connection out of the pool that
the worker can share. Now both close or give back the connection on each path, and the original
`Error` reaches the caller (SM-1948).

### The Spring connection source keeps autocommit for nested calls and a proxy

Under `SUPPORTS`, two calls of the source form can overlap on one connection. The inner release of
`TransactionAwareConnectionSource` turned autocommit off while the outer call still ran, so the rest
of the outer call did not commit. Now the source counts the calls for each connection and restores
autocommit only when the outermost call releases it. A `TransactionAwareDataSourceProxy` bean made
the source turn autocommit on through the proxy, which committed the open transaction of the caller.
Now the source unwraps the proxy to its target `DataSource`, as the transaction managers of Spring
do (SM-1987).

### The embedded dashboard bounds each read and drops undeclared input keys

An operator opened an events page with a wide range, a search string, and an exact count. The read
ran with no time bound and held one connection of the application pool. Now
`run.workhorse.dashboard.Dashboard` runs each read in its own read-only transaction with a
transaction-local `statement_timeout`. The default is 15 seconds, and the new
`Dashboard.Builder.statementTimeout(Duration)` changes it. A read that PostgreSQL cancels answers
the `TIMEOUT` RPC error with status 408. The bound applies only when pgjdbc reports an idle
connection in autocommit. A read on each other connection, such as one inside a caller transaction,
runs directly with no bound and commits nothing. The filter also drops each input key that the `dashboard/v1` contract
does not declare, as the TypeScript host does (SM-1966, SM-2000).

### Terminal cleanup and queue health use one retention rule

Terminal cleanup locked the oldest finished tasks, up to four times its limit, and only then removed
each task that a schedule occurrence, an enqueue key, a dependency edge, or a young child keeps.
When such tasks filled that window, each pass deleted nothing. Cleanup now locks only the tasks that
it can delete, so a kept task no longer stops the deletion of other tasks (SM-1935). Each batch
examines one slice of four times its share of the limit, at least 1,000 and at most 100,000 rows,
after a position that the new table `terminal_prune_position` stores. A second walk takes the batch after each batch that deleted tasks, and it
reaches the tasks behind that position. Thus many kept tasks do not make a batch
read more, and cleanup no longer deletes in strict age order. When a batch deletes the
last target of a redrive source and has room left, it deletes that source in the same batch,
and it continues down a redrive chain while it has room.
`retentionPruneStarved` still reports a pass that a dependency edge stops.

Queue health counted a task as `retention-lag` although cleanup keeps it on purpose. Such a task is
a redrive source with a target, a prerequisite of a live dependent, or a parent of a child that is
not yet eligible. It can also be a task of an unexpired schedule occurrence or enqueue key. Health
now skips these tasks, and the lag of such a task counts from the end of its hold. Health still
counts a task that a runtime row, a history row, or an expired occurrence keeps, because cleanup is
then late (SM-1852). When cleanup deletes an expired key or an edge to a finished dependent, it records the end of
that hold in the new column `task_outcome.held_until`, so health counts the task from it. If
another transaction holds the outcome of the task, the key or edge stays for a later pass. An
enqueue that reuses an expired key, the occurrence cleanup, a cleanup batch that deletes a
child, a dependent, or a redrive target, a queue purge, and the deletion of a finished task group
save the end of the hold in the same way. Health adds no reason for an old unfinished task group.

Each health poll read every task and every terminal outcome when no row was past its windows,
because the cutoffs read a volatile clock. A held history watermark and the members of finished task
groups also made the read grow. Health now reads the clock one time for its retention cutoffs. Each
retention walk stops at its cutoff, at the watermark, at the first row that cannot be due earlier,
and after 1,000 rows. Behind more kept rows than that, row lag is null, and
`terminal-cleanup-backlog` reports a late cleanup (SM-1936, SM-1990).

Each retention window of N days is now N times 24 hours. Before, PostgreSQL stepped calendar days in
the session TimeZone, so across a daylight-saving change cleanup and the lag moved by one hour. In a
UTC session nothing changes (ADR 0122).

**Accept the new `maintenance-failing` and `schedule-failing` health reasons.** Queue health reports
`maintenance-failing`, with a `routine` field, when three recorded runs of a maintenance routine
failed one after another after its last completion. It reports `schedule-failing` when an
enabled schedule stored an error in its last schedule pass. Both are degraded. Code that switches on
reason codes should accept them. A dashboard package older than this schema does not show the two
new reasons on its System page (SM-1992).

Migration 0097 (`0097-give-cleanup-and-health-one-retention-rule-in-fixed-hours.sql`) moves the
schema to version 96. It adds the table `terminal_prune_position`, the nullable column
`task_outcome.held_until`, and thirteen internal functions, and it
replaces the bodies of `queue_health_v1`, `evaluate_queue_health_v1`,
`prune_full_terminal_tasks_internal_v1`, `prune_fast_terminal_tasks_internal_v1`,
`prune_terminal_storage_v1`, `prune_released_dependencies_v1`, `retain_history_v1`,
`sync_retention_policy_v1`, `override_retention_policy_v1`, `prune_enqueue_idempotency_v1`,
`rollup_stats_v1`, `dashboard_retention_preview_v1`,
`enqueue_batch_v1`, `purge_queue_internal_v1`, `prune_schedule_occurrences_v1`, and
`maintain_task_groups_v1`. It rewrites no row and does not raise the
SDK compatibility floor. Run `workhorse schema migrate`.

### Three replay answers move to new function versions

A Python, Go, or Rust worker parked a task until an absolute time with digits below the
millisecond. A TypeScript, Ruby, JVM, or .NET worker replayed the same instant at milliseconds, and
`schedule_wait_v1` answered `conflict`, so the task failed with no retry. The worker now calls
`schedule_wait_v2`, which compares the stored target and the sent target at millisecond precision
and stores the target as sent. A different millisecond still answers `conflict`. The JVM
SDK sends an `Instant` in milliseconds (SM-1945).

A signal to a task that failed, completed, or was canceled before it declared the wait answered
`not_waiting` and recorded a `signal_rejected` event each time. A sender that tried again had no
end condition, and the events kept the task out of terminal cleanup. The SDK now calls
`send_signal_v2`. For a terminal task with no wait of that name, it answers `stale` and records no
event. A live task that has not reached the wait still answers `not_waiting` (SM-1946).

A task holds one child set. A handler that asked for a second set got `ConflictException`, which says
that the handler code changed. The SDK now calls `create_children_v2`, which answers
`limit_exceeded` for a second set in the activation that created or joined the first set. The SDK
raises `LimitExceededException`, and the worker still fails the task with no retry. A second, different `runChildren` call in one activation threw `ConflictException` before any statement. It now throws the same limit error. A changed set
from another activation still raises the conflict error. The other child limit refusals now end the task too, as
a later entry states (SM-1956).

A group callback that failed to enqueue at the finish left only a `callback_failed` event. The
group snapshot now shows the failure on that callback. `TaskGroupCallback` gains the component `failure`, a nullable `TaskGroupCallbackFailure` with `code`, `message`, and `failedAt`. The two-argument constructor stays. Retention deletes this
record with the group (SM-1955, ADR 0095).

Migration 0098 (`0098-compare-wait-targets-in-milliseconds-and-report-second-child-sets.sql`)
moves the schema to version 97. It adds `schedule_wait_v2`, `send_signal_v2`, and
`create_children_v2`, and replaces the body of `get_task_group_v1`. The `_v1` functions keep their
answers. With this migration, the SDK floor rises from 76 to 97. Migrations 0099 and 0100
raise it to 99. Run `workhorse schema migrate` before the first process of this release
starts.

### The dashboard keeps the audit of each settings change

An operator decreased `taskEventRetentionDays` on the Settings page and gave a reason. The next
retention pass deleted the older history, and no table named the operator or the reason.
`run.workhorse.dashboard.Dashboard` now calls `override_retention_policy_v2`, `revert_retention_policy_v2`,
`override_maintenance_policy_v2`, or `revert_maintenance_policy_v2`. Each records the authenticated
actor, the reason, a preview and a digest of the request ID, and the time for each changed setting
in the new nullable `operator_audit` column of `retention_policy` or `maintenance_policy`. The
`settings` read shows it as `lastChanges.<setting>` of each policy, and the Settings page shows who made
the last change and why. A revert keeps its own entry. `override_*_policy_v1`, `revert_*_policy_v1`,
and each `sync_*_policy_v1` remove the entries of the settings whose value they change, so a setting
never names an actor who did not set its value (SM-1996).

### The dashboard can withhold error stacks and opens each derived record

`Dashboard.Builder.redactErrorStacks` of `run.workhorse.dashboard.Dashboard` removes the stack of each worker error from task detail, the event feed, and event
detail, also from `details.error` of a `failed` or `retry_scheduled` event. It is off by default.
`dashboard_task_detail_v1`, `dashboard_events_v1`, and `dashboard_event_detail_v1` do the
redaction from the `redactErrorStacks` input key. The host sets the key after it drops the
undeclared input keys, so a request cannot turn the redaction off, and the event search does not
match a withheld stack (SM-1968).

A record that the dashboard derives for a fast-tier task has an MD5 identity, and event detail
refused almost each one with an input validation error. `eventDetail` now accepts any UUID in
canonical form, and `dashboard_event_detail_v1` finds the derived record (SM-1999). The comment
and the architecture page state that a `tasks` request with no tag, queue, or task type reads each
task (SM-1961).

Migration 0099 (`0099-keep-the-settings-audit-withhold-error-stacks-and-find-derived-records.sql`)
moves the schema to version 98. It adds the two nullable columns, the four audited functions, and
three helper functions, and replaces the bodies of the six released policy writers and of five
dashboard functions. It changes no rows. The dashboard host calls the audited functions, so the
SDK compatibility floor rises from 97 to 98. Run `workhorse schema migrate` before the new
processes start.

### An oversized checkpoint value fails the task without a retry

A checkpoint value above 1,048,576 bytes of jsonb text made PostgreSQL raise a plain exception, and
the worker retried the task. The operation of the checkpoint runs before the save. Thus each retry ran
the operation again, with its effects, and no attempt could store the value. The worker now calls
`save_checkpoint_v3`, which answers `value_too_large` and stores nothing. The error
`CheckpointValueSizeLimitException` gives the checkpoint name, the measured bytes, and the limit. The worker fails the
task at once, also when the handler wraps the error. Correct the handler, and then redrive the task. The
limit counts the jsonb text, which has a space after each `,` and `:`, so only PostgreSQL measures it
(SM-1982).

### A failure envelope has a size limit

A handler error with a very large message, such as a full response body, was stored as it came, and
a retry wrote it three times. The worker now cuts the `name`, the `message`, and the `stack` of the
failure envelope to 1,024, 16,384, and 65,536 UTF-8 bytes. Each cut is at a character boundary.
When the worker cuts a field, it adds `"truncated": true`. It sends the envelope to the new `fail_v2`, which applies
the same cut. Thus a client that does not cut cannot store a longer field (SM-1983). Migration 0100
adds these functions, and the schema floor rises to 99. `fail_v1`, `fast_fail_v1`, and
`save_checkpoint_v2` keep their answers.

### Each child limit refusal ends the task

A handler replays the same child calls on each attempt, so a child limit refusal came again on each
retry. Each retry also ran again the work that no checkpoint holds, until `maxAttempts`. The worker
now fails the task at the first attempt with no retry, and keeps the current attempt. This applies
to a second single child, a single child after a child set, a set of more than 100 children, and a
child join whose results are larger than the result limit of the task. A second child set already
ended the task. The error is `LimitExceededException` with the operation `runChild` or `runChildren`, or `ChildResultLimitExceededException` for a join that is too large, and the failure
envelope records the name of the exception. The worker finds the error also when the handler wraps it. If a
handler relied on a retry after such a refusal, correct its calls, and then redrive the task
(SM-2025).

### The expired-lease scan runs at most once in 500 ms

`tick_v1` ran the expired-lease scan of the full tier when no tick ran it within half the shortest
maintenance interval of the live registered workers. The scan reads every active lease. Thus one
worker with a `Worker.Builder.maintenanceInterval` of 100 ms made the fleet scan every 50 ms. Its
ticks held the tick lock for almost all the time, and the ticks of the other workers skipped
(SM-1960). The gate interval now has a floor of 1,000 ms, the default interval, so the scan runs at
most once in 500 ms while a live worker is registered. If you set an interval below 1,000 ms to find
expired leases sooner, the full tier now finds an expired lease up to 500 ms plus that interval
after it expires. A short interval still makes that worker tick, promote, and recover deadlines,
attempt timeouts, and fast-tier leases at its own rate. A fleet at the default interval or above
scans as before.

### A capacity release counts one admission shard through an index

When an active task left a queue with a concurrency policy, the release trigger counted the active
leases of its admission shard with a filter that no index served. It thus read almost every active
lease of the queue (SM-1991). The count now reads only the leases of that shard through the new
index `task_runtime_active_queue_shard_idx`, and it gives the same answers. Migration 0101 changes
the two function bodies, and migration 0102 builds the index with `CREATE INDEX CONCURRENTLY`,
outside a transaction. The build does not block writes, but its time grows with the size of
`task_runtime`. Each claim on the full tier writes one more index entry, also on a queue with no
concurrency policy. In return, a release on a queue with a policy reads the leases of one shard, not
of the whole queue. A heartbeat stays a HOT update. The schema moves to version 101, and the floor
stays 99. If the build fails, drop the invalid index with `DROP INDEX CONCURRENTLY IF EXISTS
workhorse.task_runtime_active_queue_shard_idx` and run `workhorse schema migrate` again.

### The README and the install pages give the Gradle and Maven commands

Maven Central serves the three artifacts, but the README and the site said that they gave no Gradle
or Maven command (SM-1452). The README, the installation and quickstart pages, and the agent pages
now give the commands from `install.gradle` and `install.maven` in `support.json`. The README and
the installation page also give the commands for `workhorse-kotlin` and
`workhorse-spring-boot-starter`. The core puts PgJDBC on the runtime class path only, so these
pages also tell a reader to add `org.postgresql:postgresql` when the code names a PgJDBC class. A
test holds each JVM coordinate on a page to the version in `support.json`.

### The dashboard keeps the text of an application exception out of its answer

If an application `DashboardProcedure` throws `IllegalArgumentException`, the dashboard now logs it
and answers 500 `INTERNAL_SERVER_ERROR` with the message `Internal server error`, as the Javadoc of
`DashboardProcedure.call` states. An `IllegalArgumentException` that a driver or a library throws
in a built-in procedure gets the same answer. Input validation errors, JSON parser errors, the
refusals that Workhorse writes, and `DashboardRpcException` keep their answers (SM-2043).

### An enqueue call takes its locks in one order

Migration 0103 (`0103-take-enqueue-locks-in-key-tier-row-order.sql`) moves the schema to version 102. A batch that replaces a debounced task and names a dependent of that task as a prerequisite no
longer deadlocks with a cancel or a rejecting completion of the task. At repeatable read or
serializable, a group cancel and a keyed group add no longer deadlock with a purge or an enqueue
that creates the same `queue_control` row. A few cases can still end one transaction with `40P01`,
as the root changelog states, and that transaction can run again. At repeatable read, a group cancel
and the completion of the last member of the group can now end one transaction with `40P01`, where
the cancel failed with `40001` before. A read committed enqueue takes no new lock. The migration
does not raise the SDK compatibility floor.

### Spring Boot 4.0 leaves the supported versions after its end of life

- **Removal notice:** Spring Boot 4.0. Its open-source support ends on 2026-12-31, and a later
  minor raises the Spring Boot floor of the starter to 4.1 (ADR 0103).

### The embedded dashboard sends a signal through `send_signal_v2`

An operator sent a signal from the dashboard to a task that ended with no wait of that name. The
embedded dashboard called `send_signal_v1`, so it answered `not_waiting` and recorded a
`signal_rejected` event each time. The SDK `Queue` already called `send_signal_v2`. The dashboard
host now calls `send_signal_v2` too. For such a task, it answers `stale` and records no event. A
live task that has not reached the wait still answers `not_waiting`. The task drawer says that the
task or its wait has ended (SM-2026).

### The embedded dashboard shows a group callback that failed to enqueue

A finished group that failed to enqueue a callback showed that callback with no task and no
reason. The `taskGroupDetail` and `cancelTaskGroup` answers now add `failure` to such a callback,
with `code`, `message`, and `failedAt`. The key is optional and new in `dashboard/v1`, an additive
change. The group list does not carry it. A schema below version 97 returns no `failure`. The group
detail page shows the failure as text (SM-2027).

### A dashboard read that succeeds keeps its first cleanup error

The JVM dashboard host runs a read in its own read-only transaction. After a read that succeeded,
`rollback()` failed, and then `setAutoCommit(true)` failed too. The second error replaced the first,
so the more useful error was lost. Each cleanup step still runs, and the host now throws the first
cleanup error with each later one as a suppressed exception. A read that fails keeps its own error,
as before (SM-2015).

### Queue health keeps the end of each hold, also on the fast tier

An enqueue that reuses an expired key, and a queue purge, never wait for the outcome of the old
task. When another transaction held that outcome, they dropped the end of the hold, and health
counted the old task from its windows (SM-2022). A fast-tier task had the same result after the key
phase deleted its expired key, because `fast_task_outcome` has no `held_until` (SM-2024). Each such
end now goes to the new table `terminal_hold_end`, whose insert takes no row lock, and health counts
the task from it. The cold export rows of `fast_task_outcome` do not change.

### A health poll does not read the same held rows again, and a stalled cleanup is reported

Behind more than 1,000 rows that a hold keeps on purpose, each health poll read those rows again
(SM-2021). A poll now stores where they end, and the next poll starts there while none of them can
become eligible. A poll writes only at read committed in a writable transaction, and it waits for no lock. The new degraded
reason `terminal-cleanup-stalled` reports terminal cleanup that did not complete a pass for longer
than `row_retention_lag_ms` plus `terminal_cleanup_interval_ms` while finished tasks exist (SM-2019).
Before a first completion, it waits until a finished task is past both row windows. Code that switches on reason codes should accept it.

### Terminal cleanup tests each array of its hold code once

The hold code of terminal cleanup and the queue purge tested batch membership with
`NOT x = ANY(array)`, which a generic plan evaluates once for each row (SM-2023). Each such test now
takes one sort or one hash over the batch, and the results do not change. Migration 0104 moves the
schema to version 103. It adds two tables, rewrites no row, and does not raise the floor. Run
`workhorse schema migrate`.

### Event detail reads only the history of its task

The dashboard derives the history records of a fast-tier task, and no index
holds their identities. Thus `dashboard_event_detail_v1` read each row of `fast_task_runtime` and
`fast_task_outcome` to find one record (SM-2029). The page now sends the task of the record as the new optional
`taskId` key of `eventDetail`, and the embedded dashboard accepts it and passes it to
`dashboard_event_detail_v1`. The function then reads only the history rows of that task, and a
record of another task returns `NOT_FOUND`. A request without `taskId` gets the same answer as
before. The host works on schema version 103 and earlier, which ignore the key. Migration 0105 moves the
schema to version 104, and the floor stays 99.

## 0.12.0 — 2026-11-07

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0091 and 0092 move the schema from
version 89 to version **91**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.11 process keeps working on version 91, because a
migration inside a major line only adds.

### Behavior changes

These changes can make code that worked on 0.11 act differently:

1. The core and the starter declare the optional OpenTelemetry API 1.67.0, not 1.62.0. See "The
   OpenTelemetry API dependency is 1.67.0".
2. If the drain interrupts a batch handler and the handler throws the I/O error that the interrupt
   caused, each task of the batch now goes back to its queue and keeps its attempt (SM-1890). See "A
   batch that the drain interrupts gives its tasks back".

### A full-tier queue no longer makes PostgreSQL log an error at each tier probe

Before a tier probe, the worker now reads the tier of the queue from `queue_control` with one
`SELECT`. It sends the fast claim only to a fast-tier queue. Before, PostgreSQL rejected the probe
of each full-tier queue every 30 seconds and wrote that error to its log. A tier change still
reaches a running worker within 30 seconds. The change needs no migration and does not change the
SDK compatibility floor.

### The OpenTelemetry API dependency is 1.67.0

The core and the starter declare the OpenTelemetry API 1.67.0 as an optional dependency. Before,
they declared 1.62.0. Versions below 1.67.0 have GHSA-ccrj-gw8r-854m: the W3C trace context
propagator uses quadratic CPU time to parse a crafted `tracestate` header. Use 1.67.0 or later in
an application that enables the `opentelemetry` feature.

### The dashboard task detail shows the task group of a member task

Migration 0091 (`0091-show-the-task-group-in-the-task-detail.sql`) moves the schema to version 90.
The `dashboard/v1` task detail document gains `group`, with the group ID, the member position, and
the group state of a member task, an additive change. The migration does not raise the SDK
compatibility floor.

### The dashboard task estimate follows the current size of the task table

Migration 0092 (`0092-scale-the-dashboard-task-estimate-by-the-table-size.sql`) moves the schema to
version 91. `dashboard_task_estimate_v1` now scales the stored rows per page of the task table by
its current number of pages. After a bulk enqueue, the dashboard sidebar counts and the Queues page
use their estimates before autoanalyze runs. The migration does not raise the SDK compatibility
floor.

### A batch that the drain interrupts gives its tasks back

At the end of the shutdown grace, the drain cancels each running task with `SHUTDOWN` and interrupts
its thread. The interrupt closes the socket of a virtual thread. Thus a batch handler that runs a
JDBC statement then gets an I/O error, for example a `PSQLException` caused by
`SocketException: Closed by interrupt`.

0.11.0 released a task for that error only in an ordinary handler (SM-1889). For a batch handler,
the worker called `fail_v1` for each task in the batch. Each task lost an attempt, or failed
permanently on its last attempt. 0.10.0 has the same defect.

Now the worker applies the 0.11.0 rule to the thread that runs the batch handler. The drain can
interrupt that thread, and the handler can then throw an I/O failure that the interrupt caused. In
that case, each task in the batch goes back to its queue through `release_owned_v1`. No attempt is
charged. This applies also to a task whose own thread did not run the handler. Any other error of
the batch handler still fails each task, as before (SM-1890).

The drain now cancels every running task before it interrupts any thread. Thus each task in the
batch holds `SHUTDOWN` when the batch error reaches it.

## 0.11.0 — 2026-10-28

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0088, 0089, and 0090 move the schema
from version 86 to version **89**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.10 process keeps working on version 89, because a
migration inside a major line only adds.

**Give each worker a pool with at least 3 connections, and remove the heartbeat opt-out.** A worker
needs the listener, the heartbeat connection, and one connection for statements. Remove every call
to `Worker.Builder.sharedHeartbeats(boolean)`, every Kotlin `sharedHeartbeats =` assignment, and the
Spring Boot property `workhorse.worker.shared-heartbeats`. If you declare `poolMaxSize` or
`workhorse.worker.pool-max-size`, set it to the real size of the pool, at least 3. See "The
heartbeat opt-out is removed".

### Breaking changes

- The heartbeat opt-out is removed (SM-1902). `Worker.Builder.sharedHeartbeats(boolean)`, the Kotlin
  `WorkerScope.sharedHeartbeats` property, and the Spring Boot property
  `workhorse.worker.shared-heartbeats` no longer exist. Every worker uses the dedicated heartbeat
  connection. See "The heartbeat opt-out is removed".

### Behavior changes

These changes can make code that worked on 0.10 act differently:

1. `Duration.ZERO` still selects the default idempotency TTL. The queue now throws
   `IllegalArgumentException` for a nonzero TTL that rounds to 0 ms (SM-1857). See "An
   idempotency TTL that rounds to 0 ms is refused".
2. The TypeScript `Queue`, `Admin`, and `Worker.runOnce()` now check the schema before their first
   statement (SM-1864). This SDK already did, so it does not change.
3. After a lease lapses while a handler runs, a stale failure or release now settles a due
   deadline or attempt timeout at once. The worker reports `deadline_exceeded` or `timeout`, not
   `lease_lost` (SM-1884). See "A stale failure or release after a lapsed lease settles its
   cause".
4. During a shutdown, a handler whose I/O the drain's interrupt stopped now returns its task to the
   queue. Before this change, the attempt failed (SM-1889). See "A handler that the drain
   interrupts gives its task back".
5. Every SDK removes the heartbeat opt-out (SM-1899, SM-1901, SM-1902). In this SDK, code that
   calls `sharedHeartbeats(boolean)` no longer compiles, and `build()` throws
   `IllegalArgumentException` for a declared `poolMaxSize` below 3. Without a declared size, a run
   on a pool that is too small throws `WorkhorseException` at its readiness check. See "The
   heartbeat opt-out is removed".

### The heartbeat opt-out is removed

ADR 0071 gives each worker a dedicated heartbeat connection, and it kept an opt-out for small pools.
Under the opt-out, heartbeat rounds borrowed ordinary pool connections. A round could then wait
behind claims and settlements, a lease could expire, and a task could run twice.

**Example.** A worker runs on a HikariCP pool of 2 with `sharedHeartbeats(true)`.

1. Before 0.11.0, the worker starts and polls, and each heartbeat round borrows a pool connection.
2. In 0.11.0, the code does not compile, because `sharedHeartbeats(boolean)` no longer exists.
3. After the call is removed and the pool size is declared with `poolMaxSize(2)`, `build()` throws
   `IllegalArgumentException`. The message names the declared size, the size of 3 that the worker
   needs, and the next step.

A `DataSource` does not report its pool size. If no `poolMaxSize` is declared, the worker does not
check the size when it is built. The readiness check at the start of each run is then the guard.
Within the larger of the heartbeat interval and 5 s, the worker reserves the heartbeat connection,
starts the listener, and borrows one more connection. If a step fails, the run throws
`WorkhorseException`, and the worker does not start. The message names the size rule, the pool
size that the worker knows, and the next step.

The Spring Boot starter refuses `workhorse.worker.shared-heartbeats` in each relaxed form and with
each value. The application context does not start, and an `IllegalStateException` names the
removal and the next step.

### A step of the wall clock no longer moves the expiry request

A worker asks PostgreSQL to end an attempt when its deadline or its attempt timeout passes. Before
this change, the worker read the wall clock again after each wait on the lease window (SM-1869). If
the host clock stepped back 10 minutes, the first expiry request came 10 minutes late. If the clock
stepped forward, the request came early and got `not_due`. Each retry then locked the task row until
the real due time.

Now the worker converts the expiry to a monotonic due time once, when its expiry
watch starts. After that, it reads only the monotonic clock.

### Row retention lag skips a member of an unfinished task group

Terminal cleanup keeps each member of a task group that has not finished, because the group needs
its member outcomes when it finishes. Before this change, queue health counted such a member as row
retention lag after it passed its windows (SM-1851). An open or sealed group can stay unfinished for
any length of time. Thus health reported "Retention cleanup is late for task records, finished
results", and the lag grew without end. The public demo keeps one open and one sealed group on
purpose, so its Health page showed the report every day.

Migration 0088 (`0088-count-only-prunable-rows-as-row-retention-lag.sql`) moves the schema to
version 87. Now `queue_health_v1` skips a member of an unfinished group when it measures task
identity and terminal outcome lag. For a group member, lag counts from the latest of window
expiry, history release, and group finish. The health document keeps its keys, and the schema floor
does not change.
Every process of every SDK version gets the new result when the migration commits.

### An idempotency TTL that rounds to 0 ms is refused

The queue rounds the `Duration` of `Idempotency.ttl` to the nearest millisecond. Before this change,
a positive `Duration` below 0.5 ms rounded to 0, and the queue kept the key for the default one day
without a warning (SM-1857).

Now the queue throws `IllegalArgumentException` for a nonzero `Duration` that rounds to 0 ms.
`Duration.ZERO` still selects the default. ADR 0115 records the rule for all seven SDKs.

### Recovery no longer locks a timed-out attempt that waits for its cancellation

An operator cancels a running task after its execution timeout passed, and its lease is still live.
Before migration 0089, each maintenance tick locked that attempt in its timeout scan, but settled
nothing, because the cancellation wins over the timeout. While the tick ran, the heartbeat of the
owning worker reported the lease busy. The locked rows also used the recovery limit, so a real
timeout behind them waited for their leases to expire (SM-1866).

Now the full-tier timeout scan skips such an attempt while its lease is live and its deadline is
ahead, as the fast tier does. If the deadline passed after the timeout, recovery closes the task
`canceled` at once.

### Fast-tier recovery closes a canceled attempt when its deadline passes

A fast-tier task has a pending cancellation and a live lease. Its execution timeout passes, and
later its deadline passes. Before migration 0090, each maintenance tick locked that attempt and
settled nothing until the lease expired. The cancellation blocks the timeout, and recovery took the
deadline only when the deadline was not later than the timeout (SM-1881).

Now fast-tier recovery closes the task `canceled` when its deadline passes, as the full tier does.

### The dashboard Schedules page reads a bounded number of occurrences

Before migration 0089, `dashboard_cron_v1` counted every retained occurrence of each listed
schedule. A schedule that fires each second keeps about 1.2 million occurrences in the default
retention of 14 days. Each poll of the Schedules page read all of them (SM-1866).

Now the function reads at most 1,001 occurrences for each listed schedule. `occurrenceCount` stops
at 1,000, and the new optional key `occurrenceCountCapped` is `true` when more occurrences are
retained. The bundled Schedules page then shows `1,000+`. `lastFiredAt` is the fire time of the
newest occurrence. The `dashboard/v1` change is additive. A database below schema 88 returns an
exact count and no `occurrenceCountCapped`. The page change rebuilds the shared dashboard bundle
again. The sha256 in "The dashboard bundle uses Mantine 9.7.4" is the sha256 of that bundle.

### The worker registry prune finds expired kept pauses through their index

Before migration 0089, `prune_worker_registry_v1` deleted expired kept pauses with a condition that
the planner could not match to `worker_pause_tombstone_expires_idx`. Each maintenance pass read the
whole table. Now the delete reads only the expired rows through the index (SM-1866).

### A long-running worker no longer keeps every ended registry write

Each registry write runs on its own virtual thread, and it first waits for the write before it.
Before this change, the write kept a reference to that earlier thread after the wait. An ended
virtual thread keeps its task, so every ended registry thread stayed reachable from the newest one.
The worker heap grew by one thread for each registry write and never got the memory back (SM-1846).

The public demo worker refreshes its registration four times a second with a 32 MiB heap. It ran out
of heap and restarted about every six hours. With the default interval of 5 s, a worker kept about
17,000 ended threads each day.

Now a registry write clears its reference to the earlier thread before it waits. The writes still
reach PostgreSQL in order.

A registry write also becomes the current write only after its thread starts. Before, a write whose
thread did not start became current anyway. The next write then waited for that write and not for
the earlier one, so the two writes that still ran could reach PostgreSQL out of order.

### A stale failure or release after a lapsed lease settles its cause

A lease can lapse while a handler runs, with no change to the fence. Then `fail_v1` and
`release_owned_v1` answer `stale`, but `expire_owned_v1` can still settle a due deadline or attempt
timeout under that fence. Before this change, the worker settled nothing, and lease recovery
settled the task later (SM-1884).

Now the worker calls `expire_owned_v1` at once and settles the due boundary, as the Go and Rust
workers do:

- After a lapsed lease with a due deadline, the handler outcome was `lease_lost`. Now it is
  `deadline_exceeded`, and the task fails at once.
- After a lapsed lease with a due attempt timeout, the handler outcome was `lease_lost`. Now it is
  `timeout`, and PostgreSQL applies the retry policy at once.
- After a lapsed lease with no due boundary, the outcome stays `lease_lost`.

The handler span records `deadline_exceeded` or `timeout_exceeded`. Before this change, it
recorded `stale`.

If `fail_v1` or `release_owned_v1` answers `cancel_requested` and `acknowledge_cancel_v1` refuses,
the worker settles nothing. After a failed cancellation acknowledgement, the handler outcome was
`unknown`. Now it is `lease_lost`. The handler span records `stale`. Before this change, it recorded
`cancel_requested`. A late heartbeat round can also deliver the cancellation request, after a
failure, a release, or a refused completion. If the acknowledgement then refuses, the handler
outcome was `canceled`. Now it is `lease_lost`.

### A handler that the drain interrupts gives its task back

At the end of the shutdown grace, the drain cancels each running handler's token with `SHUTDOWN`.
Then it interrupts the handler's thread. The interrupt closes the socket of a virtual thread. Thus a
handler that runs a JDBC statement or other socket I/O then gets an I/O error, for example a
`PSQLException` caused by `SocketException: Closed by interrupt`. That error holds no
`CancelledException` and no `InterruptedException`.

Before this change, the worker released the task only for those two errors. For the I/O error, it
called `fail_v1`. The task lost an attempt, or failed permanently on its last attempt. 0.10.0 has
the same defect (SM-1889).

Now, after the drain interrupts the handler, the worker also releases the task through
`release_owned_v1` for an I/O failure that the interrupt caused. No attempt is charged. The cause
chain of the handler's error must hold one of these errors:

- `SocketException` with the message `Closed by interrupt`
- `ClosedByInterruptException`
- `InterruptedIOException` that is not a `SocketTimeoutException`

Any other error of the handler's own still fails the attempt, as before. An error of a batch
handler and an error of the payload decode also still fail the attempt.

### The dashboard bundle uses Mantine 9.7.4

The JVM dashboard backend serves the shared dashboard browser bundle. After 0.10.0, a dependency
update moved the dashboard to Mantine 9.7.4 and rebuilt that bundle (SM-1839). The
`run.workhorse:workhorse` jar now carries the rebuilt `read-surface-1.tar.gz`. Its `bundle.json`
records the sha256 `a7d61ed1d0433e38a8d227cbcc8f98a0bf668f2d3bb1d47391b1882fd69bf795`.

The `dashboard/v1` procedures and the read surface version do not change (SM-1858).

### The dashboard page tells each cache not to store it

The dashboard page holds `window.workhorseDashboard`, which contains the `auditActor` of the
operator. Before this change, the JVM dashboard backend sent the page with only `Content-Type`. A
shared cache in front of the application could store the page by heuristic. A later visitor could
then get the stored page and see the actor name of an earlier operator. A browser could also show
the page from its cache after logout (SM-1870).

Now the JVM dashboard backend sends the page with `Cache-Control: no-store`, as the TypeScript host
does. Each asset keeps `Cache-Control: public, max-age=31536000, immutable`.

### A child set and a task group check every request before their first statement

Before this change, `HandlerContext.runChildren` and `runChildrenAll` checked the options of each
child while they serialized it. Thus the first child could read its payload contract before the SDK
refused the second child. `Queue.createTaskGroup` and `Queue.taskGroup` checked the callbacks after
the compatibility query and the member contract reads. A member add through
`HandlerContext.taskGroup()` read the membership of its task first (SM-1883).

Now these calls check the options of every request before their first statement, also before the
deferred tier read of a child set. The exceptions do not change. Only their time changes.

## 0.10.0 — 2026-10-26

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Java **21** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0075 through 0087 move the schema to
version **86**. The SDK compatibility floor rises from 73 to **76**, because every SDK statement
catalogue now names `dashboard_retention_preview_v1` and `deregister_worker_v2`. An updated worker
refuses to start on a schema below version 76. A 0.9 process keeps working on version 86, because a
migration inside a major line only adds.

### The dashboard filter refuses a cross-origin read

A CORS filter earlier in the chain can add CORS headers to `run.workhorse.dashboard.Dashboard`
responses. If that policy allowed credentials, a page on another origin could read the dashboard,
task payloads included, with the operator's cookies (SM-1675). Now the filter answers 403 with
`{"error":"A same-origin request is required"}` for a page, an asset, or a read procedure whose
`Origin` header names another origin.

The same-origin check read only the first of two `Origin` headers, so a same-origin value could
hide a foreign one. Now it refuses a request with more than one `Origin` header, also for a
mutation.

The same-origin check compared the `Host` text exactly, so `Host: example.test:443` with
`Origin: https://example.test` failed. Now letter case and the default port do not matter, as in
the allowed hosts check. An `Origin` with a path, a query, a fragment, or a user fails.

A request without `Origin`, such as a top-level navigation, and a same-origin request still
work. A mutation keeps its own refusal. The change needs no migration.

Upgrade step: if a proxy in front of the host ends TLS, the host must see the scheme that the
browser used. Otherwise the dashboard page's own module scripts carry an `Origin` that does not
match, and the host refuses them.

### A failed reporter callback gives a catalogued log record

A throw from `onRegistrationError` or `onNotificationError` gave a `System.Logger` record with the
exception and no event name (SM-1726). Now the worker logs `workhorse.worker.reporter_failed` with
`workhorse.worker.id`, `workhorse.worker.reporter` (`registration_error` or `notification_error`),
and `error.type`, the class name. The record no longer carries the exception. The worker also emits
the event through OpenTelemetry at warn. The level and the bound do not change.

### The dashboard Schedules page shows the last skip of a schedule

Migration 0087 (`0087-show-the-last-schedule-skip-on-the-dashboard.sql`) moves the schema to version 86. The `dashboard/v1` cron document gains `lastSkippedAt`, `lastSkippedCount`, and
`lastSkippedThrough` on each application schedule, an additive change. The bundled Schedules page
shows a `Skipped` badge with the count and the time of the last skip of a `skip` schedule (SM-1708).
The migration does not raise the SDK compatibility floor.

### A canceled task leaves its batch while it waits

A batch handler waits up to its linger for a partial batch. Before this change, a waiting task
stayed in the batch after a cancel request or a lease loss cancelled its cancellation token. The
batch handler then got a task that the worker no longer owned, and the task settled only after the
linger (SM-1709).

Now the worker removes such a task from the batch at once. The task throws the `CancelledException`
of its reason, and the batch handler never gets it. The other waiting tasks keep their order and
dispatch. The TypeScript, Go, and Rust workers already remove such a task.

This includes the `SHUTDOWN` cancellation at the end of the shutdown grace. Before, a task that
still waited then dispatched, and the batch handler ran its payload after the deadline. Now the task
goes back to its queue without a charged attempt. Before the deadline, the drain still dispatches a
lingering batch when all its tasks have arrived.

### Features

- **`Admin` moves a queue between tiers and sets its history.** `Admin.setQueueTier` moves a queue
  to `QueueTier.FAST` or `QueueTier.FULL` and returns the tier after the change. If the tier
  differs and the queue holds a live task, the method throws `FastTierUnsupportedException`. `Admin.setQueueHistory` chooses the
  history a fast-tier queue records. A `null` setting keeps its current value. The method returns a
  `QueueHistory`. Both controls have a caller form with a `Connection`, and the Kotlin module adds
  `setQueueTierSuspend` and `setQueueHistorySuspend`. The other SDKs already have these controls
  (SM-1417).
- **The embedded dashboard changes the tier and the history of a queue.** The `Dashboard` filter
  answers the `setQueueTier` and `setQueueHistory` procedures. Each procedure is a mutation: it
  requires a same-origin request, and a read-only dashboard answers `FORBIDDEN`. `setQueueTier`
  calls `Admin.setQueueTier` with the actor that the server assigns. If Workhorse refuses the
  switch, the answer names the guard as `live_tasks`, `concurrency_policy`, or
  `rate_limit_policy`, and the queue keeps its tier. `setQueueHistory` calls
  `Admin.setQueueHistory`. An absent setting keeps its current value (SM-966).

- **The worker and the queue emit OpenTelemetry log records.** The worker and the queue emit log
  records through the OpenTelemetry Logs API, with the TypeScript event names and attributes. These
  include the checkpoint, progress, wait, signal, human wait, child, and worker life-cycle records.
  The worker also adds the `workhorse.worker.registered`, `workhorse.worker.deregistered`,
  `workhorse.handler.registered`, and `workhorse.handler.finished` records, and the
  `workhorse.maintenance.drift` histogram. The worker still writes each record to `System.Logger`.
  An event that only the Java SDK has stays on `System.Logger`. The `workhorse.handler.outcome` of
  `workhorse.task.execution_finished` now uses the bounded metric values, such as `succeeded`, in
  place of the outcome constant names. The body of `workhorse.handler.signal_swallowed` is now the
  TypeScript body (SM-1438).
- **The worker logs a statement that waits after the stop budget.** If a maintenance pass or a
  claim statement still runs after `shutdownGrace`, the worker logs one
  `workhorse.worker.statement_slow` warning. The record names the worker, the statement as
  `maintenance` or `claim`, and the time that the statement waited in milliseconds. The warning
  does not end, fail, or delay the statement. A grace of 0 turns the warning off. The record also
  goes to OpenTelemetry (SM-1785).

### Fixes

- **The worker waits longer after each `not_due` expiry answer.** When PostgreSQL answers
  `not_due` to an expiry request, the worker asked again every 5 ms. Each request locks the task
  row, so the heartbeat of the same attempt answered `busy`. The attempt could then lose its lease
  before the database expiry.

  Now the first retry waits 5 ms. Each later retry waits twice as long, to a maximum of 1 s. The
  TypeScript, Go, and Rust workers already use this schedule (SM-1701).

- **The JVM client measures signal and human wait values as PostgreSQL does.** PostgreSQL limits a
  signal payload, a human wait context, and a human wait result to 65,536 bytes of
  `octet_length(value::jsonb::text)`. That text has a space after each `:` and `,`, so it can be
  longer than compact JSON. Before this change, the JVM client counted the compact JSON. A value
  near the limit passed that check, and then PostgreSQL refused the statement with a database error
  (SM-1639).

  Now `Queue.sendSignal`, `Queue.completeHumanWait`, and `HandlerContext.waitForHuman` measure the
  canonical JSONB text before any statement. An oversized value throws `IllegalArgumentException`.
  `HandlerContext.waitForHuman` also checks the context before its tier lookup, which can read
  PostgreSQL. The limit does not change.

- **A declared pool size caps the default cohorts.** A `DataSource` reports no pool size. Before
  this change, the worker ignored `poolMaxSize` when it chose its default cohorts. A worker with
  concurrency 64 and `poolMaxSize(4)` used 8 cohorts on 2 free connections.

  Now the worker caps its default cohorts at the declared size, minus 1 for the listener and minus
  1 for the heartbeat connection. Thus that worker uses 2 cohorts. `pollingOnly(true)` reserves no
  listener connection, and `sharedHeartbeats(true)` reserves no heartbeat connection, as in the
  other SDKs. Without `poolMaxSize`, the default is not capped. An explicit `cohorts` is never
  capped (SM-1668).

- **A throwing reporter listener is logged once in each interval.** Before this change, a
  `RuntimeException` from `onRegistrationError` ended the registry thread. The exception then went
  to the uncaught exception handler of that thread on each failed refresh. The worker discarded a
  throw from `onNotificationError` without a record.

  Now the worker catches a `RuntimeException` from either listener and continues. It logs the
  failure through its `System.Logger` at the `ERROR` level. For each listener, it logs the first
  failure. Then it logs at most one failure in each 60 s, with the count of the failures that it did
  not log. It never calls the failed listener for its own failure (SM-1696).

- **Workers use the database clock for maintenance.** Maintenance writes shared due times and
  retention cutoffs. Before this change, the JVM worker sent its host clock as the maintenance time.
  If that clock was two days fast, other workers skipped a routine until that future time, and
  retention deleted a 13-day-old schedule occurrence under a 14-day policy. Now `Worker.run` and
  `Worker.runOnce` bind the text `now`, and PostgreSQL resolves it to its own time at the start of
  the call (SM-1645). The schema does not change.
- **The dashboard names an action that the host does not provide.** The `Dashboard` filter answers
  the `enqueueTest` and `setSchedulePaused` procedures only when the application gives a handler
  for them. Before this change, a writable dashboard without that handler answered `FORBIDDEN` with
  the message "This procedure is not available". Now the message is "This dashboard host does not
  provide the <action> action", as in the TypeScript dashboard server. A read-only dashboard keeps
  the message "This dashboard is read-only". The code `FORBIDDEN` and the HTTP status 403 do not
  change (SM-1705).
- **A lost notification subscription restarts the poll backoff.** Before this change, the empty
  claims of a live period counted toward the 250 ms backoff without a live subscription. After a
  loss, a worker that was idle for some time waited the 5,000 ms ceiling at once. Now the backoff
  restarts at 250 ms when the subscription is lost (SM-1648). The `subscription-recovery` case in
  `protocol/v1/runtime.json` checks this rule in every SDK.
- **A refused completion settles a due deadline or attempt timeout.** A handler can return just
  before its deadline or attempt timeout, and the completion write can then arrive after that
  boundary. PostgreSQL refuses the completion. Before this change, the worker only tried to
  acknowledge a cancellation, then recorded `lease_expired` and left the task to lease recovery. The
  task then settled up to one lease later with the wrong outcome. Now `reconcileRejectedCompletion`
  calls `expire_owned_telemetry_v1` under the attempt's fence before the completion path returns.
  The attempt then ends with the outcome of the due boundary. A cancellation request and a lost
  lease keep their own outcomes (SM-1649).
- **Workers on one pool renew their leases in one transaction.** On the dedicated heartbeat
  connection, a round sent one transaction for each worker and each 100 leases. Each transaction
  needs at least 3 round trips to PostgreSQL. With 8 workers on one pool and 80 ms for each round
  trip, workers lost leases while PostgreSQL still answered (SM-1631). Now the heartbeat thread of
  the pool sends one transaction for each round, with one `heartbeat_pool_v1` statement for every
  worker and every 100 leases. The transaction locks the task rows of every worker in it until its
  `COMMIT`. A round renews all of its leases or none. The settings statement now sets
  `statement_timeout` and `idle_in_transaction_session_timeout` each to one quarter of the time that
  remains, not to one half and one eighth. The statement needs no schema change. The
  `sharedHeartbeats(true)` opt-out does not change (SM-1633).
- **A worker reads a stored contract schema with a fraction outside the double range.** Another
  SDK can synchronize a schema such as `{"maximum": 1000…0.1}` with 310 digits before the point.
  Before this change, the JVM refused that constant, so it could not load the payload contract.
  Now `Contracts.storedSchema` reads the schema with `Json.parseSchema`, which keeps the constant as
  a `BigDecimal`, and `ContractSchema` compares it exactly. The value paths still refuse such a
  fraction (SM-1593).
- **`Queue.syncContracts` stores a schema fraction outside the double range.** Before this change,
  the JVM refused an application schema such as `{"maximum": 1000…0.1}`, with 310 digits before
  the point as a `BigDecimal`: "contract schema is not a JSON value". Now the sync converts each
  schema with `Json.parseSchema`, and PostgreSQL stores all the digits. Each value path still
  refuses such a fraction (SM-1598).
- **The dashboard reads a stored long integer without a `BigInteger` parse.** A stored value
  without a payload contract can hold integers of 131,072 digits. Before this change, each
  dashboard read parsed such an integer into a `BigInteger`, which took about 0.2 s for each
  integer. A read of a payload with seven of them kept a servlet thread busy for more than 1 s.
  Now the dashboard read procedures keep an integer outside the `long` range as its digits and
  write the digits back. The output of the procedures does not change (SM-1531).
- **A worker with `sharedHeartbeats(true)` no longer starves a pool of 1.** Before this change,
  the worker started the shared listener on any `DataSource`. On a pool of 1, the listener held the
  only connection. The compatibility check then waited for the pool timeout, 30 s in HikariCP, and
  the run failed with an error that did not name the cause. A pool without a timeout waited forever
  (SM-1585). A `DataSource` reports no size, and the worker does not probe it. Thus, with
  `sharedHeartbeats(true)`, the worker now starts the listener only when the caller declares a pool
  size of at least 2. Otherwise the worker polls. This changes behavior: a worker under the opt-out
  without a declared size now polls, also on a large pool.
- **New option `poolMaxSize(int)`** on `Worker.Builder` declares the maximum size of the pool behind
  the `DataSource`. Kotlin sets `poolMaxSize`, and the Spring starter reads
  `workhorse.worker.pool-max-size`. The worker trusts the value. With `sharedHeartbeats(true)`, a
  declared size of at least 2 keeps the listener. Without the opt-out, `build()` throws
  `IllegalArgumentException` for a declared size below 3. If an operator makes the pool smaller
  than the declared size, the listener can hold the last connection again.
- **The worker warns when it polls.** A worker that starts without the listener now logs
  `workhorse.worker.polling_only` once, at warn level. The record carries `workhorse.worker.id`,
  `workhorse.worker.queues`, and `workhorse.worker.pool_max_size`, the declared size or `unknown`.
  The warning for a listener that does not listen at startup carries the same attributes. A worker
  with `pollingOnly(true)` logs no warning.
- **A contract compares a stored schema fraction with all its digits.** Before this release, the
  SDK read a stored contract schema with the parse that reads a fraction as a `Double`. Another SDK
  can store `"minimum": 0.30000000000000000001`, which a double cannot hold, and the SDK then
  accepted `0.3`. Now the payload and result contract reads keep each schema number exact, and
  `ContractSchema` compares the `BigDecimal` (SM-1541, ADR 0039).
- **Workers on one `DataSource` no longer lose leases on a small pool.** Before this release, each
  worker held its own listener connection. When a HikariCP pool had fewer connections than
  workers, the listener connections filled the pool. The shared heartbeat then waited up to 30 s,
  the HikariCP timeout, for a connection. A lease of 3 s expired in that wait, so recovery returned
  the task to its queue while the first attempt still ran, and a second attempt could run the task
  again. Now every worker on one `DataSource` object shares one listener connection and one
  heartbeat connection. A pool needs those two connections plus one for each statement in flight,
  so at least 3 (SM-1569).
- The key of both shared connections is the `DataSource` object itself, by reference identity,
  never by `equals`. A wrapper of a pool is a key of its own, with its own two connections. So a
  worker on a wrapper and a worker on its delegate hold four connections of one physical pool.
- Each worker's queues filter its wakes from the shared listener. The last worker that stops gives
  the listener connection back to the pool. After a reconnect, the listener wakes every worker.
- The heartbeat gets its connection, and each replacement, on one checkout thread at a time. A
  round waits for that checkout only inside its round bound, 7.5 s by default, so the timeout of
  the pool never delays a renewal past the bound. The shorter deadlines of a busy retry do not
  change. A failed checkout runs again after a backoff that doubles from 100 ms up to the heartbeat
  interval, also while no task runs. A connection that arrives after every wait for it ended goes
  back to the pool.
- A failed renewal on a connection that stays open now keeps the connection. A closed or aborted
  connection is replaced at once. The first round on the replacement has the full round bound: a
  round that gets the replacement during its bound sends nothing, and a regular round then runs at
  once.
- **The shared heartbeat and listener no longer have two connections out after a slow return.**
  Before this release, the heartbeat let a connection go, and then gave it back to the pool. A new
  reservation could start a second checkout while that return still ran. The listener did the
  same with a connection that arrived after its last subscriber left. On a small pool, the second
  connection could take the last free connection from ordinary statements. Now one checkout thread
  owns each heartbeat connection until the pool has it back, and the listener keeps its checkout
  until the return ends. A new reservation or subscription waits for that return, within the
  startup budget (SM-1580).
- **A claim of an ended run no longer uses the heartbeat reservation of a later run.** Before this
  release, a claim that waited for a connection read the reservation of the latest run. The run
  could stop, and the same worker could start again. The old claim could then claim tasks that no
  handler ran, and their leases had to expire. Now each claim and each fused completion reads the
  claim gate of the run that started it. That gate closes when its run ends.
- A claim statement that passed the claim gate holds the heartbeat reservation of its run until its
  result arrives. This is also true after the stop gave up its wait for the statement. The stop
  time does not change.
- A fused claim that returns after its run stopped its wait for claims starts no handler. Before
  this release, such a claim could start a handler after the drain of its run ended. Now its tasks
  keep their leases until the leases expire, as the tasks of an abandoned ordinary claim do.
- The failure of an attempt stops only the run that admitted it. Before this release, an attempt
  that outlived its run could fail during a later run of the same worker, and stop that later run.
- A registry response applies only to the run that sent it. Each run starts with no operator pause
  and no registration, so a late response of an ended run cannot pause a later run.

### Behavior changes

- **`executionTimeout` refuses a nonzero value that rounds to 0 ms.** The queue rounds the `Duration` to
  the nearest millisecond. Before this change, a positive `Duration` below 0.5 ms rounded to 0, and
  the task had no timeout. Now the queue throws `IllegalArgumentException` for a nonzero `Duration`
  that rounds to 0 ms. `null` and `Duration.ZERO` still set no timeout. ADR 0114 records the rule
  for all seven SDKs (SM-1714).
- **A worker now checks its pool when it starts, and refuses to start on a failed check.** The
  worker reserves the heartbeat connection, starts its listener, and borrows one ordinary
  connection for the compatibility query. The reservation and the borrow share one budget, the
  larger of `heartbeat` and 5 s, and the wait for the listener between them does not count against
  it. If the two steps do not end within the budget, `run`, and the thread of `start`, throw
  `WorkhorseException`. The message names the `DataSource`, the budget of at least 3 connections,
  and the `sharedHeartbeats(true)` opt-out. Before this release, a run that could not get a
  heartbeat connection at start continued, and took the connection when its first task ran. Now a
  startup reservation failure ends that run. A worker with `sharedHeartbeats(true)` reserves
  nothing and starts as before.
- The listener stays best effort. The worker waits until the listener holds its connection, so a
  `LISTEN` that stalls does not use the time of the compatibility check. If the listener does not
  listen yet, the worker logs `workhorse.worker.polling_only` once and polls, and the listener
  keeps trying.
- **A worker claims no task while its heartbeat holds no connection.** This applies to ordinary
  claims and to the claims of fused completions. The worker reads this gate again on the borrowed
  connection, just before each claim statement goes out, a resend after a deadlock too. A fast-tier
  completion still settles its task, with a claim limit of 0. A failed renewal or a busy round does
  not close this gate. When the replacement connection arrives, the worker claims at once, without
  a wait for its next poll. Running tasks continue under their lease watchdogs.
- **The total stop time is now `shutdownGrace` plus the 250 ms unwind window.** Every wait after the
  grace ends by then, also when the pool has no free connection. Before this release, the cleanup
  after the grace could take about 2 s, of which the deregistration took up to 1 s. A deregistration
  that still waits at the end continues in the background.

### Throttle works on a fast-tier queue

Before this change, a throttled enqueue into a fast-tier queue raised `FastTierUnsupportedException` with the feature
`throttle`. Throttle only decides if Workhorse accepts an enqueue request, so it needs no state of
the full tier (SM-928, ADR 0077). Migration 0075
(`0075-allow-throttle-on-fast-tier-queues.sql`) moves the schema to version 74. After it,
`enqueue_throttle_v1` and `enqueue_many_v1` accept throttle on a fast-tier queue. The outcomes are
`accepted` and `coalesced`, as on the full tier.

A coalesced request on a fast-tier task writes no `throttled` event, because a fast-tier task
records only the history that its queue enables. The SDK still emits the throttle log and the
enqueue outcome metric. In a batch with a debounce or a throttle member, a fast-tier rejection of
one member now reports the position of that member in the batch. Debounce on a fast-tier queue is
still rejected.

The migration does not raise the SDK compatibility floor. No SDK statement changes. The migration changes no stored data.

### The retention preview reads through a dashboard function

Before this change, each dashboard host read the retention policy, sent a shared statement that
counted rows directly in the tables, and capped the counts in its own code. ADR 0040 asks for one
SQL implementation for each dashboard procedure (SM-1478). Migration 0076
(`0076-add-the-dashboard-retention-preview-function.sql`) moves the schema to version 75 and adds
`dashboard_retention_preview_v1`. The JVM dashboard host now calls it. The `previewRetentionPolicy` response does
not change.

Every SDK statement catalogue names the new function, so the SDK compatibility floor rises from
schema 73 to 75. Run `workhorse schema migrate` before the first process of this release starts.
A 0.9 process keeps working on schema 75. The migration changes no stored data.

### A late worker deregistration cannot delete the row of a later run

Before this change, a worker that stopped sent `deregister_worker_v1`, which deletes the registry
row by worker ID only. If the stop path was slow and the same worker ID started again, the late
deregistration could delete the row of the new run and its operator pause state. Each SDK guarded
against this in its own code (SM-1589). Migration
0077 (`0077-fence-the-worker-deregistration-by-instance.sql`) moves the schema to version 76 and
adds `deregister_worker_v2`. It deletes the row only while the row names the instance of the run
that stops. `deregister_worker_v1` does not change.

`Worker` now calls `deregister_worker_v2` with the instance of the run that stops.

Each SDK keeps its guard for this release: a new run still waits for the stop statements of the
previous run, or it refuses to start. Every SDK statement catalogue names the new function, so the
SDK compatibility floor rises from schema 75 to 76. Run `workhorse schema migrate` before the first
process of this release starts. A 0.9 process keeps working on schema 76. The migration changes no
stored data.

### The worker counts a failed heartbeat round

A heartbeat round that failed before PostgreSQL answered left no metric. For example, the
connection broke or the round reached its deadline. Now the worker counts each such round once in
the new counter `workhorse.worker.heartbeat.round_failure`, by the bounded attribute
`workhorse.heartbeat.failure_reason`: `timeout`, `connection`, `database`, or `other`. The
TypeScript worker uses the same rule (SM-1704).

The shared dedicated heartbeat sends the leases of every worker on a `DataSource` in one round. A
failed round counts once for each distinct `WorkhorseTelemetry` of those workers. A failed round
still gives no ownership verdict, so `workhorse.worker.heartbeat.failure` does not change. Every
attempt keeps running, and the next round retries. The new instrument is an addition.

## 0.9.0 — 2026-10-20

This is the first release of the JVM SDK. The npm packages, Python distribution, Go module, Rust
crate, Ruby gem, and JVM artifacts release from one source commit.

Requires **schema v73**, Java **21** or newer, and PostgreSQL **15** or newer.

- The JVM SDK needs schema version 73 or later. The SDK compatibility floor is schema version
  **73**. Install or migrate the schema with the `workhorse` CLI as a deployment step, before the
  application starts. The application never installs or migrates the schema.
- The SDK has three artifacts. All three use the group `run.workhorse` and one version ([ADR
  0103](../docs/decisions/0103-shape-the-jvm-sdk-as-a-java-core-with-kotlin-and-spring-boot-modules.md)):
  - `workhorse`, package `run.workhorse`: the queue client, `Admin`, the worker, and the dashboard
    backend.
  - `workhorse-kotlin`, package `run.workhorse.kotlin`: suspend handlers, suspend wrappers, and a
    worker DSL.
  - `workhorse-spring-boot-starter`, package `run.workhorse.spring`: auto-configuration,
    transactions, lifecycle, and health.
- Every module compiles with `--release 21`. The Kotlin module sets language and API version 2.2,
  and needs kotlinx-coroutines 1.10.2 or later. The starter needs Spring Boot 4.0 or later. Every
  module needs PgJDBC 42.7.12 or later. Spring Boot 4.0.0 to 4.0.7 manage an older PgJDBC, so use
  Spring Boot 4.0.8 or later, or override `postgresql.version`. [Supported
  versions](../docs/compatibility.md#supported-versions) states each floor and its end-of-life date.
- The core has two optional dependencies, the OpenTelemetry API and the Jakarta Servlet API. Maven
  does not add them. Gradle adds each one only when the build asks for its feature, `opentelemetry`
  or `servlet`.
- The worker renews leases through `heartbeat_many_v2`, and it keeps a lease that the answer marks
  `busy`. Its heartbeat rounds follow the rules of the other SDKs: a fixed schedule, a round bound
  of three quarters of the interval from 200 ms, and server timeouts in each round on the dedicated
  connection. A round that expires before it sends the heartbeat statement rolls back and keeps
  the dedicated connection, and a round that may still run a statement discards it. A busy retry
  with less than 20 ms left before its deadline sends nothing, and the next regular round renews the
  busy leases (SM-1492). For `Worker.Builder.heartbeat` and `WorkerScope.heartbeat`, 100 ms is the
  smallest supported value. The [heartbeat round
  deadline](../docs/architecture/lifecycle.md#heartbeat-round-deadline) and the [heartbeat
  schedule](../docs/architecture/lifecycle.md#heartbeat-schedule) state each rule.
- Migration 0074 adds `heartbeat_v2`, which renews one lease by the rule of `heartbeat_many_v2`
  and reports a locked row as `busy` (SM-1461). The JVM SDK names it in its statement catalogue but
  does not call it. `heartbeat_v1` does not change.
- The Java API is ready for the Gate 2 freeze of [ADR
  0056](../docs/decisions/0056-set-the-1-0-0-exit-criteria.md). A public record can get a new
  component only at the end, and it keeps each earlier canonical constructor; a record pattern that
  names all components is outside the compatibility promise. The name filter of
  `Queue.listBudgets`, `listConcurrencyPolicies`, and `listRateLimitPolicies` is non-null: an empty
  list or the overload without a filter reads every row. A `BigDecimal` payload value reaches
  PostgreSQL with all its digits, and the enqueue refuses a decimal that `numeric` cannot store.
  `Queue` and `Admin` check compatibility once for each physical connection behind a pool, and the
  check does not hold the queue lock. The ADR 0103 amendments of 2026-10-20 state each rule.
- A `BigDecimal` in a handler result, a checkpoint value, progress, or a human wait context keeps
  all its digits, and a result contract checks the exact value. The enqueue and the worker refuse a
  decimal with fraction digits outside the `double` range, because the SDK cannot read the stored
  value back.
- If a run that `Worker.start()` began ends without a `stop()`, the worker logs the error at once
  at `ERROR`, as `workhorse.worker.run_failed`. In a Spring application that serves no web requests,
  the starter then exits the process with a non-zero status, so a supervisor can restart it. A web
  application keeps running, and its health indicator reports the worker as `DOWN`.
- `TransactionAwareConnectionSource` joins only a transaction of its own `DataSource`, for example
  one of `DataSourceTransactionManager` or `JpaTransactionManager`. Under a transaction of another
  transaction manager, it runs the call in autocommit, so the task commits also when the pool turns
  autocommit off. When the context has a `JtaTransactionManager`, it still joins the JTA
  transaction.
- The starter has a new property, `workhorse.data-source`, the bean name of the `DataSource` for
  every Workhorse bean. It is an additive API change: `WorkhorseProperties` gets
  `getDataSource()` and `setDataSource(String)`. If the property names no `DataSource` bean, the
  context does not start. Without the property, the starter uses the only or the `@Primary`
  `DataSource`. With several `DataSource` beans and no selection, it builds no bean and logs a
  warning (SM-1527).
- The starter refuses two `TaskHandler` beans for one task type at startup. It logs the worker-off
  warning when `TaskHandler` beans exist and no `Worker` bean exists, for example for
  `workhorse.worker.enabled=on`. The dashboard filter reports `workhorse.worker.maintenance-interval`
  as its tick interval (SM-1527).
- Kotlin `handle<P>` and `handleBatch<P>` decode each payload as the full type of `P`, with its type
  arguments, such as `List<Order>`. `Worker.Builder.handleBatch(String, Type, BatchOptions,
  BatchHandler)` is the new Java overload that `handleBatch<P>` uses.
- The internal Kotlin helper `blocking` is no longer `@PublishedApi`, so it is not part of the
  published API.
- The `workhorse-kotlin` `-javadoc.jar` holds the Dokka HTML of the module's KDoc, so javadoc.io
  and an IDE show the Kotlin API documentation.
- The release key signs every file of the three artifacts. It is an ed25519 key with the
  fingerprint `B933E2F16C3FA58E5414849A024210DB67A17773`. Use it to check a `.asc` file from Maven
  Central. [Publication credentials](../docs/releasing.md#publication-credentials) states it.
- A `Float` value reaches PostgreSQL with its shortest `float` digits, so `0.1f` is `0.1`, also in a
  checkpoint input fingerprint (SM-1528). A result, a checkpoint value, progress, and a payload
  refuse a number with more fraction digits than `numeric` stores before any statement, also when
  the value equals a `double` (SM-1540).
- A durable replay conflict inside a wrapper, such as the `CompletionException` of a `join()`, fails
  the task at once and records the conflict class name, as in Go and Rust (SM-1512).
- A child request reads its payload contract through the drain's interrupt, so a drain gives the
  parent back to its queue instead of failing it. At the drain deadline, a task that the caller's
  `executor` never started goes back to its queue, and `ShutdownIncompleteException` does not
  count it. If telemetry or the logger throws before a batch handler runs, each task of the batch
  fails, and no task waits forever (SM-1525).
- `Queue` and `Admin` return the result of a successful call when the connection release fails, and
  log the release error, so a caller does not retry a committed write. `EnqueueOptions` and
  `ScheduledTask` copy the retry policy. An unknown non-replaceable reason throws
  `UnexpectedStatusException` (SM-1525).
- In a Kotlin suspend handler, the `workhorse.handler` span is the current span on every thread
  that runs the handler's coroutine. A task that the handler enqueues joins the handler's trace. The
  module finds OpenTelemetry by reflection, and loads no OpenTelemetry class when the API is absent.
- If a JSON value is `null` and the reified type is not nullable, the Kotlin module throws
  `IllegalArgumentException`. This applies to the payload of `handle<P>`, and to the values of
  `checkpoint`, `waitForSignal`, `waitForHuman`, and `runChild`. For `handle<P>`, the handler does
  not run, and the attempt fails. Write a nullable type, such as `handle<Order?>`, to receive
  `null`.
- A Kotlin `Queue` or `Admin` suspend wrapper with a `connection` runs on the calling thread with no
  interrupt. A cancellation reaches the caller after the statement ends, so the caller's
  transaction stays usable.
