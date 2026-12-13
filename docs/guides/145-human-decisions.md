# How do I pause for a human decision?

<!-- scenario-names: acct-19, rev-4, rev-5, account-review -->

Some tasks must stop until a person examines the context and makes a decision. A human wait is a
named durable wait that ends when a person gives a JSON result. Workhorse stores the context of the
decision and releases the worker lease. The dashboard shows the decision to operators.

Open a [human decision in the demo](https://demo.workhorse.run/production/tasks?type=demo.human-decision).
In **Task history**, look for **Human wait created**. If an operator answered, look for **Human wait completed**.

## Wait for a human decision

**Example.** A task activates account `acct-19`, but only after a person approves it. The handler
gives the decision the name `account-review`. It stores the context that an operator needs.

1. At 0 s, worker A claims the task. The handler calls `ctx.waitForHuman("account-review", …)`.
   Workhorse stores the decision and its context, and removes worker A as the owner. No worker can
   claim the task, and worker A's slot is free.
2. At 40 min, an operator reads the context and approves the account. Workhorse stores the result
   `{ "approved": true }`, sets the task to `ready`, and tells the workers.
3. Soon after, worker B claims the task and calls the handler from the first line. The handler
   calls `ctx.waitForHuman("account-review", …)` again, with the same context. Now the call returns
   the stored result at once, and the handler activates the account.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/human-decisions-wait-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/human-decisions-wait-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/human-decisions-wait-dark.png">
  <img src="../../site/public/diagrams/human-decisions-wait-light.png" width="960" alt="A human wait frees the worker until a person decides">
</picture>

```ts
const review = await ctx.waitForHuman<{ accountId: string; prompt: string }, { approved: boolean }>(
  "account-review",
  { accountId, prompt: "Approve this account?" },
);

if (review.approved) await activateAccount(accountId);
```

Thus, `HandlerContext.waitForHuman` stops the task until a person decides. The wait does not use an
attempt. The claim of worker B has a new [fence token](020-leases-and-fences.md), but it continues
the same attempt.

Workhorse calls the handler again from its first line, because it does not restore a call stack.
The code before the wait runs again. Put each earlier effect in a
[checkpoint](030-delivery-guarantees.md), or make it idempotent.

The replay must give the same context. If a deployment changes the prompt text between steps 1
and 3, the replay does not agree with the stored context. Then Workhorse fails the task and does
not retry it. The [durable waits guide](130-durable-waits.md) explains this rule for each
replay conflict.

Go handlers call `HandlerContext.WaitForHuman` with the same name and a JSON context. To give the
decision a shorter lifetime, pass `ExternalWaitOptions`.

<details>
<summary>Reference: declaring a human wait</summary>

| SDK        | Handler call                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------- |
| TypeScript | `HandlerContext.waitForHuman(name, context, { timeoutMs })`                                          |
| Python     | `wait_for_human(name, context, *, timeout_ms=None)`                                                  |
| Go         | `HandlerContext.WaitForHuman(name, context, ...ExternalWaitOptions)`                                 |
| Rust       | `wait_for_human(name, context, timeout)`, with `Some(duration)` or `None`                            |
| Ruby       | `wait_for_human(name, context, timeout:)`, with `timeout:` in seconds                                |
| Java       | `HandlerContext.waitForHuman(name, context, type, timeout)`, with a `Duration` or `null`             |
| Kotlin     | `waitForHuman<T>(name, context, timeout)`, with a `Duration` or `null`                               |
| C#         | `HandlerContext.WaitForHumanAsync<TContext, T>(name, context, timeout)`, with a `TimeSpan` or `null` |

| Limit                               | Value                                              |
| ----------------------------------- | -------------------------------------------------- |
| `MAX_EXTERNAL_WAIT_NAME_CHARACTERS` | 200 characters. No leading or trailing whitespace. |
| `MAX_EXTERNAL_WAIT_VALUE_BYTES`     | Context: 65,536 bytes of canonical JSONB text      |
| `MAX_EXTERNAL_WAITS_PER_TASK`       | 1,000 human decisions per task                     |

**`wait_for_human_v1` results**

| Status            | Meaning                                                                                          | TypeScript and Go result       |
| ----------------- | ------------------------------------------------------------------------------------------------ | ------------------------------ |
| `waiting`         | Stores the context and parks the task. Appends `human_wait_created`.                             | The handler suspends.          |
| `completed`       | The decision has a result and the context is equal. Appends `human_wait_replayed`.               | Returns the stored result.     |
| `already_waiting` | The same decision is already pending with the same context.                                      | `HumanWaitAlreadyWaitingError` |
| `conflict`        | The stored context differs from the replayed one.                                                | `HumanWaitConflictError`       |
| `stale`           | The lease, fence, deadline, or execution timeout no longer holds, or cancellation was requested. | `HumanWaitLeaseLostError`      |
| `limit_exceeded`  | The task already holds the maximum number of human decisions.                                    | `HumanWaitLimitExceededError`  |

- The wait keeps the logical attempt open and does not increment `current_attempt`.
- `HumanWaitConflictError` fails the task without a retry and keeps the current attempt.
- A [fast-tier queue](305-fast-tier.md) rejects human waits with `FastTierUnsupportedError`.

More detail: [Data model: Declaring a human wait](../architecture/data-model.md#declaring-a-human-wait), [Schema and SQL protocol: JVM handler context](../architecture/schema-and-protocol.md#jvm-handler-context), [Schema and SQL protocol: Kotlin handler context](../architecture/schema-and-protocol.md#kotlin-handler-context), and [Schema and SQL protocol: .NET handler context](../architecture/schema-and-protocol.md#net-handler-context).

</details>

## Approve a decision from the dashboard

The `Waiting` task list of the dashboard shows each pending decision. A quick action lets an
operator give a stored result from the task menu. The handler puts the quick action in the context
as a `dashboard.quickAction` object.

**Example.** The context of `acct-19` has a quick action with the `label` `"Approve"` and the
`result` `{ "approved": true }`.

1. The operator opens the `Waiting` list and finds the task for `acct-19`.
2. The task menu shows **Approve**. The operator selects it.
3. The dashboard shows the stored result `{ "approved": true }` and asks the operator to confirm.
4. The operator confirms, and the dashboard server completes the decision. The server records the
   audit actor of the host, not an actor from the browser.

Thus, the operator gives only the result that the handler stored. If the host names the signed-in
operator, the record shows that operator.
[370-dashboard-authentication.md](370-dashboard-authentication.md) explains which actor each host
records.

The quick action is optional. If the context has no valid `dashboard.quickAction`, the menu action
stays disabled. The dashboard does not make a result for a decision. For example, it does not
send `{ "approved": true }` to a decision that has no quick action.

The `Waiting` filter shows open signal waits and human decisions. The `Blocked` filter shows tasks
that wait for dependencies or child tasks. An operator cannot resume a blocked task with a
decision.

<details>
<summary>Reference: dashboard quick action</summary>

- The dashboard reads `context.dashboard.quickAction` with a string `label` and a JSON `result`.
- It renders `label` in the task-row menu. It submits `result` only after confirmation.
- A missing or malformed object leaves the menu action disabled.
- `DashboardTasksPage.canCompleteHumanWait` reports whether the operator may complete decisions.
- The dashboard derives `requestedBy` from the host's audit actor: the authenticated principal, or
  the configured audit actor when the host authorized without one.
- `/tasks?filter=waiting` marks both signal and human-decision waits.

More detail: [Data model: Dashboard quick action](../architecture/data-model.md#dashboard-quick-action).

</details>

## List pending decisions in a custom tool

One quick action cannot give every result. For example, a reviewer can reject the account and
give a reason. For this result, your team can make a custom operator tool.

**Example.** The custom tool shows each decision that waits for an answer.

1. At 0 s, the task starts to wait on `account-review`.
2. At 30 min, the tool calls `Admin.listHumanWaits`. The first page holds the oldest pending
   decisions.
3. The row for `acct-19` holds its stored context, with the prompt, and its deadline.
4. The page also returns `nextCursor`. The tool gives it to the next call. The tool reads pages
   until it has each pending decision.

Thus, the list shows only the decisions that need an answer. A completed decision does not appear
in the list. The dashboard reads the same data, page by page.

<details>
<summary>Reference: listing human waits</summary>

`Admin.listHumanWaits({ limit, cursor })` returns a `HumanWaitPage`.

| Field        | Rule                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------- |
| `limit`      | 1 to 1,000 (`MAX_EXTERNAL_WAIT_LIST_SIZE`). Default 100.                                    |
| Order        | Ascending `createdAt`, then `taskId`, then `name`.                                          |
| `HumanWait`  | `taskId`, `queue`, `taskType`, `name`, `attempt`, `createdAt`, `deadlineAt`, and `context`. |
| `nextCursor` | `{ createdAt, taskId, name }` when another page exists, otherwise null.                     |

`dashboard_human_wait_v1` owns the SQL projection. It lists a decision only while it has no
completion and its task still waits on it.

More detail: [Data model: Listing and events](../architecture/data-model.md#listing-and-events) and [Data model: Listing signal waits](../architecture/data-model.md#listing-signal-waits).

</details>

## Complete a decision from an application

The custom tool completes a decision with `Queue.completeHumanWait`. Workhorse accepts only the
first result.

**Example.** Two reviewers use the tool on `acct-19` at almost the same time.

1. At 40 min, reviewer Dana approves. The tool calls `Queue.completeHumanWait` with the task, the
   name `account-review`, and the result `{ "approved": true }`. It gives the idempotency key
   `rev-4` and Dana as `requestedBy`. Workhorse accepts the result and resumes the task.
2. At 40 min + 3 s, the tool of Dana sends the same request again after a network error. Workhorse
   returns `duplicate` with the stored result. The task does not resume again.
3. At 41 min, reviewer Lee rejects with the key `rev-5`. Workhorse returns `already_completed` with
   the result and the actor of Dana. The answer of Lee does not change the audit record.

Thus, the first accepted completion resumes the task. The response gives the accepted decision as
`payload`, as `Queue.sendSignal` does. Human decisions still have their own completion method and
authorization path. If a request uses a stored key with a different result or actor, Workhorse
refuses it with a conflict error.

The application must check authorization before it calls `Queue.completeHumanWait`. `requestedBy`
records who completed the decision. It does not give permission.

Go applications use `Queue.CompleteHumanWait` with `ExternalWaitDelivery`. Rust applications call
`Queue::complete_human_wait` with `DeliveryOptions`. Ruby applications call
`Queue#complete_human_wait` with `idempotency_key:` and `requested_by:`. Java applications call
`Queue.completeHumanWait(taskId, name, result, idempotencyKey, requestedBy)`, and Kotlin
applications call `completeHumanWaitSuspend`. C# applications call
`Queue.CompleteHumanWaitAsync(taskId, name, result, idempotencyKey, requestedBy)`. Each result
holds the accepted decision and the actor. If a changed request uses a stored key, the call returns a typed
conflict error.

<details>
<summary>Reference: completion request and statuses</summary>

**Request.** `Queue.completeHumanWait(taskId, name, result, { idempotencyKey, requestedBy })`.
Python uses `Queue.complete_human_wait(task_id, name, result, *, idempotency_key, requested_by)`.

| Bound                                     | Limit                                        |
| ----------------------------------------- | -------------------------------------------- |
| `MAX_EXTERNAL_WAIT_VALUE_BYTES`           | Result: 65,536 bytes of canonical JSONB text |
| `MAX_EXTERNAL_WAIT_IDEMPOTENCY_KEY_BYTES` | Key: 1 to 512 UTF-8 bytes                    |
| `MAX_EXTERNAL_WAIT_ACTOR_CHARACTERS`      | `requestedBy`: 1 to 200 characters           |

**`complete_human_wait_v1` statuses**

| Status              | When                                                          | Dispatch state      |
| ------------------- | ------------------------------------------------------------- | ------------------- |
| `completed`         | The decision is pending and owns the parked task.             | Task becomes ready. |
| `duplicate`         | Same key, same result and actor as the stored completion.     | Unchanged.          |
| `already_completed` | Another key, after a completion was accepted.                 | Unchanged.          |
| `not_waiting`       | No decision with this name exists yet.                        | Unchanged.          |
| `stale`             | The decision no longer owns the task, or its deadline passed. | Unchanged.          |
| `not_found`         | No task has this identity.                                    | Unchanged.          |

A same-key request with a changed result or actor raises `HumanWaitIdempotencyConflictError`. C#
throws `HumanWaitIdempotencyConflictException`.

`HumanWaitCompletionResult` has `status`, `taskId`, `name`, `payload`, `completedAt`, and
`completedBy`.

- PostgreSQL keeps only the SHA-256 key hash, a request fingerprint, the first result, the actor,
  and the completion time.
- `human_wait_completed` and `human_wait_rejected` events hold value-free lifecycle evidence.

More detail: [Data model: Completing a human wait](../architecture/data-model.md#completing-a-human-wait), [Schema and SQL protocol: JVM queue](../architecture/schema-and-protocol.md#jvm-queue), [Schema and SQL protocol: Kotlin module](../architecture/schema-and-protocol.md#kotlin-module), and [Schema and SQL protocol: .NET queue](../architecture/schema-and-protocol.md#net-queue).

</details>

## Close a decision that nobody answers

A human wait does not continue for all time. If nobody decides, the wait ends and the task fails.

**Example.** The handler gives the `account-review` decision a lifetime of one day with
`timeoutMs`.

1. At 0 s, the task starts to wait on `account-review`. The wait ends at 1 day.
2. At 1 day, no operator has answered.
3. Soon after, a regular maintenance pass fails the task with a deadline error. Workhorse starts no
   other attempt, because a replay cannot continue without a result.
4. At 1 day + 2 h, an operator tries to approve. Workhorse returns `stale` and does not change the
   failed task.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/human-decisions-ends-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/human-decisions-ends-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/human-decisions-ends-dark.png">
  <img src="../../site/public/diagrams/human-decisions-ends-light.png" width="960" alt="A result resumes a pending decision, and a time limit or a cancellation ends it">
</picture>

Thus, an unanswered decision ends at its time limit. If the handler gives no `timeoutMs`, Workhorse
uses its longest supported wait. If the task [deadline](140-deadlines-and-timeouts.md) is earlier,
the deadline ends the wait. Choose a `timeoutMs` that your operators can meet. With the default, a
decision can stay open after it is no longer important.

Python handlers give `timeout_ms` for the same limit. Rust handlers give `Some(duration)` as the
timeout. Ruby handlers give `timeout:` as a number of seconds. Java and Kotlin handlers give a
`java.time.Duration`, or `null` for the longest wait. C# handlers give a `TimeSpan`, or `null` for
the longest wait.

[Cancellation](120-cancellation.md) also ends the decision, and a late completion returns `stale`.
The decision record stays as long as its task, under the [retention](330-retention.md) rules.

<details>
<summary>Reference: timeout, cancellation, and retention</summary>

| Value       | Rule                                                     |
| ----------- | -------------------------------------------------------- |
| `timeoutMs` | Optional. An integer from 1 to 604,800,000 ms (7 days).  |
| Default     | `MAX_EXTERNAL_WAIT_TIMEOUT_MS`, 604,800,000 ms (7 days). |

- `wait_for_human_v1` computes the boundary as signal waits do: the earlier of the task deadline
  and the declaration time plus the timeout.
- `dashboard_human_wait_v1.deadline_at` exposes that effective boundary.
- On expiry the task fails with `DeadlineExceeded` and never resumes without a result.
- Cancellation and deadline failure read `task_human_wait` first. They keep the original attempt,
  fence, worker, and claim time.
- A completion after either returns `stale` and appends `human_wait_rejected`. It cannot overwrite
  the stored decision or the terminal outcome.
- Decision rows have no retention window of their own. They are removed only with the parent `task`.

More detail: [Data model: Timeout, cancellation, and retention](../architecture/data-model.md#timeout-cancellation-and-retention) and [Data model: Timeout and deadline](../architecture/data-model.md#timeout-and-deadline).

</details>

## Next

- [135-signals.md](135-signals.md) — wait for an external event that an application owns
- [030-delivery-guarantees.md](030-delivery-guarantees.md) — make the code that runs again safe
- [120-cancellation.md](120-cancellation.md) — end a task that must not wait longer

---

Exact human wait bounds, statuses, and SQL transitions:
[`architecture/lifecycle.md`](../architecture/lifecycle.md#human-decision-suspension).
