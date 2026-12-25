# Changelog

This changelog covers 10 published packages on npm. They are versioned in lockstep and released
from one tag:
`@stablemates/workhorse`, `@stablemates/workhorse-drizzle`, `@stablemates/workhorse-prisma`, `@stablemates/workhorse-typeorm`,
`@stablemates/workhorse-kysely`, `@stablemates/workhorse-knex`, `@stablemates/workhorse-otel`, `@stablemates/workhorse-dashboard`,
`@stablemates/workhorse-dashboard-server`, and `@stablemates/workhorse-dashboard-contract`. The Python distribution, Go module, Rust crate, Ruby
gem, three JVM artifacts, and four .NET packages release from that same commit. Their notes live in
[`python/CHANGELOG.md`](python/CHANGELOG.md), [`go/CHANGELOG.md`](go/CHANGELOG.md),
[`rust/CHANGELOG.md`](rust/CHANGELOG.md), [`ruby/CHANGELOG.md`](ruby/CHANGELOG.md),
[`jvm/CHANGELOG.md`](jvm/CHANGELOG.md), and [`dotnet/CHANGELOG.md`](dotnet/CHANGELOG.md). The .NET
packages are `Workhorse`, `Workhorse.Hosting`, `Workhorse.EntityFrameworkCore`, and
`Workhorse.AspNetCore`. Each entry states its required schema version and upgrade steps.

The supported Node.js and PostgreSQL versions and the schema compatibility guarantees are in
[`docs/compatibility.md`](docs/compatibility.md). The release process is in
[`docs/releasing.md`](docs/releasing.md).

