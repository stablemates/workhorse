# How do I run a failed task again?

<!-- scenario-names: payments, charge-4711, charge-9020, charge-9311, r-77, outage-0314 -->

A dead letter is a task that failed and that Workhorse does not try again. Redrive creates a new
task from a dead letter, so the work can run again after you fix the cause of the failure. The
failed task does not change, so you keep the evidence of the failure.

An operator uses an operator client for these actions. Each SDK keeps the operator client separate
from the `Queue` client of the application. TypeScript makes an `Admin` with a pool, and Python uses
`Admin` or `AsyncAdmin`. Go calls `NewAdmin` with a pgx or `database/sql` executor that the caller
owns. Rust uses `Admin::connect` or `Admin::new`, and Ruby calls `Admin.new` with a connection or a
pool. Java builds `new Admin(ConnectionSource.of(dataSource))`, and Kotlin calls the suspend
wrapper of each `Admin` method. C# builds `new Admin(dataSource)` on an `NpgsqlDataSource`, and each
method is asynchronous. An operator can also redrive from the dashboard.

Open a [dead letter in the demo](https://demo.workhorse.run/production/tasks?type=demo.dead-letter-redrive&filter=discarded).
**Outcome** shows the last error. **Task history** shows the attempts that led to the failure.

## Choose between redrive and a checkpoint fork

**Example.** A worker saves a quote and fails before it sends an invoice.
If the quote expired, do not reuse it. If it is still valid, check whether you can fork the task.

Redrive starts a new task without saved results. A checkpoint fork starts a new task with a verified result.
Neither action changes the failed task. Neither prevents a repeated external effect.

The task must have failed on its first attempt. Its queue must still use the full tier.
It must have exactly one saved checkpoint with an input fingerprint. A checkpoint saved without an input cannot qualify.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/checkpoint-fork-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/checkpoint-fork-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/checkpoint-fork-dark.png">
  <img src="../../site/public/diagrams/checkpoint-fork-light.png" width="800" alt="Redrive copies no checkpoint. A fork reuses one verified result. Both handlers start from the top.">
</picture>

Only TypeScript exposes the fork through `Admin`. The CLI and dashboard have no fork action.
Workers in all seven SDKs can run the new task. A task that predates fork tracking cannot qualify.

If another SDK wrote the checkpoint, use its [input fingerprint function](130-durable-waits.md#check-the-input-of-a-checkpoint).
Compute the expected fingerprint from trusted input as the worker encoded it. Give that digest to the TypeScript operator.
Compare it with the fingerprint in the preview. Do not use the preview itself as the expected value.
If you cannot reconstruct the same JSON, stop. A matching fingerprint does not prove that the operation is safe to reuse.

If the result is safe to reuse, [check the exclusions, preview and confirm the fork](#reuse-a-verified-result-instead-of-redrive).

## Find the tasks that failed

**Example.** Queue `payments` charges cards through a payment provider.

1. At 09:00 on 14 March, the payment provider stops. It starts again at 10:00.
2. During this time, task `charge-4711` uses all its attempts and fails.
3. Workhorse keeps `charge-4711` as a failed task, with its last error.
4. Later, you get the list of failed tasks for `payments`. `charge-4711` is in the list, with the
   other tasks that failed. The newest failures are first.

The set of failed tasks is the dead-letter list. Other queue products call it a dead letter queue.
Use `Admin.listDeadLetters` to filter the list and to read it one page at a time.

```ts
const page = await admin.listDeadLetters({
  queue: "payments",
  errorName: "ProviderTimeout",
  finishedAfter: new Date("2026-03-14T09:00:00Z"),
});
```

Each `DeadLetter` holds the payload, the last error, the attempt counts, and `redriveCount`. The
`redriveCount` is the number of times an operator redrove the task. The page cursor uses the finish
time and the task ID, and these values do not change. Thus, the pages stay stable while you work.

Most tasks go into the list when they use all their attempts. Some failures end a task before its
attempts are used. A durable replay conflict is one example. A durable replay conflict occurs when a
handler gives a different result for a [checkpoint](130-durable-waits.md) name that it used
before. The worker then fails the task with no retry, and the task goes into the list.

The dead-letter list does not slow down the claim of ready tasks. Failed full-tier tasks have their
own index, and a claim never reads it. Thus, a long dead-letter list does not make the claim
indexes larger. A high database load can still slow down the list and the claim.

<details>
<summary>Reference: dead-letter listing</summary>

`Admin.listDeadLetters(query)` calls `list_dead_letters_v1(p_filter, p_limit, p_cursor_finished_at,
p_cursor_task_id)`.

| Input   | Rule                                                                    |
| ------- | ----------------------------------------------------------------------- |
| Filter  | `queue`, `type`, `tags`, `errorName`, `finishedAfter`, `finishedBefore` |
| `limit` | 1 through 1,000 (`MAX_REDRIVE_BATCH_SIZE`). Default 100.                |
| Cursor  | `(finished_at, task_id)` of the last row of the previous page           |

- A task must have every tag in `tags`.
- The order is newest first: `finished_at DESC, task_id DESC`.
- The listing includes the failed outcomes of both tiers.
- Each row has `redriveCount`, the number of redrives of that task.
- Workhorse redacts the payload with the redaction keys that the task declares.
- A worker settles a durable replay conflict (`CheckpointConflictError`, `WaitConflictError`,
  `ChildConflictError`, or `HumanWaitConflictError`) with `fail_v1` and `p_retry_delay_ms = -1`.
  That fails the task also when `current_attempt < max_attempts`.
- `task_outcome_failed_finished_idx` is a partial index on `(finished_at DESC, task_id DESC)` where
  `state = 'failed'`. It is not a dispatch path.

More detail: [Data model: Dead-letter index](../architecture/data-model.md#dead-letter-index) and [Schema and SQL protocol: Durable replay conflicts](../architecture/schema-and-protocol.md#durable-replay-conflicts).

</details>

## Redrive one task

**Example.** The payment provider works again. You redrive `charge-4711`.

1. You send the task ID, your name, a reason, and the request ID `r-77`.
2. Workhorse creates a new task, `charge-9020`, with the same queue, type, and payload. The new task
   is `ready` at once, on attempt 1, with no deadline.
3. In the same transaction, Workhorse records that `charge-9020` comes from `charge-4711`. It adds
   an event to each task.
4. A worker claims `charge-9020` and charges the card.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/redrive-copy-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/redrive-copy-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/redrive-copy-dark.png">
  <img src="../../site/public/diagrams/redrive-copy-light.png" width="960" alt="Redrive copies the work into a new task and keeps the failed task as evidence">
</picture>

```ts
const result = await admin.redrive(sourceTaskId, {
  actor: "ops@example.com",
  reason: "Provider outage ended",
  requestId: "r-77",
});
```

Redrive does **not** restart the failed task. `charge-4711` stays failed, with its error, as
evidence. Its error stays available until [retention](330-retention.md) deletes the task.

The new task copies the fields that define the work. These are the queue, the type, the payload,
the tags, the maximum number of attempts, the retry policy, and the execution timeout. The new task
does not copy the state of the failed run. It gets no checkpoints, no waits, no attempt count, no
cancellation state, and no old error.

The new task also does not get the deadline of the failed task. If that deadline is in the past, a
copy of it makes the new task fail at once.

Dependency edges, child tasks, signal deliveries, and human decisions stay with the failed task.
For these lifecycles, see [dependencies](160-task-dependencies.md),
[child tasks](170-child-tasks.md), [signals](135-signals.md), and
[human decisions](145-human-decisions.md).

<details>
<summary>Reference: redrive_v1</summary>

`Admin.redrive(sourceTaskId, { actor, reason, requestId })` calls `redrive_v1`. It accepts only a
retained failed source.

**Copied:** queue, type, priority, concurrency key, budget name and cost, payload, accepted contract version,
payload and result size limits, redaction keys, tags, `max_attempts`, retry policy, and execution
timeout.

**Not copied:** the absolute deadline, dependency edges, child lineage, checkpoints, waits, signal
deliveries, attempts, results, and cancellation state.

The target starts `ready` with `run_at` now and attempt 1. It takes the current tier of its queue. A
fast-tier queue rejects a copy that has a concurrency key or a budget.

| `status`     | When                                                                                    |
| ------------ | --------------------------------------------------------------------------------------- |
| `redriven`   | Workhorse created a new target.                                                         |
| `replayed`   | The same source and request ID already created a target.                                |
| `not_found`  | No retained task has this ID.                                                           |
| `not_failed` | The source exists, but it is not `failed`.                                              |
| `eligible`   | Bulk dry run only. The copy passes the type and burst checks or the request can replay. |

**Events.** The source gets `redriven`, with the target ID. The target gets `redrive_created`, with
the source ID. Both record the actor, the reason, the request ID preview and digest, and the request
time.

Workhorse never updates the terminal columns of the source outcome.

More detail: [Data model: redrive_v1](../architecture/data-model.md#redrive_v1).

</details>

## Follow the lineage of a task

Lineage is the chain of tasks that redrive creates from one failed task.

**Example.** The provider stops a second time.

1. `charge-9020` fails too.
2. You redrive `charge-9020`, and Workhorse creates `charge-9311`.
3. The chain is now `charge-4711`, then `charge-9020`, then `charge-9311`.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/redrive-lineage-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/redrive-lineage-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/redrive-lineage-dark.png">
  <img src="../../site/public/diagrams/redrive-lineage-light.png" width="960" alt="Each redrive adds a link, so the lineage leads back to the first failure">
</picture>

From any task in the chain, `Admin.getRedriveLineage` returns the chain. It goes back to the first
failure and forward to the newest redrive.

Workhorse records each link in `task_redrive`. [Retention](330-retention.md) keeps the lineage
complete. It does not delete `charge-4711` while a newer task in the chain stays. When retention
deletes the newer task, it also deletes the link to that task. Then the normal retention windows
apply to the older task.

<details>
<summary>Reference: lineage and retention</summary>

`task_redrive` is insert-only. Each edge has one row, which records:

- the source and target task IDs;
- the request ID preview, digest, and length, but never the raw ID;
- the actor, the reason, and the request fingerprint;
- the source state `failed`, the initial target state `ready`, and the request time.

The target is unique, so each new task has one parent.

`Admin.getRedriveLineage(taskId, limit)` reads the retained connected graph. `limit` is 1 through
1,000, and the default is 1,000. The result has `records` and a `truncated` flag.

**Retention.** Terminal identity pruning skips each source that has a retained descendant edge. When
Workhorse deletes the target, the delete cascades to its inbound edge.

More detail: [Data model: Lineage retention](../architecture/data-model.md#lineage-retention).

</details>

## Send a redrive request again safely

A redrive request can fail before its answer arrives. Then you cannot know if Workhorse created the
new task. The request ID lets you send the request again with no risk of a second task.

**Example.** An operator script redrives `charge-4711`.

1. The script sends the request ID `r-77`. Workhorse creates `charge-9020` and commits.
2. The network stops before the answer arrives. The script does not get the result `redriven`.
3. The script sends the same source and the same request ID again.
4. Workhorse finds the first redrive and returns `charge-9020` again. The result is `replayed`.
   Workhorse does not create a second task.

This protection works only if the caller sends the same request ID again. Keep the request ID for
all retries of one decision. Use a new request ID for a new decision.

If the retry sends `r-77` with a different reason, Workhorse rejects the request. The two requests
give different audit records, and Workhorse must not lose one of them. TypeScript raises
`RedriveIdempotencyConflictError`.

PostgreSQL stores a digest of the request ID, not the raw value. Thus, incident IDs do not become
stored data, and operator views can still show safe diagnostics.

<details>
<summary>Reference: request identity and conflicts</summary>

| Field       | Rule                       |
| ----------- | -------------------------- |
| `actor`     | 1 through 200 characters   |
| `reason`    | 1 through 2,000 characters |
| `requestId` | 1 through 512 UTF-8 bytes  |

- The idempotency key is the source task and the SHA-256 of the request ID.
- `redrive_v1` takes a transaction advisory lock on the source and the request ID. Thus, concurrent
  repeats run one at a time.
- The fingerprint is the actor and the reason. A replay with a different fingerprint raises SQLSTATE
  `P1002`.
- TypeScript raises `RedriveIdempotencyConflictError`. Its details name `conflictingFields`
  (`requestedBy`, `reason`), the existing target, and the digests of the stored and rejected
  requests.
- The dashboard sends a new random request ID with each confirmed redrive.

More detail: [Data model: Keys and columns](../architecture/data-model.md#keys-and-columns).

</details>

## Redrive a backlog in pages

`Admin.redriveMany` redrives all failed tasks that match a filter, one bounded page at a time. A dry
run shows the tasks of a page and changes nothing.

**Example.** The outage left 300 failed tasks on `payments`. The provider can still be unstable.

1. You request a page of 100 with `dryRun`. Workhorse returns the 100 oldest failures that match
   the filter, each with the status `eligible`. It creates no tasks and no lineage.
2. You make sure that the provider works again.
3. You send the same request without `dryRun`, with the request ID `outage-0314`. Workhorse redrives
   the 100 oldest failures and returns a cursor.
4. You send the request with the cursor two more times. Workhorse redrives the remaining 200 tasks.

```ts
const filter = { queue: "payments", errorName: "ProviderTimeout" };
const audit = {
  actor: "ops@example.com",
  reason: "Provider outage ended",
  requestId: "outage-0314",
};
const preview = await admin.redriveMany(filter, audit, { dryRun: true, limit: 100 });
let page = await admin.redriveMany(filter, audit, { limit: 100 });
while (page.nextCursor) {
  page = await admin.redriveMany(filter, audit, { limit: 100, cursor: page.nextCursor });
}
```

Always send the cursor of the previous page. A redrive does not change the failed task. Thus, a
request without the cursor selects the same page again. With the same request ID, Workhorse only
replays that page. If the loop stops before the end, start it again. The pages that Workhorse
already redrove return their existing new tasks.

Use a dry run before you redrive a large backlog into a service that can still be unhealthy. A dry
run does not reserve its tasks. Thus, the next request can select different tasks.

Redrive copies the budget name and cost. If you reduced the burst below that cost, a dry run and
execution both refuse the whole page for a new copy. Workhorse checks the task type first. A cost
above the burst gives a database error, not a name size error. Raise the burst or select other
tasks. An unchanged request that can replay its target skips both checks.

A redriven task is one more at-least-once execution. Handlers that charge cards, send email, or call
webhooks still need idempotency at the provider before an operator redrives them. Redrive makes the
operation auditable. It does not make the operation run exactly once.

<details>
<summary>Reference: redrive_many_v1</summary>

`Admin.redriveMany(filter, audit, { limit, dryRun, cursor })` calls `redrive_many_v1`.

| Option   | Rule                                                                         |
| -------- | ---------------------------------------------------------------------------- |
| `filter` | The dead-letter filter                                                       |
| `limit`  | 1 through 1,000. Default 100.                                                |
| `dryRun` | Writes nothing. Checks the task type and the budget burst for each new copy. |
| `cursor` | `nextCursor` of the previous bulk page                                       |

- The order is oldest first: `finished_at, task_id`. The dead-letter listing pages newest first, so
  do not use its `nextCursor` for a bulk redrive.
- Workhorse redrives each source in the page with the same actor, reason, and request ID.
- A cost above the burst gives SQLSTATE `P0001` with `budgetCost exceeds the configured budget burst`.
  Other database errors also use `P0001`. Do not use the code alone to identify this refusal.
- `admin redrive-many --dry-run` writes nothing and needs no request ID. Execution requires an
  explicit `--request-id`.
- The dashboard batch accepts a limit of 1 through 1,000. The default is 100.

More detail: [Operations and CLI: Bulk redrive](../architecture/operations.md#bulk-redrive) and [Data model: redrive_v1](../architecture/data-model.md#redrive_v1).

</details>

## Recover work when a task type is too long

An earlier release could store a task type that is too long for a new task. Redrive copies the
source type. If one new copy exceeds the limit, Workhorse refuses the whole page, also in a dry run.

**Example.** The first payment on a page has a valid task type. The second has a type that is too long.

1. The dashboard identifies the second payment by its source task ID.
2. PostgreSQL rolls back the full page. Neither payment gets a new task, a lineage record, or a redrive event.
3. Earlier pages that already committed stay complete.

To recover the work:

1. Open the failed task by the ID in the error. Check its type and payload.
2. Run a separate batch for each valid task type, or redrive the other tasks individually.
3. Check whether the payment provider already processed the blocked payment. Keep the same provider idempotency key.
4. Register a handler for a valid task type. Check that the payload meets its payload contract.
5. Enqueue the work under that type. This is a new task, not a redrive. Keep the source ID for your records.

The source stays failed. Until retention removes it, a page that selects it for a new copy fails again.

To keep the original filter on a large backlog:

1. Use a smaller `limit` to redrive the tasks before the blocked source. Continue until that source
   is first. Keep the same request ID, actor, and reason on retries.
2. Find that source in `workhorse.list_dead_letters_v1`. Use its `task_id` and `cursor_finished_at`
   as `taskId` and `finishedAt` in the bulk cursor. Keep all six fractional digits. Do not use a
   rounded time or the next cursor of the failure listing.
3. Preview the next page. It starts after the blocked source. Check the selection before execution.

<details>
<summary>Reference: task type limit</summary>

- A new copy can have a task type of at most 256 UTF-8 bytes.
- The dashboard returns HTTP 400 `BAD_REQUEST` with the source task ID.
- For an unchanged retained request, the dry run returns `eligible` and execution returns `replayed`.
- If the actor or reason differs for the same source and request ID, both calls report a conflict.

More detail: [Data model: redrive_v1](../architecture/data-model.md#redrive_v1) and [Dashboard: Redrive controllers](../architecture/dashboard.md#redrive-controllers).

</details>

## Check permission before you redrive

Workhorse records who redrove a task and why. It does not check if that person has permission to
redrive the task.

**Example.** A support script redrives `charge-4711`. It sends an actor name and a reason. Your
application does not let that person change payment tasks.

1. Workhorse checks that the actor and the reason are in their length limits.
2. Workhorse records the actor and the reason on the redrive, and creates the new task.
3. Workhorse does not check if that person can redrive tasks on `payments`.

The actor and the reason are for the audit trail. Your operator layer must do the permission check
before it calls redrive.

<details>
<summary>Reference: recorded attribution</summary>

- `redrive_v1` and `redrive_many_v1` require `p_requested_by` of 1 through 200 characters and a
  reason of 1 through 2,000 characters.
- Each redrive stores both values in its `task_redrive` row and in the `redriven` and
  `redrive_created` events.
- Neither function checks a database role or another permission.

More detail: [Data model: `task_redrive`](../architecture/data-model.md#task_redrive).

</details>

## Redrive from the dashboard

An operator who does not use a terminal can redrive tasks from the dashboard.

**Example.** An operator uses the dashboard for the same outage on `payments`.

1. The operator opens the discarded listing. It shows the same failed tasks as the dead-letter
   list.
2. The operator selects redrive in the row menu of `charge-4711`, and confirms. The dashboard
   redrives that task.
3. The operator uses the batch control above the table, and confirms. The dashboard redrives a
   bounded batch of the tasks in the listing, oldest failure first. It shows where the next batch
   starts.
4. The operator adds a search term. The dashboard disables the batch control and tells why.

A batch selects tasks only by queue, task type, and tags. The listing has three more filters:
worker, priority, and search. If one of these filters is set, the dashboard disables the batch
control. Thus, a batch cannot redrive more tasks than the screen shows.

Each action asks for a confirmation first. Each confirmation tells the operator that a redriven task
is one more at-least-once execution. The dashboard records the operator that the server
authenticated, not a name from the browser.

<details>
<summary>Reference: dashboard redrive</summary>

- `redriveDeadLetters` receives a `DashboardRedriveFilter` of `queue`, `taskType`, and `tags`.
- The dashboard batch accepts a limit of 1 through 1,000. The default is 100.
- The dashboard sends a new random request ID with each confirmed redrive.
- `auditWithOccurredAt` replaces the browser `audit.actor` with the authenticated actor before an
  operator controller runs.

More detail: [Operations and CLI: Bulk redrive](../architecture/operations.md#bulk-redrive), [Dashboard: Redrive controllers](../architecture/dashboard.md#redrive-controllers), and [Dashboard: Mutations and attribution](../architecture/dashboard.md#mutations-and-attribution).

</details>

## Reuse a verified result instead of redrive

**Example.** A handler saves a payment authorization and fails before it sends the receipt.

1. Check that the handler still supplies the same input and can reuse the authorization.
2. Preview a checkpoint fork with the TypeScript operator client.
3. Compare the stored fingerprint with the fingerprint of the expected input.
4. If they match, confirm the fork and keep the request ID for retries.

```ts
const preview = await admin.previewCheckpointFork(sourceTaskId, checkpointName);
if (
  preview.status === "eligible" &&
  preview.inputFingerprint === checkpointInputFingerprint(input)
) {
  const result = await admin.forkFromCheckpoint(
    sourceTaskId,
    checkpointName,
    preview.confirmation,
    audit,
  );
}
```

The handler starts again from the top. Work outside the checkpoint can repeat. Use a stable
provider key across both task IDs. Do not fork if another operation can still run or if the new
handler omits the input. Redrive still copies no checkpoints. A redrive and a fork of the same
source can both run. Never switch between them to retry a request after a lost reply.

In the 1.5 preview, a compensation registration or a checkpoint retry start prevents a fork.
An accepted update request counts as inbox history even before delivery.

<details>
<summary>Reference: checkpoint fork</summary>

The source must have exactly 1 saved checkpoint with an input fingerprint and a verified failure on attempt 1.
The checkpoint and the failed attempt must agree on the worker and fence. The queue must still use the full tier.
`already_forked` identifies either end of a previous fork. A new request ID on the original source also gives this refusal.
You cannot fork the target, even if it fails. A redrive target can qualify on its own history.
A new fork requires a compatible preview. Schema 141 disables new forks until migration 0143 completes.
The task type and queue name must each fit in 256 UTF-8 bytes.
Workhorse refuses a task that lost ownership, had prerequisites, belonged to a task group or was a group callback.
It also refuses waits, children, named and unnamed joins, pending child cancellations, checkpoint permit
grants or suspensions, and ambiguous histories. Deleting a parent does not make its child eligible.
Workhorse also refuses any inbox reservation, unread signal or delivery, and any task in a
continuation chain. A fork cannot copy a delivery or take the place of a generation.
The new task does not inherit the deadline. Tasks that depend on the source still depend on it.
The new task keeps the exact handler version. An unpinned task stays unpinned. You cannot
override the version. The new task keeps the budget name and cost. A claim charges the budget. A matching checkpoint
replay needs no permit. Use `Admin.getCheckpointForkLineage` with either task ID. After a lost
reply, retry the same call with the original confirmation and audit fields. If retention removed
the source, the retry returns `not_found`. This does not mean the fork failed. If retention removed
only the target, the retry returns the original target ID and does not create another task.

More detail: [Checkpoint fork](../architecture/data-model.md#checkpoint-fork).

</details>

## Next

- [110-retries.md](110-retries.md) — the automatic attempts before a task fails
- [330-retention.md](330-retention.md) — how long Workhorse keeps a failed task
- [210-enqueue-idempotency.md](210-enqueue-idempotency.md) — compare enqueue keys with redrive
  request IDs

---

Exact lineage columns, copy rules, and conflict shape:
[`architecture/data-model.md`](../architecture/data-model.md#task_redrive).
