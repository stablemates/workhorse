# Which limit should I use?

First decide what must wait. An enqueue option controls which requests create tasks. A worker slot
or a policy controls when a worker can claim a task that Workhorse already accepted.
A checkpoint permit controls when a handler can start one operation within that task.

## Choose a control for each need

**Example.** Your app sends each order to a provider. The provider limits both the number of
requests in progress and how quickly new requests arrive.

1. Your app enqueues an order, but it loses the reply.
2. It repeats the same request with the same idempotency key. Workhorse returns the original task.
3. A worker has a free slot, but the queue has no token for a new start.
4. When the queue has a token and capacity for another active task, the worker can claim the task.

The full tier is the default. On the [fast tier](305-fast-tier.md), use only the controls marked **Full and fast**.
The tables use TypeScript names. Shared limits apply within one database.

### Choose which requests create tasks

Choose at most one keyed option per enqueue request. You can combine that option with claim limits.
The enqueue key and its scope do not set the `concurrencyKey` that groups tasks for claim limits.

| Need and option                                                       | Tier          | Result for the same key and scope                                                                 |
| --------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------- |
| Retry after a lost reply: [Idempotency](210-enqueue-idempotency.md)   | Full and fast | An equivalent request returns the retained task with `replayed`.                                  |
| Keep the first request in a fixed window: [Throttle](217-throttle.md) | Full and fast | An equivalent request returns the first task with `coalesced`, even after the task finishes.      |
| Keep the latest edit: [Debounce](215-debounce.md)                     | Full only     | During the window, an eligible update returns `replaced`. An active task gives `non_replaceable`. |

For both idempotency and throttle, a changed payload conflicts while Workhorse retains the key.
Only throttle records a `throttled` event for a repeat, and only on the full tier. Neither option
spaces claims. With debounce, use `reset` to wait until edits stop. You cannot also set `runAt`.

On the full tier, [dependencies](160-task-dependencies.md) work with idempotency, but not with throttle or debounce.
A [child task](170-child-tasks.md) request cannot use any of the three keyed options.

### Limit claims and active tasks

A rate adds tokens to a bucket over time. By default, each claim uses one token per applicable
bucket. A concurrency limit counts active tasks while their leases are valid.

