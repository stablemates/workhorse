# How do I request cleanup if a task fails or ends canceled?

<!-- scenario-names: reserve, release, cleanup -->

A provider can accept a reservation just before the worker stops. The next worker might not
know whether the reservation exists. A compensation is a cleanup task that you register before
the operation, while you still have the information to reverse it.

Workhorse 1.5 is not yet released. Workhorse 1.4.2 does not support compensation.

## Register cleanup before the provider call

**Example.** An order handler registers a `release` task on the `cleanup` queue. The `reserve`
[checkpoint](130-durable-waits.md) saves the result of the reservation under that name.

```ts
await ctx.registerCompensation("reserve", orderId, {
  queue: "cleanup",
  type: "release",
  payload: orderId,
});
const reservation = await ctx.checkpoint(
  "reserve",
  () => stock.reserve(orderId, `reserve:${orderId}`),
  { input: orderId },
);
```

1. Workhorse saves the cleanup request with the order ID.
2. The handler asks the provider to reserve the stock.
3. The worker stops before it saves the reservation.
4. On the next attempt, the same registration returns the original position.

On each claim, wait for registration to succeed before you call the checkpoint.
This also applies to the first start of a [checkpoint with retries](112-checkpoint-retries.md).
Keep the cleanup request the same. Give both calls the same checkpoint name and input, even for JSON `null`.

Use the [full tier](305-fast-tier.md), the default tier for a queue, for both tasks. Give the source task a
[handler version](132-handler-changes.md), the name that selects the handler code.
Use read committed isolation. A cleanup task cannot register another compensation.

If the source hides sensitive payload values from operators, keep those values under the same
top-level keys in the cleanup payload. The cleanup handler receives the full payload.

<details>
<summary>Reference: registration</summary>

1. `register_task_compensation_v1` accepts `queue`, `type`, `payload` and an optional `handlerVersion`.
   The source task's payload redaction keys also apply to the cleanup payload.
2. `registered` and `existing` permit the operation. A changed request or input gives `conflict`.
   So does a first registration after the checkpoint save or retry start.
3. A task can register 100 compensations. The next registration gives `full`.

More detail: [Compensation](../architecture/lifecycle.md#compensation).

</details>

## Make cleanup safe to repeat

**Example.** The order fails after the provider accepts the reservation.

1. Workhorse records pending cleanup in the same transaction as the failed outcome.
2. A later [tick](130-durable-waits.md#expect-a-short-delay-after-the-wake-time), a regular maintenance call, enqueues `release`.
3. A cleanup worker asks the provider to release the stock by order ID.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/compensation-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/compensation-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/compensation-dark.png">
  <img src="../../site/public/diagrams/compensation-light.png" width="960" alt="Registration precedes the provider call. A failed or canceled outcome makes cleanup due for a later tick.">
</picture>

Use separate [idempotency keys](030-delivery-guarantees.md#give-the-provider-an-idempotency-key)
for the reservation and its reversal. For example, use `reserve:42` and `release:42` for order 42.
Keep each key the same across all attempts of the task.
The provider might never receive the reservation. It can also finish the reservation after cleanup
starts. Make the release safe in both cases. Workhorse cannot guarantee that the provider reverses the operation.

Only a failed or canceled outcome makes cleanup due. Success, a task retry and a
[cancellation request](120-cancellation.md) alone do not. Do not purge the source to request cleanup.
Pending cleanup survives deletion of the source.

Run ticks at read committed isolation. At higher isolation levels, a tick skips cleanup without an error.
For each source, Workhorse enqueues cleanup tasks in reverse registration order.
Workers can run them in a different order. If an enqueue fails, Workhorse retries it later without
blocking the source outcome. The tick can report no error even when the enqueue fails.

Check pending cleanup with the query in the reference. If an entry stays due, check that workers
run ticks at read committed. If failures increase, check the destination queue tier and the permissions
of the tick role. An empty result does not prove that cleanup succeeded. Confirm the release with the provider.

<details>
<summary>Reference: cleanup dispatch</summary>

1. `activate_task_compensations_v1` records pending cleanup for `failed` and `canceled` outcomes.
   Deletion of the source does not remove pending cleanup.
2. `tick_v1` calls `dispatch_task_compensations_v1` for up to 8 entries. After an enqueue failure,
   the delay starts at 5 seconds and doubles up to 3,600 seconds.
3. This read shows the next entry for each source, up to 50 sources. It omits the cleanup payload.
   `queued_at` gives the next eligible dispatch time. `last_error_code` gives the last SQLSTATE.

```sql
SELECT task_id, position, queued_at AS next_dispatch_at, failures, last_error_code
FROM workhorse.pending_task_compensation
WHERE queued_at IS NOT NULL
ORDER BY queued_at, task_id
LIMIT 50;
```

More detail: [Compensation](../architecture/lifecycle.md#compensation).

</details>

## Check cleanup before redrive

**Example.** An operator uses [redrive](340-redrive.md) to create a new task from the failed order.

1. The new task reserves stock for the same order.
2. Cleanup for the failed task runs later.
3. If the provider identifies reservations only by order ID, the old cleanup can release the new reservation.

Redrive does not wait for pending cleanup. The new task registers its own cleanup.
With the order keys in this example, wait for the provider to confirm the release before redrive.
If the tasks must overlap, give each task a separate reservation. Include the source task ID in both
keys and in the cleanup payload. Use the new task ID after redrive, not an attempt number.
Different keys alone cannot protect a shared reservation.

<details>
<summary>Reference: cleanup after redrive</summary>

1. Redrive does not wait for pending cleanup or transfer it to the new task.
2. The new task registers its own cleanup, even for the same checkpoint name.

More detail: [Compensation](../architecture/lifecycle.md#compensation).

</details>

## Next

- [Checkpoint retries](112-checkpoint-retries.md) repeat an operation in the same task attempt.
- [Cancellation](120-cancellation.md) explains when a request ends a task.

---

[Compensation protocol](../architecture/lifecycle.md#compensation).
