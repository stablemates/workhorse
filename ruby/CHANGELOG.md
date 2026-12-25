# Ruby changelog

`stablemates-workhorse` gem versions and release notes live here. The gem carries the version the
other SDKs carry, because every tag names one release of all of them.

## Unreleased

### Added

- The queue, worker, and task type filters of the embedded dashboard accept several values on the Tasks page and on the Events
  page. A filter menu reads only the values that contain the text that the operator types.
  Several values need schema 148.

## 1.5.0 — 2026-12-18

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v143**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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
- **Termination.** An operator can call `Admin#terminate_task`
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

Requires **schema v134**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v134**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v134**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

### Named child joins

Set a handler version on the parent. A parent without one fails on a named join. Each child
can have its own handler version. It does not inherit the version of the parent.

Handlers can call `run_child_in`, `run_children_in`, and `run_children_all_in` to run several
child joins in sequence. Pass a join name of 1 to 200 characters first. Each join needs at least
one child. Replay the joins in the same order. Each join can use the same child names as another
join. A parent can have at most 100 children across all joins. Do not mix named joins and
unnamed joins on one parent.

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
numbers. Remove comments from the JSON body. Older versions of the json gem accepted comments
that could hide a duplicate key. The host does not return JSON parser details.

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

### A meter that refuses an instrument cannot stop provider registration

Workhorse discards values until the application sets a meter provider. The OpenTelemetry proxy
can no longer create a Workhorse instrument during `OpenTelemetry.meter_provider=`. If the meter
refuses an instrument on the first value, the next value tries again.

### Checkpoint permits

Full-tier handlers outside a batch can call `context.checkpoint(name, permit: CheckpointPermit.new(budget: "provider", cost: 2)) { ... }`.
The cost defaults to 1. A stored result costs nothing. If tokens are insufficient, the task can suspend in the same attempt.
Do not call other checkpoints, waits or child tasks from the block. Do not wait for another checkpoint in the same activation.
A crash before the save can cause another charge. Use the task ID and checkpoint name as the provider's idempotency key.
If a permit request or a permitted save reports a stale fence, no new checkpoint block starts on that fence, even without a permit.

`CheckpointPermitConflictError` ends the task when a new operation uses the task's own budget.
`CheckpointPermitConfigurationError` follows the retry policy if the budget is absent, has no rate, or has too small a burst.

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

Full-tier handlers, including batch handlers, can call `context.cooldown(budget_name, delay)`.
The delay in seconds must round to 1 through 86,400,000 milliseconds. For `cooldown`, Ruby keeps
`Integer`, `Rational` and `BigDecimal` values exact until it rounds half up. For a `Float`,
multiplication by 1,000 can lose precision before rounding. The call returns the `Time` when
refill starts again, or `nil` if the budget does not exist or has no rate limit.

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
- The Ruby SDK raises `Stablemates::Workhorse::NameSizeLimitError` (a `Workhorse::Error`, with
  `kind`, `actual_bytes`, and `max_bytes`) before any statement. An enqueue, a task group callback
  or member, the queue of a child task, `sync_schedules`, `sync_contracts`, `Queue.new` with a longer
  `default_queue:`, and `Worker.new` raise it. Before, a longer queue name of an enqueue raised
  `ArgumentError`. Rescue `NameSizeLimitError` for that case now.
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

Use `Stablemates::Workhorse::RateLimit.every(interval)` for a queue, a key, or a named budget.
Specify the interval in seconds. The rate has one token per interval and a burst of one.
A retry needs another token. The interval separates claims, not handler starts or HTTP requests.
No schema change is necessary.

`RateLimit.every` and `RateLimit.new` keep the input until synchronization. For queue, key, and
budget rates, the client rejects negative or nonfinite seconds. It rounds to the nearest
millisecond, half up, then checks the range of 1 through 86,400,000 ms before the statement.

This corrects rounding for existing rates that use `Rational` or `BigDecimal`. The client now
keeps these values and `Integer` seconds exact until rounding. For example, `BigDecimal("0.5005")`
now gives 501 ms instead of 500 ms. `Float` conversion does not change. The product of `0.5005`
and 1,000 is just below 500.5, so the result is 500 ms.

### Set the cost of a task for a named budget

On the full tier, pass `budget: "vendor", budget_cost: 2` to `enqueue` to set a cost of 2.
The cost must be an integer from 1 to 1,000,000 and requires a named budget. The default is 1.
If the cost is 1 or you omit it, the SDK sends the same request as before.

### Schedule catch-up and the dashboard activity chart

- Migration 0116 moves the schema to version 115. Across a daylight-saving gap, `latest` selects
  the greatest due instant, even if its wall-clock time comes earlier.
- Migration 0117 moves the schema to version 116. During a retry or a durable wait, the dashboard
  activity chart now uses the same worker as the task list.

### The queue records the enqueue counters

The queue now records `workhorse.tasks.enqueue.outcomes`, by queue and outcome, and
`workhorse.tasks.enqueued`, by queue and task type, as TypeScript and the JVM do (SM-2106). Each
enqueue counts, also the members of a task group. The outcomes are `accepted`, `replayed`,
`replaced`, `non_replaceable`, and `coalesced`. The counters record also when the logger level is
above debug. If the meter raises, that value is lost, and the enqueue keeps its result.

### The failure record gets the context of the retry span

The worker now writes `workhorse.task.failure_processed` inside the `workhorse.retry` span
(SM-2133). A logger that reads the current trace context gets the span ID of the retry instead of
the span ID of the handler.

### The worker spans mark an error, and the routine metrics get their own loop label

A trace query on the error status now finds each failed statement in a worker span. If an error
leaves a `workhorse.claim`, `workhorse.complete`, `workhorse.retry`, `workhorse.recovery`, or
`workhorse.maintenance` span, the span gets the error status and one `exception` event (SM-2113,
SM-2117). The event has only `exception.type`, the full name of the error class, such as
`PG::ConnectionBad`, and `exception.escaped`. Before, these spans ended without a mark. The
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

### The worker records the maintenance drift and reads the host clock after schedule firing

The worker records the histogram `workhorse.maintenance.drift`, in milliseconds, with the attribute
`workhorse.maintenance.loop`. When a pass starts, it records one value for each due loop: `tick` or
`background_routines`. The value is the time since the cadence marker of the loop minus its
cadence, and zero for an early run. The marker holds the start time of the pass that last offered
the loop. The worker records no value until a loop has a marker, so the first pass of a loop
records no value. If the meter fails, the worker discards the value and the loop continues. The
TypeScript, JVM, and .NET workers record the same histogram (SM-2108).

The worker now reads the host clock for `workhorse.schedule.lag` after `fire_due_schedules_v2`
returns, not before it sends the statement, as in TypeScript, the JVM, and .NET. Thus if an
occurrence was due before the statement, its lag includes the time of the statement. For an
occurrence after that reading, the worker records zero, not a negative lag (SM-2118).

### The dashboard host serves the statistics export

The dashboard host serves the new read procedure `statsExport`. It passes the validated input to
`dashboard_stats_export_v1` and returns its document: the rolling statistics, the current settings
of the queues, budgets, policies, and workers, and the source of each setting, with a `coverage`
section. The bundled dashboard offers the export as a download in the last section of the Settings
page. Migration 0114 moves the schema to version 113.

The host reads `windowDays` and `pairLimit` as the nearest doubles, as `JSON.parse` does in the
TypeScript host, and sends those doubles to SQL. A value past the double range, such as `1e400`, is
`BAD_REQUEST`. A value reads as 0 when it is closer to 0 than to the smallest subnormal double,
about `4.9e-324`, or exactly halfway (ties to even). `1e-20000` is such a value. The host reads the
two fields from their JSON tokens, because the json gem reads `0e2147483648` as infinity, not as 0.
The next section extends the rule to each number of a request.

### The dashboard host reads each request number as `JSON.parse` does

The dashboard host reads each number of a request as `JSON.parse` reads it in the TypeScript host
([ADR
0132](../docs/decisions/0132-read-each-request-number-as-json-parse-reads-it-in-each-dashboard-host.md)).
A token with a fraction or an exponent reads as the nearest double in each field. A declared
integer field accepts an integral double, such as `2.0` or `1e0`, and the host sends it to SQL as an
integer. A number past the double range is `BAD_REQUEST` in each field, also in a signal payload, a
human decision, or a field that the procedure does not declare. The browser app cannot send such a
number, so the dashboard does not change for it.

- Before, the json gem read each float token. It read `0e2147483648` as infinity and gave
  `BAD_REQUEST`, and it rounded a long token to the wrong double. Now the host gives each float
  token to its own reader as text, and the reader rounds the exact value one time.
- Before, the host refused an integral float, such as `1.0` or `1e0`, in an integer field such as
  `page`. Now it accepts it and sends the `Integer` to SQL.
- An integer past the double range in a signal payload or a human decision is now `BAD_REQUEST`.
  Before, the host stored it. A smaller integer keeps its exact value.
- The host refuses an integer token of more than 309 digits before the json gem converts it. A body
  with an integer token of 2,000,000 digits took about 0.6 s to parse, and it now takes about
  0.05 s. A float token `1.` with 1,999,999 zeros and `1` took about 90 s, and it now takes
  about 0.03 s.
- The host writes each float of a request to SQL with `Float#to_s`. The json gem wrote
  `9.999999999999999e+22` for `1e23`, so PostgreSQL stored another decimal than the other hosts,
  and a signal retry through another host got another fingerprint.

### A worker writes its log records to standard output as JSON lines

