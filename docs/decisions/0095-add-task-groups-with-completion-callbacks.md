# ADR 0095: Add task groups with completion callbacks

- **Status:** Accepted
- **Date:** 2026-10-11
- **Amended by:** [ADR 0096](0096-count-task-group-outcomes-in-counter-shards.md) replaces the single
  group counter with counter shards. Its lock rules replace the counter rules in "Order of group
  changes", and it replaces the counter consequence about the hot-group benchmark.
  [ADR 0097](0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md) adds the queue rule:
  if an add from a handler to its task group names no queue, the task goes to the queue of the
  member task that adds it.
- **Related:** [ADR 0030](0030-distinguish-suspensions-gates-and-child-joins.md),
  [ADR 0051](0051-lead-with-durable-job-queue.md),
  [ADR 0055](0055-the-1-0-0-schema-boundary-adds-no-migration.md),
  [ADR 0075](0075-shape-the-ruby-sdk-as-one-gem-with-an-active-job-adapter.md),
  [ADR 0077](0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md)
- **Issue:** SM-1205. The peer research is SM-1201.

## Context

An application often enqueues many tasks and must do one more action when all of them finish. For
example, it imports 20,000 rows as 20,000 tasks and then sends one report.

Workhorse has two tools that join tasks, and each tool has a limit of 100 tasks:

- Dependency fan-in. A dependent task waits for a maximum of 100 prerequisites.
- `ctx.runChildren`. A parent task waits for a maximum of 100 child tasks.

The limit of 100 is correct for these tools. Each dependency edge takes row locks at enqueue, needs
cycle and cascade checks, and makes a failure cascade in the outcome transaction. A join of 20,000
tasks needs none of these costs. It needs one counter that decreases when each task becomes
terminal.

Many peer task queues have a feature that tracks a group of tasks and enqueues a callback when the
group finishes. The task queues for Ruby on Rails give it to users at no cost. SM-1201 compares
how 19 peer systems do this. Most of them agree on the semantics.

## Decision

Workhorse adds the **task group**. A task group is a set of full-tier tasks that Workhorse tracks
as one unit. A **member task** is a task in a task group. `CONTEXT.md` defines both terms.

### Scope

A task group is a task-queue feature under ADR 0051. It is not a workflow layer, and it does not
decide SM-891. A task group has no graph and no order between its members. The member handlers
share no application state.
Workhorse does not change the limits on dependencies and child tasks.

### When a member task is finished

A member task is finished when Workhorse writes its `workhorse.task_outcome` row: `succeeded`,
`failed`, or `canceled`. Workhorse writes that row one time, when the task becomes terminal. A
retry writes no outcome, so a retry never counts a task two times. Some outcomes have no retry,
for example a dependency rejection or a missed deadline. Workhorse decreases the group counter in
the same transaction.

### Order of group changes

Five changes affect a group: add, seal, cancel, a member outcome, and a purge of member tasks. Each
change locks the group row before it reads or changes the counter. Only the change from `sealed` to
`finished` enqueues the callbacks, so the callbacks run one time.

A seal and the last member outcome can occur at the same time. The lock puts them in order, and the
change that comes second finishes the group. After the seal, a running member task can still add
tasks. That member is not terminal, so the counter is 1 or more, and the group cannot finish first.

### Callbacks

A task group has a maximum of three callbacks. Each callback runs one time, after the last member
task is finished:

| Callback    | Runs when                                                                   |
| ----------- | --------------------------------------------------------------------------- |
| `onFinish`  | Every member task is finished.                                              |
| `onSuccess` | Every member task is finished and every member task `succeeded`.            |
| `onFailure` | Every member task is finished and one or more member tasks did not succeed. |

A `canceled` member task counts as "not succeeded". No callback runs at the first failure, and no
callback runs when each member task has run one time.

A callback is an ordinary enqueue request: queue, task type, payload, and options. The caller gives
it when it creates the group. Workhorse enqueues the callback task in the transaction that finishes
the group. The callback task can be on any queue, the fast tier included. It is not a member task.
Its payload is the payload that the caller gave. Its handler reads the group ID and the counts
through `ctx.taskGroup`. The group does not collect the results of its member tasks.

