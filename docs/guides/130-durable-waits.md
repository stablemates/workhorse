# How does a task wait without holding a worker?

<!-- scenario-names: welcome, follow-up-window, welcome-email, welcome-v1, welcome-v2 -->

Some tasks must pause before they continue. For example, a task waits until a reminder time, or it
waits before it asks an external system again. A worker runs a limited number of tasks at the same
time. If a handler sleeps in its own code, it holds one of those slots and does no work. A durable
wait pauses the task and releases the slot for the full pause.

After a wait, Workhorse calls the handler again from its first line. A replay is a later run of the
handler for the same task. On a replay, each ended wait returns at once. A
[checkpoint](030-delivery-guarantees.md) stores the result of the work before a wait, so that work
does not run again.

## Pause a task without holding a worker

**Example.** An order handler sends a welcome email to a new customer. Then it sends a follow-up
email at the time in `payload.followUpAt`, here 16:00.

1. At 14:00, worker A claims the task. The `welcome` checkpoint sends the email, and Workhorse
   stores the result.
2. The handler calls `ctx.sleepUntil("follow-up-window", …)`. Workhorse records a wait named
   `follow-up-window` that ends at 16:00. Workhorse removes worker A as the owner and sets the task
   to `scheduled`. Worker A's slot is free.
3. Between 14:00 and 16:00, no worker holds the task. A new deployment can replace worker A.
4. Soon after 16:00, the tick sets the task to `ready`, and worker B claims it. The tick is a
   regular maintenance pass that each worker runs.
5. Worker B calls the handler from the first line. The `welcome` checkpoint returns the stored
   result. The wait has ended, so `ctx.sleepUntil` returns at once. The handler sends the
   follow-up.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/durable-waits-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/durable-waits-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/durable-waits-dark.png">
  <img src="../../site/public/diagrams/durable-waits-light.png" width="960" alt="A durable wait frees the worker, and the handler runs again from its first line">
</picture>

Thus, a durable wait releases the worker until its time comes. Each wait has a name. On a replay,
the name tells Workhorse that the wait ended and that the handler can continue. Use `ctx.sleep` to
wait for a duration. Use `ctx.sleepUntil` to wait until a specified time.

