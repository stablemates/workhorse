# How do I stop a repeated request from enqueueing a second task?

Sometimes your application sends the same enqueue request two times. For example, a user clicks a
button two times, or a webhook provider sends the same event again. Enqueue idempotency makes sure
that Workhorse creates only one task for these requests. The second request gets the task that the
first request created.

## Prevent a duplicate task

**Example.** Invoice `7781` is ready for capture. The user clicks "Pay" two times, so your API
endpoint runs two times.

1. The first request enqueues `invoice.capture` with the key `capture:7781` in the scope
   `invoice-capture`.
2. Workhorse creates the task and binds the key to it.
3. The second request arrives with the same key and the same data.
4. Workhorse finds the key. It creates nothing and returns the same `taskId`.

To use enqueue idempotency, give an `idempotency` key when you enqueue a task.

```ts
const taskId = await queue.enqueue(
  "invoice.capture",
  { invoiceId },
  {
    queue: "billing",
    idempotency: { key: `capture:${invoiceId}`, scope: "invoice-capture" },
  },
);
```

To choose a key, use the identity of the operation that must occur one time. For example, use the
invoice number or the webhook delivery ID. Do not use a timestamp or a random value. These values
are different for each request, so Workhorse cannot find a duplicate.

If two app servers send the same request at the same time, PostgreSQL lets one request bind the
key. The other request waits, and then it gets the same task.

<details>
<summary>Reference: options and replay</summary>

**`EnqueueOptions.idempotency`**

| Field   | Rule                                                                                           |
| ------- | ---------------------------------------------------------------------------------------------- |
| `key`   | Required. 1 to 512 UTF-8 bytes.                                                                |
| `scope` | Optional. 1 to 256 UTF-8 bytes. The default is `"default"`.                                    |
| `ttlMs` | Optional. An integer from 1 to 31,536,000,000 (365 days). Default 24 h. 0 selects the default. |

A request with `idempotency` cannot also set `debounce` or `throttle`.

**Binding.** The relation `enqueue_idempotency` has the primary key
`(idempotency_scope, idempotency_key_hash)`. Concurrent requests for one scope and key therefore
run one at a time.

**Replay.** An exact replay returns the bound task ID before any task, dependency, event, runtime,
FIFO-sequence, or notification side effect. It appends no event.

**No key.** A request without `idempotency` skips the relation and always creates a task.

