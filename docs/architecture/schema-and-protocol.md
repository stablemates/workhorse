# Workhorse architecture: schema and SQL protocol

This page is part of the [Workhorse architecture reference](../architecture.md). It owns the schema
version, the migration plan and runner, and SQL protocol conformance.

Workhorse is a durable queue in PostgreSQL. Its lifecycle transitions that correctness depends on
are in versioned SQL functions. The TypeScript, Python, Go, Rust, Ruby, JVM, and .NET `Queue`,
`Admin`, and `Worker` stay thin protocol clients.

## Schema versions and migrations

The schema version identifies the installed database objects. The migration runner moves an
installation from one version to the next.

### Current version and baseline

The current schema version is 148 (`WORKHORSE_SCHEMA_VERSION`) and the migration baseline is 6
(`WORKHORSE_SCHEMA_BASELINE_VERSION`). `sql/releases/0006.sql` contains the baseline clean-install
artifact, which is the 0.2.0 schema.

The chain started at 1. When support for 0.1.x stopped, the chain was cut to this baseline
([ADR 0073](../decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)). Thus
`applySchemaMigrationPlan` refuses an installed version below 6. Its message names Workhorse 0.2.1
as the last release that migrates such a version.

SQL protocol functions keep their independent `_vN` suffix. A schema migration does not rename a
function or give that suffix a different meaning.

### Install, migrate, and contract

- `installSchema` reads `sql/schema.sql`. It accepts a fresh database or an already-current schema.
- `migrateSchema` applies `SCHEMA_MIGRATIONS` from `sql/migrations/` through the same path as
  `workhorse schema migrate`. It stops before the first step whose `kind` is `contract`, and reports
  that step in `MigrateSchemaResult.contractStop`.
- `contractSchema` applies the one contract step that is pending at the installed version, through
  `workhorse schema contract`. That command requires `--yes`. First, it names every worker that is
  still live on a retiring protocol.

The current migration plan has one contract step. `0025-add-a-fast-task-tier.sql` moves schema 24 to
25 and retires protocols 1 through 4. Thus, on an older installation, `migrateSchema` stops at
schema 24, and `contractSchema` applies step 25. The additive steps 26 through 148 follow. A second
`migrateSchema` run then completes the plan.

Their files run from `0026` to `0149`. File number `0035` was reserved and never used. Thus, from
`0036` on, the number of a file is one above the version that it produces.
Use `SCHEMA_MIGRATIONS` to find the schema version that each file produces.

Step 25 ships without the usual retention window, as
[ADR 0077](../decisions/0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md) §6
records.

### Migration history and served protocols

A clean installation records `(6, 'baseline')` in `workhorse.schema_migration`, then one row per
later step.

`workhorse.protocol_version` records the served SQL protocol versions (currently exactly 5). It is
independent of that history. `readProtocolVersions` reads it. If that table is absent, it returns
null.

### The migration plan

`migrateSchema` gives the ordered execution to the internal `applySchemaMigrationPlan` function. Its
`SchemaMigrationPlan` has `baselineVersion`, `currentVersion`, `steps`, and `readStep` fields.

Each `SchemaMigrationStep` has `fromVersion`, `toVersion`, `file`, `description`, `kind`,
`execution`, and `retiresProtocolVersions` fields:

- `kind` is `additive` or `contract`.
- `retiresProtocolVersions` is required on a contract step and forbidden on an additive one.
- `execution` is `transactional` or `nontransactional`. If it is absent, it defaults to
  `transactional`.

Every migration file starts with a `-- workhorse-migration: {"kind": ...}` declaration. The runner
requires that this declaration agrees with its `SCHEMA_MIGRATIONS` entry on both `kind` and
`execution`.

### Transactional steps

The plan runner wraps every step file in one transactional script, in this order:

1. `BEGIN`.
2. The `pg_advisory_xact_lock(hashtext('workhorse:schema-migration'))` lock.
3. A guard that raises unless exactly one `workhorse.schema_version` row equals `fromVersion`.
4. The step body.
5. The bookkeeping that advances `workhorse.schema_version` and inserts the
   `workhorse.schema_migration` row.
6. `COMMIT`.

Before execution, the runner rejects a body that contains any of these:

- `BEGIN`, `COMMIT`, `ROLLBACK`, or `START TRANSACTION`.
- A statement-ending `END` or `ABORT`.
- `PREPARE TRANSACTION`.

When a step fails, the runner reports one of two outcomes:

- If a concurrent migrator committed the same step, the runner treats the failure as the success of
  that migrator.
- Any other failure rolls back atomically and reports
  `Workhorse migration <file> failed and was rolled back`.

Before the runner reads the version back, it sends `ROLLBACK`. If the caller passed a single
`Client` rather than a `Pool`, a failed step leaves an aborted transaction. The `ROLLBACK` ends it.

### Nontransactional steps

A step that declares `execution: "nontransactional"` runs outside that script. Thus
`CREATE INDEX CONCURRENTLY` can reach PostgreSQL outside a transaction block.

`splitSqlStatements` divides its body at semicolons outside strings, quoted identifiers, comments,
and dollar-quoted bodies. The runner sends the guard, then each statement, then the bookkeeping, as
separate queries. The runner repeats the guard inside the bookkeeping transaction, behind the
advisory lock. The runner does not set `lock_timeout` for such a step.

Nothing rolls back. If a statement fails, the earlier statements stay applied at the starting
version. The runner reports `Workhorse migration <file> failed part-way and rolled nothing back`.

### Refused installations

Each of these fails without running a migration:

- An installed version below the baseline 6 or above the current 148.
- A version no step starts from.
- A `workhorse.schema_version` table without exactly one row.

`isMissingDatabaseRelationError` unwraps database errors through `databaseErrorCode`. It returns
true only for PostgreSQL SQLSTATE `3F000` (invalid schema name) or `42P01` (undefined table).

### Migration tests

`typescript/core/test/schema-migrations.test.ts` migrates every frozen artifact under
`sql/releases/`. It requires that the schema-only dump is equal to the dump of a clean installation.

## SQL protocol conformance

The SQL protocol is the set of versioned functions and views that clients use. Shared fixtures make
sure that each language uses the protocol in the same way.

### Manifest and compatibility fixture

