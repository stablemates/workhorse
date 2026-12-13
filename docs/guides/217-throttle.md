# How do I limit duplicate work during a busy window?

<!-- scenario-names: acct-7 -->

Many requests can ask for the same summary email. Keyed throttle accepts the first request for a
key. Each equivalent request returns the same task until the window closes. Throttle limits which
requests create tasks, not when workers start them. [Compare enqueue and start limits](235-choosing-limits.md).

Open a [throttled task in the demo](https://demo.workhorse.run/production/tasks?type=demo.keyed-throttle&tags=recurring).
Under **Throttle**, **Submissions** shows how many repeat requests returned the same task.

## Accept one task in each window

**Example.** Your app sends each account a summary email of recent changes. Each change in account
`acct-7` sends a request for a summary. Each request uses the key `acct-7` and a window of 10 min.

1. At 0 min, the first change arrives. Workhorse creates a task, and the window ends at 10 min. The
   outcome is `accepted`. The task is ready immediately.
2. At 2 min, a second change arrives. The window is open, so Workhorse creates no task. The outcome
   is `coalesced`, with the same `taskId`.
3. At 3 min, a worker sends the summary, and the task succeeds.
4. At 7 min, a third change arrives. The window is still open, so the outcome is `coalesced`. The
   end of the task does not close the window.
5. At 12 min, a fourth change arrives. The window closed at 10 min, so Workhorse creates a new task
   with a new `taskId`. Its window ends at 22 min.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/throttle-window-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/throttle-window-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/throttle-window-dark.png">
  <img src="../../site/public/diagrams/throttle-window-light.png" width="960" alt="Throttle accepts one task in each window">
</picture>

Four requests make two summaries, one in each window. Each `coalesced` result has the `taskId` of
the task that opened the window.

To use throttle, give a `throttle` key and a window when you enqueue the task.

```ts
const result = await queue.enqueueWithResult(
  "email.digest",
  { accountId },
  {
    throttle: {
      key: accountId,
      scope: "digest",
      windowMs: digestWindowMs,
    },
  },
);
```

If two app servers send a request with the same key at the same time, PostgreSQL runs the requests
one at a time. If the requests are equivalent, both requests get the same `taskId`.

Throttle is different from [debounce](215-debounce.md). Debounce waits until the requests stop, and
then it runs the latest request. Throttle accepts the first request and returns the same task for
the equivalent requests that follow. The run time of the request still sets when the task can
start.

<details>
<summary>Reference: options and results</summary>

**`EnqueueOptions.throttle`**

| Field      | Rule                                                        |
| ---------- | ----------------------------------------------------------- |
| `key`      | Required. 1 to 512 UTF-8 bytes.                             |
| `scope`    | Optional. 1 to 256 UTF-8 bytes. The default is `"default"`. |
| `windowMs` | Required. An integer from 1 to 31,536,000,000 (365 days).   |

**Window.** PostgreSQL sets the end of the window to `clock_timestamp() + windowMs` at acceptance.

**Results.** `enqueueWithResult` returns `{ taskId, outcome }`.

| `outcome`   | When                                                                         |
| ----------- | ---------------------------------------------------------------------------- |
| `accepted`  | The key has no open window. Workhorse creates a task and opens a window.     |
| `coalesced` | The window is open and the request is equivalent. Workhorse creates no task. |

A `coalesced` request:

- creates no task, runtime row, ready sequence, or notification;
- appends one `throttled` event to the kept task, unless that task is on the fast tier;
- emits a `workhorse.task.throttled` debug log;
- increments `workhorse.tasks.enqueue.outcomes`.

**Concurrency.** `enqueue_throttle_v1` takes a transaction advisory lock on the scope and key.
Concurrent requests for one key run one at a time.

**Storage.** PostgreSQL stores a hash of the key. It does not store the raw key. Events record the
scope, the first 12 hexadecimal characters of the key digest, the key length, the window, and its
end.

More detail: [Task lifecycle: Keyed throttle](../architecture/lifecycle.md#keyed-throttle).

</details>

## Send an equivalent request for each repeat

Each repeat in a window must ask for the same work as the first request. If a repeat asks for
different work, Workhorse rejects it.

**Example.** A change in `acct-7` asks for an urgent summary.

1. At 0 min, the first request creates the task with the default priority.
2. At 2 min, a second request asks for the same summary with a higher priority.
3. Workhorse compares the second request with the first request. The priorities are different.
4. Workhorse raises a conflict error. The task does not change, and Workhorse does not create a
   second task.

Workhorse cannot put the second request into the first task, because it would ignore the priority
that the caller asked for. A repeat must have the same payload, queue, task type, priority,
schedule, retry policy, and window. A throttled request can set `runAt`, and Workhorse compares the
run time too.

The state of the task does not matter. A repeat returns the same task while the task waits, while it
runs, and after it ends.

<details>
<summary>Reference: equivalence</summary>

A change to any of these before the window closes raises `EnqueueIdempotencyConflictError`:

- payload, queue, or type;
- priority;
- scheduling (`runAt`);
- retry policy or attempt budget;
- contract version or tags;
- deadline or execution timeout;
- concurrency key or budget;
- payload and result size limits, or sensitive keys;
- `windowMs`.

In C#, the error is `EnqueueIdempotencyConflictException`.

The task state does not matter. A request is `coalesced` while the kept task is `ready`,
`scheduled`, `active`, or finished. Throttle controls acceptance, not execution.

More detail: [Task lifecycle: Repeat before expiry](../architecture/lifecycle.md#repeat-before-expiry) and [Schema and SQL protocol: .NET errors](../architecture/schema-and-protocol.md#net-errors).

</details>

## See the coalesced requests in the dashboard

The dashboard shows the throttle data on the task that Workhorse kept. The task drawer shows the
scope, a key digest, the window, and the number of requests that returned the task. The dashboard
does not show the raw key.

<details>
<summary>Reference: dashboard evidence</summary>

- `TaskEnqueueSection` shows one accepted mode: Idempotency, Debounce, or Throttle.
- `coalescingEvidenceFor` reads `scope`, `key_digest`, `key_length`, `window_ms`, and `expires_at`
  from `details.throttle` on `enqueued` and `throttled` events.
- Throttle keeps its initial window when that event is still available.
- The section counts `throttled` events.
- The section does not read `key_preview` or a raw key.

More detail: [Dashboard: Enqueue mode section](../architecture/dashboard.md#enqueue-mode-section).

</details>

## Use one keyed mode in each request

A keyed mode is enqueue idempotency, debounce, or throttle. One request cannot use throttle with
[enqueue idempotency](210-enqueue-idempotency.md) or with [debounce](215-debounce.md). If a request
sets two keyed modes, the SDK rejects it. Workhorse creates no task.

Each keyed mode gives a repeated key a different meaning. Thus, a key that one mode holds cannot
change to another mode before its window ends.

A throttled task also cannot set `dependencies` or the deprecated `prerequisiteTaskId`. If the task
must wait for other work, use a regular [dependent task](160-task-dependencies.md).

<details>
<summary>Reference: options that cannot be combined with throttle</summary>

A request with `throttle` cannot also set:

- `idempotency`;
- `debounce`;
- `prerequisiteTaskId`;
- `dependencies`.

The SDK and `enqueue_throttle_v1` reject these combinations. If idempotency or debounce holds the
key and its window is open, `enqueue_throttle_v1` raises an error. A fast-tier queue accepts
throttle, but a coalesced request on a fast-tier task writes no `throttled` event.

More detail: [Task lifecycle: Keyed throttle](../architecture/lifecycle.md#keyed-throttle).

</details>

## Release a key before its window ends

Usually, a key is free again when its window closes. An operator can release a key earlier.

**Example.** An operator purges the queue before a worker sends the summary for `acct-7`.

1. At 0 min, the first change creates a task. The outcome is `accepted`, and the window ends at
   10 min.
2. At 1 min, an operator purges the queue. The purge deletes the pending task and its key.
3. At 2 min, the next change arrives. No task holds the key, so Workhorse creates a new task with a
   new `taskId`.

A queue purge releases the key of each pending task that it deletes. Thus, the next request with
that key creates a new task. A task that the purge cancels, because a task in another queue waits
for it, keeps its key, as after a cancel.

<details>
<summary>Reference: fresh acceptance</summary>

- After the window ends, a request is `accepted` as a new task, even if the old key record is still
  stored.
- A queue purge removes the binding of a pending task. The next request is `accepted`.
- A task that the purge cancels keeps its binding, as after a cancel.

More detail: [Task lifecycle: Fresh acceptance after expiry](../architecture/lifecycle.md#fresh-acceptance-after-expiry).

</details>

## Next

- [210-enqueue-idempotency.md](210-enqueue-idempotency.md) — return the same task for a repeated
  request
- [215-debounce.md](215-debounce.md) — replace a pending task while updates continue to arrive
- [250-rate-limits.md](250-rate-limits.md) — control how quickly accepted tasks start

---

Exact SQL functions, limits, outcomes, and lifecycle rules:
[`architecture/lifecycle.md`](../architecture/lifecycle.md#keyed-throttle).
