# Upgrade notes

An upgrade note states what changes for an operator when a deployment moves from one release to
the next. Each section below covers one minor line, newest first. It names the migrations, the
schema version, and the steps that the upgrade needs.

[Compatibility and support boundary](compatibility.md) states the schema guarantees that every
upgrade keeps. Each changelog states the full changes of its release.

## Upgrade from 1.5.0 to the next release

Run `workhorse schema migrate` with the new build. The command applies migrations 0146 through 0149 and leaves the schema at version 148.
This change does not raise the floor, so it stays 143. SQL protocol 5 does not change.

| Migration                                          | Schema | Change                                                          |
| -------------------------------------------------- | ------ | --------------------------------------------------------------- |
| `0146-bound-filtered-claim-lookups.sql`            | 145    | Read the filtered claim window only once.                       |
| `0147-start-worker-task-pages-from-the-worker.sql` | 146    | Start a worker-filtered task page from the tasks of the worker. |
| `0148-match-a-task-search-to-names-and-ids.sql`    | 147    | Match the dashboard task search to names and IDs.               |
| `0149-select-several-dashboard-filter-values.sql`  | 148    | Select several values in a dashboard filter.                    |

When PostgreSQL statistics report an empty `task` table, a full-tier worker could read the same
1,000 ready rows for each task. Migration 0146 fixes the lookup for all SDKs. You do not need to
change handlers or queue policies.

A task list of the dashboard that selects a worker with no recent task could exceed the read timeout.
Migration 0147 fixes the list for the dashboard host of each SDK.

The new function keeps its `EXECUTE` grants and reads no table or view that the old function did not read.
You do not need to change the grants of a dashboard role.

Migration 0148 changes the search of the dashboard task list. The search finds a task by its type,
its queue, its full ID, or the start of its ID. It no longer finds a text in the middle or at the end
of an ID. The change also applies to the `search` input of the `tasks` and `tasksCursor` procedures.

Migration 0149 lets an operator select several queues, workers, and task types on the Tasks page and
on the Events page. If a dashboard of the new release reads an older schema, one value in each filter
still works. For several values, the page shows a warning until you apply the migration.

In Go, the dashboard input and output types have new fields. `apidiff` permits them, but a positional
literal of these types can fail to compile. Use field names in the literal.

## Upgrade from 1.4.2 to 1.5.0

Run `workhorse schema migrate` with 1.5.0 before you deploy its clients.
The command applies migrations 0141 through 0145 and leaves the schema at version 144.
The SDK schema floor rises from 134 to 143. SQL protocol 5 does not change.

| Migration                                  | Schema | Change                                               |
| ------------------------------------------ | ------ | ---------------------------------------------------- |
| `0141-claim-past-exhausted-budgets.sql`    | 140    | Retry without exhausted budgets.                     |
| `0142-widen-task-priority-checks.sql`      | 141    | Widen four checks without scanning the tables.       |
| `0143-accept-negative-task-priorities.sql` | 142    | Validate the checks and accept negative priorities.  |
| `0144-durable-task-lifecycle.sql`          | 143    | Add durable task operations and termination.         |
| `0145-weighted-budget-waits.sql`           | 144    | Keep weighted waits separate from exhausted budgets. |