If a callback request has enqueue idempotency, debounce, or throttle options, Workhorse rejects the
create call. With these options, the enqueue could return a task that already exists, and the
callback would not run for this group. Workhorse does not need them, because it enqueues each
callback one time. A redrive of a callback task creates an ordinary task with no group link.

### Lifecycle

1. The caller creates the group. The group is `open`.
2. The caller adds tasks to the group. It can add tasks in one or more transactions.
3. The caller seals the group. The group is `sealed`.
4. When every member task is finished, Workhorse enqueues the callbacks. The group is `finished`,
   with the result `succeeded` or `failed`.

If the group has no member tasks when the caller seals it, the group finishes at once. The SDK
block form creates, adds, and seals in one transaction. After the seal, only a running member task
can add tasks to its group, through its handler context. If a caller adds a task to a finished or
canceled group, Workhorse rejects the add. An open group never expires.

### Membership rules

- A task is a member of one group at most.
- A task becomes a member only when it is enqueued. A caller cannot add a task that already exists.
- Member tasks can be on different queues and can have different task types.
- If a task is on a fast-tier queue, Workhorse rejects it as a member with `P1007`.
- A task that redrive creates is not a member, even if its source task was a member.
- If enqueue idempotency would return a task that already exists, Workhorse rejects the add. An
  idempotent retry of the same add to the same group returns the existing member task.
- Workhorse rejects debounce and throttle options on an add to a group.
- A member task can have prerequisites, child tasks, a delayed start, and durable waits. A child
  task or a dependent task of a member task is not a member.

### Operations

- `Admin.cancelTaskGroup` seals an open group, so no task can join it after the call, not even
  from a running member task. Then it cancels every member task that is not terminal. It takes an
  actor, a reason, and a request ID. The canceled member tasks count as "not succeeded", so the
  group finishes as usual and `onFinish` and `onFailure` run. If the group is already finished, the
  call changes nothing and returns the current state.
- If `Admin.purgeQueue` deletes a member task that is not terminal, the member counts as
  `canceled`. The purge decreases the group counter in the same transaction, so the group can
  finish. A purge thus gives the same result as `cancelTaskGroup` for the purged members.
- `Admin.listTaskGroupDrift` and `Admin.repairTaskGroupDrift` find and repair a group counter that
  does not agree with the member outcomes.
- A maintenance phase finds a sealed group whose member tasks are all finished but whose callbacks
  are not enqueued, and repairs it.
- The `terminal_storage` routine deletes a finished group and its membership rows after its
  callback tasks are terminal. It uses the retention period of terminal tasks. It never deletes an
  open group.
- The `terminal_storage` routine does not delete a member task while its group is not finished. A
  sealed group can wait longer than the retention period, and it needs its member outcomes when it
  finishes. A redrive of a member task or a callback task does not extend the retention of a
  finished group.

### Limits

| Limit                     | Value                                                                  |
| ------------------------- | ---------------------------------------------------------------------- |
| Member tasks in one group | 100,000. The hot-group benchmark can change this value before release. |
| Tasks in one add call     | 1,000, the same as bulk enqueue.                                       |
| Callbacks of each kind    | 1                                                                      |
| Callback payload          | The payload limits of every task.                                      |

Workhorse checks the member limit while the add holds the group row lock, so two adds at the same
time cannot go above it.

A task group cannot contain another task group. This ADR adds no column for nesting. A later
migration can add one.

### Visibility

- `getTaskGroup(id)` returns the state, the result, the counts (`total`, `succeeded`, `failed`,
  `canceled`, `pending`), and the times.
- `listTaskGroupMembers(id, page)` returns the member tasks one page at a time.
- `Queue` and `Admin` both have these two calls.
- Workhorse writes a history event when a group is created, sealed, finished, or canceled, when it
  enqueues a callback, and when it repairs a counter.
- The dashboard has a list of groups and a detail page for each group. Both show a progress bar
  from the counts. The detail page also shows the member tasks, the callback tasks, and the events.

### SDKs and release

All five SDKs get the feature. The Ruby SDK uses the block form and the callback names
`on_finish`, `on_success`, and `on_failure`, which Rails users already know.

