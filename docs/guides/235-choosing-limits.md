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

By default, each claim costs one token per bucket. A bucket adds tokens continuously up to its
burst. An active task uses concurrency capacity while its lease is valid. The table uses TypeScript
option names. A scoped key combines an enqueue key with its scope. It is separate from the
`concurrencyKey` that groups tasks for claim limits. Shared limits apply within one database.

| Need and control                                                                                       | When and where                           | What happens to extra work                                          | Tier          | Example                                                        | Limitation                                                         |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------- | ------------- | -------------------------------------------------------------- | ------------------------------------------------------------------ |
| Retry a lost request: [idempotency](210-enqueue-idempotency.md)                                        | Enqueue, retained scoped key             | An equivalent request returns the same task.                        | Full and fast | Use the order ID as the key.                                   | Changed requests conflict. Handler effects can repeat.             |
| Keep the first request: [throttle](217-throttle.md)                                                    | Enqueue, scoped key in a fixed window    | Equivalent repeats return the first task, even after it finishes.   | Full and fast | Set `throttle` for repeated requests to refresh an order.      | A changed payload conflicts. The window does not space starts.     |
| Keep the latest change: [debounce](215-debounce.md)                                                    | Enqueue, scoped key                      | An eligible update replaces pending work.                           | Full          | Use `debounce` with `reset` to wait until edits stop.          | Workhorse cannot replace active tasks.                             |
| Limit local work: [worker slots](310-workers.md)                                                       | Before claim, one worker                 | A busy worker waits for a free slot.                                | Full and fast | Give the worker four slots.                                    | More workers add slots.                                            |
| Limit active tasks: [concurrency policy](240-concurrency-policies.md)                                  | Claim, one queue across workers          | Ready tasks wait for capacity.                                      | Full          | Set `maxActive` for order imports.                             | Short tasks can still start in quick succession.                   |
| Limit active tasks per tenant: [key concurrency](240-concurrency-policies.md)                          | Claim, each key in a queue               | Tasks with a full key wait for capacity.                            | Full          | Allow one import per tenant.                                   | Tasks without a key skip this check.                               |
| Control starts: [rate limit](250-rate-limits.md)                                                       | Claim, one queue across workers          | Ready tasks wait for tokens.                                        | Full          | Set `rate` for the provider.                                   | A burst can permit several starts together.                        |
| Space claims: [minimum interval](250-rate-limits.md#limit-how-quickly-a-queue-starts-tasks)            | Claim, queue, key or budget              | Only one token can accumulate.                                      | Full          | Allow one claim every two seconds.                             | This does not space HTTP requests.                                 |
| Control starts per tenant: [key rate limit](250-rate-limits.md)                                        | Claim, each key in a queue               | Each keyed task needs both a queue token and a key token.           | Full          | Add `perKey` to the queue rate policy.                         | Tasks without a key skip the key bucket.                           |
| Share limits across queues: [named budget](240-concurrency-policies.md#share-one-budget-across-queues) | Claim, tasks that name the same `budget` | Tasks wait for shared capacity or tokens.                           | Full          | Share `maxActive`, `rate`, or both across imports and exports. | One budget at claim. A missing definition imposes no budget limit. |
| Count records: [weighted budget](250-rate-limits.md#charge-a-different-cost-for-each-start)            | Claim, one named rate across queues      | Each start waits for its full cost.                                 | Full          | Set `budgetCost: 4` for four records.                          | The burst must cover the cost.                                     |
| Limit operations: [checkpoint permit](130-durable-waits.md#limit-checkpoint-operations)                | Handler, one named rate across queues    | The task can suspend until the next check.                          | Full          | Charge each order submission, not each task start.             | No batch handlers. No control of HTTP timing.                      |
| Wait after HTTP 429: [shared cooldown](250-rate-limits.md#respond-to-a-provider-limit)                 | Handler, one named budget across queues  | Refill stops until the deadline. Then the bucket must earn a token. | Full          | Call `cooldown` for the provider account.                      | Requires a rate. Active tasks continue.                            |
| Stop new claims: [queue pause](310-workers.md#pause-stop-and-drain-a-worker)                           | Claim, one queue                         | Ready tasks wait until resume.                                      | Full and fast | Pause imports during maintenance.                              | Enqueue continues. Active tasks can finish.                        |
| Delay one task: [durable sleep](130-durable-waits.md)                                                  | During a handler, one task               | The task waits without a worker slot.                               | Full          | Call `ctx.sleep` before checking an order again.               | The handler restarts from the top.                                 |

Choose only one keyed enqueue option per request. For a repeat request, check the result:
`replayed` for idempotency, `coalesced` for throttle, or `replaced` for a successful debounce.
If Workhorse cannot replace the existing task, debounce returns `non_replaceable`.

You can combine an enqueue option with claim limits. A task must pass all applicable queue, key,
and budget checks. A task that lacks capacity or tokens stays `ready`. If arrivals exceed starts,
the backlog grows. Monitor ready depth and the age of the oldest
ready task in [queue health](360-queue-health.md).

The dashboard shows **Throttle** for the enqueue option. **Start rate limited** means that ready
tasks wait for rate-limit tokens. Neither [login throttling](370-dashboard-authentication.md) nor
the [limit on progress writes](180-agentic-flow.md#keep-the-progress-value-from-moving-back) controls task starts.

The full tier is the default. The [fast tier](305-fast-tier.md) rejects features that require the full tier.

<details>
<summary>Reference: enqueue and claim checks</summary>

- `Queue.enqueueWithResult` distinguishes `replayed`, `coalesced`, `replaced`, and `non_replaceable`.
- `WorkerOptions.concurrency` controls slots. `Admin.pauseQueue` stops claims. A timer wait releases ownership.
- `HandlerContext.cooldown` empties a named rate bucket. The deadline marks the start of refill.
- `HandlerContext.checkpoint` accepts `permit` only outside a batch on the full tier.
- `Queue.syncConcurrencyPolicies`, `Queue.syncRateLimitPolicies`, and `Queue.syncBudgets` set the shared limits.
- The dashboard shows `rate-limit-throttled` as `Start rate limited`. The reason retains its `degraded` severity.

More detail: [Keyed ingress modes](../architecture/lifecycle.md#keyed-ingress-modes), [worker options](../architecture/lifecycle.md#worker-options), [queue control](../architecture/data-model.md#queue_control), [timer waits](../architecture/lifecycle.md#durable-timer-suspension), [admission policies](../architecture/lifecycle.md#admission-policies), [budgets](../architecture/data-model.md#budget-and-budget_bucket), [checkpoint permits](../architecture/data-model.md#checkpoint-permits), [shared cooldown](../architecture/data-model.md#shared-cooldown), [health consumers](../architecture/lifecycle.md#health-consumers), [login rate limit](../architecture/dashboard.md#login-rate-limit), [progress writes](../architecture/data-model.md#writes), and [fast tier](../architecture/fast-tier.md#fast-tier).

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

## Next

- [Choose a key for enqueue idempotency](210-enqueue-idempotency.md)
- [Limit active tasks across workers](240-concurrency-policies.md)
- [Configure the rate and burst](250-rate-limits.md)

[Architecture reference](../architecture/lifecycle.md#admission-policies).