| Need and control                                                                                       | Tier          | Combinations and restrictions                                                                             |
| ------------------------------------------------------------------------------------------------------ | ------------- | --------------------------------------------------------------------------------------------------------- |
| Limit work on one worker: [Worker slots](310-workers.md)                                               | Full and fast | Each worker adds slots. A free slot does not override claim limits.                                       |
| Stop claims for maintenance: [Queue pause](310-workers.md#pause-stop-and-drain-a-worker)               | Full and fast | Enqueue continues. Active tasks can finish.                                                               |
| Limit active tasks across workers: [Concurrency policy](240-concurrency-policies.md)                   | Full only     | Set `maxActive` for the queue. Add a rate to limit starts too.                                            |
| Limit active tasks per tenant: [Key concurrency](240-concurrency-policies.md)                          | Full only     | Add `maxActivePerKey` to the queue limit. Set `concurrencyKey` on each task.                              |
| Allow short bursts of starts: [Queue rate](250-rate-limits.md)                                         | Full only     | Combine `rate` with a concurrency policy. The burst limits how many tokens can accumulate.                |
| Give each tenant a quota: [Key rate](250-rate-limits.md)                                               | Full only     | Add `perKey` to the queue rate. A keyed task needs tokens from both buckets.                              |
| Keep a minimum gap between claims: [Claim spacing](250-rate-limits.md#claim-spacing)                   | Full only     | `RateLimit.every` is a preset for a queue, key or budget rate. It does not space HTTP requests.           |
| Share limits across queues: [Named budget](240-concurrency-policies.md#share-one-budget-across-queues) | Full only     | Name one `budget` per task. Set `maxActive`, `rate`, or both. A budget has no per-key limit.              |
| Count records: [Weighted budget](250-rate-limits.md#charge-a-different-cost-for-each-start)            | Full only     | `budgetCost` needs a named budget. A cost above one needs a larger burst than `RateLimit.every` provides. |

A claim must pass all applicable queue, key and budget checks. Without `concurrencyKey`,
the task skips the key checks. If the named budget has no definition, it adds no claim limit.
A task that lacks capacity or tokens stays `ready`. If arrivals exceed starts, the backlog grows.
Monitor ready depth and the age of the oldest ready task in [queue health](360-queue-health.md).

### Control work inside a handler

On the full tier, a handler can use these controls with claim limits. A batch handler can use
only the shared cooldown from this table.

| Need and control                                                                                 | Tier      | Combinations and restrictions                                                                    |
| ------------------------------------------------------------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------ |
| Charge each new operation: [Checkpoint permit](130-durable-waits.md#limit-checkpoint-operations) | Full only | Use a named rate budget other than the task's claim budget. A permit ignores `maxActive`.        |
| Wait after HTTP 429: [Shared cooldown](250-rate-limits.md#respond-to-a-provider-limit)           | Full only | `cooldown` stops refill for claims and permits on one named rate budget. Active tasks continue.  |
| Delay one task: [Durable sleep](130-durable-waits.md)                                            | Full only | `ctx.sleep` releases the slot. The handler restarts after a new claim that must pass all limits. |

The dashboard shows **Throttle** for the enqueue option. **Start rate limited** means that ready
tasks wait for rate-limit tokens. Neither [login throttling](370-dashboard-authentication.md) nor
the [limit on progress writes](180-agentic-flow.md#keep-the-progress-value-from-moving-back) controls task starts.

<details>
<summary>Reference: enqueue and claim checks</summary>

- `Queue.enqueueWithResult` distinguishes `replayed`, `coalesced`, `replaced`, and `non_replaceable`.
- `debounce` excludes `runAt`. Both `debounce` and `throttle` exclude `dependencies`.
- Child requests exclude `idempotency`, `debounce`, and `throttle`.
- `WorkerOptions.concurrency` controls slots. `Admin.pauseQueue` stops claims. A timer wait releases ownership.
- `HandlerContext.cooldown` empties a named rate bucket. The deadline marks the start of refill.
- `HandlerContext.checkpoint` accepts `permit` only outside a batch on the full tier.
- A batch member can call `cooldown` but cannot use a permit or a durable sleep.
- `Queue.syncConcurrencyPolicies`, `Queue.syncRateLimitPolicies`, and `Queue.syncBudgets` set the shared limits.
- The dashboard shows `rate-limit-throttled` as `Start rate limited`. The reason retains its `degraded` severity.

More detail: [Keyed ingress modes](../architecture/lifecycle.md#keyed-ingress-modes), [debounce](../architecture/lifecycle.md#keyed-debounce), [throttle](../architecture/lifecycle.md#keyed-throttle), [child requests](../architecture/data-model.md#creating-one-child), [batch handlers](../architecture/lifecycle.md#batch-handlers), [worker options](../architecture/lifecycle.md#worker-options), [queue control](../architecture/data-model.md#queue_control), [timer waits](../architecture/lifecycle.md#durable-timer-suspension), [admission policies](../architecture/lifecycle.md#admission-policies), [budgets](../architecture/data-model.md#budget-and-budget_bucket), [checkpoint permits](../architecture/data-model.md#checkpoint-permits), [shared cooldown](../architecture/data-model.md#shared-cooldown), [health consumers](../architecture/lifecycle.md#health-consumers), [login rate limit](../architecture/dashboard.md#login-rate-limit), [progress writes](../architecture/data-model.md#writes), and [fast tier](../architecture/fast-tier.md#fast-tier).

</details>

## Combine limits for common workloads

**Provider limits.** Set the named budget's `rate` to `RateLimit.every(2_000)` with
`Queue.syncBudgets`. For a single queue, use the same rate with `Queue.syncRateLimitPolicies`.
The bucket holds at most one token, even after idle time. The interval separates claims, not HTTP
requests. Add `maxActive` to limit active tasks, not requests in progress.

**Example.** Two queues send orders through the same provider account. Both use the same
named budget with a two-second interval.

1. A handler gets HTTP 429 with `Retry-After: 30`.
2. It calls `await context.cooldown("orders", 30_000)` for the account's named budget.
3. At the returned deadline, the empty bucket starts to refill.
4. Two seconds later, the first token is available to either queue.

Use [shared cooldown](250-rate-limits.md#respond-to-a-provider-limit) for the account. The call does not retry
the request. To stop all claims on one queue for maintenance, use `Admin.pauseQueue` instead.
Neither control interrupts active tasks.

**Record quotas.** If a provider counts records instead of requests, set `budgetCost` to the
record count when you enqueue the task. Use an integer from 1 through 1,000,000 and name a
budget with a rate. A cost of four uses four tokens from that budget, one from each applicable
queue and key bucket, and one slot per active limit. The default cost is one. For costs above
one, set an explicit burst instead of using `RateLimit.every`, which holds only one token.

In TypeScript, check [blocked starts](250-rate-limits.md#find-tasks-that-cannot-start) with `Queue.budgetStatuses`.
Tasks in `waitingForTokens` can start after refill if other queues do not use the tokens first.
Use separate budgets if the queues must make progress independently. Workhorse rejects new work
above the burst. If a lower burst leaves tasks in `aboveBurst`, raise the burst or cancel those
tasks. If they fill the 100 candidates, the claim cannot reach later work.

**Multiple calls per task.** Use a [checkpoint permit](130-durable-waits.md#limit-checkpoint-operations)
for each operation. Choose a named budget with a rate. It must differ from the task's claim budget.

**Example.** One task submits an order and then requests a label. Give each checkpoint a different
name and the same option: `{ permit: { budget: "order-calls" } }`.

1. The worker charges one token to the budget before it submits the order. It saves the result.
2. The budget has no tokens for the label. Workhorse suspends the task.
3. After another claim, the handler reads the stored submission without a charge.
4. The worker checks the budget again before it requests the label.

The permit controls admission, not when the provider receives an HTTP request. A crash before
the save can cause another charge and another request. Use a provider idempotency key per operation.

**Multiple tenants.** Set `concurrencyKey` to the tenant ID on every enqueue. Use
`Queue.syncConcurrencyPolicies` to set `maxActive` and `maxActivePerKey`. Add `perKey` to the rate
policy if each tenant has a separate quota. The same key in another queue has separate limits.

**Database protection.** Leave connections for other applications. Set `WorkerOptions.concurrency`
for each local pool. If several queues use the same database, define a budget with `Queue.syncBudgets` and set
`budget` on every task that uses it. Size `maxActive` for the connections each handler can hold.
Workhorse counts tasks, not connections.

**Webhooks.** Use the event ID as the idempotency key for repeated deliveries of the same event.
If only the latest order state matters, debounce updates by order ID instead. If each event matters,
keep each distinct event and limit starts.

**AI workloads.** If several queues use one model account, give them a named budget with both a
rate and an active limit. Workhorse does not measure model usage. Check input and
output quotas in the application, especially if one handler calls the model several times.

Count [retries](110-retries.md) and claims after a wait when you size a rate limit. Failure, sleep,
and lease expiry do not refund tokens. After [lease expiry](020-leases-and-fences.md), capacity can
return while the old handler still runs. A concurrency limit is not a lock. Make external effects
[safe to repeat](030-delivery-guarantees.md).

<details>
<summary>Reference: token cost and lease expiry</summary>

- Each claim consumes 1 token from each applicable queue and key bucket. Only the named rate uses `budgetCost`.
- A `burst` of 1 can admit only a unit cost. A budget without a rate charges no tokens.
- Refill adds `elapsed_ms * limit / interval_ms` tokens, up to `burst`. The database measures admission time, not handler start time.
- Active limits count only unexpired leases. A stale handler can overlap a replacement.
- A permit uses the named rate only for a new operation. It never reserves capacity or refunds tokens.

More detail: [Rate limits](../architecture/data-model.md#rate_limit_policy-and-rate_limit_bucket), [claim clock](../architecture/lifecycle.md#claim-clock), [capacity semantics](../architecture/data-model.md#capacity-semantics), [budgets](../architecture/data-model.md#budget-and-budget_bucket), and [checkpoint permits](../architecture/data-model.md#checkpoint-permits).

</details>

## Compare tasks in the demo

Each link opens a filtered task list. For catalog pages and imports, choose a completed run.
Match `run` in **Input**. The newest tasks can come from different runs.

- [Throttle](https://demo.workhorse.run/production/tasks?type=demo.keyed-throttle&tags=recurring):
  Open a task. Under **Throttle**, **Submissions** shows that two repeat requests returned the
  same task. Compare the two **Throttled** events in **Task history**.
- [Claim spacing](https://demo.workhorse.run/production/tasks?tags=claim-spacing) (`claim-spacing`):
  Open the three catalog tasks. Compare the **Claimed** times in **Task history**, not the completion times.
- [Weighted cost](https://demo.workhorse.run/production/tasks?tags=weighted-cost): Compare
  `contacts` and `budgetCost` in **Input** for both imports. The 400 contacts cost twice as many
  tokens as the 200 contacts.
- [Shared cooldown](https://demo.workhorse.run/production/tasks?tags=shared-cooldown): Open a
  successful `demo.provider-429` task. In **Outcome**, find `cooldownUntil` and both task IDs.
  Compare that time with **Claimed** on each of those tasks. Both queues wait for refill.
- [Checkpoint permit](https://demo.workhorse.run/production/tasks?tags=checkpoint-permit): Open a
  `demo.paginated-inventory` task. Each page gives the cursor for the next request. In **Task history**,
  look for **Permit pending** between claims on the same attempt.

## Next

- [Choose a key for enqueue idempotency](210-enqueue-idempotency.md)
- [Limit active tasks across workers](240-concurrency-policies.md)
- [Configure the rate and burst](250-rate-limits.md)

[Architecture reference](../architecture/lifecycle.md#admission-policies).
