# How do I know whether a handler applied my change?

<!-- scenario-names: quantity -->

A [signal](135-signals.md) gives a handler information. It does not tell the sender what the
handler decided. A task update asks the handler to change a value. A receipt records the decision
and result, even if the caller loses the reply.

Task updates are part of the unreleased Workhorse 1.5 preview, not Workhorse 1.4.2.

## Request a change

**Example.** An order contains two units. The buyer wants three. The order service checks the
buyer's permission and validates the quantity before it sends the request.

1. The handler publishes the initial quantity with `ctx.publishState(2)`.
2. The order service saves a request ID, a UUID that identifies this change.
3. The service calls `queue.requestTaskUpdate` with the new quantity.
4. Workhorse returns `pending`. The handler has not yet made a decision.

```ts
const status = await queue.requestTaskUpdate(taskId, version, requestId, actor, 3);
```

Use the [full tier](305-fast-tier.md), the default tier for a queue. Set a
[handler version](132-handler-changes.md) when you enqueue the task. This name selects the code
that can claim the task. Give the caller the exact version. Use the authenticated caller's identity
as the actor. The actor does not give permission.

The **published state** is the JSON value that the handler makes available, with a revision that
counts applied changes. It is not task progress or the task outcome. On each claim, publish the
same initial value. Workhorse keeps the latest value and revision.

The caller can read the state with `queue.getTaskState(taskId)` only during a live claim that
published it. A wait, a lost lease, a cancellation request or a terminal outcome hides the state.
If the handler waits for an update, the caller can still send one. Otherwise, a new request needs
a live publication.

<details>
<summary>Reference: publication and request</summary>

- Workhorse 1.5 (unreleased) requires schema 143. Use read committed isolation for writes.
- `publish_task_state_v1` starts at revision 0. A different initial value gives `conflict`.
  `get_task_state_v1` requires the current published fence.
- `request_task_update_v1` checks the handler version before it checks the request UUID.
  A version mismatch gives `stale`. Without a live publication or a matching pending receive, a new request gives `unavailable`.
- The actor must have 1 to 200 characters without surrounding spaces. State, input and result
  each have a limit of 65,536 bytes as PostgreSQL JSONB text.

