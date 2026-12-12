# Which limit should I use?

First decide what must wait. An enqueue option controls which requests create tasks. A worker slot
or a policy controls when a worker can claim a task that Workhorse already accepted.

## Choose a control for each need

**Example.** Your app sends each order to a provider. The provider limits both the number of
requests in progress and how quickly new requests arrive.

1. Your app enqueues an order, but it loses the reply.
2. It repeats the same request with the same idempotency key. Workhorse returns the original task.
3. A worker has a free slot, but the queue has no token for a new start.
4. When the queue has a token and capacity for another active task, the worker can claim the task.

A token is permission for one claim. A token bucket adds tokens continuously up to a maximum, the
burst. An active task uses concurrency capacity while its lease is valid. The table uses TypeScript
option names. A scoped key combines an enqueue key with its scope. It is separate from the
`concurrencyKey` that groups tasks for claim limits. Shared limits apply within one database.

| Need and control                                                                                       | When and where                           | What happens to extra work                                                      | Tier          | Example                                                        | Limitation                                                          |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------- | ------------- | -------------------------------------------------------------- | ------------------------------------------------------------------- |
| Retry a lost request: [idempotency](210-enqueue-idempotency.md)                                        | Enqueue, retained scoped key             | An equivalent request returns the same task (`replayed`).                       | Full and fast | Use the order ID as the `idempotency` key.                     | Changed requests conflict. Handler effects can repeat.              |
| Keep the first request: [throttle](217-throttle.md)                                                    | Enqueue, scoped key in a fixed window    | Equivalent repeats return the first task (`coalesced`), even after it finishes. | Full and fast | Set `throttle` for repeated requests to refresh an order.      | A changed payload conflicts. The window does not space starts.      |
| Keep the latest change: [debounce](215-debounce.md)                                                    | Enqueue, scoped key                      | An eligible update replaces pending work (`replaced`).                          | Full          | Use `debounce` with `reset` to wait until edits stop.          | Check for `non_replaceable`. Workhorse cannot replace active tasks. |
| Limit local work: [worker slots](310-workers.md)                                                       | Before claim, one worker                 | A busy worker waits for a free slot.                                            | Full and fast | Set `WorkerOptions.concurrency` for local capacity.            | More workers add slots.                                             |
| Limit active tasks: [concurrency policy](240-concurrency-policies.md)                                  | Claim, one queue across workers          | Ready tasks wait for capacity.                                                  | Full          | Set `maxActive` for order imports.                             | Short tasks can still start in quick succession.                    |
| Limit active tasks per tenant: [key concurrency](240-concurrency-policies.md)                          | Claim, each `concurrencyKey` in a queue  | Tasks with a full key wait for capacity.                                        | Full          | Add `maxActivePerKey` for tenant IDs.                          | Tasks without a key skip this check.                                |
| Control starts: [rate limit](250-rate-limits.md)                                                       | Claim, one queue across workers          | Ready tasks wait for tokens.                                                    | Full          | Set `rate` for the provider.                                   | A burst can permit several starts together.                         |
| Control starts per tenant: [key rate limit](250-rate-limits.md)                                        | Claim, each `concurrencyKey` in a queue  | Each keyed task needs both a queue token and a key token.                       | Full          | Add `perKey` to the queue rate policy.                         | Tasks without a key skip the key bucket.                            |
| Share limits across queues: [named budget](240-concurrency-policies.md#share-one-budget-across-queues) | Claim, tasks that name the same `budget` | Tasks wait for shared capacity or tokens.                                       | Full          | Share `maxActive`, `rate`, or both across imports and exports. | One budget per task. A missing definition imposes no budget limit.  |
| Stop new claims: [queue pause](380-admin-cli-and-tui.md)                                               | Claim, one queue                         | Ready tasks wait until resume.                                                  | Full and fast | Use `Admin.pauseQueue` during maintenance.                     | Enqueue continues. Active tasks can finish.                         |
| Delay one task: [durable sleep](130-durable-waits.md)                                                  | During a handler, one task               | The task waits without a worker slot.                                           | Full          | Call `ctx.sleep` before checking an order again.               | The handler restarts from the top.                                  |

Choose only one keyed enqueue option per request. You can combine it with claim limits. A task
must pass all applicable queue, key, and budget checks. A task that lacks capacity or tokens stays
`ready`. If arrivals exceed starts, the backlog grows. Monitor ready depth and the age of the oldest
ready task in [queue health](360-queue-health.md).

The dashboard shows **Throttle** for the enqueue option. **Start rate limited** means that ready
tasks wait for rate-limit tokens. Neither [login throttling](370-dashboard-authentication.md) nor
the limit on progress writes controls task starts.

The full tier is the default. The [fast tier](305-fast-tier.md) rejects features that require the full tier.

<details>
<summary>Reference: enqueue and claim checks</summary>

- `Queue.enqueueWithResult` distinguishes `replayed`, `coalesced`, `replaced`, and `non_replaceable`.
- `WorkerOptions.concurrency` controls slots. `Admin.pauseQueue` stops claims. A timer wait releases ownership.
- `Queue.syncConcurrencyPolicies`, `Queue.syncRateLimitPolicies`, and `Queue.syncBudgets` set the shared limits.
- The dashboard shows `rate-limit-throttled` as `Start rate limited`. The reason retains its `degraded` severity.

More detail: [Keyed ingress modes](../architecture/lifecycle.md#keyed-ingress-modes), [worker options](../architecture/lifecycle.md#worker-options), [queue control](../architecture/data-model.md#queue_control), [timer waits](../architecture/lifecycle.md#durable-timer-suspension), [admission policies](../architecture/lifecycle.md#admission-policies), [budgets](../architecture/data-model.md#budget-and-budget_bucket), [health consumers](../architecture/lifecycle.md#health-consumers), [login rate limit](../architecture/dashboard.md#login-rate-limit), [progress writes](../architecture/data-model.md#writes), and [fast tier](../architecture/fast-tier.md#fast-tier).

</details>

## Combine limits for common workloads

**Provider limits.** For one order request per claim, set `rate` to `{ limit: 1, intervalMs: 2000, burst: 1 }`
with `Queue.syncRateLimitPolicies`. After each admission, the bucket needs two seconds to refill.
Even after idle time, it holds only one token. With a burst of one, the minimum gap between
admissions is `intervalMs / limit` milliseconds. This does not guarantee the same gap between HTTP
calls or enforce a rolling request quota. Add `maxActive` if the provider also limits requests in progress.

**Multiple tenants.** Set `concurrencyKey` to the tenant ID on every enqueue. Use
`Queue.syncConcurrencyPolicies` to set `maxActive` and `maxActivePerKey`. Add `perKey` to the rate
policy if each tenant has a separate quota. The same key in another queue has separate limits.

**Database protection.** Leave connections for other applications. Set worker slots for each local
pool. If several queues use the same database, define a budget with `Queue.syncBudgets` and set
`budget` on every task that uses it. Size `maxActive` for the connections each handler can hold.
Workhorse counts tasks, not connections.

**Webhooks.** Use the event ID as the idempotency key for repeated deliveries of the same event.
If only the latest order state matters, debounce updates by order ID instead. If each event matters,
keep each distinct event and limit starts.

**AI workloads.** If several queues use one model account, give them a named budget with both a
rate and an active limit. A Workhorse token counts a claim, not a model token. Check input and
output quotas in the application, especially if one handler calls the model several times.

Count [retries](110-retries.md) and claims after a wait when you size a rate limit. Failure, sleep,
and lease expiry do not refund tokens. After [lease expiry](020-leases-and-fences.md), capacity can
return while the old handler still runs. A concurrency limit is not a lock. Make external effects
[safe to repeat](030-delivery-guarantees.md).

<details>
<summary>Reference: token cost and lease expiry</summary>

- Each admitted claim consumes 1 token from each applicable bucket. A `burst` of 1 leaves no stored token after admission.
- Refill adds `elapsed_ms * limit / interval_ms` tokens, up to `burst`. The database measures admission time, not handler start time.
- Active limits count only unexpired leases. A stale handler can overlap a replacement.

More detail: [Rate limits](../architecture/data-model.md#rate_limit_policy-and-rate_limit_bucket), [claim clock](../architecture/lifecycle.md#claim-clock), [capacity semantics](../architecture/data-model.md#capacity-semantics), and [budgets](../architecture/data-model.md#budget-and-budget_bucket).

</details>

## Next

- [Choose a key for enqueue idempotency](210-enqueue-idempotency.md)
- [Limit active tasks across workers](240-concurrency-policies.md)
- [Configure the rate and burst](250-rate-limits.md)

[Architecture reference](../architecture/lifecycle.md#admission-policies).
