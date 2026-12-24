# .NET changelog

The versions and release notes of the four .NET packages live here: `Workhorse`,
`Workhorse.Hosting`, `Workhorse.EntityFrameworkCore`, and `Workhorse.AspNetCore`. The four packages
always carry one version. It is the version that the other SDKs carry, because every release tag
names one commit.

Workhorse is stable from 1.0.0 and follows Semantic Versioning: a 1.x minor or patch release does
not break a governed surface. The 0.x releases were a public beta, and any 0.x minor release could
change behaviour. From `0.1.0` the schema upgrades in place: every release ships ordered
migrations, and inside a major line a migration only adds.

## Unreleased

### Added

- The queue, worker, and task type filters of the embedded dashboard accept several values on the Tasks page and on the Events
  page. A filter menu reads only the values that contain the text that the operator types.
  Several values need schema 148.

## 1.5.0 — 2026-12-18

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v143**, .NET **10** or newer, and PostgreSQL **15** or newer.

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
- **Termination.** An operator can call `Admin.TerminateTaskAsync`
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

Requires **schema v134**, .NET **10** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v134**, .NET **10** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v134**, .NET **10** or newer, and PostgreSQL **15** or newer.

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

### Receive signals in order

Use `SendInboxSignalAsync` to send a signal before or during a wait on a full-tier task.
Set a handler version at enqueue. Pass that exact version on every inbox send.
Give `ReceiveSignalAsync` a stable ID for each signal. A retry returns the same payload
for that ID. A send to a legacy signal wait still requires an open wait.
Migration 0133 adds the inbox. The SDK requires schema version 134 and SQL protocol 5.

### Named child joins

Set a handler version on the parent. A parent without one fails on a named join. Each child
can have its own handler version. It does not inherit the version of the parent.

Handlers can call `RunChildInAsync`, `RunChildrenInAsync`, and `RunChildrenAllInAsync` in sequence.
Pass a join name of 1 to 200 characters first. Replay the joins in the same order. Do not mix
named and unnamed joins in one task. Each join needs at least one child. Child names must be
unique within a join but can repeat in another join. A task can create at most 100 children in all.

Set `CancelWithParent` to true for each child that needs a cancellation request from its parent.
A tick delivers the request. Do not change this option on replay.

Migration 0131 adds named joins at schema version 130. Migration 0132 checks the stored rows at
version 131. The SDK requires version 134 or later.
Run `workhorse schema migrate` before you deploy this release.

### Handler versions