Migration 0141 lets existing workers [claim past exhausted budgets](architecture/lifecycle.md#key-limits-and-the-policy-window)
without a new priority or queue. Migration 0142 briefly blocks reads and writes.
Migration 0143 scans the tables while workers can read and write.
Migration 0144 briefly locks `task`, `task_runtime` and `task_signal_inbox` to add columns.
Migration 0145 prevents a claim from skipping a budget in a later round only because the first
task costs more than the available tokens. If migration stops at version 141 or 142, the new
clients refuse writes. They accept version 143, but it lacks the weighted budget fix.
Complete the migration before you start the new clients.

Upgrade all workers, producers and dashboard hosts before you use a negative priority.
Reload open dashboards. Older hosts reject a page cursor that contains a negative priority.
Keep priorities at 0 or higher during a rolling upgrade. Existing tasks keep their priority.

### Enable the new task operations

The new functions use the caller's privileges. Existing workers also call some of them after
migration. If you restrict grants, pause affected callers before migration. Check these grants
before you resume them:

- Callers that record failure or cancellation need to read `task.compensation_role` and
  `task_compensation` and insert into `pending_task_compensation`.
- Tick callers need `EXECUTE` on `dispatch_task_compensations_v1(integer)` and permission to
  enqueue cleanup. They must read, update and delete pending rows, update `task.compensation_role`
  and record `task_compensation.cleanup_task_id`.
- Checkpoint and continuation callers need access to the new role, mode and operation records.
  Permit callers must also update `task_runtime.checkpoint_mode`.
- Callers that register compensation must read `task.payload_redact_keys`.
- Inbox callers need access to `task_signal_inbox.is_task_update` and `EXECUTE` on the corresponding
  helper, `send_inbox_signal_internal_v1` or `receive_signal_internal_v1`. Check legacy signal waits
  for read access to the new column. Keep termination permission separate from ordinary cancellation.

Run `workhorse schema status --json` with the new build. Check that `schema.compatible` is true.
Use a new handler version for [checkpoint retries](architecture/lifecycle.md#checkpoint-retries),
[compensation](architecture/lifecycle.md#compensation) and
[task updates](architecture/lifecycle.md#published-state-and-task-updates). Start matching workers
before you enqueue those tasks. An older task can lack [the history that excludes a prior permit](architecture/data-model.md#checkpoint-retries-and-compensation).
Keep a worker running ticks at read committed for cleanup dispatch.
[Termination](architecture/lifecycle.md#termination) needs no version and does not stop the process.

### Select the TypeScript handler and replay API

Existing handlers can keep `worker.handle`, `HandlerContext` and `replayHandler`. The six original
replay kinds do not change. To use the new operations on a full-tier task:

1. If producers still enqueue tasks without a version, [give the old handler a version](guides/132-handler-changes.md#select-a-handler-version-when-you-enqueue-a-task) first.
   Have producers select it. Wait for tasks without a version to finish. A versioned worker can also claim those tasks.
2. Register a `VersionedHandler` with `worker.handleVersioned(type, version, handler)`.
   Its `VersionedHandlerContext` adds checkpoint retries, compensation, published state and task updates.
3. Test the handler with `replayVersionedHandler` and `VersionedDurableState`. Catch
   `VersionedHandlerReplayError` separately from `HandlerReplayError`. The original `replayHandler`
   rejects the new state fields. Test cleanup dispatch and update receipts with a live worker.
4. Start the new worker. Keep the old worker for tasks that still select its version.
5. Set `handlerVersion` to the new version when you enqueue new tasks.

## Upgrade from 1.4.1 to 1.4.2

Before migration, make any cleanup action safe to repeat with a late callback.
Run `workhorse schema migrate`. The command applies migration 0140 and leaves the schema at version 139.
This change does not raise the floor, so it stays 134. SQL protocol 5 does not change.

| Migration                             | Schema | Change                                   |
| ------------------------------------- | ------ | ---------------------------------------- |
| `0140-retry-task-group-callbacks.sql` | 139    | Retry missing callbacks on worker ticks. |

The migration waits up to 5 seconds for the lock to add two nullable columns to `workhorse.task_group`.
The runner's lock timeout option does not change this limit. The migration then builds a partial
index concurrently. The step is not atomic. If it stops, check for an invalid `task_group_callback_retry_idx`.
Before you drop the index, make sure no other migrator is building it. Follow the
[recovery steps](schema-lifecycle.md#non-transactional-steps) before you rerun the migration.

If you grant access by column, pause affected callers
before migration. Grant `SELECT` and `UPDATE` on `callback_failures` and `callback_retry_at` to
each role that can finish a group, run a tick or restart retries. Retention also needs `SELECT`
on `callback_retry_at`. Without `SELECT` on both new columns, a group finish can roll back the
last member outcome even if the callback would succeed.

Tick callers need the same grants as a caller that enqueues group callbacks. They also need
`EXECUTE` on `workhorse.retry_due_task_group_callbacks_internal_v1(integer)`. Verify the grants
before you resume the callers.

New failures can retry as soon as the functions change, even with older workers. Check that a worker
runs maintenance at read committed. The migration does not replay old failures. To recover one,
first confirm that your application did not replace the work. Follow the
[callback recovery procedure](architecture/task-groups.md#create-and-callbacks) before retention deletes the group.

## Upgrade from 1.4.0 to 1.4.1

Run `workhorse schema migrate` before you deploy the dashboard. The command applies migration 0139 and leaves the schema at version 138.
This change does not raise the floor, so it stays 134. SQL protocol 5 does not change.

| Migration                                  | Schema | Change                                                     |
| ------------------------------------------ | ------ | ---------------------------------------------------------- |
| `0139-bound-dashboard-worker-activity.sql` | 138    | Change how the activity chart reads outcomes and attempts. |

The migration replaces two functions. It keeps their `EXECUTE` grants and does not rewrite task history.
If your dashboard role can read only the dashboard views, grant it `SELECT` on `workhorse.task_outcome`,
`workhorse.fast_task_outcome`, and `workhorse.attempt_history` before you migrate.
The documented read-only role already has these permissions.

**Only for upgrades from 1.3.x:** Read the [1.4.0 upgrade steps](#upgrade-from-13x-to-140) first.
Prepare the grants for migration 0135 before you migrate. Migration 0138 updates existing outcomes in batches.
The Go module did not ship at 1.4.0. If you use Go, apply the 1.4.0 API changes when you upgrade to 1.4.1.

## Upgrade from 1.3.x to 1.4.0

Before migration, [check grants for restricted callers](#function-grants-for-restricted-callers).
Even a 1.3.x process can finish a group without its callback. Follow the [upgrade order](#upgrade-order).

Go adds `BudgetCost *int`, `HandlerVersion *string` and `CancelWithParent bool` to `EnqueueOptions`.
If a literal sets fields by position, name each field before you upgrade. Keyed literals still compile.

If you use a Java record pattern to deconstruct `EnqueueOptions`, add three components at the end
in this order: `budgetCost`, `handlerVersion` and `cancelWithParent`. Then recompile.
The earlier constructors still work.

### Breaking change: dashboard count values

The `taskCounts` response can now include a `countAccuracy` object alongside the numeric counts.
For 1.4.0 only, a [compatibility exception](versioning.md) covers this TypeScript change in `@stablemates/workhorse-dashboard-server/wire`.
`DashboardTaskCounts` no longer fits `Record<string, number>`.
Add `countAccuracy` to exhaustive key maps for `DashboardTaskCounts` and `DashboardManagedQueueRow`.
Use `dashboardTaskFilters.map(filter => counts[filter])` instead of `Object.values(counts)` to read only the numbers.

In Python, the new `TypedDict` key is optional. Read the named counts instead of all the dictionary values.
In Go, `apidiff` permits the new fields, but positional literals can fail to compile.
Use keyed literals for `DashboardTaskCounts`, `TaskCountsOutput` and `DashboardManagedQueueRow`.
Rust, Ruby, JVM and .NET hosts pass the JSON through without a new count type.

### Breaking changes: TypeScript unions and dashboard requests

For 1.4.0 only, the [compatibility exceptions](versioning.md) cover these TypeScript changes and the stricter `dashboard/v1` request checks.

Four public unions now accept more values. This breaks TypeScript source compatibility for exhaustive callers.
Update each exhaustive `Record` map and `switch` statement, then recompile against the new declarations:

- `DurableKind`: handle `receive`.
- `EnqueueIdempotencyConflictField`: handle `handlerVersion`.
- `DashboardSignalTaskResult['status']`: handle `conflict` in the dashboard, not in the queue's `SendSignalStatus`.
- `DashboardTaskEventType`: handle `checkpoint_permit_scheduled` and `checkpoint_permit_elapsed`.

[ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md) makes `WorkhorseLogEvent` non-exhaustive.
It does not extend that rule to these four types.

If you implement `HandlerContext`, including in a test double, add `continueAsNew`, `cooldown`, `receiveSignal`,
`runChildIn`, `runChildrenIn` and `runChildrenAllIn`. If you construct result objects, set `BudgetStatus.cooldownUntil`
and `WorkerRegistryEntry.workerName`. Use `null` for no cooldown or no name.

If you send dashboard RPC requests directly, check the [rules for keys and numbers](architecture/dashboard.md#request-numbers).
The hosts can now reject a request body that an earlier host accepted.
[ADR 0132 (SM-2131)](decisions/0132-read-each-request-number-as-json-parse-reads-it-in-each-dashboard-host.md#amendment-of-2026-12-12)
sets one rule for all seven `dashboard/v1` hosts. The field comparison does not check raw JSON tokens.

### Breaking change: the SDK generates the worker ID (SM-2138)

1.4.0 makes a one-time exception to SemVer. There is no deprecation period.
Each worker gets a read-only ID at construction, even without registration. Do not parse its suffix.

- Remove the worker ID option or change it to a display name. Rebuild applications that use the
  removed members. Use `workerName` in TypeScript, Java and Kotlin, `worker_name` in Python, Ruby
  and Rust, and `WorkerName` in Go and .NET. Use `workhorse.worker.worker-name` in Spring Boot and
  `Workhorse:Worker:WorkerName` in .NET configuration. Shorten labels to 1 through 256 UTF-8 bytes.
- In Go, use keyed `WorkerRegistryEntry` literals to allow for the new `WorkerName` field.
  Read the generated ID with `worker.WorkerID()`.
  If you construct the anonymous structs in `dashboard.DashboardSettingsPage.Workers` or `dashboard.SettingsOutput.Workers`,
  add `WorkerName *string` immediately after `ID` with the tag `json:"workerName,omitempty"`.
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
require schema 134. Old callers can still use `register_worker_v1`, which writes a null name.

The SDK rejects `workerId`, `worker_id`, `WorkerID` or `WorkerId` as a worker option, even with a
name. Remove `workhorse.worker.worker-id` and `Workhorse:Worker:WorkerId` from host configuration.
The label does not select a worker. See [ADR 0135](decisions/0135-generate-worker-ids-and-let-applications-name-workers.md)
for each SDK input. Migration 0122 keeps SQL protocol 5 and requires no contract step.

### Upgrade order

1.4.0 adds the statistics export. It also refuses a task type and each queue name of a
worker of more than 256 UTF-8 bytes. A name that 1.3.x accepts can thus become an error.
Check grants before migration. You can roll out the new processes in stages after migration.

If you deploy the TypeScript dashboard with `@stablemates/workhorse` 1.0.x through 1.3.x, migrate with 1.4.0 first.
The host checks only the minimum schema version of the installed core. With an earlier core, it returns HTTP 500
for a signal conflict or a task type that exceeds the size limit during redrive.

1. Stop enqueuing parents that request a child with a task type over 256 UTF-8 bytes.
   If new work must continue, give new parents a different task type. Use the shorter child task
   type in the new handler. Keep the old handler for existing parents.
2. Find parents that can replay a stored child request. This read-only query lists parents that
   are not terminal and have a stored child request with a task type over 256 UTF-8 bytes.
   It includes single children and child sets. On a large table, use a `statement_timeout` to
   limit the time that the query can take.

   ```sql
   SELECT DISTINCT child.parent_task_id
   FROM workhorse.task_child AS child
   JOIN workhorse.task_runtime AS parent ON parent.task_id = child.parent_task_id
   WHERE octet_length(child.request_fingerprint->>'type') > 256;
   ```

3. Let the old parents reach a terminal state before you rename the child task type. If you migrate
   earlier, keep the old type for their replays until they reach a terminal state. Workhorse compares
   the whole request on replay. A different type causes a replay conflict.

   The query does not show parents that have not yet requested a child. After migration 0115,
   Workhorse accepts an unchanged replay but refuses a new child with a task type over 256 UTF-8
   bytes. Before you migrate, make sure no parent still needs to create such a child.

4. For new tasks, use task types of at most 256 UTF-8 bytes. Check schedule definitions and payload
   contracts too. Apply the same limit to each queue name of a worker. A schedule name does not
   have this limit. A new redrive of a failed task with a longer task type is also an error.
5. Before migration, [check the table and function grants](#function-grants-for-restricted-callers)
   for the role that creates the objects. Even if `PUBLIC` has `EXECUTE`, migration 0135 can
   stop a 1.3.x writer. If the existing defaults do not give each caller the required access,
   pause the affected callers now. Include existing dashboard hosts and maintenance processes.

   Run `workhorse schema migrate` from the deployment pipeline before any 1.4.0 process starts.
   The command applies migrations 0114 through 0138 and leaves the schema at
   version 137. The SDK schema floor rises from 112 to 134. SQL protocol 5 does not change.
   The SDKs need `enqueue_many_v2`, versioned claims, named child joins, the signal inbox and
   `continue_as_new_v1`. They refuse every mutation on a schema below version 134.
   All seven catalogues include the checkpoint fork statements. Only TypeScript exposes the operator methods.
   Versions 114 through 117 enforce the size limit but cannot identify the blocked source or
   refuse the new copy in a redrive dry run. Each SDK also calls `cooldown_v1`.

6. After migration, have the owner grant any missing privileges on the new objects. Verify
   the grants for each caller, including the [dashboard roles](architecture/operations.md#grants-after-a-migration),
   before you resume any paused process. Then roll out the new processes in any order.
   With these grants, a 1.3.x process keeps working on schema 137 for each name of at most
   256 bytes. If a 1.3.x process writes a longer name, PostgreSQL refuses the call
   with SQLSTATE `P0001`. This also applies to a bulk redrive dry run that would make a new copy
   with a longer task type. The process gets that plain database error, not the typed error of 1.4.0
   ([ADR 0133](decisions/0133-limit-task-types-and-worker-queue-names-to-256-bytes-on-write.md)).
7. Before you enable [checkpoint permits](guides/130-durable-waits.md#limit-checkpoint-operations),
   upgrade every handler that can run the task. An older handler can run the operation without
   a charge, even on schema 134. This also applies when a task resumes after a suspension.
   For Rust workers that use permits, verify that the worker role has `USAGE` on the `plpgsql` language.
   For JVM workers, use a pool that supplies idle connections and exposes the pgjdbc transaction state.
   Do not use a `DataSource` bound to an application transaction. Idle connections can have autocommit off.
8. Keep the existing child calls for live parents. For [named child joins](guides/170-child-tasks.md#run-child-joins-in-sequence),
   set a handler version on each new parent. An unversioned parent fails on the first named call.
   Older readers of `task_child.child_name` see the child UUID. The current dashboard shows the
   join and member names as JSON text, for example `["estimate", "calculate"]`.

9. Before you set a handler version, deploy a worker that registers it. Keep compatible workers
   for tasks without a version until those tasks finish. Check delayed and suspended tasks before
   you withdraw a version. See [Change a handler](guides/132-handler-changes.md).
10. For a [signal inbox](guides/135-signals.md), use a dedicated handler version on a full-tier
    task or named child request. Register it only on workers that can replay every receive. Senders must supply that
    exact version. A legacy `sendSignal` still needs an open wait. It cannot deliver to the inbox.
    Migration 0133 takes an `ACCESS EXCLUSIVE` lock to add `task_runtime.child_wait_attempt`.
    It does not rewrite existing rows. If a parent started a child wait before the upgrade,
    new `signal_received` events have no attempt until the parent is claimed again.
    This also applies if the child released the parent before the upgrade. Delivery does not change.

| Migration                                                       | Schema version | Purpose                                                                                                                                                                                      |
| --------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0114-export-statistics-and-settings.sql`                       | 113            | Adds `dashboard_stats_export_v1`, the statistics export, and the internal `stats_export_text_internal_v1`, `stats_export_label_key_internal_v1` and `stats_export_worker_queues_internal_v1` |
| `0115-limit-task-types-and-worker-queue-names-to-256-bytes.sql` | 114            | Refuses a task type and each queue name of a worker of more than 256 UTF-8 bytes in seven existing functions                                                                                 |
| `0116-return-the-greatest-instant-as-the-latest-occurrence.sql` | 115            | Changes the body of `cron_occurrences_v1`, so a lookup without a position returns the greatest instant at or before `now`                                                                    |
| `0117-use-the-task-list-worker-in-dashboard-activity.sql`       | 116            | Changes `dashboard_activity_v1` to use the same worker as the task lists for a retry or a durable wait                                                                                       |
| `0118-stop-refill-of-a-named-budget.sql`                        | 117            | Adds `cooldown_v1` for a full-tier handler to stop refill of a named budget                                                                                                                  |
| `0119-report-the-source-of-a-redrive-task-type-refusal.sql`     | 118            | Checks the task type in a bulk dry run and identifies the source of a redrive refusal                                                                                                        |
| `0120-charge-the-full-cost-of-a-named-budget-at-claim.sql`      | 119            | Adds `budget_cost` to `task` and `task_runtime`, checks new writes, charges the full cost at claim and adds `budget_status_v2`                                                               |
| `0121-validate-the-budget-cost-of-each-task.sql`                | 120            | Validates `task_budget_cost_check` and `task_runtime_budget_cost_check` without an exclusive table lock                                                                                      |
| `0122-add-worker-names.sql`                                     | 121            | Adds the worker name to registration and dashboard reads                                                                                                                                     |
| `0123-validate-worker-names.sql`                                | 122            | Validates the name constraint after migration 0122 releases the table lock                                                                                                                   |
| `0124-charge-a-named-budget-before-a-checkpoint-operation.sql`  | 123            | Adds `checkpoint_permit_v1`, `task_permit_suspension`, `task_runtime.permit_wait_fence` and the `dashboard_checkpoint_permit_v1` view                                                        |
| `0125-explain-named-budget-waits.sql`                           | 124            | Adds optional budget details to full-tier `claimed` events and `dashboard_task_detail_v1`. Appends `budget_name` and `budget_cost` to `dashboard_task_v1`                                    |
| `0126-route-tasks-by-handler-version.sql`                       | 125            | Adds nullable handler version, route and claim proof columns                                                                                                                                 |
| `0127-index-ready-handler-routes.sql`                           | 126            | Validates the checks and builds six partial indexes concurrently                                                                                                                             |
| `0128-activate-handler-version-routing.sql`                     | 127            | Checks the indexes and enables versioned enqueue and claim calls together                                                                                                                    |
| `0129-dashboard-task-feature-hints.sql`                         | 128            | Adds optional `featureHints` to task rows and task detail in the dashboard                                                                                                                   |
| `0130-cancel-children-that-opt-in.sql`                          | 129            | Stores the cancellation policy of each child and delivers requests on a tick                                                                                                                 |
| `0131-join-named-children-in-sequence.sql`                      | 130            | Adds the join position, full names and fenced calls for named child joins                                                                                                                    |
| `0132-validate-named-child-joins.sql`                           | 131            | Validates the child join constraint                                                                                                                                                          |
| `0133-add-a-durable-signal-inbox.sql`                           | 132            | Adds a signal inbox and includes its waits in health and attempt history                                                                                                                     |
| `0134-continue-as-new.sql`                                      | 133            | Adds bounded continuation, lineage and cancellation across generations                                                                                                                       |
| `0135-fork-from-one-verified-checkpoint.sql`                    | 134            | Adds the [checkpoint fork](architecture/data-model.md#checkpoint-fork) statements and records exclusions                                                                                     |
| `0136-bound-dashboard-cursor-page.sql`                          | 135            | Lets the first task page use the outcome indexes in update order                                                                                                                             |
| `0137-record-outcome-queues.sql`                                | 136            | Records the queue on new full-tier outcomes                                                                                                                                                  |
| `0138-count-dashboard-outcomes.sql`                             | 137            | Fills existing queue names, builds four indexes concurrently and enables adaptive counts                                                                                                     |

Migration 0137 takes a short exclusive table lock. It allows checkpoint forks on schemas 136 and 137.
The queue name on an outcome copies the task route. It adds no admission rule or fork exclusion.
Migration 0138 commits up to 5,000 full-tier
outcomes per batch before it builds the indexes. Allow space for the updated rows, indexes and
write-ahead log. The step runs `ANALYZE` on both outcome tables. If the step stops before it finishes,
the committed batches stay in the database and the schema version stays at 136. If a build fails, check for
[invalid indexes](schema-lifecycle.md#non-transactional-steps) before you retry. The step skips
rows that already have a queue name. Refresh the dashboard bundle to see the `~` and `≥` labels.

Check the [dashboard count types](#breaking-change-dashboard-count-values) before you recompile clients.

If an older host omits `featureHints`, the dashboard shows only the
[task indicators](architecture/dashboard.md#task-indicators) it can identify from the other fields.
Migration 0129 does not change stored tasks or events. The dashboard host in this release requires schema 134.

Migration 0125 does not change earlier `claimed` events. Schema 123 lacks `claimBudget`.
Upgrade the database before you start a dashboard host from the new release.

Migrations 0126 and 0128 use the migration runner's lock timeout (5 seconds by default).
Retry after conflicting work ends.
If an index build fails, follow the error to remove the invalid index concurrently and rerun the
migration. If a required index is missing after 0127, restore it with its `CREATE INDEX CONCURRENTLY`
statement from 0127 before you retry 0128. A claim still running the old code can fail with `P1019`.
Retry the claim. If the statement also completed tasks, retry those completions with the
original fences only while the leases are valid. Otherwise let lease recovery run. See
[ADR 0139](decisions/0139-route-tasks-by-handler-version.md).

Migration 0114 adds four functions. Migration 0115 changes the body of seven functions and keeps
their names. Migrations 0116 and 0117 each change one function body. Migration 0118 adds
`cooldown_v1`. Migration 0119 changes `redrive_v1` and `redrive_many_v1`. None of these migrations
changes stored rows. A stored row that has a longer name stays, and the dashboard keeps reading it.

Migration 0135 adds a nullable column to `task`, then sets its default for new rows. Use a lock
timeout for the brief exclusive table lock. Tasks from before this migration cannot fork.

Migration 0120 leaves the cost null on existing rows. A task that names a budget still costs one
token per start. A request without `budgetCost` and a request with a cost of 1 keep the same
fingerprint. Before you set a higher cost, check the burst of the
[named budget](guides/250-rate-limits.md#charge-a-different-cost-for-each-start). The burst must
cover the full cost. Migration 0121 checks existing rows in a separate step.

Migration 0130 leaves existing children running when a parent is canceled. Before you enable
`cancelWithParent`, update all workers that can replay the same parent. Repeat the writable
grants for separate dashboard roles so they can queue requests in `pending_child_cancellation`.
Canceling a task with no selected children does not need access to that table. Keep the old
policy for existing child requests. A replay with a different policy conflicts with the stored request.

After migration 0116, a `latest` schedule can fire an occurrence that it did not fire before. Across
a daylight-saving gap, a wall-clock time in the gap can have a later instant than a later wall-clock
time. In `Australia/Lord_Howe` on 2026-10-04, 02:20 resolves to 15:50Z and 02:40 resolves to 15:40Z.
Before, a pass at 17:00Z returned 15:40Z, so a schedule that fired 15:40Z in an earlier pass never
fired 15:50Z.

Each dashboard host now reads each request number as `JSON.parse` reads it
([ADR 0132](decisions/0132-read-each-request-number-as-json-parse-reads-it-in-each-dashboard-host.md)).
A number past the double range, about 1.8e308, is `BAD_REQUEST` in each field of a dashboard RPC
request body. This includes a signal payload and a human decision. Before, the Python, Ruby, JVM, and
.NET hosts stored such an integer. The browser app cannot send such a number. If a script sends one
to the dashboard RPC, send the value as a string.

Before the upgrade, remove duplicate keys from each request object, including objects in a payload.
Use at most 1,000 characters per number token after an optional minus sign. Some hosts previously
accepted these requests. Each host now answers 400 `BAD_REQUEST` for either violation.
If a signal key has a different payload, check for `status: "conflict"` in the HTTP 200 response.
The TypeScript and .NET hosts previously answered 500.

### Function grants for restricted callers

Before migration, check `current_user` in the migration session after any `SET ROLE`.
Check the default privileges of that role for new tables and functions, both global and in
`workhorse` (use `\ddp` in `psql`). PostgreSQL does not apply the defaults of other roles
that the creator belongs to. If `workhorse_owner` creates the objects, the recommended
[worker sessions that assume that role](architecture/operations.md#worker-role) already have access.

For custom grants, pause affected callers **before migration** unless the existing defaults
and grants cover their calls. Keep them paused until the owner grants and verifies the required
access on the new objects. Do not wait for the SDK rollout. `EXECUTE` for `PUBLIC` does not
give a caller permission to write a table.

Migration 0135 adds `workhorse.task_fork_barrier`. The permit function and the triggers run
with the caller's privileges. As soon as the migration commits, even a 1.3.x caller can get
SQLSTATE `42501`. In addition to their existing grants, these callers need `INSERT` on
`workhorse.task_fork_barrier`:

- Callers that grant checkpoint permits or create child or dependency records.
- Callers that change a nonzero fence and keep the task on attempt 1. This includes lease
  release and suspension for a timer, signal, human decision, child or checkpoint permit.
  Recovery that advances the attempt does not itself write a barrier.
- Callers that add group members or enqueue group callbacks. They also need `SELECT (id)`
  on `workhorse.task`. Include any role that can finish a group, such as a worker, a maintenance
  process or a writable dashboard that cancels a task. A group can finish without its callback.
  Check for a `callback_failed` group event with code `42501`. Before schema 139, a later grant
  does not retry it. Check the retry schedule before you enqueue a replacement task.

After the table exists, check `has_table_privilege(current_user, 'workhorse.task_fork_barrier', 'INSERT')`
as each affected role. For groups, also check `has_column_privilege(current_user, 'workhorse.task', 'id', 'SELECT')`.
Each applicable check must return `true`. These writes need neither `SELECT` on the barrier
nor access to `workhorse.task_checkpoint_fork`.

Check fork operators separately. Verify `SELECT` on these tables in `workhorse`:

- `task`, `task_outcome`, `task_runtime`, `task_checkpoint`, `attempt_history`,
  `task_fork_barrier` and `task_checkpoint_fork`.
- `task_wait`, `task_signal_wait`, `task_human_wait`, `task_permit_suspension` and
  `task_signal_inbox`.
- `task_child`, `pending_child_cancellation` and `task_continuation`.
- `queue_control`, `budget` and `schema_version`. The TypeScript `Admin` client also needs
  `SELECT` on `protocol_version` to check compatibility.

For the `FOR SHARE` locks, verify `UPDATE` on at least one column of each of `task` and
`task_outcome` in addition to `SELECT`. A fork needs `INSERT` on `task_checkpoint_fork`,
`task`, `task_runtime`, `task_checkpoint` and `task_event`, and `USAGE` on `ready_sequence_seq`.

When a fork inserts the target task, the trigger calls `project_task_query_v1` with the
operator's privileges. Verify `INSERT`, `UPDATE` and `SELECT (task_id, queue_name, task_type)`
on `workhorse.task_query`. `ON CONFLICT` uses `task_id`. Its `DO UPDATE` clause reads
`EXCLUDED.queue_name` and `EXCLUDED.task_type`. PostgreSQL checks these privileges even when
no row conflicts. If one of these grants is missing, preview can succeed but the fork fails with
SQLSTATE `42501`.

Check `EXECUTE` on the functions that the operator calls and their dependencies.
If you restrict forks to operators, remove `EXECUTE` on `fork_checkpoint_v1` from `PUBLIC` and
other roles that do not need it. A grant to an operator does not remove any other grant.

Migration 0128 creates the routing functions and changes the old entry points in the same transaction.
Migrations 0125 and 0129 change existing dashboard functions to call new functions.
Migration 0131 does the same for child joins and changes `dashboard_task_child_v1`.
The functions run with the privileges of the caller. A grant on a wrapper does not give `EXECUTE`
on the functions it calls. Table and sequence grants do not give it either. A missing grant can
stop a 1.3.x caller with SQLSTATE `42501` as soon as the migration commits.

Replacing an existing function keeps its grants. A previous `REVOKE` on existing functions does not
change the defaults for new functions. Use `has_function_privilege` to verify `EXECUTE` for
each caller after migration.

Keep existing grants on the entry points and their dependencies. Add `EXECUTE` in the `workhorse`
schema for each path the role uses:

- **[Continuation](decisions/0144-bound-task-continuation.md).** Grant `continue_as_new_v1(uuid, text, bigint, jsonb)`
  to workers that continue tasks. Grant `continuation_lineage_v1(uuid)` for lineage reads and
  `cancel_continuation_v1(uuid, text, text)` for cancellation across generations. Keep the grants
  for ordinary completion and cancellation. All three functions need `SELECT` on `task_continuation`.
  Workers that continue tasks also need `INSERT` and `UPDATE` on that table. Keep the grants to
  insert a task, its runtime row and events, including `USAGE` on `ready_sequence_seq`.
  Grant `EXECUTE` on `lock_queue_controls_internal_v1(text[])`,
  `check_budget_burst_internal_v1(text, integer)` and `sha256_hex_v1(text)`. For the checks,
  receipt and events, verify `SELECT` on `task`, `task_runtime`, `fast_task_runtime`, `task_outcome`,
  `queue_control`, `budget`, `contract_policy`, `task_group_member`, `task_group_callback`,
  `task_child`, `pending_child_cancellation`, `task_dependency`, `enqueue_idempotency`,
  `schedule_occurrence`, `task_signal_wait`, `task_signal_inbox` and `task_human_wait`.
- **Enqueue.** `enqueue_many_v1` calls `enqueue_many_v2(jsonb)`. Grant both `enqueue_many_v2(jsonb)`
  and `enqueue_batch_v2(jsonb)` to producers that use this path, including child creation and group
  member addition. `enqueue_batch_v1` calls `enqueue_batch_v2(jsonb)`. Callers that reach only this
  wrapper need only the new batch grant. This includes `enqueue_v1`, schedule fires, debounce,
  throttle and group callbacks. Include roles that can trigger a callback when they seal or cancel
  a group, such as a writable dashboard role, or when they process group outcomes.
- **Child joins.** Grant `join_children_internal_v1(uuid, text, bigint, jsonb, text, text, integer, boolean)`
  to workers that use child sets, including earlier callers. For named joins, also grant
  `create_child_v3(uuid, text, bigint, text, jsonb, text)` and
  `create_children_v3(uuid, text, bigint, jsonb, text, text)` and the enqueue grants above.
  Grant `child_lineage_name_internal_v1(text, text, text)` to readers of `dashboard_task_child_v1`.
  Include workers that read stored children. They also need `SELECT` on this view.
- **All claims.** Grant `check_handler_versions_internal_v1(jsonb, text[])` even for a null version map.
  The v1 wrappers still call v2, and each v2 wrapper now calls its v3 implementation.
  For `claim_v1`, `claim_many_v1` or `claim_many_v2`, grant
  `claim_many_v3(text, text, integer, integer, text[], jsonb)` and the applicable tier grants below.
  `claim_one_v1` goes directly to the tier wrappers. If a role can claim on both tiers, grant both sets.
- **Full tier.** Grant `claim_policy_batch_v3(text, text, integer, integer, boolean, text[], jsonb)`
  and `handler_ready_head_internal_v1(text, text[], jsonb)`. Keep the existing admission grants.
- **Fast tier.** Grant `fast_claim_v3(text, text, integer, integer, boolean, text[], jsonb)`
  and `fast_handler_ready_head_internal_v1(text, text[], jsonb)`.
- **Complete and claim on the fast tier.** For `complete_many_and_claim_v1` or `complete_many_and_claim_v2`, grant
  `complete_many_and_claim_v3(text, uuid[], bigint[], jsonb[], text, integer, integer, text[], jsonb)`.
  Keep `fast_complete_many_v1(text, uuid[], bigint[], jsonb[])` for completion. Grant the common
  claim check even without a refill. For a refill, add the fast-tier grants.
- **Optional backlog check.** Only roles that run the check need
  `handler_version_backlog_v1(text, jsonb, uuid)` and read access to `task_runtime` and
  `fast_task_runtime`. Enqueue and claim do not call this function.
- **Dashboard reads.** Grant each read-only and writable dashboard role `EXECUTE` on these functions:
  - `workhorse.dashboard_budget_at_capacity_v1(text, integer, timestamptz)` (0125)
  - `workhorse.dashboard_initial_enqueue_v1(uuid, timestamptz)` (0129)
  - `workhorse.dashboard_task_live_hints_v1(uuid, timestamptz, text, boolean, text)` (0129)
  - `workhorse.dashboard_task_feature_hints_v1(uuid, timestamptz, timestamptz, bigint, boolean, text, integer, text, jsonb)` (0129)

Migration 0130 adds these requirements for restricted callers:

- **Maintenance.** Every `tick_v1` calls `deliver_child_cancellations_internal_v1(integer)`,
  even when no request is pending. Grant `EXECUTE` on that function and `cancel_v1(uuid, text, text)`.
  Grant `SELECT` on `workhorse.task_child` and `SELECT`, `INSERT`, `UPDATE` and `DELETE` on
  `workhorse.pending_child_cancellation`. Delivery can queue requests for the next level.
  Check `maintenance_run.phases` for `deliveryError` if a tick fails.
- **Cancellation and purge.** Grant `SELECT` on `workhorse.task_child` to callers that can
  record a cancellation. Grant `INSERT` on `workhorse.pending_child_cancellation` to callers
  that can cancel or purge a parent with selected children. Include group cancellation callers.
  Keep the existing grants on task and runtime rows.

Migration 0133 adds these requirements for restricted callers:

- **Signal inbox.** Grant `EXECUTE` on `send_inbox_signal_v1(uuid, text, jsonb, text, text, text)`
  for senders and `receive_signal_v1(uuid, text, bigint, text, text, bigint)` for workers.
  Give those roles `SELECT`, `INSERT` and `UPDATE` on `task_signal_inbox` in addition to the
  existing delivery and worker grants. Callers of legacy signal waits and suspension owner
  checks also need read access to that table. Health and dashboard reads need
  `non_inbox_wait_name_internal_v1(uuid, text)` and read access to `task_signal_inbox`.
  Give health and metrics readers `SELECT` on `pending_signal_internal_v1`.

Migration 0137 adds requirements for callers that use column grants on full-tier outcomes:

- `complete_v1` writes the queue name. Grant `INSERT (queue_name)` on `workhorse.task_outcome`.
- For inserts that omit the queue name, the trigger reads the task. Grant `SELECT (id, queue_name)` on `workhorse.task`.
  Table grants for these operations already cover the columns.

Migration 0138 adds these requirements for restricted callers:

- **Dashboard reads.** Grant each read-only and writable dashboard role `EXECUTE` on these
  functions. The sidebar and Queues page call them only when PostgreSQL estimates at least
  50,000 tasks. A test on a smaller database does not check these grants.
  - `workhorse.dashboard_outcome_stats_internal_v1()`
  - `workhorse.dashboard_outcome_estimate_internal_v1(text, text)`
  - `workhorse.dashboard_outcome_counts_internal_v1(text, boolean)`
- **Column grants.** The dashboard reads both outcome tables directly. Grant `SELECT (state, queue_name, current_attempt)`
  on `workhorse.task_outcome` and `SELECT (state, queue_name, attempt)` on `workhorse.fast_task_outcome`.
  Table grants for `SELECT` already cover these columns.

## Upgrade from 1.2.x to 1.3.0

1.3.0 lets a caller give a task group a name, and it adds a search to the task group list of the
dashboard and of `workhorse admin task-groups`. The upgrade is a rolling deployment, and a mixed
fleet is supported while it runs.

1. Run `workhorse schema migrate` from the deployment pipeline before any 1.3.0 process starts. The
   command applies migration 0113 and leaves the schema at version 112. The SDK
   schema floor rises from 110 to 112. A 1.3.0 process refuses every mutation on a schema below
   version 112, because it calls `create_task_group_v2`, `get_task_group_v2`, `seal_task_group_v2`,
   `cancel_task_group_v2`, and `task_group_for_task_v2`.
2. Roll out the new processes in any order. A 1.2.x process keeps working on schema 112, because
   each `_v1` task group function stays. `create_task_group_v1` creates a group with no name.

| Migration                                              | Schema version | Purpose                                                                                                                                                                                                                      |
| ------------------------------------------------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0113-name-a-task-group-and-search-the-group-list.sql` | 112            | The nullable column `task_group.name` holds the name of a group. Five `_v2` task group functions add the name, and `dashboard_task_groups_v1` accepts a `search` key. The column has no default, so PostgreSQL scans no row. |

After the upgrade, each group that exists has no name, and each read gives `null` for its name. A
1.2.x process that creates a group gives it no name. The search of the group list matches the name
or the ID of a group, so a group with no name stays findable by its ID.
[ADR 0095](decisions/0095-add-task-groups-with-completion-callbacks.md#amendment-a-task-group-can-have-a-name-and-the-group-list-has-a-search-2026-12-10)
gives the reasons.

The Go structs `TaskGroupCallbacks` and `TaskGroup` each have a new `Name` field. A struct literal
that sets their fields by position no longer compiles. Name each field of such a literal, for
example `workhorse.TaskGroupCallbacks{OnFinish: &report}`. A keyed literal and each call compile
without a change.

## Upgrade from 1.1.x to 1.2.0

1.2.0 lets an operator set a default retry policy for a queue. Python, Go, and Rust also get a
`workhorse-schema` command that installs and migrates the schema without Node.js. The upgrade is a
rolling deployment, and a mixed fleet is supported while it runs.

1. Run `workhorse schema migrate` from the deployment pipeline before any 1.2.0 process starts. The
   command applies migrations 0111 through 0112 and leaves the schema at version 111. The SDK
   schema floor rises from 109 to 110. A 1.2.0 process refuses every mutation on a schema below
   version 110, because its admin client calls `set_queue_retry_policy_v1` and
   `queue_retry_policy_v1`.
2. Roll out the new processes in any order. A 1.1.x process keeps working on schema 111. A queue
   default has the policy types and keys of 1.1.x, so a 1.1.x process can read and enqueue each
   task that got a default.

| Migration                                                        | Schema version | Purpose                                                                                                                                                |
| ---------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0111-add-a-default-retry-policy-for-each-queue.sql`             | 110            | The column `queue_control.default_retry_policy` holds a default that enqueue copies into a task. Its check constraint is `NOT VALID`.                  |
| `0112-validate-the-default-retry-policy-check-of-each-queue.sql` | 111            | Validate the check constraint of `queue_control.default_retry_policy` under `SHARE UPDATE EXCLUSIVE`, so reads and writes of `queue_control` continue. |

After the upgrade, no stored policy and no omitted-policy default changes. A task without a policy,
on a queue without a default, retries at once after an execution timeout, as before. Set a default
retry policy for the queue to delay that retry. Run each queue administration call in its own
transaction
([Operations: Queue administration transactions](architecture/operations.md#queue-administration-transactions)).
[ADR 0130](decisions/0130-add-a-default-retry-policy-for-each-queue.md) gives the
reasons.

## Upgrade from 1.0.x to 1.1.0

1.1.0 fixes SQL protocol lock orders, admission shard borrowing, child enqueue validation guards,
`dashboard_task_facets_v1` JIT settings, cold export segment cleanup, and terminal timestamp
consistency. It also bounds two retention reads and keeps each hold end that the current row
windows make irrelevant. A worker now claims only the task types that it has handlers for. The
upgrade is a rolling deployment, and a mixed fleet is supported while it runs.

1. Run `workhorse schema migrate` from the deployment pipeline before any 1.1.0 process starts. The
   command applies migrations 0108 through 0110 and leaves the schema at version 109. The SDK
   schema floor rises from 99 to 109. A 1.1.0 process refuses every mutation on a schema
   below version 109, because its workers claim through `claim_many_v2` and
   `complete_many_and_claim_v2`.
2. Roll out the new processes in any order. A 1.0.x process keeps working on schema 109, because
   `claim_many_v1` and `complete_many_and_claim_v1` stay and claim every type, as before.

| Migration                                                 | Schema version | Purpose                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0108-fix-sql-lock-orders-shard-borrowing-and-bounds.sql` | 107            | Fix SQL protocol lock orders, admission shard borrowing, child validation guards, `dashboard_task_facets_v1` JIT settings, cold export cleanup, and terminal timestamps.                                                                                                                   |
| `0109-bound-retention-reads-and-keep-each-hold-end.sql`   | 108            | The new table `enqueue_key_prune_position` lets `prune_enqueue_idempotency_v1` examine at most its limit of keys in each call, `queue_health_v1` reads `oldest_task_identity_at` from a fixed sample, and a hold end that only a shorter window makes relevant goes to `terminal_hold_end` |
| `0110-filter-a-claim-by-the-handled-task-types.sql`       | 109            | `claim_many_v2`, `complete_many_and_claim_v2`, `claim_policy_batch_v2`, and `fast_claim_v2` take a task-type filter. The v1 functions call them with no filter.                                                                                                                            |

After the upgrade, `oldestRetainedAt.taskIdentity` in the health snapshot comes from the first five
rows of each retention index. If more than five live tasks come before the oldest terminal task in
`task_created_retention_idx`, and that task is not among the first five finished tasks of its tier,
the value is a later instant than the oldest terminal identity.

After the upgrade, a worker of each SDK names the task types of its registered handlers in each
claim. Thus it does not claim a ready task of another type. A higher-priority task that no handler
of the worker serves no longer hides the lower-priority tasks that the worker can run. The worker
does not release such a task, so the task gets no `released` event from that worker. A filtered
claim reads at most the first 1,000 ready tasks of its queue in claim order. If more than 1,000
ready tasks of other types come first, the worker claims nothing from that queue until some of
them leave the ready state. [Owned release](architecture/lifecycle.md#owned-release) gives the
rule.

## Upgrade from 0.17.x to 1.0.0

1.0.0 is the first stable release. It changes the promise of the release, not the code: from 1.0.0,
Semantic Versioning governs the twelve surfaces that [What SemVer governs](versioning.md) lists. The
upgrade is a rolling deployment, and a mixed fleet is supported while it runs.

1. Run `workhorse schema migrate` from the deployment pipeline, as for each 0.x minor. 1.0.0 adds no
   migration, so the command finds a current schema and changes nothing. The schema stays at
   version 106, and the SDK compatibility floor stays at 99.
2. Roll out the new processes in any order.

1.0.0 removes nothing. It removes no superseded SQL function, export, name, CLI flag, or telemetry
name, and it does not narrow `workhorse.protocol_version`. The 1.0.0 SDKs use client protocol 5,
and they accept an installed schema at version 99 or higher. The dashboard no longer shows the
"Public beta" badge beside the version. Each optional npm package now declares the peer range
`>=1.0.0 <2.0.0` on `@stablemates/workhorse`.

## Upgrade from 0.16.x to 0.17.0

0.17.0 aligns the spans, metrics, and log records that this section lists with the TypeScript
records in each SDK, and it changes the fast-tier dispatch of a worker. The upgrade is a rolling deployment, and a mixed fleet is supported
while it runs.

1. Do not run a migration. 0.17.0 adds no migration, so a 0.16.0 database stays at schema version
   106, and the SDK compatibility floor stays at 99.
2. Before the rollout, examine each alert, dashboard, and log query that reads Workhorse telemetry,
   as the steps below describe.
3. Roll out the new processes in any order.

**Telemetry changes in every SDK.** In each SDK, 0.17.0 aligns the signals below with the TypeScript
records. An alert or a dashboard that you built on 0.16.0 numbers can move after the upgrade. Some
differences between the SDKs stay, such as the `error.type` value of each language.
[`docs/parity.md`](parity.md) lists them:

- The error status of the `workhorse.handler` span. A lost lease alone no longer gives the span the
  error status in TypeScript, Python, Ruby, and the JVM, and on the Go release of a task without a
  handler. The Rust span gets the error status only for a handler error and a failed statement.
  Thus an alert on spans with the error status can fire less often.
- `workhorse.tasks.retried`. The TypeScript worker now also counts a retry that an attempt timeout
  schedules after a refused completion.
- `workhorse.tasks.redrive` and `workhorse.tasks.cancellation`. Python, Go, Rust, Ruby, the JVM,
  and .NET now count them, as TypeScript did. A chart of all processes goes up when those processes
  upgrade.
- `workhorse.handler.executions`. An attempt without an outcome is no longer counted with the
  outcome `unknown`.
- Log events. The six SDKs other than TypeScript now write the TypeScript log events, such as the
  enqueue events at debug, and they write `workhorse.worker.registered` only when the registration
  changes. Log volume and the number of records of each event can change.

**The .NET log records use new keys.** This is a breaking change for each query of .NET log
records. Each record of the .NET `Workhorse` package now carries its values under the `workhorse.*`
keys of the TypeScript record and under `error.type`, not under the names of its log template, such
as `WorkerId` and `ErrorType`. Change each query, filter, and alert that reads a template name
before you roll out the .NET processes. [`dotnet/CHANGELOG.md`](../dotnet/CHANGELOG.md) gives each
old and new key.

**Fast-tier dispatch changes for a worker with a concurrency of 5 or more.** The
[ADR 0076](decisions/0076-keep-overlapping-batched-claims-in-flight-to-fill-worker-slots.md)
amendment for SM-1833 changes two rules for each SDK worker. While a plain claim is in flight, a
fused completion below the refill batch now claims the slot of its own task, not 0 tasks (rule 13).
A worker with more than one queue skips one fused refill when another queue had no claim for one
fairness interval: the poll interval, but at least 250 ms (rule 17). Thus the number of plain claims
and of fused claims for each completion changes, and a claim rate on a dashboard can move.

## Upgrade from 0.15.x to 0.16.0

0.16.0 makes each task filter of the dashboard read its own list. It also stops the worker list
from reading each fast-tier row once for each worker. The upgrade is a rolling deployment, and a
mixed fleet is supported while it runs.

1. Run `workhorse schema migrate`. It applies migration 0107 and leaves the schema at version 106.
2. Roll out the new processes in any order.

A 0.15.0 database is at schema version 105. The migration replaces one function body and changes
no stored rows:

| Migration                                   | Schema version | Changes                                                                                                               |
| ------------------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------- |
| `0107-read-each-task-filter-on-its-own.sql` | 106            | `dashboard_task_facets_v1` reads only the list that the optional `facet` key names, and reads each fast-tier row once |

Migration 0107 adds no function that an SDK calls. It does not raise the floor, so it stays 99. The
worker list reads each fast-tier row once, not once for each worker, and keeps each worker
that it gave before. The 1,000-value bound now applies to the full-tier history only.

A dashboard host of 0.16.0 sends `facet` to `dashboard_task_facets_v1`. Schema version
105 and earlier ignore that key and return all four lists, so the host still fills each filter. A
0.15 process keeps working on schema version 106, because a migration inside a major line only
adds.

## Upgrade from 0.14.x to 0.15.0

0.15.0 stops each cleanup pass from reading the whole key and dependency tables to delete
a few rows. The upgrade is a rolling deployment, and a mixed fleet is supported while it runs.

1. Run `workhorse schema migrate`. It applies migration 0106 and leaves the schema at version 105.
2. Roll out the new processes in any order.

A 0.14.0 database is at schema version 104. The migration replaces two function bodies and changes
no stored rows:

| Migration                                              | Schema version | Changes                                                                                                                   |
| ------------------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `0106-delete-pruned-keys-and-edges-by-row-address.sql` | 105            | `prune_enqueue_idempotency_v1` and `prune_released_dependencies_v1` delete the rows that they locked through their `ctid` |

Migration 0106 adds no function that an SDK calls. It does not raise the floor, so it stays 99. The
functions change for every SDK version when the migration commits. Under a generic plan, the key
phase and the released-edge phase no longer read each row of `enqueue_idempotency` or
`task_dependency` on each call. A scan stays only for a batch that is a large part of its table, or
for a very small table. The result of the functions does not change.

A 0.14 process keeps working on schema version 105, because a migration inside a major line only
adds.

## Upgrade from 0.12.x to 0.14.0

The project publishes no 0.13.0. The maintainer skipped that number, so 0.14.0 is the
release after 0.12.0, and this section covers the upgrade from each 0.12.x release.

0.14.0 corrects how debounce, enqueue, queue purge, and claims use the clock and their
locks. It also limits the queue name of an enqueue, and it keeps one failed schedule from stopping
the other schedules. It makes cold export wait for the transactions that can still write into a
day. It also corrects the statistics catch-up and the completion of history retention. Terminal cleanup
and queue health use one retention rule, and each retention window is a fixed number of hours. It
keeps the audit of each settings change of the dashboard, lets each embedded dashboard withhold
error stacks, and opens the detail of each record of the event feed. It gives the expired-lease scan
a floor, and it counts the active leases of one admission shard through an index. It keeps the end
of each hold of a finished task, starts each health walk after the held rows that an earlier poll
read, and reports a terminal cleanup that does not complete. The event detail of the dashboard
reads only the history of its task. The upgrade is a rolling deployment, and a mixed fleet is
supported while it runs.

0.14.0 is the last minor release before 1.0.0 that can make a change that is not an addition. It
makes such changes in the TypeScript, Python, Go, Rust, Ruby, and .NET SDKs.
[Change application code before the deployment](#change-application-code-before-the-deployment)
lists them by SDK, with what you must change. The JVM SDK has no such change.

1. If you run cold exporters, stop each one and let it finish its object and manifest uploads. Keep
   cold export enabled, so retention keeps waiting for the export.
2. Run `workhorse schema migrate`. It applies migrations 0093 through 0105 and leaves the schema at
   version 104. Do this before the first process of 0.14.0 starts, because the SDK schema floor
   rises from 76 to 99.
   Migration 0102 builds an index on `task_runtime` without a block on writes. On a large table the
   build can take a long time, as the next section states.
3. Roll out the new processes in any order. Then start the exporters again.

A 0.12.0 database is at schema version 91. The migrations replace function bodies, 0095 adds
three nullable columns, 0096 adds two nullable columns, 0097 adds one table and one nullable column, 0099 adds one nullable column to each policy table, 0100 adds functions, and 0102 adds one index. Only 0096 changes stored rows: it fences
each `cold_export_segment` row that is exporting.

| Migration                                                                         | Schema version | Changes                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0093-decide-debounce-with-one-clock-and-keep-pending-debounce-keys.sql`          | 92             | `enqueue_debounce_v1`, `enqueue_batch_v1`, `lock_enqueue_prerequisites_internal_v1`, and `prune_enqueue_idempotency_v1` correct enqueue defects                                                                                                                                                                                                                                           |
| `0094-purge-locked-tasks-lock-stale-tiers-and-start-leases-after-locks.sql`       | 93             | `purge_queue_internal_v1`, `lock_queue_tiers_v1`, `set_queue_tier_v1`, `enqueue_batch_v1`, `enqueue_debounce_v1`, `sync_schedule_definitions_internal_v1`, `add_task_group_members_v1`, `claim_policy_batch_v1`, and `claim_one_v1` correct purge, tier, queue name, and lease defects                                                                                                    |
| `0095-isolate-each-schedule-in-a-pass-and-match-two-wildcard-day-fields.sql`      | 94             | `fire_due_schedules_v2` isolates each schedule and records its error in three new `schedule_definition` columns, `sync_schedule_definitions_internal_v1` refuses a fast-tier concurrency key, `cron_occurrences_v1` matches two wildcard day fields, and `dashboard_cron_v1` returns the error                                                                                            |
| `0096-export-a-day-after-its-snapshot-frontier-and-keep-held-retention-due.sql`   | 95             | `claim_cold_export_segment_v1` waits for a snapshot frontier in two new `cold_export_dataset` columns, `send_signal_v1`, `complete_human_wait_v1`, and `record_batch_event_v1` take a transaction ID before an event, `rollup_stats_v1` keeps statistics rows that a coarser tier needs, and `retain_history_v1` keeps a held pass due                                                    |
| `0097-give-cleanup-and-health-one-retention-rule-in-fixed-hours.sql`              | 96             | The new table `terminal_prune_position` lets `prune_full_terminal_tasks_internal_v1` and `prune_fast_terminal_tasks_internal_v1` examine bounded slices and lock only rows that they can delete, `queue_health_v1` applies the cleanup holds with a capped walk, `evaluate_queue_health_v1` adds `maintenance-failing` and `schedule-failing`, and each retention cutoff uses fixed hours |
| `0098-compare-wait-targets-in-milliseconds-and-report-second-child-sets.sql`      | 97             | `schedule_wait_v2` compares an absolute target at milliseconds, `send_signal_v2` answers `stale` for a terminal task with no wait, `create_children_v2` answers `limit_exceeded` for a second child set, and `get_task_group_v1` shows a callback that failed to enqueue                                                                                                                  |
| `0099-keep-the-settings-audit-withhold-error-stacks-and-find-derived-records.sql` | 98             | `override_*_policy_v2` and `revert_*_policy_v2` record the audit of each setting in the new `operator_audit` column of each policy table, the released policy writers keep each entry true, three dashboard reads take `redactErrorStacks`, and `dashboard_event_detail_v1` finds each derived record                                                                                     |
| `0100-bound-failure-envelopes-and-answer-oversized-checkpoints.sql`               | 99             | `fail_v2` and `fast_fail_v2` cut the fields of a failure envelope, and `save_checkpoint_v3` answers `value_too_large` for a checkpoint value that it cannot store                                                                                                                                                                                                                         |
| `0101-floor-the-lease-scan-gate-and-count-one-admission-shard.sql`                | 100            | `tick_v1` runs the expired-lease scan at most once in 500 ms while a live worker is registered, and `notify_concurrency_capacity_v1` counts one admission shard with parts that an index can serve                                                                                                                                                                                        |
| `0102-index-the-active-leases-of-each-admission-shard.sql`                        | 101            | Builds `task_runtime_active_queue_shard_idx` on `(queue_name, admission_shard)` for active rows with `CREATE INDEX CONCURRENTLY`, outside a transaction                                                                                                                                                                                                                                   |
| `0103-take-enqueue-locks-in-key-tier-row-order.sql`                               | 102            | `lock_enqueue_prerequisites_internal_v1`, `enqueue_many_v1`, `add_task_group_members_v1`, and `cancel_task_group_v1` take the locks of each enqueue call in key, tier, and row order                                                                                                                                                                                                      |
| `0104-keep-each-hold-end-and-start-health-walks-after-held-rows.sql`              | 103            | The new table `terminal_hold_end` keeps each hold end that `task_outcome.held_until` cannot take, the hold code tests each array with one sort or hash, `queue_health_v1` starts each walk after the held rows that `terminal_retention_walk_start` stores, and `evaluate_queue_health_v1` adds `terminal-cleanup-stalled`                                                                |
| `0105-seek-the-task-of-an-event-detail-record.sql`                                | 104            | `dashboard_event_detail_v1` reads the optional input key `taskId` and then reads only the history rows of that task                                                                                                                                                                                                                                                                       |

Migrations 0093 through 0097 keep the floor. With migrations 0098, 0099, and 0100, the SDK schema floor rises from 76 to 99.
Migrations 0101 through 0105 add no function that an SDK calls, so they keep the floor at 99.
Each SDK statement catalogue of 0.14.0 names `schedule_wait_v2`, `send_signal_v2`, and
`create_children_v2`, which schema version 97 adds. The dashboard host of each SDK calls
`override_retention_policy_v2` and the three other audited policy functions, which schema version
98 adds. Migration 0100 adds `fail_v2` and `save_checkpoint_v3`, which each catalogue also names, so
the floor rises to 99. A new process refuses every mutation on a schema below version 99. A 0.12
worker keeps calling `fail_v1` and `save_checkpoint_v2`, which keep their answers. The SQL functions
change for every SDK version when each migration commits:

- A debounce request reads the clock after its last lock. It no longer writes a second task when a
  lock wait ends after its window.
- A debounce request locks the runtime row of its task before the key row. It no longer deadlocks
  with `run_task_now_v1` or a queue purge.
- A batch with more than one debounce member locks the runtime rows of their tasks in task ID
  order, the order of a purge.
- Maintenance keeps the key of a debounced task while that task is `ready` or `scheduled`. A late
  same-key request then returns `non_replaceable` with `window_elapsed_pending`.
- An enqueue batch reads its timestamp after its tier and prerequisite locks.
- A queue purge removes only the tasks that it locked. A task that a producer commits during the
  purge stays, and a worker can claim and complete it.
- An enqueue refuses a queue name above 256 UTF-8 bytes. Before, a name of 257 to 7,999 bytes was
  accepted. Existing tasks with a longer name continue to run at read committed. At repeatable read
  or serializable, an enqueue, redrive, or group add that names such a queue fails with the same
  error. A producer that uses such a name
  fails after the upgrade, so change it to a shorter queue name first.
- Schedule synchronization refuses a new or changed schedule with such a queue name. A stored
  schedule with such a name stays, but it no longer fires, because each fire fails in the enqueue.
  Migration 0095 (SM-1927) runs each schedule in its own subtransaction, so that failure does not
  stop the other schedules. Both migrations ship in the same release. Find these schedules with
  `SELECT namespace, schedule_name FROM workhorse.schedule_definition WHERE octet_length(queue_name) > 256;`,
  and synchronize each one with a shorter queue name, or remove it.
- An enqueue at repeatable read or serializable locks the `queue_control` row of each queue. If a
  tier change committed after the snapshot of the transaction, the enqueue fails with SQLSTATE
  `40001`, and the application retries. `set_queue_tier_v1` refuses isolation levels other than
  read committed with SQLSTATE `0A000`.
- A claim computes the lease expiry from a clock sample taken after its row locks.
- If one schedule fails in a schedule pass, the other schedules of the pass still fire, and the
  worker continues. Before, one failure rolled back the whole pass, and the TypeScript and Go
  workers ended their run. The failed schedule keeps its position and stores the error in
  `last_error_at`, `last_error_code`, and `last_error_message`. Find these schedules with
  `SELECT namespace, schedule_name, last_error_code, last_error_message FROM workhorse.schedule_definition WHERE last_error_at IS NOT NULL;`.
- Schedule synchronization refuses an enabled schedule with a concurrency key on a fast-tier queue,
  with SQLSTATE `P1007`. Before the upgrade, remove the key from such a schedule, or disable it.
- `0 12 * * ?` and the other expressions with `?` in day-of-week and a wildcard day-of-month now
  match each day. The synchronization refused them before, so no stored schedule changes.
- Cold export gives out a day at the earliest 60 s after the end of the day. It also waits until each
  transaction that was open at that time has ended. A long write transaction in any database of
  the server delays the export of a day until it ends. An exporter must call the claim in a
  transaction of its own. It must read all pages of a day in one `REPEATABLE READ` transaction that
  starts after the claim. A claim in a transaction that already has a transaction ID records no
  frontier. Thus it cannot start the wait for a new day
  ([Cold export](guides/335-cold-export.md)).
- An exporter that holds a segment when migration 0096 runs cannot complete or fail it. Its
  completion raises `not held by attempt`. The next claim gives out the day again after its
  frontier, and the exporter writes the same object key again. The fence cannot stop an upload that is
  already in flight. That upload can write an earlier read of the day over the newer object. Thus stop the exporters and let their uploads finish before the migration, as step 1
  says.
- A day that an exporter completed before migration 0096 used the earlier gate. A late commit into
  that day is not in its export object.
- After a stop of the statistics rollup of more than two days, the catch-up keeps each minute
  bucket until the hour tier uses it. Before, each catch-up pass lost the minutes after its last
  complete hour.
- Terminal cleanup locks only the terminal tasks that it can delete. When the
  `enqueue_idempotency` or `released_dependencies` phase deletes the key or edge of a terminal task,
  it records the end of that hold in the new column `task_outcome.held_until`. A task that a schedule
  occurrence, an enqueue key, a dependency edge, or a young child keeps no longer stops the deletion
  of other tasks. When cleanup deletes the last target of a redrive source and the batch has room, it
  deletes the source in the same batch.
- Queue health does not count a row as `retention-lag` while cleanup keeps it on purpose: a redrive
  source with a target, a prerequisite of a live dependent, a parent of a child that is not yet
  eligible, or a task of an unexpired schedule occurrence or enqueue key. The lag of such a row counts
  from the end of its hold ([ADR 0122](decisions/0122-give-cleanup-and-health-one-retention-rule.md)).
- Queue health reports the degraded reason `maintenance-failing` when three runs of a routine
  failed one after another after its last completion, and `schedule-failing` when an enabled schedule failed in its last schedule pass.
  A dashboard package older than this release does not show these two reasons.
- Each retention window of N days is N times 24 hours. Before, PostgreSQL stepped calendar days in
  the session TimeZone, so across a daylight-saving change a window was one hour longer or shorter.
  In a UTC session, nothing changes.
- If the rollup or the export holds back a history retention pass, the pass records `incomplete`. It
  runs again on the next offer until the hold ends. Before, it recorded `succeeded` and waited for the
  next local date.
- `override_retention_policy_v1`, `revert_retention_policy_v1`, `override_maintenance_policy_v1`,
  and `revert_maintenance_policy_v1`, which `Queue.overrideRetentionPolicy` and the three other
  `Queue` policy methods call without the `audit` option, remove the audit entry of each setting
  that they change. With `audit`, these methods call the `_v2` functions and store the entry. A forced
  `sync_*_policy_v1` removes every entry, and a sync without force removes the entry of each
  setting whose effective value it changes. Each function that returns a policy row returns the new
  `operator_audit` column at its end.
- `dashboard_event_detail_v1` accepts any UUID in canonical form, so a record that the dashboard
  derives for a fast-tier task opens its detail. Before, it returned null for almost each such
  record.

Migration 0098 adds function versions, so its answers reach only the processes of 0.14.0:

- A replay of an absolute timer compares the target at millisecond precision. Before, a task that a
  Python, Go, or Rust worker parked with digits below the millisecond failed with a wait conflict
  when a TypeScript, Ruby, JVM, or .NET worker replayed it. A worker of an earlier release still
  calls `schedule_wait_v1`. Thus during the rollout, such a task can still conflict when a
  TypeScript, Ruby, JVM, or .NET worker of the earlier release replays it. Each SDK keeps the
  precision that it sends, so a rollout inside one language is safe.
- A signal to a terminal task that has no wait of that name returns `stale` and records no event.
  Before, it returned `not_waiting` and recorded `signal_rejected` each time. A sender that tries
  again after `not_waiting` can stop at `stale`.
- A second child set in one activation raises the child limit error of the SDK, not its conflict
  error. The task still fails with no retry.
- The group snapshot shows a callback that failed to enqueue at the finish, with its SQLSTATE, error message, and time. Retention deletes this record with the group.

Migration 0100 also adds function versions. A worker of 0.14.0 changes two failure rules:

- It cuts the `name`, the `message`, and the `stack` of a failure envelope to 1,024, 16,384, and 65,536
  UTF-8 bytes, and it adds `"truncated": true` to an envelope that it cut. A reader that expects
  the whole `message` of a long handler error gets the first part only
  ([Schema and SQL protocol: Envelope limits](architecture/schema-and-protocol.md#envelope-limits)).
- If a checkpoint value has more than 1,048,576 bytes of jsonb text, the worker fails the task
  without a retry, with `CheckpointValueSizeLimitError` or the name of its SDK. Before, each retry
  ran the operation of the checkpoint again. Correct the handler, and then redrive the task
  ([Delivery guarantees](guides/030-delivery-guarantees.md#keep-a-checkpoint-value-below-its-limit)).

A worker of 0.14.0 also changes two rules that need no migration:

- A child limit refusal now fails the task at the first attempt and not after `maxAttempts`. This
  applies to a second single child, a set of more than 100 children, and a child join whose
  results are larger than the result limit of the task. A second child set already failed at the
  first attempt. A handler replays the same child calls, so a retry got the same refusal and ran
  again the work that no checkpoint holds. Correct the handler, and then redrive the task
  ([Schema and SQL protocol: Durable replay conflicts](architecture/schema-and-protocol.md#durable-replay-conflicts)).
- A Rust worker that continued after a failed maintenance pass now ends its run, as the workers of
  the other six SDKs do. `Worker::run` drains the tasks in flight and returns the error of the pass.
  This also applies to the first pass at startup. Its supervisor must start it again
  ([Schema and SQL protocol: Failed maintenance pass](architecture/schema-and-protocol.md#failed-maintenance-pass)).

Some changes in the SDKs need a change in application code before the deployment.
[Change application code before the deployment](#change-application-code-before-the-deployment)
lists them.

A 0.12 process keeps working on schema version 104, because a migration inside a major line only
adds. Migration 0098 keeps `schedule_wait_v1`, `send_signal_v1`, and `create_children_v1` and their
answers. Migration 0100 keeps `fail_v1`, `fast_fail_v1`, and `save_checkpoint_v2` and their answers.
0.14.0 freezes `sql/releases/0104.sql`.

Migration 0101 changes two function bodies for every SDK version when it commits:

- While a live worker is registered, `tick_v1` runs the expired-lease scan of the full tier at most
  once in 500 ms. The gate interval is the shortest live `maintenance_interval_ms`, but never less
  than 1,000 ms, the default of each SDK. If you set a maintenance interval below 1,000 ms to find
  expired leases sooner, the full tier now finds an expired lease up to 500 ms plus that interval
  after it expires. That worker still ticks at its own interval, and each tick still promotes and
  recovers deadlines, attempt timeouts, and fast-tier leases. A fleet whose shortest interval is
  1,000 ms or more scans as before. A direct `tick_v1` caller with no live registered worker still
  scans on each tick
  ([Lifecycle: Maintenance cadence](architecture/lifecycle.md#maintenance-cadence)).
- A release from a queue with a concurrency policy counts the active leases of one admission shard
  through the index of migration 0102. It gives the same answer as before, and without the index it
  gives the same answer more slowly
  ([Lifecycle: Capacity release notifications](architecture/lifecycle.md#capacity-release-notifications)).

Migration 0104 changes these behaviors for every SDK version when it commits:

- An enqueue that reuses an expired key, and a queue purge, keep the end of the hold that they
  remove also while another transaction holds the outcome of the old task. Neither waits for that
  outcome. Queue health then counts the old task from the end of the hold, not from its windows.
- Queue health counts a fast-tier task from the end of each hold that a statement removed, for
  example an expired key that the key phase deleted. The cold export rows of `fast_task_outcome` do
  not change.
- A health poll behind many held rows stores where they end, and the next poll starts there. A poll
  in a read-only transaction or on a standby stores nothing and reads as before.
- The degraded reason `terminal-cleanup-stalled` reports terminal cleanup that did not complete a
  pass for longer than `row_retention_lag_ms` plus `terminal_cleanup_interval_ms` while finished
  tasks exist. Before a first completion, it waits until a finished task is past both row windows. A dashboard package of an earlier release does not know the code
  and skips it.

([Lifecycle: Terminal-task pruning](architecture/lifecycle.md#terminal-task-pruning) and
[Lifecycle: Retention health](architecture/lifecycle.md#retention-health)).

Migration 0105 changes one function body for every SDK version when it commits. A dashboard host
of 0.14.0 sends the task of the record that the page opens, and
`dashboard_event_detail_v1` then reads only the history rows of that task. Before, each event
detail read each fast-tier row. A host or page of an earlier release sends no task and gets the same
answer as before. An address that an operator saved before the upgrade names no task and still opens
its record
([Dashboard: Event detail](architecture/dashboard.md#event-detail)).

### Build the shard index

Migration 0102 runs outside a transaction. `CREATE INDEX CONCURRENTLY` lets claims, heartbeats,
and releases continue during the build. The build reads the whole `task_runtime` table, so its time
grows with the size of the table. It also waits for each transaction that was open on the table when
it started, so a long transaction delays it. A process of 0.14.0 does not wait for the
build, because the floor is 99. Until the build ends, each release with a concurrency policy counts
its shard more slowly. After the build, each claim writes one more index entry, and a heartbeat
stays a HOT update.

If the build fails, PostgreSQL keeps an invalid index with the name
`task_runtime_active_queue_shard_idx`, and the schema stays at version 100. A second run of the
migration stops with the error
`workhorse.task_runtime_active_queue_shard_idx is invalid after an earlier failed build`. If a
peer migrator failed its build at the same time, the step stops with the error
`workhorse.task_runtime_active_queue_shard_idx is missing or invalid after its build`.
`workhorse schema migrate` prints the error on the `Cause:` line, after the line that names the
failed step. `workhorse schema status` also lists the invalid index with the statement that drops
it. To repair the database:

1. Find the cause of the failure, for example a canceled statement or a full disk, and correct it.
2. Remove the invalid index:

   ```sql
   DROP INDEX CONCURRENTLY IF EXISTS workhorse.task_runtime_active_queue_shard_idx;
   ```

3. Run `workhorse schema migrate` again.

[Non-transactional steps](schema-lifecycle.md#non-transactional-steps) states the general rule.

### Change application code before the deployment

A 0.x minor release can make a change that is not an addition, and 1.0.0 cannot. These changes of
0.14.0 are in the source of an application, not in the database or the protocol. Thus they do not
affect a rolling deployment, but each one can stop a build or make a call fail. Change the
application before you deploy 0.14.0. The JVM SDK has no such change.

#### TypeScript: update code that reads a handler value

The `Handler` type returns `HandlerResult<TResult>`. A handler whose result type includes `null`,
such as the default `Json`, can return no value, and the worker stores `null`. A handler and a call
to `Worker.handle` or `replayHandler` compile as before. A handler whose result type excludes
`null` must still return a value (SM-2012).

Code that calls a `Handler` and reads its value can now read `undefined`. Thus this wrapper no
longer compiles:

```ts
const logged = async (handler: Handler<null>, context: HandlerContext<null>): Promise<Json> =>
  await handler(null, context);
```

To get the value that the worker stores, add `?? null`:

```ts
const logged = async (handler: Handler<null>, context: HandlerContext<null>): Promise<Json> =>
  (await handler(null, context)) ?? null;
```

A wrapper that only gives the value back can use the return type `Promise<HandlerResult>`. A
generic wrapper with the result type `R` must use the return type `Promise<HandlerResult<R>>`.
For such a wrapper, `?? null` does not give `R`, because `R` can exclude `null`. This change has no
effect on the stored results, the database, or a mixed fleet.

#### TypeScript: check payload contracts against the stored value

A TypeScript payload contract or result contract now validates the value of the JSON text that the
queue stores. Before, it validated the object that the caller gave (SM-2011). The handler reads the
stored value, so the contract now checks the value that the handler gets. A number token that a
double cannot hold exactly, such as `JSON.rawJSON("9007199254740993")`, fails each contract with
`TaskContractValidationError`, because the check could read only a rounded number. This change can
make an enqueue fail that passed before, or pass that failed before.

The contract reads the value that `JSON.stringify` gives for your object:

| Value in your object                                          | Value that the contract reads                          |
| ------------------------------------------------------------- | ------------------------------------------------------ |
| A `Date`, or another object with a `toJSON` method            | The value that `toJSON` gives                          |
| A property that the object inherits or that is not enumerable | No property                                            |
| A property whose value is `undefined`                         | No property                                            |
| A missing or `undefined` array member                         | `null`                                                 |
| A boxed `Number`, `String`, or `Boolean`                      | Its primitive value                                    |
| A `JSON.rawJSON` value                                        | Its JSON value, and a number token reads as its number |

Thus, for example:

- A `Date` field under `"type": "object"` now fails with `TaskContractValidationError`. A `Date`
  field under `"type": "string"`, for example with `"format": "date-time"`, failed before and now
  passes.
- A required field that the object only inherits now fails. An object with an `undefined` property
  now passes `"additionalProperties": false`.
- A `NaN` or infinite number, a `Map`, or a `Set` now fails with a `TypeError` that names its path,
  before the contract runs. Before, a contract that refused the value raised
  `TaskContractValidationError`.

To prepare for the upgrade:

1. Find each task type with a contract whose payload holds a value from the table.
2. Give such a field a plain JSON value, and give each required field as an own property.
3. Change the schema so it describes the value in the right column, for example `"type": "string"`
   for a `Date`.
4. If your code catches `TaskContractValidationError` for a non-finite number, a `Map`, or a `Set`,
   also catch `TypeError`.

The rule applies to an enqueue, a task group, a schedule, a child, and a handler result.

#### TypeScript: store only values that JSON keeps

The TypeScript SDK refuses a `NaN` or infinite number, a `Map`, and a `Set` at any depth in each
value that it stores as JSON, with a `TypeError` that names the path (SM-1930, SM-2011). Before,
JSON changed such a value to `null` or `{}`, and the task was accepted. The rule also applies to
the options of an enqueue, a child, or a schedule, and to the policy and contract definitions. For
example, an `executionTimeoutMs` of `NaN` now fails, and before it was stored as no timeout. Find
such values, and give a plain JSON value in their place.

#### TypeScript: send the dashboard origin with a login

The login `POST` of `@stablemates/workhorse-dashboard-server` refuses a request whose `Origin` is
absent, malformed, or another origin, with `403` (SM-1949). The login page of the dashboard sends
its own `Origin`. A client that posts the login form itself must send the `Origin` of the dashboard.
Behind a TLS proxy, set `publicOrigin`.

#### Python: rename the dashboard retry policy types

The binding generator of `workhorse.dashboard_v1` now names each branch of a retry policy union
from its `type` value (SM-2040). The six numbered names are removed, with no alias. Change each
import:

| Old name                                         | New name                                                   |
| ------------------------------------------------ | ---------------------------------------------------------- |
| `DashboardTaskDetailIdentityRetryPolicyVariant2` | `DashboardTaskDetailIdentityRetryPolicyDecorrelatedJitter` |
| `DashboardTaskDetailIdentityRetryPolicyVariant3` | `DashboardTaskDetailIdentityRetryPolicyExponential`        |
| `DashboardTaskDetailIdentityRetryPolicyVariant4` | `DashboardTaskDetailIdentityRetryPolicyFixed`              |
| `DashboardTaskRowRetryPolicyVariant2`            | `DashboardTaskRowRetryPolicyDecorrelatedJitter`            |
| `DashboardTaskRowRetryPolicyVariant3`            | `DashboardTaskRowRetryPolicyExponential`                   |
| `DashboardTaskRowRetryPolicyVariant4`            | `DashboardTaskRowRetryPolicyFixed`                         |

#### Python: give each payload key as a string

An enqueue now raises `ValueError` before any statement for a payload key that is not a `str`, and
for a `NaN` or infinite `float` (SM-1989). Before, `json.dumps` turned such a key into a string, and
`jsonb` kept one of two equal keys. A non-finite `float` failed in PostgreSQL and aborted the
transaction of the caller. Give each payload key as a `str`, and send no non-finite number.

#### Go: stop importing the sqlc example package

The generated queries of the sqlc example moved from `go/examples/sqlc/generated` to
`go/examples/sqlc/internal/generated`. Another module can no longer import them. The package held
the business queries of one example and was never part of the Workhorse Go API. If your code
imports `github.com/stablemates/workhorse/go/examples/sqlc/generated`, generate your own queries
with sqlc, as the example shows.

#### Go: require pgx 5.12.0

The Go module requires pgx 5.12.0, not 5.11.0, because pgx 5.12.0 fixes two high-severity
advisories. Minimum version selection raises the pgx requirement of your module to that version.
pgx 5.12.0 adds a `Tx` method to the `BatchResults` interface, so add that method to each custom
implementation or mock of that interface.

#### Rust: build records in two steps and give each match a fallback arm

0.14.0 opens the public records and enums of the Rust crate to additions, before 1.0.0. A later
release can then add a field or a variant without a break.

Each public record with public fields and each public enum is now `#[non_exhaustive]`, with eight
exceptions. The open types are in three groups:

- The options and query records, and the records that a caller builds with `new`, such as
  `WorkerOptions`, `EnqueueOptions`, `DashboardOptions`, `Idempotency`, and `TaskListQuery`.
- The records that `Queue`, `Admin`, and a worker return, such as `EnqueueResult`, `TaskSnapshot`,
  and the `*Details` error records.
- The enums whose values the protocol can extend, such as `TaskState`, `EnqueueOutcome`, and the
  dashboard `ProcedureError`.

`AdminAudit`, `BatchResult`, `DebounceSchedule`, `DependencyTerminalPolicy`,
`ScheduleCatchupPolicy`, `policies::RateLimit`, `dashboard::Authorization`, and
`dashboard::Principal` stay closed. In `api/rust.txt`, each open type has `#[non_exhaustive]`.

Outside the crate, a struct literal of an open record does not compile, also with
`..Default::default()` or `..Idempotency::new(key)`. Build a record in two steps:

1. Start from `Default::default()` or from the `new` of the record. `DashboardOptions` starts from
   `DashboardOptions::new(executor, authorize)`.
2. Set each other field that you need.

```rust
let mut options = EnqueueOptions::default();
options.queue = Some("billing".into());
options.priority = 10;
queue.enqueue("invoice.remind", &json!({ "invoiceId": invoice_id }), options).await?;
```

Read a record that the crate returns. Do not build one. A pattern that destructures it needs a `..`
rest.

Give each `match` on an open enum a fallback arm:

```rust
let Some(task) = admin.get_task(task_id).await? else { return Ok(()) };
let summary = match task.state {
    TaskState::Succeeded => "done",
    TaskState::Failed | TaskState::Canceled => "stopped",
    // A later release can add a state, so the match needs a fallback arm.
    _ => "open",
};
println!("{task_id}: {summary}");
```

If a `match` on `ProcedureError` or on `workhorse::Error` decides what to do, the fallback arm must
treat an unknown value as a failure. An enqueue transport that matches `EnqueueBind` or
`EnqueueColumnType` must refuse a kind that it does not know, for example with
`Error::InvalidArgument`.

The crate also no longer publishes these items. No application needs them:

- The constants `UNWIND_WINDOW` and `CLEANUP_WINDOW`. The worker keeps both windows, and
  [Schema and SQL protocol: Shutdown](architecture/schema-and-protocol.md#shutdown) states their
  lengths.
- The test hooks `Worker::empty_wait_for_test`, `Worker::claims_in_flight_for_test`, and
  `Worker::hold_heartbeat_rounds_for_test`, and the feature `__conformance-hooks`. If your
  `Cargo.toml` names the feature, remove it.
- `contracts::compile_stored_contract_schema`, and the methods `rows` and `read_pool` that an
  `Executor` bound exposed. Use
  `contracts::compile_contract_schema` to compile a schema.

#### Ruby: give the task type and the payload as positional arguments

`Queue#enqueue`, `TaskGroupBuilder#enqueue`, `HandlerContext#run_child`, and the `options` of a
`ChildTaskRequest` raise `ArgumentError` for `task_type:` or `payload:` before any statement
(SM-2039). Before, Ruby kept the last value of a repeated keyword, so such an option replaced the
task type or the payload that the positional arguments gave. Move the task type or the payload from
the options into the positional arguments. `EnqueueRequest.new`, `enqueue_many`,
`add_to_task_group`, and the Active Job adapter do not change.

#### Ruby: use Active Job 8.1 with the adapter

The Active Job adapter requires Active Job 8.1 or later, because Rails 8.0 reached the end of its
security support on 2026-11-07. With Active Job 8.0, a selection or a `require` of the adapter
raises `LoadError`. An application that uses only the native API still starts on Rails 8.0. If your
application uses the adapter, upgrade Rails to 8.1 before you deploy 0.14.0.

#### .NET: set the JSON options in code

`AddWorkhorse` throws `InvalidOperationException` for a `Json` section under `Workhorse:Queue` or
`Workhorse:Worker` (SM-2041). Before, the binder created a `JsonSerializerOptions` with the general
defaults, and that replaced the Web defaults. Remove the section, and set the JSON options in code:
`services.Configure<WorkerOptions>(options => options.Json = ...)`, or register a `Queue` with
`new QueueOptions { Json = ... }` before `AddWorkhorse`.

## Upgrade from 0.11.x to 0.12.0

0.12.0 shows the task group of a member task in the dashboard task detail. It also makes
the dashboard task estimate follow the current size of the task table. The upgrade is a rolling
deployment, and a mixed fleet is supported while it runs.

1. Run `workhorse schema migrate`. It applies migrations 0091 through 0092 and leaves the schema at
   version 91.
2. Roll out the new processes in any order.

A 0.11.0 database is at schema version 89. The migrations replace dashboard functions and change no
stored rows:

| Migration                                                      | Schema version | Changes                                                                       |
| -------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------- |
| `0091-show-the-task-group-in-the-task-detail.sql`              | 90             | `dashboard_task_detail_v1` returns the task group of a member task            |
| `0092-scale-the-dashboard-task-estimate-by-the-table-size.sql` | 91             | `dashboard_task_estimate_v1` scales the stored task density by the table size |

Each of the two migrations does not raise the floor, so it stays 76. Migration 0091 replaces the body of
`dashboard_task_detail_v1`, and its document gains the key `group`. For a member task, `group` holds
the group ID, the position of the member, and the state of the group. For another task, it is null.
A dashboard host of every SDK version passes the document through, so it serves the key when the
migration commits. A dashboard of 0.12.0 on a schema below 90 gets no `group` key and
shows no group in the task detail.

Migration 0092 replaces `dashboard_task_estimate_v1`. Before it, the estimate was `reltuples` as the
last `ANALYZE` or `VACUUM` stored it. Thus, after a bulk enqueue, the sidebar counts and the Queues
page counted every task row exactly until autoanalyze ran. Now the estimate scales the stored rows
per page by the current number of pages, so both reads use their estimates at once. The migration
also replaces the body of `dashboard_task_counts_v1`, to change only a comment.

A 0.11 process keeps working on schema version 91, because a migration inside a major line only
adds. 0.12.0 freezes `sql/releases/0091.sql`.

## Upgrade from 0.10.x to 0.11.0

A 0.10.0 database is at schema version 86. Migrations 0088 through 0090 do not raise the SDK schema
floor. Thus the upgrade is a rolling deployment, and a mixed fleet is supported while it runs.

1. Run `workhorse schema migrate`. It applies migrations 0088 through 0090 and leaves the schema at
   version 89.
2. In the code and the configuration of each worker, remove the heartbeat opt-out. The table below
   gives its name in each SDK.
3. Give each worker a pool with a known size of at least 3.
4. Roll out the new processes in any order.

0.11.0 removes the heartbeat opt-out from every SDK. With the opt-out, heartbeat rounds borrowed
ordinary pool connections. A round could then wait behind claims and settlements, a lease could
expire, and a task could run twice. Now every worker reserves a dedicated heartbeat connection.
A worker needs 3 connections: the listener, the heartbeat connection, and one statement. The Rust
listener opens its connection outside the pool, so a Rust pool of 3 holds the heartbeat connection
and two statement connections. A worker on
a pool below 3, or on a pool of unknown size, fails at construction. Its error names the size that
it found, the size that it needs, and the next step. [ADR
0071](decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md) records the
decision.

| SDK        | Remove                                                                                                                                   | Give the worker                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| TypeScript | `sharedHeartbeats` from each `Worker` and `createWorker` call                                                                            | A node-postgres `Pool` with `max` of at least 3. An adapter takes it as the option `pool`. |
| Python     | `shared_heartbeats` from `Worker`, `AsyncWorker.from_psycopg`, and `AsyncWorker.from_asyncpg`                                            | A pool that reports a maximum size of at least 3.                                          |
| Go         | `WorkerOptions.SharedHeartbeats`                                                                                                         | A `*pgxpool.Pool` with `MaxConns` of at least 3.                                           |
| Rust       | `WorkerOptions::shared_heartbeats`                                                                                                       | A pool with a maximum size of at least 3.                                                  |
| Ruby       | `shared_heartbeats:` from `Worker.new`                                                                                                   | A pool that reports a `size` of at least 3.                                                |
| JVM        | `Worker.Builder.sharedHeartbeats(boolean)`, Kotlin `sharedHeartbeats`, and the Spring Boot property `workhorse.worker.shared-heartbeats` | A `DataSource` pool of at least 3. If you declare `poolMaxSize`, declare the real size.    |
| .NET       | `WorkerOptions.SharedHeartbeats` and the `Workhorse.Hosting` key `Workhorse:Worker:SharedHeartbeats`                                     | An `NpgsqlDataSource` with `Max Pool Size` of at least 3.                                  |

A JVM `DataSource` with no declared `poolMaxSize` reports no size. A .NET data source with
`Pooling=false` has no pool limit. In these two cases, the worker does not check a size at
construction. The readiness check at the start of each run is then the guard. The worker must
reserve the heartbeat connection and borrow one more connection within its startup budget. If it
cannot, the run throws `WorkhorseException` on the JVM or `WorkerStartupException` in .NET.

A caller that still gives the removed option gets a compile failure or an error that names the
removal. A `Queue` does not change: it still takes a connection or a transaction.

| Migration                                                                    | Schema version | Changes                                                                                                                                                                                            |
| ---------------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0088-count-only-prunable-rows-as-row-retention-lag.sql`                     | 87             | Row retention lag skips a member of an unfinished task group and counts from the finish of the group                                                                                               |
| `0089-settle-cancel-timeouts-and-bound-schedule-reads.sql`                   | 88             | Recovery skips a timed-out attempt that waits for its cancellation, the Schedules page reads a bounded number of occurrences, and the registry prune finds expired kept pauses through their index |
| `0090-settle-a-fast-tier-cancellation-at-its-deadline-after-its-timeout.sql` | 89             | Fast-tier recovery closes an attempt with a pending cancellation `canceled` when its deadline passed after its timeout                                                                             |

Migration 0088 does not raise the floor, so it stays 76. It replaces `queue_health_v1`. Its row
retention lag skips a member of a task group that has not finished, because terminal cleanup keeps
that row on purpose. The lag of a member also counts from the finish of its group. The health
document keeps its keys, and the migration changes no rows. Thus every process of every SDK version
gets the new result when the migration commits.

Migration 0089 does not raise the floor either. It replaces the bodies of `recover_expired_v1`,
`dashboard_cron_v1`, `prune_worker_registry_v1`, and `create_history_day_v1`, and it changes no
rows:

- The full-tier timeout scan skips an attempt with a pending cancellation while its deadline is
  ahead.
- `dashboard_cron_v1` reads at most 1,001 occurrences for each listed schedule and reports at most
  1,000. The new key `occurrenceCountCapped` is `true` above that count. A dashboard host of every
  SDK version passes the document through, so it serves the key when the migration commits.
- The registry prune deletes expired kept pauses through `worker_pause_tombstone_expires_idx`.
- The comment in `create_history_day_v1` states the real lock order of the history parents. Its
  statements do not change.

Migration 0090 does not raise the floor either. It replaces the body of `fast_recover_expired_v1`,
and it changes no rows. If a fast-tier attempt has a pending cancellation and its deadline passed,
recovery closes the task `canceled`, also when its attempt timeout is earlier than its deadline.
Before, recovery locked that row in each tick and settled nothing until the lease expired.

A 0.10 process keeps working on schema version 89, because a migration inside a major line only
adds. 0.11.0 freezes `sql/releases/0089.sql`.

## Upgrade from 0.9.x to 0.10.0

0.10.0 lets a producer throttle an enqueue into a fast-tier queue. Its dashboard hosts
read the retention preview through the new `dashboard_retention_preview_v1`. Its workers deregister
through the new `deregister_worker_v2`. Thus the schema floor rises. The upgrade is a rolling
deployment, and a mixed fleet is supported while it runs.

1. Run `workhorse schema migrate`. It applies migrations 0075 through 0087 and leaves the schema at
   version 86.
2. Roll out the new processes in any order.

A 0.9.0 database is at schema version 73. The migrations only add, or change behavior that was an
error:

| Migration                                                               | Schema version | Changes                                                                                                                          |
| ----------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `0075-allow-throttle-on-fast-tier-queues.sql`                           | 74             | `enqueue_throttle_v1` and `enqueue_many_v1` accept throttle on a fast-tier queue                                                 |
| `0076-add-the-dashboard-retention-preview-function.sql`                 | 75             | `dashboard_retention_preview_v1`, which returns the retention preview document                                                   |
| `0077-fence-the-worker-deregistration-by-instance.sql`                  | 76             | `deregister_worker_v2`, which deletes a registry row only for the instance of the caller                                         |
| `0078-copy-the-diagnostic-details-into-hint.sql`                        | 77             | Each P1001 to P1010 error also carries its DETAIL JSON in HINT                                                                   |
| `0079-bound-the-history-partition-lock-waits.sql`                       | 78             | Partition DDL waits at most 250 ms for each lock, and retention and partition preparation run last                               |
| `0080-compare-the-enqueue-fingerprint-instants-as-values.sql`           | 79             | An enqueue fingerprint compares `runAt` and `deadline` as instants, so a replay matches from any session time zone               |
| `0081-bound-the-dense-cron-evaluation.sql`                              | 80             | `cron_occurrences_v1` resolves only the wall-clock times near its window, and its results do not change                          |
| `0082-keep-the-operator-pause-after-a-registry-prune.sql`               | 81             | A registry prune keeps the operator pause of a paused instance, and the same instance gets it back                               |
| `0083-fire-skip-schedules-within-the-supported-delay.sql`               | 82             | A `skip` schedule fires each occurrence inside the supported delay and records the occurrences it skips                          |
| `0084-recheck-terminal-cleanup-references-and-continue-lease-scans.sql` | 83             | Terminal cleanup keeps a task that got a new reference during a batch, and a full expired-lease scan does not space the next one |
| `0085-make-the-day-and-schedule-lock-keys-unambiguous.sql`              | 84             | A history-day lock does not depend on the session DateStyle or time zone, and two schedules do not share an occurrence lock      |
| `0086-report-the-fast-tier-retry-of-an-expired-timeout.sql`             | 85             | A fast-tier attempt timeout that starts another attempt returns its retry state                                                  |
| `0087-show-the-last-schedule-skip-on-the-dashboard.sql`                 | 86             | The dashboard Schedules page shows the last skip of a `skip` schedule                                                            |

The SDK schema floor rises from 73 to 76. Every SDK statement catalogue names
`dashboard_retention_preview_v1`, which schema version 75 adds, and `deregister_worker_v2`, which
schema version 76 adds. Thus the migrations must run before the first new process starts. 0.10.0
freezes `sql/releases/0086.sql`.

If the schema is below version 76, the compatibility check refuses it. A new dashboard host refuses
its requests, and a new worker refuses to start. A new `Queue` or `Admin` refuses each call before
its first statement. The TypeScript SDK does this from 0.11.0. In 0.10.0, only
`assertSchemaCompatible` and a TypeScript `Worker.run` with a dedicated heartbeat connection
refuse.

Schema version 77 does not raise the floor. Migration 0078 changes only the HINT of the P1001 to
P1010 errors, and DETAIL does not change.

Schema version 78 does not raise the floor. Migration 0079 changes only the bodies of
`prepare_history_partitions_v1`, `retire_history_partitions_v1`, and `run_maintenance_v1`, and no
signature. Every process gets the
bounded partition lock waits when the migration commits.

Migration 0079 changes the row order of `run_maintenance_v1`. The set of phases does not change.
`history_partitions` and the retention phases now come after `worker_registry`, because the DDL
phases must run last so that their parent locks end when the call commits. No SDK reads the rows by
position, so this is a change of behavior and not a breaking change.

Schema version 79 does not raise the floor. Migration 0080 changes the bodies of `enqueue_batch_v1`
and `enqueue_debounce_v1`, and no signature. A replay that the earlier schema rejected only because
of the session time zone now returns the bound task. A fingerprint stored before the migration
still matches an exact replay. Every process gets the new comparison when the migration commits.

Schema version 80 does not raise the floor. Migration 0081 changes only the body of
`cron_occurrences_v1`, and no signature. The occurrences and their order do not change. Every
process gets the bounded evaluation when the migration commits.

Schema version 81 does not raise the floor. Migration 0082 adds the table `worker_pause_tombstone`.
It changes the bodies of `register_worker_v1`, `deregister_worker_v1`, `deregister_worker_v2`,
`set_worker_paused_internal_v1`, and `prune_worker_registry_v1`, and no signature. A worker of any
SDK version gets its kept pause back when it registers again, because the pause comes back in the
return value of `register_worker_v1`. A registration with a long `registry_interval_ms` now stays
for at least three intervals before maintenance prunes it.

Schema version 82 does not raise the floor. Migration 0083 adds the nullable columns
`last_skipped_at`, `last_skipped_count`, and `last_skipped_through` to `schedule_definition`. It
changes only the body of `fire_due_schedules_v2`, and no signature or result shape. A `skip`
schedule now fires each occurrence that is not older than the supported delay,
`GREATEST(60 seconds, 2 × evaluation_window_ms)`, and records the older occurrences it skips. Thus
after a delay inside the supported delay, a `skip` schedule fires occurrences that the earlier
schema skipped. The pass also tries each namespace lock before it reads occurrence history. Every
process of every SDK version gets the new behavior when the migration commits.

Schema version 83 does not raise the floor. Migration 0084 changes only the bodies of
`prune_full_terminal_tasks_internal_v1`, `recover_expired_v1`, and `tick_v1`, and no signature or
result shape. Terminal cleanup now rechecks the references of its locked rows in a second
statement. Thus at read committed, a task that got a dependency during a batch stays, and the rest
of the batch is deleted. The terminal_tasks phase no longer fails with SQLSTATE `23001` there.

A recovery scan that fills its share of the limit no longer spaces the next expired-lease scan.
Every process of every SDK version gets the new behavior when the migration commits.

Schema version 84 does not raise the floor. Migration 0085 changes the bodies of `fire_schedule_v1`,
`fire_due_schedules_v2`, `create_history_day_v1`, `retire_history_day_v1`,
`retire_history_partitions_v1`, and `prepare_history_partitions_v1`, and no signature or result
shape. A history-day lock now gives one day the same lock under every session DateStyle and time
zone. A history partition gets the name of its UTC day under every session time zone. Two schedules
whose namespace or name contains a colon no longer share an occurrence lock, so one no longer defers
the other.

Migration 0085 also renames a history partition that has the name of the wrong UTC day. Only a
calendar day that the session time zone skipped can produce such a name. Every process of every SDK
version gets the new locks when the migration commits.

Schema version 85 does not raise the floor. Migration 0086 changes the body of
`expire_owned_telemetry_v1`, and no signature or result shape. A fast-tier attempt timeout that
starts another attempt now returns `ready` or `scheduled` in `retry_state`, not null. Thus the
workers of all seven SDKs record the retry span and the retry count for it. A Go or Rust worker
from before SM-1734 does not read `retry_state`, so it records no retry telemetry for a timeout.
Every process of every SDK version gets the new result when the migration commits.

Schema version 86 does not raise the floor. Migration 0087 appends `last_skipped_at`,
`last_skipped_count`, and `last_skipped_through` to `dashboard_schedule_definition_v1`.
`dashboard_cron_v1` returns them as `lastSkippedAt`, `lastSkippedCount`, and `lastSkippedThrough`
on each application schedule. The view keeps its earlier columns, and the document only gains keys.
A dashboard host of every SDK version passes the document through, so it serves the keys when the
migration commits. A dashboard of this release on a schema below 86 gets no skip keys and shows no
skip.

A 0.9 process keeps working on schema version 86. Its dashboard host still sends its own retention
preview statement, which reads tables that the migrations do not change. Its worker still sends
`deregister_worker_v1`, which migration 0077 does not change. Every process gets the throttle
behavior when migration 0075 commits. On schema 73, a throttled enqueue into a fast-tier queue still
raises the fast-tier error with the feature `throttle`.

While the fleet is mixed, the deregistration fence stops only a late deregistration that a new
process sends. A 0.9 process and a new process can use the same worker ID. Then a late
`deregister_worker_v1` call of the 0.9 process can still delete the row of the new run. The fence
is complete when no 0.9 worker runs. Each SDK keeps its own guard for one release. The guard stops
a late statement of an earlier run in the same process from changing the row of a later run.

## Upgrade from 0.8.x to 0.9.0

0.9.0 renews leases through `heartbeat_many_v2`, which does not wait for a locked
task row ([ADR 0105](decisions/0105-skip-a-locked-row-in-a-heartbeat-and-report-the-lease-as-busy.md)).
It also adds `heartbeat_v2`, which renews one lease by the same rule. Its SDKs call the new
functions, so the schema floor rises. The upgrade is a rolling deployment, and a mixed fleet is
supported while it runs.

1. Run `workhorse schema migrate`. It applies migrations 0073 through 0074 and leaves the schema at
   version 73.
2. Roll out the new processes, producers too.

A 0.8.0 database is at schema version 71. The migrations only add:

| Migration                                             | Schema version | Adds                                                        |
| ----------------------------------------------------- | -------------- | ----------------------------------------------------------- |
| `0073-skip-a-locked-row-in-a-heartbeat.sql`           | 72             | `heartbeat_many_v2`, which reports a locked lease as `busy` |
| `0074-skip-a-locked-row-in-a-one-lease-heartbeat.sql` | 73             | `heartbeat_v2`, which reports a locked lease as `busy`      |

The SDK schema floor rises from 69 to 73. Every SDK statement catalogue names `heartbeat_many_v2`
and `heartbeat_v2`. The compatibility check of 0.9.0 refuses a schema below version 73. Thus the
migrations must run before the first new process starts. 0.9.0 freezes `sql/releases/0073.sql`.

A 0.8 process keeps working on schema version 73. It calls `heartbeat_many_v1` and `heartbeat_v1`,
which do not change, so it still waits for a locked row. A new worker calls `heartbeat_many_v2` and
does not wait. Both renew the same columns.

The TypeScript return type of the batched heartbeat surfaces gains `busy`, as
[`CHANGELOG.md`](../CHANGELOG.md) states. The new `Queue.tryHeartbeat` calls `heartbeat_v2`.
`Queue.heartbeat` and `Queue.heartbeatStatus` still call `heartbeat_v1` and wait for a locked row.

## Upgrade from 0.7.x to 0.8.0

0.8.0 adds task groups and the checkpoint input check. Its SDKs call new SQL functions, so the
schema floor rises. The upgrade is a rolling deployment, and a mixed fleet is supported while it
runs.

1. Run `workhorse schema migrate`. It applies migrations 0066 through 0072 and leaves the schema at
   version 71.
2. Roll out the 0.8.0 processes.

A 0.7.0 or 0.7.1 database is at schema version 64. The migrations only add:

| Migration                                                              | Schema version | Adds                                                                                                        |
| ---------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------- |
| `0066-add-task-groups-with-completion-callbacks.sql`                   | 65             | The task group tables and functions that every SDK statement catalogue names                                |
| `0067-count-task-group-outcomes-in-counter-shards.sql`                 | 66             | Counter shards for task groups, and `dashboard_task_groups_v1`                                              |
| `0068-read-the-newest-task-group-events.sql`                           | 67             | `list_newest_task_group_events_v1`, for the task group detail of the dashboard                              |
| `0069-check-the-input-of-a-checkpoint-on-replay.sql`                   | 68             | `task_checkpoint.input_fingerprint` and `save_checkpoint_v2`                                                |
| `0070-fence-a-task-group-member-add-and-index-the-group-list.sql`      | 69             | A lease check for a member add in `add_task_group_members_v1`, and the index `task_group_state_created_idx` |
| `0071-lock-purged-runtime-rows-in-identity-order.sql`                  | 70             | A lock order for `purge_queue_internal_v1`: every runtime row, then every task row, each in identity order  |
| `0072-purge-a-queue-that-holds-a-prerequisite-of-a-live-dependent.sql` | 71             | A purge that cancels, not deletes, a task whose dependent outside the purge waits (ADR 0101)                |

Migration 0070 is the first non-transactional step. It builds `task_group_state_created_idx` with
`CREATE INDEX CONCURRENTLY`, so the build does not block writes to `task_group`. If the step fails
part-way, the earlier statements stay applied and the schema stays at version 68. A failed build
can leave an invalid index, and the rerun then skips the build. Before you run the step again, do
these steps:

1. Drop the invalid index:

   ```sql
   DROP INDEX CONCURRENTLY IF EXISTS workhorse.task_group_state_created_idx;
   ```

2. Run `workhorse schema migrate` again.

[Non-transactional steps](schema-lifecycle.md#non-transactional-steps) gives the query that lists
every invalid Workhorse index.

The SDK schema floor rises from 54 to 69. Every SDK statement catalogue names `save_checkpoint_v2`,
which schema version 68 adds. Schema version 69 also fences a member add: on an earlier schema, a
worker whose lease expired can still add tasks to the group of its member task. The compatibility
check of 0.8.0 refuses a schema below version 69. Thus the migration must run before the first
0.8.0 process starts.

Schema versions 70 and 71 do not raise the floor, so it stays 69. Migration 0071 changes only the
lock order of a queue purge. Migration 0072 changes what a purge does with a task that a dependent
outside the purge waits for: the purge cancels that task instead of a delete, and the purge count
includes it. No SDK statement and no result shape changes, and no SDK reads the difference between
a deleted and a canceled task in the purge result. Every process uses the new purge when the
migration commits, so a higher floor only refuses schema 69 or 70 and adds no protection. On
schema 69 or 70, such a purge still fails with `23001`.

A 0.7 process keeps working on schema version 71, because a migration inside a major line only
adds. Thus old and new processes can run together during the rollout:

- A 0.7 worker can run a member task. PostgreSQL counts the outcome of a member task in a trigger
  on `task_outcome`, so the group counts do not depend on the SDK version.
- A 0.7 process cannot create a task group, and its handlers cannot read or add to a group.
- A 0.7 worker saves a checkpoint through `save_checkpoint_v1`. That function calls
  `save_checkpoint_v2` with no input fingerprint, so its results do not change.

A checkpoint that Workhorse saved before the upgrade has no input fingerprint. A checkpoint that a
0.7 worker saves during the rollout also has none. If the stored checkpoint has no fingerprint,
Workhorse does not check the input. The replay returns the stored value, even when the handler now
gives an input. A 0.7 worker does not compare fingerprints at all. Thus the check applies only to
checkpoints that a 0.8.0 worker saves with an input, and only when a 0.8.0 worker replays them.

0.8.0 also changes two TypeScript behaviors. `Worker.runOnce()` returns `false` after a pass that
only released tasks, and a child request with no queue goes to the queue of its parent task.
[`CHANGELOG.md`](../CHANGELOG.md) gives the details of each change.
