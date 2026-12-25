# Rust changelog

`workhorse` crate versions and release notes live here because the crate publishes to crates.io
from the release workflow's `crates-io` job, apart from the npm packages. It carries the version
the TypeScript packages, the Python distribution, and the Go module carry, because every tag names
one commit.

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

Requires **schema v143**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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
- **Termination.** An operator can call `Admin::terminate_task`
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

Requires **schema v134**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v134**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

### Limit activity chart reads

The dashboard can time out when the activity chart covers many tasks or the database keeps a long history.
Run `workhorse-schema migrate` to apply migration 0139 (schema 138). The chart now matches outcomes
to recent attempts and task types in the selected period. It still finds older rows when necessary.
The SDK still requires schema 134 and SQL protocol 5.

Before migration, [check the grants for custom dashboard roles](../docs/upgrading.md#upgrade-from-140-to-141).

## 1.4.0 — 2026-12-14

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v134**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

Use `send_inbox_signal` to send a signal before or during a wait on a full-tier task.
Set a handler version at enqueue. Pass that exact version on every inbox send.
Give `receive_signal` a stable ID for each signal. A retry returns the same payload
for that ID. A send to a legacy signal wait still requires an open wait.
Migration 0133 adds the inbox. The SDK requires schema version 134 and SQL protocol 5.

### A parent can use a sequence of named child joins

Set a handler version on the parent. A parent without one fails on a named join. Each child
can have its own handler version. It does not inherit the version of the parent.

Use `run_child_in`, `run_children_in`, or `run_children_all_in` to name each join. Replay the joins
in the same order. Each join can use the same child names as another join. A parent can have at
most 100 children in total. Do not mix named and unnamed joins in one parent.
Pass a join name of 1 to 200 characters first. Each join needs at least one child.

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

### Request cancellation of a child when the parent is canceled

Set `cancel_with_parent` to true on a single child or on each child you select in a set.
By default the child keeps running. A tick delivers the request. A child can finish before
delivery. An active child keeps its lease until it stops or the lease expires.

Migration 0130 adds this policy. The SDK requires schema version 134 and SQL protocol 5.
Run `workhorse schema migrate` before you deploy this release.

### Continue with a new task ID

A single full-tier handler can end with `context.continue_as_new(&payload).await?`.
The source succeeds with JSON null. The successor keeps the handler version and deadline, but starts without the
source history. See [bounded continuation](../docs/architecture/lifecycle.md#bounded-continuation)
for restrictions and cancellation. Migration 0134 adds this option. The SDK requires schema
version 134 and SQL protocol 5. Run `workhorse schema migrate` before rollout.

### A meter panic cannot stop `Worker::new`

The worker makes each instrument on its first value. If the meter panics, only that value is lost.
The next value tries again. The two enqueue counters also retry separately within one batch.

### Charge a named budget before a checkpoint operation

Full-tier handlers outside a batch can use `checkpoint_with_permit` or
`checkpoint_with_input_and_permit`. Use `CheckpointPermit::new("provider")` for one token.
Use `.with_cost(2)` for two tokens. Only the input determines the fingerprint.

The first overlapping call for a name selects the permit. A stored result costs nothing.
If tokens are insufficient, the task can suspend and restart in the same attempt.
Do not call a checkpoint, suspension or child method from the operation or wait for another
checkpoint. Use the task ID and checkpoint name as the provider key. A crash before the save
can repeat the charge and the operation.

The database role of a Rust worker that uses checkpoint permits needs `USAGE` on the
`plpgsql` language. Return connections to the worker pool outside a transaction. Before each
permit decision and permitted save, the worker runs a separate `DO` block. PostgreSQL lets
the block commit only its own empty transaction. If the check fails, including for an open
or failed transaction, the worker discards the connection and returns an error.

At shutdown, the worker stops a pending permitted operation. It does not stop a pending
ordinary checkpoint operation. If the permitted operation returns a value, shutdown alone
does not stop the worker from saving the value and completing the task.

### Identify a failed task that blocks redrive (SM-2135)

Migration 0119 moves the schema to version 118.
Run `workhorse schema migrate` before you roll out the new processes.
If a new copy needs a task type above 256 UTF-8 bytes, a dry run and execution both refuse the
page. The SDK reports `Error::RedriveNameSizeLimit`
with the source ID. The dashboard returns 400 `BAD_REQUEST` with that ID for a single redrive,
a page, or a dry run through `previewRedriveDeadLetters`. No copy or event on the page remains.
An unchanged retained request still replays its original target. A dry run also reports a conflict
if the actor or reason changed.

### Cooldown for a named budget

Full-tier handlers, including batch handlers, can call `context.cooldown(budget_name, delay).await`.
The SDK rounds the `Duration` to the nearest millisecond, half up. Use 1 through 86,400,000 ms.
The call returns the `DateTime<Utc>` when the budget starts to refill. If the budget does not
exist or has no rate limit, the call returns `Ok(None)`.

Migration 0118 adds cooldown. Migrations 0120 and 0121 add and validate the cost of a named budget.
Migration 0124 adds checkpoint permits. The SDK requires schema version 134.
Run `workhorse schema migrate` before you deploy this release.

### Set the cost of a task for a named budget

On the full tier, set `EnqueueOptions.budget_cost` to `Some(2)` to set a cost of 2 for the
budget in `EnqueueOptions.budget`.
The cost must be an integer from 1 to 1,000,000 and requires a named budget. The default is 1.
If the cost is 1 or you omit it, the SDK sends the same request as before.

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
- The Rust SDK returns `Error::NameSizeLimit { kind, actual_bytes, max_bytes }` before any
  statement. An enqueue, a task group callback or member, the queue of a child task, `sync_schedules`,
  `sync_contracts`, and `Worker::new` return it. A longer default queue returns it at the first
  call that uses it.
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

Use `RateLimit::every(interval_ms)` for a queue, a key, or a named budget.
Specify the interval in whole milliseconds. PostgreSQL checks the range at synchronization.
The rate has one token per interval and a burst of one.
A retry needs another token. The interval separates claims, not handler starts or HTTP requests.
No schema change is necessary.

### Schedule catch-up and the dashboard activity chart

- Migration 0116 moves the schema to version 115. Across a daylight-saving gap, `latest` selects
  the greatest due instant, even if its wall-clock time comes earlier.
- Migration 0117 moves the schema to version 116. During a retry or a durable wait, the dashboard
  activity chart now uses the same worker as the task list.

### The worker records drift before the tick and offers routines before schedules

The worker records drift for both due loops before the tick. It offers due routines after the tick
and before schedule evaluation. Slow routines can increase schedule lag. If the routine statement
fails, the worker skips schedules for that pass. The next `run_once` runs the tick but waits for
the routine interval before it offers the routines again. No schema change or upgrade step is
necessary.

### The worker records the maintenance and schedule metrics, and the queue the enqueue counters

Before, with the `opentelemetry` feature, the Rust worker wrote only log records for its
maintenance passes and schedule firing. An alert on `workhorse.maintenance.errors` or
`workhorse.schedule.lag` did not see a fleet of Rust workers. The Rust queue also recorded no
enqueue counter.

Now the worker records `workhorse.maintenance.runs`, `.rows`, `.duration`, `.errors`, and
`.drift`, and `workhorse.schedule.fired` and `workhorse.schedule.lag`, with the names, units, and
attributes of TypeScript (SM-2107). A routine phase carries the loop `background_routines`, or
`statistics_rollup` for a `stat_` phase. The queue records `workhorse.tasks.enqueue.outcomes` and
`workhorse.tasks.enqueued` for each enqueue, also for the members of a task group (SM-2106). If
the meter panics at a value, that value is lost, and the pass or the enqueue keeps its result. For a request with an empty queue name, the counters and the debug record of the outcome now name the default queue, where the task goes. Before, the debug record named an empty queue.

After a failed routine statement, the next `run_once` call now offers the background routines again,
as TypeScript does. Before, it waited one full routine interval. The routine drift starts from the
last pass whose routine statement succeeded.

### A panicking meter no longer stops the heartbeat

Before, with the `opentelemetry` feature, a meter that panicked at a worker value ended the task of
that step. A panic at `workhorse.worker.heartbeat.failure`, `workhorse.worker.heartbeat.round_failure`,
or `workhorse.worker.heartbeat.late_renewal` ended the heartbeat loop, so no later round renewed a
lease. A panic at the rejection count also stopped the status of that lease, so a cancel request did
not reach the attempt. A panic at the round failure count came before the warning of the round.

Now the worker stops a panic of the meter at each instrument call, as `record_cancellation` and
`record_redrive` do. The value is lost, and the step keeps its result (SM-2110). This applies to each
worker instrument. The panic hook of the process still gets the panic. The SDK now also drops the
payload of each panic that it stops. Before, it kept each payload in memory, also for a `tracing`
subscriber that panics.

### A claim error or a failed settlement write ends the worker run

Before, a Rust worker kept running after a claim error. It logged the warning "task claim failed",
waited as after an empty claim, and claimed again. A supervisor and a readiness probe then saw a
live worker that claimed nothing. The worker also kept running after a failed settlement write, and
`Worker::run` returned that error only at the stop.

Now each of these errors ends the run, as in the other six SDKs (SM-1830). A claim that panics is
also a claim error, as in Go. The worker starts no
other claim, runs the tasks that its claims already returned, and drains as for a shutdown.
`Worker::run` then returns the first of these errors. A supervisor must start the worker again.
When a run has more than one failure, the error that `Worker::run` returns is not part of the
contract. If `Worker::run` returns a maintenance error or `Error::ShutdownIncomplete`, the worker
logs the first claim error or failed execution as "worker run failed". Before, that record said
"task execution failed".

### The handler span records its outcome

The `workhorse.handler` span now carries `workhorse.handler.outcome`, as the span of the other six
SDKs does (SM-2109). The value has the rules of the TypeScript and Go spans, not of the metric
outcome. A `fail_v2` or `release_owned_v1` answer gives the status that PostgreSQL returned, such as
`ready`, `scheduled`, or `released`. A lost lease is `stale`, and an attempt timeout is
`timeout_exceeded`. If the reconciliation after a `stale` answer fails, the span records `unknown`
instead of `stale` (SM-2130).

### A release writes its record for each answer

The worker now writes `workhorse.task.release_processed` for each answer of `release_owned_v1`, as
the other six SDKs do (SM-2086). Before, it wrote no record for `cancel_requested` and `stale`. The
record now carries the answer of PostgreSQL in `workhorse.release.status`. Before, it carried
`timeout` for `timeout_exceeded` and `lease_lost` for `not_due`.

### A release wait keeps its deadline when the heartbeat connection returns

Before, a closed claim gate ended a release wait. After the heartbeat connection returned, the
worker could claim again a task that no handler of the worker can run, before the poll interval
ended. Now a release wait keeps its deadline, as in the other six SDKs (SM-2086). An ordinary empty
wait still ends, so the worker claims new work at once, also when the gate closes and opens again
before the dispatch loop reads it. The dispatch loop now reads a pause before the claim gate, as
TypeScript and Go do. Thus a pause and a resume while the gate is closed end a release wait.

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

- Before, the host sent an integral float, such as `1.0` or `7.0`, to SQL as a float. SQL refused it
  in an integer field such as `page`, so the host answered 500. Now the host sends the integer.
- The host already refused a number past the double range in each field, because `serde_json`
  refuses it. That does not change.

### A worker writes its log records to standard output as JSON lines

Before, a worker without a `tracing` subscriber discarded its log records. Now it writes each
worker record to standard output, one JSON object on each line, in the format that each Workhorse
SDK writes
([ADR 0131](../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
To write no record, set `WORKHORSE_LOG_LEVEL=off`. A process that writes data to standard output
and also runs a worker must set `WORKHORSE_LOG_LEVEL=off` or install a `tracing` subscriber.

- If a `tracing` subscriber is current on the thread that writes a record, the record goes to that
  subscriber only, as before. The worker checks this for each record. A global default, such as
  `tracing_subscriber::fmt().init()`, gets each worker record. A scoped default from
  `tracing::subscriber::set_default` is current only on its thread, so a record of a task on
  another thread of the runtime goes to standard output.
- To send each record to another place, install a global `tracing` subscriber before the run. A
  subscriber that drops the records, such as a filter for the crate of the application only, is an
  opt-out too.
- The standard output route makes no `tracing` event. Thus the `tracing` features of the
  application, such as `max_level_off` and `log-always`, do not remove or copy a record on it.
- `WORKHORSE_LOG_LEVEL` sets the threshold of standard output: `debug`, `info`, `warn`, or `off`.
  The default is `info`. `Worker::new` now returns `Error::InvalidArgument` with the message
  `WORKHORSE_LOG_LEVEL must be debug, info, warn, or off` for another value, also when a
  subscriber is installed. The variable does not filter the records of a subscriber.
- A record of a `Queue` or `Admin` that the application calls, also from a handler, goes to
  `tracing` only, as before.
- A write to standard output waits while the reader of the output does not read, as `println!`
  does. If the reader of a pipe ends, the worker stops writing records, reports this once to
  standard error, and continues.
- `workhorse.task.completed` is now a debug record in each channel. A successful task gives one
  info record, `workhorse.task.execution_finished`.
- Each task record of a worker now carries `workhorse.queue.name`.
- A failed heartbeat round writes the new warning `workhorse.worker.heartbeat_round_failed` with
  `workhorse.worker.id`, `workhorse.heartbeat.failure_reason`, and `error.type`. Before, it wrote
  the warning `heartbeat round failed; retrying` without an event name.
  When the workers on one pool share a failed heartbeat transaction, each worker writes one such
  record through its own sink, with the `error.type` of the original error.
- The workers on one pool share one heartbeat connection and one notification listener. The
  diagnostics of these connections use the sink settings of the worker that opened them. Each
  worker writes the records of its own tasks with its own settings.
- The body of `workhorse.worker.reporter_failed` names the reporter with its shared value, such as
  `Workhorse worker registration_error reporter failed`. A subscriber still gets the record at
  error. Standard output gets it at `WARN`.
- On standard output, `workhorse.worker.queues` is a list of strings. A subscriber still gets the
  JSON text of the list, because `tracing` 0.1 records only primitive values.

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

Requires **schema v112**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.2.x to 1.3.0

**Migrate the schema before any 1.3.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.3.0 crate. Migration 0113 moves the schema from version 111
to version **112**, and the SDK compatibility floor rises from **110** to **112**, so
`Queue::assert_compatible` refuses a schema below version 112. A 1.2.x process keeps working on
schema 112, so the upgrade is a rolling deployment.
The `workhorse-schema migrate` command of this release applies the same steps without Node.js.

[The upgrade notes](../docs/upgrading.md#upgrade-from-12x-to-130) give each migration and step.

### A task group can have a name

Before, a task group had only a UUID, so an operator could not find a group by what it does. Now
`TaskGroupCallbacks` has a `name` field and a `with_name` method, and both `Queue::create_task_group`
and `Queue::task_group` give the name to the new group. The name is a label for a person, for
example `nightly import 2026-12-09`. It is not unique, and no call changes it. Workhorse trims space
characters from it. The trimmed name must have 1 to 200 characters, or the create call fails with
SQLSTATE `P0001` and creates no group. The crate does not check the name itself, so each SDK
rejects the same names. A group without a name has `None`.

`TaskGroup` has a new `name` field. Each call that returns a group gives the name:
`Queue::get_task_group`, `Queue::seal_task_group`, `Queue::find_task_group`, the two create calls,
`HandlerContext::task_group().get()`, `Admin::get_task_group`, and `Admin::cancel_task_group`. Both
structs are `#[non_exhaustive]`, so the new fields do not break a caller.

The crate now calls `create_task_group_v2`, `get_task_group_v2`, `seal_task_group_v2`,
`cancel_task_group_v2`, and `task_group_for_task_v2`. These functions come from schema version
**112**, so the crate needs schema 112. Run `workhorse schema migrate` before you upgrade the crate.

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

Requires **schema v110**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.1.x to 1.2.0

**Migrate the schema before any 1.2.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.2.0 crate. Migrations 0111 and 0112 move the schema from
version 109 to version **111**, and the SDK compatibility floor rises from **109** to **110**, so
`Queue::assert_compatible` refuses a schema below version 110. A 1.1.x process keeps working on
schema 111, so the upgrade is a rolling deployment.
The `workhorse-schema migrate` command of this release applies the same steps without Node.js.

[The upgrade notes](../docs/upgrading.md#upgrade-from-11x-to-120) give each migration and step.

### `serde_json` 1.0.157 in the lockfile

The lockfile of the repository moves `serde_json` from 1.0.154 to 1.0.157, which fixes two RustSec
advisories. A crate that depends on `workhorse` resolves `serde_json` from its own lockfile, so run
`cargo update -p serde_json` there.

### Install and migrate the schema without Node.js

Before, a Rust deployment ran `workhorse schema install` and `workhorse schema migrate` of the
Node.js CLI, so its pipeline needed Node.js 22. Now the crate runs the two steps itself
([ADR 0128](../docs/decisions/0128-drive-sdk-schema-runners-from-a-pre-rendered-schema-plan.md)).

- The new `workhorse::schema` module has `install`, `install_url`, `migrate`, and `migrate_url`.
  They send the SQL of the schema plan that the crate embeds at compile time. They read no file at
  run time. `install` and `migrate` use a `tokio_postgres::Client` that you connect. If you cancel
  such a run, discard the client.
- A run refuses a client that is inside a transaction, with
  `SchemaErrorKind::ConnectionInTransaction`. Thus the install script cannot commit the work of
  your transaction. The probe is `SAVEPOINT workhorse_schema_probe`, which the schema plan does not
  hold. It changes no data. The runner sends it after the format check, so a plan in another format
  is refused before any query.
- If the install script fails, the runner sends `ROLLBACK`, and then it gives the error of the
  driver unchanged. Thus the connection of the caller is usable again.
- `install_url` and `migrate_url` open their own connection. If you cancel such a run, the runner
  sends a cancel request for the running query and closes the connection. PostgreSQL then rolls
  back the step and ends the session, so no lock stays.
- The new `tls` feature gives `install_url` and `migrate_url` TLS with rustls. They read `sslmode`
  and `sslrootcert` of the URL as libpq does. `verify-ca` verifies the certificate chain, and
  `verify-full` also verifies the host name. `prefer` and `require` verify nothing, unless
  `sslrootcert` names a root certificate file. Without `sslrootcert`, the verify modes use the root
  certificates of the platform. Without `tls`, they refuse a URL that asks for TLS, unless the
  URL gives only Unix sockets.
- The runner supports `sslnegotiation=direct`: each TLS connection offers the `postgresql` ALPN
  protocol. With direct TLS, a server that does not select that protocol gets no startup message
  and no cancel request, as in libpq. A URL with `hostaddr` and no `host` cannot use
  `verify-full`, because that mode needs `host` for the name check. Unlike libpq, the runner
  refuses a `hostaddr` with an IPv6 zone, such as `fe80::1%eth0`, with
  `SchemaErrorKind::InvalidDatabaseUrl`.
- With direct TLS over TCP, `sslmode=disable` and `sslmode=prefer`, the default, could send the
  startup message in plain text. The startup message holds the user name and the database. Now,
  with direct TLS, the runner refuses these two modes before it connects, if the URL gives a TCP
  host or a `hostaddr`. libpq also refuses them. The `SchemaErrorKind::Connection` sentence is
  "With sslnegotiation=direct, sslmode must be require, verify-ca or verify-full."
- The runner does not apply this check to a URL that gives only Unix sockets and no `hostaddr`,
  because a Unix-domain socket uses no TLS.
- The Node.js CLI reads `prefer`, `require`, and `verify-ca` as `verify-full`. To keep that check
  with the Rust runner, set `sslmode=verify-full`.
- A Unix-domain socket uses no TLS, as in libpq. The runner ignores `sslmode`, `sslrootcert`, and
  `sslnegotiation` for it, and sends no TLS request. Before, `require` and the verify modes failed
  on such a socket. A TCP host in the same URL keeps the TLS options of the URL.
- With `verify-full`, the certificate of the server must name the host in a Subject Alternative
  Name: a DNS name for a host name, or an IP address for an address. Unlike libpq, the runner does
  not use the Common Name when the certificate has no such name. Reissue such a certificate with a
  Subject Alternative Name.
- If the connection of the `workhorse-schema` binary uses TLS and does not verify the server
  certificate, the binary writes one line on standard error before its other output:
  `Warning: The connection to PostgreSQL uses TLS, but the command does not verify the server certificate. Set sslmode=verify-full in the database URL to verify it.`
  The exit code does not change. A connection without TLS, a connection that verifies the
  certificate, and a connection that did not open give no warning. The Python and Go commands write
  the same line. `install_url` and `migrate_url` write no warning. The binary gets the TLS state
  from the hidden module `workhorse::schema::cli` of the `cli` feature, which is not for other
  callers.
- `connect_timeout` bounds the connection to each address of each host: the TCP connection, the
  TLS handshake, and the startup, as in libpq. tokio-postgres bounds only the TCP connection. If
  the last address does not answer in time, the error is "Could not reach PostgreSQL
  (ETIMEDOUT).", as in the Python and Go runners. Without `connect_timeout`, the runner waits for
  the server, as libpq does.
- The runner tries each host, and each address of a host name, until one connects. If none
  connects, the error is the first refusal of PostgreSQL, such as 28P01, as in libpq and pgx.
  Unlike libpq and pgx, the runner tries the next address after a refusal, as tokio-postgres does.
  Thus a later server can accept the connection, and a later server that does not answer delays
  the refusal until `connect_timeout`.
- The runner reads `tcp_user_timeout` in milliseconds and accepts `keepalives_count`, as libpq
  does. tokio-postgres alone reads `tcp_user_timeout` in seconds and knows the count only as
  `keepalives_retries`, which the runner still accepts.
- SCRAM channel binding hashes the server certificate with the hash of its signature algorithm, as
  RFC 5929 requires. The runner reads RSA, RSASSA-PSS, and ECDSA certificates with SHA-256,
  SHA-384, or SHA-512, and MD5 and SHA-1 change to SHA-256. For RSASSA-PSS, the hash comes from the
  parameters of the signature. Other algorithms, such as Ed25519, give no channel binding. An
  RSASSA-PSS signature with an MGF1 hash that OpenSSL does not know gives no channel binding, as
  in OpenSSL and Go.
- When the connection does not open, the error has `SchemaErrorKind::Connection` and a fixed
  sentence. It keeps no text of the server, because a proxy can quote the password there. A
  certificate that does not verify gives a fixed sentence that names the cause: the root or the
  host name.
- `MigrateOptions::with_lock_timeout` sets how long a step waits for a table lock. The default is
  5000 ms, and `Duration::ZERO` gives no limit. The run refuses a value that is not a whole number
  of milliseconds or that is above 2147483647 ms, before it connects.
- `MigrateReport` gives the start version, the finished version, and the contract step that the run
  stopped before. A run never applies a contract step.
- A `SchemaError` has the sentence of the schema plan as its message, and a `SchemaErrorKind`. When
  PostgreSQL gave the cause, `source()` gives the `tokio_postgres::Error`. A database URL that does
  not parse gives `SchemaErrorKind::InvalidDatabaseUrl`, whose message does not quote the URL.
- The new `cli` feature (1.2.0 or later) builds a `workhorse-schema` binary:
  `cargo install workhorse --features cli`.
  It turns on `tls`. It reads the database URL from `--database-url`, then `WORKHORSE_DATABASE_URL`,
  then `DATABASE_URL`. Prefer the environment variables, because other users of the machine can read
  a `--database-url` value in the process list. `workhorse-schema install` and `workhorse-schema migrate` take the options of
  the Node.js CLI, and give its report lines, `Cause:` lines, and exit codes. They print no stack
  trace. They never print the URL, a positional argument, or the value of an option, so some usage
  errors and connection errors have fixed text. A failed connection names the address only when the
  URL holds an IP address. The address holds only the numeric IP and the port, never an IPv6 zone.
  `schema status` and `schema contract` stay in the Node.js CLI.

### The worker warns about a late heartbeat renewal

A worker container can get too little CPU, for example during a deploy. Then its heartbeat rounds
run late, and a lease can expire while its task still runs. Before this change, the operator saw
the problem only in the `lease_expired` attempts. A renewal that PostgreSQL accepted late left no
record (SM-2103).

Now the worker reports a late renewal. A renewal is late when PostgreSQL accepts it and the local
lease window before it had less than one heartbeat interval (`WorkerOptions::heartbeat_interval`)
left when the answer arrived. For each heartbeat round with a late renewal, the worker writes one
warning, `workhorse.worker.heartbeat_late`. The record carries `workhorse.worker.id`,
`workhorse.task.count`, the smallest remaining time in `workhorse.heartbeat.margin_ms`, and the
threshold in `workhorse.heartbeat.interval_ms`.

The worker also counts each late renewal in the new counter
`workhorse.worker.heartbeat.late_renewal`, with the unit `{renewal}` and no attributes. The worker
measures both times on its monotonic clock. Every SDK uses the same names and the same rule. The new
log event and the new instrument are additions.

The worker now judges an accepted renewal by the time its answer arrived, not by the time the
execution task read it. Before, an execution task that ran late, for example on a busy
single-threaded runtime or behind a slow `tracing` subscriber, could refuse a renewal that
PostgreSQL accepted inside the lease window, and the task ended as a lost lease. When the watchdog
fires, the execution task first applies a renewal that is still waiting, and leaves a later verdict
for the regular path. A renewal whose answer arrived after the window ended still does not open it
again.

### Set a default retry policy for a queue

Before, each task carried its own retry policy, and a task without one used the default of each
path. Now `Admin::set_queue_retry_policy(queue, policy, audit)` sets a default retry policy for a
queue, and `Admin::get_queue_retry_policy(queue)` reads it. An enqueue copies the default into each task
of the queue that has no retry policy of its own. A later change of the default does not change a
task that Workhorse accepted before it. A `None` policy clears the default. An empty queue name is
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

## 1.1.0 — 2026-12-05

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v109**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.0.x to 1.1.0

**Migrate the schema before any 1.1.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.1.0 crate. Migrations 0108, 0109, and 0110 move the schema
from version 106 to version **109**, and the SDK compatibility floor rises from **99** to **109**,
so `Queue::assert_compatible` refuses an older schema. A 1.0.x process keeps working on schema 109,
so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-10x-to-110) give each migration and step.

### A worker claims only the task types that it has handlers for

Before, a claim took the ready tasks of every type. A higher-priority task without a handler thus
came first in each claim, and the worker released it each time. The lower-priority tasks that the
worker could run waited behind it (SM-2085). Now each claim of `Worker::run` and
`Worker::run_once` names the types of the handlers that `Worker::handle` and `Worker::handle_batch`
registered. The full-tier claim uses `claim_many_v2`, and the fast-tier claim and the fused
completion claim use `complete_many_and_claim_v2`. A task of another type stays ready, keeps its
attempt, and gets no `claimed` or `released` event. The worker reads the types at each claim, so a
handler that you register after the worker starts takes part in the next claim. A worker without a
handler claims no task.

The worker still releases a task that a claim returns without a handler, and the release run of
[ADR 0126](../docs/decisions/0126-claim-past-the-tasks-that-no-handler-serves-before-the-release-wait.md)
does not change. Such a claim comes from an SDK before this release or from a direct call of a v1
claim function.

### Startup grace period before `workhorse.worker.polling_only`

A continuous worker with a notification subscription now waits 5,000 ms for `LISTEN` to connect
before it logs `workhorse.worker.polling_only`. If a connected listener drops later, the worker
logs the warning at once for that disconnect (SM-1835).

### Lifecycle, TLS, contract, and dashboard host fixes

- Add `ListenTls` and `WorkerOptions::listen_tls` so callers can pass a `tokio_postgres` TLS
  connector for `LISTEN` connections (#1343).
- Keep a cancelled batch member waiting for its running callback, unregister a task from the
  heartbeat loop immediately on rejection, probe queue tier before returning early on
  `fast_limit == 0`, enforce finite JSON on `Serialize` entry points, and bound exact decimal
  `multipleOf` validation (#1343).
- Upgrade OpenTelemetry dependencies to `opentelemetry` 0.33.1, `opentelemetry_sdk` 0.33.1, and
  `tracing-opentelemetry` 0.34.0 (#1360).
- The Rust dashboard host adds queue mutation capability flags (`canPause`, `canPurge`,
  `canSetTier`, `canSetHistory`) (SM-1610), enforces cross-field and non-blank string validation,
  sends `Allow: POST` on 405 responses, and passes the cached queue health snapshot to `queues`,
  `settings`, and `system` reads (#1343).

## 1.0.0 — 2026-11-25

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

1.0.0 is the first stable release. It changes the promise of the release, not the code. The crate
has no API or behaviour changes in 1.0.0. The only change to the software is a label: the dashboard
of the crate no longer shows the "Public beta" badge beside the version.

The README of the crate no longer carries a release notice. [What SemVer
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

Requires **schema v99**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

### Upgrade from 0.16.x to 0.17.0

**Roll out the new processes. The schema does not change.** 0.17.0 adds no migration. The schema
stays at version **106**, and the SDK compatibility floor stays at **99**. A 0.16.0 database needs
no `workhorse schema migrate`. 0.16 and 0.17 processes can run on one database at the same time, so
the upgrade is a rolling deployment.

**Telemetry changes in every SDK.** In each SDK, 0.17.0 aligns the signals below with the TypeScript
records. Thus an alert or a dashboard that you built on 0.16.0 numbers can move after the upgrade.
Examine each alert and dashboard that reads these signals. Some differences between the SDKs stay,
such as the `error.type` value of each language. [`docs/parity.md`](../docs/parity.md) lists them:

- The error status of the `workhorse.handler` span. The span gets the error status only for a
  handler error that goes to `fail_v1` and for a failed statement. Before, a cancellation, a
  timeout, a deadline, a retry, and a lost lease also gave the error status, and a failed statement
  did not. An alert on spans with the error status can fire less often.
- `workhorse.tasks.retried`. The Rust count does not change. The TypeScript worker now also counts a
  retry that an attempt timeout schedules after a refused completion.
- The redrive and cancellation counts. The admin now counts `workhorse.tasks.redrive`, and the queue
  now counts `workhorse.tasks.cancellation`. Before, the crate counted neither.
- `workhorse.handler.executions`. An attempt without an outcome is no longer counted, and a refused
  acknowledgement of a delivered cancellation no longer counts as `lease_lost`.
- Log events. The crate now writes 38 more TypeScript log events, such as the enqueue events at
  debug. `workhorse.worker.registered` comes only when the registration changes. The diagnostic
  records carry `error.type`, not the error text, and `workhorse.worker.queues` is JSON text.

**The .NET log records use new keys.** This is a breaking change for each query of .NET log records.
Each record of the .NET `Workhorse` package now carries its values under the `workhorse.*` keys of
the TypeScript record and under `error.type`. Before, it carried them under the names of its log
template, such as `WorkerId` and `ErrorType`. A query that reads a template name finds no .NET
record after the upgrade. [`dotnet/CHANGELOG.md`](../dotnet/CHANGELOG.md) gives each old and new
key. A query that reads only Rust records does not change for this reason.

**Fast-tier dispatch changes for a worker with a concurrency of 5 or more.** ADR 0076 changes two
rules for the worker of each SDK (SM-1833). At a concurrency of 5 or more, the refill batch is 2 or
more. Rule 13: while a plain claim is in flight, a fused completion below the refill batch now
claims the slot of its own task. Before, it claimed 0 tasks, and the worker could stay in plain
claims. Rule 17: a worker with more than one queue skips one fused refill when another queue had no
claim for one fairness interval. The interval is `poll_interval`, but at least 250 ms. Thus the
number of plain claims and of fused claims for each completion changes, and a claim rate on a
dashboard can move. A worker with more than one queue now claims from its other queues during a
fast-tier backlog.

[The upgrade notes](../docs/upgrading.md#upgrade-from-016x-to-0170) give each step.

### The repository lockfile resolves `url` 2.5.9 (RUSTSEC-2026-0592)

RUSTSEC-2026-0592 reports a stack overflow in `Url::origin()` on nested `blob:` URLs in `url` 2.5.8.
The crate gets `url` through `sqlx`. The `Cargo.lock` of the repository now resolves `url` 2.5.9, so
the tests, the release check, and the packaged-crate consumer build with the fixed version (#1294).
The dependency ranges of the crate do not change. An application keeps the `url` version of its own
`Cargo.lock`, so run `cargo update -p url` if it resolves 2.5.8.

### A lost lease after the shutdown is not a failed settlement

A handler ends after the shutdown cancellation, and the worker completes or releases its task.
PostgreSQL refuses the write, and the reconciliation finds a lost lease. The worker logged
`workhorse.worker.shutdown_settlement_failed`, although no write failed. The run already ended
without an error, and the outcome was already `lease_lost`. The worker now writes the record only
for a write that fails for another reason, as the other six SDKs do (SM-2074).

### A failed expiry request after the handler returned gets its record

A handler returns while the `expire_owned_v1` request of its deadline is in flight, and the worker
waits for the answer. If that request failed, the worker wrote no record, and the operator had no
sign of the failure. The worker now writes `workhorse.worker.expiration_request_failed` for it, as
the other six SDKs do. The record carries the task identity, the worker identity, and `error.type`,
and no error text (SM-2067).

### A worker reaches a task that it can run behind tasks that it cannot run

A worker with one slot claimed a ready task that it had no handler for. It released the task and
waited one poll interval before it claimed again. Each release put the task behind the other ready
tasks, but the worker waited again for each such task. Thus a task behind four such tasks waited
about 20 s with the default poll interval (SM-1905).

The worker now claims again at once after a claim that released every task, in `Worker::run`. This
release run ends at a claim that gets back a task that the run released, at its tenth claim, or at a
claim that returns no task. Then the worker starts the release wait, as before. All seven SDKs do
the same (ADR 0126).

- A worker that has no handler for its only ready task now releases that task at most twice in each
  poll interval, not once. With one slot, the second claim gets the task back and ends the run.
- `Worker::run_once` does not change.
- A task without a handler at a higher priority still keeps the worker from the lower-priority
  tasks, because the release keeps the priority. SM-2085 records the schema change for this case.

### A busy fast-tier queue no longer keeps the worker from its other queues

While one fast-tier queue had a backlog, the fused refill of each completion kept every slot. Thus
the worker did not claim from its other queues until the backlog ended. Now, if another queue had no
claim for one fairness interval, the next fast-tier completion claims no task, and the next plain
claim continues the queue rotation. The fairness interval is `poll_interval`, but at least 250 ms. A
worker with one queue does not skip a refill (ADR 0076 rule 17, SM-1676, SM-1833).

A fused completion also no longer claims with limit 0 while a plain claim for its cohort is in
flight. At a concurrency of 5 or more, its slot then waited for the next plain claim, and after one
free slot the worker could stay in plain claims. Now the completion always refills the slot of its
own task. The change needs no migration.

### The handler span gets the error status only for an error

An operator alerts on `workhorse.handler` spans with the error status. A heartbeat delivers a
cancellation, and PostgreSQL accepts the acknowledgement. The Rust worker gave that span the error
status, because it set the status from the outcome. It did the same for a lost lease, a refused
acknowledgement, a timeout, a deadline, and a retry. A failed statement, such as a failed `fail_v1`
or `release_owned_v1`, gave the span no error status.

Now the span follows the rule of the TypeScript worker. It gets the error status only for a handler
error that the worker sends to `fail_v1`, and for a failed statement. The worker records the handler
error before the write, so the span keeps the error status when PostgreSQL then reports a lost
lease. A lost lease, a cancellation, a timeout, a deadline, and a release give no error status. The
release of a task without a handler follows the same rule.

### A lost lease of a release does not stop the worker

A worker claims a task that it has no handler for, and it releases the task through
`release_owned_v1`. The release loses its lease: `release_owned_v1` answers `stale` and the
reconciliation finds no cause, or it answers `cancel_requested` and PostgreSQL refuses the
acknowledgement. TypeScript, Python, Ruby, the JVM, and .NET record the outcome `lease_lost` for
that activation and continue to claim. The Rust worker recorded the same outcome, but
`release_missing` returned the lost lease, so `run` and `run_once` ended with it.

Now the lost lease ends that activation only, and the worker continues. The handler metrics and the
`workhorse.task.execution_finished` record do not change. A release that fails in PostgreSQL is
still an error of the run.

### The admin counts each redrive result

An operator charts `workhorse.tasks.redrive` by `workhorse.redrive.status`. The chart shows how many
dead letters a redrive sends back to work. TypeScript counts each result of a single redrive and
each row of a bulk redrive, also of a dry run. Its dashboard calls the admin. The Rust SDK counted
none, so the chart showed only TypeScript redrives. `Admin::redrive`, `Admin::redrive_many`, and a
dashboard redrive now count each result once. The name, unit, description, and status values are
those of TypeScript. A bulk redrive adds each status once, with the number of its rows. As in
TypeScript, the admin counts the raw status before it checks the result. Thus a status of a newer
protocol is also counted. If the meter fails, the count is lost and the redrive result does not
change.

The count needs the `opentelemetry` feature. The admin reads the global meter provider each time it
counts. Thus a provider that the application registers after it builds the admin receives the count.

### The queue counts each cancellation request

An operator charts `workhorse.tasks.cancellation` by `workhorse.cancellation.status` to see how many
cancellation requests stop a task. TypeScript counts each `cancel_v1` result, and its dashboard
calls the queue. The Rust SDK counted none, so the chart showed only TypeScript requests.
`Queue::cancel` and a cancel from the dashboard now count each result once, with the same name, unit, description, and status values as
TypeScript. A task group cancel does not count its member tasks, as in TypeScript. If the meter
fails, the count is lost and the cancel result does not change.

The count needs the `opentelemetry` feature. The queue and the dashboard read the global meter
provider each time they count, so a provider that the application registers after it builds the
queue receives the count.

### An attempt without an outcome is not an execution

An attempt whose settlement fails has no outcome. The TypeScript worker records its
`workhorse.handler.duration` with the outcome `unknown`, and `workhorse.handler.executions` does not
count it. The Rust worker counted it as an execution with the outcome `unknown`, so a dashboard of
the execution count showed an outcome that the documented list does not have. The worker now
counts no execution for such an attempt. The duration and `workhorse.handler.runtime` stay.

The release of a task without a handler now records `workhorse.handler.duration` and
`workhorse.handler.executions` with the outcome `released`, and `workhorse.handler.runtime`, which
has no outcome, as the other workers do. Before, it wrote the handler log records but recorded no
handler metric.

### A refused acknowledgement of a delivered cancellation has no outcome

A heartbeat or an expiry request delivers a cancellation, and `acknowledge_cancel_v1` refuses it.
The worker settled nothing, but counted the attempt as `lease_lost` and wrote that outcome in
`workhorse.task.execution_finished`. The attempt now has no outcome, as in TypeScript, Python,
Ruby, the JVM, and .NET: its duration records `unknown`, the executions counter does not count it,
and the worker writes no execution record. The run continues. During the reconciliation of a
refused settlement, a refused acknowledgement after `fail_v1`, `release_owned_v1`, or
`expire_owned_v1` answered `cancel_requested` still reports `lease_lost`.

### A failing log subscriber no longer changes an operation

A log record must never change the result of an operation. Before, a `tracing` subscriber that
panicked unwound the queue, admin, dashboard, or worker operation that wrote the record.

- Each log record of the crate now goes through one internal macro that stops a subscriber panic.
  The operation keeps its result, and the handler runs.
- `Queue::task_group`, `Queue::add_to_task_group`, and `HandlerContext::task_group().add` now write
  the enqueue records, as `Queue::enqueue` does.
- `workhorse.task.failure_processed` now comes for each `fail_v2` answer, also for
  `cancel_requested` and `stale`, as in TypeScript.
- `workhorse.worker.polling_only` now comes each time `Worker::run` starts without a notification
  listener, also under `polling_only`, as in TypeScript.
- A claim without a handler now writes `workhorse.handler.started`, `workhorse.handler.finished`,
  and `workhorse.task.execution_finished` under a handler span, as in TypeScript.
- A settlement that fails writes no `workhorse.task.execution_finished`. Before, the record had
  the outcome `unknown`.
- The notification listener, the heartbeat connection, the heartbeat round, and the run failure
  diagnostics now carry `error.type`, not the error text.
- A heartbeat registration no longer copies the task type into a new allocation.

### The worker log records match the TypeScript records

A worker log record must be the same in each SDK, so that one alert reads the workers of all seven
SDKs. An exporter of log records does not copy the fields of a span, so a record must carry the
task identity itself.

- `workhorse.handler.started`, `workhorse.handler.finished`, `workhorse.task.execution_finished`,
  `workhorse.task.completed`, `workhorse.handler.missing`, `workhorse.task.release_processed`,
  `workhorse.task.failure_processed`, `workhorse.task.heartbeat_accepted`, and
  `workhorse.task.heartbeat_rejected` now carry the task identity of the TypeScript record.
- `workhorse.handler.finished` carries `workhorse.handler.duration_ms`, and
  `workhorse.task.execution_finished` no longer carries it. `workhorse.task.failure_processed`
  carries `workhorse.attempt.outcome` instead of `workhorse.task.state`.
- `workhorse.leases.recovered` carries `workhorse.recovery.rows_affected`,
  `workhorse.recovery.expired_leases`, and `workhorse.recovery.retried`.
- `workhorse.handler.batch_dispatched` is now info. The bodies of the handler, failure, batch, and
  swallowed-signal records are now the TypeScript bodies.
- `workhorse.worker.queues` is now the JSON text of the queue list, such as `["mail","billing"]`.
  `tracing` records no list value.
- `workhorse.task.claimed` carries `workhorse.task.attempt`, as in TypeScript.
- `workhorse.worker.registration_failed` carries `error.type`.
  `workhorse.worker.expiration_request_failed` no longer carries the error message in `error`.
- The worker diagnostic records for a failed claim, task execution, registration,
  deregistration, or maintenance pass carry `error.type` instead of the error message. A failed
  maintenance phase no longer writes a second warning with the PostgreSQL error text;
  `workhorse.maintenance.completed` records it.
- The dashboard now writes `workhorse.task.cancellation_processed`,
  `workhorse.task.signal_processed`, and `workhorse.task.human_wait_processed` for its actions, as
  the queue does.

### The crate writes the worker log events of the TypeScript SDK

The crate now writes 38 more events of the TypeScript union `WorkhorseLogEvent` through `tracing`.
Each event has the same name, level, and attributes as in TypeScript, and the same condition. The
`Queue` client writes the enqueue events (`workhorse.task.enqueued`,
`workhorse.task.enqueue_replayed`, `workhorse.task.debounced`, `workhorse.task.debounce_rejected`,
and `workhorse.task.throttled`), `workhorse.task.cancellation_processed`,
`workhorse.task.signal_processed`, `workhorse.task.human_wait_processed`, and
`workhorse.schedules.synchronized`. The `Admin` client writes the queue administration events
(`workhorse.queue.paused`, `workhorse.queue.resumed`, `workhorse.queue.tier_set`, and
`workhorse.queue.purged`), the redrive events, and `workhorse.worker.paused` and
`workhorse.worker.resumed`. The worker writes its life-cycle events (`workhorse.worker.started`,
`workhorse.worker.stop_requested`, `workhorse.worker.stopped`, and
`workhorse.worker.deregistered`), the registration events, `workhorse.worker.polling_only`,
`workhorse.handler.registered`, `workhorse.handler.batch_evidence_failed`,
`workhorse.worker.shutdown_settlement_failed`, `workhorse.maintenance.completed`, and the schedule
fire events. It also writes the settlement events (`workhorse.task.completion_rejected`,
`workhorse.task.cancellation_acknowledged`, and `workhorse.task.ownership_expired`),
`workhorse.task.heartbeat_accepted`, and the durable call events
(`workhorse.task.checkpoint_saved`, `workhorse.task.progress_updated`,
`workhorse.task.wait_processed`, and `workhorse.task.child_processed`).

The worker writes `workhorse.worker.registered` after the first registration and when the active
slots, the draining state, or the pause state changes. An unchanged refresh writes no event. The
crate has no public method that promotes tasks or prunes the worker registry, so it does not write
`workhorse.tasks.promoted` or `workhorse.worker_registry.pruned`. No event carries a payload, a
result, an error message, a cancellation reason, an idempotency key, or a progress or checkpoint
value.

## 0.16.0 — 2026-11-22

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v99**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v99**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

1. Each public record and enum is `#[non_exhaustive]`, with eight exceptions. Build a record in two
   steps, and give each `match` a fallback arm. See "Build records from a constructor, and give each
   match a fallback arm".
2. The crate no longer publishes its test hooks, the shutdown window constants, and the
   `__conformance-hooks` feature. See "Remove the test hooks, the shutdown window constants, and the
   conformance feature".

### Behavior changes

These changes can make code that worked on 0.12 act differently:

1. Each read of the embedded dashboard has a statement timeout. See "The embedded dashboard bounds
   each read and drops undeclared input keys".
2. The dashboard answers an unreadable request body with a fixed message. See "The dashboard answers
   an unreadable request body with a fixed message".
3. A failed maintenance pass ends `Worker::run`, and a supervisor must start the worker again. See
   "A failed maintenance pass ends `Worker::run`".
4. An enqueue refuses a queue name above 256 UTF-8 bytes, and a stored schedule with such a name no
   longer fires. See "Queue purge, tier read, queue name, and claim lease use their locks".
5. At repeatable read or serializable, an enqueue can fail with SQLSTATE `40001` after a tier change,
   and `set_queue_tier_v1` refuses these levels with `0A000`. See "Queue purge, tier read, queue
   name, and claim lease use their locks".
6. Schedule synchronization refuses an enabled schedule with a concurrency key on a fast-tier queue,
   with SQLSTATE `P1007`. See "One failed schedule no longer stops the schedule pass".
7. A signal to a terminal task with no wait of that name answers `stale`, not `not_waiting`. See
   "Three replay answers move to new function versions".
8. The worker cuts a long failure envelope and adds `"truncated": true`. See "A failure envelope has
   a size limit".
9. An oversized checkpoint value and each child limit refusal fail the task at once, with no retry.
   See "An oversized checkpoint value fails the task without a retry" and "Each child limit refusal
   ends the task".
10. Queue health reports the new degraded reasons `maintenance-failing`, `schedule-failing`, and
    `terminal-cleanup-stalled`. Code that switches on reason codes should accept them.

### Debounce and enqueue decide with the clock after their locks

Migration 0093 (`0093-decide-debounce-with-one-clock-and-keep-pending-debounce-keys.sql`) moves the
schema to version 92. A debounce request that waits for a lock past its window no longer writes a
second task, and it no longer deadlocks with run-now or a queue purge of its task. Maintenance keeps
the key of a pending debounced task, so a late request on a paused queue gets
`window_elapsed_pending`. An enqueue batch reads its timestamp after its locks. The migration does
not raise the SDK compatibility floor.

### A result that cannot be stored in the shutdown unwind window releases its task

A Rust worker stops, and at the end of the shutdown grace it cancels a handler. The handler then
returns a value that the task cannot store. For example, the value is above `result_max_bytes`, its
result contract refuses it, or it holds a NUL character. Before, the worker failed the attempt
through `fail_v1`, so a task on its last attempt failed because its worker stopped. Now the worker
returns the task to its queue through `release_owned_v1`. The task keeps its attempt, as it does
for a handler error (SM-1933, ADR 0117). A handler panic still fails the attempt.

A batch member now records the cancellation reason when the batch callback returns. Before, it
read the reason only after the batch failure evidence write. A stop during that write released a
failure that the callback returned before the stop. The member also keeps the error of the
callback, so the attempt record does not show the cancellation.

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
schedule pass of every offered namespace. Now each schedule runs in a subtransaction. A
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

### The embedded dashboard bounds each read and drops undeclared input keys

An operator opened an events page with a wide range, a search string, and an exact count. The read
ran with no time bound and held one connection of the application pool. Now the dashboard service
runs each read in its own read-only transaction with a transaction-local `statement_timeout`. The
default is `dashboard::DEFAULT_STATEMENT_TIMEOUT`, 15 seconds, and the new
`DashboardOptions::statement_timeout` field changes it. A read that PostgreSQL cancels answers the
`TIMEOUT` RPC error with status 408. The bound applies to a `deadpool_postgres::Pool` executor. A
read through a client or a caller transaction has no bound. The service also drops each input key
that the `dashboard/v1` contract does not declare, as the TypeScript host does (SM-1966, SM-2000).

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
and stores the target as sent. A different millisecond still answers `conflict`. The Rust
SDK sends a `DateTime<Utc>` in microseconds. Before the year 2000, the driver cuts toward 2000-01-01, so a time with digits below the microsecond moves up and can cross a millisecond (SM-1945).

A signal to a task that failed, completed, or was canceled before it declared the wait answered
`not_waiting` and recorded a `signal_rejected` event each time. A sender that tried again had no
end condition, and the events kept the task out of terminal cleanup. The SDK now calls
`send_signal_v2`. For a terminal task with no wait of that name, it answers `stale` and records no
event. A live task that has not reached the wait still answers `not_waiting` (SM-1946).

A task holds one child set. A handler that asked for a second set got `Error::Conflict`, which says
that the handler code changed. The SDK now calls `create_children_v2`, which answers
`limit_exceeded` for a second set in the activation that created or joined the first set. The SDK
raises `Error::LimitExceeded` with the name `child set`, and the worker still fails the task with no retry. A second, different `run_children` call in one activation returned `Error::Conflict` before any statement. It now returns the same limit error. A changed set
from another activation still raises the conflict error. The other child limit refusals now end the task too, as
a later entry states (SM-1956).

A group callback that failed to enqueue at the finish left only a `callback_failed` event. The
group snapshot now shows the failure on that callback. `TaskGroupCallback` gains the public field `failure`, an `Option<TaskGroupCallbackFailure>` with `code`, `message`, and `failed_at`. A struct literal of `TaskGroupCallback` must name the new field. Retention deletes this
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
`workhorse::dashboard::handler` now calls `override_retention_policy_v2`, `revert_retention_policy_v2`,
`override_maintenance_policy_v2`, or `revert_maintenance_policy_v2`. Each records the authenticated
actor, the reason, a preview and a digest of the request ID, and the time for each changed setting
in the new nullable `operator_audit` column of `retention_policy` or `maintenance_policy`. The
`settings` read shows it as `lastChanges.<setting>` of each policy, and the Settings page shows who made
the last change and why. A revert keeps its own entry. `override_*_policy_v1`, `revert_*_policy_v1`,
and each `sync_*_policy_v1` remove the entries of the settings whose value they change, so a setting
never names an actor who did not set its value (SM-1996).

### The dashboard can withhold error stacks and opens each derived record

`DashboardOptions::redact_error_stacks` of `workhorse::dashboard::handler` removes the stack of each worker error from task detail, the event feed, and event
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
`Error::CheckpointValueSizeLimit` gives the checkpoint name, the measured bytes, and the limit. The worker fails the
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
ended the task. The error is `Error::LimitExceeded` with the operation `RunChild` or `RunChildren`, or `Error::ChildResultLimitExceeded` for a join that is too large, and the failure
envelope records `Error`. The worker finds the error also when the handler wraps it. If a
handler relied on a retry after such a refusal, correct its calls, and then redrive the task
(SM-2025).

### A failed maintenance pass ends `Worker::run`

ADR 0078 rule 4 says that a failed maintenance pass ends the run, and the workers of the other six
SDKs follow it. The Rust worker logged `maintenance failed` and continued. Now a pass that fails,
also the first pass at startup and a failed schedule pass, stops the claims. The run drains the
tasks in flight within the grace period, as for a shutdown, and `Worker::run` returns the error of
the pass. `Error::ShutdownIncomplete` still comes first if the run abandoned a task. A phase error
that `tick_v1` reports in a row does not fail the pass. `run_once` returns the error of its pass, as
before. A supervisor must start the worker again after `run` returns an error (SM-2008).

### The expired-lease scan runs at most once in 500 ms

`tick_v1` ran the expired-lease scan of the full tier when no tick ran it within half the shortest
maintenance interval of the live registered workers. The scan reads every active lease. Thus one
worker with a `WorkerOptions::maintenance_interval` of 100 ms made the fleet scan every 50 ms. Its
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

If the request body stream of a dashboard RPC fails, the dashboard now logs the error and answers
400 `BAD_REQUEST` with the message `Malformed request. Ensure the request body is properly
formatted and the 'Content-Type' header is set correctly.` A body above the size limit keeps its
answer (SM-2043).

### Build records from a constructor, and give each match a fallback arm

A later release can add a field to a public record or a variant to a public enum. Before, each
addition broke a caller's struct literal or exhaustive `match`, so it needed a major release of the
crate after 1.0.0. Every public record with public fields and every public enum is now
`#[non_exhaustive]`, apart from eight that stay closed (SM-2038, ADR 0074):

- The options and query records, and the records that a caller builds with `new`. For example
  `WorkerOptions`, `EnqueueOptions`, `DashboardOptions`, `BatchOptions`, `TaskListQuery`,
  `DeadLetterQuery`, `Idempotency`, `Debounce`, `Throttle`, `Dependencies`, `ScheduleDefinition`,
  `EnqueueRequest`, `ChildTaskRequest`, `HandlerError`, `TaskContractVersion`, and the policy
  definitions.
- The records that the crate returns. For example `EnqueueResult`, `TaskSnapshot`,
  `TaskListPage`, `DeadLetter`, `TaskGroup`, `BatchItem`, the page cursors, the `*Details` error
  records, and `EnqueueColumn`.
- The enums whose values the protocol can extend. For example `TaskState`, `EnqueueOutcome`,
  `CancelStatus`, `QueueTier`, the task group enums, `EnqueueBind`, `EnqueueColumnType`,
  `EnqueueValue`, and the dashboard `ProcedureError`. The dashboard record `RpcError` is open too.

`AdminAudit`, `BatchResult`, `DebounceSchedule`, `DependencyTerminalPolicy`,
`ScheduleCatchupPolicy`, `policies::RateLimit`, `dashboard::Authorization`, and
`dashboard::Principal` stay closed. A caller builds each one as a complete value. New constructors
build the records that a caller builds and that had neither `Default` nor `new`:
`BatchOptions::new`, `Dependencies::new`, `BudgetDefinition::new`,
`ConcurrencyPolicyDefinition::new`, `RateLimitPolicyDefinition::new`, and `new` on each page cursor.

Change your code as follows:

1. Build a record with `Default::default()` or its `new`, and then set each other field that you
   need. A struct literal, also one with `..Default::default()` or `..Idempotency::new(key)`, does
   not compile outside the crate. Build `DashboardOptions` with `DashboardOptions::new(executor,
   authorize)`.
2. Read the fields of a record that the crate returns. Do not build one. Give a pattern that
   destructures it a `..` rest, and compare its fields in a test.
3. Give each `match` on an open enum a fallback arm. A `match` on `ProcedureError` or on
   `workhorse::Error` that decides what to do must treat the fallback as a failure. An enqueue
   transport must refuse a bind or a column type that it does not know, for example with
   `Error::InvalidArgument`.

### Remove the test hooks, the shutdown window constants, and the conformance feature

The crate published items that only its own tests used. 1.0.0 would govern them, so a change to the
dispatch loop or to the shutdown timing would need a major release (SM-2037). The crate no longer
publishes these items:

- `UNWIND_WINDOW` and `CLEANUP_WINDOW`. The worker keeps the same windows: 250 ms to unwind after
  the shutdown grace, and a cleanup window that ends 1 s after the deadline. "Schema and SQL
  protocol: Shutdown" in `docs/architecture/schema-and-protocol.md` states both values.
- `Worker::empty_wait_for_test`, `Worker::claims_in_flight_for_test`, and
  `Worker::hold_heartbeat_rounds_for_test`.
- The feature `__conformance-hooks`. Remove it from your `Cargo.toml` if you named it.
- `contracts::compile_stored_contract_schema`. Use `contracts::compile_contract_schema`.
- The methods that an `Executor` bound exposed: `rows`, and `read_pool` with the `dashboard`
  feature. The trait stays, and each executor type that implements it stays.

The tests that used these items now compile inside the crate. No worker or enqueue behavior changes.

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

### Worker warnings carry their event names

A failed expiry request while the handler runs logged a warning without `event.name` and
`error.type`, so an alert on `workhorse.worker.expiration_request_failed` did not see Rust workers.
The warning now carries that event name, `error.type`, the variant of `workhorse::Error`, such as
`Postgres`, and the task and worker identity (SM-2013). The retry does not change.

A handler can catch the suspension of a durable call and return. The task still suspends, but the
Rust worker wrote no record of the swallowed suspension. It now logs
`workhorse.handler.signal_swallowed` at warning level with `workhorse.handler.outcome = suspended`
and the task and worker identity, as the other SDKs do (SM-2016). Both records carry the identity
themselves, so a subscriber that keeps only warnings still sees it.

## 0.12.0 — 2026-11-07

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0091 and 0092 move the schema from
version 89 to version **91**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.11 process keeps working on version 91, because a
migration inside a major line only adds.

### The listener reconnect delay carries jitter

When PostgreSQL restarts, each notification listener reconnects with a delay that starts at 100 ms,
doubles, and stops at 5,000 ms. The Rust listener used the same delays in every process. Thus all
Rust listeners of a fleet reconnected at the same moments. Now the listener scales each delay by a
random factor from 0.9 through 1.1, as the TypeScript, Python, Ruby, JVM, and .NET listeners do.
The first delay, the doubling, and the cap do not change.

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

Requires **schema v76**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0088, 0089, and 0090 move the schema
from version 86 to version **89**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.10 process keeps working on version 89, because a
migration inside a major line only adds.

**Give each worker a pool with a maximum size of at least 3.** `WorkerOptions` no longer has
`shared_heartbeats`. Remove the field. If a worker pool has a maximum size below 3, set it to 3 or
more. The pool needs the heartbeat connection and at least two statement connections. The
notification listener opens its connection outside the pool (SM-1901).

### Breaking changes

- **`WorkerOptions::shared_heartbeats` is removed.** Every worker now reserves a dedicated
  heartbeat connection on its pool (ADR 0071). Before, `shared_heartbeats: true` let heartbeat
  rounds borrow ordinary pool connections and let a pool below 3 run. Then a heartbeat could wait
  behind claims and settlements, so a lease could expire and a task could run twice. Code that
  sets the field no longer compiles. `Worker::new` returns `Error::InvalidArgument` for a pool with
  a maximum size below 3 (SM-1901).

### Behavior changes

These changes can make code that worked on 0.10 act differently:

1. A zero `max_attempts` still selects the default. The SDK now refuses a `max_attempts` outside
   0 through 100 before its statement (SM-1857). See "A max_attempts above 100 is refused in
   the SDK".
2. The TypeScript `Queue`, `Admin`, and `Worker.runOnce()` now check the schema before their first
   statement (SM-1864). This SDK already did, so it does not change.
3. After a lease lapses while a handler runs, five SDKs now settle a due deadline or attempt
   timeout at once (SM-1884). These SDKs are TypeScript, Python, Ruby, the JVM, and .NET. They
   report `deadline_exceeded` or `timeout`, not `lease_lost`. This SDK already did, so it does
   not change.
4. Every SDK removes the heartbeat opt-out (SM-1899, SM-1901, SM-1902). In this SDK, code that
   sets `WorkerOptions::shared_heartbeats` no longer compiles, and `Worker::new` returns
   `Error::InvalidArgument` for a pool with a maximum size below 3. See "Breaking changes".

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

The Rust dashboard backend serves the shared dashboard browser bundle. After 0.10.0, a dependency
update moved the dashboard to Mantine 9.7.4 and rebuilt that bundle (SM-1839). The crate now carries
the rebuilt `read-surface-1.tar.gz`. Its `bundle.json` records the sha256
`a7d61ed1d0433e38a8d227cbcc8f98a0bf668f2d3bb1d47391b1882fd69bf795`.

The `dashboard/v1` procedures and the read surface version do not change (SM-1858).

### The dashboard page tells each cache not to store it

The dashboard page holds `window.workhorseDashboard`, which contains the `auditActor` of the
operator. Before this change, the Rust dashboard backend sent the page with only `Content-Type`. A
shared cache in front of the application could store the page by heuristic. A later visitor could
then get the stored page and see the actor name of an earlier operator. A browser could also show
the page from its cache after logout (SM-1870).

Now the Rust dashboard backend sends the page with `Cache-Control: no-store`, as the TypeScript host
does. Each asset keeps `Cache-Control: public, max-age=31536000, immutable`.

### A max_attempts above 100 is refused in the SDK

Before this change, `EnqueueOptions::max_attempts` and `ScheduledTask::max_attempts` above 100
reached PostgreSQL, and PostgreSQL refused the request. A negative `ScheduledTask::max_attempts`
also reached PostgreSQL (SM-1857).

Now an enqueue, a child task request, and `sync_schedules` refuse a value outside 0 through 100
with `Error::InvalidArgument` before the statement that writes the task or the schedule. Zero
still selects 25 attempts. ADR 0115 records the rule for all seven SDKs.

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

### A task group checks every request before its first statement

Before this change, `Queue::create_task_group` and `Queue::task_group` prepared each callback with
its compatibility check and contract read before they checked the next callback and the members.
`TaskGroupContext::add` read the membership of its task before it checked the requests (SM-1883).

Now these calls check the options of every callback and request before their first statement. The
errors do not change. Only their time changes.

## 0.10.0 — 2026-10-26

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0075 through 0087 move the schema to
version **86**. The SDK compatibility floor rises from 73 to **76**, because every SDK statement
catalogue now names `dashboard_retention_preview_v1` and `deregister_worker_v2`. An updated worker
refuses to start on a schema below version 76. A 0.9 process keeps working on version 86, because a
migration inside a major line only adds.

### A failed reporter callback gives a catalogued log event

A panic of `on_registration_error` gave a `tracing` event with the panic message and no event name
(SM-1726). Now the event has `event.name` `workhorse.worker.reporter_failed`,
`workhorse.worker.id`, `workhorse.worker.reporter` (`registration_error`), and `error.type`
`panic`. It no longer carries the panic message, because that message can hold application data.
The level and the bound do not change.

### The worker checks its poll interval

Before this change, `Worker::new` did not check `WorkerOptions::poll_interval` (SM-1778). A value
near `Duration::MAX` passed construction and could overflow the jitter or the deadline of the wait.

Now `Worker::new` refuses a `poll_interval` that is not a whole number of milliseconds from 1
through 2,147,483,647 with `Error::InvalidArgument`. Every SDK accepts this range (ADR 0112). A
caller who passed zero or a value below 1 ms gets an error at construction. `None` keeps the
default.

### The dashboard service refuses a cross-origin read

A `tower_http` CORS layer can wrap `workhorse::dashboard::handler`. If that policy allowed
credentials, a page on another origin could read the dashboard, task payloads included, with the
operator's cookies (SM-1675). Now the service answers 403 with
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

### The dashboard Schedules page shows the last skip of a schedule

Migration 0087 (`0087-show-the-last-schedule-skip-on-the-dashboard.sql`) moves the schema to version 86. The `dashboard/v1` cron document gains `lastSkippedAt`, `lastSkippedCount`, and
`lastSkippedThrough` on each application schedule, an additive change. The bundled Schedules page
shows a `Skipped` badge with the count and the time of the last skip of a `skip` schedule (SM-1708).
The migration does not raise the SDK compatibility floor.

### The worker refuses a shutdown grace above one day

Before this change, `WorkerOptions::shutdown_grace_period` had no upper limit (SM-1778). A grace
near `Duration::MAX` passed construction, and `Worker::run` then panicked when it computed its
shutdown deadline. Ruby, the JVM, and .NET already refuse a grace above 86,400,000 ms.

Now `Worker::new` refuses a grace above 86,400,000 ms (one day) with its usual option error. A
caller who passed a longer grace gets an error at construction. The lower limit and the
whole-millisecond check do not change.

### The worker records the retry span

Before this change, the Rust worker recorded no `workhorse.retry` span. When an attempt timeout
retried a task through `expire_owned_telemetry_v1`, the worker read only `status`, so it also added
nothing to `workhorse.tasks.retried` (SM-1734).

Now the worker starts the `workhorse.retry` span around each `fail_v1` write, as the TypeScript
worker does. When `expire_owned_telemetry_v1` returns a `retry_state`, the worker records the span
and adds one to `workhorse.tasks.retried`. The span is a child of the `workhorse.handler` span. It
carries `workhorse.task.id`, `workhorse.task.type`, `workhorse.task.attempt`, and
`workhorse.retry.outcome`. Both tiers behave the same. The span is an addition. Like the handler
span, it is a `tracing` span, and a `tracing-opentelemetry` layer that the application installs
exports it.

### The worker counts each failed heartbeat round

A heartbeat round can fail before PostgreSQL gives a verdict for its leases. Before this change, the
Rust worker only logged such a round at warn level. A metric did not show how often rounds failed
or why (SM-1704).

Now the worker counts each failed round once in the new counter
`workhorse.worker.heartbeat.round_failure`, with the unit `{round}`. The bounded attribute
`workhorse.heartbeat.failure_reason` gives the cause: `timeout`, `connection`, `database`, or
`other`. A failed round gives no ownership verdict, so `workhorse.worker.heartbeat.failure` does not
change. The warn log stays. The new instrument is an addition, and it records only with the
`opentelemetry` feature.

### The Rust client measures signal and human wait values as PostgreSQL does

PostgreSQL limits a signal payload, a human wait context, and a human wait result to 65,536 bytes of
`octet_length(value::jsonb::text)`. That text has a space after each `:` and `,`, so it can be
longer than compact JSON. Before this change, the Rust client counted the compact JSON. A value near
the limit passed that check, and then PostgreSQL refused the statement with a database error
(SM-1639).

Now `Queue::send_signal`, `Queue::complete_human_wait`, and `HandlerContext::wait_for_human` measure
the canonical JSONB text before any statement. An oversized value raises `Error::InvalidArgument`.
The limit does not change.

### The worker warns when a statement waits past shutdown_grace_period

A maintenance pass or a claim can wait for a lock that another session holds. Before this change,
the worker logged nothing while it waited (SM-1785).

Now the worker logs `workhorse.worker.statement_slow` once, at warn level, if a maintenance pass or
a claim waits longer than the stop budget. The stop budget is `shutdown_grace_period`. The record
carries `workhorse.worker.id`, `workhorse.worker.statement` (`maintenance` or `claim`), and
`workhorse.worker.elapsed_ms`. `workhorse.worker.elapsed_ms` is the wait at the moment of the
warning. The statement continues to wait, and no other behavior changes.

### The worker intervals accept 100 through 2,147,483,647 ms

`register_worker_v1` takes `maintenance_interval`, `maintenance_routine_interval`, and
`registry_interval` as PostgreSQL `integer` milliseconds, and the registry refuses a value below 100. Before this change, `Worker::new` accepted a tick or routine interval from 1 ms. The worker
ran at that cadence but wrote 100 ms to the registry. It also accepted a value above
2,147,483,647 ms and wrote 2,147,483,647 ms instead (SM-1668).

Now `Worker::new` returns `Error::InvalidArgument` if one of these intervals is not a whole number
of milliseconds from 100 ms through 2,147,483,647 ms. `disable_registry` still turns off
registration. This is a behavior change for a caller who passes such a value. ADR 0112 records the
range for all seven SDKs.

### retry_delay refuses a duration above the fail_v1 range

`fail_v1` takes the retry delay as a PostgreSQL `integer`. Before this change, the worker clamped a
`retry_delay` result above 2,147,483,647 ms to that limit without a record. It also truncated a
fraction of a millisecond (SM-1668).

Now the worker rounds the duration to the nearest millisecond, half up. A duration that rounds above
2,147,483,647 ms makes the failure settlement return `Error::InvalidArgument` before `fail_v1`.
ADR 0111 records the rule for all seven SDKs.

### A panic in on_registration_error no longer stops the worker

An application can give `on_registration_error` to the worker to send an alert. Before this change,
a panic of the hook in the first registration made `Worker::run` panic. A panic in a later
registration ended the registry loop, so the worker stopped its registry refreshes (SM-1696).

Now the worker catches the panic and continues. It logs the failure through `tracing` at the error
level. It logs the first failure. Then it logs at most one failure in each 60 s, with the count of
the failures that it did not log. It never calls the failed hook for its own failure.

### Workers use the database clock for maintenance

Maintenance writes shared state: the due time of each routine and the retention cutoffs. Before
this change, the Rust worker sent its host clock as the maintenance time. If that clock was two days
fast, other workers skipped a routine until that future time. Retention also deleted a 13-day-old
schedule occurrence under a 14-day policy (SM-1645).

Now `Worker::run` and `Worker::run_once` bind the text `now` in text format, and PostgreSQL
resolves it to its own time at the start of the call. The `bytes` crate, which tokio-postgres
already uses, is now a required dependency.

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
for new work. Before this change, the Rust worker chose that wait from its configuration, not from
the state of its listener. If the listener had not run `LISTEN` yet, or reconnected after a lost
connection, nothing woke the worker. A new task then waited up to 5 s for a claim (SM-1648).

Now `Worker::run` reads the listener state before each wait. Without a live subscription, the default
wait starts at 250 ms and doubles toward 5,000 ms after each empty claim, as in the other SDKs.
When `LISTEN` succeeds, the 5,000 ms wait applies again. An explicit `poll_interval` does not change.

When a live subscription is lost, the backoff restarts at 250 ms, because the empty claims of the
live period do not count. Before this change, a worker that was idle for some time while it
listened went to the 5,000 ms ceiling at once after a loss. The Rust listener now also wakes its workers after a
lost connection, so a 5,000 ms wait from the live period ends at once.

The `subscription-recovery` case in `protocol/v1/runtime.json` checks these rules in every SDK.

### A handler error with text that jsonb cannot store settles by its retry policy

PostgreSQL `jsonb` cannot store a NUL character or an unpaired surrogate. Before this change, a
handler error with such text made `fail_v1` refuse the failure envelope. The worker stopped, and the
task stayed active until lease recovery (SM-1650).

Now `fail_with_state` replaces each NUL character with U+FFFD. It does this in the name, the
message, and the stack. The JVM and .NET workers use the same rule. The retry policy then settles
the task. A Rust `String` cannot hold an unpaired surrogate.

The `protocol/v1/failures.json` fixtures pin the rule for every SDK.

### Workers on one pool renew their leases in one transaction

On the dedicated heartbeat connection, a round sent one transaction for each worker and each 100
leases. Each transaction needs at least 3 round trips to PostgreSQL. With 8 workers on one pool and
80 ms for each round trip, workers lost leases while PostgreSQL still answered (SM-1631). Now the rounds that wait for the connection share one transaction, with one `heartbeat_pool_v1` statement for every worker and every 100 leases. The round that leads the transaction takes every waiting round whose deadline is not earlier than its own. The
transaction locks the task rows of every worker in it until its `COMMIT`. A round renews all of its
leases or none. The settings statement now sets `statement_timeout` and
`idle_in_transaction_session_timeout` each to one quarter of the time that remains, not to one half
and one eighth. The statement needs no schema change. The `shared_heartbeats` opt-out does not change (SM-1633).

### The dashboard changes a queue's tier and history

Before this change, an operator used `workhorse admin set-tier` and `set-history` to move a queue
between tiers or to change the history that a fast-tier queue records. The dashboard showed the
tier but could not change it (SM-966, ADR 0077). The Rust dashboard host now answers two
mutations. `setQueueTier` calls `Admin::set_queue_tier` and records the authenticated actor and
the audit reason on the queue. `setQueueHistory` calls `Admin::set_queue_history`. An omitted
setting keeps its value.

`set_queue_tier_v1` holds every guard. If it refuses a switch, the host answers a status and a
null tier, and the queue does not change. The status is `live_tasks` when the queue holds a live
task. It is `concurrency_policy` or `rate_limit_policy` when a fast switch meets that queue policy.
Both mutations need a same-origin request and a writable dashboard. No schema change is necessary.

### A contract compares every number as an exact decimal

Before this change, the Rust SDK read a stored contract schema into a `serde_json::Value`, which
reads a fraction, and an integer outside `i64` and `u64`, as an `f64`. jsonschema-rs also compared
an integer above 2^53 with the binary value of a fraction-typed constant. Thus
`1152921504606846980` failed `{"maximum": 1.152921504606847e18}`, although PostgreSQL stores the
constant as `1152921504606847000`. Now the SDK reads the stored schema as jsonb text and keeps each
number token (SM-1541, ADR 0039). `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
`multipleOf`, `const`, `enum`, and `uniqueItems` compare exact decimals, also in a schema that you
give to `compile_contract_schema`. The SDK does not turn on the `serde_json` `arbitrary_precision`
feature, and `contracts/numbers-compare-exact-decimals` leaves the expected-unsupported list.

A custom `EnqueueTransport` now gets the contract query with its `schema` column declared as
`EnqueueColumnType::Text`. A transport that decodes each column by its declared kind needs no
change.

### Workers on one pool share one heartbeat connection and one listener connection

Before this change, each worker took its own heartbeat connection from its pool and opened its own
listener connection outside the pool. If a pool had no more connections than its workers, the
heartbeat connections held every pooled connection. No claim started, and `run` did not stop. Now
all workers on clones of one pool share one heartbeat connection from the pool and one listener
connection outside it (SM-1572, ADR 0071). The pool identity is the address that `Pool::manager()`
returns, so two pools that you build separately do not share. `Worker::new(pool, options)` does not
change.

**Upgrade steps.** Budget one heartbeat connection for each pool, not for each worker. The pool
still needs at least 3 connections unless `shared_heartbeats` is set. If workers on one pool set
`listen_config`, give each worker the same value: a worker whose value differs from that of a
running worker on the same pool refuses to start.

**A failed startup reservation now ends the run.** Before this change, a worker that could not
reserve its heartbeat connection within one heartbeat interval ran without it. Now startup has a
budget, the larger of the heartbeat interval and 5 s. Within it, the shared heartbeat connection
must be present, and one more pooled connection must run the compatibility check. If either step
does not finish, `run` returns an error that names the pool, the budget, and the opt-out. A
`shutdown` that resolves during startup ends the run with `Ok`.

**No claim without the heartbeat connection.** If a failed round discards the shared heartbeat
connection, no worker on the pool claims a task until a replacement arrives. A claim reads this gate
again after it gets its pooled connection, so a claim that waited for a connection sends nothing. A
fast-tier completion then claims nothing. The last worker to stop waits for the claim statements in
flight before it closes the heartbeat connection. The replacement starts at once, also when no task
runs, and the delay between attempts grows to at most the heartbeat interval. When the replacement
arrives, the workers claim at once and do not wait for their poll.

**Bounded waits for a pooled connection.** A statement of the worker or of a `HandlerContext` now
waits for a pooled connection for the larger of the lease and 5 s at most. Before this change, a
full pool could hold startup or a statement without a limit. A stop with a full pool now ends within
the grace period, the unwind window, and the cleanup window.

**A stop does not wait for a registry statement without a limit.** A stop now waits for the first
registration, a registry refresh, the draining refresh, and the deregistration until the stop
deadline at most. A dropped run gets one cleanup window as its deadline. A statement that outlives
the deadline keeps running, and the next run of the worker waits for it before it registers. If it
still runs at the end of the startup budget, `run` refuses to start.

### Throttle works on a fast-tier queue

Before this change, a throttled enqueue into a fast-tier queue raised `Error::FastTierUnsupported` with the feature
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
`dashboard_retention_preview_v1`. The Rust dashboard host now calls it. The `previewRetentionPolicy` response does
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

## 0.9.0 — 2026-10-20

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, and JVM artifacts release from one source commit.

Requires **schema v73**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

### Heartbeat rounds keep a renewal margin and end on the server

Before this release, the reserved heartbeat connection bounded the heartbeat statement by one full
interval. A replacement connection after a failed round had no bound. After a failed round, the next
round fell due one interval after that round ended. With the defaults, one timed-out round thus left
about 0 s before the lease watchdog expired (SM-1444). Also, when the worker stopped waiting for a
statement, PostgreSQL continued to run it, and that statement kept its row locks (SM-1442). These
changes apply to each round on the reserved heartbeat connection:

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
  one round failed. Every task continues, and the next round tries again. A deadlock (`40P01`) now
  fails the round, and the next round sends the heartbeat again. Before this release, the round sent
  a deadlocked heartbeat again, up to three attempts in total. A round under
  `WorkerOptions::shared_heartbeats` still does.
- **A busy retry with less than 20 ms left sends nothing** (SM-1492). A bounded busy retry runs
  only if its deadline is at least 20 ms after its start: the 8 ms that a round needs at its
  settings statement, plus a 12 ms margin. Otherwise the next regular round renews the busy leases.
- **Replacement connections.** The next round opens a replacement connection inside its own
  deadline. A connect that is not ready by the deadline continues, and each later round waits for it
  until its own deadline.
- **100 ms is the smallest supported heartbeat interval** (SM-1471). This applies to
  `WorkerOptions::heartbeat_interval`: the smallest supported value is 100 ms. At 100 ms, the round
  bound is 75 ms. The worker still accepts a shorter interval, and it does not warn. On a loaded
  host, a shorter interval can make each round miss its deadline, and attempts can then lose their
  leases.

Rounds under `WorkerOptions::shared_heartbeats` have no client deadline and set no server timeouts,
as before. They follow the new schedule. The [heartbeat round
deadline](../docs/architecture/lifecycle.md#heartbeat-round-deadline) and the [heartbeat
schedule](../docs/architecture/lifecycle.md#heartbeat-schedule) state each rule.

### A lease leaves the heartbeat set when its watchdog expires

Before this release, the lease watchdog cancelled the handler with `CancelReason::LeaseLost` when no
renewal was accepted within one lease. But the attempt stayed in the heartbeat set until the handler
returned. Thus a handler that ignored its cancellation kept its lease alive (SM-1445). Now the
attempt leaves the heartbeat set when the watchdog expires, as in the other SDKs. A round that the
worker sent before can still commit one renewal, but no later round includes the lease. A late
handler return still settles as `lease_lost`.

### The retention preview disables a category for an explicit null

Before this release, the dashboard `previewRetentionPolicy` procedure used the current policy value
when the request set a retention setting to `null` (SM-1509). A `null` setting disables its
category, so the preview counted rows that the other SDK hosts do not count. The Rust host now uses
the current value only when the request does not have the setting.

### Worker telemetry matches `api/telemetry.txt`

Before this release, the Rust worker added `workhorse.handler.outcome` to
`workhorse.handler.runtime`. A chart of that counter by queue thus had one series for each outcome,
and the series did not match the other SDKs (SM-1514). The counter now carries only
`workhorse.queue.name` and `workhorse.task.type`. If a dashboard groups the Rust runtime counter by
outcome, use `workhorse.handler.duration` or `workhorse.handler.executions` for that grouping.

The `workhorse.handler.batch_dispatched` log record now names its linger
`workhorse.handler.batch.linger_ms`, as the contract does. Before this release, it used the
instrument name `workhorse.handler.batch.linger`. Each Rust instrument now also has the description
from `api/telemetry.txt`.

Before this release, lease recovery added to `workhorse.tasks.retried` only the retries that the
`retry_dimensions` of its result listed. If the result held more retries than entries, a fleet chart
showed too few retries for Rust workers (SM-1551). Recovery now adds the difference with `unknown`
for `workhorse.queue.name` and `workhorse.task.type`, as the other SDKs do.

### The default heartbeat interval is at least 100 ms

Before this release, the Rust worker set the default heartbeat interval to lease / 3. For a lease
below 300 ms, that is below the 100 ms that every SDK supports. The default is now `max(100 ms,
lease / 3)`, as in TypeScript, Python, Ruby, and the JVM (SM-1510). A lease of 100 ms thus needs an
explicit, shorter heartbeat interval.

## 0.8.0 — 2026-10-13

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v69**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

### New features

- Task groups (SM-1235, ADR 0095). `Queue` gains `create_task_group`, `add_to_task_group`,
  `seal_task_group`, the block form `task_group`, `get_task_group`, `list_task_group_members`, and
  `find_task_group`. `TaskGroupCallbacks` holds the `on_finish`, `on_success`, and `on_failure`
  requests. The block form creates, adds, and seals in one statement. A `Queue` over a transaction
  executor makes the other calls part of the caller's transaction.
- A handler reads its group through `ctx.task_group().get()`, as a member task or as a callback
  task. A running member task adds tasks through `ctx.task_group().add()`, under its fenced lease,
  also after the seal. If a request names no queue, `add()` puts the task in the queue of the member
  task (SM-1251,
  [ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)).
  `BatchHandlerContext::task_group` gives a batch member the same calls.
- `Admin` gains `get_task_group`, `list_task_group_members`, `list_task_group_events`,
  `cancel_task_group`, `list_task_group_drift`, and `repair_task_group_drift`.
- `Error` gains `TaskGroupClosed` (`P1008`), `TaskGroupLimitExceeded` (`P1009`), and
  `TaskGroupMembershipConflict` (`P1010`), with their `DETAIL` documents. `Operation` gains
  `AddToTaskGroup`.
- `list_task_group_members` of `Queue` and `Admin` returns `next_after: None` on the last page,
  also when the page is full (SM-1277). Before, a full last page gave a `next_after` that read an
  empty page. A full page now costs one more read of one member. `TaskGroup::callbacks` keeps the
  order `on_finish`, `on_success`, `on_failure`, and a test now asserts it. The change adds no SQL
  function and no migration.
- Checkpoint input check (SM-1263,
  [ADR 0098](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0098-check-the-input-of-a-checkpoint-on-replay.md)).
  `HandlerContext::checkpoint_with_input(name, &input, op)` stores the fingerprint of the input with
  the result, through `save_checkpoint_v2`. If a later call gives an input with a different
  fingerprint, the call fails with `Error::CheckpointInputConflict`, and `op` does not run.
  Overlapping calls with one name compare their inputs too. If the call or the stored checkpoint has
  no input, nothing is compared. The worker settles the conflict as the terminal replay conflict
  `CheckpointInputConflictError`, so the task fails at once and keeps the current attempt.
  `BatchHandlerContext` gains the same method. `checkpoint` without an input does not change.
- `checkpoint_input_fingerprint(&input)` returns the fingerprint: the SHA-256 digest of the RFC 8785
  canonical JSON of the input, as 64 lowercase hexadecimal characters. It gives the same digest as
  the TypeScript SDK, and every SDK refuses the same inputs (SM-1274). A number larger than 2^53 - 1
  in magnitude, such as `u64::MAX` or `1e21`, returns `Error::InvalidArgument`.
- `TaskCheckpoint` gains `input_fingerprint`, the stored fingerprint or `None`. Code that builds a
  `TaskCheckpoint` with a struct literal must set the new field.

### Behaviour changes

- If a child task request names no queue, `HandlerContext::run_child`, `run_children`, and
  `run_children_all` put the child in the queue of the parent task (SM-1260,
  [ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)).
  Before, the child went to the queue `default`. If no worker served `default`, the child stayed
  `ready`, and the parent task did not continue. To keep the old queue, name it on the request, for
  example `EnqueueOptions { queue: Some("default".into()), ..Default::default() }`.
  A parent task that created a child before the upgrade can replay that request after the upgrade.
  If the replayed request names no queue, it keeps the queue of the stored child, so the parent
  task joins its child.
- `Worker::run_once` does not change: a pass that released every task that it claimed returns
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
- The dashboard router refuses a mutation whose `audit.requestId` is more than 512 UTF-8 bytes
  with `BAD_REQUEST`, before any SQL runs (SM-1253). It measures the value as sent, before trim.
  Before, the SQL audit function refused the value, and the client got an internal server error.

## 0.7.1 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v54**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

The crate has no changes in 0.7.1. It releases at 0.7.1 to keep one version across the
registries ([ADR 0050](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).
The release exists because the npm publish of 0.7.0 stopped partway.
The crate never published at 0.7.0, so 0.7.1 is the first release with the 0.7.0 changes below.

**A 0.7.0 database needs no migration.** 0.7.1 adds no migration, so the final schema version is
**64** and the SDK compatibility floor stays at schema version **54**. An installation on 0.6
follows the [0.7.0 upgrade steps](https://github.com/stablemates/workhorse/blob/main/CHANGELOG.md#070--2026-10-09).

## 0.7.0 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v54**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

- `dashboard::DashboardOptions::audit_actor` is removed. It replaced the verified principal's actor
  on every mutation, so a dashboard could record a service name instead of the operator who acted.
  The dashboard now always records the actor of the returned `Authorization::Principal`, as the
  `dashboard/v1` protocol requires. Delete the field from your options. To record a fixed actor,
  return a `Principal` with that `actor` from `authorize` (SM-1152).
- `HandlerError` gains private fields, so a struct literal no longer builds one. Use
  `HandlerError::new` or `HandlerError::named`, then set `stack` or `name` on the result. One field
  marks an error converted from `Error::Conflict`, and the worker fails the task without a retry
  only when it is set. Before, the worker read the name, so an application error built with
  `HandlerError::named("WaitConflictError", …)` failed its task for good (SM-1164).
- The generic `From<E>` conversion into `HandlerError` requires `E: 'static`, so it can inspect the
  source chain and keep a conflict's class. For an error that borrows local data, build
  `HandlerError::new(error.to_string())` explicitly (SM-1107).
- **`dashboard/v1`:** task listing rows carry `humanWait.quickAction` instead of
  `humanWait.context`, as the upgrade steps describe. The break is taken in place under the ADR 0064
  exception in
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
- A renamed individual child on replay raises a child conflict with the stored and requested names.
  Before, it raised a child-limit error. A second child after joining the retained child in the same
  handler run still exceeds the child limit (SM-1106, migration 0054).
- The worker measures a handler result as PostgreSQL measures it, `octet_length` of its jsonb text,
  before it sends the completion. A result over the task's `result_max_bytes` fails its attempt with
  `TaskValueSizeLimitError` on both tiers, and the task's retry policy and the worker's
  `retry_delay` apply. Before, `complete_v1` raised, which left a full-tier task active until lease
  recovery. The fast tier's batched completion failed the attempt in PostgreSQL, which skipped
  `retry_delay` (SM-1159).
- `HandlerContext::checkpoint` and `HandlerContext::set_progress`, and their `BatchHandlerContext`
  wrappers, refuse a value that holds `NaN` or an infinity at any depth. A checkpoint returns a
  `HandlerError`, and `set_progress` returns `Error::InvalidArgument`, both before any write.
  `serde_json` had stored such a number as `null`, so a `checkpoint::<f64>` failed to decode on
  every retry (SM-1180).
- A handler that panics after its `CancelReason::Shutdown` cancellation fails its attempt, as any
  handler panic does. Before, the worker released the task without charging the attempt (SM-1164).
- With the `opentelemetry` feature, the `workhorse.handler` span descends only from the task's
  stored trace context. A task without one starts a new trace instead of joining the current
  `tracing` span. The `tracing` span still nests under that span, so its log events keep their scope
  (SM-1179).

Dashboard host:

- The dashboard service answers an unexpected schema-compatibility failure with a generic `503`. It
  logs the cause through `tracing` instead of returning the driver error text (SM-1168).

Maintenance, health, and administration, from the SQL changes:

- Terminal cleanup repeats its batch while each one fills, for up to one second per pass. A pass
  that still ends with a full batch makes its follow-up due five seconds later. Full-tier and
  fast-tier tasks share every batch (SM-1160, migration 0058).
- `tick_v1` runs the expired-lease scan only when no tick ran it within half the shortest
  maintenance interval of the live registered workers. A worker that opts out of the registry with
  `WorkerOptions::disable_registry` does not shorten that spacing. Recovery of an expired lease can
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

- `EnqueueClient` and the `EnqueueTransport` trait let an adapter author run enqueue, contract
  synchronization, and the compatibility check over a mutable transport, such as a borrowed
  transaction. `EnqueueQuery`, `EnqueueBind`, `EnqueueColumn`, `EnqueueColumnType`, `EnqueueValue`,
  and `EnqueueRow` describe each statement and its rows. `Error::Database` carries a driver error
  with its SQLSTATE and detail. `Queue` keeps its API
  ([ADR 0086](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0086-separate-rust-enqueue-preparation-from-mutable-transports.md),
  SM-1123).
- The optional `sqlx` feature implements `EnqueueTransport` for `sqlx::Transaction<'_, Postgres>`,
  so an enqueue commits or rolls back with the application's SQLx transaction. It pins SQLx 0.8.6
  exactly, and `examples/sqlx_transaction.rs` shows it
  ([ADR 0088](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0088-borrow-sqlx-transactions-for-rust-enqueue.md),
  SM-1124).
- `Queue::health` reports the backlog budget as `budgets.terminalCleanupBacklogMs` with schema 64,
  and `status.reasons` can carry `terminal-cleanup-backlog` (SM-1178, SM-1197).

### Fixed

- A heartbeat response applies only to the claim fence it was sent for. Before, a heartbeat round
  that returned after a durable parent suspended and resumed under a new fence could cancel the
  resumed handler. The task then waited for lease recovery (SM-1099).

### Recipes

- A batch handler example shows how batch-handler tasks are enqueued (SM-1135).

## 0.6.1 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

The crate has no changes in 0.6.1. It releases at 0.6.1 to keep one version across the
registries ([ADR 0050](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).
The release exists for the Python distribution, whose 0.6.0 files on PyPI have no PEP 740
attestations.

**A 0.6.0 database needs no migration.** 0.6.1 adds no migration, so the final schema version is
**52** and the SDK compatibility floor stays at schema version **43**. An installation on 0.5
follows the [0.6.0 upgrade steps](https://github.com/stablemates/workhorse/blob/main/CHANGELOG.md#060--2026-10-02).

## 0.6.0 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

**A handler result holding NUL now fails only its task.** jsonb refuses a NUL character. Such a
result used to reach the completion statement, whose refusal left the task leased until its lease
expired, and `Worker::run` returned that error at shutdown. The worker now fails the attempt under
the task's retry policy with an error named `Error` and the message `<task type> result contains a
NUL character or an unpaired surrogate, which PostgreSQL jsonb cannot store`. A Rust string cannot
hold an unpaired surrogate. On the fast tier the other members of a completion batch still
complete.

**Schedule sync now applies the current task contract.** `Queue::sync_schedules` wrote every
definition without its contract, so a fired task skipped payload validation, used the default size
limits, and exposed sensitive payload keys. It now reads each task type's current contract from
PostgreSQL before the write. A payload that fails the schema returns `Error::ContractValidation` and
writes nothing. A valid definition stores the contract version, its size limits, and its redaction
keys, as TypeScript and Go do.

**A dropped batch member no longer joins a later batch.** Dropping `Worker::run` or
`Worker::run_once` while a member waited for its batch's linger left that member in the worker's
batch coordinator. The next batch on the same worker then passed the abandoned payload to the
callback beside current members, even after recovery handed the same task out again. The callback
could repeat external effects, and the worker discarded that outcome. Dropping the execution now
removes its waiting member at once, as
[ADR 0074](../docs/decisions/0074-shape-the-rust-sdk-as-one-python-shaped-crate.md) promises.

**Breaking: contract schemas can no longer use `pattern` or `patternProperties`.** The SDKs' regular
expression engines accept different syntax and match differently, so one contract could validate
differently in each language.
[ADR 0039](../docs/decisions/0039-use-a-restricted-json-schema-contract-profile.md) now leaves both
keywords out of the contract profile. Compiling or synchronizing the contract returns
`Error::InvalidArgument` with `<path> is outside the Workhorse contract profile` when either keyword
appears at any depth. A property named `pattern` stays valid. Check a string's shape in handler code
instead; `format` stays an annotation. A `$ref` must also point at a subschema, so it cannot reach
a schema hidden in `default` or `examples`; any other reference returns `Error::InvalidArgument`
with `<path>.$ref must point at a subschema of the contract`. That includes a pointer that encodes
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
`<name>` is a key of the root `$defs`. Compiling or synchronizing the contract returns `Error::InvalidArgument` for any other reference, with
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

**The crate now depends on `jsonschema` 0.58 instead of 0.57.** An application that also depends on
`jsonschema` directly builds both versions until it moves to 0.58.

Fixes:

- Dropping the `Worker::run` or `run_once` future stops renewing its tasks' leases, so they expire
  instead. The worker's background loops and reserved heartbeat connection end with it.
- A batch callback runs inside the execution of the member that filled or lingered out the batch.
  Callbacks stay inside `concurrency`, and the shutdown drain waits for them.
- `Worker::run` fixes its shutdown deadline when shutdown starts and bounds every step by it. A
  stalled claim, registry row, or heartbeat round could hold `run` indefinitely.
- A worker with a batch handler is freed once its last handle is dropped. Dispatch after that
  rejects each member with `BatchAbandoned`.
- A batch callback that panics before returning its future fails each member with `HandlerPanic`
  and records the batch failure.
- `run_child`, `run_children`, and `run_children_all` validate each child payload and stamp the
  child type's current contract on the request.
- The worker keys its result-schema cache by task type and version. Two pairs whose names contain
  `|` could share one cached schema.
- The dashboard shows stored payloads, results, and checkpoints as stored. It used to rewrite any
  timestamp-like string to UTC.
- The orchestration example runs its child tasks on the queue its worker serves.

## 0.5.0 — 2026-09-28

The npm packages, Python distribution, Go module, and Rust crate release from one source commit.

Requires **schema v43**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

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

- Add `Admin::set_queue_tier` and `Admin::set_queue_history`, with the `QueueTier` and
  `QueueHistory` types. `set_queue_history` opts a fast-tier queue into attempt or claim history.
- Return `Error::FastTierUnsupported` for a `P1007` refusal, naming the queue, the feature, and the
  batch ordinal.
- Batch fast-tier completions with a fused refill claim. `WorkerOptions::cohorts` splits the slots
  into fixed shares that each complete and claim together. The default is 1 below a concurrency of 8
  and otherwise one cohort per eight slots, between 2 and 8, capped by the pool's spare connections.
- Govern the crate's public API as a checked surface, recorded in `api/rust.txt`
  ([ADR 0079](../docs/decisions/0079-govern-the-rust-api-as-an-eighth-surface.md)).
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

Requires **schema v18**, Rust **1.89** or newer, and PostgreSQL **15** or newer.

**This is the first published `workhorse` crate.** Crates.io held only a `0.0.0` placeholder that
reserved the name. Add the crate with `cargo add workhorse`, and install or migrate the schema
with the schema tool of the same release. The crate never installs or migrates the schema itself.
[ADR 0074](../docs/decisions/0074-shape-the-rust-sdk-as-one-python-shaped-crate.md) shapes it as
one crate that follows the Python SDK's surface on Tokio.

- Add `Queue`, which enqueues, cancels, and signals tasks and synchronizes schedules, policies,
  budgets, and contracts. `Queue::new` accepts a `tokio_postgres` or `deadpool_postgres` client,
  pool, or transaction, and a caller's transaction makes the enqueue part of its commit.
- Add `Admin`, the operator client that lists, inspects, and repairs tasks, dead letters, waits,
  workers, and queues.
- Add `Worker`, which takes a `deadpool_postgres::Pool`, registers typed handlers by task type, and
  runs them under a lease. `run_worker_process` drains it within a grace period on SIGINT or
  SIGTERM.
- Add the durable `HandlerContext`: checkpoints, durable sleeps, signal and human waits, child
  tasks, and progress. PostgreSQL owns every durable decision, and an unresolved wait suspends the
  task.
- Add the `dashboard` feature, an embedded dashboard backend served as a `tower::Service` that axum,
  hyper, or any tower host mounts under its own path. A build without the feature compiles no HTTP
  dependency.
- Emit `tracing` spans always. The `opentelemetry` feature adds metrics and trace propagation.
- Verify `Queue::assert_compatible` and `Admin::assert_compatible` against the same schema window
  the other SDKs accept. A refusal is `workhorse::Error::Compatibility`, whose `code` names the
  reason.
- Run every `protocol/v1` fixture and the shared dashboard conformance fixture through the Rust
  adapters. No fixture is listed as unsupported.
- Verify the packaged crate before it publishes. The release check builds a consumer from the
  unpacked `.crate` archive outside the workspace, and runs one task through a `Worker` against a
  scratch database. Crates.io trusted publishing publishes the crate, so the release holds no
  long-lived token.