More detail: [Lifecycle: Published state and task updates](../architecture/lifecycle.md#published-state-and-task-updates), [ADR 0147: Decision](../decisions/0147-keep-durable-operations-with-the-task.md#decision) and [Consequences](../decisions/0147-keep-durable-operations-with-the-task.md#consequences).

</details>

## Receive and decide the request

**Example.** The handler can still change the order. It accepts the quantity that the order service validated.

1. The handler calls `ctx.receiveUpdate("quantity")`. The receive ID `quantity` identifies this call on replay.
2. Workhorse returns `delivered` with the request ID, actor and input.
3. The TypeScript handler reads the current revision with `ctx.getTaskState()`. In Java, Kotlin and
   .NET, read the state from the queue with the task ID.
4. The handler calls `ctx.acknowledgeUpdate` with the decision and result.
5. Workhorse commits the new quantity, the next revision and the receipt in one transaction.

```ts
await ctx.publishState(2);
const update = await ctx.receiveUpdate("quantity");
if (update.status === "delivered") {
  const current = await ctx.getTaskState();
  if (!current) throw new Error("No published state");
  await ctx.acknowledgeUpdate("quantity", update.requestId, current.revision, {
    decision: "applied",
    state: update.input,
    result: "quantity changed",
  });
}
```

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-update-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/task-update-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-update-dark.png">
  <img src="../../site/public/diagrams/task-update-light.png" width="800" alt="The handler receives a request for three units. Workhorse saves the new quantity and the applied receipt together.">
</picture>

Workhorse delivers updates through a private mailbox. Ordinary signals cannot send or receive
updates. Use a different receive ID for each receive on the task, including ordinary signals.
Use the request ID and actor from the delivery, never from fields in the input.
The receipt stays `pending` after delivery until the handler decides or the request closes.

If no request is ready, Workhorse [suspends the task](130-durable-waits.md) and releases the worker.
When a request arrives, the handler starts again from its first line. Repeat the receive IDs in
the same order. Decide only a `delivered` request. If the receive returns `applied` or `rejected`,
skip that decision. Finish each decision before you receive the next request.

If the handler waits first, the timeline shows signal events for the private mailbox `workhorse.update`.
An ordinary mailbox can have the same name. Check the receipt for the decision, not the signal events.

To reject a change, give a result without a replacement state. For example, use
`{ decision: "rejected", result: "order shipped" }`. Rejection keeps the value and revision.
An acknowledgement covers the Workhorse records, not a change in an external system.

<details>
<summary>Reference: delivery and acknowledgement</summary>

- `receive_task_update_v1` takes a receive ID of 1 to 200 characters without surrounding spaces.
  A new receive before the previous decision gives `out_of_order`.
- The wait ends at the earlier of the task deadline and 7 days. Expiry fails the task.
- After `signal_waiting`, delivery records `signal_received`. The next receive with the same ID
  records `signal_replayed` when the handler replays the delivery.
- Update reservations and deliveries share the limit of 1,000 inbox rows per task with ordinary
  inbox signals. A new row above the limit gives `limit_exceeded`.
- `acknowledge_task_update_v1` requires the receive ID, request ID and delivery on the current fence.
  A missing delivery gives `not_delivered`. A wrong revision or a changed decision on replay gives `conflict`.
- Both decisions require a JSON result. For `applied`, JSON `null` is a replacement value.
  For `rejected`, the SQL state argument must be `NULL`.

More detail: [Lifecycle: Published state and task updates](../architecture/lifecycle.md#published-state-and-task-updates) and [Data model: Signal inbox](../architecture/data-model.md#signal-inbox).

</details>

## Find the decision after a lost reply

**Example.** The order service loses the reply to the request for three units.

1. The handler applies the change and finishes the task.
2. The service reads `queue.getTaskState(taskId)` and finds no published state.
3. The service reads the receipt with `queue.getTaskUpdate(taskId, requestId)`.
4. The receipt shows `applied` and the result `quantity changed`.

Use the task ID and the original request ID to read the receipt. If you retry the request, keep
the same IDs, version, actor and input. Workhorse returns the retained status. A different actor
or input for the same request ID gives `conflict`.

If cancellation or a terminal outcome prevents a decision, the receipt shows `closed` and a reason.
A decision already on the receipt does not change. [Task removal](330-retention.md) removes the
receipt. A missing receipt does not prove that the request failed. Do not send a new request on
that evidence.

<details>
<summary>Reference: receipt status and retention</summary>

`get_task_update_v1` reads `task_update_receipt` by task ID and request UUID.
Workhorse keeps up to 64 receipts per task, including decisions. At the limit, a new request gives `full`.

| Status     | Meaning                                                        |
| ---------- | -------------------------------------------------------------- |
| `pending`  | Workhorse has the request but no decision.                     |
| `applied`  | The handler replaced the state and gave a result.              |
| `rejected` | The handler kept the state and gave a result.                  |
| `closed`   | No decision. The reason is `canceled`, `failed` or `finished`. |

More detail: [Lifecycle: Published state and task updates](../architecture/lifecycle.md#published-state-and-task-updates) and [Data model: Published state and receipts](../architecture/data-model.md#published-state-and-receipts).

</details>

## Next

- [Signals](135-signals.md) for events that need no decision from a handler
- [Durable waits](130-durable-waits.md) for replay after a suspension
- [Handler changes](132-handler-changes.md) for tasks that need the same handler version on replay

---

Exact request, delivery and receipt rules:
[architecture reference](../architecture/lifecycle.md#published-state-and-task-updates).
