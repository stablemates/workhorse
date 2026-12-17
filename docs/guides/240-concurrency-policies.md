# How do I limit work across the whole worker fleet?

<!-- scenario-names: mail, tenant-a, tenant-b, export, billing, crm, vendor-api, invoice.sync, contact.sync -->

Some limits belong to the application, not to one worker process. Examples are the connection
limit of a database, the API limit of a provider, or a fair share for each tenant.
`WorkerOptions.concurrency` limits one process, so each new worker increases the total. A
concurrency policy limits the active tasks of a queue across all workers that share the database.
If you add workers, the limit stays the same. [Compare worker slots, concurrency, and start rates](235-choosing-limits.md).

An active task is a task that a worker holds with a valid lease. Workhorse admits a task when it
lets a worker claim the task. A concurrency key names the group of a task, such as a tenant.

Open a [report export in the demo](https://demo.workhorse.run/production/tasks?type=demo.report-export).
**Concurrency** shows the customer key and the current limits for the queue and the key.

## Limit the active tasks of a queue and of each key

**Example.** The queue `mail` sends email through a provider. The provider allows twenty open
connections, and a maximum of three for each tenant. The deployment stores a policy for `mail`:
twenty active tasks, and three for each `concurrencyKey`.

1. At 0 s, the queue has six ready tasks for `tenant-a`, four for `tenant-b`, and two tasks without
   a key.
2. Four workers with many free slots claim tasks at the same time.
3. Workhorse admits three `tenant-a` tasks, three `tenant-b` tasks, and the two tasks without a
   key.
4. The queue has room for twelve more tasks, but each remaining task has a full key. These tasks
   stay ready, although worker slots are free.
5. At 4 s, one `tenant-a` task completes. Its key now has room, so Workhorse admits the next
   `tenant-a` task.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/concurrency-keys-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/concurrency-keys-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/concurrency-keys-dark.png">
  <img src="../../site/public/diagrams/concurrency-keys-light.png" width="960" alt="A full key keeps its tasks ready, although the queue has room">
</picture>

PostgreSQL decides each admission, not the workers. Thus, the policy holds, however many workers
run.

To store your policies, call `Queue.syncConcurrencyPolicies` with all the policies of one namespace.
A namespace is a name for the set of policies that one deployment owns. This call is a desired-state
call, as for schedules: PostgreSQL changes the stored policies to match the list.
`Queue.listConcurrencyPolicies` returns the stored policy rows.

Go applications use `Queue.SyncConcurrencyPolicies` through the executor that they own.
`Queue.ListConcurrencyPolicies` returns the same stored policy rows.

Python applications use `Queue.sync_concurrency_policies` or `AsyncQueue.sync_concurrency_policies`
through the connection that they own. `Queue.list_concurrency_policies` and
`AsyncQueue.list_concurrency_policies` return the stored policy rows.

.NET applications use `Queue.SyncConcurrencyPoliciesAsync` and `Queue.ListConcurrencyPoliciesAsync`.

Workers do not need the policy in their own configuration, because each claim reads the policy from
PostgreSQL. Thus, a policy change applies without a new deploy of the workers.

The namespace owns the queues that it synchronizes. If another namespace tries to take that
ownership, PostgreSQL rejects the change. Workhorse removes the omitted policies, unless you disable
pruning.

Each policy limits one queue. It can also limit the tasks that share a `concurrencyKey` in that
queue. The key can name a tenant, a destination host, or an account.

```ts
const queue = new Queue(pool);

await queue.syncConcurrencyPolicies("workers", [
  {
    queue: "mail",
    maxActive: 20,
    maxActivePerKey: 3,
  },
]);

await queue.enqueue(
  "mail.send",
  { messageId: "welcome" },
  { queue: "mail", concurrencyKey: "tenant-a" },
);
```

The same key text in a different queue is a separate key. A task without a key uses queue capacity,
but no key capacity. `maxActivePerKey` is optional. If it is null, the policy has no key limit, but
the queue limit stays.

<details>
<summary>Reference: policy definitions and synchronization</summary>

**`ConcurrencyPolicyDefinition`**

| Field             | Rule                                                              |
| ----------------- | ----------------------------------------------------------------- |
| `queue`           | Required. 1 to 256 UTF-8 bytes. Unique within one call.           |
| `maxActive`       | Required. An integer from 1 to 1,000,000.                         |
| `maxActivePerKey` | Optional. An integer from 1 to `maxActive`, or null for no limit. |

`EnqueueOptions.concurrencyKey` is 1 to 256 UTF-8 bytes. It is queue-scoped.

**Synchronization.** `sync_concurrency_policies_v1(namespace, definitions, prune)` reconciles one
namespace atomically.

| SDK        | Synchronize                                                               | List                                                                      |
| ---------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| TypeScript | `Queue.syncConcurrencyPolicies(namespace, definitions, { prune })`        | `Queue.listConcurrencyPolicies(queueNames)`                               |
| Python     | `Queue.sync_concurrency_policies`, `AsyncQueue.sync_concurrency_policies` | `Queue.list_concurrency_policies`, `AsyncQueue.list_concurrency_policies` |
| Go         | `Queue.SyncConcurrencyPolicies(ctx, namespace, definitions, options...)`  | `Queue.ListConcurrencyPolicies(ctx, queueNames)`                          |
| .NET       | `Queue.SyncConcurrencyPoliciesAsync(namespace, definitions, prune)`       | `Queue.ListConcurrencyPoliciesAsync(queues)`                              |

- One call accepts at most 10,000 definitions.
- The function rejects a queue owned by another namespace.
- Pruning is on by default. With pruning, an empty set removes every policy the namespace owns.
  TypeScript `{ prune: false }`, Python `prune=False`, Go `SyncPolicyOptions{Prune: false}`, and
  C# `prune: false` keep omitted rows.
- A fast-tier queue rejects a concurrency policy.
- An empty or omitted list filter returns every policy, ordered by `queue_name`.
- `claim_v1` reads the policy rows during admission, so workers need no copy of the policy.
- `Queue.concurrencyPolicies` is a deprecated TypeScript alias. It stays through the `1.x` line.

More detail: [Data model: Synchronization](../architecture/data-model.md#synchronization), [Data model: Columns](../architecture/data-model.md#columns-2), [Data model: Concurrency key](../architecture/data-model.md#concurrency-key), [Data model: Listing](../architecture/data-model.md#listing-1), and [Schema and SQL protocol: .NET queue](../architecture/schema-and-protocol.md#net-queue).

</details>

## Keep a full key from blocking other work

If the first ready tasks of a queue all have a full key, Workhorse does not stop at them. It looks
further in the queue for work that it can admit.

**Example.** `tenant-a` is full. Fifty more `tenant-a` tasks wait at the front of `mail`, and one
`tenant-b` task waits after them.

1. A worker claims a task from `mail`.
2. Workhorse passes over the fifty `tenant-a` tasks. They stay ready.
3. Workhorse admits the `tenant-b` task.

If one key is full, Workhorse can admit later ready work for a different key. Workhorse searches
only a limited window of ready tasks, in [priority](150-priority.md) order and then in FIFO order.
Thus, the cost of a claim does not increase with the number of tasks of a full key. A task after the
end of the window waits until the window moves.

`Queue.health()` reports a limited summary of each policy: the active capacity, the blocked ready
work, and the number of full keys. Ready work that waits for a full policy appears as
`blockedReady`. OpenTelemetry exports gauges for each queue policy, without key values.

Workhorse does not record the policy that applied to a task. A task keeps the `concurrencyKey` from
its enqueue, so that key is always correct. The limits of its queue can change at any time. Thus,
beside a finished task, the dashboard labels the limits as the current policy of the queue.

<details>
<summary>Reference: policy window and health</summary>

**Window.** With a key limit or a named budget, a claim checks up to 100 ready rows per
round. It orders them by priority descending, FIFO sequence, and task identity. It admits the
earliest rows whose key and budget have room. Skipped rows stay ready and unlocked.

From schema 140, if a full window admits nothing, the claim can retry once. It excludes locked
budgets with no free slot or less than one token. It selects up to 100 candidates among the first
1,000 ready rows with a compatible route. Later tasks can still wait.

**`QueueHealth.concurrencyPolicies`.** Each entry has `namespace`, `queue`, `maxActive`, `active`,
`available`, `blockedReady`, `maxActivePerKey`, `saturatedKeys`, and `highestKeyActive`. `capped`
marks a bounded result.

**OpenTelemetry gauges.** `workhorse.queue.concurrency.limit`, `workhorse.queue.concurrency.active`,
and `workhorse.queue.concurrency.blocked_ready`.

**Dashboard.** Beside a finished task, the limits carry the label `queue policy now`.

More detail: [Task lifecycle: Key limits and the policy window](../architecture/lifecycle.md#key-limits-and-the-policy-window).

</details>

## Share one budget across queues

A policy limits one queue. A budget is a named limit that tasks in many queues can share. Use a
budget when several queues use the same downstream resource.

**Example.** The queues `billing` and `crm` both call one vendor API. The API allows four calls at
the same time. Each queue has its own policy. The deployment also stores a budget named
`vendor-api`, with a maximum of four active tasks.

1. At 0 s, `billing` starts three `invoice.sync` tasks that name `vendor-api`.
2. At 1 s, `crm` has two ready `contact.sync` tasks. Its own policy has room, but the budget has
   room for one task.
3. Workhorse admits one `contact.sync` task. The other task stays ready.
4. At 3 s, one `invoice.sync` task completes. Workhorse wakes the workers of `crm`, and the waiting
   task starts.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/concurrency-budget-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/concurrency-budget-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/concurrency-budget-dark.png">
  <img src="../../site/public/diagrams/concurrency-budget-light.png" width="960" alt="A budget limits the active tasks of several queues together">
</picture>

Give the queues a budget. Do not merge them into one queue. Thus, each queue keeps its own priority
order, pause control, and health row.

`Queue.syncBudgets` stores budgets in PostgreSQL, as `Queue.syncConcurrencyPolicies` stores
policies. `Queue.listBudgets` returns them. Go applications use `Queue.SyncBudgets` and
`Queue.ListBudgets`. Python applications use `Queue.sync_budgets` or `AsyncQueue.sync_budgets`, and
`Queue.list_budgets` or `AsyncQueue.list_budgets`. .NET applications use `Queue.SyncBudgetsAsync`
and `Queue.ListBudgetsAsync`. The namespace owns its budgets. Workhorse removes the omitted budgets,
unless you disable pruning.

A task names its budget when you enqueue it, with the `budget` option beside `concurrencyKey`.

```ts
await queue.syncBudgets("workers", [{ name: "vendor-api", maxActive: 4 }]);

await queue.enqueue("invoice.sync", { id: 1 }, { queue: "billing", budget: "vendor-api" });
await queue.enqueue("contact.sync", { id: 2 }, { queue: "crm", budget: "vendor-api" });
```

The budget is an extra check. The task must also obey the policy of its queue. A budget can limit
the active tasks, the start rate, or both. A budget has no key limit, because each key belongs to
one queue. If no deployment synchronized the budget that a task names, the budget does not limit the
task.

A synchronization waits for each claim that admits work against a budget that it changes or
removes. Thus, a claim checks the room and charges the rate under one definition. A new definition
applies from the next claim.

A budget counts each valid lease once, even if the
[cost per start](250-rate-limits.md#charge-a-different-cost-for-each-start) exceeds one token.
If a lease expires, the budget gets its capacity back. A
release wakes each queue that has ready work that names the budget.

If a full budget blocks the entire window, Workhorse looks again without that budget. For example,
a worker can start a notification behind a group of document tasks that use all their budget slots.
You do not need a higher priority for the notification. The second search also has a limit.

If a worker asks for several tasks, it can get fewer tasks than the limits allow. Workhorse admits a
batch in rounds. Each round ranks each ready task in its key and in its budget. A task with a
limited key and a limited budget can get a key rank but miss its budget rank. Then the round leaves
another task of that key waiting, although the key had room. Workhorse never admits more than a
limit allows. A later round or claim can take the waiting task.

In TypeScript, `Queue.health()` reports each budget under `budgetPolicies`: its active count,
blocked ready work and saturation. `Queue.budgetStatuses` returns the same data alone. The only label on the
budget gauges in OpenTelemetry is the budget name.

<details>
<summary>Reference: budgets</summary>

**`BudgetDefinition`**

| Field       | Rule                                                                 |
| ----------- | -------------------------------------------------------------------- |
| `name`      | Required. 1 to 256 UTF-8 bytes.                                      |
| `maxActive` | Optional. An integer from 1 to 1,000,000. Counts across every queue. |
| `rate`      | Optional. A `RateLimit` of `limit`, `intervalMs`, and `burst`.       |

At least one of `maxActive` and `rate` is required. One call accepts at most 10,000 names.
`EnqueueOptions.budget` is 1 to 256 UTF-8 bytes. A task whose budget has no row admits freely.

**Synchronization.** `sync_budgets_v1` takes `workhorse:budgets`, then `workhorse:budget:<name>`
for every name it defines or can prune, in name order. A claim holds the per-budget lock from
admission to the bucket charge.

**Claim.** Each round locks the budgets in its window of up to 100 rows, in name order. Only the
first round of a batch waits for a budget lock. A budget the claim did not lock has no room for it.

**Release.** `notify_budget_capacity_v1` wakes at most 100 waiting queues per release.

**Status.** `budget_status_v2` reports at most 100 budgets. The TypeScript fields include `active`,
`availableTokens`, `saturated`, `blockedReady`, `waitingForTokens`, `aboveBurst`, `nextEligibleAt`,
`sampleCapped` and `budgetSetCapped`.

**OpenTelemetry**, with `workhorse.budget.name` as the only dimension:
`workhorse.budget.concurrency.limit`, `workhorse.budget.concurrency.active`,
`workhorse.budget.rate_limit.configured`, `workhorse.budget.rate_limit.available_tokens`,
`workhorse.budget.blocked_ready`, and `workhorse.budget.next_eligible_delay`.

More detail: [Data model: budget and budget_bucket](../architecture/data-model.md#budget-and-budget_bucket).

</details>

## Get capacity back from a stopped worker

A lease is the time for which a worker owns a task, as [leases and fences](020-leases-and-fences.md)
explains. A policy counts a task as active only while its lease is valid.

**Example.** Worker W3 holds three active `tenant-a` tasks. Its machine loses power, and nothing
tells PostgreSQL.

1. Until the leases expire, the three tasks count as active. `tenant-a` stays full.
2. When the leases expire, PostgreSQL stops counting the tasks. A claim can use that capacity
   immediately.
3. Soon after, Workhorse returns the expired tasks to the queue. This release wakes the workers that
   wait on `mail`.

The policy counts only active tasks whose leases did not expire. Thus, a stopped process cannot
block the queue permanently. The policy limits dispatch, but it does not give exclusive access. If
W3 was only frozen, its old handler can run at the same time as the new attempt. [Fence
tokens](020-leases-and-fences.md) still prevent the old attempt from recording a result. Handlers
must still accept at-least-once delivery.

The policy does not give exclusive access while every lease is valid either. A worker renews its
lease before the lease ends. Suppose that a renewal starts just before the lease ends, and has not
committed when the lease ends. A claim that runs after the lease ends, but before the commit, counts
that lease as expired. It can start one more task, and then both leases are valid. Thus the queue
can have one task above its limit for each such overlap. A `maxActive` of 1 is not a mutual
exclusion lock. Do not use it as one.

If a task leaves a full queue, a full key, or a full
[admission shard](#run-many-workers-against-one-limit), PostgreSQL wakes the workers that listen for
that queue. Other releases wake no worker, because no claim waits for them. If a notification is
lost, polling still finds the capacity.

An expired lease changes no row, so it wakes no worker. In step 2, a worker that found the queue
full continues to sleep. That worker finds the capacity at its next poll, or when Workhorse returns
the expired task to the queue. That release comes from a full queue, so it wakes the waiting
workers.

<details>
<summary>Reference: capacity and release notifications</summary>

**Counting.** Admission counts only active rows whose `expires_at` is later than now, through a
partial index of the active rows of the queue: `task_runtime_active_queue_key_expiry_idx` or
`task_runtime_active_queue_shard_idx`. The count takes no row lock. A renewal through
`heartbeat_many_v2` that commits after a claim reads the clock can put the queue one task above
`max_active`, or a key one task above `max_active_per_key`, for each such overlap.

**Notification.** `notify_concurrency_capacity_v1` runs when a governed runtime leaves `active` or
is deleted. Completion, failure, retry release, cancellation, durable wait, and recovery all count.
It publishes the queue on `workhorse_tasks` when any of these holds:

1. The admission shard of the row has its share of active rows.
2. The active rows of the queue reach `max_active`.
3. The `concurrency_key` of the row has `max_active_per_key` active rows.

The count includes expired leases and releases that have not committed. A release that cannot take
the lock of its shard at once publishes without counting. The trigger counts the shard first, then
the queue, then the key, and stops at the first count that reaches its limit. It reads the shard
through `task_runtime_active_queue_shard_idx`. Below every limit, the queue count reads up to
`max_active` active rows.

**Lease expiry.** Neither `notify_concurrency_capacity_v1` nor `notify_budget_capacity_v1` runs when
a lease expires. Recovery, `recover_expired_v1`, releases the expired row on a later maintenance
tick, and that release publishes the queue.

More detail: [Task lifecycle: Admission policies](../architecture/lifecycle.md#admission-policies) and [Task lifecycle: Capacity release notifications](../architecture/lifecycle.md#capacity-release-notifications).

</details>

## Run many workers against one limit

If every claim locked one shared count, the claims of a queue would run one at a time. Workhorse
divides the limit of a queue into admission shards. An admission shard is one part of the limit.

**Example.** The queue `export` has a limit of forty active tasks and no key limit. Workhorse
divides the limit into eight shards of five tasks each. Workers A and B claim at the same time.

1. Worker A locks shard 2, and worker B locks shard 5. Neither worker waits for the other.
2. Worker A wants ten tasks. Its shard has room for five, so A also uses shard 3, which no other
   claim holds. A admits ten tasks.
3. Worker B also wants ten tasks. B does not use room on shards 2 or 3, because A holds them. B uses
   shard 6, which is free, and admits ten tasks.
4. Both claims commit. Twenty tasks started at the same time, and the total stays within forty.

The shares of the shards add up to the limit, and each active lease counts against one shard. A
claim locks a shard and uses the share of that shard. If that share is too small, the claim also
uses other shards. It uses only shards that no other claim holds. Thus, two claims that hold
different shards admit tasks at the same time.

A claim can see room on a shard that it does not hold. It does not use that room, because another
claim can use it at the same time. Thus, the total never goes above the limit. If a claim stops
early for this reason, it wakes another worker. That worker finds the room after the other claim
commits.

A queue without a queue-wide limit has no shard. A queue with a key limit has one shard, because key
admission must see the full queue. `Queue.syncConcurrencyPolicies` and
`Queue.syncRateLimitPolicies` rebuild the shards of a queue each time that they run. Thus, the
shares always match the current policy.

A release from a full shard wakes workers, even if other shards have room. The release cannot see a
claim that did not commit, and that claim can fill the other shards.

<details>
<summary>Reference: admission shards</summary>

**Shard count.** `admission_shard_count_v1(max_active, max_active_per_key, rate_burst,
per_key_limit)` returns:

| Queue policy                                 | Shards                                              |
| -------------------------------------------- | --------------------------------------------------- |
| Neither `max_active` nor a rate policy       | 0                                                   |
| `max_active_per_key` or a per-key rate limit | 1                                                   |
| Otherwise                                    | `LEAST(8, max_active, rate_burst)`, ignoring a null |

**Shares.** `admission_share_v1(total, shards, shard)` returns `total / shards`, plus 1 for each
shard below `total % shards`. The shares sum to the total.

**Home shard.** A claim starts at shard `pg_backend_pid() % shards`. It takes the first shard lock
it can get at once. When every shard is held, it waits for its home shard.

**Borrowing.** A claim tries the lock of another shard with room only without waiting. It never
counts a shard that another claim holds. A claim that stops at a full held room while a shard it
could not lock had room publishes the queue on `workhorse_tasks`.

**Rebalancing.** `rebalance_admission_shards_v1` rebuilds the rows of a queue. Both policy
synchronizations call it for every queue they change or prune. A claim calls it when the stored
rows do not match the policy.

More detail: [Data model: admission_shard](../architecture/data-model.md#admission_shard) and
[Task lifecycle: Batched admission rounds](../architecture/lifecycle.md#batched-admission-rounds).

</details>

## Claim at read committed

A claim must run at the read committed isolation level. Read committed is the PostgreSQL default.

**Example.** An application claims `mail` tasks in its own transaction. It opened the transaction at
repeatable read.

1. Workhorse checks the isolation level before it takes a lock. The level is repeatable read, so
   Workhorse rejects the claim with an error.
2. The application opens a new transaction at read committed and claims again.
3. The claim takes its locks, counts the active leases, and admits the tasks that fit the policy.

Admission must see every lease that other claims committed. If it does not, two claims can each
count the same room.

A claim takes its locks first, and then counts the active leases. At read committed, PostgreSQL
reads the count from a snapshot after the locks. Thus, the count includes each claim that committed
while this claim waited. At repeatable read or serializable, the count uses the snapshot of the
transaction. That snapshot can be older than the wait, so two claims can both admit more than a
shared limit.

Thus, Workhorse rejects a claim at those levels. If a claim runs in a transaction that you own,
check its level. For example, check the level of a transaction that you give to `forTransaction`.

<details>
<summary>Reference: isolation check</summary>

- `claim_v1`, `claim_many_v2`, and `complete_many_and_claim_v2` raise SQLSTATE `0A000` before any
  lock unless `transaction_isolation` is `read committed` or `read uncommitted`.
- PostgreSQL runs `read uncommitted` as read committed, so Workhorse accepts it.

More detail: [Task lifecycle: Isolation requirement](../architecture/lifecycle.md#isolation-requirement).

</details>

## Next

- [020-leases-and-fences.md](020-leases-and-fences.md) — learn why capacity can return safely after
  a lease expires
- [250-rate-limits.md](250-rate-limits.md) — limit how fast new work starts
- [310-workers.md](310-workers.md) — compare the slots of one process with limits for the full fleet

---

Exact limits, SQL functions, indexes, and admission rules:
[`architecture/data-model.md`](../architecture/data-model.md#concurrency_policy).
