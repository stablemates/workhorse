# How do I retry one operation without another task attempt?

<!-- scenario-names: reserve -->

If a provider is temporarily unavailable, you can retry its call without using another
[task attempt](110-retries.md). A checkpoint retry repeats the operation of a
[checkpoint](130-durable-waits.md), a named part of the handler whose result Workhorse saves.

Workhorse 1.5 is not yet released. Workhorse 1.4.2 does not support checkpoint retries.

## Retry a provider call after a delay

**Example.** An order handler gives the `reserve` checkpoint up to three starts. After a temporary
error, it waits five seconds before the next start. The provider uses the order ID to identify the reservation.

```ts
const reservation = await ctx.retryCheckpoint("reserve", orderId, 3, 5_000, () =>
  stock.reserve(orderId, `reserve:${orderId}`),
);
```

1. Workhorse counts the first start before the handler calls the provider.
2. The provider returns a temporary error.
3. Workhorse releases the lease for a [durable wait](130-durable-waits.md), a pause that frees the worker.
4. After the wait, a worker runs the handler from the beginning in the same attempt.
5. On the second start, the provider returns a reservation that Workhorse saves.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/checkpoint-retry-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/checkpoint-retry-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/checkpoint-retry-dark.png">
  <img src="../../site/public/diagrams/checkpoint-retry-light.png" width="800" alt="A wait separates two starts of one checkpoint in the same task attempt.">
</picture>

Each later run returns the saved result without another start. Keep the name, input, start limit
and fixed delay the same. Do not start the same checkpoint twice at the same time.
Workhorse sets the timer for you.

The timeline shows a timer wait, not a new task attempt. Look for a wait name that starts with
`checkpoint-retry:` instead of the checkpoint name. The next claim keeps the same attempt number.

Use the [full tier](305-fast-tier.md), the default tier for a queue. Set a matching
[handler version](132-handler-changes.md), the name that selects the handler code.
Use read committed isolation. Do not use a [batch handler](315-batch-handlers.md), which processes
several tasks together. A [checkpoint permit](130-durable-waits.md#limit-checkpoint-operations)
applies to one start. Do not combine permits and retries on the same task, even for different checkpoints.

<details>
<summary>Reference: checkpoint retry limits</summary>

The `wait_scheduled` and `wait_elapsed` events use the same generated name for each timer.
The name starts with `checkpoint-retry:` and ends with a UUID.

| Setting                | Limit                            |
| ---------------------- | -------------------------------- |
| Checkpoint name        | 1 to 200 characters              |
| Starts per name        | 1 to 100, including the first    |
| Fixed delay            | 1 to 31,536,000,000 ms           |
| Retry names per task   | 100                              |
| Timer entries per task | 1,000, including ordinary timers |

More detail: [Checkpoint retries](../architecture/lifecycle.md#checkpoint-retries).

</details>

## Handle the last start

**Example.** The provider accepts the reservation on the last start. The task has another attempt left.

1. The worker stops before it saves the result.
2. After the lease expires, another worker claims a new task attempt.
3. Workhorse refuses another start of `reserve`.

A crash can use a start even before the provider receives the call. A task retry does not reset
the count. Use the same [provider idempotency key](030-delivery-guarantees.md#give-the-provider-an-idempotency-key)
on every start. If the checkpoint write fails, do not repeat the call yourself.
Do not switch to an ordinary checkpoint for the same name. The start limit applies only to
the retry operation. It cannot stop an ordinary checkpoint or a direct call to the provider.

If the last call returns an error, the handler gets that error. If no starts remain and no result
exists, Workhorse refuses another start. Workhorse also refuses a change to the input or retry policy.
If the handler propagates any of these refusals, the task fails without another attempt.

<details>
<summary>Reference: operation errors and start refusals</summary>

1. Only an ordinary operation error can schedule a retry. Cancellation, suspension, a stale claim
   and a failed checkpoint write do not qualify.
2. Only `execute` from `checkpoint_retry_v1` permits a start. `existing` returns the saved result.
3. An unhandled `exhausted`, `input_conflict` or `policy_conflict` at start ends the task.

More detail: [Checkpoint retries](../architecture/lifecycle.md#checkpoint-retries).

</details>

## Next

- [Task retries](110-retries.md) control the number of task attempts.
- [Compensation](115-compensation.md) requests cleanup if the task fails or ends canceled.

---

[Checkpoint retry protocol](../architecture/lifecycle.md#checkpoint-retries).