ADR 0055 does not let 1.0.0 add a migration, so the feature must ship in a 0.x release. It ships in
the first 0.x release in which the SQL, all five SDKs, the dashboard, and the documentation are
complete. The migration can merge into `main` before that release, because migrations only add.

## Consequences

- An application can join more than 100 tasks without a change to the dependency or child limits.
- A group counter can become incorrect. The admin calls and the maintenance phase repair it, so a
  group that does not finish is visible and can be repaired.
- One counter row for each group can become a contention point when many member tasks finish at
  the same time. The hot-group benchmark measures this before the release. Workhorse adds counter
  shards only if the benchmark shows that they are necessary.
- A group with a member task that never becomes terminal never finishes. For example, a member
  task that waits for a prerequisite that never finishes stops its group. The documentation must
  say this.
- The word "batch" keeps its two current meanings: batch handlers and bulk enqueue. The batch
  handler documentation stops using "group" and "member" for the tasks in one dispatch.
- No progress chart over time is in the first release. It needs snapshots of the counts at
  intervals, which is new storage.

## Rejected alternatives

### Increase the dependency or child limit

The limit of 100 controls costs that grow with each edge. A larger limit makes each enqueue and
each outcome transaction slower, and a group does not need edges.

### Name the feature "batch"

Peer systems use "batch", so users know the word. But Workhorse already uses "batch" for batch
handlers, and `ctx.batchId` identifies one batch-handler dispatch. A task can be in a batch-handler
dispatch and in a group at the same time. The word would then have two meanings in one handler.

### Run the failure callback at the first failure

Some peers do this. Then a group can run its failure callback while member tasks still run, and a
second callback runs at the end. One callback after the last member task is easier to reason
about. A handler that must react at once can do so when it fails. A later ADR can add a
first-failure callback without a change to these three callbacks.

### Run a callback when each member task has run one time

This needs a counter for each attempt. It has no clear meaning for a member task that waits a long
time before its first run. Only peers that store their state in Redis, and one other peer, offer
it.

### Make a deduplicated task a member

A task would then join a group after it was enqueued, which breaks the membership rules. Silently
skipping the task would let a group finish without the work that the caller expects.

### Collect member results for the callbacks

The group would need a size limit for the collected results, and a large group would write one
very large row. The callback can read each member task through `listTaskGroupMembers`.

### Add a column for nested groups now

A column that no feature uses is a promise that Workhorse must keep after 1.0.0. A later migration
can add a nullable column at no cost.

## Amendment: a callback that fails to enqueue stays visible (2026-11-11)

A group finishes when its last member outcome commits. `finish_task_group_internal_v1` enqueues
each selected callback in a subtransaction. If that enqueue fails with a SQLSTATE that does not
start with `40` or `57`, it writes a `callback_failed` event, and the outcome commits. No routine
tries the callback again (SM-1955).

Three options were considered:

1. Record the callback as pending and let maintenance try it again.
2. Raise each callback enqueue error, so the last member outcome fails and its caller tries again.
3. Keep the behavior, and make the failure durable and visible.

Workhorse keeps option 3. `create_task_group_v1` already enqueues each callback request one time
and rolls it back, so a request that cannot enqueue fails the create. A later failure thus comes
from a change by an operator, for example a move of the callback queue to the fast tier when the
request has a concurrency key. A retry loop would try a request that the new configuration
refuses each time. Option 2 would block the outcome of a member task on a callback that cannot
enqueue.

The snapshot of `get_task_group_v1` adds `failure`, with `code`, `message`, and `failedAt`, to the
object of a callback that a finished group has no callback task for and a `callback_failed` event
for. The function reads the event, so the change adds no column. Each released reader reads only
`taskId` from a callback object, so the function keeps its suffix under ADR 0109. The event lives as
long as the group row, so maintenance deletes the record with the group after the outcome cutoff.
The `dashboard/v1` group documents do not show the failure yet.

## Amendment: a task group can have a name, and the group list has a search (2026-12-10)

A task group has only a UUID. The dashboard group list shows each group as an ID and a progress
bar, and an operator cannot find a group by what it does. The list filters only by state. The task
list has a search, but the group list does not. This ADR did not reject a name or a search. Its
scope did not include them.