Workhorse follows Semantic Versioning from 1.0.0 for [twelve surfaces](docs/versioning.md#governed-surfaces),
with [breaking changes in the upgrade from 1.3.x](docs/upgrading.md#upgrade-from-13x-to-140).
The 0.x releases were a public beta, and any 0.x minor release could change behaviour. From `0.1.0` the schema upgrades in
place: every release ships ordered, immutable migrations, and inside a major line a migration only
adds. Breaking changes are always listed with upgrade steps.

## Unreleased

### Added

- The queue, worker, and task type filters of the dashboard accept several values on the Tasks page and on the Events
  page. A filter menu reads only the values that contain the text that the operator types.
  Apply migration `0149-select-several-dashboard-filter-values.sql`.

### Fixed

- A full-tier claim could read the same 1,000 ready rows for each task when PostgreSQL statistics reported an empty task table.
  Apply migration `0146-bound-filtered-claim-lookups.sql` to install the fix for all SDKs. The minimum schema stays at 143.
- The dashboard task list could time out when its worker filter selected a worker with no recent task.
  Apply migration `0147-start-worker-task-pages-from-the-worker.sql` to install the fix for all dashboard hosts.
- A search of the dashboard task list could reach the read time bound on a large history. The search now finds a task
  by its type, its queue, its full ID, or the start of its ID, and existing indexes answer it. It no longer matches a text in the middle
  or at the end of an ID. Apply migration `0148-match-a-task-search-to-names-and-ids.sql`.

## 1.5.0 — 2026-12-18

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v143**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.4.2 to 1.5.0

If you restrict grants, pause affected callers before migration. Existing workers also use the new functions.

1. Run `workhorse schema migrate` with the new CLI before deployment.
   Migrations 0141 through 0145 move the schema from version 139 to **144**. SQL protocol 5 does not change.
   Migration 0144 raises the minimum to 143. Complete migration 0145 for the weighted budget fix.
2. Verify [the required grants](docs/upgrading.md#enable-the-new-task-operations) before you resume callers.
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
- **Termination.** An operator can call `Admin.terminateTask`
  even if the task has no handler version. Workhorse ends the task as canceled and rejects later
  writes from the claim. It does not stop the process. Cancellation of active work stays cooperative.

Keep a worker running ticks at read committed to dispatch cleanup.
See [ADR 0147](docs/decisions/0147-keep-durable-operations-with-the-task.md).

### Opt in to versioned TypeScript handlers

Use `Worker.handleVersioned` for an individual handler that needs the new operations.
Its `VersionedHandlerContext` extends `HandlerContext`. Use the same `handlerVersion` at enqueue.
The worker can also claim tasks without a version. Do not use the new operations on those tasks.
Ordinary handlers and batch handlers keep their existing types.

Use `replayVersionedHandler` with `VersionedDurableState` to check the new records offline.
Catch `VersionedHandlerReplayError` separately from `HandlerReplayError`.
The original `replayHandler` rejects the new fields. A replay cannot reserve a start or enqueue cleanup.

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

Requires **schema v134**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Retry missing task group callbacks

A worker tick now retries a failed callback enqueue up to 10 times. The group stays finished.
Workhorse skips each callback that already has a task. A callback can run late, so make any
cleanup action safe to repeat with the callback before you migrate.

Run `workhorse schema migrate` to apply migration 0140
(schema 139). SQL protocol 5 does not change. Earlier failures need an explicit recovery request.
See the [upgrade notes](docs/upgrading.md#upgrade-from-141-to-142).

## 1.4.1 — 2026-12-15

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v134**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Limit activity chart reads

The dashboard can time out when the activity chart covers many tasks or the database keeps a long history.
Run `workhorse schema migrate` to apply migration 0139 (schema 138). The chart now matches outcomes
to recent attempts and task types in the selected period. It still finds older rows when necessary.
The SDK still requires schema 134 and SQL protocol 5.

Before migration, [check the grants for custom dashboard roles](docs/upgrading.md#upgrade-from-140-to-141).
The Go module did not ship at 1.4.0. Version 1.4.1 includes those changes.
If you upgrade the Go module from 1.3.x, also follow the 1.4.0 upgrade steps below.

## 1.4.0 — 2026-12-14

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v134**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.3.x to 1.4.0

**Check grants before migration.** Follow the [upgrade order](docs/upgrading.md#upgrade-from-13x-to-140).
Check the default privileges of the role that creates the objects. If grants are missing, pause affected callers before migration.
Include workers, maintenance processes and both read-only and writable dashboard hosts.
If you grant access by column, check the queue name grants for outcome writers and dashboard readers.

1. Run `workhorse schema migrate` before you start any 1.4.0 process.
   Migrations 0114 through 0138 move the schema from version 112 to **137**.
   Migration 0138 commits batches of up to 5,000 outcomes. If it stops, the schema stays at 136.
   Check for invalid indexes before you retry. The migration skips completed batches.
   The SDK requires at least version **134**. SQL protocol 5 does not change.
2. Grant and verify the required table and function privileges as described in the
   [upgrade notes](docs/upgrading.md#function-grants-for-restricted-callers).
3. Resume the affected callers. Then deploy the new processes.

### Fix dashboard counts for rare states

The sidebar and Queues page no longer show failures, cancellations or retries when there are
none. On large installations, each finished count is exact through 1,000 matches. The dashboard
marks estimates with `~` and lower bounds with `≥`. The All tasks count does not count waiting
or retried tasks twice. Apply migrations 0137 and 0138. If you restrict `EXECUTE`, check the three new
[dashboard grants](docs/upgrading.md#function-grants-for-restricted-callers) before migration.

**Breaking change for TypeScript callers.** A [compatibility exception](docs/versioning.md) covers this change for 1.4.0 only.
In `@stablemates/workhorse-dashboard-server/wire`, `DashboardTaskCounts` can now include a `countAccuracy` object.
It no longer fits `Record<string, number>`. Add `countAccuracy` to exhaustive key maps for
`DashboardTaskCounts` and `DashboardManagedQueueRow`. To read numeric values, iterate over
`dashboardTaskFilters` and read `counts[filter]` instead of treating every value as a number.
In Python, read the named counts instead of all the dictionary values.
In Go, use field names in `DashboardTaskCounts`, `TaskCountsOutput` and `DashboardManagedQueueRow` literals.

### Breaking changes: TypeScript callers and dashboard requests

For 1.4.0 only, the [compatibility exceptions](docs/versioning.md) permit the TypeScript changes below
without a major release and the stricter request checks without introducing `dashboard/v2`.

Four wider unions can stop TypeScript code from compiling. Update exhaustive `Record` maps and `switch` statements, then recompile:

- Add `receive` to `DurableKind` cases.
- Add `handlerVersion` to `EnqueueIdempotencyConflictField` cases.
- Add `conflict` to `DashboardSignalTaskResult['status']` cases, not to the queue's `SendSignalStatus` cases.
- Add `checkpoint_permit_scheduled` and `checkpoint_permit_elapsed` to `DashboardTaskEventType` cases.

The [non-exhaustive log event rule](docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)
applies to `WorkhorseLogEvent`, not to these four unions.

If you implement `HandlerContext`, including in a test double, add `continueAsNew`, `cooldown`, `receiveSignal`,
`runChildIn`, `runChildrenIn` and `runChildrenAllIn`. If you construct result objects, set `BudgetStatus.cooldownUntil`
and `WorkerRegistryEntry.workerName`. Use `null` for no cooldown or no name.

For custom dashboard clients, check the stricter
[request rules](docs/architecture/dashboard.md#request-numbers) before you upgrade.

### Use the TypeScript dashboard in a custom React host

The React package now includes the activity chart styles. Without them, a bundler could not load
the React components. The package also includes the code that writes the statistics export.

### Use the TypeScript dashboard with earlier 1.x releases

The dashboard server, the standalone dashboard and custom React hosts work with `@stablemates/workhorse` 1.0.x through 1.3.x.
Migrate the database with this release before you deploy the dashboard, even if you keep an earlier core.
With those earlier versions, the dashboard returns HTTP 500 for a task type size refusal during redrive or a signal conflict.
It cannot report the source task ID or the original signal delivery.

### Checkpoint forks

Migration 0135 installs schema version 134. All seven SDKs require it because they share the
SQL statements. Only the TypeScript operator client exposes the checkpoint fork methods.
Use `Admin.previewCheckpointFork` before `Admin.forkFromCheckpoint`. The new task keeps the
source handler version and reuses only one verified checkpoint. Redrive does not change.
See [checkpoint fork](docs/architecture/data-model.md#checkpoint-fork) for the limits.

Check the fork operator's grants separately. A preview can succeed even if the operator cannot write the new task.
Verify `INSERT`, `UPDATE` and `SELECT (task_id, queue_name, task_type)` on `workhorse.task_query`.

Workers in all seven SDKs can run the new task. If the handler supplies the same input, it reuses the copied result.
If the input differs, the task fails without a retry. Neither case runs the checkpoint operation or charges its permit budget.

After migration 0135, affected writers need `INSERT` on `workhorse.task_fork_barrier` even on 1.3.x with `EXECUTE` through `PUBLIC`.
Group member and callback writers also need `SELECT (id)` on `workhorse.task`.
Without these grants, a group can finish without its callback. Check for a `callback_failed` event with code `42501`.
A later grant does not retry the callback. Check whether the work is still necessary before you enqueue a replacement.

### Load the first dashboard task page without a full history scan

Run `workhorse schema migrate` to apply migration 0136 (schema 135). The default task list can
use the outcome indexes before it reads task details. The order, filters and cursor format do not
change. The SDK still requires schema 134 and SQL protocol 5.

### Receive signals in order

Use `sendInboxSignal` to send a signal before or during a wait on a full-tier task.
Set a handler version at enqueue. Pass that exact version on every inbox send.
Give `receiveSignal` a stable ID for each signal. A retry returns the same payload
for that ID. A send to a legacy signal wait still requires an open wait.
Migration 0133 adds the inbox. The SDK requires schema version 134 and SQL protocol 5.

### Read task history by attempt

The task drawer and the task page show **Input**, **Latest progress**, **Interim results** and **Outcome** in order.
Expand an empty row for an explanation. Check the accepted enqueue mode under **Input**.

The task drawer and the task page show event times, recorded waits and execution times on one timeline.
For a scheduled retry, the timeline shows the observed time until promotion.
**Waiting for permit** shows how long a checkpoint stays suspended until Workhorse promotes the task for the next permit check.
It excludes the time from promotion to the next claim.
The latest attempt opens by default. Earlier attempts show the failure reason, if recorded, even
when collapsed. **Details** stays at the right of the event when you expand it with the keyboard
or pointer. Each field has its own line, with the label next to the value.

### Run child joins in sequence

Set a handler version on the parent. A parent without one fails on a named join. Each child
can have its own handler version. It does not inherit the version of the parent.

Use `runChildIn`, `runChildrenIn`, and `runChildrenAllIn` for a sequence of named joins.
Pass a join name of 1 to 200 characters first. Each join needs at least one child.
Replay each join in order. The same child name can occur in different joins. A parent can have
at most 100 children in total. Do not change unnamed calls to named calls for a live parent.
`replayHandler` accepts an ordered `childJoins` array. See [child tasks](docs/guides/170-child-tasks.md).

A handler that only calls the earlier methods needs no change.

Set `cancelWithParent` to true for each child that needs a cancellation request from its parent.
A tick delivers the request. Do not change this option on replay.

Migration 0131 adds the new calls at schema version 130. Migration 0132 validates the constraint
at version 131. The SDK requires schema version 134 and SQL protocol 5. Run `workhorse schema migrate`
before you deploy this release.

### Check the TypeScript declarations for `Queue`

TypeScript can now check the declarations in `@stablemates/workhorse` with `skipLibCheck: false`.

### Handler versions

Set `handlerVersion` on a direct enqueue to require an exact version on either tier. Register
`handleVersioned` or use `handleBatch` for a batch. The worker also accepts tasks without a
version. Apply migrations 0126 through 0138 before deployment. The SDK requires schema 134 and
SQL protocol 5. See [the rollout steps](docs/decisions/0139-route-tasks-by-handler-version.md#rollout-and-recovery).

### Breaking change: the SDK generates the worker ID (SM-2138)

1.4.0 makes a one-time exception to SemVer. There is no deprecation period.
Each worker gets a read-only ID at construction, even without registration. Do not parse its suffix.

- Remove the worker ID option or change it to a display name. Rebuild applications that use the
  removed members. Use `workerName` in TypeScript, Java and Kotlin, `worker_name` in Python, Ruby
  and Rust, and `WorkerName` in Go and .NET. Use `workhorse.worker.worker-name` in Spring Boot and
  `Workhorse:Worker:WorkerName` in .NET configuration. Shorten labels to 1 through 256 UTF-8 bytes.
- In Go, use keyed `WorkerRegistryEntry` literals to allow for the new `WorkerName` field.
  In the anonymous structs in `dashboard.DashboardSettingsPage.Workers` and `dashboard.SettingsOutput.Workers`,
  add `WorkerName *string` immediately after `ID` with the tag `json:"workerName,omitempty"`.
  Read the generated ID with `worker.WorkerID()`.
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

### Warn about an empty task table estimate (SM-2139)

`workhorse health` warns on standard error if PostgreSQL records pages but no rows for
`workhorse.task`. A large enqueue can then be slow. The JSON output and exit code stay the same.
See [how to check the plan](docs/architecture/operations.md#planner-statistics-of-an-empty-task-table).
No migration or upgrade step is necessary for this check.

### Inspect task indicators in the dashboard

On **Tasks**, inspect **Indicators** after **Task**, or under the task name on a phone.
The drawer and the separate task page list all known indicators. A current limit does not prove
that the task waits for it. See [Task indicators](docs/architecture/dashboard.md#task-indicators).

Before you migrate, check the [function grants for restricted callers](docs/upgrading.md#function-grants-for-restricted-callers).
Existing dashboard hosts also need `EXECUTE` on `dashboard_initial_enqueue_v1`,
`dashboard_task_feature_hints_v1` and `dashboard_task_live_hints_v1`.

Run `workhorse schema migrate` to apply migration 0129. Schema 128 adds optional `featureHints`
to task rows in `tasks` and `tasksCursor` and to `taskDetail`. It also corrects the existing
`enqueueMode` field in both lists. While the fast tier retains the enqueue record, a throttle
request now shows `throttle` instead of `idempotency`.
The SDK requires schema 134 and SQL protocol 5.

### Explain named budget waits

For a full-tier task that names a budget, the dashboard shows the cost and the current limits
while the task is ready. New `claimed` events record the budget details at claim.
Migration 0125 adds these details. Run `workhorse schema migrate` to apply all steps through 0138.
If you revoke `EXECUTE` from `PUBLIC`, follow the [upgrade steps](docs/upgrading.md#upgrade-order)
for `dashboard_budget_at_capacity_v1`.
The SDK requires schema 134 and SQL protocol 5 for handler versions.

### Charge a named budget before a checkpoint operation

A full-tier handler outside a batch can set `permit: { budget, cost }` in `context.checkpoint`.
The cost is an integer from 1 through 1,000,000. The default is 1. A stored result costs nothing.
If the budget has too few tokens, the task can suspend and resume in the same attempt.

Use the `Pool` that `@stablemates/workhorse` exports. Pass the pool directly to the root queue.
Do not use a queue from `queue.forDatabase` or `adapter.forTransaction`, a `Pool` from another
installation of `pg` or another database client. A custom worker queue must confirm the commit
before it returns a grant.

Batch handlers can still pass `CheckpointOptions` for ordinary checkpoints. TypeScript rejects a
`permit` in a batch options literal, but a shared options variable can contain one. The batch call
then throws `TypeError` before it queries the database. Omit `permit` or use a non-batch handler.

Do not call other checkpoints, waits or child methods from the operation. A crash before the save
can cause another charge. Use the task ID and checkpoint name as the provider idempotency key.
Run `workhorse schema migrate` to apply migration 0124 before you deploy handlers that use permits.
The SDK requires schema version 134 and SQL protocol 5.

### Set the cost of a task for a named budget

On the full tier, set `budgetCost` with `budget` when you enqueue a task. Use an integer from
1 through 1,000,000. Each start needs the full cost in tokens from the named rate bucket only.
Queue and key rates still count starts. Concurrency limits still count tasks.

- An omitted cost and a cost of 1 keep the same idempotency fingerprint. A different cost
  conflicts on `budget`. Redrive copies the name and cost. A dry run and execution both refuse
  the page if a new copy costs more than the current burst.
- Workhorse rejects new work above the configured burst. If you reduce the burst below the cost
  of an existing task, raise it again or cancel the task. An exact enqueue replay still works.
- `TaskSnapshot` shows the name and cost for a task that names a budget. The statistics export
  adds `taskSettings.budgetCost`. `Queue.budgetStatuses` and `Queue.health()` report
  `waitingForTokens` and `aboveBurst`. See [rate limits](docs/guides/250-rate-limits.md#charge-a-different-cost-for-each-start).

Migration 0120 adds the cost and `budget_status_v2`. Migration 0121 validates the new checks.
Migration 0121 installs schema version 120.

### Identify a failed task that blocks redrive (SM-2135)

Migration 0119 moves the schema to version 118.
Run `workhorse schema migrate` before you roll out the new processes.
If a new copy needs a task type above 256 UTF-8 bytes, a dry run and execution both refuse the
page. The SDK reports `NameSizeLimitError`
with the source ID. The dashboard returns 400 `BAD_REQUEST` with that ID for a single redrive,
a page, or a dry run through `previewRedriveDeadLetters`. No copy or event on the page remains.
An unchanged retained request still replays its original target. A dry run also reports a conflict
if the actor or reason changed. The admin CLI names the source of a task type refusal.

If you supply a `run` hook to `createDashboardOperatorControllers`, check `action.dryRun` for
`redriveDeadLetters`. Do not reserve capacity or record a redrive for a preview.

### Request cancellation of a child when the parent is canceled

Set `cancelWithParent` to true on a single child or on each child you select in a set.
By default the child keeps running. A tick delivers the request. A child can finish before
delivery. An active child keeps its lease until it stops or the lease expires.

Migration 0130 adds this policy. The SDK requires schema version 134 and SQL protocol 5.
Run `workhorse schema migrate` before you deploy this release.

### Continue with a new task ID

A single full-tier handler can end with `await context.continueAsNew(payload)`.
The source succeeds with JSON null. The successor keeps the handler version and deadline, but starts without the
source history. See [bounded continuation](docs/architecture/lifecycle.md#bounded-continuation)
for restrictions and cancellation. Migration 0134 adds this option. The SDK requires schema
version 134 and SQL protocol 5. Run `workhorse schema migrate` before rollout.

### Stop refill of a named budget across queues

A full-tier handler or batch member can call `await context.cooldown(budgetName, delayMs)`.
Use 1 through 86,400,000 integer milliseconds. The call returns the time that refill starts again,
or `null` if the budget or rate does not exist. Active tasks continue. A shorter delay cannot
reduce the deadline. `Queue.budgetStatuses` and `Queue.health()` report `cooldownUntil` separately
from `nextEligibleAt`. See [rate limits](docs/guides/250-rate-limits.md#respond-to-a-provider-limit).

Migration 0118 adds `cooldown_v1` at schema version 117.

### The worker checks background routines only on tick passes

The worker records drift for both due loops before the tick. It offers due routines after the tick
and before schedule evaluation. Slow routines can increase schedule lag. If the routine statement
fails, the worker skips schedules for that pass and starts the next routine interval but not the
next tick interval. The worker reads the clock once for the lag of all occurrences that
`fire_due_schedules_v2` returns. No schema change or upgrade step is necessary.

### Breaking: a task type or a worker queue name of more than 256 bytes is an error

A dashboard read had to handle a task type or a worker queue name of any length. Now each write
refuses a name of more than 256 UTF-8 bytes. **This breaks a name that the earlier release
accepted.** A task type of 257 bytes or more, and a worker queue name of 257 bytes or more, the
first or another one, are now errors
([ADR 0133](docs/decisions/0133-limit-task-types-and-worker-queue-names-to-256-bytes-on-write.md)). A name of exactly 256 bytes still works. A non-ASCII character has more
than one byte, so count bytes, not characters.

- Migration 0115 moves the schema to version 114 and changes no stored row. `enqueue_batch_v1`,
  `enqueue_debounce_v1`, `enqueue_throttle_v1`, `sync_schedule_definitions_internal_v1`,
  `sync_contract_definitions_v1`, `register_worker_v1`, and `redrive_v1` refuse a longer name
  with SQLSTATE `P0001`. The new SDK also needs the redrive checks of migration 0119.
- The TypeScript SDK throws `NameSizeLimitError` (a `WorkhorseError`, with `kind`, `actualBytes`,
  and `maxBytes`) before any statement. `enqueue`, `enqueueMany`, task group callbacks and members,
  the queue of a child task, `syncSchedules`, the `contracts` queue option, the default queue of `Queue`, and the
  `queues` of `Worker` throw it. `MAX_TASK_TYPE_BYTES` and `MAX_QUEUE_NAME_BYTES` are 256.
- The task type of a child task is the exception. The SDK does not check it first, so the replay
  of a parent that started before the upgrade still gets its stored child. PostgreSQL refuses a new
  child with a longer task type.
- During the rolling deployment, a process of an earlier release that writes a longer name gets
  the plain database error, not the typed error.
- If a parent can replay a stored child request, keep the old task type for that replay.
  Wait until the parent is terminal before you rename the type. A different type causes a replay
  conflict for a single child or a child set. The [upgrade notes](docs/upgrading.md) show
  how to find these parents and use a different handler for new parents.
- For new tasks, use task types of at most 256 UTF-8 bytes. Check schedule definitions and payload
  contracts too. Apply the same limit to each queue name of a worker. A schedule name does not have
  this limit. The dashboard still reads stored rows with longer names. A new redrive of a failed
  task with a longer task type is an error.

### TypeScript accepts an empty queue name on an enqueue request

Before, PostgreSQL refused the empty name. Now `Queue` treats `queue: ""` as an omitted queue
name, as the other SDKs do (SM-2136). Enqueue requests and schedules use the client default.
A child task uses the queue of its parent. A task that a handler adds to its task group uses
the queue of the member task. This change needs no schema upgrade.

### Breaking: stricter dashboard requests

The dashboard now refuses a number token longer than 1,000 characters after an optional minus sign.
It also refuses a duplicate key in any request object, including a payload. **Requests that the
host accepted before can now give 400 `BAD_REQUEST`.** Use one key per object member and shorter
numbers. The host does not return JSON parser details.

If a caller uses the same signal key with a different payload, `signalTask` now answers 200 instead
of 500. Check for `status: "conflict"` and the original delivery. The queue still throws its conflict
exception. `SignalIdempotencyConflictError.retainedDelivery(error)` gives the original delivery.

### Set a minimum interval between claims

Use `RateLimit.every(intervalMs)` for a queue, a key, or a named budget.
Specify the interval in whole milliseconds. PostgreSQL checks the range at synchronization.
The rate has one token per interval and a burst of one.
A retry needs another token. The interval separates claims, not handler starts or HTTP requests.
No schema change is necessary.

### The activity chart and the task lists use the same worker

Before, a worker filter could hide a task in the activity chart during a retry or a durable wait.
The chart put the task in `unassigned` even when the task lists showed a worker. The chart now
uses the current worker, then the worker of the named wait, then the latest recorded attempt.
Migration 0117 changes only `dashboard_activity_v1`. It moves the schema to version 116.

### A `latest` schedule fires the greatest instant across a daylight-saving gap

A `latest` schedule fires the most recent occurrence that it missed. Before, the lookup took the
first match in reverse wall-clock order. A wall-clock time in a gap resolves with the offset before
the gap, so it can have a later instant than a later wall-clock time. In `Australia/Lord_Howe` on
2026-10-04, `0 0,20,40 2 * * *` gives 15:50Z for 02:20 and 15:40Z for 02:40. A pass at 15:45Z fired
15:40Z, and a pass at 17:00Z fired nothing, so 15:50Z never fired.

Now `cron_occurrences_v1` without a position returns the greatest instant at or before `now`, and
the pass at 17:00Z fires 15:50Z. The `skip` policy reads the newest skipped occurrence with the same
lookup. Migration 0116 moves the schema to version 115 and changes only that function body.

### A withdrawn claim and a fused completion that gets `P1007` leave their spans unmarked

If the heartbeat connection closes the claim gate after a worker claim took its connection, the
claim sends no statement. `Queue.claim`, `Queue.claimMany`, and `Queue.claimFast` then end the
`workhorse.claim` span without the error status. The caller still gets `HeartbeatGateClosedError`.

If PostgreSQL refuses a fused completion with `P1007`, the worker now uses `complete_v1` even if
the error names another feature or has no detail (SM-2134). The `workhorse.complete` span of the
fused statement ends without the error status. A direct call of `Queue.completeAndClaim` still
rejects with `FastTierUnsupportedError`.

Each other error that leaves one of these spans still sets the error status. The Python, Ruby, JVM,
and .NET workers now mark their spans by the same rule (SM-2117).

### A metrics provider that throws no longer changes a queue or worker result

Before, a value of a counter or a histogram went to the telemetry provider without a guard. A
provider that threw when it made the instrument or took the value then reached the operation. For
example, a throw at `workhorse.worker.heartbeat.failure` rejected the heartbeat round, so the worker
discarded the statuses that PostgreSQL returned, and a cancel request did not settle the attempt. A
throw at `workhorse.worker.heartbeat.round_failure` gave an unhandled promise rejection. A throw at a
maintenance value ended the pass, so `onMaintenance` did not get the phase.

Now `lazyCounter` and `lazyHistogram` discard a value that the provider cannot take, and the
operation keeps its result (SM-2110, SM-2111). Each value has its own guard, so the other
instruments still get their values. This applies to each queue and worker instrument, the enqueue,
claim, completion, failure, heartbeat, maintenance, drift, and schedule instruments included, as in
the Go, Ruby, and JVM SDKs. An instrument that returns a promise that rejects loses its value too,
without an unhandled rejection. A heartbeat round whose error has a getter that throws, such as
`cause`, now gets the failure reason `other`. Before, that error stopped the record of the round.

The gauges of `WorkhorseMetricsObserver` keep no guard: a failed collection still goes to
`onError`. If the provider changes and then fails to make a gauge, the next value now tries to make
the gauge again. Before, the observer could keep the gauge of the earlier provider.

### Export the statistics and settings for your own AI

A user wants an AI to say what to change: rate limits, concurrency, worker slots, timeouts, and
retries. The rolling statistics existed only in the dashboard charts, and the settings were in seven
tables and in worker reports, so no one document held both. The statistics export is that document.
Workhorse supplies the data only. It does not analyze the data and does not apply a change.

- Migration 0114 moves the schema to version 113. It adds `dashboard_stats_export_v1(p_input jsonb)`,
  a `STABLE` read that returns the statistics, the current settings, the source of each setting,
  and a `coverage` section. Each read has a hard row limit or reads a small table, and a hit limit,
  a window past retention, a stopped rollup, or the 15,000,000-byte size budget gives a smaller
  document, not an error.
- The dashboard procedure `statsExport` returns the document in every host. The Settings page has
  a last section, Statistics export, with a dialog that saves a zip with `export.json`, one CSV file
  for each table, and `README.md`, and offers the alias map as a separate download.
- `windowDays` and `pairLimit` are JSON numbers. The function reads each number as the nearest
  double, then truncates it toward zero, clamps it, and lists the change in
  `coverage.inputClamped`. So `1.9999999999999999` and `2` give the same answer in every host.
  Each host reads the two numbers as doubles before SQL runs, as `JSON.parse` does. So
  `1e-20000` reads as 0, and `1e400` is `BAD_REQUEST` in every host.
- `workhorse admin stats-export` writes the same `export.json` with day buckets and longer windows,
  in a read-only transaction with `--timeout-ms`. `--alias-map` writes the alias map to a separate
  regular file.
- `@stablemates/workhorse/stats-export` exports `serializeExport`, the data dictionary, and the CSV
  writer that the CLI and the browser share. `serializeExport` throws `StatsExportTooLargeError`
  when a document is over 16 MiB after every size cut.
- `DashboardClient` makes `statsExport` optional, so a host adapter from an earlier release still
  compiles. Without it, the Settings page shows no Statistics export section.
- Queue, task type, budget, and namespace names are the application's own names by default.
  Application error names are aliases by default, and error messages are off by default.
- The `queues` table has the default retry policy of each queue (`defaultRetryPolicy`, its source,
  and the time of the latest change), so an AI can compare it with the retry policies on the tasks.

### The dashboard host reads each request number as `JSON.parse` does

The dashboard host reads each number of a request as `JSON.parse` reads it in the TypeScript host
([ADR
0132](docs/decisions/0132-read-each-request-number-as-json-parse-reads-it-in-each-dashboard-host.md)).
A token with a fraction or an exponent reads as the nearest double in each field. A declared
integer field accepts an integral double, such as `2.0` or `1e0`, and the host sends it to SQL as an
integer. A number past the double range is `BAD_REQUEST` in each field, also in a signal payload, a
human decision, or a field that the procedure does not declare. The browser app cannot send such a
number, so the dashboard does not change for it.

- A number past the double range in a field that the procedure does not declare, or in a member of
  the request envelope other than `json`, is now `BAD_REQUEST`. Before, the host ignored it.
- A read-only host now refuses a mutation with 403 before it reads the body, as the other hosts
  do. Before, a body that was not JSON got 400.
- The `number-reading` scenario of the dashboard conformance fixtures pins the rule for each host.

### A worker writes its log records to standard output as JSON lines

Before, a worker without a registered telemetry provider discarded its log records. Now it writes
each worker record to standard output, one JSON object on each line, in the format that each
Workhorse SDK writes
([ADR 0131](docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)). To
write no record, set `WORKHORSE_LOG_LEVEL=off`. A process that writes data to standard output and
also runs a worker must set `WORKHORSE_LOG_LEVEL=off` or register a provider.

- `WORKHORSE_LOG_LEVEL` sets the threshold: `debug`, `info`, `warn`, or `off`. The default is
  `info`. The `Worker` constructor now throws `WORKHORSE_LOG_LEVEL must be debug, info, warn, or
  off` for another value, also when a provider is registered.
- A registered telemetry provider still gets each record, and standard output then gets none. A
  record of a `Queue` or `Admin` object that the application calls keeps its route: the provider,
  or nowhere. An override of a `Queue` method takes the records of that method away from standard
  output.
- The worker now calls an override of `Queue.complete` or `Queue.completeAndClaim`. It calls each
  one only on its own completion path. If a fast-tier queue left the fast tier, the fused
  completion falls back to `complete`, also when the application overrides either method.
- An override gets a deeply frozen plain JSON copy of the result that the worker already checked,
  not the object that the handler returned. The copy has the ordinary object and array prototypes,
  and no class or `toJSON` method of the handler object. A `JSON.rawJSON` number or string whose
  decoded value would encode to other text stays a raw token. When the override gives that copy to
  `super`, the queue stores the checked text and does not encode the value again. Thus a `toJSON`
  method of the handler result runs one time only, and a deep result that the worker accepted does
  not fail in `super`. To store another result, give `super` a new value. An assignment to the
  frozen copy throws a `TypeError` in strict code, such as an ES module. That error fails the
  completion write: the attempt stays leased until lease recovery.
- A handler result that holds a literal unpaired surrogate in a `JSON.rawJSON` string token now
  fails the attempt, as an escaped unpaired surrogate already did. Before, the driver sent it as
  U+FFFD, so PostgreSQL stored other text.
- `workhorse.task.completed` is now a debug record in each channel. A successful task gives one
  info record, `workhorse.task.execution_finished`.
- Each task record of a worker now carries `workhorse.queue.name`.
- A failed heartbeat round writes the new warning `workhorse.worker.heartbeat_round_failed`. The
  `WorkhorseLogEvent` union has the new member. A minor release can add a member to this union, so
  do not map it exhaustively.
- A failed reporter callback writes `workhorse.worker.reporter_failed` to one destination, and no
  longer calls `console.error`. The body names the reporter with its shared value, such as
  `Workhorse worker registration_error reporter failed`.
- `runWorkerProcess` writes its own messages, such as `[workhorse] Received SIGTERM`, to standard
  error. Standard output holds only JSON lines.
- On POSIX, Node.js writes to a pipe or a socket asynchronously. A file, a POSIX terminal, and a
  Windows pipe get synchronous writes, which block the event loop. If a reader does not keep up,
  the worker drops each line while the buffer of `process.stdout` holds more than 1,048,576 bytes
  (1 MiB). The buffer can hold 1 MiB, one accepted line, and one drop record. Before the next line
  that it writes, the worker writes one `workhorse.log.records_dropped` warning with the count.

### The dashboard shows the task group name in its own column

Before, the Task groups page of the dashboard showed the name of a group above the short ID, in the
Group column. Now the list has a Name column after the
Group column, and the Group column shows only the short ID. The short ID is now the last eight
characters of the group ID. A group ID is a UUIDv7, so its first eight characters are a time, and
groups that were created at almost the same time had the same short ID. The Name column shows the
name in at most two lines, or a dash when the group has no name. The detail page of a named group
shows "Task group" above the name, and shows the name in at most three lines. The full name and the
full ID show when the pointer is on them.

### A failed settlement gives the handler span the outcome `unknown`

If the first settlement write fails, the TypeScript worker now sets `workhorse.handler.outcome`
to `unknown`. Before, the span had no outcome. If a reconciliation after a `stale` answer fails,
the span now records `unknown` instead of `stale` (SM-2130). A confirmed lost lease stays `stale`.

### An exception event of a span holds only the error type

An error can hold any text, also a value of a task. Before, the `exception` event that
`@stablemates/workhorse-otel` wrote on a Workhorse span also held `exception.message` and
`exception.stacktrace`. Thus a trace backend could get a value of a task, also when the task
redacts its error details. Now the event holds only `exception.type` and `exception.escaped`, which
is always `false`, as in the Python, Ruby, JVM, and .NET SDKs (SM-2116). This change applies to
each Workhorse span that records an error, such as the handler, retry, enqueue, heartbeat, and
schedule synchronization spans.

- `exception.type` is a non-empty string `code` or a number `code` other than `0` and `NaN`, else a
  non-empty string `name`, else `Error`, as before. A `code` of another type, such as an object, is
  no longer converted to text, so such an error gives its `name`. A thrown value that is not an
  `Error` now gives `string`. Before, such an event had no type. A string `code` or `name` goes into
  the event as it is, so do not put a value of a task in them.
- A span that does not record gets no event, and the adapter does not read the error.
- A trace query on `exception.message` or `exception.stacktrace` finds no event on a Workhorse span
  from the bundled adapter. The failure envelope of the attempt keeps the error text, unless the
  task redacts its error details or the write of the failure failed.
- A custom `WorkhorseTelemetryProvider` still gets the error in `recordException`. It decides which
  fields its event holds.

### `workhorse.leases.expired` gets no zero point

Before, a recovery that recovered no lease added zero to `workhorse.leases.expired`. This applied to
`Queue.recoverExpired` and to the `recover` phase of `tick`. A metric reader then exported a point
with the value zero, so the series existed before a lease expired. Now the worker adds only a count
above zero, as the other six SDKs do (SM-2119). A query or an alert that checks if the series exists
gets the same result for each SDK.

## 1.3.0 — 2026-12-10

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v112**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.2.x to 1.3.0

**Migrate the schema before any 1.3.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.3.0 packages. Migration 0113 moves the schema from version
111 to version **112**, and the SDK compatibility floor rises from **110** to **112**, so
`assertSchemaCompatible` refuses a schema below version 112. Migration 0113 adds a nullable column
with no default, so PostgreSQL scans no row. A 1.2.x process keeps working on schema 112, so the
upgrade is a rolling deployment. A clean installation of 1.3.0 installs schema version **112**, from
`sql/releases/0112.sql`.

In Go, a struct literal that sets the fields of `TaskGroupCallbacks` or `TaskGroup` by position no
longer compiles, because each struct has a new `Name` field. Name each field of such a literal.
[The Go upgrade notes](go/CHANGELOG.md#upgrade-from-12x-to-130) give an example.

[The upgrade notes](docs/upgrading.md#upgrade-from-12x-to-130) give each migration and step.

### A task group can have a name

Before, a task group had only a UUID, so an operator could not find a group by what it does. Now
`Queue.createTaskGroup` and `Queue.taskGroup` take `TaskGroupOptions`, which adds an optional `name`
to `TaskGroupCallbacks`. For example, `queue.createTaskGroup({ name: "nightly import 2026-12-09" })`
creates an open group with that name. Code that gives a `TaskGroupCallbacks` value compiles without
a change.

The name is a label for a person. It is not unique, and no call changes it after the create call.
PostgreSQL trims space, tab, line feed, carriage return, form feed, and vertical tab from the start
and the end. The trimmed name must have 1 to 200 characters, or the create call fails with SQLSTATE
`P0001` and creates no group. A name that is not a string throws `TypeError` before the statement.
The SDKs do not trim or check the length of the name, so each SDK rejects the same names.

`TaskGroup.name` holds the name, or `null` for a group that has no name. Each read of a group gives
the name: `getTaskGroup`, `sealTaskGroup`, `findTaskGroup`, the two create calls,
`Admin.getTaskGroup`, `Admin.cancelTaskGroup`, and `ctx.taskGroup.get()` in a handler. The other six
SDKs give the same name in the form of each language. Their changelogs give each call.
[ADR 0095](./docs/decisions/0095-add-task-groups-with-completion-callbacks.md) gives the reasons.

The SDKs now call `create_task_group_v2`, `get_task_group_v2`, `seal_task_group_v2`,
`cancel_task_group_v2`, and `task_group_for_task_v2`. Each new function adds the name. The `_v1`
functions stay in the schema for earlier SDK versions.

### Search the task group list in the dashboard and the CLI

The Task groups page of the dashboard has a search box, and the `q` address parameter holds the
search. The search matches the name or the ID of a group without regard to case, and `*` matches
any text. It uses the rules of the task list search, and it applies together with the state filter.
A search has at most 200 characters, counted before the trim. Each row of the list shows the name of the group above its
short ID, and the detail page of a group shows the name as its title.

`workhorse admin task-groups --search <text>` reads the same search. The table has a `NAME` column,
and `workhorse admin task-group` shows the `name` of the group. With `--json`, the page of
`workhorse admin task-groups` has a `search` field, which is `null` without a search, and each group
has a `name` field. The human output writes each line break, tab, and terminal control character of
a name as a visible escape, for example `\n`. Thus a name stays on one row and cannot send a control
sequence to the terminal. The JSON output keeps the name as it is stored.

The `dashboard/v1` contract adds the `search` input of `taskGroups`, the `search` field of
`DashboardTaskGroupsPage`, and the `name` field of `DashboardTaskGroup`.
`dashboard_task_groups_v1` accepts the optional `search` key and keeps its name, because its input
and its result are jsonb.

## 1.2.0 — 2026-12-08

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v110**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.1.x to 1.2.0

**Migrate the schema before any 1.2.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.2.0 packages. Migrations 0111 and 0112 move the schema from
version 109 to version **111**, and the SDK compatibility floor rises from **109** to **110**, so
`assertSchemaCompatible` refuses a schema below version 110. Migration 0112 validates the new check
constraint of `queue_control` under `SHARE UPDATE EXCLUSIVE`, so reads and writes of the table
continue. A 1.1.x process keeps working on schema 111, so the upgrade is a rolling deployment. A
clean installation of 1.2.0 installs schema version **111**, from `sql/releases/0111.sql`.

[The upgrade notes](docs/upgrading.md#upgrade-from-11x-to-120) give each migration and step.

### Python, Go, and Rust install and migrate the schema without Node.js

The Python package, the Go module, and the Rust crate now have a `workhorse-schema` command. Its
`install` and `migrate` give the report lines, refusals, and exit codes of `workhorse schema install`
and `workhorse schema migrate`, and they send the steps of the same schema plan
([ADR 0128](./docs/decisions/0128-drive-sdk-schema-runners-from-a-pre-rendered-schema-plan.md)).
`workhorse schema status` and `workhorse schema contract` stay in this package.
[`python/CHANGELOG.md`](python/CHANGELOG.md), [`go/CHANGELOG.md`](go/CHANGELOG.md), and
[`rust/CHANGELOG.md`](rust/CHANGELOG.md) give each command.

### The CLI repeats less of its input in errors

- The dashboard warning for `--allow-mutations` names the `--actor` value only when it looks like a
  name, such as `ops@example.com`. Other text, for example a database URL passed by mistake, is
  named as "the --actor value".
- An invalid trusted proxy entry, from `--trusted-proxy` or `WORKHORSE_DASHBOARD_TRUSTED_PROXIES`,
  is named by its position in the list, not by its text.
- An error that PostgreSQL sends after the connection opens keeps its text, but the CLI and the TUI
  replace each whole database URL the command uses, also a dashboard workspace URL, with
  `[database URL]`. A password alone in that text stays, because a password is often an ordinary
  word, and replacing every copy of it would garble the message. The first line of a failed
  migration step is the CLI's own sentence and stays as it is.
- `workhorse admin` commands that take a task or group id accept every UUID spelling that
  PostgreSQL accepts again, such as upper case, braces, or no hyphens. 1.1.0 accepted them, and an
  earlier change in this release refused them before the query. The CLI sends the canonical form,
  so a timeline cursor built from the id works for the next page.

### The worker warns about a late heartbeat renewal

A worker container can get too little CPU, for example during a deploy. Then its heartbeat rounds
run late, and a lease can expire while its task still runs. Before this change, the operator saw
the problem only in the `lease_expired` attempts. A renewal that PostgreSQL accepted late left no
record (SM-2103).

Now the TypeScript worker and the workers of the other six SDKs report a late renewal. A renewal is
late when PostgreSQL accepts it and the local lease window before it had less than one heartbeat
interval (`heartbeatMs`) left when the answer arrived. For each heartbeat round with a late renewal,
the worker writes one warning, `workhorse.worker.heartbeat_late`. The record carries
`workhorse.worker.id`, `workhorse.task.count`, the smallest remaining time in
`workhorse.heartbeat.margin_ms`, and the threshold in `workhorse.heartbeat.interval_ms`.

The worker also counts each late renewal in the new counter
`workhorse.worker.heartbeat.late_renewal`, with the unit `{renewal}` and no attributes. The worker
measures both times on its monotonic clock. Every SDK uses the same names and the same rule. The new
log event and the new instrument are additions.

### Set a default retry policy for a queue

Before, each task carried its own retry policy, and a task without one used the default of each
path. Now `Admin.setQueueRetryPolicy(queueName, policy, audit)` sets a default retry policy for a
queue, and `Admin.getQueueRetryPolicy(queueName)` reads it. An enqueue copies the default into each
task of the queue that has no retry policy of its own. A later change of the default does not change
a task that Workhorse accepted before it. A `null` policy clears the default. An empty queue name is
rejected before the statement.

Run the setter in its own transaction, as each queue administration call. A transaction that
composes it with another queue administration call or with an enqueue can end with SQLSTATE
`40P01`.

### The retry after an execution timeout does not change

A task without a retry policy still retries at once after an execution timeout, and the new attempt
can run while the handler of the timed-out attempt still runs. To delay that retry, give the task a
retry policy, or set a default retry policy for its queue. The dashboard names this retry in the
history of the task.
[ADR 0130](./docs/decisions/0130-add-a-default-retry-policy-for-each-queue.md)
gives the reasons.

### The dashboard shows the pointer cursor and wraps the task history

Buttons, links, and other clickable dashboard controls show the pointer cursor again. On a narrow
screen, a row of the task history wraps its summary and shows the full text, which a desktop shows
in the hover title. This includes the explanation of a retry after an execution timeout. Both
changes are in the shared dashboard bundle, so every SDK host that embeds it gets them.

### The GitHub release attests `schema.sql`

The GitHub release of each version attaches `schema.sql.sigstore.json`, the provenance attestation
of its `schema.sql`. Verify the file with
`gh attestation verify schema.sql --repo stablemates/workhorse`.

### `installSchema` ends the transaction of a failed install script

An application calls `installSchema` with a dedicated `pg.Client` whose session is read-only. The
install script starts a transaction, and its first statement that writes fails with SQLSTATE 25006.
Before, the client stayed in the aborted transaction, and each later query failed with 25P02. Now
`installSchema` sends `ROLLBACK` after a failed install script, and then it throws the original
error unchanged. Thus the client is usable again.

### `workhorse schema migrate` reports the run that it did

Two deployments run `workhorse schema migrate` on a schema at version 109 at the same time. The
first run migrates the schema to version 111. The second run read the version before its
migration started, so it reported "Migrated Workhorse schema v109 to v111.", although it applied
no step. The command now reports from the version that the migration itself reads before its first
step. Thus the second run reports "Workhorse schema v111 is already current."

The check of the PostgreSQL version now calls `pg_catalog.current_setting`. Thus a function of
the same name in another schema of the `search_path` cannot change the result of the check.

### The `workhorse` CLI keeps the text of the database URL out of its messages

A database URL can hold a password, and the output of the CLI often goes to a deployment log. An
operator runs `workhorse schema migrate` with a URL whose host is an IPv6 link-local address with a
zone, for example `fe80::1%2`. Before, the error copied the zone, and a malformed URL can put the
password in the place of the zone. The messages of the CLI now follow the rules of the native
schema runners:

- The sentence for an unreachable server names only a numeric IP address and the port. It names no
  IPv6 zone, no host name, and no Unix socket path. A socket error can have a code that no rule
  names, for example `ECONNABORTED`, or `EINVAL` for a socket path that is too long. Such an error
  gets the same sentence, also after the connection opens.
- A usage error never repeats the value of an argument or of an option. For example,
  `workhorse schema "postgresql://…"` now prints
  `Unknown schema command. Use "workhorse schema --help" for the commands.` An unexpected argument
  is named `argument`. The usage line has no terminal control characters.
- If PostgreSQL refuses a new connection, the CLI prints a fixed reason for SQLSTATE 28P01, 28000,
  3D000, and 57P03. Another failure of the connection attempt can have no SQLSTATE, or a code that
  is not a SQLSTATE. For each such failure, the CLI prints a fixed sentence such as
  `PostgreSQL refused the connection.` A server or a proxy can quote the password in its startup
  text, so the CLI does not print that text. An error after the connection opens keeps its server
  text, without terminal control characters.
- A proxy can also send a SQLSTATE of Workhorse at connection startup, for example P1007 or P1006,
  with the password in its DETAIL. The library does not turn such an error into an error of
  Workhorse, such as `FastTierUnsupportedError`. Thus `admin set-tier`, `admin purge`, and
  `admin redrive` print the fixed sentence for a refused connection, and no field of the DETAIL.
- These rules apply to the pools that the CLI makes for `schema`, `health`, `admin`, `tui`, and
  `dashboard`. The driver can fail to parse the URL of such a pool, or its host can hold a NUL
  character. In each case, the CLI prints a fixed sentence and no stack. A port that is not a
  number no longer stops these commands with no message. A TLS file that cannot be read is not
  named, also when it is removed after the command started.
- `workhorse dashboard` names its `--config` file as "the --config file". Its messages quote no
  text of the file, no workspace name, and no `urlEnv` value. The dashboard does not accept some
  workspace names, for example a URL in `--workspace` that holds `=`. Such a name gets a fixed
  sentence before the dashboard starts.
- The messages of `workhorse admin` do not repeat a value that the operator gave. Thus they quote
  no queue name, worker id, task id, or task group id. They also quote no checkpoint or wait name,
  no purge request id, and no value of `--env`. The `--env` refusal names the database that the
  connection reports, without terminal control characters. A task id must now be a UUID, as a task
  group id already must. The JSON output and the interactive confirmation prompt do not change.
- PostgreSQL casts a task id or a record id of a `workhorse admin` cursor to `uuid`, and a time to
  `timestamptz`. Its cast error quotes the value. The CLI now refuses a task id or a record id that
  is not a UUID before the query. It casts the time in a separate query first. If that cast fails,
  the CLI prints a fixed sentence and not the server text. The CLI accepts a cursor that it printed
  under any `DateStyle`.
- `workhorse worker` gives no path when it cannot import the module of `--config`. The message
  names only a Node.js error code of module loading, for example `ERR_MODULE_NOT_FOUND`. The module
  can throw an error with any code, so the message names no other code. The message for a module
  with no default export also quotes no path.
- These rules cover the pools and the output of the CLI. `workhorse worker` runs the configuration
  module of the operator, with its own pools and logger. The CLI cannot know where an error of that
  code came from. Thus the CLI gives the definition, the pools, and the errors of the module to
  the worker process as they are, as in 1.1.0. The text of such an error is output of the module.
  If the error stops the command, the CLI formats it with the rules of 1.1.0. The last message of
  the CLI has no terminal control characters.

## 1.1.0 — 2026-12-05

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v109**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade from 1.0.x to 1.1.0

**Migrate the schema before any 1.1.0 process starts.** Run `workhorse schema migrate` from the
deployment pipeline, then roll out the 1.1.0 packages. Migrations 0108, 0109, and 0110 move the
schema from version 106 to version **109**, and the SDK compatibility floor rises from **99** to
**109**. A 1.1.0 process refuses every mutation on a schema below version 109. A 1.0.x process keeps
working on schema 109, because `claim_many_v1` and `complete_many_and_claim_v1` stay and claim every
type, so the upgrade is a rolling deployment. A clean installation of 1.1.0 installs schema version
**109**, from `sql/releases/0109.sql`.

[The upgrade notes](docs/upgrading.md#upgrade-from-10x-to-110) give each migration and step.

### A worker claims only the task types that it has handlers for

Before, a claim took the ready tasks of every type. A higher-priority task without a handler thus
came first in each claim, and the worker released it each time. The lower-priority tasks that the
worker could run waited behind it (SM-2085).

- Migration 0110 adds `claim_many_v2`, `complete_many_and_claim_v2`, `claim_policy_batch_v2`, and
  `fast_claim_v2` with a `p_task_types` filter. The v1 functions delegate with no filter.
- Every worker in all seven SDKs passes the task types of its registered single and batch handlers
  in each claim. A task of another type stays ready, keeps its attempt, and gets no `claimed` or
  `released` event.
- TypeScript adds `ClaimOptions.taskTypes` and `CompletionClaim.taskTypes` on `Queue` and
  `WorkerQueueApi`.

### Startup grace period before `workhorse.worker.polling_only`

A continuous worker with a notification subscription now waits 5,000 ms for `LISTEN` to connect
before it logs `workhorse.worker.polling_only`. If the listener connects within that window, the
worker logs no warning. If a connected listener drops later, the worker logs the warning at once
for that disconnect. A polling-only worker still logs the warning once after
`workhorse.worker.started` (SM-1835).

### Dashboard Queues page mutation capabilities and server fixes

- The `queues` response of `dashboard/v1` adds `canPause`, `canPurge`, `canSetTier`, and
  `canSetHistory` in all seven hosts. The Queues page disables each control that the host does not
  provide (SM-1610).
- The Node dashboard middleware rejects scheme-relative and backslash-prefixed request targets,
  returns 404 for unmatched owned routes, returns `NOT_FOUND` from `setWorkerPaused` for an unknown
  worker, and accepts uppercase hex in `eventDetail.id` (#1335).
- The dashboard UI clamps legacy page seeks, guards `StoredValue` against stale reads, and fixes
  confirmation modal, filter, and state races (#1335).

### SQL protocol, retention, and TypeScript SDK fixes

- Migration 0108 fixes lock ordering in `add_task_group_members_v1`, `cancel_task_group_v1`,
  `send_signal_v1`/`v2`, and `complete_human_wait_v1`, fixes admission shard borrowing, rejects
  coalescing and dependency options on batch children, sets `jit = off` on
  `dashboard_task_facets_v1`, cleans stale exporting segments on cold export policy updates, samples
  one post-lock timestamp for terminal transitions, and avoids locking `task` `FOR UPDATE` in
  `complete_v1` (#1340).
- Migration 0109 bounds `prune_enqueue_idempotency_v1` reads with `enqueue_key_prune_position`,
  samples `oldest_task_identity_at` in `queue_health_v1`, and stores hold ends that only a shorter
  retention window makes relevant (#1361).
- TypeScript core, ORM, CLI, and OpenTelemetry fixes (#1336): detach `pg-pool` idle error listeners
  on destroyed `LISTEN` clients, keep PostgreSQL's authoritative completion outcome when a local
  lease watchdog races, normalize multi-statement DDL results in Knex and TypeORM, guard error
  inspection against hostile objects, scope admin CLI mutation flags, close pools on CLI failure,
  and short-circuit large `multipleOf` exponents in contract schema validation.
- Dependency updates resolve published npm, Python, Go, Rust, Ruby, JVM, and .NET advisories
  (#1331, #1332, #1357, #1372, #1379).

## 1.0.0 — 2026-11-25

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Node.js **22** or newer, and PostgreSQL **15** or newer.

1.0.0 is the first stable release. It changes the promise of the release, not the code. The npm
packages have no API or behaviour changes in 1.0.0. The only change to the software is a label: the
dashboard of each SDK no longer shows the "Public beta" badge beside the version.

The READMEs no longer carry a release notice. [What SemVer governs](docs/versioning.md) states the
promise of the stable line ([ADR
0127](docs/decisions/0127-remove-the-stability-notice-from-the-readmes.md)).

The peer range of each optional package on `@stablemates/workhorse` is now `>=1.0.0 <2.0.0`, the
major line. Before, it covered one minor line. Thus a 1.x adapter or dashboard installs beside each
1.x core. The package descriptions no longer name the public beta.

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

[The upgrade notes](docs/upgrading.md#upgrade-from-017x-to-100) give each step.

### The public beta label retires, and SemVer governs twelve surfaces

1.0.0 retires the "public beta" label of the 0.x releases, and "stable" replaces it. From 1.0.0,
Semantic Versioning governs twelve surfaces: the SQL protocol and schema, the TypeScript, Python,
Go, Rust, Ruby, Java, Kotlin, and C# APIs, the `workhorse` CLI, the `dashboard/v1` wire contract,
and the OpenTelemetry instrument, span, and attribute names. A minor or patch release of the 1.x
line does not break a governed surface. [What SemVer governs](docs/versioning.md) states what a
breaking change is for each surface. No API is experimental.

The seven lines stay in lockstep. If one line needs a major release, every line publishes that major
([ADR 0106](docs/decisions/0106-keep-the-release-lines-in-lockstep-after-1-0-0.md)).

## 0.17.0 — 2026-11-24

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade from 0.16.x to 0.17.0

**Roll out the new processes. The schema does not change.** 0.17.0 adds no migration. The schema
stays at version **106**, and the SDK compatibility floor stays at **99**. A 0.16.0 database needs
no `workhorse schema migrate`. 0.16 and 0.17 processes can run on one database at the same time, so
the upgrade is a rolling deployment.

**Telemetry changes in every SDK.** In each SDK, 0.17.0 aligns the signals below with the TypeScript
records. Thus an alert or a dashboard that you built on 0.16.0 numbers can move after the upgrade.
Examine each alert and dashboard that reads these signals. Some differences between the SDKs stay,
such as the `error.type` value of each language. [`docs/parity.md`](docs/parity.md) lists them:

- The error status of the `workhorse.handler` span. A refused completion is no longer a handler
  error. A lost lease gives the span no error status and no `exception` event, and the worker writes
  no `workhorse.retry` span, `workhorse.tasks.failed` data point, or
  `workhorse.task.failure_processed` record for it. The span gets the outcome `canceled` only after
  PostgreSQL accepts the acknowledgement.
- `workhorse.tasks.retried`. A retry that an attempt timeout schedules after a refused completion
  now adds one.
- The redrive and cancellation counts. The TypeScript SDK counted `workhorse.tasks.redrive` and
  `workhorse.tasks.cancellation` before. The other six SDKs now count them too, so a chart of all
  processes goes up when they upgrade.
- Log events. `Queue.tick` writes `workhorse.leases.recovered`,
  `workhorse.worker.registration_failed` carries `error.type`, and a handler that throws after a
  suspension writes `workhorse.handler.signal_swallowed`. The other six SDKs now write the
  TypeScript log events, such as the enqueue events at debug. They write
  `workhorse.worker.registered` only when the registration changes. Their changelogs give each
  change.

**The .NET log records use new keys.** This is a breaking change for each query of .NET log records.
Each record of the .NET `Workhorse` package now carries its values under the `workhorse.*` keys of
the TypeScript record and under `error.type`. Before, it carried them under the names of its log
template, such as `WorkerId` and `ErrorType`. A query that reads a template name finds no .NET
record after the upgrade. [`dotnet/CHANGELOG.md`](dotnet/CHANGELOG.md) gives each old and new key. A
query that reads only TypeScript records does not change for this reason.

**Fast-tier dispatch changes for a worker with a concurrency of 5 or more.** ADR 0076 changes two
rules for the worker of each SDK (SM-1833). At a concurrency of 5 or more, the refill batch is 2 or
more. Rule 13: while a plain claim is in flight, a fused completion below the refill batch now
claims the slot of its own task. Before, it claimed 0 tasks, and the worker could stay in plain
claims. Rule 17: a worker with more than one queue skips one fused refill when another queue had no
claim for one fairness interval. The interval is `pollMs`, but at least 250 ms. Thus the number of
plain claims and of fused claims for each completion changes, and a claim rate on a dashboard can
move. A worker with more than one queue now claims from its other queues during a fast-tier backlog.

[The upgrade notes](docs/upgrading.md#upgrade-from-016x-to-0170) give each step.

### A handler that throws after a suspension gets the swallowed signal warning

A handler catches the suspension of a durable call and throws another error. The task still
suspends. The Go, Rust, Ruby, JVM, and .NET workers then warned with
`workhorse.handler.signal_swallowed`, and the TypeScript worker wrote nothing. The worker now
writes the warning in this case too, with the attributes of the return case. The worker compares
the thrown value itself, so an error that holds the suspension in its `cause` also gives the
warning. The record holds no part of the thrown error (SM-2066).

### A worker reaches a task that it can run behind tasks that it cannot run

A worker with one slot claimed a ready task that it had no handler for. It released the task and
waited one poll interval before it claimed again. Each release put the task behind the other ready
tasks, but the worker waited again for each such task. Thus a task behind four such tasks waited
about 20 s with the default poll interval (SM-1905).

The TypeScript worker now claims again at once after a claim that released every task, in
`Worker.run()`. This release run ends at a claim that gets back a task that the run released, at its
tenth claim, or at a claim that returns no task. Then the worker starts the release wait, as before.
All seven SDKs do the same (ADR 0126).

- A worker that has no handler for its only ready task now releases that task at most twice in each
  poll interval, not once. With one slot, the second claim gets the task back and ends the run.
- `runOnce()` does not change.
- A task without a handler at a higher priority still keeps the worker from the lower-priority
  tasks, because the release keeps the priority. SM-2085 records the schema change for this case.
- The shared runtime fixture
  `a-listening-worker-claims-a-task-it-cannot-run-at-most-twice-in-each-poll-interval` replaces
  `a-listening-worker-claims-a-released-task-again-only-after-its-poll-interval`. The new fixture
  `a-listening-worker-claims-past-the-tasks-it-cannot-run-before-it-waits` pins the run limit.

### A busy fast-tier queue no longer keeps a worker from its other queues

A worker can serve several queues. On the fast tier, a completion claims the next task of its own
queue in the same statement. While one fast-tier queue had a backlog, its completions refilled every
slot. Thus the worker did not claim from its other queues until the backlog ended.

Now a worker with more than one queue records when it last asked each queue for tasks. If another
queue had no claim for one fairness interval, the next fast-tier completion claims no task. Its slot
becomes free, and the next claim continues the queue rotation. The fairness interval is `pollMs`,
but at least 250 ms. A worker with one queue does not skip a refill. ADR 0076 rule 17 records the
rule for every SDK (SM-1676, SM-1833).

A plain claim in flight also no longer makes a fused completion claim no task. Before, at a
concurrency of 5 or more, a completion below the refill batch claimed with limit 0 while a plain
claim for its cohort was in flight. Its slot then waited for the next plain claim. After one free
slot, for example from a failed task, the worker could stay in plain claims. Now the completion
always refills the slot of its own task. The runtime fixtures
`a-fused-refill-gives-the-other-queues-a-claim` and
`a-fairness-skip-costs-few-plain-claims-at-a-refill-batch-above-one` pin both rules. The change
needs no migration.

### A refused completion is not a handler error

PostgreSQL refuses a `complete_v1` call, for example because the lease expired or a deadline is
due. The TypeScript worker then called `acknowledge_cancel_v1` and sent the refusal to `fail_v1` as
a handler error, with the text `Completion rejected because the lease is stale or expired`. Thus
the `workhorse.handler` span got the error status and an `exception` event, also for a lost lease.
The worker also wrote a `workhorse.retry` span, a `workhorse.tasks.failed` data point, and a
`workhorse.task.failure_processed` record for that call.

Now the TypeScript worker reconciles a refused completion as the Python, Ruby, JVM, and .NET workers
do. It calls `expire_owned_telemetry_v1`, and it calls `acknowledge_cancel_v1` only for a
`cancel_requested` answer or for a cancellation that a heartbeat delivered. It sends nothing to
`fail_v1`. The handler outcome is `deadline_exceeded`, `timeout`, `canceled`, or `lease_lost`, and a
lost lease gives the span no error status. A retry that an attempt timeout schedules now also adds
one to `workhorse.tasks.retried`. After the shutdown abort, a failed reconciliation request now
writes `workhorse.worker.shutdown_settlement_failed`, as a failed completion does.

After a refused completion, `fail_v1` could not apply the handler error or its retry delay. It
answered `stale` or `cancel_requested`, or it settled a due deadline or attempt timeout through
`expire_owned_v1`. Thus the retry policy and the state of each cause do not change. Only a race can
now give a different state, or the same state at a different time. These are examples:

- The local lease window of the worker closed, but PostgreSQL still holds the lease and a deadline
  or attempt timeout is due. The worker now settles that cause at once, as the Python, Go, and Rust
  workers do. Before, lease recovery settled the task later.
- A cancellation request arrives while the worker reconciles a due attempt timeout or deadline.
  The worker asks `expire_owned_v1` first, so the expiry can win, as in Python, Ruby, the JVM, and
  .NET. Before, the cancellation could win.
- A cancellation request is pending when `complete_v1` refuses, and no heartbeat delivered it. The
  worker now sends `acknowledge_cancel_v1` after the `expire_owned_v1` answer. If the lease expires between the two
  calls, PostgreSQL refuses the acknowledgement, and lease recovery settles the cancellation. Before,
  the first call was the acknowledgement.

### A late cancellation after a refused completion reports a lost lease

PostgreSQL refuses a completion, and the worker reconciles. A heartbeat round delivered a
cancellation after the handler returned, and PostgreSQL then refuses its `acknowledge_cancel_v1`
call. The TypeScript worker sent the acknowledgement two times and reported no outcome:
`workhorse.handler.duration` recorded `unknown`, `workhorse.handler.executions` did not count the
attempt, and the worker wrote no `workhorse.task.execution_finished` record. During the
reconciliation, the refusal proves that the lease is lost. In this sequence, the worker now sends
the acknowledgement one time and reports `lease_lost`, as each other reconciliation does. The span
outcome stays `stale`. When a heartbeat delivers a cancellation while the handler runs, a refused
acknowledgement still has no outcome.

### The handler span says canceled only after an accepted acknowledgement

A heartbeat delivers a cancellation, and PostgreSQL refuses the `acknowledge_cancel_v1` call. The
worker settled nothing, and lease recovery settles the task later. The TypeScript worker still gave
the `workhorse.handler` span the outcome `canceled`, while `workhorse.handler.duration` recorded
`unknown`. The span now gets `canceled` only after PostgreSQL accepts the acknowledgement. A refused
acknowledgement gives the span the outcome `stale`, as a refused acknowledgement after `fail_v1` or
`release_owned_v1` does. The handler metrics do not change.

### A logger failure no longer changes an operation result

A log record observes an operation, so it must not change the operation. Before this change, a
telemetry provider whose `emitLog` threw replaced the result of the operation with that error. For
example, `Admin.purgeQueue` committed the purge and then rejected. `emitLog` now stops the error, and
the record is lost. The queue, `Admin`, dashboard, and worker operations return their usual result,
and the handler runs.

### The worker logs recovered leases and the error type of a failed registration

A worker log record must be the same in each SDK, so that one alert reads the workers of all seven
SDKs. The TypeScript worker wrote no `workhorse.leases.recovered` record for the leases that its
maintenance tick recovered. Only `Queue.recoverExpired` wrote it.

- `Queue.tick` now writes `workhorse.leases.recovered` at info when the `recover` phase changes
  rows. The record carries `workhorse.recovery.rows_affected`, `workhorse.recovery.expired_leases`,
  and `workhorse.recovery.retried`, as the other six workers write it.
- `workhorse.worker.registration_failed` now also carries `error.type`, the error name. It never
  carries the error message.

## 0.16.0 — 2026-11-22

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema, then roll out the new processes.** Run `workhorse schema migrate`. Migration
0107 moves the schema from version 105 to version **106**. It replaces one function body and changes
no stored rows. The SDK compatibility floor stays at **99**, so a 0.15 process keeps working on
version 106, and the upgrade is a rolling deployment.

[The upgrade notes](docs/upgrading.md#upgrade-from-015x-to-0160) give each step.

### Each task filter loads its own list

When an operator opened one filter on the Tasks page or the Events page, the dashboard read the
values of all four filters in one `taskFacets` call. All the filters showed a spinner, and a slow
list held back the others. `dashboard_task_facets_v1` found the workers of the attempt history
with one index seek for each worker through `dashboard_attempt_history_v1`. That view derives the
fast-tier attempts from `fast_task_outcome` and `fast_task_runtime`, and no index there holds the
worker. Thus each seek read each fast-tier row. On 200,000 fast-tier outcomes of 300 workers the
call took 21 seconds, the 15-second read bound of the host ended it, and no filter showed a value.

- `taskFacets` accepts the optional, nullable input key `facet`: `queues`, `workers`, `taskTypes`,
  or `tags`. With it, the call reads only that list and returns an empty array for each other list.
  Without it, the call returns all four lists as before. The output does not change.
- Each filter menu now reads only its own list when it first opens. A failed list shows its own
  error, and the other lists stay.
- The worker list reads the attempt history through its `worker_id` index, and it reads each
  fast-tier row once. The list keeps each worker that it gave before. The
  1,000-value bound now applies to the full-tier history only, so the list can show more workers. On the same data the full call
  takes 0.17 seconds.

Migration 0107 changes the function body. The schema moves to version 106, and the floor stays 99.
Schema version 105 and earlier ignore `facet`, and the dashboard uses only the list that it asked
for.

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

Requires **schema v99**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema, then roll out the new processes.** Run `workhorse schema migrate`. Migration
0106 moves the schema from version 104 to version **105**. It replaces two function bodies and changes
no stored rows. The SDK compatibility floor stays at **99**, so a 0.14 process keeps working on
version 105, and the upgrade is a rolling deployment.

[The upgrade notes](docs/upgrading.md#upgrade-from-014x-to-0150) give each step.

### A worker process exits with code 0 when every handler stops at the shutdown abort

At the end of the shutdown grace, `runWorkerProcess` aborts the signal of each handler that still
runs and waits 250 ms. It then always exited with code 1. A worker with long tasks thus reported a
failed exit at almost every deploy, also when each handler stopped at the abort and gave its task
back (SM-2073).

The exit code now follows from the drain. After a signal, if the drain completes in the window, the
runner logs at `info` and exits with code 0. If a handler does not stop, the drain fails, or a
worker failure started the shutdown, it logs at `error` and exits with code 1. A second signal keeps
code 130 or 143. The grace-end line moved from `error` to `info`. The Python `run_worker_process`
follows the same rule. ADR 0125 records the decision.

A completion or release write that fails after the shutdown abort now makes `Worker.run()` reject
with that error, after the worker logs `workhorse.worker.shutdown_settlement_failed`. Before, the
worker only logged it. The Ruby, Rust, JVM, and .NET workers already report the error, and the
Python and Go workers now do too. Lease recovery still settles the task.

Upgrade: a supervisor or alert that treats exit code 1 after a deploy as expected sees code 0 for a
clean stop. No configuration changes.

### Cleanup no longer reads the whole key and dependency tables

The key phase and the released-edge phase of terminal cleanup lock their candidate rows through an
index. Each phase then deleted those rows with a join on the key columns. A long-lived session runs
`prune_enqueue_idempotency_v1` and `prune_released_dependencies_v1` with a generic plan. That plan
cannot see the phase limit, so it read the whole `enqueue_idempotency` or `task_dependency` table to
delete one row (issue 1263).

Each phase now keeps the `ctid` of each row that it locks, and the delete finds the rows by `ctid`.
PostgreSQL plans that condition as a TID scan, so the reads grow with the batch, not with the table.
The result does not change. Migration 0106 changes the two function bodies. The schema moves to
version 105, and the floor stays 99.

The weekly CI run on PostgreSQL 15 and 16 failed on a read-count test of these phases. The test used
1,100 and 1,400 kept tasks. At those sizes, a scan of `task_outcome` can cost less than its index.
The test now uses 2,000 and 3,000 kept tasks. It also counts the reads of the two reference tables.

## 0.14.0 — 2026-11-13

There is no 0.13.0. A task queue does not tempt fate.

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v99**, Node.js **22** or newer, and PostgreSQL **15** or newer.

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

[The upgrade notes](docs/upgrading.md#upgrade-from-012x-to-0140) give each step and each change that needs a
change in application code.

### Breaking changes

These changes are not additions. Change the application before you deploy this release:

1. The `Handler` type returns `HandlerResult<TResult>`. Code that calls a `Handler` and reads its
   value can read `undefined`. See "A TypeScript handler can return no value".
2. A payload contract and a result contract validate the stored JSON value, not the object of the
   caller. See "TypeScript checks a stored value before the compatibility query".
3. The SDK refuses a `NaN` or infinite number, a `Map`, and a `Set` in each value that it stores and
   in the options, with a `TypeError`. See "TypeScript refuses a stored value that JSON would
   change".
4. The login `POST` of `@stablemates/workhorse-dashboard-server` refuses a request with no `Origin`
   or another origin. A client that posts the login form itself must send the `Origin` of the
   dashboard. See "A page on another site cannot fill the login throttle of the administrator".

### Behavior changes

These changes can make code that worked on 0.12 act differently:

1. A `stop()` when no worker call is active ends the next `run()` or `runOnce()` call. See "A
   TypeScript stop before a worker call ends the next call".
2. An enqueue refuses a queue name above 256 UTF-8 bytes, and a stored schedule with such a name no
   longer fires. See "Queue purge, tier read, queue name, and claim lease use their locks".
3. At repeatable read or serializable, an enqueue can fail with SQLSTATE `40001` after a tier change,
   and `set_queue_tier_v1` refuses these levels with `0A000`. See "Queue purge, tier read, queue
   name, and claim lease use their locks".
4. Schedule synchronization refuses an enabled schedule with a concurrency key on a fast-tier queue,
   with SQLSTATE `P1007`. See "One failed schedule no longer stops the schedule pass".
5. A signal to a terminal task with no wait of that name answers `stale`, not `not_waiting`. See
   "Three replay answers move to new function versions".
6. The worker cuts a long failure envelope and adds `"truncated": true`. See "A failure envelope has
   a size limit".
7. An oversized checkpoint value and each child limit refusal fail the task at once, with no retry.
   See "An oversized checkpoint value fails the task without a retry" and "Each child limit refusal
   ends the task".
8. Queue health reports the new degraded reasons `maintenance-failing`, `schedule-failing`, and
   `terminal-cleanup-stalled`. Code that switches on reason codes should accept them.

### A Kysely plugin no longer changes the rows that Workhorse reads

An application created its Kysely database with `CamelCasePlugin` and enqueued a task through
`workhorse.forTransaction(transaction)`. The enqueue returned `undefined` and raised no error, and
the task committed. A task read through the adapter returned the payload keys in camel case.

`@stablemates/workhorse-kysely` now runs each Workhorse statement on `withoutPlugins()` of the
executor. That executor uses the same connection and transaction. The caller's database and
transaction keep their plugins for the caller's own queries. `KyselyExecutor` gains the optional
method `withoutPlugins()`, an additive change. Each Kysely release in the peer range `>=0.29 <0.30`
has this method. After a commit or a rollback of a `ControlledTransaction`, the adapter still
refuses a statement, as Kysely does.

### The enqueue page explains errors in a caller's transaction

If PostgreSQL refuses an enqueue in the caller's transaction, it aborts that transaction. A caller
that catches the error in the transaction callback loses its own rows at the commit. The enqueue
page now has the section "Catch an enqueue error outside the transaction". It lists the TypeScript
errors that abort the transaction and the errors that the SDK raises itself. The Drizzle, Prisma,
TypeORM, Kysely, Knex, and Active Job pages and the JDBC, Spring Boot, and .NET sections link to
it.

### Debounce and enqueue decide with the clock after their locks

A debounce request waited on the runtime row of its task, for example behind an open transaction
that enqueued a dependent of that task. If the wait ended after the window, the request returned
`replaced`, but it also wrote a second task that no caller knew. The key then named the second task
in the idempotency mode. `enqueue_debounce_v1` now reads the clock after its last lock. The request
in that case returns `non_replaceable` with `window_elapsed_pending`, and the queue holds one task.
The validation of a replacement now writes no row.

A same-key debounce request could deadlock with `run_task_now_v1` or with a queue purge of its task
(`40P01`). `enqueue_debounce_v1` now locks the runtime row before the key row, as those functions
do. The request waits for the operator action and then continues. If the action deleted the key,
the request gets `accepted` with a new task.
In a batch with more than one debounce member, `enqueue_many_v1` locks the runtime rows of their
tasks in task ID order, the order of a purge.

On a paused or late queue, maintenance deleted the key of a pending debounced task after its window.
The next same-key request then wrote a second pending task. `prune_enqueue_idempotency_v1` now keeps
a debounce key while its task is `ready` or `scheduled`.

`enqueue_batch_v1` read its one timestamp before its tier and prerequisite locks. After a lock
wait, `ready_at` and the key expiry were old, and a same-key request inside the TTL could create a
second task. The batch now reads its timestamp after those locks.

Migration 0093 (`0093-decide-debounce-with-one-clock-and-keep-pending-debounce-keys.sql`) moves the
schema to version 92. It replaces the bodies of `enqueue_batch_v1`, `enqueue_debounce_v1`,
`lock_enqueue_prerequisites_internal_v1`, and `prune_enqueue_idempotency_v1`. It does not raise the
SDK compatibility floor and changes no rows.
Run `workhorse schema migrate`.

### A page on another site cannot fill the login throttle of the administrator

The administrator of a single-admin dashboard opened a page on another site. That page submitted
five login forms with a wrong password. Each form counted as a failure for the address of the
administrator, so the next valid login got `429` until the window ended.

The login `POST` of `@stablemates/workhorse-dashboard-server` now applies `rejectCrossOriginMutation`,
as logout does. The check runs before the server reads the body or reserves a throttle slot. A
request whose `Origin` is absent, malformed, or another origin gets `403` and no cookie. The login
page of the dashboard sends its own `Origin`, so a browser login works as before. A client that
posts the login form itself must send the `Origin` of the dashboard. Behind a TLS proxy, set
`publicOrigin`, as mutations and logout already require.

### The dashboard pages allow inline scripts only with a nonce

The standalone dashboard sent `script-src 'self' 'unsafe-inline'`. If a later component rendered
markup from data, the policy did not stop an injected script.

`createDashboardHost` now makes a nonce for each dashboard page and puts it on each inline script
of the page. The new option `DashboardHostOptions.contentSecurityPolicy` receives that nonce and
returns the `Content-Security-Policy` header of the page. Without the option, the host sends no
policy, as before. `RenderDashboardHtmlOptions.scriptNonce` gives the same nonce to
`renderDashboardHtml`. Both are additive.
`workhorse dashboard` now sends `script-src 'self' 'nonce-…'` on each page and `script-src 'self'`
on every other response. `style-src` keeps `'unsafe-inline'` for the styles that the application
adds. An embedder that copies the policy from the package README must move to the new policy. The
old policy still works.

### A stop after the handler returned no longer releases its failed task

`runWorkerProcess` aborts the handlers at the end of its shutdown grace. If the abort came after a
handler returned, the worker read the abort while it settled the attempt. Thus a failure of the
handler's own, or a result that the task could not store, returned the task to its queue without
an attempt. The worker now records the abort state when the handler returns. A batch member
records it when the batch callback returns. Only a failure after the abort releases the task
(SM-1933, ADR 0117).

### Queue purge, tier read, queue name, and claim lease use their locks

A queue purge locked the runtime rows of its queue, and then read the queue again for the task-row
locks and the deletes. A task that a producer committed during the purge could be deleted after a
worker claimed it. Then the heartbeat returned `stale`, the completion returned `false`, and no row
of the task stayed. Such a task could also make the purge deadlock with a claim (`40P01`). On the
fast tier, a keyed enqueue during the purge could make the purge fail with a foreign key error.
`purge_queue_internal_v1` now deletes and cancels only the tasks that its first lock statement
locked. A task that commits during the purge stays, as a task that commits after the purge does.

An enqueue at repeatable read or serializable read the tier of a queue from the snapshot of its
transaction. After a tier change to the fast tier, it wrote a full-tier task that no claim found.
At these two levels, `lock_queue_tiers_v1` now creates the `queue_control` row of each queue and
locks it `FOR SHARE`. If a tier change committed after the snapshot, the enqueue fails with SQLSTATE
`40001`, and the application retries the transaction. Two first enqueues to one new queue at these
levels can also make one of them fail with `40001`. A read committed enqueue takes no row lock.
`set_queue_tier_v1` now refuses an isolation level other than read committed with SQLSTATE `0A000`.
At these two levels, a task group add waits for a concurrent purge of the same new queue before it
locks a prerequisite, so the two no longer deadlock.

An enqueue now refuses a queue name above 256 UTF-8 bytes with `queue name must contain at most 256
UTF-8 bytes`, before it writes a row. Before, a name of 257 to 7,999 bytes was accepted, and a longer
name failed in `pg_notify` with an error that named no input. An enqueue to a queue name above the
limit now fails, also for a debounce request. Schedule synchronization refuses a new or changed
schedule with such a name. A stored schedule with such a name no longer fires, because each fire
fails in the enqueue. Migration 0095 (SM-1927) keeps that failure from stopping the other
schedules. Change such a schedule as the upgrade notes show. Existing tasks with a longer name
continue to run.

`claim_policy_batch_v1` and `claim_one_v1` computed the lease from a clock sample taken before their
row locks. After a long lock wait, a claim could return a lease that was already over. A claim now
takes the `FOR KEY SHARE` lock on its task rows, which the foreign key check of its claim event
took before, ahead of a second clock sample. The lease, the heartbeat, the attempt timeout, and
the key and budget bucket charges use that sample.

Migration 0094 (`0094-purge-locked-tasks-lock-stale-tiers-and-start-leases-after-locks.sql`) moves
the schema to version 93. It replaces the bodies of `purge_queue_internal_v1`,
`lock_queue_tiers_v1`, `set_queue_tier_v1`, `enqueue_batch_v1`, `enqueue_debounce_v1`,
`sync_schedule_definitions_internal_v1`, `add_task_group_members_v1`, `claim_policy_batch_v1`, and
`claim_one_v1`. It does not
raise the SDK compatibility floor and changes no rows.
Run `workhorse schema migrate`.

### A timer sleep stops the handler after a stale heartbeat

A handler called `context.sleep` or `context.sleepUntil`. PostgreSQL parked the task, but a
heartbeat round answered `stale` before the worker read the `scheduled` answer. The worker then
gave the lease loss to its outcome arbiter, and the sleep returned. Thus the code after the sleep
ran at once, before the wake time. Now each `scheduled` answer stops the handler at the wait,
whatever outcome won while the request was in flight. A `stale` expiry answer and the end of the
local lease window have the same result (SM-1929).

### One failed schedule no longer stops the schedule pass

A worker that offered schedule namespaces evaluated all their schedules in one statement. If one
fire failed in the enqueue, the statement rolled back the fires and the positions of every
schedule, and the TypeScript and Go workers ended their run. For example, a schedule with a
`concurrencyKey` on a queue that an operator moved to the fast tier failed each pass. No schedule
of those namespaces fired, and a `skip` schedule lost the occurrences that became older than the
supported delay. `fire_due_schedules_v2` now runs each schedule in a subtransaction. A failed
schedule keeps its position and stores its error in the new `schedule_definition` columns
`last_error_at`, `last_error_code`, and `last_error_message`. The other schedules fire, and the
worker continues. A later pass that fires the schedule clears the error. An error of SQLSTATE class
`40` or `57` still fails the whole pass (SM-1927, ADR 0118).

`syncSchedules` now refuses an enabled schedule with a `concurrencyKey` on a fast-tier queue, with
the SQLSTATE `P1007` error of the enqueue. The dashboard schedule read returns `lastErrorAt`,
`lastErrorCode`, and `lastErrorMessage` on each application schedule, and
`DashboardScheduleRow` adds the three optional fields. The Schedules page does not show them yet.

`0 12 * * ?`, `0 0 12 * * ?`, and `0 12 ? * ?` matched no day, and their synchronization failed at
the 128-year horizon. If both day fields are wildcards, each day now matches (SM-1947). The schedule
guide now states that an interval schedule in a local timezone fires nothing in the second pass of a
repeated hour (SM-1980). It also states that each fired occurrence holds one advisory lock until the
pass commits, and that 1,000 such locks for one pass is safe with the default lock settings
(SM-1981).

Migration 0095 (`0095-isolate-each-schedule-in-a-pass-and-match-two-wildcard-day-fields.sql`) moves
the schema to version 94. It adds the three nullable columns and replaces the bodies of
`fire_due_schedules_v2`, `sync_schedule_definitions_internal_v1`, `cron_occurrences_v1`,
`dashboard_schedule_definition_v1`, and `dashboard_cron_v1`. It does not raise the SDK
compatibility floor and rewrites no rows. Run `workhorse schema migrate`.

### TypeScript refuses a stored value that JSON would change

A payload `{ amount: NaN }` was stored as `{ "amount": null }`, and the task was accepted. A
handler result `{ ratio: Infinity }` completed its task as `{ "ratio": null }`. A `Map` or a `Set`
was stored as `{}`. Now the TypeScript SDK refuses a `NaN` or infinite number, a `Map`, and a
`Set` at any depth in each value that it stores as JSON. The `TypeError` names the path of the
value and the task type, or the task ID for a signal payload and a human-wait result. The rule
applies to a payload, a handler result, a child payload, a signal payload, a human-wait value, a
checkpoint value, and a progress value. An enqueue fails before the enqueue statement, so no task
with a changed value is stored. On a new `Queue`, the compatibility query can run first. A handler
result fails its attempt under the retry policy. This rejects a value that was accepted before (SM-1930,
SM-1989).

### A TypeScript handler or checkpoint that returns no value stores null

A handler that returned `undefined` failed each attempt, because the result had no JSON text. A
checkpoint operation that returned `undefined` ran its effect, stored nothing, and ran again on
each retry. Both now store JSON `null`, as the other six SDKs do for their "no value".
`HandlerContext.checkpoint` has a new signature for an operation that returns `void`, which returns
`Promise<null>`. A later entry, "A TypeScript handler can return no value", widens the `Handler`
type, so a typed handler with no result needs no `return null`. An `undefined` property of an object and an `undefined` member of an array keep
the JSON rules (SM-1969, ADR 0119).

### A TypeScript worker survives a thrown value that cannot become text

A handler threw a value that is not an `Error`, and the `toString` of that value threw. The
conversion error stopped the worker, `run()` rejected, and the attempt got no failure record. The
worker now records `NonErrorThrown` with a fixed message for such a value and continues (SM-1940).

### A failed release of a task with no handler no longer charges the attempt

A TypeScript worker claimed a task type that it had no handler for, and the release of that task
failed. The worker then failed the attempt through `fail_v1`, with the database error as the
failure. Now the release error ends the pass as a failing `fail_v1` does, and the task keeps its
attempt, as in the other six SDKs (SM-1944).

### A TypeScript stop before a worker call ends the next call

A `stop()` that came before `run()` was forgotten, so the run claimed tasks until a later `stop()`.
A `stop()` before `runOnce()` made that call and each later call return `false` until a `run()`.
Now a `stop()` when no call is active ends the next `run()` or `runOnce()` call at once, with no
claim, and the call after it starts normally. A `stop()` during a call ends only that call
(SM-1970, ADR 0120).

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
and stores the target as sent. A different millisecond still answers `conflict`. The TypeScript
SDK sends a `Date` in milliseconds (SM-1945).

A signal to a task that failed, completed, or was canceled before it declared the wait answered
`not_waiting` and recorded a `signal_rejected` event each time. A sender that tried again had no
end condition, and the events kept the task out of terminal cleanup. The SDK now calls
`send_signal_v2`. For a terminal task with no wait of that name, it answers `stale` and records no
event. A live task that has not reached the wait still answers `not_waiting` (SM-1946).

A task holds one child set. A handler that asked for a second set got `ChildConflictError`, which says
that the handler code changed. The SDK now calls `create_children_v2`, which answers
`limit_exceeded` for a second set in the activation that created or joined the first set. The SDK
raises `ChildLimitExceededError`, and the worker still fails the task with no retry. A changed set
from another activation still raises the conflict error. The other child limit refusals now end the task too, as
a later entry states (SM-1956).

A group callback that failed to enqueue at the finish left only a `callback_failed` event. The
group snapshot now shows the failure on that callback. `TaskGroupCallback` gains the optional `failure`, a `TaskGroupCallbackFailure` with `code`, `message`, and `failedAt`. Retention deletes this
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
Each embedded dashboard host now calls `override_retention_policy_v2`, `revert_retention_policy_v2`,
`override_maintenance_policy_v2`, or `revert_maintenance_policy_v2`. Each records the authenticated
actor, the reason, a preview and a digest of the request ID, and the time for each changed setting
in the new nullable `operator_audit` column of `retention_policy` or `maintenance_policy`. The
`settings` read shows it as `lastChanges.<setting>` of each policy, and the Settings page shows who made
the last change and why. A revert keeps its own entry. `override_*_policy_v1`, `revert_*_policy_v1`,
and each `sync_*_policy_v1` remove the entries of the settings whose value they change, so a setting
never names an actor who did not set its value (SM-1996).

### The dashboard can withhold error stacks and opens each derived record

`redactErrorStacks` of `createDashboardHost` removes the stack of each worker error from task detail, the event feed, and event
detail, also from `details.error` of a `failed` or `retry_scheduled` event. It is off by default.
`dashboard_task_detail_v1`, `dashboard_events_v1`, and `dashboard_event_detail_v1` do the
redaction from the `redactErrorStacks` input key. The host sets the key after it drops the
undeclared input keys, so a request cannot turn the redaction off, and the event search does not
match a withheld stack (SM-1968). The TypeScript host keeps its own `redactErrorStacks` option and its default. It now also sends the key to the three procedures, so its event search does not match a withheld stack. The TypeScript host passes the audit to the `DashboardSettingsController` of the application, as before. The controller of the demo now calls the four audited functions in its operator transaction.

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
worker with a `maintenanceIntervalMs` of 100 ms made the fleet scan every 50 ms. Its ticks held the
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

### `workhorse schema migrate` shows the PostgreSQL cause of a failed step

When a migration step failed, `workhorse schema migrate` printed only that the step failed and was
rolled back, or failed part-way. The PostgreSQL error stayed hidden. Thus the guard of migration 0102
told nobody to drop the invalid index (SM-2005). The command now prints the PostgreSQL message and
SQLSTATE on a `Cause:` line after the first line, and `Detail:` and `Hint:` lines when PostgreSQL
gives them. The first line does not change, so a script that matches it continues to work. The lines
come only from the error of the PostgreSQL driver, and the command adds no connection URL to them. For a SQLSTATE
that starts with 22 or 23, the command withholds each field that can quote the values of a row or an
input, because a task payload can hold a credential. The SQLSTATE still shows.

### `workhorse schema status` reports an invalid Workhorse index

A failed `CREATE INDEX CONCURRENTLY` leaves an invalid index, and no schema check found it
(SM-2033). `workhorse schema status` now lists each index in the `workhorse` schema that PostgreSQL
marks not valid or not ready. The `--json` output has the new field `schema.invalidIndexes`. Each
entry gives the `DROP INDEX CONCURRENTLY` statement and the migration step that builds the index
again. On a healthy database the list is empty, and the text output does not change. An invalid
index does not change the exit code, because this runtime does not refuse the schema.

### Deprecation comments say when an old name can go

The deprecation comments of the renamed names in `@stablemates/workhorse` and
`@stablemates/workhorse-dashboard-server` named 1.0.0 as the end of each name. 1.0.0 removes no name
(ADR 0054). Each comment now says that the name stays through the 1.x line and can go at the first
contract step of the 2.x line. No name and no type changes (SM-2046).

### A TypeScript handler can return no value

A TypeScript handler with no result had to write `return null`, because the `Handler` type required
a value. The worker already stored `null` when a JavaScript handler returned `undefined` (ADR 0119).
Now `worker.handle(type, async () => {})` compiles with no `return null`, and the worker stores the
result `null` (SM-2012). A handler whose result type excludes `null`, such as
`Handler<P, { id: string }>`, must still return its value. The new type `HandlerResult<TResult>`
states this rule.

**Breaking (TypeScript types).** Code that calls a `Handler` and reads its value now reads
`HandlerResult<TResult>`. For a result type that includes `null`, such as the default `Json`, that
value can be `undefined`. Thus a wrapper that returns `await handler(payload, context)` as
`Promise<Json>` no longer compiles. Write `(await handler(payload, context)) ?? null` to get the
value that the worker stores, or give the wrapper the return type `Promise<HandlerResult>`. A
generic wrapper with the result type `R` must return `Promise<HandlerResult<R>>`. A
handler, `Worker.handle`, `replayHandler`, and `HandlerReplayReport` compile as before. This is a
type-level break in a 0.x minor. 1.0.0 narrows nothing, so this release is the last one before
2.0.0 that can make it. `docs/upgrading.md` states the change.

### TypeScript checks a stored value before the compatibility query

A new TypeScript `Queue` sent its schema compatibility query before it checked a payload. If that
query failed, for example because the connection broke, the caller got the database error and not
the `TypeError` that names the path of the value (SM-2011). Now each `Queue` call that stores a JSON
value encodes and checks the value before any statement. This is also before the compatibility query
and a contract read.

The rule applies to an enqueue, a task group create or add with its callbacks, a schedule sync, a
child, a handler result, a signal, a human wait, a checkpoint, and a progress value. It also applies
to the options of an enqueue, a child, or a schedule, the contract definitions of `syncContracts`, a
concurrency policy, a rate limit policy, a budget, a retention override, and a retention preview.
For example, an `executionTimeoutMs` of `NaN` now fails, and before it was stored as no timeout. A
handler result with a NUL character or an unpaired surrogate now also fails before its contract
read.

The call keeps the checked text through the contract check and the write. Thus a `toJSON` method
runs one time for each call, also when a contract mismatch makes the call send its statement again.
The first encode makes a deep copy of the options, so a change that the caller makes to its own
options during the call does not reach the statement. A handler context also checks a progress
value, a child payload, and a human-wait context before it reads the tier of its queue. It gives the
operation a plain copy of the checked value.

A payload contract and a result contract now validate the value of the checked text, which is the
value that PostgreSQL stores. Before, a contract validated the object of the caller. For example, a
`Date` now reaches the contract as its ISO string. A number token reaches the contract as a number
with the same decimal value, and a token that a double cannot hold exactly, such as
`JSON.rawJSON("9007199254740993")`, fails the contract. A value that a contract also refuses, such
as a `NaN` for a `number` field, now fails with the `TypeError` and not with
`TaskContractValidationError`. `docs/upgrading.md` lists each case that changes.

### The TypeScript `Queue` stores the audit of a policy change

`Queue.overrideRetentionPolicy`, `revertRetentionPolicy`, `overrideMaintenancePolicy`, and
`revertMaintenancePolicy` called only the `_v1` functions, which store no audit. Thus a
`DashboardSettingsController` that used `Queue` stored no audit, and the Settings page showed no
last change (SM-2030). Each method now takes the optional second argument `{ audit }`, with
`actor`, `reason`, and `requestId`. With `audit`, the method calls the `_v2` function, which stores
the audit for each changed setting. Without it, the method calls the `_v1` function as before. The
new types are `PolicyChangeAudit` and `PolicyChangeOptions`. The demo settings controller now uses
the option and no SQL of its own.

### An enqueue call takes its locks in one order

An `enqueue_many_v1` batch held a debounce member for task P and a plain member whose prerequisite D
was a dependent of P. If D sorted below P, the batch locked D and then waited for P. A cancel, a
queue purge, or a completion of P that rejected D locked P and then waited for D. PostgreSQL ended
one transaction with SQLSTATE `40P01` (SM-2004). The batch now locks each task that is not blocked
before each blocked task, so it locks P before D, as a resolver does. One case stays. A purge that
waits between D and P in identity order can still end one transaction with `40P01`.

At repeatable read or serializable, an enqueue creates the `queue_control` row of each new queue. A
second transaction that creates the same row waits for the first. A group cancel held a member and
then waited for the new row of a purge of its callback queue. A keyed group add held the new row and
then waited for a key that an enqueue held, while the enqueue waited for the row. One transaction
ended with `40P01` (SM-2006). Outside read committed, each enqueue call now takes its key locks,
then its tier locks, then its row locks. Some cases that span two calls, or that start in a terminal
transition, can still end with `40P01`. The transaction can then run again. A read committed enqueue
takes no new lock and runs no new statement.

A caller at repeatable read or serializable can see one changed answer. A `cancel_task_group_v1` and
a completion of the last member of the same group can run at the same time. Before, the cancel
waited for the member and then failed with SQLSTATE `40001`. Now one of the two transactions can end
with `40P01`. Both answers tell the caller to run the call again. SM-2050 lists the cases that stay
open.

Migration 0103 (`0103-take-enqueue-locks-in-key-tier-row-order.sql`) moves the schema to version 102. It replaces the bodies of `lock_enqueue_prerequisites_internal_v1`, `enqueue_many_v1`,
`add_task_group_members_v1`, and `cancel_task_group_v1`. It does not raise the SDK compatibility
floor and changes no rows. Run `workhorse schema migrate`.

### A failed migration step names the step also for a connection SQLSTATE

A step of `workhorse schema migrate` can fail with a SQLSTATE that starts with 08 or 28, or with
`3D000`. For example, the server ends the session while the step runs (`08006`). The command then
printed only `PostgreSQL refused the connection`. The operator did not see which step failed, or
whether a non-transactional step applied part of its body (SM-2048). The first line now names the
failed step for each SQLSTATE, and the `Cause:` line follows. If a socket error or a closed
connection ends the step, the `Cause:` line gives that reason. A connection that fails before a
step runs still gets its one sentence.

### The dashboard shows a failed group callback, a failed schedule, and an ended signal target

A finished group that failed to enqueue a callback showed that callback with no task and no
reason. In `@stablemates/workhorse-dashboard-server`, the `taskGroupDetail` and `cancelTaskGroup`
answers now add `failure` to such a callback, with `code`, `message`, and `failedAt`.
`DashboardTaskGroupCallback` gains the optional `failure`, and the wire module exports
`DashboardTaskGroupCallbackFailure`. These are additive changes to `dashboard/v1`. The group list
does not carry the key. A schema below version 97 returns no `failure`. The group detail page of
`@stablemates/workhorse-dashboard` shows the failure as text (SM-2027).

Since schema version 94, `dashboard_cron_v1` returns the last schedule pass error of each schedule.
The Schedules page now shows a red `Failed` badge with the relative time in the Last run cell.
The tooltip and the accessible name give the exact time, the SQLSTATE, and the message. A schedule
with no recorded error shows no badge (SM-2007).

A signal to a task that ended with no wait of that name answers `stale`. The task drawer now says
that the task or its wait has ended and that Workhorse did not deliver the signal. The Go, Python,
Rust, Ruby, and JVM dashboard hosts now give the same answer as the TypeScript and .NET hosts
(SM-2026).

### Queue health keeps the end of a hold when an enqueue or a purge meets a locked outcome

An enqueue that reuses an expired key, and a queue purge, save the end of the hold that they
remove. They take the outcome of the held task with `SKIP LOCKED`, so they never wait. When another
transaction held that outcome, for example a redrive, they continued without the write, and health
counted the old task from its windows until cleanup deleted it (SM-2022). They now save the end in
the new table `terminal_hold_end`, whose insert takes no row lock. Health reads the latest end there
too, and the row stays until terminal cleanup deletes the task. Neither statement waits for a lock
that it did not wait for before.

### Queue health counts a fast-tier task from the end of its hold

A fast-tier outcome has no `held_until`, because the cold export writes each `fast_task_outcome`
row whole. When the key phase deleted the expired key of a fast-tier task, or a purge deleted the
target of a fast-tier redrive source, health counted the task from its windows, which can be days
before the key expired (SM-2024). The end of such a hold now goes to `terminal_hold_end`, and health
counts the task from it. The fast cleanup batch deletes those rows with their task. The cold export
rows of `fast_task_outcome` do not change.

### A health poll does not read the same held rows again

Each retention walk of queue health starts at the oldest row and examines at most 1,000 rows. Behind
more rows that a hold keeps on purpose, each poll read those rows again (SM-2021). A poll now stores,
in the new table `terminal_retention_walk_start`, where a run of held rows ends and when the first of
them can become eligible. The next poll starts there until that instant, and a history pass makes
each walk start from the oldest row again. Rows held by an enqueue key, a schedule occurrence, or a
row window can be in the run. A poll writes the table only at read committed, in a writable
transaction, and only when it gets an advisory lock at once, so it waits for no lock and fails on no
write conflict. Another poll stores nothing and reads as before.

### Accept the new `terminal-cleanup-stalled` health reason

Behind more held rows than a walk examines, row lag is null, so no health reason reported a terminal
cleanup that did not run at all (SM-2019). Queue health now reports the degraded reason
`terminal-cleanup-stalled` when terminal cleanup did not complete a pass for longer than
`row_retention_lag_ms` plus `terminal_cleanup_interval_ms` while finished tasks exist. Before a first
completion, it waits until a finished task is past both row windows. With
the defaults, that is 6 h 5 min. A pass completes also when it deletes nothing. The reason reads no
retention walk. Code that switches on reason codes should accept it. The System page of the dashboard
shows it. A dashboard package older than this schema does not show it.

### Terminal cleanup tests each array of its hold code once

The hold code of terminal cleanup tested whether a task was in a batch with `NOT x = ANY(array)`.
Under a generic plan, which a long-lived session uses, PostgreSQL searches the array once for each
row, so the work grew with the square of the batch, while the key phase held its locks (SM-2023).
Each such test now takes one sort or one hash over the batch. This covers the key phase, the
released-edge phase, the occurrence cleanup, both cleanup batches, and the queue purge. Their
results do not change.

Migration 0104 (`0104-keep-each-hold-end-and-start-health-walks-after-held-rows.sql`) moves the
schema to version 103. It adds the tables `terminal_hold_end` and `terminal_retention_walk_start` and
six internal functions, and it replaces the bodies of `save_terminal_hold_ends_internal_v1`,
`terminal_row_due_at_internal_v1`, `queue_health_v1`, `evaluate_queue_health_v1`,
`prune_full_terminal_tasks_internal_v1`, `prune_fast_terminal_tasks_internal_v1`,
`prune_enqueue_idempotency_v1`, `prune_released_dependencies_v1`, `prune_schedule_occurrences_v1`,
`purge_queue_internal_v1`, and `maintain_task_groups_v1`. It rewrites no row and does not raise the
SDK compatibility floor. Run `workhorse schema migrate` (ADR 0122).

### Event detail reads only the history of its task

An operator opened an event on the Events page of a database with many fast-tier tasks. The
dashboard derives the history records of a fast-tier task, and no index holds their identities.
Thus `dashboard_event_detail_v1` read each row of `fast_task_runtime` and `fast_task_outcome` to
find one record, and the read time bound of the host could end the read (SM-2029). The event feed
already returns the task of each record. The page now sends it as the new optional `taskId` key of
`eventDetail`, and keeps it in the address as `eventTask`. With `taskId`, the function reads only
the history rows of that task through an index on `task_id`, and a record of another task is not
found. Without `taskId`, the read finds the record as before, so a host or a page of an earlier
release and an address saved before the upgrade keep working. Migration 0105 changes the function
body. The schema moves to version 104, and the floor stays 99.

### A failed expiry request logs its event while the handler runs

A task reached its deadline or its execution timeout, and the TypeScript worker asked PostgreSQL to
expire the attempt. If that request failed, the worker kept the handler running and asked again,
but it wrote no record. An alert on `workhorse.worker.expiration_request_failed` did not see these
workers. The worker now logs that warning, with `error.type` and the task and worker identity, for
each failed request while the handler runs (SM-2013). The record of a request that fails after the
handler ends does not change. The retry does not change.

## 0.12.0 — 2026-11-07

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0091 and 0092 move the schema from
version 89 to version **91**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.11 process keeps working on version 91, because a
migration inside a major line only adds.

### Behavior changes

These changes can make code that worked on 0.11 act differently:

1. A handler that throws `CancellationRequestedError`, `DeadlineExceededError`, or
   `ExecutionTimeoutError` while no cancellation or expiry is pending now fails its attempt through
   `fail_v1`, with the normal retry delay. Before, it stayed active until its lease expired. See "A
   handler that throws a lifecycle error no longer leaves its task active".
2. At the end of the shutdown grace, `runWorkerProcess` now aborts each active handler. If the
   handler stops in 250 ms, the worker gives its task back, and the task keeps its attempt. See "A
   deploy no longer charges an attempt to a handler that stops at the shutdown abort".
3. The `schema-not-installed` message now names its caller. A caller that compares the message text
   must update that comparison. See "The schema-not-installed message names its caller".

### A handler that throws a lifecycle error no longer leaves its task active

A handler threw its own `CancellationRequestedError`, `DeadlineExceededError`, or
`ExecutionTimeoutError`, but no cancellation or expiry was pending. The TypeScript worker read the
error as the verdict of PostgreSQL and wrote nothing. The task stayed active until its lease
expired. Lease recovery then retried it with a lease-expiry error, and the handler's error was
lost. Now the worker reads only a verdict that PostgreSQL gave. Otherwise `fail_v1` settles the
error as an ordinary handler error, and the attempt history keeps it. A handler that calls
`queue.cancel()` for its own task and then throws `CancellationRequestedError` still closes the
task `canceled`. While the worker settles the attempt, it waits at most 1,000 ms for an expiry
request in flight. If the request fails or gives no answer in that time, the worker logs the new
warning `workhorse.worker.expiration_request_failed`, and `WorkhorseLogEvent` includes it.

### A deploy no longer charges an attempt to a handler that stops at the shutdown abort

At the end of its shutdown grace, `runWorkerProcess` exited the process. Lease recovery then charged
an attempt to each task that still ran, so a task with few attempts could fail only because of
deploys. Now the runner first aborts the signal of each active handler and waits up to 250 ms. If
a handler throws in that window, the worker releases its task through `release_owned_v1`, and the
task keeps its attempt. If a handler returns a value, the worker completes the task. Then the
process exits with code 1, as before. A waiting batch member leaves its batch and is released. Go,
Rust, Ruby, the JVM, and .NET already did this ([ADR
0116](docs/decisions/0116-give-back-a-task-at-the-end-of-the-shutdown-grace-in-every-sdk.md)).

### A full-tier queue no longer makes PostgreSQL log an error at each tier probe

A worker served only full-tier queues. Every 30 seconds, it probed each queue with a fast claim.
PostgreSQL rejected each probe with `queue <name> is not a fast-tier queue` and wrote that error to
its log. Over days, these entries hid the real errors in the log.

Before a probe, the worker now reads the tier of the queue from `queue_control` with one `SELECT`.
It sends the fast claim only to a fast-tier queue. Thus a worker that serves only full-tier queues
makes PostgreSQL write no error during normal operation. A tier change still reaches a running
worker within 30 seconds. The change needs no migration and does not change the SDK compatibility
floor.

### The task detail shows the task group of a member task

An operator opened a member task of a task group in the dashboard task drawer. The drawer showed
nothing about the group, so the operator could not see that the task is a member or go to the
group.

Migration 0091 (`0091-show-the-task-group-in-the-task-detail.sql`) moves the schema to version 90.
It replaces the body of `dashboard_task_detail_v1`, which now returns `group` with `id`,
`position`, and `state` for a member task, and null for another task. The `dashboard/v1` task detail
document gains the optional key `group`, an additive change.

The migration does not raise the SDK compatibility floor and changes no rows. Run
`workhorse schema migrate`.

### The schema-not-installed message names its caller

An application enqueued a task on a database with no Workhorse schema. The `Queue` refused the
call with `SchemaCompatibilityError` and the code `schema-not-installed`. The message told the
application to install the schema "before mounting the dashboard", but that application does not
mount the dashboard.

The message now names the component that refused the call: the `Queue`, the `Admin`, the
`Worker` (`runOnce` and `run`), or the dashboard. Each message tells the reader to run
`workhorse schema install` or `installSchema`. `assertSchemaCompatible` takes the new optional
`{ caller }` argument, of type `SchemaCheckCaller`, and names the application when you do not give
it. The error code stays `schema-not-installed`. A caller that compares the message text must
update that comparison.

### The dashboard task estimate follows the current size of the task table

A deployment had 2,006 tasks, and the last `ANALYZE` stored that count. A bulk enqueue then added
50,000 tasks. Until autoanalyze ran, `dashboard_task_estimate_v1` still returned 2,006. Thus the
sidebar counts and the Queues page took their exact branches, and the sidebar counts read every
task row.

Migration 0092 (`0092-scale-the-dashboard-task-estimate-by-the-table-size.sql`) moves the schema to
version 91. It replaces `dashboard_task_estimate_v1`, which now scales the stored rows per page by
the current number of pages of the task table, as the planner does. If no stored density exists, the
estimate uses a density from the column widths. A stored row count of 0, for example after a
`DELETE` of every task and an `ANALYZE`, also counts as no stored density. The function is now
volatile, because the number of pages can change inside one statement. The migration also replaces
the body of `dashboard_task_counts_v1` to change only a comment.

The migration does not raise the SDK compatibility floor and changes no rows. Run
`workhorse schema migrate`.

## 0.11.0 — 2026-10-28

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0088, 0089, and 0090 move the schema
from version 86 to version **89**. They replace function bodies and change no stored rows. The SDK
compatibility floor stays at **76**. A 0.10 process keeps working on version 89, because a
migration inside a major line only adds.

**Give each worker a pool with a known size of at least 3.** The worker option `sharedHeartbeats`
is removed. See the [breaking change](#breaking-changes) below. Before you upgrade, do these steps:

1. Remove `sharedHeartbeats` from each `Worker` and `createWorker` call.
2. Give the worker's `Queue` a node-postgres `Pool` with `max` set to at least 3.
3. For the Prisma, Kysely, or Knex adapter, give that pool as the adapter option `pool`. For
   Kysely, give the pool that `PostgresDialect` uses.
4. For Drizzle, run the database on such a pool, or give one as `pool`. For TypeORM, set
   `poolSize` to at least 3 and initialize the data source first, or give a pool as `pool`.

### Breaking changes

- **TypeScript:** the worker option `sharedHeartbeats` is removed (SM-1899). Before this change, a
  worker with `sharedHeartbeats: true` sent its heartbeats through the same pool connections as its
  claims and completions. A heartbeat could then wait behind those statements, so a lease could
  expire and a task could run twice. Now every worker on a Workhorse `Queue` reserves a dedicated
  heartbeat connection.

  A worker on a pool with a maximum size below 3, or with no known size, fails when you construct
  it. The error names the size it found, the size it needs, and the next step. A caller that still
  passes `sharedHeartbeats` gets a type error and an error at construction that names the removal.
  A worker on a custom `WorkerQueueApi` is not checked.

- **TypeScript adapters:** `adapter.createWorker()` fails without a usable pool. The error starts
  with the adapter name, for example `Kysely adapter cannot create a worker`. The error
  states the pool step for that adapter. The Drizzle and TypeORM adapters now accept the option
  `pool`. It takes precedence over the pool that the adapter finds in `$client` or
  `driver.master`.

### Behavior changes

These changes can make code that worked on 0.10 act differently:

1. A `maxAttempts` of 0 and an idempotency `ttlMs` of 0 now select the default, and the queue
   refuses a `maxAttempts` above 100 before its statement (SM-1857). See "A zero maxAttempts
   and a zero idempotency TTL select the default".
2. The TypeScript `Queue`, `Admin`, and `Worker.runOnce()` now check the schema before their first
   statement (SM-1864). See "The TypeScript `Queue`, `Admin`, and `runOnce` check the schema".
3. After a lease lapses while a handler runs, a stale failure or release now settles a due
   deadline or attempt timeout at once. The worker reports `deadline_exceeded` or `timeout`, not
   `lease_lost` (SM-1884). See "A stale failure or release after a lapsed lease settles its
   cause".
4. Every SDK removes the heartbeat opt-out (SM-1899, SM-1901, SM-1902). In TypeScript, a worker
   that gives `sharedHeartbeats`, or that runs on a pool below 3 or of unknown size, now fails at
   construction. See "Breaking changes".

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

### The TypeScript `Queue`, `Admin`, and `runOnce` check the schema

**Behavior change.** Before this change, a TypeScript producer on schema version 75 called
`Queue.enqueueManyWithResults`, and the queue sent `enqueue_many_v1` at once. The TypeScript `Queue`
and `Admin` did not run the compatibility check. `Worker.runOnce()` and `Worker.run()` with
`sharedHeartbeats: true` did not run it either. The Go, Python, Ruby, Rust, JVM, and .NET SDKs
refused that schema before the first statement (SM-1864).

Now each `Queue` and each `Admin` runs the check before the first statement of a call. A refusal
throws `SchemaCompatibilityError` with the same codes as `assertSchemaCompatible`. Each instance
keeps the first answer, a success or a refusal, so a later call sends no extra statement. It does
not keep a driver error, so the next call queries again. The call gets that driver error unchanged,
with its SQLSTATE. A method that takes a caller transaction runs the check on that transaction.

`Worker.runOnce()` now runs the check before its first registration, and a refusal rejects it.
`Worker.run()` runs the check in its startup readiness check. 0.11.0 also removes
`sharedHeartbeats`, so every `Worker.run()` on a Workhorse `Queue` runs that check. If a test gives a `Queue` or an `Admin` a fake
database, the fake must now answer the `compatibility_state` statement.

### The worker records a cancellation that refuses a completion

A cancellation request can arrive while a handler runs. Then `complete_v1` refuses the completion,
and the worker acknowledges the cancellation. Before this change, the handler span recorded
`workhorse.handler.outcome=canceled`, but the worker emitted no `workhorse.handler.executions`
point and no `workhorse.task.execution_finished` log. The `workhorse.handler.duration` point
recorded `unknown` (SM-1863).

Now the metrics and the log record `canceled`, as the Go worker does after SM-1811. The outcome
names do not change.

### A stopped worker no longer comes back in the fleet view

A worker refreshes its registration on its own cadence, and it deletes its registry row when it
stops. A periodic refresh can wait for a pooled connection or for the registry lock. If `stop()`
came during that wait, `run()` stopped its wait at the end of the unwind window and deleted the row.
Then the late refresh committed and wrote the row again, with `draining = false`. The fleet view
showed a running worker until `prune_worker_registry_v1` removed the row (SM-1867).

Now the deregistration waits for each registration write in flight, and then deletes the row.
`run()` still stops its wait at the end of the unwind window, so the stop keeps its deadline.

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
the worker settles nothing. After a failed cancellation acknowledgement, the worker emitted no
`workhorse.handler.executions` point and no `workhorse.task.execution_finished` log, and
`workhorse.handler.duration` recorded `unknown`. Now they record `lease_lost`. The handler span
records `stale`. Before this change, it recorded `cancel_requested`.

### The dashboard bundle uses Mantine 9.7.4

Every release line serves the shared dashboard browser bundle. After 0.10.0, a dependency update
moved the dashboard to Mantine 9.7.4 and rebuilt that bundle (SM-1839).
`@stablemates/workhorse-dashboard-server` serves the rebuilt browser assets from `dist/app`. The
other lines carry the rebuilt `read-surface-1.tar.gz`. Its `bundle.json` records the sha256
`a7d61ed1d0433e38a8d227cbcc8f98a0bf668f2d3bb1d47391b1882fd69bf795`.

- `@stablemates/workhorse-dashboard` declares Mantine `^9.7.4`, up from `^9.7.2`.
- `@stablemates/workhorse-dashboard-server` depends on `@orpc/client` and `@orpc/server` at exactly
  `1.16.1`, up from `1.15.7`.

The `dashboard/v1` procedures and the read surface version do not change (SM-1858).

### A zero maxAttempts and a zero idempotency TTL select the default

**Behavior change.** Before this change, `maxAttempts: 0` and an idempotency `ttlMs` of 0 reached
PostgreSQL, and PostgreSQL refused the enqueue. Go, Rust, Ruby, the JVM, and .NET read 0 as the
default. Thus one task definition succeeded in one SDK and failed in another (SM-1857).

Now `Queue.enqueue`, `Queue.enqueueMany`, a child task request, and `Queue.syncSchedules` send 25
attempts for `maxAttempts: 0`. An idempotency `ttlMs` of 0 keeps the key for 86,400,000 ms, the same
as an omitted TTL. ADR 0115 records the rule for all seven SDKs.

The queue now refuses a `maxAttempts` that is not 0 or an integer from 1 through 100 with
`RangeError`. The refusal comes before the statement that writes the task or the schedule. Before
this change, PostgreSQL refused the value.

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

Before this change, a child set and a task group checked the options of each request while they
serialized it. A handler created two children, and the second child had `maxAttempts: 101`. The
queue read the payload contract of the first child, and then it refused the second child. A task
group also ran the compatibility query and read its callback contracts before it checked a
callback. A member add read the membership of its task first (SM-1883).

Now `Queue.createChildren`, `Queue.createChildrenAll`, `Queue.createChild`, `Queue.createTaskGroup`,
`Queue.taskGroup`, `Queue.addToTaskGroup`, `Queue.addToTaskGroupAsMember`, and `Queue.enqueueMany`
check the options of every request before their first statement. A handler's `ctx.runChildren` and
`ctx.runChildrenAll` check every child option before they read the queue tier. A `Queue.taskGroup`
block still runs to its end before the queue checks the options of its tasks. The errors and their
messages do not change. Only their time changes.

## 0.10.0 — 2026-10-26

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, JVM artifacts, and .NET
packages release from one source commit.

Requires **schema v76**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** Run `workhorse schema migrate` before any
process of this release starts, producers too. Migrations 0075 through 0087 move the schema to
version **86**. The SDK compatibility floor rises from 73 to **76**, because every SDK statement
catalogue now names `dashboard_retention_preview_v1` and `deregister_worker_v2`. An updated worker
refuses to start on a schema below version 76. A 0.9 process keeps working on version 86, because a
migration inside a major line only adds.

### `replayHandler` compares stored values without `JSON.parse`

`replayHandler` compares a child request and a human decision context with the stored value. Before
this change, it copied both values with `JSON.stringify` and `JSON.parse`. On an affected Node.js
release, `JSON.parse` can read an escaped object key as a key that an earlier parse made
(nodejs/node#63785). Thus a replay could report a conflict for an equal child request, or miss a
changed one (SM-1592).

`replayHandler` now compares the `JSON.stringify` text of the two values, with the keys of each
object in sorted order. Two values that were equal as JSON are still equal.

The affected releases are Node.js 24.0.0 to 24.22.0 and 26.0.0 to 26.12.0. The database driver
also reads jsonb values with `JSON.parse`, so a worker must run Node.js 22, 24.22.1 or later, or
26.12.1 or later. [Node.js releases with a JSON.parse fault](docs/compatibility.md#nodejs-releases-with-a-jsonparse-fault)
lists the releases. `engines.node` stays `>=22`.

### A failed reporter callback gives a catalogued log record

A reporter callback, such as `onRegistrationError`, can throw. The TypeScript worker wrote that
failure only to the console, and the .NET worker wrote no record (SM-1726). Thus an operator could
not find a broken callback in the logs.

Now every worker emits `workhorse.worker.reporter_failed` for the failure. The record carries
`workhorse.worker.id`, `workhorse.worker.reporter` (`registration_error`, `notification_error`, or
`maintenance`), and `error.type`. It never carries the error message. The bound does not change:
for each callback, the first failure, then at most one in each 60 s.

- The TypeScript worker emits the record at warn through the telemetry provider. The
  `console.error` line keeps its text, and its second argument is now these attributes instead of
  the error.
- The .NET worker logs the record at error through its `ILogger`, with the template values
  `WorkerId`, `Reporter`, `ErrorType`, and `Unreported`.

The new event name and the new attribute are additions.

### The worker refuses `pollMs: 0`

Before this change, `new Worker(queue, { pollMs: 0 })` passed construction, and the worker waited
1 ms after each empty claim (SM-1778). Python, Ruby, the JVM, and .NET refused 0.

Now the constructor throws for `pollMs: 0`. Every SDK accepts an explicit poll interval from 1
through 2,147,483,647 ms (ADR 0112). An unset `pollMs` keeps the default.

Upgrade step: replace `pollMs: 0` with `pollMs: 1`. The wait does not change.

### The embedded dashboard host refuses a cross-origin read

A host application can put a CORS policy in front of `createDashboardHost`. If that policy allowed
credentials, a page on another origin could read the dashboard, task payloads included, with the
operator's cookies (SM-1675). Now the host answers 403 with
`{"error":"A same-origin request is required"}` for a page, an asset, or a read procedure whose
`Origin` header names another origin.

A request without `Origin`, such as a top-level navigation, and a same-origin request still
work. A mutation keeps its own refusal. The change needs no migration.

Upgrade step: if a proxy in front of the host ends TLS, the host must see the scheme that the
browser used. Otherwise the dashboard page's own module scripts carry an `Origin` that does not
match, and the host refuses them.

### The Schedules page shows the last skip of a schedule

A `skip` schedule drops the missed occurrences that are older than its supported delay. Migration
0083 records each skip on the schedule row, but the dashboard did not read the record, so an operator
could see a skip only with SQL (SM-1708).

Migration 0087 (`0087-show-the-last-schedule-skip-on-the-dashboard.sql`) moves the schema to version 86. It appends `last_skipped_at`, `last_skipped_count`, and `last_skipped_through` to
`dashboard_schedule_definition_v1`. `dashboard_cron_v1` returns them as `lastSkippedAt`,
`lastSkippedCount`, and `lastSkippedThrough` on each application schedule. The `dashboard/v1` cron
document gains the three keys, an additive change. The Schedules page shows a `Skipped` badge with
the count and the time of the last skip. Its tooltip also shows the newest skipped occurrence.
Nothing clears the record when later occurrences fire, so the page shows the badge only while the
last skip is less than 24 hours old.

The migration does not raise the SDK compatibility floor and changes no rows. Run
`workhorse schema migrate`. On a schema below 86, the page shows no skip.

### Every worker counts a failed heartbeat round

A heartbeat round can fail before PostgreSQL answers, for example when the connection drops. Only
the TypeScript worker counted such a round. The Go and Rust workers wrote a warning log record, and
the Python, Ruby, JVM, and .NET workers wrote nothing. The operator first saw the problem when
leases expired (SM-1704).

Now every worker counts each failed round once in `workhorse.worker.heartbeat.round_failure`, by
the bounded attribute `workhorse.heartbeat.failure_reason`: `timeout`, `connection`, `database`, or
`other`. Every SDK uses the same names, the same unit `{round}`, and the same rule for the reason.
The TypeScript worker now also reports the `pg-pool` wait limit as `connection`, not `other`.
In the .NET worker, the dedicated heartbeat connection and `SharedHeartbeats` both count a failed
round. A failed round still gives no ownership verdict, so `workhorse.worker.heartbeat.failure` does
not change. The new instrument is an addition in each SDK.

### The TypeScript client measures signal and human wait values as PostgreSQL does

PostgreSQL limits a signal payload, a human wait context, and a human wait result to 65,536 bytes of
`octet_length(value::jsonb::text)`. That text has a space after each `:` and `,`, so it can be
longer than compact JSON. Before this change, the TypeScript client counted the compact JSON. A
value near the limit passed that check, and then PostgreSQL refused the statement with a database
error (SM-1639).

Now `Queue.sendSignal`, `Queue.completeHumanWait`, and `Queue.waitForHuman` measure the canonical
JSONB text before any statement. An oversized value raises `RangeError`. The limit does not change.

### The TypeScript client keeps the scale of a `JSON.rawJSON` number when it measures a value

PostgreSQL keeps the scale of a JSON number in its `jsonb` text, so `0.0` stays `0.0`. The
TypeScript client parsed the JSON again before it measured a value, and each `0.0` became `0`. A
signal payload of 15,000 `JSON.rawJSON("0.0")` values measured 45,000 bytes in the client and 75,000
bytes in PostgreSQL. The client accepted it, and PostgreSQL refused the statement with a database
error (SM-1810).

Now the client measures the JSON text that it sends, token by token. Each number keeps the scale of
its token. This applies to `Queue.sendSignal`, `Queue.completeHumanWait`, `Queue.waitForHuman`, the
payload size check, and the result size check. An oversized value raises `RangeError` or
`TaskValueSizeLimitError` before any statement. The limits do not change.

### The worker warns when a maintenance pass or a claim waits longer than the stop budget

A maintenance pass or a claim can wait for a lock that another session holds. Before this change,
the worker logged nothing while it waited. A test run blocked for about one hour, and no log named
the statement (SM-1785).

Now `Worker` logs `workhorse.worker.statement_slow` once, at warn level, if a maintenance pass or a
claim waits longer than the stop budget. The stop budget is max(`heartbeatMs`, 5 s), the unwind
window of `run()`. The record carries `workhorse.worker.id`, `workhorse.worker.statement`
(`maintenance` or `claim`), and `workhorse.worker.elapsed_ms`. `workhorse.worker.elapsed_ms` is the
wait at the moment of the warning. The statement continues to wait, and no other behavior changes.
The `WorkhorseLogEvent` union gets the new member.

### An execution timeout of 0 enqueues a task with no timeout

**Behavior change.** Before this change, `executionTimeoutMs: 0` reached `enqueue_many_v1`, and
PostgreSQL refused the enqueue. Go, Rust, Ruby, the JVM, and .NET read 0 as no timeout. Thus one
task definition succeeded in one SDK and failed in another (SM-1714).

Now `Queue.enqueue`, `Queue.enqueueMany`, and a child task request send no execution timeout for 0.
The task has no timeout, the same as when the option is omitted. A fraction or a value outside 1
through 31,536,000,000 is still refused. ADR 0114 records the rule for all seven SDKs.

### The .NET ExecutionTimeout refuses a nonzero value that rounds to 0 ms

The .NET queue rounds `EnqueueOptions.ExecutionTimeout` to the nearest millisecond. Before this
change, a positive `TimeSpan` below 0.5 ms rounded to 0, and the task had no timeout (SM-1714).

Now the queue throws `ArgumentException` for a nonzero `TimeSpan` that rounds to 0 ms. `null` and
`TimeSpan.Zero` still set no timeout. ADR 0114 records the rule for all seven SDKs.

### The dashboard logout requires a same-origin request

The built-in single-admin login has a logout path, `{path}/logout`. Before this change, logout did
not check the `Origin` header. Thus a page on a different site could send a `POST` to that path and
end the session (SM-1720). The `SameSite=Strict` cookie made this unlikely in a current browser.

Now logout applies the same Origin check as each dashboard mutation. If the `Origin` is absent,
malformed, or a different origin, logout answers `403` and keeps the session. The dashboard's own
sign-out form is not affected. A script that ends a session must send the dashboard origin in
`Origin`.

### An explicit pollMs keeps its value while the subscription is live

`Worker` takes `pollMs` as its fallback poll interval. Before this change, the worker capped every
wait at 5,000 ms, also an explicit `pollMs` while its `LISTEN` subscription was live. Thus
`pollMs: 30_000` waited about 5 s, and the other six SDKs waited about 30 s (SM-1668).

Now a worker with a live subscription waits the explicit `pollMs` with ±10% jitter. This is a
behavior change for a caller who sets `pollMs` above 5,000: an idle worker claims less often. Without
a live subscription, the backoff still caps the wait at 5,000 ms. ADR 0112 records the order for all
seven SDKs.

### A .NET pool size caps the default cohorts

A pooled `NpgsqlDataSource` reports its `Max Pool Size`. Before this change, the .NET worker did not
use that size when it chose its default cohorts. A worker with `Concurrency = 64` and
`Max Pool Size=4` used 8 cohorts on 2 free connections (SM-1758).

Now the worker caps its default cohorts at `Max Pool Size`, minus 1 for the listener and minus 1
for the heartbeat connection. Thus that worker uses 2 cohorts. `PollingOnly` reserves no listener
connection, and `SharedHeartbeats` reserves no heartbeat connection, as in the other SDKs. With
`Pooling=false`, the size is unknown, so the default is not capped. An explicit `Cohorts` is never
capped.

### The .NET heartbeat round gives each server budget one quarter

PostgreSQL measures `statement_timeout` for each statement and
`idle_in_transaction_session_timeout` for each idle gap of a heartbeat round. The other SDKs set
each budget to one quarter of the time that remains in the round (SM-1633). The .NET worker still
set one half for the statement and one eighth for each idle gap. An idle gap is about one round
trip. Thus, on a slow network, PostgreSQL could end the session of a .NET round. The other SDKs
complete the same round. The .NET worker now sets both budgets to one quarter, at least 1 ms
(SM-1745).

### The .NET SDK refuses a `BigInteger` value

ADR 0107 states that `BigInteger` is not a supported payload type. Before this change, the .NET SDK
wrote a `BigInteger` in a payload, result, checkpoint, wait value, or progress value as an object of
its properties, such as `{"isPowerOfTwo":false,...}`, and reported no error. Now the write fails with
`ArgumentException` at any depth. A `JsonConverter<BigInteger>` that the caller adds to the JSON
options or to a property still writes the value (SM-1746).

### The metrics observer reports maintenance freshness and retention lag

The `workhorse.maintenance.*` counters and histograms record only when a routine runs. If every
worker stops, they record nothing, and an operator cannot alert on a routine that stops (SM-1674).

`WorkhorseMetricsObserver` now records five gauges from database state:
`workhorse.maintenance.routine.age`, `workhorse.maintenance.routine.overdue`,
`workhorse.retention.lag`, `workhorse.retention.lag_budget`, and `workhorse.retention.enabled`. They
use the attributes `workhorse.maintenance.routine` and `workhorse.retention.category`, and give a
fixed 28 series for each database. The observer reads them every `maintenanceIntervalMs`, a new
option with a default of 60,000, because the query calls `queue_health_v1`. `start()` now runs that
query at once, and `collect()` runs it with the queue queries.
[ADR 0110](docs/decisions/0110-export-maintenance-freshness-and-retention-lag-from-the-metrics-observer.md)
records the names. `docs/architecture/telemetry.md` gives alert examples. The change needs no
migration.

### The .NET docs state how a `DateTime` converts to an enqueue time

C# converts a `DateTime` to a `DateTimeOffset` implicitly. If the `Kind` is `Local` or
`Unspecified`, the conversion uses the offset of the host. Thus a `DateTime` with `Kind`
`Unspecified` can give `RunAt` or `Deadline` an instant that the caller does not intend. The XML
docs of `EnqueueOptions.RunAt`, `EnqueueOptions.Deadline`, `HandlerContext.SleepUntilAsync`, and
the six admin time filters now state the rule. The architecture reference also shows how a caller
can make the build report each implicit conversion with `Microsoft.CodeAnalysis.BannedApiAnalyzers`.
The C# governed surface does not change (SM-1722).

### The .NET RetryDelay refuses a delay outside the fail_v1 range

`fail_v1` takes the retry delay as a PostgreSQL `integer`. Before this change, the .NET worker
clamped a `RetryDelay` result to 0 through 2,147,483,647 ms without a record. A negative delay thus
retried the task at once. The worker also rounded a fraction of a millisecond to even (SM-1668).

Now the worker rounds the delay to the nearest millisecond, half up. A negative delay, or one that
rounds above 2,147,483,647 ms, throws `ArgumentOutOfRangeException` before `fail_v1`. The Go, Rust,
Python, and Ruby notes list their changes. ADR 0111 records the rule for all seven SDKs.

### A fast-tier attempt timeout reports its retry

`expire_owned_telemetry_v1` settles a due deadline or attempt timeout for a live worker and returns
`status` and `retry_state`. The workers use `retry_state` to record a `workhorse.retry` span and
one `workhorse.tasks.retried` count. Before migration 0086,
the function reads `retry_state` only from the full tier. If an attempt timeout retries a fast-tier
task, the function returns null, and the worker records no retry. The task state is correct
(SM-1694).

Migration 0086 (`0086-report-the-fast-tier-retry-of-an-expired-timeout.sql`) moves the schema to
version 85. `expire_owned_telemetry_v1` now returns `ready` or `scheduled` for a fast-tier timeout
retry. A ready fast-tier task with a future run time gives `scheduled`. The full tier keeps its
values.

The migration does not raise the SDK compatibility floor, and no signature or result shape
changes. Run `workhorse schema migrate`. Every process gets the new result when the migration
commits.

### The Go and Rust workers record the retry span

The Go and Rust workers recorded no `workhorse.retry` span. They also read only `status` from
`expire_owned_telemetry_v1` (SM-1734).

**Example.**

1. A task has `max_attempts` 3 and an execution timeout. A Go worker claims it.
2. The attempt timeout of attempt 1 becomes due. The worker calls `expire_owned_telemetry_v1`.
3. PostgreSQL retries the task and returns `timeout_exceeded` with `retry_state` `ready`.
4. Before this change, the worker recorded no `workhorse.retry` span and no
   `workhorse.tasks.retried` count. The task state was correct.

Now the Go and Rust workers record the `workhorse.retry` span, as the TypeScript worker does. The
span is a child of the handler span. It carries the task ID, the task type, the attempt, and
`workhorse.retry.outcome`. The worker records it for each `fail_v1` write, and for each attempt
timeout that `expire_owned_telemetry_v1` retries. A timeout retry also adds one to
`workhorse.tasks.retried`. Both tiers behave the same. No telemetry name is new.

### History-day and schedule occurrence locks are unambiguous

A history-day lock converted its date to text with the session `DateStyle`. Two sessions with
different settings then took different locks for one day and did not exclude each other. A history
partition name converted its date with the session `TimeZone`. In a time zone that skipped a whole
day, such as `Pacific/Apia` on 2011-12-30, the name of that day named the next day. A schedule occurrence lock joined the namespace, the
schedule name, and the second with colons. Thus the schedule `a:b`/`c` and the schedule `a`/`b:c`
shared one lock, and one pass could falsely defer the other (SM-1665).

Migration 0085 (`0085-make-the-day-and-schedule-lock-keys-unambiguous.sql`) moves the schema to
version 84. `create_history_day_v1`, `retire_history_day_v1`, and `retire_history_partitions_v1`
now give one day the same lock under every `DateStyle` and `TimeZone`. These functions and
`prepare_history_partitions_v1` also give one day the same partition name under every `TimeZone`.
`fire_schedule_v1` and
`fire_due_schedules_v2` now keep the three parts of an occurrence separate in its lock.
Duplicate-occurrence protection, busy-occurrence deferral, and the history parent lock order do not
change.

Only a calendar day that the session time zone skipped can produce a wrong partition name. Before
this change, `retire_history_day_v1` for the next day dropped that partition, which holds the rows
of the wrong day. The migration renames each such partition to the name of its UTC day. If the
correct name is taken, it raises a NOTICE that names both tables and changes nothing.

The migration does not raise the SDK compatibility floor, and no signature or result shape
changes. Run `workhorse schema migrate`. Every process gets the new locks when the migration
commits.

### A disposed .NET host records the worker outcome before the disposal returns

Before this change, a Generic Host that an application disposed without `StopAsync` could return
from the disposal before the hosted worker recorded its outcome. The worker drained, but
`ExecuteAsync` wrote the phase and `Environment.ExitCode` later, on another thread. If the drain
abandoned a handler, a program that exited right after the disposal could exit with code 0
(SM-1731).

When an application disposes the host, the hosted worker of `Workhorse.Hosting` now waits for
`ExecuteAsync`. The phase that the health check reads, the log events, and the exit code are final
when the disposal returns. The disposal does not throw the run's error, because the hosted worker
already logged it. `StopAsync` does not change.

### Terminal cleanup and lease recovery continue under concurrent work

Terminal cleanup chose and locked its candidates in one statement, with one snapshot. If an enqueue
committed a dependency on a terminal prerequisite after that snapshot and before the lock, the
delete failed with SQLSTATE `23001`, and the `terminal_tasks` phase rolled back all its batches.
Also, a recovery scan that filled its limit counted as a completed expired-lease scan. After many
workers failed at once, expired leases then drained at one batch per half maintenance interval, not
one batch per tick (SM-1665).

Migration 0084 (`0084-recheck-terminal-cleanup-references-and-continue-lease-scans.sql`) moves the
schema to version 83. `prune_full_terminal_tasks_internal_v1` now locks its candidate window in one
statement and checks every reference again in a second statement. At read committed, the isolation
level of workers since migration 0048, the second statement sees the new dependency. The
prerequisite stays, the rest of the batch is deleted, and a later pass deletes the prerequisite
after its dependent finishes. At repeatable read or serializable, the phase keeps its earlier
error.

`recover_expired_v1` and `tick_v1` now record a completed scan only when the scan returns
fewer rows than its share of the limit. While a backlog remains, every tick scans.

The migration does not raise the SDK compatibility floor, and no signature or result shape
changes. Run `workhorse schema migrate`. Every process gets the new behavior when the migration
commits.

### Workers use the database clock for maintenance

Maintenance writes shared state: the due time of each routine and the retention cutoffs. Before
this change, each TypeScript and .NET worker sent its host clock as the maintenance time. If that clock was two days
fast, other workers skipped a routine until that future time. Retention also deleted a 13-day-old
schedule occurrence under a 14-day policy (SM-1645).

Now both workers bind the text `now`, and PostgreSQL resolves it to its own time at the start of
the call. `Queue.runMaintenance`, `prepareHistoryPartitions`, `rollupStatistics`, `retainHistory`,
and `pruneTerminalStorage` also use the database clock when the caller gives no `now`. An explicit
`now` stays as a seam for tests and operator repairs. Inside a caller's transaction, the default
is the start time of that transaction.

The schema does not change.

### A worker without a live notification subscription polls at the short interval

A worker that can listen uses a 5,000 ms wait after an empty claim, because a notification wakes it
for new work. Before this change, the TypeScript worker chose that wait from its configuration, not from
the state of its listener. If the listener had not run `LISTEN` yet, or reconnected after a lost
connection, nothing woke the worker. A new task then waited up to 5 s for a claim (SM-1648).

Now `Worker.run()` reads the listener state before each wait. Without a live subscription, the default
wait starts at 250 ms and doubles toward 5,000 ms after each empty claim, as in the other SDKs.
When `LISTEN` succeeds, the 5,000 ms wait applies again. An explicit `pollMs` does not change.

When a live subscription is lost, the backoff restarts at 250 ms, because the empty claims of the
live period do not count. Before this change, a worker that was idle for some time while it
listened went to the 5,000 ms ceiling at once after a loss. The .NET worker now also clears its
listening state before it wakes its workers after a loss, and it wakes them after a failed
keepalive.

The `subscription-recovery` case in `protocol/v1/runtime.json` checks these rules in every SDK.

### The docs give tested database roles for the dashboard and workers

ADR 0022 promised least-privilege database roles for the dashboard, but no guidance existed. Only
the application enforced the read-only dashboard mode. The new "Database roles" section of
`docs/architecture/operations.md` gives the grant SQL (SM-1667). It covers the installation role, a
read-only dashboard role, a writable dashboard role, and a worker role. A scratch-database test runs that SQL
and checks that the read-only role serves each dashboard read and that PostgreSQL rejects its
writes with SQLSTATE `42501`.

The read-only role needs `SELECT` on each table in the `workhorse` schema, because each function
runs with the privileges of its caller. It can read stored payloads, results, checkpoints, and
human-wait context, so its grants are not a redaction boundary. A worker role must act as the
installation role, because maintenance creates and drops history partitions. The schema and
its grants do not change. No upgrade step is necessary.

### The schema lifecycle documents the write-blocking index of migration 0061

Before this change, `docs/schema-lifecycle.md` stated that no supported migration step builds an
index without `CONCURRENTLY`. Migration 0061 does: it builds `fast_task_outcome_failed_finished_idx`
on `workhorse.fast_task_outcome` and blocks fast-tier outcome writes until it commits (SM-1642).

- If a database at schema version 25 through 59 holds many fast-tier outcomes, build the index
  concurrently before you upgrade. The section "Shipped migrations that block writes" in
  `docs/schema-lifecycle.md` gives the procedure and the validity check. Migration 0061 then skips
  its build. Migration 0061 does not change.
- A test now rejects a new migration step that builds an index on an existing table without
  `CONCURRENTLY`.
- `docs/schema-lifecycle.md` and ADR 0109 now state when a migration can replace the body of a
  `_vN` function and keep the suffix, and when the change needs a `_vN+1` successor (SM-1665).

### A late schedule pass no longer loses a `skip` occurrence

A worker waits one maintenance interval after its schedule pass ends, so the next pass always
starts more than one interval after the previous one. Before this change, a `skip` schedule fired
only occurrences newer than one interval. An occurrence in the extra time never fired, and nothing
recorded the miss (SM-1644). Also, each pass read all retained occurrences of a namespace before it
tried the namespace lock, so a pass that lost the lock read that history for nothing (SM-1647).

Migration 0083 (`0083-fire-skip-schedules-within-the-supported-delay.sql`) moves the schema to
version 82. A `skip` schedule now continues from its durable position. It fires each occurrence
that is not older than the supported delay, `GREATEST(60 seconds, 2 × evaluation_window_ms)`. After
a longer outage, it skips only the older occurrences and records the skip in the new columns
`last_skipped_at`, `last_skipped_count`, and `last_skipped_through` of `schedule_definition`. The
count stops at 10,000. A `skip` pass that reaches the catch-up limit advances only through its last
occurrence, as `all` does, so the next pass fires the rest. `fire_due_schedules_v2` now tries each namespace lock before it reads
occurrence history, and it reads one occurrence row for each definition in a namespace it holds.

The migration does not raise the SDK compatibility floor. No SDK statement changes, and the result
of `fire_due_schedules_v2` keeps its shape. The `latest` and `all` policies do not change. The
migration changes no stored data.

### A registry prune keeps the operator pause of a live worker

An operator pauses a worker. A network partition or a PostgreSQL failover then stops the worker
from refreshing its registration for more than one minute, and maintenance prunes its stale row.
Before this change, the next registration of the same worker inserted a new row with
`paused = false`. The worker started to claim tasks again, and no operator ended the pause
(SM-1646).

Migration 0082 (`0082-keep-the-operator-pause-after-a-registry-prune.sql`) moves the schema to
version 81. It adds the table `worker_pause_tombstone`. When `prune_worker_registry_v1` removes a
paused row, it keeps the pause of that worker instance for one day or three registration
intervals, whichever is longer. If the same instance registers again in that time,
`register_worker_v1` restores the pause and its attribution. A new instance still starts running.
An operator resume or a deregistration of the instance ends the kept pause.
Registration, resume, deregistration, and pruning of one worker ID take one transaction advisory
lock, so a resume cannot miss a registration that restores a kept pause.

`prune_worker_registry_v1` also keeps each row for at least three of its own registration
intervals. Before this change, a worker with a registration interval above one minute could lose
its row between two healthy refreshes.

The migration does not raise the SDK compatibility floor. No SDK statement changes. The migration
changes no stored data.

### A handler error with text that jsonb cannot store settles by its retry policy

PostgreSQL `jsonb` cannot store a NUL character or an unpaired surrogate. Before this change, a
handler error with such text made `fail_v1` refuse the failure envelope. The worker stopped, and the
task stayed active until lease recovery (SM-1650).

Now `errorEnvelope` replaces each NUL character and each unpaired UTF-16 surrogate with U+FFFD. It
does this in the name, the message, and the stack. The JVM and .NET workers use the same rule. The
retry policy then settles the task. A valid surrogate pair and all other text do not change.

The `protocol/v1/failures.json` fixtures pin the rule for every SDK.

### A dense cron schedule resolves only the times near its window

A schedule pass calls `cron_occurrences_v1` for each schedule. Before this change, the function
resolved every wall-clock time that the cron fields allow on each matching day of the window. For an
every-second expression, each pass resolved 86,400 wall-clock times. Each accepted occurrence was
also compared with all earlier ones, so a catch-up at the limit of 10,000 did a quadratic number of
comparisons (SM-1643).

Migration 0081 (`0081-bound-the-dense-cron-evaluation.sql`) moves the schema to version 80. After
it, the function reads the UTC offsets of the zone near the durable position and near `now`. It
resolves only the wall-clock times whose instants can fall in the window. It removes duplicate
instants with one set operation. The occurrences, their order, the daylight-saving rules, and the
catch-up limits do not change.

The migration does not raise the SDK compatibility floor. No SDK statement changes. The migration
changes no stored data.

### Worker readiness waits for startup, and failed heartbeat rounds have a counter

A worker process reported ready on `/readyz` as soon as it started its workers. A worker that then
failed its startup check, for example on an incompatible schema, gave a short ready interval. Now
readiness returns 503 with `{"status":"starting"}` until every worker has the reserved heartbeat
connection, a compatible schema, and its first registration write. A pause does not change
readiness: a paused process stays ready, and the body adds `"paused":true` while every worker is
paused (SM-1669).

A heartbeat round that failed before PostgreSQL answered left no log record and no metric. Now the
TypeScript worker counts each such round in the new counter
`workhorse.worker.heartbeat.round_failure`, by the bounded attribute
`workhorse.heartbeat.failure_reason`: `timeout`, `connection`, `database`, or `other`. A failed
round still gives no ownership verdict, so `workhorse.worker.heartbeat.failure` does not change.
The new instrument is an addition.

### The dashboard server names a mutation that the host does not provide

A writable dashboard host that wired no controller for a mutation answered "This dashboard is
read-only". Now it answers `FORBIDDEN` with the message "This dashboard host does not provide the
<action> action". A read-only host keeps its message. The code and the HTTP status 403 do not
change.

If a bounded dashboard read failed and its `ROLLBACK` also failed, the server released the client
to the pool for reuse. Now it releases the client with the `ROLLBACK` error, so that the pool
destroys it. The caller still gets the original read error.

### TypeScript schedule sync reads the current payload contract from PostgreSQL

A schedule stores the payload contract version, size limits, and redaction keys of its task type.
Before this change, `Queue.syncSchedules` used the payload contract that the queue had cached, or a
local payload contract definition. If an operator overrode the current version after the cache
filled, the schedule stored the old version. Each occurrence then fired with the old redaction keys
(SM-1652).

Now `syncSchedules` reads the current payload contract of each task type once from PostgreSQL, as
the other SDKs do. If PostgreSQL has no payload contract for a task type, the schedule stores no
contract version, even when the queue has a local definition. Call `syncContracts()` before
`syncSchedules()` to store local definitions first. No schema change is required.

### An idempotent replay matches from any session time zone

An enqueue idempotency key binds a fingerprint of the request. Before this change, the fingerprint
stored `runAt` and `deadline` as text in the session `TimeZone`. A caller sent an exact replay
from a session with a different `TimeZone`. Then Workhorse raised SQLSTATE `P1001`, although both
requests named the same instants (SM-1641).

Migration 0080 (`0080-compare-the-enqueue-fingerprint-instants-as-values.sql`) moves the schema to
version 79. After it, Workhorse stores each instant as UTC text with microsecond precision. It
compares `runAt` and `deadline` as instants. A fingerprint stored before the migration keeps its
offset in the text, so a replay matches it until its retention ends. A different instant still
raises `P1001`. A debounce replacement stores its fingerprint in the same form. An omitted `runAt`
stays omitted.

The migration does not raise the SDK compatibility floor. No SDK statement changes. The migration
changes no stored data.

### Dashboard status labels are static, and the theme has a System option

Before this change, each status label in the dashboard was a live region. On a list of 100 tasks,
a refresh could make a screen reader announce each changed row (SM-1662). The dashboard also had
smaller accessibility problems (SM-1672).

- Status labels are static text. A refresh does not announce changed rows. The dashboard keeps a
  live region only for the connection state, a failed refresh, and a copy result.
- The queue, budget, and System queue tables give each explanation as text. A focusable tooltip
  shows it by pointer, keyboard, and touch. No paragraph has an `aria-label`.
- The task and event drawers have one heading each. The resize separator is outside the heading.
- Warning and danger text, and light badges in the light theme, have a contrast ratio of at least
  4.5:1 in both themes.
- The color theme control adds System. While System is selected, the dashboard follows the
  browser setting. The dashboard stores the theme only when the user selects an option.
- `@stablemates/workhorse-dashboard` exports `DashboardThemePreference`. The value of
  `useWorkhorseTheme` adds `preference` and `setPreference`, and keeps `scheme` and `setScheme`.

### Partition preparation no longer blocks lifecycle transitions behind a reader

Partition preparation creates the next daily partitions of `task_event` and `attempt_history`. It
locks both parent tables in `ACCESS EXCLUSIVE` mode. Before this change, that lock request had no
wait limit. If a long reader, such as `pg_dump`, held a parent table, every claim, completion, and
enqueue that writes history waited behind the request. When PostgreSQL granted the locks,
`run_maintenance_v1` kept them through retention and terminal cleanup. Retention also kept the
parent locks of a dropped partition through terminal cleanup (SM-1640).

Migration 0079 (`0079-bound-the-history-partition-lock-waits.sql`) moves the schema to version 78.
After it, each lock request of partition preparation waits at most 250 ms, as partition retirement
does. If a lock stays busy, the routine defers the day and does not fail. The returned
`history_partitions` row sets `skippedLock`, the recorded run has the outcome `incomplete` and names
the `deferredDay`, and the next pass creates the day. `run_maintenance_v1` now runs history
retention and partition preparation after terminal cleanup and registry cleanup. Thus the call
commits directly after the partition DDL. Partition retirement takes both parent locks in the
documented order, `attempt_history` before `task_event`. Terminal cleanup now uses the retention
watermark of the previous pass, which delays it by one pass on the day that retention runs.

The row order of `run_maintenance_v1` changes: `history_partitions` and the retention phases now
come after `worker_registry`. The set of phases does not change. The DDL phases run last, so their
parent locks end when the call commits. No SDK reads the rows by position.

The migration does not raise the SDK compatibility floor. No SDK statement changes. The migration
changes no stored data.

### Each diagnosed error also carries its details in HINT

Before this change, SQLSTATE `P1001` to `P1010`, apart from `P1004`, carried their structured
fields only in DETAIL. Npgsql, the .NET driver, hides DETAIL unless the connection string sets
`Include Error Detail=true`. That setting also shows the row values of every other DETAIL on the
data source (SM-1638). Migration 0078 (`0078-copy-the-diagnostic-details-into-hint.sql`) moves the
schema to version 77. After it, each of these errors also sets HINT to the same JSON text as DETAIL.
`P1004` carries neither field. DETAIL does not change and stays the authoritative field, so the
TypeScript, Python, Go, Rust, Ruby, and JVM SDKs keep their behavior. The C# SDK reads HINT when
Npgsql hides DETAIL.

The migration does not raise the SDK compatibility floor. No SDK statement changes. The migration
changes no stored data.

### Workers on one pool renew their leases in one transaction

On the dedicated heartbeat connection, a round sent one transaction for each worker and each 100
leases. Each transaction needs at least 3 round trips to PostgreSQL. With 8 workers on one pool and
80 ms for each round trip, workers lost leases while PostgreSQL still answered (SM-1631). Now the rounds that wait for the connection share one transaction, with one `heartbeat_pool_v1` statement for every worker and every 100 leases. The round that leads the transaction takes every waiting round whose deadline is not earlier than its own. The
transaction locks the task rows of every worker in it until its `COMMIT`. A round renews all of its
leases or none. The settings statement now sets `statement_timeout` and
`idle_in_transaction_session_timeout` each to one quarter of the time that remains, not to one half
and one eighth. The statement needs no schema change. The `sharedHeartbeats` opt-out does not change (SM-1633).

### The dashboard Queues page switches a queue's tier and history

Before this change, an operator on the Queues page saw the tier and history of each queue. To
change them, the operator had to leave the page for `workhorse admin set-tier` and `set-history`
(SM-966).

- `dashboard/v1` adds the mutations `setQueueTier` and `setQueueHistory`. They call
  `Admin.setQueueTier` and `Admin.setQueueHistory`, so `set_queue_tier_v1` keeps every guard.
  Each has the bounded audit attribution and the same-origin check. `setQueueTier` requires a
  reason.
- `setQueueTier` answers `status` `set`, `live_tasks`, `concurrency_policy`, or
  `rate_limit_policy`. A refused switch changes nothing, and the Queues page names the guard.
- `setQueueHistory` changes the settings that the request names and keeps the other.
- `DashboardQueueController` adds the optional `setQueueTier` and `setQueueHistory`, and
  `createDashboardOperatorControllers` implements them. The two procedures are optional in
  `DashboardClient`. If a client does not have one, the Queues page shows the action disabled with
  the reason.
- All six dashboard hosts implement both procedures. No schema change is necessary.

### The Go release script reuses the main CI run of the candidate

Before this change, `scripts/release-go.sh` always ran the full `pnpm check`, which repeats every
SDK suite that the main CI run of the candidate already passed (SM-1564).

- If the candidate has a successful `CI` push run on `main` for its exact SHA, the script prints
  the run URL and runs only the Go checks. Otherwise it runs the full `pnpm check`, as before.
- Every refusal of the script stays.

### One protocol fixture holds the checkpoint fingerprint vectors

Before this change, each SDK test kept its own copy of the checkpoint input fingerprint vectors. No
vector had a quote, a backslash, a control character, or a lone surrogate. Thus two SDKs could
write an escape differently and give different digests, and no test found it (SM-1431).

`protocol/v1/checkpoint-fingerprints.json` now holds the vectors. Each vector has an input as JSON
text and an expected digest or an expected refusal. The vectors cover escapes, control characters,
key order above U+FFFF, number forms, exponent limits, integer limits, lone surrogates, and the
SM-1272 key case. The tests of all six SDKs read the file directly. No digest changes.

### `workhorse init` writes a Prisma 7 client on Prisma 7

Before this change, `workhorse init` always wrote the Prisma 6 constructor
`new PrismaClient({ datasources: ... })`. Prisma 7 has no `datasources` option and requires a
driver adapter. Thus a worker file that `init` wrote for a Prisma 7 project failed when it started
(SM-1590).

- `init` now reads the major of the installed `@prisma/client`. On Prisma 7, the worker file creates
  the client with `PrismaPg` from `@prisma/adapter-pg`. It keeps the same `pool` and `close`.
- If `@prisma/adapter-pg` is not installed, `init` prints the command that installs it.
- On Prisma 6, the worker file does not change. If `init` cannot read the installed version, it
  writes the Prisma 6 file and prints a note.

### A checkpoint input fingerprint does not depend on earlier JSON parses

Before this change, `checkpointInputFingerprint` wrote the input with `JSON.stringify` and read it
again with `JSON.parse`. On Node 24 and 26, `JSON.parse` can read an escaped object key as a key that
an earlier parse made (nodejs/node#63785). If a process first took the fingerprint of
`{ orderId: 7, "\\": 1 }`, the input `{ orderId: 7, '"': 1 }` then got the same fingerprint. Thus a
replay could miss an input conflict, or report a conflict for the same input (SM-1272).

`checkpointInputFingerprint` still writes the input with `JSON.stringify`. It now reads that text
with its own reader, not with `JSON.parse`. Each fingerprint that was correct does not change, and
each input that was refused is still refused.

### The Prisma adapter supports Prisma 7

Before this change, `@stablemates/workhorse-prisma` declared `@prisma/client >=6 <7`. A project on
Prisma 7 could not install it without a peer warning, and CI did not test Prisma 7 (SM-840).

- The peer range is now `@prisma/client >=6 <8`. Adapter conformance runs on Prisma 6 and on
  Prisma 7 in each CI run.
- Prisma 7 reports the PostgreSQL error of its driver adapter in `meta.driverAdapterError`. The
  error-code search of `@stablemates/workhorse` now follows that key and reads `originalCode` when
  an error has no `code`. Thus `PrismaQueryError.code` is the SQLSTATE on Prisma 7, and Workhorse
  conflicts keep their own error classes. On Prisma 6, nothing changes.
- `workhorse init` still writes the Prisma 6 constructor. SM-1590 adds the Prisma 7 form.

### A worker on a pool that hides its size polls under the opt-out

Before this change, a worker with `sharedHeartbeats: true` started the shared listener on a pool
that has `connect()` and no `options.max`. If that pool had only one connection, the listener held
it. Registration and claims then waited for the pool timeout, and no task ran (SM-1585).

Now, with `sharedHeartbeats: true`, the worker starts the listener only when the pool reports an
`options.max` of at least 2. Otherwise the worker polls. The `workhorse.worker.polling_only`
warning now also carries `workhorse.worker.pool_max_size`: the size that the worker found, or
`unknown`. A pool that reports its size does not change. Without the opt-out, the `Worker`
constructor still refuses a pool whose size is unknown.

### A contract compares a stored schema number with all its digits

Before this change, the TypeScript SDK read a stored contract schema into doubles. Another SDK can
store `"maximum": 9007199254740995`, which a double cannot hold. The TypeScript SDK then compared a
result with `9007199254740996` and accepted that result. Now the SDK reads the stored schema as
jsonb text and keeps each schema number exact (SM-1541, ADR 0039). `minimum`, `maximum`,
`exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `const`, and `enum` compare the exact
decimals. An application schema that you give in `contracts` does not change, because its numbers
are already doubles.

### A worker waits for its heartbeat connection before it claims

Before this change, a TypeScript worker started the reservation of its dedicated heartbeat
connection and did not wait for it. If the pool could not lend that connection, the worker still
claimed tasks, and it could not renew their leases. If the connection failed later, the worker
continued to claim (SM-1575, ADR 0071).

These rules apply to a worker that uses the dedicated heartbeat connection. Nothing changes under
`sharedHeartbeats: true` or with a custom `WorkerQueueApi`.

- `Worker.run()` waits for the heartbeat connection for `max(heartbeatMs, 5 s)`. Then it borrows
  one more connection from the pool, runs the schema compatibility query on it, and returns it at
  once. If a step fails in that time, `run()` rejects. The error names the pool, the time, and the
  opt-out `sharedHeartbeats: true`. A schema that the worker does not support rejects with
  `SchemaCompatibilityError`.
- `runOnce()` waits for the heartbeat connection for the same time before it claims. If the
  connection does not arrive, `runOnce()` rejects and claims nothing.
- While the heartbeat connection is lost, the worker claims no task. A fast-tier completion then
  claims nothing. The worker reads this state again after a claim gets its pooled connection,
  immediately before each attempt, so a claim that waited for a connection during the loss does not
  run. The worker's claim statements therefore borrow a client with `connect()` from the pool of the
  heartbeat connection, and run on it. On a node-postgres `Pool`, this is what `pool.query()` does
  internally, but code that wraps `pool.query()` no longer sees these statements. On an ORM adapter,
  they run on the attached pool, not through the ORM. Instrumentation of `Client.query()` still sees
  them. A failed heartbeat round does not stop claims. The worker asks the pool for a
  replacement at once, and tries again with a backoff of at most `heartbeatMs`, also while no task
  runs. When the replacement arrives, claims start at once.
- The startup time also bounds the compatibility query. `stop()` ends the startup waits of `run()`
  and the wait of `runOnce()` at once.
- A connect that arrives after its wait ended has one owner. The next wait on the pool takes it, so
  repeated timeouts do not queue more connects in the pool.
- After its handlers and its claims in flight end, `run()` resolves within `max(heartbeatMs, 5 s)`,
  also when the pool lends no connection.
- A later `run()` or `runOnce()` of the same worker waits until every stop-path statement of the
  ended run has settled, within `max(heartbeatMs, 5 s)`. If one has not settled, it refuses to
  start. Before this change, a late deregistration of the ended run could delete the registry row
  and the pause state of the new run. Each `run()` now writes its first registration at once.
- A heartbeat connection that the worker destroys keeps its error listener until the connection
  ends. Before this change, a late PostgreSQL error on that connection, such as `25P03`
  (idle-in-transaction timeout), reached pg-pool. A pool without an `error` listener then ended the
  process.

**Behaviour change.** A worker that cannot reserve its heartbeat connection within the startup time
now ends its run. Before this change, the run continued. A pool that is still warming up does not
cause this, because the worker tries again within the startup time.

The declarations of the package-internal `WorkerHeartbeatChannel` gain readiness members. The
package does not export that type or the symbol that returns it, so application code does not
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
`dashboard_retention_preview_v1`. The TypeScript dashboard host and `Queue.previewRetentionPolicy`
now call it. The `previewRetentionPolicy` response does not change. If a setting in the definition
of `Queue.previewRetentionPolicy` is `undefined`, it now keeps its current value, as an absent
setting does. Before, it disabled its category.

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

The TypeScript `Worker` now calls `deregister_worker_v2` with the instance of the run that stops.
A `Worker` now announces a new instance at each `run()`, as the other SDKs do. Before, it kept one
instance for its lifetime. Then the fence could not tell the first `run()` of an object from a
second `run()` of the same object. `Queue.deregisterWorker` takes an optional `instanceId`. With
it, the call uses `deregister_worker_v2`. Without it, the call is not fenced and uses
`deregister_worker_v1`, as before.

Each SDK keeps its guard for this release: a new run still waits for the stop statements of the
previous run, or it refuses to start. Every SDK statement catalogue names the new function, so the
SDK compatibility floor rises from schema 75 to 76. Run `workhorse schema migrate` before the first
process of this release starts. A 0.9 process keeps working on schema 76. The migration changes no
stored data.

## 0.9.0 — 2026-10-20

The npm packages, Python distribution, Go module, Rust crate, Ruby gem, and JVM artifacts release from one source commit.

Requires **schema v73**, Node.js **22** or newer, and PostgreSQL **15** or newer.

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

**Breaking (TypeScript types).** A new type, `HeartbeatBatchStatus`, is `HeartbeatStatus | "busy"`.
`WorkerQueueApi.heartbeatMany` and `WorkerHeartbeatChannel.heartbeatMany` return it. This is a
breaking return change in a 0.x minor. Code that implements `WorkerQueueApi.heartbeatMany` compiles
unchanged. Code that reads its result and checks every status must handle `busy` as "not renewed,
no verdict". The scalar `HeartbeatStatus`, `Queue.heartbeat()`, and `Queue.heartbeatStatus()` do
not change, and they still wait for a row lock. A `Worker` with a custom `WorkerQueueApi` that has
no `heartbeatMany` renews through `heartbeatStatus`, so it never sees `busy`.

**New: `Queue.tryHeartbeat()`.** Migration 0074 adds `heartbeat_v2`, a one-lease successor of
`heartbeat_v1` (SM-1461). It renews one lease by the rule of `heartbeat_many_v2`: it skips a locked
row and reports the lease as `busy`. `Queue.tryHeartbeat(task, workerId, leaseMs?)` calls it and
returns a `HeartbeatBatchStatus`. On `busy`, call it again later. `Queue.heartbeat()`,
`Queue.heartbeatStatus()`, and `heartbeat_v1` do not change. A custom `WorkerQueueApi` should
implement `heartbeatMany` to get the busy retry.

### Heartbeat rounds keep a renewal margin and end on the server

Before this release, the reserved heartbeat connection bounded each heartbeat round by one full
interval. After a failed round, the next round fell due one interval after that round ended. With
the defaults, one timed-out round thus left about 0 s before the lease watchdog expired (SM-1444).
Also, when the worker stopped waiting for a round, PostgreSQL continued to run the heartbeat
statement, and that statement kept its row locks (SM-1442). These changes apply to each round on the
reserved heartbeat connection:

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
- **Replacement connections.** A failed round now asks the pool for its replacement connection when
  the round ends, so the connect starts before the next round.
- **100 ms is the smallest supported heartbeat interval** (SM-1471). This applies to
  `WorkerOptions.heartbeatMs`: the smallest supported value is 100. At 100 ms, the round bound is 75
  ms. The worker still accepts a shorter interval, and it does not warn. On a loaded host, a shorter
  interval can make each round miss its deadline, and attempts can then lose their leases.

Rounds under `WorkerOptions.sharedHeartbeats` have no client deadline and set no server timeouts, as
before. They follow the new schedule. The [heartbeat round
deadline](docs/architecture/lifecycle.md#heartbeat-round-deadline) and the [heartbeat
schedule](docs/architecture/lifecycle.md#heartbeat-schedule) state each rule.

### A payload contract divides the decimals in `multipleOf`

Before this release, `compileContractSchema` divided doubles in `multipleOf`, so
`{"multipleOf": 0.01}` refused `1.15` (SM-1539). Go, Rust, Ruby, and the JVM accepted it. A contract
now compares the decimal that `JSON.stringify` writes to PostgreSQL, and `multipleOf` divides those
decimals (ADR 0039). A result that `multipleOf` refused for a fraction can now pass. TypeScript
still reads a stored schema constant that a double cannot hold as a double (SM-1541).

### A wrapped durable replay conflict is terminal

Before this release, the TypeScript worker checked only the outermost error for a durable replay
conflict (ADR 0098). If a handler wrapped a conflict in its own error, the worker recorded a
retryable failure, and the conflict repeated until `max_attempts` (SM-1512). The worker now follows
the cause chain of the error, as the Go and Rust workers do. It reads at most 16 errors, so a cyclic
chain cannot stop it. It reads the `cause` property. A wrapped conflict fails the task at once. The
failure envelope records the name of the conflict. Its fields `message` and `stack` stay those of
the outer error.

### A heartbeat round sends at most 100 leases in each statement

`heartbeat_many_v2` accepts at most 100 leases. If the fused completion of a task is rejected, for
example by a cancel request, the attempt keeps its lease registered while it waits for PostgreSQL.
The task that the same statement claimed registers its lease too. A round can then hold more leases
than the concurrency limit. That round raised an error, and no lease in it renewed (SM-1495).
`Queue.heartbeatMany` now sends at most 100 leases in each statement. If one statement fails, the
call fails, and the worker counts no renewal of that round, as before.

### A worker lease is from 100 through 86,400,000 ms

Before this release, the TypeScript `Worker` accepted a `leaseMs` from 1 ms, with no maximum. The
other five SDKs accept 100 through 86,400,000 ms, which is the range of the SQL protocol. The
TypeScript `Worker` now rejects a `leaseMs` outside that range when you construct it (SM-1510).

## 0.8.0 — 2026-10-13

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.
All five SDKs ship task groups and the checkpoint input check in this release.

Requires **schema v69**, Node.js **22** or newer, and PostgreSQL **15** or newer.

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

TypeScript `HandlerContext.checkpoint` gains the option `input` (SM-1211). The worker stores the
fingerprint of the input with the result. If a later call gives an input with a different
fingerprint, the task fails at once with `CheckpointInputConflictError`, and the operation does not
run. If the call or the stored checkpoint has no input, the call compares nothing.
`checkpointInputFingerprint` returns the SHA-256 digest of the RFC 8785 canonical JSON of an input.
Every SDK refuses the same inputs (SM-1274). `checkpointInputFingerprint` raises a `TypeError` for a
value that is not JSON, a non-finite number, a string or key with a lone surrogate, or a `Number`
larger than `Number.MAX_SAFE_INTEGER` in magnitude, such as `2 ** 53` or `1e21`. A `Number` cannot
show if an integer was rounded before the call, so the limit applies to every number.
`TaskCheckpoint` gains `inputFingerprint`, and `Queue.saveCheckpoint` accepts `inputFingerprint`.
`replayHandler` compares the `inputFingerprint` of a stored checkpoint in the same way. The Python,
Go, Rust, and Ruby SDKs ship the same check in 0.8.0. Their changelogs give the details.

TypeScript `Queue` gains `createTaskGroup`, `addToTaskGroup`, `sealTaskGroup`, the block form
`taskGroup`, `getTaskGroup`, `listTaskGroupMembers`, and `findTaskGroup`. The block form creates,
adds, and seals in one transaction. A handler reads its group through `ctx.taskGroup.get()`, and a
running member task adds tasks through `ctx.taskGroup.add()`. If a request names no queue, `add()`
puts the task in the queue of the member task, not in the `defaultQueue` of the `Queue` (SM-1251,
[ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)). `Admin` gains `getTaskGroup`,
`listTaskGroupMembers`, `listTaskGroupEvents`, `cancelTaskGroup`, `listTaskGroupDrift`, and
`repairTaskGroupDrift`. `MaintenancePhase` gains `task_groups`. The Python, Go, Rust, and Ruby SDKs
ship task groups in 0.8.0. Their changelogs give the details.

TypeScript task group reads return the callbacks and the last member page as the documentation
states (SM-1277). `TaskGroup.callbacks` lists the requested callbacks in the order `onFinish`,
`onSuccess`, `onFailure`. Before, the list had the key order of the PostgreSQL `jsonb` object, for
example `onFinish`, `onFailure`, `onSuccess`. `listTaskGroupMembers` of `Queue` and `Admin` returns
`nextAfter: null` on the last page, also when the page is full. Before, a full last page gave a
`nextAfter` that read an empty page. A full page now costs one more read of one member.
`workhorse admin task-group` takes its `nextAfter` from `Admin.listTaskGroupMembers`. The change adds
no SQL function and no migration.

TypeScript gains `replayHandler` (SM-1210). A test can run new handler code against the stored
durable state of a task before a deployment, without a database or a worker. The state is a plain
JSON `DurableState` value with stored checkpoints, timer waits, signals, human decisions, and
children. The replay raises `HandlerReplayError` when the code asks for a new name before a stored
name, or when a wait, human decision, or child request conflicts with the stored request. It
reports the replayed, new, and unused names. The change adds no SQL function and no migration.

The `workhorse admin` CLI gains three task group commands (SM-1257). `task-groups` lists task
groups newest first, with an optional `--state`, `--limit`, and `--page`. `task-group <group-id>`
shows the group, one page of its member tasks after `--after`, and its newest 100 events.
`cancel-task-group <group-id>` cancels a group through `Admin.cancelTaskGroup`. It is a guarded
command, so it requires `--env`, a confirmation, and `--reason`. If the group is already finished,
the command reports `already_finished` and exits with 1. Each command has a `--json` form. The
protocol manifest adds `dashboard_task_groups_v1` and `list_newest_task_group_events_v1` to the
admin statements. The change adds no migration.

`createDashboardHost` gains the option `workhorseRevision` (SM-1215). It is the Git commit that a
host was built from, such as a deployment of `main`. The dashboard shows its short form beside the
version and links it to the commit. The value must be a hexadecimal commit hash of 7 to 64
characters, or `createDashboardHost` raises a `TypeError`. The runtime config of the dashboard
gains the optional field `workhorseRevision`. A host without the option shows the dashboard as
before.

### Behaviour changes

- If a child task request names no queue, TypeScript puts the child in the queue of the parent task
  (SM-1260, [ADR 0097](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)). This applies to `runChild`, `runChildren`, and `runChildrenAll` of
  `HandlerContext`, and to `Queue.createChild`, `Queue.createChildren`, and
  `Queue.createChildrenAll`. Before, the child went to the `defaultQueue` of the `Queue`. If no
  worker served that queue, the child stayed `ready`, and the parent task did not continue. To keep
  the old queue, name it on the request, for example `{ queue: "default" }`.
  A parent task that created a child before the upgrade can replay that request after the upgrade.
  If the replayed request names no queue, it keeps the queue of the stored child, so the parent
  task joins its child.
- `Worker.runOnce()` returns `false` when it released every task that it claimed (SM-1259,
  [ADR 0099](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0099-report-a-released-only-single-pass-as-no-progress.md)). A worker releases a task when it has no handler for the task type.
  Before, `runOnce()` returned `true` for that pass. After that pass or a pass that claimed no task,
  a second call inside `pollMs` returned `false` without a claim. Now the worker keeps no state between calls, so the next call claims at
  once. `pollMs` no longer changes `runOnce()`. If you call `runOnce()` in a loop, wait after
  `false`. The Python, Go, Rust, and Ruby workers already return `false` for that pass.
- A continuous worker that released every task of a claim now waits for its next poll before it
  claims again (SM-1247). A worker releases a task when it has no handler for the task type, for
  example during a rolling deployment. Before, the release notification ended the empty wait of the
  same worker, so it claimed the task again after 0 to 50 ms. One listening worker released one task
  about 30 times each second. Now a notification does not end this release wait. Only its deadline,
  a stop, or a pause ends it. The deadline is the poll interval while the listener is active, or the
  poll backoff without a listener. Thus a worker claims a task that it cannot run at most once in
  each poll interval. The workers of all five SDKs make this change.
- A dashboard mutation refuses an `audit.requestId` of more than 512 UTF-8 bytes with `BAD_REQUEST`
  (SM-1253). The dashboard measures the value as sent, before trim. Before, the input check accepted
  it, the SQL audit function refused it, and the client got an internal server error. The dashboard
  hosts of all five SDKs make the same check before any SQL runs.

## 0.7.1 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v54**, Node.js **22** or newer, and PostgreSQL **15** or newer.

**0.7.1 exists because the npm publish of 0.7.0 stopped partway.** Five packages published at
0.7.0: `@stablemates/workhorse`, `@stablemates/workhorse-dashboard-contract`,
`@stablemates/workhorse-dashboard-server`, `@stablemates/workhorse-dashboard`, and
`@stablemates/workhorse-drizzle`. They are deprecated in favour of 0.7.1. The knex, kysely, otel,
prisma, and typeorm packages never published at 0.7.0. The Python 0.7.0 distribution is on PyPI and
is not defective, and 0.7.1 supersedes it. The Go module, Rust crate, and Ruby gem never published
at 0.7.0. No package changes its code, so the [0.7.0 notes](#070--2026-10-09) describe what 0.7.1
ships. Every package releases at 0.7.1 to keep one version across the registries
([ADR 0050](docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).

**A 0.7.0 database needs no migration.** 0.7.1 adds no migration, so the final schema version is
**64** and the SDK compatibility floor stays at schema version **54**. An installation on 0.6
follows the [0.7.0 upgrade steps](#070--2026-10-09).

## 0.7.0 — 2026-10-09

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.
This release adds `@stablemates/workhorse-knex`, so ten npm packages now release together.

Requires **schema v54**, Node.js **22** or newer, and PostgreSQL **15** or newer.

### Upgrade steps

**Migrate the schema before starting updated processes.** The upgrade is a rolling deployment:

1. Run `workhorse schema migrate`. The final schema version is **64**.
2. Roll out the 0.7 processes.

The SDK compatibility floor is schema version **54**, which migration 0055 reaches. A 0.7 process
refuses a schema below version 54 at startup. A 0.6 process keeps working on version 64, so a mixed
fleet is supported during the rollout. Each migration commits on its own, and each SQL change below
takes effect when its migration commits.

**Check a 0.6 TypeScript `retryDelayMs` callback before migration 0055 commits.** That migration
makes `fail_v1` read a retry delay of -1 as a terminal failure. A 0.6 TypeScript worker sends a
callback's result unchecked, so a callback that returns -1 fails its task without a retry. A 0.7
worker throws before `fail_v1` instead (SM-1164). The Python, Go, Rust, and Ruby workers of 0.6
never send a negative delay.

**Migration 0059 clears incomplete rate settings.** A per-key rate limit or a budget rate with one
or two of its three fields null used to pass its CHECK constraint. The migration clears such a
setting before it adds the stricter constraints. It deletes a budget that the clearing leaves
without a limit, because a missing budget row imposes no limit. After the migration, PostgreSQL
rejects a synchronization that writes an incomplete rate setting. To keep a limit the migration
cleared, complete it in your synchronized definitions and synchronize after the migration.

**Accept the new `terminal-cleanup-backlog` health reason.** Queue health can now report it as
degraded, so code that switches on reason codes should accept it. Its budget,
`terminal_cleanup_backlog_ms`, starts from your `row_retention_lag_ms` setting, so existing alerts
evaluate as before. After migration 0065 the two budgets are independent. Set the new one with
`sync_queue_health_policy_v2` or `override_queue_health_policy_v1`.

**Update `dashboard/v1` clients that read `humanWait.context` from a task listing.** The
[breaking change](#breaking-changes) below removes it from `dashboard.tasks` and
`dashboard.tasksCursor` rows. Read it from `dashboard.taskDetail`.

**Handler authors: a durable replay conflict now fails its task on the first occurrence.** The
[behaviour changes](#behaviour-changes) below describe it. A 0.6 worker still retries a conflict
under the task's retry policy until the 0.6 processes are gone.

### Breaking changes

- **`dashboard/v1`:** `dashboard.tasks` and `dashboard.tasksCursor` rows no longer carry
  `humanWait.context`. They carry `humanWait.quickAction`, which is `{ label }` or `null`, so
  polling a listing no longer sends up to 64 KiB of decision context per row.
  `dashboard.taskDetail` still returns the full context, and the dashboard reads it before
  confirming a quick action. The break is taken in place under the ADR 0064 exception in
  [`docs/compatibility.md`](docs/compatibility.md), and the published `openapi.json` changes with
  it. In the TypeScript packages, `DashboardTaskRow.humanWait` becomes `DashboardTaskRowHumanWait`.
  `TaskActionTarget.humanWait` becomes `TaskActionHumanWait`, whose `context` is optional (SM-1171).

### Behaviour changes

Durable execution:

- Durable checkpoint, timer, child, child-set, and human-decision replay conflicts fail the task on
  their first occurrence. The worker preserves the current attempt and records the conflict class.
  Before, a conflict retried under the task's retry policy, and every retry met the same conflict.
  Redaction still hides error details. Transient failures, lease loss, child-limit errors, and
  already-waiting signal errors keep their existing behaviour. Conflict settlement bypasses the
  worker's `retryDelayMs` callback (SM-1107, migration 0055).
- A renamed individual child on replay raises `ChildConflictError` with the stored and requested
  names. Its constructor takes an optional `storedChildName`. Before, it raised a child-limit
  error. A second child after joining the retained child in the same handler run still exceeds the
  child limit (SM-1106, migration 0054).
- A `retryDelayMs` callback must return `undefined` or a safe integer from 0 through
  2,147,483,647. Any other result throws before `fail_v1`. Before, a computed `-1` reached
  `fail_v1`, which reads it as a terminal failure (SM-1164).

Worker process:

- A dedicated worker process reports a fatal worker error when the worker first observes it.
  Readiness turns false and the failure deadline starts before active handlers drain. A handler
  that ignores cancellation no longer keeps `/readyz` at 200 or the process alive. The failing
  worker also stops its maintenance and registration loops at once (SM-1161).
- The worker measures lease windows and expiry timers on the monotonic clock, so a worker wall clock
  that runs ahead or jumps backward moves neither. It counts the deadline and attempt timeout from
  the database time of the claim. It aborts the handler only after `expire_owned_v1` confirms the
  expiry, and a `not_due` answer keeps the handler running. A claim answer that arrives after its
  lease window has run out no longer starts the handler (SM-1163).
- A handler whose deadline or attempt timeout PostgreSQL confirms always sees
  `DeadlineExceededError` or `ExecutionTimeoutError` as its abort reason. Before, a `stale`
  heartbeat answer that arrived first aborted it as a lost lease. A real lease loss still aborts
  with the lease-loss error (SM-1195).
- Checkpoint and progress writes reject `NaN` and the infinities at any depth with a `TypeError`,
  because JSON would store them as `null`. Worker intervals and the metrics observer's
  `intervalMs` reject values above 2,147,483,647 ms, which Node's timers would run every
  millisecond (SM-1169).

Maintenance and health:

- Terminal cleanup repeats its batch while each one fills, for up to one second per pass. A pass
  that still ends with a full batch makes its follow-up due five seconds later, not after the
  five-minute interval. Full-tier and fast-tier tasks share every batch. Expect more cleanup work
  per pass while a backlog lasts (SM-1160, migration 0058).
- `tick_v1` runs the expired-lease scan only when no tick ran it within half the shortest
  maintenance interval of the live registered workers. Promotion and the deadline and timeout scans
  still run on every tick. A worker that opts out of the registry does not shorten that spacing, so
  recovery of an expired lease can wait for the spacing plus one interval of the fastest
  unregistered worker. [Maintenance cadence](docs/architecture/lifecycle.md#maintenance-cadence)
  explains how to restore the shorter bound (SM-1167, SM-1192, migration 0061).
- Row retention lag counts from the scheduled history pass that released the row, when that pass
  came after the row window. Health no longer reports task records and finished results as late
  after every daily pass (SM-1134, migration 0056).
- Queue health raises the degraded reason `terminal-cleanup-backlog` once
  `terminal_cleanup_backlog_since` is older than its budget. `Queue.health()` returns the backlog
  start as `terminalCleanupBacklogSince` and the budget as `budgets.terminalCleanupBacklogMs`.
  Against a schema older than 64, it reports `rowRetentionLagMs` there, the budget those schemas
  apply (SM-1178, SM-1197, migrations 0063 and 0065).

Administration:

- `run_task_now_v1` reports `not_scheduled` for a blocked task instead of raising an error
  (SM-1165, migration 0059).
- A synchronization that changes a rate refills each changed bucket at the old rate up to one clock
  reading. The new rate applies from that reading (SM-1165, migration 0059).
- An update can no longer change a dependency edge's endpoints or outcome policies (SM-1165,
  migration 0059).
- A full-tier task that a worker without a handler returned through `release_owned_v1` can be
  canceled. Deadline recovery terminalizes it instead of rolling back the whole recovery pass. Both
  close it like never-started work, with no attempt history row (SM-1158, migration 0057).

Telemetry:

- `WorkhorseMetricsObserver` and `registerQueueMetrics` count fast-tier tasks, so queue gauges rise
  on an installation that uses the fast tier. A fast-tier ready task with a future run time counts
  as scheduled, as in `queue_health_v1`. The observer records 0 once for a gauge series that a later
  collection no longer returns, such as a worker group that left a state. The oldest ready age of a
  queue with no ready task is 0 (SM-1166).
- `@stablemates/workhorse-otel` starts a task's spans from `ROOT_CONTEXT`. A task without a stored
  trace context starts a new trace instead of joining a span active in the worker, including during
  fused fast-tier dispatch (SM-1170). Every SDK now parents a handler span this way (SM-1176,
  SM-1179).

Dashboard:

- Single-admin login throttling in `@stablemates/workhorse-dashboard-server` counts failures per
  client address instead of process-wide. A global bound limits concurrent password hashing. The
  node middleware supplies the socket address. Behind a reverse proxy, every client shares the
  proxy's window until you list the proxy as trusted, as described under
  [Added](#added) (ADR 0093, SM-1168).
- The workspace switcher lists only the workspaces `authorize(request, workspace)` grants for the
  request (SM-1168).
- Pausing a schedule asks for confirmation, as resuming one already did (SM-1147).
- The Events pager stops at the last page the server accepts. It offers to continue with older
  events through a custom range. Event rows keep their table semantics and open through a named
  button in the Event cell (SM-1171).
- The Schedules page says how many schedules past the first 50 it does not show (SM-1171).

### Migrations

Migration 0054 is the first since 0.6.1. Each migration takes effect when it commits.

- **0054** (`0054-distinguish-a-single-child-rename-from-a-second-child.sql`) adds versioned child
  functions and the nullable `task_child.last_seen_fence_token` fence marker. Older clients keep
  their v1 functions (SM-1106).
- **0055** (`0055-fail-durable-replay-conflicts-without-retrying.sql`) reserves a retry delay of -1
  in `fail_v1` and `fast_fail_v1` as the terminal failure override. It is the SDK compatibility
  floor, schema version 54 (SM-1107).
- **0056** (`0056-count-row-retention-lag-from-the-history-pass-that-released-the-row.sql`) changes
  only `queue_health_v1`, to count row retention lag from the releasing history pass (SM-1134).
- **0057** (`0057-close-a-released-task-without-attributing-its-unrun-attempt.sql`) changes only
  `cancel_v1` and `terminalize_deadline_v1`, to close a released task like never-started work
  (SM-1158).
- **0058** (`0058-let-terminal-cleanup-keep-pace-and-share-its-budget-across-tiers.sql`) changes
  `prune_terminal_tasks_v1`, `prune_terminal_storage_v1`, and `queue_health_v1`. It adds two
  `maintenance_state` columns, and the health document reports `terminal_cleanup_backlog_since`
  while cleanup is behind (SM-1160).
- **0059** (`0059-close-sql-integrity-gaps-in-rate-refill-dependency-edges-and-mixed-batches.sql`)
  closes five SQL integrity gaps. It adds the `rate_limit_policy_per_key_complete_check` and
  `budget_rate_complete_check` constraints, after clearing incomplete settings as the upgrade steps
  describe. It adds a trigger that rejects a dependency edge update. A batch with a debounce or
  throttle member now locks every member's prerequisites before its first member runs (SM-1165).
- **0060** (`0060-judge-fast-tier-completions-and-cancellation-acknowledgements-after-waits.sql`)
  judges two fast-tier operations at the time they act. `fast_complete_many_v1` reads the clock
  again after failing oversized members, so a later member whose lease expired meanwhile no longer
  completes. `fast_acknowledge_cancel_v1` checks the lease after its row lock, as
  `acknowledge_cancel_v1` does on the full tier (SM-1163).
- **0061** (`0061-bound-the-scan-cost-of-fast-dead-letters-statistics-and-repeated-ticks.sql`)
  bounds three reads whose cost grew with table size or fleet size. It adds
  `fast_task_outcome_failed_finished_idx`, so `list_dead_letters_v1` reads only failed fast-tier
  outcomes. `aggregate_stats_v1` no longer materializes fast-tier rows that cannot hold a fact
  inside its window. `tick_v1` spaces the expired-lease scan and records each run in the new
  `maintenance_state.lease_recovery_started_at` column (SM-1167).
- **0062** (`0062-bound-dashboard-worker-and-task-listings.sql`) adds
  `dashboard_human_wait_quick_action_v1` and changes four dashboard read functions.
  `dashboard_workers_v1` reads its one-hour cutoff once, so a Workers poll prunes attempt history
  to the partitions that can hold that hour. `dashboard_cron_v1` adds `scheduleCount`. The task
  listings carry `humanWait.quickAction` (SM-1171).
- **0063** (`0063-raise-a-health-reason-for-a-terminal-cleanup-backlog.sql`) changes
  `evaluate_queue_health_v1`, `prune_terminal_storage_v1`, `dashboard_cron_v1`, and
  `dashboard_maintenance_state_v1`, and adds `terminal_cleanup_follow_up_delay_ms_v1`. It raises
  `terminal-cleanup-backlog`. The dashboard's `terminal_storage` routine is due after the same
  five-second follow-up delay that gates the pass, and the System page lists the new check.
  `dashboard/v1` adds the reason code to its enum, an additive change (SM-1178).
- **0064** (`0064-keep-jit-out-of-the-statistics-aggregate.sql`) disables JIT for
  `aggregate_stats_v1`. A catch-up `rollup_stats_v1` pass, and the live tail of `stat_buckets_v1`
  behind a lagging rollup, could spend about a second compiling a plan that runs in tens of
  milliseconds. The function's body, signature, and result are unchanged (SM-1193).
- **0065** (`0065-give-the-terminal-cleanup-backlog-reason-its-own-health-budget.sql`) gives
  `terminal-cleanup-backlog` its own budget, so an operator can warn on a saturated cleanup without
  tightening `retention-lag`. `queue_health_policy` gains `terminal_cleanup_backlog_ms` and
  `application_terminal_cleanup_backlog_ms`, with a 6 h default. The migration starts each from its
  row retention counterpart and carries an override of `row_retention_lag_ms` over. Reverting
  `row_retention_lag_ms` no longer reverts the backlog budget. `sync_queue_health_policy_v2` seeds
  all six budgets. `sync_queue_health_policy_v1` keeps its signature and no longer moves the backlog
  budget. `override_queue_health_policy_v1` and `revert_queue_health_policy_v1` accept
  `terminal_cleanup_backlog_ms`, and the health document reports `budgets.terminalCleanupBacklogMs`
  (SM-1197).

### Added

- `@stablemates/workhorse-knex` is an optional adapter. It preserves native PostgreSQL statements
  and parameters on the pinned Knex route. The tested Objection recipe shares the model-write
  transaction with enqueue, and callers keep transaction and resource ownership. Its peer
  dependencies pin Knex 3.3.0 and `pg` 8.23.1 (SM-1118).
- `DashboardHost.handle(request, context?)` accepts an optional `DashboardRequestContext`. A
  fetch-native host sets its `clientAddress` from its own transport (SM-1168).
- `workhorse dashboard` accepts a repeatable `--trusted-proxy <address-or-cidr>`, and reads
  `WORKHORSE_DASHBOARD_TRUSTED_PROXIES` as a comma-separated list. Any flag replaces the whole
  variable. `dashboardNodeMiddleware` and `DashboardCommandOptions` take the same list as
  `trustedProxies`. For a request from a listed proxy, login throttling counts the rightmost
  `X-Forwarded-For` or `Forwarded` hop that is not a listed proxy. The list is empty by default,
  and a malformed entry stops the listener at startup (ADR 0094, SM-1177).
- An unexpected dashboard schema-compatibility failure emits
  `workhorse.dashboard.compatibility_check_failed` (SM-1168).
- `ChildTaskOptions` is exported from the package root (SM-1169). `dashboardPageMax` is exported
  as the one dashboard page limit (SM-1171).

### Fixed

- `runChild`, `runChildren`, and `runChildrenAll` join existing children after their task type's
  contract advances. Replay retries a contract conflict with the stored versions. It rebuilds under
  those versions when the current contract rejects the payload. Changed payloads and child sets
  still raise `ChildConflictError` (SM-1105).
- A producer that never called `syncContracts()` retries a contract mismatch with the contract
  definition it fetched. Before, it failed with "Contract policy changed again while retrying
  enqueue" and aborted the caller's transaction. The Objection recipe, which builds a new adapter
  per transaction, can enqueue a task type whose contract another process installed (SM-1170).
- A worker no longer waits without limit while shutting down. Closing the reserved heartbeat
  connection no longer waits for a connect stuck behind an exhausted pool, and it releases a client
  that arrives later. `UNLISTEN` gets 1,000 ms before the listener destroys its connection
  (SM-1169).
- A `WorkhorseMetricsObserver` `onError` reporter that throws or rejects is written to
  `console.error` instead of becoming an unhandled rejection (SM-1166).
- The dashboard's activity chart shows loading, error, and stale states with a Retry button. It
  never draws one query's bars under another query's controls. Its series keys no longer collide
  when group names differ only by `.` and `_`, or when a group is named `bucket` or `other`
  (SM-1171).
- The `@stablemates/workhorse-drizzle` README states that a `forTransaction` queue must not outlive
  its transaction (SM-1170).

### Dependencies

- `@stablemates/workhorse` and the Drizzle, Prisma, TypeORM, and Kysely adapters require `pg`
  8.23.1 or a later 8.x release.

### Recipes and documentation

- New tested recipes: transactional enqueue with MikroORM through Kysely (SM-1111), signed Stripe
  invoice acceptance (SM-1117), signed Slack approvals with durable decisions (SM-1120), and
  durable GitHub issue triage (SM-1121). The integration pages are grouped by category (SM-1142).
- The site documents expected PlanetScale PostgreSQL compatibility (SM-107).
- The architecture reference is split into one page per area under
  [`docs/architecture/`](docs/architecture.md) (SM-1131). The guides are rewritten scenario-first
  with collapsed reference blocks (SM-1146, SM-1151), and the README and architecture pages gain
  Mermaid diagrams (SM-1130).

### Demo

- The demo passes each client's address to the dashboard login throttle. Five wrong passwords from
  one visitor no longer lock every visitor out for a minute (SM-1188).

## 0.6.1 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43**, Node.js **22** or newer, and PostgreSQL **15** or newer.

**0.6.1 exists to publish the Python distribution with provenance.** The 0.6.0 Python distributions
on PyPI have no PEP 740 attestations, and the 0.6.1 distributions have them. The
[Python changelog](python/CHANGELOG.md) describes the release workflow fix. No package changes its
code. The npm packages have no changes, and every package releases at 0.6.1 to keep one version
across the registries ([ADR 0050](docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)).

**A 0.6.0 database needs no migration.** 0.6.1 adds no migration, so the final schema version is
**52** and the SDK compatibility floor stays at schema version **43**. An installation on 0.5
follows the [0.6.0 upgrade steps](#060--2026-10-02).

## 0.6.0 — 2026-10-02

The npm packages, Python distribution, Go module, Rust crate, and Ruby gem release from one source commit.

Requires **schema v43**, Node.js **22** or newer, and PostgreSQL **15** or newer.

**Upgrade: migrate the schema before any 0.6 process starts.** Migrations 0045 through 0053 only
add, so the upgrade is a rolling deployment. Run `workhorse schema migrate`, then roll out the new
processes. The final schema version is **52**. The SDK compatibility floor stays at schema version
**43**, so a 0.5.0 process keeps working on version 52. Each migration commits on its own, so
each SQL fix below takes effect when its migration commits. Version 52 includes them all.

**An installation that runs cold export stops its exporters across migration 0052.** That migration
repairs the export ledger so each segment covers one UTC day. It cannot stop an upload already in
flight, and such an upload would overwrite a corrected day's object. Upgrade in this order:

1. Stop every cold exporter, and let each finish its object and manifest uploads.
2. Keep cold export enabled, so retention keeps waiting for the export.
3. Run `workhorse schema migrate`.
4. Restart the exporters after the migration commits.

An installation that never enabled cold export needs no extra step. The
[cold export guide](docs/guides/335-cold-export.md#a-day-is-a-utc-day) explains the repair and the
warnings it raises.

**A handler result PostgreSQL cannot store now fails only its task.** jsonb refuses a NUL character
and an unpaired surrogate. Such a result used to reach the completion statement, whose refusal
stopped the worker and left the task leased. The worker now fails the attempt under the task's
retry policy with a `TypeError` and the message `<task type> result contains a NUL character or an
unpaired surrogate, which PostgreSQL jsonb cannot store`. On the fast tier the other members of a
completion batch still complete. A database error during completion still stops the worker.

**Breaking: contract schemas can no longer use `pattern` or `patternProperties`.** The SDKs' regular
expression engines accept different syntax and match differently, so one contract could validate
differently in each language.
[ADR 0039](docs/decisions/0039-use-a-restricted-json-schema-contract-profile.md) now leaves both
keywords out of the contract profile. Every SDK rejects such a schema with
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
[ADR 0039](docs/decisions/0039-use-a-restricted-json-schema-contract-profile.md) now names two reference forms: `#`, the root schema, and `#/$defs/<name>`, where
`<name>` is a key of the root `$defs`. Every SDK rejects the schema for any other reference, with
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

**The demo deployment contract names schema version 52 as the final version.**
`typescript/demo/DEPLOYMENT.md` said the build ships version 51 and that migration finishes there.
Migration 0053 had already made the final version 52. The contract now says 52, and a test compares
it with the generated schema version. The cold-export outage stays at the step to version 51, which
migration 0052 takes.

SQL fixes, each in its own additive migration:

- Migrations 0045 and 0046: schedule-run retention health follows the daily history pass, and a pass
  that has not run yet is dated from the oldest expired run.
- Migration 0047: a NULL limit, lease, or bucket count is rejected before any lock. A NULL limit
  passed straight to `claim_many_v1` used to lease every claimable task.
- Migration 0048: `claim_many_v1`, `claim_one_v1`, `claim_policy_batch_v1`, and
  `complete_many_and_claim_v1` raise SQLSTATE `0A000` under repeatable read or serializable
  isolation. Under repeatable read, two claims could start more tasks than a budget's `maxActive`
  allows.
- Migration 0049: `prune_terminal_tasks_v1` no longer stalls on redrive sources that younger
  redrive targets pin. A bulk redrive used to stop terminal pruning for good.
- Migration 0050: `sync_budgets_v1` takes each `workhorse:budget:<name>` lock in name order. A
  concurrent claim could fail with SQLSTATE `23514` or leave a start uncharged.
- Migration 0051: `fast_complete_many_v1`, `fast_heartbeat_many_v1`, `heartbeat_v1`, and
  `heartbeat_many_v1` read the clock after taking the row lock. A fast completion could accept, and
  a heartbeat could renew, a lease that expired while the function waited for the lock.
- Migration 0052: the cold-export segment claim and `stat_buckets_v1` step a fixed UTC day whatever
  the session `TimeZone` is. The migration adds `cold_export_dataset_utc_midnight_check` and
  `cold_export_segment_utc_day_check` and repairs the ledger, as the upgrade steps above describe.
- Migration 0053: `sync_schedule_definitions_v2` takes the
  `workhorse:schedule-namespace:<namespace>` lock, so it no longer deadlocks with
  `fire_due_schedules_v2`.

`@stablemates/workhorse`:

- `Worker` rejects a non-finite, fractional, or out-of-range timing option at construction. This
  covers `leaseMs`, `heartbeatMs`, `pollMs`, `maintenanceIntervalMs`, `maintenanceRoutinePollMs`,
  `registryIntervalMs`, `scheduleCatchupLimit`, and a fixed `retryDelayMs`. `heartbeatMs` must be at
  least 1 and below `leaseMs`. `registryIntervalMs: 0`, `pollMs: 0`, and `retryDelayMs: 0` stay
  valid.
- Contract schemas compile with Ajv's `strict: false` and `strictNumbers: true`. A profile schema
  that another SDK accepts, such as a union `type`, now loads in TypeScript too.
- An enqueue whose cached contract rejects the payload reloads the definition once and validates
  again. An operator's new `currentVersion` or larger payload limit no longer fails locally.
- External wait names, the `requestedBy` actor, and the admin audit actor and reason are counted in
  code points, as PostgreSQL counts them.
- A durable handler call on a fast-tier task that a fallback full-tier claim returned resolves the
  queue tier, then rejects with `FastTierUnsupportedError`. It touches no durable state and runs no
  callback.
- The package exports `connectionPoolOf` and the `ConnectionPool` type, so the dashboard server
  resolves a database's pool the way a worker does.
- The documentation states that metrics need `registerOpenTelemetry()`.

`@stablemates/workhorse-drizzle`:

- The adapter binds only the parameters PostgreSQL would bind. It used to treat a `$N` inside a
  string literal, quoted identifier, comment, or function body as a parameter, which broke
  `installSchema` and `migrateSchema` through the adapter.

`@stablemates/workhorse-dashboard-server` and `@stablemates/workhorse-dashboard`:

- The host answers every non-POST request under `{basePath}/rpc` with 405 and `Allow: POST`.
- Every read is bounded, including reads through an ORM adapter and the retention preview. The
  Drizzle and TypeORM adapters always attach a pool. The Prisma and Kysely adapters attach one only
  when given their pool option. A database with no pool is still read unbounded.
- Under `redactErrorStacks`, the host also withholds worker stacks from the error copy in lifecycle
  event details.
- System health lists every check with its own state. Rate limits show as Throttling, and
  concurrency and shared budgets show as Limiting.
- Every count groups its digits.
- The dashboard uses Mantine 9.6.3.

Demo:

- An operator mutation holds its slot until its work settles, and the host bounds how long a request
  is handled.
- Operator redrives stay within the pending-work budget across both tiers.

## 0.5.0 — 2026-09-28

The npm packages, Python distribution, Go module, and Rust crate release from one source commit.

Requires **schema v43**, Node.js **22** or newer, and PostgreSQL **15** or newer.

**Breaking: a 0.4.x database upgrades offline, across one contract step.** Migration 0025 adds the
fast tier and SQL protocol version 5. It is a contract step shipped in a minor release, which
[ADR 0077](docs/decisions/0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md) §6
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
floor moves from schema version 18 to 43 and the protocol floor from 1 to 5, because the SDKs now
call functions that migrations up to 0044 add.

**Add a fast task tier.** A fast-tier queue records one `fast_task_outcome` row per task instead of
the attempt and event history, and keeps its live state in `fast_task_runtime`. Tasks take
`uuidv7` identities, and `complete_many_and_claim_v1` completes a batch and claims the refill in
one statement. A fast-tier queue refuses dependencies, child tasks, concurrency keys, budgets,
debounce, throttle, and concurrency or rate-limit policies with SQLSTATE `P1007`. The client raises
that as `FastTierUnsupportedError`, naming the queue, the feature, and the batch ordinal. A queue
moves tiers only while it is empty
([ADR 0077](docs/decisions/0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md)).

- Add `Admin.setQueueTier(queue, tier, audit)` and `Admin.setQueueHistory(queue, settings)`, with the
  `QueueTier` and `QueueHistorySettings` types. `setQueueHistory` opts a fast-tier queue into
  attempt or claim history. The CLI adds the guarded `workhorse admin set-tier` and
  `workhorse admin set-history`, and `workhorse admin queues` reports each queue's tier and history.
- Batch fast-tier completions with a fused refill claim. The worker's `cohorts` option splits its
  slots into fixed shares that each complete and claim together. The default is 1 below a
  concurrency of 8 and otherwise one cohort per eight slots, between 2 and 8, capped by the pool's
  spare connections. `Queue` adds `completeAndClaim` and `claimFast`, with the `CompletionClaim` and
  `CompletionClaimResult` types.
- Fail only the oversized row when a fast-tier batch carries a result past the size limit, instead
  of the whole batch. The client measures a result the way PostgreSQL does.
- Add `fast_task_outcome` to `ColdExportDataset`.
- Keep overlapping batched claims in flight, so a worker fills free slots while a claim is still
  running
  ([ADR 0076](docs/decisions/0076-keep-overlapping-batched-claims-in-flight-to-fill-worker-slots.md)).
- Claim policy- and rate-limited tasks as a set, and send a capacity notification only when a
  release frees a full cap. The notification is serialized with claims, so a worker cannot miss it.
- Shard the admission counters, so claims on a governed queue no longer serialize on one counter
  row ([ADR 0082](docs/decisions/0082-shard-the-admission-counters.md)). A plain full-tier claim
  also costs less.
- Skip the notification claim delay while claims keep finding work.
- Start a long-running worker's first claim beside its startup maintenance pass
  ([ADR 0078](docs/decisions/0078-start-a-long-running-workers-first-claim-beside-its-startup-maintenance-pass.md)).
- Release dependents through a pending-prerequisite counter, planned once per session and applied
  per statement. A dependent enqueue holds its prerequisites against completion, and an enqueue
  batch locks its prerequisites before its first request.
- Enqueue full-tier batches set-based. A batch with several invalid members can report a different
  member's error than before.
- Settle a parent whose child is already terminal when it is created. Migration 0032 repairs parents
  an earlier release left waiting.
- Detect and repair dependency counter drift. `Admin.listDependencyDrift(limit?)` lists it,
  `Admin.repairDependencyDrift(audit, limit?)` repairs it, and `MAX_DEPENDENCY_DRIFT_LIMIT` bounds
  both. `workhorse admin repair-dependencies` runs the same repair, with `--dry-run` to list it; a
  repair needs `--reason`, `--env`, and confirmation. Each repaired dependent records a
  `dependency_counter_repaired` event, which the dashboard's event filter offers.
- Lock fast-tier rows in task ID order, and release a fused claim's row locks before they can
  deadlock
  ([ADR 0081](docs/decisions/0081-release-a-fused-claim-lock-before-it-can-deadlock.md)).
- Resend a fenced write and the concurrency policy sync when PostgreSQL chooses them as a deadlock
  victim, up to three attempts. Inside a caller's transaction the original deadlock error is raised.
- Keep the worker running when its heartbeat connection's backend is terminated.
- Add a Tier column to the dashboard Queues page. `dashboard_queues_v1` returns `tier`,
  `recordAttempts`, and `recordClaims`.
- Keep JIT compilation out of the dashboard task detail read, and link a schedule's tasks to that
  schedule's queue on the Schedules page.
- Add the `workhorse.complete.batch_size` and `workhorse.queue.tier` metrics and the
  `workhorse.queue.tier_set` log event.
- Move every optional package's peer range on `@stablemates/workhorse` to `>=0.5.0 <0.6.0`.

## 0.4.0 — 2026-09-23

The npm packages, Python distribution, Go module, and Rust crate release from one source commit.

Requires **schema v18**, Node.js **22** or newer, and PostgreSQL **15** or newer.

**A 0.3.x database upgrades in place.** Run `workhorse schema migrate` from a deployment step before
any process from this release starts. It applies migration 0024 and leaves the installation at
schema version 24. The step is additive: it replaces one read function. No table changes, no
database is dropped, and no data is lost. The compatibility floor stays at version 18.

**The Rust crate joins the release train.** `workhorse` publishes to crates.io from the same `v*`
tag as the npm packages, and its notes live in [`rust/CHANGELOG.md`](rust/CHANGELOG.md).

- Measure row retention lag against the history gate the prune applies. `prune_terminal_tasks_v1`
  keeps a terminal task until daily history retention passes its `history_through_at`, but queue
  health counted a row held only by that gate as lag. The measured lag climbed toward a day between
  history passes, so health read Degraded for most of every day. Migration 0024 replaces
  `queue_health_v1` so both eligible boundaries apply the prune's predicate. A history pass that
  stops advancing still shows as task event and attempt history lag.
- Fit the dashboard Workers table on a laptop viewport without horizontal scrolling. Schedules
  become a calendar icon with a hover card, the Paused badge moves to the placement line, queues
  stack one per line, and a long worker name is truncated in the middle with the full name on hover.
- Bound the dashboard login body. A non-numeric or unsafe `Content-Length` returns 413, and a
  streamed body past `MAX_LOGIN_BODY_BYTES` returns 413 without being buffered.
- Enforce dashboard mutation authorization in the RPC middleware, so a read-only dashboard refuses a
  mutation with `FORBIDDEN` before any handler runs.
- Substitute the dashboard's runtime configuration and module URLs literally, so a `$` pattern in a
  value is no longer expanded.
- Document the dashboard's security boundaries in
  [`docs/dashboard-security-review.md`](docs/dashboard-security-review.md).
- Move every optional package's peer range on `@stablemates/workhorse` to `>=0.4.0 <0.5.0`.

## 0.3.0 — 2026-09-21

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v18**, Node.js **22** or newer, and PostgreSQL **15** or newer.

**A 0.2.x database upgrades in place.** Run `workhorse schema migrate` from a deployment step before
any process from this release starts. It applies migrations 0010 through 0023 and leaves the
installation at schema version 23. Every step is additive: it replaces read and transition functions
or adds one, and 0023 also releases the dependency edges a cancellation abandoned. No table changes,
no database is dropped, and no data is lost.

**A process from this release refuses a schema below version 18.** The compatibility gate's floor is
now derived from the newest function the SDKs call, rather than held at 1 by hand. A lagging
installation is refused at startup instead of failing on its first dashboard read, after the process
has taken work. Migrating before any new process starts is what the deployment contract already
asks for, so a pipeline that follows it sees no change.

**0.1.x support is dropped.** The migration chain now starts at the 0.2.0 baseline, schema version 6
([ADR 0073](docs/decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)). Workhorse
0.2.1 is the last release that migrates a database below the baseline: reach the baseline with
0.2.1, then upgrade to this release. The refusal names it. The 0.1.x line had no production
installation, which is what made the chain prunable.

- Give every worker a connection pool, and reserve one heartbeat connection from that pool. A worker
  whose pool cannot lend one refuses to start, naming the capacity it found, the capacity it needs,
  and the opt-out. `sharedHeartbeats` takes heartbeat rounds back to the shared pool, which is how a
  single connection or a small pool runs
  ([ADR 0071](docs/decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)).
- Remove `notificationPool` from the Prisma, TypeORM, and Kysely adapters. TypeORM finds its pool
  through `dataSource.driver.master`, and Prisma and Kysely take one through the adapter option
  `pool`. Drizzle keeps finding its pool through `$client`.
- Release a task whose type a worker has no handler for, instead of failing it. `release_owned_v1`
  returns the claim to its queue with the attempt intact, appends a `released` event the dashboard
  timeline labels, and charges the held lease to the execution-timeout budget. During a rolling
  deployment the old release no longer spends the retry budget of a type only the new release runs.
- Keep every task running through a heartbeat round that fails, and retry on the next beat. Each
  attempt keeps its own lease watchdog: once one lease passes with no accepted renewal, the attempt
  submits `lease_expired`, aborts its handler, and records `lease_lost` without failing the attempt.
- Warn once when a worker starts without a listener. Polling is the correctness mechanism, so a
  missing listener costs latency rather than correctness, but it is no longer silent.
- Release a canceled dependent's incoming dependency edges. A dependent canceled while it was still
  blocked used to hold its prerequisite's identity against retention, which queue health reported as
  `retentionPruneStarved`.
- Never skip a busy schedule occurrence. The firing pass takes each occurrence's advisory lock
  itself and ends evaluation for that definition when another transaction holds it, so a manual fire
  that rolled back no longer strands an occurrence. The pass also reads its evaluation instant from
  the database clock rather than the caller's.
- Keep expiration timers armed past 24.8 days.
- Refuse a debounce replacement once a task has started.
- Hold a per-budget lock during budget admission, so two claims cannot admit past one budget.
- Compare promotion and recovery scans against one stable time.
- Name `pg_temp` in every history-day staging reference. A caller's `search_path` can no longer
  redirect maintenance to a table of the same name in a writable schema.
- Lock only the row a claim takes. A claim on a queue whose keys are all saturated wrote a row lock
  for each of the 100 rows it sampled; it now writes none, and an admitting claim writes one.
- Skip the enqueue dependency block for a request that declares no prerequisite. Measured on 200
  dependency-free tasks in one call, the median fell from 70.599 ms to 44.287 ms.
- Give the three SDKs one failure envelope. An unredacted failure carries exactly name, message, and
  stack, and a redacted one carries the two fields `redact_error_details_v1` writes. A thrown
  non-Error now records a null stack rather than omitting the field.
- Render the dashboard only when a poll changed something. An unchanged poll writes no state, a
  changed one commits once rather than twice, each row compares the fields it draws, and the task
  drawer is fetched the first time an operator opens one.
- Bound every dashboard task read, serve the queue health snapshot from cache, bin activity once per
  poll, and compress RPC answers. A withheld task value is shown by size until an operator asks for
  it.
- Tell sunsetting workers from replacements on the Workers page. A Started column carries an exact
  timestamp on hover, and a draining or offline worker renders an inert Claims cell that says why
  instead of a switch that controls nothing.
- Refuse a dashboard request whose `Host` is not the dashboard's own address. Bound RPC bodies, hide
  stacks off loopback, and return to the mount after login.
- Order generated spec properties by declaration site. An unrelated declaration elsewhere in the
  repository can no longer reorder the `dashboard/v1` schemas or the Go and Python bindings.
- Document that a signal or human wait which omits its timeout expires after seven days, and that
  the expiry is terminal.
- Move the dashboard to Mantine 9 and pin zod 4.6.5. `taskFailures.rangeStart` and `rangeEnd` now
  require seconds in their ISO datetime, which RFC 3339 requires and which every first-party caller
  already sends.
- Move every optional package's peer range on `@stablemates/workhorse` to `>=0.3.0 <0.4.0`.

## 0.2.1 — 2026-09-18

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1**, Node.js **22** or newer, and PostgreSQL **15** or newer.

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

Requires **schema v1**, Node.js **22** or newer, and PostgreSQL **15** or newer.

**A 0.1.5 database upgrades in place.** This is the first release that ships migrations. Run
`workhorse schema migrate` from a deployment step before any process from this release starts. It
applies migrations 0002 through 0006 and leaves the installation at schema version 6. No database is
dropped and no data is lost.

- Add named budgets that span queues. `Queue.syncBudgets()` declares a namespace of budgets,
  `Queue.listBudgets()` reads them, and an enqueue names one through `budget`. A budget caps the
  unexpired active tasks that name it, refills one shared token bucket, or does both
  ([ADR 0067](docs/decisions/0067-add-named-budgets-that-span-queues.md)).
- Skip missed schedule occurrences by default. Each schedule carries a `catchupPolicy` of `skip`,
  `latest`, or `all` and a durable evaluation position. A schedule that a paused deployment left
  behind no longer enqueues every occurrence it missed. Existing schedules take `skip`
  ([ADR 0066](docs/decisions/0066-skip-missed-schedule-occurrences-by-default.md)).
- Ship the cold history export ledger behind the rollup watermark. `Queue.setColdExportPolicy()` and
  `Queue.getColdExportStatus()` drive it, and retention holds a day until an exporter reports it
  copied. Export is off on a clean install and no exporter ships with this release
  ([ADR 0068](docs/decisions/0068-export-cold-history-behind-the-rollup-watermark.md)).
- Derive the history partition horizon from the preparation cadence, so a slower maintenance
  schedule still prepares each partition before a writer needs it.
- Bound every dashboard read procedure to the page it returns. `DashboardQueueHealthReader` resolves
  a `DashboardQueueHealthDocument` where it resolved `unknown`.
- Split the dashboard browser bundle into page chunks and serve its assets compressed and cached.
- Document two tenancy tiers. One database per tenant is the boundary Workhorse enforces; a shared
  database carries the tenant on the concurrency key, a budget, and a tag
  ([ADR 0069](docs/decisions/0069-isolate-tenants-by-database-and-carry-tenant-identity-as-task-metadata.md)).
- Move every optional package's peer range on `@stablemates/workhorse` to `>=0.2.0 <0.3.0`.

## 0.1.5 — 2026-09-14

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1**, Node.js **22** or newer, and PostgreSQL **15** or newer.

**A 0.1.4 database must be dropped and reinstalled.** This release re-cuts schema v1 to separate
deployment-owned schedule activation from durable operator pauses and to retain maintenance-run
history; no migration exists between 0.1.4 and 0.1.5.

- Preserve operator schedule pauses across deployment synchronization, removal, and re-addition.
  The dashboard distinguishes deployment configuration from the effective state and requires
  confirmation before Resume can enqueue bounded catch-up occurrences.
- Record recent maintenance executions with phase timings, errors, and affected-row counts. The
  Schedules page shows those runs and supports exact event time ranges.
- Use opaque, versioned task cursor URLs while continuing to accept old JSON cursors, link task
  menus directly to scoped event history, and keep event pagination beside its table.
- Report the version of the TypeScript, Python, or Go SDK serving the dashboard instead of baking a
  version into the shared browser bundle.
- Publish deployment guidance for Kubernetes, schema-first rollouts, worker draining, connection
  budgets, and host administration.

## 0.1.4 — 2026-09-11

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1**, Node.js **22** or newer, and PostgreSQL **15** or newer.

**A 0.1.x database must be dropped and reinstalled.** This release renames the unit of work from
"job" to "task" on every surface and re-cuts the schema baseline in place; no migration exists
between 0.1.3 and 0.1.4 ([ADR 0064](docs/decisions/0064-rename-the-unit-noun-from-job-to-task.md)).

- Rename every `Job*` type, `jobId` field, `HandlerContext.job`, and `Admin.getJob`, `listJobs`,
  and `getJobTimeline` to their `Task` spellings; `ChildJobRequest` becomes `ChildTaskRequest`.
- Rename the schema: `workhorse.job` and its companion tables, every `job_id` column and
  `p_job_id` parameter, `list_jobs_v1`, `dashboard_job_detail_v1`, and the `workhorse_jobs`
  notification channel, which is now `workhorse_tasks`. `RedactedJobError` becomes
  `RedactedTaskError`.
- Rename the OpenTelemetry names: `workhorse.jobs.*` instruments become `workhorse.tasks.*`,
  `workhorse.job.*` span events and attributes become `workhorse.task.*`, and the `{job}` unit
  becomes `{task}`. Saved dashboards and alerts on the old names stop matching.
- Rename the `workhorse` CLI subcommands `admin jobs` and `admin job` to `admin tasks` and
  `admin task`; positionals are `<task-id>` and the TUI view is `tasks`.
- Rename the `dashboard/v1` procedure `jobDetail` to `taskDetail` and every `job*` request and
  response field to its `task*` spelling; the contract is rewritten in place rather than
  versioned.
- Rename scheduled maintenance from "task" to "routine": `maintenanceTaskPollMs` becomes
  `maintenanceRoutinePollMs`, `maintenance_state.task_name` becomes `routine_name`, and the cron
  page lists `maintenance.routines`.
- Rename the documentation slugs `/docs/job-dependencies` and `/docs/child-jobs` to
  `/docs/task-dependencies` and `/docs/child-tasks`; the old URLs redirect.

## 0.1.3 — 2026-09-10

The npm packages, Python distribution, and Go module release from one source commit.

Requires **schema v1**, Node.js **22** or newer, and PostgreSQL **15** or newer.

- Improve task and event tables with readable status labels, compact columns, full hover text,
  and task ID copy controls.
- Add worker and search filters to Events, and show task tags and accepted enqueue modes in details.
- Share task actions between listings and details, with cancellation confirmation and an optional reason.
- Keep task menus responsive on long pages and reset pagination when selecting a task view in the sidebar.
- Remember chart visibility and task drawer width, and clarify rate-limit labels on Queues.

## 0.1.2 — 2026-09-10

Published to npm from one source commit shared with the Python distribution and the Go module,
tagged `v0.1.2`. Workhorse stays a public beta on the `0.x` line.

Requires **schema v1**, Node.js **22** or newer, PostgreSQL **15** or newer. CI exercises Node.js 22
and 24 and PostgreSQL 15 through 18.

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

Published to npm from one source commit shared with the Python distribution and the Go module,
tagged `v0.1.0`. This is the first version without a prerelease suffix
([ADR 0050](docs/decisions/0050-release-0-1-0-without-a-prerelease-suffix.md)). Workhorse stays a
public beta on the `0.x` line.

Requires **schema v1**, Node.js **22** or newer, PostgreSQL **15** or newer. CI exercises Node.js 22
and 24 and PostgreSQL 15 through 18.

### Changed

- **The TypeScript policy reads are renamed to match Python and Go.** `Queue.concurrencyPolicies`
  becomes `Queue.listConcurrencyPolicies`, `Queue.rateLimitPolicies` becomes
  `Queue.listRateLimitPolicies`, and `Admin.concurrencyPolicies` becomes
  `Admin.listConcurrencyPolicies`. Every language now names the read the same way as
  `list_concurrency_policies` and `ListConcurrencyPolicies` already did. The old names remain as
  `@deprecated` aliases that call the new methods for the rest of the `0.x` line, so no call site
  breaks now; they are removed in `1.0.0`.
- **TypeScript type names.** Ten exported types take the names the Python and Go SDKs already
  share: `EnqueueIdempotency` becomes `Idempotency`, `EnqueueDebounce` becomes `Debounce`,
  `EnqueueThrottle` becomes `Throttle`, `JobDependencies` becomes `Dependencies`,
  `ScheduleJobDefinition` becomes `ScheduledJob`, `SendSignalResult` becomes
  `SignalDeliveryResult`, `SendSignalStatus` becomes `SignalDeliveryStatus`,
  `CompleteHumanWaitResult` becomes `HumanWaitCompletionResult`, `CompleteHumanWaitStatus` becomes
  `HumanWaitCompletionStatus`, and `ExternalWaitListOptions` becomes `ExternalWaitQuery`. Every old
  name is still exported as a deprecated alias of its replacement, so no code has to change on this
  release. The aliases are removed in `1.0.0`.
- **Dashboard contract.** Every shared wire type in `dashboard/v1/procedures.json` now carries the
  `Dashboard` prefix. Eight `$defs` entries are renamed: `CancelStatus`, `SignalDeliveryStatus`,
  `HumanWaitCompletionStatus`, `Json`, `QueueHealthReason`, `QueueHealthReasonCode`,
  `RetentionPolicyImpact`, and `MaintenanceLoopCadences` gain the prefix, and the generated Go and
  Python bindings rename their types to match. Those types are core types that reach a dashboard
  response, so without the prefix `go/dashboard` declared a second `CancelStatus` beside `go`'s own
  and `workhorse.dashboard_v1` declared a second one beside `workhorse.types`. Generated bindings
  carry no aliases, so a Go or Python caller that names one of the eight updates the name.
  `@stablemates/workhorse-dashboard-server/wire` keeps `MaintenanceLoopCadences` as a deprecated
  alias of `DashboardMaintenanceLoopCadences` for the rest of the `0.x` line. No request or
  response payload changes, so an HTTP client of the dashboard is unaffected and
  `dashboard/v1/conformance.json` and `dashboard/v1/manifest.json` are unchanged.
- All nine packages move from `0.1.0-beta.2` to `0.1.0`, and every peer range on
  `@stablemates/workhorse` becomes `>=0.1.0 <0.2.0`. A later prerelease of this line is a
  `0.2.0-beta.N`; a published version is never reissued.
- Install commands name no version. `support.json` states each command once, every README and
  documentation page copies it, and a test fails any surface that disagrees.
- **The schema command is the one exception, and it now has two forms.** A TypeScript project runs
  `npm exec --no -- workhorse schema install`, which resolves the binary from its own
  `node_modules` and never installs anything, so the schema tool and the application match by
  construction. A Python or Go project has no `node_modules` and pins instead:
  `npx --package @stablemates/workhorse@0.1.0 workhorse schema install`, at the version of the SDK
  it depends on. A schema tool behind the application leaves a schema the application refuses to
  start against, so the pin is a deployment requirement rather than a preference. A test keeps the
  pinned literal equal to the published version.
- The installation page links to the compatibility matrix instead of restating the supported
  floors, and documents the verification step: run `workhorse schema status --json` after migrating
  and before the first process from the new release starts, and fail the deploy on a non-zero exit.
- Every GitHub release attaches `schema.sql`, so a Python or Go developer with no Node.js toolchain
  can create a development database with `psql -f schema.sql`. The installation page names the
  release that carries the file and the command that downloads it, pinned to the same version as
  the schema tool, because a reader on a host with no checkout has no `schema.sql` to apply
  otherwise. That path carries none of the CLI's guards and is documented for development only.
- The documentation site publishes one agent-facing layer. `/docs/for-ai-agents` is the entry point
  that every landing surface and `llms.txt` name, every documentation page has a Markdown twin at
  its URL plus `.md` served as `text/markdown`, and `llms-full.txt` carries the whole corpus.
- `SECURITY.md` names the private reporting channel and states that only the latest `0.x` minor of
  each package line receives fixes.
- **Ordered migrations start here.** The `0.1.0` clean-install artifact is frozen as
  `sql/releases/0001.sql`, and from `0.2.0` every schema change ships as an ordered, immutable step.
  Inside a major line a migration only adds, so a client accepts any installed schema at or above
  the version it was built against, and a deployment upgrades in place while its running processes
  keep working. Run `migrateSchema` from a deployment step before processes from the new release
  start; nothing migrates automatically.
  ([ADR 0053](docs/decisions/0053-start-migrations-at-0-1-0-and-keep-them-additive.md))
- `workhorse schema status` reports where the installed schema sits and whether this build accepts
  it as two separate fields. `schema.state` is now `not-installed`, `behind`, `current`, or `ahead`
  in place of `drift`; `schema.compatible` and `schema.refusal` carry the verdict, and the exit code
  follows `compatible`. A schema ahead of the running build is accepted, so a deployment gate no
  longer fails the normal middle of a rolling upgrade. The report prints the same sentence
  `assertSchemaCompatible` throws.
- **Schema.** `workhorse.valid_tags` is renamed `workhorse.valid_tags_v1`, so every function in the
  schema now carries a version suffix and can be superseded without breaking its callers.
  `workhorse.dashboard_run_task_now_v1` is removed: the Python and Go dashboard backends now call
  the audited four-argument `workhorse.run_task_now_v1`, which the TypeScript dashboard server
  already used. A dashboard run-now action is therefore audited in all three languages, and its
  `promoted` event records the actor, the reason, and the request identity.
- **Removed from `@stablemates/workhorse`.** Five identifiers left the package index because no
  application called them. `queueHealthFromDocument` and `QueueHealthDocument` existed so the
  dashboard server could convert a raw `queue_health_v1` row; the dashboard now calls
  `Admin.health()`, and the raw row shape, which leaked SQL column names and string-typed counts,
  is private to core. `Failpoint`, `InjectedCrashError`, and `WorkerOptions.failpoint` were a
  crash-injection hook for this repository's own worker tests and benchmarks; they are marked
  internal and no longer appear in the published type declarations. Nothing about worker behaviour
  changes.
- **`@stablemates/workhorse-dashboard` and `@stablemates/workhorse-dashboard-server` export each
  public name from one subpath.** Six names are removed. `TaskActivityGroup` and
  `TaskActivityPeriod` leave the dashboard's `.` subpath: they restated `DashboardActivityGroupBy`
  and `DashboardActivityPeriod` member for member, and those are the names Python and Go already
  carry. `./presentation` no longer re-exports `dashboardJobEventTypes` or
  `dashboardAttemptOutcomes`; import them from `./wire`, which owns them. `CompleteDashboardOptions`
  leaves `./wire`, `sql` and `DashboardSql` leave the dashboard-server `./server` subpath, and
  `DashboardWorkspaceLink` is now exported from `./server` alone rather than also from `.` and
  `./client`. The three were internal: the bare `sql` collided with the `drizzle` and `kysely`
  template tags in a consumer namespace, and `dashboardDatabase(database)` already returns the
  `DashboardDatabase` that `createDashboardHost` accepts, so no consumer builds a fragment.
- **`@stablemates/workhorse-dashboard-server/server` names every controller type and stops
  exporting its read model.** A host that implements `DashboardTaskController` can now name the
  types its methods return: `DashboardRunNowResult`, `DashboardSignalTaskResult`, and
  `DashboardCompleteHumanWaitResult` join the already-exported `DashboardCancelTaskResult`, and
  `DashboardCancellationAuditContext`, which `cancelTask` receives, is exported beside
  `DashboardAuditContext`. Python and Go already generated the first three. In the other direction,
  `readDashboardEvents`, `readDashboardEventDetail`, `readDashboardWorkers`, and
  `DashboardEventsQuery` are removed from the subpath. They were three of the read model's thirteen
  readers, exported for no stated reason; the read model is the implementation of `dashboardRouter`,
  which is where read-only mode, the worker-management decision, and error-stack redaction are
  applied. Read through the procedures the dashboard already mounts instead. The same subpath is
  re-exported by `@stablemates/workhorse-dashboard/server`, so both packages change together.
- **The idempotency wire family takes the `Dashboard` prefix every other wire name has.**
  `IdempotencyEvidence` becomes `DashboardIdempotencyEvidence`, `readIdempotencyEvidence` becomes
  `readDashboardIdempotencyEvidence`, `hasIdempotencyEvidence` becomes
  `hasDashboardIdempotencyEvidence`, and `idempotencyEventDetailKeys` becomes
  `dashboardIdempotencyEventDetailKeys`. Every old name stays as a `@deprecated` alias for the rest
  of the `0.x` line and is removed in `1.0.0`. `MaintenanceLoopCadences` is unchanged, because
  Python and Go share that name.

- **A client declares a schema floor and no ceiling, and the database declares which clients it
  still serves.** The startup check refused any schema newer than the version the build was
  compiled against, which would have turned the first in-place migration into an outage for the
  length of a rolling deployment. A build cannot know which later release stops serving it, so the
  ceiling comes from the database instead: `workhorse.protocol_version` records the SQL protocol
  versions the installed schema still serves, and a client whose protocol is absent from that list
  refuses. Below the oldest served version is `schema-too-new`; above the newest is
  `schema-too-old`. A schema that records nothing enforces nothing. `readProtocolVersions` reports
  the list, and the Python and Go checks read the same rows.
- **The standalone dashboard server sets browser protections, because it owns its whole origin.**
  Every response from `startDashboardServer` now carries `Content-Security-Policy`,
  `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, and `X-Robots-Tag`, and no
  response references a remote origin. `createDashboardHost` still sets none: an embedded host
  shares the application's origin, and two `Content-Security-Policy` headers on one response
  intersect rather than override, so a policy set here could quietly narrow an application that
  already has a stricter one. The dashboard-server README, the authentication guide, and the
  dashboard page on the site print the policy an embedder copies.

### Added

- `SchemaCompatibilityError` is exported from `@stablemates/workhorse`. `assertSchemaCompatible`
  throws it instead of a bare `Error`, so a TypeScript caller can catch a schema or protocol
  mismatch by type the way a Python caller catches `ProtocolCompatibilityError` and a Go caller
  matches `*CompatibilityError`. Its `code` is one of `schema-not-installed`, `schema-too-old`,
  `schema-too-new`, `client-protocol-too-old`, or `client-protocol-too-new` — the same five strings
  the other two SDKs use — and `installedVersion` and `expectedVersion` name the two versions that
  disagree. A database the check cannot read at all still throws a plain `Error`, because an
  unreachable database is not a verdict about versions.
- `workhorse schema status --json` adds `schema.refusalCode` beside `schema.refusal`, so a
  deployment gate can branch on the same code the process that starts after it would throw.
- **Every worker records what it is, not only where it runs.** The baseline carries three nullable
  columns on `workhorse.worker_registry` — `client_protocol_version`, `sdk_language`, and
  `sdk_version` — and the TypeScript, Python, and Go workers all report them at registration and on
  every heartbeat that refreshes the row. They answer two questions the registry could not. A
  rolling deploy runs more than one build at once, so the dashboard worker view now shows which SDK
  and version each worker runs. And `workhorse schema contract` may only retire a protocol once no
  worker still speaks it, which is evidence that had nowhere to live
  ([ADR 0057](docs/decisions/0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md)).
- `workhorse schema status --json` adds a `fleet` block: one entry per distinct client protocol
  version, counting the workers that heartbeated inside their own lease, with a `note` stating that
  producers never register so the counts are worker evidence and not an inventory. A client that
  calls the SQL protocol directly without reporting the three is counted under a null version.
- **A wrong database URL gets a sentence, not a stack.** Every `workhorse` command that reaches
  PostgreSQL used to answer an unreachable or refused database with six frames of `node_modules`
  internals, and none of them said which of `--database-url`, `WORKHORSE_DATABASE_URL`, or
  `DATABASE_URL` supplied the value. It now prints one line naming the failure, the host and port
  when the driver reports them, and the source it resolved, and it never prints the URL itself
  because that routinely carries a password. Socket and DNS failures, PostgreSQL's `08` and `28`
  SQLSTATE classes, and `3D000` are recognised; anything else keeps its stack, and both still
  exit 1.
- The `workhorse init` options `--dir` and `--force` are documented in
  [`docs/architecture.md`](docs/architecture.md), which also lists the commands the published
  `workhorse` binary owns. Neither flag changed; they were previously visible only in
  `workhorse init --help`.

- **The `workhorse admin` CLI covers every operator action that previously needed a browser.**
  `admin purge <queue>` joins cancel, redrive, pause, and resume as a guarded command, and
  `admin pause-worker <worker-id>` and `admin resume-worker <worker-id>` take one worker out of
  rotation and put it back. All three demand `--env` naming the connected database, then `--yes` or
  an interactive retype of the target, and all three require `--reason`. `purge` prints the deleted
  row count and emits it as `deletedCount` under `--json`; the two worker commands emit the stored
  `WorkerPauseResult`.
- **Three read-only `admin` commands answer what a stalled durable handler is waiting on.**
  `admin checkpoints <job-id>` renders the restart boundaries a handler passed and
  `admin waits <job-id>` its durable timer waits, both narrowing to one record with `--name`.
  `admin external-waits` is the fleet-wide question: every pending human decision and signal wait,
  merged oldest first with a `KIND` column. Under `--json` it emits a `human` and a `signal` page
  that advance independently through `--human-cursor` and `--signal-cursor`.
- **The dashboard redrives a dead letter from the listing that shows it.** `dashboard/v1` gains
  `redriveTask` and `redriveDeadLetters` additively; no existing procedure or field changes. The
  discarded listing redrives one task from its row menu and a bounded page of the failures its
  filters select from a control above the table. Both reach `Admin.redrive` and `Admin.redriveMany`
  through `createDashboardOperatorControllers`, so the embedded, standalone, and demo hosts serve
  them from one factory, and both are attributed to the operator the server authenticated rather
  than to a name the browser supplied. `DashboardTaskController` gains `redriveTask` and
  `redriveDeadLetters`, and `DashboardRedriveResult`, `DashboardRedriveFilter`, and
  `DashboardRedriveBatch` are exported from `@stablemates/workhorse-dashboard-server/server` beside
  the other controller result types.
- `migrateSchema` accepts `lockTimeoutMs`, and `SCHEMA_MIGRATION_LOCK_TIMEOUT_MS` is its 5s
  default. An `ALTER TABLE` takes `ACCESS EXCLUSIVE`, and PostgreSQL queues every later statement on
  that table behind the waiting acquisition, so an unbounded wait turned one long worker
  transaction into a stalled queue. The timeout bounds the migration body alone: waiting for a peer
  migrator on the advisory lock stays unbounded, because that wait is expected. A step that gives
  up rolls back atomically, so the recovery is to end the blocking transaction and rerun.

### Fixed

- The published `@stablemates/workhorse` tarball no longer ships the benchmark suite.
  `dist/src/cli/benchmark.*` and the whole `dist/benchmarks/` tree were built and packed even
  though `benchmark` is not a `bin` entry and not a command of the `workhorse` dispatcher, adding
  roughly 620 kB of unreachable modules to every install. `tsconfig.build.json` now
  excludes the benchmark CLI the way it already excluded `reset-db`, and drops the benchmark
  harness from the build. Both stay repository scripts, run from source through `pnpm benchmark`
  and `pnpm db:reset:*`; no importable API is removed, because neither module was reachable from
  the package `exports`.
- The demo no longer replays the schema on startup against a database that already holds it.
- The poll-cadence conformance fixture in `protocol/v1/runtime.json` holds the worker at each empty
  poll, so every language runtime's cadence test observes the same schedule.

- The dashboard withholds a persisted attempt stack from the Events drawer too. `redactErrorStacks`
  was applied in `jobDetail` and nowhere else, so a host that withheld a stack from task detail
  handed the same stack to the same browser through `dashboard_event_detail_v1`, one click away.
  `readDashboardEventDetail` now takes the flag and defaults it to false, exactly as
  `readDashboardJobDetail` does.
- `workhorse init` reads the lockfile the installer actually wrote when a project declares no
  `packageManager`, instead of defaulting to pnpm, and the npm branch prints `npm exec --no --`
  rather than the unqualified `npx` form the installation page warns about, which resolves whatever
  package on the registry carries that name. It also states that `workhorse dashboard` needs
  `@stablemates/workhorse-dashboard`, which nothing said before.
- `ajv`'s `fast-uri` dependency moves off five High advisories inside the published closure. None is
  reachable through Workhorse, which constructs `ajv` with `validateFormats: false` and requires
  every `$ref` to be a local fragment, and which issues no request from a parsed URI at all. The
  bump costs a lockfile line and is taken anyway.

### Upgrade notes

- **Schema version.** `0.1.0` installs schema version 1, which is the permanent migration baseline.
  It ships no migration step: the worker client identity columns are part of the baseline rather
  than an upgrade on top of it, so `register_worker_v1` carries them and no `_v2` exists. The first
  entry in `sql/migrations/` arrives with the first schema change after this release.
- **Schema baseline.** `0.1.0`'s baseline is not the one
  `0.1.0-beta.2` installed: `workhorse.valid_tags` was renamed and
  `workhorse.dashboard_run_task_now_v1` was removed. A database installed by any beta reports
  version 1 and passes `assertSchemaCompatible`, yet holds the old function names. You must recreate the database and
  install the new baseline with `npm exec --no -- workhorse schema install`.
  This is the last release that asks for a recreation: from `0.1.0` the schema is frozen as the
  migration baseline, and later releases upgrade a database in place.
- **Dashboard bindings.** A Go or Python backend that names `dashboard.SendSignalStatus` or
  `dashboard.CompleteHumanWaitStatus` from the generated dashboard bindings renames those
  references to `SignalDeliveryStatus` and `HumanWaitCompletionStatus`. Generated code carries no
  deprecated alias. The TypeScript names all keep one, so a TypeScript project needs no edit.
- **Removed exports.** Code that imported `queueHealthFromDocument` or `QueueHealthDocument` should
  read the snapshot through `Admin.health()`, which returns the same `QueueHealth`. Code that
  imported `Failpoint` or `InjectedCrashError`, or that set `WorkerOptions.failpoint`, was using a
  test hook that was never part of the supported surface; there is no replacement.
- **Dashboard imports.** If a build breaks on a missing dashboard name, move the import to the
  subpath that now owns it: `dashboardJobEventTypes` and `dashboardAttemptOutcomes` to `./wire`,
  `DashboardWorkspaceLink` to `@stablemates/workhorse-dashboard-server/server`, and
  `TaskActivityGroup` and `TaskActivityPeriod` to `DashboardActivityGroupBy` and
  `DashboardActivityPeriod` on `./wire`. Nothing replaces `sql`, `DashboardSql`, or
  `CompleteDashboardOptions`, which were never meant to leave their package. The renamed
  idempotency names still resolve under their old spellings until `1.0.0`, so that rename needs no
  action in `0.x`.

## 0.1.0-beta.2 — 2026-09-01

Published to npm from commit `856cdcf354aa83a3acf8ee67043145adb9c99e09`, tagged
`v0.1.0-beta.2`.

First published line. Requires **schema v1**, Node.js **22 or 24**, PostgreSQL **15 through 18**.

### Changed

- The unpublished `0.1.0-beta.1` tag stopped before its first registry upload because npm parsed a
  relative tarball path as GitHub shorthand. Publication now uses an explicit local path.
- All nine npm packages, the Python distribution, and the Go module use the Apache
  License, Version 2.0. Contributions require the agreement in `CLA.md`.

### Added

- `@stablemates/workhorse`: the schema ships as a single baseline at version 1. Nothing has been
  published, so the pre-release migration history was squashed into `sql/schema/current.sql` rather
  than carried as steps no deployment could ever have applied. `workhorse.protocol_version` records
  the served SQL protocol versions independently of the `workhorse.schema_migration` history;
  `readProtocolVersions` and `workhorse schema status` report it. The migration framework —
  `migrateSchema`, `workhorse schema migrate`, the `workhorse:schema-migration` advisory lock, and
  atomic per-step rollback — remains and has nothing to apply until the first ordered step ships at
  1.0.0. Upgrade steps: recreate the database. Development worktrees run `pnpm worktree:setup`.

- `@stablemates/workhorse`: durable PostgreSQL job queue with at-least-once delivery, leases and fencing,
  cooperative cancellation, deadlines and execution timeouts, durable waits, progress and
  checkpoints, dead letters and redrive, enqueue idempotency keys, persisted retry policies,
  queue and per-key token-bucket rate limits,
  declarative recurring schedules, versioned payload and result contracts, durable JSON size
  limits, operator redaction, automated history retention, and a durable worker registry.
- `@stablemates/workhorse`: database-authoritative maintenance and retention settings with application
  defaults, operator overrides, per-setting provenance, revert operations, and bounded retention
  impact previews.
- `@stablemates/workhorse`: versioned dashboard read views and a planner-estimate function that isolate
  the dashboard server from private table changes.
- `@stablemates/workhorse`: strict job priority from 0 through 100 across direct, batched, delayed, and
  recurring enqueue, with FIFO order inside each priority and preservation through retries,
  promotion, and redrive.
- `@stablemates/workhorse`: PostgreSQL-owned keyed debounce and throttle windows with structured enqueue
  outcomes, atomic batch and transaction behavior, and shared safe key diagnostics.
- `@stablemates/workhorse`: durable dependency edges keep jobs blocked until every prerequisite satisfies
  its fan-in terminal policy. Bounded lineage and job queries expose those edges, while health
  snapshots and per-queue telemetry report dependency pressure.
- `@stablemates/workhorse`: bounded dependency fan-in with terminal policies, plus fenced child creation
  and result joining through `HandlerContext.runChild` and `HandlerContext.runChildren`.
- `@stablemates/workhorse`: child lineage survives retry and cancellation, redrive keeps the source tree
  immutable, retention avoids parent-child cleanup cycles, and health, metrics, and dashboard
  detail expose bounded orchestration evidence.
- `@stablemates/workhorse`: named signal waits release worker leases, and application or authenticated
  dashboard callers can deliver bounded payloads exactly once at the waiting-state transition.
  Callers can shorten the PostgreSQL-owned timeout; unanswered boundaries fail terminally.
- `@stablemates/workhorse`: named human waits retain bounded decision context, release worker leases, and
  resume once after an application or authenticated dashboard operator supplies a bounded result.
  They share the signal-wait timeout and terminal failure contract.
- `@stablemates/workhorse`: `Worker.handleBatch` for compatible full and linger-bounded partial batches,
  with explicit per-job success or failure outcomes, independent retries, leases, contexts, fencing,
  cancellation, timeout handling, policy accounting, priority order, and bounded batch telemetry.
- `@stablemates/workhorse`: transactionally consistent `Queue.health()` snapshots — one SQL statement
  for every correctness-sensitive value, size-capped history scans with explicit lower-bound
  flags, PostgreSQL estimates separated under `observations`, and caller-overridable health
  budgets producing machine-readable `status.reasons` shared by the `workhorse health --json`
  exit code, the benchmark invariants, and the dashboard verdict.
- `@stablemates/workhorse`: the `workhorse` CLI — `init`, `schema install`, `schema status`, `worker`,
  `dashboard`, `health`, `bench`, and `bench competitors`.
- `@stablemates/workhorse`: the `workhorse admin` command set — inspection of jobs, queues, schedules,
  failures, workers, and maintenance state with table and `--json` output, plus guarded `cancel`,
  `redrive`, `pause`, and `resume` that require an explicit verified `--env` target and
  confirmation — and the `workhorse tui` terminal application rendering the same views over the
  same administrative client and safety checks.
- `@stablemates/workhorse`: notification-assisted worker dispatch through one process-local
  `workhorse_jobs` listener per node-postgres pool, with queue routing, reconnect backoff, and
  jittered bounded polling as the durable fallback.
- `@stablemates/workhorse-drizzle`: Drizzle ORM provider with caller-owned transactions.
- `@stablemates/workhorse-prisma`: Prisma ORM provider with caller-owned interactive transactions and optional
  node-postgres notification connections.
- `@stablemates/workhorse-typeorm`: TypeORM provider with caller-owned `EntityManager` transactions and optional
  node-postgres notification connections.
- `@stablemates/workhorse-kysely`: Kysely provider with caller-owned transactions and optional node-postgres
  notification connections.
- `@stablemates/workhorse-otel`: explicit OpenTelemetry registration for the vendor-neutral core
  telemetry contract, with host-owned API peers and no import side effect.
- `@stablemates/workhorse-dashboard`: the operator dashboard, its framework-neutral `Request`/`Response` host,
  a settings page with audited policy changes, and a Connect-style Node bridge for Express,
  Connect, and Fastify.
- `@stablemates/workhorse-dashboard-server`: single-administrator sessions protect standalone dashboard reads
  and mutations, including credential rotation, login throttling, secure cookies, container secret
  files, and a supported container that requires an HTTPS public origin for remote listeners.
- `@stablemates/workhorse-dashboard-contract`: the type-only standalone server contract shared by the core CLI
  and dashboard package, so both compile against one optional embedding boundary.
- Language-neutral SQL protocol conformance fixtures under `protocol/v1`, covering compatibility,
  canonical enqueue requests, lifecycle scenarios, runtime behavior, and structured errors for
  TypeScript and future language clients.
- `typescript/examples/agentic-flow.mjs` and `pnpm example:agentic-flow`, demonstrating a durable
  agent loop built from checkpoints, child jobs, a durable timer, rate limits, and an approval
  signal.
- A supported-version contract: `MINIMUM_POSTGRES_MAJOR`, `SUPPORTED_POSTGRES_MAJORS`,
  `MINIMUM_NODE_MAJOR`, `SUPPORTED_NODE_MAJORS`, and `readPostgresSupport` are exported from
  `@stablemates/workhorse`, exercised by the CI matrix, and reported by `workhorse schema status`.
- `@stablemates/workhorse`: `WorkhorseError`, the base class every error Workhorse raises now extends, so
  one `instanceof` test recognizes a rejected call without enumerating seventeen class names.
- `@stablemates/workhorse`: `databaseErrorCode`, `expectOneRow`, and `MissingRowError`. `databaseErrorCode`
  reads a SQLSTATE through the wrappers an ORM adds around a driver error; `expectOneRow` takes the
  single row a statement is defined to return and throws `MissingRowError` naming that statement
  when the result is empty.
- `@stablemates/workhorse`: the shared adapter core an ORM provider is built from — `QueryError`,
  `rowsToQueryResult`, `attachNotificationPool`, `createProviderQueryable`, and
  `createProviderAdapter`, alongside the existing `createWorkhorseAdapter`. A provider now supplies
  only how its ORM runs a statement; error translation, the result shape, the notification
  capability, and the transaction wiring are owned once. What an adapter must guarantee is written
  down in [`docs/architecture.md`](docs/architecture.md).
- npm provenance on every published tarball.

### Changed

These changes precede the first publication, so no deployment upgrades through them. They are
recorded because the pre-release dashboards and ADRs in this repository name the retired
instruments.

- **Breaking:** `@stablemates/workhorse` now publishes only the `workhorse` binary. Replace
  `workhorse-health`, `workhorse-bench`, and `workhorse-bench-competitors` with `workhorse health`,
  `workhorse bench`, and `workhorse bench competitors`. The CLI rejects unknown options, supports
  both string-option spellings, provides help at each command depth, and uses exit 64 for usage
  errors. `schema status --json` separates schema drift from PostgreSQL support. `health --json`
  preserves the machine-readable health output; human output is now the default.

- `@stablemates/workhorse`: health snapshots and per-queue metrics now count rejected signal deliveries
  and human decisions over a trailing 24-hour window. A partial event index bounds these polling
  reads to recent rejection evidence instead of scanning all retained event history.

- **Breaking:** `@stablemates/workhorse`: every SQL function is at version 1. `claim_v3`,
  `heartbeat_v2`, `list_jobs_v2`, `list_job_timeline_v2`, `list_dead_letters_v2`, and
  `register_worker_v2` lost suffixes that recorded compatibility windows nobody could have been
  inside. `enqueue_many_v2` became `enqueue_many_v1`, and the internal batch function that held
  that name became `enqueue_batch_v1`. The single-queue `register_worker_v1` shim is gone; the
  multi-queue signature owns the name. Existing development worktrees must run
  `pnpm worktree:setup` once to recreate their dedicated databases.

- **Breaking:** `@stablemates/workhorse`: the rolling-statistics cadence is maintenance policy rather
  than a worker option. `WorkerOptions.statisticsRollupIntervalMs` is removed; set
  `statisticsRollupIntervalMs`, and the newly policy-owned `statisticsGroupLimit` and
  `statisticsRecomputeBuckets`, through `Queue.syncMaintenancePolicy` or an operator override.
  `rollup_stats_v1` now reads all three from `maintenance_policy`, gates itself on the interval
  (`Queue.rollupStatistics({ force: true })` bypasses the gate), and its signature is
  `(p_force, p_now, p_max_buckets)`. The baseline schema carries the three policy columns and their
  provenance. The dashboard
  settings page shows the new settings and derives recommendations from measured state — arrival rate against the terminal-cleanup ceiling, retention lag, a stalled or
  opted-out rollup, and default-partition spill — in `DashboardSettingsPage.recommendations`.

- `@stablemates/workhorse`: metric instruments are created on first emission and re-created when the
  global meter provider changes. An application may now install its OpenTelemetry SDK after
  importing `@stablemates/workhorse` and still receive metrics; previously every instrument bound to
  whichever provider existed at import, so a later SDK silently received nothing.
  [ADR 0024](docs/decisions/0024-metrics-instrument-lifecycle.md) records the measurement behind
  this.
- `@stablemates/workhorse`: two instrumentation modules emitted separately on the same lifecycle events.
  They are now one. `typescript/core/src/metrics.ts` is deleted; `typescript/core/src/telemetry.ts` owns every instrument, and
  `WorkhorseMetricsObserver` moves to `typescript/core/src/metrics-observer.ts`. The package export is unchanged —
  `WorkhorseMetricsObserver` is still exported from `@stablemates/workhorse` — and no other export from
  either module was public.
- `@stablemates/workhorse`: `JobValueSizeLimitError` extends `WorkhorseError` rather than `RangeError`.
  Code testing `instanceof RangeError` on it must test `instanceof JobValueSizeLimitError` or
  `instanceof WorkhorseError` instead. Its name, message, and fields are unchanged.
- `@stablemates/workhorse`: enqueue and redrive idempotency conflicts are now recognized through an ORM's
  error wrapper rather than only on the error object the driver threw. A conflict raised inside a
  Drizzle, Prisma, TypeORM, or Kysely transaction reaches the caller as
  `EnqueueIdempotencyConflictError` or `RedriveIdempotencyConflictError` instead of the adapter's
  own query error.
- `@stablemates/workhorse`: the duplicated instruments are retired in favor of one name per event.
  `workhorse.job.enqueued` becomes `workhorse.jobs.enqueued`, `workhorse.job.claimed` becomes
  `workhorse.jobs.claimed`, `workhorse.lease.recovered` becomes `workhorse.leases.expired`,
  `workhorse.job.cancellation` becomes `workhorse.jobs.cancellation`, `workhorse.job.redrive`
  becomes `workhorse.jobs.redrive`, and `workhorse.job.count` becomes `workhorse.jobs.count`.
- `@stablemates/workhorse`: `workhorse.job.execution` becomes `workhorse.handler.executions`, and its
  `workhorse.job.outcome` attribute becomes `workhorse.handler.outcome`. The
  `workhorse.job.execution.duration` histogram is removed; `workhorse.handler.duration` now carries
  the outcome attribute and times the same activation in **milliseconds rather than seconds**.
  Dashboards and alerts that read the retired histogram need both the new name and the new unit.

- `@stablemates/workhorse-dashboard`: `DashboardClient` is inferred from the router that serves it rather than
  written out a second time by hand. The method names and shapes are the ones the dashboard already
  spoke, so a host built against the packaged client needs no change; a host that answered a
  slightly different shape now hears about it from the type-checker. Filter arguments that were
  typed as `string` are now the vocabulary the router accepts — `events({ types })` takes event
  types and attempt outcomes, exported as `DashboardEventTypeFilter`. Adding a procedure is an edit
  to the router alone.
- `@stablemates/workhorse-dashboard`: the server read model uses core-owned versioned views and functions. Its
  core peer range now permits independent patch releases within the same minor line.

### Upgrade notes

There is no prior published release, so there is nothing to upgrade from. For the shape future
entries take:

- **Schema version.** `installSchema` is clean-database only and refuses to touch an existing
  versioned schema. A release that bumps the schema version is installed into a fresh schema, with
  the previous one drained rather than migrated in place.
- **Runtime and schema must match exactly.** Deploy so that no process runs against a schema version
  it was not built for; a mixed fleet mid-deploy is not supported.
- **PostgreSQL below the minimum is refused at installation.** `installSchema` fails with the
  server's reported version instead of failing part way through `sql/schema.sql`.
