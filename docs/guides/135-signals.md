# How do I wait for an external signal?

<!-- scenario-names: ord-381, review-77, review-service, review-78 -->

Some tasks must wait for an event or a decision from another process. A signal wait is a named
durable wait that ends when an application or an operator gives a JSON payload. While the task
waits, no worker holds it. When the payload arrives, Workhorse resumes the task one time.

A signal can give the handler a decision from another process. It does not record the handler's own decision.
If the sender needs that decision and its result, see [task updates](137-task-updates.md) in the 1.5 preview.

Open a [task that received a signal in the demo](https://demo.workhorse.run/production/tasks?type=demo.signal-wait&filter=completed).
In **Task history**, look for **Waiting for signal** followed by **Signal received**.

## Wait for a signal from another process

**Example.** A task publishes order `ord-381`, but only after an external review service approves
it. The handler waits for a signal named `approval`. The review service answers after some hours.

1. At 0 s, worker A claims the task. The handler calls `ctx.waitForSignal("approval")`. Workhorse
   records a signal wait named `approval` and removes worker A as the owner. Worker A's slot is
   free.
2. Between 0 s and 3 h, no worker holds the task, and no worker can claim it. A new deployment can
   replace worker A.
3. At 3 h, the review service calls `Queue.sendSignal` for the task. It gives the name `approval`
   and the payload `{ "approved": true }`. In one transaction, Workhorse stores the payload, sets
   the task to `ready`, and tells the workers.
4. Soon after, worker B claims the task and calls the handler from the first line. The handler
   calls `ctx.waitForSignal("approval")` again. Now the call returns the stored payload at once, and
   the handler publishes the order.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/signals-wait-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/signals-wait-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/signals-wait-dark.png">
  <img src="../../site/public/diagrams/signals-wait-light.png" width="960" alt="A signal wait frees the worker until the payload arrives">
</picture>

```ts
const approval = await ctx.waitForSignal<{ approved: boolean }>("approval");
if (approval.approved) await publishOrder();
```

Thus, `HandlerContext.waitForSignal` records a named wait and releases the lease. When the payload
arrives, Workhorse calls the handler again from its first line. The code before the wait runs
again. Put each earlier effect in a [checkpoint](030-delivery-guarantees.md), or make it
idempotent. The [durable waits guide](130-durable-waits.md) explains this replay rule.

The wait does not use an attempt. The claim of worker B has a new [fence
token](020-leases-and-fences.md), but it continues the same attempt. The stored payload also stays
after a retry. If the handler fails after step 4, the `approval` wait returns the same payload on
the next attempt.

Go handlers call `HandlerContext.WaitForSignal` with the same name. To give the wait a shorter
lifetime, pass `ExternalWaitOptions`.

<details>
<summary>Reference: declaring a signal wait</summary>

| SDK        | Handler call                                                                       |
| ---------- | ---------------------------------------------------------------------------------- |
| TypeScript | `HandlerContext.waitForSignal(name, { timeoutMs })`                                |
| Python     | `wait_for_signal(name, *, timeout_ms=None)`                                        |
| Go         | `HandlerContext.WaitForSignal(name, ...ExternalWaitOptions)`                       |
| Rust       | `wait_for_signal(name, timeout)`, with `Some(duration)` or `None`                  |
| Ruby       | `wait_for_signal(name, timeout:)`, with `timeout:` in seconds                      |
| Java       | `HandlerContext.waitForSignal(name, type, timeout)`, with a `Duration` or `null`   |
| Kotlin     | `waitForSignal<T>(name, timeout)`, with a `Duration` or `null`                     |
| C#         | `HandlerContext.WaitForSignalAsync<T>(name, timeout)`, with a `TimeSpan` or `null` |

| Limit                               | Value                                              |
| ----------------------------------- | -------------------------------------------------- |
| `MAX_EXTERNAL_WAIT_NAME_CHARACTERS` | 200 characters. No leading or trailing whitespace. |
| `MAX_EXTERNAL_WAITS_PER_TASK`       | 1,000 signal names per task                        |

**`wait_for_signal_v1` results**

| Status            | Meaning                                                                                          | TypeScript and Go result       |
| ----------------- | ------------------------------------------------------------------------------------------------ | ------------------------------ |
| `waiting`         | Inserts `task_signal_wait`, clears the owner, parks the task. Appends `signal_waiting`.          | The handler suspends.          |
| `delivered`       | The wait already has a payload. Appends `signal_replayed`.                                       | Returns the stored payload.    |
| `already_waiting` | The same wait is already pending.                                                                | `SignalWaitConflictError`      |
| `stale`           | The lease, fence, deadline, or execution timeout no longer holds, or cancellation was requested. | `SignalWaitLeaseLostError`     |
| `limit_exceeded`  | The task already holds the maximum number of signal names.                                       | `SignalWaitLimitExceededError` |

- The wait keeps the logical attempt open. It writes no failure, completion, or attempt-history
  row, and does not increment `current_attempt`.
- The parked runtime row is `scheduled`, outside the ready and active indexes, with `wait_name` set.
- A [fast-tier queue](305-fast-tier.md) rejects signal waits with `FastTierUnsupportedError`.

More detail: [Data model: Declaring a signal wait](../architecture/data-model.md#declaring-a-signal-wait), [Schema and SQL protocol: JVM handler context](../architecture/schema-and-protocol.md#jvm-handler-context), [Schema and SQL protocol: Kotlin handler context](../architecture/schema-and-protocol.md#kotlin-handler-context), and [Schema and SQL protocol: .NET handler context](../architecture/schema-and-protocol.md#net-handler-context).

</details>

## Deliver a signal one time

A network error can make a sender send the same signal again. Two senders can also answer the same
wait. Workhorse accepts only the first delivery.

**Example.** At 3 h, the review service sends `approval` with the idempotency key `review-77` and
the actor `review-service`.

1. At 3 h, Workhorse accepts the delivery and resumes the task. The response does not reach the
   review service.
2. At 3 h + 5 s, the review service sends the same key and payload again. Workhorse returns
   `duplicate` with the stored payload. The task does not resume again.
3. At 3 h + 1 min, a second reviewer sends `{ "approved": false }` with the key `review-78`.
   Workhorse returns `already_delivered` with the first payload.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/signals-once-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/signals-once-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/signals-once-dark.png">
  <img src="../../site/public/diagrams/signals-once-light.png" width="960" alt="Workhorse accepts only the first delivery of a signal">
</picture>

Thus, the first accepted delivery resumes the task, and later deliveries do not change it. An
idempotency key identifies one request. If the service sends `review-77` again with a different
payload or actor, Workhorse refuses the request with a conflict error.

`Queue.sendSignal` does not keep a signal that arrives too early. If the handler did not call
`waitForSignal` yet, the delivery returns `not_waiting`. The sender can try again after the handler
starts the wait. If another transition closed the wait, the delivery returns `stale`. The stored
outcome does not change.

A task that ended can never start a wait. If the task is terminal and has no wait with this name,
the delivery returns `stale`, and Workhorse records no event. Thus a sender that tries again after
`not_waiting` has an end condition: it stops at any status other than `not_waiting`.

Go applications call `Queue.SendSignal` with `ExternalWaitDelivery`. The returned
`SignalDeliveryResult` gives the status and the stored payload. If a changed request uses a stored
key, the call returns a typed conflict error.

<details>
<summary>Reference: delivery request and statuses</summary>

**Request.** `Queue.sendSignal(taskId, name, payload, { idempotencyKey, requestedBy })`.

| Bound                                     | Limit                                         |
| ----------------------------------------- | --------------------------------------------- |
| `MAX_EXTERNAL_WAIT_VALUE_BYTES`           | Payload: 65,536 bytes of canonical JSONB text |
| `MAX_EXTERNAL_WAIT_IDEMPOTENCY_KEY_BYTES` | Key: 1 to 512 UTF-8 bytes                     |
| `MAX_EXTERNAL_WAIT_ACTOR_CHARACTERS`      | `requestedBy`: 1 to 200 characters            |

**`send_signal_v2` statuses**

| Status              | When                                                                                                                  | Dispatch state      |
| ------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `delivered`         | The wait is pending and owns the parked task.                                                                         | Task becomes ready. |
| `duplicate`         | Same key, same payload and actor as the stored delivery.                                                              | Unchanged.          |
| `already_delivered` | Another key, after a delivery was accepted.                                                                           | Unchanged.          |
| `not_waiting`       | The task is live, and no wait with this name exists yet.                                                              | Unchanged.          |
| `stale`             | The wait no longer owns the task, or its deadline has passed. Or the task is terminal and has no wait with this name. | Unchanged.          |
| `not_found`         | No task has this identity.                                                                                            | Unchanged.          |

A same-key request with a changed payload or actor raises `SignalIdempotencyConflictError` in
TypeScript and Go.

- `send_signal_v2` takes the same advisory lock as `wait_for_signal_v1`, so delivery serializes
  with declaration and with competing deliveries.
- If no wait row has the name, `send_signal_v2` locks the runtime row of the task with
  `FOR KEY SHARE`. A terminal transition that runs at the same time thus gives `not_waiting` before
  it or `stale` after it.
- A `stale` answer for a terminal task appends no `task_event` row. `send_signal_v1` returns
  `not_waiting` there and appends `signal_rejected`.
- An accepted delivery gives the task a fresh FIFO sequence, restores the accepted task deadline,
  and sends `NOTIFY workhorse_tasks`.
- PostgreSQL stores only a SHA-256 hash of the key and a request fingerprint.
- `signal_received` and `signal_rejected` events record the actor and the first 12 hexadecimal
  characters of the key digest, never the raw key or payload. A rejection records its reason.

More detail: [Data model: Delivering a signal](../architecture/data-model.md#delivering-a-signal) and [Schema and SQL protocol: Answers of the second function versions](../architecture/schema-and-protocol.md#answers-of-the-second-function-versions).

</details>

## Send a signal from the dashboard

If the sender cannot answer, an operator can send the signal from the dashboard.

**Example.** The review service is not available, and the task for `ord-381` waits on `approval`.

1. An operator opens the `Waiting` task list in the dashboard.
2. The operator finds the task for `ord-381`. The list shows that it waits for `approval`.
3. In the task drawer, the operator enters `{ "approved": true }` and sends it.
4. Workhorse resumes the task, as in step 3 of the first example.

Thus, each dashboard host uses the same SQL function as `Queue.sendSignal`, and the operator gets
the same answers. If the task or its wait has ended, the dashboard says that Workhorse did not
deliver the signal. The dashboard server
ignores the actor that the browser gives. It records the audit actor of the host. If the host names
the signed-in operator, the record shows that operator.
[370-dashboard-authentication.md](370-dashboard-authentication.md) explains which actor each host
records. The system page of the dashboard counts the pending external waits.

`requestedBy` records who sent the signal. It does not give permission. An application must check
authorization before it calls `Queue.sendSignal`.

<details>
<summary>Reference: dashboard surfaces</summary>

- `/tasks?filter=waiting` marks open signal and human-decision waits.
- Task rows expose `signalWait` as `{ name, deadlineAt }`. Task detail returns `canSignal`.
- The task drawer calls the `dashboard.signalTask` procedure. It derives `requestedBy` from the
  host's audit actor: the authenticated principal, or the configured audit actor when the host
  authorized without one.
- `dashboard.humanWaits` returns the first default page of signal waits and human waits, plus the
  `QueueHealth.externalWaits` diagnostics.
- Each of the seven dashboard hosts sends the signal through `send_signal_v2`. A terminal task with
  no wait of that name answers `stale` and writes no event. A live task that has not reached the
  wait answers `not_waiting`. For `stale`, the task drawer says that the task or its wait has
  ended.

More detail: [Data model: Dashboard waits](../architecture/data-model.md#dashboard-waits) and [Dashboard: Signal delivery](../architecture/dashboard.md#signal-delivery).

</details>

## Receive more than one signal

**Example.** The review service sends two changes to the same order. The first change can
arrive before the handler starts.

1. The service calls `Queue.sendInboxSignal` with a mailbox name, an idempotency key, the sender and the expected handler version.
2. The handler calls `ctx.receiveSignal` with that mailbox name and a stable receive ID. It gets the first change.
3. The handler uses a different receive ID for the second change. If the mailbox is empty, Workhorse releases the worker.
4. When the second change arrives, the handler starts again. The first ID returns the first change. The second ID returns the second change.

A mailbox holds signals for one task. Workhorse gives each receive ID the oldest signal that has no ID yet.
To retry a send, keep the same key, sender and payload. For a new signal, use a new key.
Set a dedicated handler version when you enqueue the full-tier task or request a named child.
The child does not inherit the parent version. Register the version only on workers that
understand the mailbox. Each sender must use the task's exact version from trusted data.
A worker without that version skips the task, including after a send wakes it.
Do not use the same name for a mailbox and a signal wait.
The first accepted send or wait selects the mode. A call to `Queue.sendSignal` never puts a signal in a mailbox.
If you call `waitForSignal` on a mailbox, TypeScript raises `SignalWaitConflictError` with the text
`already waiting for delivery`. The worker retries an uncaught error up to `maxAttempts`.
An uncaught conflict from `receiveSignal` fails the task without a retry.

Task updates use a private mailbox. An ordinary signal cannot deliver or consume an update, even if the mailbox names match.
Use distinct receive IDs for signals and updates on the same task. Both count toward the same inbox limit.

Open a completed [payment in the demo](https://demo.workhorse.run/production/tasks?type=demo.workflow.payment-inbox).
Compare the send results with the signals. The ordinary signal finds no open wait.
The inbox accepts both signals. The repeated authorization key adds no third signal.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/signal-inbox-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/signal-inbox-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/signal-inbox-dark.png">
  <img src="../../site/public/diagrams/signal-inbox-light.png" width="800" alt="The first receive ID returns authorization again after a wait. The second ID gets settlement.">
</picture>

A child can receive signals until a tick delivers a cancellation request from its parent.
After delivery, a live task refuses a new key. A retained key still gives `duplicate` for the
same sender and payload, or a conflict if either changes. After the deadline or a terminal
state, even a repeat gives `stale`. After task removal the result is `not_found`.

If you lose the reply and the task finishes before you retry, the retry gives `stale` while Workhorse retains the task.
This does not tell you whether Workhorse accepted the first send. A different handler version also gives `stale`.

Receive the expected signals before you continue as new. An unassigned signal prevents continuation.
If the task continues after it receives your signal, a retry on that task gives `stale`. Do not
retry on the successor. It can accept the same key again. Make the effect safe to repeat.

<details>
<summary>Reference: signal inbox</summary>

Look for a `signal_received` event with `mode: inbox`, the mailbox and the sender in `requested_by`.
Retention can remove this event before it removes the task. A missing event does not prove that the send failed.

| Item         | Rule                                                                                                                                                                                |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Send         | `queue.sendInboxSignal(taskId, name, payload, { idempotencyKey, requestedBy }, expectedHandlerVersion)`                                                                             |
| Receive      | `ctx.receiveSignal(name, receiveId, { timeoutMs })` returns the payload, including JSON `null`.                                                                                     |
| Names        | A mailbox name and a receive ID each have 1 to 200 characters. Do not use leading or trailing whitespace.                                                                           |
| Capacity     | 1,000 rows per task across all mailboxes. Each payload can use at most 65,536 bytes. A pending receive reserves a row. Consumed rows stay until task removal.                       |
| Route        | Set `handlerVersion` at enqueue. A send to a task without that version returns `stale` before the key check. A receive on an unversioned task with a valid lease raises a conflict. |
| Send results | `accepted`, `duplicate`, `limit_exceeded`, `stale` or `not_found`. A different request for a retained key causes an error.                                                          |
| Timeout      | 1 to 604,800,000 ms. The default is 604,800,000 ms. An earlier task deadline takes precedence.                                                                                      |

| SDK             | Receive method       | Timeout                                         |
| --------------- | -------------------- | ----------------------------------------------- |
| TypeScript      | `receiveSignal`      | Milliseconds                                    |
| Python          | `receive_signal`     | Milliseconds                                    |
| Go              | `ReceiveSignal`      | `ExternalWaitOptions.Timeout` (`time.Duration`) |
| Rust            | `receive_signal`     | `Duration`                                      |
| Ruby            | `receive_signal`     | Seconds                                         |
| Java and Kotlin | `receiveSignal`      | `Duration`                                      |
| C#              | `ReceiveSignalAsync` | `TimeSpan`                                      |

More detail: [Data model: Signal inbox](../architecture/data-model.md#signal-inbox).

</details>

## List open signal waits

An operator tool can list each signal wait that is open. Each row shows the task and the wait, but
not the payload.

**Example.** While the task for `ord-381` waits on `approval`, an operator tool lists the open
signal waits.

1. At 1 h, the tool calls `Admin.listSignalWaits`. The first page holds the oldest open waits.
2. One row shows the task for `ord-381`, its queue, and its task type. The row also shows the name
   `approval`, the attempt, the creation time, and the deadline.
3. The page also returns `nextCursor`. The tool gives it to the next call and reads the next page.
4. At 3 h, the review service delivers `approval`. The next list does not show that wait.

Thus, a row never shows a delivered payload. To see every open wait, give `nextCursor` to each
next call until it is null. The dashboard reads the same data.

<details>
<summary>Reference: listing signal waits</summary>

`Admin.listSignalWaits({ limit, cursor })` returns a `SignalWaitPage`.

| Field        | Rule                                                                         |
| ------------ | ---------------------------------------------------------------------------- |
| `limit`      | 1 to 1,000 (`MAX_EXTERNAL_WAIT_LIST_SIZE`). Default 100.                     |
| Order        | Ascending `createdAt`, then `taskId`, then `name`.                           |
| `SignalWait` | `taskId`, `queue`, `taskType`, `name`, `attempt`, `createdAt`, `deadlineAt`. |
| `nextCursor` | `{ createdAt, taskId, name }` when another page exists, otherwise null.      |

`dashboard_signal_wait_v1` owns the SQL projection. It excludes delivered and stale waits.

More detail: [Data model: Listing signal waits](../architecture/data-model.md#listing-signal-waits).

</details>

## Close a wait that nobody answers

A signal wait does not continue for all time. If no payload arrives, the wait ends and the task
fails.

**Example.** The handler gives the `approval` wait a lifetime of one day:
`ctx.waitForSignal("approval", { timeoutMs })`.

1. At 0 s, the task starts to wait on `approval`. The wait ends at 1 day.
2. At 1 day, nobody has answered.
3. Soon after, a regular maintenance pass fails the task with a deadline error. Workhorse starts no
   other attempt, because a replay cannot continue without a payload.
4. At 1 day + 10 min, the review service sends the signal. Workhorse returns `stale` and does not
   change the failed task.

Thus, an unanswered wait ends at its time limit. If the handler gives no `timeoutMs`, Workhorse uses
its longest supported wait. If the task [deadline](140-deadlines-and-timeouts.md) is earlier, the
deadline ends the wait. Choose a `timeoutMs` that your application can act on. With the default, a
wait can continue after its event is no longer important.

Python handlers give `timeout_ms` for the same limit. Rust handlers give `Some(duration)` as the
timeout. Ruby handlers give `timeout:` as a number of seconds. Java and Kotlin handlers give a
`java.time.Duration`, or `null` for the longest wait. C# handlers give a `TimeSpan`, or `null` for
the longest wait.

[Cancellation](120-cancellation.md) also ends the wait, and a late delivery returns `stale`. The
signal record stays as long as its task, under the [retention](330-retention.md) rules.

<details>
<summary>Reference: timeout, deadline, and retention</summary>

| Value                            | Rule                                                     |
| -------------------------------- | -------------------------------------------------------- |
| `timeoutMs`                      | Optional. An integer from 1 to 604,800,000 ms (7 days).  |
| Default                          | `MAX_EXTERNAL_WAIT_TIMEOUT_MS`, 604,800,000 ms (7 days). |
| Go `ExternalWaitOptions.Timeout` | Zero or a whole-millisecond duration up to 7 days.       |

- The boundary is `LEAST(task deadline, declaration time + COALESCE(timeoutMs, 604800000) ms)`.
  `task_signal_wait.timeout_at` stores it.
- While the task waits, `task_runtime.deadline_at` holds that boundary. An accepted delivery
  restores the accepted task deadline.
- On expiry, `recover_expired_v1` calls `terminalize_deadline_v1`. The task fails with
  `DeadlineExceeded`, keeps its original attempt attribution, and never resumes without a payload.
- Until then, an overdue wait adds the critical `overdue-external-waits` health reason.
- Cancellation of a waiting task deletes the runtime row at once. Every later delivery returns
  `stale`.
- Signal rows have no retention window of their own. They are removed only with the parent `task`.

More detail: [Data model: Timeout and deadline](../architecture/data-model.md#timeout-and-deadline).

</details>

## Next

- [130-durable-waits.md](130-durable-waits.md) — pause until a time instead of an external event
- [030-delivery-guarantees.md](030-delivery-guarantees.md) — make the code that runs again safe
- [120-cancellation.md](120-cancellation.md) — end a task that must not wait longer

---

Exact signal bounds, statuses, and SQL transitions:
[`architecture/lifecycle.md`](../architecture/lifecycle.md#durable-signal-suspension).
