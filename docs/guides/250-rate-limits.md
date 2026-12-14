# How do I control how quickly work starts?

<!-- scenario-names: acme, globex, invoices, refunds, payments, webhooks, provider, provider-api -->

A rate limit protects an external service from too many task starts. For example, a payment
provider can accept sixty requests each minute. A [concurrency policy](240-concurrency-policies.md)
cannot enforce this limit, because it limits only the tasks that run at the same time. A rate-limit
policy sets how quickly new tasks start, even when each task ends quickly. PostgreSQL stores the
state of each limit, so all worker processes see the same state. Rate limits require the full tier.
[Compare rate limits with throttle and other controls](235-choosing-limits.md).

## Limit how quickly a queue starts tasks

**Example.** Queue `provider-api` calls a payment provider that accepts about sixty new requests
each minute. The rate-limit policy of the queue adds sixty tokens each minute. It keeps a maximum of
ten tokens after an idle period. Each task start uses one token. This is a token bucket: time adds
tokens to the bucket at the rate, and the burst sets the maximum number of tokens.

1. Before 0 s, the queue is idle for one hour. The bucket holds only ten tokens, because the burst
   limits it.
2. At 0 s, your app enqueues 50 tasks. Workers start ten tasks immediately and use all ten tokens.
3. After 0 s, the other 40 tasks stay `ready`. PostgreSQL adds one token each second, and each
   token lets a worker start one more task.
4. At about 0.2 s, eight of the first ten tasks end. A task that ends gives back no token, so the
   next start still waits for the next token.
5. At about 40 s, the last of the 50 tasks starts. After the first ten, no more than one task
   started each second.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-bucket-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/rate-limits-bucket-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-bucket-dark.png">
  <img src="../../site/public/diagrams/rate-limits-bucket-light.png" width="960" alt="The burst starts ten tasks at once, and the rate starts one each second">
</picture>

The bucket counts starts, not running tasks. A task that succeeds, fails, waits, or loses its lease
gets no token back. A retry is a new start, so it uses a token too. Set the limit for attempts, not
for tasks.

PostgreSQL calculates each refill from its own clock. If the clock of a worker is fast, the worker
cannot create tokens. The claim transaction uses the token, so two workers cannot use the same
token.

To set a rate limit, synchronize a rate-limit policy for the queue.

```ts
await queue.syncRateLimitPolicies("workers", [
  {
    queue: "provider-api",
    rate: { limit: 60, intervalMs: 60_000, burst: 10 },
    perKey: { limit: 5, intervalMs: 60_000, burst: 2 },
  },
]);
```

The `rate` bucket adds `limit` tokens in each `intervalMs`. `burst` sets the maximum number of
tokens after an idle period. Thus, a quiet hour gives a limited number of immediate starts.
`perKey` is optional. It adds one bucket for each key, as the next section shows.

### Claim spacing

Use `RateLimit.every` to prevent a burst of claims after idle time. It is a preset for a rate,
not an extra limit. In TypeScript, `RateLimit.every(1_000)` sets
`{ limit: 1, intervalMs: 1_000, burst: 1 }`. After a claim, the same bucket needs at least
one second to supply another token. A retry needs another token too.

Set the preset on the queue `rate`, on `perKey`, or on the `rate` of a named budget.
For a cost above one, give the named budget a burst that covers the cost instead.
You can still use claim spacing on the queue or key. Each of those buckets charges one token.

The interval separates claim admissions, not handler starts or HTTP requests. A worker can delay
the first handler after its claim. The next handler can then start soon after the first one.
If the provider requires a gap between requests, enforce that gap where you send them.

