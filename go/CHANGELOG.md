# Go changelog

`github.com/stablemates/workhorse/go` versions and release notes live here because the Go module
builds and publishes from its own tag. It carries the version the TypeScript packages, the Python
distribution, and the Rust crate carry, because every release tag names one commit.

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

Requires **schema v143** and Go **1.26** or newer.

### Upgrade from 1.4.2 to 1.5.0

If you restrict grants, pause affected callers before migration. Existing workers also use the new functions.

1. Run `workhorse-schema migrate` with the new CLI before deployment.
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
- **Termination.** An operator can call `Admin.TerminateTask`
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

Requires **schema v134** and Go **1.26** or newer.

### Retry missing task group callbacks

A worker tick now retries a failed callback enqueue up to 10 times. The group stays finished.
Workhorse skips each callback that already has a task. A callback can run late, so make any
cleanup action safe to repeat with the callback before you migrate.

Run `workhorse-schema migrate` to apply migration 0140
(schema 139). SQL protocol 5 does not change. Earlier failures need an explicit recovery request.
See the [upgrade notes](../docs/upgrading.md#upgrade-from-141-to-142).

## 1.4.1 — 2026-12-15

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v134** and Go **1.26** or newer.

### Limit activity chart reads

The dashboard can time out when the activity chart covers many tasks or the database keeps a long history.
Run `workhorse-schema migrate` to apply migration 0139 (schema 138). The chart now matches outcomes
to recent attempts and task types in the selected period. It still finds older rows when necessary.
The SDK still requires schema 134 and SQL protocol 5.

Before migration, [check the grants for custom dashboard roles](../docs/upgrading.md#upgrade-from-140-to-141).
The Go module did not ship at 1.4.0. Version 1.4.1 includes those changes.
If you upgrade the Go module from 1.3.x, also follow the 1.4.0 upgrade steps below.

## 1.4.0 — 2026-12-14

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v134** and Go **1.26** or newer.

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

`dashboard.DashboardTaskCounts`, `dashboard.TaskCountsOutput` and `dashboard.DashboardManagedQueueRow` each have a new
optional `CountAccuracy` field. If you set fields by position, the struct literal no longer
compiles. Use field names instead. See the [upgrade notes](../docs/upgrading.md#breaking-change-dashboard-count-values).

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

Use `SendInboxSignal` to send a signal before or during a wait on a full-tier task.
Set a handler version at enqueue. Pass that exact version on every inbox send.
Give `ReceiveSignal` a stable ID for each signal. A retry returns the same payload
for that ID. A send to a legacy signal wait still requires an open wait.
Migration 0133 adds the inbox. The SDK requires schema version 134 and SQL protocol 5.

### A parent can use a sequence of named child joins

Set a handler version on the parent. A parent without one fails on a named join. Each child
can have its own handler version. It does not inherit the version of the parent.

Use `RunChildIn`, `RunChildrenIn`, or `RunChildrenAllIn` to name each join. Replay the joins in
the same order. Each join can use the same child names as another join. A parent can have at
most 100 children in total. Do not mix named and unnamed joins in one parent.
Pass a join name of 1 to 200 characters first. Each join needs at least one child.

Set `CancelWithParent` to true for each child that needs a cancellation request from its parent.
A tick delivers the request. Do not change this option on replay.

Migration 0131 adds named joins at schema version 130. Migration 0132 checks the stored rows at
version 131. The SDK requires version 134 or later.
Run `workhorse schema migrate` before you deploy this release.

### Run the ORM examples from a checkout

The Go SDK module no longer ships the Bun, GORM or sqlx example commands. Each example now has
its own module, so applications that use the SDK do not need those dependencies. `go run` with a
versioned SDK example path no longer works for these commands. From a checkout, use
`go -C go/examples/bun run .`, `go -C go/examples/gorm run . ORDER_ID EMAIL` or
`go -C go/examples/sqlx run .` with the database setup in each guide. No importable SDK package
changed as part of this move.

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
- In Go, use keyed `WorkerRegistryEntry` literals to allow for the new `WorkerName` field.
  Read the generated ID with `worker.WorkerID()`.
- The element types of `dashboard.DashboardSettingsPage.Workers` and `dashboard.SettingsOutput.Workers` now include `WorkerName *string`.
  If you construct those anonymous structs, add the field immediately after `ID` with the tag `json:"workerName,omitempty"`.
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

### Breaking: stricter dashboard requests

The dashboard now refuses a number token longer than 1,000 characters after an optional minus sign.
It also refuses a duplicate key in any request object, including a payload. **Requests that the
host accepted before can now give 400 `BAD_REQUEST`.** Use one key per object member and shorter
numbers. The host does not return JSON parser details.

### Request cancellation of a child when the parent is canceled

Set `CancelWithParent` to true on a single child or on each child you select in a set.
Use keyed `EnqueueOptions` literals to allow for the new field.
By default the child keeps running. A tick delivers the request. A child can finish before
delivery. An active child keeps its lease until it stops or the lease expires.

Migration 0130 adds this policy. The SDK requires schema version 134 and SQL protocol 5.
Run `workhorse schema migrate` before you deploy this release.

### Continue with a new task ID

A single full-tier handler can end with `return nil, handler.ContinueAsNew(payload)`.
The source succeeds with JSON null. The successor keeps the handler version and deadline, but starts without the
source history. See [bounded continuation](../docs/architecture/lifecycle.md#bounded-continuation)
for restrictions and cancellation. Migration 0134 adds this option. The SDK requires schema
version 134 and SQL protocol 5. Run `workhorse schema migrate` before rollout.

### A meter error cannot stop worker construction

The worker makes each instrument on its first value. If the meter returns an error or panics,
only that value is lost. The next value tries again. The two enqueue counters also retry separately
within one batch.

### Charge a named budget for a checkpoint operation

Full-tier handlers outside a batch can call `handler.CheckpointWithPermit(name, operation, permit, options...)`.
Use `CheckpointPermit{Budget: "provider", Cost: &cost}`. A nil cost means 1. The range is 1 through 1,000,000.
Only the input determines the fingerprint. Overlapping calls with compatible inputs share the first call's permit choice and result.
Workhorse charges nothing for a stored result. If tokens are insufficient, Workhorse can suspend the task within the same attempt.
If the worker cannot confirm a permit decision, it stops new admissions for this activation.
If either the first call or a duplicate requested a permit, the duplicate stops waiting and returns the error.
Operations that already started can still save their results while the handler runs.

On a miss, the task's own budget causes a terminal `CheckpointPermitConflictError`.
A missing budget, a budget without a rate, or a cost above the burst causes `CheckpointPermitConfigurationError`.
The worker uses the task's retry policy without calling `RetryDelay`, even if the handler wraps this error.
The operation must not call checkpoint, suspension or child methods or wait for another checkpoint in this activation.
Workhorse does not refund a charge if the operation or save fails. Use the task ID and checkpoint name as the provider idempotency key.

### The worker uses `complete_v1` after any `P1007` on a fused completion

If PostgreSQL refuses a fused completion with `P1007`, the worker now uses `complete_v1` even if
the error names another feature or has no detail (SM-2134). The worker uses the same handler result.

### Set a minimum interval between claims

Use `workhorse.RateLimitEvery(intervalMS)` for a queue, a key, or a named budget.
Specify the interval in whole milliseconds. PostgreSQL checks the range at synchronization.
The rate has one token per interval and a burst of one.
A retry needs another token. The interval separates claims, not handler starts or HTTP requests.
No schema change is necessary.

### Identify a failed task that blocks redrive (SM-2135)

Migration 0119 moves the schema to version 118.
Run `workhorse schema migrate` before you roll out the new processes.
If a new copy needs a task type above 256 UTF-8 bytes, a dry run and execution both refuse the
page. The SDK reports `*RedriveNameSizeLimitError`
with the source ID. The dashboard returns 400 `BAD_REQUEST` with that ID for a single redrive,
a page, or a dry run through `previewRedriveDeadLetters`. No copy or event on the page remains.
An unchanged retained request still replays its original target. A dry run also reports a conflict
if the actor or reason changed.

### Cooldown for a named budget

Full-tier handlers, including batch handlers, can call `handler.Cooldown(budgetName, delay)`.
The `time.Duration` must round to 1 through 86,400,000 milliseconds, half up. The call returns
the `*time.Time` when refill starts again, or `nil` if the budget does not exist or has no rate limit.

Migration 0118 adds cooldown. Migrations 0120 and 0121 add and validate the cost of a named budget.
Migration 0124 adds checkpoint permits. The SDK requires schema version 134.
Run `workhorse schema migrate` before you deploy this release.

### Set the cost of a task for a named budget

On the full tier, use `EnqueueOptions{Budget: "vendor", BudgetCost: new(2)}` to set a cost of 2.
The cost must be an integer from 1 to 1,000,000 and requires a named budget. The default is 1.
If the cost is 1 or you omit it, the SDK sends the same request as before.

Each keyed `EnqueueOptions` literal still compiles. If a literal sets fields by position,
name each field before you upgrade.

### Schedule catch-up and the dashboard activity chart

- Migration 0116 moves the schema to version 115. Across a daylight-saving gap, `latest` selects
  the greatest due instant, even if its wall-clock time comes earlier.
- Migration 0117 moves the schema to version 116. During a retry or a durable wait, the dashboard
  activity chart now uses the same worker as the task list.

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
- The Go SDK returns `*NameSizeLimitError` (with `Kind`, `ActualBytes`, and `MaxBytes`) before any
  statement. An enqueue, a task group callback or member, the queue of a child task, `SyncSchedules`,
  `SyncContracts`, and `NewWorker` return it. A longer default queue returns it at the first call
  that uses it.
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

### The worker records drift before the tick and offers routines before schedules

The worker records drift for both due loops before the tick. It offers due routines after the tick
and before schedule evaluation. Slow routines can increase schedule lag. If the routine statement
fails, the worker skips schedules for that pass. The next `RunOnce` runs the tick but waits for
the routine interval before it offers the routines again. No schema change or upgrade step is
necessary.

### The worker records the maintenance and schedule metrics, and the queue the enqueue counters

Before, the Go worker wrote only log records for its maintenance passes and schedule firing. An
alert on `workhorse.maintenance.errors` or `workhorse.schedule.lag` did not see a fleet of Go
workers. The Go queue also recorded no enqueue counter.

Now the worker records `workhorse.maintenance.runs`, `.rows`, `.duration`, `.errors`, and
`.drift`, and `workhorse.schedule.fired` and `workhorse.schedule.lag`, with the names, units, and
attributes of TypeScript (SM-2107). A routine phase carries the loop `background_routines`, or
`statistics_rollup` for a `stat_` phase. The queue records `workhorse.tasks.enqueue.outcomes` and
`workhorse.tasks.enqueued` for each enqueue, also for the members of a task group (SM-2106). If
the meter provider panics at a value, that value is lost, and the pass or the enqueue keeps its
result.

After a failed routine statement, the next `RunOnce` call now offers the background routines again,
as TypeScript does. Before, it waited one full routine interval. The routine drift starts from the
last pass whose routine statement succeeded.

### A release wait keeps its deadline when the heartbeat connection returns

Before, the return of the heartbeat connection ended a release wait. The worker then could claim
again a task that no handler of the worker can run, before the poll interval ended. Now a release
wait keeps its deadline, as in TypeScript, Python, Rust, Ruby, the JVM, and .NET (SM-2086). An
ordinary empty wait still ends, so the worker claims new work at once.

### The repository builds the module with go1.26.12

Advisory GO-2026-7052 affects `net/http/httputil` in go1.26.11: a `ReverseProxy` that forwards
many trailers can use too much CPU. go1.26.12 fixes it. The `toolchain` line of `go.mod` now names
go1.26.12, raised from go1.26.11. The `go 1.26.0` line does not change, so Go 1.26.0 is still the
minimum version (ADR 0058). If you build on Go 1.26.x, use go1.26.12 or newer.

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

- Before, the host sent the decimal text of a number to SQL. PostgreSQL refused a number such as
  `1e-20000`, and SQL refused `7.0` in an integer field, so the host answered 500. Now SQL gets the
  double, and the host answers as the TypeScript host does.
- A float token in a signal payload or a human decision is now stored as its nearest double, for
  example `0.30000000000000000001` as `0.3`. An integer token keeps its digits.
- A number past the double range in a field that the procedure does not declare, or in a member of
  the request envelope other than `json`, is now `BAD_REQUEST`. Before, the host dropped it.

### A worker writes its log records to standard output as JSON lines

Before, a worker without `WorkerOptions.Logger` wrote its log records to `slog.Default()`, as text
on standard error. Now it writes each worker record to standard output, one JSON object on each
line, in the format that each Workhorse SDK writes
([ADR 0131](../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
To write no record, set `WORKHORSE_LOG_LEVEL=off`. A process that writes data to standard output
and also runs a worker must set `WORKHORSE_LOG_LEVEL=off` or give the worker a logger that writes
to another place, such as standard error.

- The worker no longer reads `slog.Default()`. An application that called `slog.SetDefault` and
  gave no logger must now pass `slog.Default()` as `WorkerOptions.Logger`.
- `WORKHORSE_LOG_LEVEL` sets the threshold: `debug`, `info`, `warn`, or `off`. The default is
  `info`. `NewWorker` now returns the error `WORKHORSE_LOG_LEVEL must be debug, info, warn, or
  off` for another value, also when `WorkerOptions.Logger` is set.
- A worker with `WorkerOptions.Logger` writes each record to that logger only, as before.
- On Unix, including AIX, the worker writes to a duplicate of descriptor 1. Thus a closed standard
  output never stops the process with `SIGPIPE`. The worker stops writing records, reports this
  once to standard error, and continues. On Windows, a broken or closed pipe gives the same result.
- `golang.org/x/sys` is now a direct dependency, at the version that was already in `go.sum`.
- `workhorse.task.completed` is now a debug record. A successful task gives one info record,
  `workhorse.task.execution_finished`.
- `workhorse.task.child_processed` now carries `workhorse.queue.name`.
- A failed heartbeat round writes the new warning `workhorse.worker.heartbeat_round_failed` with
  `workhorse.worker.id`, `workhorse.heartbeat.failure_reason`, and `error.type`. Before, it wrote
  the warning `heartbeat round failed; retrying` without an event name.
- The warning for a failed maintenance phase has the fixed body `Maintenance phase failed; the next
  tick retries it` and the SQLSTATE in `db.response.status_code`. Before, the body held the error
  message of PostgreSQL, which can hold data of a row.
- The body of `workhorse.worker.reporter_failed` names the reporter with its shared value, such as
  `Workhorse worker registration_error reporter failed`. The logger of the application still gets
  the record at `slog.LevelError`. Standard output gets it at `WARN`.

### The demo worker example writes its records to standard output

The demo worker example in `examples/demo-worker` no longer writes the log file
`logs/<environment>/<service>.ndjson`, and no longer reads `WORKHORSE_DEMO_LOG_DIRECTORY`,
`WORKHORSE_DEMO_LOG_MAX_BYTES`, or `WORKHORSE_DEMO_LOG_ARCHIVES`. It gives the worker no
`WorkerOptions.Logger`, so the worker writes each worker record to standard output as one JSON line
([ADR 0131](../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
The example is not part of the API of the module.

### The dashboard shows the task group name in its own column

This entry is about the dashboard that this SDK serves. Before, its Task groups page showed the
name of a group above the short ID, in the Group column. Now the list has a Name column after the
Group column, and the Group column shows only the short ID. The short ID is now the last eight
characters of the group ID. A group ID is a UUIDv7, so its first eight characters are a time, and
groups that were created at almost the same time had the same short ID. The Name column shows the
name in at most two lines, or a dash when the group has no name. The detail page of a named group
shows "Task group" above the name, and shows the name in at most three lines. The full name and the
full ID show when the pointer is on them.

### The worker records a release before it checks the cause of a refusal

If `release_owned_v1` answers `stale`, the worker now writes `workhorse.task.release_processed`
before the reconciliation. If the reconciliation of a release or failure fails, the handler span
now records `unknown` instead of `stale` (SM-2130).

If an error stops dispatch during the notification delay, the worker no longer sends the delayed
claim. Tasks that the worker already claimed still run.

### An exception event of a span holds only the error type

An error can hold any text, also a value of a task. Before, the `exception` event of the
`workhorse.handler` and `workhorse.retry` spans held `exception.message`, and the span status held a
description: `handler failed` or the text of a failed statement. Now the event holds only
`exception.type` and `exception.escaped`, which is always `false`, and the status has no
description. The Python, Ruby, JVM, and .NET SDKs write the same fields (SM-2116).

- `exception.type` keeps its value for most errors: the Go type of the error, such as
  `*pgconn.PgError`, as the `RecordError` of OpenTelemetry gives it.
- A handler error of a task that redacts its error details now gives the type `RedactedTaskError`.
  Before, that event had the type `*errors.errorString` and the message `RedactedTaskError`.
- A trace query on `exception.message` or on the status description finds no span now. The
  failure envelope of the attempt keeps the error text, unless the task redacts its error details
  or the write of the failure failed.

### A stop during the result check keeps one deadline for the check and the write

If shutdown interrupts the query for the result contract, the worker checks the same bytes again.
The check and the write share one unwind window. The worker encodes the result only once. If the
query fails in that window, the worker reports the error to `Run` instead of failing the attempt.
If the contract refuses a value that the handler returned before cancellation, the worker still
fails the attempt (ADR 0117).

If a completion starts after the shutdown cancellation and fails, `Run` reports the error.
If the cancellation interrupts a completion already in progress, the worker does not retry the
write or report a shutdown failure (ADR 0125).

## 1.3.0 — 2026-12-10

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v112** and Go **1.26** or newer.

### Upgrade from 1.2.x to 1.3.0

**Migrate the schema before any 1.3.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.3.0 module. Migration 0113 moves the schema from version
111 to version **112**, and the SDK compatibility floor rises from **110** to **112**, so
`workhorse.AssertSchemaCompatible` refuses a schema below version 112. A 1.2.x process keeps working
on schema 112, so the upgrade is a rolling deployment.
The `workhorse-schema migrate` command of this release applies the same steps without Node.js.

A struct literal that sets the fields of `TaskGroupCallbacks` or `TaskGroup` by position no longer
compiles, because each struct has a new `Name` field. Name each field of such a literal, as
[A task group can have a name](#a-task-group-can-have-a-name) shows.

[The upgrade notes](../docs/upgrading.md#upgrade-from-12x-to-130) give each migration and step.

### A task group can have a name

`TaskGroupCallbacks` has a new field, `Name *string`. `Queue.CreateTaskGroup` and the block form
`Queue.TaskGroup` read it. The name is a label for a person, for example
`nightly import 2026-12-09`. It is not unique, and no call changes it after the create call.
Workhorse trims space characters from the name. The trimmed name must have 1 to 200 characters, or
the create call fails and creates no group. A nil `Name` creates a group with no name.

The new fields keep each call and each keyed struct literal source-compatible. A struct literal that
sets the fields of `TaskGroupCallbacks` or `TaskGroup` by position no longer compiles, because it
names fewer fields. Name each field, for example:

```go
callbacks := workhorse.TaskGroupCallbacks{OnFinish: &report}
```

`TaskGroup` has a new field, `Name *string`. Each call that returns a group snapshot sets it:
`CreateTaskGroup`, `TaskGroup`, `GetTaskGroup`, `SealTaskGroup`, `FindTaskGroup`,
`HandlerContext.GetTaskGroup`, `Admin.GetTaskGroup`, and `Admin.CancelTaskGroup`. A group without a
name, and each group that was created before this change, has a nil `Name`.

The SDK now calls `create_task_group_v2`, `get_task_group_v2`, `seal_task_group_v2`,
`cancel_task_group_v2`, and `task_group_for_task_v2`. The `_v1` functions stay in the schema, and
their arguments and result columns do not change. Migration 0113 changes the bodies of
`create_task_group_v1` and `get_task_group_v1`, so that each calls its `_v2` successor.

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

Requires **schema v110** and Go **1.26** or newer.

### Upgrade from 1.1.x to 1.2.0

**Migrate the schema before any 1.2.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.2.0 module. Migrations 0111 and 0112 move the schema from
version 109 to version **111**, and the SDK compatibility floor rises from **109** to **110**, so
`Queue.AssertCompatible` refuses a schema below version 110. A 1.1.x process keeps working on schema
111, so the upgrade is a rolling deployment.
The `workhorse-schema migrate` command of this release applies the same steps without Node.js.

[The upgrade notes](../docs/upgrading.md#upgrade-from-11x-to-120) give each migration and step.

### The lease watchdog stops the handler before it writes its log record

When the local lease window ends, the worker now cancels the handler context with
`ErrLeaseLost` first and writes `workhorse.task.lease_expired` after. Before, a log handler that
blocked on its writer delayed the cancellation, and a handler could keep running after the expiry
that PostgreSQL holds.

### The worker warns about a late heartbeat renewal

A worker container can get too little CPU, for example during a deploy. Then its heartbeat rounds
run late, and a lease can expire while its task still runs. Before this change, the operator saw
the problem only in the `lease_expired` attempts. A renewal that PostgreSQL accepted late left no
record (SM-2103).

Now the worker reports a late renewal. A renewal is late when PostgreSQL accepts it and the local
lease window before it had less than one heartbeat interval (`WorkerOptions.HeartbeatInterval`) left
when the answer arrived. For each heartbeat round with a late renewal, the worker writes one
warning, `workhorse.worker.heartbeat_late`. The record carries `workhorse.worker.id`,
`workhorse.task.count`, the smallest remaining time in `workhorse.heartbeat.margin_ms`, and the
threshold in `workhorse.heartbeat.interval_ms`.

The worker also counts each late renewal in the new counter
`workhorse.worker.heartbeat.late_renewal`, with the unit `{renewal}` and no attributes. The worker
measures both times on its monotonic clock. Every SDK uses the same names and the same rule. The new
log event and the new instrument are additions.

The worker now judges an accepted renewal by the time its answer arrived, not by the time the
supervising goroutine of the task read it. Before, a supervisor that ran late, for example behind a
slow log handler or the heartbeat membership lock, could refuse a renewal that PostgreSQL accepted
inside the lease window, and the task ended as a lost lease. When the watchdog fires, the
supervisor first applies a renewal that is still waiting. A renewal whose answer arrived after the
window ended still does not open it again.

### Set a default retry policy for a queue

Before, each task carried its own retry policy, and a task without one used the default of each
path. Now `Admin.SetQueueRetryPolicy(ctx, queue, policy, audit)` sets a default retry policy for a
queue, and `Admin.GetQueueRetryPolicy(ctx, queue)` reads it. An enqueue copies the default into each
task of the queue that has no retry policy of its own. A later change of the default does not change
a task that Workhorse accepted before it. A `nil` policy clears the default. An empty queue name is
rejected before the statement.

Run the setter in its own transaction, as each queue administration call. A transaction that
composes it with another queue administration call or with an enqueue can end with SQLSTATE
`40P01`.

### The retry after an execution timeout does not change

A task without a retry policy still retries at once after an execution timeout, and the new attempt
can run while the handler of the timed-out attempt still runs. To delay that retry, give the task a
retry policy, or set a default retry policy for its queue.
[ADR 0130](../docs/decisions/0130-add-a-default-retry-policy-for-each-queue.md)
gives the reasons.

### Install and migrate the schema with no Node.js

A Go deployment can now install and migrate the schema without Node.js. Before, a deployment step
ran `workhorse schema install` or `workhorse schema migrate` of the Node.js CLI.

The new package `github.com/stablemates/workhorse/go/schema` runs the schema plan that it embeds
(ADR 0128). `Install` installs the schema into a clean database, and `Migrate` applies the pending
additive steps. Each one opens one dedicated connection from a database URL. `InstallConn` and
`MigrateConn` use a `*pgx.Conn` of the caller, and refuse one that is inside a transaction.

`Migrate` stops before a contract step and reports it in `Result.ContractStop`. A refusal or a
failed step is a `*schema.Error`, with the sentence of the plan as its message. `errors.Is`
matches it by `Code`, and `Unwrap` gives the pgx error under it.

If `Install` or `Migrate` cannot open a connection, it returns a `*schema.ConnectionError`. Its
message is a fixed sentence without the URL, for example "Could not connect to PostgreSQL.". The
text of pgx can quote the URL, and a server can quote the password in its startup error. Thus
`ConnectionError` has no `Unwrap` method, and no format verb writes the pgx error. This is also
true for a copy of the value. The `DriverError` method gives the pgx error.

For a refused or unreachable server with one host, the sentence is usually the sentence of
`SchemaConnectionError` in the Python SDK. The address can be written differently: for
`host=::ffff:127.0.0.1`, Go writes `127.0.0.1:1` and Python writes `::ffff:127.0.0.1:1`. A refused connection names the numeric address and port,
for example `::1:5432`, with no zone. If the URL has more than one host and only one host refused
the connection, the sentence names that host. If two or more hosts refused the connection, Go names
the first of them and Python names the last. For example, `host=127.0.0.2,127.0.0.3 port=1` gives
`127.0.0.2:1` in Go and `127.0.0.3:1` in Python. A connect timeout gives
"Could not reach PostgreSQL (ETIMEDOUT).". Go selects the sentence
of a startup error of the server by its SQLSTATE. psycopg gives no SQLSTATE for a startup error, so
the Python SDK selects its sentence by the text of libpq.

The command reads `sslmode` as pgx does. With `prefer`, the default, pgx does not verify the server
certificate, also with `sslrootcert`. With `require`, pgx verifies the chain only if `sslrootcert`
names a root certificate file. The Node.js CLI reads `require` as `verify-full`. Thus if the
connection uses TLS and does not verify the server certificate, the command writes one line on
standard error before its other output:

```text
Warning: The connection to PostgreSQL uses TLS, but the command does not verify the server certificate. Set sslmode=verify-full in the database URL to verify it.
```

The exit code does not change. A connection without TLS, a connection that verifies the
certificate, and a connection that did not open give no warning. The Python and Rust commands
write the same line. `Install` and `Migrate` write no warning.

The command ignores SIGPIPE. Thus a closed pipe on standard error does not stop the command at
the warning. If standard output is a closed pipe, the command exits with code 1 and writes no
`Error:` line, as the Rust command does.

With `sslnegotiation=direct` in the URL, the client starts TLS with no SSLRequest, and pgx offers
the `postgresql` ALPN protocol. If the server does not select that protocol, `Install` and `Migrate`
refuse the server before they send the startup message. libpq and the Rust runner do the same. The
startup message holds the user name and the database. A server that selects no protocol can be a
TLS server of another protocol. The `ConnectionError` sentence is "With sslnegotiation=direct, the
server must select the postgresql ALPN protocol in the TLS handshake. The server did not select
it.". A TLS connection after an SSLRequest does not change, because PostgreSQL 16 and earlier
select no protocol.
With `sslnegotiation=direct`, `sslmode=allow` and `sslmode=disable` can start without TLS. Thus
`Install` and `Migrate` refuse them before they connect when the URL has a TCP host, as libpq does.
A Unix-domain socket uses no TLS, so a URL with only Unix sockets still connects, where libpq
refuses it.

`Install` and `Migrate` also refuse these URLs before they connect. Each refusal is a
`ConnectionError` with a fixed sentence that does not quote the URL:

- An empty URL or a URL of only white space gives "Could not connect to PostgreSQL: the database URL
  is empty.". pgx reads such a value as a key/value string with no settings. It then takes the
  database from `PGHOST`, `PGDATABASE`, a service file, or its defaults, which the operator did not
  name. A key/value string with settings still connects.
- An `sslnegotiation` value other than `postgres` or `direct` gives "Could not connect to
  PostgreSQL: sslnegotiation must be postgres or direct.". pgx keeps an unknown value and uses an
  SSLRequest, so a typing error of `direct` removed the direct TLS checks. libpq refuses the value
  too.
- A URL with `hostaddr` gives "Could not connect to PostgreSQL: the Go schema runner does not
  support the hostaddr setting. Put the address in host.". pgx does not dial `hostaddr`. It sends
  the setting to the server, and PostgreSQL refuses the startup.

The command reads a `--database-url` or `WORKHORSE_DATABASE_URL` of only white space as an empty
value. It exits with code 64 and does not try the next source.

`MigrateOptions.LockTimeout` bounds the wait of each step for a table lock. Its zero value gives
the default of the plan, 5 seconds, and `schema.NoLockTimeout` removes the bound, as
`lockTimeoutMs: 0` of the TypeScript SDK does. If a step fails or its context is cancelled, the
runner ends the transaction of the step before it returns. If the installation script fails, the
runner sends the abort query of the plan and returns the pgx error unchanged. Thus `InstallConn`
and `MigrateConn` give the caller its connection back outside a transaction.

The new command `github.com/stablemates/workhorse/go/cmd/workhorse-schema` (1.2.0 or later) gives
`install` and `migrate`, the same commands as `workhorse schema install` and `workhorse schema migrate` of the
Node.js CLI:

```bash
go run github.com/stablemates/workhorse/go/cmd/workhorse-schema migrate
```

The command has the options, the exit codes, and the report on stdout of the Node.js commands.
`go run` gives exit code 1 for each failure of the program, so a script that checks for the usage
exit code 64 builds the command with `go build` or `go install` and runs the binary. It
has the same `Error:`, `Cause:`, `Detail:`, and `Hint:` lines for a refusal or a failed step. Its
help and its usage errors are those of the Python `workhorse-schema` command. The command differs from the Node.js CLI in these ways:

- It writes no stack trace.
- If it cannot open a connection, it writes the fixed sentence of `ConnectionError`. It never
  writes the text of pgx or the message of a startup error of the server.
- A usage error never repeats the value of an argument or of an option, because the value can be a
  database URL. It names a positional argument `argument`. An unknown command gives
  `Unknown schema command. Use "workhorse-schema --help" for the commands.`

If the command cannot open a connection, the `Error:` line names the source of the URL. That line
holds no text of the URL, of pgx, or of the server, so it cannot hold the password. A refusal does
not name the source. After the connection opens, the `Error:`, `Cause:`, `Detail:`, and `Hint:`
lines keep the text of the server, as the Node.js and Python commands do. `workhorse-schema status` and `workhorse-schema contract` exit with code 64 and name the Node.js
command.

## 1.1.0 — 2026-12-05

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v109** and Go **1.26** or newer.

### Upgrade from 1.0.x to 1.1.0

**Migrate the schema before any 1.1.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.1.0 module. Migrations 0108, 0109, and 0110 move the
schema from version 106 to version **109**, and the SDK compatibility floor rises from **99** to
**109**, so `AssertSchemaCompatible` refuses an older schema. A 1.0.x process keeps working on
schema 109, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-10x-to-110) give each migration and step.

### A worker claims only the task types that it can run

Before, a claim had no task-type filter. A higher-priority task without a handler on the worker
came first in each claim, so it hid the lower-priority tasks that the worker could run (SM-2085).
Now each claim of `Worker.Run` and `Worker.RunOnce` names the task types that the worker has a
`Handle` or `HandleBatch` registration for. The full-tier claim uses `claim_many_v2`, and the
fast-tier claim uses `complete_many_and_claim_v2`. The worker reads its handlers at each claim, so a
handler that you register later takes part in the next claim. A worker without a handler claims no
task.

The worker still releases a task that a claim returns without a handler, as [ADR
0126](../docs/decisions/0126-claim-past-the-tasks-that-no-handler-serves-before-the-release-wait.md)
states.

### Startup grace period before `workhorse.worker.polling_only`

A continuous worker with a notification subscription now waits 5,000 ms for `LISTEN` to connect
before it logs `workhorse.worker.polling_only`. If a connected listener drops later, the worker
logs the warning at once for that disconnect (SM-1835).

### The module requires pgx v5.13.0

The module now requires pgx v5.13.0 as its minimum and tested version. Before, it required v5.12.0.
pgx v5.13.0 fixes a panic in `Rows.Values` when the server sends a malformed row
([GHSA-w9rp-vfrh-q8vv](https://github.com/jackc/pgx/security/advisories/GHSA-w9rp-vfrh-q8vv)).
Minimal version selection updates pgx in a module that requires an older v5.

### Worker, batch, durable call, and dashboard host fixes

- Fix batch member cancellation and linger timing, release duplicate durable wait callers after a
  panic, and detect conflicting concurrent `Sleep` or `SleepUntil` targets (#1341).
- Run `UNLISTEN` and discard failed listener connections, record recovery retry counts by queue and
  task type, probe queue tier before checking a zero fast limit, cache queue compatibility checks,
  and saturate out-of-range integer columns in admin reads (#1341, #1375).
- The Go dashboard host adds queue mutation capability flags (`canPause`, `canPurge`, `canSetTier`,
  `canSetHistory`) (SM-1610), enforces request size, depth, and cross-field validation rules, adds
  `Allow: POST` on 405 responses, and passes the cached queue health snapshot to `queues`,
  `settings`, and `system` reads (#1341).
- Add Go fuzz targets for checkpoint input fingerprinting and PostgreSQL text array parsing
  (#1377).

## 1.0.0 — 2026-11-25

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99** and Go **1.26** or newer.

1.0.0 is the first stable release. It changes the promise of the release, not the code. The Go
module has no API or behaviour changes in 1.0.0. The only change to the software is a label: the
dashboard of the module no longer shows the "Public beta" badge beside the version.

The README of the module no longer carries a release notice. [What SemVer
governs](../docs/versioning.md) states the promise of the stable line ([ADR
0127](../docs/decisions/0127-remove-the-stability-notice-from-the-readmes.md)).

The module path stays `github.com/stablemates/workhorse/go`, with no `/v1` suffix. A Go caller
changes no import path. The package documentation no longer names the public beta.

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

Requires **schema v99** and Go **1.26** or newer.

### Upgrade from 0.16.x to 0.17.0

**Roll out the new processes. The schema does not change.** 0.17.0 adds no migration. The schema
stays at version **106**, and the SDK compatibility floor stays at **99**. A 0.16.0 database needs
no `workhorse schema migrate`. 0.16 and 0.17 processes can run on one database at the same time, so
the upgrade is a rolling deployment.

**Telemetry changes in every SDK.** In each SDK, 0.17.0 aligns the signals below with the TypeScript
records. Thus an alert or a dashboard that you built on 0.16.0 numbers can move after the upgrade.
Examine each alert and dashboard that reads these signals. Some differences between the SDKs stay,
such as the `error.type` value of each language. [`docs/parity.md`](../docs/parity.md) lists them:

- The `workhorse.handler` span. The span of a release with a lost lease no longer gets the error
  status. The span outcome now has the TypeScript values: `stale` for a lost lease,
  `timeout_exceeded` for an attempt timeout, and the state that `fail_v1` returns for a failure.
  Before, it had `lease_lost`, `timeout`, and `retry`.
- `workhorse.tasks.retried`. The Go count does not change. The TypeScript worker now also counts a
  retry that an attempt timeout schedules after a refused completion.
- The redrive and cancellation counts. The admin now counts `workhorse.tasks.redrive`, and the queue
  now counts `workhorse.tasks.cancellation`. Before, the Go SDK counted neither.
- `workhorse.handler.executions`. An attempt without an outcome is no longer counted, a failed
  completion no longer counts as `succeeded`, and a refused acknowledgement of a delivered
  cancellation no longer counts as `lease_lost`.
- Metrics and spans that were missing. A provider that another package registers in `init` now gets
  the worker telemetry. Before, such a process recorded no worker metric and no span.
- Log events. The SDK now writes 37 more TypeScript log events, such as the enqueue events at debug.
  `workhorse.worker.registered` comes only when the registration changes. `Queue` and `Admin` write
  records only through `WithLogger`.

**The .NET log records use new keys.** This is a breaking change for each query of .NET log records.
Each record of the .NET `Workhorse` package now carries its values under the `workhorse.*` keys of
the TypeScript record and under `error.type`. Before, it carried them under the names of its log
template, such as `WorkerId` and `ErrorType`. A query that reads a template name finds no .NET
record after the upgrade. [`dotnet/CHANGELOG.md`](../dotnet/CHANGELOG.md) gives each old and new
key. A query that reads only Go records does not change for this reason.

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

### A lost lease after the stop is not a failed settlement

A handler returns after the stop of the run, and the worker settles its task. PostgreSQL answers
the settlement with a lost lease, for example because an expiry or a cancellation won the fence.
The worker logged `workhorse.worker.shutdown_settlement_failed`, although no write failed. `Run`
already returned no error, and the outcome was already `lease_lost`. The worker now writes the
record only for a write that fails for another reason, as TypeScript and Python do (SM-2074).

### A worker reaches a task that it can run behind tasks that it cannot run

A worker with one slot claimed a ready task that it had no handler for. It released the task and
waited one poll interval before it claimed again. Each release put the task behind the other ready
tasks, but the worker waited again for each such task. Thus a task behind four such tasks waited
about 20 s with the default poll interval (SM-1905).

The worker now claims again at once after a claim that released every task, in `Worker.Run`. This
release run ends at a claim that gets back a task that the run released, at its tenth claim, or at a
claim that returns no task. Then the worker starts the release wait, as before. All seven SDKs do
the same (ADR 0126).

- A worker that has no handler for its only ready task now releases that task at most twice in each
  poll interval, not once. With one slot, the second claim gets the task back and ends the run.
- `Worker.RunOnce` does not change.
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

### A provider that another package registers first gets the worker telemetry

An application can register its OpenTelemetry providers in the `init` function of a package that
starts before the Workhorse package. The Go worker kept the global providers of package start. It
compared the current provider with them to find a registered provider. In this case the kept
provider was the registered provider. Thus the worker recorded no metric and started no
`workhorse.handler` or `workhorse.retry` span.

The worker now checks the type of the delegate that OpenTelemetry installs at start. It also asks
that delegate if it sends its records to a registered provider. Thus a provider that is registered
before or after the Workhorse package starts gets the worker telemetry. The worker binds its
metrics when it is built, and it reads the tracer provider for each span. If the process registered
no provider, the worker still builds no instrument and starts no span. The cancellation count uses
the same check.

Without a tracer provider, the worker gave the span of the caller to the handler as its handler
span. It then set Workhorse attributes on that span and ended it. The worker now gives a span that
records nothing.

If the meter provider panics while the worker builds its instruments, the worker now records no
metric. Before, the panic left `NewWorker`.

### A lost lease of a release does not stop the worker

A worker claims a task that it has no handler for, and it releases the task through
`release_owned_v1`. The release loses its lease: `release_owned_v1` answers `stale` and the
reconciliation finds no cause, or it answers `cancel_requested` and PostgreSQL refuses the
acknowledgement. TypeScript, Python, Ruby, the JVM, and .NET record the outcome `lease_lost` for
that activation and continue to claim. The Go worker recorded the same outcome, but `release`
returned the lost lease, so `Run` and `RunOnce` ended with it.

Now the lost lease ends that activation only, and the worker continues. The handler metrics, the
`workhorse.task.execution_finished` record, and the span outcome `stale` do not change. The handler
span of the release no longer gets the error status for a lost lease, as on the execution path and
in TypeScript. A release that fails in PostgreSQL is still an error of the run.

### The admin counts each redrive result

An operator charts `workhorse.tasks.redrive` by `workhorse.redrive.status`. The chart shows how many
dead letters a redrive sends back to work. TypeScript counts each result of a single redrive and
each row of a bulk redrive, also of a dry run. Its dashboard calls the admin. The Go SDK counted
none, so the chart showed only TypeScript redrives. `Admin.Redrive`, `Admin.RedriveMany`, and a
dashboard redrive now count each result once. The name, unit, description, and status values are
those of TypeScript. A bulk redrive adds each status once, with the number of its rows. As in
TypeScript, the admin counts the raw status before it checks the result. Thus a status of a newer
protocol is also counted. If the meter fails, the count is lost and the redrive result does not
change.

The admin reads the global meter provider each time it counts, as the queue does for a cancellation.
It counts nothing until the application registers a provider.

### The queue counts each cancellation request

An operator charts `workhorse.tasks.cancellation` by `workhorse.cancellation.status` to see how many
cancellation requests stop a task. TypeScript counts each `cancel_v1` result, and its dashboard
calls the queue. The Go SDK counted none, so the chart showed only TypeScript requests.
`Queue.Cancel` and a cancel from the dashboard now count each result once, with the same name, unit, description, and status values as
TypeScript. A task group cancel does not count its member tasks, as in TypeScript. If the meter
fails, the count is lost and the cancel result does not change.

A worker binds its instruments when it is built. A queue has no such step, so the queue and the
dashboard read the global meter provider each time they count. They count nothing until the
application registers a provider, as the worker does.

### An attempt without an outcome is not an execution

An attempt whose settlement fails has no outcome. The TypeScript worker records its
`workhorse.handler.duration` with the outcome `unknown`, and `workhorse.handler.executions` does not
count it. The Go worker counted it as an execution with the outcome `unknown`, so a dashboard of
the execution count showed an outcome that the documented list does not have. The worker now
counts no execution for such an attempt. The duration and `workhorse.handler.runtime` stay.

A failed completion also kept the outcome `succeeded`, because the worker set the outcome before
`complete_v1` ran. Thus `workhorse.handler.executions` counted a success for a task that did not
complete, and the handler span had the outcome `succeeded`. The outcome is now set only after
PostgreSQL accepts the completion. The same is true for a cancellation acknowledgement, an
expiry, the cancellation acknowledgement of a reconciliation, and a settlement after the shutdown
cancellation: a write that fails before the attempt has an outcome leaves it without one. Before,
such an attempt counted as `canceled`, `deadline_exceeded`, `timeout`, or `lease_lost`. A stale
answer shows a lost lease, which needs no write. A refused
acknowledgement of a released task, and a stale failure write after the shutdown, now count as
`lease_lost`, not `canceled`.

A panic outside the handler, such as in the `Error` method of a handler error, fails the attempt
through `fail_v1`. The worker now counts that attempt with the outcome of the write, such as
`retry`. Before, it recorded no outcome. The release of a task without a handler now also records
its duration and runtime when the release fails.

### The handler outcome of each refused or late settlement follows TypeScript

An operator compares the handler outcomes of the Go workers with the TypeScript workers on one
dashboard. In these cases, the Go worker reported another outcome:

- A heartbeat delivers a cancellation, and `acknowledge_cancel_v1` refuses it. The worker settled
  nothing, but counted the attempt as `lease_lost`. The attempt now has no outcome, as in
  TypeScript, Python, Ruby, the JVM, and .NET: its duration records `unknown`, the executions
  counter does not count it, and the worker writes no `workhorse.task.execution_finished`. The
  handler span outcome is `canceled` only after PostgreSQL accepts the acknowledgement: a refusal
  is `stale`, and a failed request is `unknown`.
- A reconciliation of a refused settlement asked `expire_owned_v1`, and the request failed. The
  worker reported `lease_lost`. The request settled nothing, so the attempt now has no outcome, and
  the error ends the run, as in TypeScript. The reconciliation now asks `expire_owned_v1` once, as
  TypeScript `reconcileStale` does. A `not_due` answer after a lapsed lease still reports
  `lease_lost`.
- A heartbeat reports a deadline or an attempt timeout, and a cancellation request then wins the
  fence before the expiry request. The worker acknowledged the cancellation, but reported
  `deadline_exceeded` or `timeout`. It now reports `canceled`, the cause that PostgreSQL settled.
- A write after the shutdown settles the attempt: a failure of a panic outside the handler, or a
  completion or release whose reconciliation settled a cancellation, an expiry, or a lost lease.
  The worker counted the outcome, but wrote no `workhorse.task.execution_finished`, and the handler
  span recorded the shutdown cancellation as its error. The worker now writes the execution record,
  and the span records no error for the stop. The span of a panic outside the handler records the
  panic as the failure.
- A release after the shutdown that `release_owned_v1` answers `cancel_requested` reported
  `canceled` when PostgreSQL refused the acknowledgement. It now reports `lease_lost`, as a
  failure with the same answer does.

The handler span outcome now has the TypeScript values, not the metric outcome. A failure has the
state that `fail_v1` returns, such as `ready` or `scheduled` for a retry, and a release has the
status of `release_owned_v1`. A lost lease is `stale`, and an attempt timeout is
`timeout_exceeded`. Before, the span had `retry`, `lease_lost`, and `timeout`.

### The worker records follow the TypeScript triggers

A worker log record must come in the same cases in each SDK, so that one alert reads the workers
of all seven SDKs.

- A claim without a handler now writes `workhorse.handler.started`, `workhorse.handler.finished`,
  and `workhorse.task.execution_finished` under a handler span, as in TypeScript.
- A settlement that fails writes no `workhorse.task.execution_finished`. Before, the record had
  the outcome `unknown` or the outcome of the settlement that failed.
- A new run, and a deregistration, clear the saved registration state. Thus the first
  registration of a second run writes `workhorse.worker.registered` also when its state is the
  same.
- The notification listener and the heartbeat round diagnostics now carry `error.type`, not the
  error text.
- `Run` now writes `workhorse.worker.started` first, before the readiness check and the first
  registration, as in TypeScript. Thus a run that the compatibility check refuses also writes
  the record.

### The worker log records match the TypeScript records

A worker log record must be the same in each SDK, so that one alert reads the workers of all seven
SDKs. An audit compared each Go record with the TypeScript record.

- `workhorse.handler.batch_dispatched` is now info, with the body `Task batch dispatched`.
- `workhorse.handler.finished` now carries `workhorse.handler.duration_ms`. The outcome stays on
  `workhorse.task.execution_finished`.
- `workhorse.worker.registration_failed` now carries `error.type`.
- `workhorse.worker.expiration_request_failed` and `workhorse.worker.shutdown_settlement_failed` no
  longer carry the error message in `error`. The body of the shutdown record is now
  `Worker could not settle a task after the shutdown abort`.
- The body of `workhorse.handler.signal_swallowed` is now `Task handler swallowed its abort signal`.
- The dashboard now writes `workhorse.task.cancellation_processed`,
  `workhorse.task.signal_processed`, and `workhorse.task.human_wait_processed` to `slog.Default()`
  for its actions, as its host error records do.

### The Go SDK writes the worker log events of TypeScript

An alert or a dashboard that reads a worker log event must find the same record from each SDK.
The Go SDK did not write 37 events of the TypeScript `WorkhorseLogEvent` union. It now writes
them with the TypeScript name, severity, body, attributes, and condition:

- `Queue` writes the enqueue outcomes `workhorse.task.enqueued`, `enqueue_replayed`, `debounced`,
  `debounce_rejected`, and `throttled` at debug. It writes `workhorse.task.cancellation_processed`,
  `signal_processed`, `human_wait_processed`, and `workhorse.schedules.synchronized` at info.
- `Admin` writes `workhorse.queue.paused`, `resumed`, `purged`, and `tier_set`,
  `workhorse.task.redrive_processed`, `workhorse.tasks.redrive_processed`, and
  `workhorse.worker.paused` and `resumed` at info.
- `HandlerContext` writes `workhorse.task.checkpoint_saved` and `progress_updated` at debug, and
  `wait_processed` and `child_processed` at info.
- The worker writes the life-cycle events `workhorse.worker.started`, `stop_requested`, `stopped`,
  `registration_failed`, `paused`, and `resumed` at info, and `polling_only` at warn. It writes
  `workhorse.handler.registered`, `workhorse.task.heartbeat_accepted`,
  `workhorse.worker.deregistered`, and `workhorse.schedule.fire_replayed` at debug. It writes
  `workhorse.task.ownership_expired`, `cancellation_acknowledged`, `completion_rejected`,
  `workhorse.schedule.fired`, and `workhorse.maintenance.completed` at info, and
  `workhorse.handler.batch_evidence_failed` at warn.

The worker writes `workhorse.worker.registered` after the first registration, and again only when
the active slots, the draining state, or the pause state changes. `workhorse.task.completed` now
also carries `workhorse.complete.accepted`. The `polling_only` record replaces the earlier warning
text of a worker with `PollingOnly`.

The new methods `Queue.WithLogger` and `Admin.WithLogger` give a copy that writes to a
`*slog.Logger`. Without a logger, `Queue` and `Admin` write no record, as in the other SDKs, so an
application that only adds tasks gets no new lines on standard error. A worker without
`WorkerOptions.Logger` still writes to `slog.Default()`. No record holds a payload, a result, an error message, a cancellation
reason, an idempotency key, or a stored value. The Go SDK has no `Promote` and no
`PruneWorkerRegistry` operation, so it writes no `workhorse.tasks.promoted` and no
`workhorse.worker_registry.pruned`.

## 0.16.0 — 2026-11-22

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99** and Go **1.26** or newer.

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

Requires **schema v99** and Go **1.26** or newer.

### Upgrade steps

**Migrate the schema, then roll out the new processes.** Run `workhorse schema migrate`. Migration
0106 moves the schema from version 104 to version **105**. It replaces two function bodies and changes
no stored rows. The SDK compatibility floor stays at **99**, so a 0.14 process keeps working on
version 105, and the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-014x-to-0150) give each step.

### Run returns the error of a settlement that fails after the shutdown cancellation

At the end of the shutdown grace period, `Run` cancels the handlers that still run and settles the
task of each one that returns. If that completion, release, or failure write failed, `Run`
returned no error (SM-2073). `Run` now returns that error after the drain, as the Ruby, Rust,
JVM, .NET, TypeScript, and Python workers report it. The worker logs
`workhorse.worker.shutdown_settlement_failed` for each such write. A lost lease is still not an
error of the run. Lease recovery still settles the task.

Upgrade: a caller that exits with a failure when `Run` returns an error now does so for a failed
settlement after the stop too. No configuration changes.

### The module requires Go 1.26

The module now declares `go 1.26.0`, and it requires OpenTelemetry Go 1.47.0, raised from 1.46.0.
OpenTelemetry Go 1.47.0 fixes GHSA-q7gw-24fr-5p69: before 1.47.0, the SDK and the automatic
instrumentation tracer did not apply `AttributeValueLengthLimit` to attribute values made of U+FFFD
runes. OpenTelemetry Go 1.47.0 requires Go 1.26. The packages of this module import only the
OpenTelemetry API, which includes that tracer. Only the tests use the SDK, and your application
selects its SDK version.

The Go project stopped its support of Go 1.25 on 2026-08-19, when it released Go 1.27.0. If you
build on Go 1.25, upgrade Go to 1.26 or newer before you take this release. 0.14 continues to
build on Go 1.25, but it does not have this fix.

No earlier changelog announced the drop, which the compatibility policy requires. ADR 0058 records
this one exception: the Go project no longer fixes Go 1.25, and the fixed OpenTelemetry release
does not build on it.

### Cleanup no longer reads the whole key and dependency tables

Under a generic plan, `prune_enqueue_idempotency_v1` and `prune_released_dependencies_v1` read the
whole `enqueue_idempotency` or `task_dependency` table to delete the rows of one pass (issue 1263).
They now delete the rows that they locked by their `ctid`. The result does not change, and this SDK
does not change. Migration 0106 moves the schema to version 105, and the floor stays 99.

## 0.14.0 — 2026-11-13

There is no 0.13.0. A task queue does not tempt fate.

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99** and Go **1.25** or newer.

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

1. The generated queries of the sqlc example moved under `internal`, so another module cannot import
   them. See "The sqlc example code moves under `internal`".
2. The module requires pgx 5.12.0. A custom implementation or a mock of `BatchResults` must add the
   `Tx` method. See "The Go module requires pgx 5.12.0".

### Behavior changes

These changes can make code that worked on 0.12 act differently:

1. Each read of the embedded dashboard has a statement timeout. See "The embedded dashboard bounds
   each read and drops undeclared input keys".
2. The dashboard answers an unreadable request body with a fixed message. See "The dashboard answers
   an unreadable request body with a fixed message".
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

### A handler panic in the shutdown unwind window fails its attempt

A Go worker stops, and at the end of the shutdown grace it cancels a handler. If that handler
panicked in the unwind window, the worker wrote no settlement. The task stayed `active` until its
lease expired, so lease recovery charged the attempt as `LeaseExpired`, and no attempt record held
the panic. The worker now fails the attempt with `HandlerPanicError` through `fail_v1`, on the
same unwind window, as the Rust worker does (SM-1943, ADR 0117). Each other failure in the window
still returns the task to its queue without an attempt.

A failure that a handler returned before its cancellation now keeps its usual settlement in each
case. Before, a batch member read the cancellation only after the batch evidence write. A stop
during that write released the failure. A failure that the worker read after the deadline also
got no settlement, so lease recovery charged the attempt later. The worker now records the
cancellation when the handler or the batch handler returns. A batch member also keeps the error of
the batch handler, so the attempt record does not show the cancellation. The worker writes such a
failure through `fail_v1` in the unwind window. A value that the handler returned before its
cancellation and that the task cannot store also fails the attempt. Before, the worker released
it.

### The Go module requires pgx 5.12.0

pgx 5.12.0 fixes two high-severity advisories. GHSA-95fj-3fxw-g62g affects pgx 5.9.0 through
5.11.0. If a connection sets `require_auth` or `channel_binding=require` and does not verify the
server certificate, a server can skip authentication. GHSA-j38q-h3ph-jjpq affects `SendBatch` with
the simple protocol. Workhorse does not call `SendBatch`, but an application can.

The module now requires pgx 5.12.0, raised from 5.11.0. Minimum version selection raises an
application's own pgx requirement to at least that version. pgx 5.12.0 adds a `Tx` method to the
`BatchResults` interface, so a custom implementation or a mock of that interface must add it.

### Debounce and enqueue decide with the clock after their locks

Migration 0093 (`0093-decide-debounce-with-one-clock-and-keep-pending-debounce-keys.sql`) moves the
schema to version 92. A debounce request that waits for a lock past its window no longer writes a
second task, and it no longer deadlocks with run-now or a queue purge of its task. Maintenance keeps
the key of a pending debounced task, so a late request on a paused queue gets
`window_elapsed_pending`. An enqueue batch reads its timestamp after its locks. The migration does
not raise the SDK compatibility floor.

### Queue purge, tier read, queue name, and claim lease use their locks

Migration 0094 (`0094-purge-locked-tasks-lock-stale-tiers-and-start-leases-after-locks.sql`) moves
the schema to version 93. A queue purge removes only the tasks that it locked, so a task that a
producer commits during the purge stays and its worker can complete it. An enqueue at repeatable
read or serializable fails with SQLSTATE `40001` after a newer tier change, and a tier change
outside read committed fails with SQLSTATE `0A000`. An enqueue to a queue name above 256 UTF-8
bytes now fails, and schedule synchronization refuses such a name. A stored schedule with such a
name no longer fires. A claim computes its lease from a clock sample taken after
its row locks. The migration does not raise the SDK compatibility floor.

### One failed schedule no longer stops the schedule pass

Migration 0095 (`0095-isolate-each-schedule-in-a-pass-and-match-two-wildcard-day-fields.sql`) moves
the schema to version 94. Before it, one schedule whose fire failed in the enqueue rolled back the
schedule pass of every offered namespace, and `Worker.Run` returned the error. Now each schedule runs in a subtransaction. A
failed schedule keeps its position and stores its error in `last_error_at`, `last_error_code`, and
`last_error_message` of `schedule_definition`. The other schedules fire, and a later pass that fires
the schedule clears the error. An error of SQLSTATE class `40` or `57` still fails the whole pass.
Schedule synchronization refuses an enabled schedule with a concurrency key on a fast-tier queue,
with SQLSTATE `P1007`. The dashboard schedule read returns `lastErrorAt`, `lastErrorCode`, and
`lastErrorMessage`. A cron expression with `?` in day-of-week and a wildcard day-of-month now
matches each day. The migration does not raise the SDK compatibility floor (SM-1927, SM-1947,
ADR 0118).

### A handler registration while the worker runs is safe

A program can register a handler after `Run` starts, for example from a plugin registry. Before,
`Handle` and `HandleBatch` wrote the handler map while the dispatch loop read it. That was a data
race, and the Go runtime could end the process with a concurrent map error. A lock now guards the
map, so `Handle` and `HandleBatch` are safe from any goroutine while `Run` or `RunOnce` runs. A
registration applies to each task that the worker claims after the call returns (SM-1937).

### A panic outside the handler no longer ends the worker process

A handler can return a result whose `MarshalJSON` method panics. The `RetryDelay` callback or the
`slog.Handler` of the worker can also panic. Before, such a panic left the execution goroutine and
the Go runtime ended the process, with every other running handler. Now the worker settles the
attempt and continues to claim, and the slot of the attempt returns on each path (SM-1938):

- A panic in the result encoding fails the attempt with `HandlerPanicError`, as a result that the
  task cannot store fails it. In the shutdown unwind window, the rules of ADR 0117 for such a
  result apply.
- A panic in `RetryDelay` fails the attempt with `HandlerPanicError`. Its message holds the panic
  and the error of the attempt, and the persisted retry policy chooses the delay.
- If the `slog.Handler` panics, the worker drops that log record. A logger panic does not change
  the settlement of an attempt.
- If the meter, the tracer, or the propagator of the OpenTelemetry providers panics, the worker
  drops that measurement or span operation. A telemetry panic does not change a settlement.
- If the pgx tracer of the pool panics inside a query on the execution goroutine, the attempt
  fails with `HandlerPanicError`, and the query returns its connection to the pool.
- A panic in other code on the execution goroutine, such as the `Error` method of a handler
  error, fails the attempt with `HandlerPanicError`. If the attempt was already settled,
  PostgreSQL refuses that write and the attempt keeps its settlement.

If the stop cancels the attempt while `RetryDelay` or the result encoding runs, the worker writes
the failure in the shutdown unwind window. It also acknowledges a cancellation request that won
the fence in that window. Before, that write failed, and lease recovery charged the attempt later
as `LeaseExpired`.

### The repository builds the module with go1.26.11

Advisory GO-2026-6859 affects `net/http` in go1.26.10: a race in `MaxBytesReader` can crash an
HTTP/1 server. go1.26.11 fixes it. The `toolchain` line of `go.mod` now names go1.26.11, raised
from go1.26.10. The `go 1.25.0` line does not change, so the module still supports Go 1.25. If you
build on Go 1.26.x, use go1.26.11 or newer (SM-2009).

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

### The embedded dashboard bounds each read and drops undeclared input keys

An operator opened an events page with a wide range, a search string, and an exact count. The read
ran with no time bound and held one connection of the application pool. Now `dashboard.NewHandler`
runs each read in its own read-only transaction with a transaction-local `statement_timeout`. The
default is `dashboard.DefaultStatementTimeout`, 15 seconds, and the new
`HandlerOptions.StatementTimeout` changes it. A read that PostgreSQL cancels answers the `TIMEOUT`
RPC error with status 408. The bound applies only when the handler owns the transaction: for an
executor of `NewPGXExecutor` or `NewSQLExecutor` over a pool or a database, or over a connection that
the pgx driver reports idle. A read through each other source, such as a caller transaction, a
connection inside one, a type that wraps a connection, or another `Executor`, runs directly with no
bound and commits nothing. On an executor of one connection, the
handler runs one procedure at a time. The handler also drops each input key that the `dashboard/v1`
contract does not declare, as the TypeScript host does (SM-1966, SM-2000).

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
and stores the target as sent. A different millisecond still answers `conflict`. The Go
SDK sends a `time.Time` cut to microseconds by pgx (SM-1945).

A signal to a task that failed, completed, or was canceled before it declared the wait answered
`not_waiting` and recorded a `signal_rejected` event each time. A sender that tried again had no
end condition, and the events kept the task out of terminal cleanup. The SDK now calls
`send_signal_v2`. For a terminal task with no wait of that name, it answers `stale` and records no
event. A live task that has not reached the wait still answers `not_waiting` (SM-1946).

A task holds one child set. A handler that asked for a second set got `*ChildConflictError`, which says
that the handler code changed. The SDK now calls `create_children_v2`, which answers
`limit_exceeded` for a second set in the activation that created or joined the first set. The SDK
raises `*ChildLimitExceededError`, and the worker still fails the task with no retry. A second, different `RunChildren` call in one activation returned `*ChildConflictError` before any statement. It now returns the same limit error. A changed set
from another activation still raises the conflict error. The other child limit refusals now end the task too, as
a later entry states (SM-1956).

A group callback that failed to enqueue at the finish left only a `callback_failed` event. The
group snapshot now shows the failure on that callback. `TaskGroupCallback` gains `Failure`, a `*TaskGroupCallbackFailure` with `Code`, `Message`, and `FailedAt`. Retention deletes this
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
`dashboard.NewHandler` now calls `override_retention_policy_v2`, `revert_retention_policy_v2`,
`override_maintenance_policy_v2`, or `revert_maintenance_policy_v2`. Each records the authenticated
actor, the reason, a preview and a digest of the request ID, and the time for each changed setting
in the new nullable `operator_audit` column of `retention_policy` or `maintenance_policy`. The
`settings` read shows it as `lastChanges.<setting>` of each policy, and the Settings page shows who made
the last change and why. A revert keeps its own entry. `override_*_policy_v1`, `revert_*_policy_v1`,
and each `sync_*_policy_v1` remove the entries of the settings whose value they change, so a setting
never names an actor who did not set its value (SM-1996).

### The dashboard can withhold error stacks and opens each derived record

`HandlerOptions.RedactErrorStacks` of `dashboard.NewHandler` removes the stack of each worker error from task detail, the event feed, and event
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
`*CheckpointValueSizeLimitError` gives the checkpoint name, the measured bytes, and the limit. The worker fails the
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
ended the task. The error is `*ChildLimitExceededError`, or `*ChildResultLimitExceededError` for a join that is too large, and the failure
envelope records the name of the type. The worker finds the error also when the handler wraps it. If a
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

### The dashboard answers an unreadable request body with a fixed message

If the request body reader of a dashboard RPC returns an error, the handler now logs the error and
answers 400 `BAD_REQUEST` with the message `Malformed request. Ensure the request body is properly
formatted and the 'Content-Type' header is set correctly.` A JSON syntax error and a truncated body
keep their answers (SM-2043).

### The sqlc example code moves under `internal`

The generated queries of the sqlc example were in the package
`github.com/stablemates/workhorse/go/examples/sqlc/generated`. That package was in the Go module, so
another module could import it, and 1.0.0 would govern its business types (SM-2037). The code now
is in `go/examples/sqlc/internal/generated`, which no other module can import. The package was
never part of the Workhorse API. If you imported it, copy the example code into your own module.

### An enqueue call takes its locks in one order

Migration 0103 (`0103-take-enqueue-locks-in-key-tier-row-order.sql`) moves the schema to version 102. A batch that replaces a debounced task and names a dependent of that task as a prerequisite no
longer deadlocks with a cancel or a rejecting completion of the task. At repeatable read or
serializable, a group cancel and a keyed group add no longer deadlock with a purge or an enqueue
that creates the same `queue_control` row. A few cases can still end one transaction with `40P01`,
as the root changelog states, and that transaction can run again. At repeatable read, a group cancel
and the completion of the last member of the group can now end one transaction with `40P01`, where
the cancel failed with `40001` before. A read committed enqueue takes no new lock. The migration
does not raise the SDK compatibility floor.

### The embedded dashboard sends a signal through `send_signal_v2`

An operator sent a signal from the dashboard to a task that ended with no wait of that name. The
embedded dashboard called `send_signal_v1`, so it answered `not_waiting` and recorded a
`signal_rejected` event each time. The SDK `Queue` already called `send_signal_v2`. The dashboard
host now calls `send_signal_v2` too. For such a task, it answers `stale` and records no event. A
live task that has not reached the wait still answers `not_waiting`. The task drawer says that the
task or its wait has ended (SM-2026).

### The embedded dashboard shows a group callback that failed to enqueue

A finished group that failed to enqueue a callback showed that callback with no task and no reason.
The `taskGroupDetail` and `cancelTaskGroup` answers now add `failure` to such a callback, with
`code`, `message`, and `failedAt`. The key is optional and new in `dashboard/v1`, an additive
change. `dashboard.DashboardTaskGroupCallback` gains `Failure`, a
`*DashboardTaskGroupCallbackFailure`. The group list does not carry the key. A schema below version
97 returns no `failure`. The group detail page shows the failure as text (SM-2027).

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

### Worker warnings carry their event names

A failed expiry request while the handler runs logged a warning without `event.name` and
`error.type`, so an alert on `workhorse.worker.expiration_request_failed` did not see Go workers.
The warning now carries that event name, `error.type`, and the task and worker identity
(SM-2013). The retry does not change.

A handler can catch the suspension of a durable call and return. The task still suspends, but the
Go worker wrote no record of the swallowed suspension. It now logs
`workhorse.handler.signal_swallowed` at warning level with `workhorse.handler.outcome = suspended`,
as the other SDKs do (SM-2016).

### A panic in a pgx tracer no longer ends the worker process

A caller can give the pool of a worker a pgx tracer. pgx runs it inside each query. If it panicked
on the goroutine of `Run` or on a worker goroutine other than the execution goroutine, the process
ended with every running handler. For example, the query was the startup check, a registration, a
completion flush of the fast tier, the expiry request, the heartbeat, maintenance, a claim, or the
notification listener. The panic now becomes the error of that database call, and the goroutine
handles it as a database error (SM-2010). Each completion entry of a failed chunk gets that error
as its answer. A panic of Workhorse code still ends the process, also inside the standard library.
A panic during an acquire or a release of pgxpool also still ends the process, because pgxpool can
lose the connection.

## 0.12.0 — 2026-11-07

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76** and Go **1.25** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0091 and 0092 move the schema from
version 89 to version **91**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.11 process keeps working on version 91, because a
migration inside a major line only adds.

### The listener reconnect delay carries jitter

When PostgreSQL restarts, each notification listener reconnects with a delay that starts at 100 ms,
doubles, and stops at 5,000 ms. The Go listener used the same delays in every process. Thus all
Go listeners of a fleet reconnected at the same moments. Now the listener scales each delay by a
random factor from 0.9 through 1.1, as the TypeScript, Python, Ruby, JVM, and .NET listeners do.
The first delay, the doubling, and the cap do not change.

### A failed shutdown settlement now logs its event name

If the completion or the release after the shutdown cancellation fails, the worker logs a warning
with `event.name` `workhorse.worker.shutdown_settlement_failed` and `error.type`. The TypeScript and
Python workers log the same event. Before, the Go warning had no event name, so an alert rule that
reads the event name did not see it. The message text, the warn level, and the `error` field do not
change. Lease recovery still settles the task.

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

Requires **schema v76** and Go **1.25** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0088, 0089, and 0090 move the schema
from version 86 to version **89**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.10 process keeps working on version 89, because a
migration inside a major line only adds.

**Give each worker a pool with a `MaxConns` of at least 3.** `WorkerOptions` no longer has
`SharedHeartbeats`. Remove the field. If a worker pool has a `MaxConns` below 3, set it to 3 or
more. Each worker process needs 3 connections: the listener, the heartbeat connection, and one
statement connection (SM-1901).

### Breaking changes

- **`WorkerOptions.SharedHeartbeats` is removed.** Every worker now reserves a dedicated
  heartbeat connection on its pool (ADR 0071). Before, `SharedHeartbeats: true` let heartbeat
  rounds borrow ordinary pool connections and let a pool below 3 run. Then a heartbeat could wait
  behind claims and settlements, so a lease could expire and a task could run twice. Code that
  sets the field no longer compiles. `NewWorker` returns an error for a pool with a `MaxConns`
  below 3. The worker no longer warns that a pool below 2 makes it poll, because such a pool
  cannot start a worker (SM-1901).

### Behavior changes

These changes can make code that worked on 0.10 act differently:

1. A zero `MaxAttempts` still selects the default. The SDK now refuses a `MaxAttempts` outside 0
   through 100 before its statement (SM-1857). See "A MaxAttempts above 100 is refused in the
   SDK".
2. The TypeScript `Queue`, `Admin`, and `Worker.runOnce()` now check the schema before their first
   statement (SM-1864). This SDK already did, so it does not change.
3. After a lease lapses while a handler runs, five SDKs now settle a due deadline or attempt
   timeout at once (SM-1884). These SDKs are TypeScript, Python, Ruby, the JVM, and .NET. They
   report `deadline_exceeded` or `timeout`, not `lease_lost`. This SDK already did, so it does
   not change.
4. Every SDK removes the heartbeat opt-out (SM-1899, SM-1901, SM-1902). In this SDK, code that
   sets `WorkerOptions.SharedHeartbeats` no longer compiles, and `NewWorker` returns an error for
   a pool with a `MaxConns` below 3. See "Breaking changes".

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

### The dashboard bundle uses Mantine 9.7.4

The Go dashboard backend serves the shared dashboard browser bundle. After 0.10.0, a dependency
update moved the dashboard to Mantine 9.7.4 and rebuilt that bundle (SM-1839). The module now
carries the rebuilt `read-surface-1.tar.gz`. Its `bundle.json` records the sha256
`a7d61ed1d0433e38a8d227cbcc8f98a0bf668f2d3bb1d47391b1882fd69bf795`.

The `dashboard/v1` procedures and the read surface version do not change (SM-1858).

### The dashboard page tells each cache not to store it

The dashboard page holds `window.workhorseDashboard`, which contains the `auditActor` of the
operator. Before this change, the Go dashboard backend sent the page with only `Content-Type`. A
shared cache in front of the application could store the page by heuristic. A later visitor could
then get the stored page and see the actor name of an earlier operator. A browser could also show
the page from its cache after logout (SM-1870).

Now the Go dashboard backend sends the page with `Cache-Control: no-store`, as the TypeScript host
does. Each asset keeps `Cache-Control: public, max-age=31536000, immutable`.

### A MaxAttempts above 100 is refused in the SDK

Before this change, `EnqueueOptions.MaxAttempts` and `ScheduledTask.MaxAttempts` above 100 reached
PostgreSQL, and PostgreSQL refused the request. A negative `ScheduledTask.MaxAttempts` also
reached PostgreSQL (SM-1857).

Now an enqueue, a child task request, and `SyncSchedules` refuse a value outside 0 through 100
before the statement that writes the task or the schedule. An enqueue returns
`ErrInvalidEnqueueOptions`, and `SyncSchedules` returns `ErrInvalidScheduleDefinition`. Zero still
selects 25 attempts. ADR 0115 records the rule for all seven SDKs.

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

### A child set and a task group check every request before their first statement

Before this change, `HandlerContext.RunChildren` and `RunChildrenAll` checked the options of each
child while they serialized it. Thus the first child could read its payload contract before the
SDK refused the second child. `Queue.CreateTaskGroup` and `Queue.TaskGroup` checked the options of
a callback after the compatibility query and the member contract reads.
`HandlerContext.AddToTaskGroup` read the membership of its task first (SM-1883).

Now these calls check the options of every request before their first statement. The errors do
not change. Only their time changes.

## 0.10.0 — 2026-10-26

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76** and Go **1.25** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0075 through 0087 move the schema to
version **86**. The SDK compatibility floor rises from 73 to **76**, because every SDK statement
catalogue now names `dashboard_retention_preview_v1` and `deregister_worker_v2`. An updated worker
refuses to start on a schema below version 76. A 0.9 process keeps working on version 86, because a
migration inside a major line only adds.

### A failed reporter callback gives a catalogued log record

A panic of `OnRegistrationError` gave a log record with the panic value and no event name
(SM-1726). Now the record has `event.name` `workhorse.worker.reporter_failed`,
`workhorse.worker.id`, `workhorse.worker.reporter` (`registration_error`), and `error.type`, the Go
type of the panic value. The record no longer carries the panic value, because that value can hold
an error message. The level and the bound do not change.

### The worker refuses a poll interval outside 1 through 2,147,483,647 ms

Before this change, `NewWorker` refused only a negative `WorkerOptions.PollInterval` (SM-1778). It
accepted a value below 1 ms and a value above the limit of the registry column.

Now `NewWorker` refuses a `PollInterval` that is not a whole number of milliseconds from 1 through
2,147,483,647 with its usual option error. Every SDK accepts this range (ADR 0112). A zero
`PollInterval` still selects the default.

### Security fix: the dashboard handler refuses a cross-origin read and an `Origin: null` mutation

A wrapping handler can add CORS headers to `dashboard.NewHandler` responses. If that policy allowed
credentials, a page on another origin could read the dashboard, task payloads included, with the
operator's cookies (SM-1675). Now the handler answers 403 with
`{"error":"A same-origin request is required"}` for a page, an asset, or a read procedure whose
`Origin` header names another origin.

This entry is a security fix. The same-origin check resolved a relative `Origin` against the
request URL. A sandboxed frame on another site sends `Origin: null`. If the request URL had a
scheme and the host of the `Host` header, `null` resolved to the request origin. The check then
accepted a mutation from that frame, such as `purgeQueue`, with the operator's cookie.

For a normal request, the `net/http` server gives a URL with only a path. But an absolute request
target, a wrapping handler, or the `net/http/cgi` and `net/http/fcgi` adapters can give a scheme
and a host. Versions `0.1.0-beta.1` through `0.9.0` have this defect, and a GitHub security
advisory describes it.

Now the check parses `Origin` on its own and refuses `null`. It also refuses a request with more
than one `Origin` header, also for a mutation, because the check read only the first one.

The same-origin check compared the `Host` text exactly, so `Host: example.test:443` with
`Origin: https://example.test` failed. Now letter case and the default port do not matter, as in
the allowed hosts check. An `Origin` with a path, a query, a fragment, or a user fails.

A request without `Origin`, such as a top-level navigation, and a same-origin request still
work. A mutation keeps its own refusal. The change needs no migration.

Upgrade step: if a proxy in front of the host ends TLS, the host must see the scheme that the
browser used. Otherwise the dashboard page's own module scripts carry an `Origin` that does not
match, and the host refuses them.

### The dashboard Schedules page shows the last skip of a schedule

Migration 0087 (`0087-show-the-last-schedule-skip-on-the-dashboard.sql`) moves the schema to version 86. The `dashboard/v1` cron document gains `lastSkippedAt`, `lastSkippedCount`, and
`lastSkippedThrough` on each application schedule, an additive change. The bundled Schedules page
shows a `Skipped` badge with the count and the time of the last skip of a `skip` schedule (SM-1708).
The migration does not raise the SDK compatibility floor.

### The worker refuses a shutdown grace above one day

Before this change, `WorkerOptions.ShutdownGracePeriod` had no upper limit (SM-1778). Ruby, the JVM,
and .NET already refuse a grace above 86,400,000 ms.

Now `NewWorker` refuses a grace above 86,400,000 ms (one day) with its usual option error. A caller
who passed a longer grace gets an error at construction. The lower limit and the whole-millisecond
check do not change.

### The worker records the retry span

Before this change, the Go worker recorded no `workhorse.retry` span. When an attempt timeout
retried a task through `expire_owned_telemetry_v1`, the worker read only `status`, so it also added
nothing to `workhorse.tasks.retried` (SM-1734).

Now the worker starts the `workhorse.retry` span around each `fail_v1` write, as the TypeScript
worker does. When `expire_owned_telemetry_v1` returns a `retry_state`, the worker records the span
and adds one to `workhorse.tasks.retried`. The span is a child of the `workhorse.handler` span. It
carries `workhorse.task.id`, `workhorse.task.type`, `workhorse.task.attempt`, and
`workhorse.retry.outcome`. Both tiers behave the same. The span is an addition.

### The worker counts a failed heartbeat round

A heartbeat round can fail before PostgreSQL answers, for example when the connection drops. Before
this change, the Go worker wrote only a warning log record, and no metric showed the failed round
(SM-1704).

Now the worker counts each such round once in the new counter
`workhorse.worker.heartbeat.round_failure`, by the bounded attribute
`workhorse.heartbeat.failure_reason`: `timeout`, `connection`, `database`, or `other`. The names, the
unit, and the values are the same as in the TypeScript worker. A failed round still gives no
ownership verdict, so `workhorse.worker.heartbeat.failure` does not change. The new instrument is an
addition.

### The worker reports the settled cause after PostgreSQL refuses a completion

PostgreSQL refuses a completion write when the deadline or the attempt timeout is due, or when a
cancellation request waits. The worker then settles that cause. Before this change, the handler
span, the `workhorse.task.execution_finished` log, and the `workhorse.handler.executions` metric
recorded `workhorse.handler.outcome=lease_lost` for each cause (SM-1811).

Now the worker records `deadline_exceeded`, `timeout`, or `canceled`. The outcome stays
`lease_lost` only when the fence moved, or when the lease expired and no cause was due. A completion
that the worker writes after the stop reports the same outcomes. PostgreSQL can refuse a failure or
a shutdown release after the lease expired. The worker then also reports the deadline or attempt
timeout that it settles. The outcome names do not change.

### The Go client measures signal and human wait values as PostgreSQL does

PostgreSQL limits a signal payload, a human wait context, and a human wait result to 65,536 bytes of
`octet_length(value::jsonb::text)`. That text has a space after each `:` and `,`, so it can be
longer than compact JSON. Before this change, the Go client counted the compact JSON. A value near
the limit passed that check, and then PostgreSQL refused the statement with a database error
(SM-1639).

Now `Queue.SendSignal`, `Queue.CompleteHumanWait`, and `HandlerContext.WaitForHuman` measure the
canonical JSONB text before any statement. An oversized value raises an error. The limit does not
change.

### The worker warns when a statement waits past ShutdownGracePeriod

A maintenance pass or a claim can wait for a lock that another session holds. Before this change,
the worker logged nothing while it waited (SM-1785).

Now the worker logs `workhorse.worker.statement_slow` once, at warn level, if a maintenance pass or
a claim waits longer than the stop budget. The stop budget is `ShutdownGracePeriod`. The record
carries `workhorse.worker.id`, `workhorse.worker.statement` (`maintenance` or `claim`), and
`workhorse.worker.elapsed_ms`. `workhorse.worker.elapsed_ms` is the wait at the moment of the
warning. The statement continues to wait, and no other behavior changes.

### The worker intervals accept 100 through 2,147,483,647 ms

`register_worker_v1` takes `MaintenanceInterval`, `MaintenanceRoutineInterval`, and
`RegistryInterval` as PostgreSQL `integer` milliseconds, and the registry refuses a value below 100. Before this change, `NewWorker` accepted a tick or routine interval from 1 ms. The worker ran
at that cadence but wrote 100 ms to the registry. It also accepted a value above 2,147,483,647 ms,
and then each registration failed (SM-1668).

Now `NewWorker` returns an error if one of these intervals is not a whole number of milliseconds
from 100 ms through 2,147,483,647 ms. Zero still selects the default, and `DisableRegistry` still
turns off registration. This is a behavior change for a caller who passes such a value. ADR 0112
records the range for all seven SDKs.

### RetryDelay refuses a duration outside the fail_v1 range

`fail_v1` takes the retry delay as a PostgreSQL `integer`. Before this change, a `RetryDelay`
callback that returned a negative duration gave no override, so the persisted policy applied. A
duration above 2,147,483,647 ms reached `fail_v1`, and the failure write failed. The worker also
truncated a fraction of a millisecond (SM-1668).

Now the worker rounds the duration to the nearest millisecond, half up. A negative duration, or one
that rounds above 2,147,483,647 ms, is an error before `fail_v1`, and `Run` returns it. ADR 0111
records the rule for all seven SDKs.

### A panic in OnRegistrationError no longer stops the worker

An application can give `OnRegistrationError` to the worker to send an alert. Before this change,
a registration refresh could fail, and then the callback could panic. The panic left the registry
path and could end the process. A registration failure must never stop a worker (SM-1696).

Now the worker recovers the panic and continues. It logs the failure through `Logger` at the error
level. It logs the first failure. Then it logs at most one failure in each 60 s, with the count of
the failures that it did not log. It never calls the failed callback for its own failure.

### Workers use the database clock for maintenance

Maintenance writes shared state: the due time of each routine and the retention cutoffs. Before
this change, the Go worker sent its host clock as the maintenance time. If that clock was two days
fast, other workers skipped a routine until that future time. Retention also deleted a 13-day-old
schedule occurrence under a 14-day policy (SM-1645).

Now `Worker.Run` and `Worker.RunOnce` bind the text `now`, and PostgreSQL resolves it to its own
time at the start of the call.

The schema does not change.

### The dashboard names an action that the host does not provide

A dashboard host answers the `enqueueTest` and `setSchedulePaused` procedures only when the
application gives a handler for them. Before this change, a writable host without that handler
answered `FORBIDDEN` with the message "This procedure is not available". Now the message is "This
dashboard host does not provide the <action> action", as in the TypeScript dashboard server. A
read-only host keeps the message "This dashboard is read-only". The code `FORBIDDEN` and the HTTP
status 403 do not change (SM-1705).

### A worker without a live notification subscription polls at the short interval

A worker that can listen uses a 5,000 ms wait after an empty claim, because a notification wakes it
for new work. Before this change, the Go worker chose that wait from its configuration, not from
the state of its listener. If the listener had not run `LISTEN` yet, or reconnected after a lost
connection, nothing woke the worker. A new task then waited up to 5 s for a claim (SM-1648).

Now `Worker.Run` reads the listener state before each wait. Without a live subscription, the default
wait starts at 250 ms and doubles toward 5,000 ms after each empty claim, as in the other SDKs.
When `LISTEN` succeeds, the 5,000 ms wait applies again. An explicit `PollInterval` does not change.

When a live subscription is lost, the backoff restarts at 250 ms, because the empty claims of the
live period do not count. Before this change, a worker that was idle for some time while it
listened went to the 5,000 ms ceiling at once after a loss.

The `subscription-recovery` case in `protocol/v1/runtime.json` checks these rules in every SDK.

### A handler error with text that jsonb cannot store settles by its retry policy

PostgreSQL `jsonb` cannot store a NUL character or an unpaired surrogate. Before this change, a
handler error with such text made `fail_v1` refuse the failure envelope. The worker stopped, and the
task stayed active until lease recovery (SM-1650).

Now `handlerErrorEnvelope` replaces each NUL character and each byte that is not UTF-8 with U+FFFD.
It does this in the name, the message, and the stack. The JVM and .NET workers use the same rule.
The retry policy then settles the task. All other text does not change.

The `protocol/v1/failures.json` fixtures pin the rule for every SDK.

### Workers on one pool renew their leases in one transaction

On the dedicated heartbeat connection, a round sent one transaction for each worker and each 100
leases. Each transaction needs at least 3 round trips to PostgreSQL. With 8 workers on one pool and
80 ms for each round trip, workers lost leases while PostgreSQL still answered (SM-1631). Now the rounds that wait for the connection share one transaction, with one `heartbeat_pool_v1` statement for every worker and every 100 leases. The round that leads the transaction takes every waiting round whose deadline is not earlier than its own. The
transaction locks the task rows of every worker in it until its `COMMIT`. A round renews all of its
leases or none. The settings statement now sets `statement_timeout` and
`idle_in_transaction_session_timeout` each to one quarter of the time that remains, not to one half
and one eighth. The statement needs no schema change. The `SharedHeartbeats` opt-out does not change (SM-1633).

### A handler can receive a typed payload

Before this release, a Go handler received its payload as `any`. A handler that read a field used a
chain of type assertions, each with its own error branch. Now `workhorse.Typed[P]` adapts a handler
that takes its payload as `P` to a `Handler`, so `Worker.Handle` does not change (SM-1218).

```go
worker.Handle("email.welcome", workhorse.Typed(func(
	_ context.Context, message welcome, _ *workhorse.HandlerContext,
) (any, error) {
	return map[string]any{"deliveredTo": message.To}, nil
}))
```

The adapter decodes the payload with `encoding/json`. A field that the payload omits keeps its zero
value, so use a payload contract to require a field. If the payload does not decode into `P`, the
handler does not run, and the attempt fails under the retry policy of the task.

`workhorse.DecodeValue[T]` decodes a checkpoint result, a signal payload, or a human wait response
into `T` with the same rules. These operations return decoded JSON, so a checkpoint whose operation
returns a struct gives back a map, and `DecodeValue` turns it into the struct again.

**Behavior change.** A payload that the worker cannot decode now fails its attempt with a
`*PayloadDecodeError`. Before this release, the failure envelope recorded the name `Error`. Now it
records `PayloadDecodeError`, the name the Rust SDK records. A `Typed` handler whose payload does
not fit `P` fails with the same error.

### A worker refuses to start without its heartbeat connection

**Behavior change.** Before this release, `Worker.Run` and `Worker.RunOnce` tried to reserve the
dedicated heartbeat connection for one heartbeat interval and ignored a failure. The worker then
claimed tasks that it could renew only after a later round got a connection. Now a startup
reservation failure ends a run that previously continued (ADR 0071, SM-1576).

The startup budget is the larger of `HeartbeatInterval` and 5 s. In the budget, the worker first
reserves the heartbeat connection. Then it borrows one more connection from the pool, runs the
compatibility check on it, and returns the connection at once. If either step fails, `Run` and
`RunOnce` return an error. The error names the pool, its `MaxConns`, the step, the budget, the
`SharedHeartbeats` opt-out, and the error of the last failed connection attempt. If the database
accepts connections, give the pool more connections or set `SharedHeartbeats`.

While the pool holds no heartbeat connection, the worker claims no task. The worker checks for the
connection before each claim statement, and also before a deadlock resend. A fast-tier completion
settles its task and claims no replacement. The worker asks the pool for a replacement at once. It
retries after each failure, and it waits at most one heartbeat interval between two attempts. When
the replacement arrives, the worker claims at once and does not wait for the next poll. A heartbeat
round that fails and keeps its connection does not stop claims.

One loop for each pool acquires the heartbeat connection, with one acquisition in flight. A round or
a startup that stops waiting does not end that acquisition and starts no other one. At stop, the
deregistration and the wait for the listener end by the grace period plus the 250 ms unwind window.
A worker with `SharedHeartbeats` keeps the earlier behavior: it reserves nothing and has no claim
gate.

### A new worker waits for the released heartbeat connection to return

Before this release, a pool could lend two heartbeat connections at once. Worker A released its
last hold while one of its heartbeat rounds still used the connection. Worker B then started on the
same pool and took a second heartbeat connection before the round returned the first. A connection
that arrived for A after A released could also overlap a new one for B.

Now the heartbeat connection of a pool has one owner until it settles. It settles when its last
round has ended and the pool no longer counts its connections. This includes a connection that
arrived after the release. A new worker on that pool acquires its heartbeat connection only after
that. The notification listener already waits for its predecessor the same way (SM-1579).

**Behavior change.** When the last worker on a pool releases the heartbeat connection, the worker
now closes that connection and removes it from the pool. Before, it returned the connection to the
pool as idle. The pool does not call `AfterRelease` for this connection. The next worker on the pool
opens a new connection or takes an idle one.

pgxpool gives back a connection on a goroutine when the pool has an `AfterRelease` hook, and it
destroys a closed or expired connection on a goroutine too. The worker cannot see when that return
ends. So the worker does what the pool's destructor does: it calls `BeforeClose`, closes the
connection within 15 s, and then removes it from the pool. It does this on a goroutine of its own,
also for a connection that a failed round discards. So a heartbeat round never waits for a close,
and the next round uses the replacement at once. A stop does not wait for the close either, so a
close can end up to 15 s after `BeforeClose` returns, after `Run` has returned.

The startup budget of the new worker bounds its wait. The round bound of the released worker bounds
the round (ADR 0071), and the close of each removed connection also counts. If the connection does
not return within the budget, the new worker refuses to start. The error says that the worker waited
for the released connection. A startup that ends this way leaves no goroutine that waits for the
round.

### A stop logs the claims it still waits for at the end of the grace

A stop waits for every claim in flight, also after the shutdown grace. The worker keeps its
heartbeat connection until each claim returns, so a claim cannot lease tasks that no heartbeat
renews. If claims are still in flight when the grace ends, the worker now logs one warning, "claims
are still in flight at the end of the shutdown grace; the worker waits for them". The warning gives
the counts in `claims` and `completion_claims` (SM-1579).

### A fast-tier completion claims only for the run that started it

Before this release, a fast-tier handler could outlive a `Run` that returned
`ErrShutdownIncomplete`. If the caller then ran the same `Worker` again, that handler's completion
could reserve slots of the new run and claim tasks for them. The counters of the new run then
included a task that it did not launch.

Now each task records the run that launched it. Its completion asks only that run for replacement
tasks. A completion that outlives its run settles its task and claims nothing. It also goes in a
statement of its own, so it cannot join or fail a batch of the new run (SM-1579).

### Handlers of an ended run keep their slots in the next run

Before this release, the handlers that outlived a `Run` that returned `ErrShutdownIncomplete` still
held their slots. The next `Run` of the same `Worker` did not count them. It claimed tasks for those
slots, and then its dispatch loop waited for a slot to start the claimed tasks. During that wait the
loop did not read its context, so the stop of the new run had no deadline. The claimed leases
waited for the old handlers.

Now each run counts the handlers of an ended run against `Concurrency`. A run claims only the slots
that it can start now, so the handlers of all runs stay within `Concurrency`. When one of those
handlers returns, the dispatch loop of the new run counts the freed slot at once, without a wait
for the next poll. `RunOnce` claims nothing while those handlers hold every slot (SM-1582).

### Dependencies

- The repository now builds and checks the module with go1.26.10, because advisory GO-2026-6809 in
  `crypto/x509` is fixed there. The module still declares `go 1.25.0`, so the supported floor stays
  Go 1.25. If you build on Go 1.26.x, use go1.26.10 or newer (SM-1567).

### Throttle works on a fast-tier queue

Before this change, a throttled enqueue into a fast-tier queue raised `*FastTierUnsupportedError` with the feature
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
`dashboard_retention_preview_v1`. The Go dashboard host now calls it. The `previewRetentionPolicy` response does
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

`Worker.Run` and `Worker.RunOnce` now call `deregister_worker_v2` with the instance of the run that
stops.

Each SDK keeps its guard for this release: a new run still waits for the stop statements of the
previous run, or it refuses to start. Every SDK statement catalogue names the new function, so the
SDK compatibility floor rises from schema 75 to 76. Run `workhorse schema migrate` before the first
process of this release starts. A 0.9 process keeps working on schema 76. The migration changes no
stored data.

### The dashboard sets the tier and the history of a queue

Before this change, an operator used `Admin.SetQueueTier` or `Admin.SetQueueHistory` to change a
queue tier or the history that a fast-tier queue records. The dashboard showed these settings but
could not change them (SM-966). The Go dashboard host now answers two new mutations.

`setQueueTier` calls `Admin.SetQueueTier` with the actor that the host assigns. If the switch
succeeds, the response is `{"status":"set","tier":...}`. If `set_queue_tier_v1` refuses the switch,
the response names the guard as `live_tasks`, `concurrency_policy`, or `rate_limit_policy`, and
`tier` is `null`. The queue keeps its tier. Any other error stays an error.

`setQueueHistory` calls `Admin.SetQueueHistory`. A setting that the request omits keeps its current
value. The response gives `recordAttempts` and `recordClaims`.

Both mutations require a same-origin request. A read-only dashboard refuses them with `FORBIDDEN`.
No schema change is necessary.

## 0.9.0 — 2026-10-20

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, and JVM artifacts release from one source commit.

Requires **schema v73** and Go **1.25** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0073 and 0074 move the schema to version
**73**. The SDK compatibility floor rises from 69 to **73**, because every SDK statement catalogue
now names `heartbeat_many_v2` and `heartbeat_v2`. An updated process refuses a schema below version
73 at startup. A 0.8 process keeps working on version 73, because a migration inside a major line
only adds.

### Heartbeats do not wait for a locked task row

Before this release, a heartbeat waited for a task row that another transaction locked. If a
settlement held the row, the heartbeat then kept the row locked after the settlement committed, and
a claim skipped the ready task (SM-1434). The worker now renews leases through `heartbeat_many_v2`
(SM-1443, ADR 0105). It skips a locked row and reports that lease as `busy`: no renewal and no
ownership verdict. The worker keeps a busy lease, retries only the busy leases after a short delay
with jitter, and does not move the regular heartbeat schedule. A busy answer never extends the local
lease watchdog, so a lease that stays busy until the watchdog ends is lost, as before. Old and new
workers can run together: an old worker keeps calling `heartbeat_many_v1`, which does not change.

**One-lease heartbeat without a row lock wait.** Migration 0074 adds `heartbeat_v2` (SM-1461). It
renews one lease by the rule of `heartbeat_many_v2`, so it reports a locked row as `busy`. This SDK
names it in its statement catalogue but does not call it. `heartbeat_v1` does not change.

### The retention preview counts finished fast-tier tasks

Before this release, the Go dashboard did not count a finished fast-tier task in the
`terminalTasks` count of the retention preview. Its SQL read only `workhorse.task_outcome`, and
Workhorse keeps the outcome of a fast-tier task in `workhorse.fast_task_outcome`. The dashboard now
sends the shared `retention_policy_preview` statement, which reads both tables, as the TypeScript,
Rust, Ruby, and JVM dashboards do (SM-1477).

The Go dashboard also used the current policy value when the preview set a retention setting to
`null`. A `null` setting disables its category, so the preview now counts no rows for it, as the
TypeScript, Python, Ruby, and JVM dashboards do.

### Heartbeat rounds keep a renewal margin and end on the server

Before this release, the worker bounded each heartbeat round, on the dedicated connection or under
`WorkerOptions.SharedHeartbeats`, by one full interval. After a failed round, the next round fell
due one interval after that round ended. With the defaults, one timed-out round thus left about 0 s
before the lease watchdog expired (SM-1444). Also, when the worker stopped waiting for a round,
PostgreSQL continued to run the heartbeat statement, and that statement kept its row locks
(SM-1442). These changes apply to each round, on the dedicated connection and under
`WorkerOptions.SharedHeartbeats`:

- **Rounds start on a fixed schedule.** A round falls due one interval after the previous round
  started, not after it ended. The schedule uses a monotonic clock. If a round ends after its next
  slot, the worker starts one overdue round at once and sends no round for the other missed slots.
- **The round bound is shorter.** A round ends by
  `max(1 ms, interval × 3 / 4, min(50 ms, interval))`. For an interval of 200 ms or more, this is
  three quarters of the interval. With the defaults (lease 30 s, interval 10 s), the bound is 7.5 s,
  so one timed-out round leaves a margin of 2.5 s. An attempt keeps its lease after one timed-out
  round if `2 × interval + round bound < lease`. The worker does not reject an interval that breaks
  this rule.
- **Each round sets server timeouts.** The round sends `BEGIN`, then one `set_config` statement for
  `statement_timeout` and `idle_in_transaction_session_timeout`, then `heartbeat_many_v2`, then
  `COMMIT`. Both settings are transaction-local. The heartbeat statement gets one half of the time
  that remains, and each idle gap one eighth. If less than 8 ms remains at the settings statement,
  the round fails before the heartbeat. The worker counts a renewal only after a `COMMIT` that ends
  before the deadline. No setting bounds `COMMIT` on PostgreSQL 15 and later.
- **A failed round discards its connection only when a statement may still run** (SM-1492). A
  round that expires before it sends the heartbeat statement rolls back and keeps its connection.
  Under load, PostgreSQL can log
  `canceling statement due to statement timeout` for a heartbeat statement. It can also end the
  session with `terminating connection due to idle-in-transaction timeout`. Each message means that
  one round failed. Every task continues, and the next round tries again. A deadlock (`40P01`) is
  sent again in a new transaction with the time that remains.
- **A busy retry with less than 20 ms left sends nothing** (SM-1492). A bounded busy retry runs
  only if its deadline is at least 20 ms after its start: the 8 ms that a round needs at its
  settings statement, plus a 12 ms margin. Otherwise the next regular round renews the busy leases.
- **Replacement connections.** On the dedicated connection, a failed round now opens its replacement
  connection when the round ends, so the connect starts before the next round.
- **100 ms is the smallest supported heartbeat interval** (SM-1471). This applies to
  `WorkerOptions.HeartbeatInterval`: the smallest supported value is 100 ms. At 100 ms, the round
  bound is 75 ms. The worker still accepts a shorter interval, and it does not warn. On a loaded
  host, a shorter interval can make each round miss its deadline, and attempts can then lose their
  leases.

A round under `WorkerOptions.SharedHeartbeats` acquires one pool connection for the round, and it
discards that connection if the round fails while a statement may still run. A round that expires
before its heartbeat statement returns the connection to the pool open. The [heartbeat round
deadline](../docs/architecture/lifecycle.md#heartbeat-round-deadline) and the [heartbeat
schedule](../docs/architecture/lifecycle.md#heartbeat-schedule) state each rule.

### The Admin returns UUID text for linked task IDs

Before this release, an `Admin` that used `NewPGXExecutor` returned byte lists such as
`[45 151 121 ...]` for some IDs (SM-1542). The pgx executor decodes a `uuid` column as `[16]byte`,
and the `Admin` formatted that value with `fmt.Sprint`. This applied to `PrerequisiteTaskID`,
`PrerequisiteTaskIDs`, `ParentTaskID`, and `ChildTaskIDs` from `GetTask` and `ListTasks`, and to
`WorkerRegistryEntry.InstanceID` from `ListWorkers`. The `Admin` now returns canonical UUID text
for each of these fields.

### Each heartbeat result goes to the lease that it belongs to

A new attempt of a task can register its lease before the old attempt unregisters. A heartbeat round
then sends the task twice, with two fence tokens. The Go worker read the results by task ID, so the
result of the old fence could reach the new attempt. The worker then ended an attempt whose lease
PostgreSQL had renewed (SM-1494). The worker now matches each result row to the lease that it sent,
by its position in the statement.

### A heartbeat round sends at most 100 leases in each statement

`heartbeat_many_v2` accepts at most 100 leases. A fused completion claim registers its tasks before
the completing attempts unregister, so a round can hold more leases than the concurrency limit. That
round raised an error, and no lease in it renewed (SM-1495). The worker now splits a round into
statements of at most 100 leases. If one statement fails, the round fails, as before.

### The default heartbeat interval is at least 100 ms

Before this release, the Go worker set the default heartbeat interval to lease / 3. For a lease
below 300 ms, that is below the 100 ms that every SDK supports. The default is now `max(100 ms,
lease / 3)`, as in TypeScript, Python, Ruby, and the JVM (SM-1510). A lease of 100 ms thus needs an
explicit, shorter heartbeat interval.

## 0.8.0 — 2026-10-13

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v69** and Go **1.25** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** The upgrade is a rolling deployment:

1. Run `workhorse schema migrate`. The final schema version is **71**.
2. Roll out the updated processes.

The SDK compatibility floor is schema version **69**, which migration 0070 reaches. The floor rises
from 54. Every SDK statement catalogue now names the task group functions that migration 0066 adds,
and `save_checkpoint_v2`, which migration 0069 adds. The dashboard of each SDK calls
`dashboard_task_groups_v1`, which migration 0067 adds, and `list_newest_task_group_events_v1`, which
migration 0068 adds. Migration 0070 fences a member add, so an updated process does not add tasks to
a group without that check. An updated process refuses a schema below version 69 at startup. A 0.7
process keeps working on version 71, because a migration inside a major line only adds.

Migration 0066 (`0066-add-task-groups-with-completion-callbacks.sql`) adds task groups (SM-1231,
[ADR 0095](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0095-add-task-groups-with-completion-callbacks.md)).
A task group is a set of full-tier tasks that Workhorse tracks as one unit. When the group is
sealed and every member task is finished, Workhorse enqueues its `onFinish`, `onSuccess`, or
`onFailure` callback task. The migration adds the `task_group`, `task_group_member`,
`task_group_callback`, and `task_group_event` tables, and a trigger on `task_outcome` that counts
each member outcome in the transaction that writes it. A queue purge counts a purged member task as
`canceled`. The `terminal_storage` routine keeps member tasks while their group is not finished,
reports a new `task_groups` phase after `terminal_tasks`, and deletes a finished group after its
callback tasks are terminal. New SQLSTATEs: `P1008` (the task group does not accept tasks), `P1009`
(member limit of 100,000), and `P1010` (an enqueue idempotency hit returns a task that is not a
member of the group).

Migration 0067 (`0067-count-task-group-outcomes-in-counter-shards.sql`) counts task group outcomes
in counter shards (SM-1245,
[ADR 0096](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0096-count-task-group-outcomes-in-counter-shards.md)).
Each group gets 32 rows in the new `task_group_shard` table, and a member outcome locks only its
shard row at commit. The outcome locks the group row only when the pending count of its shard
becomes 0. The migration moves the counts of existing groups into the shards. It locks `task_group`
in `EXCLUSIVE` mode while it runs, so task group changes wait for it. The counts on a `task_group`
row stay 0 until the group finishes, so read the counts through `get_task_group_v1`. The migration
also adds `dashboard_task_groups_v1`, which lists task groups one page at a time. The dashboard of
each SDK reads the task group list through it (SM-1237).

Migration 0068 (`0068-read-the-newest-task-group-events.sql`) adds
`list_newest_task_group_events_v1`, which returns the newest events of a task group first
(SM-1254). The task group detail of the dashboard reads its events through it. A group with more
than 1,000 events now shows its newest 100 events. `eventsTruncated` is true when the group has
older events that the detail does not show. `list_task_group_events_v1` does not change. The
migration changes no stored data.

Migration 0069 (`0069-check-the-input-of-a-checkpoint-on-replay.sql`) adds the nullable column
`task_checkpoint.input_fingerprint` and `save_checkpoint_v2` (SM-1211,
[ADR 0098](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0098-check-the-input-of-a-checkpoint-on-replay.md)).
If a checkpoint name exists, `save_checkpoint_v2` returns `input_conflict` when the stored and the
given input fingerprints are both present and differ. `save_checkpoint_v1` now calls
`save_checkpoint_v2` with no fingerprint, so its results do not change. The checkpoint reads of each
statement catalogue return the new column. Existing rows keep a NULL fingerprint. The migration adds
the column without a table scan.

Migration 0070 (`0070-fence-a-task-group-member-add-and-index-the-group-list.sql`) fences a task
group member add (SM-1273). `add_task_group_members_v1` now locks the runtime row of the member task
first, before the shard rows and the group row, as a completion does. Then it refuses the add with
`P1008` and the reason `not_running_member` if the lease of the member task expired, its deadline or
attempt timeout passed, or a cancel was requested. Before, a worker whose lease expired could add
tasks after Workhorse gave the member task to a new worker. The signature does not change. The
migration also adds `task_group_state_created_idx`, so `dashboard_task_groups_v1` reads one page of
a state without a read of the groups of other states. The migration is a non-transactional step: it
builds the index with `CREATE INDEX CONCURRENTLY`, so writes to `task_group` continue. If it fails
part-way, drop the invalid index before the rerun, as `docs/schema-lifecycle.md` describes. It
changes no stored data.

Migration 0071 (`0071-lock-purged-runtime-rows-in-identity-order.sql`) makes a queue purge lock its
tasks in identity order (SM-1282). Before, `purge_queue_internal_v1` locked the runtime rows and the
task rows of the queue in scan order. An enqueue that named two of those tasks as prerequisites
locks them in identity order. Thus the purge and the enqueue could wait for each other, and
PostgreSQL aborted one of them with `40P01`. The purge now locks every runtime row, then every task
row, each in identity order. The signature and the deleted count do not change. The migration does
not raise the SDK compatibility floor, because no SDK statement changes and every process gets the
new lock order when the migration commits. It changes no stored data.

Migration 0072 (`0072-purge-a-queue-that-holds-a-prerequisite-of-a-live-dependent.sql`) lets a
queue purge succeed when it holds a prerequisite of a waiting dependent (SM-1284,
[ADR 0101](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0101-cancel-a-purged-prerequisite-whose-dependent-stays.md)).
Before, the purge deleted that prerequisite, and PostgreSQL refused the delete with `23001`. The
whole purge then failed, also when the dependent was in the same queue. Now the purge deletes a
dependent in the same purge with its prerequisite. If the dependent stays, for example in another
queue, the purge cancels the prerequisite instead of a delete. The dependent's own
`on_cancellation` policy then decides its outcome, as after a cancel. The canceled task keeps its
history and its keys. The purge count, `deleted_count` and `deletedCount`, includes the canceled
tasks. The purge locks the dependents after its own tasks, as a cancel does, so it has no
deadlock that a cancel of the same tasks does not also have. Two purges run one after the
other, also for different queues. The migration does not raise the SDK compatibility
floor, because no SDK statement or result shape changes. It changes no stored data.

`Queue` gains `CreateTaskGroup`, `AddToTaskGroup`, `SealTaskGroup`, the block form `TaskGroup`,
`GetTaskGroup`, `ListTaskGroupMembers`, and `FindTaskGroup` (SM-1234). The block form creates,
adds, and seals in one statement, so in one transaction. To create a group in your own
transaction, use a `Queue` over a transaction executor. `TaskGroupCallbacks` holds the `OnFinish`,
`OnSuccess`, and `OnFailure` requests. A handler reads its group through
`HandlerContext.GetTaskGroup`, and a running member task adds tasks through
`HandlerContext.AddToTaskGroup`. If a request names no queue, `AddToTaskGroup` puts the task in the
queue of the member task (SM-1251,
[ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)).
`BatchHandlerContext` gains `GetTaskGroup` and `AddToTaskGroup`, which give each task in a batch the
same read and add (SM-1252). An add uses the fenced lease of that task, and a request with no queue
goes to the queue of that task. After the lease of that task ends, `AddToTaskGroup` returns a
`TaskGroupClosedError` with the reason `not_running_member`.
`Admin` gains `GetTaskGroup`, `ListTaskGroupMembers`,
`ListTaskGroupEvents`, `CancelTaskGroup`, `ListTaskGroupDrift`, and `RepairTaskGroupDrift`.
`P1008`, `P1009`, and `P1010` map to `TaskGroupClosedError`, `TaskGroupLimitExceededError`, and
`TaskGroupMembershipConflictError`, which match `ErrTaskGroupClosed`, `ErrTaskGroupLimitExceeded`,
and `ErrTaskGroupMembershipConflict`. A fast-tier member gives `FastTierUnsupportedError`.

`ListTaskGroupMembers` of `Queue` and `Admin` returns a nil `NextAfter` on the last page, also when
the page is full (SM-1277). Before, a full last page gave a `NextAfter` that read an empty page. A
full page now costs one more read of one member. `TaskGroup.Callbacks` keeps the order `OnFinish`,
`OnSuccess`, `OnFailure`, and a test now asserts it. The change adds no SQL function and no
migration.

### Checkpoint input

A checkpoint finds its stored result by name only. If a deployment changes the input of a checkpoint
operation, a replay returns the result of the old input and gives no error. A Go handler can now
give the input of a checkpoint (SM-1262,
[ADR 0098](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0098-check-the-input-of-a-checkpoint-on-replay.md)):

```go
charged, err := handler.Checkpoint("charge-card", func() (any, error) {
	return gateway.Charge(amount)
}, workhorse.CheckpointOptions{Input: map[string]any{"amountCents": amount}})
```

- `HandlerContext.Checkpoint` and `BatchHandlerContext.Checkpoint` take an optional
  `CheckpointOptions` value. If its `Input` is not nil, the checkpoint stores the fingerprint of the
  input with its value, through `save_checkpoint_v2`. A call without an input keeps its current
  behavior. Use `json.RawMessage("null")` for the JSON input null.
- If the stored checkpoint, or an overlapping call with the same name, has the fingerprint of a
  different input, the call returns `*CheckpointInputConflictError`, and the operation does not
  run. If either side has no input, nothing is compared. The error carries `TaskID`,
  `CheckpointName`, `StoredFingerprint`, and `RequestedFingerprint`.
- The worker finds the error with `errors.As`, also through a wrapper, and settles it as the
  terminal replay conflict `CheckpointInputConflictError`. The task fails at once and keeps the
  current attempt.
- `CheckpointInputFingerprint(input)` returns the fingerprint: the SHA-256 digest of the RFC 8785
  canonical JSON of the input, as 64 lowercase hexadecimal characters. It gives the same digest as
  the other SDKs. `encoding/json` encodes the input first, so `MarshalJSON` methods and struct tags
  apply. Every SDK refuses the same inputs (SM-1274). A non-finite number, a number larger than
  2^53 - 1 in magnitude, or a string or key with invalid UTF-8 or a lone surrogate escape returns an
  error that wraps the new
  `ErrInvalidCheckpointInput`. `encoding/json` writes invalid UTF-8 as the escape `\ufffd`, so a
  `MarshalJSON` method or a `json.RawMessage` that writes U+FFFD as an escape, in either case, is
  refused too.
- `TaskCheckpoint` gains `InputFingerprint`, the stored fingerprint or nil.
- The `Checkpoint` methods now take a variadic `options ...CheckpointOptions` parameter. A call
  does not change, but a function value of the old method type must change its type.

### Behaviour changes

- If a child task request names no queue, `HandlerContext.RunChild`, `RunChildren`, and
  `RunChildrenAll` put the child in the queue of the parent task (SM-1260,
  [ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)).
  Before, the child went to the queue `default`. If no worker served `default`, the child stayed
  `ready`, and the parent task did not continue. To keep the old queue, name it on the request, for
  example `EnqueueOptions{Queue: "default"}`.
  A parent task that created a child before the upgrade can replay that request after the upgrade.
  If the replayed request names no queue, it keeps the queue of the stored child, so the parent
  task joins its child.
- `Worker.RunOnce` does not change: a pass that released every task that it claimed returns
  `false`, and the next call claims at once (SM-1259, [ADR 0099](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0099-report-a-released-only-single-pass-as-no-progress.md)). TypeScript
  `runOnce()` now does the same. If you call the single-pass call in a loop, wait after `false`.
- A continuous worker that released every task of a claim now waits for its next poll before it
  claims again (SM-1247). A worker releases a task when it has no handler for the task type, for
  example during a rolling deployment. Before, the release notification ended the empty wait of the
  same worker, so it claimed the task again after 0 to 50 ms. One listening worker released one task
  about 30 times each second. Now a notification does not end this release wait. Only its deadline,
  a stop, or a pause ends it. The deadline is the poll interval while the listener is active, or the
  poll backoff without a listener. Thus a worker claims a task that it cannot run at most once in
  each poll interval.
- The dashboard handler refuses a mutation whose `audit.requestId` is more than 512 UTF-8 bytes
  with `BAD_REQUEST`, before any SQL runs (SM-1253). It measures the value as sent, before trim.
  Before, the SQL audit function refused the value, and the client got an internal server error.
- The generated `dashboard.DashboardRuntimeConfig` gains the optional field `WorkhorseRevision`
  (SM-1215). The TypeScript dashboard host sets it to show the source commit beside the version.
  The Go dashboard does not set it, so it shows the dashboard as before.

## 0.7.1 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v54** and Go **1.25** or newer.

The Go module has no changes in 0.7.1. It releases at 0.7.1 to keep one version across the
registries ([ADR 0050](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).
The release exists because the npm publish of 0.7.0 stopped partway.
The Go module never published at 0.7.0, so 0.7.1 is the first release with the 0.7.0 changes below.

**A 0.7.0 database needs no migration.** 0.7.1 adds no migration, so the final schema version is
**64** and the SDK compatibility floor stays at schema version **54**. An installation on 0.6
follows the [0.7.0 upgrade steps](https://github.com/stablemates/workhorse/blob/main/CHANGELOG.md#070--2026-10-09).

## 0.7.0 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v54** and Go **1.25** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** The upgrade is a rolling deployment: run `workhorse schema migrate`, then roll out the 0.7
processes. The final schema version is **64**. The SDK compatibility floor is schema version
**54**, which migration 0055 reaches. A 0.7 process refuses a schema below version 54 at startup,
and a 0.6 process keeps working on version 64. Each migration commits on its own, and each SQL
change takes effect when its migration commits.

**Migration 0059 clears incomplete rate settings.** A per-key rate limit or a budget rate with one
or two of its three fields null used to pass its CHECK constraint. The migration clears such a
setting, and deletes a budget that the clearing leaves without a limit. After the migration,
PostgreSQL rejects a synchronization that writes an incomplete rate setting. To keep a limit the
migration cleared, complete it in your synchronized definitions and synchronize after the
migration.

**Accept the new `terminal-cleanup-backlog` health reason.** Queue health can now report it as
degraded, so code that switches on reason codes should accept it. Its budget,
`terminal_cleanup_backlog_ms`, starts from your `row_retention_lag_ms` setting, so existing alerts
evaluate as before. After migration 0065 the two budgets are independent.

**Update `dashboard/v1` clients that read `humanWait.context` from a task listing.**
`dashboard.tasks` and `dashboard.tasksCursor` rows carry `humanWait.quickAction` instead, which is
`{ label }` or `null`. `dashboard.taskDetail` still returns the full context (SM-1171).

**Handler authors: a durable replay conflict now fails its task on the first occurrence.** The
behaviour changes below describe it. A 0.6 worker still retries a conflict under the task's retry
policy until the 0.6 processes are gone.

### Breaking changes

- `dashboard.HandlerOptions.AuditActor` is removed. It replaced the verified principal's actor on
  every mutation, so a dashboard could record a service name instead of the operator who acted. The
  dashboard now always records `Authorization.Principal.Actor`, as the `dashboard/v1` protocol
  requires. Delete the field from your options. To record a fixed actor, return a `Principal` with
  that `Actor` from `Authorize` (SM-1152).
- **`dashboard/v1`:** `dashboard.DashboardTaskRow.HumanWait` changes from
  `*DashboardHumanWaitSummary` to `*DashboardTaskRowHumanWait`, which carries `QuickAction` instead
  of `Context`. The break is taken in place under the ADR 0064 exception in
  [`docs/compatibility.md`](https://github.com/stablemates/workhorse/blob/main/docs/compatibility.md)
  (SM-1171).

### Behaviour changes

Durable execution and workers:

- Durable checkpoint, timer, child, child-set, and human-decision replay conflicts fail the task on
  their first occurrence. The worker preserves the current attempt and records the conflict class.
  Before, a conflict retried under the task's retry policy, and every retry met the same conflict.
  Redaction still hides error details. Transient failures, lease loss, child-limit errors, and
  already-waiting signal errors keep their existing behaviour. Conflict settlement bypasses the
  worker's retry-delay callback (SM-1107, migration 0055).
- A renamed individual child on replay returns `ChildConflictError` with the stored and requested
  names, and the error carries `StoredChildName`. Before, it returned a child-limit error. A second
  child after joining the retained child in the same handler run still exceeds the child limit
  (SM-1106, migration 0054).
- A handler that returns an error after its shutdown cancellation no longer charges an attempt. The
  worker hands its task to `release_owned_v1` within the 250 ms unwind period. Before, the worker
  left the task unsettled, and lease recovery charged the attempt as `lease_expired`. A task on its
  last attempt then failed because its worker stopped. A handler panic keeps its usual settlement
  (SM-1164).
- A handler that returns a value after its shutdown cancellation completes its task, as a Rust
  handler does. Before, lease recovery charged the attempt, so the task ran again or failed on its
  last attempt although its handler succeeded. The worker writes the fenced completion within the
  250 ms unwind period. When a cancellation request or an expiry rejects that write, the worker
  acknowledges or settles it (SM-1187).
- When a shutdown release or completion still fails, the worker logs
  `Shutdown settlement failed; lease recovery will settle the task`, and lease recovery settles the
  task as before (SM-1164, SM-1187).
- The `workhorse.handler` span descends only from the task's stored trace context. A task without
  one starts a new trace instead of joining a span carried by the worker's context. The handler
  context still carries that context's cancellation and values (SM-1176).

Dashboard host:

- The dashboard handler answers an unexpected schema-compatibility failure with a generic `503`. It
  logs the cause through the default `slog` logger instead of returning the driver error text
  (SM-1168).

Maintenance, health, and administration, from the SQL changes:

- Terminal cleanup repeats its batch while each one fills, for up to one second per pass. A pass
  that still ends with a full batch makes its follow-up due five seconds later. Full-tier and
  fast-tier tasks share every batch (SM-1160, migration 0058).
- `tick_v1` runs the expired-lease scan only when no tick ran it within half the shortest
  maintenance interval of the live registered workers. A worker that opts out of the registry with
  `WorkerOptions.DisableRegistry` does not shorten that spacing. Recovery of an expired lease can
  then take longer (SM-1167, SM-1192, migration 0061).
- Row retention lag counts from the scheduled history pass that released the row, so health no
  longer reports task records and finished results as late after every daily pass (SM-1134,
  migration 0056).
- Queue health raises `terminal-cleanup-backlog` once `terminal_cleanup_backlog_since` is older than
  its budget (SM-1178, SM-1197, migrations 0063 and 0065).
- `run_task_now_v1` reports `not_scheduled` for a blocked task instead of raising an error. A rate
  synchronization refills each changed bucket at the old rate up to one clock reading. An update
  can no longer change a dependency edge's endpoints or outcome policies (SM-1165, migration 0059).
- A full-tier task that a worker without a handler released can be canceled, and deadline recovery
  terminalizes it. Both close it like never-started work (SM-1158, migration 0057).

Dashboard, from the shared browser bundle:

- Pausing a schedule asks for confirmation, as resuming one already did (SM-1147).
- The Events pager stops at the last page the server accepts and offers older events through a
  custom range. The activity chart shows loading, error, and stale states with a Retry button
  (SM-1171).
- The Schedules page says how many schedules past the first 50 it does not show, and the System
  page lists the terminal cleanup backlog check (SM-1171, SM-1178).

### Migrations

Migration 0054 is the first since 0.6.1. The
[root changelog](https://github.com/stablemates/workhorse/blob/main/CHANGELOG.md) describes each in
full.

- **0054** adds versioned child functions and the nullable `task_child.last_seen_fence_token`
  fence marker. Older clients keep their v1 functions (SM-1106).
- **0055** reserves a retry delay of -1 in `fail_v1` and `fast_fail_v1` as the terminal failure
  override. It is the SDK compatibility floor, schema version 54 (SM-1107).
- **0056** changes `queue_health_v1` to count row retention lag from the releasing history pass
  (SM-1134).
- **0057** changes `cancel_v1` and `terminalize_deadline_v1` to close a released task like
  never-started work (SM-1158).
- **0058** lets terminal cleanup keep pace and share its batches across tiers, and adds two
  `maintenance_state` columns (SM-1160).
- **0059** closes five SQL integrity gaps. It adds `rate_limit_policy_per_key_complete_check`,
  `budget_rate_complete_check`, and a trigger that rejects a dependency edge update (SM-1165).
- **0060** judges `fast_complete_many_v1` and `fast_acknowledge_cancel_v1` at the time they act
  (SM-1163).
- **0061** adds `fast_task_outcome_failed_finished_idx`, bounds `aggregate_stats_v1`, and spaces the
  expired-lease scan in `tick_v1` with the new `maintenance_state.lease_recovery_started_at` column
  (SM-1167).
- **0062** adds `dashboard_human_wait_quick_action_v1` and bounds four dashboard read functions
  (SM-1171).
- **0063** raises the `terminal-cleanup-backlog` health reason and adds
  `terminal_cleanup_follow_up_delay_ms_v1` (SM-1178).
- **0064** disables JIT for `aggregate_stats_v1` (SM-1193).
- **0065** gives `terminal-cleanup-backlog` its own budget in `queue_health_policy`, adds
  `sync_queue_health_policy_v2`, and keeps `sync_queue_health_policy_v1` (SM-1197).

### Added

- `Queue.Health` reports the backlog budget as `budgets.terminalCleanupBacklogMs` with schema 64,
  and `status.reasons` can carry `terminal-cleanup-backlog` (SM-1178, SM-1197).

### Dependencies

- The repository now builds and checks the module with go1.26.9, because seven standard library
  advisories in `net/http`, `mime/multipart`, and `crypto/tls` are fixed only there. The module
  still declares `go 1.25.0`, so the supported floor stays Go 1.25. If you build on Go 1.25.x, take
  the next 1.25 security release when Go publishes one (SM-1206).
- `golang.org/x/text` moves to v0.41.0 for advisory GO-2026-6629, and `golang.org/x/sync` moves to
  v0.22.0 with it (SM-1198).
- The module now requires Bun 1.3.0, GORM 1.31.2, GORM's PostgreSQL driver 1.6.3, sqlx 1.4.0, and
  `github.com/google/uuid` 1.6.0 directly, for its tested examples. Minimum version selection raises
  an application's own requirement on any of them to at least that version (SM-1112, SM-1113,
  SM-1115).

### Recipes

- New tested recipes: transactional enqueue through GORM and the Go SQL executor (SM-1112), through
  Bun on `database/sql` (SM-1113), and through sqlc and sqlx (SM-1115).

## 0.6.1 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43** and Go **1.25** or newer.

The Go module has no changes in 0.6.1. It releases at 0.6.1 to keep one version across the
registries ([ADR 0050](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).
The release exists for the Python distribution, whose 0.6.0 files on PyPI have no PEP 740
attestations.

**A 0.6.0 database needs no migration.** 0.6.1 adds no migration, so the final schema version is
**52** and the SDK compatibility floor stays at schema version **43**. An installation on 0.5
follows the [0.6.0 upgrade steps](https://github.com/stablemates/workhorse/blob/main/CHANGELOG.md#060--2026-10-02).

## 0.6.0 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43** and Go **1.25** or newer.

**Upgrade: migrate the schema before any 0.6 process starts.** The final schema version is **52**.
The SDK compatibility floor stays at schema version **43**, so a 0.5.0 process keeps working on
version 52. The migrations only add, so the upgrade is a rolling deployment. The
[root changelog](https://github.com/stablemates/workhorse/blob/main/CHANGELOG.md) lists the SQL fixes. Each takes effect when its
migration commits, and version 52 includes them all.

**An installation that runs cold export stops its exporters across migration 0052.** That migration
repairs the export ledger, but it cannot stop an upload already in flight. Upgrade in this order:

1. Stop every cold exporter, and let each finish its object and manifest uploads.
2. Keep cold export enabled, so retention keeps waiting for the export.
3. Run `workhorse schema migrate`.
4. Restart the exporters after the migration commits.

An installation that never enabled cold export needs no extra step. The
[cold export guide](https://github.com/stablemates/workhorse/blob/main/docs/guides/335-cold-export.md#a-day-is-a-utc-day) explains the repair.

**A handler result PostgreSQL cannot store now fails only its task.** jsonb refuses a NUL character
and an unpaired surrogate. Such a result used to reach the completion statement, whose refusal
ended `Worker.Run` and left the task leased. The worker now fails the attempt under the task's retry
policy with an error named `Error` and the message `<task type> result contains a NUL character or
an unpaired surrogate, which PostgreSQL jsonb cannot store`. On the fast tier the other members of
a completion batch still complete. A database error during completion still ends `Worker.Run`.

**Breaking: contract schemas can no longer use `pattern` or `patternProperties`.** The SDKs' regular
expression engines accept different syntax and match differently, so one contract could validate
differently in each language.
[ADR 0039](../docs/decisions/0039-use-a-restricted-json-schema-contract-profile.md) now leaves both
keywords out of the contract profile. Compiling or synchronizing the contract returns an error with
`<path> is outside the Workhorse contract profile` when either keyword appears at any depth. A
property named `pattern` stays valid. Check a string's shape in handler code instead; `format` stays
an annotation. A `$ref` must also point at a subschema, so it cannot reach a schema hidden in
`default` or `examples`; every SDK rejects any other reference with
`<path>.$ref must point at a subschema of the contract`. That includes a pointer that encodes
`/` as `%2F`. Upgrade in this order:

1. Find each contract version that uses `pattern` or `patternProperties`, or a `$ref` that points
   outside a subschema. A version synced before the upgrade stops compiling once the SDK is
   upgraded.
2. Publish a new version without either keyword, and move `currentVersion` to it.
3. Let tasks that hold the old version finish before you upgrade workers. A worker checks a task's
   result against the version the task holds. If that version's result schema uses either keyword,
   completing the task fails the attempt with the profile error, and the task's retry policy
   applies. Each payload was checked at enqueue, so a keyword in the payload schema does not affect
   tasks already queued.

**Breaking: a contract `$ref` must be `#` or `#/$defs/<name>`, and `$anchor` is no longer
accepted.** The SDKs' JSON Schema libraries disagreed on how to decode and resolve other reference
forms, so a reference could reach a schema the profile check never saw.
[ADR 0039](../docs/decisions/0039-use-a-restricted-json-schema-contract-profile.md) now names two reference forms: `#`, the root schema, and `#/$defs/<name>`, where
`<name>` is a key of the root `$defs`. Compiling or synchronizing the contract returns an error for any other reference, with
`<path>.$ref must point at a subschema of the contract`; for `$defs` below the root; for a `$defs`
name that does not match `^[A-Za-z_][-A-Za-z0-9._]*$`; and for `$anchor` at any depth. A property
named `$anchor` stays valid. Upgrade in this order:

1. Find each contract version that references anything other than `#` or a root definition, nests
   `$defs`, uses `$anchor`, or names a definition outside that pattern. A version synced before the
   upgrade stops compiling once the SDK is upgraded.
2. Move each referenced or anchored subschema into the root `$defs` and reference it as
   `#/$defs/<name>`. Rename each definition outside the pattern and update the references to it.
   Declare a new contract version, because contract rows are immutable, and move `currentVersion` to
   it.
3. Let tasks that hold the old version finish before you upgrade workers. A worker checks a task's
   result against the version the task holds, so a removed form in that result schema fails the
   attempt with the profile error, and the task's retry policy applies.

Fixes:

- A handler result over the task's result size limit fails the attempt with
  `TaskValueSizeLimitError` under the task's retry policy. It used to end `Worker.Run`. On the fast
  tier, an oversized result never joins a completion batch.
- The worker keeps renewing a task's lease until the final fenced transition is written. A slow
  completion could let a peer recover and rerun the task.
- `ShutdownGracePeriod` starts when `Run` observes its context end, and it bounds the in-flight
  claim and the draining registration refresh. `Run` could wait forever on a saturated pool.
- `Queue.SyncSchedules` applies each task type's current contract. A payload the schema rejects
  returns `TaskContractValidationError` and writes nothing.
- `RunChild`, `RunChildren`, and `RunChildrenAll` validate each child payload and stamp the child
  type's current contract on the request.
- A checkpoint operation that panics releases the duplicates waiting on it with an error. A
  duplicate also returns once the handler context ends.
- A `RunOnce` canceled while it waits behind an active invocation no longer releases that
  invocation's heartbeat connection.
- Workers on one pool share one notification listener connection.
- An enqueue whose cached contract rejects the payload reloads the definition once and validates
  again. Later requests of that type in the same enqueue use the definition it read.
- The dashboard shows stored payloads, results, and checkpoints as stored. It used to rewrite any
  timestamp-like string to UTC.
- Under `NewSQLExecutor`, `signalTask` and `completeHumanWait` return the retained JSON as JSON
  rather than base64.
- The transactional enqueue example rolls back when any step fails.

## 0.5.0 — 2026-09-28

The npm packages, Python distribution, Go module, and Rust crate release from one source commit.

Requires **schema v43** and Go **1.25** or newer.

**Breaking: a 0.4.x database upgrades offline, across one contract step.** Migration 0025 adds the
fast tier and SQL protocol version 5. It is a contract step shipped in a minor release, which
[ADR 0077](../docs/decisions/0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md) §6
allows once. It narrows the protocol to exactly 5 and drops `fire_due_schedules_v1` and
`sync_schedule_definitions_v1` without a shim, so a 0.4.x process fails its compatibility check
against the new schema. `workhorse schema migrate` stops before a contract step. Upgrade in this
order:

1. Stop every worker and every producer.
2. Run `workhorse schema migrate`. It applies nothing past schema version 24 and reports the pending
   contract step.
3. Run `workhorse schema contract --yes`, which applies migration 0025 and leaves schema version 25.
4. Run `workhorse schema migrate` again. It applies migrations 0026 through 0044 and leaves schema
   version 43.
5. Start the processes from this release.

Every queue starts full-tier, so live tasks stay where they are and no history needs a backfill.

**Breaking: a process from this release refuses a schema below version 43.** The compatibility
floor moves from schema version 18 to 43 and the protocol floor from 1 to 5, because the SDK now
calls functions that migrations up to 0044 add.

**Add a fast task tier.** A fast-tier queue records one `fast_task_outcome` row per task instead of
the attempt and event history, and completes a batch and claims its refill in one statement. It
refuses dependencies, child tasks, concurrency keys, budgets, debounce, throttle, and concurrency or
rate-limit policies with SQLSTATE `P1007`. A queue moves tiers only while it is empty
([ADR 0077](../docs/decisions/0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md)).

- Add `Admin.SetQueueTier` and `Admin.SetQueueHistory`, with the `QueueTier` and `QueueHistory`
  types. `SetQueueHistory` opts a fast-tier queue into attempt or claim history.
- Return `FastTierUnsupportedError` for a `P1007` refusal, naming the queue, the feature, and the
  batch ordinal. It matches `ErrFastTierUnsupported` under `errors.Is`.
- Batch fast-tier completions with a fused refill claim. `WorkerOptions.Cohorts` splits the slots
  into fixed shares that each complete and claim together. The default is 1 below a concurrency of 8
  and otherwise one cohort per eight slots, between 2 and 8, capped by the pool's spare connections.
- Keep the worker running when a task's payload is a JSON string. The payload used to be decoded
  twice, and the error ended `Run` and stranded the lease.
- Keep overlapping batched claims in flight, so a worker fills free slots while a claim is still
  running
  ([ADR 0076](../docs/decisions/0076-keep-overlapping-batched-claims-in-flight-to-fill-worker-slots.md)).
- Skip the notification claim delay while claims keep finding work.
- Resend a fenced write and the concurrency policy sync when PostgreSQL chooses them as a deadlock
  victim, up to three attempts. Inside a caller's transaction the original deadlock error is raised.
- Claim policy- and rate-limited tasks as a set, and shard the admission counters so claims on a
  governed queue no longer serialize
  ([ADR 0082](../docs/decisions/0082-shard-the-admission-counters.md)). A plain full-tier claim
  also costs less.
- Release dependents through a pending-prerequisite counter, and settle a parent whose child is
  already terminal when it is created. Migration 0032 repairs parents an earlier release left
  waiting. A full-tier enqueue batch with several invalid members can report a different member's
  error than before.
- Release a fused claim's row locks before they can deadlock
  ([ADR 0081](../docs/decisions/0081-release-a-fused-claim-lock-before-it-can-deadlock.md)).
- Add a Tier column to the embedded dashboard Queues page, and link a schedule's tasks to that
  schedule's queue on the Schedules page.

## 0.4.0 — 2026-09-23

The npm packages, Python distribution, Go module, and Rust crate release from one source commit.

Requires **schema v18** and Go **1.25** or newer.

**A 0.3.x database upgrades in place.** Run `workhorse schema migrate` from a deployment step before
any process from this release starts. It applies migration 0024 and leaves the installation at
schema version 24. The step is additive: it replaces one read function. No table changes, no
database is dropped, and no data is lost. The compatibility floor stays at version 18.

- Measure row retention lag against the history gate the prune applies. `prune_terminal_tasks_v1`
  keeps a terminal task until daily history retention passes its `history_through_at`, but queue
  health counted a row held only by that gate as lag. The measured lag climbed toward a day between
  history passes, so health read Degraded for most of every day. Migration 0024 replaces
  `queue_health_v1` so both eligible boundaries apply the prune's predicate. A history pass that
  stops advancing still shows as task event and attempt history lag.
- Fit the embedded dashboard Workers table on a laptop viewport without horizontal scrolling. Schedules
  become a calendar icon with a hover card, the Paused badge moves to the placement line, queues
  stack one per line, and a long worker name is truncated in the middle with the full name on hover.

## 0.3.0 — 2026-09-21

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v18** and Go **1.25** or newer.

**A Go worker behaves differently after this upgrade even when it configures nothing.** Four runtime
defaults move to the values the TypeScript and Python workers publish, and the shutdown path gains
an outcome it did not have
([ADR 0072](../docs/decisions/0072-converge-the-worker-runtime-defaults.md)). Read this list before
upgrading a deployment that relies on the current numbers.

- **Idle claim polling drops from a flat 1000 ms.** A worker whose `LISTEN` subscription is live now
  waits the 5000 ms ceiling between empty claims, and a worker that cannot subscribe starts at
  250 ms and backs off exponentially toward that same ceiling. In the subscribed shape most
  installations run, a worker sends about a fifth of the idle claim traffic it used to.
- **Shutdown grace tightens from 30 s to 25 s.** The old value equalled the default
  `terminationGracePeriodSeconds` of a Kubernetes pod, so it was the value most likely to be cut off
  mid-drain. A caller that needs the old window sets `WorkerOptions.ShutdownGracePeriod`.
- **`Run` returns `ErrShutdownIncomplete` where it previously hung forever.** A handler that ignored
  its context used to block `Run` until the platform sent `SIGKILL`. `Run` now cancels the handlers
  that outlive the grace period, gives them one bounded window to unwind, stops renewing their
  leases, and returns. PostgreSQL recovers those tasks when the leases expire. The abandoned
  goroutines may still use the pool, so a caller that receives this error should end the process
  rather than close the pool and carry on.
- **The slow maintenance routines are offered once a minute, not on every one-second tick.** That
  restores the cadence [ADR 0011](../docs/decisions/0011-daily-retention-and-split-maintenance.md)
  decided: PostgreSQL owns the global due decision, so a worker was sending sixty times the intended
  rate of `run_maintenance` calls. `WorkerOptions.MaintenanceRoutineInterval` gates it.

**A 0.2.x database upgrades in place.** Run `workhorse schema migrate` from a deployment step before
any process from this release starts. It applies migrations 0010 through 0023 and leaves the
installation at schema version 23. Every step is additive: it replaces read and transition functions
or adds one, and 0023 also releases the dependency edges a cancellation abandoned. No table changes,
no database is dropped, and no data is lost.

**A process from this release refuses a schema below version 18.** The compatibility gate's floor is
now derived from the newest function the SDKs call, rather than held at 1 by hand. A lagging
installation is refused at startup instead of failing on its first dashboard read, after the process
has taken work.

**0.1.x support is dropped.** The migration chain now starts at the 0.2.0 baseline, schema version 6
([ADR 0073](../docs/decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)). Workhorse
0.2.1 is the last release that migrates a database below the baseline: reach the baseline with
0.2.1, then upgrade to this release. The refusal names it.

- Refuse to start a worker whose pool cannot lend a dedicated heartbeat connection. `NewWorker`
  needs a known capacity of at least 3, for the listener, the heartbeat connection, and one
  statement. It names the capacity it found, the capacity it needs, and the opt-out.
  `WorkerOptions.SharedHeartbeats` takes heartbeat rounds back to the shared pool
  ([ADR 0071](../docs/decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)).
- Add `WorkerOptions.RetryDelay`, so a caller can shape one failed attempt's delay without
  persisting a retry policy.
- Name a failure the way the other two SDKs name it. A worker reads a name through `ErrorNamer`,
  falls back to an exported concrete type, and defaults to `Error`; it reads an optional stack
  through `ErrorStacker` and records null when the error supplies none. `errors.As` walks the chain,
  and a recovered panic becomes a `HandlerPanicError` carrying the stack captured at recovery.
  Every `errors.New` value used to file under `*errors.errorString`, so one failure mode split
  across dashboard buckets that mean nothing.
- Release a task whose type the worker has no handler for, instead of failing it.
  `release_owned_v1` returns the claim to its queue with the attempt intact and appends a `released`
  event. During a rolling deployment the old release no longer spends the retry budget of a type
  only the new release runs.
- Report a pass that only released a claim as unprocessed. `RunOnce` used to report it as progress,
  so a caller looping it claimed and released the same task without waiting.
- Keep a worker running through a lease loss and a maintenance phase error, and log by default. A
  slow expiry no longer stalls the heartbeats of the other tasks claimed in the same pass.
- Stop a worker whose claim fails without returning a task, and run the tasks claimed before it.
- Cache the compatibility check and the contract definitions in the producer.
- Never skip a busy schedule occurrence, and read the evaluation instant from the database clock.
- Release a canceled dependent's incoming dependency edges, which used to hold a prerequisite's
  identity against retention.
- Lock only the row a claim takes, and skip the enqueue dependency block for a request that declares
  no prerequisite.
- Require pgx 5.11.0, raised from 5.9.2, and OpenTelemetry Go 1.46.0, raised from 1.45.0.

## 0.2.1 — 2026-09-18

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Go **1.25** or newer.

**A 0.2.0 database upgrades in place.** Run `workhorse schema migrate` from a deployment step before
any process from this release starts. It applies migrations 0007 through 0009 and leaves the
installation at schema version 9. The migrations change read functions and no table. No database is
dropped and no data is lost.

- Prune the dashboard task lists on the task table's indexes. A list filtered by a tag, a queue, or
  a task type seeks that index before it reads the runtime and outcome projections, and an
  unfiltered list no longer joins every task back to itself.
- Stop compiling the queue health snapshot with JIT on every call. Past a few thousand ready tasks,
  compilation cost about two seconds for a statement that executes in tens of milliseconds.
- Release a pinned task page in the dashboard. While a pager click holds the list on an older
  page, auto refresh pauses and says why, and a first-page control returns to the live list with
  every filter kept.
- Require OpenTelemetry Go 1.45.0, raised from 1.43.0.

## 0.2.0 — 2026-09-17

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Go **1.25** or newer.

**A 0.1.5 database upgrades in place.** This is the first release that ships migrations. Run
`workhorse schema migrate` from a deployment step before any process from this release starts. It
applies migrations 0002 through 0006 and leaves the installation at schema version 6. No database is
dropped and no data is lost.

- Add named budgets that span queues. `Queue.SyncBudgets` declares a namespace of budgets,
  `Queue.ListBudgets` reads them, and an enqueue names one through `Budget`. A budget caps the
  unexpired active tasks that name it, refills one shared token bucket, or does both.
- Skip missed schedule occurrences by default. A schedule definition carries a `CatchupPolicy` of
  `ScheduleCatchupSkip`, `ScheduleCatchupLatest`, or `ScheduleCatchupAll`. A schedule that a paused
  deployment left behind no longer enqueues every occurrence it missed. Existing schedules take
  `ScheduleCatchupSkip`.
- Look each contracted task type up once per enqueue batch instead of once per row, trim the
  heartbeat fan-out, the child-set decode, and the hostname lookup, and build worker log attributes
  only when a logger is enabled.
- Leave promotion to the maintenance tick on the claim path, so a claim no longer pays for promotion
  work on every call.
- Bound every dashboard read procedure to the page it returns. `DashboardTaskRow` drops `DeadlineAt`
  and `ExecutionTimeoutMs`, a task detail's `Current` drops its duplicate `Result`, and each
  checkpoint carries `ValueBytes` and `ValueOmitted`.
- Document two tenancy tiers. One database per tenant is the boundary Workhorse enforces; a shared
  database carries the tenant on the concurrency key, a budget, and a tag.

## 0.1.5 — 2026-09-14

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Go **1.25** or newer.

**A 0.1.4 database must be dropped and reinstalled.** This release re-cuts schema v1 to separate
deployment-owned schedule activation from durable operator pauses and to retain maintenance-run
history; no migration exists between 0.1.4 and 0.1.5.

- Preserve operator schedule pauses across deployment synchronization, removal, and re-addition,
  and expose the configured, paused, and effective states through the dashboard bindings.
- Record recent maintenance executions with phase timings, errors, and affected-row counts. The
  shared dashboard shows those runs and supports exact event time ranges.
- Use opaque, versioned task cursor URLs while continuing to accept old JSON cursors, and link task
  menus directly to scoped event history.
- Report the Go module version from the dashboard host instead of baking a version into the shared
  browser bundle.
- Update the OpenTelemetry dependencies to their current supported releases.

## 0.1.4 — 2026-09-11

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Go **1.25** or newer.

**A 0.1.x database must be dropped and reinstalled.** This release renames the unit of work from
"job" to "task" on every surface and re-cuts the schema baseline in place; no migration exists
between 0.1.3 and 0.1.4 ([ADR 0064](../docs/decisions/0064-rename-the-unit-noun-from-job-to-task.md)).

- Rename every `Job*` identifier to its `Task` spelling: `ClaimedJob` is `ClaimedTask`,
  `HandlerContext.Job` is `HandlerContext.Task`, `ChildJobRequest` is `ChildTaskRequest`,
  `PrerequisiteJobIDs` is `PrerequisiteTaskIDs`, and `GetJob`, `ListJobs`, and `GetJobTimeline`
  are `GetTask`, `ListTasks`, and `GetTaskTimeline`. `api/go.txt` lists every removed name.
- Remove the pre-rename aliases `AssertCompatible`, `CreateChild`, `CreateChildren`, and
  `CreateChildrenAll` that `go/deprecated.go` carried.
- Rename the schema, the `workhorse_jobs` notification channel (now `workhorse_tasks`), and the
  substituted error name `RedactedJobError` (now `RedactedTaskError`).
- Rename the OpenTelemetry names from `workhorse.jobs.*` and `workhorse.job.*` to
  `workhorse.tasks.*` and `workhorse.task.*`, with the `{task}` unit.
- Rename the `dashboard/v1` bindings: `JobDetail` becomes `TaskDetail` and every `Job*` field
  becomes `Task*`; `MaintenanceTaskPollMs` becomes `MaintenanceRoutinePollMs` and the cron page
  lists `Maintenance.Routines`.

## 0.1.3 — 2026-09-10

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Go **1.25** or newer.

- Improve task and event tables with readable status labels, compact columns, full hover text,
  and task ID copy controls.
- Add worker and search filters to Events, and show task tags and accepted enqueue modes in details.
- Share task actions between listings and details, with cancellation confirmation and an optional reason.
- Keep task menus responsive on long pages and reset pagination when selecting a task view in the sidebar.
- Remember chart visibility and task drawer width, and clarify rate-limit labels on Queues.

## 0.1.2 — 2026-09-10

Published to the Go module proxy from one source commit shared with the npm packages and the Python
distribution, tagged `go/v0.1.2`. Workhorse stays a public beta on the `0.x` line.

Requires **schema v1** and Go **1.25** or newer.

**Upgrading from `0.1.0` means you recreate the database.** The clean-install baseline was re-cut
so that schema version 1 installs the corrected statistics functions. A `0.1.0` database still
reports version 1 and passes `assertSchemaCompatible`, yet holds the uncorrected ones, and no
migration carries it forward. Recreate the database, or keep running `0.1.0`.

**`0.1.1` was a stopped train and its number is spent.** Its npm stage failed before it wrote
anything: `npm publish --provenance` is rejected from a runner npm reads as `self-hosted`, which is
how it classifies the Depot runners every job used. Nothing reached npm and the Go tag was never
pushed, so `0.1.1` exists only on PyPI, where the distribution is complete and not defective.
`0.1.2` carries the identical content to all three registries and supersedes it. Nothing on npm
needs deprecating, because nothing was published there.

- Add cursor task browsing through `tasksCursor`, with optional exact totals and backward navigation.
- Read system statistics once per response, sharing the live history tail across dashboard panels.
- Coalesce dashboard refreshes and reuse validated full builds across repository smoke checks.
- Anchor every statistics bucket on UTC, so day and hour boundaries no longer follow the
  database's timezone setting.
- Publish npm packages from a GitHub-hosted runner, which is the only environment npm accepts a
  provenance attestation from.

## 0.1.0 — 2026-09-04

Published through the Go module proxy from one source commit shared with the npm packages and the
Python distribution, tagged `go/v0.1.0`. This is the first version without a prerelease suffix
([ADR 0050](../docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)). The module stays
a public beta on the `0.x` line.

Requires **schema v1** and Go **1.25** or newer.

### Removed

- `AdminJobProgress` is gone. It was field-identical to `JobProgress`, which the worker's
  `HandlerContext` already returns, so `Admin.GetProgress` and `JobSnapshot.Progress` now return
  `*JobProgress`. A caller that named the type replaces the name; the fields are unchanged.
- `dashboard.HandlerOptions.SkipCompatibilityCheck` is gone. It existed for this repository's
  transport tests, whose executor cannot reach PostgreSQL, and those tests now use an unexported
  constructor. Every `dashboard.NewHandler` caller runs the schema compatibility check.
- `dashboard.DashboardJSON`, which this release had already renamed from `dashboard.JSON`, is gone
  entirely. `type DashboardJSON any` named nothing that `any` does not, so the generated bindings
  now spell an arbitrary JSON value `any` in `DashboardCompleteHumanWaitResult.Result`,
  `DashboardSignalTaskResult.Payload`, `SignalTaskInput.Payload`, and
  `CompleteHumanWaitInput.Result`. The field types are identical; only the spelling changed.
  Python keeps its `DashboardJSON`, which is a recursive union Go does not need.
- `dashboard.NormalizePath` is unexported. It had one caller, inside the package.

### Changed

- **`CheckCompatibility` takes the protocol versions the schema declares it serves.** Its signature
  is now `func(*int, int, []int) error`. The check refused any schema newer than the version this
  build was compiled against, which would have turned the first in-place migration into an outage
  for the length of a rolling deployment. A build cannot know which later release stops serving it,
  so the ceiling comes from the database: `workhorse.protocol_version` records the SQL protocol
  versions the installed schema still serves, and a client whose protocol is absent from that list
  refuses with `SchemaTooNew` below the oldest served version and `SchemaTooOld` above the newest.
  An empty declaration enforces nothing. `AssertSchemaCompatible` reads both facts in one statement,
  so its per-call check stays one round trip.
- **Shared names for three parts of the public API.** Go was the odd language out on each one, so
  each moved to the spelling TypeScript and Python already share. `AssertCompatible` is now
  `AssertSchemaCompatible`. `HandlerContext.CreateChild`, `CreateChildren`, and `CreateChildrenAll`
  are now `RunChild`, `RunChildren`, and `RunChildrenAll`. The three `EnqueueNonReplaceableReason`
  constants now carry the enum prefix every other constant group in the package carries:
  `IncompatibleKeyMode`, `NotPending`, and `WindowElapsedPending` are now
  `NonReplaceableIncompatibleKeyMode`, `NonReplaceableNotPending`, and
  `NonReplaceableWindowElapsed`. Every old name stays in the module as a deprecated alias with the
  same behaviour and the same value, so no caller changes on this release. The aliases are removed
  in `1.0.0`.
- **`dashboard` package type names.** Every type generated from a shared `dashboard/v1` wire type
  now carries the `Dashboard` prefix, so the package no longer declares a second `CancelStatus`,
  `SignalDeliveryStatus`, and `HumanWaitCompletionStatus` beside the ones the root package already
  exports. `CancelStatus`, `SendSignalStatus`, `CompleteHumanWaitStatus`, `JSON`,
  `QueueHealthReason`, `QueueHealthReasonCode`, `RetentionPolicyImpact`, and
  `MaintenanceLoopCadences` become `DashboardCancelStatus`, `DashboardSignalDeliveryStatus`,
  `DashboardHumanWaitCompletionStatus`, `DashboardJSON`, `DashboardQueueHealthReason`,
  `DashboardQueueHealthReasonCode`, `DashboardRetentionPolicyImpact`, and
  `DashboardMaintenanceLoopCadences`. The file is generated, so it carries no aliases: a caller
  that names one of the eight updates the name. No request or response payload changes.
- The three entries above and the removals are the exported API changes since `0.1.0-beta.1`. The
  README states the unpinned install command and the schema install step, which the TypeScript CLI
  owns.
- The dashboard backend's run-now action calls the audited `workhorse.run_task_now_v1` instead of
  `workhorse.dashboard_run_task_now_v1`, which is removed from the schema. The action now records
  the authenticated actor, the reason, and the request identity in its `promoted` event, matching
  the TypeScript dashboard server.
- **Dashboard timestamps.** Every timestamp a dashboard mutation returns is now UTC with exactly
  three fractional digits, matching the TypeScript and Python backends. It was `time.RFC3339Nano`,
  which dropped a trailing zero and passed through PostgreSQL's microseconds, so this module
  answered `2026-09-02T14:30:00Z` and `...:00.123456Z` where the other two answer
  `2026-09-02T14:30:00.000Z` and `...:00.123Z`. A client that compares or displays the string sees
  a different value; one that parses it does not.

### Added

- The `dashboard` package serves `redriveTask` and `redriveDeadLetters`, which the shared
  `dashboard/v1` contract added this release. Both reach `Admin.Redrive` and `Admin.RedriveMany`: a
  source the queue does not hold answers 404, and a bulk page reports every result plus the
  continuation cursor the next page resumes from. The host lists both as mutations, so a
  cross-origin or read-only request is refused before dispatch.

### Upgrade notes

- **`CheckCompatibility` callers.** The function takes a third argument, the protocol versions the
  installed schema declares it serves. `AssertSchemaCompatible` reads them for you; a caller that
  invokes `CheckCompatibility` directly passes the list it read, or `nil` to enforce no ceiling,
  which is what an empty declaration means.
- **Schema version.** `0.1.0` stays at schema version 1, but its baseline is not the one the last
  beta installed: `workhorse.valid_tags` was renamed `workhorse.valid_tags_v1` and
  `workhorse.dashboard_run_task_now_v1` was removed. A database installed by any beta reports
  version 1 and passes the compatibility check, yet holds the old function names. You must recreate the database and
  install the new baseline with
  `npx --package @stablemates/workhorse@0.1.0 workhorse schema install`.
  This is the last release that asks for a recreation: from `0.1.0` the schema is frozen as the
  migration baseline, and later releases upgrade a database in place.

## 0.1.0-beta.1 — 2026-09-01

Published through the Go module proxy from commit `dbd5437362930f712157ffcc72c3296e971e4f5a`,
tagged `go/v0.1.0-beta.1`.

### Changed

- The module uses the Apache License, Version 2.0 from the repository root.
  Contributions require the repository `CLA.md`.

### Added

- **The Go worker records what it is.** The schema baseline carries `client_protocol_version`,
  `sdk_language`, and `sdk_version` to `workhorse.worker_registry`, and every registration refresh
  reports `go` with the new exported `workhorse.Version` and the SQL protocol version it speaks.
  The dashboard shows them per worker, and `workhorse schema status --json` counts the live workers
  by protocol so an operator can see whether a protocol is still in use before retiring it. The
  columns are nullable and the older call is retained, so a worker running an earlier release keeps
  registering during a rolling deploy.
- `workhorse.Version` names this module's published version, which the module could not report
  before because it carries no manifest of its own.
- Queue, worker, and administrative APIs implement the Workhorse SQL protocol through pgx,
  `database/sql`, caller-owned transactions, and connection pools.
- The worker supports durable batches, timers, signals, human decisions, child jobs, progress,
  checkpoints, graceful drain, and recovery after a process crash.
- Individual handler panics become recorded attempt failures without stopping the worker. Compiled
  process and external-module coverage verifies graceful signal drain, crash recovery, and the
  public worker API under the race detector.
