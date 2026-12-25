# Python changelog

`stablemates-workhorse` versions and release notes live here because the Python distribution builds
and publishes from its own tag. It carries the version the TypeScript packages, the Go module, and
the Rust crate carry, because every release tag names one commit.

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

Requires **schema v143** and Python **3.12** or newer.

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
- **Termination.** An operator can call `Admin.terminate_task`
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

Requires **schema v134** and Python **3.12** or newer.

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

Requires **schema v134** and Python **3.12** or newer.

### Limit activity chart reads

The dashboard can time out when the activity chart covers many tasks or the database keeps a long history.
Run `workhorse-schema migrate` to apply migration 0139 (schema 138). The chart now matches outcomes
to recent attempts and task types in the selected period. It still finds older rows when necessary.
The SDK still requires schema 134 and SQL protocol 5.

Before migration, [check the grants for custom dashboard roles](../docs/upgrading.md#upgrade-from-140-to-141).

## 1.4.0 — 2026-12-14

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v134** and Python **3.12** or newer.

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
The optional `countAccuracy` field identifies estimates and lower bounds.
Read the named counts instead of `counts.values()`, which can now include a dictionary.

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

Use `send_inbox_signal` to send a signal before or during a wait on a full-tier task.
Set a handler version at enqueue. Pass that exact version on every inbox send.
Give `receive_signal` a stable ID for each signal. A retry returns the same payload
for that ID. A send to a legacy signal wait still requires an open wait.
Migration 0133 adds the inbox. The SDK requires schema version 134 and SQL protocol 5.

### Named child joins

Set a handler version on the parent. A parent without one fails on a named join. Each child
can have its own handler version. It does not inherit the version of the parent.

Sync and async handlers can call `run_child_in`, `run_children_in`, and `run_children_all_in`
to run several child joins in sequence. Pass a join name of 1 to 200 characters first. Each join
needs at least one child. Replay the joins in the same order. Each join can use the same child
names as another join. A parent can have at most 100 children across all joins. Do not mix
named joins and unnamed joins on one parent.

Set `cancel_with_parent` to true for each child that needs a cancellation request from its parent.
A tick delivers the request. Do not change this option on replay.

Migration 0131 adds named joins at schema version 130. Migration 0132 checks the stored rows at
version 131. The SDK requires version 134 or later.
Run `workhorse schema migrate` before you deploy this release.

### Handler versions

Set `handler_version` on a direct enqueue to require an exact version on either tier. Register
`handle_versioned` or use `handle_batch_versioned` for a batch. The worker also accepts tasks without a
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

### Breaking: stricter dashboard requests

The dashboard now refuses a number token longer than 1,000 characters after an optional minus sign.
It also refuses a duplicate key in any request object, including a payload. **Requests that the
host accepted before can now give 400 `BAD_REQUEST`.** Use one key per object member and shorter
numbers. The host does not return JSON parser details.

`DashboardSignalDeliveryStatus` now includes `conflict`. The dashboard already returns this status
when a caller repeats a signal key with a different payload or actor.

### Request cancellation of a child when the parent is canceled

Set `cancel_with_parent` to true on a single child or on each child you select in a set.
By default the child keeps running. A tick delivers the request. A child can finish before
delivery. An active child keeps its lease until it stops or the lease expires.

Migration 0130 adds this policy. The SDK requires schema version 134 and SQL protocol 5.
Run `workhorse schema migrate` before you deploy this release.

### Continue with a new task ID

A single full-tier handler can end with `context.continue_as_new(payload)`.
The source succeeds with JSON null. The successor keeps the handler version and deadline, but starts without the
source history. See [bounded continuation](../docs/architecture/lifecycle.md#bounded-continuation)
for restrictions and cancellation. Migration 0134 adds this option. The SDK requires schema
version 134 and SQL protocol 5. Run `workhorse schema migrate` before rollout.

### A meter cannot stop an import or provider registration

Workhorse makes each instrument on its first value with a meter provider. It does not register
instruments with the OpenTelemetry proxy. Thus a provider that refuses an instrument cannot stop
`import workhorse` or `set_meter_provider`. Only that value is lost. The next value tries again.

### Charge a named budget before a checkpoint operation

Full-tier handlers outside a batch can pass `permit=CheckpointPermit("provider", cost=2)` to
`context.checkpoint`. The default cost is 1. Async handlers await the same call. A stored result
costs nothing. If the budget has too few tokens, Workhorse can suspend the task in the same
attempt. A crash before the save can cause another charge. Use the task ID and checkpoint name
as the idempotency key at the provider.

Use a built-in worker pool for a permit. A custom executor cannot confirm a charge. A missing
budget, a budget without a rate, or a cost above the burst uses the retry policy of the task,
not the worker's `retry_delay_ms`. A task cannot charge its own budget for a new checkpoint.

If a permit decision or the save after a grant reports a stale lease, the worker starts no more
checkpoint operations under that fence, even for calls without a permit.

Migration 0124 adds checkpoint permits. The SDK requires schema version 134.

### Identify a failed task that blocks redrive (SM-2135)

Migration 0119 moves the schema to version 118.
Run `workhorse schema migrate` before you roll out the new processes.
If a new copy needs a task type above 256 UTF-8 bytes, a dry run and execution both refuse the
page. The SDK reports `NameSizeLimitError`
with the source ID. The dashboard returns 400 `BAD_REQUEST` with that ID for a single redrive,
a page, or a dry run through `previewRedriveDeadLetters`. No copy or event on the page remains.
An unchanged retained request still replays its original target. A dry run also reports a conflict
if the actor or reason changed.

### Cooldown for a named budget

Full-tier handlers, including batch handlers, can call `context.cooldown(budget_name, delay_ms)`.
Use 1 through 86,400,000 integer milliseconds. The call returns the `datetime` when refill starts
again, or `None` if the budget does not exist or has no rate limit. Async handlers await the call.

Migration 0118 adds cooldown. Migrations 0120 and 0121 add and validate the cost of a named budget.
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
- The Python SDK raises `NameSizeLimitError` (a `WorkhorseError` and a `ValueError`, with `kind`,
  `actual_bytes`, and `max_bytes`) before any statement. An enqueue, a task group callback or
  member, the queue of a child task, `sync_schedules`, `sync_contracts`, and the `queues` of `Worker` raise it.
  A longer default queue raises it at the first call that uses it.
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

Use `RateLimit.every(interval_ms)` for a queue, a key, or a named budget.
Specify the interval in whole milliseconds. PostgreSQL checks the range at synchronization.
The rate has one token per interval and a burst of one.
A retry needs another token. The interval separates claims, not handler starts or HTTP requests.
No schema change is necessary.

### Set the cost of a task for a named budget

On the full tier, use `EnqueueOptions(budget="vendor", budget_cost=2)` to set a cost of 2.
The cost must be an integer from 1 to 1,000,000 and requires a named budget. The default is 1.
If the cost is 1 or you omit it, the SDK sends the same request as before.

### Schedule catch-up and the dashboard activity chart

- Migration 0116 moves the schema to version 115. Across a daylight-saving gap, `latest` selects
  the greatest due instant, even if its wall-clock time comes earlier.
- Migration 0117 moves the schema to version 116. During a retry or a durable wait, the dashboard
  activity chart now uses the same worker as the task list.

### The worker checks background routines only on tick passes

If the routine interval ends between ticks, the worker offers the routines on the next tick pass.
A failed tick no longer starts the next routine interval. No schema change or upgrade step is necessary.

### The queues reject invalid enqueue results

Before, Python could return `"None"` as a task ID or return too few or too many results.
`Queue` and `AsyncQueue` now require one result per request, with a task ID, a unique ordinal
in range and a valid outcome and reason. They return the results in request order. If a row is
invalid, they raise `RuntimeError` before they log or count any result (SM-2136). This change
needs no schema upgrade.

### The queues record the enqueue counters

`Queue` and `AsyncQueue` now record `workhorse.tasks.enqueue.outcomes`, by queue and outcome, and
`workhorse.tasks.enqueued`, by queue and task type, as TypeScript and the JVM do (SM-2106). Each
enqueue counts, also the members of a task group. The outcomes are `accepted`, `replayed`,
`replaced`, `non_replaceable`, and `coalesced`. The counters record also when the debug log is
off. If the meter raises, that value is lost, and the enqueue keeps its result. For a request with an empty queue name, the counters and the debug record of the outcome now name the default queue, where the task goes. Before, the debug record named an empty queue.

### The worker spans mark an error, and the routine metrics get their own loop label

A trace query on the error status now finds each failed statement in a worker span. If an error
leaves a `workhorse.claim`, `workhorse.complete`, `workhorse.retry`, `workhorse.recovery`, or
`workhorse.maintenance` span, the span gets the error status and one `exception` event (SM-2113,
SM-2117). The event has only `exception.type`, the type name of the error, such as
`OperationalError`, and `exception.escaped`. Before, these spans ended without a mark. The
TypeScript worker marks these spans in the same way.

A claim that a closed claim gate withdraws is not an error, so its span keeps the unset status. The
worker now reads the retry delay before the `workhorse.retry` span starts, as TypeScript does. Thus
an error of the retry delay marks only the handler span.

The maintenance metrics `workhorse.maintenance.runs`, `.rows`, `.duration`, and `.errors` of a
background routine now have a `workhorse.maintenance.loop` value of their own, as in TypeScript
(SM-2112). The value is `background_routines`, or `statistics_rollup` for a `stat_` phase. Before,
each phase had the value `tick`. A dashboard query or an alert that filters on `tick` now counts
only the phases of the tick. If it must also count the routines, add the two new values to the
filter.

### A failing meter no longer changes a worker result

Before, the worker recorded its claim, completion, failure, handler, batch, and heartbeat values
without a guard. If the meter raised at `workhorse.worker.heartbeat.failure`, the heartbeat thread
gave the meter error to each attempt of the round, so a cancel request did not settle the attempt
as canceled. If the meter raised at `workhorse.worker.heartbeat.round_failure`, the heartbeat thread
stopped, and no later round renewed a lease.

Now each of these instrument calls has its own guard, as the maintenance instruments and the late
renewal counter already had. If the meter raises, the worker discards that one value, and the step
keeps its result (SM-2110). The
heartbeat still settles each lease with the status that PostgreSQL returned, and it continues after
a failed round.

### The worker records the maintenance drift and reads the host clock after schedule firing

The worker records the histogram `workhorse.maintenance.drift`, in milliseconds, with the attribute
`workhorse.maintenance.loop`. When a pass starts, it records one value for each due loop: `tick` or
`background_routines`. The value is the time since the cadence marker of the loop minus its
cadence, and zero for an early run. The marker holds the start time of the pass that last offered
the loop. The worker records no value until a loop has a marker, so the first pass of a loop
records no value. The TypeScript, JVM, and .NET
workers record the same histogram (SM-2108).

If the meter fails, the worker discards that one value and the loop continues. Each instrument call
of a maintenance pass now has its own guard, also for the phase, recovery, and schedule
instruments. Thus a failed instrument does not stop the pass or the values of the other
instruments, as in Ruby and the JVM.

The worker now reads the host clock for `workhorse.schedule.lag` after `fire_due_schedules_v2`
returns, not before it sends the statement, as in TypeScript, the JVM, and .NET. Thus if an
occurrence was due before the statement, its lag includes the time of the statement. A value can be
higher than before for the same firing (SM-2118).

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
  `page`. Now it accepts it and sends the `int` to SQL.
- An integer past the double range in a signal payload or a human decision is now `BAD_REQUEST`.
  Before, the host stored it. A smaller integer keeps its exact value.
- The parse refuses an integer token of more than 309 digits before it converts the token. So a
  token of more than 4,300 digits also gets `BAD_REQUEST`.

### A worker writes its log records to standard output as JSON lines

Before, a worker without an OpenTelemetry logger provider discarded its log records, or did not
write them when the OpenTelemetry API was not installed. Now it writes each worker record to
standard output, one JSON object on each line, in the format that each Workhorse SDK writes
([ADR 0131](../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
To write no record, set `WORKHORSE_LOG_LEVEL=off`. A process that writes data to standard output and
also runs a worker must set `WORKHORSE_LOG_LEVEL=off` or set a logger provider.

- `WORKHORSE_LOG_LEVEL` sets the threshold: `debug`, `info`, `warn`, or `off`. The default is
  `info`. The `Worker` and `AsyncWorker` constructors now raise `ValueError` with the message
  `WORKHORSE_LOG_LEVEL must be debug, info, warn, or off` for another value, also when a logger
  provider is set.
- A logger provider from `set_logger_provider` or from `OTEL_PYTHON_LOGGER_PROVIDER` still gets
  each record, and standard output then gets none. A record of a `Queue` or `Admin` object that the
  application calls keeps its route: the provider, or nowhere.
- `import workhorse` no longer loads the provider of `OTEL_PYTHON_LOGGER_PROVIDER`. Before, a
  provider that failed to load made the import fail. Now the first record loads it. If the load
  fails, the worker writes to standard output, and a `Queue` or `Admin` record goes nowhere, for the
  life of the process. A child process of `os.fork` looks up the provider again.
- A child process of `os.fork`, or of `multiprocessing` with the `fork` start method, resets the
  writer and gives the provider lookup a new lock through `os.register_at_fork`. The child keeps a
  provider logger that the parent already got. A `fork` call of the C library that
  skips those hooks is not supported if the child continues to run Python code.
- `workhorse.task.completed` is now a debug record in each channel. A successful task gives one
  info record, `workhorse.task.execution_finished`.
- Each task record of a worker now carries `workhorse.queue.name`. This includes the progress,
  checkpoint, wait, child, heartbeat, expiry, completion, cancellation, and failure records, and
  `workhorse.django.connection_close_failed`.
- A task that a running member adds with `context.task_group.add()` gives its enqueue record to
  the worker: to standard output, or to the provider. Before, the record went only to a provider.
- A failed heartbeat round writes the new warning `workhorse.worker.heartbeat_round_failed`. Each
  worker that has a lease that the failed round did not renew gets one record. When the heartbeat's
  own round deadline ends the round, `error.type` is `timeout`.
- A failed reporter callback writes `workhorse.worker.reporter_failed` to one destination, and no
  longer writes to the `workhorse.worker` logger of `logging`. The body names the reporter with its
  shared value, such as `Workhorse worker registration_error reporter failed`.

### The demo worker example writes its records to standard output

The demo worker example `examples/demo_worker.py` in the source distribution no longer writes the
log file `logs/<environment>/<service>.ndjson`, and no longer reads `WORKHORSE_DEMO_LOG_DIRECTORY`,
`WORKHORSE_DEMO_LOG_MAX_BYTES`, or `WORKHORSE_DEMO_LOG_ARCHIVES`. It sets no OpenTelemetry logger
provider, so the worker writes each worker record to standard output as one JSON line
([ADR 0131](../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
The example is not part of the API of the distribution.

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

Requires **schema v112** and Python **3.12** or newer.

### Upgrade from 1.2.x to 1.3.0

**Migrate the schema before any 1.3.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.3.0 packages. Migration 0113 moves the schema from version
111 to version **112**, and the SDK compatibility floor rises from **110** to **112**, so the
compatibility check refuses a schema below version 112. A 1.2.x process keeps working on schema 112,
so the upgrade is a rolling deployment.
The `workhorse-schema migrate` command of this release applies the same steps without Node.js.

[The upgrade notes](../docs/upgrading.md#upgrade-from-12x-to-130) give each migration and step.

### Give a task group a name

Before, a task group had only an ID. Now `Queue.create_task_group(name=...)` and
`Queue.task_group(name=...)` give the new group a name. `AsyncQueue` has the same keyword. The name
is a label for a person, for example `nightly import 2026-12-09`. It is not unique, and no call
changes it. Workhorse trims space characters from the name. The trimmed name must have 1 to 200
characters, or the create call fails and creates no group. A name that is not a string raises
`TypeError` before the statement. The SDK does not trim or check the length of the name, so each
SDK rejects the same names.

`TaskGroup.name` holds the name, or `None` for a group that has no name. Each call that returns a
group gives the name: `get_task_group`, `seal_task_group`, `find_task_group`, the create calls,
`Admin.get_task_group`, `Admin.cancel_task_group`, and `ctx.task_group.get()` in a handler.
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

Requires **schema v110** and Python **3.12** or newer.

### Upgrade from 1.1.x to 1.2.0

**Migrate the schema before any 1.2.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.2.0 packages. Migrations 0111 and 0112 move the schema from
version 109 to version **111**, and the SDK compatibility floor rises from **109** to **110**, so
the compatibility check refuses a schema below version 110. A 1.1.x process keeps working on schema
111, so the upgrade is a rolling deployment.
The `workhorse-schema migrate` command of this release applies the same steps without Node.js.

[The upgrade notes](../docs/upgrading.md#upgrade-from-11x-to-120) give each migration and step.

### Fixes from the release review

- `workhorse.django.enqueue()` outside `transaction.atomic()` refuses a connection with an open
  transaction that Django does not manage, for example one that a cursor began with `BEGIN`. Before,
  it reported `accepted` for a task that the caller's rollback then removed. The refusal raises
  `TransactionManagementError` and leaves the caller's transaction open.
- `workhorse.django.enqueue()` outside an atomic block runs Django's `CONN_HEALTH_CHECKS` check and
  replaces a connection that PostgreSQL closed, as a Django cursor does. It checks autocommit again
  on the replacement, which takes the `AUTOCOMMIT` setting of the alias. A failed enqueue marks the
  connection, so Django checks it at the end of the request. The enqueue that failed is not sent
  again. An open transaction is refused before the health check, so the check cannot close it.
- With a `psycopg_pool.ConnectionPool`, `DashboardHost` calls `enqueue_test` and
  `set_schedule_paused` after it returns its connection to the pool. A callback can now borrow from
  the same pool. Before, a pool with one connection made the callback wait for the connection that
  its own request held, and the request failed. With one connection or a factory, the callbacks
  still run one at a time while the host holds the connection.
- `install_schema`, `migrate_schema`, and `workhorse-schema` open their session with
  `client_encoding=UTF8`, whatever the URL sets. A caller connection whose client encoding cannot
  hold the text of the scripts, such as `LATIN1`, is refused before any step. Another Unicode
  encoding, such as `GB18030`, still works. Before, a `LATIN1` session failed on the first script
  with text outside ASCII, and an upgrade could stop between two steps.
- The README now says that Psycopg's own `DEBUG` log records a connection attempt before Workhorse
  sees its error, and that record can quote the password.

### Let the dashboard host recover from a lost connection

Before, `workhorse.dashboard.DashboardHost` took one Psycopg connection. If PostgreSQL closed that
connection, for example after a restart or an idle timeout, each later request failed until the
application made a new host. Now the first argument can also be a connection factory or a
`psycopg_pool.ConnectionPool`. A connection factory is a callable with no arguments that returns a
new connection with `autocommit=True`.

- With a factory, the host opens the connection when a request first needs it. If a procedure ends
  with the connection closed, broken, or inside a transaction, the host closes it. The next request
  gets a new connection from the factory.
- The host calls a factory while it holds its lock. Another dashboard request waits for the lock
  at most `statement_timeout_ms`, and then fails without its procedure. The compatibility check
  answers the fixed `503`, and a procedure answers `500`. The page and its assets do not wait for
  the factory, because they read no database.
- The request that calls the factory waits until the factory returns. Thus a factory must bound
  its connect time, for example with `connect_timeout=5`. With a pool, the `timeout` of the pool
  bounds the wait for a connection.
- With a factory, the host checks schema compatibility on each new connection before a procedure
  uses it, because a factory can connect to a different database. With a pool or one connection,
  the host checks one time, as before.
- With a pool, the host borrows one connection for each procedure and each compatibility check,
  and returns it to the pool on every path. Procedures of different requests can run at the same
  time.
- If a factory or a pool gives a connection without `autocommit=True`, or one that is not idle,
  for example after `BEGIN`, the host does not use it. The host checks a kept factory connection
  again on each request. The request fails, and the log records the error. Thus a mutation cannot
  answer 200 inside a transaction that then rolls back.
- If a procedure returns and leaves its factory or pool connection without `autocommit=True`, or
  not idle, for example after it sends `BEGIN`, the request fails with `500`. The host closes the
  connection, so the open transaction does not commit, and the log records the error. A procedure
  error stays the error of the request.
- With a factory, the host does not use a cached health document from an earlier connection. Thus
  `queues`, `humanWaits`, `settings`, and `system` show the figures of the current database.
- The host never sends a procedure again after it loses a connection. The request that finds the
  lost connection fails with the existing answer, and only the next request uses a new connection.
- A single connection works as before. The host does not replace it.

### The worker warns about a late heartbeat renewal

A worker container can get too little CPU, for example during a deploy. Then its heartbeat rounds
run late, and a lease can expire while its task still runs. Before this change, the operator saw
the problem only in the `lease_expired` attempts. A renewal that PostgreSQL accepted late left no
record (SM-2103).

Now the worker reports a late renewal. A renewal is late when PostgreSQL accepts it and the local
lease window before it had less than one heartbeat interval (`heartbeat_ms`) left when the answer
arrived. For each heartbeat round with a late renewal, the worker writes one warning,
`workhorse.worker.heartbeat_late`. The record carries `workhorse.worker.id`, `workhorse.task.count`,
the smallest remaining time in `workhorse.heartbeat.margin_ms`, and the threshold in
`workhorse.heartbeat.interval_ms`.

The worker also counts each late renewal in the new counter
`workhorse.worker.heartbeat.late_renewal`, with the unit `{renewal}` and no attributes. The worker
measures both times on its monotonic clock. Every SDK uses the same names and the same rule. The new
log event and the new instrument are additions.

### Set a default retry policy for a queue

Before, each task carried its own retry policy, and a task without one used the default of each
path. Now `Admin.set_queue_retry_policy(queue_name, policy, audit)` sets a default retry policy for
a queue, and `Admin.get_queue_retry_policy(queue_name)` reads it. An enqueue copies the default into
each task of the queue that has no retry policy of its own. A later change of the default does not
change a task that Workhorse accepted before it. A `None` policy clears the default. `AsyncAdmin`
has the same two calls. PostgreSQL checks the policy. An empty queue name is rejected before the
statement.

Run the setter in its own transaction, as each queue administration call. A transaction that
composes it with another queue administration call or with an enqueue can end with SQLSTATE
`40P01`.

### The retry after an execution timeout does not change

A task without a retry policy still retries at once after an execution timeout, and the new attempt
can run while the handler of the timed-out attempt still runs. To delay that retry, give the task a
retry policy, or set a default retry policy for its queue.
[ADR 0130](../docs/decisions/0130-add-a-default-retry-policy-for-each-queue.md)
gives the reasons.

### Install and migrate the schema without Node.js

Before, a Python deployment ran `npx --package @stablemates/workhorse workhorse schema install` or
`workhorse schema migrate`, so the machine of the deployment step needed Node.js. Now the package
installs the `workhorse-schema` command. `python -m workhorse.schema` runs the same command. The
command reads the database URL from `--database-url`, then `WORKHORSE_DATABASE_URL`, then
`DATABASE_URL`.

`workhorse-schema install` and `workhorse-schema migrate` give the report lines, the refusal
sentences, the usage errors, and the exit codes of the two Node.js commands. The command prints no
stack trace. Two outputs are not the same as those of Node.js, because each can disclose the
password. If the command cannot open a connection, it prints a fixed sentence. It never prints the
text of the driver, because that text can quote the database URL. For a refused connection, the
sentence can name the numeric address and the port. The address has no IPv6 zone, for example
`fe80::1` for `fe80::1%eno1`, because libpq writes the zone as the URL gives it. A usage error never
repeats the value of an argument, because the argument can be a database URL.

The new module `workhorse.schema` gives `install_schema(database)` and
`migrate_schema(database, *, lock_timeout_ms=None)`. Each function takes a connection string, or a
Psycopg connection in autocommit mode outside a transaction. `migrate_schema` returns a
`SchemaMigration` with the start version, the finished version, and the contract step that the run
stopped before. A refusal raises `SchemaError`, and a failed step raises `SchemaMigrationStepError`
with the PostgreSQL error as its cause.

If a function cannot open a connection from a connection string, it raises
`SchemaConnectionError`, a subclass of `SchemaError`. Its message is the fixed sentence of the
command, without the URL. Its `driver_error` attribute holds the error of Psycopg. That error is
not the cause or the context of `SchemaConnectionError`, so a traceback does not show its text.

The command reads `sslmode` as libpq does. With `prefer`, the default, and with `require`, libpq
verifies the certificate chain only if a root certificate file exists: the `sslrootcert` file, or
`~/.postgresql/root.crt`. With libpq 16 or later, `sslrootcert=system` uses the root certificates
of the system. The Node.js CLI reads `require` as `verify-full`. Thus if the connection
uses TLS and libpq did not verify the server certificate, the command writes one line on standard
error before its other output:

```text
Warning: The connection to PostgreSQL uses TLS, but the command does not verify the server certificate. Set sslmode=verify-full in the database URL to verify it.
```

The exit code does not change. A connection without TLS, a connection with `verify-ca` or
`verify-full`, and a connection that did not open give no warning. The Go and Rust commands write
the same line. The functions of `workhorse.schema` write no warning.

The runner sends the queries of the schema plan that the package holds, `workhorse/schema-plan.json`
([ADR 0128](../docs/decisions/0128-drive-sdk-schema-runners-from-a-pre-rendered-schema-plan.md)).
It applies no contract step. `workhorse schema status` and `workhorse schema contract` stay in the
Node.js CLI.

### Enqueue from Django with or without an atomic block

Before, `workhorse.django.enqueue_in_atomic()` was the only Django helper. Outside
`transaction.atomic(using=alias)` it raised `TransactionManagementError`, so code with no business
write had to open an atomic block only to enqueue. The new `workhorse.django.enqueue(task_type,
payload, *, using="default", options=None)` returns an `EnqueueResult`. Inside
`transaction.atomic(using=alias)`, it does the same checks as `enqueue_in_atomic()`, and the task
commits or rolls back with the block. Outside an atomic block, it enqueues in autocommit on the
connection of the alias, and the task commits at once. If autocommit is off without an atomic
block, it raises `TransactionManagementError`. `enqueue_in_atomic()` does not change. Use it when a
task must not commit without its business write
([ADR 0129](../docs/decisions/0129-recommend-adaptive-django-enqueue-and-support-django-5-2.md)).

`WorkhorseTaskBackend` has the new `REQUIRE_ATOMIC` option. The default `True` keeps the behaviour of
earlier releases. With `False`, `.enqueue()` uses `workhorse.django.enqueue()`, so a submission
outside an atomic block commits at once. A value that is not `True` or `False` raises
`ImproperlyConfigured`.

### Use the Django enqueue helpers on Django 5.2

The `django` extra now allows `django>=5.2.8,<6.2`. Before, it allowed only Django 6.1, because
`workhorse.django` imported `django.tasks` when it loaded. Now the module imports `django.tasks` only
when a caller gets `WorkhorseTaskBackend`. Thus `enqueue()` and `enqueue_in_atomic()` work on Django
5.2 LTS. Django 5.2.8 is the first 5.2 release that supports Python 3.14. The Django Tasks backend
still needs Django 6.1. With an earlier Django, getting `WorkhorseTaskBackend` raises
`ImproperlyConfigured`. CI runs the enqueue tests with Django 5.2, with Django 6.0, and with the locked Django 6.1.

### Close the Django connections of each Django Tasks task

The worker of `WorkhorseTaskBackend` runs each task on a thread that ends with the task. Before, the
Django connections that a task opened stayed open after the task. With `CONN_MAX_AGE` above 0 or
`None`, each such connection stayed open until garbage collection, and it was never used again.
Now the worker closes the Django connections of the thread after each task, also when the task
fails. A connection from a Django connection pool goes back to the pool. If the close of one
database alias raises an error, the worker writes a `workhorse.django.connection_close_failed`
warning and closes the other aliases. The outcome and the error of the task do not change.

## 1.1.0 — 2026-12-05

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v109** and Python **3.12** or newer.

### Upgrade from 1.0.x to 1.1.0

**Migrate the schema before any 1.1.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.1.0 packages. Migrations 0108, 0109, and 0110 move the
schema from version 106 to version **109**, and the SDK compatibility floor rises from **99** to
**109**. A 1.0.x process keeps working on schema 109, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-10x-to-110) give each migration and step.

### A worker claims only the task types that it has a handler for

Before, a claim had no task-type filter. A higher-priority task without a handler thus came first
in each claim, and the worker released it again and again. The lower-priority tasks that the worker
can run waited behind it. Now `Worker` and `AsyncWorker` name the task types of their single and
batch handlers in each claim. The full-tier claim calls `claim_many_v2`, and the fast-tier claim
calls `complete_many_and_claim_v2`. The worker reads the types at each claim, so a handler that you
register later takes part in the next claim. A worker does not claim a task of another type, so it
does not release that task. The release of [ADR
0126](../docs/decisions/0126-claim-past-the-tasks-that-no-handler-serves-before-the-release-wait.md)
stays for a task that a claim without the filter returns. Migration 0110 adds the two functions and
moves the schema to version 109. The SDK compatibility floor rises from **99** to **109** (SM-2085).

### Startup grace period before `workhorse.worker.polling_only`

A continuous worker with a notification subscription now waits 5,000 ms for `LISTEN` to connect
before it logs `workhorse.worker.polling_only`. If a connected listener drops later, the worker
logs the warning at once for that disconnect (SM-1835).

### A failed reconciliation after the shutdown abort is logged

A handler can return a value after the shutdown abort. If PostgreSQL refuses the completion, the
worker reconciles the refusal through `expire_owned_telemetry_v1` and `acknowledge_cancel_v1`. If a
statement of that reconciliation failed, the run ended with the error, but the worker wrote no log
record. Now the worker writes `workhorse.worker.shutdown_settlement_failed` with the task identity,
the worker identity, and `error.type` first, as after a failed completion. The run still ends with
the error, and lease recovery settles the task. A lost lease (`StaleLeaseError`) still writes no
record (SM-2087).

### Worker, driver, and WSGI dashboard host fixes

- Settle heartbeat rejections off the shared heartbeat thread and unregister stale, canceled, or
  expired leases immediately (#1346).
- Fix `handle_batch` linger races, closed fast-tier claim gates, conflicting overlapping wait
  detection, and `AsyncWorker` coroutine dispatch (#1346).
- Fix `AsyncAdmin.from_asyncpg` cursor timestamp parsing and `AsyncpgExecutor` double JSON decoding,
  cache schema compatibility checks across queue calls, and reject non-finite numbers in child,
  schedule, and contract inputs (#1346).
- The WSGI dashboard host adds queue mutation capability flags (`canPause`, `canPurge`,
  `canSetTier`, `canSetHistory`) (SM-1610), enforces request depth and cross-field validation rules,
  returns 401 when `authorize` returns `None`, adds `Allow: POST` on 405 responses, and passes the
  cached queue health snapshot to `queues`, `settings`, and `system` reads (#1346).

## 1.0.0 — 2026-11-25

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99** and Python **3.12** or newer.

1.0.0 is the first stable release. It changes the promise of the release, not the code. The Python
distribution has no API or behaviour changes in 1.0.0. The only change to the software is a label:
the WSGI dashboard no longer shows the "Public beta" badge beside the version.

The README of the distribution no longer carries a release notice. [What SemVer
governs](../docs/versioning.md) states the promise of the stable line ([ADR
0127](../docs/decisions/0127-remove-the-stability-notice-from-the-readmes.md)).

The classifier is now `Development Status :: 5 - Production/Stable`, and the description no longer
names the public beta.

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

Requires **schema v99** and Python **3.12** or newer.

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
  error status with the type `StaleLeaseError`. A handler error keeps the error status.
- `workhorse.tasks.retried`. The Python count does not change. The TypeScript worker now also counts
  a retry that an attempt timeout schedules after a refused completion.
- The redrive and cancellation counts. The admin now counts `workhorse.tasks.redrive`, and the queue
  now counts `workhorse.tasks.cancellation`. Before, the Python SDK counted neither.
- `workhorse.handler.executions`. An attempt without an outcome is no longer counted with the
  outcome `unknown`.
- Log events. The SDK now writes the TypeScript log events, such as the enqueue events at debug.
  `workhorse.worker.registered` comes only when the registration changes, and `Worker.run_once` no
  longer writes `workhorse.worker.started` and `workhorse.worker.stopped`.

**The .NET log records use new keys.** This is a breaking change for each query of .NET log records.
Each record of the .NET `Workhorse` package now carries its values under the `workhorse.*` keys of
the TypeScript record and under `error.type`. Before, it carried them under the names of its log
template, such as `WorkerId` and `ErrorType`. A query that reads a template name finds no .NET
record after the upgrade. [`dotnet/CHANGELOG.md`](../dotnet/CHANGELOG.md) gives each old and new
key. A query that reads only Python records does not change for this reason.

**Fast-tier dispatch changes for a worker with a concurrency of 5 or more.** ADR 0076 changes two
rules for the worker of each SDK (SM-1833). At a concurrency of 5 or more, the refill batch is 2 or
more. Rule 13: while a plain claim is in flight, a fused completion below the refill batch now
claims the slot of its own task. Before, it claimed 0 tasks, and the worker could stay in plain
claims. Rule 17: a worker with more than one queue skips one fused refill when another queue had no
claim for one fairness interval. The interval is `poll_ms`, but at least 250 ms. Thus the number of
plain claims and of fused claims for each completion changes, and a claim rate on a dashboard can
move. A worker with more than one queue now claims from its other queues during a fast-tier backlog.

[The upgrade notes](../docs/upgrading.md#upgrade-from-016x-to-0170) give each step.

### A lost lease after the shutdown abort is not a failed settlement

The shutdown abort ends a handler, and the worker releases its task. PostgreSQL answers with a lost
lease, for example because it refused the acknowledgement of a `cancel_requested` answer. The worker
logged `workhorse.worker.shutdown_settlement_failed`, although no write failed, and the attempt
had no outcome. The worker now writes no record for a lost lease, and the attempt reports
`lease_expired`, as after the release of a task without a handler (SM-2074). A release that fails
for another reason still writes the record and ends the run.

### A handler that raises after a suspension gets the swallowed signal warning

A handler catches the suspension of a durable call and raises another error. The task still
suspends. The Go, Rust, Ruby, JVM, and .NET workers then warned with
`workhorse.handler.signal_swallowed`, and the Python worker wrote nothing. The worker now writes
the warning in this case too, with the attributes of the return case. The record holds no part of
the raised error (SM-2066).

### A worker reaches a task that it can run behind tasks that it cannot run

A worker with one slot claimed a ready task that it had no handler for. It released the task and
waited one poll interval before it claimed again. Each release put the task behind the other ready
tasks, but the worker waited again for each such task. Thus a task behind four such tasks waited
about 20 s with the default poll interval (SM-1905).

The worker now claims again at once after a claim that released every task, in `Worker.run()` and
`AsyncWorker.run()`. This release run ends at a claim that gets back a task that the run released,
at its tenth claim, or at a claim that returns no task. Then the worker starts the release wait, as
before. All seven SDKs do the same (ADR 0126).

- A worker that has no handler for its only ready task now releases that task at most twice in each
  poll interval, not once. With one slot, the second claim gets the task back and ends the run.
- `run_once()` does not change.
- A task without a handler at a higher priority still keeps the worker from the lower-priority
  tasks, because the release keeps the priority. SM-2085 records the schema change for this case.

### A busy fast-tier queue no longer keeps the worker from its other queues

While one fast-tier queue had a backlog, the fused refill of each completion kept every slot. Thus
the worker did not claim from its other queues until the backlog ended. Now, if another queue had no
claim for one fairness interval, the next fast-tier completion claims no task, and the next plain
claim continues the queue rotation. The fairness interval is `poll_ms`, but at least 250 ms. A
worker with one queue does not skip a refill (ADR 0076 rule 17, SM-1676, SM-1833).

A fused completion also no longer claims with limit 0 while a plain claim for its cohort is in
flight. At a concurrency of 5 or more, its slot then waited for the next plain claim, and after one
free slot the worker could stay in plain claims. Now the completion always refills the slot of its
own task. The change needs no migration.

### A lost lease is not an error of the handler span

A heartbeat delivers a cancellation, and PostgreSQL then refuses `acknowledge_cancel_v1`. Or the
lease is lost while no handler error came first. The worker gave the `workhorse.handler` span the
error status with the type `StaleLeaseError`. A lost lease alone now gives the span no error status
and no exception event, as in TypeScript and .NET.

A handler error keeps the error status, also when PostgreSQL then reports a lost lease. Before,
the span then named `StaleLeaseError`, not the error of the handler. A failed statement also keeps
the error status. As in TypeScript, the span records the handler error first and the error of a
failed `fail_v1` second. Before, the order was the reverse.

### The handler records and span match TypeScript

- For one attempt, the worker now writes `workhorse.task.execution_finished` before
  `workhorse.handler.finished`, as the TypeScript, Go, Rust, JVM, and .NET workers do. Before, it
  wrote `workhorse.handler.finished` first.
- A heartbeat delivers a cancellation, and `acknowledge_cancel_v1` then fails or PostgreSQL refuses
  it. The worker settled nothing, and lease recovery settles the task later. The
  `workhorse.handler` span kept the outcome `canceled`, while `workhorse.handler.duration` recorded
  `unknown`. The span now gets `canceled` only after PostgreSQL accepts the acknowledgement. A
  failed acknowledgement gives the span the outcome `unknown`, and a refused one gives it `stale`.
  The handler metrics do not change.

### The admin counts each redrive result

An operator charts `workhorse.tasks.redrive` by `workhorse.redrive.status`. The chart shows how many
dead letters a redrive sends back to work. TypeScript counts each result of a single redrive and
each row of a bulk redrive, also of a dry run. Its dashboard calls the admin. The Python SDK counted
none, so the chart showed only TypeScript redrives. `Admin.redrive`, `Admin.redrive_many`, their
`AsyncAdmin` methods, and a dashboard redrive now count each result once. The name, unit,
description, and status values are those of TypeScript. A bulk redrive adds each status once, with
the number of its rows. As in TypeScript, the admin counts the raw status before it checks the
result. Thus a status of a newer protocol is also counted. If the meter fails, the count is lost and
the redrive result does not change.

### The queue counts each cancellation request

An operator charts `workhorse.tasks.cancellation` by `workhorse.cancellation.status` to see how many
cancellation requests stop a task. TypeScript counts each `cancel_v1` result, and its dashboard
calls the queue. The Python SDK counted none, so the chart showed only TypeScript requests.
`Queue.cancel`, `AsyncQueue.cancel`, and a cancel from the dashboard now count each result once, with the same name, unit, description, and status values as
TypeScript. A task group cancel does not count its member tasks, as in TypeScript. If the meter
fails, the count is lost and the cancel result does not change.

### An attempt without an outcome is not an execution

An attempt whose settlement fails has no outcome. The TypeScript worker records its
`workhorse.handler.duration` with the outcome `unknown`, and `workhorse.handler.executions` does not
count it. The Python worker counted it as an execution with the outcome `unknown`, so a dashboard of
the execution count showed an outcome that the documented list does not have. The worker now
counts no execution for such an attempt. The duration and `workhorse.handler.runtime` stay.

### A logger failure no longer changes an operation result

A log record observes an operation, so it must not change the operation. Before this change, an
OpenTelemetry logger that raised in `emit` replaced the result of the operation with that error.
For example, `Queue.cancel` committed the cancel and then raised. `emit_log` now stops the error,
and the record is lost.

- The queue now checks `Logger.enabled` before it builds the attributes of a record. A disabled
  logger costs no work.
- `Worker.run_once` no longer writes `workhorse.worker.started` and `workhorse.worker.stopped`. A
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
- `Worker.run` now writes `workhorse.worker.started` first, before the readiness check and before the
  first `workhorse.worker.registered`, as in TypeScript. A run that fails its readiness check thus
  has a start record.

### The worker log records match the TypeScript records

A worker log record must be the same in each SDK, so that one alert reads the workers of all seven
SDKs. An audit compared each Python record with the TypeScript record.

- `workhorse.worker.registration_failed` and the remote `workhorse.worker.paused` and
  `workhorse.worker.resumed` records now carry `workhorse.worker.queues`.
- The worker now writes `workhorse.maintenance.completed` for each phase of the background
  routines that changes rows or returns an error, with the operation `background_routines`. The
  record no longer carries `error.type` `PostgreSQLError`.
- The body of `workhorse.handler.signal_swallowed` is now `Task handler swallowed its abort signal`.
- The dashboard now writes `workhorse.task.cancellation_processed`,
  `workhorse.task.signal_processed`, and `workhorse.task.human_wait_processed` for its actions, as
  the queue does.

### The worker writes the log events of the TypeScript worker

The Python SDK now writes these log events with the name, severity, body, and attributes of the
TypeScript SDK:

- `Queue` and `AsyncQueue`: `workhorse.task.enqueued`, `workhorse.task.enqueue_replayed`,
  `workhorse.task.debounced`, `workhorse.task.debounce_rejected`, and `workhorse.task.throttled`
  for each enqueue result. A task group writes them for its member tasks only.
- `Queue` and `AsyncQueue`: `workhorse.task.cancellation_processed`,
  `workhorse.task.signal_processed`, `workhorse.task.human_wait_processed`, and
  `workhorse.schedules.synchronized`.
- `Admin` and `AsyncAdmin`: `workhorse.queue.paused`, `workhorse.queue.resumed`,
  `workhorse.queue.tier_set`, `workhorse.queue.purged`, `workhorse.task.redrive_processed`, and
  `workhorse.tasks.redrive_processed`. If `set_worker_paused` finds the worker, it writes
  `workhorse.worker.paused` or `workhorse.worker.resumed`.
- `Worker` and `AsyncWorker`: `workhorse.worker.deregistered` when a run removes its registry row,
  and `workhorse.worker.polling_only` when a run has no notification listener.

`workhorse.worker.registered` no longer occurs at each registration refresh. The worker writes it
after the first registration of a run, and when the active slots, the draining state, or the pause
state changes. Its body is now "Worker registration changed", and it also has the
`workhorse.worker.queues` and `workhorse.worker.concurrency` attributes. The records contain no
payloads, results, error messages, or idempotency keys.

The Python SDK has no `promote` or `prune_worker_registry` method, so it does not write
`workhorse.tasks.promoted` or `workhorse.worker_registry.pruned`.

## 0.16.0 — 2026-11-22

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99** and Python **3.12** or newer.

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

### The README names the libpq need

The package brings Psycopg, which loads libpq from the host. `README.md` now says that a host
without libpq, for example a slim container image, must also install `psycopg[binary]` (SM-2059).
The code does not change.

## 0.15.0 — 2026-11-21

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99** and Python **3.12** or newer.

### Upgrade steps

**Migrate the schema, then roll out the new processes.** Run `workhorse schema migrate`. Migration
0106 moves the schema from version 104 to version **105**. It replaces two function bodies and changes
no stored rows. The SDK compatibility floor stays at **99**, so a 0.14 process keeps working on
version 105, and the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-014x-to-0150) give each step.

### A worker process exits with code 0 when every handler stops at the shutdown abort

At the end of the shutdown grace, `run_worker_process` cancels each handler that still runs, waits
0.25 s, and always called `force_exit(1)`. A worker with long tasks thus reported a failed exit at
almost every deploy, also when each handler stopped at the cancellation and gave its task back
(SM-2073).

If a signal started the shutdown and the worker run ends without an error in that window, the runner
now calls `force_exit(0)`. A handler that does not return, a run that ends with an error, or a
shutdown that a fatal worker error started still calls `force_exit(1)`. A second signal keeps code
130 or 143. The TypeScript, Ruby, Go, Rust, JVM, and .NET SDKs report the same stop as clean. ADR
0125 records the decision.

A completion or release write that fails after the shutdown abort now makes `Worker.run()` raise
that error, after the worker logs `workhorse.worker.shutdown_settlement_failed`. Before, the worker
only logged it. `run_worker_process` then calls `force_exit(1)`. Every other SDK reports the error
the same way. Lease recovery still settles the task.

Upgrade: a supervisor or alert that treats exit code 1 after a deploy as expected sees code 0 for a
clean stop. No configuration changes.

### Cleanup no longer reads the whole key and dependency tables

Under a generic plan, `prune_enqueue_idempotency_v1` and `prune_released_dependencies_v1` read the
whole `enqueue_idempotency` or `task_dependency` table to delete the rows of one pass (issue 1263).
They now delete the rows that they locked by their `ctid`. The result does not change, and this SDK
does not change. Migration 0106 moves the schema to version 105, and the floor stays 99.

## 0.14.0 — 2026-11-13

There is no 0.13.0. A task queue does not tempt fate.

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99** and Python **3.12** or newer.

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

1. The six numbered retry policy types of `workhorse.dashboard_v1` take the name of their `type`
   value. See "Breaking: the dashboard retry policy types are named from their type".
2. An enqueue raises `ValueError` for a payload key that is not a `str`. See "An enqueue refuses a
   key that is not a string and a non-finite number".

### Behavior changes

These changes can make code that worked on 0.12 act differently:

1. Each read of the embedded dashboard has a statement timeout of 15,000 ms by default. See "The
   embedded dashboard bounds each read and drops undeclared input keys".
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

### A stop after the handler returned no longer releases its failed task

`run_worker_process` cancels the handlers at the end of its shutdown grace. If the cancellation
came after a handler returned, the worker read it while it settled the attempt. Thus a failure of
the handler's own, or a result that the task could not store, returned the task to its queue
without an attempt. The worker now records the cancellation state when the handler returns. A batch
member records it when the batch callback returns. Only a failure after the cancellation releases
the task (SM-1933, ADR 0117).

### Queue purge, tier read, queue name, and claim lease use their locks

Migration 0094 (`0094-purge-locked-tasks-lock-stale-tiers-and-start-leases-after-locks.sql`) moves
the schema to version 93. A queue purge removes only the tasks that it locked, so a task that a
producer commits during the purge stays and its worker can complete it. An enqueue at repeatable
read or serializable fails with SQLSTATE `40001` after a newer tier change, and a tier change
outside read committed fails with SQLSTATE `0A000`. An enqueue to a queue name above 256 UTF-8
bytes now fails, and schedule synchronization refuses such a name. A stored schedule with such a
name no longer fires. A claim computes its lease from a clock sample taken after
its row locks. The migration does not raise the SDK compatibility floor.

### A timer sleep stops the handler after a stale heartbeat

A handler called `context.sleep` or `context.sleep_until`. PostgreSQL parked the task, but a
heartbeat round answered `stale` before the worker read the `scheduled` answer. The worker then
gave the lease loss to its outcome arbiter, and the sleep returned. Thus the code after the sleep
ran at once, before the wake time. Now each `scheduled` answer stops the handler at the wait,
whatever outcome won while the request was in flight. A `stale` expiry answer and the end of the
local lease window have the same result (SM-1929).

### A failed expiry request keeps the handler running

A task reached its deadline or its execution timeout, and the Python worker asked PostgreSQL to
expire the attempt. If that request failed, for example during a failover, the worker cancelled the
handler, wrote nothing for the attempt, and ended its run with the error. Now a failed request does
not confirm the expiry. The worker logs `workhorse.worker.expiration_request_failed` at warning
level, keeps the handler running, and asks again with the backoff that it uses for `not_due`. A
request that fails after a heartbeat round reports the expiry no longer cancels the other leases of
that round. The lease watchdog still ends an attempt that nobody renews (SM-1934).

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

### An enqueue refuses a key that is not a string and a non-finite number

An enqueue encoded its payload with `json.dumps`, which turned a key that is not a `str` into a
string. Thus `{1: "a", "1": "b"}` reached PostgreSQL with two equal keys, and `jsonb` kept only
`"b"`. A `NaN` or infinite `float` went out as a bare token, and PostgreSQL refused the statement
and aborted the transaction of the caller. The enqueue now raises `ValueError` before any
statement, also before the compatibility query of a new client. The error names the task type and the path of the value. A payload with such a key
was accepted before and now fails (SM-1989).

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
ran with no time bound on the one connection of the `DashboardHost`, so each other dashboard request
waited for it. Now the host runs each read in its own read-only transaction with a
transaction-local `statement_timeout`. The default is 15,000 ms, and the new `statement_timeout_ms`
argument changes it. A read that PostgreSQL cancels answers the `TIMEOUT` RPC error with the
status 408. The bound applies only when the host owns the transaction. If the caller has a
transaction open on the connection when a read starts, or psycopg does not report its state, the
read runs directly with no bound, and the host commits nothing and rolls nothing back. The host runs one procedure at a
time on the connection.

The host also drops each input key that the `dashboard/v1` contract does not declare, as the
TypeScript host does. Thus a `system` request with a `health` key gets a new health snapshot. The
pattern check now matches as the TypeScript host does: a value with a final line feed or a
non-ASCII digit fails with 400, not 500 (SM-1966, SM-2000, SM-1997).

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
and stores the target as sent. A different millisecond still answers `conflict`. The Python
SDK sends a `datetime` with its microseconds (SM-1945).

A signal to a task that failed, completed, or was canceled before it declared the wait answered
`not_waiting` and recorded a `signal_rejected` event each time. A sender that tried again had no
end condition, and the events kept the task out of terminal cleanup. The SDK now calls
`send_signal_v2`. For a terminal task with no wait of that name, it answers `stale` and records no
event. A live task that has not reached the wait still answers `not_waiting` (SM-1946).

A task holds one child set. A handler that asked for a second set got `ChildConflictError`, which says
that the handler code changed. The SDK now calls `create_children_v2`, which answers
`limit_exceeded` for a second set in the activation that created or joined the first set. The SDK
raises `ChildLimitExceededError`, and the worker still fails the task with no retry. A second, different `run_children` call in one activation raised `ChildConflictError` before any statement. It now raises the same limit error. A changed set
from another activation still raises the conflict error. The other child limit refusals now end the task too, as
a later entry states (SM-1956).

A group callback that failed to enqueue at the finish left only a `callback_failed` event. The
group snapshot now shows the failure on that callback. `TaskGroupCallback` gains `failure`, a `TaskGroupCallbackFailure` with `code`, `message`, and `failed_at`, or `None`. Retention deletes this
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
`workhorse.dashboard.DashboardHost` now calls `override_retention_policy_v2`, `revert_retention_policy_v2`,
`override_maintenance_policy_v2`, or `revert_maintenance_policy_v2`. Each records the authenticated
actor, the reason, a preview and a digest of the request ID, and the time for each changed setting
in the new nullable `operator_audit` column of `retention_policy` or `maintenance_policy`. The
`settings` read shows it as `lastChanges.<setting>` of each policy, and the Settings page shows who made
the last change and why. A revert keeps its own entry. `override_*_policy_v1`, `revert_*_policy_v1`,
and each `sync_*_policy_v1` remove the entries of the settings whose value they change, so a setting
never names an actor who did not set its value (SM-1996).

### The dashboard can withhold error stacks and opens each derived record

`redact_error_stacks` of `workhorse.dashboard.DashboardHost` removes the stack of each worker error from task detail, the event feed, and event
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
`CheckpointValueSizeLimitError` gives the checkpoint name, the measured bytes, and the limit. The worker fails the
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
ended the task. The error is `ChildLimitExceededError`, or `ChildResultLimitExceededError` for a join that is too large, and the failure
envelope records the name of the error. The worker finds the error also when the handler wraps it. If a
handler relied on a retry after such a refusal, correct its calls, and then redrive the task
(SM-2025).

### The expired-lease scan runs at most once in 500 ms

`tick_v1` ran the expired-lease scan of the full tier when no tick ran it within half the shortest
maintenance interval of the live registered workers. The scan reads every active lease. Thus one
worker with a `maintenance_interval_ms` of 100 ms made the fleet scan every 50 ms. Its ticks held
the tick lock for almost all the time, and the ticks of the other workers skipped (SM-1960). The
gate interval now has a floor of 1,000 ms, the default interval, so the scan runs at most once in
500 ms while a live worker is registered. If you set an interval below 1,000 ms to find expired
leases sooner, the full tier now finds an expired lease up to 500 ms plus that interval after it
expires. A short interval still makes that worker tick, promote, and recover deadlines, attempt
timeouts, and fast-tier leases at its own rate. A fleet at the default interval or above scans as
before.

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

### Breaking: the dashboard retry policy types are named from their type

`workhorse.dashboard_v1` named the three branches of a task retry policy from their position in
the union. A later addition to `dashboard/v1` could move the branches, and a name could then mean
a different shape. Now the binding generator names each branch from its `type` value. It stops on
a union of object branches without a discriminator, a required property that allows one different
string in each branch. The numbered names are removed, with no alias. To upgrade, change each import (SM-2040):

| Old name                                         | New name                                                   |
| ------------------------------------------------ | ---------------------------------------------------------- |
| `DashboardTaskDetailIdentityRetryPolicyVariant2` | `DashboardTaskDetailIdentityRetryPolicyDecorrelatedJitter` |
| `DashboardTaskDetailIdentityRetryPolicyVariant3` | `DashboardTaskDetailIdentityRetryPolicyExponential`        |
| `DashboardTaskDetailIdentityRetryPolicyVariant4` | `DashboardTaskDetailIdentityRetryPolicyFixed`              |
| `DashboardTaskRowRetryPolicyVariant2`            | `DashboardTaskRowRetryPolicyDecorrelatedJitter`            |
| `DashboardTaskRowRetryPolicyVariant3`            | `DashboardTaskRowRetryPolicyExponential`                   |
| `DashboardTaskRowRetryPolicyVariant4`            | `DashboardTaskRowRetryPolicyFixed`                         |

### The deprecated aliases stay through the 1.x line

The docstrings of `NonReplaceableReason` and `TerminalPolicy` named 1.0.0 as the end of each name.
1.0.0 removes no name (ADR 0054). Each docstring now says that the name stays through the 1.x line
and can go at the first contract step of the 2.x line. The aliases do not change (SM-2046).

### The dashboard keeps the text of an application exception out of its answer

If an application procedure of `DashboardHost`, such as `enqueue_test`, raises `ValueError`, the
host now answers 500 `INTERNAL_SERVER_ERROR` with the message `Internal server error`. A
`ValueError` that a driver or a library raises in a built-in procedure gets the same answer. The
host logs each procedure exception on the `workhorse.dashboard` logger. Input validation errors,
JSON parser errors, and the refusals that Workhorse writes keep their 400 answers (SM-2043).

A `tasks` request whose envelope is not a JSON object, such as `[]`, `null`, or `1`, now gets 400
`BAD_REQUEST` with the message `request envelope must be an object`, as each other procedure does
(SM-2044).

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
change. `workhorse.dashboard_v1.DashboardTaskGroupCallback` gains the optional `failure`, and the
module adds `DashboardTaskGroupCallbackFailure`. The group list does not carry the key. A schema
below version 97 returns no `failure`. The group detail page shows the failure as text (SM-2027).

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
Before a first completion, it waits until a finished task is past both row windows. Code that switches on reason codes should accept it. The generated type
`workhorse.dashboard_v1.DashboardQueueHealthReasonCode` includes the code.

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

Requires **schema v76** and Python **3.12** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0091 and 0092 move the schema from
version 89 to version **91**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.11 process keeps working on version 91, because a
migration inside a major line only adds.

### Behavior changes

These changes can make code that worked on 0.11 act differently:

1. At the end of the shutdown grace, `run_worker_process` now cancels the token of each active
   handler. If the handler stops in 250 ms, the worker gives its task back, and the task keeps its
   attempt. See "A deploy no longer charges an attempt to a handler that stops at the shutdown
   abort".

### A deploy no longer charges an attempt to a handler that stops at the shutdown abort

At the end of its shutdown grace, `run_worker_process` exited the process. Lease recovery then charged
an attempt to each task that still ran, so a task with few attempts could fail only because of
deploys. Now the runner first cancels the token of each active handler and waits up to 250 ms. If
a handler raises in that window, the worker releases its task through `release_owned_v1`, and the
task keeps its attempt. If a handler returns a value, the worker completes the task. Then the
process exits with code 1, as before. A waiting batch member leaves its batch and is released. Go,
Rust, Ruby, the JVM, and .NET already did this ([ADR
0116](../docs/decisions/0116-give-back-a-task-at-the-end-of-the-shutdown-grace-in-every-sdk.md)).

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

Requires **schema v76** and Python **3.12** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0088, 0089, and 0090 move the schema
from version 86 to version **89**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.10 process keeps working on version 89, because a
migration inside a major line only adds.

**Give each worker a pool with a known maximum size of at least 3.** `Worker` and `AsyncWorker`
no longer accept `shared_heartbeats`. Remove the option. If a worker pool reports a maximum size
below 3, or reports no maximum size, set its `max_size` to 3 or more. Each worker process needs 3
connections: the listener, the heartbeat connection, and one statement connection (SM-1901).

### Breaking changes

- **`shared_heartbeats` is removed.** Every worker now reserves a dedicated heartbeat connection
  on its pool (ADR 0071). Before, `shared_heartbeats=True` let heartbeat rounds borrow ordinary
  pool connections and let a pool below 3 run. Then a heartbeat could wait behind claims and
  settlements, so a lease could expire and a task could run twice. Now `Worker`,
  `AsyncWorker.from_psycopg`, and `AsyncWorker.from_asyncpg` raise `TypeError` when they get
  `shared_heartbeats`, and the message names the removal. A worker on a pool with a maximum size
  below 3, or with no reported maximum size, raises `ValueError` at construction. The worker no
  longer logs `workhorse.worker.polling_only`, because its pool always has a connection for the
  listener (SM-1901).

### Behavior changes

These changes can make code that worked on 0.10 act differently:

1. A `max_attempts=0` and an idempotency `ttl_ms=0` now select the default, and the client
   refuses a `max_attempts` above 100 before its statement (SM-1857). See "A zero max_attempts
   and a zero idempotency TTL select the default".
2. The TypeScript `Queue`, `Admin`, and `Worker.runOnce()` now check the schema before their first
   statement (SM-1864). This SDK already did, so it does not change.
3. After a lease lapses while a handler runs, a stale failure or release now settles a due
   deadline or attempt timeout at once. The worker reports `deadline_exceeded` or `timeout`, not
   `lease_lost` (SM-1884). See "A stale failure or release after a lapsed lease settles its
   cause".
4. Every SDK removes the heartbeat opt-out (SM-1899, SM-1901, SM-1902). In this SDK, `Worker`
   and `AsyncWorker` raise `TypeError` for `shared_heartbeats`. They raise `ValueError` for a pool
   with a maximum size below 3 or with no reported maximum size. See "Breaking changes".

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

### A zero max_attempts and a zero idempotency TTL select the default

**Behavior change.** Before this change, `max_attempts=0` raised `ValueError`, and an idempotency
`ttl_ms=0` reached PostgreSQL, which refused the enqueue. Go, Rust, Ruby, the JVM, and .NET read 0
as the default. Thus one task definition succeeded in one SDK and failed in another (SM-1857).

Now `Queue`, `AsyncQueue`, a child task request, and `sync_schedules` send 25 attempts for
`max_attempts=0`. An idempotency `ttl_ms=0` keeps the key for 86,400,000 ms, the same as the
default. ADR 0115 records the rule for all seven SDKs.

The client now refuses a `max_attempts` above 100 with `ValueError` before the statement that
writes the task or the schedule. Before this change, PostgreSQL refused it.

### The client refuses more than 100 prerequisites before the enqueue

Before this change, the client checked only for an empty or duplicate `prerequisite_task_ids` list.
With 101 IDs, it sent the statement, PostgreSQL refused it, and the caller got a database error
(SM-1862). TypeScript, Go, Rust, Ruby, the JVM, and .NET refuse the list before the statement.

Now `Queue` and `AsyncQueue` raise `ValueError` for more than 100 prerequisite task IDs before any
statement. They also serialize the batch before the schema compatibility query, as Go does. Thus an
option that the client refuses, such as a `max_attempts` of 101, sends no statement.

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

### A stale failure or release reports a lost lease

PostgreSQL answers `stale` to `fail_v1` or `release_owned_v1` when the fence moved or the lease
expired. The worker then settles nothing, and lease recovery owns the task. Before this change, the
handler span, the `workhorse.handler.executions` metric, and the
`workhorse.task.execution_finished` log recorded `workhorse.handler.outcome=unknown`. The same
occurred when the worker could not acknowledge a cancellation after one of these writes (SM-1863).

Now the metric and the log record `lease_lost`, and the span records `stale`. These are the
outcomes of a refused completion that settles nothing. The outcome names do not change.

### A stopped worker no longer comes back in the fleet view

A worker refreshes its registration at a fixed interval, and it deletes its registry row when it
stops. A refresh can wait for a pool connection or for the registry lock. If `stop()` came during
that wait, the worker stopped its wait at the stop deadline and deleted the row. Then the late
refresh committed and wrote the row again, with `draining = false`. The fleet view showed a running
worker until `prune_worker_registry_v1` removed the row (SM-1867).

Now the deregistration waits for the last registration statement of the run, and then deletes the
row. It also deletes the row when that statement passed its deadline and committed later. `run()`
still stops its wait at the end of the cleanup window, so the stop keeps its deadline.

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

### A worker no longer keeps every failed registration refresh

A worker refreshes its registration at a fixed interval, and each refresh sends its statement on a
new call. Before this change, a refresh kept a reference to the earlier call while it waited for
its own call. A failed call raises its exception in that wait, and the traceback keeps the
reference. Thus each failed call kept the failed call before it. While the database refused every
refresh, the worker memory grew by one call for each refresh (SM-1847).

Now a refresh clears its reference to the earlier call before it starts its own call. The worker
keeps only the newest call, and the garbage collector removes each earlier one.

### The dashboard bundle uses Mantine 9.7.4

The Python dashboard backend serves the shared dashboard browser bundle. After 0.10.0, a dependency
update moved the dashboard to Mantine 9.7.4 and rebuilt that bundle (SM-1839). The distribution now
carries the rebuilt `read-surface-1.tar.gz`. Its `bundle.json` records the sha256
`a7d61ed1d0433e38a8d227cbcc8f98a0bf668f2d3bb1d47391b1882fd69bf795`.

The `dashboard/v1` procedures and the read surface version do not change (SM-1858).

### A handler thread that does not start no longer blocks the worker

A worker runs each claimed task on a handler thread. A thread does not start when, for example, the
process has no more threads. Before this change, the worker then kept that task in its dispatch
state. The later threads of the same claim did not start, and a stop waited for the failed thread
and did not end (SM-1854).

Now the worker releases the slot and the task of a thread that does not start, and the run fails
with the error. The worker still starts the later threads of the claim, because each of their tasks
holds a lease. The task of the failed thread stays leased until lease recovery returns it to its
queue.

### An interrupt in a bare worker run no longer blocks the stop

A worker starts the handler threads of claimed tasks after it admits them to its dispatch state. A
bare `worker.run()` on the main thread gets a `KeyboardInterrupt` when a person presses Ctrl+C.
Before this change, if the interrupt arrived before the worker started each admitted thread, the
threads that did not start stayed in the dispatch state. The stop then waited for them and did not
end (SM-1880). The process runner was not affected, because it turns SIGINT and SIGTERM into a stop.

Now the worker releases each admitted thread that did not start, and the run raises the interrupt.
A thread that started runs its task to the end. The task of a released thread stays leased until
lease recovery returns it to its queue.

### The dashboard page tells each cache not to store it

The dashboard page holds `window.workhorseDashboard`, which contains the `auditActor` of the
operator. Before this change, the Python dashboard backend sent the page with only `Content-Type`. A
shared cache in front of the application could store the page by heuristic. A later visitor could
then get the stored page and see the actor name of an earlier operator. A browser could also show
the page from its cache after logout (SM-1870).

Now the Python dashboard backend sends the page with `Cache-Control: no-store`, as the TypeScript
host does. Each asset keeps `Cache-Control: public, max-age=31536000, immutable`.

### A child set and a member add check every request before their first read

Before this change, `HandlerContext.run_children` and `run_children_all` checked the options of each
child while they serialized it. Thus the first child could read its payload contract before the SDK
refused the second child. `HandlerContext.add_to_task_group` read the membership of its task before
it checked the requests. The async handler context did the same, because it calls the same code
(SM-1883).

Now these calls check the options of every request before their first statement. The errors do not
change. Only their time changes.

## 0.10.0 — 2026-10-26

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76** and Python **3.12** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0075 through 0087 move the schema to
version **86**. The SDK compatibility floor rises from 73 to **76**, because every SDK statement
catalogue now names `dashboard_retention_preview_v1` and `deregister_worker_v2`. An updated worker
refuses to start on a schema below version 76. A 0.9 process keeps working on version 86, because a
migration inside a major line only adds.

### A failed reporter callback gives a catalogued log record

A raise from `on_registration_error` or `on_notification_error` gave a `workhorse.worker` log record
with the exception attached and no event name (SM-1726). Now the record carries `event.name`
`workhorse.worker.reporter_failed`, `workhorse.worker.id`, `workhorse.worker.reporter`
(`registration_error` or `notification_error`), and `error.type` as `extra` fields, and no
exception. The worker also emits the same event at warn through the OpenTelemetry logs API. The
level of the `workhorse.worker` record and the bound do not change.

### The worker refuses a `poll_ms` above 2,147,483,647

Before this change, `poll_ms` had no upper limit (SM-1778). Now `Worker` and `AsyncWorker` raise
`ValueError` for a `poll_ms` above 2,147,483,647, the limit of the registry column. Every SDK
accepts an explicit poll interval from 1 through 2,147,483,647 ms (ADR 0112). Zero stays refused,
and `None` keeps the default.

### The WSGI dashboard host refuses a cross-origin read

A WSGI middleware can add CORS headers to `DashboardHost` responses. If that policy allowed
credentials, a page on another origin could read the dashboard, task payloads included, with the
operator's cookies (SM-1675). Now the host answers 403 with
`{"error":"A same-origin request is required"}` for a page, an asset, or a read procedure whose
`Origin` header names another origin.

An `Origin` that `urllib.parse.urlsplit` cannot parse, such as `https://[`, raised `ValueError`
in the host. Now the host refuses it with 403.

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

### The worker counts each failed heartbeat round

A heartbeat round can fail before PostgreSQL returns a status for its leases, for example when the
connection closes or the round reaches its deadline. Before this change, the Python worker left no
log record and no metric for such a round (SM-1704).

Now the worker counts each failed round once in the new counter
`workhorse.worker.heartbeat.round_failure`, by the bounded attribute
`workhorse.heartbeat.failure_reason`: `timeout`, `connection`, `database`, or `other`. The
TypeScript worker uses the same counter and the same rules. A failed round still gives no ownership
verdict, so `workhorse.worker.heartbeat.failure` does not change. The new instrument is an
addition.

### A canceled task leaves its batch while it waits

A batch handler waits up to its linger for a partial batch. Before this change, a waiting task
stayed in the batch after a cancel request or a lease loss cancelled its `cancellation` token. The
batch handler then got a task that the worker no longer owned, and the task settled only after the
linger (SM-1709).

Now the worker removes such a task from the batch at once. The task raises the reason of the token,
and the batch handler never gets it. The other waiting tasks keep their order and dispatch. The
TypeScript, Go, and Rust workers already remove such a task.

### The worker waits longer after each not_due expiry answer

When the local timer of a deadline or an execution timeout fires, the worker asks PostgreSQL to
expire the attempt. If the clock of PostgreSQL has not reached its expiry, PostgreSQL answers
`not_due`. Before this change, the worker asked again every 5 ms. Each request locks the task row,
so the heartbeat of the same attempt answered `busy`. If the worker clock ran ahead by more than one
lease, the attempt could lose its lease before the database expiry (SM-1701).

Now the first retry waits 5 ms, and each later retry waits twice as long, to a maximum of 1 s. The
TypeScript, Go, and Rust workers already use this schedule.

### The Python client measures signal and human wait values as PostgreSQL does

PostgreSQL limits a signal payload, a human wait context, and a human wait result to 65,536 bytes of
`octet_length(value::jsonb::text)`. That text has a space after each `:` and `,`, so it can be
longer than compact JSON. Before this change, the Python client counted the compact JSON. A value
near the limit passed that check, and then PostgreSQL refused the statement with a database error
(SM-1639).

Now `Queue.send_signal`, `Queue.complete_human_wait`, their `AsyncQueue` forms, and `wait_for_human`
measure the canonical JSONB text before any statement. An oversized value raises `ValueError`. The
queue also checks these arguments before its compatibility probe, so an oversized value runs no
statement. The limit does not change.

### The worker warns when a maintenance pass or a claim waits longer than the stop budget

A maintenance pass or a claim can wait for a lock that another session holds. Before this change,
the worker logged nothing while it waited. A test run blocked for about one hour, and no log named
the statement (SM-1785).

Now `Worker` and `AsyncWorker` logs `workhorse.worker.statement_slow` once, at warn level, if a
maintenance pass or a claim waits longer than the stop budget. The stop budget is
max(`heartbeat_ms`, 5 s), the stop deadline. The record carries `workhorse.worker.id`,
`workhorse.worker.statement` (`maintenance` or `claim`), and `workhorse.worker.elapsed_ms`.
`workhorse.worker.elapsed_ms` is the wait at the moment of the warning. The statement continues to
wait, and no other behavior changes.

### An execution timeout of 0 enqueues a task with no timeout

**Behavior change.** Before this change, `execution_timeout_ms=0` reached `enqueue_many_v1`, and
PostgreSQL refused the enqueue. Go, Rust, Ruby, the JVM, and .NET read 0 as no timeout. Thus one
task definition succeeded in one SDK and failed in another (SM-1714).

Now `Queue`, `AsyncQueue`, and a child task request send no execution timeout for 0. The task has no
timeout, the same as `None`. A fraction or a value outside 1 through 31,536,000,000 is still
refused. ADR 0114 records the rule for all seven SDKs.

### The worker intervals refuse a value above the SQL integer limit

`register_worker_v1` takes `maintenance_interval_ms`, `maintenance_routine_poll_ms`, and
`registry_interval_ms` as PostgreSQL `integer` values. Before this change, `Worker` accepted a
larger value, and then each registration failed (SM-1668).

Now `Worker` and `AsyncWorker` raise `ValueError` at construction if one of these intervals is not
an integer from 100 through 2,147,483,647. `registry_interval_ms=0` still turns off registration.
This is a behavior change for a caller who passes a larger value. ADR 0112 records the range for
all seven SDKs.

### retry_delay_ms refuses a value above the fail_v1 range

`fail_v1` takes the retry delay as a PostgreSQL `integer`. Before this change, `Worker` accepted a
fixed `retry_delay_ms` of any size, and it did not check a fixed value at construction. A value
above 2,147,483,647 reached `fail_v1`, and the failure write failed (SM-1668).

Now `Worker` and `AsyncWorker` raise `ValueError` at construction if a fixed value is not an
integer from 0 through 2,147,483,647. If a callable returns such a value, the worker raises
`ValueError` before `fail_v1`. ADR 0111 records the rule for all seven SDKs.

### A raising reporter callback no longer stops the worker

An application can give `on_registration_error` to the worker to send an alert. Before this change,
a registration refresh could fail, and then the callback could raise. The exception left the
registry path and could stop the run. The worker also discarded a raise from
`on_notification_error` without a record (SM-1696).

Now `Worker` and `AsyncWorker` catch an `Exception` from either callback and continue. They log the
failure to the `workhorse.worker` logger at the error level. For each callback, the worker logs the
first failure. Then it logs at most one failure in each 60 s, with the count of the failures that it
did not log. It never calls the failed callback for its own failure.

### Workers use the database clock for maintenance

Maintenance writes shared state: the due time of each routine and the retention cutoffs. Before
this change, the Python worker sent its host clock as the maintenance time. If that clock was two days
fast, other workers skipped a routine until that future time. Retention also deleted a 13-day-old
schedule occurrence under a 14-day policy (SM-1645).

Now `Worker` and `AsyncWorker` over psycopg bind the text `now`, and PostgreSQL resolves it to its
own time at the start of the call. asyncpg binds only a `datetime` to a `timestamptz` parameter.
Thus `AsyncWorker.from_asyncpg` first reads the time with the internal `database_time` statement,
which adds one round trip to each routine pass.

The schema does not change.

### The dashboard names an action that the host does not provide

A dashboard host answers the `enqueueTest` and `setSchedulePaused` procedures only when the
application gives a handler for them. Before this change, a writable host without that handler
answered `FORBIDDEN` with the message "This procedure is not available". Now the message is "This
dashboard host does not provide the <action> action", as in the TypeScript dashboard server. A
read-only host keeps the message "This dashboard is read-only". The code `FORBIDDEN` and the HTTP
status 403 do not change (SM-1705).

### Admin time filters reject a naive `datetime`

`Admin.list_tasks` sent `created_after` and `created_before` with `datetime.isoformat()`. So did
`list_dead_letters` and `redrive_many` for `finished_after` and `finished_before`. If a bound was
naive, the text had no offset, and PostgreSQL read it in the session `TimeZone`. Two sessions could
then select different time ranges for the same filter (SM-1700).

Now a naive bound raises `ValueError("timestamps must include a timezone")`, as `run_at` and
`deadline` already do. The SDK does not call the SQL function. An aware bound goes to SQL as UTC
text that ends in `Z`, with microseconds.

### A lost notification subscription restarts the poll backoff

A worker without a live subscription waits 250 ms after an empty claim, and doubles that wait
toward 5,000 ms. Before this change, the empty claims of a live period counted toward that backoff.
After a loss, a worker that was idle for some time therefore waited the 5,000 ms ceiling at once,
and a new task waited up to 5 s (SM-1648).

Now the backoff restarts at 250 ms when the subscription is lost. The `subscription-recovery` case
in `protocol/v1/runtime.json` checks this rule in every SDK.

### A worker on a pool of one reserves no listener connection for its cohorts

A worker without a `cohorts` option caps its default cohort count by the connections that its pool
can lend. A pool with a maximum size of 1 lends no listener, so the worker only polls. The worker
now reserves no listener connection in that case. The cohort count does not change, because such a
pool gives one cohort in both cases. Tests now pin the count for each heartbeat configuration
(SM-1668).

### A handler error with text that jsonb cannot store settles by its retry policy

PostgreSQL `jsonb` cannot store a NUL character or an unpaired surrogate. Before this change, a
handler error with such text made `fail_v1` refuse the failure envelope. The worker stopped, and the
task stayed active until lease recovery (SM-1650).

Now `_error_envelope` replaces each NUL character and each surrogate code point outside a pair with
U+FFFD. It does this in the name, the message, and the stack. The JVM and .NET workers use the same
rule. The retry policy then settles the task. A valid surrogate pair and all other text do not
change.

The `protocol/v1/failures.json` fixtures pin the rule for every SDK.

### Workers on one pool renew their leases in one transaction

On the dedicated heartbeat connection, a round sent one transaction for each worker and each 100
leases. Each transaction needs at least 3 round trips to PostgreSQL. With 8 workers on one pool and
80 ms for each round trip, workers lost leases while PostgreSQL still answered (SM-1631). Now the rounds that wait for the connection share one transaction, with one `heartbeat_pool_v1` statement for every worker and every 100 leases. The round that leads the transaction takes every waiting round whose deadline is not earlier than its own. The
transaction locks the task rows of every worker in it until its `COMMIT`. A round renews all of its
leases or none. The settings statement now sets `statement_timeout` and
`idle_in_transaction_session_timeout` each to one quarter of the time that remains, not to one half
and one eighth. The statement needs no schema change. The `shared_heartbeats` opt-out does not change (SM-1633).

### The dashboard sets the tier and the history of a queue

Before this change, an operator could change the tier or the history settings of a queue only
through `Admin`. The Python dashboard host now answers the `setQueueTier` and `setQueueHistory`
procedures (SM-966). Both are mutations, so a read-only dashboard refuses them with `FORBIDDEN`.

`setQueueTier` calls `Admin.set_queue_tier` with the signed-in actor and answers the new tier.
If `set_queue_tier_v1` refuses the switch, the answer gives the reason as a status:
`live_tasks`, `concurrency_policy`, or `rate_limit_policy`. `setQueueHistory` calls
`Admin.set_queue_history`. It keeps a setting that the request omits, and it answers both settings.

### A worker on a pool of 1 polls under the opt-out

Before this change, a worker with `shared_heartbeats=True` started the shared listener on any pool.
On a pool of 1, the listener held the only connection. Registration, claims, and handler statements
then could not borrow a connection, and the run ended with a `TimeoutError` (SM-1585).

Now, with `shared_heartbeats=True`, the worker starts the listener only when the pool reports a
`max_size` or `get_max_size()` of at least 2. This rule applies to `Worker`,
`AsyncWorker.from_psycopg`, and `AsyncWorker.from_asyncpg`. On a pool of 1, or on a pool that
reports no size, the worker polls. Each run then logs `workhorse.worker.polling_only` once at warn
severity. The record carries `workhorse.worker.id`, `workhorse.worker.queues`, and
`workhorse.worker.pool_max_size`. Without the opt-out, nothing changes.

The worker reads the pool size at the start of each run, just before the listener subscribes. It
does not keep the size from construction. Thus, if the application resizes the pool to 1 after it
constructs the worker, the worker polls and does not start the listener (SM-1677).

### A contract compares a stored schema number with all its digits

Before this change, the Python SDK read a stored contract schema with `json.loads`, which reads a
fraction as a float. Another SDK can store `"minimum": 0.30000000000000000001`, which a float cannot
hold. The Python SDK then accepted `0.3`. Now the SDK reads the stored schema as jsonb text, and a
fraction that a float cannot hold stays a `Decimal` (SM-1541, ADR 0039). The contract keywords
compare it exactly.

### Workers on one pool share one listener and one heartbeat connection

Before this change, each Python worker took its own listener connection and its own heartbeat
connection from its pool. Several workers on one pool could hold every connection of the pool.
Claims then waited for a connection, and workers without a heartbeat connection could not renew
their leases. A stop with a full pool waited for the pool timeout, and an asyncpg acquisition had
no timeout.

Now every worker on one pool object shares one listener connection and one heartbeat connection,
as ADR 0071 requires (SM-1571). Each of the three pool types is its own domain: the psycopg
`ConnectionPool`, the psycopg `AsyncConnectionPool`, and the `asyncpg.Pool`. The worker keys the
shared connections by the pool object and holds only a weak reference to the pool. When the last worker
on the pool stops, the shared connections go back to the pool.

- **Startup.** Within max(`heartbeat_ms`, 5 s), a worker first reserves the shared heartbeat
  connection. Then it borrows one connection for the compatibility check. If either step does not
  finish in time, the worker raises `TimeoutError`, and the error names the pool, the budget, and
  `shared_heartbeats=True`.
- **No claim without a heartbeat connection.** While the pool holds no usable heartbeat connection,
  a worker claims no task, and a completion claims no next task. The worker reads this again after
  each claim borrows its connection, because the heartbeat connection can be lost during that wait.
  The worker opens the replacement at once. It retries after a backoff that starts at 100 ms and
  doubles up to `heartbeat_ms`. A random factor from 0.9 to 1.1 multiplies each wait, and then the
  worker caps the wait at `heartbeat_ms` (SM-1584). Thus no wait is longer than `heartbeat_ms`.
  When the replacement is ready, the worker claims again at once.
- **Fair heartbeat rounds.** The rounds of the workers on one pool take the shared heartbeat
  connection in arrival order. A round with less than a quarter of its time left skips, so it cannot
  expire during a statement and lose the connection for every worker.
- **Every start checks the pool.** Each run, also a later run of the same worker, borrows one
  connection for the compatibility query. One deadline bounds the reservation, the query, and the
  return of the connection.
- **Event loop.** An async worker must run on the event loop of its pool. A worker on another event
  loop raises `RuntimeError` and does not start, also before the first worker of a pool and after
  its last worker stopped.
- **Bounded waits.** Every asyncpg `acquire()` of a worker now has a timeout: 30 s for an ordinary
  statement, and less where a budget applies. A registration refresh waits at most
  max(`heartbeat_ms`, 5 s) for a connection.
- **Stop.** The first `stop()` fixes a stop deadline, max(`heartbeat_ms`, 5 s) later. Claims in
  flight, the maintenance thread, and the draining registration refresh end at that deadline.
  After the drain, deregistration waits at most 1 s for a connection. The handler drain still has
  no bound in the worker; `run_worker_process` bounds it with `shutdown_timeout_ms`. A claim that
  the deadline leaves behind can hold a lease until recovery takes the task.

**Behavior change: a startup reservation failure now ends the run.** Before this change, a worker
took its heartbeat connection only when its first task ran, and a failed reservation did not stop
the run. Now `run()` and `run_once()` raise if the worker cannot reserve the heartbeat connection
within its startup budget. A transient failure at startup can thus end a run that earlier
continued. A pool whose connections do not use `autocommit=True` now makes the worker refuse to
start at once, because the heartbeat connection requires autocommit. To keep the earlier behavior
on a small pool, set `shared_heartbeats=True`. The floor of 3 connections for each pool does not
change.

### Throttle works on a fast-tier queue

Before this change, a throttled enqueue into a fast-tier queue raised `FastTierUnsupportedError` with the feature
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
`dashboard_retention_preview_v1`. The Python dashboard host now calls it. The `previewRetentionPolicy` response does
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

`Worker` and `AsyncWorker` now call `deregister_worker_v2` with the instance of the run that stops.

Each SDK keeps its guard for this release: a new run still waits for the stop statements of the
previous run, or it refuses to start. Every SDK statement catalogue names the new function, so the
SDK compatibility floor rises from schema 75 to 76. Run `workhorse schema migrate` before the first
process of this release starts. A 0.9 process keeps working on schema 76. The migration changes no
stored data.

## 0.9.0 — 2026-10-20

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, and JVM artifacts release from one source commit.

Requires **schema v73** and Python **3.12** or newer.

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

The `heartbeat_many` statement binding now names `heartbeat_many_v2`, and its rows can carry the
status `busy`. The synchronous psycopg, asynchronous psycopg, and asyncpg workers handle it.

**One-lease heartbeat without a row lock wait.** Migration 0074 adds `heartbeat_v2` (SM-1461). It
renews one lease by the rule of `heartbeat_many_v2`, so it reports a locked row as `busy`. This SDK
names it in its statement catalogue but does not call it. `heartbeat_v1` does not change.

### The retention preview counts finished fast-tier tasks

Before this release, the Python dashboard did not count a finished fast-tier task in the
`terminalTasks` count of the retention preview. Its SQL read only `workhorse.task_outcome`, and
Workhorse keeps the outcome of a fast-tier task in `workhorse.fast_task_outcome`. The dashboard now
sends the shared `retention_policy_preview` statement, which reads both tables, as the TypeScript,
Rust, Ruby, and JVM dashboards do (SM-1477).

### Heartbeat rounds get a deadline and end on the server

Before this release, a round on the dedicated heartbeat connection had no client deadline. A stalled
heartbeat statement held the heartbeat thread until the statement ended, and the next round fell due
one interval after that round ended (SM-1442, SM-1444). These changes apply to each round on the
dedicated heartbeat connection:

- **Rounds start on a fixed schedule.** A round falls due one interval after the previous round
  started, not after it ended. The schedule uses a monotonic clock. If a round ends after its next
  slot, the worker starts one overdue round at once and sends no round for the other missed slots.
- **Each round has a deadline.** A round ends by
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
- **Replacement connections.** A failed round now opens its replacement connection when the round
  ends, so the connect starts before the next round. A bounded round runs on a thread of its own, so
  the heartbeat thread stops at the deadline.
- **100 ms is the smallest supported heartbeat interval** (SM-1471). This applies to `heartbeat_ms`
  of `Worker` and `AsyncWorker`: the smallest supported value is 100. At 100 ms, the round bound is
  75 ms. The worker still accepts a shorter interval, and it does not warn. On a loaded host, a
  shorter interval can make each round miss its deadline, and attempts can then lose their leases.

Rounds under `shared_heartbeats=True` have no client deadline and set no server timeouts, as before.
They follow the new schedule. The [heartbeat round
deadline](../docs/architecture/lifecycle.md#heartbeat-round-deadline) and the [heartbeat
schedule](../docs/architecture/lifecycle.md#heartbeat-schedule) state each rule.

### A heartbeat round prepares its statements before its server timeouts start

Some drivers prepare a statement in a cycle of its own, and PostgreSQL then restarts the statement
timer. A preparation after the settings statement would thus give the heartbeat statement a full
budget after it, so the round could end on the server after its deadline (SM-1449). Thus no driver
prepares a round statement in a cycle of its own after the settings statement:

- With asyncpg, a bounded round prepares the settings statement and the heartbeat statement before
  `BEGIN`, once on each connection. It sends `BEGIN`, `COMMIT`, and `ROLLBACK` as simple queries.
- With psycopg, the synchronous and asynchronous heartbeat connections send each round statement
  with `prepare=False`. PostgreSQL then parses each statement inside its own budget.

If a preparation uses the time that remains, the round fails before it sends `BEGIN`.

### A payload contract compares the decimals of numbers

Before this release, the contract validator divided floats in `multipleOf`, so
`{"multipleOf": 0.01}` refused `1.15` (SM-1539). It also compared an int with the binary value of a
float. Thus `1152921504606846980` failed `{"maximum": 1.152921504606847e18}`, although PostgreSQL
stores the constant as `1152921504606847000`. A contract now compares the decimal that `json.dumps`
writes to PostgreSQL (ADR 0039). The validator replaces `minimum`, `maximum`, `exclusiveMinimum`,
`exclusiveMaximum`, `multipleOf`, `const`, `enum`, and `uniqueItems` of `Draft202012Validator`. The
public API does not change. Python still reads a stored schema constant that a double cannot hold as
a float (SM-1541).

### The `workhorse.tasks.retried` description matches `api/telemetry.txt`

The Python worker now describes `workhorse.tasks.retried` as "Failed or expired tasks returned to
live work", as the contract does (SM-1514). The counter already counted expired tasks. Only the
description changes.

### A wrapped durable replay conflict is terminal

Before this release, the Python worker checked only the outermost error for a durable replay
conflict (ADR 0098). If a handler wrapped a conflict in its own error, the worker recorded a
retryable failure, and the conflict repeated until `max_attempts` (SM-1512). The worker now follows
the cause chain of the error, as the Go and Rust workers do. It reads at most 16 errors, so a cyclic
chain cannot stop it. It reads `__cause__`, or else `__context__` if `__suppress_context__` is not
set, so an exception raised in an `except` block also counts. A wrapped conflict fails the task at
once. The failure envelope records the name of the conflict. Its fields `message` and `stack` stay
those of the outer error.

### A heartbeat round sends at most 100 leases in each statement

`heartbeat_many_v2` accepts at most 100 leases. A fused completion claim registers its tasks before
the completing attempts unregister, so a round can hold more leases than the concurrency limit. That
round raised an error, and no lease in it renewed (SM-1495). The worker now splits a round into
statements of at most 100 leases. If one statement fails, the round fails, as before.

## 0.8.0 — 2026-10-13

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v69** and Python **3.12** or newer.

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

### Task groups

The Python SDK adds task groups (SM-1233). The names follow the TypeScript SDK, in Python form.

- `Queue` and `AsyncQueue` gain `create_task_group`, `add_to_task_group`, `seal_task_group`,
  `get_task_group`, `list_task_group_members`, and `find_task_group`. Each callback is a keyword
  argument: `on_finish`, `on_success`, or `on_failure`, with an `EnqueueRequest` as its value.
- The block form `with queue.task_group(on_finish=...) as builder:` (`async with` on
  `AsyncQueue`) collects the tasks that `builder.add` receives. When the block exits without an
  error, one statement creates the group, adds the tasks, and seals the group. `builder.result`
  then holds the group and the enqueue results. If the block raises, nothing is created.
- A handler reads its group through `ctx.task_group.get()`, and a running member task adds tasks
  through `ctx.task_group.add()` under its fenced lease. If a request names no queue, `add()` puts
  the task in the queue of the member task (SM-1251,
  [ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)).
  `AsyncHandlerContext.task_group` gives the
  same calls as coroutines. A callback handler reads the group ID and the counts through `get()`.
- `BatchHandlerContext.task_group` and `AsyncBatchHandlerContext.task_group` give each task in a
  batch the same `get()` and `add()` (SM-1252). An add uses the fenced lease of that task, and a
  request with no queue goes to the queue of that task. After the lease of that task ends, `add()`
  raises `TaskGroupClosedError` with the reason `not_running_member`.
- `Admin` and `AsyncAdmin` gain `get_task_group`, `list_task_group_members`,
  `list_task_group_events`, `cancel_task_group`, `list_task_group_drift`, and
  `repair_task_group_drift`.
- `P1008`, `P1009`, and `P1010` raise `TaskGroupClosedError`, `TaskGroupLimitExceededError`, and
  `TaskGroupMembershipConflictError`. A fast-tier member raises `FastTierUnsupportedError` with the
  feature `task groups`.
- New public types: `TaskGroup`, `TaskGroupCounts`, `TaskGroupCallback`, `TaskGroupMember`,
  `TaskGroupMemberPage`, `TaskGroupLink`, `TaskGroupEvent`, `TaskGroupBuilder`,
  `TaskGroupBlockResult`, `TaskGroupDrift`, `TaskGroupRecordedCounts`, `TaskGroupRepair`,
  `TaskGroupContext`, `AsyncTaskGroupContext`, their literal types, and the constants
  `MAX_TASK_GROUP_MEMBERS`, `MAX_TASK_GROUP_PAGE_SIZE`, and `MAX_TASK_GROUP_DRIFT_LIMIT`.
- `TaskGroup.callbacks` lists the requested callbacks in the order `on_finish`, `on_success`,
  `on_failure` (SM-1277). Before, the tuple had the key order of the PostgreSQL `jsonb` object, for
  example `on_finish`, `on_failure`, `on_success`. `list_task_group_members` of each `Queue` and
  `Admin` returns `next_after=None` on the last page, also when the page is full. Before, a full
  last page gave a `next_after` that read an empty page. A full page now costs one more read of one
  member. The change adds no SQL function and no migration.

### Checkpoint input check

A Python handler can give the input of a checkpoint (SM-1261,
[ADR 0098](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0098-check-the-input-of-a-checkpoint-on-replay.md)).

- `HandlerContext.checkpoint(name, operation, input=value)` stores the fingerprint of the input with
  the value, through `save_checkpoint_v2`. `AsyncHandlerContext`, `BatchHandlerContext`, and
  `AsyncBatchHandlerContext` take the same keyword argument. A call without `input` does not change.
- If the stored checkpoint, an overlapping call with the same name, or the `input_conflict` status
  of the save has a different fingerprint, the call raises `CheckpointInputConflictError`, and the
  operation does not run. If the call or the stored checkpoint has no input, nothing is compared.
- `CheckpointInputConflictError` is a subclass of `CheckpointConflictError`, so the worker fails the
  task at once and keeps the current attempt. It carries `task_id`, `checkpoint_name`,
  `stored_fingerprint`, and `requested_fingerprint`.
- `checkpoint_input_fingerprint(input)` returns the fingerprint: the SHA-256 digest of the RFC 8785
  canonical JSON of the input, as 64 lowercase hexadecimal characters. It gives the same digest as
  the TypeScript SDK, and every SDK refuses the same inputs (SM-1274). It raises `ValueError` for a
  non-finite number, a string with a lone surrogate, and an `int` or a `float` larger than
  2**53 - 1 in magnitude, such as `1e21`.
- `TaskCheckpoint` gains `input_fingerprint`, the stored fingerprint or `None`. The handler context
  and the `Admin` and `AsyncAdmin` reads fill it.

### Behaviour changes

- If a child task request names no queue, `run_child`, `run_children`, and `run_children_all` put
  the child in the queue of the parent task (SM-1260, [ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)).
  `AsyncHandlerContext` does the same. Before, the child went to the queue `default`. If no worker
  served `default`, the child stayed `ready`, and the parent task did not continue. To keep the old
  queue, name it on the request, for example `EnqueueOptions(queue="default")`.
  A parent task that created a child before the upgrade can replay that request after the upgrade.
  If the replayed request names no queue, it keeps the queue of the stored child, so the parent
  task joins its child.
- `Worker.run_once()` and `AsyncWorker.run_once()` do not change: a pass that released every task
  that it claimed returns `False`, and the next call claims at once (SM-1259, [ADR 0099](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0099-report-a-released-only-single-pass-as-no-progress.md)). TypeScript
  `runOnce()` now does the same. If you call `run_once()` in a loop, wait after `False`.
- A continuous worker that released every task of a claim now waits for its next poll before it
  claims again (SM-1247). A worker releases a task when it has no handler for the task type, for
  example during a rolling deployment. Before, the release notification ended the empty wait of the
  same worker, so it claimed the task again after 0 to 50 ms. One listening worker released one task
  about 30 times each second. Now a notification does not end this release wait. Only its deadline,
  a stop, or a pause ends it. The deadline is the poll interval while the listener is active, or the
  poll backoff without a listener. Thus a worker claims a task that it cannot run at most once in
  each poll interval.
- The WSGI dashboard refuses a mutation whose `audit.requestId` is more than 512 UTF-8 bytes
  with `BAD_REQUEST`, before any SQL runs (SM-1253). It measures the value as sent, before trim.
  Before, the SQL audit function refused the value, and the client got an internal server error.
- The generated `workhorse.dashboard_v1.DashboardRuntimeConfig` gains the optional key
  `workhorseRevision` (SM-1215). The TypeScript dashboard host sets it to show the source commit
  beside the version. The Python dashboard does not set it, so it shows the dashboard as before.

## 0.7.1 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v54** and Python **3.12** or newer.

The Python distribution has no changes in 0.7.1. It releases at 0.7.1 to keep one version across
the registries ([ADR 0050](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).
The release exists because the npm publish of 0.7.0 stopped partway. The 0.7.0 distribution on
PyPI is not defective, and 0.7.1 supersedes it.

**A 0.7.0 database needs no migration.** 0.7.1 adds no migration, so the final schema version is
**64** and the SDK compatibility floor stays at schema version **54**. An installation on 0.6
follows the [0.7.0 upgrade steps](https://github.com/stablemates/workhorse/blob/main/CHANGELOG.md#070--2026-10-09).

## 0.7.0 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v54** and Python **3.12** or newer.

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

- **`dashboard/v1`:** a task listing row's `humanWait` is now `DashboardTaskRowHumanWait`, which
  carries `name`, `deadlineAt`, and `quickAction` instead of `context`. `quickAction` is a
  `DashboardHumanWaitQuickActionSummary` with a `label`, or `None`. The break is taken in place
  under the ADR 0064 exception in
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
- A renamed individual child on replay raises `ChildConflictError` with the stored and requested
  names. Its constructor takes an optional `stored_child_name`. Before, it raised a child-limit
  error. A second child after joining the retained child in the same handler run still exceeds the
  child limit (SM-1106, migration 0054).
- A fatal worker error starts the `run_worker_process` deadline. Suppose PostgreSQL fails while a
  handler ignores cancellation. Before, claims stopped, but the drain waited for that handler
  without a bound, and the process never exited. The worker now reports its first claim,
  maintenance, execution, or settlement failure before it drains. The runner then starts the
  `shutdown_timeout_ms` deadline, and a missed deadline calls `force_exit(1)` (SM-1175).
- The `workhorse.handler` span descends only from the task's stored trace context. A task without
  one starts a new trace instead of joining a span active where the worker runs. A stored context is
  extracted onto an empty context (SM-1176).

Dashboard host:

- `DashboardHost(audit_actor=...)` no longer replaces the actor of a `DashboardPrincipal` that
  `authorize` returns. The dashboard records the principal's actor, as the `dashboard/v1` protocol
  requires. `audit_actor` still names the actor when `authorize` returns `True`, and defaults to
  `dashboard` there (SM-1152).
- `workhorse.dashboard.DashboardHost` escapes `<`, `>`, and `&` in the embedded runtime
  configuration, so a principal's actor cannot close its script element. It refuses an RPC body over
  2 MiB, or a malformed declared length, with `413` before parsing. An unexpected
  schema-compatibility failure answers a generic `503` and is logged on the `workhorse.dashboard`
  logger (SM-1168).

Maintenance, health, and administration, from the SQL changes:

- Terminal cleanup repeats its batch while each one fills, for up to one second per pass. A pass
  that still ends with a full batch makes its follow-up due five seconds later. Full-tier and
  fast-tier tasks share every batch (SM-1160, migration 0058).
- `tick_v1` runs the expired-lease scan only when no tick ran it within half the shortest
  maintenance interval of the live registered workers. A worker that opts out of the registry with
  `registry_interval_ms=0` does not shorten that spacing. Recovery of an expired lease can then take
  longer (SM-1167, SM-1192, migration 0061).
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

- `workhorse.django.WorkhorseTaskBackend` is a bounded Django Tasks backend. It submits allowlisted
  tasks only inside `transaction.atomic`, and runs them on a dedicated Workhorse worker through
  `bind_worker`. Its result reports initial acceptance, and it offers no result lookup.
  `workhorse.django.enqueue_in_atomic` borrows the connection of the named database's open `atomic`
  block for one enqueue.
  Install both with the new `django` extra, which requires Django 6.1
  ([ADR 0087](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0087-bounded-django-tasks-backend.md),
  SM-1119).
- `Queue.health()` reports the backlog budget as `budgets.terminalCleanupBacklogMs` with schema 64,
  and `status.reasons` can carry `terminal-cleanup-backlog` (SM-1178, SM-1197).
  `DashboardQueueHealthReasonCode` includes `terminal-cleanup-backlog`.

### Recipes

- New tested recipes: Django-owned transactional enqueue (SM-1110), async SQLAlchemy enqueue with
  its asyncpg boundaries (SM-1116), a bounded persistent LangGraph approval bridge (SM-1122), and a
  bounded PydanticAI deferred-approval flow (SM-1129). A migration overview replaces the Celery
  recipe (SM-1128, SM-1142).
- The LangGraph bridge's `stop()` records the stop as the graph outcome while the bridge is still
  preparing. Before, a task canceled before the graph saved a checkpoint raised on every reconcile
  call (SM-1170).

## 0.6.1 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43** and Python **3.12** or newer.

**Fixed: the release uploads its PEP 740 attestations again.** 0.6.0 reached PyPI without
provenance. The release workflow generated an attestation beside each distribution, but the pinned
uv 0.8.9 predates attestation upload and still exited 0. The workflow now publishes with uv 0.12.21.
Every Release Python run, dry runs included, rehearses the upload against a local endpoint first.
`pnpm release:verify python` now fails unless PyPI shows an attestation from this repository's
release workflow for every file. The 0.6.0 files are unchanged and stay without provenance.

**A 0.6.0 database needs no migration.** 0.6.1 adds no migration, so the final schema version is
**52** and the SDK compatibility floor stays at schema version **43**. An installation on 0.5
follows the [0.6.0 upgrade steps](https://github.com/stablemates/workhorse/blob/main/CHANGELOG.md#060--2026-10-02).

## 0.6.0 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43** and Python **3.12** or newer.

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

**Schedule sync now applies the current task contract.** `Queue.sync_schedules` and
`AsyncQueue.sync_schedules` wrote every definition without its contract, so a fired task skipped
payload validation, used the default size limits, and exposed sensitive payload keys. Both now read
each task type's current contract from PostgreSQL before the write. A payload that fails the schema
raises `TaskContractValidationError` and writes nothing. A valid definition stores the contract
version, its size limits, and its redaction keys, as TypeScript and Go do.

**A task's lease now keeps renewing until its final transition is written.** The worker used to
leave the heartbeat round as soon as the handler returned. A completion or failure that waited past
the remaining lease let lease recovery take the task, so a peer could repeat finished work and the
original result was discarded. `Worker` and `AsyncWorker` now keep the heartbeat and the lease
watchdog through result validation and the fenced write on both tiers, and end them once on every
path. After the handler returns, a refused renewal only stops renewing, as in the Go worker. When
PostgreSQL then refuses the completion, the worker settles the cause under the attempt's fence: a
deadline or attempt timeout that came due during the final write ends as `deadline_exceeded` or
`attempt_timeout` instead of waiting for lease recovery.

**A handler result PostgreSQL cannot store now fails only its task.** jsonb refuses a NUL character
and an unpaired surrogate. Such a result used to reach the completion statement, whose refusal
stopped the worker and left the task leased. The worker now raises `ValueError` with
`<task type> result contains a NUL character or an unpaired surrogate, which PostgreSQL jsonb cannot
store` and fails the attempt under the task's retry policy. On the fast tier the other members of a
completion batch still complete. A database error during completion still stops the worker.

**Breaking: contract schemas can no longer use `pattern` or `patternProperties`.** The SDKs' regular
expression engines accept different syntax and match differently, so one contract could validate
differently in each language.
[ADR 0039](../docs/decisions/0039-use-a-restricted-json-schema-contract-profile.md) now leaves both
keywords out of the contract profile. The SDK raises `TypeError` with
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
`<name>` is a key of the root `$defs`. The SDK raises `TypeError` for any other reference, with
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

**A cancelled `AsyncWorker` checkpoint can still leave a checkpoint.** The documentation said a
cancelled `await context.checkpoint(name, operation)` stores nothing. That holds only while the
operation runs. Once the operation returns, its save may already be under way, and the worker waits
for that save instead of undoing it. The handler then sees `CancelledError` while a later attempt
replays the saved value without calling the operation. The behavior is unchanged; the worker guide,
the architecture reference, and the package README now describe it. Treat a cancelled await as
proof of neither a missing checkpoint nor undone effects on other systems.

**The worker documentation now shows `AsyncWorker` taking a pool.** The worker guide passed a
connection to `AsyncWorker.from_asyncpg`, and the README and the workers page said a worker runs
claims on dedicated connections. A worker takes a caller-owned pool. It borrows a pool connection
for each claim and lifecycle statement, and it reserves its own heartbeat and listener connections
from that pool. It never closes the pool. The behavior is unchanged.

Fixes:

- A long-running worker runs maintenance on its own thread. A saturated or paused worker used to
  stop ticking, so due tasks stayed scheduled and expired leases waited for recovery.
- The worker measures each handler result before completion and encodes it with `allow_nan=False`.
  An oversized result raises `TaskValueSizeLimitError` and fails the attempt under the task's retry
  policy. It used to stop the run loop.
- `SyncExecutor` and `AsyncPsycopgExecutor` open every cursor with `row_factory=tuple_row`. A
  connection with `dict_row` or `class_row` no longer breaks the SDK's queries.
- Cancelling a handler that awaits `AsyncHandlerContext.checkpoint` cancels the operation too. The
  operation runs in the handler's context, so it sees the handler's context variables and span.
- `AsyncWorker` keeps draining when its run is cancelled a second time. It used to close its bridge
  while handlers still ran.
- `run_child`, `run_children`, and `run_children_all` validate each child payload and stamp the
  child type's current contract on the request.
- An enqueue whose cached contract rejects the payload rereads the definition once and validates
  again. A definition the same enqueue already read is not reread.
- `Queue` and `AsyncQueue` keep the contract definitions each enqueue used. A concurrent cache
  replacement no longer fails a later valid request in the same batch. An older in-flight load no
  longer replaces a newer cache entry, and it no longer refills the cache after `sync_contracts()`
  clears it.
- `AsyncWorker` removes its asyncpg notification callback when it stops, and it starts no listener
  in the synchronous core.
- The documentation shows workers taking connection pools and states each language's listener and
  heartbeat connection budget.

## 0.5.0 — 2026-09-28

The npm packages, Python distribution, Go module, and Rust crate release from one source commit.

Requires **schema v43** and Python **3.12** or newer.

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

- Add `set_queue_tier` and `set_queue_history` to the sync and async admin clients, with the
  `QueueTier` and `QueueHistory` types. `set_queue_history` opts a fast-tier queue into attempt or
  claim history.
- Raise `FastTierUnsupportedError` for a `P1007` refusal, naming the queue, the feature, and the
  batch ordinal.
- Batch fast-tier completions with a fused refill claim. `Worker(cohorts=)` splits the slots into
  fixed shares that each complete and claim together. The default is 1 below a concurrency of 8 and
  otherwise one cohort per eight slots, between 2 and 8, capped by the pool's spare connections.
  The fused completion is retried when PostgreSQL chooses it as a deadlock victim.
- Start a long-running worker's first claim beside its startup maintenance pass
  ([ADR 0078](../docs/decisions/0078-start-a-long-running-workers-first-claim-beside-its-startup-maintenance-pass.md)).
- Report an attempt's deadline before the stale-lease answer it causes, so the handler sees the
  deadline the task row records instead of `StaleLeaseError`.
- Make `workhorse.__version__` public API.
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

Requires **schema v18** and Python **3.12** or newer.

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

Requires **schema v18** and Python **3.12** or newer.

**A worker takes a connection pool, not a connection.** `Worker` takes a
`psycopg_pool.ConnectionPool`, `AsyncWorker.from_psycopg` takes an `AsyncConnectionPool`, and
`AsyncWorker.from_asyncpg` takes an `asyncpg.Pool`. The `heartbeat_connection_factory` and
`notification_connection_factory` options are removed, because the worker now takes its dedicated
connections from the pool
([ADR 0071](../docs/decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)).
Every other statement borrows a connection for that one statement and returns it, replacing the
model in which one connection serialized every statement for up to 100 handler threads.

The pool needs a known capacity of at least 3: the listener, the heartbeat connection, and one
statement. A worker whose pool is smaller refuses to start and names the capacity it found, the
capacity it needs, and the opt-out. `shared_heartbeats=True` takes heartbeat rounds back to the
shared pool, which is how a small pool runs. `concurrency` does not raise the floor, but a pool of
`concurrency + 3` lets the dispatcher and every handler run a statement at the same time.

**A worker offers the slow maintenance routines once a minute, not on every tick.** A worker used to
offer them on every one-second tick, sending sixty times the intended rate of `run_maintenance`
calls. The cadence [ADR 0011](../docs/decisions/0011-daily-retention-and-split-maintenance.md)
decided is restored, and the new `maintenance_routine_poll_ms` option gates it
([ADR 0072](../docs/decisions/0072-converge-the-worker-runtime-defaults.md)).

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

- Accept `retry_delay_ms` on the worker, as a whole number of milliseconds or a callable over the
  attempt, and send it to `fail_v1`. A worker that sets nothing still leaves every delay to the
  persisted retry policy.
- Treat a failed heartbeat round as unknown until the lease lapses. A single round that threw used
  to cancel every in-flight attempt and re-raise out of the handler. The round now retries on the
  next beat, and each attempt keeps its own lease watchdog: once one lease passes with no accepted
  renewal, the attempt submits `lease_expired`, aborts its handler, and records `lease_lost`.
- Run `AsyncWorker` context calls on dedicated threads.
- Raise a fresh suspension from a durable wait, and run handler cleanup in `finally`.
- Release a task whose type the worker has no handler for, instead of failing it.
  `release_owned_v1` returns the claim to its queue with the attempt intact and appends a `released`
  event. During a rolling deployment the old release no longer spends the retry budget of a type
  only the new release runs.
- Count a sweep that only released a claim as no progress, so a caller looping `run_once` waits
  instead of claiming and releasing the same task.
- Cache the compatibility check and the contract definitions in the producer.
- Never skip a busy schedule occurrence, and read the evaluation instant from the database clock.
- Release a canceled dependent's incoming dependency edges, which used to hold a prerequisite's
  identity against retention.
- Lock only the row a claim takes, and skip the enqueue dependency block for a request that declares
  no prerequisite.
- Document the 2^53 integer bound that Python clears where TypeScript and Go do not.

## 0.2.1 — 2026-09-18

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Python **3.12** or newer.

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

## 0.2.0 — 2026-09-17

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Python **3.12** or newer.

**A 0.1.5 database upgrades in place.** This is the first release that ships migrations. Run
`workhorse schema migrate` from a deployment step before any process from this release starts. It
applies migrations 0002 through 0006 and leaves the installation at schema version 6. No database is
dropped and no data is lost.

- Add named budgets that span queues. `sync_budgets()` declares a namespace of budgets,
  `list_budgets()` reads them, and an enqueue names one through `budget`. A budget caps the
  unexpired active tasks that name it, refills one shared token bucket, or does both. The
  synchronous and asynchronous clients carry both methods.
- Skip missed schedule occurrences by default. `ScheduleDefinition` carries a `catchup_policy` of
  `skip`, `latest`, or `all`. A schedule that a paused deployment left behind no longer enqueues
  every occurrence it missed. Existing schedules take `skip`.
- Look each contracted task type up once per enqueue batch instead of once per row, and hoist the
  telemetry constants a worker rebuilt on every attempt.
- Bound every dashboard read procedure to the page it returns, and serve the browser bundle as page
  chunks with compressed, cached assets.
- Document two tenancy tiers. One database per tenant is the boundary Workhorse enforces; a shared
  database carries the tenant on the concurrency key, a budget, and a tag.

## 0.1.5 — 2026-09-14

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Python **3.12** or newer.

**A 0.1.4 database must be dropped and reinstalled.** This release re-cuts schema v1 to separate
deployment-owned schedule activation from durable operator pauses and to retain maintenance-run
history; no migration exists between 0.1.4 and 0.1.5.

- Preserve operator schedule pauses across deployment synchronization, removal, and re-addition,
  and expose the configured, paused, and effective states through the dashboard bindings.
- Record recent maintenance executions with phase timings, errors, and affected-row counts. The
  shared dashboard shows those runs and supports exact event time ranges.
- Defer `SIGINT` and `SIGTERM` shutdown through a nonblocking self-pipe, so the signal handler stays
  responsive while worker state is locked and a second signal can still force an exit.
- Verify and document transactional enqueue through SQLAlchemy's synchronous connection accessor.
- Report the Python distribution version from the dashboard host instead of baking a version into
  the shared browser bundle.

## 0.1.4 — 2026-09-11

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Python **3.12** or newer.

**A 0.1.x database must be dropped and reinstalled.** This release renames the unit of work from
"job" to "task" on every surface and re-cuts the schema baseline in place; no migration exists
between 0.1.3 and 0.1.4 ([ADR 0064](../docs/decisions/0064-rename-the-unit-noun-from-job-to-task.md)).

- Rename every `Job*` class, `job_id` argument and attribute, `context.job`, and `Admin.get_job`,
  `list_jobs`, and `get_job_timeline` to their `Task` and `task` spellings; the package exports no
  bare `Task` name, so `asyncio.Task` cannot collide with it.
- Rename the schema, the `workhorse_jobs` notification channel (now `workhorse_tasks`), and the
  substituted error name `RedactedJobError` (now `RedactedTaskError`).
- Rename the OpenTelemetry names from `workhorse.jobs.*` and `workhorse.job.*` to
  `workhorse.tasks.*` and `workhorse.task.*`, with the `{task}` unit.
- Rename the `dashboard/v1` bindings: `jobDetail` becomes `taskDetail` and every `job*` field
  becomes `task*`; `maintenanceTaskPollMs` becomes `maintenanceRoutinePollMs` and the cron page
  lists `maintenance.routines`.

## 0.1.3 — 2026-09-10

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1** and Python **3.12** or newer.

- Improve task and event tables with readable status labels, compact columns, full hover text,
  and task ID copy controls.
- Add worker and search filters to Events, and show task tags and accepted enqueue modes in details.
- Share task actions between listings and details, with cancellation confirmation and an optional reason.
- Keep task menus responsive on long pages and reset pagination when selecting a task view in the sidebar.
- Remember chart visibility and task drawer width, and clarify rate-limit labels on Queues.

## 0.1.2 — 2026-09-10

Published to PyPI from one source commit shared with the npm packages and the Go module, tagged
`python/v0.1.2`. Workhorse stays a public beta on the `0.x` line.

Requires **schema v1** and Python **3.12** or newer.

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

Published to PyPI from one source commit shared with the npm packages and the Go module, tagged
`python/v0.1.0`. This is the first version without a prerelease suffix
([ADR 0050](../docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)). The distribution
stays a public beta on the `0.x` line, and its classifier stays `Development Status :: 4 - Beta`.

Requires **schema v1** and Python **3.12** or newer.

### Added

- The dashboard backend serves `redriveTask` and `redriveDeadLetters`, which the shared
  `dashboard/v1` contract added this release. Both map onto `Admin.redrive` and
  `Admin.redrive_many`: a source the queue does not hold answers 404, and a bulk page reports every
  result plus the continuation cursor the next page resumes from. The host lists both as mutations,
  so a cross-origin or read-only request is refused before dispatch. `workhorse.dashboard_v1` gains
  their generated input and output types.
- **The Python worker records what it is.** The schema baseline carries `client_protocol_version`,
  `sdk_language`, and `sdk_version` to `workhorse.worker_registry`, and every registration refresh
  reports `python` with this distribution's version and the SQL protocol version it speaks. The
  dashboard shows them per worker, and `workhorse schema status --json` counts the live workers by
  protocol so an operator can see whether a protocol is still in use before retiring it. The
  columns are nullable and the older call is retained, so a worker running an earlier release keeps
  registering during a rolling deploy.
- `workhorse.compatibility` publishes the startup schema check that the installation page tells every
  runtime to make. `assert_schema_compatible(connection)` takes a Psycopg connection, and
  `assert_schema_compatible_psycopg` and `assert_schema_compatible_asyncpg` name their asynchronous
  driver, mirroring `AsyncQueue.from_psycopg` and `AsyncQueue.from_asyncpg`.
- `workhorse` exports nine names that were reachable only through a submodule and are the declared
  type of an already-exported field or callback: `CancelStatus`, `CompatibilityCode`,
  `DependencyPolicy`, `EnqueueOutcome`, `Handler`, `HumanWaitCompletionStatus`, `JobState`,
  `JobTimelineEntry`, and `SignalDeliveryStatus`. `workhorse.dashboard` exports `Authorize`, the
  declared type of its documented `authorize` hook, and `DashboardProcedure`, the declared type of
  its `enqueue_test` and `set_schedule_enabled` parameters.
- Every module under `workhorse` whose name carries no leading underscore now declares `__all__`,
  so `from workhorse.worker import *` and `dir(workhorse.admin)` describe the supported surface.
  Only `workhorse.dashboard` declared one before.

### Fixed

- `Worker.handle_batch` groups and orders members by the worker's claim order. Each job runs on its
  own handler thread, so members previously reached the coordinator in thread scheduling order, and
  two equal-priority jobs could appear in a batch in either order. `AsyncWorker.handle_batch`
  shares the coordinator and gains the same guarantee. This change landed after `0.1.0b3` published
  and was listed under that entry in error.

### Changed

- **The compatibility check declares a floor and no ceiling, and reads the ceiling from the
  database.** It refused any schema newer than the version this build was compiled against, which
  would have turned the first in-place migration into an outage for the length of a rolling
  deployment. A build cannot know which later release stops serving it, so the installed schema
  declares that instead: `workhorse.protocol_version` records the SQL protocol versions it still
  serves, and a client whose protocol is absent from that list raises
  `ProtocolCompatibilityError`. Below the oldest served version is `schema-too-new`; above the
  newest is `schema-too-old`. A schema that records nothing enforces nothing. One statement returns
  the schema version and the served list together, so the check stays one round trip.
- The README states the unpinned install command and the schema install step, which the TypeScript
  CLI owns.

### Removed

- The public submodules no longer re-export the private helpers they import. About seventy names
  from `workhorse._compatibility`, `workhorse._contracts`, `workhorse._drivers`,
  `workhorse._external_waits`, `workhorse._notifications`, `workhorse._protocol`,
  `workhorse._statements`, and `workhorse._telemetry` are gone from `workhorse.admin`,
  `workhorse.client`, `workhorse.compatibility`, `workhorse.dashboard`, and `workhorse.worker`.
  Among them are `SQL_STATEMENTS`, `STATEMENTS`, `DriverStatement`, `Row`, `SyncConnection`,
  `SyncExecutor`, `PsycopgConnection`, `AsyncpgConnection`, and every other driver protocol. Import
  the supported name from `workhorse` instead; nothing in the documented surface referenced them.
- `workhorse.errors.translate_database_error`, `workhorse.worker.AttemptOutcome`,
  `workhorse.worker.JobExecutionOutcome`, `workhorse.async_worker.T`,
  `workhorse.types.TJson`, `workhorse.dashboard.DashboardBackend`,
  `workhorse.dashboard.DashboardRPCError`, and `workhorse.dashboard.normalize_dashboard_path`
  are private. They were internal helpers that no document or test named.
- The `workhorse.admin` statement and limit constants `GET_*`, `LIST_*`, `REDRIVE`,
  `REDRIVE_MANY`, `SET_*`, `PURGE_QUEUE`, `DEFAULT_PAYLOAD_BYTES`, `JOB_STATES`, `MAX_PAGE_SIZE`,
  `MAX_PAYLOAD_BYTES`, `MAX_REDACT_KEYS`, and `MAX_REDRIVE_BATCH_SIZE` are private. The limits stay
  internal rather than becoming public under the TypeScript names, because the Go module publishes
  no counterpart and no Python document states them.
- The dashboard backend's run-now action calls the audited `workhorse.run_task_now_v1` instead of
  `workhorse.dashboard_run_task_now_v1`, which is removed from the schema. The action now records
  the authenticated actor, the reason, and the request identity in its `promoted` event, matching
  the TypeScript dashboard server.
- **Type names.** Two exported type aliases take the names the TypeScript and Go SDKs already share:
  `workhorse.types.TerminalPolicy` becomes `DependencyTerminalPolicy` and
  `workhorse.types.NonReplaceableReason` becomes `EnqueueNonReplaceableReason`. Both new names are
  exported from `workhorse`, which neither old name was. Each old name stays in `workhorse.types` as
  a deprecated alias of its replacement, so no code has to change on this release. The aliases are
  removed in `1.0.0`.
- **`workhorse.dashboard_v1` type names.** Every type generated from a shared `dashboard/v1` wire
  type now carries the `Dashboard` prefix, so the module no longer declares a second `CancelStatus`
  and `JSON` beside `workhorse.types`. `CancelStatus`, `SendSignalStatus`,
  `CompleteHumanWaitStatus`, `JSON`, `QueueHealthReason`, `QueueHealthReasonCode`,
  `RetentionPolicyImpact`, and `MaintenanceLoopCadences` become `DashboardCancelStatus`,
  `DashboardSignalDeliveryStatus`, `DashboardHumanWaitCompletionStatus`, `DashboardJSON`,
  `DashboardQueueHealthReason`, `DashboardQueueHealthReasonCode`,
  `DashboardRetentionPolicyImpact`, and `DashboardMaintenanceLoopCadences`. The module is
  generated, so it carries no aliases: a caller that names one of the eight updates the name. No
  request or response payload changes.

### Upgrade notes

- **Schema version.** `0.1.0` stays at schema version 1, but its baseline is not the one the last
  beta installed: `workhorse.valid_tags` was renamed `workhorse.valid_tags_v1` and
  `workhorse.dashboard_run_task_now_v1` was removed. A database installed by any beta reports
  version 1 and passes the compatibility check, yet holds the old function names. You must recreate the database and
  install the new baseline with
  `npx --package @stablemates/workhorse@0.1.0 workhorse schema install`.
  This is the last release that asks for a recreation: from `0.1.0` the schema is frozen as the
  migration baseline, and later releases upgrade a database in place.

## 0.1.0b3 — 2026-09-01

Published to PyPI from commit `663c526805746786f12b3be3e151e8ce06c80057`, tagged
`python/v0.1.0b3`.

### Fixed

- The fix-forward release uploads PEP 740 attestations with its wheel and source distribution.
  The package behavior is unchanged from `0.1.0b1`.

## 0.1.0b2 — 2026-08-31

Published to PyPI from commit `0c15212cc5510501bbc9b74bd372fa480e77a1ff`, tagged
`python/v0.1.0b2`.

### Fixed

- The release workflow generated PEP 740 attestations but omitted them from the PyPI upload.
  The package behavior is unchanged from `0.1.0b1`.

## 0.1.0b1 — 2026-08-31

Published to PyPI from commit `6769c768d19861fb8c5c7ea3764e8d5abc62fcf4`, tagged
`python/v0.1.0b1`.

### Changed

- The distribution uses the Apache License, Version 2.0. Contributions require the
  repository `CLA.md`.

### Added

- Synchronous and asynchronous queue clients, workers, administrative clients, and an embedded
  WSGI dashboard implement the Workhorse SQL protocol through Psycopg and asyncpg.
- Handlers can use durable batches, timers, signals, human decisions, child jobs, progress, and
  checkpoints with the same fenced ownership rules as the TypeScript runtime.
- Synchronous handlers can suspend through named signal and human-decision waits, then replay the
  retained external value in the same logical attempt. Synchronous and asynchronous queue clients
  deliver attributed values with idempotency and typed conflict errors.
- `run_worker_process` adds bounded `SIGINT` and `SIGTERM` drain handling for the synchronous
  worker. A second signal exits with its conventional code, while an expired deadline exits with
  failure so PostgreSQL can recover active leases.
- Synchronous `Worker.handle_batch` delivery supports queue-isolated full and partial groups,
  explicit per-member outcomes, independent fences and retries, and durable batch evidence.
- Typed synchronous Psycopg and asynchronous Psycopg or asyncpg enqueue clients support delayed and
  recurring work, priority, atomic batches, idempotency, debounce, throttle, dependencies,
  caller-owned transactions, compatibility refusal, and shared SQL conformance.