In the [claim spacing demo](https://demo.workhorse.run/production/tasks?tags=claim-spacing)
(`claim-spacing`), open the three catalog tasks from one completed run. Match `run` in **Input**.
The three newest tasks can come from different runs. In **Task history**, compare the **Claimed**
times. The demo sets a minimum gap of 15 seconds. The timestamps alone do not explain a delay.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-claim-spacing-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/rate-limits-claim-spacing-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-claim-spacing-dark.png">
  <img src="../../site/public/diagrams/rate-limits-claim-spacing-light.png" width="960" alt="With one token every 15 seconds, the earliest claims for three ready tasks are at 0, 15 and 30 seconds.">
</picture>

<details>
<summary>Reference: bucket fields, refill, and consumption</summary>

**`RateLimit`**, used for `rate` and `perKey`

| Field        | Column                                    | Rule                                         |
| ------------ | ----------------------------------------- | -------------------------------------------- |
| `limit`      | `rate_limit`, `per_key_limit`             | Tokens added per interval. 1 to 1,000,000.   |
| `intervalMs` | `rate_interval_ms`, `per_key_interval_ms` | 1 to 86,400,000 ms (one day).                |
| `burst`      | `rate_burst`, `per_key_burst`             | Tokens kept after idle time. 1 to 1,000,000. |

The three `perKey` columns are all set or all null.

**Minimum claim interval.** Each factory sets `limit` and `burst` to 1. These calls set the same
interval for a queue, a key, or a budget:

| SDK             | One second between claims                    |
| --------------- | -------------------------------------------- |
| TypeScript      | `RateLimit.every(1_000)`                     |
| Python          | `RateLimit.every(1_000)`                     |
| Go              | `workhorse.RateLimitEvery(1_000)`            |
| Rust            | `RateLimit::every(1_000)`                    |
| Ruby            | `Stablemates::Workhorse::RateLimit.every(1)` |
| Java and Kotlin | `RateLimit.every(Duration.ofSeconds(1))`     |
| .NET            | `RateLimit.Every(TimeSpan.FromSeconds(1))`   |

Each factory keeps the supplied interval until synchronization. TypeScript, Python, Go, and Rust
take whole milliseconds. PostgreSQL checks the integer value and range for rates it receives.
An SDK can reject a value that it cannot encode.
In Go, assign the result to a variable. Use its address for `PerKey` or a budget's `Rate`.

Ruby takes `Numeric` seconds. Java and Kotlin use the same Java factory with `java.time.Duration`.
C# takes a `TimeSpan`. These SDKs reject negative durations. They round to the nearest millisecond,
half up, then check the range before they send the synchronization statement.

Ruby rejects nonfinite seconds. Both `RateLimit.every` and `RateLimit.new` keep `Integer`,
`Rational`, and `BigDecimal` values exact until rounding. A `Float` can lose precision during
multiplication. For example, `BigDecimal("0.5005")` gives 501 ms, but `0.5005` gives 500 ms.

**Refill.** `rate_limit_bucket_v1` refills a bucket in these steps:

1. It computes the elapsed time from `clock_timestamp()`.
2. It clamps a negative elapsed time to zero.
3. It adds `elapsed_ms * limit / interval_ms`.
4. It caps the result at `burst`.

A start needs one whole token from each applicable queue and key bucket.

**Consumption.**

- The claim consumes one token from each applicable queue and key bucket for each start.
- Completion, failure, cancellation, durable suspension, and lease expiry never refund a token.
- A queue without a `rate_limit_policy` row has no queue rate limit. A named budget can still apply.

More detail: [Data model: Consumption and cleanup](../architecture/data-model.md#consumption-and-cleanup), [Data model: Policy columns](../architecture/data-model.md#policy-columns), and [Data model: Bucket state](../architecture/data-model.md#bucket-state).

</details>

## Give each customer its own bucket

**Example.** Queue `provider-api` serves two customers, `acme` and `globex`. Each enqueue sets
`concurrencyKey` to the customer. The `perKey` bucket of the policy lets each customer start five
tasks each minute, with a burst of two.

1. At 0 s, `acme` enqueues 20 tasks. Two tasks start immediately and use all tokens in the `acme`
   bucket.
2. At 6 s, `globex` enqueues one task. Eighteen `acme` tasks wait before it.
3. Soon after, a worker claims a task. It skips the `acme` tasks, because the `acme` bucket has no
   whole token.
4. The `globex` bucket is full, and the queue bucket has a token, so the `globex` task starts.
5. At 12 s, the `acme` bucket has one new token, so one more `acme` task starts.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-keys-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/rate-limits-keys-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-keys-dark.png">
  <img src="../../site/public/diagrams/rate-limits-keys-light.png" width="960" alt="Each key has its own bucket, so one customer does not delay another">
</picture>

The tasks of `acme` wait for the tokens of `acme`, and they do not delay `globex`. A task without a
key uses only the queue bucket.

A start needs a token from two buckets: the queue bucket and the bucket of its key. The skipped
`acme` tasks stay `ready`, so later tasks can start. A claim looks at only a limited number of ready
tasks, in priority order. If a task waits behind more tasks than that limit, it waits until the
claim can see it.

The same `concurrencyKey` also counts toward the key limit of a
[concurrency policy](240-concurrency-policies.md), if the queue has one. The key stays part of the
accepted task.

<details>
<summary>Reference: keyed buckets and the policy window</summary>

- A `perKey` policy gives every non-null `task.concurrency_key` an independent bucket within its
  queue.
- `concurrency_key` is 1 to 256 UTF-8 bytes.
- `claim_policy_batch_v2` inspects at most the first 100 ready rows. It orders them by priority
  descending, FIFO sequence, and task identity. A worker claim names the types of its handlers. It
  then inspects the first 100 rows of those types among the first 1,000 ready rows.
- It selects candidates whose key has concurrency capacity and a rate token.
- The claim consumes the queue token and the key token only after its runtime update selects the
  candidate.
- A claim that admits nothing enters the worker's bounded empty-claim wait.

**Bucket rows.**

- A key bucket that has never started a task has no row and counts as full.
- `rate_limit_bucket` gains a row for a key only when that key consumes a token.
- Each claim inspects the oldest 100 key buckets of its queue. It removes those that have fully
  refilled.

More detail: [Task lifecycle: Key limits and the policy window](../architecture/lifecycle.md#key-limits-and-the-policy-window) and [Data model: Concurrency key](../architecture/data-model.md#concurrency-key).

</details>

## Deploy the rate-limit policies

**Example.** The `payments` service owns the rate-limit policies of `provider-api` and `webhooks` in
its namespace.

1. At the first deploy, the service synchronizes the two policies. Workhorse creates them.
2. Later, the provider increases its limit, and the service stops sending webhooks.
3. At the second deploy, the service synchronizes only `provider-api`, with the new rate. Workhorse
   updates that policy and removes the `webhooks` policy and its buckets.
4. The time before the second deploy adds tokens at the old rate. The new rate applies from the
   deploy.
5. At the third deploy, the service synchronizes `webhooks` again. Workhorse creates the policy
   again, and its bucket starts full.

Rate-limit policies are desired state: the full list of policies that the deployment wants. Your
deployment declares each policy that its namespace owns. The call makes the database match that
list. It adds new policies, updates changed policies, and by default removes the policies that the
list does not contain. Another namespace cannot replace a queue that this namespace owns.

In TypeScript, use `Queue.syncRateLimitPolicies`. `Queue.listRateLimitPolicies` returns the stored
definitions.

In Go, use `Queue.SyncRateLimitPolicies` through the executor that your application owns.
`Queue.ListRateLimitPolicies` returns the stored definitions.

In Python, use `Queue.sync_rate_limit_policies` or `AsyncQueue.sync_rate_limit_policies` through the
connection that your application owns. `Queue.list_rate_limit_policies` and
`AsyncQueue.list_rate_limit_policies` return the stored definitions.

In Rust, use `Queue::sync_rate_limit_policies` and `Queue::list_rate_limit_policies`. In Ruby, use
`Queue#sync_rate_limit_policies` and `Queue#list_rate_limit_policies`.

In Java, use `Queue.syncRateLimitPolicies` and `Queue.listRateLimitPolicies`. In Kotlin, use
`Queue.syncRateLimitPoliciesSuspend` and `Queue.listRateLimitPoliciesSuspend`.

In C#, use `Queue.SyncRateLimitPoliciesAsync`. `Queue.ListRateLimitPoliciesAsync` returns the stored
definitions.

Use the same queue name when you enqueue. If the traffic of a caller needs its own bucket, set
`concurrencyKey` to that caller.

If you delete a policy, Workhorse deletes its buckets. Thus, a policy that you create again starts
with a full burst.

<details>
<summary>Reference: synchronization and listing</summary>

| SDK        | Synchronize                                                                                        | List                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| TypeScript | `Queue.syncRateLimitPolicies(namespace, definitions, { prune })`                                   | `Queue.listRateLimitPolicies(queueNames)`                                   |
| Python     | `Queue.sync_rate_limit_policies(namespace, definitions, prune=True)`, and the same on `AsyncQueue` | `Queue.list_rate_limit_policies(queue_names)`, and the same on `AsyncQueue` |
| Go         | `Queue.SyncRateLimitPolicies(ctx, namespace, definitions, options...)`                             | `Queue.ListRateLimitPolicies(ctx, queueNames)`                              |
| Rust       | `Queue::sync_rate_limit_policies(namespace, definitions, prune)`                                   | `Queue::list_rate_limit_policies(queues)`                                   |
| Ruby       | `Queue#sync_rate_limit_policies(namespace, definitions, prune: true)`                              | `Queue#list_rate_limit_policies(queues: nil)`                               |
| Java       | `Queue.syncRateLimitPolicies(namespace, definitions, prune)`                                       | `Queue.listRateLimitPolicies(queues)`                                       |
| Kotlin     | `Queue.syncRateLimitPoliciesSuspend(namespace, definitions, prune, connection)`                    | `Queue.listRateLimitPoliciesSuspend(queues, connection)`                    |
| .NET       | `Queue.SyncRateLimitPoliciesAsync(namespace, definitions, prune)`                                  | `Queue.ListRateLimitPoliciesAsync(queues)`                                  |

- Every SDK wraps `sync_rate_limit_policies_v1(namespace, definitions, prune)`.
- A definition contains only `queue`, `rate`, and optional `perKey`.
- One call accepts at most 10,000 unique queues.
- The call rejects a queue that another namespace owns.
- Rust requires a `prune` argument. The other SDKs prune by default. Pruning removes the
  namespace's policies that the call omits.
- The call rebalances the admission shards of every queue it changes.
- For each queue whose rate changed, the call reads `clock_timestamp()` one time. It refills the
  shards and key buckets of the queue to that reading at the old rate. The new rate applies from
  that reading.
- Deleting a policy cascades to its `rate_limit_bucket` rows.
- A listing has no implicit result cap. An omitted or empty list of names reads every policy.
- A fast-tier queue rejects a rate-limit policy with `P1007`.

More detail: [Data model: Synchronization](../architecture/data-model.md#synchronization-1), [Data model: Listing](../architecture/data-model.md#listing-2), and [Schema and SQL protocol: .NET queue](../architecture/schema-and-protocol.md#net-queue).

</details>

## See which tasks wait for tokens

**Example.** At 10 s, about 30 tasks of `provider-api` still wait for tokens.

1. An operator calls `Queue.rateLimitStatuses`.
2. The status shows no available tokens, a sampled count of ready tasks that wait for tokens, and a
   next start in about one second.
3. The health of the queue reports `rate-limit-throttled`. The dashboard shows it as an expected
   `Start rate limited` check, not as a failure.
4. At about 40 s, the last task starts. The status shows no waiting tasks, and the check clears.

`Queue.rateLimitStatuses` shows the available queue tokens and the ready tasks that wait for tokens.
It also shows the number of keys that wait and the next time that a sampled task can start. These
facts show the difference between a task that waits for a token and a queue with no work.
`Queue.health()` includes the same summary.

If ready tasks wait for tokens, queue health reports a degraded reason. The dashboard shows this
reason as a neutral `Start rate limited` check. The Queues page of the dashboard shows the concurrency and
the start rate in separate columns.

<details>
<summary>Reference: status fields and caps</summary>

`Queue.rateLimitStatuses(queueNames)` returns one `RateLimitStatus` per policy:

| Field             | Meaning                                                 |
| ----------------- | ------------------------------------------------------- |
| `availableTokens` | Refilled queue tokens, summed over the admission shards |
| `throttledReady`  | Sampled ready rows waiting for tokens                   |
| `throttledKeys`   | Distinct sampled keys waiting for tokens                |
| `nextEligibleAt`  | The earliest sampled time a waiting task can start      |
| `sampleCapped`    | More ready rows existed than the sample reads           |
| `policySetCapped` | More policies existed than the call observes            |

- The call observes at most 100 policies, and the oldest 100 ready rows per policy.
- `QueueHealth.rateLimitPolicies` carries the same observations and sets `capped` when either limit
  applies.
- `rate-limit-throttled` is a degraded health reason code. The dashboard labels it `Start rate limited`.
- The Queues page of the dashboard shows concurrency and start rate in separate columns.
- OpenTelemetry exports configured starts per second, available queue tokens, throttled ready
  depth, and next-eligibility delay. Queue name is the only policy dimension.

More detail: [Data model: Status and telemetry](../architecture/data-model.md#status-and-telemetry).

</details>

## Share one bucket across queues

**Example.** Queues `invoices` and `refunds` call the same provider, and the limit of the provider
applies to the two queues. A rate-limit policy on one queue cannot see the starts of the other
queue. Thus, you synchronize one budget, `provider`, with a `rate`, through `Queue.syncBudgets`. A
budget is a named limit that tasks in any queue can use. Each task in the two queues sets
`budget: "provider"`.

1. An `invoices` task starts and uses one token from the `provider` bucket.
2. A `refunds` task starts and uses the next token from the same bucket.
3. When the bucket is empty, the ready tasks in the two queues wait for the next token.

PostgreSQL refills a budget in the same way as a queue bucket. A task names its budget with the
`budget` enqueue option. The budget is an extra check, in addition to the rate-limit policy of each
queue. It has no bucket for each key. If a task names a budget that has no definition, the task
starts without a budget limit.

In TypeScript, `Queue.budgetStatuses` shows the available tokens and the sampled ready tasks that
wait for the budget. `Queue.health()` shows the same facts.

<details>
<summary>Reference: budgets with a rate</summary>

- A `budget` row has a nullable `max_active` and a nullable `rate_limit`, `rate_interval_ms`, and
  `rate_burst`. The three rate columns are all set or all null, with the bounds of
  `rate_limit_policy`. At least one limit is required.
- `Queue.syncBudgets(namespace, definitions, { prune })` wraps `sync_budgets_v1`. A definition
  contains only `name`, optional `maxActive`, and optional `rate`.
- A changed budget rate refills `budget_bucket` to one `clock_timestamp()` reading at the old rate.
  The new rate applies from that reading.
- `budget_name` is 1 to 256 UTF-8 bytes.
- `budget_bucket` holds one row per budget with the refill arithmetic of `rate_limit_bucket_v1`.
  Deleting a budget cascades to its bucket.
- A claim charges only the tasks it starts. Each start costs one token by default.
- In TypeScript, `Queue.budgetStatuses(budgetNames)` reports at most 100 budgets. Each row carries
  `availableTokens`, null without a rate, and `blockedReady`, the sampled tasks the budget blocks.
- `QueueHealth.budgetPolicies` carries the same rows.

More detail: [Data model: Synchronization](../architecture/data-model.md#synchronization-2), [Data model: Counting and charging](../architecture/data-model.md#counting-and-charging), [Data model: Naming a budget on a task](../architecture/data-model.md#naming-a-budget-on-a-task), and [Data model: Status and telemetry](../architecture/data-model.md#status-and-telemetry-1).

</details>

## Charge a different cost for each start

**Example.** The provider counts records, not requests. An `invoices` task sends four records in
one request. The burst allows ten records at once. The bucket then adds one token each second.

```ts
await queue.syncBudgets("payments", [
  { name: "provider", rate: { limit: 60, intervalMs: 60_000, burst: 10 } },
]);
await queue.enqueue(
  "invoices",
  { ids: [11, 12, 13, 14] },
  { queue: "invoices", budget: "provider", budgetCost: 4 },
);
```

1. Earlier starts leave three tokens in `provider`.
2. A worker tries to claim the task. The task stays `ready`. The balance stays at three tokens.
3. After one second, the bucket holds four tokens if no other queue used them.
4. The worker claims the task and uses all four tokens.

Use `budgetCost` for a strict quota. Each start, including a retry, needs the full cost. Workhorse
never borrows or refunds tokens. The cost applies only to the named rate. The queue and key each
count one start. Each concurrency limit counts one active task. A budget without a rate charges
no tokens.

In the [weighted cost demo](https://demo.workhorse.run/production/tasks?tags=weighted-cost),
open both imports from one completed run. Match `run` in **Input**. Compare `contacts` and
`budgetCost` with the **Claimed** times in **Task history**. The smaller import needs two tokens.
The larger import needs all four, even if three are available.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-weighted-cost-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/rate-limits-weighted-cost-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-weighted-cost-dark.png">
  <img src="../../site/public/diagrams/rate-limits-weighted-cost-light.png" width="960" alt="The smaller import spends two tokens. The larger import waits for all four tokens and spends none while it waits.">
</picture>

If the key has room and a task waits for refill, cheaper tasks for that budget wait for the
rest of that claim. A task whose key has no room does not hold up the budget. Workhorse does
not guarantee fairness across keys or queues. Another queue can use each refill and leave an
expensive task waiting indefinitely. Use separate budgets if each queue must make progress.

<details>
<summary>Reference: cost and claim order</summary>

- `EnqueueOptions.budgetCost` requires `budget`. It accepts an integer from 1 through 1,000,000.
  The default is 1. All seven SDKs let you set this cost.
- Only TypeScript returns `TaskSnapshot.budget` and `TaskSnapshot.budgetCost` from `Admin.getTask`.
  If the task names a budget, `workhorse admin task <task-id> --json` includes both fields.
  The text output omits them.
- The claim checks at most 100 candidates in priority, sequence and task ID order. For each budget,
  it counts otherwise eligible tasks against concurrency and sums their costs against tokens.
  It skips costs above the burst in both tests.
- An omitted cost and a cost of 1 give the same fingerprint. A change conflicts on `budget`.
  Redrive copies the name and cost. In TypeScript, offline `replayHandler` also treats a stored
  null child cost as 1. It checks the request, not the current burst.

More detail: [Data model: Naming a budget on a task](../architecture/data-model.md#naming-a-budget-on-a-task) and [Data model: Counting and charging](../architecture/data-model.md#counting-and-charging).

</details>

## Charge a budget inside a task

**Example.** Instead of sending all four records at once, an invoice handler sends two requests.

1. The task starts without a claim charge to `provider`. The bucket holds three tokens.
2. Each request has its own checkpoint name and a [permit](130-durable-waits.md#limit-checkpoint-operations) for two tokens from `provider`.
3. The first operation uses two tokens. The worker saves its result before the next token arrives.
4. Only one token remains. Workhorse suspends the task at the second checkpoint.
5. On replay, the first checkpoint returns its saved result. Only the second still needs tokens.

Set `budgetCost` at enqueue to charge each claim. Set `permit` on a checkpoint to charge each
new operation. A task can use both only with different budget names. A batch handler cannot use
permits. A permit needs a rate but ignores `maxActive`. Other tasks can charge the same bucket
at claim. Workhorse does not reserve tokens or guarantee that a task gets the next refill.

In the [checkpoint permit demo](https://demo.workhorse.run/production/tasks?tags=checkpoint-permit),
open a successful `demo.paginated-inventory` task. Each new page needs a permit. In **Task history**,
**Waiting for permit** shows the time from **Permit pending** to **Permit check due**.
**Execution since final claim** excludes that wait. The handler reuses the pages in
**Interim results** without another charge.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-checkpoint-permit-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/rate-limits-checkpoint-permit-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-checkpoint-permit-dark.png">
  <img src="../../site/public/diagrams/rate-limits-checkpoint-permit-light.png" width="960" alt="In this run, one attempt reads three pages across three claims. Each permit wait frees the worker slot. The handler reuses saved pages at no cost.">
</picture>

<details>
<summary>Reference: charges for checkpoint operations</summary>

- `checkpoint_permit_v1` shares `budget_bucket` with claims. It uses `rate_burst`, not `max_active`.
- A stored result costs nothing. A new operation needs the full `cost`. A missing rate causes a configuration error.
- A permit suspension keeps the task `scheduled`, not `ready`. Budget status samples ready tasks only.

More detail: [Checkpoint permits](../architecture/data-model.md#checkpoint-permits), [permit suspension](../architecture/lifecycle.md#permit-suspension), and [status and telemetry](../architecture/data-model.md#status-and-telemetry-1).

</details>

## Find tasks that cannot start

**Example.** The operator reduces the burst of `provider` from ten tokens to three.

1. A ready `invoices` task still costs four tokens. Even a full bucket cannot pay for it.
2. The next claim skips it and can start a cheaper task in the same window.
3. The operator sees the task in the `aboveBurst` count and raises the burst to four.

In TypeScript, check `Queue.budgetStatuses` or `Queue.health()`. If `waitingForTokens` is positive,
some tasks need more tokens than the bucket holds. If `aboveBurst` is positive, refill alone cannot help.
Raise the burst or cancel the affected tasks. If they fill the claim window, the worker cannot
reach later tasks.

Workhorse rejects new tasks, replacements and redrives that cost more than the current burst.
An exact replay of an earlier enqueue still returns the original task.

<details>
<summary>Reference: blocked starts</summary>

- PostgreSQL checks replay before the current burst. For new work above the burst, it raises
  SQLSTATE `P0001` with `budgetCost exceeds the configured budget burst`. Other errors also use
  `P0001`. Do not use the code alone to identify this error.
- Only the database knows the current policy. The SDK reports a database error, not a cost
  validation error. The usual drivers return `DatabaseError` in TypeScript with `pg`,
  `RaiseException` with Psycopg, `RaiseError` with asyncpg and `*pgconn.PgError` with pgx.
  Rust reports `Error::Postgres` with tokio-postgres or `Error::Database` with SQLx. Ruby wraps
  the error in `DatabaseError`. Java, Kotlin and .NET use `DatabaseException`. Other adapters
  can return different errors.
- A claim cannot see past 100 candidates that all exceed their bursts.
- `budget_status_v2` and `queue_health_v1` sample at most 101 ready rows per budget. The counts
  describe that sample, not the next task. `blockedReady` includes `waitingForTokens`,
  `aboveBurst` and tasks that wait for concurrency capacity. Each task counts at most once.
- With `budget_status_v2`, `blockedReady` can be positive when `saturated` is false. The older
  `budget_status_v1` tests for one token and reports zero blocked tasks unless the budget is saturated.
- `nextEligibleAt` still refers to one token, not the full cost of a task.

More detail: [Data model: Counting and charging](../architecture/data-model.md#counting-and-charging), [Data model: Naming a budget on a task](../architecture/data-model.md#naming-a-budget-on-a-task) and [Data model: Status and telemetry](../architecture/data-model.md#status-and-telemetry-1).

</details>

## Explain the wait before a claim

**Example.** Three `invoices` tasks become ready together. The `provider` budget starts full.
It holds one token and refills one token every 15 seconds. Each claim costs one token.

1. At 0 s, a worker claims the first task and uses the only token.
2. At 15 s, a worker claims the second task and uses the new token.
3. At 30 s, a worker claims the third task. Its handler finishes in 20 ms.

In **Tasks**, open the third task. In **Task history**, the wait before **Claimed** shows
30 seconds in `ready`. Expand **Budget details** to see the burst of one token at claim time.
The last refill can confirm that the budget lacked tokens for at least 15 of those seconds.
It does not explain the full wait or show how often a worker tried to claim the task.
The interval from **Claimed** to **Succeeded** shows the 20 ms of execution separately.

If older events lack budget data, compare the **Claimed** timestamps for the three tasks.
The gaps show the spacing between claims, not the cause.

For a ready task, **Claim budget** shows the budget name and cost. Compare the cost with the
number of whole tokens available. The refill estimate includes any cooldown and covers the full
cost. It is not a start time. If the cost exceeds the burst, refill cannot cover it.

Even with enough tokens, the task can wait for capacity. The dashboard reports when it can
confirm that the budget has reached its concurrency limit. If the budget has no definition, it
adds no limit. Check [checkpoint permits](#charge-a-budget-inside-a-task) separately.

<details>
<summary>Reference: claim timing</summary>

- `claimBudget` gives the name and cost. Only a ready task has `claimBudget.current`.
- The `claimed` event can include `claim_budget.ready_wait_ms` and `claim_budget.rate_wait_ms`.
  A missing refill interval does not mean the task had enough tokens throughout the wait.

More detail: [Dashboard: Claim budget](../architecture/dashboard.md#claim-budget).

</details>

## Respond to a provider limit

**Example.** The provider limits the account that `invoices` and `refunds` share.

1. An `invoices` handler gets HTTP 429 with `Retry-After: 30`.
2. It calls `await context.cooldown("provider", 30_000)`.
3. Workers stop new starts that name `provider` on both queues. Active tasks continue.
4. After the cooldown, the empty bucket starts to refill. The next start needs its full cost.

Use the budget of the account that the provider limits. It can differ from the budget of this
task. A shorter delay cannot reduce the deadline. The call does not retry the request or the task.
Handle the task result separately. A cooldown also delays new permits. It does not revoke a permit
that the worker already received.

In the [shared cooldown demo](https://demo.workhorse.run/production/tasks?tags=shared-cooldown),
open a successful `demo.provider-429` task. In **Outcome**, find `cooldownUntil` and the two
task IDs in `taskIds`. Open those tasks on the two queues. Compare their **Claimed** times in
**Task history** with `cooldownUntil`. Refill starts at that time, not before. Both tasks need
tokens from the same empty bucket.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-shared-cooldown-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/rate-limits-shared-cooldown-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-shared-cooldown-dark.png">
  <img src="../../site/public/diagrams/rate-limits-shared-cooldown-light.png" width="960" alt="After a simulated HTTP 429, refill starts at 45 seconds. One queue can claim at 60 seconds and the other at 75 seconds.">
</picture>

Read `Retry-After` with your HTTP client. Convert whole seconds to milliseconds. For an HTTP date,
subtract the current UTC time and round a positive difference up to whole milliseconds. Skip a
missing or invalid value, a past date, zero, or a delay outside the accepted range.

<details>
<summary>Reference: shared cooldown</summary>

- Full-tier handlers and batch members can call `cooldown`. TypeScript and Python take integer
  milliseconds from 1 through 86,400,000. Other SDKs round durations to whole milliseconds, half up.
  In Ruby, a `Float` can lose precision before rounding.
- The result is the time that refill starts again. If the budget does not exist or has no rate
  limit, every SDK returns no value. TypeScript returns `null` in this case. A stale lease is an error.
- In TypeScript, `Queue.budgetStatuses` and `Queue.health()` report `cooldownUntil` and `nextEligibleAt`.
  The latter includes the time to refill one token. TypeScript `Date` values have millisecond
  precision. PostgreSQL keeps microseconds.

More detail: [Data model: Shared cooldown](../architecture/data-model.md#shared-cooldown) and [Data model: Status and telemetry](../architecture/data-model.md#status-and-telemetry-1).

</details>

## Share one bucket between many workers

Many workers can claim tasks from one queue at the same time. If each claim locked one shared
balance, the claims would run one at a time. Thus, Workhorse divides the queue bucket into shares.
An admission shard is one part of the queue limit. Each share belongs to one
[admission shard](240-concurrency-policies.md#run-many-workers-against-one-limit), and each shard
refills its own share.

Each claim uses tokens only from the shards that it holds, so the queue cannot use more tokens than
it has. Claims that hold different shards start tasks at the same time. The shares add up to the
rate and the burst of the queue.

A `perKey` bucket must see the full queue. Thus, a policy with `perKey` keeps one shard, and its
claims run one at a time.

<details>
<summary>Reference: shard count and shares</summary>

`admission_shard_count_v1(max_active, max_active_per_key, rate_burst, per_key_limit)` returns:

| Policies on the queue                       | Shards                                                  |
| ------------------------------------------- | ------------------------------------------------------- |
| No `max_active` and no rate policy          | 0                                                       |
| `max_active_per_key` or `per_key_limit` set | 1                                                       |
| Otherwise                                   | `LEAST(8, max_active, rate_burst)`, ignoring a null one |

- `admission_share_v1(total, shards, shard)` gives each shard `total / shards`, plus 1 for each
  shard below `total % shards`.
- A shard holds at most its share of `rate_burst`.
- A shard refills at `rate_limit * share / (rate_interval_ms * rate_burst)` tokens per ms.
- Since schema version 43, a `rate_limit_bucket` row with `bucket_scope` `queue` is inert.

More detail: [Data model: Shard count](../architecture/data-model.md#shard-count) and [Data model: Bucket state](../architecture/data-model.md#bucket-state).

</details>

## Next

- [How do I stop one customer from consuming every worker?](240-concurrency-policies.md)
- [What happens when a task fails?](110-retries.md)
- [How do workers claim tasks safely?](020-leases-and-fences.md)

[Architecture reference](../architecture/data-model.md#rate_limit_policy-and-rate_limit_bucket).
