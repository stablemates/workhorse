# How do I run one task after many tasks finish?

<!-- scenario-names: imports, imports.row, imports.report, imports.attachment, imports.schema, schemas, imp-7 -->

An application often enqueues many tasks and must do one more action when all of them finish. For
example, it imports 20,000 rows as 20,000 tasks and then sends one report. A
[dependency](160-task-dependencies.md) and a [child set](170-child-tasks.md) can each join only a
small number of tasks.

A task group is a set of full-tier tasks that Workhorse tracks as one unit. A member task is a task
in a task group. A callback is a task that Workhorse can enqueue after every member task is
finished. The group does not decide the order of its member tasks, and the member tasks do not wait
for each other.

## Create a group and run a callback when it finishes

**Example.** An app imports the file `imp-7` with 20,000 rows. Each row is one `imports.row` task on
the queue `imports`. After the last row, the app must send one report.

1. The app calls `Queue.taskGroup` with an `onFinish` callback of the type `imports.report`. The
   builder function adds the row tasks in calls of 1,000.
2. In one transaction, Workhorse creates the group, enqueues the 20,000 member tasks, and seals the
   group.
3. Workers run the row tasks. 19,998 tasks succeed. Two tasks fail after their last retry.
4. The last row finishes. In the same transaction, Workhorse finishes the group with the result
   `failed` and tries to enqueue `imports.report`.
5. Once the enqueue succeeds, a worker runs `imports.report` to send the report.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-groups-finish-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/task-groups-finish-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-groups-finish-dark.png">
  <img src="../../site/public/diagrams/task-groups-finish-light.png" width="960" alt="The group finishes even if the report callback needs an enqueue retry">
</picture>

```ts
const rows = file.rows.map((row) => ({
  type: "imports.row",
  payload: { importId: "imp-7", row },
  options: { queue: "imports" },
}));

const { group } = await queue.taskGroup(
  {
    onFinish: {
      type: "imports.report",
      payload: { importId: "imp-7" },
      options: { queue: "imports" },
    },
  },
  (builder) => {
    for (let start = 0; start < rows.length; start += 1_000) {
      builder.add(rows.slice(start, start + 1_000));
    }
  },
);
```

A member task is finished when it becomes terminal: `succeeded`, `failed`, or `canceled`. A retry
does not finish a member task. A purge of a queue also finishes a member task: it counts the purged
task as `canceled`. When the group is sealed and every member task is finished,
Workhorse finishes the group. The result is `succeeded` when every member task succeeded, and
`failed` otherwise.

The group result selects which optional callbacks Workhorse tries to enqueue:

- `onFinish` for either result.
- `onSuccess` for `succeeded`.
- `onFailure` for `failed`.

A callback task can use any queue, including the fast tier. It is not a member task.
An empty group succeeds at the seal.

If the group finishes without `imports.report`, a worker tick can retry the missing enqueue.
Workhorse skips callbacks it already enqueued. A callback can run late or after another callback.
Make the handler and any cleanup safe to repeat.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-groups-recovery-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/task-groups-recovery-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-groups-recovery-dark.png">
  <img src="../../site/public/diagrams/task-groups-recovery-light.png" width="960" alt="A worker tick retries the missing callback. At the retry limit, an operator checks whether to restart retries.">
</picture>

<details>
<summary>Reference: create a group and its callbacks</summary>

**States.** `open` accepts tasks. `sealed` accepts tasks only from a running member task, until a
cancel. A canceled group is `sealed` until it finishes, and it accepts no task.
`finished` means every member task is finished. A callback can still wait for an enqueue retry.

**Calls**