### The name

- A task group can have a name. The name is a label for a person, for example
  `nightly import 2026-12-09`.
- The name is optional. PostgreSQL trims space, tab, line feed, carriage return, form feed, and
  vertical tab from the start and the end. After the trim, the name must have 1 to 200 characters,
  or the create call fails. Workhorse does not store an empty name as null. The SDKs do not trim
  or check the name, so all seven SDKs reject the same names.
- The name is not unique. Two groups can have the same name. A name does not make the create call
  idempotent.
- The caller gives the name in the create call. The name cannot change after the create call. No
  rename call exists.
- `workhorse.task_group` gets a nullable `name` column. A group that was created before this
  change has no name. Migration 0113 adds the column with no default and no check, so it scans no
  row. Only `create_task_group_v2` writes the column, and it checks each value.

### Successor functions

ADR 0109 fixes the arguments and the result columns of a released `_vN` function. Five functions
thus need a successor:

- `create_task_group_v2` adds `p_name text DEFAULT NULL` after the arguments of
  `create_task_group_v1`.
- `get_task_group_v2`, `seal_task_group_v2`, `cancel_task_group_v2`, and `task_group_for_task_v2`
  add a `name` result column after the columns of their `v1` functions.

Each `v1` function stays. `create_task_group_v1` calls `create_task_group_v2` with no name, and
`get_task_group_v1` reads `get_task_group_v2` without the name. `cancel_task_group_v2` runs
`cancel_task_group_v1` and then reads the group, so the two take the same locks in the same order.

All seven SDKs move to the successors, and the SDK schema floor rises to 112. Both create forms get
an optional name in the form that each language uses. Each read of a group returns the name: get,
seal, cancel, both create forms, and the group link of the handler context.

### The search

`dashboard_task_groups_v1` accepts an optional `search` key, and each group in its result gets a
`name` field. The input and the result are jsonb, so the function keeps its suffix under ADR 0109.

- The search uses the rules of the task list search. It is a case-insensitive `ILIKE` match on the
  name or on the group ID as text. `*` is a wildcard. Workhorse escapes `%`, `_`, and `!`.
- The search and the state filter can apply together.
- The search has no index. Retention deletes finished groups, so the table stays small.
- The dashboard group list gets a search box and a `q` address parameter, like the task list.
- The TypeScript CLI `admin task-groups` command gets a search option. It reads the same function.
- The `dashboard/v1` contract adds the `search` input and the `name` field.

### Not in this change

- No SDK gets a call that lists groups. No caller asked for one, and it is new 1.x API surface.
- The task list search does not match the name of the group of a task. That match needs a join in
  the task list query.
- A group has no tags or metadata. A key and value filter is a larger contract than a name.
- A name is not an idempotency key. An idempotent group create is a separate feature, with its own
  lock and retention questions.

## Amendment: retry failed callback enqueues (2026-12-15)

This replaces the no-retry decision of November 11 and the callback timing rule in ADR 0096.
A client needed a cleanup routine because a finished group could lose a callback. A queue change
is not the only cause. A temporary lock timeout or a missing grant can also prevent the enqueue.
Do not roll back the last member outcome. Keep the first attempt in the same transaction and
record a retry time on the group if that attempt fails. The tick retries only missing kinds.
The group lock and the unique callback row prevent a second task for the same kind.

Bound retries because a stored request can remain invalid. Keep the latest failure visible and
hold the group until the series ends. A callback can run hours later, after another callback.
Its handler must tolerate repeated execution. Use a separate SQL request to restart retries
after repair. No SDK change is necessary. Use the database audit log for that request. It changes
the schedule, not the group result, and adds no event kind that an earlier reader cannot decode.

Migration 0140 does not retry historical failures automatically. An application may already have
replaced them. Before migration, make any replacement path idempotent with the callback.
The group result, failure fields and tick response stay the same. Only new failures schedule work.
This is a patch fix for a lost enqueue. It does not change a governed signature or give a
handler an exactly-once guarantee. The SQL request for manual recovery is an internal helper,
not a new SDK operation or a stable SQL protocol entry.
