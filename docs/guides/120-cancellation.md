# What happens when I cancel a task?

<!-- scenario-names: order.upload -->

Use `queue.cancel` when your app no longer needs a task. If no worker holds the task, Workhorse
cancels it at once. If a handler runs, cancellation is cooperative. Workhorse asks the handler to
stop. Neither cancellation nor termination stops the worker process.

In Workhorse 1.5 (unreleased), an operator can [terminate the task](#terminate-an-active-task)
without waiting for the handler. Workhorse 1.4.2 does not support termination.

Open a [canceled task in the demo](https://demo.workhorse.run/production/tasks?type=demo.cancellation&filter=canceled).
For a task that started, **Task history** shows **Cancellation requested** before **Canceled**.

By default, canceling a parent does not stop its children. You can
[select which children get a request](170-child-tasks.md#cancel-a-parent-or-a-child).

## Cancel a task that has not started

**Example.** An `order.upload` task sends the files of an order to a customer. The task is scheduled
to run in 10 min. At 2 min, the customer withdraws the order.

1. Your app calls `queue.cancel` with the ID of the task and the reason.
2. The task is `scheduled`, so no worker holds it. Workhorse cancels the task at once.
3. The call returns the status `canceled`. No attempt started, so Workhorse records no attempt.

Thus, if no worker holds a task, cancellation ends the task in one step.

```ts
const result = await queue.cancel(taskId, {
  requestedBy: actor.email,
  reason: "customer withdrew the order",
});
```

A `ready` task is canceled in the same way. A task in a [durable wait](130-durable-waits.md) is also
canceled at once, because no worker holds it. If the wait started during an attempt, Workhorse
closes that attempt as canceled. A task that never started gets no attempt history.

A task that waits for its [dependencies](160-task-dependencies.md) is also canceled at once.
Workhorse releases its dependency edges in the same transaction. Thus, the edges stop holding the
tasks that it waited for.

If a [schedule](220-schedules.md) created the task, cancellation ends only that task. The schedule
stays enabled and creates its next task as usual.

Each SDK uses the same cancellation function in PostgreSQL. Thus, cancellation has the same result
in each language.

<details>
<summary>Reference: immediate cancellation</summary>

**`cancel_v1(p_task_id, p_requested_by, p_reason)`**

| Input         | Rule                             |
| ------------- | -------------------------------- |
| `requestedBy` | Optional. 1 to 200 characters.   |
| `reason`      | Optional. 1 to 2,000 characters. |

`cancel_v1` locks the runtime row of the task. For a `ready`, `scheduled`, or `blocked` runtime, one
transaction:

1. deletes the runtime row;
2. inserts a `canceled` outcome that carries the cancellation envelope;
3. inserts one `canceled` attempt-history row, only when the attempt had started before a durable
   wait;
4. appends a `canceled` event with `source = immediate`.

A never-started task gets fence token zero and no attempt row.

The outcome insert fires `task_outcome_resolve_dependencies_insert`. It marks every pending edge
into the canceled task as released, with resolution `release`.

| Status             | Meaning                                   |
| ------------------ | ----------------------------------------- |
| `canceled`         | The task is canceled now, or was already. |
| `cancel_requested` | The task is active. See the next section. |
| `already_terminal` | The task already succeeded or failed.     |
| `not_found`        | No task has this id.                      |

Canceling one task that a recurring schedule created does not disable the schedule definition or
change its revision. The next occurrence enqueues independently.

More detail: [Task lifecycle: Inactive work](../architecture/lifecycle.md#inactive-work), [Task lifecycle: Cancellation](../architecture/lifecycle.md#cancellation), and [Task lifecycle: Races with terminal transitions](../architecture/lifecycle.md#races-with-terminal-transitions).

</details>

## Stop a handler that runs

**Example.** Worker A runs the `order.upload` task. The handler uploads many parts in a loop. The
worker uses the default lease and heartbeat interval, so it sends a heartbeat each 10 s.

1. At 0 s, worker A claims the task, and the handler starts its loop.
2. At 12 s, an operator cancels the task. Workhorse records the request and returns
   `cancel_requested`. The task stays `active`.
3. At 20 s, the next heartbeat of worker A returns `cancel_requested`. The worker aborts
   `ctx.signal`.
4. Before the next part, the handler sees the aborted signal and stops.
5. The worker confirms the cancellation. Workhorse writes the `canceled` outcome and closes the
   attempt as canceled.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/cancellation-stop-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/cancellation-stop-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/cancellation-stop-dark.png">
  <img src="../../site/public/diagrams/cancellation-stop-light.png" width="960" alt="If the handler obeys the signal, the task ends soon after 20 s; if it ignores the signal, recovery cancels the task at 40 s">
</picture>

Thus, Workhorse asks the handler to stop, and the handler decides when it stops.

If the handler does not obey the signal, nothing stops the handler. Workhorse does not extend the
lease after the request. In the example, the last accepted heartbeat was at 10 s. Thus, the lease
expires at about 40 s. Then recovery cancels the task, and Workhorse does not schedule another
attempt.

The worker learns about the request from a heartbeat. If no heartbeat of the task succeeds, no
heartbeat reports the request. This can occur on a loaded host when the heartbeat interval is below
the supported minimum. Then the worker aborts `ctx.signal` only when a deadline or an execution
timeout of the task ends, or when the lease expires. After the lease expires, recovery cancels the
task.

After a cancellation request, the task ends `canceled`. If the handler returns, throws an
error, or completes the task, Workhorse refuses the completion or the failure. Then the worker
confirms the cancellation. If the handler runs after its lease expires, recovery confirms the
cancellation.

<details>
<summary>Reference: cooperative cancellation</summary>

1. **Request.** The first `cancel_v1` on an `active` runtime stores `cancel_requested_at`,
   `cancel_requested_by`, and `cancel_reason`. It appends one `cancel_requested` event. A repeat
   keeps the first metadata and appends nothing.
2. **Delivery.** `heartbeat_v1`, `heartbeat_v2`, and `heartbeat_many_v2` return `cancel_requested`
   and leave `expires_at` unchanged. The worker aborts the handler signal with `CancellationRequestedError`.
3. **Acknowledgement.** `acknowledge_cancel_v1(task_id, worker_id, fence_token)` accepts only the
   exact unexpired worker and fence. It writes one `canceled` outcome, one attempt-history row, and
   one `canceled` event with `source = acknowledged`.
4. **Recovery.** If the lease expires first, `recover_expired_v1` writes the same records with
   `source = recovered`, instead of a retry. If the deadline passes first, it writes them with
   `source = deadline_reaper`. A passed execution timeout does not settle the attempt, and recovery
   does not lock it while the lease is live and the deadline is ahead.

`complete_v1` and `fail_v1` reject a runtime that carries a cancellation request.

| Default (TypeScript) | Value                             |
| -------------------- | --------------------------------- |
| `leaseMs`            | 30,000 ms                         |
| `heartbeatMs`        | `max(100, floor(leaseMs / 3))` ms |

The smallest supported `heartbeatMs` is 100 ms. If no heartbeat of the task succeeds, no
heartbeat returns `cancel_requested`. The local timer of a deadline or an execution timeout can
still get `cancel_requested` from `expire_owned_v1`. Otherwise the lease watchdog ends the attempt,
and recovery confirms the cancellation.

More detail: [Task lifecycle: Active work](../architecture/lifecycle.md#active-work), [Task lifecycle: Expired-lease recovery](../architecture/lifecycle.md#expired-lease-recovery), [Task lifecycle: Worker options](../architecture/lifecycle.md#worker-options), and [Task lifecycle: Supported heartbeat interval](../architecture/lifecycle.md#supported-heartbeat-interval).

</details>

## Make the handler obey the signal

Pass `ctx.signal` to each API that accepts an `AbortSignal`. Check the signal between units of
work. If the signal is aborted, start no new work and throw `ctx.signal.reason`. Do not start an API
call that you then cannot use.

```ts
for (const part of payload.parts) {
  if (ctx.signal.aborted) throw ctx.signal.reason;
  await uploadPart(part, { signal: ctx.signal });
}
```

If the handler throws `ctx.signal.reason`, the worker confirms the cancellation. The same signal is
also aborted for a [deadline or an execution timeout](140-deadlines-and-timeouts.md). Each case has
a different reason. Thus, one pattern stops the handler in all three cases.

A C# handler checks `context.CancellationToken`, and it gives the token to each call that accepts
one. `HandlerContext.CancelReason` is beside the token and gives the reason. The worker sets the
reason before it cancels the token. A durable method of the context takes no token. Only the
operation of a checkpoint receives the token of the handler.

Cancellation does not undo effects that the handler started. In the example, the parts that the
handler uploaded before 20 s stay uploaded. These effects are
[at-least-once](030-delivery-guarantees.md). Make each effect safe if it occurs more than one time.
If you must reverse an effect, write the code that reverses it. In the 1.5 preview, you can
register [compensation](115-compensation.md), a cleanup task, before the operation.

## Terminate an active task

**Example.** The `order.upload` handler does not respond to the cancellation request. An operator
must close the attempt before the lease expires.

1. Your app checks that the operator has permission to terminate the task.
2. The operator calls `Admin.terminateTask` with a stable request ID.
3. Workhorse closes the attempt and records the `canceled` outcome. The call returns `terminated`.
4. The handler finishes an upload. Workhorse rejects its late completion.

```ts
const status = await admin.terminateTask(taskId, {
  actor: "ops@example.com",
  reason: "upload did not stop",
  requestId: "incident-77",
});
```

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/termination-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/termination-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/termination-dark.png">
  <img src="../../site/public/diagrams/termination-light.png" width="800" alt="Cancellation asks the handler to stop. Termination closes the attempt at once and prevents later writes from that claim.">
</picture>

Termination requires the [full tier](305-fast-tier.md), the default setting for a queue. The task
does not need a [handler version](132-handler-changes.md#select-a-handler-version-when-you-enqueue-a-task).
Use read committed isolation. You do not need to request cancellation first.
If no worker holds the task, Workhorse uses immediate cancellation.

If no attempt is active, the timeline shows `canceled` with `source = immediate`.
The event includes an attempt number if the task started before it went back to waiting.
The event alone cannot distinguish termination from ordinary cancellation. For an active task,
the timeline shows `canceled` with `source = termination` and the attempt number.
Check `task_termination` for the operator's request in either case.

If a request is pending, the outcome keeps the time, actor and reason of the first cancellation.
Workhorse records the termination separately. If you lose the reply, repeat the call with the same
task ID, actor, reason and request ID. The call returns `replayed` if the first call succeeded.

Workhorse rejects later writes from the old claim. The handler can still make external calls.
Termination does not undo an upload.

<details>
<summary>Reference: termination</summary>

Migration 0144 installs schema 143, the minimum for the new SDKs. SQL protocol 5 does not change.

Use `terminate_task_v1(p_task_id, p_requested_by, p_reason, p_request_id)` at read committed.
The actor must have 1 to 200 characters and the reason must have 1 to 2,000 characters.
The request ID must have 1 to 512 UTF-8 bytes.

The function locks the runtime row. For active work, it records a `canceled` event with
`source = termination`. For inactive work, it calls `cancel_v1`. The `task_termination` row
records the termination request in both cases.

| Status             | Meaning                                                |
| ------------------ | ------------------------------------------------------ |
| `terminated`       | Workhorse ended the task as `canceled`.                |
| `replayed`         | The same termination request already succeeded.        |
| `request_conflict` | The same request ID has a different actor or reason.   |
| `already_terminal` | A different request or another outcome ended the task. |
| `unsupported`      | The task uses the fast tier.                           |
| `not_found`        | No task has this ID.                                   |

More detail: [Task lifecycle: Termination](../architecture/lifecycle.md#termination) and [ADR 0147: Consequences](../decisions/0147-keep-durable-operations-with-the-task.md#consequences).

</details>

## Know which result wins a race

**Example.** The handler of worker A for the `order.upload` task returns. At almost the same time,
an operator cancels the task. Both writes need the lock on the same runtime row. One write gets the
lock first.

- If the cancellation is first, Workhorse records the request. Then Workhorse refuses the
  completion. The worker confirms the cancellation, and the task ends `canceled`.
- If the completion is first, the task succeeds. The cancellation finds the outcome and returns
  `already_terminal`. The result also gives the final state, `succeeded`.

Thus, the first write that commits wins. A late write cannot change a task that ended. If you
cancel a task again, Workhorse returns the request or the outcome that exists. Workhorse does not
make duplicate events or outcomes.

<details>
<summary>Reference: races with terminal transitions</summary>

- `cancel_v1` locks the sole runtime row. That serializes it with completion, failure, checkpoint,
  wait, heartbeat, and recovery.
- The first transaction to commit wins.
- After cancellation commits, a stale completion, failure, checkpoint, wait, heartbeat, or
  acknowledgement cannot recreate the runtime or overwrite the outcome.
- After success or failure commits, `cancel_v1` returns `already_terminal` with that state.
- Repeated terminal requests do not duplicate events, outcomes, or attempt history.

More detail: [Task lifecycle: Races with terminal transitions](../architecture/lifecycle.md#races-with-terminal-transitions).

</details>

## Check permissions before you cancel

**Example.** Your app lets support staff cancel uploads, but only for their own team.

1. At 12 s, a support user from a different team cancels the `order.upload` task. Your app gives the
   name of the user as `requestedBy` and calls `queue.cancel`.
2. Workhorse records the request with that name and returns `cancel_requested`. Workhorse does not
   check if that user can cancel the task.

Thus, `requestedBy` and `reason` are only a record for the audit. Workhorse does not check
permissions. Your app must check the permissions of the user before it calls `queue.cancel`.

<details>
<summary>Reference: cancellation attribution</summary>

- `requestedBy` is optional and holds 1 to 200 characters.
- An active task stores it in `cancel_requested_by`. The `canceled` outcome carries it in the
  cancellation envelope.
- `requestedBy` is audit attribution only. `cancel_v1` performs no authorization check.
  Authorization belongs to the calling application or operator layer.

More detail: [Task lifecycle: Active work](../architecture/lifecycle.md#active-work) and [Task lifecycle: Cancellation](../architecture/lifecycle.md#cancellation).

</details>

## Next

- [130-durable-waits.md](130-durable-waits.md) — cancel a task that is in a durable wait
- [140-deadlines-and-timeouts.md](140-deadlines-and-timeouts.md) — the other reasons that abort the
  signal
- [310-workers.md](310-workers.md) — pause a worker, which also does not stop a running handler

---

Exact transitions and race guarantees:
[`architecture/lifecycle.md`](../architecture/lifecycle.md#cancellation).