| SDK        | Create and seal in one transaction                    | Create an open group         | Callbacks                                               |
| ---------- | ----------------------------------------------------- | ---------------------------- | ------------------------------------------------------- |
| TypeScript | `Queue.taskGroup`                                     | `Queue.createTaskGroup`      | `onFinish`, `onSuccess`, `onFailure`                    |
| Python     | `Queue.task_group`, a `with` block                    | `Queue.create_task_group`    | `on_finish`, `on_success`, `on_failure`                 |
| Go         | `Queue.TaskGroup`                                     | `Queue.CreateTaskGroup`      | `OnFinish`, `OnSuccess`, `OnFailure`                    |
| Rust       | `Queue::task_group`, with a list                      | `Queue::create_task_group`   | `on_finish`, `on_success`, `on_failure`                 |
| Ruby       | `Queue#task_group`, a block                           | `Queue#create_task_group`    | `on_finish:`, `on_success:`, `on_failure:`              |
| Java       | `Queue.taskGroup`, a `Consumer<TaskGroupBuilder>`     | `Queue.createTaskGroup`      | `TaskGroupCallbacks(onFinish, onSuccess, onFailure)`    |
| Kotlin     | `taskGroupSuspend`, a block                           | `createTaskGroupSuspend`     | `TaskGroupCallbacks(onFinish, onSuccess, onFailure)`    |
| C#         | `Queue.TaskGroupAsync`, an `Action<TaskGroupBuilder>` | `Queue.CreateTaskGroupAsync` | `TaskGroupCallbacks { OnFinish, OnSuccess, OnFailure }` |

**Callbacks.** `create_task_group_v2` rejects a callback request with `idempotency`, `debounce`, or
`throttle`. It tests each enqueue in a subtransaction and rolls it back. A failed test prevents
group creation. At finish, `finish_task_group_internal_v1` tries `on_finish`, then `on_success`
or `on_failure`, each in a subtransaction:

- If the enqueue fails with a SQLSTATE that starts with `40` or `57`, the error rolls back the whole
  transaction, the last member outcome included.
- For other enqueue errors, Workhorse records `callback_failed`. The last member outcome still commits.
  From schema 139, worker ticks at read committed retry new failures up to 10 times.
  The snapshot shows the latest failure until the enqueue succeeds.

**Recovery.** Retention keeps the group while `callback_retry_at` is set. Migration does not replay
earlier failures. If the enqueue failed and no retry is scheduled, fix the cause. Check for replacement work.
If the work is still necessary, restart retries before retention deletes the group:
`SELECT workhorse.retry_task_group_callbacks_v1($1::uuid)`. Check this internal helper's signature after an upgrade.

**Limits**

| Limit                     | Value   |
| ------------------------- | ------- |
| Member tasks in one group | 100,000 |
| Tasks in one add call     | 1,000   |
| Callbacks of each kind    | 1       |