Before, a worker without a `logger:` wrote no log record, apart from two warnings on standard
error. Now it writes each worker record to standard output, one JSON object on each line, in the
format that each Workhorse SDK writes
([ADR 0131](../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
To write no record, set `WORKHORSE_LOG_LEVEL=off`. A process that writes data to standard output
and also runs a worker must set `WORKHORSE_LOG_LEVEL=off` or give a `logger:`.

- `WORKHORSE_LOG_LEVEL` sets the threshold: `debug`, `info`, `warn`, or `off`. The default is
  `info`. `Worker.new` now raises `ArgumentError` with the message `WORKHORSE_LOG_LEVEL must be
  debug, info, warn, or off` for another value, also when you give a `logger:`.
- A worker with a `logger:` that is not nil, also `false`, writes to that logger as before, and
  writes nothing to standard output.
- `ActiveJob.handle` now gives `Rails.logger` to a worker without a `logger:`, when `Rails.logger`
  is not nil. After the first run of the worker, such a change raises `ArgumentError`. Call
  `handle` before the run. `handle` reads `Rails.logger` only for a worker without a `logger:`. If
  `Rails.logger` raises, the worker keeps standard output.
- A failed reporter callback and an Active Record pool that is smaller than the concurrency no
  longer write a warning to standard error. Each one writes its record,
  `workhorse.worker.reporter_failed` or `workhorse.worker.active_record_pool_too_small`, to the
  logger or to standard output. On standard output, `workhorse.worker.reporter_failed` is a `WARN`
  record. A logger still gets it at error.
- The body of `workhorse.worker.reporter_failed` names the reporter with its shared value, such as
  `Workhorse worker registration_error reporter failed`.
- `workhorse.task.completed` is now a debug record. A successful task gives one info record,
  `workhorse.task.execution_finished`.
- Each task record of a worker now carries `workhorse.queue.name`. This includes the heartbeat
  records, the settlement records, and the records of the handler context.
- A failed heartbeat round writes the new warning `workhorse.worker.heartbeat_round_failed`, once
  for each worker of the round.
- A child of a fork of Ruby writes its own records: `Kernel#fork`, `Process.fork`,
  `Process.daemon`, and each server or supervisor that forks through Ruby. Workhorse does not
  support Ruby code in a child of a fork of the C library, for example through Fiddle or a native
  extension. Such a child can wait for a write of its parent, or write no record.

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

Requires **schema v112**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.2.x to 1.3.0

**Migrate the schema before any 1.3.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.3.0 gem. Migration 0113 moves the schema from version 111
to version **112**, and the SDK compatibility floor rises from **110** to **112**, so the
compatibility check refuses a schema below version 112. A 1.2.x process keeps working on schema 112,
so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-12x-to-130) give each migration and step.

### A task group can have a name

Before, a task group had only a UUID, so an operator could not find a group by what it does. Now
`Queue#create_task_group` and the block form `Queue#task_group` accept an optional `name:` keyword,
for example `queue.task_group(name: "nightly import 2026-12-09") { ... }`.
`ActiveJob.task_group` gives `name:` to `Queue#task_group`. The name is a label for a person. It is
not unique, and no call changes it after the create call. Workhorse trims space characters from the
name. The trimmed name must have 1 to 200 characters, or the create call fails with SQLSTATE
`P0001` and creates no group. A name that is not a String fails with `ArgumentError` before the
first statement.

`TaskGroup#name` holds the name, or `nil` for a group with no name. Each call that returns a
`TaskGroup` gives the name: `get_task_group`, `seal_task_group`, `Admin#cancel_task_group`, the
create calls, and `HandlerContext#task_group`. Existing calls stay compatible.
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

Requires **schema v110**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.1.x to 1.2.0

**Migrate the schema before any 1.2.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.2.0 gem. Migrations 0111 and 0112 move the schema from
version 109 to version **111**, and the SDK compatibility floor rises from **109** to **110**, so
the compatibility check refuses a schema below version 110. A 1.1.x process keeps working on schema
111, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-11x-to-120) give each migration and step.

### The worker warns about a late heartbeat renewal

A worker container can get too little CPU, for example during a deploy. Then its heartbeat rounds
run late, and a lease can expire while its task still runs. Before this change, the operator saw
the problem only in the `lease_expired` attempts. A renewal that PostgreSQL accepted late left no
record (SM-2103).

Now the worker reports a late renewal. A renewal is late when PostgreSQL accepts it and the local
lease window before it had less than one heartbeat interval (`heartbeat:`) left when the answer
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
path. Now `Admin#set_queue_retry_policy(queue, policy, audit:)` sets a default retry policy for a
queue, and `Admin#get_queue_retry_policy(queue)` reads it. An enqueue copies the default into each task
of the queue that has no retry policy of its own. A later change of the default does not change a
task that Workhorse accepted before it. A `nil` policy clears the default.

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

Requires **schema v109**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.0.x to 1.1.0

**Migrate the schema before any 1.1.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.1.0 gem. Migrations 0108, 0109, and 0110 move the schema
from version 106 to version **109**, and the SDK compatibility floor rises from **99** to **109**.
A 1.0.x process keeps working on schema 109, so the upgrade is a rolling deployment.