In the [durable wait demo](https://demo.workhorse.run/production/tasks?type=demo.durable-wait),
open a task that succeeded. In **Task history**, find **Wait scheduled** and **Wait elapsed**.
Compare the **Claimed** events on each side of the wait. Both claims use the same attempt.

```ts
await ctx.checkpoint("welcome", () => mailer.welcome(payload.to));
await ctx.sleepUntil("follow-up-window", new Date(payload.followUpAt));
await ctx.checkpoint("follow-up", () => mailer.followUp(payload.to));
```

<details>
<summary>Reference: wait API and limits</summary>

| SDK                                               | Duration                     | Absolute time                 |
| ------------------------------------------------- | ---------------------------- | ----------------------------- |
| TypeScript `HandlerContext`                       | `sleep(name, durationMs)`    | `sleepUntil(name, wakeAt)`    |
| Python `HandlerContext` and `AsyncHandlerContext` | `sleep(name, duration_ms)`   | `sleep_until(name, wake_at)`  |
| Go `HandlerContext`                               | `Sleep(name, duration)`      | `SleepUntil(name, wakeAt)`    |
| Rust handler context                              | `sleep(name, duration)`      | `sleep_until(name, wake_at)`  |
| Ruby handler context                              | `sleep(name, seconds)`       | `sleep_until(name, wake_at)`  |
| Java `HandlerContext`                             | `sleep(name, duration)`      | `sleepUntil(name, time)`      |
| Kotlin `SuspendHandlerContext`                    | `sleep(name, duration)`      | `sleepUntil(name, time)`      |
| C# `HandlerContext`                               | `SleepAsync(name, duration)` | `SleepUntilAsync(name, time)` |

| Limit                                      | Value                                                |
| ------------------------------------------ | ---------------------------------------------------- |
| Wait name                                  | 1 to 200 characters                                  |
| Duration, or first absolute target horizon | 31,536,000,000 ms (365 days), `MAX_WAIT_DURATION_MS` |

**`schedule_wait_v1` cases**

| Case                            | Result                                                                                         |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| First target in the future      | Inserts `task_wait`. Sets the task to `scheduled`. Clears the owner. Appends `wait_scheduled`. |
| First target already past       | Records the wait. The task stays `active`. The call returns at once.                           |
| Same relative wait on replay    | Returns the first stored target, even if the duration changed.                                 |
| Changed absolute target or mode | Conflict. See "Handle a replay conflict".                                                      |
| Replay reaches an ended wait    | Appends `wait_replayed`. The call returns at once.                                             |

Promotion is the part of the tick that sets due tasks to `ready`. It appends `wait_elapsed` when it
makes a waiting task ready.

A [fast-tier queue](305-fast-tier.md) rejects durable waits. That tier keeps no durable execution
state.

More detail: [Task lifecycle: Scheduling a timer wait](../architecture/lifecycle.md#scheduling-a-timer-wait), [Schema and SQL protocol: JVM handler context](../architecture/schema-and-protocol.md#jvm-handler-context), [Schema and SQL protocol: Kotlin handler context](../architecture/schema-and-protocol.md#kotlin-handler-context), and [Schema and SQL protocol: .NET handler context](../architecture/schema-and-protocol.md#net-handler-context).

</details>

## Make the code before a wait safe to run again

After a wait, Workhorse calls the handler from its first line. It does not continue from the line
after the wait.

**Example.** Worker A ran the first part of the order handler at 14:00. Worker B runs the rest at
16:00.

1. At 16:00, worker B calls the handler. The handler starts at its first line.
2. The handler reaches the `welcome` checkpoint again. The checkpoint returns the stored result, so
   the handler does not send the welcome email again.
3. The handler reaches the `follow-up-window` wait. The wait has ended, so the call returns at
   once.
4. The handler sends the follow-up.

Thus, the code before a wait runs again after the wait. Workhorse stores no call stack. The process
that ran the first part can stop, and a new deployment can run the second part. Make each operation
before a wait idempotent. Or put the operation in a [checkpoint](030-delivery-guarantees.md), as the
example does with `welcome`.

In the [checkpoint demo](https://demo.workhorse.run/production/tasks?type=demo.durable-checkpoint),
open a task that succeeded after a retry. Compare `createdOnAttempt` in **Saved checkpoints** with
`attempt` in **Outcome**. The handler used a result from the earlier attempt.

To stop the handler, `ctx.sleep` and `ctx.sleepUntil` throw a control signal. Do not catch this
signal. If the handler catches it and returns, the worker still applies the recorded wait. The
worker also logs a warning. But Workhorse cannot undo the code that ran after the catch.

In C#, the control signal is an internal exception that derives from `OperationCanceledException`.
Thus `finally` blocks and `using` declarations run. A C# handler that catches the exception and
returns still suspends.

<details>
<summary>Reference: suspension and a swallowed signal</summary>

At suspension, the worker:

1. aborts the cooperative signal of the handler;
2. leaves the handler through private control flow;
3. stops the heartbeat of the task;
4. frees the slot for another claim.

If the handler catches the signal and returns, the worker applies the recorded suspension. It emits
`workhorse.handler.signal_swallowed` at warning severity, with
`workhorse.handler.outcome = suspended`. If the handler catches the exit signal of a continuation,
the warning has `workhorse.handler.outcome = succeeded` instead.

The .NET worker sets `HandlerContext.CancelReason` to `CancelReason.Suspended` and cancels
`HandlerContext.CancellationToken`. Then it throws an internal exception that derives from
`OperationCanceledException`, so `finally` blocks and `using` declarations run. After the handler
returns or throws, the worker submits the recorded suspension. It ignores the result or the
exception of the handler.

More detail: [Task lifecycle: Worker suspension](../architecture/lifecycle.md#worker-suspension) and [Schema and SQL protocol: .NET suspension](../architecture/schema-and-protocol.md#net-suspension).

</details>

## Return a JSON value or no value from a checkpoint

A checkpoint stores the value that its operation returns. An operation that only causes an effect,
such as an email, often returns no value.

**Example.** The `welcome` checkpoint calls `mailer.welcome`, which resolves to no value.

1. Worker A runs the operation, and the welcome email goes out.
2. The operation returns `undefined`, and the checkpoint stores `null`.
3. The handler fails later in the same attempt, and the retry policy schedules a new attempt.
4. Worker B reaches the `welcome` checkpoint. The checkpoint returns `null`, and the welcome email
   does not go out again.

Thus, an operation must return a JSON value or no value. If it returns no value, the checkpoint
stores `null` and returns `null`. Each SDK does the same with the "no value" of its language. If
the value holds a number that is not finite, a `Map`, or a `Set`, the checkpoint fails after the
operation ran. Nothing is stored, so the next attempt runs the operation again.

<details>
<summary>Reference: checkpoint values</summary>

| SDK              | No value    | Stored value |
| ---------------- | ----------- | ------------ |
| TypeScript       | `undefined` | JSON `null`  |
| Python           | `None`      | JSON `null`  |
| Go and Ruby      | `nil`       | JSON `null`  |
| The JVM and .NET | `null`      | JSON `null`  |
| Rust             | `()`        | JSON `null`  |

- The TypeScript `HandlerContext.checkpoint` has a signature for an operation that returns `void`.
  That signature returns `Promise<null>`.
- The TypeScript `Handler` type accepts a handler with no return value when its result type
  includes `null`, as the default `Json` does. Then the result is `null`. A handler whose result
  type excludes `null` must return a value. The type of that rule is `HandlerResult`.
- In TypeScript, `encodeStoredJson` throws a `TypeError` for a `NaN` or infinite number, a `Map`,
  or a `Set` at any depth, before `save_checkpoint_v3`. The error names the task type and the
  path of the value.
- An `undefined` property of an object and an `undefined` member of an array keep the JSON rules.

More detail: [Data model: `task_checkpoint`](../architecture/data-model.md#task_checkpoint).

</details>

## Expect a wait to keep the attempt

A wait is a normal part of the work of a task. It is not a failure, so it does not use an attempt.

**Example.** The order handler waits on `follow-up-window`.

1. At 14:00, worker A claims the task for attempt 1.
2. The handler calls `ctx.sleepUntil`. Worker A releases the task. Nothing failed, and Workhorse
   schedules no retry.
3. At 16:00, worker B claims the task. The attempt number is still 1. The claim of worker B has a
   new [fence token](020-leases-and-fences.md).

Thus, the task paused for two hours, but it did not fail and it did not retry. A task that waits
many times stays in the same attempt. Each wake is a new claim with a new fence token.

<details>
<summary>Reference: attempt and fence</summary>

- A suspension calls neither failure nor completion.
- A suspension does not increment `current_attempt`.
- A suspension writes no attempt-history row.
- Each wake makes the same attempt claimable under a new fence token.

More detail: [Task lifecycle: Durable timer suspension](../architecture/lifecycle.md#durable-timer-suspension).

</details>

## Expect a short delay after the wake time

The wake time is the time from which a worker can claim the task. It is not the time at which the
handler starts.

**Example.** The `follow-up-window` wait of the order ends at 16:00.

1. At 16:00, the `follow-up-window` wait ends. The task is still `scheduled`.
2. Soon after, the next tick sets the task to `ready`.
3. When worker B has a free slot, it claims the task.

Thus, the task starts a short time after 16:00. The tick runs at a regular interval, and a worker
must have a free slot. Do not use a durable wait for work that needs exact timing.

<details>
<summary>Reference: wake latency</summary>

- Each worker calls `tick_v1` once per `maintenanceIntervalMs`. The TypeScript default is 1,000 ms.
  Each tick promotes a bounded batch of due tasks.
- Promotion makes the task eligible. A free worker slot is then needed to claim it.
- Workhorse gives no exact wall-clock guarantee.
- Queue health reports the number of sleeping and overdue waits, and the next durable wake target.

More detail: [Task lifecycle: Maintenance cadence](../architecture/lifecycle.md#maintenance-cadence).

</details>

## Keep checkpoint and wait names stable

A later run finds each finished checkpoint and wait by its name. If a deployment changes a name,
the task does not find the stored result.

**Example.** A deployment changes the checkpoint name `welcome` to `welcome-email` while the order
task waits.

1. At 16:00, worker B calls the new handler.
2. The handler reaches `welcome-email`. Workhorse has no checkpoint with that name.
3. The checkpoint runs its operation, and the customer gets a second welcome email.

Thus, a changed name runs its work again. A changed wait name also starts a new wait. Keep each
name the same in all deployments while a task can use it. To change other parts of a handler
while its tasks wait, read [132-handler-changes.md](132-handler-changes.md).

Workhorse also checks a repeated wait. If a relative wait repeats with a different duration,
Workhorse keeps the first wake time. If an absolute wait repeats with a different time, Workhorse
gives a conflict. The number of waits in one task has a limit.

To read the stored results, call `HandlerContext.getCheckpoint` or `getWait` in a handler. In
operator code, call `Admin.listCheckpoints` or `Admin.listWaits`.

<details>
<summary>Reference: names, conflicts, and inspection</summary>

| Condition                                           | Result                     |
| --------------------------------------------------- | -------------------------- |
| A relative wait repeats with a different duration   | The original target stays. |
| An absolute wait repeats with a different target    | `WaitConflictError`        |
| A name switches between relative and absolute modes | `WaitConflictError`        |
| A task exceeds its bound on open waits              | `WaitLimitExceededError`   |
| A checkpoint name repeats with a different value    | `CheckpointConflictError`  |

For a checkpoint name that repeats with a different input, read "Check the input of a checkpoint".

One task can hold at most 1,000 timer names.

| Reader                         | Scope                                   |
| ------------------------------ | --------------------------------------- |
| `HandlerContext.getCheckpoint` | One checkpoint, from inside a handler   |
| `getWait`                      | One wait, from inside a handler         |
| `Admin.listCheckpoints`        | Retained checkpoints, for operator code |
| `Admin.listWaits`              | Retained waits, for operator code       |

More detail: [Data model: `task_checkpoint`](../architecture/data-model.md#task_checkpoint) and [Data model: `task_wait`](../architecture/data-model.md#task_wait).

</details>

## Check the input of a checkpoint

A checkpoint finds its stored result by name only. If a deployment changes the input of the
operation, a replay returns the result of the old input and gives no error. A handler can give the
input of a checkpoint, so that Workhorse can find this change.

**Example.** The order handler gives the address and the template of the `welcome` email as the
input of the `welcome` checkpoint.

1. At 14:00, worker A runs `welcome` with the template `welcome-v1`. Workhorse stores the result and
   the fingerprint of the input.
2. While the task waits, a deployment changes the template to `welcome-v2`.
3. At 16:00, worker B reaches `welcome` with the template `welcome-v2`. The fingerprint of this
   input does not agree with the stored fingerprint.
4. Workhorse fails the task with `CheckpointInputConflictError`. The operation does not run again.

Thus, a changed input stops the task before it uses a result that does not agree with the new code.
An input fingerprint is a digest of the JSON input. Workhorse stores the fingerprint, not the input.
The check is optional. If the call or the stored checkpoint has no input, Workhorse returns the
stored result and compares nothing. Thus you can add an input to the code of a task that waits now.

```ts
const template = "welcome-v1";
await ctx.checkpoint("welcome", () => mailer.welcome(payload.to, template), {
  input: { to: payload.to, template },
});
```

<details>
<summary>Reference: checkpoint input</summary>

Each SDK gives the input of a checkpoint. The fingerprint function returns the fingerprint
that the call stores.

| SDK        | Call with an input                                                                         | Fingerprint function                            | Stored fingerprint                  |
| ---------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------- | ----------------------------------- |
| TypeScript | `HandlerContext.checkpoint(name, operation, { input })`                                    | `checkpointInputFingerprint(input)`             | `TaskCheckpoint.inputFingerprint`   |
| Rust       | `HandlerContext::checkpoint_with_input(name, &input, op)`                                  | `checkpoint_input_fingerprint(&input)`          | `TaskCheckpoint::input_fingerprint` |
| Ruby       | `HandlerContext#checkpoint(name, input:) { … }`                                            | `Workhorse.checkpoint_input_fingerprint(input)` | `TaskCheckpoint#input_fingerprint`  |
| Python     | `HandlerContext.checkpoint(name, operation, input=…)`                                      | `checkpoint_input_fingerprint(input)`           | `TaskCheckpoint.input_fingerprint`  |
| Go         | `HandlerContext.Checkpoint(name, operation, CheckpointOptions{Input: input})`              | `CheckpointInputFingerprint(input)`             | `TaskCheckpoint.InputFingerprint`   |
| Java       | `HandlerContext.checkpoint(name, type, CheckpointOptions.input(input), operation)`         | `Checkpoints.inputFingerprint(input)`           | `TaskCheckpoint.inputFingerprint()` |
| Kotlin     | `checkpoint<T>(name, CheckpointOptions.input(input)) { … }`                                | `Checkpoints.inputFingerprint(input)`           | `TaskCheckpoint.inputFingerprint()` |
| C#         | `HandlerContext.CheckpointAsync(name, new CheckpointOptions { Input = input }, operation)` | `Checkpoints.InputFingerprint(input)`           | `TaskCheckpoint.InputFingerprint`   |

The fingerprint is the SHA-256 digest of the RFC 8785 canonical JSON of the input, as 64 lowercase
hexadecimal characters. Key order does not change it. Each SDK gives the same digest for the same
input.

In Java and Kotlin, `Checkpoints.inputFingerprint(input)` uses the default codec. The checkpoint uses the worker's codec.
If a custom codec changes the JSON, give the public function a value that reproduces the worker's JSON with the default codec.

In .NET, the checkpoint call encodes the input with the `JsonSerializerOptions` of the worker.
`Checkpoints.InputFingerprint(input, options)` takes the options to use. A serializer naming policy
changes the JSON text, so it changes the fingerprint. If a deployment changes the naming policy of
the worker, a replay of a checkpoint with an input throws `CheckpointInputConflictException`.

Each SDK refuses the same inputs with its error for an invalid argument, and the operation does not
run:

- a value that is not JSON, or a non-finite number;
- a string or a key that is not valid Unicode text;
- a number larger than 2^53 - 1 in magnitude, of any numeric type.

| Stored fingerprint | Fingerprint of the call | Result                                                      |
| ------------------ | ----------------------- | ----------------------------------------------------------- |
| None               | Any, or none            | The stored value returns.                                   |
| Present            | None                    | The stored value returns.                                   |
| Present            | Equal                   | The stored value returns.                                   |
| Present            | Different               | `CheckpointInputConflictError`. The operation does not run. |

Overlapping calls with one name compare their inputs in the same way. The stored fingerprint is
null for a checkpoint without an input.

More detail: [Data model: `task_checkpoint`](../architecture/data-model.md#task_checkpoint), [Schema and SQL protocol: JVM handler context](../architecture/schema-and-protocol.md#jvm-handler-context), [Schema and SQL protocol: Kotlin handler context](../architecture/schema-and-protocol.md#kotlin-handler-context), [Schema and SQL protocol: .NET handler context](../architecture/schema-and-protocol.md#net-handler-context), and [Schema and SQL protocol: .NET values and JSON](../architecture/schema-and-protocol.md#net-values-and-json).

</details>

## Limit checkpoint operations

A task can call a provider several times. A task start limit cannot count those calls. A **permit**
lets the worker start one checkpoint operation after it charges a [named budget](250-rate-limits.md#share-one-bucket-across-queues).
Use permits only in full-tier handlers outside a batch.

**Example.** The provider charges two units to send a welcome email. Give the account a rate
and a burst that covers the cost. Do not use this account budget at enqueue for the same task.

```ts
const name = "welcome";
const idempotencyKey = `${ctx.task.id}:${name}`;
await ctx.checkpoint(name, () => mailer.welcome(payload.to, { idempotencyKey }), {
  input: payload.to,
  permit: { budget: "mail", cost: 2 },
});
```

1. The worker finds no stored result. The budget has too few tokens.
2. Workhorse suspends the task and releases the lease and worker slot. This is a **permit suspension**.
3. After a new claim, the handler restarts in the same attempt and checks the budget again.
4. When PostgreSQL commits the full charge, the worker can call the provider and save the result.
5. A later replay returns the saved result without another charge, even if the rate or cost changed.

In the [checkpoint permit demo](https://demo.workhorse.run/production/tasks?tags=checkpoint-permit),
open a successful `demo.paginated-inventory` task. In **Saved checkpoints**, find the saved pages.
In **Outcome**, compare each page's `nextCursor` with the next page's `cursor`. When the task
resumes, it uses the saved cursor instead of fetching the previous page again. The saved page
keeps the earlier claim's `fence` and `fetchedAt` time.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-checkpoint-permit-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/rate-limits-checkpoint-permit-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/rate-limits-checkpoint-permit-dark.png">
  <img src="../../site/public/diagrams/rate-limits-checkpoint-permit-light.png" width="960" alt="In this run, one attempt reads three pages across three claims. Each permit wait frees the worker slot. The handler reuses saved pages at no cost.">
</picture>

Only the input affects the fingerprint. Without a stored result, the task's own budget causes a
terminal conflict. If the budget is missing, has no rate, or has too small a burst, the retry policy
applies. Workhorse never refunds a charge. A crash before the save can repeat both the charge and
the call. Use the same provider key on replay. A redrive creates a new task ID.

Keep one request per operation. Disable automatic retries in the provider client if each request
needs a charge. A permit controls admission, not HTTP timing or the number of requests in progress.

Different names can run in parallel. If calls with compatible inputs overlap under one name,
the first call decides whether to use a permit. The others share its outcome.
Wait for every checkpoint before the handler returns. In an async handler, await each call.
Workhorse does not support detached callbacks.

Keep the operation independent. Inside it, do not call a checkpoint, suspend the task or start
a child through the handler context. Do not wait for another checkpoint in the same run. A cycle
can prevent the operation from finishing.

If tokens run short, the worker first waits for other permitted operations and their saves.
It continues heartbeats and checks the budget again before it suspends. This drain has no separate
timeout. Cancellation, lease loss, the execution timeout and the task deadline still apply.
The worker does not wait for ordinary checkpoints. A suspension can prevent their saves.

During suspension, the execution timeout pauses but the deadline still applies. Workhorse adds
a random delay to the refill estimate. The wake time reserves no tokens. A new claim must pass all normal limits and
pays the applicable costs again. Other tasks can use the tokens first. Workhorse guarantees no
order or progress under contention.

<details>
<summary>Reference: checkpoint permits and suspension</summary>

- `permit.budget` names a rate budget. `permit.cost` is an integer from 1 through 1,000,000. The default is 1.
- `checkpoint_permit_v1` returns `existing` for a compatible stored result, including JSON null. It charges only on `granted`.
- In TypeScript, `own_budget` gives `CheckpointPermitConflictError`.
- In TypeScript, `missing_budget`, `no_rate` and `over_burst` give `CheckpointPermitConfigurationError`. See the [error names in other SDKs](../parity.md#checkpoint-permits).
- `denied` changes nothing. Only `scheduled` suspends. The wake time is at most 1 hour ahead, even during a longer cooldown. A busy queue can delay the next claim beyond that time.
- `checkpoint_permit_scheduled` and `checkpoint_permit_elapsed` are not timer events. `Admin.listWaits` lists timers only.

More detail: [Checkpoint permits](../architecture/data-model.md#checkpoint-permits), [suspension evidence](../architecture/data-model.md#task_permit_suspension), and [worker behavior](../architecture/lifecycle.md#permit-suspension).

</details>

## Handle a replay conflict

A replay conflict occurs when a replay asks for a different value than the stored value. A retry
of the same handler cannot fix a replay conflict.

**Example.** A deployment changes the order handler while the task waits on `follow-up-window`.

1. At 14:00, the old handler records the `follow-up-window` wait with the time 16:00.
2. A new deployment adds one hour to the follow-up time. The new handler asks for 17:00.
3. At 16:00, the replay reaches `follow-up-window`. The time 17:00 does not agree with the stored
   time.
4. Workhorse fails the task and does not retry it.

Thus, Workhorse fails the task at the first replay conflict. The task keeps its current attempt.
Workhorse records the type of conflict, so an operator can see it. If redaction is set, Workhorse
still hides the error details.

Other errors keep their usual rules. A transient error follows the retry policy of the task. A
refusal at a child limit is an exception: Workhorse fails the task with the limit error and does
not retry it. The replay makes the same child calls, so another attempt gets the same refusal. The
rule applies to a second unnamed join, too many children across named joins, and a join with
results that are too large. A checkpoint value that is too large to store is an
exception too: Workhorse fails the task and does not retry it, because another attempt would run the
operation of the checkpoint again ([checkpoint value limit](030-delivery-guarantees.md#keep-a-checkpoint-value-below-its-limit)). A lost lease keeps its usual
rules. A signal wait that is already pending keeps its usual rules.

<details>
<summary>Reference: conflict classes</summary>

Workhorse fails the task on the first conflict with saved evidence in one of these:

- a checkpoint value;
- a checkpoint input fingerprint;
- a timer target;
- a child request;
- a child set;
- a human-decision context.

The terminal classes are `CheckpointConflictError`, `CheckpointInputConflictError`,
`WaitConflictError`, `ChildConflictError`, and `HumanWaitConflictError`. `ChildConflictError`
includes a changed child set. A checkpoint call raises
`CheckpointInputConflictError` only when the call gives an input.

The worker settles the conflict through `fail_v2` with `p_retry_delay_ms = -1`. The failure keeps
the current attempt. The worker settles an oversized checkpoint value in the same way:
`CheckpointValueSizeLimitError` in TypeScript, Python, Go, and Ruby, `Error::CheckpointValueSizeLimit`
in Rust, and `CheckpointValueSizeLimitException` in the JVM and .NET. The worker also settles each
child limit error and each child result limit error in the same way:

| Refusal                                                           | Error                                                                                                      |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A second unnamed child or set, or more than 100 children in total | `ChildLimitExceededError`, `Error::LimitExceeded`, `LimitExceededError`, or `LimitExceededException`       |
| Joined child results above the result limit of the task           | `ChildResultLimitExceededError`, `Error::ChildResultLimitExceeded`, or `ChildResultLimitExceededException` |

Operator reads show the conflict class. Redaction records `RedactedTaskError`.

Transient failures, lease loss, and already-waiting signal refusals keep their existing settlement
behavior.

More detail: [Task lifecycle: Durable timer suspension](../architecture/lifecycle.md#durable-timer-suspension), [Schema and protocol: Durable replay conflicts](../architecture/schema-and-protocol.md#durable-replay-conflicts), and [Schema and protocol: Oversized checkpoint values](../architecture/schema-and-protocol.md#oversized-checkpoint-values).

</details>

## Wait for an external result

A timer wait ends when its time comes. A signal wait or a human wait ends when another actor gives
a JSON value. A signal wait gets its value from an application. A human wait gets its value from an
operator decision.

**Example.** The order handler waits for an event from a provider and then for an operator review.

1. The handler calls `ctx.waitForSignal("provider-event")`. Workhorse records the wait and releases
   the lease. No worker holds the task.
2. Later, the application receives a webhook from the provider and calls `Queue.sendSignal`.
   Workhorse stores the payload and sets the task to `ready`.
3. A worker calls the handler from the first line. The signal wait returns the payload. The handler
   calls `ctx.waitForHuman("operator-review", …)`, and the task waits again.
4. An operator decides. An authenticated operator tool calls `Queue.completeHumanWait`.
5. Workhorse calls the handler again, and each wait returns its stored value.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/external-waits-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/external-waits-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/external-waits-dark.png">
  <img src="../../site/public/diagrams/external-waits-light.png" width="960" alt="Each external wait releases the worker, and a value from the application or an operator makes the task ready again">
</picture>

Thus, each external wait releases the worker until a value arrives. Workhorse keeps each delivery,
and each delivery is idempotent. A network retry cannot resume the task two times. Read
[135-signals.md](135-signals.md) and [145-human-decisions.md](145-human-decisions.md) for the
timeout and authorization rules.

```ts
const event = await ctx.waitForSignal<{ id: string }>("provider-event");
const review = await ctx.waitForHuman("operator-review", { eventId: event.id });
```

<details>
<summary>Reference: external results</summary>

| Wait       | Handler call                      | Delivery                  |
| ---------- | --------------------------------- | ------------------------- |
| Signal     | `ctx.waitForSignal(name)`         | `Queue.sendSignal`        |
| Human wait | `ctx.waitForHuman(name, context)` | `Queue.completeHumanWait` |

- Each call stores a named boundary before the worker releases its lease.
- Each delivery is idempotent, and Workhorse retains it.
- A delivery or an expired timer settles the wait. The handler then restarts from the top.

More detail: [Task lifecycle: Durable timer suspension](../architecture/lifecycle.md#durable-timer-suspension).

</details>

## Start with a short history

Each replay of a long task can read more checkpoints. A continuation ends the current task and
starts a new task with only the input that the handler supplies.

**Example.** The order handler checks the items in a large order one page at a time.

1. The handler finishes a page and calls for a continuation with the order ID and the next cursor.
2. Workhorse completes the task and creates the next task in one transaction.
3. The worker loses the reply. A retry of the same write returns the same task ID.

Use a continuation only for an independent full-tier task. A retained parent or child link prevents it, even after a join.
Each new task starts its own attempt budget. Its next claim pays the named budget cost again.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/continue-as-new-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/continue-as-new-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/continue-as-new-dark.png">
  <img src="../../site/public/diagrams/continue-as-new-light.png" width="800" alt="A wait keeps the task and its checkpoints. Continue as new commits a new task and the success of the source together.">
</picture>

Make this call last. Do not catch the signal that stops the handler. Give the new task everything
it needs. It has no earlier checkpoints. Keep a deadline on the first task to limit the total
time. If the caller must read the final result from the first task, use a wait instead.

Receive the expected inbox signals first. An unassigned signal prevents continuation. Do not
retry a send on the new task. It has its own keys and can accept the same signal again.

In the 1.5 preview, a [compensation](115-compensation.md) source or cleanup task cannot continue as new.
Finish each [checkpoint retry](112-checkpoint-retries.md) and decide each [task update](137-task-updates.md) before continuation.
The next task has no published state, receipts or checkpoint retry counts.

<details>
<summary>Reference: continuation</summary>

Workhorse refuses continuation for a task with a payload contract, a type policy, a retained enqueue key or a schedule occurrence.
It also refuses either end of a dependency or child link, a group member or callback, and a signal or human wait.
Finish each checkpoint operation first. A permit does not transfer to the next generation.

1. Only a single full-tier handler can continue. In TypeScript, call
   `await ctx.continueAsNew({ orderId, cursor: nextCursor })`.
2. The source succeeds with JSON null. Each new task has its own ID. It keeps the task type,
   handler version, if any, and deadline. Keep a matching worker until the last task finishes.
3. Stop after at most 100 continuations. To cancel the run, use `workhorse.cancel_continuation_v1`
   with the root ID. A cancellation by task ID stops only that task.

Read retained generations with `workhorse.continuation_lineage_v1(id)`. Search events for `continued_as_new` to find the next ID.
Use SQL for the lineage read and for cancellation of the whole run.
Neither the CLI nor the dashboard offers these operations.

| SDK             | Last call in the handler                                               |
| --------------- | ---------------------------------------------------------------------- |
| TypeScript      | `await ctx.continueAsNew(payload)`                                     |
| Python          | `ctx.continue_as_new(payload)` or `await ctx.continue_as_new(payload)` |
| Go              | `return nil, ctx.ContinueAsNew(payload)`                               |
| Rust            | `ctx.continue_as_new(&payload).await?`                                 |
| Ruby            | `ctx.continue_as_new(payload)`                                         |
| Java and Kotlin | `ctx.continueAsNew(payload)`                                           |
| C#              | `await ctx.ContinueAsNewAsync(payload)`                                |

More detail: [Task lifecycle: Bounded continuation](../architecture/lifecycle.md#bounded-continuation).

</details>

## Next

- [030-delivery-guarantees.md](030-delivery-guarantees.md) — keep finished work with checkpoints
- [140-deadlines-and-timeouts.md](140-deadlines-and-timeouts.md) — learn why a wait does not use
  the time budget
- [110-retries.md](110-retries.md) — learn how a wait differs from a retry

---

Exact wait semantics, limits, and replay rules:
[`architecture/lifecycle.md`](../architecture/lifecycle.md#durable-timer-suspension).