More detail: [Task groups: Lifecycle](../architecture/task-groups.md#lifecycle), [Task groups: Create and callbacks](../architecture/task-groups.md#create-and-callbacks), [Task groups: SDK calls](../architecture/task-groups.md#sdk-calls), [Task groups: Limits](../architecture/task-groups.md#limits), [Schema and SQL protocol: JVM queue](../architecture/schema-and-protocol.md#jvm-queue), and [Schema and SQL protocol: .NET queue](../architecture/schema-and-protocol.md#net-queue).

</details>

## Give a group a name that an operator can find

A group ID is a UUID, so an operator cannot see from the ID what the group does. Give the group a
name when you create it. The dashboard and the CLI show the name, and an operator can search for
it.

**Example.** An operator must find the group of the import `imp-7`.

1. The app calls `Queue.createTaskGroup` with the name `import imp-7` and the `onFinish` callback.
2. Workhorse removes the space characters at the start and at the end of the name. It stores the
   name with the group.
3. The operator types `imp-7` in the search box of the Task groups page.
4. The list shows each group whose name or ID contains `imp-7`, with the short ID and the name in two columns.
   The operator opens the group.

```ts
const group = await queue.createTaskGroup({
  name: "import imp-7",
  onFinish: {
    type: "imports.report",
    payload: { importId: "imp-7" },
    options: { queue: "imports" },
  },
});
console.log(group.name); // "import imp-7"
```

The name is optional, and it is a label for a person. Workhorse does not use it to find or to
change a group:

- The name is not unique. Two groups can have the same name.
- A name does not make the create idempotent. If the app calls the create two times with the same
  name, Workhorse creates two groups.
- The name cannot change after the create. No call renames a group.
- If the name is empty or too long after Workhorse removes the space characters, the create fails,
  and Workhorse creates no group.

Each read of a group gives its name, also the read in a handler. A group with no name gives a null
value. A group that was created before Workhorse had names has no name.

<details>
<summary>Reference: the name of a group</summary>

| SDK        | Name of a new group                                                                     | Name of a read group        |
| ---------- | --------------------------------------------------------------------------------------- | --------------------------- |
| TypeScript | `name` in `TaskGroupOptions`, which extends `TaskGroupCallbacks`                        | `TaskGroup.name`, or null   |
| Python     | The `name=` keyword of `create_task_group` and `task_group`                             | `TaskGroup.name`, or None   |
| Go         | `TaskGroupCallbacks.Name`, a `*string`                                                  | `TaskGroup.Name`, or nil    |
| Rust       | `TaskGroupCallbacks.name`, or `TaskGroupCallbacks::with_name`                           | `TaskGroup.name`, or None   |
| Ruby       | The `name:` keyword of `create_task_group` and `task_group`                             | `TaskGroup#name`, or nil    |
| Java       | Overloads of `createTaskGroup` and `taskGroup` with a `String name` after the callbacks | `TaskGroup.name()`, or null |
| Kotlin     | Overloads of `createTaskGroupSuspend` and `taskGroupSuspend` with `name: String`        | `TaskGroup.name`, or null   |
| C#         | `TaskGroupCallbacks.Name`                                                               | `TaskGroup.Name`, or null   |

- `create_task_group_v2` takes the name in `p_name`. It trims space, tab, line feed, carriage
  return, form feed, and vertical tab from the start and the end.
- After the trim, the name must have 1 to 200 characters. Else the create fails with SQLSTATE
  `P0001` and the error text `task group name must contain between 1 and 200 characters after the
  trim`.
- The SDKs do not trim or check the length of the name, so every SDK rejects the same names. In
  TypeScript, Python, and Ruby, a name that is not a string fails before the statement.
- `get_task_group_v2`, `seal_task_group_v2`, `cancel_task_group_v2`, and `task_group_for_task_v2`
  return the name as their last column. The `_v1` functions stay, and `create_task_group_v1`
  creates a group with no name.

More detail: [Task groups: Create and callbacks](../architecture/task-groups.md#create-and-callbacks), [Task groups: SDK calls](../architecture/task-groups.md#sdk-calls), [Task groups: Reads](../architecture/task-groups.md#reads), and [Task groups: Limits](../architecture/task-groups.md#limits).

</details>

## Add tasks over several transactions

Use an open group when the member tasks do not exist at one time. The app adds tasks in its own
transactions, and then it seals the group.

**Example.** The rows of `imp-7` arrive from an upload in pages of 1,000 rows.

1. When the upload starts, the app calls `Queue.createTaskGroup` with the callbacks. The group is
   `open`.
2. For each page, the app calls `Queue.addToTaskGroup` with 1,000 row tasks. It uses the
   transaction that stores the page.
3. Workers run the first row tasks while later pages arrive. The group stays `open`.
4. After the last page, the app calls `Queue.sealTaskGroup`. The group is `sealed`.
5. After the last member finishes, Workhorse finishes the group and tries to enqueue its callbacks.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-groups-states-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/task-groups-states-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-groups-states-dark.png">
  <img src="../../site/public/diagrams/task-groups-states-light.png" width="960" alt="An open group cannot finish. After the seal, only a running member task can add">
</picture>

Thus, an open group cannot finish, even when all of its current member tasks are finished. An open
group never expires. If the app does not seal the group, the callbacks never run.

After the seal, `Queue.addToTaskGroup` raises an error. A seal of a group that is already sealed or
finished changes nothing.

<details>
<summary>Reference: add and seal</summary>

**`add_task_group_members_v1`**

1. Rejects more than 1,000 requests, and any request with `debounce` or `throttle`.
2. Refuses the add with `P1008` when the group is sealed, finished, or canceled. The reason is
   `sealed`, `finished`, `canceled`, or `not_running_member`.
3. Rejects a request on a fast-tier queue with `P1007`.
4. Rejects with `P1009` an add that takes the group above 100,000 member tasks.

**`seal_task_group_v2`** changes `open` to `sealed`. If no member task is pending, the same call
finishes the group.

| SDK          | `P1008`                                                           | `P1009`                                                                              |
| ------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| TypeScript   | `TaskGroupClosedError`                                            | `TaskGroupLimitExceededError`                                                        |
| Python       | `TaskGroupClosedError`                                            | `TaskGroupLimitExceededError`                                                        |
| Go           | `*TaskGroupClosedError` wraps `ErrTaskGroupClosed`                | `*TaskGroupLimitExceededError` wraps `ErrTaskGroupLimitExceeded`                     |
| Rust         | `Error::TaskGroupClosed`                                          | `Error::TaskGroupLimitExceeded`                                                      |
| Ruby         | `TaskGroupClosedError`                                            | `TaskGroupLimitExceededError`                                                        |
| Java, Kotlin | `TaskGroupClosedException`                                        | `TaskGroupLimitExceededException`                                                    |
| C#           | `TaskGroupClosedException`, with `GroupId`, `State`, and `Reason` | `TaskGroupLimitExceededException`, with `GroupId`, `Limit`, `Total`, and `Requested` |

In C#, both exceptions derive from `DiagnosedException`. `DiagnosedException.Details` and the typed
fields arrive with the default Npgsql settings.

More detail: [Task groups: Lifecycle](../architecture/task-groups.md#lifecycle), [Task groups: Add](../architecture/task-groups.md#add), [Task groups: Errors](../architecture/task-groups.md#errors), [Task groups: SDK calls](../architecture/task-groups.md#sdk-calls), [Schema and SQL protocol: JVM queue](../architecture/schema-and-protocol.md#jvm-queue), [Schema and SQL protocol: .NET queue](../architecture/schema-and-protocol.md#net-queue), and [Schema and SQL protocol: .NET errors](../architecture/schema-and-protocol.md#net-errors).

</details>

## Read the counts of a group

A handler reads its own group through its handler context. A callback uses this read to find the
counts of the group that enqueued it.

```ts
worker.handle<{ importId: string }>("imports.report", async (report, ctx) => {
  const link = await ctx.taskGroup.get();
  const counts = link!.group.counts;
  await sendReport(report.importId, counts.succeeded, counts.failed);
  return { sent: true };
});
```

The read gives the role of the task, `member` or `callback`, and the group. The group has its name,
its state, its result, its times, and the counts `total`, `succeeded`, `failed`, `canceled`, and
`pending`. A
handler reads the group one time, and later calls in the same run return that first answer.

The group does not collect the results of its member tasks. If a callback needs them, it reads the
member tasks in pages with `Queue.listTaskGroupMembers`. Each member has its position, its task,
and the outcome that the group counted. An app outside a handler uses `Queue.getTaskGroup`.

<details>
<summary>Reference: reads</summary>

| SDK        | In a handler                         | By group                                             |
| ---------- | ------------------------------------ | ---------------------------------------------------- |
| TypeScript | `ctx.taskGroup.get()`                | `getTaskGroup`, `listTaskGroupMembers`               |
| Python     | `context.task_group.get()`           | `get_task_group`, `list_task_group_members`          |
| Go         | `HandlerContext.GetTaskGroup()`      | `GetTaskGroup`, `ListTaskGroupMembers`               |
| Rust       | `HandlerContext::task_group().get()` | `get_task_group`, `list_task_group_members`          |
| Ruby       | `context.task_group.get`             | `get_task_group`, `list_task_group_members`          |
| Java       | `HandlerContext.taskGroup().get()`   | `getTaskGroup`, `listTaskGroupMembers`               |
| Kotlin     | `ctx.taskGroup.get()`                | `getTaskGroupSuspend`, `listTaskGroupMembersSuspend` |
| C#         | `context.TaskGroup.GetAsync()`       | `GetTaskGroupAsync`, `ListTaskGroupMembersAsync`     |

- `Queue` and `Admin` both have the reads by group. `Admin` also lists the events of a group.
- `task_group_for_task_v2` gives the handler read. It runs one time for each handler activation.
- `get_task_group_v2` gives the read by group. Both reads return the name of the group.
- `list_task_group_members_v1` returns at most 1,000 members after a position.
- For a group that is not finished, the counts are the sums of its counter shards.

More detail: [Task groups: Reads](../architecture/task-groups.md#reads), [Task groups: SDK calls](../architecture/task-groups.md#sdk-calls), [Schema and SQL protocol: JVM handler context](../architecture/schema-and-protocol.md#jvm-handler-context), and [Schema and SQL protocol: .NET handler context](../architecture/schema-and-protocol.md#net-handler-context).

</details>

## Add tasks from a running member task

A member task can add tasks to its own group, also after the seal. Use this when a member task finds
more work that must finish before the callbacks run.

**Example.** The row 512 of `imp-7` has three attachments. Each attachment needs its own task.

1. The group is sealed. The `imports.row` task for row 512 runs.
2. Its handler calls `ctx.taskGroup.add` with three `imports.attachment` tasks.
3. Workhorse checks that the task is an active member of the group and that its worker holds the
   current lease. It adds the three tasks as member tasks.
4. The row task is not terminal while it adds, so the group cannot finish before the add.
5. The group finishes after the three attachment tasks and every other member task are finished.

Thus, the callbacks see the work that member tasks add. Only a running member task can add after
the seal. A task that is not a member gets an error. Workhorse also refuses the add if the lease of
the worker expired, if a cancel was requested for the task, or if its deadline or attempt timeout
passed. No task can join a canceled group.

If a request that a handler adds names no queue, Workhorse puts the task in the queue of the member
task that adds it. A worker just ran that member task, so a worker serves its queue. If the new task
needs a different queue, name that queue on the request.

<details>
<summary>Reference: add from a handler</summary>

| SDK        | Call                                       | Queue of a request with no queue |
| ---------- | ------------------------------------------ | -------------------------------- |
| TypeScript | `ctx.taskGroup.add(requests)`              | The queue of the member task     |
| Python     | `context.task_group.add(requests)`         | The queue of the member task     |
| Go         | `HandlerContext.AddToTaskGroup`            | The queue of the member task     |
| Rust       | `HandlerContext::task_group().add`         | The queue of the member task     |
| Ruby       | `context.task_group.add(requests)`         | The queue of the member task     |
| Java       | `HandlerContext.taskGroup().add(requests)` | The queue of the member task     |
| Kotlin     | `ctx.taskGroup.add(requests)`              | The queue of the member task     |
| C#         | `context.TaskGroup.AddAsync(requests)`     | The queue of the member task     |

`add_task_group_members_v1` takes the member task, the worker, and the fence token. It refuses the
add with `P1008` and the reason `not_running_member` when they do not name an `active` member of
the group with the current lease. The add also refuses when `expires_at`, `deadline_at`, or
`attempt_timeout_at` of the member task has passed, or when `cancel_requested_at` is set. It locks
the runtime row of the member task first, so it cannot deadlock with the completion of that task.
The batch context of every SDK also has the read and the add for each task in the
batch, with the same lease check and the same queue rule.

More detail: [Task groups: Add](../architecture/task-groups.md#add), [Task groups: Queue of a request with no queue](../architecture/task-groups.md#queue-of-a-request-with-no-queue), [Task groups: Batch handlers](../architecture/task-groups.md#batch-handlers), [Schema and SQL protocol: JVM handler context](../architecture/schema-and-protocol.md#jvm-handler-context), and [Schema and SQL protocol: .NET handler context](../architecture/schema-and-protocol.md#net-handler-context).

</details>

## Expect a member task that never finishes to stop its group

A group finishes only when every member task is terminal. Thus, one member task that never becomes
terminal stops its group, and the callbacks never run.

**Example.** The row task for row 900 of `imp-7` has a prerequisite: an `imports.schema` task on the
queue `schemas`. An operator paused `schemas` and did not resume it.

1. The other 19,999 row tasks finish.
2. The row task for row 900 stays `blocked`, because its prerequisite never runs. The group stays
   `sealed` with one pending member task.
3. No callback runs. Workhorse has no time limit for a group.
4. An operator sees the group and calls `Admin.cancelTaskGroup` with an actor and a reason.
5. Workhorse cancels the row task for row 900 and finishes the group with the result `failed`. It
   tries to enqueue `onFinish` and `onFailure` if the app configured them.

Thus, a member task that waits for a prerequisite, a signal, or a human decision can hold its group
open for a long time. Give such a member task a [deadline](140-deadlines-and-timeouts.md) if the
group must finish. A canceled member task counts as not succeeded.

A purge of a queue has the same effect for each member task that it purges. The purge counts that
member task as `canceled`, and the group can finish.

<details>
<summary>Reference: cancel and purge</summary>

**`cancel_task_group_v2(p_group_id, p_requested_by, p_reason, p_request_id)`** runs
`cancel_task_group_v1` with the same arguments and then returns the group with its name. The cancel:

1. If the group is `finished`, it returns the group and changes nothing.
2. It seals an `open` group and records the cancel. No task can join a canceled group.
3. It calls `cancel_v1` for each pending member task. A queued member task becomes `canceled` at
   once. An active member task gets a cancel request.
4. It writes the `canceled` event, and it finishes the group if no member task is pending.

| SDK        | Call                                         |
| ---------- | -------------------------------------------- |
| TypeScript | `Admin.cancelTaskGroup(groupId, audit)`      |
| Python     | `Admin.cancel_task_group`                    |
| Go         | `Admin.CancelTaskGroup`                      |
| Rust       | `Admin::cancel_task_group`                   |
| Ruby       | `Admin#cancel_task_group`                    |
| Java       | `Admin.cancelTaskGroup(groupId, audit)`      |
| Kotlin     | `Admin.cancelTaskGroupSuspend`               |
| C#         | `Admin.CancelTaskGroupAsync(groupId, audit)` |

**Purge.** `purge_queue_internal_v1` counts each purged member task that is not terminal as
`canceled`, in the same transaction.

More detail: [Task groups: Cancel](../architecture/task-groups.md#cancel), [Task groups: Purge](../architecture/task-groups.md#purge), [Task groups: SDK calls](../architecture/task-groups.md#sdk-calls), [Schema and SQL protocol: JVM admin](../architecture/schema-and-protocol.md#jvm-admin), and [Schema and SQL protocol: .NET admin](../architecture/schema-and-protocol.md#net-admin).

</details>

## Follow a group in the dashboard

An operator can follow a group without code. The Task groups page of the dashboard lists the
groups, newest first, and filters them by state. Each row shows the short ID of the group, its name,
and a progress bar of the succeeded, failed, and canceled member tasks. The detail of a group shows
its name as the title.

Open a [scheduled import in the demo](https://demo.workhorse.run/production/groups?q=scheduled+import).
Compare the states under **Member tasks** with the tasks that Workhorse enqueued under **Callbacks**.

The search box finds each group whose name or ID contains the text, without regard to case. A `*`
in the search matches any text. The search and the state filter apply together. The
[admin CLI](380-admin-cli-and-tui.md) command `workhorse admin task-groups` has the same search.

The detail of a group shows its counts, its times, its callback tasks, its member tasks one page at
a time, and its newest events. If the dashboard supports the task group cancel, it can also cancel
a group that is not finished. The cancel has the same result as `Admin.cancelTaskGroup`, and the operator must give a
reason.

If a finished group could not enqueue a callback, the detail shows that the enqueue failed, when it
failed, and the error code and error message. A successful retry clears the failure. A callback that
the result does not select shows no failure.

<details>
<summary>Reference: dashboard</summary>

| `dashboard/v1` procedure | Returns                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| `taskGroups`             | One page of groups, newest first, filtered by `state` and `search`           |
| `taskGroupDetail`        | One group, one page of its member tasks after `after`, and its newest events |
| `cancelTaskGroup`        | The group after `cancel_task_group_v2`                                       |

- The page is at the route `/groups`. The `q` address parameter holds the search.
- Each group has `name`, or null.
- `search` has at most 200 characters as sent, before the trim. PostgreSQL trims space, tab, line
  feed, carriage return, form feed, and vertical tab. It matches the name or the ID with `ILIKE`.
  `*` matches any text, and `%`, `_`, and `!` match only themselves.
- `workhorse admin task-groups --search <text>` sends the same search. Its table has a `NAME`
  column.
- A page of groups or of member tasks holds 25, 50, or 100 entries. The default is 50.
- The detail shows at most 100 events. `eventsTruncated` is true when the group has older events.
- The detail offers the cancel only when the dashboard can change state. A TypeScript host also
  needs `DashboardTaskController.cancelTaskGroup`. The Go, Python, Rust, Ruby, Java, and .NET hosts
  need only a host that is not read-only.
- A callback that the finished group failed to enqueue has `failure`, with `code`, `message`, and
  `failedAt` from its newest `callback_failed` event. Only `taskGroupDetail` and `cancelTaskGroup`
  return it.

More detail: [Dashboard: Task groups page](../architecture/dashboard.md#task-groups-page), [Dashboard: .NET backend](../architecture/dashboard.md#net-backend), and [Operations and CLI: Task groups](../architecture/operations.md#task-groups).

</details>

## Know which tasks can join a group

A task joins a group only when an add enqueues it. Thus, a caller cannot add a task that already
exists.

- A task is a member of one group at most.
- Member tasks can be on different queues and can have different task types.
- A task on a fast-tier queue cannot be a member task.
- An add cannot use debounce or throttle.
- A member task can have prerequisites, child tasks, a delayed start, and durable waits.
- A child task, a dependent task, or a [redrive](340-redrive.md) target of a member task is not a
  member task.

An add can use enqueue idempotency. A retry of the same add to the same group returns the existing
member task. If the key returns a task that is not a member of this group, Workhorse rejects the
add.

<details>
<summary>Reference: membership errors</summary>

| Condition                                         | SQLSTATE | TypeScript, Python, Ruby error     |
| ------------------------------------------------- | -------- | ---------------------------------- |
| A request on a fast-tier queue                    | `P1007`  | `FastTierUnsupportedError`         |
| Idempotency returns a task that is not its member | `P1010`  | `TaskGroupMembershipConflictError` |

For `P1007`, Go returns `*FastTierUnsupportedError` and Rust returns `Error::FastTierUnsupported`.
For `P1010`, Go returns `*TaskGroupMembershipConflictError`, which wraps
`ErrTaskGroupMembershipConflict`, and Rust returns `Error::TaskGroupMembershipConflict`. Java and
Kotlin throw `FastTierUnsupportedException` for `P1007` and `TaskGroupMembershipConflictException`
for `P1010`.

C# throws `FastTierUnsupportedException`, with `Queue`, `Feature`, and `Ordinal`, for `P1007`. It
throws `TaskGroupMembershipConflictException`, with `GroupId`, `TaskId`, `MemberOf`, and `Ordinal`,
for `P1010`. These typed fields and `DiagnosedException.Details` arrive with the default Npgsql
settings.

More detail: [Task groups: Add](../architecture/task-groups.md#add), [Task groups: Errors](../architecture/task-groups.md#errors), [Task groups: SDK calls](../architecture/task-groups.md#sdk-calls), [Schema and SQL protocol: JVM queue](../architecture/schema-and-protocol.md#jvm-queue), and [Schema and SQL protocol: .NET errors](../architecture/schema-and-protocol.md#net-errors).

</details>

## Repair a group whose counts are wrong

Workhorse counts each member outcome in the transaction that writes it. If the counts of a group do
not agree with its member tasks, the group can stay sealed after its last member task finishes.

`Admin.listTaskGroupDrift` lists these groups, and `Admin.repairTaskGroupDrift` counts them again
from their member tasks. The `terminal_storage` routine can also repair a sealed group.
If no member is pending, repair finishes the group and tries to enqueue the selected callbacks.

<details>
<summary>Reference: drift, repair, and retention</summary>

- `list_task_group_drift_v1(p_limit)` reads at most 10,000 groups that are not finished.
- `repair_task_group_drift_v1(p_limit, p_requested_by, p_reason, p_request_id)` writes a
  `counter_repaired` event for each group that it changes.
- The `task_groups` phase of `terminal_storage` repairs sealed groups with no live pending member.
- If `terminal_outcome_retention_days` is set, the phase can delete a finished group past the cutoff.
  It skips groups with a live callback task or a scheduled enqueue retry. It never deletes an `open` or `sealed` group.
- Terminal-task pruning keeps a member task while its group is not finished.

More detail: [Task groups: Drift and repair](../architecture/task-groups.md#drift-and-repair) and [Task groups: Maintenance](../architecture/task-groups.md#maintenance).

</details>

## Make a group of Active Job instances in Ruby

A Rails app creates a group with `Stablemates::Workhorse::ActiveJob.task_group`. Each Active Job
instance that the block enqueues through the Workhorse adapter becomes a member task. The adapter
enqueues them when the block returns. If the block raises an error, the adapter enqueues nothing.

An Active Job instance that the block enqueues through the Workhorse adapter cannot join a group if
it sets `enqueue_after_transaction_commit` to `true`. The call raises an error.
Rails enqueues it after the transaction commits, so outside the group. Set the value to `false`. A
running Active Job instance reads its group with
`Stablemates::Workhorse::ActiveJob.current_task_group`. It cannot add to its group.

<details>
<summary>Reference: Active Job</summary>

- `task_group(on_finish:, on_success:, on_failure:, queue:)` uses the `Queue#task_group` block form.
- Each callback is an Active Job instance, an `EnqueueRequest`, or `nil`.
- `queue:` defaults to the queue of the Workhorse adapter that `ActiveJob::Base` uses.
- An Active Job instance that the block enqueues through the Workhorse adapter, with
  `enqueue_after_transaction_commit` set to `true`, raises `ArgumentError`.
- `current_task_group` raises `ArgumentError` outside an Active Job instance that a Workhorse worker
  runs.

More detail: [Task groups: Active Job](../architecture/task-groups.md#active-job).

</details>

## What task groups do not do

- A group does not collect the results of its member tasks.
- A member failure does not trigger an early callback. The group waits for all members to finish.
- A task group cannot contain another task group.
- A group does not order its member tasks. Use [dependencies](160-task-dependencies.md) for an
  order.
- A batch of a [batch handler](315-batch-handlers.md) is not a task group. A task can be in a batch
  and in a group at the same time.

## Next

- [160-task-dependencies.md](160-task-dependencies.md) — make one task wait for a small number of tasks
- [170-child-tasks.md](170-child-tasks.md) — use the results of tasks inside a handler
- [120-cancellation.md](120-cancellation.md) — how a cancel reaches an active member task

---

Exact task group functions, tables, and limits:
[`architecture/task-groups.md`](../architecture/task-groups.md#task-groups).