`protocol/v1/manifest.json` declares fixture format 1 and SQL protocol 5. It accepts installed
schema versions 143 and newer inside the major line, and client protocol 5 only. Version 143
adds [checkpoint retries, compensation, published state, updates and termination](../decisions/0147-keep-durable-operations-with-the-task.md).
Version 142 accepts negative priorities in enqueue requests and recurring schedules. Version 134
adds the [checkpoint fork](data-model.md#checkpoint-fork) statements to all seven catalogues.
Only TypeScript exposes the operator methods. Version 133 added `continue_as_new_v1` for
[bounded continuation](lifecycle.md#bounded-continuation). Version 132 adds
`send_inbox_signal_v1` and `receive_signal_v1` for the
[signal inbox](data-model.md#signal-inbox). Version 131 validates the child join constraint.
Version 130 adds `create_child_v3` and `create_children_v3` for [named joins](data-model.md#named-child-joins).

Migration 0136 changes the query in `dashboard_tasks_cursor_v1`. It combines the runtime and
outcome rows before the join to the task and passes the page size directly to `LIMIT`. PostgreSQL
can then use the outcome indexes for the first page in update order. The SDK floor stays at 134.
The migration adds no routing field, admission rule or durable record. It updates the
[checkpoint fork](../decisions/0145-fork-from-one-verified-checkpoint.md) preview to accept
only schema 135. The preview on schema 134 still accepts only schema 134.

Versions 136 and 137 add [adaptive dashboard counts](dashboard.md#sidebar-counts). They do not
raise the SDK floor. The new dashboard accepts the earlier response without `countAccuracy`.

Migration 0139 limits the [activity chart](dashboard.md#activity) worker lookup to the selected tasks.
It adds no routing field, admission rule or durable record. The checkpoint fork preview accepts only schema 138.

Migration 0140 schedules [callback retries](task-groups.md#create-and-callbacks) on finished groups.
The preview accepts only schema 139. A retry creates the same callback record and fork barrier
as the first enqueue. No task inherits the retry schedule.

Migration 0141 lets a [claim](lifecycle.md#key-limits-and-the-policy-window) retry without exhausted
budgets. That migration installs the preview for schema 140. A fork keeps its budget, cost and route. The retry
changes no admission limit and creates no new record.

Migration 0142 widens the priority checks without scanning rows. Migration 0143 validates them and
updates enqueue, schedule sync and the fork preview. The preview accepts only schema 142.
See [ADR 0146](../decisions/0146-allow-negative-task-priorities.md).

Migration 0144 installs the fork preview for schema 143 only. It keeps the signal functions for
existing callers and separates ordinary signals from [task updates](lifecycle.md#published-state-and-task-updates).
See the [upgrade notes](../upgrading.md#upgrade-from-142-to-150) for restricted roles.

Migration 0145 keeps a weighted budget wait separate from exhausted concurrency. It installs the
fork preview for schema 144 only. The SDK floor stays at 143.

Migration 0146 prevents repeated reads of the filtered claim window on the full tier.
It changes no admission rule, routing field or durable record. The fork preview accepts only
schema 145. The SDK floor stays at 143.

Migration 0147 starts a worker-filtered page of the cursor task listing from the tasks of that
worker. It changes no filter, order or cursor. The fork preview accepts only schema 146. The SDK
floor stays at 143.

Migration 0148 lets existing indexes answer the dashboard [task search](dashboard.md#task-search).
It changes no admission rule, routing field or durable record. The fork preview accepts only
schema 147. The SDK floor stays at 143.

Migration 0149 lets the dashboard queue, worker, and task type filters accept
[several values](dashboard.md#filters-with-several-values), and lets a filter menu
[search its values](dashboard.md#search-a-filter-menu). Each new input key is optional. The fork
preview accepts only schema 148. The SDK floor stays at 143.

Migration 0130 adds the child [cancellation policy](data-model.md#cancellation-and-errors).

Migration 0129 adds optional `featureHints` to the results of `dashboard_tasks_v1`,
`dashboard_tasks_cursor_v1`, and `dashboard_task_detail_v1`. The dashboard can display results
without this field from an older host. The host in this build requires schema 143.

Migrations 0126 through 0128 add handler versions. The SDKs
use `enqueue_many_v2`, `claim_many_v3` and `complete_many_and_claim_v3` for requests with versions.
See [ADR 0139](../decisions/0139-route-tasks-by-handler-version.md).

Migration 0125 adds optional `details.claim_budget`
to full-tier `claimed` events and optional `claimBudget` to the result of `dashboard_task_detail_v1`.
It appends `budget_name` (text) and `budget_cost` (integer) after `priority` in `dashboard_task_v1`.
Both columns allow null. If a task names a budget, a null cost means one token.

Migration 0124 adds `checkpoint_permit_v1`, which every SDK
catalogue names, and `dashboard_checkpoint_permit_v1` for [permit suspensions](data-model.md#task_permit_suspension)
([ADR 0137](../decisions/0137-charge-a-named-budget-before-a-checkpoint-operation.md)).
Version 121 adds `register_worker_v2` for worker names. Version 122 validates the name constraint.
Version 119 adds the [cost of a named budget](data-model.md#naming-a-budget-on-a-task)
and `budget_status_v2`. Version 120 validates the checks on `task` and `task_runtime`.
The floor prevents an older database from ignoring the cost that an SDK sends.
Version 118 identifies the source of a redrive refusal and checks the task type in a dry run.
Version 117 adds `cooldown_v1`, which every SDK calls to stop refill
of a [named budget](data-model.md#shared-cooldown). Versions 115 and 116 change only function
bodies. Version 114 was the floor because it refuses a task type and each queue name
of a worker of more than 256 UTF-8 bytes. Each SDK of this release checks these names before its
statement, and the floor makes sure that the database refuses them for each other writer too
([ADR 0133](../decisions/0133-limit-task-types-and-worker-queue-names-to-256-bytes-on-write.md)).
Before that, schema version 113 was the floor because it adds `dashboard_stats_export_v1`, the
statistics export, which every dashboard host and the admin CLI call and every SDK catalogue names.
Before that, schema version 112 was the floor because it adds `create_task_group_v2`,
`get_task_group_v2`, `seal_task_group_v2`, `cancel_task_group_v2`, and `task_group_for_task_v2`,
which every SDK catalogue names
([ADR 0095](../decisions/0095-add-task-groups-with-completion-callbacks.md#amendment-a-task-group-can-have-a-name-and-the-group-list-has-a-search-2026-12-10)).
Schema version 111 changes no function, so it was never the floor. Before that, schema version 110
was the floor because it adds `set_queue_retry_policy_v1` and `queue_retry_policy_v1`, which every
SDK admin catalogue names
([ADR 0130](../decisions/0130-add-a-default-retry-policy-for-each-queue.md)).
Before that, schema version 109 was the floor, because it adds `claim_many_v2` and
`complete_many_and_claim_v2`. A worker claims through them with the task types that it has
handlers for (SM-2085). Before that, schema version 99 was the floor.
Schema versions 100 to 108 change function bodies and add one index, three tables, and internal
functions. They add no function that an SDK calls, so they kept the floor at 99. A dashboard
host of this release sends `taskId` to `dashboard_event_detail_v1`. Schema version 103 and earlier
ignore that key, so the host still finds each record there. A dashboard host of this release can
send `facet` to `dashboard_task_facets_v1`. Schema version 105 and earlier ignore that key and
return all four lists, and the host uses only the list that it asked for. Schema version 99
was the floor because it adds `fail_v2` and `save_checkpoint_v3`, which every SDK catalogue names.
Before that, schema version 98 was the floor because it adds `override_retention_policy_v2` and the
three other audited policy functions, which every SDK catalogue also names. Before that, schema
version 97 was the floor because it adds `schedule_wait_v2`, `send_signal_v2`,
and `create_children_v2`, which every SDK catalogue also names. Before that, schema version 76 was
the floor because it adds `deregister_worker_v2`, which every SDK catalogue names. Before that,
schema version 75 was the floor because it adds `dashboard_retention_preview_v1`, which every SDK
catalogue also names. Before that, schema version 73 was the floor because it adds `heartbeat_v2`, which every SDK catalogue
also names. Schema version 74
does not raise the floor: it lets `enqueue_throttle_v1` and `enqueue_many_v1` accept throttle on a
fast-tier queue, and no SDK statement changes. Schema version 72
added `heartbeat_many_v2`, which every SDK catalogue also names
([ADR 0105](../decisions/0105-skip-a-locked-row-in-a-heartbeat-and-report-the-lease-as-busy.md)).
Before that, schema version 69 was the floor because it fences a member add in
`add_task_group_members_v1`. On an earlier schema, a worker whose lease expired can still add tasks
to the group of its member task. Schema version 70 does not raise the floor: it changes only the lock
order of `purge_queue_internal_v1`, which no SDK statement calls directly. Schema version 71 does
not raise the floor either: it changes how that function treats a prerequisite of a waiting
dependent, and no SDK statement or result shape changes. Schema version 68 adds `save_checkpoint_v2`, which every SDK catalogue
names. Schema version 67 adds `list_newest_task_group_events_v1`, which the task group detail of each SDK dashboard calls.
Schema version 66 adds `dashboard_task_groups_v1`, which the dashboard of
each SDK also calls. Schema version 65 adds the task group functions that every SDK catalogue calls. Earlier, the floor
was 54, because earlier schemas treat the terminal failure override as an immediate retry.

`MINIMUM_SCHEMA_VERSION` holds the `schema.minimumVersion` value of `protocol/v1/manifest.json`.
That value covers the newest object that this release calls and the behavior it requires.
`docs/schema-lifecycle.md` states how the release sets and checks the floor.

The manifest also pins `dashboard_signal_wait_v1` and `dashboard_human_wait_v1` as read contracts.
Their projections support public lists of external waits and do not expose private tables.

`protocol/v1/compatibility.json` compares the installed schema with the protocol version of the
client. It identifies an absent, older, current, or newer schema. Every incompatible case requires
a refusal before a mutating function runs.

### Governed surface

`protocol/v1/governed-surface.json` records the wider set. It lists every `workhorse.` function,
view, and column that a supported release reads. It lists the internal helpers next to them.

For each function, the file records:

- the type of each argument, with `?` for an argument that has a default;
- in `argumentNames`, the name of each argument, because a caller can pass an argument by name;
- in `defaults`, the value of each default, keyed by the 1-based position of its argument;
- the result type, and in `returnsColumns` the name and type of each result column;
- in `returnsColumnOrder`, the order of the result columns.

A function that returns a row type of a `workhorse` table, such as
`SETOF workhorse.contract_definition`, records the columns of that table. A reader expands them with
`(definition).*`. [ADR 0109](../decisions/0109-keep-a-function-suffix-when-a-body-change-stays-compatible.md)
keeps the types, defaults, order, and names of the arguments, and the columns of the result and
their order. [`api/README.md`](../../api/README.md) states how the generator writes a default.

`scripts/generate-sql-catalogues.ts` derives that file from these sources. Then it classifies a
change against the file:

- the manifest's statement catalogue;
- the three dashboard backends;
- the published `dashboard_*_v1` views.

`pnpm sql-catalogues:check` fails a removed or retyped entry by name. It also fails a changed
default value, a lost default, a renamed argument, and a promised result column that moves. It passes an addition, such
as a new argument with a default or a new result column after the promised ones. The
generator can add to that file, but it must never remove an entry from it. Thus a migration that
drops a function fails, even when `sql/schema/current.sql` also drops it.

### Scenario fixture

`protocol/v1/scenarios.json` runs raw versioned PostgreSQL functions and versioned dashboard views.
It covers enqueue, claim, heartbeat, completion, failure, cancellation, retry, checkpoint,
timer boundaries, coalescing, dependencies, child tasks, signals, and human decisions.

For a raw child request, send `cancelWithParent: true` to request cancellation with the parent.
Otherwise omit the key. In a child set the key goes inside each selected child's `request`.
PostgreSQL compares the request after it normalizes the budget cost. An explicit `false` and an omitted
key both leave the child running, but changing between them gives `conflict`.

Its matching rules:

- Exact JSON surrounds typed placeholders for UUIDs, timestamps, and integers.
- Captured values keep identity and fence relationships across later steps.
- Structured errors pin SQLSTATE, message, canonical JSON detail, and deterministic digests.
- A structured error can also pin `hint`. The runner parses the HINT as JSON and matches it with
  the rules of `detail`.

#### Diagnostic details in DETAIL and HINT

SQLSTATE `P1001` to `P1010`, apart from `P1004`, carry their structured fields as one JSON object
in DETAIL. DETAIL is the authoritative field, and every SDK reads it. From schema version 77, each
of these errors also sets HINT to the same JSON text. Npgsql, the .NET driver, hides DETAIL unless
the connection string sets `Include Error Detail=true`, but it does not hide HINT. So the .NET SDK
reads HINT when DETAIL is not a JSON object. `P1004` carries no DETAIL and no HINT.

Each raise site builds the JSON text once, in the variable `v_diagnostic`, and passes it to both
fields. `typescript/core/test/schema-sqlstates.test.ts` fails when a `P1001` to `P1010` raise in
`sql/schema/current.sql` does not do that. The four structured errors in `protocol/v1/scenarios.json`
pin `hint` beside `detail`, so every language runner checks that PostgreSQL sends it
([ADR 0107](../decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md),
"Amendment: HINT carries the diagnostic details").

`P1019` is a claim safety check, not a structured application error. A claim that tries to
activate a task without proof of its required handler version fails with this SQLSTATE. It has
no DETAIL or HINT. The statement rolls back, including any completions. See
[ADR 0139](../decisions/0139-route-tasks-by-handler-version.md#claims-and-compatibility).

### Interpreter fixture

`protocol/v1/interpreter.json` pins the semantics of `$type`, `$ref`, normalization, capture reuse,
and structured-error matching. It does not query PostgreSQL. Each language runs it through its own
functions:

| Language   | Functions                                                                                                |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| TypeScript | `materializeInterpreterValue`, `normalizeFixtureValue`, `assertFixtureValue`, `assertProtocolErrorValue` |
| Go         | `materializeInterpreterValue`, `normalizeProtocolValue`, `matchFixtureValue`, `matchProtocolErrorValue`  |
| Python     | `materialize_interpreter_value`, `normalize`, `assert_value`, `assert_error_value`                       |

### Runtime fixtures

`protocol/v1/runtime.json` defines worker behavior above the SQL protocol. The TypeScript suite runs
every fixture through `Worker`. Python, Go, Rust, Ruby, JVM, and .NET runtimes must run the same
fixtures.

| Fixture      | Pins                                                                                                                                                                                                                                              |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch        | Priority order, positional outcomes, retries, terminal failures, and independent attempt state.                                                                                                                                                   |
| Suspension   | Durable-timer suspension, immediate worker-slot release, replay within one logical attempt, and reuse of completed checkpoints.                                                                                                                   |
| Ownership    | Cooperative cancellation, database-authoritative deadline and execution-timeout settlement, lease-loss fencing, the cause that a refused completion settles, non-overlapping worker heartbeat batches, and graceful drain without further claims. |
| Poll cadence | The empty-claim backoff step, and the polling-only base while a configured subscription is not live.                                                                                                                                              |

In the poll-cadence fixture, `emptyPollsBeforeEnqueue` names the step under test. Each language
holds its worker at the end of every empty claim. Thus the enqueue occurs on that step, not on the
step that the runner reached. `enqueueStallMs` then delays the enqueue past one full step. Thus an
executor that only counts empty polls fails on every run instead of once under load.

In the subscription-recovery fixture, the worker can listen and uses its default poll interval. The
runner holds the `LISTEN workhorse_tasks` statement of its listener, so the subscription is not
live. After the first empty claim, the runner enqueues a task. The claim that finds it must start
within `expectedMaximumClaimDelayMs` after the empty claim before it. Then the runner releases the
`LISTEN` and enqueues a second task. It records claims for `observeAfterRecoveryMs` after that
task. At most `expectedMaximumEmptyClaimsAfterRecovery` empty claims can follow the claim that finds
it: one claim can refill the slot, and one can follow a late notification. A worker at the
polling-only base makes more empty claims in that time.

In the third phase, the runner waits for the next empty claim, which starts a new 5,000 ms wait.
Then it ends the session of the live listener and holds the next `LISTEN`, so the subscription is
lost. The first claim after the loss must start within `expectedMaximumClaimDelayAfterLossMs`.
After that claim, the runner enqueues a third task. The claim that finds it must also start within
`expectedMaximumClaimDelayAfterLossMs` after the enqueue.

Both bounds start at events that the runner controls, not at the moment the runner sees them. A
loaded runner sees an event late, and the worker's backoff grows in that time. Thus each runner
obeys these rules:

1. The runner ends the listener session only when the worker is in its wait at the notification
   base. A loss before the worker chose that wait gives the polling-only base without a wake. Each
   runner reads the wait from the worker. The runner waits until a wait that a wake can end ends
   at least the shortest wait at that base, 4,500 ms, after the empty claim.
2. The Go, JVM, .NET, and Rust workers give tests a view of the installed wait: its deadline, and
   whether a wake can end it. The view is not part of the governed surface of the SDK. Go gives it
   through an `_export_test.go` file, the JVM through a package-private method that a test source
   reads, .NET through an `internal` member, and Rust through a `#[doc(hidden)]` method.
3. The loss starts just before the runner ends the session.
4. The runner holds the first empty claim after the loss until it has enqueued the third task.
5. The first claim after the loss must start before the deadline of the wait that the worker had
   installed when the runner ended the session. Thus the loss, not that wait, started the claim.

### Durable replay conflicts

All seven SDK workers settle durable replay conflicts through `fail_v1` with `p_retry_delay_ms = -1`.
Schema version 54 reserves that override for terminal failure, even when
`current_attempt < max_attempts`. Earlier schemas read the terminal override as an immediate retry.
Thus workers require schema version 54 or newer. The current floor, 143, includes it.

Both `fail_v1` and `fast_fail_v1` keep the current attempt and write the usual failed outcome and
history. The ownership, cancellation, deadline, and execution-timeout checks still occur before the
failure settlement.

The retry-delay argument has these other meanings:

- NULL uses the persisted retry policy.
- Zero requests an immediate retry.
- Other negative values keep their legacy zero-delay behavior.

#### Conflict classes

The terminal classes are `CheckpointConflictError`, `CheckpointInputConflictError`,
`CheckpointPermitConflictError`, `WaitConflictError`, `ChildConflictError`, `SignalReceiveConflictError`, and
`HumanWaitConflictError`. `ChildConflictError`
includes a changed child set. `CheckpointInputConflictError` occurs when a checkpoint name is stored
with the fingerprint of a different input
([Data model: `task_checkpoint`](data-model.md#task_checkpoint)). A checkpoint call raises it
only when the call gives an input. `protocol/v1/runtime.json` does not pin it.

A worker also treats a conflict that the handler wraps in its own error as terminal. Each SDK
follows the cause chain of its language, so Python and Ruby also count an implicit cause.
TypeScript, Python, Ruby, Rust, the JVM, and .NET read the cause chain to a depth of 16 errors,
including the outer error. .NET follows `InnerException`, so it reads the first inner exception of
an `AggregateException`. Go uses `errors.As`, which reads the whole chain. The failure envelope then
records the name of the conflict. Its fields `message` and `stack` stay those of the outer error.

- Go identifies wrapped conflicts with `errors.As` and keeps their class names.
- Rust converts `Error::Conflict` for `Operation::Checkpoint`, `Sleep`, `RunChild`, `RunChildren`, `ReceiveSignal`,
  and `WaitForHuman` into those named `HandlerError` values. Its generic error conversion requires
  an owned (`'static`) error, so that it can examine the error chain. The conversion examines at
  most 16 errors, including the root. Thus a cyclic source chain cannot block the settlement.
- Rust marks the converted `HandlerError` with a private conflict flag. `fail_with_state` reads that
  flag, not the name. Thus a handler error built with `HandlerError::named("WaitConflictError", …)`
  retries under the policy of the task.
- Rust converts `Error::CheckpointInputConflict` into the `HandlerError` named
  `CheckpointInputConflictError`, with the same conflict flag.
- Ruby uses `ConflictError`. Its message identifies the operation and the retained name. Its
  subclass `CheckpointInputConflictError` also identifies the stored and the requested fingerprint.
- Python makes `CheckpointInputConflictError` a subclass of `CheckpointConflictError`, so the worker
  settles it with the other terminal classes.
- Go finds a wrapped `*CheckpointInputConflictError` with `errors.As` and records the name
  `CheckpointInputConflictError`. It is a separate type, so `errors.As` does not match it as a
  `*CheckpointConflictError`.

#### Checkpoint permit decisions

For [checkpoint permits](data-model.md#checkpoint-permits), `own_budget` gives a terminal
`CheckpointPermitConflictError`. The worker uses the same cause checks and `fail_v2` override of
`-1` as for an oversized value. `CheckpointPermitConfigurationError` uses the retry policy
instead (NULL override). Cancellation, expiry and loss of ownership keep their usual precedence.
See [SDK differences](../parity.md#checkpoint-permits) for the native errors and calls.

The worker must confirm autocommit or its own `COMMIT` before it calls the operation. A row in
a caller's transaction is not confirmation. Only a known rollback allows a bounded resend.
If the decision is `stale` or the commit result is unknown, the worker stops new permit requests
in this activation. It neither repeats the request nor invokes the operation. The worker can stop
permit requests on any decision error. A lost reply can hide a suspension or a charge.
It does not revoke a confirmed grant for another operation that is running under a valid fence.
Unsupported transports, an unexpected status or an invalid row never authorize a call.

On every exit, the worker waits for the pending decision. A stored failure replaces a normal
return even if the handler caught the failure. It does not replace a handler error or a private
suspension signal that escapes the handler. A propagated signal does not cause a
`workhorse.handler.signal_swallowed` warning. The worker checks ownership through
[fenced settlement](lifecycle.md#permit-suspension) and reconciles a refused write. If the commit
result is unknown and no lifecycle outcome takes precedence, the retry policy applies. The SDKs
do not require a common transport error type.

Upgrade all handlers that can run the task before relying on permits. An older handler can ignore
the option even on an upgraded database. PostgreSQL cannot identify a batch handler from a claim.
The worker must reject batch and fast-tier calls before SQL.

#### Oversized checkpoint values

An oversized checkpoint value is not a replay conflict, but the worker settles it in the same way
(SM-1982). `save_checkpoint_v3` answers `value_too_large` when the jsonb text of the value is above
1,048,576 bytes, and it stores nothing
([Data model: `task_checkpoint`](data-model.md#task_checkpoint)). The operation of the checkpoint
ran before that answer. Thus a retry runs the operation again, with its effects, and still cannot
store the value. The worker fails the task at once and keeps the current attempt.

| SDK        | Error                                                                          |
| ---------- | ------------------------------------------------------------------------------ |
| TypeScript | `CheckpointValueSizeLimitError`                                                |
| Python     | `CheckpointValueSizeLimitError`                                                |
| Go         | `*CheckpointValueSizeLimitError`                                               |
| Rust       | `Error::CheckpointValueSizeLimit`, recorded as `CheckpointValueSizeLimitError` |
| Ruby       | `Stablemates::Workhorse::CheckpointValueSizeLimitError`                        |
| JVM        | `CheckpointValueSizeLimitException`                                            |
| .NET       | `CheckpointValueSizeLimitException`                                            |

Each error carries the checkpoint name, the measured bytes, and the limit. Each SDK finds it in the
cause chain as it finds a conflict, so a wrapped error is terminal too and the envelope records its
name. Rust gives the converted `HandlerError` the conflict flag. No SDK measures the value, because
only PostgreSQL produces the jsonb text that the limit counts. The fixture
`oversized-checkpoint-value-fails-the-task-without-a-retry` in `protocol/v1/runtime.json` checks in
each SDK that the operation runs one time and that the task stores no checkpoint.

#### Settling a conflict

For these errors, the worker skips its retry-delay callback. Then it records the conflict name in
the failure envelope. Only the conflict settlement sends `-1`. No retry delay override can send
`-1`. Every SDK refuses an override outside 0 through 2,147,483,647 ms before `fail_v1`, a negative
value included ([ADR 0111](../decisions/0111-define-one-retry-delay-override-range.md)). Configured
redaction still records `RedactedTaskError`. The terminal classification occurs before redaction.

Transient failures, lease loss, and already-waiting signal refusals keep their existing settlement
behavior. `protocol/v1/runtime.json` pins terminal conflicts and those retryable controls in every
SDK.

Each child limit refusal and each child result limit refusal is terminal too
([ADR 0098](../decisions/0098-check-the-input-of-a-checkpoint-on-replay.md), amendment of SM-2025).
A handler replays the same child calls on each attempt, so a retry gets the same refusal. A retry
also runs again the work of the handler that no checkpoint holds. The worker settles these errors
as it settles a conflict, through `fail_v2` with `p_retry_delay_ms = -1`. These causes give a
refusal:

| Cause                                                                                                 | Refusal                                                     |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| A single child after a child set of the task                                                          | `create_child_v2` answers `limit_exceeded`                  |
| A single child with another name in the activation that created or joined the first one               | `create_child_v2` answers `limit_exceeded` (migration 0054) |
| A set with other names, or an empty set, in the activation that created or joined the stored children | `create_children_v2` answers `limit_exceeded`               |
| A set of more than 100 children                                                                       | The SDK refuses it before any statement                     |
| Joined results larger than `task.result_max_bytes` of the parent                                      | `create_children_v2` answers `result_too_large`             |

Each cause depends only on stored rows and on `task.result_max_bytes`. No statement changes that
column after an attempt starts. The local guard of each SDK except TypeScript refuses a second,
different set call in one activation before any statement, with the same limit error.

| SDK        | Child limit error                                                   | Child result limit error            | Envelope name             |
| ---------- | ------------------------------------------------------------------- | ----------------------------------- | ------------------------- |
| TypeScript | `ChildLimitExceededError`                                           | `ChildResultLimitExceededError`     | the name of the error     |
| Python     | `ChildLimitExceededError`                                           | `ChildResultLimitExceededError`     | the name of the error     |
| Go         | `*ChildLimitExceededError`                                          | `*ChildResultLimitExceededError`    | the name of the type      |
| Rust       | `Error::LimitExceeded` with operation `RunChild` or `RunChildren`   | `Error::ChildResultLimitExceeded`   | `Error`                   |
| Ruby       | `LimitExceededError` with operation `:run_child` or `:run_children` | `ChildResultLimitExceededError`     | the name of its type      |
| JVM        | `LimitExceededException` with operation `runChild` or `runChildren` | `ChildResultLimitExceededException` | the name of the exception |
| .NET       | `LimitExceededException` with operation `runChild` or `runChildren` | `ChildResultLimitExceededException` | the name of the exception |

The worker finds such an error also when the handler wraps it, as it finds a conflict. A limit
error of another operation, such as a signal wait, keeps the retry policy. If the payload contract of the
child type refuses a child payload, the SDK raises the error of the payload contract, as a plain
enqueue does. That error keeps the retry policy, because a deploy of the child contract can change
the answer.

#### Absolute timer targets

`schedule_wait_v2` compares an absolute target at millisecond precision. If the task has an
absolute wait of that name and the stored target and the sent target are in the same millisecond
in UTC, it calls `schedule_wait_v1` with the stored target. Otherwise it calls `schedule_wait_v1`
with the target as sent, so the first write stores that value. Before it reads the wait row, it locks the runtime row of the active lease, as
`schedule_wait_v1` does, so two first writes of one lease cannot both store a target. A different millisecond answers
`conflict`. `date_trunc('milliseconds', …, 'UTC')` keeps a time before 1970 at the earlier
millisecond, as the protocol text form does. A relative wait is not changed.

Each SDK sends the precision of its language. For a target of `.1239996` s:

| SDK                         | Sends     | Compared as |
| --------------------------- | --------- | ----------- |
| TypeScript, Ruby, JVM, .NET | `.123`    | `.123`      |
| Python, Go                  | `.123999` | `.123`      |
| Rust, a time after 2000     | `.123999` | `.123`      |
| Rust, a time before 2000    | `.124000` | `.124`      |

Rust sends a `DateTime<Utc>` as whole microseconds from 2000-01-01, cut toward that date, so a
time before 2000 with digits below the microsecond moves up and can cross a millisecond. A replay
of that instant at `.123` from another SDK answers `conflict`. A worker of an earlier release calls
`schedule_wait_v1`, which compares at microsecond precision. Thus a task that a Python, Go, or Rust
worker parked with digits below the millisecond can still conflict when a TypeScript, Ruby, JVM,
or .NET worker of an earlier release replays it.

#### Answers of the second function versions

| Function             | Case                                                                   | `_v1` answer              | `_v2` answer             |
| -------------------- | ---------------------------------------------------------------------- | ------------------------- | ------------------------ |
| `schedule_wait_v2`   | Replay of an absolute target in the same millisecond                   | `conflict` for another µs | the first answer         |
| `send_signal_v2`     | Terminal task, no wait row of that name                                | `not_waiting`, one event  | `stale`, no event        |
| `send_signal_v2`     | Live task, no wait row of that name                                    | `not_waiting`, one event  | `not_waiting`, one event |
| `create_children_v2` | A set with other names after this activation created or joined the set | `conflict`                | `limit_exceeded`         |
| `create_children_v2` | The stored names with a changed request, in the same activation        | `conflict`                | `conflict`               |
| `create_children_v2` | A changed set from another activation                                  | `conflict`                | `conflict`               |

`send_signal_v2` reads the task state under `FOR KEY SHARE` on the runtime row of the task, in
`task_runtime` or `fast_task_runtime`. A terminal transition deletes that row, so the send waits for
it and then reads the committed outcome. A terminal task has a `task_outcome` or a
`fast_task_outcome` row. A fast-tier task cannot wait for a signal, so a live one answers
`not_waiting`. `create_children_v2` records the fence of the call that creates or joins the set in
`task_child.last_seen_fence_token`. A second set names other children than the stored set. The stored names with a changed request
stay a replay conflict, so an SDK can replay them under the stored contract versions.

#### Replay stored state in a test

The TypeScript SDK exports `replayHandler(handler, payload, state, options)` from
`typescript/core/src/handler-replay.ts`. It runs a handler against the stored durable state of one
task, before a deployment. It uses no database, no worker, and no SQL function. The other SDKs have
no equivalent.

`state` is a `DurableState`, a plain JSON value. The key is the receive ID for `receives` and
`updates` and the name for each other record. Dates are ISO 8601 strings, so a fixture file can hold the state.

| Field         | Entry type                          | Entry fields                                                                           |
| ------------- | ----------------------------------- | -------------------------------------------------------------------------------------- |
| `checkpoints` | `DurableStateCheckpoint`            | `value`, optional `inputFingerprint`                                                   |
| `waits`       | `DurableStateWait`                  | `mode`, `wakeAt`, `durationMs` for `relative`, optional `pending`                      |
| `signals`     | `DurableStateSignal`                | `payload`, or `pending: true`                                                          |
| `receives`    | `DurableStateSignal` with `mailbox` | `mailbox` and either `payload` or `pending: true`                                      |
| `humanWaits`  | `DurableStateHumanWait`             | `context` and `result`, or `context` and `pending: true`                               |
| `children`    | `DurableStateChild`                 | `type`, `payload`, optional `options` in JSON form, optional `set`, optional `outcome` |

A checkpoint entry is an object, so a later field can join `value` without a change to the other
fields. `inputFingerprint` holds the stored fingerprint that `TaskCheckpoint.inputFingerprint`
returns. Omit it for a checkpoint saved without an input. `set` is `settled` for a child that `runChildren` created and `all_success` for a child that
`runChildrenAll` created. It is absent for a child of `runChild`, as `task_child.created_as_set` is
false for that child. A child without `outcome` is not terminal. A pending entry, or a child without
`outcome`, marks the boundary where the task is suspended.

For a versioned handler, call `replayVersionedHandler` with a `VersionedDurableState`.
Supply `checkpointRetries` with the input fingerprint, `maxStarts`,
`delayMs` and an optional `pending` flag. Put the saved result in `checkpoints`. Offline replay
cannot reserve a new start. Supply `compensations` with the input fingerprint, cleanup request
and registration position. For updates, supply `taskState` with `initial`, `state` and `revision`,
and `updates` with each delivery or `{ pending: true }`.

`replayVersionedHandler` supplies a `VersionedHandlerContext`. Its report and
`VersionedHandlerReplayError` distinguish `checkpointRetry`, `compensation`, `publication` and
`update` from the six original kinds. It checks stored results and pending retries, not the
availability of another start, the task tier or the handler version. Use a live worker to test those.

`replayHandler` keeps the six original kinds and gives the handler a `HandlerContext` that reads only `state`:

1. A stored checkpoint returns its `value`, and its operation does not run.
2. A stored wait, signal, human decision, or terminal child returns as a live worker returns it. A
   pending boundary stops the replay with outcome `suspended`.
3. A name that `state` does not hold is new. A new ordinary checkpoint runs its operation, and
   later calls with that name return its value. Offline replay refuses a new permitted operation,
   even with `allowNew`, because it cannot charge a budget. A new wait, signal, human decision,
   or child stops the replay with outcome `suspended`.
4. `getCheckpoint` and `getWait` mark a stored name as replayed. They never mark a name as new.
5. `getProgress` returns the last value that `setProgress` gave in the replay, or null.
   `taskGroup.get` returns null, and `taskGroup.add` rejects with a `TypeError`.

Overlapping `checkpoint` calls with one name share one operation, as in a live handler. A
`checkpoint` call compares its `input` as a live handler does: only when both sides carry a
fingerprint. A
`waitForHuman` call with the name of an earlier call in the replay must give the same context, in
`JSON.stringify` form. Otherwise it is a conflict, also after the first call stopped the replay. The
claimed task has ID `replay`, type `replay`, and attempt 1, unless `options.task` gives other
fields.

The replay raises `HandlerReplayError` at the first problem. It records the problem, so a handler
that catches the error cannot hide it. `HandlerReplayError.problem.reason` is one of these values:

| Reason              | Cause                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new_before_stored` | The handler asks for a new name while `state` holds a name that the handler has not asked for. The replay raises the error before a new checkpoint operation runs.                                                                                                                                                                                                              |
| `conflict`          | A checkpoint gives an input whose fingerprint differs from the stored `inputFingerprint` or from an earlier call with the name. A wait changes its mode or its absolute target, a human decision changes its context, or a child changes its type, payload, options, or join call. A child set names other children than the stored children. Values are compared in JSON form. |

`options.allowNew` lists names that the new code adds on purpose, for example a version checkpoint.
A listed name is new, but it does not cause `new_before_stored`. A changed relative wait duration is
not a conflict, as `task_wait` keeps the first target.

A replay without a problem returns `HandlerReplayReport`. `HandlerReplayError.names` holds the same
three lists:

- `replayed`: stored names that the handler asked for, in the order of the first request.
- `new`: names that `state` does not hold, in the order of the first request.
- `unused`: stored names that the handler did not ask for. An unused name is not a problem.

The report `outcome` is `completed` with the handler result, or `suspended` with the boundary. An
error that the handler throws reaches the caller unchanged, unless the replay found a problem or
reached a suspension first.

For named joins, give `replayHandler` an ordered `childJoins` array instead of `children`.
Each entry has a `joinName` and a `children` record keyed by member name. Each value is a
`DurableStateChild`. For example, two entries can each hold `calculate` with different outcomes.
The replay compares the calls in order and reports `joinName` on each child `DurableName`.
It suspends at a new join only after it reads the stored joins. A rename, a change of call kind,
or a mix of named and unnamed joins conflicts. See [named child joins](data-model.md#named-child-joins).

The unnamed child rules follow `create_child_v2` and `create_children_v1`:

1. A task creates one child through `runChild`. A `runChild` call conflicts when `state` holds a
   child with another name, or when the replay already asked for another `runChild` name. A child
   of `runChild` conflicts with a stored child that has `set`. A child set conflicts with a
   stored child that has no `set`, or that has another `set` value.
2. When `state` holds children, a child set must name each stored child and no other child. A task
   holds one child set. An empty child set conflicts when `state` holds a child.
3. When `state` holds no child, the names of a child set are new, and the replay stops at the first
   child.
4. A repeated name in one child set throws a `TypeError` before the replay compares the set.
5. A `runChild` call with the name of an earlier `runChild` call, and a child set after an earlier
   child set, must make an equal request. Otherwise it is a conflict, also after the first call
   stopped the replay. The replay compares these requests as a live handler compares calls in
   flight: structured clones, where an omitted set `options` differs from `{}`.

A stored child with a `failed` or `canceled` outcome makes `runChild` and `runChildrenAll` throw a
`TypeError`, because a live parent task does not resume after that outcome. `runChildren` returns
each settled outcome.

The state comes from the caller. `Admin.listCheckpoints` and `Admin.listWaits` return checkpoints
and timer waits. No admin read returns a delivered signal payload, a human decision context or
result, a child result, or the stored child request (`task_child.request_fingerprint`).

### Failure envelope

`protocol/v1/failures.json` pins the JSON error envelope that a worker passes to `fail_v2`.

| Envelope   | Fields                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| Unredacted | Exactly `name`, `message`, and `stack`. `stack` is a string or null. A cut adds `truncated`.           |
| Redacted   | Exactly `name` and `message`, holding `RedactedTaskError` and `Task handler failed; details redacted`. |

The redacted values are the values that `redact_error_details_v1` writes. Thus an envelope that a
worker redacts locally has the same shape as an envelope that PostgreSQL redacts.

#### Envelope limits

A handler error can carry a large `message`, such as a full response body. A retry writes the
envelope three times: to `task_runtime.error`, to `attempt_history.error`, and to the
`retry_scheduled` event. Thus each field has a limit in UTF-8 bytes (SM-1983):

| Field     | Limit        |
| --------- | ------------ |
| `name`    | 1,024 bytes  |
| `message` | 16,384 bytes |
| `stack`   | 65,536 bytes |

1. Each SDK replaces the text that jsonb cannot store, and then cuts each field that is longer than
   its limit. The cut keeps the longest prefix that has at most the limit in bytes and ends at a
   code point boundary. Thus the prefix is valid UTF-8, and TypeScript, the JVM, and .NET do not
   split a surrogate pair.
2. If the SDK cut a field, it adds the key `truncated` with the value `true`.
3. `fail_v2` and `fast_fail_v2` apply the same cut with `bound_error_envelope_v1` and
   `utf8_prefix_v1`, and then call `fail_v1` and `fast_fail_v1`. A field that fits does not change,
   so PostgreSQL does not change an envelope that an SDK cut. A client that does not cut cannot
   store a longer field.
4. The bound cuts only a string field. A field that is not a string, another key, and an envelope
   that is not an object do not change. The bound never raises for a large envelope, so a large
   error cannot stop the settlement. It reads no clock and takes no lock.
5. A redacted envelope has no `truncated` key, because redaction replaces the whole envelope.

`fail_v1` and `fast_fail_v1` keep their behavior: they store the envelope as it comes. A worker of
an earlier release calls them, and it must still settle. Each reader of an envelope ignores a key
that it does not know: the SDKs hold the envelope as a JSON value, and the dashboard server and the
SPA copy the keys that they do not remove.

The other SQL functions that store an error envelope do not take one from a client. A batch
failure, an expiry, a release, a lease recovery, a dependency or child outcome, a task group
outcome, and a dashboard action write an envelope that PostgreSQL builds, or copy one that
`fail_v2` already stored. `fail_cold_export_segment_v1` stores the error of the cold exporter in
`cold_export_segment`. That error is not a task failure envelope, so the limits do not apply to it.

#### Error names and stacks

Each language gets `name` from its own error. It never gets `name` from its type system.

- TypeScript reads `Error.name`. For a thrown non-`Error`, it records `NonErrorThrown` with a null
  stack.
- Python reads `type(error).__name__`. It always renders a stack through
  `traceback.format_exception`.
- Ruby reads the name of the error class through `error_name`. An anonymous error class has a nil
  name, so Ruby records the name of the nearest named superclass. `Class.new(StandardError)` records
  `StandardError`.
- Go has no name on an error. `handlerErrorName` keeps a wrapped durable conflict's class.
  Otherwise, it uses the first of these:
  1. the result of `ErrorName()` on any error in the chain that implements `ErrorNamer`;
  2. the declared name of an exported concrete error type;
  3. `Error`.

In Go, `handlerErrorStack` reads `ErrorStack()` from any error in the chain that implements
`ErrorStacker`. Otherwise, it records null. `errors.As` walks the chain. Thus a wrapped error still
gives the name and the stack of the failure that it reports. Both interface lookups ignore an empty
string.

An error that names nothing is the one value that the languages cannot share. The base error type
of each language names itself. TypeScript, Go, and Rust record `Error`, and Python records
`Exception`. `failures.json` pins that value for each language, so that it cannot drift.

`HandlerPanicError` holds the stack that was captured where the worker recovered the panic:
`callHandler`, `callBatchHandler`, `marshalResult`, `callRetryDelay`, or the recover of `execute`.
Thus a Go panic records the same three fields as a TypeScript or Python
exception.

#### Contract failure names

If a handler result fails its result contract, the worker fails the attempt, and the retry policy
applies. Each SDK records the name of its own contract error, so the names are not the same in each
SDK. Thus a filter on one name does not match the failures of every worker. Rust keeps its own
names (SM-1972). The runtime fixture `result-contract-failure-fails-through-the-retry-policy` in
`protocol/v1/runtime.json` pins the validation name of each SDK.

| SDK        | The result fails the schema                       | The contract version is not available              |
| ---------- | ------------------------------------------------- | -------------------------------------------------- |
| TypeScript | `TaskContractValidationError`                     | `TaskContractUnavailableError`                     |
| Python     | `TaskContractValidationError`                     | `TaskContractUnavailableError`                     |
| Go         | `TaskContractValidationError`                     | `TaskContractUnavailableError`                     |
| Rust       | `ContractValidationError`                         | `ContractUnavailable`                              |
| Ruby       | `Stablemates::Workhorse::ContractValidationError` | `Stablemates::Workhorse::ContractUnavailableError` |
| Java       | `ContractValidationException`                     | `ContractUnavailableException`                     |
| .NET       | `ContractValidationException`                     | `ContractUnavailableException`                     |

The Ruby Active Job adapter checks no result contract, because it stores no result (ADR 0075).

#### Text that jsonb cannot store

A handler error can hold text that PostgreSQL `jsonb` cannot store. If `fail_v1` refuses the
envelope, the failure is not recorded and the task stays active until lease recovery. Thus each
worker cleans the envelope before it sends it. `fail_v1` does not clean it.

The worker replaces each refused character with U+FFFD in `name`, `message`, and `stack`. A valid
surrogate pair and all other text do not change. A redacted envelope holds only fixed text.

| SDK        | Function                                                           | Text it replaces                               |
| ---------- | ------------------------------------------------------------------ | ---------------------------------------------- |
| Java       | `Worker.storable`                                                  | NUL, and a UTF-16 surrogate outside a pair     |
| .NET       | `FailureEnvelope.Storable`                                         | NUL, and a UTF-16 surrogate outside a pair     |
| TypeScript | `storableText` in `typescript/core/src/queue/claim-lease-fence.ts` | NUL, and a UTF-16 surrogate outside a pair     |
| Python     | `_storable_text` in `python/src/workhorse/worker.py`               | NUL, and a surrogate code point outside a pair |
| Go         | `storableText` in `go/worker.go`                                   | NUL, and each byte that is not UTF-8           |
| Ruby       | `storable_text` in `ruby/lib/stablemates/workhorse/worker.rb`      | NUL, and each byte that is not UTF-8           |
| Rust       | `storable_text` in `rust/src/worker/execute.rs`                    | NUL                                            |

Java and .NET clean only `message` and `stack`, because a Java or C# type name cannot hold these
characters. The other SDKs also clean `name`, because a handler can set it. A Python string holds a
surrogate pair as two code points, so `_storable_text` joins the pair into the character that it
encodes.

A Go or Ruby string holds bytes, so a byte that is not UTF-8 is the nearest form of an unpaired
surrogate. Ruby reads a binary string as UTF-8 bytes. A Rust `String` holds only UTF-8, so NUL is
the one character it can hold that `jsonb` refuses. The `failures.json` fixtures `nul-in-message`,
`unpaired-surrogate-in-message`, `surrogate-pair-in-message`, and `redacted-nul-in-message` pin
this rule. Its `envelope.storableText` entry states how each language builds an unpaired surrogate.

#### JSON number precision

JSON numbers are the other area where the runtimes are different. PostgreSQL stores a `jsonb` number
at full precision.

- Python decodes a JSON integer as an unbounded `int`.
- TypeScript and Go decode it as an IEEE-754 double. If an integer is beyond 2^53 - 1 in magnitude,
  it arrives rounded, and no error occurs.
- Go's `decodeContractJSON` is the exception. Contract validation decodes with `json.Number`. The
  reason is that a schema bound must be checked against the stored value, not against a double.
- Rust decodes through `serde_json` without `arbitrary_precision`. An integer stays exact within the
  signed and unsigned 64-bit ranges. Beyond them, it becomes a double.
- A stored contract schema is the exception in every SDK. Each SDK reads it from its jsonb text
  and keeps each schema number exact
  ([Data model: Contract number comparison](data-model.md#contract-number-comparison)).

Workhorse does not reject a value past that bound. The reason is that PostgreSQL accepts it and some
languages read it correctly. `docs/parity.md` records the bound and tells a caller to send a larger
identifier as a string.

### Request and schedule fixtures

Both fixtures map public inputs to exact PostgreSQL JSON. The listed methods run every mapping.

| Fixture                      | Maps                  | TypeScript            | Python                      | Go                        |
| ---------------------------- | --------------------- | --------------------- | --------------------------- | ------------------------- |
| `protocol/v1/requests.json`  | Public enqueue inputs | `Queue.enqueueMany`   | `Queue.enqueue_with_result` | `Queue.EnqueueWithResult` |
| `protocol/v1/schedules.json` | Recurring definitions | `Queue.syncSchedules` | `Queue.sync_schedules`      | `Queue.SyncSchedules`     |

`manifest.fixtureCoverage` declares the complete identifier set for `requests`, `schedules`, and
`interpreter`. Each language compares the declaration with the file identifiers. It also compares
the declaration with the identifiers that its runner executes.

### Schema compatibility checks

The TypeScript, Go, and Python checks return the same five refusal codes:

- `schema-not-installed`
- `schema-too-old`
- `schema-too-new`
- `client-protocol-too-old`
- `client-protocol-too-new`

#### TypeScript

TypeScript `PROTOCOL_VERSION` is 5, and `MINIMUM_PROTOCOL_VERSION` and `MAXIMUM_PROTOCOL_VERSION`
are also 5.

`schemaCompatibilityRefusal(state, clientProtocolVersion)` in `typescript/core/src/schema.ts`
applies the tests in the order that `protocol/v1/compatibility.json` sets. It returns a
`SchemaCompatibilityRefusal` that holds a `code` and a `message`, or it returns null.
`clientProtocolVersion` defaults to `PROTOCOL_VERSION`. A caller passes another version only to ask
what a different client gets. The `code` strings are the same as Go's `CompatibilityCode` and
Python's `CompatibilityCode`.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/schema-compatibility-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/schema-compatibility-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/schema-compatibility-dark.png">
  <img src="../../site/public/diagrams/schema-compatibility-light.png" width="960" alt="schemaCompatibilityRefusal tests in this order; the first failed test decides">
</picture>

`assertSchemaCompatible` reads the state with `readCompatibilityState`. It throws
`SchemaCompatibilityError` (exported from `typescript/core/src/errors.ts`). The error holds that
`code`, the `installedVersion` that it read, and the `expectedVersion` that this build was compiled
against.

- A missing relation becomes `schema-not-installed`.
- Any other query failure stays a plain `Error`. The reason is that an unreadable database gives no
  result about versions.

The `schema-not-installed` sentence for a missing relation names the caller, so an application
that only enqueues is not told to mount the dashboard. The `caller` option of
`assertSchemaCompatible` has the type `SchemaCheckCaller`. Its default is `application`.

| Caller        | Who passes it                         | The sentence ends with            |
| ------------- | ------------------------------------- | --------------------------------- |
| `application` | `assertSchemaCompatible` by default   | `before the application starts.`  |
| `queue`       | each `Queue` method                   | `before you use the Queue.`       |
| `admin`       | each `Admin` method                   | `before you use the Admin.`       |
| `worker`      | `Worker.runOnce()` and `Worker.run()` | `before you start the Worker.`    |
| `dashboard`   | the dashboard host                    | `before you mount the dashboard.` |

Each sentence states that the schema is not installed. It tells the reader to run
`workhorse schema install` or `installSchema`. An unknown `caller` throws a `TypeError` before the
check sends a statement. A schema with a missing or ambiguous version row gives the sentence of
`schemaCompatibilityRefusal` to each caller.

Each `Queue` and each `Admin` holds one `CachedSchemaCompatibilityCheck` from
`typescript/core/src/schema.ts`. It runs `assertSchemaCompatible` until PostgreSQL answers. Then it
keeps the answer: success or a refusal. Each call that meets a kept refusal gets a new
`SchemaCompatibilityError` that names the caller of that call. A worker and its queue share one
answer, so `runOnce()` names the worker after a queue call kept the refusal. The cache does not keep
a driver error, so the next call queries again, and the call gets the driver error unchanged. Calls
that overlap on one connection share one query. A call on another connection sends its own query, so
a caller transaction that holds the last pooled connection does not wait for the pool. After the
first answer, a call sends no extra statement.

- Each `Queue` method that sends a statement runs the check first. An empty `enqueueMany` or
  `enqueueManyWithResults` batch sends no statement and runs no check. A method that takes a caller
  `transaction` runs the check on that transaction. A `Queue` from `forDatabase` shares the answer
  of the queue that made it.
- `Admin` runs the check before each statement, after it validates its arguments.
- `Worker.runOnce()` runs the check before its registration and its maintenance pass.
- `Worker.run()` runs the check in its startup readiness check, on the borrowed connection, as
  [Task lifecycle: Heartbeat readiness](lifecycle.md#heartbeat-readiness) describes. That check
  keeps its answer in the cache of the queue.
- A refusal rejects `run()` or `runOnce()` with the `SchemaCompatibilityError`. A worker on a custom
  `WorkerQueueApi` that is not a `Queue` runs no check.

`typescript/core/test/client-schema-compatibility.test.ts` covers the cache, the refusal before the
first statement, and the worker refusals.

`typescript/core/test/schema-compatibility.test.ts` runs every case in
`protocol/v1/compatibility.json`. `typescript/core/test/schema-installation.test.ts` asserts the
thrown type and code against a real database in both directions.

#### Go

Go `ProtocolVersion` is 5. `CheckCompatibility` takes three inputs. It returns
`*CompatibilityError`, whose `Code` is one of the five codes. The inputs are these:

- an installed schema version;
- a client protocol version;
- the protocol versions that the installed schema declares it serves.

It refuses a schema below `minimumSchemaVersion`. It applies no upper bound to the schema version.
The reason is that, inside a major line, a migration only adds. The upper bound comes from the
served set instead:

- A client protocol below the oldest served version is `schema-too-new`.
- A client protocol above the newest served version is `schema-too-old`.
- An empty served declaration enforces nothing.

`AssertSchemaCompatible` runs the `compatibility_state` statement on every call. That statement
returns both facts in one round trip as `kind`/`version` rows. The function translates SQLSTATE
`42P01` or `3F000` to `schema-not-installed`. It accepts exactly one `schema` row.

Go 0.1.4 removed the deprecated alias `AssertCompatible`. `go/compatibility_test.go` runs every
case in `protocol/v1/compatibility.json`.

### Conformance runner

`scripts/verify-sql-protocol.ts` interprets the language-neutral files. It reads
`workhorse.schema_version`. Before a scenario can change the database, it rejects incompatible
schema or client protocol versions. The clean-install and forward-migration suites both run the
interpreter.

For every TypeScript function call, the suite pins the projection, casts, argument order, and arity.
For each TypeScript view read, it also pins the projection and ordering. Thus a change to the clean
schema, a migration, a TypeScript call, or a fixture fails the same conformance command.

## Python SDK

The Python SDK contains the queue clients and the workers for Python.

### Distribution

The Python distribution is `stablemates-workhorse`, and its import package is `workhorse`. It
requires Python 3.12 or newer.

- The distribution depends on Psycopg 3.3 or newer and below 4.
- The `asyncpg` extra adds asyncpg 0.31 or newer and below 1.

### Public module surface

Every module under `python/src/workhorse/` whose path has no leading underscore declares `__all__`.
That list is the supported surface of the module.

`workhorse` re-exports 126 names. `types`, `errors`, `admin`, `client`, `worker`, `async_worker`,
`worker_process`, `compatibility`, `dashboard_v1`, and `workhorse.dashboard` each declare their own
list.

If a private module owns a name, that name gets to a public module only through an
underscore-prefixed alias. Thus `import workhorse.admin` no longer resolves `SQL_STATEMENTS`,
`LIST_TASKS`, `MAX_PAGE_SIZE`, or `TASK_STATES`. `import workhorse.errors` no longer resolves
`translate_database_error`.

`python/tests/test_public_surface.py` asserts both rules for every public module. It also runs the
`workhorse` import lines in `docs/guides/`, `site/content/docs/`, and `python/README.md`.

### Queue clients

`python/src/workhorse/client.py` exports synchronous `Queue` for Psycopg. It also exports the
asynchronous `AsyncQueue.from_psycopg` and `AsyncQueue.from_asyncpg` constructors.

Python `Queue` accepts a caller-owned Psycopg connection. `AsyncQueue` accepts a caller-owned
Psycopg `AsyncConnection` or asyncpg `Connection`. The clients never call `commit`, `rollback`, or
`close`.

Both clients expose these methods:

| Methods                                                                       | SQL function                   |
| ----------------------------------------------------------------------------- | ------------------------------ |
| `enqueue`, `enqueue_with_result`, `enqueue_many`, `enqueue_many_with_results` | `enqueue_many_v1`              |
| `sync_schedules`                                                              | `sync_schedule_definitions_v2` |
| `cancel`                                                                      | `cancel_v1`                    |
| `send_signal`                                                                 | `send_signal_v2`               |
| `send_inbox_signal`                                                           | `send_inbox_signal_v1`         |
| `complete_human_wait`                                                         | `complete_human_wait_v1`       |

#### Row factories

`SyncExecutor` and `AsyncPsycopgExecutor` in `python/src/workhorse/_drivers.py` open every cursor
with `row_factory=tuple_row`. Thus the Psycopg connection of a caller can use `dict_row`,
`class_row`, or any other row factory.

The SDK does not change the `row_factory` of the connection. The caller's later queries keep their
configured row shape. `python/tests/test_row_factory.py` covers the clients, workers, `Admin`, and
the compatibility check for each of those factories.

#### Cancellation, signals, and human completion

Each method below has an asynchronous equivalent that returns the same result.

| Method                                                                               | Result                      | Status values                                                                      |
| ------------------------------------------------------------------------------------ | --------------------------- | ---------------------------------------------------------------------------------- |
| `Queue.cancel(task_id, *, requested_by=None, reason=None)`                           | `CancelResult`              | `canceled`, `cancel_requested`, `already_terminal`, `not_found`                    |
| `Queue.send_signal(task_id, name, payload, *, idempotency_key, requested_by)`        | `SignalDeliveryResult`      | `delivered`, `duplicate`, `not_waiting`, `already_delivered`, `stale`, `not_found` |
| `Queue.complete_human_wait(task_id, name, result, *, idempotency_key, requested_by)` | `HumanWaitCompletionResult` | `completed`, `duplicate`, `not_waiting`, `already_completed`, `stale`, `not_found` |

`CancelResult` contains the status, task identity, state, current attempt, request attribution,
reason, and terminal timestamp. `requested_by` is audit attribution. It does not authorize the
caller.

`SignalDeliveryResult` contains its `status`, `task_id`, `name`, the retained `payload`,
`delivered_at`, and `delivered_by`. A changed request under one retained idempotency key raises
`SignalIdempotencyConflictError`.

`Queue.send_inbox_signal(task_id, name, payload, *, idempotency_key, requested_by, expected_handler_version)`
returns the `InboxSignalStatus` of an [inbox send](data-model.md#signal-inbox).

`HumanWaitCompletionResult` contains its `status`, `task_id`, `name`, the retained result as
`payload`, `completed_at`, and `completed_by`. A changed completion under one retained idempotency
key raises `HumanWaitIdempotencyConflictError`.

#### Input limits and enqueue defaults

| Input                                              | Limit                                                   |
| -------------------------------------------------- | ------------------------------------------------------- |
| External-wait names                                | 1 through 200 characters without surrounding whitespace |
| `timeout_ms`                                       | 1 through 604,800,000                                   |
| Signal payloads, human contexts, and human results | At most 65,536 bytes of canonical JSONB text            |
| Delivery idempotency keys                          | 1 through 512 UTF-8 bytes                               |
| `requested_by`                                     | 1 through 200 characters                                |
| Enqueue batches                                    | At most 1,000 requests                                  |
| `Dependencies.prerequisite_task_ids`               | 1 through 100 unique prerequisite task IDs              |

Canonical JSONB text is the text that `octet_length(value::jsonb::text)` measures. It puts a space
after each `:` and `,`, so it can be longer than compact JSON. It writes each number in plain decimal
notation with the scale of its JSON token, so `0.0` stays `0.0` and `1.5e1` becomes `15`. Each SDK
measures that text before any statement. The TypeScript client measures the tokens of the JSON text
that it sends, so a `JSON.rawJSON` number keeps its scale. Thus an oversized value raises the argument error of the SDK, not a database error.

| Enqueue setting           | Default                 |
| ------------------------- | ----------------------- |
| Priority                  | 0                       |
| Attempt budget            | 25                      |
| Payload and result limits | 1,048,576 bytes         |
| Idempotency retention     | 86,400,000 milliseconds |

An explicit `max_attempts=0` sends the attempt budget default of 25. An explicit idempotency
`ttl_ms=0` sends the retention default of 86,400,000 milliseconds. The client refuses any other
`max_attempts` outside 1 through 100 before `enqueue_many_v1`, as [ADR 0115](../decisions/0115-read-a-zero-max-attempts-and-a-zero-idempotency-ttl-as-the-default.md)
records.

#### Timestamp text

PostgreSQL reads timestamp text without an offset in the session `TimeZone`. Thus the Python SDK
sends the timestamp inputs below as UTC text that ends in `Z`. `_timestamp` in
`python/src/workhorse/_protocol.py` does this conversion.

| Input                                                                                               | Text form                     |
| --------------------------------------------------------------------------------------------------- | ----------------------------- |
| `EnqueueOptions.run_at` and `deadline`                                                              | `2026-10-22T10:00:00.123Z`    |
| `TaskListQuery.created_after` and `created_before`                                                  | `2026-10-22T10:00:00.123456Z` |
| `DeadLetterFilter.finished_after` and `finished_before`, for `list_dead_letters` and `redrive_many` | `2026-10-22T10:00:00.123456Z` |

- A naive `datetime` raises `ValueError("timestamps must include a timezone")`. The SDK does
  not call the SQL function.
- The enqueue inputs keep milliseconds. The admin time filters keep microseconds.

#### Compatibility checks

Every non-empty Python mutation first runs
`SELECT version FROM workhorse.schema_version ORDER BY version`. `Queue` and `AsyncQueue` enqueue
through a cached check for each queue instead. Thus a warm enqueue sends only `enqueue_many_v1`.
`Queue` and `AsyncQueue` serialize the batch before the compatibility check, as Go does. If
`serialize_request` in `_protocol.py` refuses an option, the call raises `ValueError` and sends no
statement. PostgreSQL checks the other limits.

`python/src/workhorse/_protocol.py` accepts schema version 143 or newer and client protocol 5. Before
the mutating statement, it refuses an unreadable, missing or older schema.

`python/src/workhorse/_statements.py` owns each statement in `STATEMENTS`, with explicit Psycopg and
asyncpg parameter dialects.

- `assert_sync_compatible` and `assert_async_compatible` query on every call.
- `CachedCompatibilityCheck` and `AsyncCachedCompatibilityCheck` serve worker loops and producer
  enqueue. They cache the first answered result, which is success or `ProtocolCompatibilityError`.
- They do not cache a driver error. Thus the next call queries again.

`python/src/workhorse/compatibility.py` publishes that check to applications:

- `assert_schema_compatible(connection)` for synchronous Psycopg;
- `assert_schema_compatible_psycopg(connection)` and `assert_schema_compatible_asyncpg(connection)`
  for the two asynchronous drivers.

Each function wraps the caller-owned connection in the matching executor and reads
`workhorse.schema_version`. It raises `ProtocolCompatibilityError`. It does not create or change a
database object.

#### Contract cache

After `sync_contracts`, each queue caches the `get_contract_definition_v1` row for a task type on
the first enqueue. On a `contract_mismatch` row, it refreshes that entry and retries once, as
TypeScript does. A second mismatch raises `RuntimeError`.

A cached row can also reject a payload that the current selection accepts. In that case,
`enqueue_many_v1` never sees the request. If a cached row raises `TaskContractValidationError`,
`enqueue_many_with_results` reads the row of that task type again, once per call, through the
connection of the caller. It validates again, and the second result is final. It does not read again
a row that it read for the same enqueue.

`enqueue_many_v1` checks the size limit after the version. Thus a raised payload limit arrives
through the `contract_mismatch` refresh.

### Synchronous worker

`python/src/workhorse/worker.py` exports `Worker` for a Psycopg `ConnectionPool` whose connections
use `autocommit=True`. It borrows one connection for each statement and returns it after the
statement.

`Worker.handle(type, handler)` registers a handler whose arguments are the JSON payload and
`HandlerContext`.

- `HandlerContext.task` is the `ClaimedTask` returned by `claim_v1`.
- `HandlerContext.cancellation` is a `CancellationToken` with `cancelled`, `reason`,
  `wait(timeout)`, and `raise_if_cancelled()`.

#### Worker options

| Option                        | Default                                       | Accepts                                                                                                                                                                  |
| ----------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `concurrency`                 | 1                                             | Integers from 1 through 100.                                                                                                                                             |
| `lease_ms`                    | 30,000 milliseconds per claim                 | 100 through 86,400,000.                                                                                                                                                  |
| `heartbeat_ms`                | The greater of 100 or one third of `lease_ms` | Positive values less than `lease_ms`.                                                                                                                                    |
| `poll_ms`                     | 250                                           | Integers from 1 through 2,147,483,647. Replaces both the 250 ms and the 5,000 ms base.                                                                                   |
| `maintenance_interval_ms`     | 1000                                          | Integers from 100 through 2,147,483,647.                                                                                                                                 |
| `maintenance_routine_poll_ms` | 60000                                         | Integers from 100 through 2,147,483,647. Bounds how often the worker offers the slow retention routines.                                                                 |
| `registry_interval_ms`        | 5000                                          | 0, which turns off registration, or integers from 100 through 2,147,483,647.                                                                                             |
| `retry_delay_ms`              | Unset                                         | An integer from 0 through 2,147,483,647 milliseconds, or a callable over the attempt and the claimed task. The callable returns `None` to leave the delay to the policy. |

The smallest supported `heartbeat_ms` is 100. The worker accepts a shorter value
([Supported heartbeat interval](lifecycle.md#supported-heartbeat-interval)).

`register_worker_v2` takes the three interval options as PostgreSQL `integer` values, so `Worker`
raises `ValueError` at construction for a value outside the range
([ADR 0112](../decisions/0112-define-the-poll-wait-order-and-the-worker-interval-range.md)).
`Worker` also raises `ValueError` for a `poll_ms` outside its range. `None` keeps the default.

`retry_delay_ms` reports the delay of one failed attempt to `fail_v1`. This delay replaces the
choice of the persisted retry policy. If a fixed value is not an integer in the range, `Worker`
raises `ValueError` at construction. If a callable returns such a value, the worker raises
`ValueError` before `fail_v1` (ADR 0111).

`queue` selects one queue, and `queues` selects an ordered, de-duplicated set. If the caller
supplies both, `Worker` raises `ValueError`.

#### Claims and slots

The dispatcher fills slots again with overlapping batched `claim_many_v2` calls. It follows the
rules that
[ADR 0076](../decisions/0076-keep-overlapping-batched-claims-in-flight-to-fill-worker-slots.md)
sets for every SDK. The claim passes of the TypeScript worker describe these rules.

Each claimed task starts one handler thread. When a handler finishes, it releases its slot and wakes
the dispatcher.

#### Dispatch sweeps and maintenance

`Worker.run_once()` and `Worker.run()` use a cached compatibility check.

If `maintenance_interval_ms` has elapsed since the last tick, a dispatch sweep runs
`tick_v1(100, 100)`. The tick promotes due retries and durable waits. It also recovers expired
leases with the persisted retry policy. A sweep between ticks sends no `promote_v1` or
`recover_expired_telemetry_v1`. It only claims.

Every claim attempt advances the round-robin queue index. The sweep stops after every queue returns
empty without a claim between them.

#### Heartbeats

One worker heartbeat timer sends every active lease through `heartbeat_pool_v1`, which calls
`heartbeat_many_v2` once for each batch of 100 leases. It schedules the next round only after the
prior round returns. A `busy` lease keeps running, and a busy retry sends
it again before the next regular round ([Busy retry](lifecycle.md#busy-retry)).

Every worker on one pool object sends its rounds on the heartbeat connection that the pool's `HeartbeatReservation` holds
([Shared pool connections](#shared-pool-connections)). Thus a saturated pool cannot delay lease
renewal.

- A Psycopg heartbeat connection must use `autocommit=True`. Otherwise the worker refuses to start.
- The rounds of the workers on one pool share one transaction (`HeartbeatGroup`). A round that
  finds no transaction leads one. Immediately before the heartbeat statement, the leader takes every
  waiting round whose deadline is not earlier than its own. When the transaction ends, the waiting
  round with the earliest deadline leads the next one
  ([Pool renewal](lifecycle.md#pool-renewal)). The wait counts against the round deadline.
- A leader whose turn on the connection comes with less than a quarter of its time left skips
  without a statement. The quarter is measured from the time that the round had when it started. It
  renews nothing, and the connection stays usable for the next round.
- A round holds the connection until its deadline plus 1,000 ms. After that, the reservation stops
  waiting for it and opens a replacement, and the round closes the connection when it returns.
- A round that fails on the connection discards it, and the reservation starts the replacement at
  once.
- The reservation gives the connection back to the pool when the last worker on the pool stops.

`AsyncWorker` uses the reservation of its async pool, with the same lifecycle.

#### Shared pool connections

Every Python worker on one pool object shares one listener connection and one heartbeat connection
(ADR 0071). `python/src/workhorse/_pool_hub.py` holds them in one `PoolHub` for each pool.

| Domain        | Pool                               | Registry             | Listener                                          |
| ------------- | ---------------------------------- | -------------------- | ------------------------------------------------- |
| psycopg sync  | `psycopg_pool.ConnectionPool`      | `SYNC_HUBS`          | `SharedTaskNotificationListener`, one thread      |
| psycopg async | `psycopg_pool.AsyncConnectionPool` | `ASYNC_PSYCOPG_HUBS` | `AsyncTaskNotificationListener`, one asyncio task |
| asyncpg       | `asyncpg.Pool`                     | `ASYNCPG_HUBS`       | `AsyncTaskNotificationListener`, one asyncio task |

- `PoolRegistry` keys a hub by the identity of the pool object. It holds a weak reference to the
  pool, so it never keeps the pool alive.
- A worker attaches to the hub for one run. The registry keeps the hub while a worker is attached,
  and also while the hub's listener or reservation still stops. A worker that starts meanwhile
  gets the same hub, so the pool never holds two listener connections.
- The three domains never share, also when two pools reach one database.
- An async pool belongs to one event loop. An asyncpg pool keeps its loop, and an open psycopg
  `AsyncConnectionPool` runs its scheduler task on its loop. The registry also remembers the loop
  of the first worker of each async pool, for the life of the pool. A worker on another event loop
  raises `RuntimeError` and does not start, also before the first worker of the pool and after
  its last worker stopped.
- The listener holds its connection while it has subscribers. A notification wakes each subscriber
  whose queues contain its payload, and `*` wakes every subscriber. The last subscriber stops the
  listener, which gives its connection back to the pool. Errors of that stop go to the
  `on_notification_error` of the last subscriber.
- An async listener task waits at most 1,000 ms for the release of its connection. A cancellation
  during that wait does not cut it short, and the task raises the cancellation after it. A
  listener task reconnects only while it still has subscribers.
- The `HeartbeatReservation` holds its connection while a worker uses it. It gives the connection
  back to the pool when the last worker leaves. One lock guards its whole connection lifecycle: acquisition,
  lending, and disposal. While a disposal runs, the reservation is busy and starts no acquisition.

**One owner for the connections of an async hub.** An async hub has one `AsyncConnectionOwner`.
One task on the event loop of the pool does every acquisition, every release, and every late
disposal of the hub's listener and heartbeat connections, one command at a time. Heartbeat
commands go before listener commands when both wait.

- A caller sends a command and waits for its reply until its own deadline. The owner delivers a
  connection only while the caller still waits. A caller that stops waiting abandons the request,
  and the owner then gives the connection back to the pool as its next step. Both sides decide
  under one lock, so a connection reaches exactly one of them.
- The owner holds at most one connection of each kind. An acquisition of a kind waits until the
  release of the earlier connection of that kind has ended, also a release that outlived its
  caller's wait. So a restart never holds two listener or two heartbeat connections.
- A request whose caller left before the owner reached it opens no connection.
- An acquisition that ends with an error, its own timeout too, answers its caller with that error,
  and the next request starts a new acquisition.
- The owner is busy while a command waits or runs, or it holds a connection. The registry keeps a
  hub whose owner is busy. The owner task runs only while a command waits, so a run that returned
  leaves no owner task running.
- The owner does not cancel a pool release. While a release hangs, the owner waits for it, so the
  next acquisition of the hub waits too, and the claim gate stays closed until the reservation
  holds a connection again.

**Startup.** The startup budget is max(`heartbeat_ms`, 5 s). Within it, the worker does these steps
in order:

1. It subscribes to the reservation and waits until the reservation holds its connection.
2. It borrows one ordinary connection, runs the compatibility query, and returns the connection.

One absolute deadline bounds both steps, and also the query itself and the return of its
connection. If a step does not finish by that deadline, the worker raises `TimeoutError`. The error
text names the step, the pool, and the budget. It asks to grow the pool or to check that the
database accepts connections. A `ValueError` of the heartbeat
connection, such as a pool without `autocommit=True`, raises at once. Every startup runs step 2,
also a later run of the same worker, so it proves the headroom of the pool at that start. The
listener subscribes only after both steps, and it stays best effort. Its failures go to
`on_notification_error`, and the worker polls while the listener reconnects. The worker checks no
pool size before the listener subscribes, because construction already refused a pool below 3 or of
unknown size. A continuous run without a subscription logs `workhorse.worker.polling_only` once.

**Claim gate.** The reservation is ready while it holds its connection or lends it to a round
within that round's time. While it is not ready, the worker starts no claim. Each run has a
generation, and each claim keeps the generation of the run that started it. When the run releases
its reservation, the gate stays closed for every claim of that run. A failed round that
keeps the connection, or a `busy` lease, does not make the reservation not ready. A lost connection
does.

The worker reads the gate again after a statement borrows its connection, and before each attempt
of the statement, also before a deadlock resend. The heartbeat connection can be lost while a claim
waits for a pool connection.

- A `claim_many_v2` or a fast-tier claim that finds the gate closed sends nothing. It does not
  count as an empty claim, and the reservation wakes dispatch when the connection is ready.
- A fused completion that finds the gate closed sends `complete_many_and_claim_v2` with a claim
  limit of 0. It settles its tasks and claims nothing. This also applies to a completion that
  waited behind another batch.

**Replacement.** One acquirer thread at most runs for a reservation. It starts when a worker
subscribes and when a round loses the connection. It also runs when no task is active.

- Each attempt waits at most the round bound of the shortest `heartbeat_ms` of the subscribed
  workers. While a worker waits at startup, the attempt can use the rest of that startup budget.
- A failed attempt retries after a jittered backoff. The backoff starts at 100 ms, doubles, and is
  capped at the shortest `heartbeat_ms`. A random factor from 0.9 to 1.1 multiplies each wait, and
  then the acquirer caps the wait at the shortest `heartbeat_ms`. Thus no wait passes that cap.
- When the connection arrives, the reservation wakes the dispatcher of every subscribed worker.
- A connection can arrive after every worker left, or after a round gave one back. The acquirer
  owns that connection and gives it back to the pool.
- On an async pool, each attempt is a request to the hub's `AsyncConnectionOwner`, which holds at
  most one heartbeat connection. A replacement thus starts only after the earlier heartbeat
  connection is back in the pool.

**Acquisition bounds.**

| Wait for a pool connection                                   | Bound                                             |
| ------------------------------------------------------------ | ------------------------------------------------- |
| Listener                                                     | 7,500 ms, the round bound at the default interval |
| Heartbeat replacement attempt                                | The round bound of the shortest `heartbeat_ms`    |
| Heartbeat reservation and compatibility query at startup     | max(`heartbeat_ms`, 5 s), together                |
| Registration refresh, with its statement                     | max(`heartbeat_ms`, 5 s), and the stop deadline   |
| Bridge call of an async worker with a bound                  | The bound itself, with no extra wait              |
| Ordinary asyncpg statement                                   | 30 s                                              |
| Claims in flight, maintenance, draining refresh after a stop | The stop deadline                                 |
| `deregister_worker_v2` after the drain                       | 1,000 ms                                          |

A registration statement runs on its own thread, and the worker waits for it until its bound. One
statement at most is in flight. A refresh that finds the previous statement still running skips,
so a stalled statement holds neither the dispatch loop nor a stop.

**Maintenance and claim statements.** The worker sets no `statement_timeout`, no `lock_timeout`,
and no client timeout on `tick_v1`, `fire_due_schedules_v2`, `run_maintenance_v1`, or a claim
statement. The checkout timeout of the pool limits only the borrow. Thus a statement waits as long
as PostgreSQL makes it wait, for example for a table lock that another session holds. If a pass or
a claim waits longer than max(`heartbeat_ms`, 5 s), the worker logs
`workhorse.worker.statement_slow` once and continues to wait
([Statement bounds](lifecycle.md#statement-bounds)).

- In `run()`, the maintenance thread runs the first pass beside the first claim
  ([ADR 0078](../decisions/0078-start-a-long-running-workers-first-claim-beside-its-startup-maintenance-pass.md)). Each
  claim runs on its own thread. Neither wait holds the dispatch loop. After a stop, both waits end
  at the stop deadline.
- `run_once()` runs a due maintenance pass on its dispatch thread before it claims. That pass has no
  bound, and a `stop()` does not end it. A claim of `run_once()` runs on its own thread. The wait
  for it has no bound until the loop ends. Then the wait ends at the stop deadline.

**Stop.** The first `stop()` of a run fixes the stop deadline at max(`heartbeat_ms`, 5 s) after that
call. A loop that ends without a stop fixes it when it ends. These waits end at the deadline:

- The wait for claims in flight. A claim that has not returned is left behind. A task that it
  claims later stays leased until recovery takes it.
- The join of the maintenance thread. Its current pass can continue, but no other pass starts.
- The draining `register_worker_v2` refresh, also its statement. With no time left, the worker skips
  it.

The handler drain has no bound in the worker. `run_worker_process` bounds it with
`shutdown_timeout_ms`. After the drain, one cleanup window of 1,000 ms starts.
`deregister_worker_v2` spends from it, and an `AsyncWorker` run spends the rest on the release of
the shared listener. A wait on the stop path does not start a new budget. The deregistration runs
after the registration statement in flight, as [Heartbeat readiness](lifecycle.md#heartbeat-readiness)
states under "Deregistration order".

#### Ownership statuses and expiration

The `heartbeat_many_v2` statuses cancel the matching token with these errors. `busy` and
`accepted` cancel nothing:

| Status              | Error                        |
| ------------------- | ---------------------------- |
| `cancel_requested`  | `CancellationRequestedError` |
| `deadline_exceeded` | `DeadlineExceededError`      |
| `timeout_exceeded`  | `ExecutionTimeoutError`      |
| `stale`             | `StaleLeaseError`            |

A local timer also calls `expire_owned_v1` at the earlier of `deadline_at` and
`attempt_timeout_at`. If PostgreSQL returns `not_due`, the thread retries after 5 milliseconds. It
does not abandon the live attempt.

#### Attempt outcome arbiter

One locked attempt-outcome arbiter accepts the first lifecycle outcome.

- Cancellation calls `acknowledge_cancel_v1` under the claimed worker and fence. It does this even
  if the handler catches the signal and returns.
- `expire_owned_v1` continues to own the deadline and timeout transitions.
- Lease loss raises `StaleLeaseError` and prevents completion or failure.

Supervision stays active through result preparation and the final fenced write. After the settlement
finishes, or after the attempt exits with an exception, the outer `finally` in
`_execute_claimed_task_within_span` does the cleanup:

1. It removes the heartbeat registration.
2. It signals the expiration thread to stop.
3. It joins that thread.

A lost lease ends only that attempt. The handler outcome records `lease_lost`. `run()` and
`run_once()` continue to dispatch, because lease recovery owns the task.

A handler can raise a `BaseException` such as `SystemExit`. The worker then still stops the
heartbeat and joins the expiration thread. The lease then lapses for recovery, and the process can
exit. Each durable wait raises a new suspension instance. Thus the frames of a suspended handler are
released with its task.

#### Failure settlement

Ordinary handler failures pass a JSON error envelope to `fail_v2` with the configured retry
override. PostgreSQL then selects `ready`, `scheduled`, or `failed` from the persisted attempt
budget and retry policy. `_error_envelope` builds that envelope in the shape that
`protocol/v1/failures.json` pins.

#### Run, pause, and stop

- `run_once()` fills freed slots again until one empty queue sweep. Then it drains every claimed
  task and returns whether the pass ran a handler. If all claims of a sweep were of unhandled types,
  the sweep counts as empty. Thus a pass that only released ends the fill and reports no progress.
- `run()` repeats sweeps until a call to `stop()`.
- `pause()` stops new claims. It does not stop active handlers.
- `resume()` wakes the dispatcher.
- `stop()` also wakes the dispatcher. It makes `run()` return only after every active handler
  settles.

#### Notifications and polling

`Worker._run_loop()` clears the wake event before a sweep. Thus a completion or state change during
an in-flight empty claim stays latched for the next wait.

`run()` subscribes the worker to the shared listener of its pool, in the `PoolHub` of that pool
([Shared pool connections](#shared-pool-connections)). `run_once()` does not subscribe. The run
does not own the listener:

- The first subscriber starts one daemon thread, `workhorse-notification-listener`, for the
  `SharedTaskNotificationListener` of the pool.
- That thread borrows one autocommit connection from the pool. It waits at most 7,500 ms
  (`LISTENER_ACQUIRE_SECONDS`) for it. It holds the connection while the listener has
  subscribers.
- The listener runs `LISTEN workhorse_tasks`. A notification wakes each subscriber whose queues
  contain its payload, and `*` wakes every subscriber.
- When the run ends, the worker leaves the listener. The last subscriber stops the listener, which
  gives its connection back to the pool.

The wait between empty sweeps depends on the listener:

- While the listener is connected, the worker uses a 5,000 millisecond fallback.
- Before the listener connects or after it disconnects, the worker uses the 250 millisecond polling
  default.
- An explicit `poll_ms` replaces both defaults.

The listener reconnects after errors with 10 percent jitter around exponential delays from 100 to
5,000 milliseconds. Each successful `LISTEN` resets the delay and wakes every subscriber.

The optional `on_notification_error` callback receives setup, connection, read, and close failures.
Listener failure never stops dispatch. The last worker that leaves waits at most 200 milliseconds
for the listener thread, so a blocked pool checkout cannot prevent the worker from draining.

### Python handler context

The handler context gives a Python handler its checkpoint, progress, wait, and child methods.

#### Checkpoints

Python `HandlerContext.checkpoint(name, operation)` loads `task_checkpoint` lazily, once for each
activation. It coalesces concurrent calls by name. It calls `save_checkpoint_v2` under the active
worker and fence. `get_checkpoint(name)` reads the same activation cache.

The method raises `CheckpointLeaseLostError` for `stale` and `CheckpointConflictError` for
`conflict`. With `input=`, it sends the input fingerprint and raises
`CheckpointInputConflictError` for `input_conflict`. Without an input, it sends a NULL fingerprint
([Data model: `task_checkpoint`](data-model.md#task_checkpoint)).

#### Progress

Python `HandlerContext.get_progress()` loads `task_progress` once for each activation.
`set_progress(value)` calls `update_progress_v1` with the active worker and fence. Then it replaces
the activation cache. It returns `TaskProgress`.

- Status `stale` raises `ProgressLeaseLostError`.
- Status `rate_limited` raises `ProgressRateLimitError` with `retry_after_ms`.

#### Timers

`HandlerContext.sleep(name, duration_ms)` and `sleep_until(name, wake_at)` call `schedule_wait_v2`.
`get_wait(name)` loads `task_wait` lazily, once for each activation.

Status `scheduled` suspends the attempt:

1. It sends `suspended_for_wait` to the attempt arbiter.
2. It cancels the local token with a private `BaseException` sentinel.
3. It stops the heartbeat.
4. It skips completion or failure settlement.

If handler code catches that sentinel, the arbiter check after the handler keeps the suspension.

Another outcome can win while the request is in flight: a `stale` heartbeat, a `stale` expiry
answer, or the end of the local lease window. Status `scheduled` then still raises the sentinel,
because PostgreSQL parked the task. The arbiter keeps the outcome that won, and the token keeps its
reason. Thus the code after the sleep never runs before the wake (SM-1929). The TypeScript
`HandlerContext` applies the same rule.

Status `elapsed` returns normally. The methods raise `WaitLeaseLostError`, `WaitConflictError`, or
`WaitLimitExceededError` for their matching protocol statuses.

#### Signal waits

`HandlerContext.wait_for_signal(name, *, timeout_ms=None)` calls `wait_for_signal_v1`.
`HandlerContext.receive_signal(name, receive_id, *, timeout_ms=None)` calls `receive_signal_v1`.
It shares a call by receive ID and raises `SignalReceiveConflictError` on `conflict`.

- Status `waiting` sends `suspended_for_wait` through the same private sentinel and lifecycle
  arbiter as a timer.
- Status `delivered` returns the retained `payload`.
- Concurrent same-name calls share one `Future`.

| Status            | Error                          |
| ----------------- | ------------------------------ |
| `stale`           | `SignalWaitLeaseLostError`     |
| `already_waiting` | `SignalWaitConflictError`      |
| `limit_exceeded`  | `SignalWaitLimitExceededError` |

#### Human waits

`HandlerContext.wait_for_human(name, context, *, timeout_ms=None)` encodes the JSON context and
calls `wait_for_human_v1`.

- Status `waiting` suspends through the same arbiter.
- Status `completed` returns the retained `result`.
- Concurrent same-name calls share one `Future` only when their canonical encoded contexts match.
  If an in-flight or retained context is different, the call raises `HumanWaitConflictError`.

| Status            | Error                          |
| ----------------- | ------------------------------ |
| `stale`           | `HumanWaitLeaseLostError`      |
| `already_waiting` | `HumanWaitAlreadyWaitingError` |
| `limit_exceeded`  | `HumanWaitLimitExceededError`  |

PostgreSQL caps each task at 1,000 signal names and 1,000 human-decision names.

#### Child tasks

`HandlerContext.run_child(name, type, payload, options=None)` accepts child names from 1 through 200
characters. It encodes `EnqueueOptions` without keyed modes or dependencies. Then it calls
`create_child_v2`. If the child queue is omitted, it is the queue of the parent task. A replay keeps
the queue of the stored child, as [Data model: Queue of a child request with no
queue](data-model.md#queue-of-a-child-request-with-no-queue) describes.

- Status `created` sends `suspended_for_child` to the attempt arbiter.
- Status `completed` returns the retained result.
- Concurrent calls with one name share a `Future` only when their canonical requests match.
- The method raises `ChildLeaseLostError`, `ChildConflictError`, or `ChildLimitExceededError` for
  `stale`, `conflict`, or `limit_exceeded`.

`HandlerContext.run_children(children)` accepts at most 100 unique `ChildTaskRequest.name` values.
It calls `create_children_v2` with mode `settled`.

- An empty sequence returns `{}` without suspension.
- Status `created` sends `suspended_for_child`.
- Status `completed` returns `dict[str, ChildOutcome]` in the insertion order of the requests.
  `ChildOutcome` is the tagged union `ChildSucceeded | ChildFailed | ChildCanceled`.

`run_children_all(children)` passes mode `all_success`. It returns successful results as
`dict[str, Json]`. It sends a failed or canceled child up to the parent.

The methods map `stale`, `conflict`, `limit_exceeded`, and `result_too_large` to the matching child
errors. `ChildResultLimitExceededError` keeps `result_bytes` and `result_limit_bytes`.

#### Contracted children

A contracted Python child holds the current contract that `get_contract_definition_v1` returns. The
reason is that a child write has no stale-contract retry. The stamp includes the version,
`payload_max_bytes`, `result_max_bytes`, and the sensitive payload and result keys. Every child
method validates each payload first. It raises `TaskContractValidationError` before it writes.

PostgreSQL compares a replayed request with the accepted request, which includes the contract
stamp. Thus, on `conflict`, the context reads the `contract_version` of each existing child through
`task_child` and `get_task`. It retries once with those versions stamped. If the current contract
rejects a replayed payload, the context builds the request again under those versions before it
writes.

The `AsyncHandlerContext` methods share this path.

### Python batch handlers

`Worker.handle_batch(type, handler, *, max_size, linger_ms)` registers a synchronous Python batch
handler.

- `max_size` accepts integers from 1 through 100 and cannot exceed `Worker.concurrency`.
- `linger_ms` accepts integers from 0 through 60,000.

Each task uses one worker slot while it waits for a full batch or the linger deadline. A batch
holds one type and queue. The coordinator then orders the selected tasks by descending
`ClaimedTask.priority` and by worker claim order.

Each task uses its own handler thread. Thus the dispatcher stamps a claim sequence before that
thread starts. The coordinator ranks by that sequence, not by the order in which threads get to it.

A cancel request or a lease loss can cancel the `cancellation` token of a waiting task. Then the
coordinator removes that task from its waiting list at once. The task raises the
reason of the token, and the handler never gets it. If the token is cancelled before the task
arrives, the task raises the reason and does not join a batch. The other waiting tasks keep their
order and their linger deadline. A task that the coordinator selected for a batch stays in that
batch, and the handler reads its `cancellation`.

`Worker.stop()` cancels no token. At the end of its shutdown grace, `run_worker_process` cancels the
token of each running attempt with `_WorkerShutdownError`. A waiting task then leaves its batch, and
the worker releases it through `release_owned_v1` without a charged attempt.

#### Items and outcomes

The handler receives a sequence of `BatchHandlerItem` values. Each item contains `payload` and a
`BatchHandlerContext` with `task`, `cancellation`, `get_checkpoint`, `checkpoint`, `get_progress`,
`set_progress`, and `task_group`.

`BatchHandlerContext.task_group` returns a `TaskGroupContext` with `get()` and `add(requests)`. The
batch context takes these calls from the `HandlerContext` of that task, so they use the fenced lease
of that task and the read of its activation.

`BatchHandlerContext` has no `sleep` or `sleep_until` methods. Thus one task in the batch cannot
suspend the shared invocation.

The handler returns one `BatchHandlerOutcome` mapping per item:

- Status `succeeded` requires `result`.
- Status `failed` requires an `Exception` under `error`.

These fail every task in the batch: a thrown exception, a non-sequence return, the wrong outcome count, or an
invalid mapping.

#### Evidence and settlement

Before invocation, the coordinator calls `record_batch_dispatch_v1` with the ordered task IDs,
attempts, fence tokens, and worker ID. A shared callback failure also calls
`record_batch_failure_v1`. Evidence writes are best effort. They never replace the settlement of
each task in the batch.

Every handler thread keeps its own outcome arbiter, cancellation token, fence token, retry budget,
completion call, and failure call.

### Asynchronous worker

`python/src/workhorse/async_worker.py` exports two factories:

- `AsyncWorker.from_psycopg`, which takes a Psycopg `AsyncConnectionPool`;
- `AsyncWorker.from_asyncpg`, which takes an asyncpg `Pool`.

Each factory wraps the pool in `_PooledAsyncPsycopgExecutor` or `_PooledAsyncpgExecutor`. That
executor borrows one connection for each statement and returns it after the statement.

`_AsyncExecutorBridge` schedules each call on the run loop without a lock. Concurrent statements run
on separate pooled connections. The bridge passes the result rows into the same `Worker` lifecycle
core.

The asyncpg executor decodes the JSON text of every JSON column that the SDK reads. That includes
the `children` array that `create_children_v2` returns. Thus both drivers join a child set.

#### Pool connections

- An `AsyncWorker` uses the `PoolHub` of its async pool
  ([Shared pool connections](#shared-pool-connections)). Each run subscribes to the heartbeat
  reservation of the hub. After the startup check, the run also
  subscribes to the listener of the hub.
- The run does not own these connections. Every worker on the pool shares the one heartbeat
  connection and the one listener connection of the hub. The `AsyncConnectionOwner` of the hub
  acquires and releases them on the event loop of the pool.
- Psycopg connections must use `autocommit=True`. If a Psycopg heartbeat or listener connection
  lacks it, the worker raises `ValueError`.

#### Factory options

Both factories accept `queue`, `queues`, `worker_name`, `concurrency`, `poll_ms`, `lease_ms`,
`heartbeat_ms`, `maintenance_interval_ms`, `maintenance_routine_poll_ms`, `registry_interval_ms`,
`retry_delay_ms`, `schedule_namespaces`, and `schedule_catchup_limit`. These options have the same
validation and limits as in `Worker`.

They also accept the `on_notification_error` and `on_registration_error` callbacks. They raise
`TypeError` for the removed heartbeat opt-out, and the error text names the removal. Neither
factory accepts a connection factory. The reason is that the worker takes its
heartbeat and listener connections from the pool.

`registry_interval_ms` defaults to 5,000. It accepts `0` to disable registration, or a non-boolean
integer of at least 100 milliseconds.

#### Async handler context

Async handlers run on the run loop and receive `AsyncHandlerContext`. Its durability methods are
awaitable views of the same `_HandlerDurability` instance. Thus row mapping, attempt arbitration,
batch selection, error settlement, telemetry, and drain have no second async implementation.

`AsyncWorker.handle(type, handler)` receives `(Json, AsyncHandlerContext)`. The context exposes
these awaitable methods:

- `get_checkpoint(name)`, `get_wait(name)`, and `checkpoint(name, operation)`;
- `sleep(name, duration_ms)` and `sleep_until(name, wake_at)`;
- `get_progress()` and `set_progress(value)`;
- `wait_for_signal(name, *, timeout_ms)` and `wait_for_human(name, context, *, timeout_ms)`;
- `run_child(name, type, payload, options)`, `run_children(children)`, and
  `run_children_all(children)`.

`AsyncCancellationToken.wait(timeout)` is awaitable. `cancelled`, `reason`, and
`raise_if_cancelled()` match `CancellationToken`.

#### Cancelling an awaitable call

Each awaitable context method runs its synchronous call on a bridge thread. Nothing can interrupt
that thread. Thus a cancelled caller waits for the call to return before it re-raises
`asyncio.CancelledError`. `_await_bridge_call` then retrieves the outcome of the call. Thus the loop
never reports that outcome as unretrieved. The cancellation of the caller has priority over that
outcome.

#### Cancelling a checkpoint

`AsyncHandlerContext.checkpoint(name, operation)` calls `operation` inside the task it tracks. It
does so in the same loop step that checks for cancellation.

If a cancellation arrives before the tracked task returns, it stops the operation:

- A cancelled `checkpoint` stops that task before the call to `operation`, or it cancels the task
  while the awaitable runs. That includes an `asyncio.Task` that `operation` returned.
- `checkpoint` waits for the cleanup of the task.
- If `operation` absorbs the cancellation and returns a value, the tracked task raises
  `asyncio.CancelledError` instead.

In each case, `checkpoint` stores no row in `workhorse.task_checkpoint`. Thus a later attempt runs
the operation again.

If a cancellation arrives after the tracked task returns, it does not stop the save. The synchronous
core sends `save_checkpoint_v2` when `operation` returns. `_await_bridge_call` waits for that bridge
call before it re-raises. If the save is already under way, the caller receives
`asyncio.CancelledError`, and the row can commit at the same time. A later attempt then replays its
value and does not call `operation`.

`save_checkpoint_v2` checks the worker, fence, lease expiry, deadline, attempt timeout, and
`cancel_requested_at` of the runtime row. The asyncio cancellation of the caller is not one of its
conditions. Thus a cancelled await never proves that no checkpoint exists. It also does not undo the
operation's effects on other systems.

`checkpoint` copies the `contextvars` context of the caller. The event loop creates the tracked task
in that copy. Context variables and the current OpenTelemetry span reach `operation`. The changes
that `operation` makes stay inside it, as they do in a task that the handler created.

#### Running and stopping

`AsyncWorker.handle_batch(type, handler, *, max_size, linger_ms)` uses the same limits as
`Worker.handle_batch`. `run_once()`, `run()`, `pause()`, `resume()`, `is_paused()`, and `stop()`
match their synchronous names and return contracts. `AsyncWorker.run_once()`, `run()`, `pause()`,
`resume()`, and `stop()` keep those contracts.

If the task that awaits `run_once()` or `run()` is cancelled, `stop()` is called. `_run_inner`
re-raises `CancelledError` only after the shared core drains. A later cancellation also waits for
that drain. Thus the bridge threads stay open, and a concurrent run call still fails until the core
returns.

When `run()` is the last run on its pool, it also waits through later cancellations until the shared
listener gives its connection back. The wait ends at the stop deadline, max(`heartbeat_ms`, 5 s).
Only then does `run()` close the bridge threads and clear `_running`.

#### Async batch handlers

`AsyncWorker.handle_batch` accepts an async callback and supplies `AsyncBatchHandlerItem` values.
The shared coordinator still owns batch selection, priority order, evidence writes, and the
settlement of each task in the batch.

`AsyncBatchHandlerContext.get_progress()` and `set_progress(value)` are awaitable, as its checkpoint
methods are. `AsyncBatchHandlerContext.task_group` returns an `AsyncTaskGroupContext`, whose `get()`
and `add(requests)` are awaitable and call the `task_group` of the sync batch context. These operations run on the application loop. The shared durability core owns replay
and persistence.

#### Async notifications

`AsyncWorker.run()` subscribes to the `AsyncTaskNotificationListener` of its pool's hub
([Shared pool connections](#shared-pool-connections)). That listener borrows one connection from the
async pool for every worker on the pool, and holds it in one asyncio task. `AsyncWorker` disables
the Psycopg listener thread of the core worker.

- A Psycopg listener connection must use `autocommit=True`. It reads the asynchronous `notifies`
  iterator.
- asyncpg uses `add_listener` and `remove_listener`.

Both filter `workhorse_tasks` payloads to the configured queues or `*`, and wake the shared
dispatcher. Both report listener errors to `on_notification_error`. Both reconnect with the same
jittered backoff.

When the last `run()` on the pool returns, it cancels the listener task. asyncpg calls
`remove_listener` on every exit, which includes that cancellation. Thus the pool never receives a connection with a callback.
`on_notification_error` receives a failed `remove_listener`. The connection still returns to the
pool, and the pool reset discards the `LISTEN`.

`AsyncWorker` never closes the pool it was given.

### Python worker processes

Python `run_worker_process(worker, *, shutdown_timeout_ms, force_exit)` installs `SIGINT` and
`SIGTERM` handlers around `Worker.run()`.

Each handler writes its signal number to a nonblocking self-pipe. A control thread reads the pipe.
Thus lock acquisition, log emission, timer creation, and thread creation occur outside the signal
handler of the main thread.

- The first signal starts the shutdown deadline and calls `Worker.stop()` on a separate thread. The
  deadline defaults to 25,000 milliseconds and accepts integers from 1 through 3,600,000. Zero
  raises `ValueError`. `Worker.stop()` takes no shutdown grace, and its handler drain has no limit.
- If the worker drains before the deadline, the function restores the previous handlers and returns.
- A second signal calls `force_exit` with 128 plus its signal number. That gives 130 for `SIGINT`
  and 143 for `SIGTERM`.
- An expired deadline calls `Worker._abort_handlers_for_shutdown()` on the timer thread. It cancels
  the `CancellationToken` of each running handler with `_WorkerShutdownError`. Then the runner waits
  0.25 s, `_HANDLER_UNWIND_SECONDS`, or until the drain ends. It calls `force_exit(0)` if a signal
  started the shutdown and `_run_continuously` returned without an error in that window, and
  `force_exit(1)` otherwise (SM-2073). If a handler
  returns a value in that window, the worker completes the task. If it raises, the worker releases
  the task through `release_owned_v1`, and the task keeps its attempt. The worker reads the token
  when the handler returns, and a batch member reads it when the batch callback returns. A handler
  that failed before the cancellation keeps its usual settlement (ADR 0117). If the completion or the
  release fails, the worker logs `workhorse.worker.shutdown_settlement_failed` and raises the error.
  The run then raises it, so `run_worker_process` calls `force_exit(1)` (SM-2073).
- The worker sets `_shutdown_aborted` before it cancels the first token. A handler whose token is
  still live, such as a batch member whose callback raised at the token of another member, reads
  that flag and is released too.
- If the expiry started, the main thread waits for its `force_exit` call before
  `run_worker_process` returns, also when the drain ends inside the window. It restores the
  previous signal handlers only after that call, so a second signal in the window still calls
  `force_exit` with 128 plus its number. The second signal and the expiry decide under one lock,
  and only the first one calls `force_exit` (SM-2073).

A fatal worker error starts the same deadline. When `Worker` observes the first fatal error of a
run, it reports it through `_report_fatal_error`, before `_drain_active_threads` waits. That
includes a claim error, a maintenance error, a failed execution or settlement, and a failure of the
run loop itself. The process runner arms the deadline once. It does this if a signal comes first,
and also if a fatal error comes first. If the active handlers settle in time, the runner cancels the
deadline and raises the error. Thus the process exits unsuccessfully. Otherwise, the deadline calls
`force_exit(1)`.

The default `force_exit` is `os._exit`. Thus hard termination leaves active leases for
`recover_expired_telemetry_v1`.

### Python tests

The Python tests verify the drivers, the SQL protocol, the release artifacts, and the worker
process.

`python/tests/test_driver_integration.py` verifies commit and rollback visibility through
independent connections.

`python/tests/test_protocol_conformance.py` runs every `protocol/v1/scenarios.json` step. It
verifies compatibility fixtures, canonical rows, captures, SQLSTATE values, messages, and JSON
details.

`python/tests/test_release.py` derives the Python and PostgreSQL support lists from
`python/pyproject.toml` and `typescript/core/src/support.ts`. It requires that the active
interpreter and the connected PostgreSQL server are in those lists.

A session fixture builds the `py3-none-any` wheel and source distribution. It installs each artifact
in clean environments in three ways: bare, with the compatibility `psycopg` extra, and with the
`asyncpg` extra.

- The lifecycle example runs from the bare wheel. It runs retry, checkpoint, timer, child, signal,
  and human-wait boundaries.
- The async example runs from the source distribution with the `asyncpg` extra. It commits enqueue
  through Psycopg `AsyncConnection` and asyncpg `Connection`.

`python/tests/test_worker_process.py` runs `python/examples/dedicated_worker.py` from the same
wheel. It sends `SIGTERM` through `run_worker_process`.

## Go SDK

The Go SDK contains the queue client and the worker for Go.

### Module and executors

The Go module is `github.com/stablemates/workhorse/go`. It requires Go 1.26 or newer. It requires
pgx v5.13.0 as a minimum, not as a pin. Minimal version selection lets a consumer choose a higher
pgx v5. A higher pgx v5 is expected to work, but it is not tested.

`Executor.Query(context.Context, string, ...any) ([]Row, error)` returns rows keyed by PostgreSQL
column name.

- `PGXQueryer` accepts `pgx.Tx`, `*pgx.Conn`, and `*pgxpool.Pool` through `NewPGXExecutor`.
- `SQLQueryer` accepts `*sql.Tx`, `*sql.Conn`, and `*sql.DB` through `NewSQLExecutor`.

Both adapters close the result rows they open. They never commit, roll back, or close a
caller-owned transaction, connection, pool, or database.

### Queue

The Go module exports `NewQueue(executor, defaultQueue)`, `Queue.Enqueue`,
`Queue.EnqueueWithResult`, `Queue.EnqueueMany`, `Queue.EnqueueManyWithResults`, and
`Queue.SyncSchedules`. It also exports `Queue.Cancel`, `Queue.SendSignal`, `Queue.SendInboxSignal`, and
`Queue.CompleteHumanWait` for application-driven lifecycle input.

The single-item enqueue methods accept zero or one variadic `EnqueueOptions` value.
`EnqueueRequest.Options` carries the same value for batch calls.

#### Enqueue options

`EnqueueOptions` contains `Queue`, `Priority`, `ConcurrencyKey`, `RunAt`, `Deadline`,
`ExecutionTimeoutMS`, `MaxAttempts`, `RetryPolicy`, `Tags`, `Idempotency`, `Debounce`, `Throttle`,
and `Dependencies`.

- `Idempotency` contains `Key`, `Scope`, and `TTLMS`.
- `Debounce` adds `WindowMS` and `Schedule`.
- `Throttle` adds `WindowMS`.
- `Dependencies` contains sorted `PrerequisiteTaskIDs` plus `OnSuccess`, `OnFailure`, and
  `OnCancellation` terminal policies.

#### Enqueue validation

Each non-empty call first serializes and validates every request. Only then does it run
`AssertSchemaCompatible` through the caller-owned `Executor`. Validation rejects these requests:

- multiple keyed modes;
- priority outside -100 through 100;
- `MaxAttempts` outside 0 through 100;
- a debounce combined with `RunAt`;
- debounce or throttle combined with `Dependencies`;
- prerequisite lists that are empty, duplicated, or larger than `MaxTaskDependencies` at 100.

PostgreSQL validates every remaining value.

#### Enqueue defaults

The queue then calls `enqueue_many_v1`. `MaxEnqueueBatchSize` is 1,000.

| Field                                                                                                  | Zero value serializes as                             |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `Queue`                                                                                                | The queue default                                    |
| `Priority`                                                                                             | 0                                                    |
| `MaxAttempts`                                                                                          | 25                                                   |
| `Idempotency.TTLMS`                                                                                    | 86,400,000 milliseconds                              |
| `Scope`                                                                                                | `default`                                            |
| `ConcurrencyKey`, `ExecutionTimeoutMS`, `Deadline`, `RetryPolicy`, `Dependencies`, keyed-mode pointers | Absent or `null`, according to the protocol contract |
| `Tags`                                                                                                 | An empty array                                       |

`payloadMaxBytes` and `resultMaxBytes` are 1,048,576. `sensitivePayloadKeys` and
`sensitiveResultKeys` are empty arrays. `runAt` is the current UTC timestamp, unless the caller
supplies `RunAt` or a keyed mode selects the PostgreSQL default.

#### Enqueue results and errors

`EnqueueResult` keeps the ordered task ID, outcome, and optional non-replaceable reason from
PostgreSQL. The queue never commits, rolls back, or closes the pgx or `database/sql` resource behind
the executor.

An incomplete, duplicate, or out-of-range ordinal returns `ErrInvalidEnqueueResult`. These SQLSTATEs
return typed errors with typed detail structs and matching sentinel errors:

| SQLSTATE | Error                             |
| -------- | --------------------------------- |
| `P1001`  | `EnqueueIdempotencyConflictError` |
| `P1003`  | `DependencyCycleError`            |
| `P1005`  | `DependencyLimitExceededError`    |

The three `EnqueueNonReplaceableReason` constants have the enum prefix that every other Go constant
group has: `NonReplaceableIncompatibleKeyMode`, `NonReplaceableNotPending`, and
`NonReplaceableWindowElapsed`. Go 0.1.4 removed the deprecated aliases `IncompatibleKeyMode`,
`NotPending`, and `WindowElapsedPending`.

#### Compatibility and contract cache

`NewCachedCompatibilityCheck` returns a `CachedCompatibilityCheck`. Its `Assert` caches the first
answered result, which is success or a `*CompatibilityError`. It does not cache a database error.
Thus the next call queries again. Each `Queue` holds one check for its enqueue path.

After `SyncContracts`, the queue caches the `get_contract_definition_v1` row of each task type on
the first enqueue. On a `contract_mismatch` row, it refreshes that entry and retries once, as
TypeScript does. A second mismatch returns `ErrContractPolicyChanged`. Thus a warm enqueue sends
only `enqueue_many_v1`.

A cached definition can also reject a payload that an operator override now accepts. Then
`enqueue_many_v1` never sees that request. If a cached definition returns
`*TaskContractValidationError`, `applyPayloadContracts` loads the definition of that task type
again, once per enqueue. Then it validates again. It loads through the `Executor` of the queue. If
the queue wraps the transaction of the caller, the `Executor` is that transaction. The second result
is final.

Later requests of that type in the same enqueue use the definition that this enqueue read. The
reason is that a concurrent enqueue can store an older definition in the shared cache.

Go has no size check on the enqueue side. The reason is that `enqueue_many_v1` reports a stale
version before it applies `payload_max_bytes`. Child-task creation and `SyncSchedules` read the
current definition on every call.

#### Cancellation

`Queue.Cancel(ctx, taskID, CancellationRequest)` calls `cancel_v1` and returns `CancelResult`.
`CancellationRequest.RequestedBy` and `CancellationRequest.Reason` are optional audit metadata.
`RequestedBy` does not authorize the caller.

`CancelResult` returns the status, task identity, state, current attempt, retained request metadata,
and terminal timestamp.

#### Schedules

`Queue.SyncSchedules(ctx, namespace, definitions, options...)` accepts `[]ScheduleDefinition` and
zero or one `SyncSchedulesOptions`.

- `ScheduleDefinition` contains `Name`, `Schedule`, `Task`, and an optional `Enabled`. Nil enables
  the definition.
- `ScheduledTask` contains `Type`, `Payload`, `Queue`, `Priority`, `ConcurrencyKey`, `MaxAttempts`,
  and `RetryPolicy`.
- If the option is omitted, the call prunes by default. `SyncSchedulesOptions{Prune: false}` keeps
  definitions that the desired set omits.

Every call serializes the full set and checks compatibility. It then calls
`sync_schedule_definitions_v2` through the caller-owned `Executor`.

Before that write, `applyScheduleContracts` reads the current contract of each task type through
`get_contract_definition_v1`, once for each distinct type. It reads PostgreSQL, not the contract
cache of the queue. The reason is that `fire_schedule_v1` never checks `contract_policy`. If a
payload fails the schema, the call returns `TaskContractValidationError` and writes nothing.

Scheduled task serialization:

- A zero `ScheduledTask.Queue` uses the queue default.
- `Priority` accepts -100 through 100.
- A zero `MaxAttempts` becomes 25. Any other value outside 1 through 100 is refused before any
  statement.
- A zero `ConcurrencyKey` and `RetryPolicy` serialize as `null`.
- `Enabled` serializes as true when its pointer is nil.

A type with a current contract serializes its `contractVersion`, `payloadMaxBytes`,
`resultMaxBytes`, `sensitivePayloadKeys`, and `sensitiveResultKeys`. If it has no current contract,
`contractVersion` is `null`. `payloadMaxBytes` and `resultMaxBytes` are then 1048576, and
`sensitivePayloadKeys` and `sensitiveResultKeys` are empty arrays.

### Go worker

`NewWorker(pool, options)` accepts a caller-owned `*pgxpool.Pool`.

`Worker.Handle(type, handler)` registers a
`Handler(context.Context, any, *HandlerContext) (any, error)`.
`go/worker.go` defines `Handler` as `func(context.Context, any, *HandlerContext) (any, error)`.
`HandlerContext.Task` keeps the `ClaimedTask`.

`Worker.Handle` and `Worker.HandleBatch` take the write lock of `handlersMu`. `Run`, the dispatch
loop, and `RunOnce` read the handler through `handlerFor`, under the read lock. Thus a registration
is safe from any goroutine while the worker runs. It applies to each task that the worker claims
after the call returns. A task that the worker claims before its handler exists goes to
`release_owned_v1` and keeps its `current_attempt`.

`Typed[P](handler)` adapts a handler that takes its payload as `P` to a `Handler`. Register the
result with `Worker.Handle`. The adapter encodes the decoded payload as JSON and decodes it into `P`
with `encoding/json`, which ignores unknown fields. A field that the payload omits keeps its zero
value, so a payload contract is the way to require a field. If the payload does not decode into
`P`, the handler does not run. The attempt then fails through the retry policy of the task with a
`*PayloadDecodeError`.

`DecodeValue[T](value)` decodes a checkpoint result, a signal payload, or a human wait response
into `T` with the same rules. These operations return decoded JSON, so a checkpoint whose operation
returns a struct gives back a map. A failure returns an error that wraps the `encoding/json` error.

`Worker.Run` and `Worker.RunOnce` share one execution permit. Concurrent calls run one after the
other. Thus they cannot multiply the concurrency budget or race the queue cursor.

#### Queue selection

- `WorkerOptions.Queue` selects one queue and defaults to `default`.
- `WorkerOptions.Queues` selects several queues.
- If the caller supplies both, the call returns an error.
- Every queue name must be non-empty.
- Duplicate names collapse to their first occurrence.

#### Worker options

| Option                                     | Default                                                                                                                                     | Accepts                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `WorkerOptions.WorkerName`                 | `nil`                                                                                                                                       |                                                                                    |
| `WorkerOptions.Concurrency`                | 1                                                                                                                                           | Integers from 1 through 100                                                        |
| `WorkerOptions.LeaseDuration`              | 30,000 milliseconds                                                                                                                         | Whole-millisecond values from 100 through 86,400,000                               |
| `WorkerOptions.PollInterval`               | 5,000 milliseconds while the listener is live, else 250 milliseconds, doubling toward 5 seconds                                             | 0, which selects the default, or whole milliseconds from 1 through 2,147,483,647   |
| `WorkerOptions.HeartbeatInterval`          | The larger of 100 milliseconds and one third of `LeaseDuration`, truncated to a whole millisecond                                           | Positive values shorter than the lease                                             |
| `WorkerOptions.MaintenanceInterval`        | 1,000 milliseconds                                                                                                                          | 0, which selects the default, or whole milliseconds from 100 through 2,147,483,647 |
| `WorkerOptions.MaintenanceRoutineInterval` | 60,000 milliseconds                                                                                                                         | 0, which selects the default, or whole milliseconds from 100 through 2,147,483,647 |
| `WorkerOptions.RetryDelay`                 | Unset                                                                                                                                       | `func(attempt int, task ClaimedTask)` returning a `*time.Duration`                 |
| `WorkerOptions.RegistryInterval`           | 5,000 milliseconds                                                                                                                          | 0, which selects the default, or whole milliseconds from 100 through 2,147,483,647 |
| `WorkerOptions.ScheduleNamespaces`         | Empty                                                                                                                                       | Non-empty names; duplicates after the first are removed                            |
| `WorkerOptions.ScheduleCatchupLimit`       | 100                                                                                                                                         | Integers from 1 through 10,000                                                     |
| `WorkerOptions.ShutdownGracePeriod`        | 25,000 milliseconds                                                                                                                         | 0, which selects the default, or whole milliseconds from 1 through 86,400,000      |
| `WorkerOptions.PollingOnly`                | False                                                                                                                                       |                                                                                    |
| `WorkerOptions.Logger`                     | Standard output, one JSON line for each record ([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)) | A `*slog.Logger`                                                                   |

The smallest supported `HeartbeatInterval` is 100 milliseconds. The worker accepts a shorter value
([Supported heartbeat interval](lifecycle.md#supported-heartbeat-interval)).

The `PollInterval` defaults match the TypeScript and Python defaults that
[ADR 0072](../decisions/0072-converge-the-worker-runtime-defaults.md) records.

Go cannot tell an unset `time.Duration` option from an explicit zero. Thus zero selects the default
of each duration option above. A zero `ShutdownGracePeriod` is a 25 second grace. It is not refused,
and it does not abandon the handlers at once. Thus `RegistryInterval` cannot turn off registration;
`DisableRegistry` does.

`register_worker_v2` takes the three interval options as PostgreSQL `integer` milliseconds. Its
check refuses a value below 100. Thus `NewWorker` refuses a value outside the range
([ADR 0112](../decisions/0112-define-the-poll-wait-order-and-the-worker-interval-range.md)).
`NewWorker` refuses a `ShutdownGracePeriod` above 86,400,000 milliseconds (one day), the limit that
Ruby, the JVM, and .NET use. It also refuses a negative `PollInterval`, a `PollInterval` that is
not a whole number of milliseconds, and one above 2,147,483,647 milliseconds.

Option behavior:

- One buffered semaphore owns the `Concurrency` budget across every configured queue.
- `MaintenanceRoutineInterval` bounds how often the worker offers the slow retention routines.
- `RetryDelay` reports the delay of one failed attempt. It returns nil to leave the delay to the
  persisted retry policy. The worker rounds a duration to the nearest millisecond, half up. A
  negative duration, or one that rounds above 2,147,483,647 ms, is an error before `fail_v1`,
  and `Run` returns it (ADR 0111). If the callback panics, `writeFailure` sends a nil delay, so the
  persisted retry policy applies. The attempt then fails with a `HandlerPanicError`. Its error
  message is `RetryDelay for <type> panicked: <value>; the attempt failed with: <error>`.
- `NewWorker` wraps the handler of `Logger` in `recoveringLogHandler`. If that handler panics, the
  worker drops the record. A logger panic never changes the settlement of an attempt.
- `newWorkerMetrics` wraps each metric instrument of the global meter provider, and
  `startWorkerSpan` wraps each span of the global tracer provider. `extractWithPropagator` recovers
  a panic of the global propagator. If the provider panics, the worker drops that measurement or
  span operation, and a task whose trace context does not extract starts a new trace.
- `WorkerOptions.DisableRegistry` prevents registration and remote pause delivery.
- `WorkerOptions.OnRegistrationError` observes a failed refresh. It does not stop dispatch.
- An empty `ScheduleNamespaces` list disables schedule evaluation.

#### Shutdown grace period

`ShutdownGracePeriod` bounds the drain. The drain starts when `Run` observes the end of its context
or a lifecycle error. This occurs before `Run` waits for an in-flight claim.

When the period expires, `Run` does these steps in this order:

1. It cancels every handler that still runs.
2. It gives those handlers 250 milliseconds to unwind.
3. It stops lease renewal for each handler that still runs.
4. It returns an error that matches `ErrShutdownIncomplete`. The error gives the number of
   abandoned handlers.

If a handler returns after the stop, `settleAfterShutdown` settles its task. It writes on a context
that the stop does not cancel. The 250 millisecond unwind period bounds that context:

- If a handler returns a value, it completes its task through `complete_v1`, as the Rust worker
  does. This is true if the handler returned before its cancellation, and also if it returned
  after. A fast-tier completion runs alone, outside the batch of its cohort. Thus it claims no
  replacement task.
- If a handler returns an error after that cancellation, it charges no attempt. Its task goes to
  `release_owned_v1`. The cancellation decides this, not the type of the error (ADR 0117).
- A value that the task cannot store also goes to `release_owned_v1`, if the handler returned it
  after that cancellation. Thus the next attempt gets the same check. If the handler returned the
  value before its cancellation, `execute` checks it first, and `failAfterShutdown` fails the
  attempt for a value that the task cannot store (ADR 0117).
- A handler panic after that cancellation fails the attempt with `HandlerPanicError`. `failAfterShutdown`
  writes it through `fail_v2` on a context that the same 250 millisecond unwind period bounds.

If shutdown interrupts `get_contract_definition_v1`, the Go worker checks the same result bytes
again. The check and the settlement share one unwind deadline. If the query fails in that window,
the worker logs `workhorse.worker.shutdown_settlement_failed` and returns the query error to the
drain. It does not complete, release, or fail the task. Lease recovery settles it.

If the query succeeds but returns no contract, the worker treats the result as a value the task
cannot store. The same rule applies if the worker cannot decode the contract or compile its result
schema. If the handler returned before cancellation, the worker fails the attempt through
`fail_v2` with the original error. Otherwise, it releases the task through `release_owned_v1`.

The writes are fenced. If PostgreSQL rejects the completion, `reconcileRejectedSettlement`
acknowledges a cancellation request or settles an expiry within the same window. If a write or that
reconciliation fails, the worker logs `workhorse.worker.shutdown_settlement_failed`, and lease
recovery settles the task. `execute` returns that error, and `Run` returns it after the drain, as
in Ruby, Rust, the JVM, and .NET (SM-2073). A lost lease is not such an error. If a task is
completed or released in this way, its handler span has no error status. The span of a panic has
the error status. `execute` reads the cancellation of the handler context when the handler
returns, and a batch member records it when the batch handler returns. A handler that failed before
the stop keeps its usual settlement. If `execute` reads that failure only after the deadline,
`failAfterShutdown` writes it through `fail_v2` in the unwind period. If a handler was
cancelled for another cause, such as a cancellation request, it keeps the settlement of that cause.
`RunOnce` treats the end of the context of its caller in the same way.

When the leases expire, `recover_expired_telemetry_v1` recovers the tasks of abandoned handlers.
The abandoned goroutines continue to run inside the process of the caller. They can still use the
pool.

After the period expires, `drainExecutions` does not report an execution error that matches
`context.Canceled`. The reason is that the deadline caused that error. It still returns an error
that it settled earlier. A failed settlement write after the stop is an exception (SM-2073). The
drain keeps that error, also in the unwind period. A write can fail with a cancellation. Then
`shutdownSettlementError` marks the error with a type that does not match `context.Canceled`. Thus
a caller that reads a cancellation as a clean stop still sees the failed write.

The same deadline cancels each shutdown statement that waits for a pooled connection:

- an in-flight claim;
- a fused completion claim;
- the draining registration refresh.

A claim the deadline cancels leaves any lease it committed to expire. `deregister_worker_v2` then
gets at most 1,000 milliseconds, so handlers that hold every pool connection cannot keep `Run` from
returning. It also stops at the stop deadline: the grace period plus the 250 millisecond unwind
window, from the start of the stop. `Run` waits for the listener to stop only until the same
deadline. The listener then ends its `UNLISTEN` and returns its connection on its own.

#### One pass with `RunOnce`

`Worker.RunOnce` proceeds in this order:

1. It reserves the heartbeat connection and runs the compatibility check inside the startup budget,
   as `Run` does ([Heartbeat connection](lifecycle.md#heartbeat-connection)).
2. It calls `tick_v1(100, 100)`, which promotes due scheduled rows and recovers expired leases. The
   claim path sends no separate `promote_v1`.
3. Before it claims, it evaluates every configured schedule namespace. It does this also if the tick
   skipped.
4. It checks configured queues in round-robin order until one `claim_many_v2(..., 1, ...)` succeeds
   or every queue is empty. If the pool holds no heartbeat connection, it claims nothing and
   reports no progress.
5. It runs at most one matching handler outside a transaction.
6. It calls `complete_v1` or `fail_v1` under the returned fence. If no handler is registered for
   the claimed type, it calls `release_owned_v1` instead.

It reports whether the pass ran a handler. Thus a pass that only released reports no progress.

#### Claims with `Run`

`Worker.Run` fills free semaphore slots with `claim_many_v2`. Each successful claim starts one
handler goroutine. The queue cursor advances after every claim attempt. Thus a busy queue cannot
prevent checks of another configured queue.

While the pool holds no dedicated heartbeat connection, the worker starts no claim, and a fused
completion claims nothing. When the connection returns, the worker claims at once, unless a release
wait is active ([Heartbeat connection](lifecycle.md#heartbeat-connection)). A release wait keeps its
deadline (SM-2086).

An empty sweep waits for `PollInterval` or for a matching PostgreSQL notification. It stops the
wait at the first of the two.

- If no listener is active, empty waits double up to 5,000 milliseconds with ±10% jitter.
- If the last claim of the worker found nothing, a notification waits a random 0 through 50
  milliseconds before the next claim.
- If the last claim of a worker found work, the worker claims without that wait.

#### Notifications

Unless `WorkerOptions.PollingOnly` is set, `Worker.Run` gets one dedicated connection and runs
`LISTEN workhorse_tasks`. A payload equal to a configured queue name or `*` wakes the claim loop.
The listener also wakes the loop after it connects. Thus polling finds work that was committed
during a connection gap.

Listener failure never stops dispatch. The worker logs a warning through `WorkerOptions.Logger` and
continues to poll. It reconnects after an exponential delay from 100 milliseconds through 5,000
milliseconds, with ±10% jitter on each delay.

`NewWorker` refuses a pool with a `MaxConns` below 3, so the pool always has a connection for the
listener.

PgBouncer transaction mode cannot keep the session that owns `LISTEN`. For that deployment,
`WorkerOptions.PollingOnly` disables the listener and logs "PostgreSQL notification listener
disabled; worker is using polling".

On clean shutdown, the listener gives `UNLISTEN workhorse_tasks` up to 1,000 milliseconds. Then it
returns its connection to the pool. The last worker that leaves stops the listener. The logger of
that worker receives a failed `UNLISTEN`.

#### Context cancellation

If the `Run` context is cancelled, new claims and the maintenance loop stop. An in-flight claim can
still complete, and it joins the drain.

During `ShutdownGracePeriod`, active handlers keep a context that the cancellation of the caller
does not affect. When that period expires, `Run` cancels every remaining handler context. `Run`
waits for each claimed handler goroutine until the unwind window ends. It then abandons the rest,
as the `ShutdownGracePeriod` section describes.

#### Heartbeats

While handlers run, one worker heartbeat goroutine sends `heartbeat_many_v2` calls one after the
other. It uses a dedicated connection that the workers on the pool share.

- Each call includes the ID, fence token, and lease duration of every active task.
- Heartbeat batches never overlap.
- A `busy` lease keeps running, and a busy retry sends it again before the next regular round
  ([Busy retry](lifecycle.md#busy-retry)).
- Each round has a heartbeat-interval deadline. The round sends `heartbeat_many_v2` in its own
  transaction, with server timeouts that end the statement by that deadline
  ([Heartbeat round deadline](lifecycle.md#heartbeat-round-deadline)).
- If a round fails, the goroutine destroys the connection and retries. It does not cancel handlers.
- If a handler has no accepted renewal for one lease, a local watchdog cancels it.

#### Ownership and expiration

The handler context has no deadline of its own. Only PostgreSQL's answer cancels it for an expiry,
so a worker clock that runs ahead cannot end the attempt early.

1. At the earlier of `deadline_at` and `attempt_timeout_at` on the worker clock, the supervisor
   sends one `expire_owned_telemetry_v1` request in its own goroutine.
2. While the request runs, the attempt stays in the heartbeat batch, and the lease watchdog
   continues to run.
3. `deadline_exceeded` or `timeout_exceeded` cancels the context. The supervisor has then settled
   the expiry, so `execute` records the outcome and does not repeat the fenced transition.
4. `cancel_requested` cancels the context and settles through `acknowledge_cancel_v1`. `stale`
   cancels it without another fenced write.
5. `not_due`, or a failed request, leaves the handler running under its renewed lease. The
   supervisor asks again after a backoff that starts at 5 milliseconds and doubles up to 1,000
   milliseconds. A failed request also logs a warning.

A `stale` heartbeat answer can come from the expiry of the attempt itself. Thus, while a request is
in flight, a `stale` heartbeat answer does not cancel the context. A heartbeat answer other than
`accepted` or `busy` removes the attempt from the batch, and the expiry answer decides first. If
that answer does not decide the attempt, the heartbeat answer does. A `cancel_requested`,
`deadline_exceeded`, or `timeout_exceeded` heartbeat answer cancels the context at once.

A handler that returns while a request is in flight waits for its answer. The request ends when
the supervisor ends.

`context.Cause` returns `CancellationRequestedError`, `DeadlineExceededError`,
`ExecutionTimeoutError`, or `LeaseLostError`.

#### Connections and maintenance

`Worker.Run` borrows a pool connection for each claim or settlement query. While a handler runs, no
connection stays checked out. The heartbeat uses its reserved connection, and maintenance, claim,
and settlement queries borrow ordinary connections. `NewWorker` refuses a pool with a `MaxConns`
below 3.

A separate maintenance goroutine calls `tick_v1(100, 100)` immediately. Then it repeats the call on
every `MaintenanceInterval`. Handler duration and claim throughput do not delay it.

`tick_v1` can return a phase error as data. The worker logs that error at warn level with
`workhorse.maintenance.phase`. The next tick retries the phase. The error does not stop `Run` or
`RunOnce`.

#### Failure settlement and panics

An ordinary handler error passes a JSON envelope and the configured retry override to `fail_v1`.
PostgreSQL then selects retry timing and attempt exhaustion. `handlerErrorEnvelope` builds that
envelope in the shape that `protocol/v1/failures.json` pins.

These end that attempt with the `lease_lost` handler outcome:

- a `stale` heartbeat;
- a rejected completion;
- a `stale` failure;
- an expiration that PostgreSQL still reports as `not_due` after the handler returned. `execute`
  retries it for 1,000 milliseconds and then logs a warning.

`Run` and `RunOnce` continue to dispatch, because lease recovery already owns the task.

`callHandler` recovers a panic into a `HandlerPanicError`. Its message is
`handler for <type> panicked: <value>`. Its `ErrorStack()` returns the stack captured at recovery.
The worker passes that error through the same `fail_v1` path and waits for the ownership supervisor.
The dispatch loop continues to run.

Other code of the caller runs on the execution goroutine, outside `callHandler`. A panic there also
becomes a `HandlerPanicError`, and the slot of the attempt returns on each path:

| Source of the panic                                  | Error text                                                          | Settlement                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `MarshalJSON` or `MarshalText` of the handler result | `result encoding for <type> panicked: <value>`                      | A result that the task cannot store: `fail_v1`, or the unwind rules of ADR 0117 |
| `WorkerOptions.RetryDelay`                           | `RetryDelay for <type> panicked: <value>; ...`                      | `fail_v1` with a nil delay                                                      |
| Other code, such as the `Error` method of an error   | `worker execution for <type> panicked outside the handler: <value>` | `failPanickedExecution` sends `fail_v1`, on the unwind window after the stop    |

`execute` recovers a panic of its body before `releaseOwnership`, so the lease still renews while
`failPanickedExecution` writes the failure. If that write fails after the stop, `Run` returns its
error (SM-2073). Each settlement write is fenced. If the attempt was
settled before the panic, PostgreSQL refuses the write of `failPanickedExecution`, and the attempt
keeps its settlement. If that write panics
again, the execution goroutine recovers the panic, and `Run` returns it as an execution error.

The stop can cancel the execution context after the handler returns, while `RetryDelay` or the
result check runs. If the handler failed or the worker refuses the result, `failAttempt` sends
`fail_v2` in the unwind window. The acknowledgement of a cancellation request that won the fence
and the reconciliation of a `stale` answer use the same window.

A panic can come while the execution holds a resource of the dispatch loop. Each recovery path
returns it:

- `writeFastCompletion` reserved slots, and its statement committed the completion and claimed the
  next tasks. If code after the statement panics, a defer settles the reservation with each claimed
  row that `decodeClaimedRows` decodes, so the loop runs those tasks and `Run` returns at a stop.
  The panic then reaches the recover of `execute`.
- The batch `dispatch` took the members out of the pending list. If code outside the batch handler
  panics before each member has its result, a defer gives each other member the result that the
  batch handler returned for it, or the panic as a `HandlerPanicError` with the error message
  `batch dispatch for <type> panicked outside the batch handler: <value>`.
- A query through a pool held a pooled connection. `pgxExecutor.Query` takes the connection from a
  `*pgxpool.Pool` itself and releases it in a defer. Thus a panic in the pgx tracer of the caller,
  which runs inside the query, does not keep the connection out of the pool.

#### Go query panics on other worker goroutines

The worker does not own its pool, so a caller can give the pool a pgx tracer or a connect hook. pgx
runs that code inside each query, also on the goroutine of `Run` and on the worker goroutines other
than the execution goroutine. A panic there used to end the process with every running handler
(SM-2010).

`recoverQueryPanic` now runs each database call of those goroutines. It turns a panic inside the
call into a `queryPanicError`. Its error text is
`a database call of the worker panicked outside Workhorse: <value>`, followed by the stack of the
panic. The goroutine then takes the path that it takes for any other database error of that call:

| Goroutine                                         | Database call                                               | Path of the error                                                                 |
| ------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `Run` at startup                                  | The compatibility check                                     | `Run` returns the startup failure.                                                |
| `Run` at startup and at the stop                  | `register_worker_v2` and `deregister_worker_v2`             | `OnRegistrationError` gets the registration error. The deregistration ignores it. |
| Completion flush of the fast tier                 | The pool wait and `complete_many_and_claim_v2`              | Each entry of the chunk gets the error as its answer. `Run` returns the error.    |
| Expiry request of the ownership supervisor        | `expire_owned_telemetry_v1`                                 | `workhorse.worker.expiration_request_failed`, and the worker asks again           |
| Heartbeat round, and the connection that it keeps | Each statement of the round, the prepare, and `BeforeClose` | The round fails and discards the connection. The acquisition loop tries again.    |
| Maintenance loop                                  | Each maintenance pass                                       | `Run` returns the error.                                                          |
| Registry loop                                     | `register_worker_v2`                                        | `OnRegistrationError` gets the error, and the next interval registers again       |
| Claim                                             | Each claim statement                                        | `Run` returns the error.                                                          |
| Notification listener                             | `LISTEN`, the wait, and `UNLISTEN`                          | The listener logs the error and connects again after its delay.                   |

The batch `dispatch` already recovers each panic and gives each member a result. The execution
goroutine keeps the recover of `execute`, which fails the attempt with a `HandlerPanicError`.
`RunOnce` runs on the goroutine of its caller, so a panic in its claim or its maintenance pass
reaches that caller.

`recoverQueryPanic` reads all frames of the panic, from the panic to its callers, also when the
stack is deep. It accepts the panic only in this case:

1. No frame is an acquire or a release of `pgxpool`. If a tracer or a hook panics during an acquire
   or a release, pgxpool can lose the connection. A worker that continues could then empty its
   pool, so the panic continues and ends the process, as before. This includes the release of the
   connection that the startup check borrows.
2. A frame of pgx comes before the first frame of this module. Code of the application reaches a
   database call of the worker only through pgx, for example as a tracer. Thus the package name of
   that code does not matter.

Any other panic continues with its stack. A defect of the worker reaches a frame of this module
first, also if it panics inside `reflect` or `strings`, or inside a value that pgx encodes. Thus it
still ends the process and the test binary that finds it. A defect that makes pgx itself panic,
such as an argument that pgx cannot handle, becomes an error of the call.

`closeAndRemove` calls the `BeforeClose` hook of the pool through `recoverCallerHook`, with no
Workhorse code between the two. `recoverCallerHook` drops a panic if its first frame of this module
is `recoverCallerHook` itself, so a panic of the hook in any package does not end the process. If
the hook calls back into Workhorse code and that code panics, the panic continues.

Only the Go worker has this recovery.
[Worker log differences](../parity.md#worker-log-differences) states why this difference stays.

### Go handler context

The handler context gives a Go handler its checkpoint, progress, timer, and child methods.

#### Checkpoints

`HandlerContext.Checkpoint(name, operation)` reads the exact `task_checkpoint` row before it runs
`operation`. It coalesces same-name calls within one activation. It calls `save_checkpoint_v2` under
the active worker and fence.

- Names contain 1 through 200 Unicode code points.
- A nil operation is rejected before any query.
- Status `stale` returns `CheckpointLeaseLostError`, which unwraps to `ErrLeaseLost`.
- Status `conflict` returns `CheckpointConflictError`.

#### Progress

Go `HandlerContext.GetProgress()` loads `task_progress` once for each activation.
`SetProgress(value)` calls `update_progress_v1` with the active worker and fence. Then it replaces
the activation cache. It returns `*TaskProgress`.

- Status `stale` returns `ProgressLeaseLostError`, which unwraps to `ErrLeaseLost`.
- Status `rate_limited` returns `ProgressRateLimitError` with `RetryAfter`.

#### Timers

Go `HandlerContext.Sleep(name, duration)` accepts whole-millisecond `time.Duration` values from 1
millisecond through 365 days. `SleepUntil(name, wakeAt)` accepts a nonzero `time.Time` no more than
365 days in the future. Both call `schedule_wait_v2`.

Status `scheduled` records an internal suspension before it returns the private sentinel error.
`Worker.execute` then releases the slot. It uses that sentinel to cancel the standard context of
the handler. It skips failure and completion, even if the handler ignores the error.

- Status `elapsed` returns nil.
- Concurrent calls with one name share one in-flight result.
- Status `stale` returns `WaitLeaseLostError`, which unwraps to `ErrLeaseLost`.
- `conflict` and `limit_exceeded` return `WaitConflictError` and `WaitLimitExceededError`.

#### Child tasks

Go `HandlerContext.RunChild(name, taskType, payload, options ...EnqueueOptions)` accepts one
optional `EnqueueOptions` value. A child name contains 1 through 200 Unicode code points.

- The method rejects idempotency, debounce, throttle, and dependencies before it calls
  `create_child_v2`.
- The default child queue is the queue of the parent task, `HandlerContext.Task.Queue`. A replay
  keeps the queue of the stored child, as [Data model: Queue of a child request with no
  queue](data-model.md#queue-of-a-child-request-with-no-queue) describes.
- Status `created` records the private child suspension and cancels the handler context.
- Status `completed` returns the retained result.
- Concurrent calls with one name share one result only when their canonical requests match.

Go `HandlerContext.RunChildren(children)` accepts at most 100 unique `ChildTaskRequest.Name` values.
It calls `create_children_v2` with mode `settled`.

- Status `created` uses the same suspension path.
- Status `completed` reads the ordered `children` array and returns `[]ChildResult` in request
  order. Each `ChildResult.Outcome` is `ChildSucceeded`, `ChildFailed`, or `ChildCanceled`.

`HandlerContext.RunChildrenAll(children)` passes mode `all_success` and returns
`[]ChildSuccessResult`. It sends a failed or canceled child up to the parent. An empty slice returns
an empty result without suspension.

`ChildLeaseLostError`, `ChildConflictError`, `ChildLimitExceededError`, and
`ChildResultLimitExceededError` map the matching protocol statuses. The result-limit error keeps
`ResultBytes` and `ResultLimitBytes`.

Go 0.1.4 removed the `Create`-prefixed name of each of these three methods. `go/CHANGELOG.md` pairs
every old Go name with its replacement.

#### Contracted children

A contracted Go child holds the current contract that `get_contract_definition_v1` returns. The
reason is that a child write has no stale-contract retry. The method validates the payload first.
It returns `TaskContractValidationError` before it writes.

PostgreSQL compares a replayed request with the accepted request, which includes the contract
stamp. Thus, on `conflict`, the context reads the `contract_version` of each existing child through
`task_child` and `get_task`. It retries once with those versions stamped. If the current contract
rejects a replayed payload, the context builds the request again under those versions before it
writes.

### Go batch handlers

`Worker.HandleBatch(taskType, options, handler)` registers the Go `BatchHandler` for one task type.

- `BatchHandlerOptions.MaxSize` accepts 1 through 100 and cannot exceed `WorkerOptions.Concurrency`.
- `BatchHandlerOptions.Linger` accepts whole millisecond durations from zero through 60 seconds.

The process-local coordinator makes each batch from one queue and task type. It then orders the
tasks in the batch by descending `ClaimedTask.Priority` and by arrival order.

The Go callback receives `[]BatchHandlerItem` and returns `[]BatchHandlerOutcome` in the same order.
Each item contains `Payload` and a `BatchHandlerContext` with `Task`, the standard cancellation
`Context`, `Checkpoint`, `GetProgress`, `SetProgress`, `GetTaskGroup`, and `AddToTaskGroup`. The
task group calls use the `HandlerContext` of that task. The batch context omits `Sleep` and
`SleepUntil`. Thus one task in the batch cannot suspend the shared invocation.

- `BatchSucceeded{Result: value}` completes one task.
- `BatchFailed{Error: err}` sends the failure of that task through its own retry budget.
- These fail every task in the batch: a panic, a wrong outcome count, a nil outcome, or `BatchFailed` with a
  nil error.

Before the callback, the Go coordinator calls `record_batch_dispatch_v1` with one generated UUID and
the ordered tasks. If the callback fails as a whole, it calls `record_batch_failure_v1` with the
same tasks. Both evidence writes are best effort.

Each ordinary Go execution path still owns the heartbeat, cancellation context, fence token,
completion, and failure settlement of its task.

### Go process signals

The Go SDK installs no process signal handlers. Applications pass a context from
`signal.NotifyContext` for `SIGINT` and `SIGTERM` to `Worker.Run`. Cancellation stops claims and
starts the configured drain.

`go/worker_process_test.go` builds `go/testdata/process-worker` as a separate executable.

- One test sends `SIGTERM` while a handler is active and verifies a zero exit after settlement.
- A second test sends `SIGKILL` and waits for the lease to expire. It then starts another executable
  and verifies one recovery on attempt two.

### Go release tests

`go/release_test.go` derives the minimum Go and pgx versions from `go/go.mod`. It derives the
PostgreSQL matrix from `support.json` and checks the connected lane against that matrix. It also
requires that the README example is identical to `go/examples/quickstart/main.go`. It then builds
every example through an external module.

Its consumer test writes a separate module with a local `replace` directive and imports
`github.com/stablemates/workhorse/go`. It commits an enqueue through `pgx.Tx`. The external module
constructs `Worker`, registers `Handle`, and settles the task through `RunOnce`.

The queue integration tests also enqueue through `*pgxpool.Pool` and `*sql.Tx` with the pgx stdlib
driver.

## Ruby SDK

The Ruby SDK contains the worker and the handler context for Ruby.

### Worker construction

Ruby `Stablemates::Workhorse::Worker.new(pool, ...)` takes a `ConnectionPool`, or any object whose
`with` yields a `PG::Connection`. It refuses a bare `PG::Connection`.

It requires an Integer pool `size` of at least 3, and raises `ArgumentError` otherwise. Thus it
also refuses a missing or non-integer `size`. It raises `ArgumentError` for the removed heartbeat
opt-out, and the error text names the removal. Every worker built on one pool shares one
`Worker::Heartbeat`. That heartbeat holds one pool connection while a worker on the pool runs or a
member remains. Each run reserves it before the worker registers, as
[Heartbeat connection](lifecycle.md#heartbeat-connection) describes. A run subscribes to
`Worker::Listener.shared(pool)` unless `polling_only` is set. A continuous run without a
subscription logs `workhorse.worker.polling_only` once, as
[Structured logs](telemetry.md#structured-logs) states.

| Option                         | Default                                                                                    | Accepts                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `concurrency`                  |                                                                                            | Integers from 1 through 100                                      |
| `lease`                        | 30 seconds                                                                                 | 0.1 through 86,400 seconds                                       |
| `heartbeat`                    | The larger of 100 milliseconds and a third of the lease                                    | Values shorter than the lease                                    |
| `poll_interval`                | Unset: 5 seconds with a listener; 250 milliseconds, doubling toward 5 seconds, without one | 0.001 through 2,147,483.647 seconds                              |
| `maintenance_interval`         | 1 second                                                                                   | 0.1 through 2,147,483.647 seconds                                |
| `maintenance_routine_interval` | 60 seconds                                                                                 | 0.1 through 2,147,483.647 seconds                                |
| `registry_interval`            | 5 seconds                                                                                  | 0.1 through 2,147,483.647 seconds                                |
| `shutdown_grace`               | 25 seconds                                                                                 | 0 through 86,400 seconds                                         |
| `retry_delay`                  | Unset                                                                                      | 0 through 2,147,483,647 ms after half-up rounding, or a callable |

The smallest supported `heartbeat` is 0.1 seconds. The worker accepts a shorter value
([Supported heartbeat interval](lifecycle.md#supported-heartbeat-interval)).

Durations are finite Numeric seconds. The worker rounds each duration to the nearest millisecond
before the range check. `register_worker_v2` takes the three interval options as PostgreSQL
`integer` milliseconds, so the worker refuses a value outside the range
([ADR 0112](../decisions/0112-define-the-poll-wait-order-and-the-worker-interval-range.md)).
The worker also refuses a `poll_interval` outside its range. `disable_registry: true` turns off registration, and the worker
then does not check `registry_interval`. A zero `shutdown_grace` sets the stop deadline
when dispatch ends. Thus the stop steps below wait for no running handler and cancel the rest at
once. The final deadline is still one unwind window later.

A `retry_delay` rounds to the nearest millisecond, half up.
A negative `retry_delay` raises `ArgumentError`, also when it rounds to 0. The worker raises at
construction for a fixed value, and before `fail_v1` for a callable result (ADR 0111). `cohorts`
splits the slots for fast-tier dispatch, as [Workers on a fast-tier queue](fast-tier.md#workers-on-a-fast-tier-queue) describes.

#### Handler threads

Handlers run on a `Concurrent::ThreadPoolExecutor` with no queue. It keeps `concurrency` threads and
allows up to two times that number. If a fast-tier completion claimed a task, that task starts while
the thread of the completing handler still returns.

The worker claims only for free slots and within `DispatchSlots#thread_room`. That room is the
executor threads that are not running and not reserved. A fused claim asks for at most that room.
Thus handovers in a row cannot get ahead of the executor, and a claimed task never waits for a
thread.

### Running and stopping

`Worker#run` blocks until `Worker#stop`. `Worker#run_once` claims and runs one batch. A handler
registered with `Worker#handle` receives the payload and a `HandlerContext`. The `HandlerContext`
holds `task` and `cancellation`.

`CancellationToken#reason` is one of `:requested`, `:deadline_exceeded`, `:execution_timeout`,
`:lease_lost`, `:suspended`, or `:shutdown`. Only the first reason stays. The worker never
interrupts a handler thread with `Thread#raise`, `Thread#kill`, or `Timeout`.

After `stop`, the worker shuts down in this order:

1. It claims nothing new.
2. It waits up to `shutdown_grace` for running handlers.
3. It cancels the rest with `:shutdown` and waits a 250 millisecond unwind window.
4. It abandons a handler that still runs after that window, with its lease. `run` raises
   `ShutdownIncompleteError`.

The `shutdown_grace` starts when dispatch ends, and sets the stop deadline. The final deadline is one
unwind window later. Every wait of the stop path ends by one of these two deadlines, and no step
starts a budget of its own:

- The waits for the in-flight claims, for the startup maintenance thread, for the listener thread,
  and for running handlers end by the stop deadline. A claim that returns after it starts no task,
  and its leases expire. The heartbeat reservation of the run stays until that claim statement
  settles, because the statement holds a claim permit.
- The draining registration statement ends by the stop deadline. The unwind window, the
  deregistration statement, and the wait of the last worker for the heartbeat connection end by the
  final deadline.
- A statement of the stop path runs on its own thread (`Worker#within`). If it does not end in time,
  the stop goes on, and that thread keeps its connection until the statement ends.

Thus the stop path takes at most `shutdown_grace` plus the unwind window.

Each registry write of a run runs on its own thread (`Worker#registry_step`): the first
registration, each periodic refresh, the draining registration, and the deregistration. Each write
waits for the write before it. Thus the deregistration runs after every registration write of the
run, and a late registration cannot recreate the row of a stopped instance. The run waits for its
first registration before it starts dispatch.

The dispatch loop starts a periodic refresh (`Worker#refresh_registration_if_due`) only when the
registry interval elapsed and no registry write still runs. Thus at most one registry statement is
in flight. The dispatch loop does not wait for the refresh. If a refresh stalls, the draining
registration and the deregistration wait for it within their deadlines. The stop path thus keeps
its bound. Before SM-1868, the dispatch loop sent each periodic refresh itself, so a refresh that
stalled delayed the start of the stop. A write takes the thread of the write before it out of a
holder before it waits. A dead Ruby thread keeps its block, so this keeps each earlier write
collectable.

The registration logs and reports a `StandardError` itself, and the deregistration ignores one. A
write thread records any other error, such as `NotImplementedError`, and does not end with it. Thus
the next write still runs. The run keeps the first recorded error and raises it at the first of
these points: after the first registration, at the next dispatch pass, or after the deregistration.
A write that has not ended by the final deadline cannot fail the run, and its error does not reach
a later run.

`deregister_worker_v2` deletes the registry row only while the row names the instance of the run
that stops. A late registration write of an ended run could still replace the row of a later run of
the same worker, and its operator pause state with it. So the next `run` or `run_once` of that
worker first waits for every stop statement of the previous run
(`Worker#await_previous_stop`). The wait uses the startup budget of the new run. If a statement still
runs when the budget ends, the run raises `WorkerStartupError` before it changes any state. A stop
during this wait ends the run at once, without an error, and the old statement keeps running.

If the token of a handler holds `:shutdown` when the handler returns, a failure charges no attempt.
This applies to each `StandardError`, also one that the application builds, and to a result that
the task cannot store. `run_handler` reads the token reason when the handler returns, and gives the
task to `release_owned_v1` instead of `fail_v1`, as it does for a task without a handler (ADR 0117).
A batch member records the token reason when the batch block returns, before
`record_batch_failure_v1`. A handler that fails before the cancellation keeps its usual settlement.
A `CancelledError(:shutdown)` that a handler raises without a stop also charges its attempt.

### Ruby handler context

Ruby `HandlerContext` in `ruby/lib/stablemates/workhorse/context.rb` also holds the durable calls.

| Call                                                                            | Behavior                                                                                                                          |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `get_checkpoint(name)`                                                          | Returns the stored `TaskCheckpoint`, or `nil` when none exists.                                                                   |
| `checkpoint(name) { ... }`                                                      | Returns the stored value, or runs the block once and saves its result through `save_checkpoint_v2`.                               |
| `set_progress(value)`                                                           | Calls `update_progress_v1` and returns the stored `TaskProgress`.                                                                 |
| `get_progress`                                                                  | Returns the latest `TaskProgress`, or `nil` before any report.                                                                    |
| `sleep(name, seconds)`                                                          | Accepts 1 millisecond through 365 days. Calls `schedule_wait_v2`.                                                                 |
| `sleep_until(name, time)`                                                       | Accepts a `Time` at most 365 days ahead. Calls `schedule_wait_v2`.                                                                |
| `wait_for_signal(name, timeout:)` and `wait_for_human(name, context, timeout:)` | Take an optional timeout from 1 millisecond through 7 days.                                                                       |
| `run_child(name, task_type, payload, **options)`                                | Takes the `Queue#enqueue` keywords less the coalescing and dependency options, and calls `create_child_v2`.                       |
| `run_children(children)` and `run_children_all(children)`                       | Take at most 100 `ChildTaskRequest` values with unique names, and call `create_children_v2` with mode `settled` or `all_success`. |

The positional task type and payload are the only source of both. `run_child`, the `options` of a
`ChildTaskRequest`, `Queue#enqueue`, and `TaskGroupBuilder#enqueue` raise `ArgumentError` for
`task_type:` or `payload:` before any statement (SM-2039). `run_child` checks its request before it
reads the queue tier, as `run_children` checks each child.

`run_children` maps each name to a `ChildOutcome`. `run_children_all` maps each name to its result.
If the child queue is omitted, it is the queue of the parent task. A replay keeps the queue of the
stored child, as [Data model: Queue of a child request with no
queue](data-model.md#queue-of-a-child-request-with-no-queue) describes.

#### Progress ordering

When progress writes overlap, the context keeps the highest `revision` that PostgreSQL acknowledged.
The order in which the writes return has no effect. A throttled report raises
`ProgressRateLimitedError`, whose `retry_after` is in seconds.

#### Argument validation

- A checkpoint or wait name is a String of 1 through 200 characters. An invalid name raises
  `ArgumentError` before the block runs and before any statement.
- Signal and human wait names contain 1 through 200 characters without surrounding whitespace.
- The human context holds at most 65,536 bytes of canonical JSONB text.
- A `timeout` other than nil must be a count of seconds. If it is not, the wait raises
  `ArgumentError` before any write.

#### Children and contracts

A contracted child holds the current contract that `get_contract_definition_v1` returns. The reason
is that a child write has no stale-contract retry. PostgreSQL compares a replayed request with the
accepted request, which includes the contract stamp. Thus, on `conflict`, the context reads the
`contract_version` of each existing child through `task_child` and `get_task`. It retries once with
those versions stamped. If the current contract rejects a replayed payload, the context builds the
request again under those versions before it writes.

With the unnamed methods, a parent holds one individual child or one child set.

- `run_child` under a second name, or after a child set, raises `LimitExceededError`.
- A child set after an individual child raises `ConflictError`.
- A child set of more than 100 children raises `LimitExceededError` before any write.
- If a joined result is over the byte limit of the set, `create_children_v2` returns
  `result_too_large`. That status raises `ChildResultLimitExceededError`.

#### Errors

| Status or condition | Error                   |
| ------------------- | ----------------------- |
| `stale`             | `LeaseLostError`        |
| `conflict`          | `ConflictError`         |
| `already_waiting`   | `AlreadyWaitingError`   |
| `limit_exceeded`    | `LimitExceededError`    |
| Undefined status    | `UnexpectedStatusError` |

Before each durable write, the context checks the token. If the token holds `:lease_lost`, it
raises `LeaseLostError`. For any other reason, it raises `CancelledError`. Reads and checkpoint
replays return without that check.

#### Concurrent calls with one name

Concurrent calls with one name share the write of the first call. The key for each kind of call is
as follows. A key that does not match raises `ConflictError`.

- A checkpoint shares by name only.
- A relative sleep shares for all durations. An absolute sleep shares only the same wake time.
- A signal wait shares by name only. Thus the timeout of the first call is used.
- A human wait shares the same context, compared as canonical JSON. The timeout of the first call is
  used.
- A child or child set shares its canonical request. A child set also shares its mode.

#### Suspension

A `scheduled` wait, a `waiting` signal or human wait, and a `created` child send
`suspended_for_wait` or `suspended_for_child` to the attempt arbiter. The context records the
release before its log call. The call always raises `HandlerContext::Suspension`, even if that log
call raises an error.

Only a winning submission cancels the token with `:suspended`. That class descends from
`Exception`. Thus a bare `rescue` does not catch it.

The fenced write already released the task. Thus the worker ends the attempt, and it does not fail
or complete the attempt. That is also true if a heartbeat found the task released and won the
arbiter first with `lease_expired`. The telemetry of the attempt then reports the suspension, not a
lost lease.

If the handler catches the suspension and returns, the worker ignores the return value. It logs
`workhorse.handler.signal_swallowed`.

### Ruby batch handlers

`Worker#handle_batch(type, max_size:, linger:, &handler)` registers a batch handler.

- `max_size` accepts integers from 1 through 100 and cannot exceed `concurrency`.
- `linger` accepts a Numeric count of seconds from 0 through 60, rounded to whole milliseconds.

#### Batch selection

Each claimed task occupies its own handler thread and slot while it waits in the type's
`BatchCoordinator`. That coordinator keeps one waiting list per queue.

- A full batch dispatches at once.
- Otherwise, the linger deadline of the first waiting task dispatches every batch ahead of that
  task, and then its own batch.
- The coordinator orders the tasks in a batch by descending `ClaimedTask#priority`. Then it orders them by the
  claim order that dispatch stamped in `admit`.

When `drain` starts, it calls `BatchCoordinator#flush!`. From then on, a waiting task stops
lingering when `Worker#batch_arrivals_complete?` finds every admitted task of its type and queue in
the coordinator. It checks again every 50 ms.

A cancel request or a lease loss can cancel the `CancellationToken` of a waiting task. Then the
coordinator removes that task from its waiting list at once. The task raises the
`CancelledError` of the token reason, and the block never gets it. If the token is cancelled before
the task arrives, the task raises that error and does not join a batch. The other waiting tasks
keep their order and their linger deadline. A task that the coordinator selected for a batch stays
in that batch, and the block reads its `cancellation`.

The rule also applies to the `:shutdown` cancellation at the end of the shutdown grace. Before that
point, the drain flush dispatches a lingering batch when all its tasks have arrived. A task that still
waits at the end of the grace leaves its batch, and the worker releases it to its queue without a
charged attempt. The block does not run it.

#### Items and outcomes

The worker calls the block as `handler.call(items)`, with one `BatchHandlerItem` for each task in
that order. Each item holds the `payload` of the task and its own `BatchHandlerContext` in
`ruby/lib/stablemates/workhorse/batch_context.rb`.

That context wraps the `HandlerContext` of the task. It exposes only `task`, `task_group`,
`cancellation`, `get_checkpoint`, `checkpoint`, `get_progress`, and `set_progress`. Each write is
fenced on the lease of that task. Each task in the batch has its own cancellation token. The
checkpoint of a task replays in each batch that a retry puts it in.

The block returns one Hash for each item, in the same order: `{status: :succeeded, result:}` or
`{status: :failed, error:}` with an `Exception`.

- A raised error, a non-Array return, a wrong count, or an invalid outcome fails every task in the batch.
- If an error outside `StandardError` is raised or returned, it fails the tasks in the batch with a
  `RuntimeError` that names it.
- Every task in the batch still settles under its own lease and fence.

#### Evidence and metrics

The coordinator records `record_batch_dispatch_v1` before the call. It records
`record_batch_failure_v1` after a whole-batch failure. A failed evidence write logs
`workhorse.handler.batch_evidence_failed`, and it never decides an outcome. Each dispatch records
the `workhorse.handler.batch.size` and `workhorse.handler.batch.linger` histograms.

### Rails integration

If `Rails.application.executor` exists, the Ruby worker runs each handler inside
`Rails.application.executor.wrap`.

If `ActiveRecord::Base` is loaded and its `connection_pool.size` is below `concurrency`, `run` logs
`workhorse.worker.active_record_pool_too_small`. If a worker has no `logger`, it writes that warning
to standard error instead.

### Ruby worker processes

Ruby `Stablemates::Workhorse.run_worker_process(worker)` traps `TERM` and `INT` around
`Worker#run`. Each trap writes its signal number to a self-pipe, and a relay thread reads it. Thus
locks and logging stay outside trap context.

- The first signal calls `Worker#stop`.
- A second signal calls `Kernel.exit!` with 128 plus its signal number.
- The process exits 0 when `run` returns.
- If `run` raises an error, the helper writes the error class and message to standard error and
  exits 1.

The helper reads the stop version of the worker before it installs the traps. Thus a signal that
arrives before the run loop starts still stops it.

Ruby `Stablemates::Workhorse.run_worker_processes(processes:, shutdown_grace: 25, &build_worker)`
forks `processes` children, from 1 through 64. Each child calls the block to build its own `Worker`
and pool. Then it runs that worker through `run_worker_process`. A child ends with `Kernel.exit!`.
Thus the `at_exit` handlers that it inherited never close the connections of the parent.

- The supervisor reaps children every 100 milliseconds.
- If a child exits while the supervisor is not stopping, the supervisor restarts it. If that child
  lived less than one second, the restart occurs after a one second delay.
- It forwards `TERM` and `INT` to every child. It forwards a second signal again. Thus the children
  exit immediately.
- If children still run `shutdown_grace` seconds after the first signal, they receive `SIGKILL`.

The method returns after every child has exited. On a platform without `Process.fork`, it raises
`NotImplementedError`.

### Active Job adapter

Ruby `ActiveJob::QueueAdapters::StablematesWorkhorseAdapter` is the Active Job adapter that
`config.active_job.queue_adapter = :stablemates_workhorse` selects.

`require "stablemates/workhorse"` registers an `ActiveSupport.on_load(:active_job)` hook that loads
the adapter. If Active Job is older than 8.1, the hook does not load the adapter, so an application
that uses only the native API still boots. The hook defines a placeholder
`StablematesWorkhorseAdapter` instead. Selecting the adapter or requiring
`stablemates/workhorse/active_job` then raises `LoadError`.

If `executor` is nil, `StablematesWorkhorseAdapter.new(executor = nil)` enqueues through
`ActiveRecordExecutor.new(ActiveRecord::Base)`. If `enqueue_after_transaction_commit` is false, an
enqueue then joins the Active Record transaction of the caller.

`enqueue_all` enqueues in atomic chunks of `MAX_ENQUEUE_BATCH_SIZE`. It sets `enqueue_error` and
skips a job whose priority it refuses. It returns how many jobs it enqueued. It first clears each
job's `enqueue_error`. Thus a job reports only the error of the current call.

#### Default and typed jobs

A job class without a task type is a default job. Its task type is `active_job`, and its payload is
`job.serialize`.

A class that includes `Stablemates::Workhorse::ActiveJob::Options` and calls
`workhorse_options task_type:` is a typed job. Its only argument must be one JSON `Hash` with String
keys. That `Hash` is the task payload. Any other argument raises `ArgumentError` before a statement
runs. A payload key such as `_aj_globalid` stays a plain key.

`workhorse_options` accepts these keys. It raises `ArgumentError` for any other key when the class
loads:

| Key               | Accepts                                                         |
| ----------------- | --------------------------------------------------------------- |
| `task_type`       | A non-empty String of at most 256 bytes other than `active_job` |
| `max_attempts`    | An Integer from 1 through 100                                   |
| `tags`            | At most 18 Strings of 1 to 100 characters                       |
| `concurrency_key` | A non-empty String, or a callable that receives the job         |

#### Enqueue mapping

- The adapter prepends the tags `active_job:<class name>` and `active_job_id:<job_id>`. If the
  class-name tag is longer than 100 characters, the adapter omits it.
- `queue_as` sets the task queue.
- `set(wait:)` and `set(wait_until:)` set `run_at`.
- A priority other than nil or an Integer from -100 through 100 raises `ActiveJob::EnqueueError`.
  Active Job records that error as `enqueue_error`.

#### Handlers

`Stablemates::Workhorse::ActiveJob.handle(worker, jobs: [])` registers the `active_job` handler and
one handler for each typed class in `jobs`. It raises `ArgumentError` for a listed class without a
task type. It also raises `ArgumentError` for two classes that declare the same task type.

The default handler calls `ActiveJob::Base.execute` with `provider_job_id` set to the task ID.

- `retry_on` enqueues a new task and completes the current task.
- `discard_on` completes the current task.
- If Active Job re-raises an exception, that exception fails the attempt under the retry policy of
  the task.

The typed handler builds the job from the payload. It sets `executions` to the attempt number
minus 1. It calls `perform_now` inside the `execute` callbacks. Its `job_id` comes from the
`active_job_id:` tag. For a task that another SDK enqueued, it is the task ID. The `retry_job` of a
typed job raises `ArgumentError`. That error fails the attempt without a second task.

`StablematesWorkhorseAdapter#stopping?` returns `Worker#stopping?` for the worker that runs the
current job. Thus an Active Job continuation stops at a step boundary and continues as a new task.

## Rust SDK

The Rust SDK is one crate. It contains the queue client, the admin client, the enqueue transport,
the worker, and an optional dashboard feature.

### Crate and executors

The Rust crate is `workhorse` in `rust/`. It requires Rust 1.89 or newer. It runs on Tokio over
`tokio-postgres` 0.7 and `deadpool-postgres` 0.14.
[ADR 0074](../decisions/0074-shape-the-rust-sdk-as-one-python-shaped-crate.md) records its shape.

The sealed `Executor` trait covers `tokio_postgres::Client`, `tokio_postgres::Transaction`,
`deadpool_postgres::Pool`, `deadpool_postgres::Object`, `deadpool_postgres::Transaction`, and a
reference to any of them.

- A `Pool` executor borrows one connection for each statement. If the caller drops a statement
  before it returns, the executor discards that connection. It does not return the connection to the
  pool in the middle of a statement.
- A transaction executor makes every call part of the transaction of the caller.
- The client never commits, rolls back, or closes what the caller owns.

The crate exports `MIN_SCHEMA_VERSION` and `MAX_SCHEMA_VERSION` from
`rust/src/sql_catalogue_generated.rs`. They are the limits of the schemas that it accepts.

### Queue

`Queue::new(executor, default_queue)` constructs the client. `Queue::connect(url, default_queue)`
opens a `tokio_postgres::Client` without TLS.

`Queue` runs `Queue::assert_compatible` before its first mutation. The check caches a refusal. It
retries after a driver error.

`Queue` exposes `enqueue`, `enqueue_many`, `cancel`, `send_signal`, `send_inbox_signal`, `complete_human_wait`, `health`,
`sync_schedules`, `sync_contracts`, `sync_concurrency_policies`, `sync_rate_limit_policies`,
`sync_budgets`, and the matching policy and budget list methods.

| Input                               | Limit                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `EnqueueOptions.max_attempts`       | Defaults to 25. Zero selects that default. Other values are 1 through 100. |
| `enqueue_many`                      | At most 1,000 requests                                                     |
| Task dependencies                   | 1 through 100 unique prerequisite task IDs                                 |
| Signal payload or human-wait result | At most 65,536 bytes of canonical JSONB text                               |

### Enqueue transport foundation

`EnqueueClient::new(default_queue)` is the enqueue-only transport foundation in
[ADR 0086](../decisions/0086-separate-rust-enqueue-preparation-from-mutable-transports.md).
It owns compatibility, preparation, validation, contracts, bounded refresh, and result ordering.
`Queue` delegates `assert_compatible`, `enqueue`, `enqueue_many`, and `sync_contracts` to that
owner.

`EnqueueTransport::query(&mut self, EnqueueQuery)` returns a `Send` future. It does not require
`Sync` or static transaction ownership. Each query exposes generated SQL, JSONB/nullable-text binds,
and required named result columns. Results use typed integers, text, text arrays, JSONB, and UUIDs.
SQL null is different from a missing column.

The core rejects wrong types, unknown outcomes, invalid reasons, missing results, and duplicate or
out-of-range ordinals. Contract mismatches use a singleton row with ordinal zero and a null task ID.
They cause at most one enqueue retry.

`Error::database(sqlstate, detail, source)` keeps structured driver diagnostics. The core maps
`P1001`, `P1003`, `P1005`, and `P1007` to existing enqueue errors without message parsing.
Unknown errors keep their diagnostics and original source. The shipped driver keeps
`Error::Postgres`. Clients must keep caches within one logical database and schema.

Adapters use the exact caller-owned connection. They never use a fallback pool connection. They
expose no transaction lifecycle operation. If a future is dropped, its Rust borrow is released, but
the server-side statement is not necessarily released. The caller controls driver cancellation and
transaction recovery.

#### SQLx enqueue transport

The optional `sqlx` feature implements `EnqueueTransport` for SQLx `Transaction<'_, Postgres>` in
`rust/src/sqlx_transport.rs`. It pins released SQLx 0.8.6 and re-exports it as `workhorse::sqlx`.
The dependency disables defaults and enables only `postgres`, `json`, `uuid`, and `runtime-tokio`.
Applications select TLS features. Workhorse selects no TLS backend. SQLx 0.9.0 requires Rust
1.94.0, which is newer than the pinned Rust 1.89 toolchain of Workhorse.
[ADR 0088](../decisions/0088-borrow-sqlx-transactions-for-rust-enqueue.md) adds to the feature list
of ADR 0074.

Call `EnqueueClient` methods with `&mut transaction`. The implementation binds `EnqueueBind::Json`
as JSONB and `EnqueueBind::Text` as nullable text. It runs `fetch_all(&mut **self)` on the exact
connection of that transaction. It decodes required columns as native nullable `i32`, `String`,
`Vec<String>`, JSON, and UUID values. SQLx type errors keep their original source. Workhorse
validates nullability and result semantics in one central location.

`PgDatabaseError::code()` and `detail()` supply the shared structured error translator. No pool,
connection acquisition, detached operation, or transaction lifecycle method is part of the
transport.

`sqlx_postgres` proves a matching backend PID and transaction ID through an enqueue trigger. It also
proves these properties: observer invisibility, joint commit/rollback, nested SQLx savepoints,
contract sync/refresh, ordered replayed batches, timestamp JSON serialization, native decoding, and
structured error parity. Compile proofs require `Send` borrowed futures. They reject overlapping use
and commit during enqueue.

If a SQLx query future is dropped, the borrow is released, but the PostgreSQL statement is not
cancelled. The caller must roll back an uncertain operation. After server cancellation, SQLSTATE
`57014` leaves the transaction aborted with `25P02` until the caller recovers it. The tests cancel
through an independent PostgreSQL observer. They recover with a caller-owned savepoint. After you
roll back contract changes, use a new client or synchronize the actual contracts again.

This feature supports enqueue only. It does not support `Queue`, `Admin`, workers, durable contexts,
or dashboard drivers. The sealed runtime executor and the deadpool/tokio-postgres worker
requirements do not change. SeaORM, Diesel, non-PostgreSQL SQLx drivers, and other SQLx versions
are outside the verified transport scope.

CI collects `sqlx_postgres` once, through the existing all-features Rust suite, on pull requests
that target main. The package check builds and runs an SQLx-enabled consumer against the unpacked
crate. Then it tests the default consumer.

### Admin

`Admin::new(executor)` and `Admin::connect(url)` expose `list_tasks`, `get_task`,
`get_task_timeline`, `list_dead_letters`, `redrive`, `redrive_many`, `get_checkpoint`,
`list_checkpoints`, `get_progress`, `get_wait`, `list_waits`, `list_signal_waits`,
`list_human_waits`, `list_workers`, `set_worker_paused`, `pause_queue`, `resume_queue`, and
`purge_queue`.

| Input                     | Default      | Accepts                                        |
| ------------------------- | ------------ | ---------------------------------------------- |
| Page limit                | 100          | 1 through 1,000                                |
| Payload view              | 16,384 bytes | 1 through 1,048,576; at most 50 redaction keys |
| `AdminAudit` `actor`      |              | 1 through 200 characters                       |
| `AdminAudit` `reason`     |              | 1 through 2000 characters                      |
| `AdminAudit` `request_id` |              | 1 through 512 UTF-8 bytes                      |

### Rust worker

`Worker::new(pool, options)` accepts a caller-owned `deadpool_postgres::Pool`. It validates
`WorkerOptions` before it returns. `WorkerOptions::default()` gives the ADR 0072 values.

| Option                         | Default                                                                                     | Accepts                                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `WorkerOptions.queues`         | `["default"]`                                                                               | Drops empty names and later duplicates; must keep one name                                                                 |
| `worker_name`                  | `nil`                                                                                       |                                                                                                                            |
| `concurrency`                  | 1                                                                                           | 1 through 100                                                                                                              |
| `lease_duration`               | 30 seconds                                                                                  | Whole milliseconds from 100 milliseconds through 24 hours                                                                  |
| `heartbeat_interval`           | The larger of 100 milliseconds and one third of the lease, truncated to a whole millisecond | Positive values shorter than the lease                                                                                     |
| `poll_interval`                | 5 seconds while the listener is connected, else 250 milliseconds, doubling toward 5 seconds | `None`, which keeps the default, or whole milliseconds from 1 through 2,147,483,647                                        |
| `maintenance_interval`         | 1 second                                                                                    | Whole milliseconds from 100 through 2,147,483,647                                                                          |
| `maintenance_routine_interval` | 60 seconds                                                                                  | Whole milliseconds from 100 through 2,147,483,647                                                                          |
| `registry_interval`            | 5 seconds                                                                                   | Whole milliseconds from 100 through 2,147,483,647                                                                          |
| `schedule_namespaces`          | Empty                                                                                       | Rejects empty names; drops later duplicates                                                                                |
| `schedule_catchup_limit`       | 100                                                                                         | 1 through 10,000                                                                                                           |
| `shutdown_grace_period`        | 25 seconds                                                                                  | Whole milliseconds from 1 through 86,400,000; zero is refused                                                              |
| `retry_delay`                  |                                                                                             | Overrides one failed attempt's delay: 0 through 2,147,483,647 ms after half-up rounding; `None` keeps the persisted policy |

The smallest supported `heartbeat_interval` is 100 milliseconds. The worker accepts a shorter value
([Supported heartbeat interval](lifecycle.md#supported-heartbeat-interval)).

`disable_registry` turns off registration, and `registry_interval` keeps its check.
`register_worker_v2` takes the three interval options as PostgreSQL `integer` milliseconds, and its
check refuses a value below 100, so `Worker::new` refuses a value outside the range
([ADR 0112](../decisions/0112-define-the-poll-wait-order-and-the-worker-interval-range.md)).
`Worker::new` refuses a zero `shutdown_grace_period` with `Error::InvalidArgument`. It also refuses
a grace above 86,400,000 milliseconds (one day), the limit that Ruby, the JVM, and .NET use. Thus
the run cannot overflow its deadline arithmetic. `Worker::new` refuses a `poll_interval` outside
its range, so the wait cannot overflow its jitter or its deadline arithmetic.

The worker expects a listener only when all of these conditions are true:

- `listen_config` is set;
- `polling_only` is false.

`Worker::new` rejects a pool whose maximum size is below 3. The reason is that heartbeats reserve
one connection in addition to one claim and one settlement. No option disables this reservation.

#### Failed maintenance pass

A maintenance pass of `Worker::run` fails when `tick_v1`, the schedule pass, or
`run_maintenance_v1` returns an error. A phase error that a row of `tick_v1` reports does not fail
the pass. A failed pass ends the run, also the first pass at startup
([ADR 0078](../decisions/0078-start-a-long-running-workers-first-claim-beside-its-startup-maintenance-pass.md),
rule 4). Before SM-2008, the Rust worker logged `maintenance failed` and continued.

1. The maintenance loop logs `maintenance failed; the worker stops` at the error level, keeps the
   error, and makes no more passes.
2. The run stops its claims, as for a shutdown. The grace period starts.
3. The run drains the tasks in flight. A handler that ends within the grace period settles its
   task. A handler that is still running when grace ends sees `CancelReason::Shutdown`, as in a
   shutdown.
4. `run` returns `Error::ShutdownIncomplete` if it abandoned a task. Otherwise it returns the error
   of the pass. That error comes before the first error of a task execution, which the run then
   logs.

`run_once` returns the error of its pass, as before. A supervisor must start a worker again after
`run` returns an error.

#### Heartbeat fencing

Before the Rust worker calls `heartbeat_many_v2`, it records the task ID and fence token of each
heartbeat member. `Inner::deliver_heartbeats` in `rust/src/worker/heartbeat.rs` applies a result
only while the registered member still has that fence token.

A parent can suspend and resume under a new fence while the old round is in flight. The old result
cannot renew or cancel that new claim.

#### Expiration

`Inner::execute` in `rust/src/worker/execute.rs` cancels the handler token for an expiry only after
PostgreSQL confirms it. Thus a worker clock that runs ahead cannot end the attempt early.

1. At the earlier of `deadline_at` and `attempt_timeout_at` on the worker clock, `execute` sends
   one `expire_owned_telemetry_v1` request. The handler, the heartbeats, and the lease watchdog
   continue while it runs.
2. `deadline_exceeded` cancels the token with `CancelReason::DeadlineExceeded`, and
   `timeout_exceeded` with `CancelReason::ExecutionTimeout`. `execute` then records the outcome and
   does not repeat the fenced transition.
3. `cancel_requested` cancels it with `CancelReason::Requested` and settles through
   `acknowledge_cancel_v1`. `stale` cancels it with `CancelReason::LeaseLost`.
4. `not_due`, or a failed request, leaves the handler running under its renewed lease. `execute`
   asks again after a backoff that starts at 5 milliseconds and doubles up to 1,000 milliseconds.

A `stale` heartbeat answer can come from the expiry of the attempt itself. Thus, while a request is
in flight, a `stale` heartbeat answer only stops the heartbeats. The expiry answer selects the
reason. If that answer does not decide the attempt, the token gets `CancelReason::LeaseLost`. A
handler that returns while a request is in flight waits for its answer, unless the attempt has
already lost its lease. Renewals continue during that wait, and the lease watchdog bounds it.

#### Handlers and batches

`Worker::handle` registers a typed handler for one task type. It replaces any earlier handler. If a
payload fails to decode, it fails the attempt through the retry policy of the task.

`Worker::handle_batch` takes `BatchOptions`.

- Its `max_size` accepts 1 through 100 and must not be more than the concurrency of the worker.
- Its `linger` accepts whole milliseconds from zero through 60 seconds.
- Both methods panic on an empty task type. `handle_batch` panics on invalid options.

A batch can become full, or its linger time can end. The task whose arrival causes this runs the
callback inside its own execution, as Go does. That task keeps its slot until the callback
returns, even when the task is cancelled. The shutdown drain counts it in the same way.

A task that waits for its batch holds a `Registration` guard in `rust/src/worker/batch.rs`. If the
execution is dropped, for example when `run` or `run_once` is dropped, the guard is dropped. That
removes the task from its queue immediately. The worker keeps its batch coordinator. Thus a later
batch on the same worker never receives the abandoned task. If a callback already took the task
of a guard, the guard finds nothing to remove.

A batch coordinator holds only a weak reference to its worker. Thus, if the last `Worker` handle is
dropped, the worker, its handlers, and all values that they captured are freed. If a batch
dispatches after that, it rejects each task in the batch with `BatchAbandoned` and does not call the handler.

#### Panics

The worker calls each handler and batch callback inside the future on which it catches unwinds.
Thus a panic before the callback returns its future is caught in the same way as a panic while
that future is polled.

A caught panic fails the attempt with `HandlerPanic` and one of these messages:

- `handler for <type> panicked: <detail>`;
- `batch handler for <type> panicked: <detail>`, for every task in a batch.

A batch panic also calls `record_batch_failure_v1`.

`Worker::run(shutdown)` and `Worker::run_once` share one execution permit.

#### Shutdown

When `shutdown` resolves, `Worker::run` stops claims and drains within `shutdown_grace_period`. The
deadline is set when `dispatch` in `rust/src/worker/dispatch.rs` observes `shutdown`. Claims still
in flight, the draining `register_worker_v2` refresh, and running handlers all use time from it.

- Plain claims and fused claims settle together.
- If a claim is still pending at the deadline, the worker drops it. Any task that it claimed stays
  leased until lease recovery reclaims it.
- Tasks from claims that returned in time still run, even when another claim stalls.
- Handlers that still run when the grace period ends see `CancelReason::Shutdown`. They get 250
  milliseconds to unwind. If a handler returns an error after that cancellation, it charges no
  attempt. The worker gives its task to `release_owned_v1`. A value that the task cannot store,
  such as a value above `result_max_bytes` or a value that its result contract refuses, also goes
  to `release_owned_v1` (ADR 0117). The worker reads the reason when the handler returns, and a
  batch member records it when the batch callback returns. A handler panic still fails the attempt.
  A handler that returns a value that the task can store still completes.
- `run` abandons the handlers that still run after that window and returns
  `Error::ShutdownIncomplete`. Their leases expire, and lease recovery reclaims the tasks.

#### Cleanup window

These steps share a cleanup window: the stop of the registry loop and the listener, then
`deregister_worker_v2` and the release of the reserved heartbeat connection. That window ends 1
second after the later of the deadline and the end of the drain.

- At that point, `run` aborts a loop that still runs. It logs a deregistration that has not
  returned.
- If one of these limits stops a statement, the statement discards its pooled connection. A claim
  that the deadline drops also discards its connection.
- When the worker aborts the listener, it also aborts the task that drives its connection. Thus that
  connection closes.
- If a heartbeat round still holds the reserved connection, it releases it when the round ends.
- The registry row then ages out through `prune_worker_registry_v1`.

#### Notifications and process signals

The notification listener reconnects after an exponential delay from 100 milliseconds through 5
seconds, with ±10% jitter on each delay. On clean shutdown, it gives `UNLISTEN` 1 second.

`run_worker_process(&worker)` in `rust/src/worker/process.rs` installs `SIGINT` and `SIGTERM`
handlers. On other platforms, it waits for Ctrl-C. It passes that signal as the shutdown future. It
never exits the process. Thus the caller chooses the exit code.

### Rust handler context

`HandlerContext` in `rust/src/context.rs`, `rust/src/waits.rs`, and `rust/src/children.rs` gives
each handler its durable calls over the pool of the worker. Every checkpoint, wait, and child name
contains 1 through 200 characters.

| Call                                                | Behavior                                                                                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checkpoint(name, op)`                              | Returns the stored value, or runs `op` once and saves its result.                                                                                       |
| `set_progress`                                      | Replaces the latest progress. A throttled report returns `Error::ProgressRateLimited` with its retry delay.                                             |
| `get_progress`                                      | Returns `None` before any report.                                                                                                                       |
| `sleep`                                             | Accepts whole milliseconds from 1 millisecond through 365 days.                                                                                         |
| `sleep_until`                                       | Accepts a wake time at most 365 days ahead.                                                                                                             |
| `wait_for_signal` and `wait_for_human`              | Take an optional timeout of whole milliseconds from 1 millisecond through 7 days. The human context holds at most 65,536 bytes of canonical JSONB text. |
| `run_child`, `run_children`, and `run_children_all` | Accept at most 100 children with unique names.                                                                                                          |

`run_children` maps each name to a `ChildOutcome`. `run_children_all` fails unless every child
succeeds.

#### Contracted children

A contracted child holds the current contract that `get_contract_definition_v1` returns. The reason
is that a child write has no stale-contract retry. The context validates each child payload first.
It returns `Error::ContractValidation` before any write.

PostgreSQL compares a replayed request with the accepted request, which includes the contract
stamp. Thus, on `conflict`, the context reads the `contract_version` of each existing child through
`task_child` and `get_task`. It retries once with those versions stamped. If the current contract
rejects a replayed payload, the context builds the request again under those versions before it
writes.

#### Errors and suspension

- An oversized child result returns `Error::ChildResultLimitExceeded`.
- A refused durable call returns `Error::Conflict`, `Error::LimitExceeded`, `Error::AlreadyWaiting`,
  or `Error::LeaseLost`.
- A suspending call returns `Error::Suspended`. PostgreSQL has already settled that task. Thus the
  worker ignores the return value of the handler.

### Dashboard feature

The `dashboard` feature adds `rust/src/dashboard/`. `dashboard::handler(DashboardOptions)` returns a
`tower::Service` over a caller-owned executor. `dashboard::authorize` adapts an async closure that
returns an `Authorization`.

### Rust examples

- `rust/examples/` holds the runnable quickstart, transaction, dedicated-worker, and orchestration
  programs.
- `rust/examples/docs.rs` holds the `// docs:start` regions the site embeds.
- `rust/examples/landing.rs` holds the `landing-*` regions behind the Rust tabs of the landing page.
- `rust/examples/agent_playbook.rs` is the whole-file region behind the agent playbook.
- `rust/examples/sqlx_transaction.rs` owns the `sqlx-transaction` region. It requires the `sqlx`
  feature.

`pnpm rust:clippy` compiles every example with `--all-targets`.

`site/scripts/check-language-examples.ts` requires two things. Each Rust fence in
`site/content/docs/` and `docs/guides/`, and each Rust snippet in `site/lib/landing-snippets.ts`,
must equal one region. Every region must back at least one of them.

## JVM SDK

The JVM SDK has three artifacts from one Gradle build under `jvm/`, as
[ADR 0103](../decisions/0103-shape-the-jvm-sdk-as-a-java-core-with-kotlin-and-spring-boot-modules.md)
decides. Each artifact uses the group `run.workhorse` and the train version.

| Artifact                        | Package                | Contents                                                          |
| ------------------------------- | ---------------------- | ----------------------------------------------------------------- |
| `workhorse`                     | `run.workhorse`        | `Queue`, `Admin`, `Worker`, `WorkerProcess`, the dashboard filter |
| `workhorse-kotlin`              | `run.workhorse.kotlin` | Suspend handlers, suspend wrappers, and the worker DSL            |
| `workhorse-spring-boot-starter` | `run.workhorse.spring` | Auto-configuration, transactions, lifecycle, and health           |

The core is the named Java module `run.workhorse`. Every package is `@NullMarked`. The
module does not export `run.workhorse.internal`, which holds the generated
`SqlCatalogue`, the default codec, the contract validator, the heartbeat, and the listener. Each
Workhorse exception extends the unchecked `WorkhorseException`, a `RuntimeException`. An invalid
argument throws the standard `IllegalArgumentException` instead. The `Queue`, `Admin`, and
`Worker` constructors throw `IllegalStateException` when PgJDBC is older than 42.7.15.

The core parses JSON text with its own strict parser, `run.workhorse.internal.Json`. The parser
refuses a number token with more than 131,072 characters after an optional minus sign, with
`IllegalArgumentException`. PostgreSQL `jsonb` stores at most 131,072 digits before the decimal
point, so this limit refuses no integer that a stored value can hold. The limit exists because the
time to read an integer grows with the square of its number of digits.

### JVM connection sources

`Queue` and `Admin` take a `ConnectionSource`. It has two methods, `acquire()` and
`release(connection, transactional)`. Each method of `Queue` and `Admin` has two forms.

- **The caller form** takes a `java.sql.Connection` first. The SDK runs on that connection in the
  transaction of the caller. It only reads `getAutoCommit()`. It never begins, commits, rolls back,
  or closes, and it changes no session state. It does not refuse a connection with autocommit on:
  the call then runs in autocommit, and each statement commits at once (ADR 0103).
- **The source form** omits the connection. The SDK calls `acquire()`, runs the call, and calls
  `release(connection, transactional)`, also after a failure. `transactional` is true when the
  connection had autocommit off.

`ConnectionSource.of(DataSource)` runs each call in autocommit. If the pool gives a connection with
autocommit off, it turns autocommit on for the call. Its `release` restores the earlier value, and
then closes the connection. If `getAutoCommit()` or `setAutoCommit(true)` throws in `acquire`, also
an `Error`, the source closes the connection and throws the original failure. A failure of that
close is a suppressed exception of the original failure.

Each `Queue` and each `Admin` instance caches its compatibility check once for its source, and once
for each caller `Connection`. It caches a refusal, but not a driver error. The check runs after
argument validation, before the first statement of a call. `assertCompatible()` and
`assertCompatible(Connection)` run it at once.

| Condition                                                            | `CompatibilityException.Code`                          |
| -------------------------------------------------------------------- | ------------------------------------------------------ |
| SQLSTATE `42P01` or `3F000`                                          | `SCHEMA_NOT_INSTALLED`                                 |
| Schema version below the floor                                       | `SCHEMA_TOO_OLD`                                       |
| Client protocol below or above the protocols it speaks               | `CLIENT_PROTOCOL_TOO_OLD` or `CLIENT_PROTOCOL_TOO_NEW` |
| The schema serves no protocol of the client, and the client is older | `SCHEMA_TOO_NEW`                                       |
| The schema serves no protocol of the client otherwise                | `SCHEMA_TOO_OLD`                                       |

The exception text is `workhorse compatibility check refused: ` and the code in lowercase with
hyphens, such as `schema-too-old`.

### JVM queue

`new Queue(ConnectionSource)` and `new Queue(ConnectionSource, QueueOptions)` build a queue. Its
methods are `enqueue`, `enqueueMany`, `cancel`, `sendSignal`, `sendInboxSignal`, `completeHumanWait`, `health`, the
task group calls, the `sync` calls, and the `list` calls for policies and budgets.
`completeHumanWait(taskId, name, result, idempotencyKey, requestedBy)` throws
`HumanWaitIdempotencyConflictException` for a changed request under a stored key.
`QueueOptions` holds `defaultQueue`, default `"default"`, `codec`, default `JsonCodec.standard()`,
and `telemetry`, default `WorkhorseTelemetry.global()`.

`EnqueueOptions.builder()` builds the options of one enqueue. `EnqueueOptions.defaults()` has none
set. `EnqueueOptions` and `ScheduledTask` copy `retryPolicy`, with each nested map and list, into an
unmodifiable map. Thus a later change to the caller's map changes no later enqueue.

If the `ConnectionSource` throws from `release` after a call succeeded, the call still returns its
result. The queue and `Admin` log the error at `WARNING` as `workhorse.connection.release_failed`.
A release error after a failed call is a suppressed exception of that failure. An unknown
non-replaceable reason in an enqueue answer throws `UnexpectedStatusException`.

| Option                     | Accepts                                                                         |
| -------------------------- | ------------------------------------------------------------------------------- |
| `queue`                    | At most 256 UTF-8 bytes. `null` is the default queue.                           |
| `priority`                 | -100 through 100. The default is 0.                                             |
| `runAt`                    | An `Instant`. A request without it runs now.                                    |
| `deadline`                 | An `Instant`, truncated to milliseconds.                                        |
| `executionTimeout`         | 0, or a `Duration` that rounds to 1 through 31,536,000,000 ms. 0 sets none.     |
| `maxAttempts`              | 1 through 100. `null` or 0 is 25.                                               |
| `concurrencyKey`, `budget` | At most 256 UTF-8 bytes each.                                                   |
| `tags`                     | At most 20 tags of 1 through 100 characters.                                    |
| `idempotency`              | An `Idempotency(key, scope, ttl)`. The key holds 1 through 512 UTF-8 bytes.     |
| `idempotency.ttl`          | 0, or a `Duration` that rounds to 1 through 31,536,000,000 ms. 0 is one day.    |
| `debounce`, `throttle`     | A key of 1 through 512 UTF-8 bytes and a window of 1 through 31,536,000,000 ms. |
| `dependencies`             | 1 through 100 unique prerequisite task IDs.                                     |

A request takes at most one of idempotency, debounce, and throttle. Debounce takes no `runAt`.
Debounce and throttle take no dependencies. An invalid option throws `IllegalArgumentException`
before any statement.

`enqueueMany` takes at most 1,000 requests. An empty list returns an empty list and runs no
statement. `enqueue` returns an `EnqueueResult(taskId, outcome, reason)`. `outcome` is an
`EnqueueOutcome`: `ACCEPTED`, `REPLAYED`, `REPLACED`, `NON_REPLACEABLE`, or `COALESCED`. `reason`
is set only for `NON_REPLACEABLE`: `INCOMPATIBLE_KEY_MODE`, `NOT_PENDING`, or
`WINDOW_ELAPSED_PENDING`.

`Queue.taskGroup(callbacks, Consumer<TaskGroupBuilder>)` creates, adds, and seals a group in one
statement. A `TaskGroupBuilder` holds at most 100,000 tasks. `TaskGroupCallbacks(onFinish,
onSuccess, onFailure)` holds three nullable `EnqueueRequest` callbacks. A callback takes no
idempotency, debounce, or throttle. `addToTaskGroup` takes at most 1,000 requests.

`Queue.health()` calls `queue_health_v1` with a rejection window of one day. It returns
`QueueHealth(Map<String, Object> snapshot)`, which holds the snapshot keys as PostgreSQL returns
them.

`syncSchedules`, `syncConcurrencyPolicies`, `syncRateLimitPolicies`, and `syncBudgets` take a
namespace, the definitions, and an optional `prune`. The overload without `prune` prunes.
`syncContracts(Map<String, TaskTypeContracts>)` synchronizes payload contracts by task type. On a
`contract_mismatch` outcome, an enqueue reloads the contracts of the named types and runs the
statement one more time. If the second run also mismatches, it throws
`ContractPolicyChangedException`.

The SDK maps an `SQLException` to a `WorkhorseException` by SQLSTATE.

| SQLSTATE             | Exception                                                          |
| -------------------- | ------------------------------------------------------------------ |
| `P1001`              | `EnqueueIdempotencyConflictException`                              |
| `P1002`              | `RedriveIdempotencyConflictException`                              |
| `P1003`              | `DependencyCycleException`                                         |
| `P1005`              | `DependencyLimitExceededException`                                 |
| `P1006`              | `PurgeIdempotencyConflictException`                                |
| `P1007`              | `FastTierUnsupportedException`                                     |
| `P1008`              | `TaskGroupClosedException`                                         |
| `P1009`              | `TaskGroupLimitExceededException`                                  |
| `P1010`              | `TaskGroupMembershipConflictException`                             |
| `0A000` from a claim | `IsolationLevelException`, which names the isolation level         |
| Any other            | `DatabaseException`, with the SQLSTATE and the original as `cause` |

The exceptions for `P1001`, `P1002`, `P1003`, `P1005`, `P1006`, `P1008`, `P1009`, and `P1010` extend
`DiagnosedException`. Its `details()` holds the decoded JSON `DETAIL`.
`FastTierUnsupportedException` for `P1007` gives `queue()`, `feature()`, and `ordinal()` instead.

### JVM admin

`new Admin(ConnectionSource)` builds the operator client. A read of one item returns an
`Optional`.

| Kind     | Methods                                                                                                     |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| Reads    | `listTasks`, `getTask`, `getTaskTimeline`, `listDeadLetters`, `getCheckpoint`, `listCheckpoints`            |
| Reads    | `getProgress`, `getWait`, `listWaits`, `listSignalWaits`, `listHumanWaits`, `listWorkers`, task group reads |
| Controls | `redrive`, `redriveMany`, `setWorkerPaused`, `pauseQueue`, `resumeQueue`, `purgeQueue`                      |
| Controls | `cancelTaskGroup`, `repairTaskGroupDrift`                                                                   |

Each control takes an `AdminAudit(actor, reason, requestId)`. If a field is not valid, `Admin`
throws `IllegalArgumentException` before any statement.

| `AdminAudit` field | Accepts                     |
| ------------------ | --------------------------- |
| `actor`            | 1 through 200 code points   |
| `reason`           | 1 through 2,000 code points |
| `requestId`        | 1 through 512 UTF-8 bytes   |

| Read                                         | Default limit | Accepted limit   |
| -------------------------------------------- | ------------- | ---------------- |
| `listTasks`, `getTaskTimeline`               | 100           | 1 through 1,000  |
| `listDeadLetters`, `redriveMany`             | 100           | 1 through 1,000  |
| `listSignalWaits`, `listHumanWaits`          | 100           | 1 through 1,000  |
| `listTaskGroupMembers`                       | 100           | 1 through 1,000  |
| `listTaskGroupEvents`                        | 1,000         | 1 through 1,000  |
| `listTaskGroupDrift`, `repairTaskGroupDrift` | 1,000         | 1 through 10,000 |

`Admin` has no `health` method, because `Queue.health` reads the same snapshot.

### JVM worker

`Worker.builder(DataSource)` returns a `Worker.Builder`. `build()` throws
`IllegalArgumentException` for an invalid option. Durations round to whole milliseconds.

| Option                       | Default                                                                                                                                      | Accepts                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `queues`                     | `default`                                                                                                                                    | Non-empty names                                                                |
| `concurrency`                | 1                                                                                                                                            | 1 through 100                                                                  |
| `lease`                      | 30 seconds                                                                                                                                   | 100 milliseconds through 1 day                                                 |
| `heartbeat`                  | The larger of 100 milliseconds and a third of the lease                                                                                      | 1 millisecond through `Integer.MAX_VALUE` milliseconds, shorter than the lease |
| `pollInterval`               | 5 seconds with a listener; 250 milliseconds, doubling toward 5 seconds, without one                                                          | 1 millisecond through `Integer.MAX_VALUE` milliseconds                         |
| `maintenanceInterval`        | 1 second                                                                                                                                     | 100 milliseconds through `Integer.MAX_VALUE` milliseconds                      |
| `maintenanceRoutineInterval` | 60 seconds                                                                                                                                   | 100 milliseconds through `Integer.MAX_VALUE` milliseconds                      |
| `registryInterval`           | 5 seconds                                                                                                                                    | 100 milliseconds through `Integer.MAX_VALUE` milliseconds                      |
| `scheduleCatchupLimit`       | 100                                                                                                                                          | 1 through 10,000                                                               |
| `shutdownGrace`              | 25 seconds                                                                                                                                   | 0 through 1 day                                                                |
| `cohorts`                    | 1 when `concurrency` is below 8; otherwise `concurrency` divided by 8, rounded up, from 2 through 8, then capped by a declared `poolMaxSize` | 1 through `concurrency`                                                        |

The smallest supported `heartbeat` is 100 milliseconds. The worker accepts a shorter value
([Supported heartbeat interval](lifecycle.md#supported-heartbeat-interval)).

`disableRegistry(true)` turns off the worker registry. `pollingOnly(true)` opens no listener. `retryDelay` takes a
`RetryDelay` that returns a delay of 0 through 2,147,483,647 milliseconds, or `null` for the
persisted policy. The worker rounds the delay to the nearest millisecond, half up. A negative delay,
or one that rounds above the limit, throws `IllegalArgumentException` before `fail_v1` (ADR 0111). A `DataSource` reports no pool size, so only a declared `poolMaxSize` caps the
default cohorts ([JVM worker](fast-tier.md#jvm-worker)). The worker refuses to start only when its startup steps do not end within the
startup budget ([JVM connections](#jvm-connections)).

`handle(taskType, payloadClass, handler)` and `handle(TaskHandler)` register a handler. A second
registration of a task type replaces the first. The worker releases a claimed task that has no
handler through `release_owned_v1`, and it logs `workhorse.handler.missing`.

#### JVM handler threads

Each claimed task runs on its own virtual thread, named `workhorse-handler-<taskId>`. With
`executor(ExecutorService)`, the worker submits each handler to that executor instead, and never
shuts the executor down. Slot accounting under a lock bounds the claimed tasks to `concurrency`.
Each claim runs on its own virtual thread.

The heartbeat thread and the listener thread are daemon platform threads. Thus a full carrier pool
cannot delay a lease renewal. `start()` runs the worker loop on a non-daemon platform thread named
`workhorse-worker-<workerId>`.

#### JVM connections

Workers built on one `DataSource` object share one listener, `Listener.shared(dataSource)`. The key
is the object itself, by reference identity, never by `equals`, so a wrapper of a pool is a key of
its own. The listener holds one connection from the `DataSource` while the `run` or `start` of any
of these workers runs. A worker under `pollingOnly(true)` or `runOnce` does not subscribe to it.
A `DataSource` reports no size, and the worker never probes it. `build()` refuses a declared
`poolMaxSize` below 3 with `IllegalArgumentException`. The worker trusts the declared size. Without
a declared size, the readiness check at the start of each run is the only check. A
notification wakes each worker whose queues it names, and `*` wakes every worker. A callback that
throws does not stop the wakes of another worker. After a listener failure, the listener calls the
`onNotificationError` of each worker and reconnects with a backoff of 100 milliseconds through 5
seconds, with ±10% jitter on each delay. It wakes every worker when it listens again, and the
workers poll in the meantime. When the last worker stops, the listener gives its connection back to
the pool.

Workers built on one `DataSource` object share one dedicated heartbeat connection, with the same
identity key. The registry holds each `DataSource` and each shared listener or heartbeat through a
weak reference, so it keeps no pool alive. The heartbeat holds its connection while any worker runs
or any attempt runs. It gets the connection, and each replacement, on one checkout thread at a time,
so the timeout of the pool does not apply to a wait. For example, HikariCP waits 30 seconds by
default.

- **Start.** The startup budget is the larger of `heartbeat` and 5 seconds. The 5 second floor is a
  design choice. The reservation and the readiness check share this one budget. In order:
  1. The worker reserves the heartbeat connection.
  2. The worker subscribes to the shared listener. It waits until the listener holds its
     connection or listens, for at most the time that the budget has left. A `LISTEN` that is still
     in flight does not hold the start. This wait does not count against the budget, so the
     readiness check still has the time that was left before it.
  3. The worker borrows one ordinary connection, runs the compatibility query, and returns the
     connection at once. This is the readiness check.

  Thus a stalled listener does not use the time of the readiness check, and a pool of 2 still fails
  the check, because the listener holds the second connection. If the reservation and the readiness
  check together do not finish within the budget, the run throws `WorkhorseException`. Its text
  names the `DataSource`, the budget, the size rule, and the declared `poolMaxSize` or that none is
  declared. The budget is at least 3 connections: the listener, the heartbeat, and one statement. A
  worker that does not listen needs at least 2. The listener is best effort. If it does not listen
  when its wait ends, the worker polls, and the listener keeps trying. A run with a subscription
  logs no `workhorse.worker.polling_only`; only a run without one logs it. The readiness check proves only the headroom at that moment. It does not
  prove later availability, or the total budget of one physical pool across wrappers. As for the
  other steps before the claims, a stop ends each wait when the stop deadline passes, and a stopping
  worker ends its run without the error.

- **Rounds.** A round waits for a checkout only inside its round bound, 7.5 seconds by default. The
  shorter deadlines of a busy retry do not change. If no connection arrives by then, the round
  fails, and the lease watchdog bounds the loss. A failed renewal on a connection that stays open
  keeps the connection, because its rollback ended the transaction. A closed or aborted connection
  is discarded, and its replacement checkout starts at once. A round that gets the replacement
  during its bound sends nothing on it, because the wait used part of the bound. A regular round then
  runs at once on the replacement, with a full bound, also when the lease with the shortest interval
  left during the wait. The round schedule continues from that round.
- **Recovery.** A failed checkout runs again after a backoff that starts at 100 milliseconds,
  doubles, and stops at the shortest heartbeat interval of the workers and attempts. Recovery runs
  also while no attempt runs. The checkout thread owns each connection that it gets, from the
  checkout until the pool has it back. It installs the connection, or gives it back to the pool
  when no worker and no attempt needs it. When the heartbeat lets the installed connection go, the
  checkout thread gives it back, and checks out the next one only after that return ends. Thus
  waits that time out do not add checkouts or threads, and a new reservation waits for a late
  return within its startup budget. In the same way, the shared listener keeps one pending checkout
  across its restarts, and gives a connection that arrives with no subscriber back to the pool. That
  checkout keeps its place until the return ends, so a new subscriber's listener waits for it and
  does not start a second checkout. A worker reuses a readiness check
  that still waits for the pool.
- **Claims.** While the heartbeat holds no connection, the worker starts no claim of any kind. Each
  run has its own claim gate. The gate is open while the run's own reservation holds a usable
  connection. The gate closes when the run ends, or when the stop abandons the run's claims. Thus a
  claim or a completion that outlives its run never claims with the reservation of a later run.
  The worker reads the gate when it plans a claim. It reads the gate again on the borrowed
  connection just before each attempt goes out, a resend after a deadlock too. So a claim that
  waited for the pool, or a completion that waited behind another batch, sends no claim after the
  heartbeat lost its connection. A statement that passes the gate holds a claim permit of its run
  until it settles. A fast-tier completion still sends its fused statement, with a claim limit of 0, so
  it settles its task and claims nothing. Its reserved slots go back, and the queue does not count
  as empty. A failed renewal or a round that a row lock holds does not close this
  gate. The installed replacement wakes the dispatch loop at once, so claims do not wait for a poll.
  Running attempts continue under their lease watchdogs, and maintenance continues. A pass of
  `runOnce` ends while the gate is closed, so it does not wait for the database.

[Task lifecycle: Heartbeat schedule](lifecycle.md#heartbeat-schedule) states the schedule. Every
other statement borrows a connection for its own duration.

If a claim fails with SQLSTATE `0A000` because the connection does not use read committed
isolation, the worker logs `workhorse.worker.claim_isolation`. It treats the claim as empty, and the
run continues.

#### JVM running and stopping

- `run()` claims until `stop()`, and then drains.
- `runOnce()` claims until a claim returns no task with a handler, and then drains. It opens no
  listener, and it runs a maintenance pass before it claims when the maintenance interval elapsed.
  It returns `true` only when it claimed a task whose type has a handler.
- `start()` runs the loop on its own thread and returns at once. `close()` calls `stop()`, waits for
  the drain, and throws a failure of the `start` loop. If that loop ends with an error and no
  `stop()` came first, the worker writes the error at once, as `workhorse.worker.run_failed` with
  its `error.type` only. The record takes the route of each worker record: a `Worker.Builder.logger`
  gets it at `ERROR`, and OpenTelemetry or standard output gets it at warn. The record has no error
  text and no stack trace, because they can hold application data. `close()` does not log it again.
  The thread of `start()` ends only after the record is written.
- `isRunning()` returns `true` from `start` until its thread ends, and while `run` or `runOnce`
  runs, including the drain.
- `pause()` and `resume()` change a local pause. `isPaused()` is also true while an operator pause
  holds. The worker reads the operator pause from `register_worker_v2` at each registry refresh.
  Each run starts with no operator pause and no registration. A registry response applies only to
  the run that sent it, so a late response of an ended run does not change a later run.

The worker registers with `sdk_language` `java`, for Java and Kotlin alike. It reads `sdk_version`
from the resource `run/workhorse/version.properties` in its jar, which the build writes with the
train version. If that resource is absent or empty, `sdk_version` is `null`. The registry refresh
interval defaults to 5 seconds. A maintenance failure
ends the run, and `run` throws it. This includes an `Error` from the pass. A registration failure only logs
`workhorse.worker.registration_failed` and calls `onRegistrationError`.

After `stop()`, the worker shuts down in this order:

1. It claims nothing new. It runs the tasks of claims already in flight. It waits for those claims
   until the shutdown deadline, and for at least the unwind window. A claim that returns after
   this wait does not run its tasks. This applies to an ordinary claim and to the fused claim of a
   completion. Their leases expire, and recovery returns the tasks to the queue.
2. It gives up its listener subscription. The shared listener gives its connection back to the pool
   when the last worker on the `DataSource` leaves.
3. It waits up to `shutdownGrace` for running handlers.
4. It cancels the rest with `SHUTDOWN`. Then it calls `Thread.interrupt()` on their threads. Each
   token is cancelled before any thread gets the interrupt. The interrupt waits while the worker's
   own statement runs on that thread. A child request also defers it while it gets a connection,
   reads a payload contract, and gives the connection back.
5. It waits the 250 millisecond unwind window.
6. It abandons a handler that still runs after that window, and stops renewing its lease. A task
   that the caller's `executor` never started goes back to its queue through `release_owned_v1`,
   which charges no attempt. That task does not count as an abandoned handler. If a release fails,
   the worker logs `workhorse.task.release_failed`, and the lease expires.
7. It gives up its heartbeat reservation. A claim statement of the run that passed the claim gate
   before the stop holds a permit until its result arrives. While a permit is active, the
   reservation stays held, and the last permit gives it up. The stop does not wait for that. The
   shared heartbeat gives its connection back to the pool when the last worker on the `DataSource`
   leaves and no attempt needs it.
8. It deregisters the worker.
9. `run` throws `ShutdownIncompleteException` if it abandoned a handler. `abandoned()` is the count.

The total stop time is `shutdownGrace` plus the 250 millisecond unwind window. A zero
`shutdownGrace` ends step 3 at once, so the whole stop ends within the unwind window. The wait for
the claims in flight in step 1 uses part of that window, so the handlers that step 4 cancels can get
less than 250 milliseconds to return. Every wait after the grace ends by then: the claims in flight, the listener close, the unwind window, the release of the
unstarted tasks, and the deregistration. Thus a pool with no free connection cannot extend a stop.
A release or a deregistration that still waits then continues, and gives its connection back when
it ends.

The worker installs no JVM shutdown hook and traps no signal.

#### JVM failure settlement

- An `Exception` from a handler fails the attempt through `fail_v1`. The failure name is the simple
  type name of the exception. The stack is its stack trace followed by each `cause`.
- A `ConflictException` fails the task with no further attempt. The worker also finds a
  `ConflictException` in the `cause` chain, such as inside the `CompletionException` of a `join()`.
  The walk examines at most 16 errors, including the outer error, as the Rust walk does. The failure
  name is then the name of the conflict class. The envelope fields `message` and `stack` stay those
  of the outer error.
- If the token holds `SHUTDOWN` when the handler region ends, each `Exception` releases the task
  through `release_owned_v1`, which charges no attempt. A result that the task cannot store also
  releases it. The cancellation decides this, not the type of the exception (ADR 0117). Thus an
  I/O failure that the drain interrupt causes releases the task (SM-1889), also in a batch handler
  that runs on the thread of another member (SM-1890). A batch member records the token reason
  when the batch handler returns, before `record_batch_failure_v1`. A handler that fails before the
  cancellation keeps its usual settlement.
- A `LeaseLostException` settles nothing, because the fence already refuses the write.
- Before it completes a task, the worker checks the result. A NUL character fails the attempt with
  `<task type> result contains a NUL character, which PostgreSQL jsonb cannot store`. The codec
  refuses a lone surrogate. A result over the `result_max_bytes` of the task throws
  `ValueSizeLimitException`. The retry policy applies to each, unless the shutdown cancellation
  came first. Then the task goes to `release_owned_v1`.
- A `java.lang.Error` from an ordinary handler ends the run. The worker drains, and `run` throws
  that error. The task is not settled, so its lease expires. Ruby treats an error outside
  `StandardError` and Python treats a `BaseException` outside `Exception` the same way.
- A failed Java `assert` throws `AssertionError`, which is an `Error`. Thus, when assertions are on,
  it ends the run. A Python `AssertionError` is an `Exception`, so it fails only the attempt.
- A batch handler is different. An `Error` from it fails each task in the batch, as the batch
  section describes.

### JVM batch handlers

`handleBatch(taskType, payloadClass, BatchOptions, BatchHandler)` registers a batch handler.
`handleBatch(taskType, payloadType, BatchOptions, BatchHandler)` takes a `java.lang.reflect.Type`
instead, so the codec decodes each payload with its type arguments, such as `List<Order>`. A
`Class` argument selects the first form, with the same result. Each form refuses a `null` payload
type.

- `BatchOptions(maxSize, linger)` takes a `maxSize` of 1 through 100 and at most `concurrency`.
- `linger` is a `Duration` of 0 through 60 seconds in whole milliseconds.

The worker groups the waiting tasks of one type by queue. It orders a batch by descending priority,
and then by claim order. A full batch dispatches at once. Otherwise the linger deadline of the first
waiting task dispatches it. During a drain, a lingering task stops when every admitted task of its
type and queue has arrived. The worker checks again every 50 ms.

A cancel request or a lease loss can cancel the `CancellationToken` of a waiting task. Then the
worker removes that task from its waiting list at once. The task throws the
`CancelledException` of its reason, and the handler never gets it. If the token is cancelled before
the task arrives, the task throws that exception and does not join a batch. The other waiting tasks
keep their order and their linger deadline. A task that the worker selected for a batch stays in
that batch, and the handler reads its `cancellation()`.

The rule also applies to the `SHUTDOWN` cancellation at the drain deadline. Before that point, the
drain flush dispatches a lingering batch when all its tasks have arrived. A task that still waits at
the deadline leaves its batch, and the worker releases it to its queue without a charged attempt.
The handler does not run it.

`BatchHandler.handle(items)` receives one `BatchHandlerItem` for each task. Each item holds the
`payload` and its own `BatchHandlerContext`. The handler returns one `BatchHandlerOutcome` for each
item, in the same order: `new BatchSucceeded(result)` or `new BatchFailed(exception)`.

- A thrown `Exception`, a `null` list, a list of the wrong size, or a `null` element fails every
  task in the batch.
- A thrown `Error` fails every task with a `WorkhorseException` that names it.
- If the worker's telemetry or the caller's logger throws before the handler runs, every task in the
  batch fails with that error in the same way.
- The batch handler runs on the handler thread of one task in the batch. That task filled the batch,
  or its linger ended first. The drain cancels each token with `SHUTDOWN` before it interrupts that
  thread. If a task's token holds `SHUTDOWN` when the batch handler returns, its failure goes back
  to its queue through `release_owned_v1`, whatever the error is (SM-1890, ADR 0117). No attempt is
  charged. A task whose token holds another reason still settles the error as a failure.
- Every task in the batch still settles under its own lease and fence.

The worker records `record_batch_dispatch_v1` before the call, and `record_batch_failure_v1` after
a whole-batch failure. A failed evidence write logs `workhorse.handler.batch_evidence_failed`.

### JVM worker processes

`WorkerProcess.runWorkerProcess(worker)` runs a worker as its own process. It returns only by
ending the process.

1. It reads the stop version of the worker, and registers one JVM shutdown hook. Thus a signal that
   arrives before the run loop starts still stops it.
2. It runs the worker on the calling thread.
3. On `SIGINT` or `SIGTERM`, the JVM starts its shutdown hooks. The hook calls `worker.stop()` and
   waits until the run ends.
4. When the run returns or throws, the calling thread releases the hook. If the run threw, it writes
   the stack trace to standard error.

| Outcome on the calling thread          | Action                                  |
| -------------------------------------- | --------------------------------------- |
| The run returns, and no shutdown began | `System.exit(0)`                        |
| The run throws, and no shutdown began  | `System.exit(1)`                        |
| A shutdown began                       | Wait for the JVM to end with its status |

The helper defines no behavior for a second signal. `SIGKILL` is the forced stop. The JVM runs all
shutdown hooks concurrently. Thus an application hook must not close the worker's `DataSource`. A
program that closes resources after the drain calls `run` and `stop` itself.

### JVM telemetry

The worker writes each worker record to one destination: the `System.Logger` of
`Worker.Builder.logger`, else OpenTelemetry when the worker telemetry has a logs bridge, else
standard output as one JSON line
([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)). The
queue logs through OpenTelemetry. The OpenTelemetry API is an optional
dependency. If the application does not include it, telemetry does nothing and loads no
OpenTelemetry code.
By default the SDK reads `GlobalOpenTelemetry`. `WorkhorseTelemetry.of(OpenTelemetry)` passes an
explicit instance to `QueueOptions` or to `Worker.Builder.telemetry`.

`Queue` starts a `workhorse.enqueue` span, as the TypeScript queue does. It stores the W3C trace
context of that span with each task. It stores no context larger than 1,024 bytes, and no context
without `traceparent`. The worker emits the `workhorse.claim`, `workhorse.handler`,
`workhorse.complete`, `workhorse.retry`, `workhorse.maintenance`, and `workhorse.recovery` spans.
Each name is in `api/telemetry.txt`.

### JVM handler context

Java `run.workhorse.HandlerContext` holds the durable calls. `task()`, `cancellation()`,
`isCancelled()`, and `taskGroup()` make no protocol call.

| Call                                                                                  | Behavior                                                                                                                                |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `getCheckpoint(name)`                                                                 | Returns the stored `TaskCheckpoint`, or an empty `Optional` when none exists.                                                           |
| `checkpoint(name, type, operation)` and `checkpoint(name, type, options, operation)`  | Returns the stored value, or runs the `Callable` once and saves its result through `save_checkpoint_v2`. `null` is stored and replayed. |
| `setProgress(value)`                                                                  | Calls `update_progress_v1` and returns the stored `TaskProgress`.                                                                       |
| `getProgress()`                                                                       | Returns the latest `TaskProgress`, or an empty `Optional` before any report.                                                            |
| `sleep(name, duration)`                                                               | Accepts a `Duration` of 1 millisecond through 365 days, rounded to the nearest millisecond. Calls `schedule_wait_v2`.                   |
| `sleepUntil(name, time)`                                                              | Accepts an `Instant` at most 365 days ahead. Calls `schedule_wait_v2`.                                                                  |
| `waitForSignal(name, type, timeout)` and `waitForHuman(name, context, type, timeout)` | Take a `Duration` timeout from 1 millisecond through 7 days. `null` selects 7 days, or an earlier task deadline.                        |
| `runChild(name, taskType, payload, options, resultType)`                              | Takes `EnqueueOptions` less the coalescing and dependency options, and calls `create_child_v2`.                                         |
| `runChildren(children)` and `runChildrenAll(children)`                                | Take at most 100 `ChildRequest` values with unique names, and call `create_children_v2` with mode `settled` or `all_success`.           |

`runChildren` maps each name to a `ChildOutcome`, whose `status` is `ChildStatus.SUCCEEDED`,
`FAILED`, or `CANCELED`. `runChildrenAll` maps each name to its result. If the child queue is
omitted, it is the queue of the parent task.

`Checkpoints.inputFingerprint(input)` returns the SHA-256 digest of the RFC 8785 canonical JSON of a
checkpoint input. It throws `IllegalArgumentException` for a value that is not JSON, or for a
number of more than 2^53 - 1 in magnitude. `CheckpointOptions.input(input)` gives a checkpoint its
input, and a `null` input is the JSON value `null`. The public function uses the default codec.
The checkpoint call uses the worker's `JsonCodec`. The digests agree when both encode the same JSON value.

#### JVM argument validation

- A checkpoint, wait, or child name contains 1 through 200 Unicode code points. An invalid name
  throws `IllegalArgumentException` before the operation runs and before any statement.
- Signal and human wait names also have no leading or trailing whitespace or NUL.
- The human context holds at most 65,536 bytes of canonical JSONB text.
- `runChild` throws `IllegalArgumentException` for options with idempotency, debounce, throttle, or
  dependencies.
- A child set of more than 100 children throws `LimitExceededException` before any other check.
  Duplicate child names throw `IllegalArgumentException`.
- A new child payload that its current contract rejects throws `ContractValidationException` before
  any write. For a replay, the context builds the request again with each existing child's accepted
  contract version. PostgreSQL compares it with the accepted request.

#### JVM errors

| Status or condition | Exception                                                            |
| ------------------- | -------------------------------------------------------------------- |
| `stale`             | `LeaseLostException`                                                 |
| `conflict`          | `ConflictException`                                                  |
| `input_conflict`    | `CheckpointInputConflictException`, a `ConflictException`            |
| `already_waiting`   | `AlreadyWaitingException`                                            |
| `limit_exceeded`    | `LimitExceededException`                                             |
| `rate_limited`      | `ProgressRateLimitedException`, whose `retryAfter()` is a `Duration` |
| `result_too_large`  | `ChildResultLimitExceededException`                                  |
| Undefined status    | `UnexpectedStatusException`                                          |

Before each durable write, the context checks the token. If the token holds `LEASE_LOST`, it throws
`LeaseLostException`. For any other reason, it throws `CancelledException`. Reads and checkpoint
replays return without that check. A checked exception from a checkpoint operation passes through
unchanged, and the context saves nothing.

On a fast-tier queue, each durable write throws `FastTierUnsupportedException` before any
statement. The name check runs first. `getCheckpoint`, `getProgress`, and `taskGroup()` do not
check the tier.

#### JVM concurrent calls with one name

Concurrent calls with one name share the write of the first call. A request that does not match
throws `ConflictException`.

- A checkpoint shares by name. If both calls have an input, different fingerprints throw
  `CheckpointInputConflictException`.
- A relative sleep shares for all durations. An absolute sleep shares only the same wake time.
- A signal wait shares by name only. Thus the timeout of the first call is used.
- A human wait shares the same context. The context compares as JSON text with sorted object keys,
  not as the RFC 8785 form of a checkpoint fingerprint.
- A child shares its encoded request. A child set shares its mode and its encoded request.
- `setProgress` calls are not shared.

When progress writes overlap, the context keeps the highest `revision` that PostgreSQL acknowledged.

#### JVM suspension

A `scheduled` sleep, a `waiting` signal or human wait, and a `created` child send
`suspended_for_wait` or `suspended_for_child` to the attempt arbiter. The context records the
release before its log call, and the call always throws the internal
`run.workhorse.internal.Suspension`.

Only a winning submission cancels the token with `SUSPENDED`. `Suspension` extends
`java.lang.Error`, so `catch (Exception e)` does not catch it, and `finally` blocks still run. If
the handler catches the suspension and then returns or throws an `Exception`, the worker ignores the
result. It logs `workhorse.handler.signal_swallowed` at `WARNING`. An `Error` after a caught
suspension ends the run, as for any other handler.

### JVM batch handler context

`BatchHandlerContext` exposes `task`, `cancellation`, `getCheckpoint`, both `checkpoint` forms,
`getProgress`, `setProgress`, and `taskGroup`. It has no wait or child call. Each member of a batch
has its own context, so each write is fenced on the lease of that member, and each member has the
same fast-tier refusals.

### Kotlin handler context

`SuspendHandlerContext` in `workhorse-kotlin` wraps `HandlerContext`. Its `java` property returns
the Java context.

- A reified type parameter replaces the `Type` argument, as in `checkpoint<T>(name) { … }`,
  `waitForSignal<T>(name)`, `receiveSignal<T>(name, receiveId)`, `waitForHuman<T>(name, context)`, and `runChild<T>(name, taskType)`.
- A Java `Optional` result is a nullable type.
- `taskGroup` returns a `SuspendTaskGroupContext`.
- The defaults are `timeout = null`, `context = null`, `payload = null`, `options = null` for a
  checkpoint, and `EnqueueOptions.defaults()` for a child.

Suspend handlers run on a coroutine dispatcher over a virtual-thread executor. A durable call of
`SuspendHandlerContext` runs to its end before a coroutine cancellation reaches the handler. Thus a
cancellation never interrupts the statement of a checkpoint, wait, child, or progress call. Only
the operation that a checkpoint runs gets the interrupt. The `Queue` and `Admin` suspend wrappers
run in `runInterruptible`, except in a Spring transaction scope, as the Kotlin module section
describes.

A token cancellation cancels the handler's coroutine `Job`. A `CancellationException` reaches the
worker as `CancelledException` when the token has a reason. The Kotlin module has no suspend batch
handler.

### Spring Boot starter

`workhorse-spring-boot-starter` registers `run.workhorse.spring.WorkhorseAutoConfiguration`. Each
bean in the table below backs off when the application defines its own bean of that type. The health indicator and the dashboard
filter back off by bean name, `workhorseHealthIndicator` and `workhorseDashboard`.

The starter requires only the `workhorse` core, `spring-boot-autoconfigure`, and `spring-boot-jdbc`.
Its other modules are optional feature variants. The published POM marks each one optional, so the
application adds each module that it uses.

| Feature         | Modules                                   | Beans that need it                          |
| --------------- | ----------------------------------------- | ------------------------------------------- |
| `jackson`       | `spring-boot-jackson`, `jackson-databind` | The `JsonCodec` on the application's mapper |
| `health`        | `spring-boot-health`                      | The health indicator                        |
| `servlet`       | `spring-web`, `jakarta.servlet-api`       | The dashboard filter                        |
| `opentelemetry` | `opentelemetry-api`                       | `WorkhorseTelemetry`                        |

The starter builds its beans on one selected `DataSource`:

1. If `workhorse.data-source` has a value, the starter uses the `DataSource` bean of that name. The
   value `false` is also a bean name. If no
   `DataSource` bean has that name, the starter throws `IllegalStateException`, and the context does
   not start. The property wins over a `@Primary` bean.
2. If the property is unset, the starter uses the only `DataSource` bean or the `@Primary` one.
3. If the context has no `DataSource` bean, the starter builds no bean.
4. If the context has several `DataSource` beans and no rule above selects one, the starter builds
   no bean. It logs one warning that names the beans, `workhorse.data-source`, and `@Primary`.

The starter's `ConnectionSource` and `Worker` both use that `DataSource`. A `ConnectionSource` bean
of the application replaces the source of `Queue`, `Admin`, and the dashboard filter, but not
of the worker. Thus that source must reach the database of the selected `DataSource`.

| Bean                        | Condition                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| `ConnectionSource`          | A `DataSource` is selected. It is a `TransactionAwareConnectionSource`.                        |
| `Queue`, `Admin`            | A `DataSource` is selected. `Queue` uses `workhorse.queue.default-queue`.                      |
| `JsonCodec`                 | Jackson and a `JsonMapper` bean are present.                                                   |
| `WorkhorseTelemetry`        | The OpenTelemetry API and one `OpenTelemetry` bean are present.                                |
| `Worker`, `WorkerLifecycle` | `workhorse.worker.enabled=true`.                                                               |
| `HealthIndicator`           | The worker is on, Actuator is present, and `management.health.workhorse.enabled` is not false. |
| Dashboard filter            | `workhorse.dashboard.enabled=true` and a servlet application.                                  |

Each bean in the table also needs a selected `DataSource`. The dashboard filter takes the
`DashboardAuthorizer` bean through `ObjectProvider.getIfUnique()`: the only bean, or the `@Primary`
one. If the context has no such bean, or several and none is `@Primary`, the starter throws
`IllegalStateException`, and the context does not start. The filter reports the
`workhorse.worker.maintenance-interval` value in milliseconds as `tickIntervalMs` of its
`maintenanceLoops`. A `DashboardCustomizer` runs after that and can replace the value.

`TransactionAwareConnectionSource` acquires through `DataSourceUtils.getConnection`. Inside a
Spring transaction of this `DataSource`, it returns the connection that holds the transaction, and
the SDK does not commit it. Thus an enqueue inside `@Transactional` commits and rolls back with that
transaction. Outside such a transaction, it runs the call in autocommit. If the pool gives a
connection with autocommit off, the source turns autocommit on for the call, and restores the
earlier value before it releases the connection.

Under `SUPPORTS`, `DataSourceUtils.getConnection` gives one bound connection to each call on the
thread, so two calls can overlap on one connection. The source counts the open calls for each
connection that it turned autocommit on for. Only the release of the outermost call restores the
earlier value. A call that overlaps does not change autocommit.

The constructor unwraps a `TransactionAwareDataSourceProxy` to its target `DataSource`.
`DataSourceTransactionManager` and `JpaTransactionManager` do the same, and they bind their
`ConnectionHolder` under the target. A lookup under the proxy finds no transaction, and a
`setAutoCommit(true)` through the proxy commits the open transaction of the caller.

The source reads the `ConnectionHolder` that Spring binds for the `DataSource`:

| Holder for the `DataSource`                                                            | Bound by                                                                                                                          | The call runs               |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `isTransactionActive()` true                                                           | `DataSourceTransactionManager`, `JdbcTransactionManager`                                                                          | In the caller's transaction |
| `isSynchronizedWithTransaction()` false                                                | `JpaTransactionManager`, `HibernateTransactionManager`                                                                            | In the caller's transaction |
| `isSynchronizedWithTransaction()` true, `isTransactionActive()` false, in JTA mode     | `DataSourceUtils.getConnection` under a `JtaTransactionManager` transaction                                                       | In the caller's transaction |
| `isSynchronizedWithTransaction()` true, `isTransactionActive()` false, not in JTA mode | `DataSourceUtils.getConnection` under `SUPPORTS`, `NOT_SUPPORTED`, or another manager, such as a manager of a second `DataSource` | In autocommit               |
| None, or no actual transaction                                                         | Nothing                                                                                                                           | In autocommit               |

The source is in JTA mode when the context has a `PlatformTransactionManager` bean that is an
`org.springframework.transaction.jta.JtaTransactionManager`, or that extends it. A JTA transaction
binds no holder of its own, and the container enlists the connection that `DataSourceUtils` binds.
So in JTA mode, a synchronization-only holder under an actual transaction counts as owned. The
starter compares type names, so it loads no JTA type. Only the starter's `ConnectionSource` bean
sets JTA mode. A source that the public constructor `TransactionAwareConnectionSource(DataSource)`
builds does not join a JTA transaction, so a JTA application uses the starter's bean.

`isTransactionActive()` is protected, so the source reads it through a private method lookup. If
that lookup fails, the starter logs one warning. Each source then treats every connection that an
actual transaction holds as owned, so an enqueue under a manager of another `DataSource` does not
commit on its own.

The worker bean uses `Worker.builder(dataSource)` on the selected `DataSource` and the
`workhorse.worker.*` properties. It registers every `TaskHandler` bean, and then applies each
`WorkerCustomizer`. If two `TaskHandler` beans return the same `taskType()`, the starter throws
`IllegalStateException` that names both beans, and the context does not start. If the context holds
`TaskHandler` beans and no `Worker` bean, the starter logs one warning that names
`workhorse.worker.enabled`. A value such as `on` or `1` builds no worker, so it also gets the
warning.

`WorkerLifecycle` is a `SmartLifecycle` bean in `SmartLifecycle.DEFAULT_PHASE`, the highest phase.
Spring stops it before every lifecycle bean of a lower phase, for example the web server. Spring
gives no order to beans of the same phase, so a lifecycle bean of the default phase can stop while
the worker drains. It starts the worker with `start()` after the context refreshes. On stop, it calls `worker.stop()` and then `close()` on
its own thread. Spring waits for that drain only for `spring.lifecycle.timeout-per-shutdown-phase`.
Keep that timeout above `workhorse.worker.shutdown-grace` plus 2 seconds. The worker cleanup after
the grace takes up to the 250 millisecond unwind window, as the JVM running and stopping section
shows, and the rest is a margin.

| Lifecycle state       | Health    |
| --------------------- | --------- |
| `NEW`                 | `UNKNOWN` |
| `RUNNING`             | `UP`      |
| `STOPPING`, `STOPPED` | `DOWN`    |
| `FAILED`              | `DOWN`    |

The lifecycle reports `FAILED` in two cases. The worker run ends without a lifecycle stop, or the
drain of a lifecycle stop throws, for example `ShutdownIncompleteException` for an abandoned handler.
In each case `failure()` returns the error. `start()` also
starts a watcher thread, `workhorse-worker-watch-<worker ID>`. It is a platform thread that is not a
daemon, so it keeps the JVM alive while it watches. It checks `worker.isRunning()` at least every
100 milliseconds, and a lifecycle stop ends it at once. It never joins another thread, and a stop
never waits for it.

When the run ends without a lifecycle stop, the watcher acts in this order:

1. It calls `worker.close()`, which throws the error of the run.
2. It records the error in `failure()`, sets `FAILED`, and logs the error.
3. In an application that is not a web application, it calls `SpringApplication.exit` with an exit
   code generator that returns 1. That call closes the context.
4. It then calls `System.exit` with the exit code, or with 1 when the exit code is 0.

A web application does not exit. It keeps running, and the health indicator reports `DOWN` with
the error. The starter selects the exit with `@ConditionalOnNotWebApplication`. A `WorkerLifecycle`
bean of the application replaces the starter's bean, and its public constructor does not exit.

`JacksonJsonCodec` copies the application's `JsonMapper` with `WRITE_NAN_AS_STRINGS` and
`ALLOW_NON_NUMERIC_NUMBERS` off. When it encodes, it throws `IllegalArgumentException` for a
non-finite number or a lone surrogate.

### Kotlin module

`workhorse-kotlin` adds no protocol behavior. Each `Queue` and `Admin` method has one suspend
wrapper named after it, such as `enqueueSuspend` and `getTaskSuspend`. A wrapper takes
`connection: Connection? = null` as its last parameter. `taskGroupSuspend` is the exception: its
trailing block comes after `connection`. With a connection, a wrapper uses the caller form.
A Java `Optional` result is a nullable type.

Spring binds a transaction to its thread. If the
calling thread is in a Spring transaction scope, a `Queue` or `Admin` wrapper with no `connection`
calls the Java method on that thread. It then joins the active transaction, or runs in autocommit
when no transaction is active. A cancellation does not interrupt that call. Every other wrapper call
runs the Java call in `runInterruptible` on a virtual thread. The wrapper finds the scope through
`TransactionSynchronizationManager.isSynchronizationActive` by reflection, so the module has no
Spring dependency.

Spring takes its coroutine transaction path only for a `ReactiveTransactionManager`. With a
`DataSourceTransactionManager`, a `suspend` `@Transactional` method commits at its first
suspension point. Thus Workhorse can join a Spring JDBC transaction only from a `@Transactional`
method that does not suspend. Such a method can enter coroutine code on the same thread, for
example with `runBlocking`.

`workhorseWorker(dataSource) { … }` builds a `Worker` with a `WorkerScope`. Each scope property sets
the `Worker.Builder` option of the same name, and `null` keeps the default.
`handle<P>(taskType, SuspendHandler<P>)` registers a suspend handler with a reified payload type.
It registers through `Worker.Builder.handle(TaskHandler)`, whose `payloadType()` is the full type
of `P`. Thus `handle<List<Order>>` receives a list of `Order` from a codec that reads type
arguments, such as the Jackson codec.

The scope has one property for each `Worker.Builder` option, including `cohorts` and `telemetry`.
`handleBatch<P>(taskType, BatchOptions, BatchHandler<P>)` registers the Java blocking batch handler
with a reified payload type. It passes the full type of `P` to the `Type` form of
`Worker.Builder.handleBatch`. The module has no suspend batch handler. `java { … }` configures the
`Worker.Builder` directly. A scope property overrides the same option that `java { … }` sets.

A suspend handler runs in a coroutine on a dispatcher over a virtual-thread executor. A token
cancellation cancels the coroutine `Job`, and the handler thread waits until the coroutine ends.

## .NET SDK

The .NET SDK has four NuGet packages from one solution under `dotnet/`, as
[ADR 0107](../decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md)
decides. Each package targets `net10.0`, and the four packages share the train version.

| Package ID                      | Root namespace                  | Contents                                                                    |
| ------------------------------- | ------------------------------- | --------------------------------------------------------------------------- |
| `Workhorse`                     | `Workhorse`                     | `Queue`, `Admin`, `Worker`, `HandlerContext`, the exceptions, and telemetry |
| `Workhorse.Hosting`             | `Workhorse.Hosting`             | Dependency injection, options binding, the hosted worker, and health        |
| `Workhorse.EntityFrameworkCore` | `Workhorse.EntityFrameworkCore` | `GetWorkhorseConnection`, the EF Core transaction accessor                  |
| `Workhorse.AspNetCore`          | `Workhorse.AspNetCore`          | `MapWorkhorseDashboard`, the embedded dashboard backend                     |

The core depends on `Npgsql` 10.0.3 or newer and on `Microsoft.Extensions.Logging.Abstractions`.
`Workhorse.Hosting` adds the `Microsoft.Extensions.*` hosting, options, and health check
abstractions at 10.0.0 or newer. `Workhorse.EntityFrameworkCore` adds
`Microsoft.EntityFrameworkCore.Relational` 10.0.0 or newer. `Workhorse.AspNetCore` uses the shared
framework `Microsoft.AspNetCore.App` 10 or newer. No range has an upper bound.

Each extension method is in the namespace of its package. No shipped assembly gives
`InternalsVisibleTo` to another shipped assembly, so each satellite package uses only the public
surface of the core. The core keeps the generated `SqlCatalogue`, the contract validator, the JSON codec,
the canonical JSON writer, the heartbeat, and the listener `internal`. `api/dotnet.txt` records the
public surface, and `pnpm dotnet-api:check` compares the built assemblies with it.

Every public record is a `sealed record` with `init` properties and no positional parameters. A
public method has no optional parameter except a last `CancellationToken cancellationToken =
default`. A closed result family, such as `BatchHandlerOutcome` or `TaskTimelineEntry`, is an
abstract type that only the SDK derives from.

A duration is a `TimeSpan`, a point in time is a `DateTimeOffset`, a task ID is a `Guid`, and a fence
token is a `long`. The SDK converts each `DateTimeOffset` with `ToUniversalTime()` before it binds
it, and reads each `timestamptz` column with offset zero. No public signature takes a `DateTime`.

C# converts a `DateTime` to a `DateTimeOffset` implicitly, so a caller can still pass a `DateTime`
where the SDK takes a point in time. If the `Kind` of the `DateTime` is `Local` or `Unspecified`, the
conversion uses the offset of the host. If the `Kind` is `Utc`, the offset is zero. The SDK cannot
find the conversion, because the `DateTimeOffset` keeps only the offset. Thus a `DateTime` with
`Kind` `Unspecified` can name an instant that the caller does not intend. This rule applies to
`EnqueueOptions.RunAt`, `EnqueueOptions.Deadline`, `HandlerContext.SleepUntilAsync`,
`TaskQuery.CreatedAfter` and `CreatedBefore`, and the `FinishedAfter` and `FinishedBefore` filters
of `DeadLetterQuery` and `RedriveFilter`.

A caller can make the build report each implicit conversion:

1. Add the `Microsoft.CodeAnalysis.BannedApiAnalyzers` package to the caller project.
2. Add a `BannedSymbols.txt` file to the project as an `AdditionalFiles` item.
3. Write this line in the file:

   ```text
   M:System.DateTimeOffset.op_Implicit(System.DateTime)~System.DateTimeOffset;Pass a DateTimeOffset
   ```

The analyzer then reports warning RS0030 at each implicit conversion, also for a `DateTime` with
`Kind` `Utc`. An explicit `DateTimeOffset` does not cause the warning.

### .NET connections

Every statement runs on an `NpgsqlConnection`. The SDK never changes session state on a connection
that the caller owns. It sets no `search_path`, no isolation level, and no transaction.

The SDK sets a `CommandTimeout` only on the heartbeat round and the listener. On every other
command, Npgsql applies the `Command Timeout` of the connection string, 30 seconds by default. That
includes each maintenance statement and each claim of the worker. If such a statement waits longer,
for example for a table lock, Npgsql cancels it and the statement fails. A failed maintenance or
claim statement ends the run, as [.NET failure settlement](#net-failure-settlement) states. A
`Command Timeout` of 0 removes the bound. The other SDKs set no bound on these statements
([Statement bounds](lifecycle.md#statement-bounds)).

`Queue` and `Admin` take an `NpgsqlDataSource`. Each instance has two forms.

- **The source form** is the instance from the constructor. For each call, the SDK opens a
  connection from the data source, runs the statement without a transaction, and disposes the
  connection. The SDK opens the connection inside a suppressed `TransactionScope`, so an ambient
  `System.Transactions` scope never enlists it.
- **The caller form** is the instance that `Using(NpgsqlConnection connection)` returns. It has the
  same methods, and it runs each call on that connection. Npgsql runs each command inside the open
  transaction of the connection, so the call joins the caller's transaction. The SDK never opens,
  closes, begins, commits, or rolls back on that connection.

`Using` runs no statement. If the connection is not open, the first call throws
`InvalidOperationException` with the text `The caller connection must be open`.

The caller form passes the caller's `CancellationToken` to Npgsql. If the caller cancels the token
while a statement runs, Npgsql sends a PostgreSQL cancel request. PostgreSQL then fails the
statement and aborts the caller's transaction, and the call throws `OperationCanceledException`.
The caller must roll back that transaction. The source form has no caller transaction, so a
cancellation fails only its own statement.

The constructors of `Queue`, `Admin`, and `Worker` refuse two data sources:

| Condition                                                               | Exception                   |
| ----------------------------------------------------------------------- | --------------------------- |
| The connection string sets `Multiplexing=true`                          | `ArgumentException`         |
| The process turned on the `Npgsql.EnableLegacyTimestampBehavior` switch | `InvalidOperationException` |

Each `Queue` and each `Admin` instance caches its compatibility check once for its data source, and
once for each caller connection. A `ConditionalWeakTable` holds the caller results, so the cache
compares connections by reference and keeps none alive. The cache keeps a refusal, but not a driver
error. `AssertCompatibleAsync()` runs the check at once.

| Condition                                                            | `CompatibilityException.Code`                    |
| -------------------------------------------------------------------- | ------------------------------------------------ |
| SQLSTATE `42P01` or `3F000`                                          | `SchemaNotInstalled`                             |
| Schema version below the floor                                       | `SchemaTooOld`                                   |
| Client protocol below or above the protocols it speaks               | `ClientProtocolTooOld` or `ClientProtocolTooNew` |
| The schema serves no protocol of the client, and the client is older | `SchemaTooNew`                                   |
| The schema serves no protocol of the client otherwise                | `SchemaTooOld`                                   |

The exception text is `workhorse compatibility check refused: ` and the code in lowercase with
hyphens, such as `schema-too-old`.

The worker connections follow
[ADR 0071](../decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md):

- Each claim and each other statement opens a connection from the data source for its own duration.
- The pool identity is the exact `NpgsqlDataSource` reference. A `ConditionalWeakTable` holds the
  shared heartbeat and listener of each data source, so it keeps no data source alive. The worker
  does not unwrap a data source.
- Every worker on one data source shares one listener connection and one heartbeat connection.
- The `Worker` constructor reads `Max Pool Size` from the connection string. If the size is below 3,
  it throws `ArgumentException`. With `Pooling=false` the size is unknown, and the readiness check
  is the only check.
- Every worker reserves the heartbeat connection. 0.11.0 removed the ADR 0071 opt-out. The listener
  starts unless `PollingOnly` is set, and it checks no pool size.

The startup budget is the larger of `Heartbeat` and 5 seconds. The reservation and the readiness
check share this one budget. In order:

1. The worker reserves the heartbeat connection. A checkout opens it with `OpenConnectionAsync` and
   a token that the budget cancels, so the pool `Timeout` is never the bound.
2. The worker subscribes to the shared listener. It waits until the listener holds its connection
   or listens, for at most the time that the budget has left. This wait does not count against the
   budget.
3. The worker opens one ordinary connection, runs the compatibility query, and disposes the
   connection. This is the readiness check.

If the reservation or the readiness check does not end within the budget, `RunAsync` throws
`WorkerStartupException`. Its text names the budget in milliseconds, the size rule, and the `Max
Pool Size` of the data source, or that the data source does not pool. A worker that listens needs
at least 3 connections: the listener, the heartbeat, and one statement. A worker that does not
listen needs at least 2.

The heartbeat and the listener each run on a dedicated background thread, and they use the
synchronous Npgsql API. Thus a thread pool that blocking handlers starve cannot delay a lease
renewal.

- **Rounds.** A round waits only inside its round bound. The bound is three quarters of the shortest heartbeat
  interval, and at least the smaller of 50 milliseconds and that interval. With the default 10 second
  heartbeat, the bound is 7.5 seconds. If the statement does not end by then, the worker marks the
  heartbeat connection as lost, closes the claim gate, and starts a replacement. A new thread serves
  the replacement. A cleanup task calls `NpgsqlCommand.Cancel()` and disposes of the old connection,
  and nothing waits for it.
- **Recovery.** A failed checkout runs again after a backoff. The backoff starts at 100 milliseconds
  and doubles. It stops at the shortest heartbeat interval, or at 1 second when no interval applies. A
  connection that arrives after its token was cancelled gets one owner, which disposes of it.
- **Claims.** While the heartbeat holds no connection, the worker starts no claim. Each run has its
  own claim gate, which is open while the run's own reservation holds a usable connection. The gate
  closes when the run ends, or when the stop abandons the run's claims.

The listener waits with `NpgsqlConnection.Wait` in slices of 100 milliseconds. After one quiet poll
interval, it runs `SELECT 1`, bounded by the poll interval. If a wait or a query fails, it gives up
the connection, calls the `NotificationError` event of each worker, and connects again. The
reconnect backoff starts at 100 milliseconds, doubles, and stops at 5 seconds, with a jitter of 10
percent. After it listens again, the listener wakes every worker once. The workers poll meanwhile.

If a claim fails with SQLSTATE `0A000` because the connection does not use read committed
isolation, the SDK throws `IsolationLevelException`, which names the isolation level. The worker
logs `workhorse.worker.claim_isolation`, and claims again after the poll interval.

### .NET queue

`new Queue(NpgsqlDataSource)` and `new Queue(NpgsqlDataSource, QueueOptions)` build a queue.
`QueueOptions` holds `DefaultQueue`, default `"default"`, and `Json`, default `null` for the SDK
default options. Each method is asynchronous and takes a last `CancellationToken`.

| Kind        | Methods                                                                                                                          |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Enqueue     | `EnqueueAsync<TPayload>`, `EnqueueManyAsync`                                                                                     |
| Delivery    | `CancelAsync`, `SendSignalAsync<TPayload>`, `CompleteHumanWaitAsync<TResult>`, `HealthAsync`                                     |
| Task groups | `CreateTaskGroupAsync`, `TaskGroupAsync`, `AddToTaskGroupAsync`, `SealTaskGroupAsync`, `GetTaskGroupAsync`, `FindTaskGroupAsync` |
| Task groups | `ListTaskGroupMembersAsync`                                                                                                      |
| Definitions | `SyncSchedulesAsync`, `SyncConcurrencyPoliciesAsync`, `SyncRateLimitPoliciesAsync`, `SyncBudgetsAsync`, `SyncContractsAsync`     |
| Lists       | `ListConcurrencyPoliciesAsync`, `ListRateLimitPoliciesAsync`, `ListBudgetsAsync`                                                 |

`EnqueueOptions` holds the options of one enqueue. Each property is optional.

| Property                   | Accepts                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `Queue`                    | At most 256 UTF-8 bytes. `null` is the default queue.                                       |
| `Priority`                 | -100 through 100. `null` is 0.                                                              |
| `RunAt`                    | A `DateTimeOffset`. A request without it runs now.                                          |
| `Deadline`                 | A `DateTimeOffset`.                                                                         |
| `ExecutionTimeout`         | Zero, or a `TimeSpan` that rounds to 1 through 31,536,000,000 ms. `null` or zero sets none. |
| `MaxAttempts`              | 1 through 100. `null` or 0 is 25.                                                           |
| `ConcurrencyKey`, `Budget` | At most 256 UTF-8 bytes each.                                                               |
| `Tags`                     | At most 20 tags of 1 through 100 characters.                                                |
| `Idempotency`              | `Key` of 1 through 512 UTF-8 bytes, `Scope` default `default`, `Ttl` default one day.       |
| `Idempotency.Ttl`          | Zero, or a `TimeSpan` that rounds to 1 through 31,536,000,000 ms. Zero is one day.          |
| `Debounce`, `Throttle`     | `Key` of 1 through 512 UTF-8 bytes and `Window` of 1 ms through 365 days.                   |
| `Dependencies`             | 1 through 100 unique `PrerequisiteTaskIds`, and `OnSuccess`, `OnFailure`, `OnCancellation`. |
| `RetryPolicy`              | `RetryPolicy.Fixed`, `RetryPolicy.Exponential`, or `RetryPolicy.DecorrelatedJitter`.        |

C# converts a `DateTime` to the `DateTimeOffset` of `RunAt` or `Deadline` implicitly. If the `Kind`
of the `DateTime` is `Local` or `Unspecified`, the conversion uses the offset of the host. If the
`Kind` is `Utc`, the offset is zero. Thus a caller must pass a `DateTimeOffset`, or a `DateTime`
with `Kind` `Utc`. The [.NET SDK](#net-sdk) section gives the opt-in build warning.

A request takes at most one of idempotency, debounce, and throttle. Debounce takes no `RunAt`.
Debounce and throttle take no dependencies. An invalid option throws `ArgumentException` before any
statement.

`EnqueueManyAsync` takes at most 1,000 requests. An empty list returns an empty list and runs no
statement. `EnqueueAsync` returns an `EnqueueResult` with `TaskId`, `Outcome`, and `Reason`.
`Outcome` is an `EnqueueOutcome`: `Accepted`, `Replayed`, `Replaced`, `NonReplaceable`, or
`Coalesced`. `Reason` is set only for `NonReplaceable`: `IncompatibleKeyMode`, `NotPending`, or
`WindowElapsedPending`.

`SendSignalAsync(taskId, name, payload, idempotencyKey, requestedBy)` and
`CompleteHumanWaitAsync(taskId, name, result, idempotencyKey, requestedBy)` check their arguments
before any statement:

- The name has 1 through 200 characters without surrounding whitespace.
- The value holds at most 65,536 bytes of canonical JSONB text.
- The idempotency key has 1 through 512 UTF-8 bytes.
- `requestedBy` has 1 through 200 characters.

A changed request under a stored key throws `SignalIdempotencyConflictException` or
`HumanWaitIdempotencyConflictException`.

`Queue.TaskGroupAsync(callbacks, build)` creates, adds, and seals a group in one statement. `build`
is an `Action<TaskGroupBuilder>`, and `TaskGroupBuilder.Add` adds one member task.
`TaskGroupCallbacks` holds three nullable `EnqueueRequest` callbacks: `OnFinish`, `OnSuccess`, and
`OnFailure`. A callback takes no idempotency, debounce, or throttle. `AddToTaskGroupAsync` takes at
most 1,000 requests and no debounce or throttle.

`HealthAsync()` calls `queue_health_v1` with a rejection window of one day. It returns
`QueueHealth`, whose `Snapshot` is an `IReadOnlyDictionary<string, JsonElement>`.

The `Sync` methods take a namespace and the definitions. The overload without `prune` prunes. A list
method with a filter takes an `IReadOnlyCollection<string>`, and an empty collection reads every
row. `SyncContractsAsync(IReadOnlyDictionary<string, TaskTypeContracts>)` synchronizes payload
contracts by task type. On a `contract_mismatch` outcome, an enqueue reloads the contracts of the
named types and runs the statement one more time. If the second run also mismatches, it throws
`ContractPolicyChangedException`.

The core validates a payload contract with its own internal validator. A payload that its current
contract rejects throws `ContractValidationException` before any write.

### .NET admin

`new Admin(NpgsqlDataSource)` and `new Admin(NpgsqlDataSource, AdminOptions)` build the operator
client. `AdminOptions` has no property. `Admin` returns each JSON value as a `JsonElement`. SQL
`NULL` is `null`, and JSON `null` is an element of kind `JsonValueKind.Null`. A read of one item
returns `null` when it finds nothing.

| Kind     | Methods                                                                                                                                   |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Reads    | `ListTasksAsync`, `GetTaskAsync`, `GetTaskTimelineAsync`, `ListDeadLettersAsync`, `GetCheckpointAsync`, `ListCheckpointsAsync`            |
| Reads    | `GetProgressAsync`, `GetWaitAsync`, `ListWaitsAsync`, `ListSignalWaitsAsync`, `ListHumanWaitsAsync`, `ListWorkersAsync`                   |
| Reads    | `GetTaskGroupAsync`, `ListTaskGroupMembersAsync`, `ListTaskGroupEventsAsync`, `ListTaskGroupDriftAsync`                                   |
| Controls | `RedriveAsync`, `RedriveManyAsync`, `SetWorkerPausedAsync`, `PauseQueueAsync`, `ResumeQueueAsync`, `PurgeQueueAsync`, `SetQueueTierAsync` |
| Controls | `CancelTaskGroupAsync`, `RepairTaskGroupDriftAsync`, `SetQueueHistoryAsync`                                                               |

Each control except `SetQueueHistoryAsync` takes an `AdminAudit` with the `required` properties
`Actor`, `Reason`, and `RequestId`. If a field is not valid, `Admin` throws `ArgumentException`
before any statement.

| `AdminAudit` property | Accepts                     |
| --------------------- | --------------------------- |
| `Actor`               | 1 through 200 code points   |
| `Reason`              | 1 through 2,000 code points |
| `RequestId`           | 1 through 512 UTF-8 bytes   |

| Read                                                   | Default limit | Accepted limit   |
| ------------------------------------------------------ | ------------- | ---------------- |
| `ListTasksAsync`, `GetTaskTimelineAsync`               | 100           | 1 through 1,000  |
| `ListDeadLettersAsync`, `RedriveManyAsync`             | 100           | 1 through 1,000  |
| `ListSignalWaitsAsync`, `ListHumanWaitsAsync`          | 100           | 1 through 1,000  |
| `ListTaskGroupMembersAsync`                            | 100           | 1 through 1,000  |
| `ListTaskGroupEventsAsync`                             | 1,000         | 1 through 1,000  |
| `ListTaskGroupDriftAsync`, `RepairTaskGroupDriftAsync` | 1,000         | 1 through 10,000 |

`Admin` has no health method, because `Queue.HealthAsync` reads the same snapshot.

### .NET worker

`new Worker(NpgsqlDataSource, WorkerOptions)` builds a worker. The constructor copies and validates
the options, so a later change to the `WorkerOptions` object has no effect. An invalid option throws
`ArgumentException` or `ArgumentOutOfRangeException`. Durations round to whole milliseconds.

| Property                     | Default                                                                                                                                      | Accepts                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `Queues`                     | `["default"]`                                                                                                                                | Non-empty names                                   |
| `WorkerName`                 | `null`                                                                                                                                       | A non-empty string                                |
| `Concurrency`                | 1                                                                                                                                            | 1 through 100                                     |
| `Cohorts`                    | 0, which selects 1 below concurrency 8, and otherwise concurrency divided by 8, rounded up, from 2 through 8, then capped by `Max Pool Size` | 1 through `Concurrency`                           |
| `Lease`                      | 30 seconds                                                                                                                                   | 100 milliseconds through 1 day                    |
| `Heartbeat`                  | `null`, which selects the larger of 100 milliseconds and a third of the lease                                                                | 1 millisecond and more, shorter than the lease    |
| `PollInterval`               | `null`: 5 seconds with a listener; 250 milliseconds, doubling toward 5 seconds, without one                                                  | 1 millisecond through `int.MaxValue` milliseconds |
| `MaintenanceInterval`        | 1 second                                                                                                                                     | 100 milliseconds and more                         |
| `MaintenanceRoutineInterval` | 60 seconds                                                                                                                                   | 100 milliseconds and more                         |
| `RegistryInterval`           | 5 seconds                                                                                                                                    | 100 milliseconds and more                         |
| `ScheduleNamespaces`         | Empty                                                                                                                                        | Non-empty names                                   |
| `ScheduleCatchupLimit`       | 100                                                                                                                                          | 1 through 10,000                                  |
| `ShutdownGrace`              | 25 seconds                                                                                                                                   | 0 through 1 day                                   |

Each upper bound of "and more" is `int.MaxValue` milliseconds. `DisableRegistry = true` turns off
the worker registry. `PollingOnly = true` opens no listener. On a pooled data source, `Max Pool Size` caps the default
`Cohorts` ([.NET worker](fast-tier.md#net-worker)). `RetryDelay` is a delegate over the attempt and the
`ClaimedTask` that returns a `TimeSpan?`. The worker rounds the delay to the nearest millisecond,
half up, and `null` keeps the persisted policy. A negative delay, or one that rounds above
2,147,483,647 milliseconds, throws `ArgumentOutOfRangeException` before `fail_v1` (ADR 0111). `Json` sets the JSON options of payloads and
results. `LoggerFactory` sets the `ILoggerFactory`. With `null`, the worker writes JSON lines to
standard output (ADR 0131).

Three methods register a handler:

- `Handle<TPayload, TResult>(taskType, Func<HandlerContext, TPayload, Task<TResult>>)`.
- `Handle<TPayload>(taskType, Func<HandlerContext, TPayload, Task>)`, whose result is JSON `null`.
- `Handle<TPayload>(ITaskHandler<TPayload>)`, which reads `TaskType` from the handler.

A handler registers before the first run. A call after the first run throws
`InvalidOperationException`. A second registration of a task type replaces the first. The type
parameter carries the full payload type, including its type arguments. The worker releases a claimed
task that has no handler through `release_owned_v1`, and it logs `workhorse.handler.missing`.

#### .NET handler threads

The worker starts each claimed task with `Task.Run`, so each handler runs on the .NET thread pool.
A synchronous prefix in a handler does not block dispatch. Slot accounting bounds the claimed tasks
to `Concurrency`. The worker keeps overlapping batched claims in flight, and one claim waits for a
quarter of the slots. Thus at most four claims are in flight.

The heartbeat thread is named `workhorse-heartbeats`, the thread of its held connection is named
`workhorse-heartbeat-connection`, and the listener thread is named `workhorse-listener`. Each is a
background thread, so a thread that does not end in time does not keep the process alive.

A handler that blocks a thread-pool thread can starve the pool, and the pool adds threads slowly.
The heartbeat stays safe on its own thread, but dispatch and other handlers slow down. A blocking
handler should await its I/O.

.NET has no global interpreter lock, so CPU-bound handlers run in parallel in one process. The SDK
has no process supervisor.

#### .NET running and stopping

- `RunAsync(stoppingToken)` claims until the token is cancelled, and then drains.
- `RunOnceAsync()` claims until a claim returns no task with a handler, and then drains. It opens no
  listener, and it runs a maintenance pass before it claims when the maintenance interval elapsed. It
  returns `true` only when it ran a task whose type has a handler.
- `DisposeAsync()` stops the worker and waits for the run to drain. It never throws the error of the
  run.
- `IsRunning` is `true` from the start of `RunAsync` or `RunOnceAsync` until it returns or throws,
  including the drain. A second run while one runs throws `InvalidOperationException`.
- `Pause()` and `Resume()` change a local pause. `IsPaused` is also `true` while an operator pause
  holds. The worker reads the operator pause from `register_worker_v2` at each registry refresh.

A long-running worker starts its first claim beside its startup maintenance pass, as
[ADR 0078](../decisions/0078-start-a-long-running-workers-first-claim-beside-its-startup-maintenance-pass.md)
requires. The worker registers with `sdk_language` `csharp`. It reads `sdk_version` from the
`AssemblyInformationalVersionAttribute` of the core, which holds the train version. The registry
refresh interval defaults to 5 seconds. A failed registry write logs
`workhorse.worker.registration_failed` and raises the `RegistrationError` event, and the run
continues. A maintenance failure ends the run, and `RunAsync` throws it after the drain.

After the token is cancelled, the worker shuts down in this order:

1. It claims nothing new. It waits for the claims in flight until the shutdown deadline.
2. It closes its listener subscription. The shared listener gives its connection back to the pool
   when the last worker on the data source leaves.
3. It writes a draining registration, and waits up to `ShutdownGrace` for running handlers.
4. A task that the thread pool never started goes back to its queue through `release_owned_v1`,
   which charges no attempt.
5. The worker sets `CancelReason.Shutdown` and cancels the token of each running handler.
6. It waits the 250 millisecond unwind window.
7. It abandons each handler that still runs, and stops renewing its lease. The lease then expires,
   unless a release or a settlement of that attempt still finishes.
8. It gives up its heartbeat reservation and deregisters the worker.
9. `RunAsync` throws `ShutdownIncompleteException` if it abandoned a handler. `Abandoned` is the
   count.

The default `ShutdownGrace` is 25 seconds. The total stop time is `ShutdownGrace` plus the 250
millisecond unwind window. A zero `ShutdownGrace` ends the wait of step 3 at once, so the whole stop
ends within the unwind window. The wait for the claims in flight in step 1 uses part of that window,
so the handlers that step 5 cancels can get less than 250 milliseconds to return. With the defaults,
that is 25.25 seconds, which fits inside the 30 second default `HostOptions.ShutdownTimeout`. Every
wait after the grace ends by then. Cancellation is cooperative: the worker never aborts a thread.

The stop does not cancel a release or a settlement that still runs at the end of the unwind window.
The statement can finish after `RunAsync` returns, and its task then goes back or completes at once.
The worker's own statements use the run's statement token, never the handler's token. A timer
requests its cancellation at the latest local lease end of the attempts still in flight at the end
of the drain. If a statement still waits for a pool connection or a lock then, the cancellation ends
it, and the task stays `active` until recovery. Nothing on the stop path waits for that timer
([ADR 0107](../decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md)
amendment of 2026-10-22).

The worker installs no signal handler. The Generic Host is the process entry point, as the
[.NET hosting](#net-hosting) section describes. A program without a host calls `RunAsync` with a
token that it cancels itself.

#### .NET failure settlement

No handler exception leaves `RunAsync`. Thus a `BackgroundService` that awaits it does not stop the
host for a handler fault.

- An exception from a handler fails the attempt through `fail_v1`. The failure name is the type name
  of the exception without a generic arity suffix. If that name holds a character of
  `forbiddenNameCharacters`, such as `<`, the name is `Exception`. The `message` field is
  `exception.Message`, and the stack is `exception.ToString()`, which holds each inner exception.
- The worker replaces each NUL and each lone surrogate in the `message` and `stack` fields with U+FFFD.
  Redaction follows the `RedactErrorDetails` of the claimed task.
- A `ConflictException` fails the task with no further attempt, through `fail_v1` with a retry delay
  of -1. The worker also finds a conflict that a wrapper holds. It follows `InnerException` to a
  depth of 16 exceptions, including the outer exception. The envelope `name` is then the name of the
  conflict, and `message` and `stack` stay those of the outer exception.
- If the handler's `CancelReason` is `CancelReason.Shutdown` when the handler returns, each
  handler exception releases the task through `release_owned_v1`. A result that the task cannot
  store also releases it. The cancellation decides this, not the type of the exception (ADR 0117).
  A batch member records the reason when the batch handler returns, before
  `record_batch_failure_v1`. A handler that fails before the cancellation keeps its usual
  settlement.
- A `LeaseLostException` settles nothing, because the fence already refuses the write.
- Before it completes a task, the worker checks the result. A NUL character fails the attempt with
  `<task type> result contains a NUL character, which PostgreSQL jsonb cannot store`. A result that
  the result schema of the payload contract refuses throws `ContractValidationException`. A result
  over the `ResultMaxBytes` of the task throws `ValueSizeLimitException`. The retry policy applies to
  each, unless the shutdown cancellation came first. Then the task goes to `release_owned_v1`.

.NET has no exception type that a program must not catch. So no handler exception ends the run,
and a batch handler exception fails each task in its batch. `RunAsync` throws only for a fault of the worker itself, after the drain:

- a failed maintenance pass;
- a `WorkerStartupException` or a `CompatibilityException`;
- a failed statement of the worker;
- `ShutdownIncompleteException`.

### .NET batch handlers

Two methods register a batch handler:

- `HandleBatch<TPayload>(taskType, BatchOptions, Func<IReadOnlyList<BatchHandlerItem<TPayload>>,
  CancellationToken, Task<IReadOnlyList<BatchHandlerOutcome>>>)`.
- `HandleBatch<TPayload>(IBatchHandler<TPayload>, BatchOptions)`, which reads `TaskType` from the
  handler.

`BatchOptions` has two `required` properties. `HandleBatch` checks them when it registers the
handler.

- `MaxSize` is 1 through 100, and at most `Concurrency`. A value out of range throws
  `ArgumentOutOfRangeException`.
- `Linger` is a `TimeSpan` of 0 through 60 seconds in whole milliseconds. Another value throws
  `ArgumentException`.

The worker groups the waiting tasks of one type by queue. It orders a batch by descending priority,
and then by claim order. A full batch dispatches at once. Otherwise the linger deadline of the first
waiting task dispatches it. During a drain, a lingering task stops when every admitted task of its
type and queue has arrived. The worker checks again every 50 ms.

A cancel request or a lease loss can cancel the `CancellationToken` of a waiting task. Then the
worker removes that task from its waiting list at once. The task settles with an
`OperationCanceledException` of its own token, and the handler never gets it. If the token is
cancelled before the task arrives, the task settles in the same way and does not join a batch. The
other waiting tasks keep their order and their linger deadline. A task that the worker selected for
a batch stays in that batch, and the handler reads its `CancellationToken`.

The rule also applies to the `CancelReason.Shutdown` cancellation at the drain deadline. Before that
point, the drain flush dispatches a lingering batch when all its tasks have arrived. A task that still
waits at the deadline leaves its batch, and the worker releases it to its queue without a charged
attempt. The handler does not run it.

Each `BatchHandlerItem` holds the `Payload` and its own `BatchHandlerContext`. The handler returns
one outcome for each item, in item order: `new BatchSucceeded(result)` or `new BatchFailed(error)`.
`BatchFailed` refuses a `null` error.

- A thrown exception fails every task in the batch with that exception.
- A `null` list, a list of the wrong length, or a `null` element fails every task with a
  `WorkhorseException` that names the problem.
- The worker cancels the batch token after it cancels the token of every member. If the handler then
  throws an `OperationCanceledException` of the batch token, each member settles as if its own token
  was cancelled.
- Every task in the batch still settles under its own lease and fence.

The worker records `record_batch_dispatch_v1` before the call, and `record_batch_failure_v1` after a
whole-batch failure. A failed evidence write logs `workhorse.handler.batch_evidence_failed`.

`BatchHandlerContext` exposes `Task`, `CancellationToken`, `CancelReason`, `GetCheckpointAsync`, both
`CheckpointAsync` forms, `GetProgressAsync`, `SetProgressAsync`, and `TaskGroup`. It has no wait or
child method. Each member of a batch has its own context, so each write is fenced on the lease of
that member.

### .NET hosting

`Workhorse.Hosting` connects the SDK to a Generic Host application. The Generic Host is the process
entry point of .NET: its `ConsoleLifetime` handles `SIGINT`, `SIGQUIT`, and `SIGTERM`, and stops the
hosted worker, which drains. Thus the core has no process helper.

| Method                                                         | Registers                                                                                           |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `IServiceCollection.AddWorkhorse(IConfiguration)`              | `Queue` and `Admin` singletons, and `QueueOptions` and `WorkerOptions` from the `Workhorse` section |
| `IServiceCollection.AddWorkhorseWorker(configure)`             | The hosted worker, a `BackgroundService`. `configure` receives a `WorkerHandlers`                   |
| `IServiceCollection.AddWorkhorseHandler<THandler, TPayload>()` | `THandler` as a scoped service and as a handler of the hosted worker                                |
| `IHealthChecksBuilder.AddWorkhorse()`                          | The `workhorse` health check                                                                        |

`AddWorkhorse` resolves an `NpgsqlDataSource` from the container, for example one that
`AddNpgsqlDataSource` registered. `Workhorse:DataSourceKey` selects a keyed data source. If the
container has no matching data source, the first resolution throws `InvalidOperationException`. A
`Queue` or `Admin` that the application registers first stays. `AddWorkhorseWorker` throws
`InvalidOperationException` when `AddWorkhorse` did not come first.

A process runs a worker only when it calls `AddWorkhorseWorker`. No configuration key turns the
worker on or off. If handlers are registered and no worker is, the host logs
`workhorse.hosting.no_worker` once at startup.

`WorkerHandlers.Handle` registers a delegate handler, and `WorkerHandlers.Configure(Action<IServiceProvider,
Worker>)` runs code on the worker before its first run. The hosted worker applies the
`AddWorkhorseHandler` handlers first, and then the `WorkerHandlers` registrations. So a delegate
handler replaces a service handler of the same task type.

For each attempt of a service handler, the worker creates an `AsyncServiceScope` and resolves the
handler in it. The scope ends when the handler's task completes, before the worker writes the
settlement. So a handler can take a scoped service, such as a `DbContext`. At startup, the worker
resolves each handler once in its own scope to read `TaskType`.

The hosted worker calls `Worker.RunAsync(stoppingToken)` in `ExecuteAsync`. At startup it logs
`workhorse.hosting.shutdown_timeout` once if `HostOptions.ShutdownTimeout` is less than
`ShutdownGrace` plus the 250 millisecond unwind window. Keep `HostOptions.ShutdownTimeout` above
that sum. The default 30 second timeout is above the default 25.25 seconds.

| Run outcome                       | Action                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `RunAsync` throws                 | Logs `workhorse.hosting.worker_failed`, sets `Environment.ExitCode` to 1, and throws the error again            |
| `RunAsync` returns without a stop | Logs `workhorse.hosting.worker_ended`, sets `Environment.ExitCode` to 1, and throws `InvalidOperationException` |
| `RunAsync` returns after a stop   | Nothing                                                                                                         |

The default `BackgroundServiceExceptionBehavior.StopHost` then stops the host, and the process exits
with a failure status.

If the application disposes the host without `StopAsync`, the hosted worker drains as a requested
stop. The disposal first waits for `Worker.DisposeAsync`, and then for `ExecuteAsync`. So the phase
that the health check reads, the log events, and `Environment.ExitCode` are final when the disposal
returns. The disposal does not throw the run's error again, because `ExecuteAsync` already logged it.

The `workhorse` health check opens a new connection and runs the compatibility query on it. It
reports the failure status of its registration, `Unhealthy` by default, in these cases:

- The database is unavailable.
- The schema is not compatible.
- The hosted worker stopped without a stop request.
- The hosted worker abandoned a handler at shutdown.

The `Workhorse:*` configuration keys and their defaults:

| Key                                           | Type        | Default       |
| --------------------------------------------- | ----------- | ------------- |
| `Workhorse:DataSourceKey`                     | `string?`   | `null`        |
| `Workhorse:Queue:DefaultQueue`                | `string`    | `"default"`   |
| `Workhorse:Worker:Queues`                     | `string[]`  | `["default"]` |
| `Workhorse:Worker:WorkerName`                 | `string?`   | `null`        |
| `Workhorse:Worker:Concurrency`                | `int`       | 1             |
| `Workhorse:Worker:Cohorts`                    | `int`       | 0             |
| `Workhorse:Worker:Lease`                      | `TimeSpan`  | `00:00:30`    |
| `Workhorse:Worker:Heartbeat`                  | `TimeSpan?` | `null`        |
| `Workhorse:Worker:PollInterval`               | `TimeSpan?` | `null`        |
| `Workhorse:Worker:PollingOnly`                | `bool`      | `false`       |
| `Workhorse:Worker:MaintenanceInterval`        | `TimeSpan`  | `00:00:01`    |
| `Workhorse:Worker:MaintenanceRoutineInterval` | `TimeSpan`  | `00:01:00`    |
| `Workhorse:Worker:RegistryInterval`           | `TimeSpan`  | `00:00:05`    |
| `Workhorse:Worker:DisableRegistry`            | `bool`      | `false`       |
| `Workhorse:Worker:ScheduleNamespaces`         | `string[]`  | `[]`          |
| `Workhorse:Worker:ScheduleCatchupLimit`       | `int`       | 100           |
| `Workhorse:Worker:ShutdownGrace`              | `TimeSpan`  | `00:00:25`    |

A configured list key replaces its default list. Binding refuses the key of the heartbeat opt-out,
which 0.11.0 removed, with an `InvalidOperationException` that names the removal. `api/dotnet.txt` records each key in its last
section.

Configuration sets only these keys. `QueueOptions` and `WorkerOptions` bind the listed keys of
their sections and no other key. Another property of the options, `Json`, `RetryDelay`, or
`LoggerFactory`, is set in code. The list below states when a section that names one is refused
with an `InvalidOperationException`. The error names the section and says to set the option in code. Before this rule,
a `Json` section gave a `JsonSerializerOptions` with the general defaults in place of the Web
defaults (SM-2041). A key that names no option property stays ignored.

- `AddWorkhorse` refuses a `Json` section, in any form.
- The first read of the worker options refuses each code-only section. A `RetryDelay` or
  `LoggerFactory` key with no child key stays accepted, as the binder accepted it. Thus a host that
  never reads the worker options keeps working with such a section.
- The queue options follow a reload of their listed keys, as before. A `Json` section that a reload
  or a later configuration source adds never reaches the queue options, and no refusal runs in the
  change callback. The worker options do not follow a reload.

### .NET EF Core transactions

`Workhorse.EntityFrameworkCore` lets an enqueue join a `DbContext` transaction.
`DatabaseFacade.GetWorkhorseConnection()` returns `database.GetDbConnection()` as an
`NpgsqlConnection`. It throws `InvalidOperationException` if the provider is not Npgsql, or if the
connection is not open. A `DbContext` with a current transaction always has an open connection.

The caller passes the connection to `Queue.Using`:

1. The caller begins a transaction with `db.Database.BeginTransactionAsync`.
2. It saves its own rows with `SaveChangesAsync`.
3. It calls `queue.Using(db.Database.GetWorkhorseConnection()).EnqueueAsync(...)`.
4. It commits with `transaction.CommitAsync`.

Npgsql runs the enqueue inside the transaction that EF Core opened. So the task commits and rolls
back with the rows of the caller. The caller-form cancellation rule of
[.NET connections](#net-connections) applies.

`GetWorkhorseConnection` does not require `database.CurrentTransaction` (ADR 0107). On a connection
that the application opened with `Database.OpenConnection()` and no transaction, the enqueue runs in
autocommit. The task commits at once, and a later rollback does not remove it.

A retrying execution strategy, such as the one that `EnableRetryOnFailure()` sets, refuses a
transaction that the application begins outside the strategy. `BeginTransactionAsync` succeeds,
but the first `SaveChangesAsync` in that transaction throws `InvalidOperationException` before any
Workhorse call. The application puts the whole block in
`Database.CreateExecutionStrategy().ExecuteAsync(...)`. The strategy runs the block again after a
transient failure, so each run clears the change tracker first.

```csharp
public async Task CreateAccountWithRetriesAsync(
    AccountsDbContext db, string id, string email, CancellationToken cancellationToken)
{
    var strategy = db.Database.CreateExecutionStrategy();
    await strategy.ExecuteAsync(async () =>
    {
        // The strategy can run the block again, so each run starts with no tracked rows.
        db.ChangeTracker.Clear();
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        db.Accounts.Add(new Account { Id = id, Email = email });
        await db.SaveChangesAsync(cancellationToken);
        await queue.Using(db.Database.GetWorkhorseConnection())
            .EnqueueAsync("account.created", new { accountId = id }, cancellationToken);
        await transaction.CommitAsync(cancellationToken);
    });
}
```

The strategy runs the block again only for an exception that its `ShouldRetryOn` classifies as
transient. The Npgsql strategy accepts an `NpgsqlException` with `IsTransient`, and EF Core reads
the `InnerException` of a `DbUpdateException` only. The caller form of `Queue` throws
`DatabaseException` for a driver error, with the `NpgsqlException` as `InnerException`
([.NET errors](#net-errors)). Thus a transient failure during `EnqueueAsync`, such as a
`serialization_failure`, does not make the default strategy run the block again. The transaction
rolls back, and the application gets the `DatabaseException`.

`DatabaseException.IsTransient` reads `IsTransient` of the `InnerException` when it is an
`NpgsqlException`, and is `false` in all other cases (SM-2055). The wrap does not change. An
application that wants a second run derives a strategy from `NpgsqlRetryingExecutionStrategy` and
accepts the transient `DatabaseException` in `ShouldRetryOn`:

```csharp
public sealed class WorkhorseRetryingExecutionStrategy(ExecutionStrategyDependencies dependencies)
    : NpgsqlRetryingExecutionStrategy(dependencies)
{
    protected override bool ShouldRetryOn(Exception? exception) =>
        exception is DatabaseException { IsTransient: true } || base.ShouldRetryOn(exception);
}
```

The context then uses
`npgsql.ExecutionStrategy(dependencies => new WorkhorseRetryingExecutionStrategy(dependencies))` in
place of `EnableRetryOnFailure()`.

`TransactionExamplesTests` in `dotnet/examples/Workhorse.Examples.Tests/` runs this block with
`EnableRetryOnFailure()`. It also checks that `SaveChangesAsync` throws in a transaction that begins
outside the strategy. A third test injects one `serialization_failure` during `EnqueueAsync`. It
checks that the block runs one time, and that no account and no task remain (SM-2014). A fourth
test injects the same failure under `WorkhorseRetryingExecutionStrategy`. It checks that the block
runs two times, and that one account and one task remain (SM-2055).

### .NET telemetry

The core emits through `System.Diagnostics.ActivitySource` and `System.Diagnostics.Metrics.Meter`.
Both use the instrumentation name `workhorse` and the SDK version. The core has no OpenTelemetry
package dependency. Without a listener, the source starts no span and an instrument records
nothing. An application that uses OpenTelemetry calls `AddSource("workhorse")` and
`AddMeter("workhorse")`.

`Queue` starts a `workhorse.enqueue` span. It injects the W3C trace context of that span through
`DistributedContextPropagator.Current`, and stores it with each task. It stores no context larger
than 1,024 bytes, and no context without `traceparent`. The worker extracts the context and starts
its handler span with the enqueue as parent. The worker emits the `workhorse.claim`,
`workhorse.handler`, `workhorse.complete`, `workhorse.retry`, `workhorse.maintenance`, and
`workhorse.recovery` spans. Each span, attribute, and instrument name is in `api/telemetry.txt`.

The worker logs through `ILogger` from `Microsoft.Extensions.Logging.Abstractions`. The queue writes no
log.
Each log record has an event name, such as `workhorse.worker.started` or
`workhorse.task.release_failed`. A worker without `WorkerOptions.LoggerFactory` writes each record
to standard output as one JSON line
([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).

### .NET values and JSON

Payloads, results, checkpoints, wait values, and progress are JSON values. The core reads and
writes them with `System.Text.Json`. `QueueOptions.Json` and `WorkerOptions.Json` take a
`JsonSerializerOptions`. The default is `JsonSerializerDefaults.Web` with `NumberHandling` set to
`JsonNumberHandling.Strict`. So the SDK writes camelCase names, reads names without case, and never
reads a number from a string. A typed value is a type parameter, and an untyped value is a
`JsonElement`.

The SDK writes with a copy of the caller's options that adds internal converters. Each refusal is an
`ArgumentException` before the writer sees the value.

- A non-finite `double`, `float`, or `Half` is refused. The SDK never writes such a value as a
  string.
- Options whose `NumberHandling` includes `AllowNamedFloatingPointLiterals` are refused.
- A lone surrogate in a string, a `char`, a dictionary key, or a property name is refused.
- A `JsonNode`, `JsonElement`, or `JsonDocument` value is checked at every depth.
- The SDK refuses a `System.Numerics.BigInteger` at every depth, also as a `BigInteger?`, an
  `object` member, or a dictionary key. Without this converter, `System.Text.Json` writes the
  properties of the struct as an object, and the reader gets no number (SM-1746).

A `[JsonNumberHandling]` attribute on a property keeps these checks: the SDK binds finite-number
converters for the handling that the attribute selects. A property attribute that selects its own
converter, such as `[JsonConverter]`, bypasses these converters. Such a converter must not write a
non-finite number.

A JSON integer beyond 2^53 - 1 survives a .NET round trip as a `long` or a `decimal`. It still
rounds in a TypeScript or Go worker. `BigInteger` is not a supported payload type. The SDK adds its
`BigInteger` converter after the converters of the caller. If the caller adds a
`JsonConverter<BigInteger>` to the options or to a property, the SDK writes with that converter.
The caller then owns the JSON text of the value, and the read uses the same converter.

A payload contract validates the JSON text, not the .NET object. Two option sets that write the same
JSON text give the same result. A naming policy changes the JSON text. So it changes each checkpoint
input fingerprint, and it can change the result of a payload contract.

`Checkpoints.InputFingerprint<T>(input)` and `Checkpoints.InputFingerprint<T>(input,
JsonSerializerOptions)` return the SHA-256 digest of the RFC 8785 canonical JSON of a checkpoint
input. The one-argument overload uses the SDK default options. The two-argument overload throws
`ArgumentNullException` for `null` options. Each throws `ArgumentException` for a value that is not
JSON, or for a number of more than 2^53 - 1 in magnitude. Trimming and Native AOT are not supported.

### .NET handler context

`HandlerContext` holds the durable calls. `Task`, `CancellationToken`, `CancelReason`, and
`TaskGroup` make no protocol call. The worker sets `CancelReason` before it cancels the token, so a
token callback always reads a reason. `CancelReason` is `Requested`, `DeadlineExceeded`,
`ExecutionTimeout`, `LeaseLost`, `Suspended`, or `Shutdown`.

| Call                                                                                                | Behavior                                                                                                                          |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `GetCheckpointAsync(name)`                                                                          | Returns the stored `TaskCheckpoint`, or `null` when none exists.                                                                  |
| `CheckpointAsync<T>(name, operation)` and `CheckpointAsync<T>(name, options, operation)`            | Returns the stored value, or runs the operation and saves its result through `save_checkpoint_v2`. `null` is stored and replayed. |
| `SetProgressAsync<T>(value)`                                                                        | Calls `update_progress_v1` and returns the stored `TaskProgress`.                                                                 |
| `GetProgressAsync()`                                                                                | Returns the latest `TaskProgress`, or `null` before any report.                                                                   |
| `SleepAsync(name, duration)`                                                                        | Accepts a `TimeSpan` of 1 millisecond through 365 days. Calls `schedule_wait_v2`.                                                 |
| `SleepUntilAsync(name, time)`                                                                       | Accepts a `DateTimeOffset` at most 365 days ahead, truncated to milliseconds. Calls `schedule_wait_v2`.                           |
| `WaitForSignalAsync<T>(name, timeout)` and `WaitForHumanAsync<TContext, T>(name, context, timeout)` | Take a `TimeSpan?` timeout from 1 millisecond through 7 days. `null` selects 7 days, or an earlier task deadline.                 |
| `RunChildAsync<TPayload, T>(name, taskType, payload, options)`                                      | Takes `EnqueueOptions` less idempotency, debounce, throttle, and dependencies, and calls `create_child_v2`.                       |
| `RunChildrenAsync(children)` and `RunChildrenAllAsync(children)`                                    | Take at most 100 `ChildRequest` values with unique names, and call `create_children_v2` with mode `settled` or `all_success`.     |

C# converts a `DateTime` to the `time` of `SleepUntilAsync` implicitly. If the `Kind` of the
`DateTime` is `Local` or `Unspecified`, the conversion uses the offset of the host. The
[.NET SDK](#net-sdk) section gives the rule and the opt-in build warning.

A durable method takes no `CancellationToken`. Its statement runs to its end also when the worker
cancels the handler, and only the stop-path deadline can cancel it. Only the checkpoint operation
receives the handler's token. An exception from the operation passes through unchanged, and the
context saves nothing. `CheckpointOptions.Input` gives a checkpoint its input, and a `null` input is
the JSON value `null`. Only a call without options has no input.

`RunChildrenAsync` maps each name to a `ChildOutcome`, whose `Status` is `ChildStatus.Succeeded`,
`Failed`, or `Canceled`. `RunChildrenAllAsync` maps each name to its result as a `JsonElement`. If
the child queue is omitted, it is the queue of the parent task. `TaskGroup.GetAsync()` and
`TaskGroup.AddAsync(requests)` read and add to the group of the task.

- A checkpoint, wait, or child name contains 1 through 200 Unicode code points. An invalid name
  throws `ArgumentException` before the operation runs and before any statement.
- Signal and human wait names also have no leading or trailing whitespace or NUL.
- The human context holds at most 65,536 bytes of canonical JSONB text.
- A child set of more than 100 children throws `LimitExceededException`. Duplicate child names throw
  `ArgumentException`.
- On a fast-tier queue, each durable write throws `FastTierUnsupportedException` before any
  statement. The name check runs first.

Concurrent calls with one name share the write of the first call. A request that does not match
throws `ConflictException`. If both calls of a checkpoint have an input, different fingerprints
throw `CheckpointInputConflictException`.

#### .NET errors

Every exception that the SDK throws derives from `WorkhorseException : Exception`, except the
standard argument exceptions, `InvalidOperationException`, and `OperationCanceledException`. The set
mirrors the Ruby errors type for type, with names that end in `Exception`.

| Status or condition | Exception                                                          |
| ------------------- | ------------------------------------------------------------------ |
| `stale`             | `LeaseLostException`                                               |
| `conflict`          | `ConflictException`                                                |
| `input_conflict`    | `CheckpointInputConflictException`, a `ConflictException`          |
| `already_waiting`   | `AlreadyWaitingException`                                          |
| `limit_exceeded`    | `LimitExceededException`                                           |
| `rate_limited`      | `ProgressRateLimitedException`, whose `RetryAfter` is a `TimeSpan` |
| `result_too_large`  | `ChildResultLimitExceededException`                                |
| Undefined status    | `UnexpectedStatusException`                                        |

Before each durable write, the context checks the cancellation reason. If the reason is `LeaseLost`,
it throws `LeaseLostException`. For any other reason, it throws `CancelledException`. Reads and
checkpoint replays return without that check.

The SDK maps an `NpgsqlException` to a `WorkhorseException` by SQLSTATE.

| SQLSTATE             | Exception                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `P1001`              | `EnqueueIdempotencyConflictException`                                                       |
| `P1002`              | `RedriveIdempotencyConflictException`                                                       |
| `P1003`              | `DependencyCycleException`                                                                  |
| `P1005`              | `DependencyLimitExceededException`                                                          |
| `P1006`              | `PurgeIdempotencyConflictException`                                                         |
| `P1007`              | `FastTierUnsupportedException`, with `Queue`, `Feature`, and `Ordinal`                      |
| `P1008`              | `TaskGroupClosedException`, with `GroupId`, `Reason`, and `State`                           |
| `P1009`              | `TaskGroupLimitExceededException`, with `GroupId`, `Limit`, `Requested`, and `Total`        |
| `P1010`              | `TaskGroupMembershipConflictException`, with `GroupId`, `MemberOf`, `TaskId`, and `Ordinal` |
| `0A000` from a claim | `IsolationLevelException`, which names the isolation level                                  |
| Any other            | `DatabaseException`, with `SqlState`, `IsTransient`, and the original as `InnerException`   |

The exceptions for `P1001`, `P1002`, `P1003`, `P1005`, `P1006`, `P1008`, `P1009`, and `P1010` derive
from `DiagnosedException`. Its `Details` holds the decoded JSON object of the diagnostic details.

`DiagnosedException.Details` and the typed fields arrive with the default Npgsql settings. Npgsql
hides DETAIL unless the connection string asks for it. But each raise of `P1001` to `P1010`, except
`P1004`, also sets HINT to the same JSON text as DETAIL. `SqlStates.Translate` reads DETAIL first.
If DETAIL is not a JSON object, it reads HINT. On a schema before version 77, the typed fields keep
their fallback values: `FastTierUnsupportedException.Queue` and `.Feature` are `unknown`, and
`Details` is empty. The exception keeps its type
([Diagnostic details in DETAIL and HINT](#diagnostic-details-in-detail-and-hint)).

#### .NET suspension

A `scheduled` sleep, a `waiting` signal or human wait, and a `created` child suspend the handler.
The context submits `suspended_for_wait` or `suspended_for_child` to the attempt arbiter. It sets
`CancelReason.Suspended`, cancels the token, and throws the internal `SuspensionException`.

`SuspensionException` derives from `OperationCanceledException`, so `finally` blocks and `using`
declarations run. .NET has no exception type that `catch (Exception)` does not catch. So after the
handler returns or throws, the worker reads the arbiter, not the exception. If the handler caught the
suspension and then returned or threw, the worker ignores the result. It logs
`workhorse.handler.signal_swallowed` at `Warning`. `SuspensionException` is not part of the public
surface.

## Documentation and release checks

These checks test the README files, the documentation examples, and the install commands.

### README alignment

`scripts/readme-alignment.test.ts` derives SDK support sentences from `support.json`. It derives the
Go pgx claim from `go/go.mod`. It derives the Rust claim from `rust-version` in `rust/Cargo.toml`.

It requires that the TypeScript, Python, Go, and Rust README code blocks are exact excerpts of their
release-tested quickstart files. `pnpm check` runs this focused test before the repository test
suite.

The test derives the .NET claim from `TargetFramework` in `dotnet/Directory.Build.props`. It requires
that each C# fence of `dotnet/README.md` is an excerpt of
`dotnet/examples/Workhorse.Examples/Readme/ReadmeExamples.cs`, without the indentation of each line.
`Workhorse.Examples.Tests` runs those regions against PostgreSQL.

### TypeScript documentation examples

`scripts/typescript-doc-examples.test.ts` compiles the TypeScript `ts` fences with `strict: true`.
It covers both READMEs, the site introduction, and the child-task guide. It resolves
`@stablemates/workhorse` to `typescript/core/src/index.ts` and declares application helpers in a
typed harness.

The TypeScript quickstart is `typescript/examples/quickstart.ts`. Before the packed consumer runs
it, the consumer type-checks it under the same strict settings.

### Install commands

`support.json` also owns the install commands under its `install` key:

| Key            | Command                                                               |
| -------------- | --------------------------------------------------------------------- |
| `node`         | `npm install @stablemates/workhorse`                                  |
| `python`       | `pip install stablemates-workhorse`                                   |
| `go`           | `go get github.com/stablemates/workhorse/go`                          |
| `rust`         | `cargo add workhorse`                                                 |
| `schema`       | `npm exec --no -- workhorse schema install`                           |
| `schemaPinned` | `npx --package @stablemates/workhorse@1.5.0 workhorse schema install` |

The four language commands have no version. The two schema commands are the deployment tool, not an
adoption step. Their version must be equal to the SDK that the application depends on:

- `schema` gets this result because it resolves the binary from the `node_modules` of the
  project itself. `--no` requires that binary and never installs it.
- `schemaPinned` gets this result because it names the version. It is for a project that has no
  `node_modules`.

`scripts/install-commands.test.ts` requires each exact command on the surfaces that introduce the
product:

| Surface                                                                                                                       | Commands                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `README.md` and `typescript/core/README.md`                                                                                   | `node` and `schema`                                                                                  |
| The `dashboard`, `dashboard-server`, `drizzle`, `knex`, `kysely`, `otel`, `prisma`, and `typeorm` READMEs under `typescript/` | `node`                                                                                               |
| `python/README.md`                                                                                                            | `python` and `schemaPinned`                                                                          |
| `go/README.md`                                                                                                                | `go` and `schemaPinned`                                                                              |
| `go/examples/README.md`                                                                                                       | `go`                                                                                                 |
| `rust/README.md`                                                                                                              | `rust` and `schemaPinned`                                                                            |
| `dotnet/README.md`                                                                                                            | `schemaPinned`                                                                                       |
| `site/content/docs/installation.mdx`, `quickstart.mdx`, and `for-ai-agents.mdx`                                               | The four language commands and both schema commands; `installation.mdx` also states `schemaDownload` |
| `site/content/docs/api.mdx`                                                                                                   | Both schema commands                                                                                 |

`typescript/dashboard-contract/README.md` is exempt, because it installs a type-only development
dependency. If a published package gets a README that is not governed and not exempt, the test
fails.

Three sweeps cover every tracked Markdown and MDX file outside `docs/decisions/`:

1. No install command other than a `workhorse schema` command may name a version.
2. `install.schemaPinned` must name exactly the version in `typescript/core/package.json`.
   `install.schema` names no version.
3. No file may run the `workhorse` binary through `npx` without `--package`. Outside a project that
   already depends on `@stablemates/workhorse`, `npx` resolves that form to an unrelated package.

## PostgreSQL and runtime responsibilities

PostgreSQL owns canonical JSONB values, enqueue outcomes, claim selection, leases, fence tokens,
retry timing, lifecycle transitions, checkpoints, waits, dependency resolution, child lineage,
signal delivery, human completion, and structured SQL errors.

Each language runtime has these duties:

- It validates local arguments, registers handlers, bounds concurrency, and sends heartbeats.
- It attaches polling or notifications and delivers cancellation locally.
- It emits telemetry, maps errors, and drains during shutdown.

Batch handlers stay a runtime feature. The runtime assembles them from tasks with separate fence
tokens.

This page is the precise reference. It assumes some ideas: leases and fence tokens, at-least-once
delivery, cooperative cancellation, and the runtime/outcome split. For these ideas, start with
[`guides/000-start-here.md`](../guides/000-start-here.md).