[The upgrade notes](../docs/upgrading.md#upgrade-from-10x-to-110) give each migration and step.

### A worker claims only the task types that it has handlers for

Before, a claim took the ready tasks of every type. A higher-priority task without a handler thus
came first in each claim, and the worker released it each time. The lower-priority tasks that the
worker could run waited behind it (SM-2085). Now each claim of the worker names the types of its
single and batch handlers, through `claim_many_v2` and `complete_many_and_claim_v2`. A task of
another type stays ready, keeps its attempt, and gets no `claimed` or `released` event. The worker
reads the types at each claim, so a handler that you register after the worker starts joins the next
claim. A claim without a filter, as an older worker sends, still releases a task that the worker
cannot run, and the release run of ADR 0126 does not change.

### Startup grace period before `workhorse.worker.polling_only`

A continuous worker with a notification subscription now waits 5,000 ms for `LISTEN` to connect
before it logs `workhorse.worker.polling_only`. If a connected listener drops later, the worker
logs the warning at once for that disconnect (SM-1835).

### The gem carries a Sigstore attestation again

0.7.1 through 1.0.0 are on RubyGems.org without a Sigstore attestation. Each one is the gem that the
release workflow built and pushed through trusted publishing, and RubyGems.org serves its SHA-256
checksum. But signing failed: the signer loaded the `json` 3 of the development bundle and could not
read its trusted root. The publish action then pushed the gem without an attestation and only wrote
a warning. RubyGems.org never adds an attestation to a published version.

The release job now installs its bundle outside the system gem home, and it loads the signer's
trusted root before the push. After the push, the job fails unless RubyGems.org lists an attestation
that signs the pushed gem. 1.1.0 is the first release with an attestation since 0.6.1.

### A failed reconciliation after the shutdown abort is logged

A handler can return a value after the shutdown abort. If PostgreSQL refuses the completion, the
worker reconciles the refusal through `expire_owned_telemetry_v1` and `acknowledge_cancel_v1`. If a
statement of that reconciliation failed, the run ended with the error, but the worker wrote no log
record. Now the worker writes `workhorse.worker.shutdown_settlement_failed` with the task identity,
the worker identity, and `error.type` first, as after a failed completion. The run still ends with
the error, and lease recovery settles the task. A lost lease (`LeaseLostError`) still writes no
record (SM-2087).

### Worker, Active Record, and Rack dashboard host fixes

- Settle heartbeat rejections off the shared heartbeat thread, fix the worker drain ownership race,
  add `ActiveRecordExecutor#discard_current_connection`, check schema compatibility in
  `Queue#list`, and reject non-finite floats in `ContractSchema` (#1344).
- The Rack dashboard host adds queue mutation capability flags (`canPause`, `canPurge`,
  `canSetTier`, `canSetHistory`) (SM-1610), handles `nil` from `authorize` without crashing, sends
  `Allow: POST` on 405 responses, enforces cross-field and non-blank validation rules, clears
  `PG::Result` handles in bounded reads, and passes the cached queue health snapshot to `queues`,
  `settings`, and `system` reads (#1344).

## 1.0.0 — 2026-11-25

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

1.0.0 is the first stable release. It changes the promise of the release, not the code. The gem has
no API or behaviour changes in 1.0.0. The only change to the software is a label: the Rack dashboard
no longer shows the "Public beta" badge beside the version.

The README of the gem no longer carries a release notice. [What SemVer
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

Requires **schema v99**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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
  error status with the type `LeaseLostError`. A handler error keeps the error status.
- `workhorse.tasks.retried`. The Ruby count does not change. The TypeScript worker now also counts a
  retry that an attempt timeout schedules after a refused completion.
- The redrive and cancellation counts. The admin now counts `workhorse.tasks.redrive`, and the queue
  now counts `workhorse.tasks.cancellation`. Before, the gem counted neither.
- `workhorse.handler.executions`. An attempt without an outcome is no longer counted with the
  outcome `unknown`.
- Metrics that went to an old provider. After the application replaces the global meter provider
  again, the SDK records into the new provider.
- Log events. The gem now writes the TypeScript log events, such as the enqueue events at debug.
  `workhorse.worker.registered` comes only when the registration changes.

**The .NET log records use new keys.** This is a breaking change for each query of .NET log records.
Each record of the .NET `Workhorse` package now carries its values under the `workhorse.*` keys of
the TypeScript record and under `error.type`. Before, it carried them under the names of its log
template, such as `WorkerId` and `ErrorType`. A query that reads a template name finds no .NET
record after the upgrade. [`dotnet/CHANGELOG.md`](../dotnet/CHANGELOG.md) gives each old and new
key. A query that reads only Ruby records does not change for this reason.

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

### A worker reaches a task that it can run behind tasks that it cannot run

A worker with one slot claimed a ready task that it had no handler for. It released the task and
waited one poll interval before it claimed again. Each release put the task behind the other ready
tasks, but the worker waited again for each such task. Thus a task behind four such tasks waited
about 20 s with the default poll interval (SM-1905).

The worker now claims again at once after a claim that released every task, in `Worker#run`. This
release run ends at a claim that gets back a task that the run released, at its tenth claim, or at a
claim that returns no task. Then the worker starts the release wait, as before. All seven SDKs do
the same (ADR 0126).

- A worker that has no handler for its only ready task now releases that task at most twice in each
  poll interval, not once. With one slot, the second claim gets the task back and ends the run.
- `Worker#run_once` does not change.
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

### A lost lease is not an error of the handler span

A heartbeat delivers a cancellation, and PostgreSQL then refuses `acknowledge_cancel_v1`. Or the
lease is lost while no handler error came first. The worker gave the `workhorse.handler` span the
error status with the type `LeaseLostError`. A lost lease alone now gives the span no error status
and no exception event, as in TypeScript and .NET.

A handler error keeps the error status, also when PostgreSQL then reports a lost lease. Before,
the span then named `LeaseLostError`, not the error of the handler. A failed statement also keeps
the error status. As in TypeScript, the span records the handler error first and the error of a
failed `fail_v1` second. Before, the order was the reverse.

### The SDK records into a meter provider that the application replaces

The SDK kept each instrument from its first measurement for the life of the process. The default
proxy meter provider delegates only to the first provider that replaces it. So after the
application replaced the global meter provider a second time, the queue and the worker kept
recording into the old provider. The SDK now keeps the instruments of the current meter provider
only, and creates them again on a new provider. TypeScript reads its provider at each use in the
same way. Each span already read the current tracer provider.

Without `opentelemetry-metrics-api`, a measurement still does no work.

If the meter provider or an instrument raises, the SDK now discards the measurement. If a span
cannot start, the SDK runs the operation without the span. If a span raises after it starts, the
SDK keeps the result of the operation. If the trace context cannot be read, the queue stores none.
Before, the error reached the queue or the worker operation.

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
each row of a bulk redrive, also of a dry run. Its dashboard calls the admin. The Ruby SDK counted
none, so the chart showed only TypeScript redrives. `Admin#redrive`, `Admin#redrive_many`, and a
dashboard redrive now count each result once. The name, unit, description, and status values are
those of TypeScript. A bulk redrive adds each status once, with the number of its rows. As in
TypeScript, the admin counts the raw status before it checks the result. Thus a status of a newer
protocol is also counted. If the meter fails, the count is lost and the redrive result does not
change.

### The queue counts each cancellation request

An operator charts `workhorse.tasks.cancellation` by `workhorse.cancellation.status` to see how many
cancellation requests stop a task. TypeScript counts each `cancel_v1` result, and its dashboard
calls the queue. The Ruby SDK counted none, so the chart showed only TypeScript requests.
`Queue#cancel` and a cancel from the dashboard now count each result once, with the same name, unit, description, and status values as
TypeScript. A task group cancel does not count its member tasks, as in TypeScript. If the meter
fails, the count is lost and the cancel result does not change.

### An attempt without an outcome is not an execution

An attempt whose settlement fails has no outcome. The TypeScript worker records its
`workhorse.handler.duration` with the outcome `unknown`, and `workhorse.handler.executions` does not
count it. The Ruby worker counted it as an execution with the outcome `unknown`, so a dashboard of
the execution count showed an outcome that the documented list does not have. The worker now
counts no execution for such an attempt. The duration and `workhorse.handler.runtime` stay.

### The queue builds no record for a disabled logger

The queue now checks the level of its logger before it builds the attributes of a record. A logger
whose level is above the event costs no work.

- `Worker#run_once` no longer writes `workhorse.worker.started` and `workhorse.worker.stopped`. A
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
- `Worker#run` now writes `workhorse.worker.started` first, before the readiness check and before the first
  `workhorse.worker.registered`, as in TypeScript. A run that fails its readiness check thus has a
  start record. A run that a stop ends before the readiness check ends writes
  `workhorse.worker.stopped`.

### The worker log records match the TypeScript records

A worker log record must be the same in each SDK, so that one alert reads the workers of all seven
SDKs. An audit compared each Ruby record with the TypeScript record.

- `workhorse.worker.registration_failed` and the remote `workhorse.worker.paused` and
  `workhorse.worker.resumed` records now carry `workhorse.worker.queues`.
  `workhorse.task.claimed` now carries `workhorse.queue.name`.
- The worker now writes `workhorse.maintenance.completed` for each phase of the background
  routines that changes rows or returns an error, with the operation `background_routines`. The
  record no longer carries `error.type` `PostgreSQLError`.
- The body of `workhorse.handler.signal_swallowed` is now `Task handler swallowed its abort signal`.
- When the logger itself raises, the warning on standard error names the error class and the
  event, and no longer the error message.
- `Dashboard.new` takes a new `logger:` keyword. The dashboard gives it to its `Admin`, and it
  writes `workhorse.task.cancellation_processed`, `workhorse.task.signal_processed`, and
  `workhorse.task.human_wait_processed` for its actions, as the queue does. Without a logger, the
  dashboard writes no record.

### The gem writes the worker log events of the TypeScript SDK

The gem now writes 19 more events of the TypeScript union `WorkhorseLogEvent`. Each event has the
same name, severity, and attributes as in TypeScript, and the same condition. `Queue.new` and
`Admin.new` take a new `logger:` keyword, as `Worker.new` does. Without a logger, the client logs
nothing. The worker gives its own logger to its queue.

- `Queue` writes the enqueue events at debug: `workhorse.task.enqueued`,
  `workhorse.task.enqueue_replayed`, `workhorse.task.debounced`, `workhorse.task.debounce_rejected`,
  and `workhorse.task.throttled`. It writes `workhorse.task.cancellation_processed`,
  `workhorse.task.signal_processed`, `workhorse.task.human_wait_processed`, and
  `workhorse.schedules.synchronized` at info.
- `Admin` writes `workhorse.queue.paused`, `workhorse.queue.resumed`, `workhorse.queue.tier_set`,
  `workhorse.queue.purged`, `workhorse.task.redrive_processed`, and
  `workhorse.tasks.redrive_processed` at info. `Admin#set_worker_paused` also writes
  `workhorse.worker.paused` or `workhorse.worker.resumed` when the worker is registered.
- The worker writes `workhorse.handler.registered` and `workhorse.worker.deregistered` at debug. It
  writes `workhorse.worker.polling_only` at warn once for each run without a notification listener.
  It writes `workhorse.worker.shutdown_settlement_failed` at warn when a completion or a release
  after the shutdown abort fails. The run then raises that error.

The worker now writes `workhorse.worker.registered` with the body "Worker registration changed". It
writes the record after the first registration of a run, and when the active slots, the draining
state, or the pause state changes. An unchanged refresh writes no record. The record also carries
`workhorse.worker.queues` and `workhorse.worker.concurrency`.

The gem has no public method that promotes scheduled tasks or prunes the worker registry. Thus it
does not write `workhorse.tasks.promoted` or `workhorse.worker_registry.pruned`.

## 0.16.0 — 2026-11-22

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v99**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v99**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

1. `Queue#enqueue`, `TaskGroupBuilder#enqueue`, `HandlerContext#run_child`, and the `options` of a
   `ChildTaskRequest` raise `ArgumentError` for `task_type:` or `payload:`. See "Breaking: enqueue
   options cannot name the task type or the payload".
2. The Active Job adapter requires Active Job 8.1. See "The Active Job adapter requires Active Job
   8.1".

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

### Each failure in the shutdown unwind window releases its task

A Ruby worker stops, and at the end of the shutdown grace it cancels a handler with `:shutdown`.
Before, only a `CancelledError(:shutdown)` returned the task to its queue. Each other error, and
each result that the task could not store, failed the attempt through `fail_v1`. Thus a task on its
last attempt failed because its worker stopped. Now the cancellation decides, not the class of the
error. The worker reads the token when the handler returns, and a batch member reads it when the
batch handler returns. If the token holds `:shutdown` then, each `StandardError` releases the task
through `release_owned_v1`. A result that cannot be stored also releases it (SM-1933, ADR 0117). A
handler that fails before the cancellation keeps its usual settlement.

### The Active Job adapter requires Active Job 8.1

Rails 8.0 reached the end of its security support on 2026-11-07, so the adapter now requires Active
Job 8.1 or later. With Active Job 8.0, selecting or requiring the adapter raises `LoadError`. An
application that uses only the native API still boots on Rails 8.0. An application that uses the
adapter must upgrade Rails to 8.1 before it takes this release, or stay on 0.12.

The compatibility table published that date. No earlier changelog announced the drop, which the
compatibility policy requires. ADR 0058 records this one exception: Rails no longer fixes 8.0, so
Workhorse does not extend its support.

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

### A failed expiry request keeps the handler running

A task reached its deadline or its execution timeout, and the Ruby worker asked PostgreSQL to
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

### The Active Job adapter checks no result contract

A typed Active Job task whose result contract refuses `null` ran its job body, and then the worker
failed the attempt, because the adapter handler returns `nil`. Each retry ran the job body again.
Now the worker does not check the result of an adapter handler against a result contract, as ADR
0075 and `docs/parity.md` say. The task succeeds, and the job body runs one time (SM-1931). This
also applies to a default job under the `active_job` task type. A native Ruby handler keeps its
result check.

### A pool that no worker uses can be collected

All the workers on one pool share one listener and one heartbeat connection. Their registries held
each pool, so a process that built and dropped many pools kept each of them. Now each registry is
an `ObjectSpace::WeakMap`. Workers on one live pool still share one listener and one heartbeat, and
a pool can be collected after its last worker stops (SM-1985).

### The embedded dashboard bounds each read and drops undeclared input keys

An operator opened an events page with a wide range, a search string, and an exact count. The read
ran with no time bound and held one connection. Now `Stablemates::Workhorse::Dashboard` runs each
read in its own read-only transaction with a transaction-local `statement_timeout`. The default is
15,000 ms, and the new `statement_timeout_ms:` keyword changes it. A read that PostgreSQL cancels
answers the `TIMEOUT` RPC error with status 408. A read on a connection inside a caller transaction
has no bound. Each statement and each read takes a lock of its connection, so threads that share
one connection cannot run a statement inside the read transaction of another thread. The dashboard also drops each input key that the `dashboard/v1` contract does not
declare, as the TypeScript host does (SM-1966, SM-2000).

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
and stores the target as sent. A different millisecond still answers `conflict`. The Ruby
SDK sends a `Time` in milliseconds (SM-1945).

A signal to a task that failed, completed, or was canceled before it declared the wait answered
`not_waiting` and recorded a `signal_rejected` event each time. A sender that tried again had no
end condition, and the events kept the task out of terminal cleanup. The SDK now calls
`send_signal_v2`. For a terminal task with no wait of that name, it answers `stale` and records no
event. A live task that has not reached the wait still answers `not_waiting` (SM-1946).

A task holds one child set. A handler that asked for a second set got `ConflictError`, which says
that the handler code changed. The SDK now calls `create_children_v2`, which answers
`limit_exceeded` for a second set in the activation that created or joined the first set. The SDK
raises `LimitExceededError`, and the worker still fails the task with no retry. A second, different `run_children` call in one activation raised `ConflictError` before any statement. It now raises the same limit error. A changed set
from another activation still raises the conflict error. The other child limit refusals now end the task too, as
a later entry states (SM-1956).

A group callback that failed to enqueue at the finish left only a `callback_failed` event. The
group snapshot now shows the failure on that callback. `TaskGroupCallback` gains `failure`, a `TaskGroupCallbackFailure` with `code`, `message`, and `failed_at`, or `nil`. Retention deletes this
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
`Stablemates::Workhorse::Dashboard` now calls `override_retention_policy_v2`, `revert_retention_policy_v2`,
`override_maintenance_policy_v2`, or `revert_maintenance_policy_v2`. Each records the authenticated
actor, the reason, a preview and a digest of the request ID, and the time for each changed setting
in the new nullable `operator_audit` column of `retention_policy` or `maintenance_policy`. The
`settings` read shows it as `lastChanges.<setting>` of each policy, and the Settings page shows who made
the last change and why. A revert keeps its own entry. `override_*_policy_v1`, `revert_*_policy_v1`,
and each `sync_*_policy_v1` remove the entries of the settings whose value they change, so a setting
never names an actor who did not set its value (SM-1996).

### The dashboard can withhold error stacks and opens each derived record

`redact_error_stacks:` of `Stablemates::Workhorse::Dashboard` removes the stack of each worker error from task detail, the event feed, and event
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
`Stablemates::Workhorse::CheckpointValueSizeLimitError` gives the checkpoint name, the measured bytes, and the limit. The worker fails the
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
ended the task. The error is `LimitExceededError` with the operation `:run_child` or `:run_children`, or `ChildResultLimitExceededError` for a join that is too large, and the failure
envelope records the name of its type. The worker finds the error also when the handler wraps it. If a
handler relied on a retry after such a refusal, correct its calls, and then redrive the task
(SM-2025).

### The expired-lease scan runs at most once in 500 ms

`tick_v1` ran the expired-lease scan of the full tier when no tick ran it within half the shortest
maintenance interval of the live registered workers. The scan reads every active lease. Thus one
worker with a `maintenance_interval:` of 0.1 s made the fleet scan every 50 ms. Its ticks held the
tick lock for almost all the time, and the ticks of the other workers skipped (SM-1960). The gate
interval now has a floor of 1,000 ms, the default interval, so the scan runs at most once in 500 ms
while a live worker is registered. If you set an interval below 1,000 ms to find expired leases
sooner, the full tier now finds an expired lease up to 500 ms plus that interval after it expires. A
short interval still makes that worker tick, promote, and recover deadlines, attempt timeouts, and
fast-tier leases at its own rate. A fleet at the default interval or above scans as before.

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

### Breaking: enqueue options cannot name the task type or the payload

A wrapper called `queue.enqueue("send-invoice", payload, **options)`, and `options` held
`task_type: "refund"` from a configuration file. Ruby keeps the last value of a repeated keyword,
so Workhorse enqueued a `refund` task. Now `Queue#enqueue`, `TaskGroupBuilder#enqueue`,
`HandlerContext#run_child`, and the `options` of a `ChildTaskRequest` raise `ArgumentError` for
`task_type:` or `payload:` before any statement. The message names the keyword and says to use the
positional argument. `HandlerContext#run_child` now checks its whole request before it reads the
queue tier, as `run_children` does. `EnqueueRequest.new` keeps both keywords. `enqueue_many`,
`add_to_task_group`, the Active Job adapter, and `workhorse_options(task_type:)` do not change. To
upgrade, move the task type or the payload from the options into the positional arguments
(SM-2039).

### The dashboard keeps the text of an application exception out of its answer

If an application procedure of `Dashboard`, from `procedures:`, `enqueue_test:`, or
`set_schedule_paused:`, raises an error other than `RpcError`, the dashboard now answers 500
`INTERNAL_SERVER_ERROR` with the message `Internal server error`. This includes `ArgumentError` and
`JSON::ParserError`. An `ArgumentError` that a driver or a library raises in a built-in procedure
gets the same answer. The dashboard writes each procedure failure to `rack.errors`. Input
validation errors, JSON parser errors of the request, the refusals that Workhorse writes, and
`RpcError` keep their answers (SM-2043).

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

## 0.12.0 — 2026-11-07

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v76**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0088, 0089, and 0090 move the schema
from version 86 to version **89**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.10 process keeps working on version 89, because a
migration inside a major line only adds.

**Give each worker a pool with a known size of at least 3.** `Worker.new` no longer accepts
`shared_heartbeats:`. Remove the option. If a worker pool reports a size below 3, or reports no
size, set its size to 3 or more. Each worker process needs 3 connections: the listener, the
heartbeat connection, and one statement connection. A `polling_only: true` worker opens no
listener, but it still needs a pool of 3 (SM-1901).

### Breaking changes

- **`shared_heartbeats:` is removed.** Every worker now reserves a dedicated heartbeat connection
  on its pool (ADR 0071). Before, `shared_heartbeats: true` let heartbeat rounds borrow ordinary
  pool connections and let a pool below 3 run. Then a heartbeat could wait behind claims and
  settlements, so a lease could expire and a task could run twice. Now `Worker.new` raises
  `ArgumentError` when it gets `shared_heartbeats:`, and the message names the removal. A worker
  on a pool with a size below 3, or with no reported size, raises `ArgumentError` at construction.
  The worker no longer logs `workhorse.worker.polling_only`, because its pool always has a
  connection for the listener (SM-1901).

### Behavior changes

These changes can make code that worked on 0.10 act differently:

1. An idempotency TTL of exactly 0 still selects the default. The queue now raises
   `ArgumentError` for a TTL that is not 0 and rounds to 0 ms (SM-1857). See "An idempotency
   TTL that rounds to 0 ms is refused".
2. The TypeScript `Queue`, `Admin`, and `Worker.runOnce()` now check the schema before their first
   statement (SM-1864). This SDK already did, so it does not change.
3. After a lease lapses while a handler runs, a stale failure or release now settles a due
   deadline or attempt timeout at once. The worker reports `deadline_exceeded` or `timeout`, not
   `lease_lost` (SM-1884). See "A stale failure or release after a lapsed lease settles its
   cause".
4. Every SDK removes the heartbeat opt-out (SM-1899, SM-1901, SM-1902). In this SDK,
   `Worker.new` raises `ArgumentError` for `shared_heartbeats:`, and for a pool with a size below
   3 or with no reported size. See "Breaking changes".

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
`unknown`. A late heartbeat round can also deliver the cancellation request, after a failure, a
release, or a refused completion. If the acknowledgement then refuses, the handler outcome was
`canceled`. Now it is `lease_lost`.

### The dashboard bundle uses Mantine 9.7.4

The Rack dashboard backend serves the shared dashboard browser bundle. After 0.10.0, a dependency
update moved the dashboard to Mantine 9.7.4 and rebuilt that bundle (SM-1839). The gem now carries
the rebuilt `read-surface-1.tar.gz`. Its `bundle.json` records the sha256
`a7d61ed1d0433e38a8d227cbcc8f98a0bf668f2d3bb1d47391b1882fd69bf795`.

The `dashboard/v1` procedures and the read surface version do not change (SM-1858).

### A worker no longer keeps the tier entries of a task that the executor refuses

The worker records each claimed task in its dispatch state. A fast-tier claim records the task ID
in `@fast_task_ids`. A full-tier claim records the task ID and a deferred tier read in
`@tier_reads`. Only the end of a handler run removed these entries.

Before this change, the handler executor could refuse a task, for example after its shutdown. The
task then never ran, and the worker kept its tier entry for the life of the `Worker` object
(SM-1853). Each refusal kept the entry of at most one task.

Now the worker removes the task from both collections when the executor refuses the task.

### The dashboard page tells each cache not to store it

The dashboard page holds `window.workhorseDashboard`, which contains the `auditActor` of the
operator. Before this change, the Rack dashboard backend sent the page with only `Content-Type`. A
shared cache in front of the application could store the page by heuristic. A later visitor could
then get the stored page and see the actor name of an earlier operator. A browser could also show
the page from its cache after logout (SM-1870).

Now the Rack dashboard backend sends the page with `Cache-Control: no-store`, as the TypeScript host
does. Each asset keeps `Cache-Control: public, max-age=31536000, immutable`.

### An idempotency TTL that rounds to 0 ms is refused

The queue rounds `Idempotency#ttl` to the nearest millisecond. Before this change, a positive TTL
below 0.0005 s, or a small negative TTL such as -0.0004 s, rounded to 0. The queue then kept the key
for the default 24 hours without a warning (SM-1857).

Now the queue raises `ArgumentError` for a TTL that is not 0 and rounds to 0 ms. An exact 0 still
selects the default. ADR 0115 records the rule for all seven SDKs.

### A stalled registration refresh no longer delays a stop

A worker refreshes its `worker_registry` row at each registry interval. Before this change, the
dispatch loop sent that refresh itself, with no time limit. If the statement stalled, for example on
a lock, `stop` could not start the stop path until the statement returned. Also, the draining
registration and the deregistration ran on two threads in no order. If the registration committed
last, the row of the stopped worker came back until the registry prune removed it (SM-1868).

Now each registry write runs on its own thread, after the write before it. The dispatch loop starts
a periodic refresh only when no registry write still runs, and it does not wait for the refresh.
Thus `run` returns within `shutdown_grace` plus the unwind window, and the deregistration runs
after every registration write of the run.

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

Before this change, `HandlerContext#run_children` and `#run_children_all` checked the options of
each child while they serialized it. Thus the first child could read its payload contract before
the SDK refused the second child. `Queue#create_task_group` and `Queue#task_group` checked the
callbacks after the compatibility query and the member contract reads. A member add through
`HandlerContext#task_group` read the membership of its task first (SM-1883).

Now these calls check the options of every request before their first statement, also before the
deferred tier read of a child set. The errors do not change. Only their time changes.

## 0.10.0 — 2026-10-26

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0075 through 0087 move the schema to
version **86**. The SDK compatibility floor rises from 73 to **76**, because every SDK statement
catalogue now names `dashboard_retention_preview_v1` and `deregister_worker_v2`. An updated worker
refuses to start on a schema below version 76. A 0.9 process keeps working on version 86, because a
migration inside a major line only adds.

### A failed reporter callback gives a catalogued log record

A raise from `on_registration_error` or `on_notification_error` gave a log line with the error
message and no event name (SM-1726). Now the line is the `workhorse.worker.reporter_failed` event
with `workhorse.worker.id`, `workhorse.worker.reporter` (`registration_error` or
`notification_error`), and `error.type`. It no longer carries the error message. The logger level,
the standard error fallback, and the bound do not change.

### The worker refuses a `poll_interval` above 2,147,483.647 seconds

Before this change, `poll_interval:` had no upper limit (SM-1778). Now `Worker.new` raises
`ArgumentError` for a value above 2,147,483.647 seconds, the limit of the registry column. Every
SDK accepts an explicit poll interval from 1 through 2,147,483,647 ms (ADR 0112). Zero stays
refused, and `nil` keeps the default.

### The Rack dashboard refuses a cross-origin read

A Rack CORS middleware can add CORS headers to `Stablemates::Workhorse::Dashboard` responses. If
that policy allowed credentials, a page on another origin could read the dashboard, task payloads
included, with the operator's cookies (SM-1675). Now the application answers 403 with
`{"error":"A same-origin request is required"}` for a page, an asset, or a read procedure whose
`Origin` header names another origin.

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

A heartbeat round can fail before PostgreSQL answers, for example when the connection breaks or the
round reaches its deadline. Before this change, such a round left no metric (SM-1704).

Now the worker counts each failed round once in the new counter
`workhorse.worker.heartbeat.round_failure`, with the unit `{round}`. The bounded attribute
`workhorse.heartbeat.failure_reason` gives the reason: `timeout`, `connection`, `database`, or
`other`. This applies to the reserved heartbeat connection and to `shared_heartbeats: true`. A
failed round still gives no ownership verdict, so `workhorse.worker.heartbeat.failure` does not
change. The worker adds no log record. The new instrument is an addition.

### A canceled task leaves its batch while it waits

A batch handler waits up to its linger for a partial batch. Before this change, a waiting task
stayed in the batch after a cancel request or a lease loss cancelled its cancellation token. The
batch handler then got a task that the worker no longer owned, and the task settled only after the
linger (SM-1709).

Now the worker removes such a task from the batch at once. The task raises the `CancelledError` of
the token reason, and the batch handler never gets it. The other waiting tasks keep their order and
dispatch. The TypeScript, Go, and Rust workers already remove such a task.

This includes the `:shutdown` cancellation at the end of the shutdown grace. Before, a task that
still waited then dispatched, and the batch handler ran its payload after the deadline. Now the task
goes back to its queue without a charged attempt. Before the deadline, the drain still dispatches a
lingering batch when all its tasks have arrived.

### The worker waits longer after each not_due expiry answer

When the local timer of a deadline or an execution timeout fires, the worker asks PostgreSQL to
expire the attempt. If the clock of PostgreSQL has not reached its expiry, PostgreSQL answers
`not_due`. Before this change, the worker asked again every 5 ms. Each request locks the task row,
so the heartbeat of the same attempt answered `busy`. If the worker clock ran ahead by more than one
lease, the attempt could lose its lease before the database expiry (SM-1701).

Now the first retry waits 5 ms, and each later retry waits twice as long, to a maximum of 1 s. The
TypeScript, Go, and Rust workers already use this schedule.

### The Ruby client measures signal and human wait values as PostgreSQL does

PostgreSQL limits a signal payload, a human wait context, and a human wait result to 65,536 bytes of
`octet_length(value::jsonb::text)`. That text has a space after each `:` and `,`, so it can be
longer than compact JSON. Before this change, the Ruby client counted the compact JSON. A value near
the limit passed that check, and then PostgreSQL refused the statement with a database error
(SM-1639).

Now `Queue#send_signal`, `Queue#complete_human_wait`, and `HandlerContext#wait_for_human` measure
the canonical JSONB text before any statement. An oversized value raises `ArgumentError`.
`HandlerContext#wait_for_human` also checks the context before its tier lookup, which can read
PostgreSQL. The limit does not change.

### The worker warns when a maintenance pass or a claim waits longer than the stop budget

A maintenance pass or a claim can wait for a lock that another session holds. Before this change,
the worker logged nothing while it waited. A test run blocked for about one hour, and no log named
the statement (SM-1785).

Now `Worker` logs `workhorse.worker.statement_slow` once, at warn level, if a maintenance pass or a
claim waits longer than the stop budget. The stop budget is `shutdown_grace`, 25 s by default. A
grace of 0 turns the warning off. The record carries `workhorse.worker.id`,
`workhorse.worker.statement` (`maintenance` or `claim`), and `workhorse.worker.elapsed_ms`.
`workhorse.worker.elapsed_ms` is the wait at the moment of the warning. The statement continues to
wait, and no other behavior changes.

### execution_timeout refuses a nonzero value that rounds to 0 ms

The queue rounds `execution_timeout:` to the nearest millisecond. Before this change, a positive
value below 0.0005 seconds rounded to 0, and the task had no timeout. A small negative value, such
as -0.0004, also set no timeout (SM-1714).

Now the queue raises `ArgumentError` for a nonzero value that rounds to 0 ms or is negative. `nil`
and an exact 0 still set no timeout. ADR 0114 records the rule for all seven SDKs.

### The worker intervals refuse a value above the SQL integer limit

`register_worker_v1` takes `maintenance_interval`, `maintenance_routine_interval`, and
`registry_interval` as PostgreSQL `integer` milliseconds. Before this change, `Worker.new` accepted
a larger value, and then each registration failed (SM-1668).

Now `Worker.new` raises `ArgumentError` if one of these intervals is not from 0.1 through
2,147,483.647 seconds. `disable_registry: true` still turns off registration. This is a behavior
change for a caller who passes a larger value. ADR 0112 records the range for all seven SDKs.

### An anonymous error class records the name of its superclass

Ruby gives an anonymous class a nil name. Before this change, a handler that raised an instance of
`Class.new(StandardError)` recorded JSON null as the failure `name` (SM-1668).

Now the failure envelope records the name of the nearest named superclass, `StandardError` in that
example. Logs and telemetry use the same name for `error.type`.

### retry_delay refuses a small negative value and rounds exact values exactly

`fail_v1` takes the retry delay as a PostgreSQL `integer`. Before this change, the worker rounded a
`retry_delay` to milliseconds first. Thus a negative value such as `-0.0004` became 0 and passed.
The worker also converted the value to a Float first, so `Rational(1001, 2000)`, which is exactly
500.5 ms, became 500 ms (SM-1668).

Now the worker raises `ArgumentError` for every negative `retry_delay`, at construction for a fixed
value and before `fail_v1` for a callable result. It converts Integer, Rational, and BigDecimal
seconds exactly and rounds half up, so that value becomes 501 ms. ADR 0111 records the rule for all
seven SDKs.

### A raising reporter callback no longer stops the worker

An application can give `on_registration_error` to the worker to send an alert. Before this change,
a registration refresh could fail, and then the callback could raise. The error left the registry
path and could stop the run. The worker also discarded a raise from `on_notification_error` without
a record (SM-1696).

Now the worker rescues a `StandardError` from either callback and continues. It writes the failure
to `logger` at the error level. Without a logger, it writes the failure to standard error. For each
callback, it writes the first failure. Then it writes at most one failure in each 60 s, with the
count of the failures that it did not write. It never calls the failed callback for its own failure.

### Workers use the database clock for maintenance

Maintenance writes shared state: the due time of each routine and the retention cutoffs. Before
this change, the Ruby worker sent its host clock as the maintenance time. If that clock was two days
fast, other workers skipped a routine until that future time. Retention also deleted a 13-day-old
schedule occurrence under a 14-day policy (SM-1645).

Now `Worker#run` and `Worker#run_once` bind the text `now`, and PostgreSQL resolves it to its own
time at the start of the call.

The schema does not change.

### The dashboard names an action that the host does not provide

A dashboard host answers the `enqueueTest` and `setSchedulePaused` procedures only when the
application gives a handler for them. Before this change, a writable host without that handler
answered `FORBIDDEN` with the message "This procedure is not available". Now the message is "This
dashboard host does not provide the <action> action", as in the TypeScript dashboard server. A
read-only host keeps the message "This dashboard is read-only". The code `FORBIDDEN` and the HTTP
status 403 do not change (SM-1705).

### A lost notification subscription restarts the poll backoff

A worker without a live subscription waits 250 ms after an empty claim, and doubles that wait
toward 5,000 ms. Before this change, the empty claims of a live period counted toward that backoff.
After a loss, a worker that was idle for some time therefore waited the 5,000 ms ceiling at once,
and a new task waited up to 5 s (SM-1648).

Now the backoff restarts at 250 ms when the subscription is lost. The `subscription-recovery` case
in `protocol/v1/runtime.json` checks this rule in every SDK.

### A polling-only worker keeps its listener connection for claims

A worker without a `cohorts` option caps its default cohort count by the connections that its pool
can lend. Before this change, a worker with `polling_only: true` also subtracted a connection for a
listener that it never opens. With a pool of 4 and concurrency 64, it used 2 cohorts instead of 3
(SM-1668).

Now a polling-only worker reserves no listener connection. A worker that listens still reserves one,
and a worker with dedicated heartbeats still reserves one more.

### A handler error with text that jsonb cannot store settles by its retry policy

PostgreSQL `jsonb` cannot store a NUL character or an unpaired surrogate. Before this change, a
handler error with such text made `fail_v1` refuse the failure envelope. The worker stopped, and the
task stayed active until lease recovery (SM-1650).

Now `error_envelope` replaces each NUL character and each byte that is not UTF-8 with U+FFFD. It
does this in the name, the message, and the stack. The JVM and .NET workers use the same rule. The
retry policy then settles the task. All other text does not change.

The `protocol/v1/failures.json` fixtures pin the rule for every SDK.

### A refused completion settles a due deadline or attempt timeout

A handler can return just before its deadline or attempt timeout, and the completion write can then
arrive after that boundary. PostgreSQL refuses the completion. Before this change, the worker only
tried to acknowledge a cancellation, then recorded `lease_expired` and left the task to lease
recovery. The task then settled up to one lease later with the wrong outcome. Now
`reconcile_rejected_completion` calls `expire_owned_telemetry_v1` under the attempt's fence before
the completion path returns. The attempt then ends with the outcome of the due boundary. A
cancellation request and a lost lease keep their own outcomes (SM-1649).

### Workers on one pool renew their leases in one transaction

On the dedicated heartbeat connection, a round sent one transaction for each worker and each 100
leases. Each transaction needs at least 3 round trips to PostgreSQL. With 8 workers on one pool and
80 ms for each round trip, workers lost leases while PostgreSQL still answered (SM-1631). Now the heartbeat thread of the pool sends one transaction for each round, with one `heartbeat_pool_v1` statement for every worker and every 100 leases. The
transaction locks the task rows of every worker in it until its `COMMIT`. A round renews all of its
leases or none. The settings statement now sets `statement_timeout` and
`idle_in_transaction_session_timeout` each to one quarter of the time that remains, not to one half
and one eighth. The statement needs no schema change. The `shared_heartbeats` opt-out does not change (SM-1633).

### The dashboard sets the tier and the history of a queue

The Rack dashboard answers two new mutations, `setQueueTier` and `setQueueHistory`. `setQueueTier`
calls `Admin#set_queue_tier` with the authenticated actor and answers `{status: "set", tier}`. If
Workhorse refuses the switch, the dashboard answers the guard as the status: `live_tasks`,
`concurrency_policy`, or `rate_limit_policy`. Then `tier` is `null`, and the queue keeps its tier.
`setQueueHistory` calls `Admin#set_queue_history`. An absent setting keeps its current value. A
read-only dashboard refuses both mutations (SM-966).

### `Admin` moves a queue between tiers and sets its history

`Admin#set_queue_tier(queue, tier, audit:)` moves a queue to the `:fast` or `:full` tier and returns
the tier after the change. If the tier differs and the queue holds a live task, the method raises
`FastTierUnsupportedError`.
`Admin#set_queue_history(queue, record_attempts: nil, record_claims: nil)` chooses the history a
fast-tier queue records. A `nil` setting keeps its current value. The method returns a
`QueueHistory`. The other SDKs already have these controls (SM-1417).

### A worker on a pool of 1 polls under the opt-out

Before this change, a worker with `shared_heartbeats: true` started the shared listener on any pool.
On a pool of 1, the listener held the only connection. Registration, claims, and handler statements
then waited for the pool timeout, and no task ran (SM-1585).

Now, with `shared_heartbeats: true`, the worker starts the listener only when the pool `size` is an
Integer of at least 2. On a pool of 1, or on a pool without a `size`, the worker polls. Each run
then logs `workhorse.worker.polling_only` once at warn level. The message names
`workhorse.worker.queues` and `workhorse.worker.pool_max_size`. A worker with `polling_only: true`
logs no warning. Without the opt-out, nothing changes.

### A contract compares a stored schema number with all its digits

Before this change, the Ruby SDK read a stored contract schema with `JSON.parse`, which reads a
fraction as a Float. Another SDK can store `"minimum": 0.30000000000000000001`, which a Float cannot
hold. The Ruby SDK then accepted `0.3`. Now a fraction that a Float cannot hold stays a Rational,
and the contract keywords compare it exactly (SM-1541, ADR 0039). `ContractSchema.new` still
accepts only JSON values.

### A worker reserves its heartbeat connection at startup, and refuses to start without it

Before this change, a worker took the heartbeat connection of its pool only when a task arrived,
and returned it when no task remained. If the pool had no free connection then, the worker still
claimed tasks. The heartbeat waited for a connection, and the leases of those tasks could expire
(SM-1577). These changes apply to a worker without `shared_heartbeats: true`:

- **A startup reservation failure now ends the run.** This changes behavior. `run` and `run_once`
  first reserve the heartbeat connection, then borrow one other connection for the compatibility
  query and return it at once. Both steps must end within the larger of `heartbeat` and 5 s. This
  bound includes a connect and the query itself, for every kind of pool. If a step does not end in
  time, the run raises the new `Stablemates::Workhorse::WorkerStartupError` before the worker
  registers. Its message names the pool, the budget, and the `shared_heartbeats: true` opt-out. A
  compatibility query that fails keeps its own error type. Before this change, the same worker started and claimed tasks. A
  supervisor that restarts a failed process, such as `run_worker_processes`, starts the worker
  again.
- **The reservation lasts while a worker runs.** The heartbeat keeps its connection while any worker
  on the pool runs, also when no task runs. The last worker that stops returns it. Thus a pool keeps
  one heartbeat connection for its running workers, apart from the short replacement after a lost
  connection.
- **No claim without a heartbeat connection.** While the pool has no usable heartbeat connection,
  the worker claims no task. A claim checks this after it has its connection, immediately before
  each attempt, and only for its own run. A fast-tier completion then settles its task with a claim
  limit of 0. A rejected or busy lease does not stop claims. The heartbeat checks its connection
  between rounds, also when no task runs. If the connection is lost, or a round fails, the heartbeat
  asks for a new one at once. It waits for a checkout at most one round bound, and at most one
  heartbeat interval between failed attempts. When the new connection is ready, the worker claims at
  once.
- **One shutdown deadline.** `shutdown_grace` now starts when dispatch ends. Every wait of the stop
  path ends by that deadline or one unwind window later. This includes the registration statements
  and the release of the listener and the heartbeat connection. Thus a stop takes at most
  `shutdown_grace` plus the unwind window. A claim that returns after the deadline starts no task,
  and its leases expire. The heartbeat connection stays reserved until that claim statement
  settles. A stop during the startup reservation ends the run without an error.
- **A new run waits for the stop statements of the previous run.** The next `run` or `run_once` of
  the same worker waits for them within its startup budget. Then a late deregistration cannot
  delete the registry row of the new run. If a statement still runs when the budget ends, the run
  raises `WorkerStartupError`. A stop during this wait ends the run without an error.

### Throttle works on a fast-tier queue

Before this change, a throttled enqueue into a fast-tier queue raised the fast-tier error with the feature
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
`dashboard_retention_preview_v1`. The Ruby dashboard host now calls it. The `previewRetentionPolicy` response does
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

`Stablemates::Workhorse::Worker` now calls `deregister_worker_v2` with the instance of the run that
stops.

Each SDK keeps its guard for this release: a new run still waits for the stop statements of the
previous run, or it refuses to start. Every SDK statement catalogue names the new function, so the
SDK compatibility floor rises from schema 75 to 76. Run `workhorse schema migrate` before the first
process of this release starts. A 0.9 process keeps working on schema 76. The migration changes no
stored data.

## 0.9.0 — 2026-10-20

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, and JVM artifacts release from one source commit.

Requires **schema v73**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

Before this release, the dedicated heartbeat connection bounded each heartbeat statement by one full
interval. After a failed round, the heartbeat thread started a new schedule on its new connection.
With the defaults, one timed-out round thus left about 0 s before the lease watchdog expired
(SM-1444). Also, when the worker stopped waiting for a round, PostgreSQL continued to run the
heartbeat statement, and that statement kept its row locks (SM-1442). These changes apply to each
round on the dedicated heartbeat connection:

- **Rounds start on a fixed schedule.** A round falls due one interval after the previous round
  started, not after it ended. The schedule uses a monotonic clock. If a round ends after its next
  slot, the worker starts one overdue round at once and sends no round for the other missed slots.
- **The round bound is shorter.** A round ends by
  `max(1 ms, interval × 3 / 4, min(50 ms, interval))`. For an interval of 200 ms or more, this is
  three quarters of the interval. With the defaults (lease 30 s, interval 10 s), the bound is 7.5 s,
  so one timed-out round leaves a margin of 2.5 s. An attempt keeps its lease after one timed-out
  round if `2 × interval + round bound < lease`. The worker does not reject an interval that breaks
  this rule. Before this release, each statement of a round had its own bound of one interval. Now
  all statements of one round share one deadline, and a statement that would start after it waits
  for the next round. Each round starts with the next statement in turn, so a statement that is
  always slow cannot keep a later statement from its turn.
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
  one round failed. Every task continues, and the next round tries again. A deadlock (`40P01`) also
  fails the round.
- **A busy retry with less than 20 ms left sends nothing** (SM-1492). A bounded busy retry runs
  only if its deadline is at least 20 ms after its start: the 8 ms that a round needs at its
  settings statement, plus a 12 ms margin. Otherwise the next regular round renews the busy leases.
- **Replacement connections.** The heartbeat thread keeps the start of the latest round when it
  replaces a failed connection.
- **100 ms is the smallest supported heartbeat interval** (SM-1471). This applies to `heartbeat:` of
  `Worker`, in seconds: the smallest supported value is 0.1. At 100 ms, the round bound is 75 ms.
  The worker still accepts a shorter interval, and it does not warn. On a loaded host, a shorter
  interval can make each round miss its deadline, and attempts can then lose their leases.

Rounds under `shared_heartbeats: true` have no client deadline and set no server timeouts, as
before. They follow the new schedule. The [heartbeat round
deadline](../docs/architecture/lifecycle.md#heartbeat-round-deadline) and the [heartbeat
schedule](../docs/architecture/lifecycle.md#heartbeat-schedule) state each rule.

### A payload contract compares the decimals of numbers

Before this release, `ContractSchema` compared an Integer with the binary value of a Float in the
bound keywords, `const`, `enum`, and `uniqueItems` (SM-1539). Thus `1152921504606846980` failed
`{"maximum": 1.152921504606847e18}`, although PostgreSQL stores the constant as
`1152921504606847000`. A contract now compares each Float through the decimal of `Float#to_s`
(ADR 0039). Ruby still reads a stored schema constant that a double cannot hold as a Float
(SM-1541).

### A bad worker interval raises ArgumentError

Before this release, a bad value for `heartbeat`, `poll_interval`, `maintenance_interval`,
`maintenance_routine_interval`, or `registry_interval` raised `NoMethodError`, because these options
have no upper limit (SM-1511). For example, `heartbeat: 0` did this. Now `Worker.new` raises
`ArgumentError`, and the message names the option and its lower limit.

### The `workhorse.tasks.retried` description matches `api/telemetry.txt`

The Ruby worker now describes `workhorse.tasks.retried` as "Failed or expired tasks returned to live
work", as the contract does (SM-1514). The counter already counted expired tasks. Only the
description changes.

### A wrapped durable replay conflict is terminal

Before this release, the Ruby worker checked only the outermost error for a durable replay conflict
(ADR 0098). If a handler wrapped a conflict in its own error, the worker recorded a retryable
failure, and the conflict repeated until `max_attempts` (SM-1512). The worker now follows the cause
chain of the error, as the Go and Rust workers do. It reads at most 16 errors, so a cyclic chain
cannot stop it. It reads `Exception#cause`, so an error raised in a `rescue` block also counts. A
wrapped conflict fails the task at once. The failure envelope records the name of the conflict. Its
fields `message` and `stack` stay those of the outer error.

### A heartbeat round sends at most 100 leases in each statement

`heartbeat_many_v2` accepts at most 100 leases. A fused completion claim registers its tasks before
the completing attempts unregister, so a round can hold more leases than the concurrency limit. That
round raised an error, and no lease in it renewed (SM-1495). The worker now splits a round into
statements of at most 100 leases. Each statement counts on its own. A failed statement renews none
of its leases, and the statements before it still count, as before for the statements of each
worker.

## 0.8.0 — 2026-10-13

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v69**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

**Give the eighth member when you build a `TaskCheckpoint`.** `TaskCheckpoint` is a `Data` class.
0.8.0 adds `input_fingerprint` as its eighth member (SM-1264). A call to `TaskCheckpoint.new` with
seven positional arguments raises `ArgumentError`. A call with keywords and no
`input_fingerprint:` also raises it. The gem has no compatible constructor. If your code builds a
`TaskCheckpoint`, for example in a test, give the eighth value. For a checkpoint without an input,
give `input_fingerprint: nil` or a positional `nil`.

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

The Ruby SDK adds task groups (SM-1236). Use the block form to create a group, add its member
tasks, and seal it in one statement, so in one transaction:

```ruby
result = queue.task_group(on_finish: Stablemates::Workhorse::EnqueueRequest.new(
  task_type: "import.report", payload: {"importId" => 42}
)) do |group|
  rows.each { |row| group.enqueue("import.row", {"row" => row}) }
end
```

- `Queue#task_group` takes the `on_finish:`, `on_success:`, and `on_failure:` callbacks. Each
  callback is an `EnqueueRequest` without idempotency, debounce, or throttle. The block receives a
  `TaskGroupBuilder` with `add` and `enqueue`. If the block raises, nothing is enqueued.
- `Queue#create_task_group`, `Queue#add_to_task_group`, and `Queue#seal_task_group` build a group in
  more than one transaction.
- `Queue#get_task_group`, `Queue#list_task_group_members`, and `Queue#find_task_group` read a
  group. `Admin` has `get_task_group`, `list_task_group_members`, `list_task_group_events`,
  `cancel_task_group`, `list_task_group_drift`, and `repair_task_group_drift`.
- `HandlerContext#task_group` and `BatchHandlerContext#task_group` return a `TaskGroupContext`.
  Its `get` returns the `TaskGroupLink` of the task, with the group ID and the counts. Its `add`
  adds tasks from a running member task, also after the seal. If a request names no queue, `add`
  puts the task in the queue of the member task, not in the first queue of the worker (SM-1251,
  [ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)).
- `Stablemates::Workhorse::ActiveJob.task_group` runs a block in which each job that the
  Workhorse adapter enqueues becomes a member task. Its callbacks can be Active Job instances,
  such as `ReportJob.new(import.id)`. A job reads its group through
  `Stablemates::Workhorse::ActiveJob.current_task_group`.
- A job class with `enqueue_after_transaction_commit` set to true cannot join a task group. Rails
  would enqueue that job after the transaction commits, so outside the group. If a task group block
  enqueues such a job through the Workhorse adapter, the SDK raises `ArgumentError` before Rails
  defers the job. Set `enqueue_after_transaction_commit` to false on that job class. The group
  statement runs in the caller's transaction, so the member tasks still commit with it.
- `TaskGroupClosedError` (`P1008`), `TaskGroupLimitExceededError` (`P1009`), and
  `TaskGroupMembershipConflictError` (`P1010`) report the task group refusals.
- `Queue#list_task_group_members` and `Admin#list_task_group_members` return a nil `next_after`
  on the last page, also when the page is full (SM-1277). Before, a full last page gave a
  `next_after` that read an empty page. A full page now costs one more read of one member.
  `TaskGroup#callbacks` keeps the order `on_finish`, `on_success`, `on_failure`, and a test now
  asserts it. The change adds no SQL function and no migration.

### Checkpoint input

A checkpoint finds its stored result by name only. If a deployment changes the input of a checkpoint
operation, a replay returns the result of the old input and gives no error. A Ruby handler can now
give the input of a checkpoint (SM-1264,
[ADR 0098](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0098-check-the-input-of-a-checkpoint-on-replay.md)):

```ruby
context.checkpoint("charge-card", input: {"amountCents" => amount}) { gateway.charge(amount) }
```

- `HandlerContext#checkpoint` and `BatchHandlerContext#checkpoint` take the `input:` keyword, a JSON
  value. The checkpoint stores the fingerprint of the input with its value, through
  `save_checkpoint_v2`. A call without `input:` keeps its current behavior. `input: nil` gives the
  JSON input null.
- If the stored checkpoint, or an overlapping call with the same name, has the fingerprint of a
  different input, the call raises `CheckpointInputConflictError` and the block does not run. If the
  call or the stored checkpoint has no input, the call compares nothing.
- `CheckpointInputConflictError` is a subclass of `ConflictError`. The worker fails the task at once
  and keeps the current attempt, as for every replay conflict. The task error names the class.
- `Stablemates::Workhorse.checkpoint_input_fingerprint(input)` returns the fingerprint: the SHA-256
  digest of the RFC 8785 canonical JSON of the input, as 64 lowercase hexadecimal characters. It
  refuses an Integer or a Float larger than 2**53 - 1 in magnitude, such as `1e21`, because RFC 8785
  writes each number as an IEEE 754 double. Every SDK refuses the same inputs (SM-1274).
- `TaskCheckpoint#input_fingerprint` returns the stored fingerprint, or nil. `Admin#get_checkpoint`,
  `Admin#list_checkpoints`, and `HandlerContext#get_checkpoint` return it.

### Behaviour changes

- If a child task request names no queue, `run_child`, `run_children`, and `run_children_all` put
  the child in the queue of the parent task (SM-1260, [ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)).
  Before, the child went to the first queue in the `queues:` list of the worker. To keep the old
  queue, name that queue on the request, for example `queue: "default"`.
  A parent task that created a child before the upgrade can replay that request after the upgrade.
  If the replayed request names no queue, it keeps the queue of the stored child, so the parent
  task joins its child.
- `Worker#run_once` does not change: a pass that released every task that it claimed returns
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
- The Rack dashboard refuses a mutation whose `audit.requestId` is more than 512 UTF-8 bytes
  with `BAD_REQUEST`, before any SQL runs (SM-1253). It measures the value as sent, before trim.
  Before, the SQL audit function refused the value, and the client got an internal server error.

## 0.7.1 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v54**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

The gem has no changes in 0.7.1. It releases at 0.7.1 to keep one version across the
registries ([ADR 0050](../docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).
The release exists because the npm publish of 0.7.0 stopped partway.
The gem never published at 0.7.0, so 0.7.1 is the first release with the 0.7.0 changes below.

**A 0.7.0 database needs no migration.** 0.7.1 adds no migration, so the final schema version is
**64** and the SDK compatibility floor stays at schema version **54**. An installation on 0.6
follows the [0.7.0 upgrade steps](https://github.com/stablemates/workhorse/blob/main/CHANGELOG.md#070--2026-10-09).

## 0.7.0 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v54**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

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

- **`dashboard/v1`:** task listing rows carry `humanWait.quickAction` instead of
  `humanWait.context`, as the upgrade steps describe. The break is taken in place under the ADR 0064
  exception in [`docs/compatibility.md`](../docs/compatibility.md) (SM-1171).

### Behaviour changes

Durable execution and workers:

- Durable checkpoint, timer, child, child-set, and human-decision replay conflicts fail the task on
  their first occurrence. The worker preserves the current attempt and records the conflict class.
  Before, a conflict retried under the task's retry policy, and every retry met the same conflict.
  Redaction still hides error details. Transient failures, lease loss, child-limit errors, and
  already-waiting signal errors keep their existing behaviour. Conflict settlement bypasses the
  worker's retry-delay callback (SM-1107, migration 0055).
- A renamed individual child on replay raises `ConflictError` with the stored and requested names,
  and `ConflictError.new` takes a `stored_name:` keyword. Before, it raised a child-limit error. A
  second child after joining the retained child in the same handler run still exceeds the child
  limit (SM-1106, migration 0054).
- A handler that raises the `CancelledError` of its `:shutdown` cancellation no longer charges an
  attempt. The worker hands its task to `release_owned_v1`, as it does for a task without a handler.
  Before, `CancelledError(:shutdown)` reached `fail_v1`, so a task on its last attempt failed
  because its worker stopped (SM-1164).
- The `workhorse.handler` span descends only from the task's stored trace context. A task without
  one starts a new trace instead of joining a span that a context-propagating executor carries into
  the handler thread (SM-1179).

Dashboard host:

- `Dashboard.new(audit_actor: ...)` no longer replaces the actor of a `Principal` that `authorize`
  returns. The dashboard records the principal's actor, as the `dashboard/v1` protocol requires.
  `audit_actor` still names the actor when `authorize` returns `true`, and defaults to `dashboard`
  there (SM-1152).
- `Dashboard` refuses an RPC body over 2 MiB, or a malformed declared length, with `413` before
  parsing. An unexpected schema-compatibility failure, such as a connection error, answers a generic
  `503` and is written to `rack.errors` instead of escaping the Rack app (SM-1168).

Maintenance, health, and administration, from the SQL changes:

- Terminal cleanup repeats its batch while each one fills, for up to one second per pass. A pass
  that still ends with a full batch makes its follow-up due five seconds later. Full-tier and
  fast-tier tasks share every batch (SM-1160, migration 0058).
- `tick_v1` runs the expired-lease scan only when no tick ran it within half the shortest
  maintenance interval of the live registered workers. A worker that opts out of the registry with
  `disable_registry: true` does not shorten that spacing. Recovery of an expired lease can then take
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

- `Queue#health` reports the backlog budget as `budgets.terminalCleanupBacklogMs` with schema 64,
  and `status.reasons` can carry `terminal-cleanup-backlog` (SM-1178, SM-1197).

### Dependencies

- The gemspec declares `logger` at least 1.6 and below 2. Ruby 4.0 no longer ships `logger` as a
  default gem. On Ruby 4.0, 0.6.1 raises `LoadError` at `require "stablemates/workhorse"` unless
  the application already installs `logger` (SM-1138).
- The dashboard requires `cgi/escape` instead of `cgi`, which Ruby 4.0 reduces to a stub that warns
  (SM-1138).

### Recipes

- A new tested recipe enqueues through Sequel on its native `pg` connection (SM-1114).
- The quick start and the agent playbook print their results as JSON (SM-1139), and a batch handler
  example shows how batch-handler tasks are enqueued (SM-1135).

## 0.6.1 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

The gem has no changes in 0.6.1. It releases at 0.6.1 to keep one version across the
registries ([ADR 0050](../docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).
The release exists for the Python distribution, whose 0.6.0 files on PyPI have no PEP 740
attestations.

**A 0.6.0 database needs no migration.** 0.6.1 adds no migration, so the final schema version is
**52** and the SDK compatibility floor stays at schema version **43**. An installation on 0.5
follows the [0.6.0 upgrade steps](../CHANGELOG.md#060--2026-10-02).

## 0.6.0 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43**, Ruby **3.3** or newer, and PostgreSQL **15** or newer.

- The gem needs schema version 43 or later. The SDK compatibility floor is schema version **43**,
  and the final schema version is **52**. The migrations since 0.5.0 only add, so the upgrade is a
  rolling deployment: run `workhorse schema migrate` before any new process starts. The
  [root changelog](../CHANGELOG.md) lists the SQL fixes. Each takes effect when its migration commits, and version 52
  includes them all.
- An installation that runs cold export stops its exporters across migration 0052. That migration
  repairs the export ledger, but it cannot stop an upload already in flight. Upgrade in this order:

  1. Stop every cold exporter, and let each finish its object and manifest uploads.
  2. Keep cold export enabled, so retention keeps waiting for the export.
  3. Run `workhorse schema migrate`.
  4. Restart the exporters after the migration commits.

  An installation that never enabled cold export needs no extra step. The
  [cold export guide](../docs/guides/335-cold-export.md#a-day-is-a-utc-day) explains the repair.

- A handler result PostgreSQL cannot store now fails only its task. jsonb refuses a NUL character
  and an unpaired surrogate. Such a result used to reach the completion statement, whose refusal
  ended `run` and left the task leased. The worker now fails the attempt under the task's retry
  policy with an `ArgumentError`. Its message names the task type and carries no part of the value.
  On the fast tier the other members of a completion batch still complete. A database error during
  completion still ends `run`.
- `Queue#sync_schedules` applies each task type's current contract, read from PostgreSQL, before
  the write. A payload that fails the schema raises `ContractValidationError` and writes nothing. A
  valid definition stores the contract version, its size limits, and its redaction keys.
- Add the `Queue` client: `enqueue` and `enqueue_many` with every client enqueue option,
  cancellation, signal and human wait delivery, queue health, and schedule and contract
  synchronization. `sync_concurrency_policies`, `sync_rate_limit_policies`, and `sync_budgets`
  replace a namespace's definitions, and the list methods read them back.
- Durations, including a `RateLimit` interval, are finite Numeric seconds. The client refuses a
  value outside a protocol bound with `ArgumentError` before it sends any statement.
- Contract schemas are checked against the draft 2020-12 meta-schema. The contract profile rejects
  `pattern` and `patternProperties` at any depth with `ArgumentError`, as every SDK does
  ([ADR 0039](../docs/decisions/0039-use-a-restricted-json-schema-contract-profile.md)). Check a
  string's shape in handler code instead. A `$ref` must point at a subschema, so it cannot reach a
  schema hidden in `default` or `examples`; any other reference raises `ArgumentError` with
  `<path>.$ref must point at a subschema of the contract`, including a pointer that encodes `/` as
  `%2F`.
- **Breaking: a contract version that another SDK's 0.5 release synced with `pattern` or
  `patternProperties` does not compile in this gem.** Upgrade in this order:
  1. Find each contract version that uses either keyword, or a `$ref` that points outside a
     subschema.
  2. Publish a new version without either keyword, and move `currentVersion` to it.
  3. Let tasks that hold the old version finish before you run Ruby workers. A worker checks a
     task's result against the version the task holds. If that version's result schema uses either
     keyword, completing the task fails the attempt with `ArgumentError`, and the task's retry
     policy applies. Each payload was checked at enqueue, so a keyword in the payload schema does
     not affect tasks already queued.
- **Breaking: a contract `$ref` must be `#` or `#/$defs/<name>`, and `$anchor` is no longer
  accepted** ([ADR 0039](../docs/decisions/0039-use-a-restricted-json-schema-contract-profile.md)).
  `<name>` is a key of the root `$defs`. `ArgumentError` names any other reference with
  `<path>.$ref must point at a subschema of the contract`, and also `$defs` below the root, a
  `$defs` name that does not match `^[A-Za-z_][-A-Za-z0-9._]*$`, and `$anchor` at any depth. A
  property named `$anchor` stays valid. Upgrade in this order:
  1. Find each contract version that references anything other than `#` or a root definition, nests
     `$defs`, uses `$anchor`, or names a definition outside that pattern.
  2. Move each referenced or anchored subschema into the root `$defs` and reference it as
     `#/$defs/<name>`. Rename each definition outside the pattern and update the references to it.
     Declare a new contract version, because contract rows are immutable, and move `currentVersion`
     to it.
  3. Let tasks that hold the old version finish before you run Ruby workers. A removed form in a
     task's result schema fails the attempt with `ArgumentError`, and the task's retry policy
     applies.
- Add the executor forms: a `PG::Connection`, a `ConnectionPool`, or any object whose `with`
  yields a connection. `ActiveRecordExecutor` joins the caller's Active Record transaction.
- Add the error hierarchy under `Stablemates::Workhorse::Error`.
- Add the `Admin` operator client: task, timeline, checkpoint, progress, and wait inspection, dead
  letter listing and redrive, worker pause, and queue pause, resume, and purge. Every control takes
  an `AdminAudit`.
- Add `Dashboard`, a Rack application that serves the operator dashboard under a Rails `mount` or a
  `Rack::Builder#map`. It answers the dashboard/v1 procedures and serves the bundled browser app.
- `Executor.for` ignores the `Object#with` that ActiveSupport defines, so a plain object is still
  refused.
- Add `Worker`: it claims, heartbeats, completes, fails, and retries tasks over a
  `ConnectionPool`, and runs handlers on a thread pool of `concurrency` threads. A handler receives
  its payload and a `HandlerContext` with the task and a `CancellationToken`. `stop` requests
  shutdown. `run` then drains handlers within `shutdown_grace`, cancels the rest with `:shutdown`,
  and raises `ShutdownIncompleteError` when any handler still runs.
- Add the durable `HandlerContext` calls: `checkpoint`, `sleep`, `sleep_until`, `wait_for_signal`,
  `wait_for_human`, `run_child`, `run_children`, `run_children_all`, `get_progress`, and
  `set_progress`. A call that waits suspends the attempt and releases its lease, and the task
  resumes in the same attempt. A handler that swallows the suspension still suspends, and the
  worker logs `workhorse.handler.signal_swallowed`. After the lease is lost, every durable write
  raises `LeaseLostError`; reads and checkpoint replays still return. A child without a queue runs on the worker's first queue.
- Under Rails, handlers run inside `Rails.application.executor.wrap`. `run` warns when the Active
  Record pool is smaller than `concurrency`.
- `Worker` runs tasks on a fast-tier queue: it probes each queue with `complete_many_and_claim_v1`,
  records one `fast_task_outcome` row per task, and fuses each completion with a refill claim.
  `Worker.new(cohorts:)` splits the slots into dispatch cohorts; without it, the worker keeps one
  below concurrency 8, else `concurrency / 8` from 2 through 8, capped by the pool's spare
  connections. The handler thread pool now allows two threads per slot.
  A fast-tier task's `HandlerContext` raises `FastTierUnsupportedError` for checkpoints,
  progress writes, durable waits, and child tasks before any durable write. That holds for a
  task claimed through `claim_many_v1` after its queue moved to the fast tier.
- `HandlerContext#wait_for_signal`, `wait_for_human`, `run_child`, `run_children`, and
  `run_children_all` validate each step name before the deferred tier read or any write, as
  `checkpoint` and `sleep` do. An invalid name raises `ArgumentError`. A child set is checked for
  its type and size before its names.
- A pooled connection that PostgreSQL dropped is discarded through the pool's
  `discard_current_connection`, so the next statement gets a fresh connection. Before, the pool
  reused the dead connection until the process restarted. An ordinary SQL error keeps the
  connection, and the failed statement is never resent.
- `Worker` measures a result as PostgreSQL does, by the UTF-8 length of its `jsonb` text, before
  it completes the task. A result over the task's limit fails only its own attempt with
  `ValueSizeLimitError`, and the retry policy decides what happens next. The worker no longer stops
  when PostgreSQL refuses an oversized completion. That holds on both tiers and for batch members.
- Add `Worker#handle_batch` with `max_size:` and `linger:` in seconds. Once the worker stops, a
  lingering batch runs as soon as every task it claimed has arrived.
- Change the `handle_batch` block from `|payloads, context|` to `|items|`. Each `BatchHandlerItem`
  holds a member's `payload` and its own `BatchHandlerContext` with `task`, `cancellation`,
  `get_checkpoint`, `checkpoint`, `get_progress`, and `set_progress`. The batch-wide `tasks` and
  shared `cancellation` are gone. Each write is fenced on its member's lease, and a member's
  checkpoint replays whatever batch a retry puts it in. A fast-tier member's `checkpoint` and
  `set_progress` raise `FastTierUnsupportedError` before any durable write.
- Add `HandlerContext#get_checkpoint`.
- `HandlerContext#checkpoint`, `sleep`, and `sleep_until` refuse a name outside 1 to 200
  characters with `ArgumentError` before the block runs or any statement. `get_progress` keeps the
  highest progress revision PostgreSQL acknowledged when `set_progress` calls return out of order.
- The Active Job adapter's `enqueue_all` clears each job's `enqueue_error`, so a job reports only
  the error of the current call.
- Add `run_worker_process`, which stops the worker on `TERM` or `INT` and exits at once on a second
  signal, and `run_worker_processes`, which forks, supervises, and restarts worker processes.
- A `logger` that raises no longer reaches worker lifecycle code. An accepted heartbeat still
  renews the lease, `Worker#stop` still wakes the dispatcher, and a second signal still exits the
  process. The first failure of each logger is written to standard error.
- Add the Active Job adapter, selected with `config.active_job.queue_adapter =
  :stablemates_workhorse`. It requires Active Job 8.0 or later. A default job runs under the
  `active_job` task type. A typed job declares its task type with `workhorse_options` and carries
  one JSON `Hash`, so another SDK can enqueue or run it. `Stablemates::Workhorse::ActiveJob.handle`
  registers both formats on a `Worker`.
- Workers built on one pool share one notification listener connection, as they share the
  heartbeat connection. Each worker is woken only for its own queues, and the listener stops when
  the last worker on the pool stops.
- `EnqueueResult#reason` says why a debounced enqueue was `:non_replaceable`:
  `:incompatible_key_mode`, `:not_pending`, or `:window_elapsed_pending`. It is `nil` for every other
  outcome.