Set `HandlerVersion` on a direct enqueue to require an exact version on either tier. Register
`HandleVersioned` or use `HandleBatchVersioned` for a batch. The worker also accepts tasks without a
version. Apply migrations 0126 through 0138 before deployment. The SDK requires schema 134 and
SQL protocol 5. See [the rollout steps](../docs/decisions/0139-route-tasks-by-handler-version.md#rollout-and-recovery).

### Breaking change: the SDK generates the worker ID (SM-2138)

1.4.0 makes a one-time exception to SemVer. There is no deprecation period.
Each worker gets a read-only ID at construction, even without registration. Do not parse its suffix.

- Remove the worker ID option or change it to a display name. Rebuild applications that use the
  removed members. Use `workerName` in TypeScript, Java and Kotlin, `worker_name` in Python, Ruby
  and Rust, and `WorkerName` in Go and .NET. Use `workhorse.worker.worker-name` in Spring Boot and
  `Workhorse:Worker:WorkerName` in .NET configuration. Shorten labels to 1 through 256 UTF-8 bytes.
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

### Dashboard parser errors and signal conflicts

The .NET dashboard still refuses duplicate keys and number tokens longer than 1,000 characters
after an optional minus sign. It now gives a fixed error message instead of JSON parser text.
Invalid UTF-8 and lone surrogate escapes in keys or values give 400 `BAD_REQUEST` instead of a
possible server error.

If a caller uses the same signal key with a different payload, `signalTask` now answers 200 instead
of 500. Check for `status: "conflict"` and the original delivery. The queue still throws its conflict
exception. `SignalIdempotencyConflictException.GetRetainedDelivery()` gives the original delivery.

### Request cancellation of a child when the parent is canceled

Set `CancelWithParent` to true on a single child or on each child you select in a set.
By default the child keeps running. A tick delivers the request. A child can finish before
delivery. An active child keeps its lease until it stops or the lease expires.

Migration 0130 adds this policy. The SDK requires schema version 134 and SQL protocol 5.
Run `workhorse schema migrate` before you deploy this release.

### Continue with a new task ID

A single full-tier handler can end with `await context.ContinueAsNewAsync(payload)`.
The source succeeds with JSON null. The successor keeps the handler version and deadline, but starts without the
source history. See [bounded continuation](../docs/architecture/lifecycle.md#bounded-continuation)
for restrictions and cancellation. Migration 0134 adds this option. The SDK requires schema
version 134 and SQL protocol 5. Run `workhorse schema migrate` before rollout.

### A listener cannot stop later spans and metrics at instrument publication

The meter publishes each instrument on its first value. If a listener throws at publication,
only that value is lost. Later spans and other instruments stay usable. The next value tries again.

### Checkpoint permits

Full-tier handlers outside a batch can call `CheckpointAsync(name, options, new CheckpointPermit(budget, cost), operation)`.
The default cost is one token. A stored result costs nothing. If the budget has too few tokens,
the handler can suspend and restart in the same attempt. A crash before the save can cause another charge.
The operation must not call a checkpoint, suspension or child method or wait for another checkpoint in this activation.
If a permit decision or the save of a permitted checkpoint reports a stale fence, the worker starts
no more checkpoint operations on that fence, including operations without a permit.

### Identify a failed task that blocks redrive (SM-2135)

Migration 0119 moves the schema to version 118.
Run `workhorse schema migrate` before you roll out the new processes.
If a new copy needs a task type above 256 UTF-8 bytes, a dry run and execution both refuse the
page. The SDK reports `NameSizeLimitException`
with the source ID. The dashboard returns 400 `BAD_REQUEST` with that ID for a single redrive,
a page, or a dry run through `previewRedriveDeadLetters`. No copy or event on the page remains.
An unchanged retained request still replays its original target. A dry run also reports a conflict
if the actor or reason changed.

### Cooldown for a named budget

Full-tier handlers, including batch handlers, can call `await context.CooldownAsync(budgetName, delay)`.
The SDK rounds the `TimeSpan` to the nearest millisecond, half up. Use 1 through 86,400,000 ms.
The call returns the `DateTimeOffset` when the budget starts to refill. If the budget does not
exist or has no rate limit, the call returns `null`.

Migration 0118 adds cooldown. Migrations 0120 and 0121 add and validate the cost of a named budget.
Migration 0124 adds checkpoint permits. The SDK requires schema version 134.
Run `workhorse schema migrate` before you deploy this release.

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
- The .NET SDK throws `Workhorse.NameSizeLimitException` (a `WorkhorseException`, with `Kind`,
  `ActualBytes`, and `MaxBytes`) before any statement. An enqueue, a task group callback or member,
  the queue of a child task, `SyncSchedulesAsync`, `SyncContractsAsync`, the `Queue` constructor with a longer
  `DefaultQueue`, and the `Worker` constructor throw it. Before, a longer queue name of an enqueue
  or a default queue threw `ArgumentException`. Catch `NameSizeLimitException` for that case now.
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

### Set a minimum interval between claims

Use `RateLimit.Every(interval)` for a queue, a key, or a named budget.
Specify the interval as a `TimeSpan`. The rate has one token per interval and a burst of one.
Before the sync statement, the SDK rounds to the nearest millisecond, half up, then checks the range.
A retry needs another token. The interval separates claims, not handler starts or HTTP requests.
No schema change is necessary.

### Set the cost of a task for a named budget

On the full tier, use `new EnqueueOptions { Budget = "vendor", BudgetCost = 2 }` to set a cost of 2.
The cost must be an integer from 1 to 1,000,000 and requires a named budget. The default is 1.
If the cost is 1 or you omit it, the SDK sends the same request as before.

### Schedule catch-up and the dashboard activity chart

- Migration 0116 moves the schema to version 115. Across a daylight-saving gap, `latest` selects
  the greatest due instant, even if its wall-clock time comes earlier.
- Migration 0117 moves the schema to version 116. During a retry or a durable wait, the dashboard
  activity chart now uses the same worker as the task list.

### The queue records the enqueue counters

The queue now records `workhorse.tasks.enqueue.outcomes`, by queue and outcome, and
`workhorse.tasks.enqueued`, by queue and task type, on the `workhorse` meter, as TypeScript and the
JVM do (SM-2106). Each enqueue counts, also the members of a task group. Before, only the span of a
single enqueue carried the outcome, and a trace is sampled. If a `MeterListener` throws at a value,
that value is lost, and the enqueue keeps its result. For a request with an empty queue name, the counters and the debug record of the outcome now name the default queue, where the task goes. Before, the debug record named an empty queue.

### The failure record gets the context of the retry span

The worker now writes `workhorse.task.failure_processed` inside the `workhorse.retry` span
(SM-2133). A logger that reads the current trace context gets the span ID of the retry instead of
the span ID of the handler.

### The worker spans mark an error, and the routine metrics get their own loop label

A trace query on the error status now finds each failed statement in a worker span. If an error
leaves a `workhorse.claim`, `workhorse.complete`, `workhorse.retry`, `workhorse.recovery`, or
`workhorse.maintenance` span, the span gets the error status and one `exception` event (SM-2113,
SM-2117). The event has only `exception.type`, the full name of the exception type, the name that
the handler span records, and `exception.escaped`. Before, these spans ended without a mark. The
TypeScript worker marks these spans in the same way.

The maintenance metrics `workhorse.maintenance.runs`, `.rows`, `.duration`, and `.errors` of a
background routine now have a `workhorse.maintenance.loop` value of their own, as in TypeScript
(SM-2112). The value is `background_routines`, or `statistics_rollup` for a `stat_` phase. Before,
each phase had the value `tick`. A dashboard query or an alert that filters on `tick` now counts
only the phases of the tick. If it must also count the routines, add the two new values to the
filter.

### A throwing meter listener no longer changes a worker result

Before, only the heartbeat counters had a guard (SM-2104). If a `MeterListener` threw at another
worker measurement, the exception reached the worker step:

- At `workhorse.tasks.claimed`, `workhorse.tasks.completed`, `workhorse.tasks.failed`, or
  `workhorse.tasks.retried`, the worker reported an error after PostgreSQL committed the write.
- At a batch measurement, the claimed members failed before their handler ran.
- At a handler measurement, the handler task faulted after the settlement.
- At `workhorse.maintenance.drift`, the pass failed before its first statement. At a phase,
  recovery, or schedule measurement, the pass failed after a commit.

Now each worker measurement goes through one guard, `WorkerTelemetry.Measure` (SM-2111). If a
listener throws, that one value is lost, and the worker step keeps its result. A listener after the
throwing listener can miss that measurement. A listener that throws when the meter publishes one of
the instruments of `Instrumentation` is not covered.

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

- Before, the host sent the decimal text of a number whose double is not an integer, such as
  `2.5e-324` or `0.30000000000000000001`. PostgreSQL stored that text. Now SQL gets the nearest
  double, such as `5E-324` or `0.3`. An integer token keeps its digits.
- An integer past the double range in a signal payload or a human decision is now `BAD_REQUEST`.
  Before, the host stored it.
- A number token of more than 1,000 characters is still `BAD_REQUEST`, as before.

### A worker writes its log records to standard output as JSON lines

Before, a worker without `WorkerOptions.LoggerFactory` used `NullLogger` and discarded its log
records. Now it writes each worker record to standard output, one JSON object on each line, in the
format that each Workhorse SDK writes
([ADR 0131](../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
To write no record, set `WORKHORSE_LOG_LEVEL=off`. A process that writes data to standard output
and also runs a worker must set `WORKHORSE_LOG_LEVEL=off` or give the worker a logger factory.

- `WORKHORSE_LOG_LEVEL` sets the threshold: `debug`, `info`, `warn`, or `off`. The default is
  `info`. The `Worker` constructor now throws `InvalidOperationException` with the message
  `WORKHORSE_LOG_LEVEL must be debug, info, warn, or off` for another value, also when
  `WorkerOptions.LoggerFactory` is set.
- A worker with `WorkerOptions.LoggerFactory` writes each record to that factory only, as before.
  This includes `NullLoggerFactory.Instance`, and the factory of the container that
  `AddWorkhorseWorker` of `Workhorse.Hosting` gives. Thus a hosted worker writes no line to standard
  output.
- A `Queue` or an `Admin` without a logger factory still writes no record, also when a handler
  calls it. The durable calls of a handler context, such as a task group add, are worker records.
- The .NET console stream hides a closed pipe, so a worker cannot see that the reader of standard
  output stopped. The worker continues, and each later record costs one write that does nothing.
- The standard output record has the fixed body of the event, such as `Task completed`. A logger
  factory still gets the rendered message.
- `workhorse.task.completed` is now a debug record. A successful task gives one info record,
  `workhorse.task.execution_finished`.
- `workhorse.task.heartbeat_accepted`, `workhorse.task.heartbeat_rejected`,
  `workhorse.task.release_failed`, `workhorse.task.checkpoint_saved`,
  `workhorse.task.wait_processed`, `workhorse.task.child_processed`, and
  `workhorse.task.progress_updated` now carry `workhorse.queue.name`.
- A failed heartbeat round writes the new warning `workhorse.worker.heartbeat_round_failed` with
  `workhorse.worker.id`, `workhorse.heartbeat.failure_reason`, and `error.type`. Each worker whose
  lease the round did not renew gets one record. The record comes also when no meter listener
  enables `workhorse.worker.heartbeat.round_failure`.
  When the round reaches its own deadline, `error.type` is `timeout`.
- `DisposeAsync` after a completed run writes no `workhorse.worker.stop_requested` record, also to
  a logger factory. Thus `workhorse.worker.stopped` stays the last record of `await using`. A
  disposal during a run still stops the run and writes the record.
- `workhorse.worker.reporter_failed` keeps the error level for a logger factory. Standard output
  gets it at `WARN`, with the body `Workhorse worker registration_error reporter failed`.

### The dashboard shows the task group name in its own column

This entry is about the dashboard that this SDK serves. Before, its Task groups page showed the
name of a group above the short ID, in the Group column. Now the list has a Name column after the
Group column, and the Group column shows only the short ID. The short ID is now the last eight
characters of the group ID. A group ID is a UUIDv7, so its first eight characters are a time, and
groups that were created at almost the same time had the same short ID. The Name column shows the
name in at most two lines, or a dash when the group has no name. The detail page of a named group
shows "Task group" above the name, and shows the name in at most three lines. The full name and the
full ID show when the pointer is on them.

### A meter listener that throws does not change a heartbeat

A `MeterListener` can throw when the worker counts a heartbeat, or when the meter publishes a
heartbeat counter. Before this change, that exception could reach the heartbeat or the worker
(SM-2104). If the listener threw on `workhorse.worker.heartbeat.failure`, the attempt failed with
the exception of the listener. Then the status that PostgreSQL returned, for example a cancel
request, did not settle the attempt. If the listener threw on
`workhorse.worker.heartbeat.round_failure`, the exception of the listener replaced the exception of
the round. A round that reached its deadline then also ended with that exception.

The SDK created the three heartbeat counters in one static class with the spans and the other
instruments. If the listener threw when the meter published a heartbeat counter, that class stayed
broken. Each later span or metric of the SDK then threw a `TypeInitializationException`.

Now the worker catches the exception when a listener throws on a heartbeat measurement. A listener
that comes after the throwing listener can miss that measurement. The worker still
handles the status that PostgreSQL returned, so a cancel request settles the attempt. A failed
round keeps its own exception or result. If the listener throws when the meter publishes a
heartbeat counter, the worker loses only the counts of that counter. The spans and the other
instruments stay usable. `workhorse.worker.heartbeat.late_renewal` uses the same rules.

## 1.3.0 — 2026-12-10

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v112**, .NET **10** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.2.x to 1.3.0

**Migrate the schema before any 1.3.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.3.0 packages. Migration 0113 moves the schema from version
111 to version **112**, and the SDK compatibility floor rises from **110** to **112**, so
`AssertCompatibleAsync` refuses a schema below version 112. A 1.2.x process keeps working on schema
112, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-12x-to-130) give each migration and step.

### A task group can have a name

Before, a task group had only an ID, so an operator could not find a group by what it does. Now
`TaskGroupCallbacks.Name` gives a new group a name. `Queue.CreateTaskGroupAsync` and the block form
`Queue.TaskGroupAsync` both read it, for example
`new TaskGroupCallbacks { Name = "nightly import 2026-12-09" }`. The name is a label for a person.
It is not unique, and no call changes it after the create call. Workhorse trims space characters
from the name. The trimmed name must have 1 to 200 characters, or the create call fails with a
`DatabaseException` with SQLSTATE `P0001` and creates no group. The SDK does not trim or check the
length of the name, so each SDK rejects the same names.

`TaskGroup.Name` holds the name, or `null` for a group that has no name. Each call that returns a
group gives the name: `GetTaskGroupAsync`, `SealTaskGroupAsync`, `FindTaskGroupAsync`, the create
calls, `Admin.GetTaskGroupAsync`, `Admin.CancelTaskGroupAsync`, and `context.TaskGroup.GetAsync()`
in a handler. The two properties are new init-only properties, so existing code stays source and
binary compatible.
[ADR 0095](../docs/decisions/0095-add-task-groups-with-completion-callbacks.md) gives the reasons.

The SDK now calls `create_task_group_v2`, `get_task_group_v2`, `seal_task_group_v2`,
`cancel_task_group_v2`, and `task_group_for_task_v2`. The `_v1` functions stay in the schema for
earlier SDK versions.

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

Requires **schema v110**, .NET **10** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.1.x to 1.2.0

**Migrate the schema before any 1.2.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.2.0 packages. Migrations 0111 and 0112 move the schema from
version 109 to version **111**, and the SDK compatibility floor rises from **109** to **110**, so
`AssertCompatibleAsync` refuses a schema below version 110. A 1.1.x process keeps working on schema
111, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-11x-to-120) give each migration and step.

### The worker warns about a late heartbeat renewal

A worker container can get too little CPU, for example during a deploy. Then its heartbeat rounds
run late, and a lease can expire while its task still runs. Before this change, the operator saw
the problem only in the `lease_expired` attempts. A renewal that PostgreSQL accepted late left no
record (SM-2103).

Now the worker reports a late renewal. A renewal is late when PostgreSQL accepts it and the local
lease window before it had less than one heartbeat interval (`WorkerOptions.Heartbeat`) left when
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
path. Now `Admin.SetQueueRetryPolicyAsync(queue, policy, audit)` sets a default retry policy for a
queue, and `Admin.GetQueueRetryPolicyAsync(queue)` reads it. An enqueue copies the default into each
task of the queue that has no retry policy of its own. A later change of the default does not change
a task that Workhorse accepted before it. A `null` policy clears the default.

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

Requires **schema v109**, .NET **10** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.0.x to 1.1.0

**Migrate the schema before any 1.1.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.1.0 packages. Migrations 0108, 0109, and 0110 move the
schema from version 106 to version **109**, and the SDK compatibility floor rises from **99** to
**109**, so `AssertCompatibleAsync` refuses an older schema. A 1.0.x process keeps working on
schema 109, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-10x-to-110) give each migration and step.

### A worker claims only the task types that it has handlers for

Before, a claim took the ready tasks of every type. A higher-priority task without a handler thus
came first in each claim, and the worker released it each time. The lower-priority tasks that the
worker could run waited behind it (SM-2085). Now each claim of `Worker.RunAsync` and
`Worker.RunOnceAsync` names the task types that the worker has a `Handle` or `HandleBatch`
registration for. The full-tier claim uses `claim_many_v2`, and the fast-tier claim uses
`complete_many_and_claim_v2`. A task of another type stays ready, keeps its attempt, and gets no
`claimed` or `released` event.

The worker still releases a task that a claim returns without a handler, and the release run of
[ADR 0126](../docs/decisions/0126-claim-past-the-tasks-that-no-handler-serves-before-the-release-wait.md)
does not change.

### Startup grace period before `workhorse.worker.polling_only`

A continuous worker with a notification subscription now waits 5,000 ms for `LISTEN` to connect
before it logs `workhorse.worker.polling_only`. If a connected listener drops later, the worker
logs the warning at once for that disconnect (SM-1835).

### An EF Core strategy can run the block again after a transient enqueue failure

The caller form of `Queue` throws `DatabaseException` for a driver error, with the
`NpgsqlException` as `InnerException`. The retrying execution strategy of EF Core does not read
that `InnerException`. Thus a transient failure during `EnqueueAsync`, such as a
`serialization_failure`, did not make the strategy run the block again (SM-2055).

- `DatabaseException.IsTransient` is new. It is `true` when the `InnerException` is an
  `NpgsqlException` that Npgsql marks as transient.
- An application can derive a strategy from `NpgsqlRetryingExecutionStrategy` and accept a
  `DatabaseException` with `IsTransient` in `ShouldRetryOn`. `dotnet/README.md` and guide 200 show
  the snippet.
- The wrap of the driver error does not change.

### Runtime and ASP.NET Core dashboard host fixes

- Guard heartbeat connection disposal and checkout state, skip late heartbeat expiry settlements
  after an attempt is released, and observe faulted cancellation and queue health tasks (#1337).
- Avoid turning client disconnects during dashboard reads into HTTP 408 `TIMEOUT` errors (#1337).
- `Workhorse.AspNetCore` adds queue mutation capability flags (`canPause`, `canPurge`,
  `canSetTier`, `canSetHistory`) (SM-1610), adds `Allow: POST` on 405 responses, enforces
  cross-field and non-blank string validation, avoids recursive `anyOf` re-validation on free JSON,
  and passes the cached queue health snapshot to `queues`, `settings`, and `system` reads (#1337).

## 1.0.0 — 2026-11-25

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, .NET **10** or newer, and PostgreSQL **15** or newer.

1.0.0 is the first stable release. It changes the promise of the release, not the code. The four
.NET packages have no API or behaviour changes in 1.0.0. The only change to the software is a label:
the dashboard of `Workhorse.AspNetCore` no longer shows the "Public beta" badge beside the version.

The READMEs of the .NET packages no longer carry a release notice. [What SemVer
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

Requires **schema v99**, .NET **10** or newer, and PostgreSQL **15** or newer.

### Upgrade from 0.16.x to 0.17.0

**Roll out the new processes. The schema does not change.** 0.17.0 adds no migration. The schema
stays at version **106**, and the SDK compatibility floor stays at **99**. A 0.16.0 database needs
no `workhorse schema migrate`. 0.16 and 0.17 processes can run on one database at the same time, so
the upgrade is a rolling deployment.

**Telemetry changes in every SDK.** In each SDK, 0.17.0 aligns the signals below with the TypeScript
records. Thus an alert or a dashboard that you built on 0.16.0 numbers can move after the upgrade.
Examine each alert and dashboard that reads these signals. Some differences between the SDKs stay,
such as the `error.type` value of each language. [`docs/parity.md`](../docs/parity.md) lists them:

- The error status of the `workhorse.handler` span. The span now records the handler error and then
  the error of a failed settlement statement. A refused acknowledgement gives the span the outcome
  `stale`, not `unknown`.
- `workhorse.tasks.retried`. The .NET count does not change. The TypeScript worker now also counts a
  retry that an attempt timeout schedules after a refused completion.
- The redrive and cancellation counts. The admin now counts `workhorse.tasks.redrive`, and the queue
  now counts `workhorse.tasks.cancellation`. Before, the .NET SDK counted neither.
- `workhorse.handler.executions`. An attempt without an outcome is no longer counted with the
  outcome `unknown`.
- Log events. The worker, the queue, and the admin client now write the TypeScript log events, such
  as the enqueue events at debug. `workhorse.worker.registered` comes only when the registration
  changes.

**The log records use new keys.** This is a breaking change for each query of .NET log records. Each
record of the `Workhorse` package now carries its values under the `workhorse.*` keys of the
TypeScript record and under `error.type`. Before, it carried them under the names of its log
template, such as `WorkerId` and `ErrorType`. A query, filter, or alert that reads a template name
finds no record after the upgrade. Change each one before you roll out 0.17.0. The section "Each log
record carries the keys of the other SDKs" below gives each old and new key.

**Fast-tier dispatch changes for a worker with a concurrency of 5 or more.** ADR 0076 changes two
rules for the worker of each SDK (SM-1833). At a concurrency of 5 or more, the refill batch is 2 or
more. Rule 13: while a plain claim is in flight, a fused completion below the refill batch now
claims the slot of its own task. Before, it claimed 0 tasks, and the worker could stay in plain
claims. Rule 17: a worker with more than one queue skips one fused refill when another queue had no
claim for one fairness interval. The interval is `PollInterval`, but at least 250 ms. Thus the
number of plain claims and of fused claims for each completion changes, and a claim rate on a
dashboard can move. A worker with more than one queue now claims from its other queues during a
fast-tier backlog.

[The upgrade notes](../docs/upgrading.md#upgrade-from-016x-to-0170) give each step.

### Each log record carries the keys of the other SDKs

An operator writes one query for the workers of all seven SDKs, such as
`event.name = workhorse.worker.expiration_request_failed AND workhorse.worker.id = X`. A .NET
record carried its values under the names of its log template, such as `WorkerId`, so the query did
not match it. Each record of the `Workhorse` package now carries its values under the keys of the
TypeScript record, such as `workhorse.task.id`, `workhorse.queue.name`, `workhorse.worker.id`, and
`error.type` (SM-2064). The message of the record still states the values, and the event ID of
each event does not change.

This changes the keys that a structured log sink reads. Change each query, filter, or alert that
reads a .NET template name:

| Before                          | After                                                                |
| ------------------------------- | -------------------------------------------------------------------- |
| `TaskId`, `TaskType`, `Attempt` | `workhorse.task.id`, `workhorse.task.type`, `workhorse.task.attempt` |
| `Queue`                         | `workhorse.queue.name`                                               |
| `WorkerId`, `Queues`            | `workhorse.worker.id`, `workhorse.worker.queues`                     |
| `ErrorType`                     | `error.type`                                                         |
| Each other name                 | The key that `docs/architecture/telemetry.md` gives for the event    |

The record of a pause or a resume of the worker no longer carries `Where`, and the record of a
failed reporter no longer carries `Unreported`. The TypeScript record has no key for these values,
so only the message states them. `{OriginalFormat}` is the template with the keys, such as
`Task {workhorse.task.id} of type {workhorse.task.type} ...`.

### A worker reaches a task that it can run behind tasks that it cannot run

A worker with one slot claimed a ready task that it had no handler for. It released the task and
waited one poll interval before it claimed again. Each release put the task behind the other ready
tasks, but the worker waited again for each such task. Thus a task behind four such tasks waited
about 20 s with the default poll interval (SM-1905).

The worker now claims again at once after a claim that released every task, in `Worker.RunAsync`.
This release run ends at a claim that gets back a task that the run released, at its tenth claim, or
at a claim that returns no task. Then the worker starts the release wait, as before. All seven SDKs
do the same (ADR 0126).

- A worker that has no handler for its only ready task now releases that task at most twice in each
  poll interval, not once. With one slot, the second claim gets the task back and ends the run.
- `Worker.RunOnceAsync` does not change.
- A task without a handler at a higher priority still keeps the worker from the lower-priority
  tasks, because the release keeps the priority. SM-2085 records the schema change for this case.

### A busy fast-tier queue no longer keeps the worker from its other queues

While one fast-tier queue had a backlog, the fused refill of each completion kept every slot. Thus
the worker did not claim from its other queues until the backlog ended. Now, if another queue had no
claim for one fairness interval, the next fast-tier completion claims no task, and the next plain
claim continues the queue rotation. The fairness interval is `PollInterval`, but at least 250 ms. A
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

### A late cancellation after a refused completion reports a lost lease

PostgreSQL refuses a completion, and the worker reconciles. A heartbeat round already submitted a
cancellation, and PostgreSQL then refuses its `acknowledge_cancel_v1` call. The .NET worker
reported no outcome: `workhorse.handler.duration` recorded `unknown`,
`workhorse.handler.executions` did not count the attempt, and the worker wrote no
`workhorse.task.execution_finished` record. During the reconciliation, the refusal proves that the
lease is lost. The worker now reports `lease_lost` and writes the record, as TypeScript, Ruby, and
the JVM do. The span outcome stays `stale`. When a heartbeat delivers a cancellation while the
handler runs, a refused acknowledgement still has no outcome.

### The handler span says stale after a refused acknowledgement

A heartbeat delivers a cancellation, and `acknowledge_cancel_v1` then fails or PostgreSQL refuses
it. The worker settled nothing, and lease recovery settles the task later. The .NET
worker gave the `workhorse.handler` span the outcome `unknown` also when PostgreSQL refused the
acknowledgement. A refusal is a lost lease, so the span now gets `stale`, as in TypeScript. A failed
acknowledgement keeps `unknown`. The handler metrics do not change.

### The admin counts each redrive result

An operator charts `workhorse.tasks.redrive` by `workhorse.redrive.status`. The chart shows how many
dead letters a redrive sends back to work. TypeScript counts each result of a single redrive and
each row of a bulk redrive, also of a dry run. Its dashboard calls the admin. The .NET SDK counted
none, so the chart showed only TypeScript redrives. `Admin.RedriveAsync`, `Admin.RedriveManyAsync`,
and a `Workhorse.AspNetCore` dashboard redrive now count each result once. The name, unit,
description, and status values are those of TypeScript. A bulk redrive adds each status once, with
the number of its rows. As in TypeScript, the admin counts the raw status before it checks the
result. Thus a status of a newer protocol is also counted. If the meter fails, the count is lost and
the redrive result does not change.

### The queue counts each cancellation request

An operator charts `workhorse.tasks.cancellation` by `workhorse.cancellation.status` to see how many
cancellation requests stop a task. TypeScript counts each `cancel_v1` result, and its dashboard
calls the queue. The .NET SDK counted none, so the chart showed only TypeScript requests.
`Queue.CancelAsync` and a cancel from the `Workhorse.AspNetCore` dashboard now count each result once, with the same name, unit, description, and status values as
TypeScript. A task group cancel does not count its member tasks, as in TypeScript. If the meter
fails, the count is lost and the cancel result does not change.

### An attempt without an outcome is not an execution

An attempt whose settlement fails has no outcome. The TypeScript worker records its
`workhorse.handler.duration` with the outcome `unknown`, and `workhorse.handler.executions` does not
count it. The .NET worker counted it as an execution with the outcome `unknown`, so a dashboard of
the execution count showed an outcome that the documented list does not have. The worker now
counts no execution for such an attempt. The duration and `workhorse.handler.runtime` stay.

### A failing logger no longer changes an operation

A log record must never change the result of an operation. Before, an `ILogger` that threw could
replace the result of a committed purge, and a throwing `workhorse.handler.started` record stopped
the handler after the claim.

- The worker, the queue, and `Admin` now drop a record when the `ILogger` of the application
  throws. The operation keeps its result, and the handler runs.
- The `Workhorse.AspNetCore` dashboard also drops a record when its `ILogger` throws, and it gives
  the same answer.
- Each run writes its first `workhorse.worker.registered`, also after a deregistration that did not
  end before the stop deadline.
- `Workhorse.Hosting` also drops a record when its `ILogger` or its logger factory throws. The
  host starts, the hosted worker throws its own failure again, and the exit code is 1 as before.
- A heartbeat that sees a cancellation request no longer gives `workhorse.task.execution_finished`
  with the outcome `canceled` when the acknowledgement of the request fails or PostgreSQL refuses
  it. The worker settled
  nothing, so the attempt has no execution record and its handler outcome is `unknown`, as in
  TypeScript.
- `workhorse.task.execution_finished` and `workhorse.handler.finished` now come while the handler
  activity is current, as in TypeScript. A log bridge thus gives them the trace context of the
  attempt.
- `RunOnceAsync` no longer writes `workhorse.worker.started` and `workhorse.worker.stopped`, as in
  TypeScript. `RunAsync` writes `workhorse.worker.started` first, and it writes
  `workhorse.worker.stopped` only when the run does not fail.
- `workhorse.worker.polling_only` now comes when `RunAsync` starts without a notification
  subscription, which is the case under `PollingOnly`, as in TypeScript. A listener that does not
  listen yet gives no warning.
- `workhorse.worker.notification_failed` and `workhorse.task.release_failed` now carry
  `error.type`, not the exception.

### The worker log records carry the values of the TypeScript records

A worker log record must carry the same values in each SDK, so that one alert reads the workers of
all seven SDKs. Each key below is the key of the TypeScript record, as the section "Each log record
carries the keys of the other SDKs" states.

- Each task record now carries `workhorse.task.id`, `workhorse.task.type`,
  `workhorse.task.attempt`, `workhorse.queue.name`, and `workhorse.worker.id`. This changes
  `workhorse.task.completed`, `workhorse.task.completion_rejected`,
  `workhorse.task.release_processed`, `workhorse.task.failure_processed`,
  `workhorse.task.ownership_expired`, `workhorse.task.cancellation_acknowledged`,
  `workhorse.handler.missing`, `workhorse.handler.signal_swallowed`, and
  `workhorse.worker.expiration_request_failed`. `workhorse.task.heartbeat_rejected` and the
  checkpoint, progress, and wait records add `workhorse.task.type`, `workhorse.task.attempt`, and
  `workhorse.worker.id`.
- The completion records carry `workhorse.complete.accepted`. `workhorse.task.failure_processed`
  no longer carries `error.type`.
- The worker life-cycle records carry `workhorse.worker.id`, and `workhorse.worker.queues` is now a
  list value. `workhorse.worker.stop_requested` carries `workhorse.worker.active_slots`.
  `workhorse.worker.polling_only` carries `workhorse.worker.queues` and
  `workhorse.worker.pool_max_size`.
- `workhorse.worker.registration_failed`, `workhorse.handler.batch_evidence_failed`, and
  `workhorse.worker.expiration_request_failed` carry `error.type` and no longer attach the
  exception, which holds the error message.
- `workhorse.handler.batch_dispatched` carries `workhorse.worker.id`.
  `workhorse.handler.batch_evidence_failed` carries `workhorse.queue.name`,
  `workhorse.handler.batch.full`, and `workhorse.worker.id`.
- The child records carry `workhorse.worker.id`. A child set writes `workhorse.child.count`
  instead of the child name `child set`.
- `Admin.SetWorkerPausedAsync` now writes `workhorse.worker.paused` or `workhorse.worker.resumed`
  when it finds the worker.

### The worker, the queue, and the admin client write the log events of TypeScript

The .NET SDK now writes the worker log events of the TypeScript `WorkhorseLogEvent` union, with
the same name, severity, and attributes. Each record carries its attributes under the keys of the
TypeScript record.

- `Queue` and `Admin` get a logger from the new optional `QueueOptions.LoggerFactory` and
  `AdminOptions.LoggerFactory`. If the value is `null`, they log nothing. `Workhorse.Hosting` gives
  them the logger factory of the container, as it does for the worker. Configuration cannot set
  `Workhorse:Queue:LoggerFactory`, and `AddWorkhorse` refuses that section.
- The queue writes `workhorse.task.enqueued`, `workhorse.task.enqueue_replayed`,
  `workhorse.task.debounced`, `workhorse.task.debounce_rejected`, and `workhorse.task.throttled` at
  Debug for each task of an enqueue or a task group add. It writes
  `workhorse.task.cancellation_processed`, `workhorse.task.signal_processed`,
  `workhorse.task.human_wait_processed`, and `workhorse.schedules.synchronized` at Info.
- The admin client writes `workhorse.queue.paused`, `workhorse.queue.resumed`,
  `workhorse.queue.purged`, `workhorse.queue.tier_set`, `workhorse.task.redrive_processed`, and
  `workhorse.tasks.redrive_processed` at Info.
- The worker writes `workhorse.handler.registered`, `workhorse.task.claimed`,
  `workhorse.handler.started`, `workhorse.handler.finished`, `workhorse.task.heartbeat_accepted`,
  `workhorse.schedule.fire_replayed`, and `workhorse.worker.deregistered` at Debug. It writes
  `workhorse.task.execution_finished`, `workhorse.maintenance.completed`, and
  `workhorse.leases.recovered` at Info. If a completion or a release after the shutdown
  cancellation fails, it writes `workhorse.worker.shutdown_settlement_failed` at Warning.
- The worker writes `workhorse.worker.registered` at Debug after the first registration of a run,
  and when the active slots, the draining state, or the pause state changes. A refresh that changes
  nothing writes no record.

The .NET SDK does not write `workhorse.tasks.promoted` or `workhorse.worker_registry.pruned`. It has
no public method that promotes scheduled tasks or that prunes the worker registry.

## 0.16.0 — 2026-11-22

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, .NET **10** or newer, and PostgreSQL **15** or newer.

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

### The package README names the namespace

The README that nuget.org shows for each package now says that its public types are in the
namespace of its name, so `Queue` and `Worker` need `using Workhorse;` (SM-2061). The code does not
change.

## 0.15.0 — 2026-11-21

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, .NET **10** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v99**, .NET **10** or newer, and PostgreSQL **15** or newer.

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

### Breaking changes

These changes are not additions. Change the application before you deploy this release:

1. `AddWorkhorse` throws for a `Json` section under `Workhorse:Queue` or `Workhorse:Worker`. Set the
   JSON options in code. See "Breaking: configuration cannot set the JSON options".

### Behavior changes

These changes can make code that worked on 0.12 act differently:

1. Each read of the embedded dashboard has a statement timeout. See "The embedded dashboard bounds
   each read and drops undeclared input keys".
2. The dashboard answers a canceled authorizer with 500. See "The dashboard answers a canceled
   authorizer with 500".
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

A .NET worker stops, and at the end of the shutdown grace it sets `CancelReason.Shutdown` and
cancels the token of a handler. Before, only an `OperationCanceledException` of that token or a
`CancelledException` with `CancelReason.Shutdown` returned the task to its queue. Each other
exception, and each result that the task could not store, failed the attempt through `fail_v1`.
Now the cancellation decides, not the type of the exception. The worker reads the reason when the
handler returns, and a batch member reads it when the batch handler returns. If the reason is
`CancelReason.Shutdown` then, each exception releases the task through `release_owned_v1`. A
result that cannot be stored also releases it (SM-1933, ADR 0117). A handler that fails before the
cancellation keeps its usual settlement.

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

A task reached its deadline or its execution timeout, and the .NET worker asked PostgreSQL to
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

### The EF Core documents show the execution strategy form

A context with `EnableRetryOnFailure()` refuses a transaction that the application begins outside
its execution strategy, so the first `SaveChangesAsync` in that transaction throws
`InvalidOperationException` before any Workhorse call. `dotnet/README.md` and the transactional enqueue guide now show the
`CreateExecutionStrategy().ExecuteAsync(...)` form, and an example test runs it (SM-1986). They also
state that `GetWorkhorseConnection()` on an open connection with no transaction runs the enqueue in
autocommit (SM-1971).

### The embedded dashboard bounds each read and drops undeclared input keys

An operator opened an events page with a wide range, a search string, and an exact count. The read
ran with no time bound and held one connection of the data source. Now `MapWorkhorseDashboard` runs
each read in its own read-only transaction with a transaction-local `statement_timeout`. The
default is 15 seconds, and the new `DashboardOptions.StatementTimeout` changes it. A read that
PostgreSQL cancels answers the `TIMEOUT` RPC error with status 408. Keep the `CommandTimeout` of
the data source above the bound, because a shorter client limit stops the read first. The backend
also drops each
input key that the `dashboard/v1` contract does not declare, as the TypeScript host does (SM-1966,
SM-2000).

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
and stores the target as sent. A different millisecond still answers `conflict`. The .NET
SDK sends a `DateTimeOffset` cut to milliseconds (SM-1945).

A signal to a task that failed, completed, or was canceled before it declared the wait answered
`not_waiting` and recorded a `signal_rejected` event each time. A sender that tried again had no
end condition, and the events kept the task out of terminal cleanup. The SDK now calls
`send_signal_v2`. For a terminal task with no wait of that name, it answers `stale` and records no
event. A live task that has not reached the wait still answers `not_waiting` (SM-1946).

A task holds one child set. A handler that asked for a second set got `ConflictException`, which says
that the handler code changed. The SDK now calls `create_children_v2`, which answers
`limit_exceeded` for a second set in the activation that created or joined the first set. The SDK
raises `LimitExceededException`, and the worker still fails the task with no retry. A second, different `RunChildrenAsync` call in one activation threw `ConflictException` before any statement. It now throws the same limit error. A changed set
from another activation still raises the conflict error. The other child limit refusals now end the task too, as
a later entry states (SM-1956).

A group callback that failed to enqueue at the finish left only a `callback_failed` event. The
group snapshot now shows the failure on that callback. `TaskGroupCallback` gains `Failure`, a nullable `TaskGroupCallbackFailure` with `Code`, `Message`, and `FailedAt`. Retention deletes this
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
`MapWorkhorseDashboard` now calls `override_retention_policy_v2`, `revert_retention_policy_v2`,
`override_maintenance_policy_v2`, or `revert_maintenance_policy_v2`. Each records the authenticated
actor, the reason, a preview and a digest of the request ID, and the time for each changed setting
in the new nullable `operator_audit` column of `retention_policy` or `maintenance_policy`. The
`settings` read shows it as `lastChanges.<setting>` of each policy, and the Settings page shows who made
the last change and why. A revert keeps its own entry. `override_*_policy_v1`, `revert_*_policy_v1`,
and each `sync_*_policy_v1` remove the entries of the settings whose value they change, so a setting
never names an actor who did not set its value (SM-1996).

### The dashboard can withhold error stacks and opens each derived record

`DashboardOptions.RedactErrorStacks` of `MapWorkhorseDashboard` removes the stack of each worker error from task detail, the event feed, and event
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
worker with a `WorkerOptions.MaintenanceInterval` of 100 ms made the fleet scan every 50 ms. Its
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

### Breaking: configuration cannot set the JSON options

An operator set `Workhorse:Worker:Json:WriteIndented=true` in `appsettings.json`. The binder then
created a `JsonSerializerOptions` with the general defaults, and the worker used it in place of the
Web defaults. Thus a payload property `OrderId` was stored as `OrderId`, not `orderId`, and reads
became case-sensitive. Now the options bind only the keys that `ConfigurationKeys.json` lists.
`AddWorkhorse` throws `InvalidOperationException` for a `Json` section under `Workhorse:Queue` or
`Workhorse:Worker`. The message names the section and says to set the JSON options in code. A
`RetryDelay` or `LoggerFactory` section with a child key still fails when the worker options are
first read, as before, but now with the same message. Such a key with no child key stays accepted,
and so does a key that names no option. The queue options still follow a reload of their
listed keys, and a reload never sets `Json`. The `Json` properties do not change. To upgrade,
remove the section, and set the option in code:
`services.Configure<WorkerOptions>(options => options.Json = ...)`, or register a `Queue` with
`new QueueOptions { Json = ... }` before `AddWorkhorse` (SM-2041).

### The dashboard answers a canceled authorizer with 500

If the `Authorize` callback of the dashboard throws `OperationCanceledException` or
`TaskCanceledException` and the client did not cancel the request, the backend now logs the
exception and answers 500 with `{"error":"Internal Server Error"}`. This is the answer for each
other exception of the callback. If the client cancels the request, the backend ends the request
with no answer, as before (SM-2042).

An `ArgumentException` that a driver or a library throws in a built-in dashboard procedure now gets
500 `INTERNAL_SERVER_ERROR` with the message `Internal server error`, and the backend logs it. An
`ArgumentException` that Workhorse throws keeps its 400 `BAD_REQUEST` answer and its message
(SM-2043).

### An enqueue call takes its locks in one order

Migration 0103 (`0103-take-enqueue-locks-in-key-tier-row-order.sql`) moves the schema to version 102. A batch that replaces a debounced task and names a dependent of that task as a prerequisite no
longer deadlocks with a cancel or a rejecting completion of the task. At repeatable read or
serializable, a group cancel and a keyed group add no longer deadlock with a purge or an enqueue
that creates the same `queue_control` row. A few cases can still end one transaction with `40P01`,
as the root changelog states, and that transaction can run again. At repeatable read, a group cancel
and the completion of the last member of the group can now end one transaction with `40P01`, where
the cancel failed with `40001` before. A read committed enqueue takes no new lock. The migration
does not raise the SDK compatibility floor.

### The embedded dashboard shows a group callback that failed to enqueue

A finished group that failed to enqueue a callback showed that callback with no task and no
reason. The `taskGroupDetail` and `cancelTaskGroup` answers now add `failure` to such a callback,
with `code`, `message`, and `failedAt`. The key is optional and new in `dashboard/v1`, an additive
change. The group list does not carry it. A schema below version 97 returns no `failure`. The group
detail page shows the failure as text (SM-2027).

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

### Two worker warnings name the worker and the outcome

The `workhorse.worker.expiration_request_failed` warning now names the values `WorkerId` and
`ErrorType` in its log template, next to `TaskId` and the exception (SM-2013). The
`workhorse.handler.signal_swallowed` warning now names `WorkerId` and `HandlerOutcome`, which is
`suspended` (SM-2016). An alert can then match the worker and the kind of the failure, as the
other SDKs carry `workhorse.worker.id`, `error.type`, and `workhorse.handler.outcome`.

### A wrapped enqueue error does not make the EF Core strategy run the block again

The EF Core retrying execution strategy runs a block again only for an exception that it classifies
as transient. It reads the `InnerException` of a `DbUpdateException` only. The caller form of `Queue` throws
`DatabaseException` for a driver error, with the `NpgsqlException` as `InnerException`. Thus a
transient failure during `EnqueueAsync` does not make the strategy run the block again. The README,
the enqueue guide, and the architecture page now state this limit, and a test checks it (SM-2014).

## 0.12.0 — 2026-11-07

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, .NET **10** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0091 and 0092 move the schema from
version 89 to version **91**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.11 process keeps working on version 91, because a
migration inside a major line only adds.

### A full-tier queue no longer makes PostgreSQL log an error at each tier probe

Before a tier probe, the worker now reads the tier of the queue from `queue_control` with one
`SELECT`. It sends the fast claim only to a fast-tier queue. Before, PostgreSQL rejected the probe
of each full-tier queue every 30 seconds and wrote that error to its log. A tier change still
reaches a running worker within 30 seconds. The change needs no migration and does not change the
SDK compatibility floor.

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

## 0.11.0 — 2026-10-28

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, .NET **10** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0088, 0089, and 0090 move the schema
from version 86 to version **89**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.10 process keeps working on version 89, because a
migration inside a major line only adds.

**Give each worker a pool with at least 3 connections, and remove the heartbeat opt-out.** A worker
needs the listener, the heartbeat connection, and one connection for statements. Remove every
assignment of `WorkerOptions.SharedHeartbeats` and the configuration key
`Workhorse:Worker:SharedHeartbeats`. If the connection string sets `Max Pool Size`, set it to at
least 3. See "The heartbeat opt-out is removed".

### Breaking changes

- The heartbeat opt-out is removed (SM-1902). `WorkerOptions.SharedHeartbeats` and the
  `Workhorse.Hosting` configuration key `Workhorse:Worker:SharedHeartbeats` no longer exist. Every
  worker uses the dedicated heartbeat connection. See "The heartbeat opt-out is removed".

### Behavior changes

These changes can make code that worked on 0.10 act differently:

1. `TimeSpan.Zero` still selects the default idempotency TTL. The queue now throws
   `ArgumentException` for a nonzero TTL that rounds to 0 ms (SM-1857). See "An idempotency
   TTL that rounds to 0 ms is refused".
2. The TypeScript `Queue`, `Admin`, and `Worker.runOnce()` now check the schema before their first
   statement (SM-1864). This SDK already did, so it does not change.
3. After a lease lapses while a handler runs, a stale failure or release now settles a due
   deadline or attempt timeout at once. The worker reports `deadline_exceeded` or `timeout`, not
   `lease_lost` (SM-1884). See "A stale failure or release after a lapsed lease settles its
   cause".
4. Every SDK removes the heartbeat opt-out (SM-1899, SM-1901, SM-1902). In this SDK, code that
   sets `WorkerOptions.SharedHeartbeats` no longer compiles, and the `Worker` constructor throws
   `ArgumentException` for a `Max Pool Size` below 3. With `Pooling=false`, a run on a pool that is
   too small throws `WorkerStartupException` at its readiness check. See "The heartbeat opt-out is
   removed".

### The heartbeat opt-out is removed

ADR 0071 gives each worker a dedicated heartbeat connection, and it kept an opt-out for small pools.
Under the opt-out, each heartbeat round opened its own connection. A round could then wait behind
claims and settlements for a pool connection, a lease could expire, and a task could run twice.

**Example.** A worker runs on a data source with `Max Pool Size=2` and `SharedHeartbeats = true`.

1. Before 0.11.0, the worker starts and polls, and each heartbeat round opens a connection.
2. In 0.11.0, the code does not compile, because `WorkerOptions.SharedHeartbeats` no longer exists.
3. After the assignment is removed, the `Worker` constructor throws `ArgumentException`. The message
   names `Max Pool Size=2`, the size of 3 that the worker needs, and the next step.

With `Pooling=false`, Npgsql has no pool and no client-side limit, so the worker does not check a
size when it is built. The readiness check at the start of each run is then the guard. Within the
larger of the heartbeat interval and 5 s, the worker reserves the heartbeat connection, starts the
listener, and opens one more connection. If a step fails, the run throws `WorkerStartupException`,
and the worker does not start.

`Workhorse.Hosting` refuses the key `Workhorse:Worker:SharedHeartbeats` with each value. Binding
`WorkerOptions` throws an `InvalidOperationException` that names the removal and the next step.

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

### The dashboard bundle uses Mantine 9.7.4

`Workhorse.AspNetCore` serves the shared dashboard browser bundle. After 0.10.0, a dependency update
moved the dashboard to Mantine 9.7.4 and rebuilt that bundle (SM-1839). The `Workhorse.AspNetCore`
package now carries the rebuilt `read-surface-1.tar.gz`. Its `bundle.json` records the sha256
`a7d61ed1d0433e38a8d227cbcc8f98a0bf668f2d3bb1d47391b1882fd69bf795`.

The `dashboard/v1` procedures and the read surface version do not change (SM-1858).

### The dashboard page tells each cache not to store it

The dashboard page holds `window.workhorseDashboard`, which contains the `auditActor` of the
operator. Before this change, the `Workhorse.AspNetCore` dashboard backend sent the page with only
`Content-Type`. A shared cache in front of the application could store the page by heuristic. A
later visitor could then get the stored page and see the actor name of an earlier operator. A
browser could also show the page from its cache after logout (SM-1870).

Now the `Workhorse.AspNetCore` dashboard backend sends the page with `Cache-Control: no-store`, as
the TypeScript host does. Each asset keeps `Cache-Control: public, max-age=31536000, immutable`.

### An idempotency TTL that rounds to 0 ms is refused

The queue rounds `Idempotency.Ttl` to the nearest millisecond. Before this change, a positive
`TimeSpan` below 0.5 ms rounded to 0, and the queue kept the key for the default one day without a
warning (SM-1857).

Now the queue throws `ArgumentException` for a nonzero `TimeSpan` that rounds to 0 ms.
`TimeSpan.Zero` still selects the default. ADR 0115 records the rule for all seven SDKs.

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

## 0.10.0 — 2026-10-26

### The first publish of the .NET SDK

This is the first release of the .NET SDK on nuget.org. The npm packages, Python distribution, Go
module, Rust crate, Ruby gem, JVM artifacts, and .NET packages release from one source commit.

Requires **schema v76**, .NET **10** or newer, and PostgreSQL **15** or newer.

- The .NET SDK needs schema version 76 or later. The SDK compatibility floor is schema version
  **76**. Install or migrate the schema with the `workhorse` CLI as a deployment step, before the
  application starts. The application never installs or migrates the schema.
- The SDK has four packages. All four use one version ([ADR
  0107](../docs/decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md)):
  - `Workhorse`: the queue client, `Admin`, the worker, and the durable handler context.
  - `Workhorse.Hosting`: dependency injection, options, the hosted worker, and health checks for
    the Generic Host.
  - `Workhorse.EntityFrameworkCore`: an enqueue in the transaction of an EF Core `DbContext`.
  - `Workhorse.AspNetCore`: the embedded dashboard backend, mapped as ASP.NET Core endpoints.
- Each package other than `Workhorse` depends on `Workhorse` at the same version. Use the same
  version for each package that you add.
- Every package targets `net10.0`, and a .NET 11 application runs it without a second target. Every
  package needs Npgsql 10.0.3 or later. `Workhorse` and `Workhorse.Hosting` need
  `Microsoft.Extensions.*` 10.0.0 or later. `Workhorse.EntityFrameworkCore` needs EF Core
  Relational 10.0.0 or later. `Workhorse.AspNetCore` uses the ASP.NET Core shared framework of the
  installed runtime. [Supported versions](../docs/compatibility.md#supported-versions) states each
  floor and its end-of-life date.
- nuget.org signs each package. Each package has a symbol package with SourceLink to the commit of
  the release.