More detail: [Data model: Fingerprint and replay](../architecture/data-model.md#fingerprint-and-replay) and [Data model: Key and limits](../architecture/data-model.md#key-and-limits).

</details>

## Keep the keys of different features apart

A key is unique in its scope. If you do not give a scope, Workhorse uses the scope `default`. Thus,
two features that use the same key in the scope `default` can collide.

To prevent this, give each feature its own `scope`. Use the scope `default` only if each key
already contains the name of its feature.

<details>
<summary>Reference: scope and key hash</summary>

- The default scope is `"default"`.
- `idempotency_key_hash` is the full SHA-256 of the scope and key ownership input.
- Debounce and throttle keys share the same relation and the same scopes. A key in use by one mode
  is not free for another. The keyed modes are mutually exclusive on one request.

More detail: [Data model: Key and limits](../architecture/data-model.md#key-and-limits).

</details>

## Find out if a request was a duplicate

`Queue.enqueue` returns only the task ID. To find out if Workhorse created a new task, use
`Queue.enqueueWithResult`. Its `outcome` is `accepted` for a new task and `replayed` for a duplicate
request. The other outcomes are for [debounce](215-debounce.md) and [throttle](217-throttle.md).

```ts
const result = await queue.enqueueWithResult(
  "invoice.capture",
  { invoiceId },
  { idempotency: { key, scope: "invoice-capture" } },
);
```

<details>
<summary>Reference: enqueue outcomes</summary>

`enqueueWithResult` returns an `EnqueueResult`: `{ taskId, outcome }`, where `outcome` is an
`EnqueueOutcome`. A `non_replaceable` result also has a `reason`.

| `outcome`         | Mode        | Meaning                                                 |
| ----------------- | ----------- | ------------------------------------------------------- |
| `accepted`        | Any         | PostgreSQL created a new task.                          |
| `replayed`        | Idempotency | The key found an equivalent retained request.           |
| `replaced`        | Debounce    | PostgreSQL updated a pending task.                      |
| `non_replaceable` | Debounce    | PostgreSQL kept a task that could not accept an update. |
| `coalesced`       | Throttle    | PostgreSQL reused the task for its active window.       |

A `non_replaceable` result's `reason` is `incompatible_key_mode`, `not_pending`, or
`window_elapsed_pending`.

`Queue.enqueueManyWithResults` returns one result per request. `Queue.enqueue` and
`Queue.enqueueMany` return only the task IDs.

More detail: [Task lifecycle: Enqueue results](../architecture/lifecycle.md#enqueue-results).

</details>

## Set how long a key stays active

Each key has a time limit. `ttlMs` sets this limit.

**Example.** The key `capture:7781` has the default time limit of one day.

1. At 0 h, the first request creates the task.
2. At 1 min, a worker completes the task.
3. At 3 h, a client sends the request again. The key is still active, so the client gets the
   original task.
4. At 25 h, the client sends the request again. The key is no longer active, so Workhorse creates a
   new task.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/idempotency-lifetime-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/idempotency-lifetime-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/idempotency-lifetime-dark.png">
  <img src="../../site/public/diagrams/idempotency-lifetime-light.png" width="960" alt="A key stays active for its time limit, also after the task completes">
</picture>

A repeated request does not make the time limit longer. Set `ttlMs` to the longest time in which a
client can repeat a request. For example, use the redelivery period of your webhook provider.

<details>
<summary>Reference: expiry and release</summary>

- The default `ttlMs` is 86,400,000 ms (24 hours).
- At acceptance, PostgreSQL sets `expires_at` to `clock_timestamp() + ttlMs`. A replay leaves it
  unchanged.
- The next request for an expired key deletes the old binding and creates a new task.
- Maintenance runs `prune_enqueue_idempotency_v1` to delete expired bindings in bounded batches.
- Housekeeping keeps a finished task's identity while a binding still points at it.
- A queue purge deletes the bindings of the `blocked`, `ready`, and `scheduled` tasks it removes.
  A task that the purge cancels keeps its key, as after a cancel.

More detail: [Data model: Key exposure and expiry](../architecture/data-model.md#key-exposure-and-expiry) and [Data model: Key and limits](../architecture/data-model.md#key-and-limits).

</details>

## Do not use one key for different data

Workhorse records the first request: its queue, its task type, its payload, and its options. Each
later request with the same key must be the same.

**Example.** A bug changes the payload of a repeated request.

1. The first request for `capture:7781` creates a task.
2. Two seconds later, a client sends the request again with a different payload.
3. Workhorse compares the second request with the first request. The payloads are different.
4. Workhorse raises a conflict error. The original task does not change, and Workhorse does not
   create a second task.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/idempotency-outcomes-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/idempotency-outcomes-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/idempotency-outcomes-dark.png">
  <img src="../../site/public/diagrams/idempotency-outcomes-light.png" width="960" alt="One key gives one task. A changed request with the same key fails">
</picture>

The conflict error stops the full enqueue statement. If you enqueue in your own transaction, the
transaction fails too. The error shows the existing task and the fields that are different.
Catch the error outside that transaction, as
[Catch an enqueue error outside the transaction](200-transactional-enqueue.md#catch-an-enqueue-error-outside-the-transaction) explains.

<details>
<summary>Reference: fingerprint and conflict</summary>

**Fingerprint fields.** These are also the values of `conflictingFields`:

`queue`, `type`, `payload`, `priority`, `concurrencyKey`, `budget`, `contractVersion`,
`payloadMaxBytes`, `resultMaxBytes`, `sensitivePayloadKeys`, `sensitiveResultKeys`, `tags`, `runAt`,
`deadline`, `executionTimeoutMs`, `maxAttempts`, `retryPolicy`, `prerequisiteTaskId`,
`dependencies`, `ttlMs`.

- Tags are deduplicated and sorted, so their order does not matter.
- An omitted `budgetCost` and a cost of 1 are equal. A different cost conflicts on `budget`.
- The retry policy and dependencies are normalized before comparison.
- An omitted `runAt` stays omitted. It does not capture the time of the request.
- `runAt` and `deadline` compare as instants. The session time zone of the request does not
  change the result.

**Conflict.** PostgreSQL raises SQLSTATE `P1001`. The TypeScript client throws
`EnqueueIdempotencyConflictError` with these details:

| Field                   | Content                                          |
| ----------------------- | ------------------------------------------------ |
| `scope`                 | The scope.                                       |
| `keyPreview`            | A short preview of the key.                      |
| `keyDigest`             | The first 12 hexadecimal characters of the hash. |
| `keyLength`             | The key length in characters.                    |
| `existingTaskId`        | The task the key is bound to.                    |
| `ordinal`               | The request's position in its batch, from 1.     |
| `conflictingFields`     | The fingerprint fields that differ.              |
| `storedRequestDigest`   | SHA-256 of the stored fingerprint.               |
| `rejectedRequestDigest` | SHA-256 of the rejected fingerprint.             |

The C# client throws `EnqueueIdempotencyConflictException`. Its `Details` dictionary holds the
same fields. `DiagnosedException.Details` gets these fields with the default Npgsql settings.

More detail: [Data model: Fingerprint and replay](../architecture/data-model.md#fingerprint-and-replay) and [Schema and SQL protocol: .NET errors](../architecture/schema-and-protocol.md#net-errors).

</details>

## Keep keys private

Workhorse does not store the key. It stores a hash of the key. Events, errors, and the dashboard
show only a short preview and a digest of the key. Thus, you can make a key from an internal
identifier, and the people who look at the dashboard do not see its full value.

<details>
<summary>Reference: key preview and digest</summary>

| Key length      | Preview                          |
| --------------- | -------------------------------- |
| 1 to 4 chars    | One `•` per character.           |
| 5 to 8 chars    | First 2 characters, `…`, last 2. |
| 9 chars or more | First 8 characters, `…`, last 4. |

The digest is the first 12 hexadecimal characters of `idempotency_key_hash`. The initial `enqueued`
event, UI projections, and errors expose only the preview and the digest.

More detail: [Data model: Key exposure and expiry](../architecture/data-model.md#key-exposure-and-expiry).

</details>

## Make the handler safe to run again

Enqueue idempotency prevents duplicate tasks. It does not make sure that a task runs only one time.
Workhorse runs each task [at least one time](030-delivery-guarantees.md).

**Example.** The handler of `invoice.capture` charges a card.

1. A worker runs the task, and the handler charges the card.
2. The worker stops before it records the task as complete.
3. The [lease](020-leases-and-fences.md) of the worker expires.
4. Another worker runs the same task, and the handler charges the card again.

To prevent a second charge, give the payment provider its own idempotency key. Use the task ID or
the invoice number. `HandlerContext.checkpoint` can also skip a part of the handler that is
complete. But a crash can occur after the charge and before the checkpoint. Only the idempotency key
of the payment provider prevents a second charge in this case.

## Next

- [030-delivery-guarantees.md](030-delivery-guarantees.md) — the other half of the problem
- [220-schedules.md](220-schedules.md) — the same idea applied to cron firings
- [010-tasks-and-state.md](010-tasks-and-state.md) — what a task actually is

---

Exact fingerprint contents, limits, and conflict shape:
[`architecture/data-model.md`](../architecture/data-model.md#enqueue_idempotency).
