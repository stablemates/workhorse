# How does a failed task get another attempt?

<!-- scenario-names: provider.sync, providers -->

If a handler throws a retryable error, only that attempt fails. The task stays the same task. Workhorse
records the failure and checks the attempt budget. The attempt budget is the maximum number of
attempts for a task. If attempts are left, Workhorse schedules another attempt. If no attempts are
left, Workhorse writes a failed outcome.

This guide tells when the next attempt starts, who selects the delay, and what a retry keeps.
In the unreleased Workhorse 1.5, a [checkpoint retry](112-checkpoint-retries.md) repeats one
operation in the same attempt. [Compensation](115-compensation.md) requests cleanup after a failed
or canceled outcome, not between attempts.

Open a [retried task in the demo](https://demo.workhorse.run/production/tasks?type=demo.retry-policy&filter=retried).
**Retry scheduled** shows the delay. **Attempt history** shows the result of each attempt.

## Set the attempt budget

**Example.** A `provider.sync` task copies the data of an account from a provider. The provider has
an outage. The task has an attempt budget of 5 and an exponential retry policy. The policy waits
30 s after the first failure, and doubles the wait after each failure.

1. At 0 s, attempt 1 fails because the provider returns an error. The task becomes `scheduled`, and
   attempt 2 waits 30 s.
2. At 30 s, attempt 2 fails. Workhorse doubles the wait, so attempt 3 waits 60 s.
3. At 90 s, the worker process stops during attempt 3. About 30 s later, the lease expires, and
   recovery returns the task. Attempt 4 waits 120 s.
4. At about 240 s, attempt 4 fails, and attempt 5 waits 240 s.
5. At about 480 s, attempt 5 fails. No attempts are left, so Workhorse writes a failed outcome.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/retry-attempts-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/retry-attempts-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/retry-attempts-dark.png">
  <img src="../../site/public/diagrams/retry-attempts-light.png" width="960" alt="Five attempts of one task: three errors, a worker stop, and the last failure, with longer waits between them">
</picture>

Thus, each failure uses one attempt. A thrown error and an expired lease both count as a failure.
The waits become longer because each failure shows that the provider needs more time.

To set the budget, give `maxAttempts` when you enqueue the task.

```ts
await queue.enqueue("provider.sync", { accountId }, { maxAttempts: 5 });
```

PostgreSQL checks the budget on each failure. A worker setting can change the delay, but it cannot
add attempts. Thus, a task cannot retry without a limit.

<details>
<summary>Reference: attempt budget</summary>

| Option        | Rule                                                         |
| ------------- | ------------------------------------------------------------ |
| `maxAttempts` | An integer from 1 to 100. Default 25. 0 selects the default. |

- PostgreSQL checks the budget in SQL on every failure and recovery. A retry runs only if the failed
  attempt number is less than `maxAttempts`.
- The check applies for each source of the delay. No worker setting can turn it off.
- Retry and recovery increment `current_attempt`.
- When the budget is used up, the task moves from `active` to `failed`. Workhorse deletes the
  runtime row and writes the failed outcome.
- A lease expires when no heartbeat renews it. `leaseMs` defaults to 30,000 ms.

More detail: [Data model: Priority and attempts](../architecture/data-model.md#priority-and-attempts) and [Task lifecycle: Worker options](../architecture/lifecycle.md#worker-options).

</details>

## Choose the retry delay

**Example.** At 0 s, the provider stops, and 1,000 `provider.sync` tasks fail together.

1. With the exponential policy, all 1,000 tasks retry at 30 s.
2. At 30 s, the provider gets 1,000 requests at the same time and fails again.
3. With a decorrelated-jitter policy, each task selects a different delay in a range.
4. The retries arrive across the range, so the provider gets fewer requests at one time.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/retry-spread-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/retry-spread-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/retry-spread-dark.png">
  <img src="../../site/public/diagrams/retry-spread-light.png" width="960" alt="With the exponential policy, 1,000 tasks retry together; with decorrelated jitter, their retries spread over time">
</picture>

Thus, a random spread keeps tasks that failed together from all retrying at the same time.

A retry policy calculates the delay before the next attempt. This delay is the backoff. Give
`retryPolicy` when you enqueue the task.
Workhorse stores the policy with the task. A policy has one of three types:

- **Fixed.** The delay is always the same.
- **Exponential.** The delay starts small and becomes larger after each failure, to a maximum.
  This type is also called exponential backoff.
- **Decorrelated jitter.** The delay is random in a range. The range becomes larger after each
  failure, to a maximum.

```ts
const jitter = { type: "decorrelated-jitter", baseDelayMs: 1_000, maxDelayMs: 60_000 };
await queue.enqueue("provider.sync", { accountId }, { retryPolicy: jitter, maxAttempts: 5 });
```

Use decorrelated jitter for a task that calls an external service. Workhorse calculates the jitter
from the task ID and the attempt number, not from a new random value. Thus, if Workhorse replays the
same transition, it selects the same delay.

A policy uses the same field names in each SDK, because PostgreSQL validates the policy and runs
it. If a pending task uses [keyed debounce](215-debounce.md), a replacement can also change its
retry policy.

<details>
<summary>Reference: policy types and bounds</summary>

| `type`                | Fields                                       | Delay after failed attempt `n`                                                                              |
| --------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `fixed`               | `delayMs`                                    | `delayMs`                                                                                                   |
| `exponential`         | `initialDelayMs`, `multiplier`, `maxDelayMs` | `min(maxDelayMs, initialDelayMs × multiplier^(n − 1))`                                                      |
| `decorrelated-jitter` | `baseDelayMs`, `maxDelayMs`                  | Between `baseDelayMs` and `min(maxDelayMs, 3 × previous delay)`. The first previous delay is `baseDelayMs`. |

Bounds:

- Every delay field is an integer from 0 to 31,536,000,000 ms (365 days).
- `multiplier` is an integer from 1 to 100.
- `maxDelayMs` must be at least `initialDelayMs` or `baseDelayMs`.

Decorrelated jitter hashes the task ID, the attempt number, and the previous delay. The column
`previous_retry_delay_ms` keeps the previous delay for this policy only. Replay and `Queue`
recreation therefore select the same value.

PostgreSQL validates the policy when it accepts the task. While a keyed debounce task is pending,
`enqueue_debounce_v1` can replace its attempt budget and its retry policy.

More detail: [Data model: Retry delay selection](../architecture/data-model.md#retry-delay-selection) and [Data model: Definition replacement under debounce](../architecture/data-model.md#definition-replacement-under-debounce).

</details>

## Use the same delay after an error and after a crash

In the first example, attempt 3 ended because the worker process stopped. Workhorse used the same
policy as for the errors. PostgreSQL selects the delay from the policy that the task stores. It uses
this policy after a thrown error and after an expired lease. Thus, a worker that stops does not
cause a different delay than a handler that fails.

If a task has no retry policy, the paths use different delays. After a thrown error, Workhorse uses
an older random delay. After an expired lease or an [execution timeout](140-deadlines-and-timeouts.md), Workhorse retries the
task at once. Set a retry policy, or a default for the queue, if the delay must be the same on each
path.

You can also give a delay that has priority over the policy. `Queue.fail` takes a delay.
`WorkerOptions.retryDelayMs` takes a number or a function of the attempt number and the task. A
delay of 0 retries the task at once. If the function returns `undefined`, Workhorse uses the policy
of the task.

The worker refuses a delay that is negative or too large for PostgreSQL to store. It refuses the
delay before it writes the failure, and it never changes the delay to a value that fits.

<details>
<summary>Reference: delay precedence</summary>

`retry_delay_v1` selects the delay in this order:

1. **Override.** A numeric `Queue.fail` delay, a numeric or callback-derived
   `WorkerOptions.retryDelayMs`, or an explicit `Queue.recoverExpired` delay. Zero counts.
2. **Policy.** The persisted retry policy of the task. It is the policy of the enqueue request, or
   the default of the queue that the enqueue copied into the task.
3. **No policy.** The source decides:

| Source            | Delay                                                                       |
| ----------------- | --------------------------------------------------------------------------- |
| Handler failure   | `(n − 1)^4 + 15 + floor(random() × 10) × n` seconds, for failed attempt `n` |
| Lease recovery    | 0                                                                           |
| Execution timeout | 0                                                                           |

The defaults of step 3 do not change in a 1.x release.

`WorkerOptions.retryDelayMs` is a number or `(attempt, task) => number | undefined`. A callback that
returns `undefined` gives no override, so step 2 or 3 applies.

A `WorkerOptions.retryDelayMs` override must be a safe integer from 0 through 2,147,483,647. A fixed
value outside that range throws at construction. A callback result outside it rejects the worker
run before `fail_v1`. The SDKs that take a duration round it to the nearest millisecond, half up,
and then check the same range.

`fail_v1` reserves a delay of `-1` for a terminal failure: the task fails with no retry, even with
attempts left. The worker sends it for a durable replay conflict.

More detail: [Data model: Retry delay selection](../architecture/data-model.md#retry-delay-selection), [Lifecycle: Worker options](../architecture/lifecycle.md#worker-options), and [Schema and SQL protocol: Durable replay conflicts](../architecture/schema-and-protocol.md#durable-replay-conflicts).

</details>

## Set a default policy for a queue

**Example.** The operator of the `providers` queue wants one retry policy for each task of the queue.

1. The operator sets an exponential default for the `providers` queue.
2. An application enqueues a `provider.sync` task without `retryPolicy`. Workhorse copies the
   default into the task.
3. An application enqueues a second task with a fixed policy. That task keeps its own policy.
4. The operator changes the default to a fixed policy. The first task keeps the exponential
   policy.

Thus, an enqueue copies the default that it sees when it reads the settings of the queue. The task
keeps that copy when it fails later. An enqueue that is in progress during a change can keep the
earlier default. A policy in the enqueue request has priority over the default.

```ts
await admin.setQueueRetryPolicy(
  "providers",
  { type: "exponential", initialDelayMs: 20_000, multiplier: 2, maxDelayMs: 600_000 },
  {
    actor: "ops@example.com",
    reason: "spread the retries of the provider tasks",
    requestId: crypto.randomUUID(),
  },
);
```

A null policy removes the default. `Admin.getQueueRetryPolicy` reads it. A default also delays the
retry after an execution timeout. Without a policy, that retry starts at once, and it can run while
the handler of the timed-out attempt still runs. With the default above, the first retry after a
timeout waits 20 seconds. Each SDK rejects an empty queue name before the statement.

Call the setter in its own transaction. Do not put it in one transaction with another queue
administration call or with an enqueue, because such a transaction can end with SQLSTATE `40P01`.
[Operations: Queue administration transactions](../architecture/operations.md#queue-administration-transactions)
gives the cases.

<details>
<summary>Reference: queue default retry policy</summary>

| SDK        | Set                                | Read                               |
| ---------- | ---------------------------------- | ---------------------------------- |
| TypeScript | `Admin.setQueueRetryPolicy`        | `Admin.getQueueRetryPolicy`        |
| Python     | `Admin.set_queue_retry_policy`     | `Admin.get_queue_retry_policy`     |
| Go         | `Admin.SetQueueRetryPolicy`        | `Admin.GetQueueRetryPolicy`        |
| Rust       | `Admin::set_queue_retry_policy`    | `Admin::get_queue_retry_policy`    |
| Ruby       | `Admin#set_queue_retry_policy`     | `Admin#get_queue_retry_policy`     |
| Java       | `Admin.setQueueRetryPolicy`        | `Admin.getQueueRetryPolicy`        |
| Kotlin     | `Admin.setQueueRetryPolicySuspend` | `Admin.getQueueRetryPolicySuspend` |
| C#         | `Admin.SetQueueRetryPolicyAsync`   | `Admin.GetQueueRetryPolicyAsync`   |

- `set_queue_retry_policy_v1(p_queue_name, p_retry_policy, p_requested_by, p_reason)` writes
  `queue_control.default_retry_policy` and returns the stored policy. A NULL policy clears it. The
  request ID of the audit is not recorded.
- The setter records its actor, reason, and time in `default_retry_policy_updated_by`,
  `default_retry_policy_reason`, and `default_retry_policy_updated_at`. It does not change the
  audit columns of a queue pause.
- `queue_retry_policy_v1(p_queue_name)` returns the default, or NULL.
- The enqueue reads the default in `lock_queue_controls_internal_v1`, in the statement that reads
  the tier. It copies the default of that read, also when a change commits before the enqueue
  commits.
- The enqueue copies the default after the idempotency fingerprint. A replay of the same request
  after a change of the default returns the first task.
- A debounce replacement and a schedule fire copy the default that is in force at that time. A
  redrive copies the stored policy of its source task.

More detail: [Data model: Queue default retry policy](../architecture/data-model.md#queue-default-retry-policy) and [ADR 0130](../decisions/0130-add-a-default-retry-policy-for-each-queue.md).

</details>

## Know what a retry keeps

**Example.** Attempt 1 of the `provider.sync` task saves a
[checkpoint](030-delivery-guarantees.md) before the provider fails.

1. At 0 s, attempt 1 saves the checkpoint and then throws an error. The attempt number is 1.
2. At about 480 s, a worker claims attempt 5. The claim gets a new
   [fence token](020-leases-and-fences.md).
3. The handler gets the same task ID and the same payload as attempt 1.
4. The checkpoint from attempt 1 is still there, so the handler uses its saved result.

Thus, a retry increases the attempt number and gets a new fence token. The new fence token stops an
earlier owner of the task from writing over the new attempt. The task ID, the payload, the tags, the
policy, and each saved checkpoint stay the same. A retry is another attempt of the same task.

A [redrive](340-redrive.md) is different. It occurs only after the task fails, and it creates a new
task. An operator can read the policy of a task and the delay of each retry. Thus, the operator can
see why a task is still `scheduled`.

<details>
<summary>Reference: what a retry keeps and changes</summary>

| Kept                                          | Changed                                                          |
| --------------------------------------------- | ---------------------------------------------------------------- |
| The `task` row: ID, payload, tags, and policy | `current_attempt`, which retry and recovery increment            |
| Every `task_checkpoint` row                   | `fence_token`, which the next claim takes from `fence_token_seq` |

`TaskSnapshot.retryPolicy` shows the normalized policy. The details of a `retry_scheduled` event
include `retry_policy`, `retry_delay_ms`, and `retry_delay_source`. The details of a `lease_expired`
event include the policy, the selected delay, and its source.

More detail: [Data model: Priority and attempts](../architecture/data-model.md#priority-and-attempts), [Task lifecycle: Failure](../architecture/lifecycle.md#failure), and [Task lifecycle: Expired-lease recovery](../architecture/lifecycle.md#expired-lease-recovery).

</details>

## Next

- [340-redrive.md](340-redrive.md) — run a task again after its retries end
- [140-deadlines-and-timeouts.md](140-deadlines-and-timeouts.md) — the limits that end retries
  early
- [030-delivery-guarantees.md](030-delivery-guarantees.md) — make a second attempt safe

---

Exact policy shapes, bounds, and precedence:
[`architecture/data-model.md`](../architecture/data-model.md#task_runtime).
