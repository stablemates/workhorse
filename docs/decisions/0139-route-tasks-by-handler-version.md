# ADR 0139: Route tasks by handler version

- **Status:** Accepted
- **Date:** 2026-12-12
- **Related:** [ADR 0053](0053-start-migrations-at-0-1-0-and-keep-them-additive.md),
  [ADR 0109](0109-keep-a-function-suffix-when-a-body-change-stays-compatible.md)

## Context

A worker reserves stock and waits for payment. A deployment changes the steps of the handler.
The task can resume on another worker after the wait or a lost lease. A payload contract can
check the input but cannot tell whether the new code can replay the stored steps. A registry
entry cannot prove which code will run the task.

## Decision

The producer can set `handlerVersion` on a direct enqueue on either tier. A batch can mix
requests with and without a version. Use a string of 1 through 256 UTF-8 bytes without NUL.
Compare it exactly, without case conversion, normalization, ranges or a default version. The
worker registers at most one version per task type. A handler with a version also accepts tasks
of its type without a version. A handler without a version accepts only tasks without a version.
A worker cannot add, remove or change the version on a replacement registration. Deploy another
worker to serve another version. Each worker can register at most 100 types with versions.
The version map follows the type list at registration and claim. See
[SDK registration, framework support and errors](../parity.md#handler-versions). Do not use
versions as log fields, span attributes or metric labels. The set has no fixed size.

```ts
const worker = new Worker(queue, { queue: "orders" });
worker.handleVersioned("order.ship", "blue", shipOrder);
await queue.enqueue("order.ship", { orderId }, { queue: "orders", handlerVersion: "blue" });
```

`workhorse.task.handler_version IS NOT NULL` identifies a task that requires a version. The
version and the type of such a task cannot change. A live row in `task_runtime` or
`fast_task_runtime` stores `handler_route` as the pair `[task_type, handler_version]`, or SQL
null for a task without a version. A retry, recovery after worker death, a dependency release,
a wait and a resume keep the row's route. Redrive copies the version to the new task, even if
the queue changed tier. A redrive cannot select a replacement version.
[Continuation](0144-bound-task-continuation.md) also keeps the original type and version.

As amended by [ADR 0142](0142-replay-named-child-joins-in-order.md), a named child join can
set each member's version independently. There is no inheritance.
An unnamed child, group member, group callback or scheduled task has its own
handler. These enqueue paths do not accept a handler version. Neither debounce nor throttle
accepts a version. Do not replace or suppress one version with another under the same key. A
direct enqueue with dependencies can set a version. Its prerequisites keep their own routes.
The idempotency fingerprint includes `handlerVersion` only if the request includes it. Adding,
removing or changing the version conflicts. Replaying an old request does not change its key.

## Claims and compatibility

Use `enqueue_many_v2(jsonb)` for any batch with a version. A server without this function fails
the call. Never retry the request through an earlier function. Old servers can ignore unknown
JSON fields. The new schema refuses the field on `enqueue_many_v1` and `enqueue_batch_v1`.
No supported earlier request used this field. Under ADR 0053 and ADR 0109, the earlier
functions keep their signatures, result columns and behavior for every documented request.
No task created before activation has a version. A null type filter still accepts every type,
but it does not grant permission to run a task that requires a version.

`claim_many_v3` and `complete_many_and_claim_v3` take a final `p_handler_versions jsonb` after
`p_task_types`. For example, `{"order.ship":"blue"}` permits that pair, not `blue` on a different
type. If the type list is not null, each map key must be in the list. PostgreSQL rejects an
extra key or more than 100 keys. Null or an empty object grants no version. The same rule
applies to `claim_policy_batch_v3` and `fast_claim_v3`. The earlier functions pass no map.
`claim_one_v1` delegates to the fast or policy claim. A queue-wide check for any ready task with
a budget decides whether to take a sample. The sample, the direct pick and the budgeted window
exclude tasks with an incompatible version before limits and locks. This applies to
batch, fast, fused completion and refill paths. A skipped row takes no lock, rank, rate token or
budget capacity. Registry data never authorizes a claim. The `claimed` event for a task with
a budget keeps the evidence from [ADR 0138](0138-explain-named-budget-waits-at-claim.md).
Time in the ready state can include time without a matching worker.

Migration 0126 adds nullable columns. Migration 0127 validates the checks and builds partial
indexes concurrently. Each ready row now has one extra ready index entry. Each live task with a
version also has a backlog index entry. Migration 0128 checks that all four ready indexes and
both backlog indexes are valid and ready. It activates the enqueue and claim changes together.
The migration number is one more than the schema version. Handler routing requires schema 127.
SQL protocol 5 does not change. Do not enable producers before
the migration finishes. Do not roll the schema back under a live producer.

Replacing the functions protects prepared calls, but a call already inside an earlier body can
see new rows after a lock wait. Each activation of a routed task must supply the registered
version in `claimed_handler_version`. A trigger checks it and clears it before the write. A
constraint prevents storage of the proof. A stale call fails with SQLSTATE `P1019`. PostgreSQL
rolls back the statement, including charges and any fused completions. Retry the completion
with its original fence while the lease is valid. Otherwise lease recovery applies. No proof
survives for the next statement or the next attempt. Direct writes to the tables are not a
supported worker interface.

For a filtered claim, read up to 1,000 ready rows without a version and up to 1,000 for each
matching route. Merge in claim order and keep the first 1,000 before the ordinary type and
eligibility checks. With `R` routes each read can return up to `(R + 1) * 1,000` candidate rows.
A separate budget sample can double that number. A backlog for a retired version cannot fill
the window. The existing limit for other unversioned types still applies. These limits describe
candidate rows, not the number of physical index reads PostgreSQL must make.

## Rollout and recovery

1. Apply the schema change. Keep old workers for existing tasks. Deploy a worker that registers
   the old code as `blue` before producers start to select `blue`.
2. Stop creating tasks of this type without a version. Drain all such tasks, including tasks
   that wait, before you deploy incompatible code. Either version can run an unversioned task.
3. Start workers for `green`. Change producers to select `green`. Keep `blue` workers until no
   live task needs them. Check delayed work, waits and dependencies as well as ready work.
4. Before a redrive, check the source version again. Restore a matching worker if necessary.
   Otherwise cancel the task and decide separately whether a new enqueue is safe. Consider any
   external effects that the first task already made. Never edit the stored route.

Compare live tasks with the versions that the deployment can serve. For example, if the only
handler for `order.ship` serves `green`, this query also finds types missing from the map:

```sql
SELECT task_type, handler_version, state, tasks, oldest_run_at, matched, next_after_task_id
FROM workhorse.handler_version_backlog_v1('orders', '{"order.ship":["green"]}', NULL);
```

Use an array for each type because several workers can serve different versions. Check rows with
`matched = false`. Keep the other rows to read the cursor. Each call groups up to 1,000 live tasks
by type, version and state. Use `next_after_task_id` as the third argument until it is null or the
page is empty. Counts apply to one page. Concurrent changes can affect later pages. A match says
only that the supplied map covers the route. It does not prove that a worker is alive.
