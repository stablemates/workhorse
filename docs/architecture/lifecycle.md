# Workhorse architecture: task lifecycle

This page is part of the [Workhorse architecture reference](../architecture.md). It owns the atomic
lifecycle transitions from enqueue to terminal outcome, delivery semantics, and the read models and
health snapshot.

## Atomic lifecycle

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-states-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/task-states-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/task-states-dark.png">
  <img src="../../site/public/diagrams/task-states-light.png" width="960" alt="Every lifecycle transition, grouped by the state that it leaves">
</picture>

### Enqueue

#### Batch validation

- A batch holds at most 1,000 requests.
- `enqueue_batch_v1` parses and validates every request against one timestamp. It reads that
  timestamp after its key, tier, and prerequisite locks, and before it writes a row. Before the
  read, it also locks the stored key rows of the batch, because a purge deletes a key row without
  the key advisory lock. Thus a lock wait does not move `run_at`, `ready_at`, or a key expiry
  before the end of the wait.
- A request can carry an optional priority, persisted retry policies, and up to 100 dependency
  identities.
- Priority defaults to 0 and must be an integer from -100 through 100.
- If a request in the batch is invalid, `enqueue_batch_v1` rolls back the full batch.

`enqueue_batch_v1` returns `(ordinal, task_id, accepted)` for each input. `accepted` is true only
when the statement created the durable task. The input order controls the returned IDs and the
allocation of ready sequences.

If a batch has more than one invalid request, these rules select the request that the error
reports:

- The request loop reports the first request that it rejects in input order.
- The loop runs before the edge insert. Thus a rejection in the loop has precedence over a
  dependency bound.
- Each bound check names the lowest task identity that exceeds the bound, in any input order.

#### Batch write order

One `enqueue_batch_v1` call writes `task`, optional `task_dependency` edges, `task_runtime` or a
policy-selected terminal outcome, and acceptance events in the caller's transaction.

The loop over requests writes no full-tier task row. For each new full-tier request it:

1. Validates the request.
2. Locks and reads its prerequisites.
3. Settles its idempotency key.
4. Buffers its `task` row, `task_runtime` row, `task_dependency` edges, and `enqueued` event
   details.

After the last request, `enqueue_batch_v1`:

1. Writes `task`, then `task_runtime`, then all edges together with their `dependency_blocked` or
   `dependency_released` events. Each write is one statement in input order.
2. Passes every distinct terminal prerequisite to one `resolve_dependents_many_v1` call in identity
   order.
3. Inserts the `enqueued` events in input order.
4. Calls `terminalize_deadline_v1` for each task whose deadline has already passed.

For each blocked runtime, `pending_prerequisites` stores the number of edges that
`enqueue_batch_v1` inserts as pending. This number is every prerequisite without an outcome plus
every terminal prerequisite whose policy rejects. `enqueue_batch_v1` holds key-share locks on the
prerequisites. These locks keep the count exact if a concurrent terminal transition occurs.

Thus each task keeps the event order that one-row writes produced. Only the interleaving between
tasks changes. The buffer never hides a prerequisite. The batch generates every new task identity.
A caller can name only a task that existed before the batch.

PostgreSQL delivers `NOTIFY workhorse_tasks` at commit. The batch sends one notification for each
distinct queue that gained ready work.

#### Enqueue results

`enqueue_many_v1` keeps the `enqueue_batch_v1` contract. It returns
`(ordinal, task_id, outcome, reason)`. For an ordinary request, it maps `accepted` to `accepted` or
`replayed` and returns a null `reason`.

If a batch contains `debounce` or `throttle` requests, it locks every scoped idempotency, debounce,
or throttle key in bytewise order. It locks the keys before it processes the requests in caller
order. This keeps mixed batches atomic. It also prevents overlapping batches from locking the keys
in reverse order.

`Queue.enqueueWithResult` and `Queue.enqueueManyWithResults` expose the discriminated
`EnqueueResult` union:

- Its `outcome` is `accepted`, `replayed`, `replaced`, `non_replaceable`, or `coalesced`.
- Only `non_replaceable` carries `reason`.
- That `EnqueueNonReplaceableReason` is `incompatible_key_mode`, `not_pending`, or
  `window_elapsed_pending`.

`Queue.enqueue` and `Queue.enqueueMany` keep their string-ID return values. They project these
values from the same structured results.

#### Keyed ingress modes

Each keyed mode has one contract:

- Idempotency replays one materially equivalent request and rejects a conflicting reuse.
- Debounce replaces one pending definition while arrivals continue.
- Throttle reuses one accepted identity without changing it.

These contracts serialize acceptance in PostgreSQL. They do not make handler effects exactly once.
A handler can run again after a lost lease or a process failure. Thus external effects still
require their own idempotency boundary.

ADR 0031 keeps these keyed ingress modes mutually exclusive. The `EnqueueOptions` union rejects
invalid combinations during TypeScript compilation. PostgreSQL rejects malformed direct requests.
The modes share one ownership table, hash, and lock order. This sharing does not merge `replayed`,
`replaced`, `non_replaceable`, and `coalesced` into one outcome.

#### Keyed debounce

`EnqueueOptions.debounce` contains these fields:

| Field      | Constraint                                                      |
| ---------- | --------------------------------------------------------------- |
| `key`      | At most 512 UTF-8 bytes, the idempotency key limit.             |
| `scope`    | Optional. At most 256 UTF-8 bytes, the idempotency scope limit. |
| `windowMs` | An integer from 1 through 31,536,000,000 (365 days).            |
| `schedule` | `reset` or `preserve`.                                          |

A request with `debounce` cannot also supply `idempotency`, `throttle`, `runAt`,
`prerequisiteTaskId`, or `dependencies`. `Queue.enqueueManyWithResults` rejects these combinations
before querying PostgreSQL. For direct SQL callers, these functions enforce the exclusions:

- `enqueue_many_v1` rejects a member that supplies more than one of `idempotency`, `debounce`, and
  `throttle`, before it enqueues any member. It sends each `debounce` member to
  `enqueue_debounce_v1`.
- `enqueue_debounce_v1` rejects `idempotency`, `runAt`, `prerequisiteTaskId`, and `dependencies`.
  It does not reject `throttle`. A direct call ignores a `throttle` field, because
  `enqueue_batch_v1` does not read it and the request fingerprint does not contain it.
- `enqueue_throttle_v1` rejects a request that also supplies `debounce`.

PostgreSQL derives the initial run time from `clock_timestamp() + windowMs`.

`enqueue_debounce_v1` hashes the scoped key and takes the same transaction advisory lock as enqueue
idempotency. It stores `coalescing_mode = 'debounce'` on `enqueue_idempotency`. It never persists
the raw key. For a new key, it creates one scheduled task through `enqueue_batch_v1` and returns
`accepted`.

After the advisory lock, `enqueue_debounce_v1` takes its row locks in this order:

1. It reads the key row with no lock.
2. It locks the `task_runtime` row of that task `FOR UPDATE`.
3. It locks the key row `FOR UPDATE` again, only if the row still names the same task.
4. It reads `clock_timestamp()`. Every window test and every new time uses this one value.

`run_task_now_v1` and `purge_queue_internal_v1` lock the runtime row before they delete the key row.
Thus the same order prevents a deadlock (`40P01`) between them and a same-key request. If one of
them deletes the key row while the request waits, step 3 finds no row, and the request continues
as a fresh acceptance. Only `enqueue_batch_v1` inserts a key row, under the same advisory lock. Thus
the key row cannot name a different task between steps 1 and 3.

A batch can hold more than one debounce member. Before any member runs, `enqueue_many_v1` calls
`lock_enqueue_prerequisites_internal_v1`. That function locks the runtime row of the keyed task of
each debounce member `FOR UPDATE`, and each prerequisite runtime row `FOR KEY SHARE`, in one pass.
The pass locks each row that is not `blocked` before each `blocked` row. Identity order decides
inside each part. The state is read without a lock, so it only orders the pass. The pass takes
only a key with `coalescing_mode = 'debounce'`, because its task never has a prerequisite. A key in
another mode can name a blocked dependent, and a resolver locks a dependent after its prerequisite.

A keyed task is never `blocked`, so two batches lock their keyed tasks in identity order. A purge
also locks its runtime rows in identity order. Thus two batches, or a batch and a purge, cannot
deadlock on two keyed tasks.

Since migration 0103 (schema version 102), a `blocked` prerequisite comes after the keyed tasks. A
keyed task P can be a prerequisite of a task D that another member names as a prerequisite. A
terminal transition of P locks P first, and its resolver then locks D. Before, the pass used
identity order only, and it locked D first when D sorted below P. Then a cancel, a purge, or a
completion of P that rejects D ended one transaction with `40P01` (SM-2004). A completion that
releases D did not deadlock. Its `FOR NO KEY UPDATE` lock does not conflict with `FOR KEY SHARE`.

One case stays ([ADR 0124](../decisions/0124-keep-the-lock-order-cases-that-end-one-transaction-with-a-deadlock.md)).
A purge locks the rows of its queue in identity order, not in dependency order.
Assume that D sorts below P in the purged queue, and that the purge waits for a row between them.
Then the purge holds D and the batch holds P. PostgreSQL ends one transaction with `40P01`. That
transaction commits no task change, and the other transaction can commit. The same purge order
already conflicts with a cancel of P ([data model](data-model.md#queue-purge)). A batch without a debounce member locks its
prerequisites in identity order only, as before.

##### Replacement

PostgreSQL replaces a pending definition only if the retained runtime meets all of these
conditions:

- It is `scheduled` or `ready`.
- It has a null `attempt_started_at` and `wait_name`.
- It is on `current_attempt = 1`.
- The key window is still active.

PostgreSQL validates the replacement through `enqueue_batch_v1` and then rolls that call back, so the
validation writes no row. The batch reads a later clock. If the key expires between the two reads,
the batch deletes the key row and writes a new task, and the rollback removes both. An idempotency
conflict (`P1001`) is the usual end of the validation. Any other error of the request propagates.
PostgreSQL then updates the accepted task definition, its runtime, and the key row atomically. The
key row update matches the `task_id` of the replaced task. The stable task ID and current attempt do
not change.

- `reset` derives a new run time and key expiry from the clock value of step 4 above.
- `preserve` keeps both.

A `debounced` event records the safe key preview and the first 12 hexadecimal key-digest
characters. It also records the schedule policy, window, expiry, prior request digest, and
replacement request digest.

##### Rejection

If the retained state is one of these, PostgreSQL returns `non_replaceable` with the retained task
ID:

- an active runtime;
- a started or waiting runtime;
- a terminal outcome;
- an incompatible idempotency key;
- an elapsed-but-still-pending runtime.

A `scheduled` or `ready` runtime counts as started in either case below. Its reason is
`not_pending`.

- `attempt_started_at` or `wait_name` is set.
- `current_attempt` exceeds 1 after a retry.

`enqueue_many_v1` also returns `not_pending`, `incompatible_key_mode`, or `window_elapsed_pending`
as its reason. PostgreSQL discards the payload of the new request. It does not change the accepted
definition. It appends `debounce_rejected` with the same bounded reason.

##### Fresh acceptance

- If the key window elapsed after the old task became active or terminal, Workhorse can accept a
  new pending identity.
- Queue purge removes the key before the task identity. Thus a purged key can also accept new work.
  A task that the purge cancels keeps its key, as after a cancel
  ([Data model: Queue purge](data-model.md#queue-purge)).
- `run_task_now_v1` deletes the debounce identity of a released task. Thus Workhorse returns
  `accepted` for the next request with the same key, as a new task.
- A same-key request that waits on the runtime row while `run_task_now_v1` or a purge runs
  continues after that transaction commits. If the action deleted the key, the request gets
  `accepted` with a new task. A task that the purge cancels keeps its key, so the request then
  decides as after a cancel.
- `prune_enqueue_idempotency_v1` keeps an expired key with `coalescing_mode = 'debounce'` while its
  task has a `task_runtime` row in `ready` or `scheduled`. Thus a late request on a paused queue gets
  `window_elapsed_pending` after any number of maintenance passes. A later pass deletes the key when
  the task is active or terminal
  ([Data model: Key exposure and expiry](data-model.md#key-exposure-and-expiry)). Each call
  examines at most its limit of expired keys and continues after the last key that the call before
  it examined, so the kept keys do not make one call read more keys.

These rules keep one runtime or outcome for each accepted identity. They also prevent promotion lag
from creating two pending tasks for one elapsed key.

#### Keyed throttle

`EnqueueOptions.throttle` contains these fields:

| Field      | Constraint                                                      |
| ---------- | --------------------------------------------------------------- |
| `key`      | At most 512 UTF-8 bytes, the idempotency key limit.             |
| `scope`    | Optional. At most 256 UTF-8 bytes, the idempotency scope limit. |
| `windowMs` | An integer from 1 through 31,536,000,000 (365 days).            |

A request cannot combine `throttle` with `idempotency`, `debounce`, `prerequisiteTaskId`, or
`dependencies`. `Queue.enqueueManyWithResults` and `enqueue_throttle_v1` enforce the dependency
exclusions. A throttled request can supply `runAt`. Explicit scheduling stays material to request
equivalence.

`enqueue_throttle_v1` hashes the scoped key and takes the shared transaction advisory lock. It
converts the throttle window into the `enqueue_batch_v1` idempotency retention contract. PostgreSQL
stores `coalescing_mode = 'throttle'` and derives expiry from `clock_timestamp() + windowMs`.

##### First request

The first request returns `accepted`. On a full-tier queue, its `enqueued` event adds
`details.throttle`, which contains:

- `scope`;
- the first 12 hexadecimal key-digest characters;
- `key_length`;
- `window_ms`;
- `expires_at`.

##### Repeat before expiry

An equivalent request before expiry returns the retained task ID with `coalesced`.

- It creates no task, runtime, ready sequence, or notification effect.
- PostgreSQL appends one `throttled` event with the same safe key evidence. The event never stores
  the raw key. A fast-tier task gets no `throttled` event
  ([Fast tier: Throttle on a fast-tier queue](fast-tier.md#throttle-on-a-fast-tier-queue)).
- The caller emits a `workhorse.task.throttled` debug log and increments
  `workhorse.tasks.enqueue.outcomes`.

A change before expiry to the payload, queue, type, priority, scheduling, retry, contract, tag,
deadline, timeout, or window raises `EnqueueIdempotencyConflictError`.

Coalescing stays valid while the retained task is ready, scheduled, active, or terminal. Throttle
controls acceptance, not execution. A retained key cannot change among idempotency, debounce, and
throttle modes before expiry.

##### Fresh acceptance after expiry

- After expiry, a new request gets a new stable identity, even if Workhorse still retains the prior
  identity.
- Queue purge removes the binding of a `blocked`, `ready`, or `scheduled` task that it deletes. A
  task that the purge cancels keeps its binding, as after a cancel. Removal also permits a
  new acceptance.

### Bounded continuation

Nothing continues automatically. A single full-tier handler can end its task and start the same
task type on the same queue with one explicit JSON payload. The root is generation 0. Generation
100 must finish without a continuation. Use an ordinary retry or wait to keep the task ID.

`workhorse.continue_as_new_v1(task_id, worker_id, fence_token, payload)` requires read committed
isolation. PostgreSQL treats read uncommitted as read committed. SQL NULL is an error. JSON null
is a payload. The function takes the shared queue tier lock and locks the active runtime row.
It checks the worker, fence, lease, cancellation request, deadline and attempt timeout.
`complete_v1` checks them again at settlement. The source succeeds with JSON null. The function
inserts the ready successor, links both IDs and notifies the queue in the same transaction.
An insert error rolls back the settlement. The successor cannot change the source outcome.

The successor copies the stored task definition except `id`, `created_at` and `payload`. This
includes the concurrency key, priority, named budget and cost, tags, trace context, byte limits, redaction
keys, maximum attempts, retry policy (even no policy), execution timeout and absolute deadline.
New queue defaults do not apply. The first claim starts attempt 1 with a fresh execution timeout.
An elapsed deadline prevents a claim even if it elapsed during the insert. The successor starts
without checkpoints, progress, waits, children or attempt history.

`continue_as_new_v1` refuses a compensation source or cleanup task, an unfinished checkpoint
retry or an undecided update. The successor inherits no published state, receipts or retry counts.

The successor keeps the exact task type and handler version. If the task has no version, a
versioned worker does not add one. A task with a version needs a matching worker at every
generation. See [handler versions](../parity.md#handler-versions).

The successor must fit the current budget burst. A decrease below the stored cost prevents
continuation but does not invalidate a receipt. Settlement releases the active slot. The next
claim pays the full cost again. Finish all permitted operations before continuation. The handler
cannot continue during a permit decision or operation, or after a stored permit failure.
No permit charge is refunded. No grant, saved value or suspension transfers to the successor.

| Status           | Effect                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `continued`      | Returns the new `successor_task_id`.                                                                                    |
| `replayed`       | The same worker, fence and input return the same ID without another insert.                                             |
| `conflict`       | That worker and fence supplied different input.                                                                         |
| `stale`          | No matching active lease or retained receipt, a cancellation request, or an expired lease, deadline or attempt timeout. |
| `limit_exceeded` | The source is generation 100.                                                                                           |
| `too_large`      | The PostgreSQL `jsonb` text exceeds the smaller of `payload_max_bytes` and 1,048,576 bytes.                             |
| `unsupported`    | The source has an incompatible feature.                                                                                 |

A refusal returns no ID and makes no change. The handler can catch the
[generation limit error](../parity.md#continuation) and finish the task. An unhandled error
follows the usual worker failure rules. An effective cancellation request gives the stale lease error.
The worker can still acknowledge the cancellation.
Refuse a fast task, a queue or type name over 256 bytes, a contract version or type policy, a
result limit below 4 bytes, a retained idempotency, debounce or throttle key, a schedule occurrence,
either end of a dependency or child link, a group member or callback, and a signal or human wait.
This includes retained links after a join or legacy signal delivery. Batch handlers cannot make this call.

An unassigned signal in any mailbox also gives `unsupported`. After locking the runtime row,
the function checks the inbox in a new statement. Thus it sees a send that committed while it
waited for the lock. Receive the expected signals before continuing. A task that waits for a
signal has no active lease. A signal with a receive ID does not block continuation. The signal,
receive ID and send key stay on the source. No reservation or child wait attempt moves to the successor.

Both legacy and named joins block continuation, even after replay. A purge can delete a parent
and its links but leave a queued cancellation for a child that opted in. The child gets
`unsupported` until delivery. A tick can then request cancellation and the child gets `stale`.
The queued request alone does not prevent ordinary completion. A purge skips active tasks.
It can remove a ready successor, but not one that commits after the purge selects its tasks.

`task_continuation` has one row per participating `task_id`. It stores `root_task_id`, `generation`,
`predecessor_task_id` and `successor_task_id`. The source also stores `fence_token`, `worker_digest`
and `input_digest`. The digests use SHA-256 of the worker ID and PostgreSQL `jsonb` text. Only
`task_id` is a foreign key. Terminal cleanup deletes that task's row. Links can name pruned tasks.
The `continued_as_new` event names the successor. Its `enqueued` event names the predecessor.
Use [event search](dashboard.md#event-feed) rather than a type filter for `continued_as_new`.
`workhorse.continuation_lineage_v1(id)` returns retained generations in order for a retained ID
or the original root ID, even after the root expires. An ordinary task has no lineage row.
A redrive of a failed generation creates a separate task. If that task continues, it starts its
own lineage at generation 0. Cancellation of the original run does not reach the redrive target.

Reads, statistics, dependencies added later and `cancel_v1` still refer to just one task.
A signal to a retained source returns `stale`, even for an inbox key that it accepted before
continuation. Do not retry the send on the successor. It can accept the same key again.
A human decision returns `not_waiting` because the
source has no human wait. Neither reaches the successor. After cleanup both return `not_found`.
Canceling a completed source returns `already_terminal`. To stop the run, call
`workhorse.cancel_continuation_v1(root_id, requested_by, reason)` at read committed isolation.
It calls `cancel_v1` and follows the newest link if a continuation won the runtime lock. It
returns the targeted `task_id`, `status` and `state`. If cancellation wins, the active request
prevents continuation. If no target remains, the answer is `not_found`.

### Promotion

`promote_v1` moves due runtime rows from scheduled to ready. It:

1. Reads `clock_timestamp()` once into `v_now`.
2. Locks a bounded due set with `FOR UPDATE SKIP LOCKED`. It selects rows with `run_at <= v_now`.
   Thus the scan seeks `task_runtime_scheduled_idx` to the current time and does not filter every
   delayed row.
3. Updates those runtime rows from scheduled to ready. It keeps their priority and assigns new FIFO
   sequences.
4. Appends events and emits a wake hint.

Every promoted row emits `promoted`. The locked `due` CTE of `promote_v1` carries `wait_name`
and `permit_wait_fence` through the update. Promotion clears both markers. It emits `wait_elapsed`
for a timer or `checkpoint_permit_elapsed` for a [permit suspension](#permit-suspension).

#### Maintenance cadence

In production, workers own maintenance. Workhorse splits maintenance by cadence and by failure
domain.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/maintenance-cadence-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/maintenance-cadence-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/maintenance-cadence-dark.png">
  <img src="../../site/public/diagrams/maintenance-cadence-light.png" width="960" alt="Each worker runs the tick at one cadence and the maintenance routines at another">
</picture>

The diagram shows the intervals, not the order of the statements. Each pass runs the tick, then
any due routines, then schedule evaluation if the worker has schedule namespaces.

The maintenance interval (`maintenanceIntervalMs` in TypeScript) sets the target cadence of
`tick_v1` and schedule evaluation. The default is 1,000 ms.
[Maintenance timing](../parity.md#maintenance-timing) describes when a pass can start early or late.
Under the transaction-scoped `workhorse:tick` advisory lock, `tick_v1`:

1. Records `maintenance_state.last_started_at`.
2. Performs bounded promotion.
3. Performs bounded expired-lease recovery.
4. Records `last_completed_at` if both phases complete without an error.

The lock prevents only overlapping ticks. It does not set the interval between ticks. Promotion
and the deadline and timeout scans seek indexes. Thus a tick that finds nothing due has a low cost.
The expired-lease scan reads every active row instead. An `expires_at` index would make every
heartbeat lose its HOT update. Since migration 0061 (schema version 60), `tick_v1` skips that one
scan when another tick ran it within half the gate interval:

1. It takes the shortest `maintenance_interval_ms` among live `worker_registry` rows. A row is live
   while its `last_heartbeat_at` is within its own `lease_ms`. `worker_client_protocols_v1` uses
   the same rule. Since migration 0101 (schema version 100), the gate interval is that value, but
   never less than 1,000 ms, the default maintenance interval of each SDK.
2. It skips the scan if `maintenance_state.lease_recovery_started_at` is within half the gate
   interval. Otherwise it runs the scan. If other recovery work fills its limit, recovery returns
   before the scan.
3. The scan gets the part of the limit that earlier recovery work left. If the scan returns fewer
   rows than that share and the phase succeeds, the tick records its start time in
   `lease_recovery_started_at`. A scan that fills its share leaves expired leases behind. Since
   migration 0084 (schema version 83), such a scan records nothing, so the next tick scans again.
4. If no row is live, as for a direct `tick_v1` caller, every tick runs the scan. The floor does
   not apply, because no live worker sets a gate.

Thus the shortest live `maintenance_interval_ms` sets the scan rate for the whole fleet, not for
one worker, down to the floor. While a worker is live, the scan runs at most once in 500 ms. A
fleet whose shortest live interval is 1,000 ms or more scans as it did before migration 0101, at
most once in half that interval.

`worker_registry` accepts a `maintenance_interval_ms` of 100 or more. Before migration 0101, one
live worker at 100 ms set a 50 ms gate for every worker. Then almost every tick that got the
`workhorse:tick` lock read every active full-tier lease, and the ticks of the other workers skipped
while it held the lock ([SM-1960](https://linear.app/stablemates/issue/SM-1960)). The fast tier
finds its overdue leases through the index `fast_task_runtime_active_due_idx`, so this full scan
does not apply to it.

A short interval still has its other effects. A worker at 100 ms aims to tick every 100 ms. Each of its
ticks takes the `workhorse:tick` lock, promotes, and recovers deadlines, attempt timeouts, and
fast-tier leases. The interval also drives the schedule evaluation of that worker. A short interval
does not make the full tier find an expired lease sooner than the floor permits: the scan still
runs at most once in 500 ms.

A row that another transaction locks does not count, because the scan skips it with
`SKIP LOCKED`. Thus a scan that returns fewer rows because of a locked row is complete, and the
transaction that holds the lock decides that row. A later scan recovers it if it is still expired.

A spaced tick still promotes, recovers deadlines and timeouts, and reports `skipped_lock = false`.
While registered workers keep ticking, a tick reaches the scan within the bound that the end of
this section states, unless other recovery work fills the limit first. A direct call to
`recover_expired_v1` always runs the scan.

Recovery clamps the `p_recover_limit` of `tick_v1` (default 1,000) to 1 through 10,000. One scan
recovers at most its share S: that clamped limit, less the deadline, timeout, and fast-tier work of
the same tick. The time bounds in this section state when a tick reaches the scan. They promise the
recovery of every expired lease only when the expired leases fit in S.

A backlog of N expired leases, for example after many workers fail at once, needs `ceil(N / S)`
scans. This count assumes that S stays the same, each scan succeeds, and no other transaction locks
a backlog row. Because a full scan does not space the next scan, each of those scans can run on the
next tick of any worker. Thus the backlog drains at one batch per tick. For example, one worker
with a limit of 1,000 needs three ticks for 2,500 expired leases.

If deadline, timeout, or fast-tier work fills the whole limit, a tick does not reach the scan. Then
the backlog waits for a tick with a share. After the scan that returns fewer rows than S, the
spacing applies again. Before migration 0084, a full scan also spaced the next scan. Thus a backlog
drained at one batch per half interval.

Only registered workers set the spacing. A worker that opts out of the registry writes no
`worker_registry` row. Thus its interval never counts. Each SDK has an opt-out:

| SDK        | Opt-out                           |
| ---------- | --------------------------------- |
| TypeScript | `registryIntervalMs: 0`           |
| Python     | `registry_interval_ms=0`          |
| Go         | `WorkerOptions.DisableRegistry`   |
| Rust       | `WorkerOptions::disable_registry` |
| Ruby       | `disable_registry: true`          |
| JVM        | `Worker.Builder.disableRegistry`  |
| .NET       | `WorkerOptions.DisableRegistry`   |

For example, one registered worker has a 60 s maintenance interval, and ten unregistered workers
tick every 1 s. The shortest live registered interval is 60 s. Thus the spacing is 30 s.

1. At 0 s a tick runs the scan.
2. At 1 s a lease expires.
3. The ticks from 1 s to 29 s skip the scan, because the last scan is less than 30 s old.
4. At 30 s the next tick runs the scan and recovers the lease.

Before migration 0061, the tick at 2 s would have recovered the lease. In general, the scan runs at
the first tick from any worker after the spacing has passed. The spacing is half the gate interval,
so it is at least 500 ms.

A tick of an unregistered worker also records its scan time. Thus it can reset the spacing between
two ticks of the fastest registered worker, and that worker does not always reach the scan within
one of its own intervals. For example, a registered worker ticks every 1,000 ms, and an
unregistered worker also ticks. The spacing is 500 ms.

1. At -600 ms the registered worker runs the scan.
2. At 0 ms the unregistered worker runs the scan, because the last scan is 600 ms old. Just after
   0 ms a lease expires.
3. At 400 ms the registered worker skips the scan, because the last scan is 400 ms old.
4. At 1,400 ms the registered worker runs the scan and recovers the lease, if no other tick ran it
   before.

Thus, while registered workers are live, the first scan after an expiry waits at most the spacing
plus one interval of the fastest registered worker. That is at most 1.5 times that interval if it
is 1,000 ms or more, and at most 500 ms plus that interval if it is shorter. A tick of an
unregistered worker after the expiry runs the scan as soon as the spacing has passed, so it can
only make the wait shorter. The bound does not depend on how often the unregistered workers tick.
Before migration 0101, the same reset applied, with a spacing of half the shortest live interval.

A fleet with no live registration runs the scan on every tick. Thus a fleet of only unregistered
workers keeps the one-interval bound for its first scan. Each bound holds only while recovery
reaches the scan. If other recovery work fills the limit, the scan waits for a later tick. A
backlog larger than S needs more scans, as the share rule above states.

`tick_v1(p_promote_limit, p_recover_limit)` receives no interval from its caller. Thus Workhorse
does not count unregistered workers. To restore the shorter bound, register the fast workers or
decrease the maintenance interval of the registered workers. An interval below 1,000 ms does not
decrease the spacing below 500 ms.

Concurrent callers return immediately with `skipped_lock = true` and do not change the state.

A skipped tick still uses the interval of the caller. The TypeScript, Python, Ruby, JVM, and .NET
workers record their last tick time, also if a phase skipped. The Go and Rust maintenance loops wait
for their next ticker fire.

This behavior is intentional. At that moment, the lock holder does promotion and recovery. Thus a
skip gives the work to the lock holder and does not drop it. A retry can become due after the
promote statement of the holder starts. That retry waits for the next tick from any worker. That
tick is at most one interval away, which is the same bound as for a fleet without contention.

#### First maintenance pass

A long-running worker registers before its first claim. But it does not wait for its first
maintenance pass. These entry points start that pass at the same time as dispatch:

- the TypeScript `Worker.run()`;
- the Python `Worker.run()` and `AsyncWorker.run()`;
- the Go `Worker.Run`;
- the Rust `Worker::run`;
- the Ruby `Worker#run`;
- the JVM `Worker.run()` and `Worker.start()`;
- the .NET `Worker.RunAsync`.

Thus the first claim of a new worker skips one `tick_v1`, schedule evaluation, and
`run_maintenance_v1` round. [ADR 0078
](../decisions/0078-start-a-long-running-workers-first-claim-beside-its-startup-maintenance-pass.md)
records this order.

Go `RunOnce` and Rust `run_once` run maintenance before each claim. TypeScript `runOnce()`,
Python `run_once()`, Ruby `run_once`, JVM `runOnce()`, and .NET `RunOnceAsync` do this when the
maintenance interval has elapsed.

The Python worker runs the first pass and every later pass on a dedicated maintenance thread:

- The thread offers `tick_v1` and schedule evaluation on `maintenance_interval_ms`.
- On each tick pass, it checks whether `maintenance_routine_poll_ms` has elapsed since the last
  routine offer.
- Full slots, a local or remote pause, and the empty-claim wait never delay a pass.
- It is the only caller during `run`. Thus passes never overlap.
- If a pass fails, the run stops. `run` reports the error after the claimed tasks drain.

#### Background routines

Each worker checks the routine poll interval only on a tick pass. If the routines are due, the
worker calls `run_maintenance_v1(p_now)` after the tick and before schedule evaluation
([Maintenance timing](../parity.md#maintenance-timing)). The worker binds the text `now` to `p_now`,
so the database clock sets the time, as [Maintenance time](data-model.md#maintenance-time) explains.
The function calls, in order:

1. `rollup_stats_v1`
2. `prune_terminal_storage_v1`
3. `prune_worker_registry_v1`
4. `retain_history_v1`
5. `prepare_history_partitions_v1`

Every SDK sends `run_maintenance_v1` as one statement in its own transaction. Thus PostgreSQL holds
each lock that a routine takes until the call returns. History retention and partition preparation
take `ACCESS EXCLUSIVE` locks on the history parents, so they run last. The call returns directly
after the partition creation DDL. Thus statistics, terminal cleanup, and registry cleanup cannot
extend how long those locks block lifecycle transitions. Retirement locks also last through the rest
of retention, which runs once per local date.

Schema version 78 sets this order. Before it, the order was statistics, partition preparation,
retention, terminal cleanup, and registry cleanup. Terminal cleanup reads the
`history_retained_before` watermark that retention records. Thus, on the pass where daily retention
advances the watermark, terminal cleanup still uses the previous watermark. The next terminal
cleanup pass uses the new one. Retention runs once per local date, so this is a delay of one pass
each day.

| SDK        | Offer interval option                         | Default    |
| ---------- | --------------------------------------------- | ---------- |
| TypeScript | `maintenanceRoutinePollMs`                    | 60 seconds |
| Python     | `maintenance_routine_poll_ms`                 | 60 seconds |
| Go         | `WorkerOptions.MaintenanceRoutineInterval`    | 60 seconds |
| Rust       | `WorkerOptions::maintenance_routine_interval` | 60 seconds |
| Ruby       | `maintenance_routine_interval:`               | 60 seconds |
| JVM        | `Worker.Builder.maintenanceRoutineInterval`   | 60 seconds |
| .NET       | `WorkerOptions.MaintenanceRoutineInterval`    | 60 seconds |

[ADR 0011](../decisions/0011-daily-retention-and-split-maintenance.md) decided that default, and
[ADR 0072](../decisions/0072-converge-the-worker-runtime-defaults.md) holds the SDKs to it.

Every SDK measures the offer interval on a monotonic clock. Thus, if the wall clock of the worker
steps forward or backward, the interval does not change. The Go worker stores the last offer as the
duration since `monotonicEpoch`, a fixed `time.Time`, because `UnixNano` drops the monotonic reading.

PostgreSQL checks the persisted due state under the advisory lock of each routine. Thus extra
offers have no effect. No routine shares the promotion advisory lock. Each routine has its own
default cadence:

| Routine                  | Default cadence                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Statistics rollup        | Every minute.                                                                                                       |
| Partition preparation    | Every six hours.                                                                                                    |
| Terminal storage cleanup | Every five minutes. Five seconds after a pass that ended with a full batch.                                         |
| History retention        | Once per local date at or after `maintenance_policy.history_retention_local_time` in `maintenance_policy.timezone`. |

History retention sets `maintenance_state.last_completed_local_date` only after a complete pass. A
pass that leaves an expired history partition, an expired row in a default partition, or an
expired schedule run is `incomplete`. The routine then stays due on that local date, and each later
`run_maintenance_v1` call runs another pass. Thus "once per local date" is the cadence of complete
passes. Since migration 0096 (schema version 95), this also applies to a pass that the rollup
watermark or the cold export watermark holds back. Such a pass judges completion against the policy
cutoffs, so it leaves expired history and records `incomplete`
([Data model: Retention interlock](data-model.md#retention-interlock)).

Partition creation and partition retirement each stop a DDL lock attempt after 250 ms. They do not
wait without a limit behind dispatch or behind a long reader, such as `pg_dump`.
[Partition DDL locks](data-model.md#partition-ddl-locks) states the limits and the transaction
boundaries.

Failure handling:

- Each maintenance function keeps its existing phase exception subtransactions. A reported phase
  error therefore does not roll back successful sibling phases.
- An unexpected top-level failure from the four routine functions still rejects the pass.
- The orchestrator catches a failure of registry pruning separately. It reports that failure as
  `worker_registry` after the terminal storage phases and before the retention phases.

Terminal storage reports `enqueue_idempotency`, `released_dependencies`, `terminal_tasks`, then
`task_groups`. Released-edge compaction runs first. Thus the same pass can prune a prerequisite that
compaction just unpinned. The `task_groups` phase calls `maintain_task_groups_v1`.
[Maintenance](task-groups.md#maintenance) on the task group page states what it does.

Each phase deletes at most `retention_policy.terminal_task_prune_limit` rows per batch. The
`terminal_tasks` phase repeats `prune_terminal_tasks_v1` while each batch fills, until the phase has
run for one second. Its `rows_affected` is the sum of all batches. If a phase has an error,
PostgreSQL rolls back all batches of that phase.

If any phase reached the limit in its last batch, the pass ends with a backlog. The pass then sets
`maintenance_state.terminal_cleanup_backlog_since`, or keeps its earlier value. While that column is
set, the next pass is due after the follow-up delay, or after `terminal_cleanup_interval_ms` if that
is shorter. `terminal_cleanup_follow_up_delay_ms_v1()` returns that delay, 5,000 ms.

`prune_terminal_storage_v1` uses this function as its gate. `dashboard_cron_v1` derives the `due`
flag of the routine from the same function. Thus the two cannot disagree. A successful pass without
a backlog clears the column and restores the configured interval. A failed pass clears nothing.

Thus, with the default limit of 1,000 and one worker that offers the routine every 60 seconds, a
backlog loses at least 1,000 tasks each minute. A pass usually deletes more, because its batches
repeat for up to one second.

#### Terminal-task pruning

Terminal-task pruning deletes a full-tier identity when all of these conditions hold:

- it has an outcome;
- both minimum windows have elapsed;
- its history boundary is behind the global retained-through watermark;
- it has no live runtime, no `task_event` row, and no `attempt_history` row;
- no `task_redrive` row names it as a source;
- it is not a member of a task group that is not `finished`;
- no `schedule_occurrence` row and no `enqueue_idempotency` row references it;
- no `task_dependency` edge names it as a prerequisite;
- each child is terminal, past both windows, and behind the watermark.

`prune_full_terminal_tasks_internal_v1` then:

1. Reads one slice of `task_outcome_retention_idx` past the cutoffs:
   `terminal_prune_slice_rows_internal_v1(p_limit)` rows. The slice comes from the main walk or the
   sweep walk of the tier, as described below.
2. Locks at most `p_limit` identities of the slice that meet all of these conditions, in the order
   of the slice, with `FOR UPDATE OF task SKIP LOCKED`. A kept identity therefore never takes the
   place of an identity that the batch can delete, and many kept identities do not stop the walk
   (SM-1935).
3. Stores the next position of the walk that it used.
4. In a later statement, checks every condition of the locked identities again. Before the delete,
   it saves the end of each hold that the delete ends on an identity that stays: a parent of a
   deleted child, a prerequisite of a deleted dependent, or a source of a deleted target. It
   keeps a candidate whose held identity has an outcome that another transaction locks. Then it
   deletes the identities. The delete cascades outcome, checkpoints, and waits.
5. If the delete removed the last target of a redrive source and the batch has room, locks that
   source and runs step 4 for it, and so on down the chain until the room ends or no source is
   left. Each round deletes at least one row, so a batch runs at most `p_limit` rounds. The
   fast-tier batch does the same.
6. If the batch deleted nothing, reports `dependency_starved` when a dependency edge keeps a
   prerequisite of its slice that passes each cutoff. An identity inside a window only waits for it,
   so it does not count. That probe skips identities that another transaction locks.

`terminal_row_kept_internal_v1` tests the references for each row of the slice, one call for each
row. The batch deletes no key and no edge. The `enqueue_idempotency` phase and the
`released_dependencies` phase of `prune_terminal_storage_v1` delete them and run before the
`terminal_tasks` phase, as before migration 0097. In the statement that deletes the reference, each
of these phases writes the end of the hold to `task_outcome.held_until`: the latest expiry of the
deleted keys, or the latest finish of the dependents of the deleted edges. A phase writes the value
only when `terminal_hold_end_internal_v1` gives it for one lag: when the hold ends after `created_at`
plus the identity window or after `finished_at` plus the outcome window. Queue health uses the same
function for the due instant of each lag. Since migration 0109, an end that only a shorter window
makes relevant goes to a row of `terminal_hold_end`, with no outcome lock, so a later shorter window
still counts it. A phase finds the outcome and the task of each candidate
by primary key and takes the outcome with `FOR NO KEY UPDATE SKIP LOCKED`. It deletes the reference
of an identity that needs the write only in the statement that holds that lock. If another
transaction holds the outcome, the reference stays for a later pass, and health counts the identity
from that reference. A reference whose identity needs no write, or has no `task_outcome` row, goes
with no outcome lock. A redrive takes the outcome of its source `FOR SHARE`, so it waits until the
pass commits. A pass reports `dependency_starved` when it deleted nothing and any of its
batches saw a pin.

`record_terminal_hold_ends_internal_v1(task_ids, hold_ends, keep_locked)` writes each hold end since
migration 0104 (schema version 103). `save_terminal_hold_ends_internal_v1(task_ids, hold_ends)` keeps
its signature and calls it with `keep_locked` true. It keeps an end that `task_outcome.held_until`
cannot take in a row of `terminal_hold_end`:

| Held task                                            | Where the end goes                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------- |
| Full tier, end relevant under the current windows    | `task_outcome.held_until`, when this call locks the outcome                     |
| Full tier, end relevant only under a shorter window  | A `terminal_hold_end` row with `tier = 'full'`, with no outcome lock            |
| Full tier, outcome locked by another transaction     | A `terminal_hold_end` row with `tier = 'full'`, only when `keep_locked` is true |
| Fast tier                                            | A `terminal_hold_end` row with `tier = 'fast'`                                  |
| No `task_outcome` row and no `fast_task_outcome` row | Nowhere, because the task is not terminal                                       |

`terminal_hold_end` has no unique key on `task_id` and no foreign key, so the insert takes no row lock
and never waits. The function inserts no row when a row of the same task already keeps that end or a
later one. A maintenance statement passes `keep_locked` false: it keeps the reference of a task whose
outcome another transaction locks, as above, and the function writes no row for that task, so a
retry of a blocked batch adds no row. These are the key phase, the released-edge phase, the
occurrence cleanup, both cleanup batches, and `maintain_task_groups_v1`. An enqueue that reuses an
expired key and a queue purge remove the reference, so they pass true and leave the end in
`terminal_hold_end`. That end stays in the row: no statement copies it to `held_until`, because a
copy would hold the outcome lock until the pass commits, and a redrive of the task would wait. A
fast-tier end also stays in `terminal_hold_end`, because `fast_task_outcome` has no `held_until`
and the cold export writes each of its rows whole. Each full and fast batch deletes the `terminal_hold_end`
rows of the identities that it deletes. `terminal_row_due_at_internal_v1` reads the latest end of a
task in both places.

Each array test of the hold code takes one sort or one hash over the batch: a grouping, a window, or
`EXCEPT`. `terminal_deleted_holds_internal_v1` gives the holds that a delete ends on identities that
stay, and `terminal_tasks_free_of_internal_v1` keeps the candidates that hold no blocked identity.
The key phase, the released-edge phase, the occurrence cleanup, and `purge_queue_internal_v1` mark
the references of a blocked identity with one window. A test of the form `NOT x = ANY(array)`
searches the array once for each row, and under a generic plan PostgreSQL does not hash that array,
so the work grew with the square of the batch (SM-2023). The work of the key phase now grows in
proportion to its limit. `integration-retention-maintenance.test.ts` ("the cost of the hold code")
checks both properties.

The key phase and the released-edge phase each keep the `ctid` of each candidate row that they lock.
The delete finds the removable rows with `ctid = ANY`. PostgreSQL plans that condition as a TID
scan, so the reads grow with the batch, not with the table. PostgreSQL can still scan the table when
the batch is a large part of it, or when the table is very small, because the scan then costs less.
The row lock keeps each `ctid` until the delete. The delete is a separate statement, so its snapshot
sees a row version that an update committed while the lock statement ran. Before migration 0106
(schema version 105), each delete joined those rows to the table on its key columns. A generic plan
then read the whole `enqueue_idempotency` or `task_dependency` table to delete one row. "reads the
same table rows in the key and edge phases behind 2,000 or 3,000 kept tasks" checks the rows that
the two phases read.

`enqueue_key_prune_position` stores two walks of the key phase. Each call of
`prune_enqueue_idempotency_v1` examines at most its limit of expired keys, in the order of
`enqueue_idempotency_expiry_idx`. A debounce key of a pending task counts as an examined key, so
such keys do not make one call read more keys. The main walk starts after its position. If fewer
keys follow, it continues from the oldest expired key up to that position. A main call that examines
its limit stores its last key, and a main call that examines fewer keys removes the position. While
the main walk has a position, a sweep call follows each main call. A sweep starts at the oldest key
and stops at the main position of the moment when it started. When a sweep call reaches that stop,
or examines fewer keys than its limit, the next sweep starts again from the oldest key. A sweep call
that examines fewer keys than its limit gives the rest of the limit to the main walk, so a backlog
of keys that the phase can delete keeps each pass full. Thus a key
that the main walk passed goes in the next whole sweep, also while later keys fill each call. If the walk starts at the oldest key and K kept keys come first, the key after them goes
in call `2 * ceil((K + 1) / L) - 1`, where L is the limit.

`terminal_prune_position` stores two walks for each tier. The main walk starts after its position.
If fewer rows follow, it continues from the oldest row up to its position. It stores the position
after the last locked identity of a full batch or after the end of a whole slice. It removes the
position when the slice held every row past the cutoffs, or when a run of batches that deleted
nothing came round to where it began. While the main walk has a position, the batch of the tier that
follows a main batch that deleted rows uses the sweep walk. The sweep walk starts after its own
position and stops at the main position. A sweep batch that fills its limit stores its last locked
row. A sweep batch that does not fill and reaches the main position starts the sweep again from the
oldest row. An identity
whose hold ended behind the main position therefore goes within `2 * (ceil(R / S) + ceil(E / L) + 2)`
batches of its tier. In that bound, R is the number of rows that the sweep examines before the
identity, S the slice size, E the number of rows that sweep batches lock before it, and L the batch
limit. When main batches delete nothing, the main walk goes round and reaches the identity itself.
Cleanup does not delete in strict age order.
Queue health applies the same rule
([ADR 0122](../decisions/0122-give-cleanup-and-health-one-retention-rule.md)).

An enqueue can add a reference to a terminal identity while a batch runs, for example a dependency
edge or a redrive. The insert of that reference takes `FOR KEY SHARE` on the task row through its
foreign key. That lock conflicts with `FOR UPDATE`. Thus an enqueue that holds it makes step 1 skip the
identity, and no new reference commits after step 1 locks it.

Since migration 0084 (schema version 83), step 2 runs as its own statement. At read committed, its snapshot comes after the
locks of step 1, so it sees a reference that committed between the first snapshot and the lock.
The identity stays, the rest of the batch is deleted, and a later pass checks the identity again.
After its dependent finishes and the released edge goes, a later batch deletes a prerequisite.

Before migration 0084, one statement chose and locked the window with one snapshot. If an enqueue
committed a dependency between that snapshot and the lock, the delete failed the `ON DELETE
RESTRICT` check of `task_dependency` with SQLSTATE `23001`. The phase then rolled back all its
batches.

This guarantee holds at read committed, the isolation level of claims. Workers run maintenance at
read committed, because since migration 0048 the claim functions refuse any other level (see
[Isolation requirement](#isolation-requirement)). At repeatable read or serializable, step 2 uses
the snapshot of the transaction. There, a reference that committed after that snapshot still fails
the phase with SQLSTATE `23001`, as before migration 0084.

The full and fast tiers share `p_limit`. The tier that goes first gets half of it, rounded up. The
other tier gets the rest of `p_limit`. If the first tier used its whole share and the batch still
has room, the first tier runs again for the remainder. Thus a share that one tier cannot use goes to
the other tier.

`maintenance_state.terminal_prune_fast_first` alternates the first tier on every call. Thus, at a
limit of 1, the tiers alternate. A backlog in either tier cannot starve the other tier. Each of
`prune_full_terminal_tasks_internal_v1` and `prune_fast_terminal_tasks_internal_v1` runs the share
of one tier.

Since migration 0066, the window also excludes a member task whose task group is not `finished`.
Such a group needs the outcomes of its member tasks when it finishes. A sealed group can wait longer
than the retention period.

Since migration 0049, the window itself excludes a redrive source through
`task_redrive_source_time_idx`. A source waits for its younger target. Without this exclusion, a
window of sources would hide the targets that release them. Then every pass would delete nothing.
Since migration 0097, the window excludes each other reference too. Before, the window held up to
four times the limit and the second statement removed the identities that a key, an occurrence, an
edge, or a child kept, so a window of such identities deleted nothing.

History insert triggers serialize with parent deletion. They move the watermark backward when old
history arrives late. Queue purge explicitly removes history before identity.

#### Maintenance telemetry

All maintenance functions return one row per phase,
`(phase, rows_affected, duration_ms, skipped_lock, error)`.

- The four dashboard routines persist the same phase measurements in `maintenance_run`.
- History retention uses `incomplete` when bounded work remains without a phase error.
- `WorkerMaintenanceLoop` is the shared `tick | statistics_rollup | background_routines` taxonomy
  for phase telemetry and drift metrics.
- The worker exposes the latest phase rows through `worker.maintenanceTelemetry()`. It also sends
  each row to the optional `onMaintenance` callback.

Between passes, a worker sends only the claim query.

### Durable timer suspension

ADR 0030 reserves **timer wait** for the immutable `task_wait` record. Signal boundaries, human
decisions, child joins, and dependency gates keep separate meanings, although they share storage.

The suspensions below have the same structure. Each suspension clears ownership but does not
close the logical attempt. Each wake path makes the same attempt claimable under a new fence.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/durable-suspensions-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/durable-suspensions-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/durable-suspensions-dark.png">
  <img src="../../site/public/diagrams/durable-suspensions-light.png" width="960" alt="A suspension clears the owner but keeps the attempt; the wake makes it claimable">
</picture>

#### Scheduling a timer wait

`schedule_wait_v2` accepts either a relative bigint duration or an absolute timestamp. It locks the
exact active worker/fence generation. After it gets the runtime lock, it checks lease expiry again.

- The wait name holds 1 to 200 characters.
- A relative duration is 1 through 31,536,000,000 ms (365 days), `MAX_WAIT_DURATION_MS`.
- An absolute target must be finite. The TypeScript and Python SDKs also reject a first target more
  than `MAX_WAIT_DURATION_MS` ahead.

| Case                           | Behavior                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| First future target            | Inserts `task_wait`, changes runtime to wait-marked scheduled state, clears ownership, and emits `wait_scheduled`. |
| First past-due target          | Still recorded, but leaves runtime active and returns elapsed.                                                     |
| Relative replay                | Returns the first stored target even if later configuration supplies another duration.                             |
| Absolute target or mode change | Conflicts.                                                                                                         |
| Reaching an elapsed name       | Emits `wait_replayed`.                                                                                             |

#### Worker suspension

Suspension aborts the cooperative signal of the handler. It exits through private worker control
flow. The heartbeat stops, and the worker slot becomes free for another claim.

If the worker records a suspension and the handler catches its signal and returns, the worker
applies the recorded suspension again.
Every SDK also emits `workhorse.handler.signal_swallowed` at warning severity with
`workhorse.handler.outcome = suspended` (SM-2016). If the handler throws or returns an error other
than the suspension, the worker also applies the suspension, and each of the seven workers emits
the same warning (SM-2066). Go and Rust read an error that wraps the suspension as the suspension,
so they emit no warning for it. TypeScript, Python, Ruby, the JVM, and .NET compare the thrown
error itself. After a continuation the same warning has `workhorse.handler.outcome = succeeded`.
The worker does not settle the source again.
[Worker log differences](../parity.md#worker-log-differences) states why the reading of a wrapped
suspension stays. The shared case
`durable-suspension-that-the-handler-catches-still-suspends` checks in every SDK that the task stays
`scheduled` with no attempt row, and that the replay completes the same attempt (SM-1950).

A `scheduled` answer always ends the handler at the wait in all seven SDKs. Another outcome can win
while the wait request is in flight: a `stale` heartbeat, a `stale` expiry answer, or the end of the
local lease window. The handler still stops, because PostgreSQL parked the task, and the outcome
that won stays. Thus the code after the wait never runs before the wake. The shared case
`timer-wait-suspends-after-a-stale-heartbeat-in-flight` checks this rule in the conformance runner
of every SDK (SM-1929).

Suspension does not call failure or completion and does not increment attempts. Later, normal
promotion makes the same logical attempt claimable with a new fence. Maintenance cadence and worker
availability bound wake latency. There is no exact wall-clock guarantee. Queue health reports the
number of sleeping and overdue waits plus the next durable wake target.

### Checkpoint retries

A checkpoint retry repeats one operation without spending another task attempt. Use a full-tier
task with a handler version, outside a batch. Use read committed isolation. Do not mix checkpoint
permits and checkpoint retries on the same task, even for different names.

1. Call `checkpoint_retry_v1` with `start`, the active worker and fence, a checkpoint name and
   the input fingerprint. Use 1 to 200 characters for the name. Set 1 to 100 starts, including
   the first, and a fixed delay of 1 to 31,536,000,000 ms.
2. For `existing`, return the stored value. Only `execute` authorizes the operation. Workhorse
   counts that start before the operation. A crash can consume a start without a saved result.
3. On success, save the checkpoint with the same fingerprint and fence. On an ordinary operation
   error only, call `checkpoint_retry_v1` with `fail`. Do not do this for cancellation, suspension,
   a stale claim or a failed checkpoint write. If a write has an unknown result, do not repeat the
   operation locally.
4. For `scheduled`, suspend. `schedule_wait_v2` has already set a new timer. Do not sleep or set
   a second timer. The next claim replays the handler in the same attempt. For `exhausted`,
   propagate the operation error. If `start` returns `exhausted`, do not run the operation.
   An unhandled start refusal for exhaustion, changed input or a changed policy ends the task
   without another attempt. A task retry cannot change the stored policy or restore a start.

The counter survives task retries. A second start on the same fence can return `in_flight`.
A failure without a matching start returns `not_started`. Changes to the input or policy return
`input_conflict` or `policy_conflict`. Each task has at most 100 retry names. Each retry timer
counts against the same 1,000 `task_wait` rows as ordinary timers. Either limit can give
`limit_exceeded`. No refusal authorizes a start.

The task timeline shows an ordinary timer wait. The `wait_scheduled` event uses a generated
name, `checkpoint-retry:` followed by a UUID, not the checkpoint name. When promotion releases
the task, `wait_elapsed` uses the same name. The next claim keeps the attempt number.

### Compensation

A compensation requests cleanup if a full-tier task with a handler version fails or ends canceled.
For example, a handler can register a request to release stock before it reserves the stock.

1. Before the external call or the first retry start, call `register_task_compensation_v1` at
   read committed with the active worker and fence. Supply the checkpoint name, input fingerprint
   and cleanup request. Use only `queue`, `type`, `payload` and an optional `handlerVersion`.
   The queue must use the full tier. Each name and version takes 1 to 256 UTF-8 bytes. The JSONB
   payload takes at most 1,048,576 bytes as PostgreSQL text.
   Registration copies the source task's `payload_redact_keys` into the cleanup request.
   Keep sensitive values under the same top-level keys. Operator reads omit these keys even
   after Workhorse prunes the source. The cleanup handler receives the full payload.
   If the source has payload redaction keys, Workhorse records cleanup handler errors as
   `RedactedTaskError`.
2. Proceed only for `registered` or `existing`. The name takes 1 to 200 characters. The first
   registration fixes the position, fingerprint and request. A changed registration or a first
   registration after a checkpoint save or retry start gives `conflict`. A task can register
   100 compensations. The next gives `full`. A cleanup task cannot register another compensation.
3. On each claim, wait for registration to finish before you call the checkpoint. Supply the
   same input, even if it is JSON null. If the input differs or is missing, the handler context
   refuses the checkpoint before it runs the operation.
4. Use the same business key on every start of the operation. Use a different, stable key for the
   reversal. The operation can fail before the provider sees it, or finish after cleanup starts.
   Make cleanup safe in both cases. Workhorse cannot guarantee either external effect.

On a `failed` or `canceled` outcome, `activate_task_compensations_v1` records pending cleanup
in the outcome transaction. Success, a retry and a cancellation request alone do not trigger it.
A [purge](data-model.md#queue-purge) that deletes a task writes no outcome. Cancel or terminate
the source instead. Deletion of the source cannot discard cleanup that is already pending.

Redrive creates a new task without waiting for cleanup of the failed task. Each task registers
its own cleanup. The old cleanup can reverse a new operation that uses the same resource.
Before redrive, confirm that the provider finished the reversal. If the operations must overlap,
give each task a separate resource at the provider. Include the source task ID in the operation
and reversal keys and in the cleanup payload. Keep both keys stable across attempts of that task.

At read committed, `tick_v1` calls `dispatch_task_compensations_v1` independently of the source
worker. Keep ticks running. Each tick tries up to 8 entries. The function accepts a limit of 1 to
32 and uses a 50 ms lock timeout. It enqueues in reverse registration order for each source.
It does not wait for a cleanup task to finish. Execution order can differ. If enqueue fails,
Workhorse records the SQLSTATE and defers that source. The delay starts at 5 seconds and doubles
after each failure up to 3,600 seconds. Other sources can proceed.

An enqueue failure that the dispatcher handles does not set a tick phase error. `tick_v1` ignores
the `deferred` count. Only an error that escapes the dispatcher sets `compensationError` in the
recorded phases. At higher isolation levels, the tick skips dispatch without an error.

Inspect the next pending entry for each source. This read omits `request`, which can contain
sensitive payload values. It shows up to 50 sources in dispatch order.

```sql
SELECT task_id, position, queued_at AS next_dispatch_at, failures, last_error_code
FROM workhorse.pending_task_compensation
WHERE queued_at IS NOT NULL
ORDER BY queued_at, task_id
LIMIT 50;
```

`queued_at` is the next eligible dispatch time, not the first failure time. A null value means
that another entry for the same source must dispatch first. If due entries persist, check that
workers run ticks at read committed. If `failures` increases, use `last_error_code` (SQLSTATE)
to check the destination queue tier and the tick role's grants. A successful enqueue removes the
pending row. It does not prove that the cleanup handler ran or that the provider reversed the effect.

### Permit suspension

A [checkpoint permit](data-model.md#checkpoint-permits) can suspend a full-tier task outside a
batch. The worker coordinates calls within one activation, the run under one claim and fence.

1. Validate arguments, then check cancellation and ownership before a read or a join. For overlapping
   calls with the same name, compare only supplied input fingerprints. The first call selects the
   permit or none. Compatible calls share its value, error or suspension, even with different valid
   options. An ordinary first call does not acquire a permit for a later caller.
2. Serialize only permit decisions. For each new permitted call, check the lease again and use
   `checkpoint_permit_v1`, not a local cache. Set `suspend` only if no permitted operation or save
   is in progress. Release the database connection after the decision.
3. On a committed `granted`, count the operation before the next decision. Check ownership and
   cancellation again before calling the operation. Different operations can run in parallel.
   Count each through `save_checkpoint_v3`. On every exit, decrease the count and notify the worker.
4. On `denied`, stop new permit decisions and continue heartbeats. Wait for the count to reach zero
   without polling or holding a connection. Recheck ownership and cancellation. Repeat the decision
   with `suspend` true. A refill can now give a grant. The drain has no independent timeout.
5. Only `scheduled` triggers [worker suspension](#worker-suspension). Record it before releasing
   other callers. A stale heartbeat does not let the handler continue. A handler that catches the
   signal cannot complete or fail the task instead.

If a permit error escapes the handler, the worker checks wrapped causes before it selects a retry delay.
For `missing_budget`, `no_rate` or `over_burst`, it sends SQL `NULL` to `fail_v2` so the task policy applies.
It ignores any custom worker delay. For `own_budget`, it sends `-1` to stop retries.

Cancellation, shutdown abort, loss of ownership, suspension, execution timeout and deadline stop
callers that still wait. Cancellation of one caller does not cancel the activation.

On every exit from the handler, wait for the pending decision before settlement. If the decision
is `stale` or the commit result is unknown, stop new permit requests for this activation.
Do not repeat the request or start the operation. Only a known rollback allows a bounded resend.
A worker can stop permit requests on any decision error. When it does, callers that joined a
pending call stop waiting promptly if either call uses a permit. In Rust, once any caller uses
a permit, this applies to all callers that wait for the same operation.

After a stale permit decision or stale permitted save, start no new checkpoint callback under
that fence, even an ordinary one. This applies even if the handler catches the error. A stored
read or a save that already committed can still be visible. A stale save on an ordinary checkpoint
alone keeps its usual behavior.

An unknown commit result alone does not block unrelated ordinary checkpoints, stop a callback
that already runs under a valid fence or hide its confirmed save from the initiating caller.
The usual lifecycle rules, explicit caller cancellation and the loss of the handler or its
future still apply.

If the handler returns normally, a stored decision failure prevents completion even if the handler
caught the error. If the handler throws an error or propagates a private suspension signal, keep
that outcome instead. A propagated signal does not cause a `workhorse.handler.signal_swallowed`
warning. Apply the usual cancellation, expiry and suspension rules. Use the fence for settlement
and check ownership if PostgreSQL refuses the write.

After a shutdown abort, the worker must not start a new operation. If an operation already
returned a value, the worker uses the usual fenced save. A save is not a new permit request.
Cancellation can still prevent a save. See [SDK differences](../parity.md#checkpoint-permits).

The application must keep the operation independent. It must not call checkpoint, suspension or
child methods of the handler context or await another checkpoint in this activation. The worker
does not detect cycles. A cycle can last until cancellation or timeout. A permit suspension can
prevent an ordinary checkpoint from saving. A different suspension can also prevent a permitted save.

On `scheduled`, PostgreSQL clears ownership and sets `run_at` to the estimated `wake_at`.
It records [suspension evidence](data-model.md#task_permit_suspension). It preserves the attempt
and its start, adds elapsed active time to `execution_used_ms` and releases concurrency capacity.
The worker releases its slot. The execution timeout pauses. The task deadline does not change.
`run_task_now_v1` returns `waiting`. Neither a signal nor a human decision can resume the task.

`checkpoint_permit_scheduled` and `checkpoint_permit_elapsed` include `name`, `budget`, `cost`,
`denial_count`, `wake_at` and the fence token as a decimal string in `fence_token`. Promotion adds
`reason: "due"`. Neither event contains provider data. `denied` emits no event. There is no timer
record or reservation. `Admin.getWait` and `Admin.listWaits` still read timers only.

After promotion, a new claim checks pause, concurrency and time limits. It charges applicable
queue, key and task budget costs again. The handler restarts in the same attempt under a new fence
and requests another decision. The next refill can go to another caller. Workhorse guarantees
neither order nor progress across queues. If cancellation or the deadline ends the task before
reclaim, `cancel_v1` or `terminalize_deadline_v1` closes history once. It uses the original attempt
start and the last suspending worker, fence and acquisition time, even after promotion.

### Durable signal suspension

`wait_for_signal_v1` takes an advisory lock scoped to task identity and signal name. It then locks
and revalidates the active runtime generation.

Its nullable `p_timeout_ms` selects a shorter boundary than the default or accepted task deadline.
If the caller omits it, the value is `MAX_EXTERNAL_WAIT_TIMEOUT_MS`. Thus the effective boundary is
`LEAST(deadline_at, declaration + COALESCE(p_timeout_ms, 604800000)
milliseconds)`. It inserts `task_signal_wait`, clears ownership, and parks runtime outside the
ready and active indexes.

The worker uses the same private suspension control path as a timer wait. Thus the worker writes no
failure, completion, or attempt-history row. The shared cases
`durable-signal-wait-replays-the-delivered-payload` and
`durable-human-wait-replays-the-completed-decision` check a signal wait and a human wait, and their
replays, in every SDK (SM-1950).

#### Signal delivery

`send_signal_v2` takes the same advisory lock. If a pending row still owns the waiting boundary, it
retains the request. It then changes runtime to ready with a new FIFO sequence. After that, it
notifies workers.

- Competing deliveries serialize at this transition.
- Cancellation, deadline materialization, or another lifecycle transition makes an undelivered row
  stale.
- A delivered row stays replayable through later handler retries. It follows the retention of the
  parent task.

#### Inbox delivery and cancellation

An [inbox send](data-model.md#signal-inbox) and cancellation take the same runtime row lock.
An inbox send can win the lock before an asynchronous cancellation reaches the task.
The signal then stays on the task until task removal. Once the task has a cancellation request,
a new key gives `stale`. An accepted key still gives `duplicate` for the same request while the
task is live and before its deadline. After the task ends, every send gives `stale` until removal.
A redrive copies the handler version but not the inbox. A child does not inherit a handler
version. A named child can use its own version and inbox. A legacy child cannot set a version.
For a child with `cancelWithParent`, a cancellation in `pending_child_cancellation` does not
change the child's inbox until a tick delivers the request. Delivery skips a locked runtime.
If a send wakes the child first, the next delivery acts on the child's new state.

#### External wait health

`pending_signal_internal_v1` combines legacy waits and pending [inbox receives](data-model.md#signal-inbox).
Health and queue metrics count both as signals. They do not count buffered signals as waits.
The rejection count covers only delivery attempts that write rejection events, not inbox refusals.

`QueueHealth.externalWaits` reports `pendingSignals`, `pendingHumanDecisions`, `overdue`,
`oldestPendingAgeMs`, `rejectedDeliveries`, and `capped`. `rejectedDeliveries` counts rejection
events since `p_rejected_since`. The SDKs pass the time `EXTERNAL_WAIT_REJECTION_WINDOW_MS`
(86,400,000 ms, 24 hours) before now. The SQL default is also one day.

Separate scans read at most 10,001 rows of each of these:

- pending signals;
- pending human decisions;
- overdue signals;
- overdue human decisions;
- recent rejection events.

Counts cap at 10,000. `task_event_rejected_delivery_idx` restricts rejection scans by event type and
time. Thus health and metrics never scan unrelated retained events.

An overdue row adds the critical `overdue-external-waits` reason until the deadline reaper
materializes it. `WorkhorseMetricsObserver` exports `workhorse.wait.pending`,
`workhorse.wait.overdue`, and `workhorse.wait.delivery.rejected` by queue and the bounded `signal`
or `human` kind only.

### Published state and task updates

A handler publishes a JSON value for callers to read and decides requests to change it. Use a
full-tier task with a handler version. Use read committed isolation for writes. Authorize callers
in the application. The actor identifies a caller but does not give permission.

1. On each claim, call `publish_task_state_v1` with the same initial state. The first publication
   starts at revision 0. A repeat preserves the latest value and revision. A changed initial value
   gives `conflict`. `get_task_state_v1` returns a row only for the current published fence on an
   active, unexpired claim without a cancellation request. A wait, a lost lease or a terminal
   outcome gives no row. This is not a read of progress or handler memory.
2. Call `request_task_update_v1` with the task ID, exact handler version, stable request UUID,
   authenticated actor and input. Use 1 to 200 characters without surrounding spaces for the actor.
   A new request needs a live publication or a matching pending receive for that publication.
   Otherwise it can return `unavailable`. A route mismatch gives `stale`. A matching repeat returns
   the retained status. A changed actor or input for the same UUID gives `conflict`.
3. Call `receive_task_update_v1` with a stable receive ID of 1 to 200 characters without surrounding
   spaces. The private mailbox shares the [signal inbox](data-model.md#signal-inbox) limits.
   Plain signals cannot send or consume updates. No existing application mailbox name changes.
   If no update is ready, `waiting` suspends the task until delivery or the earlier of the task
   deadline and 7 days. A deadline ends the task, not just the receive.
4. For `delivered`, use the request ID and actor from the delivery, never from the input. Decide
   requests in order. A new receive before the previous decision gives `out_of_order`. On replay,
   skip a decision that already reports `applied` or `rejected`.
5. Call `acknowledge_task_update_v1` with the same receive ID, request ID, current revision,
   decision, state and result. A missing delivery on this fence gives `not_delivered`. `applied`
   replaces the state and increments the revision. JSON `null` is a value. For `rejected`, pass
   SQL NULL for the state. Rejection keeps the state and revision. Both decisions require a JSON
   result and commit with the receipt. A changed decision on replay or a wrong revision gives `conflict`.

If the handler waits first, the task timeline shows `signal_waiting`, `signal_received` and,
on replay, `signal_replayed`. These inbox events use `name = workhorse.update` and the receive ID.
An application mailbox can have the same name. The `is_task_update` flag in `task_signal_inbox`
separates the two. A signal event does not show the handler's decision.

Read `get_task_update_v1` by task ID and request UUID, even after the claim ends. An undecided
request is `pending` until cancellation or a terminal outcome. It then reads `closed` with reason
`canceled`, `failed` or `finished`. A decision keeps its status and result. Deleting the task
removes the receipts. A missing receipt does not authorize a new request.

Each task can keep 64 receipts, including decided requests. A new request at this limit gives
`full`. Reservations and deliveries also count toward the 1,000 inbox rows per task. A new row
above that limit gives `limit_exceeded`. State, input and result each use at most 65,536 bytes
as PostgreSQL JSONB text.

### Human decision suspension

`wait_for_human_v1`:

1. Serializes on the stable task and token name.
2. Validates the active fence.
3. Stores bounded decision context and the effective optional `p_timeout_ms`.
4. Parks the runtime without closing the logical attempt.

It computes that boundary in the same way as `wait_for_signal_v1`. This includes the
`MAX_EXTERNAL_WAIT_TIMEOUT_MS` default if the caller omits `p_timeout_ms`. A replay must provide
equal JSON context.

`complete_human_wait_v1` serializes competing operator results. It retains the first accepted
completion. In the same transaction, it moves the runtime to ready and notifies workers. The handler
restarts from entry and receives that retained result at the named wait.

### Claim

A claim moves admissible ready work to active under a new fence.

#### Entry points and limits

- `Queue.claim` uses `claim_v1`, which is `claim_many_v1` with a limit of 1. `claim_many_v1` is
  `claim_many_v2` with a null task-type filter ([Task-type filter](#task-type-filter)).
- `claim_many_v2(queue, worker, limit, lease_ms, task_types)` accepts a limit from 1 through 100 and a lease
  from 100 through 86,400,000 ms.
- On either tier, if either value is NULL or outside its range, `claim_many_v2` raises before any
  lock. Since migration 0047, every function that bounds a required limit or lease rejects NULL in
  the same way.
- On a fast-tier queue, `claim_many_v2` branches to `fast_claim_v2` instead ([Fast
  claim](fast-tier.md#fast-claim)).

A claim skips a ready row that another transaction locks. `heartbeat_many_v2` does not wait for the
lock of a settlement, so it does not hold the row of a settled task. A `heartbeat_many_v1` call of an
old worker can still hold that lock for a short time ([A renewal that meets a
lock](#a-renewal-that-meets-a-lock)).

One runtime update changes the selected row to active. It writes the worker, global fence,
acquisition, heartbeat, and expiry data. The same transaction appends the claim event before it
returns these values:

- identity;
- payload;
- normalized `retryPolicy`;
- contract version;
- result limit;
- error-redaction flag.

No transaction stays open while user code runs.

#### Claim clock

`claim_policy_batch_v3` reads `clock_timestamp()` two times in each claim round, including a
full-tier claim from `claim_one_v1`:

1. Admission reads the clock after its advisory locks. The active-lease count, the deadline filter of
   the ready window, the deadline test of the activating update, the token room, and the charge of
   the admission shards use this first sample.
2. After the row locks of the picked rows, the claim locks their `task` rows `FOR KEY SHARE`, in
   identity order. The lock can wait for a transaction that holds a task row. The activating update
   tests the deadline with the first sample, so it activates every picked row. Thus the foreign key
   check of the claim event takes the same lock on each of these rows and finds it held. The claim
   takes no row lock and writes no WAL record that the claim before migration 0094 did not take.
3. Then the claim reads the clock again. `acquired_at`, `heartbeat_at`, `expires_at`, the first
   `attempt_started_at`, `attempt_timeout_at`, `updated_at`, the `expires_at` of the claim event,
   and the charge of the key and budget buckets use this second sample.

A deadline that passes during the wait in step 2 does not stop the activation, as before migration 0094. The claim returns that task with its `deadline_at`.

A key or budget bucket refills from its stored row, so its charge at the later sample never takes
more tokens than admission counted. The shard charge stores the token count that admission read, so
it keeps the first sample.

These waits can still come after the second sample, so a long one still shortens the lease:

- the insert and the update of a key bucket in `rate_limit_bucket`, which wait for a concurrent
  transaction that holds the same row;
- the update of a budget bucket in `budget_bucket`, which waits only for a transaction outside the
  budget advisory lock;
- the insert of the claim event in a `task_event` partition.

`SKIP LOCKED` passes over a locked row, but a row lock can still wait for the update chain of a
concurrent transaction. The full-tier claim sets no `lock_timeout`. Before migration 0094 (schema
version 93), the lease came from the first sample, so after a long wait the returned
`lease_expires_at` could already be in the past (SM-1963). `fast_claim_v2` limits its wait with a
`lock_timeout` ([Fast claim](fast-tier.md#fast-claim)).

#### Isolation requirement

Every claim entry point, `claim_v1`, `claim_many_v2`, and `complete_many_and_claim_v2`, requires
read committed isolation.

Admission counts active leases after it takes its locks. Only a statement snapshot taken after those
locks sees the committed lease of a concurrent claim. Under repeatable read or serializable, the
transaction snapshot can be older than the lock wait. Then two claims could both admit work past
the `maxActive` of a shared budget.

Since migration 0048, each entry point raises SQLSTATE `0A000` before any lock unless
`transaction_isolation` is `read committed` or `read uncommitted`. PostgreSQL runs
`read uncommitted` as read committed.

An enqueue accepts every isolation level, because an application can enqueue inside its own
transaction. The tier of the queue decides which table gets the task, and the tier is valid only
under the shared tier lock of `lock_queue_tiers_v1`. At read committed, the tier read after that
lock takes a new snapshot. A repeatable read or serializable transaction reads its first snapshot,
which can be older than a tier change. Since migration 0094 (schema version 93), such a transaction
first inserts each missing `queue_control` row with `ON CONFLICT DO NOTHING`, then locks each row
`FOR SHARE`:

| Event after the snapshot of the enqueue transaction                                     | Result of the enqueue                   |
| --------------------------------------------------------------------------------------- | --------------------------------------- |
| No tier change                                                                          | The enqueue continues.                  |
| A tier change updated the `queue_control` row                                           | The lock fails with SQLSTATE `40001`.   |
| Another transaction inserted the `queue_control` row: a tier change or a second enqueue | The insert fails with SQLSTATE `40001`. |

Outside read committed, `lock_queue_tiers_v1` also raises `queue name must contain at most 256
UTF-8 bytes` for a longer queue name that an earlier release accepted, before any write. No
`queue_control` row can protect the tier read of such a queue, so a redrive of its task at these
levels fails instead of writing it to a tier that the queue no longer has.
`add_task_group_members_v1` takes the tier locks before its row locks. A purge inserts the
`queue_control` row of its queue before it locks the tasks of that queue, so the add waits for the
purge before it locks a prerequisite. If the purge commits first, the add fails with SQLSTATE
`40001`.

At these levels, a transaction that inserts a `queue_control` row holds it until it commits. A
second transaction that inserts the same row waits for the first. Thus each enqueue call takes its
locks in one order. It takes the key locks of `idempotency`, `debounce`, and `throttle` first, in
scope and key order. Then it takes the tier locks in queue name order. Then it takes the row locks.
Since migration 0103 (schema version 102), these calls follow that order outside read committed
(SM-2006):

| Call                        | Change of migration 0103                                                           |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `add_task_group_members_v1` | Takes the key locks of its requests before the tier locks.                         |
| `enqueue_many_v1`           | With a debounce or throttle member, locks the tier of every member before any row. |
| `cancel_task_group_v1`      | Locks the tiers of the callback queues of the group before the member rows.        |

`enqueue_batch_v1` already took its key locks before its tier locks. Before migration 0103, a call
could hold a key or a row and wait for the uncommitted row of another transaction. That
transaction waited for the same key or row. PostgreSQL then ended one transaction with `40P01`. At
read committed a tier lock takes no row lock, so these calls run as before. A read committed
enqueue takes no new lock and runs no new statement.

These cases stay ([ADR 0124](../decisions/0124-keep-the-lock-order-cases-that-end-one-transaction-with-a-deadlock.md)).
In each one, PostgreSQL ends one transaction with `40P01`, and that transaction rolls back
completely, so it commits no task change. The other transaction can commit. The caller can run the
ended transaction again. Each case except the last needs a transaction outside read committed,
because only there does a tier lock take a row lock. No worker runs at those levels. A caller that
selects them must already run its transaction again after `40001`, and `40P01` asks for the same
action.

- A transaction inserts the `queue_control` row of a queue in one call. It takes a key in a later
  call, so it holds the row before the key. A second transaction holds that key and waits for the
  row. One call cannot change an order that spans two calls.
- A terminal transition of the last member of a group holds the member row and then enqueues the
  callback. A repeatable read `cancel_task_group_v1` holds the new `queue_control` row of the
  callback queue and waits for the member. The cycle needs the transition outside read committed
  too. If the transition runs at read committed, its callback enqueue takes no row lock, and the
  cancel fails with `40001`. Before migration 0103, the cancel waited for the member first and
  failed with `40001`.
- A terminal transition of the last member can also deadlock with a purge of the callback queue,
  if that queue has no `queue_control` row. The purge inserts the row first. Then it waits for a task of that
  queue that the transition holds. That task is a dependent of the member that the resolver locked,
  or the member itself if it is not `active`. This applies to `complete_v1`, `fail_v2`, `cancel_v1`,
  `acknowledge_cancel_v1`, lease expiry, and the deadline of the last member. A worker runs each of
  them at read committed, because each claim entry point requires it. Thus the case needs a caller
  that runs a transition in its own transaction outside read committed.
- A child task create locks the parent row before the tier lock of the child queue. Assume that the
  child queue has no `queue_control` row. Then an enqueue to the child queue that names the parent
  as a prerequisite inserts the row first and waits for the parent. A purge of the child queue does not form this cycle, because a purge never locks
  an `active` parent.
- The cancels of a purge also take a tier lock after a row lock.
- A direct call of `enqueue_debounce_v1` or `enqueue_throttle_v1` takes the tier lock before the
  key lock. Each SDK calls them only through `enqueue_many_v1`, which takes the key locks and the
  tier locks first.
- A `cancel_task_group_v1` and a purge lock their tasks in identity order. A dependent can sort
  below its prerequisite, with both in the set. A cancel of the prerequisite in another transaction
  locks the prerequisite first and then the dependent. This case also occurs at read committed. It
  has the same order as the purge case of [Keyed debounce](#keyed-debounce).

`FOR KEY SHARE` does not detect the update, because `tier` is not a key column. A read committed
enqueue takes no row lock, so producers on one queue do not share a row lock. Before migration
0094, a repeatable read enqueue could write a full-tier task to a fast-tier queue, and no claim
found it (SM-1942).

`set_queue_tier_v1` checks for live tasks after its exclusive tier lock. Since migration 0094, it
raises SQLSTATE `0A000` with `Workhorse tier changes require read committed isolation, not
<level>` unless the isolation is read committed or read uncommitted. Otherwise its checks could
read a snapshot from before the lock.

`set_queue_retry_policy_v1` writes the `queue_control` row of its queue. Since migration 0111
(schema version 110), it takes the shared tier lock of the queue before that write, in the order of
`set_queue_tier_v1` and an enqueue. Thus a transaction that sets a default and then enqueues on
the same queue does not end with `40P01` when a tier change waits between the two calls. Other
compositions of queue administration calls in one transaction can still end with `40P01`, so each
such call runs in its own transaction
([Operations: Queue administration transactions](operations.md#queue-administration-transactions)).

#### Admission policies

`claim_v1` takes shared advisory locks for concurrency and rate-policy deployment. It then reads the
matching policy rows without locking them. On a governed queue, it then holds at least one
[admission shard](data-model.md#admission_shard). It computes acquisition and lease timestamps after
those locks, which can block.

| Policy                | Selection                                                                                                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No concurrency policy | Selects the first compatible ready rows in strict priority order.                                                                                                                                                                                                                                |
| Concurrency policy    | Counts only unexpired active rows through a partial index of the active rows of the queue and stops when its held shards are full. A per-key count uses `task_runtime_active_queue_key_expiry_idx`. The queue count can use it or `task_runtime_active_queue_shard_idx`, as the planner chooses. |
| Rate policy           | Refills the held shards from PostgreSQL time and returns null when they hold no whole token.                                                                                                                                                                                                     |

The concurrency count limits dispatch. It is not a mutual exclusion lock, also while every lease is
live. The count reads the active rows with no row lock, and it compares `expires_at` with the claim
clock. A renewal through `heartbeat_many_v2` or `heartbeat_v2` locks its row, reads the clock, and
extends `expires_at` if the lease is still live. Until the renewal commits, a claim reads the old
`expires_at`.

1. A renewal reads the clock just before the lease ends.
2. A claim reads its clock after the lease ends, before the renewal commits.
3. The claim counts the lease as expired and can start one more task.
4. The renewal commits, and both leases are live.

Thus the queue can go above `max_active`, and a key above `max_active_per_key`, by one task for each
such overlap. The window lasts from the old `expires_at` of the lease to the commit of the
renewal. A longer commit, for example on a synchronous replica, makes the window longer. A queue
with `max_active` of 1 therefore does not give one handler exclusive access. Lease recovery is safe in the same window,
because `recover_expired_v1` locks the row with `FOR UPDATE SKIP LOCKED` and tests `expires_at`
again.

Priority dispatch has no aging or fair-share control. A sustained stream of higher-priority ready
work can starve lower-priority rows in the same queue.

##### Cost of the admission count

Each round of a claim on a governed queue counts the unexpired active leases of each shard of the
queue. The count has no `LIMIT`, because the claim needs the room of each shard. Thus it reads each
unexpired active lease of the queue. A round that borrows shards reads them again. On a queue with a
concurrency policy, the active leases are at most about `max_active`. Thus the cost of a claim grows
with `max_active`, which accepts up to 1,000,000. A queue with a rate policy and no concurrency
policy runs the same count, and no policy limits its active leases. A queue with no policy row runs
no count.

The cost follows the leases that are active, not the limit. A queue with a high `max_active` and few
active leases reads few rows. The maintainer kept this count. A stored count for each shard would
add one write to each claim and each release
([SM-2032](https://linear.app/stablemates/issue/SM-2032)). The measurement there holds no plan of
the claim count. It holds only the time of one claim of 100 rows on a queue with about 990,000
active leases. `task_runtime_active_queue_shard_idx` did not change that time.

If a queue needs a very large limit:

1. Set `max_active` to the number of tasks that the queue must run at one time, not to a value
   that only removes the limit.
2. If the limit only protects a resource that some of the tasks use, put those tasks on a queue of
   their own with the limit, and keep the other tasks on a queue with no concurrency policy.
3. If the work does not need a limit, remove the concurrency policy. Then a release runs no count.
   A claim also runs no count, unless the queue keeps a rate policy.
4. Claim more tasks in one call. A batch counts once for each round, not once for each task.

A release below the limit has a similar count. See [Count cost](#count-cost).

#### Budgets

If the first 100 compatible ready rows name budgets, `claim_policy_batch_v3` also takes one
exclusive advisory lock for each budget name. It takes them in name order, before it reads the
clock. See [`budget`](data-model.md#budget-and-budget_bucket).

- It checks the available tokens and the free concurrency slots separately for each locked budget.
  It can skip a blocked budget inside the same 100-row window.
- Claims of unrelated budgets do not serialize.
- A queue with no budget-named ready work takes no budget lock.
- A claim locks no ready row that it skips because a budget is full.

[Checkpoint permits](data-model.md#checkpoint-permits) share the budget lock and rate bucket
with claims. They do not consume concurrency capacity.

#### Key limits and the policy window

If a key limit or a named budget applies, `claim_policy_batch_v3` checks up to 100 ready rows per
round. It orders them by priority descending, FIFO sequence, and task identity. A claim with a
task-type list inspects the first 100 rows of the listed types among the first 1,000 ready rows with a compatible route
([Task-type filter](#task-type-filter)). In this section, "the first 100 ready rows" means that
window. It selects the
earliest candidate whose queue-scoped key has concurrency capacity and a rate token.

- Saturated or throttled candidates stay ready. Thus later admissible work can continue without an
  unbounded prefix scan.
- The transaction consumes queue and key tokens only after its runtime update selects a candidate.
- Competing worker processes serialize on each shard lock. Thus one durable token admits one start,
  even if claims overlap.
- From schema 140, if a full window admits nothing, the claim can retry once. It must hold a
  budget lock for a budget with no free slot or less than one token. For the rest of the claim,
  it excludes those budgets from the lock sample and the window. A missing lock alone does not
  qualify. Neither does a full key or a cost above the burst. A positive token balance of at least
  one token does not trigger a retry just because the first task costs more than the balance.
- The retry selects up to 100 candidates among the first 1,000 route-compatible ready rows, even
  without a task-type list. It applies the same filters, order and admission rules. It never waits
  for another budget lock. If the retry admits nothing, the batch ends. Tasks beyond that bound
  can still wait for earlier tasks to leave the ready state.

That window reads without locking. `claim_policy_batch_v3` takes a row lock, with
`FOR NO KEY UPDATE SKIP LOCKED`, only on the candidates that it admits. Thus, if a claim admits
nothing, another claim can lock every row that it read.

The admission decision cannot become stale between the read and the lock. Every rule that skips a
row holds a lock until the claim transaction ends:

- `max_active_per_key` and a per-key rate cap give the queue one admission shard. The claim holds
  the lock of that shard.
- A budget holds `workhorse:budget:<budget_name>`.

`pnpm benchmark:saturated-claim` measures a claim on a queue whose keys are all saturated. The claim
writes no row lock and one WAL record. The earlier window lock wrote 100 row locks and 101 WAL
records.

#### Batched admission rounds

On every full-tier queue, `claim_many_v3` admits the batch as a set through `claim_policy_batch_v3`.
Each v2 function calls its v3 function without a version map. Only an admitted task with a budget
gets [claim budget evidence](dashboard.md#claim-budget) in its `claimed` event.
Before schema version 41, a queue with no concurrency or rate-limit policy row called `claim_one_v1`
once per task. That repeated the policy locks, the budget sample, and the key-bucket prune for every
start (SM-948).

The batch takes the same shared advisory locks once and reads both policies. On a governed queue,
it then computes the shard count and a home shard, `pg_backend_pid() % shards`. If the stored
`admission_shard` rows do not match that count, it calls `rebalance_admission_shards_v1` and holds
every shard. The batch then runs rounds. Each round:

1. Locks the budgets in the [policy window](#key-limits-and-the-policy-window) in name order. Only a first round that did
   not rebalance waits for each lock. Any other round uses `pg_try_advisory_xact_lock` and skips a
   budget that it cannot lock. A queue with no ready row that names a budget skips this sample.
2. In the first round, takes the first shard lock that it can get at once, starting at the home
   shard. If every shard is already locked, it waits for the home shard. If a batch must not wait
   for locks, it returns nothing instead and publishes the queue on `workhorse_tasks`.
3. Reads the clock once. The first round also prunes up to 100 fully refilled key buckets.
4. Reads every shard's room and refilled tokens:
   - A shard's room is its concurrency share minus its unexpired active leases.
   - A shard's tokens are its refilled balance, capped at its rate share.
   - The held room is the room of the held shards. Each shard that the batch does not hold and that
     is over its share reduces the held room. That overdraft comes from leases that were counted on
     a shard before a rebalance.
   - The held tokens are the whole tokens of the held shards.
   - The room of the queue is the smallest of the held room, the held tokens, and the remaining
     limit.
5. If that room is less than what the whole queue could start, borrows other shards. It starts at
   the home shard. Without waiting, it tries the lock of each shard that it does not hold and that
   has room and tokens. It stops when it holds enough. The home shard is included, because the
   first round can have skipped it. It then reads the shards again. The batch never counts a shard
   that another claim holds. Thus the batch never spends room that another claim can be spending. A
   round with no room ends the batch.
6. Reads up to 100 ready rows without locking, in priority, sequence, and task-identity order.
   On [retry](#key-limits-and-the-policy-window), it omits exhausted budgets before it takes those rows.
   It computes each key's room from `max_active_per_key` and the key bucket. It
   skips a budget that the claim did not lock. For each locked budget, it skips rows whose cost
   exceeds the burst. Among otherwise eligible rows, the count through this row must fit the
   free slots under `budget.max_active`. The sum of costs through this row must fit the tokens in
   `budget_bucket`. See [Counting and charging](data-model.md#counting-and-charging).
   A round with no `max_active_per_key`, no
   `per_key_limit`, and no locked budget skips the window instead. Such a direct round locks the
   first ready rows, up to the room of the queue, with `FOR NO KEY UPDATE SKIP LOCKED`. It keeps
   them up to the first row that names a budget. Reading past a budget that the claim never locked
   has no bound. It ends the batch after step 8.
7. Locks fitting rows, up to the room of the queue, with `FOR NO KEY UPDATE SKIP LOCKED`.
   Thus the key-share lock of a dependent enqueue hides no ready row. It
   allocates their fences from `fence_token_seq` in ascending order, activates them in one update,
   and appends one claim event per row. The update sets `admission_shard` for each row. It fills
   the room of the held shards in held order. If no concurrency policy applies, every row takes the
   first held shard.
8. Charges the held shards, in held order, each key bucket, and each budget bucket once for the
   starts that it admitted. Only the named bucket charges the sum of the costs instead of the
   number of starts. A shard gives at most the tokens that it holds. A missing bucket starts
   full. Refill never runs from a clock ahead of the claim.

A round returns its rows in fence order. The batch stops in these cases:

- It fills the limit or the queue's own room.
- The window held every ready row, and the round activated every fitting row. The exception is a
  row with both a limited key and a limited budget. Only that combination can leave a greedy
  admission incomplete within one round. In that case, the batch runs another round.

The batch reads the policy rows only after it holds the shared deployment locks. Thus, if a policy
is synchronized before the batch starts, the policy applies to the batch. A queue with no policy
row, no per-key rule, and no locked budget runs one direct round.

A batch can stop when its held room is full, while a shard that it could not lock has room. In that
case, the batch publishes the queue on `workhorse_tasks` before it returns. Another worker claims
that room after the holder of the shard commits. Thus a queue with room never waits longer than one
claim round.

#### Plan caching

The declarations of `claim_many_v3` and `claim_policy_batch_v3` include
`SET plan_cache_mode = force_generic_plan`. Their statements over the batch arrays have a
pessimistic generic row estimate. Thus, under the default mode, PL/pgSQL planned them again on every
call. That planning doubled the latency of a limit-1 policy claim. Every such claim holds a shard
lock.

### Worker concurrency and lifecycle

#### Worker options

`WorkerOptions.concurrency` accepts an integer from 1 through 100 and defaults to 1. The worker
exposes the configured value as readonly `worker.concurrency`. `worker.runtimeState()` returns the
process-local snapshot `WorkerRuntimeState`. It is an operational view of this object, not durable
liveness or membership state. It has six fields:

| Field            | Value                                                                          |
| ---------------- | ------------------------------------------------------------------------------ |
| `concurrency`    | The configured `WorkerOptions.concurrency`.                                    |
| `activeSlots`    | The claimed tasks that this worker executes now.                               |
| `paused`         | True if `locallyPaused` or `remotelyPaused` is true. Either one stops claims.  |
| `locallyPaused`  | True after a local `pause()` call and until `resume()`.                        |
| `remotelyPaused` | True while the last successful registry refresh read back an operator pause.   |
| `draining`       | True after `stop()` or a run failure, until the run ends and no task executes. |

The two pause sources are independent ([Pause, resume, and stop](#pause-resume-and-stop)).

The constructor requires a safe integer for every timing and limit option. Thus `NaN`, the
infinities, and fractions throw before any queue operation.

| Option                     | Accepted range                                                   |
| -------------------------- | ---------------------------------------------------------------- |
| `leaseMs`                  | 100 through 86,400,000.                                          |
| `heartbeatMs`              | 1 through 2,147,483,647, and less than `leaseMs`.                |
| `pollMs`                   | 1 through 2,147,483,647.                                         |
| fixed `retryDelayMs`       | 0 through 2,147,483,647.                                         |
| `maintenanceIntervalMs`    | 100 through 2,147,483,647.                                       |
| `maintenanceRoutinePollMs` | 100 through 2,147,483,647.                                       |
| `registryIntervalMs`       | 0, which opts out of registration, or 100 through 2,147,483,647. |
| `scheduleCatchupLimit`     | 1 through 10,000.                                                |

A `retryDelayMs` callback must return `undefined` or a safe integer from 0 through 2,147,483,647.
`undefined` defers to the persisted retry policy of the task. The worker checks the result after a
handler failure and before `fail_v2`. Any other result, such as a fraction, `NaN`, or `-1`, rejects
the worker run before the failure write. Thus a jittered delay must be rounded and capped. The
other six SDKs use the same range. Their duration types round to the nearest millisecond, half up,
before the check, and no SDK clamps
([ADR 0111](../decisions/0111-define-one-retry-delay-override-range.md)).

The default of `leaseMs` is 30,000 ms. The default of `heartbeatMs` is
`max(100, floor(leaseMs / 3))` ms. The smallest supported `heartbeatMs` is 100 ms. The worker
accepts a shorter value, but it does not keep its leases reliably on a loaded host ([Supported
heartbeat interval](#supported-heartbeat-interval)).
`maintenanceIntervalMs` defaults to 1,000 ms.

#### Queue set

- `WorkerOptions.queues` accepts one or more non-empty queue names. The worker merges duplicate
  names into one entry and keeps the order of first occurrence.
- `WorkerOptions.queue` stays the single-queue compatibility option.
- If the caller supplies both options, the worker throws.
- If the caller omits both options, the worker uses `WorkerQueueApi.defaultQueue`.

The SDK generates one opaque ID from the host name, process ID and a fresh UUID v4 before the
worker can claim. It keeps the ID for the life of the object, including runs without registration.
Only a later run of the same object can reuse that ID. In Python and Ruby, construct the worker
in the child after a fork. See [restart behavior](../parity.md#restart-of-one-worker).

One worker identity, pause state, and `concurrency` budget cover the complete configured queue set.

#### Dispatch loop

Each claim requests a number of slots through `claim_many_v2`. Every task in the batch passes
ordering, policy, rate-token, and fence checks inside that call. The batch admits the tasks in the
batch in rounds ([Claim](#claim)). The worker advances the queue cursor after every batched queue
attempt. Each claimed task starts one independent per-task handler task. On a queue whose tier
probe answers fast, the worker claims and completes through `complete_many_and_claim_v2` instead
([Workers on a fast-tier queue](fast-tier.md#workers-on-a-fast-tier-queue)).

`dispatchLoop` in `typescript/core/src/worker.ts` keeps more than one claim in flight, as [ADR
0076](../decisions/0076-keep-overlapping-batched-claims-in-flight-to-fill-worker-slots.md) decides
for every SDK. A claim in flight reserves its limit. The free slots are `concurrency` minus the
running handlers minus the reserved slots.

- If no claim is in flight, any free slot starts a claim for all free slots.
- If a claim is in flight, another claim starts only when the free slots reach
  `dispatchRefillBatch(concurrency)`, which is `ceil(concurrency / 4)`. Thus at most four claims
  are in flight.
- The loop waits for the first finished handler, returned claim, or wake. It never awaits a claim
  inline.

A fused claim on the fast tier asks only its own queue. A worker with more than one queue therefore
gives up one fused refill when another queue had no claim for one fairness interval
([Fast tier: Queue fairness](fast-tier.md#queue-fairness)).

When `dispatchLoop` starts a handler or a claim, it attaches exactly one settlement reaction to its
promise. That reaction puts the settlement in a queue and wakes the loop. The loop observes the
queue in arrival order and never races the pending promises. Thus a handler that runs for hours
does not collect one reaction for each short task that runs next to it.

A Go `Worker` can run again after `Run` returned `ErrShutdownIncomplete`. The handlers that an
ended run abandoned still run, and each one keeps its slot until it returns. The free slots of the
new run thus also exclude the handlers of every ended run, so the handlers of all runs stay within
`Concurrency`. When one of those handlers returns, it wakes the dispatch loop of the new run. The
loop counts the freed slot at once and applies the rules above, without the wait for the next poll.
`RunOnce` claims nothing while those handlers hold every slot. A claim asks only for slots that are
free now, so the loop never waits for a slot, and its stop stays inside its deadline.

A claim counts as empty if it returns no row. After an empty claim, the loop starts no claim until
the poll deadline or until a dispatch wake that is newer than that claim. A claim that returns only
rows of unhandled types, which it releases through `release_owned_v1`, starts a release run. When
the run ends, it counts as one empty claim, as [Continuous loop](#continuous-loop) states.

The TypeScript worker measures the poll deadline, the `maintenanceIntervalMs` and
`maintenanceRoutinePollMs` cadences, and the `registryIntervalMs` refresh on `monotonicNow()`.
Thus, if the wall clock of the worker steps forward or backward, these intervals do not change.
Telemetry timestamps, such as `observedAt`, stay wall-clock times.

The notification claim delay of `NOTIFICATION_CLAIM_DELAY_MS` applies only while
`consecutiveEmptyClaims` is above zero. It spreads idle workers and does not slow a busy worker. A
dependency release sends a notification on every completion. A busy worker that paid the delay on
each claim spent most of a chain or fan-in run asleep. The delay runs inside the claim. If the
worker paused or stopped during the delay, the worker never sends the claim. This also applies
when an error ends the dispatch loop during the delay.

If a claim returns tasks after `stop`, `pause`, a handler failure, or a claim error, those tasks
still run. Each of these tasks holds a lease. On stop, the loop drains every claim in flight, runs
the tasks that they return, and then awaits every handler. Most SDKs stop the wait for a claim at a
deadline, as [Statement bounds](#statement-bounds) states.

The runtime fixture `busy-worker-refills-slots-with-overlapping-batched-claims` pins, in every SDK:

- the claim limits 8, 1, and 2 at concurrency 8;
- two claims in flight;
- at most 0.75 claims per task.

This limits claim and connection pressure, but it does not serialize user handlers. A handler
slot stays active through completion, retry/failure handling, or durable-wait suspension. Every
active task owns its own worker heartbeat registration, abort controller, fence checks, and final
transition.

#### Batch handlers

`Worker.handleBatch(type, { maxSize, lingerMs }, handler)` registers one `BatchHandler` for a task
type.

- `maxSize` is a safe integer from 1 through 100 and cannot exceed `WorkerOptions.concurrency`.
- `lingerMs` is a safe integer from 0 through 60,000.

Tasks in ordinary active slots rendezvous in the type's process-local coordinator. A full batch
dispatches immediately. A partial batch dispatches after its first task has waited `lingerMs`.
This timer does not depend on `LISTEN` notifications.

If the abort signal of a waiting task aborts, for example after a cancellation or a lease loss, the
coordinator removes that task from the batch at once. The task settles with the abort reason, and
the callback never gets it. If no task waits after the removal, the coordinator clears the linger
timer. The other waiting tasks keep their arrival order and their dispatch.

The workers of the other six SDKs apply the same rule to a waiting task. Each SDK section of the
schema and SQL protocol page names the error that the removed task settles with:
[Python](schema-and-protocol.md#python-batch-handlers),
[Ruby](schema-and-protocol.md#ruby-batch-handlers),
[JVM](schema-and-protocol.md#jvm-batch-handlers), and
[.NET](schema-and-protocol.md#net-batch-handlers). The Go and Rust workers return the cancellation
error of the task.

In all seven SDKs, the rule also applies to the shutdown cancellation at the end of the drain grace.
In TypeScript and Python, the process runner sends that cancellation before the process exits. A
task that still waits at that point leaves its batch, and the callback does not run it. The worker
releases that task to its queue without a charged attempt. In Ruby, the JVM, and .NET, the drain
flush dispatches a lingering batch before that point when all its tasks have arrived.

A task stops waiting when the coordinator selects it for a batch. After the selection, the callback
owns the outcome of the task, also while the dispatch evidence is written. If the signal of a
selected task aborts, the callback gets the task. The callback can read the abort signal in its
context.

Every `BatchHandlerItem` keeps its payload and a `BatchHandlerContext`. This context omits `sleep`,
`sleepUntil`, `waitForSignal`, `receiveSignal`, `waitForHuman`, `runChild`, and `runChildren`. A task in the batch
cannot suspend while the shared callback owes an outcome for every task in the batch. The context
keeps the task, abort signal, checkpoint reads and writes, wait reads, and progress reads and
writes.

The coordinator sorts the tasks in the batch by priority descending and coordinator arrival order.
One invocation contains only tasks of the same configured queue and registered task type.

The handler returns one `BatchHandlerOutcome` for each task in the batch, in the same order:

- `{ status: "succeeded", result }` submits the result of that task.
- `{ status: "failed", error }` submits the failure of that task through its persisted retry policy
  and remaining attempt budget.
- A thrown error, non-array return, wrong outcome count, or invalid outcome rejects every task in
  the batch. Each per-task execution path still submits that failure under its own fence.

##### Batch admission

PostgreSQL admits each task in the batch inside `claim_many_v2` before the process-local
rendezvous. The batch is not an atomic admission unit. Every admitted task in the batch consumes:

- one worker slot;
- one queue or keyed active count;
- one queue rate token and one keyed rate token, when the matching policy applies;
- one active slot under a named concurrency limit and the full cost under a named rate limit,
  when each limit applies.

Thus a policy can produce a partial batch. During linger time, each admitted task in the batch
continues to consume its lease and policy capacity. Priority controls PostgreSQL admission first.
The sort of the coordinator only orders the tasks in the batch that PostgreSQL already admitted.

The fenced SQL transitions release the policy capacity of each task in the batch after completion,
failure, cancellation, expiry, or recovery. A stale fence rejects only its task. `Worker.stop()`
drains the admitted tasks in the batch and their heartbeats but prevents another claim pass.

##### Batch evidence

At dispatch, the coordinator generates one UUID. It calls
`record_batch_dispatch_v1(batch_id, task_ids, attempts, fence_tokens, worker_id)` before it calls
the callback.

- The function accepts 1 through 100 unique task IDs with equal-length attempt and fence arrays.
- PostgreSQL verifies every task in the batch against its immutable `claimed` event. Cancellation
  or lease loss during the linger therefore does not erase an actual dispatch.
- The wrapper delegates to `record_batch_event_v1`, which validates all the tasks in the batch
  before it writes any event.
- The helper locks the batch ID while it writes. Thus a retry returns the original number of tasks
  in the batch and does not append duplicate evidence.
- The `task_event_batch_id_idx` partial expression index limits the lookup to matching batch
  evidence.
- Dispatch and failure evidence must name identical tasks in the batch. If the same batch ID
  already names different evidence, PostgreSQL rejects the write.

PostgreSQL then appends one `batch_dispatched` `task_event` for each task in the batch. Each event
records `batch_id`, ordered `members` containing `task_id` and `attempt`, `size`, `worker_id`, and
the `fence_token` of that task.

`Worker` serializes these announcements. But callbacks run with the ordinary concurrency of the
`Worker`. If PostgreSQL rejects the evidence write, `Worker` logs the failure and still calls the
callback. Thus an observability failure does not become a task failure.

If the callback throws or returns an invalid outcome list, `Worker` calls `record_batch_failure_v1`
before it rejects the tasks in the batch. PostgreSQL appends one `batch_failed` event for each
claimed task in the batch, with the same batch fields. A failure to append this evidence does not
replace the callback error or prevent per-task settlement.

`DashboardTaskDetail.batchExecutions` projects every retained `batch_dispatched` event for the
selected task. Each execution includes the batch ID, selected attempt, dispatch time, and ordered
task identities in the batch. If the matching attempt of a task in the batch has closed, the
execution also includes its outcome and error. The task drawer links the other task identities in
the batch. It labels a batch-wide failure only if the selected task has a retained `batch_failed`
event for that batch ID.

Two logs cover batches, without payloads or task IDs:

- `workhorse.handler.batch_dispatched` logs the bounded size, measured linger, full/partial flag,
  queue, type, and worker identity.
- `workhorse.handler.batch_evidence_failed` warns when PostgreSQL cannot record either the dispatch
  or its shared callback failure.

#### Pause, resume, and stop

- `pause()` prevents later claims. Active tasks continue. During a long run, maintenance continues
  except in Ruby and on the JVM, where a pause delays the next pass
  ([Maintenance timing](../parity.md#maintenance-timing)).
- `resume()` clears the local pause and makes claims immediately eligible.
- `stop()` enters draining state and prevents later claims. It allows every already active handler
  and its final fenced transition to finish before `run()` resolves. In TypeScript and Python,
  `Worker.run()` waits for these handlers without a bound. All seven SDKs cancel the handlers at the
  end of the shutdown grace and give them a 250 ms unwind window. In TypeScript and Python, the
  worker process runner sends that cancellation. A handler that returns a value in the window
  completes its task. A handler that fails in the window releases its task through
  `release_owned_v1`, and the task keeps its attempt. Then the TypeScript and Python runners exit
  the process, and the other five SDKs abandon each handler that still runs.
  [ADR 0116](../decisions/0116-give-back-a-task-at-the-end-of-the-shutdown-grace-in-every-sdk.md)
  records this rule, and [Parity](../parity.md) states the defaults.
- In TypeScript, a `run()` or `runOnce()` call is active from the call until its promise settles,
  also while it waits for an earlier call. A `stop()` during an active call ends each active call.
  A `stop()` when no call is active sets `stopBeforeNextCall`. The next `run()` or `runOnce()` call
  clears it and settles at once, with no registration, no maintenance offer, and no claim: `run()`
  resolves, and `runOnce()` resolves `false`. The call after it starts normally
  ([ADR 0120](../decisions/0120-let-a-stop-before-a-typescript-worker-call-end-the-next-call.md)).

A worker has two pause sources, and either one stops claims:

- **Local pause.** `pause()` sets `locallyPaused`, and `resume()` clears it. It applies only to this
  worker object.
- **Operator pause.** Each registry refresh reads the operator pause of the worker row back from
  PostgreSQL into `remotelyPaused`. A failed refresh keeps the last value. `resume()` does not clear
  an operator pause that is still in effect.

The registry refresh must not delay a stop. A Ruby worker sends each registry write on its own
thread, and each write waits for the write before it. The dispatch loop starts a periodic refresh
only when no registry write still runs, and it does not wait for that refresh. The deregistration
thus runs after every registration write of the run. [Ruby running and
stopping](schema-and-protocol.md#running-and-stopping-1) states the deadlines.

These process-local controls do not apply queue weights. `concurrency_policy` enforces a durable
active-work budget across worker processes. `rate_limit_policy` enforces a durable start-rate budget
across worker processes.

#### Claim errors

A claim error is an error from a claim statement: `claim_many_v2`, or the fast-tier claim that
sends `complete_many_and_claim_v2` with no completion. A lost connection, a failed connection
checkout, and a cancelled statement are examples. A claim error ends the worker run in each of the
seven SDKs. Thus the caller and the process runner see the database failure. Before SM-1830, the
Rust worker logged a claim error and continued.

**Example.**

1. A TypeScript worker loses its heartbeat connection.
2. A wake starts a claim before the heartbeat gate closes.
3. The claim fails because its connection does not connect.
4. `dispatchLoop` in `typescript/core/src/worker.ts` records the claim error, starts no other claim,
   and drains.
5. `Worker.run()` rejects with the claim error.

In each SDK, a claim error has these results:

1. The worker records the first claim error of the run. It starts no other claim, and it gives no
   new claim reservation to a fused completion. A fused completion that already has a reservation
   can still claim tasks.
2. Each task that the failed claim or another claim already returned still runs, because it holds a
   lease ([Dispatch loop](#dispatch-loop)).
3. The run waits for its claims in flight. Then it drains its active handlers as a stop does
   ([Pause, resume, and stop](#pause-resume-and-stop) and [Statement bounds](#statement-bounds)).
4. The run then gives an error to its caller, as the list below states. The worker starts no
   further claim.

| SDK        | Function that records the error                                                      | Run that ends                                                                                |
| ---------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| TypeScript | `claimNextMany`, then `settleClaim` in `dispatchLoop`, or `runBatch` for `runOnce()` | `Worker.run()` and `Worker.runOnce()` reject                                                 |
| Python     | `_run_dispatch_claim`, then `_settle_claim_progress`                                 | `Worker.run()`, `Worker.run_once()`, and `AsyncWorker` raise                                 |
| Go         | `settleClaim` in `dispatch`, or `runOnce`                                            | `Worker.Run` and `Worker.RunOnce` return the error                                           |
| Ruby       | `start_claim`, then `settle_claim_progress`, raised by `dispatch`                    | `Worker#run` and `Worker#run_once` raise                                                     |
| JVM        | `startClaim`, then `settleClaimProgress`, thrown by `dispatch`                       | `Worker.run()` and `Worker.runOnce()` throw                                                  |
| .NET       | `StartClaim`, then `SettleClaimProgress`, thrown by `DispatchAsync`                  | `Worker.RunAsync` and `Worker.RunOnceAsync` throw                                            |
| Rust       | `WorkerDispatch::claim`, then `Dispatcher::settle` in `dispatch`                     | `Worker::run` returns the error. `Worker::run_once` returns it if the claim returned no task |

If the run also has another failure, each SDK gives an error to its caller. The error that a run
gives in this case is not part of the contract (SM-1830). A caller must not depend on it. The SDKs
give these errors at this time:

- TypeScript gives the first failure that the run observes. A failed settlement write that comes
  after a claim error does not replace it. If the stop path of `run()` also fails, for example at
  the deregistration, `run()` rejects with an `AggregateError` that holds each failure.
- Python raises a maintenance error first, then a failed settlement write, then the claim error.
- Go returns the first failure that `dispatch` observes. If the context of `Run` ended before the
  claim error, `Run` does not return it, but the run still ends. If the drain abandoned a handler,
  `Run` joins the error with `ErrShutdownIncomplete`.
- Ruby, the JVM, and .NET give the claim error. It replaces a maintenance error, a failed settlement
  write, and the shutdown-incomplete error.
- Rust gives a maintenance error first. Then it gives the first claim error or failed settlement
  write that `dispatch` observes. If the drain abandoned a handler, `Worker::run` returns
  `Error::ShutdownIncomplete` and logs the other error.
- In a single pass, TypeScript `runOnce()` and Go `RunOnce` give a failed settlement write before the
  claim error. The single passes of the other SDKs use the order of their run.

Each SDK reports a claim error as follows:

- In a continuous run, TypeScript calls `reportWorkerFailure` when it first observes the error.
  Python calls `_report_fatal_error`. The worker process runner of these two SDKs then starts its
  shutdown deadline at once ([Python worker processes](schema-and-protocol.md#python-worker-processes)).
- Go, Ruby, the JVM, and .NET log no event for the claim error. The caller of the run receives it.
- Rust logs the warning "task claim failed" without an event name. The caller of the run receives
  the error. A claim task that panics is also a claim error: Rust logs "task claim panicked", and
  the run ends, as Go turns the panic of a claim into an error.

A failed settlement write also ends the run in each SDK. The run stops its claims and drains as for
a claim error ([Database failures that stop a
worker](operations.md#database-failures-that-stop-a-worker)). [ADR
0076](../decisions/0076-keep-overlapping-batched-claims-in-flight-to-fill-worker-slots.md), rule 9,
records this policy.

These failures are not claim errors, and the run continues:

- The heartbeat gate closes after the claim borrowed its connection. The claim returns the tasks it
  already claimed. TypeScript `HeartbeatGateClosedError`, Python `_ClaimGateClosed`, Go
  `errHeartbeatClaimGateClosed`, Ruby `ClaimWithdrawn`, and .NET `ClaimWithdrawnException` mark this
  case. In Rust and the JVM, the claim returns no error.
- The fast-tier claim fails with SQLSTATE `P1007` on a full-tier queue. The worker claims from that
  queue through `claim_many_v2` instead.
- In the JVM and .NET, a claim fails with `IsolationLevelException`, SQLSTATE `0A000`. The worker logs
  `workhorse.worker.claim_isolation` and treats the claim as empty. In TypeScript, Python, Go, Rust,
  and Ruby, a `0A000` claim error ends the run.

A failed `complete_many_and_claim_v2` that completes a task is a failed settlement write, not a claim
error. It ends the run as a failed settlement write does
([Database failures that stop a worker](operations.md#database-failures-that-stop-a-worker)).

#### Statement bounds

A maintenance pass and a claim can wait for a lock that another session holds. This section states
how long each SDK waits for these statements, and when a stop ends the wait.

No SDK sets `statement_timeout`, `lock_timeout`, or a client timeout on `tick_v1`,
`fire_due_schedules_v2`, `run_maintenance_v1`, `claim_v1`, `claim_many_v2`, or
`complete_many_and_claim_v2`. Only the heartbeat round sets `statement_timeout`, as
[Heartbeat round deadline](#heartbeat-round-deadline) states. In .NET, Npgsql applies the
`Command Timeout` of the connection string to these commands, 30 seconds by default, because the
worker sets no `CommandTimeout`. A statement that passes it fails, and the run ends as for any
failed worker statement.

The SQL functions skip or limit some lock waits:

- `tick_v1` takes its advisory lock with `pg_try_advisory_xact_lock`. If another tick has the lock,
  the tick skips its pass.
- A claim selects ready tasks with `SKIP LOCKED`, so it skips a locked `task_runtime` or
  `fast_task_runtime` row. A full-tier claim locks with `FOR NO KEY UPDATE`, and a fast-tier claim
  locks with `FOR UPDATE`. It can still wait while it follows the update chain of a row that another
  worker leased at the same time. `fast_claim_v2` limits that wait with a `lock_timeout` of 50 ms
  ([ADR 0081](../decisions/0081-release-a-fused-claim-lock-before-it-can-deadlock.md)).
- `run_maintenance_v1` sets a `lock_timeout` of 250 ms when it prepares or retires history
  partitions. If the time ends, it skips that step.

Other lock waits have no limit:

- A full-tier claim takes the shared advisory locks of the concurrency and rate-limit policies of
  its queue. A policy synchronization of that queue thus delays the claim.
- A claim can wait for the lock of a budget.
- On a queue with a concurrency or rate-limit policy, a claim can wait for an admission shard that
  another claim has locked.
- A table lock that DDL, `LOCK TABLE`, or `TRUNCATE` takes delays each of these statements.

While a statement waits, the worker logs one warning when the wait passes the stop budget of the
SDK. The warning names the statement, so an operator can find the wait. It does not end, fail, or
delay the statement.

- The event is `workhorse.worker.statement_slow`, at warn level. Its body is "Worker statement is
  still waiting after the stop budget".
- `workhorse.worker.id` names the worker.
- `workhorse.worker.statement` is `maintenance` for one maintenance pass (`tick_v1`,
  `fire_due_schedules_v2`, and `run_maintenance_v1`) or `claim` for one claim statement
  (`claim_v1`, `claim_many_v2`, the fast-tier claim, or `complete_many_and_claim_v2`). The
  registration refresh is not part of a maintenance pass.
- `workhorse.worker.elapsed_ms` is the integer number of milliseconds that the statement waited at
  the moment of the warning. The statement can continue to wait after it.

A timer starts with each statement, and every result of the statement cancels it. Thus each long
wait logs one warning, also when it waits for an hour. The timer does not keep the process alive. If
the log call fails, the worker ignores the failure.

| SDK        | Stop budget                                                           |
| ---------- | --------------------------------------------------------------------- |
| TypeScript | max(`heartbeatMs`, 5 s), the unwind window                            |
| Python     | max(`heartbeat_ms`, 5 s), the stop deadline                           |
| Go         | `ShutdownGracePeriod`, 25 s by default                                |
| Rust       | `shutdown_grace_period`, 25 s by default                              |
| Ruby       | `shutdown_grace`, 25 s by default. A grace of 0 turns the warning off |
| JVM        | `shutdownGrace`, 25 s by default. A grace of 0 turns the warning off  |
| .NET       | `ShutdownGrace`, 25 s by default. A grace of 0 turns the warning off  |

Each SDK times the statements as follows:

- TypeScript and Go start one timer for each statement.
- Python and Ruby use one watch thread for each worker. That thread starts with the first watched
  statement. It ends when it watched nothing for one full wait of one stop budget. Thus an idle
  thread can stay for up to two stop budgets.
- Rust races each statement with a Tokio timer.
- The JVM schedules the warning on one daemon timer thread that every worker of the process shares.
  That thread ends after 1 s without a timer.
- .NET uses one `Timer` for each statement. The default `Command Timeout` of 30 seconds is longer
  than the default grace, so the warning comes first.

The worker watches a `complete_many_and_claim_v2` as a claim only if it asks for at least one task
when the worker starts it. A statement that only completes tasks gets no warning. If the heartbeat
gate closes before the send, the statement claims nothing, but the worker still watches it.

The .NET record carries its values under the same keys: `workhorse.worker.id`,
`workhorse.worker.statement`, and `workhorse.worker.elapsed_ms`. The other .NET worker records also
use the keys of the TypeScript records, as the [ADR 0107 amendment of 2026-11-23](../decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md#amendment-a-log-record-carries-the-keys-of-the-other-sdks-2026-11-23) states.

`run()` does not wait for its first maintenance pass before its first claim
([First maintenance pass](#first-maintenance-pass)). After a stop, each SDK ends its wait for a
statement in flight as follows:

| SDK        | Maintenance pass in flight                                                                                                                                            | Claim in flight                                                                                                                                                                                           |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | `run()` stops its wait at the end of the unwind window, max(`heartbeatMs`, 5 s) after the dispatch loop ends.                                                         | `run()` waits without a bound.                                                                                                                                                                            |
| Python     | `run()` stops its wait at the stop deadline, max(`heartbeat_ms`, 5 s) after the first `stop()`.                                                                       | `run()` stops its wait at the same stop deadline and leaves the claim.                                                                                                                                    |
| Go         | The end of the `Run` context cancels the pass at once, and pgx interrupts the statement.                                                                              | The drain context cancels the statement at the end of `ShutdownGracePeriod`. `Run` waits for the claim to return and logs `claimsOutlivedGraceLogMessage` once.                                           |
| Rust       | `run` drops the pass after the dispatch loop ends and the draining registration refresh ends or reaches the grace deadline. The statement can continue on the server. | `run` drops the claim at the end of `shutdown_grace_period`.                                                                                                                                              |
| Ruby       | `run` waits for the startup pass until the end of `shutdown_grace`. A later pass runs on the dispatch thread, so the stop waits for it to return.                     | `run` stops its wait at the end of `shutdown_grace`, counted from the end of the dispatch loop.                                                                                                           |
| JVM        | `run()` stops its wait at the end of `shutdownGrace` and logs `workhorse.worker.stop_step_abandoned`.                                                                 | `run()` stops its wait at the end of `shutdownGrace`, but not earlier than 250 ms after the dispatch loop ends and not later than 250 ms after the grace. It logs `workhorse.worker.claims_abandoned`.    |
| .NET       | `RunAsync` stops its wait at the end of `ShutdownGrace` and logs `workhorse.worker.stop_step_abandoned`.                                                              | `RunAsync` stops its wait at the end of `ShutdownGrace`, but not earlier than 250 ms after the dispatch loop ends and not later than 250 ms after the grace. It logs `workhorse.worker.claims_abandoned`. |

A statement that a run leaves behind can still finish on the server. A task that a late claim
leases stays leased until expired-lease recovery takes it.

A single pass (`runOnce()`, `run_once()`, `RunOnce`, `RunOnceAsync`) runs maintenance before it
claims, as [First maintenance pass](#first-maintenance-pass) states. Without a stop, it waits for
that pass and for its claims without a bound. The .NET command timeout is the only limit. A stop
changes these waits as follows:

- Python, TypeScript, and Ruby run the maintenance pass of a single pass on the calling thread or
  task. A stop does not end that wait.
- In Python and Ruby, the wait for a claim of a single pass ends as the table states.
- In Go, the end of the context ends the maintenance pass. `RunOnce` sends its claim with
  `context.WithoutCancel`, so the claim has no bound.
- The JVM and .NET single passes end the wait for the maintenance pass and for a claim as the table
  states.
- Rust `run_once` takes no stop. Only a drop of its future ends these waits.

#### Reporter callbacks

A reporter callback is a `WorkerOptions` callback that observes the worker:
`onRegistrationError`, `onNotificationError`, and `onMaintenance`. A reporter is not part of the
dispatch contract. Thus, a failure of a reporter never stops a TypeScript worker run.

- If a reporter throws, or returns a promise or a thenable that rejects, the worker catches the
  failure. Claims, maintenance passes, and registry refreshes continue.
- The worker records its own result before it calls the reporter. `worker.maintenanceTelemetry()`
  and the maintenance metrics keep the phase row. A failed registration keeps the last known pause
  value.
- The worker reports the failure as the `workhorse.worker.reporter_failed` log event at warn, to
  one destination: the telemetry provider when one is registered, else standard output
  ([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md),
  section 3.3). The report carries `workhorse.worker.reporter` and `error.type`, never the error
  message. It never calls the failed reporter for its own failure. If the report throws, the worker
  ignores that error.
- For each callback, the worker writes the first failure and then at most one failure in each
  60,000 ms (`REPORTER_FAILURE_REPORT_INTERVAL_MS`). The next report after unreported failures
  adds `after <n> unreported failures`.

The Python, Go, Rust, Ruby, JVM, and .NET workers apply the same rule to their reporter callbacks.
Each worker uses its own diagnostic path and emits the same event.
[Reporter callback failures](../parity.md#reporter-callback-failures) lists each SDK. The
[warning event names](telemetry.md#warning-event-names) state the attributes of the event.

#### Capacity release notifications

An update that moves a governed runtime away from active, or deletes it, runs
`notify_concurrency_capacity_v1` before the row changes. Completion, failure, retry release,
cancellation, durable wait, and recovery can therefore wake a worker in another process without
waiting for its fallback poll. A worker that gets a notification while idle delays its next claim.

The trigger publishes the queue on `workhorse_tasks` if one or more of these conditions is true:

- the row's [admission shard](data-model.md#admission_shard) has its share of active rows;
- the queue's active rows, counted up to `max_active`, reach `max_active`;
- the row's `concurrency_key` has `max_active_per_key` active rows.

Only such a release can unblock a claim. A full shard counts even if the queue has room. The reason
is that a claim that has not committed can have filled the other shards. A release below every cap
publishes nothing, unless an open claim holds its shard or a sync changed the shard count. The next
sections describe these two cases.

The count includes the released row and every concurrent release that has not committed. Thus the
first release from a full queue always publishes, even if one statement releases several rows.

The `WHEN` clauses of `task_runtime_concurrency_capacity_update` and
`task_runtime_concurrency_capacity_delete` repeat the first test of the function. Thus a claim, a
promotion, or the delete of a row that was never active calls no function. Every release of an
active row still calls it, even on a queue with no policy row. If a policy is synchronized while a
lease is held, the policy must see that lease end. The wait in the next section orders the release
after any open claim.

##### Shard lock check

Before it counts, the trigger tries `pg_try_advisory_xact_lock_shared` on the lock of the shard of
the row, `COALESCE(admission_shard, 0) % shards`. A claim holds that lock until it commits. That
claim can have filled the shard with leases that the count cannot see.

- If the trigger cannot get the lock at once, it publishes the queue without counting. It never
  waits. Thus a release never blocks behind an open claim, and releases still run in parallel.
- If a claim wants the shard after the trigger holds it, the claim waits for the release to commit.
  Then the claim counts the release.
- While it holds the lock, the trigger reads both policies again. It publishes the queue if the
  policy is gone or the shard count changed. In that case, the shard that it computed can differ
  from the shard where a claim counts the row.

The count includes active rows whose lease has expired, although claim admission excludes them.
Thus, if a lease expires after a claim finds a shard full, the lease cannot hide the cap from a
later release.

##### Count cost

A release that gets the shard lock can run up to three counts over the active `task_runtime` rows
of its queue. Each count stops at a policy limit:

1. The rows of its shard, up to the share of that shard. Since migration 0101 (schema version 100),
   the count reads the shard through `task_runtime_active_queue_shard_idx`, which migration 0102
   (schema version 101) builds. See [The shard count](#the-shard-count).
2. The rows of the queue, up to `max_active`. If the queue is below its limit, this count reads up
   to `max_active` active rows of the queue.
3. The rows of its `concurrency_key`, up to `max_active_per_key`. This count runs only if the policy
   sets `max_active_per_key` and the row has a key.

The trigger writes the counts in this order. In practice, PostgreSQL stops at the first count that
reaches its limit. Thus a release from a full shard reads only the share of that shard. A release
below every limit runs each count. The queue count then still reads up to `max_active` index
entries or rows, so the cost of such a release grows with `max_active`, which accepts up to
1,000,000. The
trigger runs on every release of an active row on a governed queue. If a claim holds the shard lock,
the release publishes without the counts.

The measurement of SM-1991 gives the rows that the queue count reads on a queue whose active leases
are 1 percent below `max_active`. The measurement ran before migration 0101, so the shard count of
that time read more. The queue count text did not change. For the last row, the same run first
built a partial index with the columns and the condition of `task_runtime_active_queue_shard_idx`.

| `max_active` | Active leases | Queue count: plan                                             | Rows read | Buffers |
| -----------: | ------------: | ------------------------------------------------------------- | --------: | ------: |
|        1,000 |           990 | Index Only Scan on `task_runtime_active_queue_key_expiry_idx` |       990 |       9 |
|       10,000 |         9,900 | Index Only Scan on the same index                             |     9,900 |      80 |
|      100,000 |        99,000 | Index Only Scan on the same index                             |    99,000 |     787 |
|    1,000,000 |       989,999 | Seq Scan on `task_runtime`                                    |   989,999 |  27,776 |
|    1,000,000 |       989,935 | Index Only Scan on `task_runtime_active_queue_shard_idx`      |   989,935 |   1,117 |

Thus a release below the limit reads about one row or index entry for each active lease of the
queue, and the time of the release grows in proportion. The
maintainer kept this count ([SM-2032](https://linear.app/stablemates/issue/SM-2032)). For a queue
that needs a very large limit, follow the steps in
[Cost of the admission count](#cost-of-the-admission-count).

##### The shard count

A lease counts in the shard `COALESCE(admission_shard, 0) % shards`. A claim stores a shard number
below 8, because a queue has at most 8 shards. A stored number can come from an earlier shard count,
and a null value counts in shard 0. Thus the count reads parts that give the same rows as that
modulo:

1. With one shard, every active row of the queue.
2. With more shards, the rows whose stored number is one of the numbers 0 to 7 that map to the
   shard. There are at most 4 such numbers, and each part compares with one number.
3. For shard 0, the rows whose stored number is null.
4. The rows whose stored number is below 0 or above 7 and maps to the shard. Workhorse does not
   write such a number, so in practice each of these two parts reads one index page path and finds
   nothing.

Each part is an equality or a range on `(queue_name, admission_shard)`, so the index serves it with
a custom plan and with a generic plan. A `LIMIT` on all the parts together stops the read at the
share. Before migration 0101, the count tested the modulo on each active row of the queue that it
read, and no index held `admission_shard`. Thus a release read almost every active row of the queue
([SM-1991](https://linear.app/stablemates/issue/SM-1991)).

If the index does not exist, for example because the build of migration 0102 failed, the parts give
the same answer, only more slowly. A heartbeat changes no column of the index, so it stays a HOT
update. A claim writes one more index entry for each lease that it starts.

##### Lease expiry

When a lease expires, no row changes. Thus neither `notify_concurrency_capacity_v1` nor
`notify_budget_capacity_v1` runs when a lease expires. Claim admission sees the returned capacity at
once. But a worker whose claim found the queue full continues to sleep. It finds the capacity at
the first of two events: its next fallback poll, or the release of the expired row by
`recover_expired_v1`.

That release still counts the expired row toward `max_active`. Thus it publishes the queue. The
budget trigger wakes every queue that waits on the budget.

Every worker offers `tick_v1` once per maintenance interval, one second by default. While registered
workers keep ticking, a tick reaches the expired-lease scan within half the gate interval plus one
interval of the fastest registered worker after the expiry, as
[Maintenance cadence](#maintenance-cadence) explains. The scan runs at most once in 500 ms. Each run
recovers a bounded batch of expired rows. Unregistered workers do not shorten that bound. Thus the
wake occurs within that bound, unless more expired leases wait than one tick recovers.

PostgreSQL has no event that fires at a stored timestamp. Thus Workhorse leaves this wake to
recovery and does not add such an event.

##### Releases inside a caller's transaction

The shared shard lock lasts until the releasing transaction commits, not until the trigger returns.
A claim that wants that shard waits for the release. Other claims take a free shard. The releases
that Workhorse itself sends are single statements that commit at once.

A TypeScript `Queue` bound to a caller's transaction through `forTransaction` can call `complete`,
`fail`, `releaseOwned`, `scheduleWait`, or `recoverExpired` there. Then claims that want the shards
of the released rows wait until the caller commits.

A synchronization rebalances each affected queue and waits for every shard lock. But a release
never waits for a shard lock. Before schema version 43, the release waited on the policy row. A
pruning sync could then deadlock with one transaction that released tasks from several capped
queues.

A sync can still get `40P01` from a caller's transaction that claims from several queues:

- It is safe to repeat the concurrency sync, because it writes the complete desired set. Thus every
  SDK sends an aborted `sync_concurrency_policies_v1` again, up to 3 attempts in total.
- Every SDK sends `sync_rate_limit_policies_v1` once. Its caller receives the `40P01`.
- Inside a caller's transaction, the deadlock has already aborted that transaction. The SDK raises
  the original `40P01`, and the caller repeats the transaction.

### Heartbeat

#### Single renewal

`heartbeat_v1` locks the exact active `task_id`, `worker_id`, and `fence_token` row with
`FOR NO KEY UPDATE`. Then it does one `UPDATE` on that row. It takes no advisory or
concurrency-policy row lock, because renewal does not change admission counts.

Since migration 0051 (schema version 50), it reads `clock_timestamp()` after the row lock, as
`update_progress_v1` does. Thus, if a lease expired while the call waited for the lock,
`heartbeat_v1` does not renew it. A renewed lease counts from the time after the lock.

The function returns `accepted`, `cancel_requested`, `deadline_exceeded`, `timeout_exceeded`, or
`stale`. It changes heartbeat, expiry, and `updated_at` only for `accepted`.

`heartbeat_v2(p_task_id, p_worker_id, p_fence_token, p_lease_ms)` renews one lease without a wait
for a row lock. Migration 0074 (schema version 73) adds it, and TypeScript `Queue.tryHeartbeat()`
calls it.

1. It checks `p_worker_id` and `p_lease_ms` as `heartbeat_v1` does, with the same errors. The
   default lease is 30000 ms.
2. If `p_task_id` or `p_fence_token` is null, it returns `stale`, as `heartbeat_v1` does.
3. Else it returns the status that `heartbeat_many_v2` gives the one lease. Thus it has the lock
   step, the clock rule, the filters, and the `busy` rule of [Batched renewal](#batched-renewal), on
   both tiers.

`heartbeat_v1` does not change. It stays for callers that do not know `busy`.

#### Batched renewal

`heartbeat_many_v2(p_worker_id, p_leases jsonb)` accepts 1 through 100
`{ taskId, fenceToken, leaseMs }` entries. Since migration 0073 (schema version 72), every SDK
worker sends its rounds through it ([ADR 0105](../decisions/0105-skip-a-locked-row-in-a-heartbeat-and-report-the-lease-as-busy.md)).

1. It locks the worker's named rows on both tiers with `FOR NO KEY UPDATE SKIP LOCKED`: first
   `fast_task_runtime`, then `task_runtime`, each in `task_id` order. It does not wait for a row
   that another transaction locks.
2. It reads `clock_timestamp()` after both lock steps.
3. One `UPDATE ... FROM` for each tier renews only the rows that it locked. Each `UPDATE` keeps the
   task, worker, fence, and `state = 'active'` filters.

The function returns `(ordinal, task_id, status)` in input order. The statuses are the statuses of
`heartbeat_v1`, and `busy`:

| Status  | Condition                                                                                                                                                                            | Changes |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| `busy`  | The function did not lock the row, and a plain read in the same statement still shows the generation active.                                                                         | nothing |
| `stale` | No `UPDATE` matched, and the lease is not `busy`. This includes a missing or replaced generation.                                                                                    | nothing |
| `stale` | The `UPDATE` matched, but `expires_at` is at or before the time of step 2. No cancel request, passed deadline, or passed attempt timeout applies, because those statuses come first. | nothing |

`busy` means no renewal and no ownership verdict. It does not mean that the worker still owns the
lease: a settlement can have changed the row in a transaction that has not committed yet. A
`FOR KEY SHARE` lock, as a foreign-key check takes, does not conflict with the lock step, so it
does not cause `busy`. A mixed batch, which names tasks of both tiers, uses the same steps. It calls
no single-lease function.

`heartbeat_many_v1` has the same input. It locks with `FOR NO KEY UPDATE` and waits for a locked
row. A mixed batch goes through `heartbeat_v1` one lease at a time, in task ID order. It never
returns `busy`. It stays for workers that do not know the status.

Each worker runs one heartbeat round at a time. It sends every active lease in one round. One call
of `heartbeat_many_v2` carries at most 100 leases of one worker. A fused completion claim can
register its tasks before the completing attempts leave the round, so a TypeScript, Python, Go,
Ruby, or JVM round can hold more than 100 leases. The worker then makes one batch for each 100
leases. A Rust round cannot hold more than 100 leases, because a completing attempt leaves the round
before its fused claim runs. For the same reason, a .NET round cannot hold more than 100 leases of
one worker. Per-task deadline timers and abort signals stay independent.

Every round of a worker on a Workhorse pool uses the dedicated heartbeat connection. 0.11.0 removed
the heartbeat opt-out, under which a round borrowed ordinary pool connections (ADR 0071). A
TypeScript custom `WorkerQueueApi` that is not a `Queue` is the exception. Its rounds call its own
`heartbeatMany` or `heartbeatStatus`, with no reserved connection and no round deadline. On the dedicated connection, one
statement sends every batch of the round, as [Pool renewal](#pool-renewal) describes. .NET is the
exception: on its dedicated connection, it sends each batch in a transaction of its own.

#### Pool renewal

The workers on one pool share one dedicated heartbeat connection
([Heartbeat connection](#heartbeat-connection)). Before SM-1633, a round on that connection sent one
transaction for each worker and each 100 leases. Each transaction needs at least 3 round trips to
PostgreSQL. So the round trips of a round grew with the number of workers, and a slow network or a
slow `COMMIT` let leases expire while PostgreSQL still answered every statement (SM-1631).

Now one transaction renews every batch of the round. The catalogue statement `heartbeat_pool_v1`
takes one JSON array of batches. Each batch is `{ workerId, leases }`, with the 1 to 100 lease
entries of one worker that `heartbeat_many_v2` takes:

```sql
SELECT batch.ordinal::integer AS batch, lease.task_id::text AS task_id, lease.status
  FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS batch(item, ordinal)
  CROSS JOIN LATERAL workhorse.heartbeat_many_v2(batch.item->>'workerId', batch.item->'leases') AS lease
 ORDER BY batch.ordinal, lease.ordinal
```

1. The statement calls `heartbeat_many_v2` once for each batch, in array order. Each call keeps the
   lock steps and the statuses of [Batched renewal](#batched-renewal).
2. It returns one row for each lease entry: the 1-based batch position, the task ID, and the status.
   The rows come in batch order, and in input order inside each batch.
3. The worker routes each row to the lease that it sent at that position. A lease without a row is
   `stale`, as before.

The statement needs no migration. It reads only `heartbeat_many_v2`, which schema version 72
carries.

**Row locks.** One transaction now holds the row locks of every worker in the round until its
`COMMIT`. Before SM-1633, the rows of one worker stayed locked only until the `COMMIT` of the
transaction of that worker. The bound of the round does not change: the server timeouts of
[Heartbeat round deadline](#heartbeat-round-deadline) end the transaction by the deadline of the
round, except for a `COMMIT` that PostgreSQL has already started. A settlement of a task in the
round waits for that `COMMIT`, as it waited for the `COMMIT` of the worker's own transaction before
([A renewal that meets a lock](#a-renewal-that-meets-a-lock)).

**All or nothing.** If the statement or the `COMMIT` fails, the round renews no lease. Before
SM-1633, Ruby and JVM counted the renewals of the transactions that committed before a failure.
The .NET SDK still sends one transaction for each batch. Thus it counts the renewals of the
batches that committed before a failure.

**Who shares the transaction.** Ruby and JVM have one heartbeat thread for each pool. Its round
holds the leases of every worker on the pool, so it sends one statement. .NET also has one heartbeat
thread for each pool (`Workhorse.Internal.Runtime.Heartbeat`). But its round sends one transaction
with one `heartbeat_many_v2` statement for each worker and each 100 leases. TypeScript, Go, Python,
and Rust keep one scheduler for each worker
([ADR 0071](../decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)
rule 1). In these SDKs, the rounds that wait for the connection share one transaction:

1. A round that finds no transaction on the connection leads a new one. It takes the connection,
   and sends `BEGIN` and the settings statement with the budgets of its own deadline.
2. Immediately before it sends `heartbeat_pool_v1`, the leader takes every waiting round whose
   deadline is not earlier than its own deadline. These rounds join the transaction, also when they
   arrived after the leader started. Their batches follow the batches of the leader.
3. After `COMMIT`, each round gets the rows of its own batches. If the transaction fails, each round
   of the transaction gets the failure, and each scheduler handles it as one failed round.
4. A round that did not join waits. When the transaction ends, the waiting round with the earliest
   deadline leads the next transaction, and step 2 applies to it.

So a round waits for at most the transaction that is in flight when it arrives. A joined round
counts its renewals only if the `COMMIT` ended before its own deadline. Its deadline is not earlier
than the deadline of the leader, so a successful transaction ends before it.

**Example.** Eight workers share one pool. Each round trip to PostgreSQL takes 80 ms, and the round
bound is 750 ms.

1. Before SM-1633, a round sent eight transactions of at least 3 round trips each, so at least
   1,920 ms of round trips. That is more than the round bound, so a round could not renew every
   worker.
2. Now the round sends `BEGIN`, the settings statement, `heartbeat_pool_v1`, and `COMMIT`: 320 ms of
   round trips for all eight workers.

A .NET round still sends the eight transactions of step 1.

| SDK        | Who builds the batches                                                    | Where the transaction is shared                                                             |
| ---------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| TypeScript | each worker                                                               | `ReservedConnection.renew` in `heartbeat-connection.ts`                                     |
| Go         | each worker                                                               | the `leading` flag and `waiting` list of `heartbeatConnection` in `heartbeat_connection.go` |
| Python     | each worker                                                               | `HeartbeatGroup` in `_pool_hub.py`, in front of `HeartbeatReservation`                      |
| Rust       | each worker                                                               | the `Group` of `shared::HeartbeatConnection` in `worker/shared.rs`                          |
| Ruby       | the heartbeat thread of the pool (`Heartbeat`)                            | the round of that thread                                                                    |
| JVM        | the heartbeat thread of the pool (`run.workhorse.internal.Heartbeat`)     | the round of that thread                                                                    |
| .NET       | the heartbeat thread of the pool (`Workhorse.Internal.Runtime.Heartbeat`) | not shared: each batch has its own transaction (`HeldConnection.Round`)                     |

#### A renewal that meets a lock

A heartbeat round can start while another transaction holds a task row. For example, a settlement
such as `expire_owned_telemetry_v1` holds the row with `FOR UPDATE`.

1. `heartbeat_many_v2` skips the row and reports the lease `busy` at once. It holds no lock on the
   row.
2. The settlement moves the row to `ready` with no worker, and commits.
3. A claim selects ready rows with `FOR NO KEY UPDATE OF runtime SKIP LOCKED`. No heartbeat holds the
   row, so the claim takes the task.
4. The next round of the old owner reports `stale` for that lease.

Before migration 0073, `heartbeat_many_v1` waited for the settlement in step 1. After the commit,
PostgreSQL locked the new row version for the heartbeat, which then reported `stale` and kept the
lock until its transaction ended. A claim skipped the ready row during that time (SM-1434). An old
worker that still calls `heartbeat_many_v1` keeps that behavior.

`SKIP LOCKED` does not stop every wait. If another transaction updates and commits the row between
the snapshot of the lock step and the lock, PostgreSQL follows the update chain to the new row
version. That walk waits for a transaction that locks the new version, as
[ADR 0081](../decisions/0081-release-a-fused-claim-lock-before-it-can-deadlock.md) records for a
claim. In a test on PostgreSQL 18, the heartbeat waited until that transaction committed, and it
reported `stale`. The round's server timeouts bound such a wait
([Heartbeat round deadline](#heartbeat-round-deadline)), so a bounded round never holds the row past
its deadline.

**Healthy operations that make a lease busy.** These functions lock the task row for the time of
their transaction:

- `update_progress_v1`, `save_checkpoint_v3`, and the durable sleep and wait functions, which a
  handler calls;
- `cancel_v1`;
- each settlement: `complete_v1`, `fail_v2`, `release_owned_v1`, `expire_owned_telemetry_v1`, and
  `recover_expired_v1`.

The tick locks a live lease only to settle its attempt: when the attempt timeout or the deadline
has passed. It does not lock an attempt with a pending cancellation while the lease is live and the
deadline is ahead. A cancellation wins over a timeout, and the worker acknowledges it
([Retry and recovery](#retry-and-recovery)). A short lock makes only the round that meets it busy.
`SKIP LOCKED` gives no fairness: if a handler takes the row lock again and again, each round can
meet it. A lock that stays held, for example a progress update in a long transaction of the
caller (`forTransaction`), blocks every renewal until that transaction commits. If it commits after
the watchdog end, the attempt loses its lease.

#### Busy retry

A busy lease renews nothing. So the worker retries it soon, not only at the next regular round. A
busy retry is a round that sends only the leases that the latest round reported busy. The same rules
apply in every SDK:

1. A busy answer never moves the watchdog. Only `accepted` moves it. The lease stays in the
   heartbeat set, and the handler continues.
2. A result counts only for the membership that the round sent: the same registered lease, with the
   same task and fence token. A lease that left or was replaced while the round ran gets nothing
   from that result. A late answer never revives a watchdog that has ended.
3. After a round with a busy lease, the scheduler records the busy leases and schedules one busy
   retry. It falls due after `base × (1 + random)`, with `base = min(100 ms, interval / 8)`.
4. Regular rounds and busy retries share one scheduler and one in-flight rule. A busy retry does not
   move the regular slot ([Heartbeat schedule](#heartbeat-schedule)).
5. When the retry falls due, it keeps only the leases that are still registered with the same
   membership and whose watchdog has not ended. If none remains, nothing runs before the regular
   slot. At or after the regular slot, the scheduler drops the selection, and the regular round
   sends every registered lease, busy ones too.
6. A bounded busy retry ends by `min(retry start + round bound, next regular slot, earliest watchdog
   end of its leases)`. It uses the same transaction and server timeouts as a regular round.
   If the deadline of a bounded busy retry is less than 20 ms after its start, the retry sends
   nothing. The 20 ms is the 8 ms that a round needs at its settings statement ([Heartbeat round
   deadline](#heartbeat-round-deadline)), plus a margin of 12 ms for the payload, the wait for the
   connection, and `BEGIN`. The retry does not touch the connection and schedules no other retry.
   The regular round then sends every registered lease, busy ones too
   ([ADR 0105](../decisions/0105-skip-a-locked-row-in-a-heartbeat-and-report-the-lease-as-busy.md),
   amendment of 2026-10-20).
7. Each round, regular or retry, replaces the recorded selection. A busy retry that fails schedules
   no other retry, and the next regular round tries again.

A busy retry is an opportunity to renew, not a guarantee.

| SDK        | Base constant        | Minimum constant        | Where the retry runs                                                                         |
| ---------- | -------------------- | ----------------------- | -------------------------------------------------------------------------------------------- |
| TypeScript | `BUSY_RETRY_BASE_MS` | `BUSY_RETRY_MINIMUM_MS` | `scheduleHeartbeatBatch` and `takeBusyRetry` in `worker.ts`                                  |
| Python     | `BUSY_RETRY_BASE_MS` | `BUSY_RETRY_MINIMUM_MS` | `_run_heartbeats` and `_take_busy_retry` in `worker.py`, for every Python worker             |
| Go         | `busyRetryBase`      | `busyRetryMinimum`      | `runHeartbeats` and `busyRetrySelection` in `worker.go`                                      |
| Rust       | `BUSY_RETRY_BASE`    | `BUSY_RETRY_MINIMUM`    | `run_heartbeats` and `State::retry_selection` in `worker/heartbeat.rs`                       |
| Ruby       | `BUSY_RETRY_BASE`    | `BUSY_RETRY_MINIMUM`    | `rounds` and `take_busy_retry` in `worker/heartbeat.rb`, on the heartbeat thread of the pool |
| JVM        | `BUSY_RETRY_BASE_MS` | `BUSY_RETRY_MIN_NANOS`  | `rounds` and `takeBusyRetry` in `Heartbeat.java`, on the heartbeat thread of the pool        |
| .NET       | `BusyRetryBaseMs`    | `BusyRetryMinNanos`     | `Rounds` and `TakeBusyRetryLocked` in `Heartbeat.cs`, on the heartbeat thread of the pool    |

**Lease margin with the defaults.** The lease is 30,000 ms and the interval 10,000 ms. After an
accepted round sent at 0 s, the watchdog ends at 30 s. The regular rounds at 10 s and 20 s can both
be busy, and the regular round at 30 s comes at the watchdog end. So a lease can have two busy
regular rounds in sequence. Between them, busy retries start about every 100 ms to 200 ms, plus the
time of each round. If no round locks the row by 30 s, the watchdog ends the attempt, as
[Lease watchdog](#lease-watchdog) describes. Settlement then records `lease_lost`.

**Lease length on a starved host.** `leaseMs` sets two durations. It bounds how long renewal can
stall before the watchdog ends an attempt that still runs. It also sets how long the lease of a
crashed worker stays live. Recovery can claim the task only after that expiry, at its next expired-lease
scan ([Expired-lease recovery](#expired-lease-recovery)). With the defaults, two regular rounds fall strictly before
the watchdog end, so two late or failed rounds in sequence lose the lease. A raised `leaseMs`
without `heartbeatMs` keeps the derived interval at a third of the lease. That still leaves two
regular rounds before the watchdog end, and each round comes later. Set both values: a 90,000 ms
lease with a 10,000 ms interval leaves eight regular rounds and keeps the renewal rate and round
deadline of the defaults. A shorter interval adds rounds, but it cannot help when nothing renews
for longer than the remaining lease. CPU starvation of the worker process, a paused virtual machine,
and a long network partition are such cases. A dedicated heartbeat connection stops waits for a pool
connection, not CPU starvation. Workhorse keeps the 30,000 ms default because a longer default
delays crash recovery in every installation. The hosted demo sets 90,000 ms and 10,000 ms in all
seven of its workers (`typescript/demo/DEPLOYMENT.md`).

**Paths outside the busy retry.** `heartbeat_v1`, which TypeScript `Queue.heartbeat()` and
`Queue.heartbeatStatus()` call, renews one lease and still waits for a row lock.
`Queue.tryHeartbeat()` calls `heartbeat_v2` and does not wait, but it has no busy retry: on `busy`,
the caller decides when to call again. A TypeScript `Worker` with a custom `WorkerQueueApi` that has
no `heartbeatMany` renews each lease through `heartbeatStatus`. That path never reports `busy`, and
it can wait. To get the busy rule and the busy retry, a custom `WorkerQueueApi` must implement
`heartbeatMany`. The built-in `Queue` always has `heartbeatMany`.

#### Lease watchdog

In every SDK, if a heartbeat round throws, every task continues to run. The next round tries again.
The result of that round gives no information about ownership. Thus the worker never aborts or
fails a task because of it.

Each attempt instead keeps a local lease watchdog:

| SDK          | Watchdog                                                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript   | `TaskAttempt`                                                                                                                                               |
| Python       | the per-attempt expiration thread                                                                                                                           |
| Go           | the attempt's watchdog timer                                                                                                                                |
| Rust         | the `watchdog` timer in `Inner::execute`, which cancels the `CancellationToken` with `CancelReason::LeaseLost`                                              |
| Ruby         | the `workhorse-expiration-<task ID>` thread that `Worker#own` starts, which runs `watch_expiration` and cancels with `:lease_lost`                          |
| Java, Kotlin | the `workhorse-expiration-<task ID>` virtual thread that `Worker.own` starts, which runs `watchExpiration` and cancels with `CancellationReason.LEASE_LOST` |
| .NET         | the `WatchLeaseAsync` task that `Worker.Own` starts on the thread pool, which cancels with `CancelReason.LeaseLost`                                         |

The watchdog measures from the time when the claim request left. Every `accepted` heartbeat moves
the start to the time when the request of that round left. A `busy` answer does not move it. Both times are earlier than the renewal
in the database. Thus the local window never lasts longer than the stored `expires_at`.

The TypeScript worker reads both times from `monotonicNow()` in `timers.ts`, which is
`performance.now()`. Thus, if the wall clock of the worker steps forward or backward, the window
does not move.

A claim or heartbeat answer can arrive after its window has already ended. `TaskAttempt` then ends
the window at once, not on the next timer turn. `TaskAttempt.requireLease()` also ends a spent
window before it answers. The worker calls it just before the handler. Thus a claim answer that
arrives a full lease late never starts the handler.

In Go and Rust, the heartbeat loop does not move the watchdog itself. It sends each accepted
renewal to the attempt, and the attempt moves its watchdog later, on its own goroutine or task. A
slow log handler or a busy runtime can delay that step past the end of the window. Thus each
renewal also carries the time when its answer arrived: `acceptedRenewal.answeredAt` in Go, and
`answered_at` of `Beat::Renewed` in Rust. Both come from the monotonic clock of the heartbeat
schedule. In Go, `refreshOwnershipMany` reads the time when `heartbeatRound` returns, before it
takes `heartbeatMu`, so a wait for that lock does not make a timely answer late. The attempt applies
a renewal when its answer arrived before the window ended, also when the attempt reads it after that
end. If the watchdog fires while a renewal waits, the attempt first reads the renewal and applies it
with the same rule. In Go, `superviseOwnership` does this. In Rust, `waiting_beats` in
`Inner::execute` does it, also after the handler returns. `waiting_beats` stops at the first renewal
that moves the window. A verdict after that renewal stays in the channel, and the beat branch
applies it as it applies each verdict. Thus the result is the same as when the beat branch reads
each beat in turn. A renewal whose answer arrived after the window ended does not open the window
again (SM-2103).

If one lease passes without a newer accepted renewal, the watchdog does these steps:

1. Submits `lease_expired`.
2. Stops the heartbeat.
3. Aborts the handler's signal, token, or context.

Settlement then records `lease_lost` without calling `fail_v2`.

Step 2 does not wait for the handler. The attempt leaves the heartbeat set at once, so if the
handler ignores its cancellation and continues, no later round renews its lease. In Rust,
`Inner::execute` calls `Membership::leave` (SM-1445).

If a heartbeat call never settles, it blocks later rounds, because rounds do not overlap. Thus the
watchdog sets the limit on how long a handler continues after its lease ends.

#### After the handler returns

A Rust task leaves the heartbeat round when its handler returns. A TypeScript, Python, or Go task
stays in the heartbeat round, and keeps its watchdog, until the worker writes its final transition.
Thus result validation and the fenced write can wait on the pool for longer than a lease. They do
not give a finished task to recovery. Every accepted renewal still extends the lease.

A Ruby, JVM, or .NET task keeps its heartbeat membership and its watchdog while the handler runs,
which includes its checkpoint and durable wait writes, and while the worker encodes and checks the
result. Then `Worker.Ownership.release` (Ruby `Worker::Ownership#release`, .NET
`Ownership.ReleaseAsync`) leaves the heartbeat round and waits for the watchdog. The final write
runs after that release: the completion, the failure, the release for shutdown, or the
acknowledgement of a cancellation. No round renews the lease while that write waits. If the write
waits until the lease expires, recovery can take the task, and the fence then refuses the write.

The SDKs differ in what a refusal does after the handler has returned.

- TypeScript `TaskAttempt` has no handler-returned state. A `stale` renewal or a lapsed watchdog
  submits `lease_expired`. A due deadline or attempt timeout calls `expire_owned_telemetry_v1`, as
  [Local timers](#local-timers) describes. A `stale` renewal that arrives while that request is in
  flight waits for its answer.
  - If `complete_v1` refuses the write, `Worker.reconcileRefusedCompletion` reconciles it. If a
    heartbeat already delivered a cancellation, the worker calls `acknowledge_cancel_v1`. A refusal
    of that call is a lost lease: the worker records `lease_lost`, gives the span `stale`, and
    writes nothing more (SM-1863).
  - Otherwise `TaskAttempt.reconcileStale` calls `expire_owned_telemetry_v1` under the attempt's
    fence, as for [a stale failure or release](#a-stale-failure-or-release). A `cancel_requested`
    answer goes to `acknowledge_cancel_v1`. If that call accepts, `TaskAttempt` records `canceled`,
    also when a `stale` heartbeat answer arrived first. A `stale` or `not_due` answer reports
    `lease_lost` and leaves the task to recovery. The worker also asks after a `stale` heartbeat
    answer or a lapsed watchdog, as Python, Go, and Rust do. That local decision is not the verdict
    of PostgreSQL. Ruby, the JVM, and .NET finish with the outcome of the heartbeat round
    instead.
  - The worker sends nothing to `fail_v2`. A lost lease gives the span no error status. A failed
    `expire_owned_telemetry_v1` or `acknowledge_cancel_v1` request ends the run with its error. After
    the shutdown abort, the worker first writes `workhorse.worker.shutdown_settlement_failed`, as
    after a failed completion.
- Go `superviseOwnership` and Python `_run_supervised_attempt` record the time when the handler
  returned. After that time, a refused renewal, a lapsed watchdog, or a due expiration only stops
  the renewal. Then the fenced completion or failure gets the same verdict in PostgreSQL:
  - `fail_v2` settles a due deadline or attempt timeout itself.
  - `complete_v1` and `fast_complete_many_v1` refuse it, and also a requested cancellation, without
    a write.
  - Python `_reconcile_rejected_completion` then calls `expire_owned_telemetry_v1` under the
    attempt's fence. It writes `deadline_exceeded` or `timeout_exceeded`, or acknowledges a
    `cancel_requested` answer with `acknowledge_cancel_v1`. Go `reconcileRejectedSettlement` does
    the same.
  - A `stale` or `not_due` answer leaves the task to recovery. Python raises `StaleLeaseError`.
  - Python reports `lease_lost` when the worker cannot acknowledge a cancellation after `fail_v2`
    or `release_owned_v1`. The worker settles nothing then (SM-1863). A `stale` answer from one of
    them goes to a reconciliation, as [A stale failure or release](#a-stale-failure-or-release)
    describes.
  - Go `reconcileRejectedSettlement` returns the cause that it settled as the handler outcome of
    `workhorse.handler.executions`: `deadline_exceeded`, `timeout`, or `canceled`. The span gets the
    TypeScript name of that cause, such as `timeout_exceeded`. Only a `stale` or `not_due` answer
    keeps `lease_lost`, which is `stale` on the span. `settleAfterShutdown` reports the same
    outcomes. A `stale` answer from `fail_v2` or `release_owned_v1` goes to the same
    reconciliation. A lease that expired under an unchanged fence can still settle a due deadline
    or attempt timeout (SM-1811).
- Ruby `reconcile_rejected_completion`, JVM `reconcileRejectedCompletion`, and .NET
  `ReconcileRejectedCompletionAsync` do the same after `complete_v1` or the fast-tier completion
  refuses the write. They call `expire_owned_telemetry_v1` under the attempt's fence before the
  completion path returns. A `cancel_requested` answer goes to `acknowledge_cancel_v1`. A `stale`
  or `not_due` answer submits `lease_expired` and raises `LeaseLostError` (Ruby) or throws
  `LeaseLostException` (JVM and .NET) with the operation `complete` (SM-1649).
  - A heartbeat round that read the membership before the release can still settle the attempt.
    The reconciliation waits for that settlement on the attempt's settlement lock. If the round
    decided first, the reconciliation writes nothing more. It finishes with the outcome of the
    round, as `finish_lifecycle` (Ruby), `finishOwnership` (JVM), or `FinishOwnershipAsync` (.NET)
    does.
  - The JVM and .NET workers settle a heartbeat status off the heartbeat thread, so their
    reconciliation holds the lock for its statements. The Ruby heartbeat thread delivers each
    status inline. Thus the Ruby reconciliation takes the lock only to wait, and a status that
    takes the lock after `Ownership#release` changes nothing.
- After the shutdown abort, a failed statement of this reconciliation ends the run with its error
  in each SDK. The worker first writes `workhorse.worker.shutdown_settlement_failed`, as after a
  failed completion. Python and Ruby do this also from SM-2087. A lost lease writes no record
  (SM-2074).
- The shared runtime fixture `a-refused-completion-settles-its-cause` checks this path in all seven
  SDKs (SM-1695). For each cause, the handler changes its task in PostgreSQL and returns at once.
  The worker's timers wait for the claimed boundaries, and the heartbeat does not run in between, so
  `complete_v1` refuses the write. After one single pass, the fixture reads the task and its
  `attempt_history` rows. No cause stores the result.

  | Cause             | Change before the completion                      | State      | Attempt outcome     |
  | ----------------- | ------------------------------------------------- | ---------- | ------------------- |
  | `deadline`        | `deadline_at` one second in the past              | `failed`   | `deadline_exceeded` |
  | `attempt-timeout` | `attempt_timeout_at` one second in the past       | `failed`   | `timeout`           |
  | `cancellation`    | a cancellation request                            | `canceled` | `canceled`          |
  | `moved-fence`     | `fence_token` plus one, `deadline_at` in the past | `active`   | none                |

#### A stale failure or release

`fail_v2` and `release_owned_v1` answer `stale` when the fence moved. They also answer `stale` when
`expires_at` passed under an unchanged fence. `expire_owned_telemetry_v1` does not read `expires_at`,
so it can still settle a due deadline or attempt timeout under that fence. Thus a `stale` answer
does not always mean that another owner has the task. Each SDK reconciles that answer under the
attempt's fence before the attempt ends (SM-1811, SM-1884):

| SDK        | Reconciliation of a `stale` failure or release                  |
| ---------- | --------------------------------------------------------------- |
| TypeScript | `TaskAttempt.reconcileStale`                                    |
| Python     | `Worker._settle_refusal`                                        |
| Go         | `reconcileRejectedSettlement`                                   |
| Rust       | `Inner::reconcile`                                              |
| Ruby       | `reconcile_refusal`, called from `settle_status`                |
| JVM        | `Worker.reconcileRefusal`, called from `settleStatus`           |
| .NET       | `Worker.ReconcileRefusalAsync`, called from `SettleStatusAsync` |

The reconciliation calls `expire_owned_telemetry_v1`. The answer gives the handler outcome. Each SDK
writes the metric outcome in the `workhorse.task.execution_finished` log record for a known outcome.
The span column states the values of each of the seven SDKs.

| `expire_owned_telemetry_v1` answer                      | Metric outcome      | Span outcome        |
| ------------------------------------------------------- | ------------------- | ------------------- |
| `deadline_exceeded`                                     | `deadline_exceeded` | `deadline_exceeded` |
| `timeout_exceeded`                                      | `timeout`           | `timeout_exceeded`  |
| `cancel_requested`, and `acknowledge_cancel_v1` accepts | `canceled`          | `canceled`          |
| any other answer                                        | `lease_lost`        | `stale`             |

- Go and Rust call `acknowledge_cancel_v1` before `expire_owned_telemetry_v1`. Rust asks
  `expire_owned_telemetry_v1` again after a `not_due` answer, for up to 1 s. Python, Go, Ruby, the
  JVM, and .NET ask once, as TypeScript does when no expiration request is in flight.
- If the `expire_owned_telemetry_v1` request or the acknowledgement fails, the reconciliation
  settles nothing. The attempt then has no outcome in each SDK. The handler span records `unknown`,
  and the error ends the run, as for any settlement write that fails.
- `acknowledge_cancel_v1` refuses after `expires_at` passed. Thus a cancellation request does not
  settle after a lapsed lease, and the task stays with lease recovery.
- Ruby, the JVM, and .NET use the same reconciliation after a refused completion.
  `reconcile_refusal`, `reconcileRefusal`, and `ReconcileRefusalAsync` take the attempt's
  settlement lock first, as for a refused completion. If a heartbeat round already decided the
  attempt, it finishes with that outcome and writes nothing more. Python
  `_reconcile_rejected_completion` calls `_settle_refusal`. TypeScript
  `Worker.reconcileRefusedCompletion` calls `TaskAttempt.reconcileStale`, unless a heartbeat already
  delivered a cancellation.
- TypeScript uses the answer of an expiration request that a local expiry already sent. That
  request asks again after a `not_due` answer, so the reconciliation waits for it for at most 1 s.
  Otherwise, or after no answer in time, it sends one request of its own. If that request reads
  `stale` while the other one is in flight, it waits for the other answer again, also for at most
  1 s. The request that commits first settles the boundary.
- If `acknowledge_cancel_v1` refuses, a `cancelled` outcome that a late heartbeat round submitted
  becomes `lease_expired`. Ruby `Arbiter#refuse_cancellation`, JVM `Arbiter.refuseCancellation`,
  and .NET `Arbiter.RefuseCancellation` make this change. `settle_refusal`, `settle_status`, and
  `reconcile_refusal` call it, and so do their JVM and .NET counterparts. Thus the change applies
  also to a refused completion.
- With a lost lease, the worker settles nothing. Lease recovery settles the task later. Python
  raises `StaleLeaseError`, Ruby raises `LeaseLostError`, and the JVM and .NET throw
  `LeaseLostException`. A reconciliation that sends `expire_owned_telemetry_v1` gives the operation
  `fail` or `release`. If a heartbeat round decided the attempt first, the error keeps the operation
  of that path: `cancel` after a refused acknowledgement, or `heartbeat` after a lost lease. The
  worker catches the error, and the run continues.

If `fail_v2` or `release_owned_v1` answers `cancel_requested` and `acknowledge_cancel_v1` refuses,
the worker also settles nothing. Each SDK then reports `lease_lost` on the metric and `stale` on
the span (SM-1863, SM-1884, SM-2109).

A lost lease ends only its activation, also for the release of a task that has no handler. Each SDK
records `lease_lost` and writes it in the `workhorse.task.execution_finished` record, and the worker
continues to claim. Go `release` and Rust `release_missing` return no error for a lost lease. If
`release_owned_v1`, the acknowledgement, or the expiry request of the reconciliation fails, the
release settled nothing. The attempt then has no outcome, and the error ends the run in each SDK.

A heartbeat or an expiry request can deliver a cancellation while the handler runs. If
`acknowledge_cancel_v1` then refuses it, the attempt has no outcome in each SDK: its duration
records `unknown`, `workhorse.handler.executions` does not count it, and the worker writes no
`workhorse.task.execution_finished` record. The run continues. The handler span outcome is
`canceled` only after PostgreSQL accepts the acknowledgement. A refused acknowledgement is `stale`,
and a failed request is `unknown`. This rule covers
the direct settlement of a delivered cancellation, as [Structured logs](telemetry.md#structured-logs)
states. During the reconciliation of a refused settlement, a refused acknowledgement is a lost
lease, as the paragraph above states. This rule also applies when a heartbeat delivered the
cancellation before that reconciliation.

Python ends supervision in one outer `finally` in `_execute_claimed_task_within_span`, on every
path, including a `BaseException` from the handler.

#### Heartbeat connection

TypeScript workers send heartbeat rounds on one reserved pooled connection. Thus handlers that hold
every other connection cannot starve lease renewal.

Reservation requirements:

- The pool is the attached pool of the queryable. If there is none, the pool is the queryable itself
  when it has `connect()`, as a node-postgres `Pool` does.
- The reservation needs a known capacity (`options.max`) of at least 3. That leaves room for the
  notification listener and one claim.
- If a `Queue` cannot lend the connection, the `Worker` constructor throws. The error text names the
  reason: no pool, unknown size, or the size found. It also names the next step. The queue needs a
  node-postgres pool with a maximum size (`max`) of at least 3.
- No option skips the reservation. The `Worker` constructor and adapter `createWorker()` throw an
  error that names the removal when the options still carry the removed opt-out key.
- The worker does not check a custom `WorkerQueueApi` that is not a `Queue`, because that API
  chooses its own transport.

Every worker on one pool shares the reservation. Like the listener, the reservation has the pool
object as its key. The last holder that closes it returns the client to the pool. Closing does not
wait for a connect that is still pending behind an exhausted pool. The connect stays parked: the
next hold on the pool adopts it, and otherwise the reservation releases the client when it arrives.

- `Worker.run()` takes a hold before its startup readiness check and keeps it until the run ends.
- `runOnce()` takes a hold before it claims. It closes the hold with the last lease, or at the end
  of the pass if the pass claimed nothing.

`heartbeatRoundMs` bounds each round on the reservation, as [Heartbeat round
deadline](#heartbeat-round-deadline) describes. It is at most `heartbeatMs`, and up to 50 ms it
equals `heartbeatMs`. The rounds of the workers on the pool share one transaction on the
reservation, as [Pool renewal](#pool-renewal) describes. A round that waits for the transaction in
flight joins the next one, and the wait counts against its deadline. If a statement of a
round fails or passes the deadline, the round releases the client with an error. node-postgres then
destroys the connection and does not return it to the pool. If a round passes its deadline while it
waits for a connect, it sends nothing on that client, and the next round takes the client. A failed
round asks the pool for the replacement when it ends.

The reservation listens for the `error` event of the client while it holds the client. An error
between rounds destroys the client in the same way, for example when PostgreSQL terminates the
backend of an idle worker. That error changes no lease. A checked-out node-postgres client has no
listener of its own. Without this listener, the error would end the process.

The reservation keeps no session state. Its round timeouts are transaction-local
(`set_config(..., true)`), so the reservation is safe under transaction pooling.

A connection that the reservation destroys keeps the reservation's `error` listener until the
client emits `end`. The release also removes the `error` listener that pg-pool adds to a client that
it removes from the pool. A round that ends inside its transaction leaves PostgreSQL to end that
transaction. Thus a FATAL error can arrive after the release, for example `25P03` for the
idle-in-transaction timeout of the round. Without these two steps, pg-pool emits that error on the
pool, and an application without a pool `error` listener ends.

#### Heartbeat readiness

The rules in this section apply to a TypeScript worker that uses the reserved heartbeat connection.
They do not apply to a custom `WorkerQueueApi` that is not a `Queue` (ADR 0071, rules 3 to 8).

**Startup readiness check.** The startup budget is `max(heartbeatMs, 5,000)` ms
(`heartbeatStartupBudgetMs`). Within this budget, `Worker.run()` does these steps before its first
registration:

1. It waits until the reservation holds a connection.
2. It borrows one more connection from the same pool. It runs the compatibility check of the queue
   on that connection, and returns the connection at once. If the queue already has an answer, the
   check sends no statement.

The budget covers the query as well as the connect. If the query is still running at the end of
the budget, the worker destroys the borrowed connection. If a step does not finish within the
budget, or the query fails, `run()` rejects. The error names the pool and its `options.max` and the
budget, and it asks for more free connections in the pool. A `SchemaCompatibilityError` reaches the caller
unchanged. If `stop()` is called or the signal of the run aborts during the check, the check ends at
once and `run()` resolves. The same applies to the first registration write after the check. The
listener stays best effort and is not part of the check. The worker starts it after the check, so a
listener connection whose `LISTEN` stalls takes no time from the budget.

A connect that arrives after its wait ended has one owner. For each pool, Workhorse parks at most
one late reservation connect, and one late ordinary connect for each borrow that stopped waiting.
The next wait on that pool takes the oldest parked connect instead of a new one, so repeated
timeouts do not queue more connects in the pool. When a connect settles, one handler decides its
outcome: the borrow that waits at that moment receives it, and otherwise the connection goes back to
the pool. A borrow that stops waiting after it received its connection returns that connection
itself.

**Claim gate.** The reservation is usable while it holds a connection. It also stays usable while a
replacement that a failed round started is pending, because a failed renewal is not a loss of
readiness. The reservation is not usable before its first connect, after a connect fails, and after
its connection fails between rounds. While it is not usable:

- the dispatch loop starts no claim, and a claim pass stops before its next queue;
- a claim statement that is already on its way does not run;
- a fast-tier completion runs with a claim limit of 0, so it settles its task and claims nothing;
- `runOnce()` waits for the reservation for the startup budget, then rejects without a claim. If
  `stop()` is called during the wait, `runOnce()` resolves `false`.

A busy lease does not close the gate.

The gate can close while a claim waits for a pooled connection, or while a fast-tier completion
waits for its batch. Thus the worker reads the gate again immediately before each attempt of
`claim_v1`, `claim_many_v2`, and `complete_many_and_claim_v2`, a deadlock resend included. The
worker calls the public claim and completion methods of its queue inside `withClaimGate`, and the
queue sends each claim statement through `claimDatabase`. So a wrapper of these methods still sees
every call. The queue borrows the connection itself, from the pool that the reservation comes
from (`connectionPoolOf`), and reads the gate after the borrow. A node-postgres `Pool` and an ORM
adapter both borrow inside their own `query()`, so neither could read the gate after its borrow. On
an adapter, the claim statements of such a worker thus run on the attached pool, not through the
ORM. If the gate is closed, a pure claim does not run. A fused completion that completes tasks runs
with a claim limit of 0. A claim statement that PostgreSQL has already received still
completes, and its tasks run.

**Replacement.** A connection that fails between rounds is replaced at once. After a failed
connect, the reservation tries again after `100 × 2^n` ms, where n counts the failures. The delay is
capped at the shortest `heartbeatMs` of the workers that hold the reservation. The retry runs also
when no lease is registered. When a replacement arrives after a loss, each worker on the pool wakes
its dispatch loop, and claims start without the wait for the next poll.

**Stop time.** After the dispatch loop of `run()` ends, the unwind window starts. It is
`max(heartbeatMs, 5,000)` ms. These waits of `run()` end by the end of the window: an in-flight
maintenance pass or registration write, the close of the reservation, the close of the listener,
and the deregistration. A wait that passes the window continues without the worker, and the worker
ignores its result. A late maintenance pass or registration write then neither loops again nor
fails a later run. The total stop time of `run()` is thus the time the handlers and the claims in
flight take to end, plus at most the unwind window. A claim in flight is not cut short, because the
tasks it claims hold leases.

A wait that passes the window still belongs to the ended run. Before a later `run()` or `runOnce()`
of the same worker registers, it waits until every stop-path statement of the ended run has
settled, within the startup budget. If one has not settled, the later call refuses to start and
writes nothing. Each `run()` announces a new `instanceId`, and `deregister_worker_v2` deletes the
row only while it names that instance. A late registration write of the ended run could still
replace the row and the pause state of the later run. Each `run()` writes its first
registration at once, also within the registry interval of the ended run. In `runWorkerProcess`, the shutdown grace is `shutdownTimeoutMs`, 25,000
ms by default. At the grace, the runner aborts the handlers, waits at most 250 ms, and exits: with
code 0 if the drain completed in that window after a signal, and with code 1 otherwise. Thus every wait on its stop path ends by the grace plus that window.

**Deregistration order.** A registration write can wait for a pooled connection or for the
`workhorse:worker-registry:<id>` advisory lock, and then commit after the stop deadline. If the
delete ran first, `register_worker_v2` would write the row of the stopped run again, with
`draining = false`. The row would then stay until `prune_worker_registry_v1` removes it. Thus the
TypeScript and Python workers send `deregister_worker_v2` only after each registration write of the
run has settled:

- TypeScript keeps each `refreshRegistration()` call in flight. `deregister()` waits for each one,
  and then deletes the row. `run()` still stops its wait for the deregistration at the end of the
  unwind window. The deregistration then continues without the worker.
- Python `_deregister` waits for `_registration_call`, the registration statement in flight, and
  then deletes the row. A statement that passed its deadline can still commit, so the worker
  deletes the row after any registration statement, also when no refresh of the run succeeded.
  `run()` still stops its wait at the end of the cleanup window. A delete that starts after that
  window waits one stop budget at most for its pool connection.

The Go, Python, and Rust drivers report a lost connection only on the next statement. That statement
fails the round and discards the connection. Their heartbeat connections work as follows:

- Go workers use the pool's dedicated heartbeat connection. The invocations of a Go worker share one hold. `Worker.Run` and `Worker.RunOnce` take it
  after they get the execution permit. They release it before they return the permit. Thus a
  `RunOnce` that waits for the permit cannot release the hold of the invocation that it waits
  behind. The Go startup and claim gate below apply to this connection.
- Python workers on one pool object share one heartbeat connection from that pool. A failed round
  discards it, and the reservation of the pool starts the replacement at once. While the pool holds
  no usable heartbeat connection, the workers claim no task.
- Rust workers on one pool identity share one pooled heartbeat connection. The pool identity is the address that
  `Pool::manager()` returns, so clones of one pool share the connection, and two pools that the
  caller builds separately do not. `shared::HeartbeatConnection` holds the connection while a run
  of any worker on the pool identity holds it. When the last run stops, the connection goes back to
  the pool.
- Each Rust worker sends its own rounds on the shared connection, one round at a time. It bounds a
  round by `heartbeat_round_bound`, and the wait for the rounds of the other workers counts against
  that bound. A failed round discards the connection. One keeper task then takes a replacement at
  once, also when no worker holds an active task. After a failed acquisition, the keeper waits
  100 ms, and it doubles that delay up to the heartbeat interval. An acquisition waits for one round
  bound at most. Dropping a deadpool checkout gives its slot back to the pool, so a timed-out
  acquisition leaves no pending connection.
- While the Rust pool identity holds no heartbeat connection, no worker on it claims a task. A
  fast-tier completion then claims nothing, because its claim limit is zero. When the replacement
  arrives, each worker claims at once and does not wait for its poll. A failed round that keeps the
  connection, or a busy lease, does not close the gate.
- Each Rust run has its own gate (`RunGate`), which holds the shared heartbeat connection of that
  run and closes for good when the run ends. A claim and a completion batch keep the gate of the
  run that started them. Thus a statement that outlives its run claims nothing, also after a later
  run opens its own gate.
- A Rust claim reads its gate again after it gets its pooled connection, immediately before its
  statement. A deadlock resend gets a connection again, so it reads the gate again. If the gate is
  closed, the claim sends nothing. A batched fast-tier completion that can claim also reads its gate
  after it gets its connection. If the gate is closed, it sends the completion with a claim limit of
  zero. A completion with a claim limit of zero does not read the gate, so the gate never stops a
  settlement. A failed round closes the gate before its discarded connection frees a pool slot, so a
  claim that gets that slot reads a closed gate.
- A Rust claim statement holds a permit from the gate until it ends. When the last run on the pool
  identity stops, one cleanup Tokio task owns the close from the start. It closes the gate, waits
  for those permits, for the end of the keeper and of the listener, and for a round in flight to
  return the connection. The stopping run waits for that task until its stop deadline at most. The
  deadline, or a dropped release, ends only the wait of the run, not the close. While a claim
  permit remains, the heartbeat connection stays reserved. The registry entry of the pool identity
  stays until the close settles, so a new run waits for it, within its startup budget, and cannot
  open a second heartbeat connection or listener.
- A Rust run that stops waits for its first registration, its registry refresh, its draining
  refresh, and its deregistration until the stop deadline at most. A dropped run gets one cleanup
  window as its deadline. Teardown does not abort these statements, because
  PostgreSQL can still run a statement after its client left. A statement that outlives the
  deadline stays owned by the worker, and the deregistration runs after the late registration. The
  next run of the worker waits for these statements before it registers, within its startup
  budget. If one still runs at the end of the budget, `run` refuses to start.
- The checkout of a statement of a `HandlerContext` waits for the larger of the lease and 5 s at
  most.
- A Rust run starts within its startup budget, the larger of the heartbeat interval and 5 s. In
  that budget, and in this order, the shared heartbeat connection must be present, and one more
  pooled connection must run the compatibility check. If a step does not finish, `run` returns an
  error that names the budget. The error also gives the size of the pool and its connection,
  available, and waiting counts. The run then ends: before SM-1572, a
  worker that could not reserve its heartbeat connection ran without it. A `shutdown` that resolves
  during startup ends the run at once.

A Go worker starts and claims under these rules (ADR 0071, SM-1576).

1. The startup budget is the larger of `HeartbeatInterval` and 5 s (`minimumStartupBudget`). In it,
   `prepareStart` waits for the shared heartbeat connection. Then it borrows one more pooled
   connection, runs the compatibility check on it, and releases that connection at once.
2. If either step fails or does not complete in the budget, `Run` and `RunOnce` return an error,
   unless the compatibility check refuses the schema, which returns its own error. The error
   names the pool as host, port, and database, its `MaxConns`, the step, and the budget. It also
   gives the error of the last failed acquisition, for example a refused
   connection. Before SM-1576, the worker ignored a failed reservation and continued.
3. One acquisition loop for each pool (`acquireUntilHeld`) asks the pool for the connection. It
   starts at the first reservation and again when a round discards the connection. It runs also
   when no task is active, until a connection arrives or the last holder releases.
4. The loop has one `Acquire` call in flight. A waiter's deadline does not end that call. It ends
   when the pool lends a connection, when the connect fails, or when the last holder releases.
   After a failed attempt, the loop waits 10 ms (`heartbeatReacquireInitialDelay`). The wait
   doubles after each failure, up to the heartbeat interval. The loop uses the shortest interval of
   any worker that held the connection since the connection was created.
5. A round waits for the connection at most until its round bound, and a startup at most until the
   end of its budget. A waiter that stops waiting starts no acquisition, so repeated timeouts start
   no second `Acquire` and no second connect. The loop keeps the connection that its `Acquire`
   returns. If the last holder released first, it closes that connection and removes it from the
   pool (`closeAndRemove`). If the last holder releases while a connect still runs, pgxpool finishes
   the connect and adopts the connection as idle.
6. After the last holder releases, the connection keeps one owner until it settles, as the listener
   hub does (SM-1579). It settles when four conditions are true. No round runs. The loop has removed
   any late connection. The pool no longer counts the held connection. The connection that it
   replaced has settled.
7. The registry keeps the `settled` channel of a released connection in
   `heldHeartbeatConnections.settling`. A new holder on the pool gets a new connection whose loop
   waits for that channel before its first `Acquire`. The new holder's own deadline bounds its wait,
   so a startup can end in its budget while the old round still runs. The error then gives
   `heartbeatConnectionSettlingMessage` as the cause. If the last holder of the new connection
   releases before its loop starts, `closeUnstarted` gives the old channel back to the registry. So
   repeated startups leave no goroutine that waits for the old round.
8. `closeAndRemove` ends each heartbeat connection that leaves the pool. It calls `BeforeClose`,
   then `Close` within `heartbeatCloseTimeout` (15 s), and waits for the cleanup, as the pool
   destructor does. Then `Hijack` removes the connection from the pool at once. `Release` returns
   before the pool counts the connection free, because pgxpool runs an `AfterRelease` hook on a
   goroutine and destroys a closed or expired connection on a goroutine.
9. `removeLocked` runs `closeAndRemove` on its own goroutine and counts it in `removing`. The
   connection settles only when `removing` is 0. So a round that discards its connection ends at
   once, frees the round slot, and the next round uses the replacement. The replacement starts at
   once (ADR 0071, rule 6), so the pool can count both connections while the discarded session
   closes. A stop does not wait for a removal. A removal can end up to 15 s after `BeforeClose`
   returns, after `Run` has returned, and a `BeforeClose` hook that blocks delays it further.
10. While the pool holds no heartbeat connection, `heartbeatReady` is false, and the worker claims
    no task. The dispatch loop starts no claim. A claim first takes its pooled connection
    (`holdClaimConnection`). Then it reads the gate before each statement attempt: each queue, each
    deadlock resend (`queryFencedWriteEach`), and the `claim_many_v2` fallback after a refused fast
    claim. If the gate is closed, it sends no more claim statements. The closed gate does not make
    the claim count as empty or failed, and the tasks that it already claimed run. A fused
    completion gets no reservation. If the gate closes after the reservation, `completeChunk` reads
    it on its held connection before each attempt. From the first attempt that finds it closed, the
    statement has a claim limit of 0, so it settles its tasks and claims nothing. That completion
    also does not count as an empty claim. `RunOnce` claims nothing and reports no progress.
11. A round that holds the connection does not close the gate. A failed round that keeps its
    connection also does not close it. A round that discards its connection closes the gate until
    the replacement arrives.
12. When the replacement arrives, the loop wakes the dispatch loop of each worker on the pool. The
    wake ends an ordinary poll wait, so the first claim starts at once, not at the next poll. A
    release wait keeps its deadline (SM-2086).
13. On stop, `dispatch` waits for every claim and every fused claim in flight before it returns. It
    has no deadline of its own. The drain context ends a claim statement at the end of the grace,
    and the execution context ends a fused completion. If claims are still in flight when the grace
    ends, `dispatch` logs `claimsOutlivedGraceLogMessage` once, with the counts in `claims` and
    `completion_claims`, and keeps waiting. `Run` and `RunOnce` release their hold on the heartbeat
    connection only when they return. So a claim outcome never arrives after the worker released its
    hold (SM-1579).

The Go driver reports a lost connection only on the next statement. So a heartbeat connection that
PostgreSQL closed while no round ran keeps the gate open until the next round fails.

A Ruby worker reserves the heartbeat connection of its pool when `run` or `run_once` starts. The
startup budget is the larger of `heartbeat` and 5 seconds
(`STARTUP_BUDGET_FLOOR`). One deadline at the end of the budget bounds both steps, in this order:

1. `Worker::Heartbeat#reserve` adds the worker, and the heartbeat thread starts a checkout. The
   worker waits for a usable connection.
2. A probe thread (`Heartbeat#readiness`) borrows one other pool connection and runs the
   compatibility query on it. The worker waits for the probe until the deadline. Thus the deadline
   bounds the borrow, a connect that the borrow needs, and the query, for every kind of pool.

If step 1 does not end by the deadline, `run` and `run_once` raise `WorkerStartupError`. If the
probe cannot borrow its connection, or does not end by the deadline, they also raise
`WorkerStartupError`. Its message names the pool, its size, and the budget. A
compatibility query that fails keeps its own error, and an incompatible schema raises
`CompatibilityError`. A stop during step 1 ends the run without an error. The worker registers and
subscribes to the shared listener only after both steps. Thus a stalled `LISTEN` cannot use the
startup budget.

A checkout thread (`Heartbeat::Acquisition`) owns one cycle of the heartbeat connection. It does the
checkout, the hand-over or the disposal, and the return to the pool, in this order. Only after the
pool has the connection back does it clear the cycle, under the heartbeat lock. The heartbeat thread
waits for a checkout at most one round bound. A connection that arrives after that stays with the
checkout thread. That thread hands the connection over if a worker or a member still needs it, and
gives it back to the pool otherwise.

At most one cycle exists for each pool, from its checkout until its return settles. Thus repeated
timeouts start no second borrow, and the pool never holds two heartbeat checkouts. A heartbeat
thread that finds a cycle still on its way back waits for the return, one round bound at a time. A
new reservation thus waits for that return within its startup budget. One readiness probe at a time
runs for each pool in the same way. A `ConnectionPool` also ends the queue wait of a heartbeat
checkout at the round bound.

The heartbeat thread holds the connection while any worker on the pool runs, also with no attempt,
and while a member remains. Between rounds, it checks the socket at least every 100 milliseconds
(`PROBE_INTERVAL`). If PostgreSQL ended the session, or a round failed, the thread discards the
connection and asks the pool for a new one at once. After a refused or late attempt, the thread
waits `Heartbeat.reacquire_delay` before the next attempt. That delay is 100 milliseconds, doubled
for each failure in a row, with ±10% jitter, and at most the interval. A connection that arrives
ends that wait. When the
heartbeat ends a checkout, it waits until the pool has the connection back. Only then does the
thread unregister, if no worker and no member arrived meanwhile.

The claim gate of each run is its `Heartbeat::Reservation`. The gate is open while the run holds that
reservation and a live heartbeat thread holds a usable connection. It opens when a checkout passes
the socket check. It closes before the heartbeat thread ends a checkout, for example to discard the
connection after a failed round. It also closes when a checkout fails and when the thread ends. A
closed reservation never opens again, so a claim of an ended run cannot use the reservation of a
later run. A heartbeat that returns `busy` or rejects a lease does not close the gate. While the gate
is closed, the run claims nothing:

- Dispatch waits. `run_once` ends its pass.
- A claim reads the gate of its own run after it has its connection (`Worker#permitted`). It
  reads the gate immediately before each attempt, and before a deadlock retry too. A closed gate
  withdraws the claim, which sends nothing and does not count as empty.
- At its first attempt, a claim takes a permit from the gate (`Heartbeat::Reservation#enter`). It
  gives the permit back when its statement settles. A closed reservation goes back to the heartbeat
  only when no permit is active. Thus a stop that stopped waiting for a claim does not release the
  heartbeat connection under that claim's statement.
- A fast-tier completion reads the gate of its run in the same way, also when it waited behind
  another statement of its batch. A closed gate makes it send `complete_many_and_claim_v2` with a
  claim limit of 0. A completion that can claim also holds a permit until its statement settles.

When the connection is ready again, the thread wakes the dispatch of each worker on the pool. Thus a
claim does not wait for the next poll. The last worker that stops wakes the thread, which returns
the connection.

#### Heartbeat round deadline

A worker stops waiting for a bounded heartbeat round at its deadline. Closing the connection does
not stop the statement on the server. So each bounded round also sets server timeouts that end the
heartbeat statement, and any idle wait inside its transaction, by the same deadline. Thus a slow
heartbeat statement cannot keep its row locks, or renew a lease, after the worker gave up on it.
The one exception is a `COMMIT` that PostgreSQL has already started, as this section describes
below.

Each bounded round does these steps, all before one deadline:

1. Builds the lease payload. The deadline starts before this step, so serialization counts
   against it.
2. Waits for the transaction in flight on the connection to end, or joins it before its heartbeat
   statement (TypeScript, Go, Python, and Rust, where the rounds of the workers share the
   transaction, as [Pool renewal](#pool-renewal) describes). The round takes the connection, or a new one after a failed round. In TypeScript and
   Python, a failed round starts the replacement when it ends, so the connect starts before the next
   round. A Go round that discards its connection starts the acquisition loop at once. If the
   replacement is not ready, a TypeScript, Go, or Python round waits for it until its own deadline.
   In Rust, the keeper of the shared connection starts the replacement when the failed round ends,
   and a round waits for it until its own deadline. Ruby holds its connection between rounds, and
   takes a new one in its loop before the next round waits for its slot. JVM holds its connection
   between rounds. When a failed round closed or aborted it, the JVM checkout thread gives it back
   to the pool, and then starts the replacement at once. A JVM round waits for that checkout only
   until its own deadline. .NET also holds its connection between rounds. When a failed round left
   it unusable, the .NET checkout task (`Heartbeat.CheckOutAsync`) starts the replacement at once.
   A .NET round waits for it only until its own deadline. A round that gets the replacement during
   its bound sends nothing on it.
   A regular round then runs at once on the replacement, with a full bound, whatever the intervals
   of the leases are by then.
3. Sends `BEGIN`.
4. Sends `SELECT set_config('statement_timeout', $1, true), set_config('idle_in_transaction_session_timeout', $2, true)`
   as its own statement, so that both values apply to the statements after it. Rust sends steps 3
   and 4 as one simple query, `BEGIN; SELECT set_config(...)`, with the budgets written as
   whole-number literals. The 8 ms check and the settings check then apply to that one query.
   .NET sends steps 3 and 4 as one `NpgsqlBatch`, with the budgets as parameters.
5. Sends one `heartbeat_pool_v1` statement for every batch of the round, or of a busy retry's
   selection ([Pool renewal](#pool-renewal)). In TypeScript, Go, Python, and Rust, the batches of
   the rounds that join the transaction go into the same statement. .NET sends one
   `heartbeat_many_v2` statement instead, for one batch. It does steps 3 to 6 again for each batch
   of the round, in order, and sends no batch after the deadline of the round.
6. Sends `COMMIT`. The worker counts the renewals only after `COMMIT` succeeds.

PostgreSQL measures `statement_timeout` for each statement and
`idle_in_transaction_session_timeout` for each idle gap, and it restarts both every time. While the
round can hold a row lock, it has one idle gap before step 5, step 5, and one idle gap before step 6.
So the budgets are set from the time that remains at step 4, in whole milliseconds:

| Budget                                | Share of the time that remains | Least value |
| ------------------------------------- | ------------------------------ | ----------- |
| `statement_timeout` (`$1`)            | one quarter                    | 1 ms        |
| `idle_in_transaction_session_timeout` | one quarter, for each idle gap | 1 ms        |
| Kept for `COMMIT`                     | one quarter                    | none        |

Before SM-1633, `statement_timeout` was one half and each idle gap one eighth. An idle gap is about
one round trip, because PostgreSQL waits for the next statement of the client. With 80 ms for each
round trip and a bound of 750 ms, one eighth was about 84 ms, so the client time could make
PostgreSQL end the session. One quarter leaves room for the round trip.

.NET uses the same shares (`HeldConnection.RoundTimeouts`, SM-1745). It sets them from the time
that remains before step 3, and it makes the 8 ms check at that point.

The heartbeat and both idle gaps together end within three quarters of the time that remains. The
settings statement in step 4 also uses time, so it may use at most the last quarter. If it takes
longer, the round fails before it sends the heartbeat. If less than 8 ms remains at step 4, the
round also fails before it sends the heartbeat. At 8 ms each budget
is at least 1 ms, so no positive budget becomes 0, which would turn the timeout off.

The worker sends no command after the deadline. If an idle gap passes its budget,
`idle_in_transaction_session_timeout` ends the session, and PostgreSQL releases its row locks. The
round then fails, and the worker discards the connection. On a connection that workers share, each
worker of that transaction loses that one round, and each attempt keeps its own watchdog deadline.

No setting bounds `COMMIT` on the supported PostgreSQL versions, which start at 15. A `COMMIT` that
PostgreSQL has already started can thus finish after the deadline, and keep its row locks until
then. The worker checks the deadline again after `COMMIT`, and does not count a renewal that ends
after it.

Some drivers prepare a statement in a cycle of its own, and PostgreSQL restarts the statement timer
after that cycle. So the drivers below prepare no statement of the round in a cycle of its own
after step 4. A preparation uses time before the deadline, but none of the server budgets.

- Go prepares `heartbeat_pool_v1` and the settings statement when it gets a new heartbeat
  connection, before any round uses it. The preparation has the bound of the startup budget,
  max(interval, 5 s), so it also fits when two round trips take longer than one interval. If it
  fails, Go closes that connection, and its acquisition loop tries again. A round waits for the
  preparation only until its own deadline, as it waits for the open.
- Rust prepares `heartbeat_pool_v1` once for each connection (`prepare_cached`), in the round trip
  of steps 3 and 4.
- Python with asyncpg prepares the settings statement and the heartbeat statement before step 3, once
  on each connection (`AsyncpgExecutor.prepare`). It sends `BEGIN`, `COMMIT`, and `ROLLBACK` as
  simple queries, which asyncpg does not prepare. Without a statement cache, asyncpg parses the
  prepared statement again in the cycle that runs it.
- Python with psycopg sends each statement of the round with `prepare=False`. PostgreSQL then parses
  the statement in the cycle that runs it, inside the budget of that statement.

If a preparation uses the time that remains, the Python round fails before it sends `BEGIN`.

A failed statement rolls back while time remains. In TypeScript, Go, and Python, a deadlock
(`40P01`) is then sent again in a new transaction with the time that remains, for every round of
the transaction, at most 3 times in total. In Rust, Ruby, JVM, and .NET, a deadlock fails the
round, and a later round sends again.

In TypeScript, Go, Python, Rust, and Ruby, a round that fails or passes its deadline discards its
connection. The worker cannot know the state of that connection. The exception is a clean expiry
before the heartbeat statement, which the next paragraph describes. The JVM and .NET keep the
connection of a failed round when it is still open and its `ROLLBACK` ended before the deadline.
They discard it in the other cases ([Heartbeat schedule](#heartbeat-schedule), item 5). As before,
a failed round changes no lease: every task continues, and the next round tries again.

A round that expires before it sends the heartbeat statement keeps its connection, because no
statement of the round can still run. The worker keeps the connection in these cases:

1. Less than 8 ms remains before step 3. The round sends nothing.
2. After step 3, and before step 5, less than 8 ms remains at step 4, or the settings statement uses
   more than its quarter. The round then sends `ROLLBACK`, under the rollback rule above. If the
   `ROLLBACK` succeeds, the worker keeps the connection, and the next round uses it.

The worker discards the connection if the `ROLLBACK` cannot be sent, fails, or does not end in its
bound. It also discards the connection if the deadline passes while a statement is in flight. In
TypeScript, Go, Python, Rust, and Ruby, it also discards the connection after any failure at or
after step 5. The JVM and .NET keep a connection that is still open after such a failure, if its
`ROLLBACK` ended before the deadline. The kept round still counts as a failed round: it renews no
lease, and a busy retry schedules no other retry. Thus a handler that holds every
other pool connection cannot make a short round take the heartbeat connection away
([ADR 0071](../decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)).

Each SDK keeps the deadline in one named value, and computes it with one helper that uses the same
formula in every SDK:

`round bound = max(1 ms, interval × 3 / 4, min(50 ms, interval))`

The bound depends on the interval:

| Interval          | Round bound                                              | Example                  |
| ----------------- | -------------------------------------------------------- | ------------------------ |
| Up to 50 ms       | the interval, as before SM-1444                          | 10 ms gives 10 ms        |
| 51 ms to 66 ms    | 50 ms                                                    | 66 ms gives 50 ms        |
| 67 ms to 199 ms   | three quarters of the interval, or 50 ms if that is more | 69 ms gives 51 ms        |
| 200 ms and longer | three quarters of the interval                           | 10,000 ms gives 7,500 ms |

Thus no interval gets a shorter bound than it had before SM-1444, unless the bound is still at
least 50 ms. A short interval still leaves time for a round.

| SDK        | Named value             | Helper                      | Interval                     | Where the round runs                                                                                       |
| ---------- | ----------------------- | --------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------- |
| TypeScript | `heartbeatRoundMs`      | `heartbeatRoundBoundMs`     | `heartbeatMs`                | the reservation (`ReservedConnection`)                                                                     |
| Go         | `heartbeatRoundBound`   | `heartbeatRoundBoundFor`    | `HeartbeatInterval`          | the shared heartbeat connection                                                                            |
| Python     | `_heartbeat_round_ms`   | `heartbeat_round_bound_ms`  | `heartbeat_ms`               | the dedicated connection, on a thread of its own, so the heartbeat thread stops at the deadline            |
| Rust       | `heartbeat_round_bound` | `heartbeat_round_bound_for` | `heartbeat_interval`         | the shared heartbeat connection of the pool identity                                                       |
| Ruby       | `round_bound`           | `Heartbeat.round_bound`     | the shortest member interval | the dedicated connection                                                                                   |
| JVM        | `roundBoundNanos`       | `roundBoundNanos`           | the shortest member interval | the dedicated connection; each read gets a network timeout of the time that remains                        |
| .NET       | `RoundBoundNanos`       | `Heartbeat.RoundBoundNanos` | the shortest member interval | the dedicated connection, on the thread of `HeldConnection`, so the heartbeat thread stops at the deadline |

**Short intervals.** A round fails before its heartbeat if less than 8 ms remains at the settings
statement. Near this minimum, renewal depends on the load of the host and on the driver. The payload,
the wait for the connection, and `BEGIN` use part of the bound first. In one trace, an async
psycopg worker with an interval of 10 ms had a median of 8.59 ms left at the settings statement.
More than half of its rounds failed before the heartbeat. Thus the smallest supported interval is
100 ms ([Supported heartbeat interval](#supported-heartbeat-interval)).

The Go driver also sends a cancel request when a deadline interrupts a query. That request needs a
second connection and can be lost, so the server timeouts do not depend on it.

A round that reaches its deadline renews no lease in it, however many leases the round holds. The
exception is a `COMMIT` that PostgreSQL has already started: it can finish later and renew the
stored leases, but the worker does not count that renewal. The next round still falls due on the
schedule that [Heartbeat schedule](#heartbeat-schedule) describes.

#### Supported heartbeat interval

The smallest supported heartbeat interval is 100 ms, in the TypeScript, Python, Go, Rust, Ruby, and
JVM SDKs. At 100 ms, the round bound is 75 ms. With that bound, a worker renewed its leases in tests
on a loaded host. The .NET worker uses the same round bound, but no .NET test measures renewal at
100 ms yet. A supported
interval does not guarantee renewal: the [margin rule](#heartbeat-schedule) and the load of the host
still apply.

Below 100 ms, the behavior of the worker does not change. The worker accepts the interval, and it
does not reject or warn about it. But on a loaded host, the round bound can be shorter than one
round needs. Then a round can miss its deadline every time.

A round that misses its deadline can make the next round slower. In TypeScript, Go, Python, Rust,
and Ruby, a round that fails at or after its heartbeat statement discards its connection. The next
round then runs on a new connection, as step 2 of [Heartbeat round
deadline](#heartbeat-round-deadline) describes. The JVM and .NET keep the connection of a failed
round when it is still open and its `ROLLBACK` ended before the deadline.

In a new session, the first call of `heartbeat_many_v2` takes more time than a later call.
PostgreSQL compiles the PL/pgSQL function and fills the caches of that session on the first call.
Thus a round after a discard needs more time than a round on a kept connection.

If no heartbeat of a lease succeeds, the worker gets no heartbeat status for that lease. Thus no
heartbeat reports a cancel request for the running handler ([Cancellation](#cancellation)). The
local timer of a deadline or an execution timeout does not use the heartbeat. When it fires,
`expire_owned_telemetry_v1` can still return `cancel_requested`, and the worker then aborts the handler. If
no such timer fires first, the handler runs until the lease watchdog ends the attempt. Recovery then
cancels the task.

This repeated failure needs a round bound. Every round on the dedicated heartbeat connection has
one, as [Heartbeat round deadline](#heartbeat-round-deadline) describes.

If every renewal of a lease misses its deadline, the worker never renews that lease. On the
dedicated connection, one transaction renews every batch of a round ([Pool renewal](#pool-renewal)).
If it misses its deadline, the worker counts no renewal of that round, and the next round sends
every lease again. In .NET, each batch has its own transaction. Thus the .NET worker counts the
batches that committed before the deadline. When the watchdog of an attempt expires, the attempt
loses its lease, and recovery makes the task available again.

In Ruby, JVM, and .NET, one heartbeat thread sends the rounds of every worker on a pool that uses
its dedicated connection. The shortest interval among the leases in those rounds sets the round
bound. Thus one worker below 100 ms also shortens the rounds of the other workers on that
connection.

The minimum applies to the interval option of each SDK:

| SDK        | Interval option                                        | Smallest supported value |
| ---------- | ------------------------------------------------------ | ------------------------ |
| TypeScript | `WorkerOptions.heartbeatMs`                            | 100                      |
| Python     | `heartbeat_ms` of `Worker` and `AsyncWorker`           | 100                      |
| Go         | `WorkerOptions.HeartbeatInterval`                      | 100 ms                   |
| Rust       | `WorkerOptions::heartbeat_interval`                    | 100 ms                   |
| Ruby       | `heartbeat:` of `Worker`, in seconds                   | 0.1                      |
| JVM        | `Worker.Builder.heartbeat` and `WorkerScope.heartbeat` | 100 ms                   |
| .NET       | `WorkerOptions.Heartbeat`                              | 100 ms                   |

#### Heartbeat schedule

Each heartbeat scheduler starts its rounds on a fixed schedule. A scheduler is the loop that sends
the rounds of one worker, or of every worker on one pool in Ruby, JVM, and .NET. Thus a slow or
failed round does not move later rounds toward the end of the lease. Before SM-1444, the next round
fell due one interval after a failed round ended. So one timed-out round left about 0 s of margin
with the defaults.

The scheduler follows these rules in every SDK:

1. A round falls due one heartbeat interval after the previous round started, not after it ended.
   The first round falls due one interval after the first lease registers.
2. One round is in flight at a time. A lease that registers during a round joins the next round. The
   TypeScript worker keeps an explicit flag, `heartbeatInFlight`, because a new lease can schedule a
   timer while a round runs.
3. If a round ends after its next slot, the scheduler starts one overdue round at once. The next
   slot is one interval after the start of that overdue round. The scheduler sends no round for the
   other missed slots.
4. A wake of the loop starts no early round. Go, Python, and Rust wake the loop when the last lease
   leaves, so that it can stop.
5. A replaced connection keeps the schedule. Ruby (`@previous`) and JVM (`previous`) keep the start
   of the latest round in the heartbeat object, outside the loop that replaces a failed connection.
   A failed JVM round that leaves its connection open keeps it. After a failed round that closed or
   aborted it, JVM starts a new checkout at once. A failed checkout runs again after a backoff that
   starts at 100 ms, doubles, and stops at the shortest interval, also when no lease remains.
   .NET (`_previous`) keeps the start of the latest round in `Heartbeat` in the same way. A failed
   .NET round that leaves its connection usable keeps it. After a failed round that left it
   unusable, `Heartbeat.Discard` starts a new checkout at once. A failed .NET checkout runs again
   after a backoff that starts at 100 ms, doubles, and stops at the shortest interval. That interval
   includes the workers that hold a reservation, so the checkout continues while a worker runs.
6. When no lease remains, the scheduler stops. The next lease starts a new schedule. In TypeScript,
   a lease that registers while the round of an earlier lease is in flight gets its slot one
   interval after it registers.
7. A busy retry runs between two regular slots and does not move them ([Busy
   retry](#busy-retry)). It shares the in-flight rule of rule 2.
8. The schedule uses a monotonic clock: `monotonicNow()` in TypeScript, the monotonic reading of
   `time.Now()` in Go, `time.monotonic()` in Python, `tokio::time::Instant` in Rust,
   `CLOCK_MONOTONIC` in Ruby, `System.nanoTime()` in JVM, and `Stopwatch.GetTimestamp()` in .NET.

A replacement connection never starts a second round. Each SDK opens at most one replacement at a
time:

| SDK        | Where the replacement opens                                                                                                                                                                              | Bound on the open                                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | when the failed round ends, in `ReservedConnection.reserve`, asynchronously                                                                                                                              | the `connectionTimeoutMillis` of the pool (none by default)                                                                                                |
| Go         | when the failed round discards it, in `acquireUntilHeld`, a goroutine                                                                                                                                    | none; each round waits for it at most one round bound                                                                                                      |
| Python     | when the failed round gives up its connection (`HeartbeatReservation.lose`). The one acquirer thread of the reservation opens it. On an async pool, each attempt is a request to `AsyncConnectionOwner`. | one round bound of the shortest `heartbeat_ms`. At startup, an attempt can use the rest of the startup budget.                                             |
| Rust       | when the failed round ends, in the keeper task of `shared::HeartbeatConnection`                                                                                                                          | one round bound                                                                                                                                            |
| Ruby       | when the failed round has ended its checkout. A separate checkout thread (`Heartbeat::Acquisition`) opens it.                                                                                            | the heartbeat thread waits one round bound for each attempt. A `ConnectionPool` checkout uses the round bound as its timeout, not the timeout of the pool. |
| JVM        | after the failed round, once its connection is back, on the checkout thread                                                                                                                              | one round bound; the open itself has the `getConnection` timeout                                                                                           |
| .NET       | after the failed round, once its connection is back or its cleanup task owns it, in the checkout task `Heartbeat.CheckOutAsync`                                                                          | one round bound, through a token that cancels `OpenConnectionAsync`. At startup, an open can use the rest of the startup budget.                           |

In TypeScript, Go, Python, Rust, JVM, and .NET, the open does not hold the scheduler. The next round
starts at its slot. If the replacement is not ready, the round waits for it only until its own
deadline. No round starts a checkout of its own.

- A Rust acquisition that reaches its bound stops, and the keeper tries again after its delay.
- A Python attempt that reaches its bound fails. The acquirer thread then tries again after its
  backoff. The backoff has ±10% jitter, and no wait is longer than the shortest `heartbeat_ms`.
- A JVM or .NET round that gets the connection during its bound sends nothing. A regular round then
  runs at once with a full bound.
- In Ruby, the heartbeat thread sends no round while it has no connection. It waits for the checkout
  thread one round bound at a time. A checkout that is still pending stays the current one, so the
  next attempt waits for it and starts no second checkout. If the connection arrives after the next
  slot, the next round is overdue, and it starts when the connection arrives.

Only one round is in flight in each case.

On the dedicated connection, a round sends one transaction with one `heartbeat_pool_v1` statement
for every worker and every 100 leases ([Pool renewal](#pool-renewal)). The transaction ends by the
deadline of the round: the start of the round plus the round bound. If it fails or reaches the
deadline, the round fails, and every lease waits for the next round. Before SM-1633, Ruby and JVM
sent one transaction for each worker and each 100 leases, and gave the statements turns from one
round to the next (`ordered_groups` in Ruby, `nextFirstBatch` in JVM). One statement needs no turns,
so SM-1633 removed them. .NET still sends one transaction for each worker and each 100 leases. It
moves the first batch by one from one round to the next (`Heartbeat.NextFirstBatch`). A shared round
sends one statement for each worker and each 100 leases. It has no deadline and uses autocommit,
except in Go, where each statement is a bounded transaction of its own.

**Margin rule.** After one timed-out round, the next round falls due two intervals after the start
of the last accepted round. That round ends by its deadline. So an attempt keeps its lease after one
timed-out round when `2 × interval + round bound < lease`. This rule gives a margin only where the
bound is below the interval. From an interval of 200 ms up, the round bound is three quarters of the
interval. From a lease of 300 ms up, the default interval is one third of the lease. The rule then
leaves one quarter of the interval for timer delay and for the answer to reach the watchdog. Below
an interval of 200 ms the bound is larger, so the margin at the default ratio is smaller. Up to an
interval of 50 ms, the bound equals the interval. A timed-out round then leaves about 0 ms of
margin, as before SM-1444.

A round that uses its whole bound of one interval ends at the next slot. The scheduler then starts
the next round at once, as one overdue round. Only one round is in flight at a time.

| Value (defaults)                             | Milliseconds |
| -------------------------------------------- | ------------ |
| Lease (`leaseMs`)                            | 30,000       |
| Heartbeat interval (`leaseMs / 3`)           | 10,000       |
| Round bound (three quarters of the interval) | 7,500        |
| Start of the round after the timed-out round | 20,000       |
| Latest end of that round                     | 27,500       |
| Margin before the watchdog expires           | 2,500        |

The worker accepts any heartbeat interval shorter than the lease. It does not reject or warn about
an interval that breaks the margin rule. For example, take an interval of 20,000 ms and a lease of
30,000 ms. If the round at 20,000 ms times out, the next round falls due at 40,000 ms. The lease
ended at 30,000 ms, so one timed-out round gives no margin.

### Cancellation

`cancel_v1` locks the sole runtime row. This serializes cancellation with completion, failure,
checkpoint, wait, heartbeat, and recovery.

`cancel_v1` raises before the lock if a supplied `p_requested_by` is outside 1 to 200 characters.
It also raises if a supplied `p_reason` is outside 1 to 2,000 characters. Both are optional.

#### Inactive work

For ready, future-scheduled, and durable-wait continuations, cancellation deletes runtime and
inserts one immutable `canceled` outcome immediately.

- Never-started work emits no attempt history.
- A durable wait whose logical attempt already started closes exactly one canceled attempt with
  retained provenance.
- A task returned through `release_owned_v1` with no retained provenance for its current attempt
  closes like never-started work, as [Owned release](#owned-release) describes.

#### Active work

1. The first request stores its timestamp, optional `requestedBy`, and optional reason, then appends
   one `cancel_requested` event. Repeated requests keep the first committed metadata.
2. Heartbeat status aborts the handler's `AbortSignal` with `CancellationRequestedError`.
3. `acknowledge_cancel_v1` accepts only the exact unexpired worker/fence. It creates one canceled
   outcome, attempt row, and terminal event.

If the handler ignores the signal until expiry, bounded recovery materializes cancellation and does
not retry.

A handler can throw its own `CancellationRequestedError`, for example after it calls `queue.cancel()`
for its own task. The TypeScript worker then calls `acknowledge_cancel_v1` before it records an
outcome. If PostgreSQL accepts, the attempt closes `canceled`. If no cancellation is pending,
PostgreSQL refuses and writes nothing. The worker then settles the error through `fail_v2` as an
ordinary handler error.

Cancellation is cooperative, not an out-of-band lease revocation. Workhorse cannot interrupt
JavaScript by force. External effects stay at least once. A handler should observe `AbortSignal`,
stop starting new effects, and use provider idempotency, outbox/inbox, or compensation.
`requestedBy` is only audit attribution. The calling application or operator layer owns
authorization.

#### Termination

Use `terminate_task_v1` when an operator must close a full-tier task without waiting for the
handler. No handler version is necessary. Authorize the operator first. At read committed, supply
the task ID, actor (1 to 200 characters), reason (1 to 2,000 characters) and stable request ID
(1 to 512 UTF-8 bytes).

The function locks the runtime row. For inactive work it calls `cancel_v1`. The timeline shows
`canceled` with `source = immediate`, as for ordinary immediate cancellation. If the task never
started, the event has no attempt number and Workhorse writes no attempt history.

For active work, the function removes the runtime, writes a `canceled` outcome, closes the attempt
and records a `canceled` event with `source = termination`. Late writes from the former owner fail.
The process can still run and make external calls. Termination does not undo them.

The outcome keeps the first cancellation time, actor and reason if a request was pending.
In both cases, `task_termination` records the operator's separate request. The first success returns `terminated`.
The same request returns `replayed`. A changed actor or reason with the same ID gives
`request_conflict`. A different ID or another terminal outcome gives `already_terminal`.
A fast-tier task gives `unsupported`. A missing task gives `not_found`.

#### Races with terminal transitions

In a race between cancellation and completion or failure, the first transaction that commits wins.
All terminal paths own the same runtime lock and exclusivity invariant.

- After cancellation commits, stale completion, failure, checkpoint, wait, heartbeat, and
  acknowledgement calls cannot recreate runtime or overwrite outcome.
- After success or failure commits, cancellation reports that existing terminal state.
- Repeated terminal requests do not duplicate events, outcomes, or attempt history.

A recurring schedule owns definitions and occurrence deduplication, not the lifecycle of every fired
task. Canceling one occurrence does not disable the definition or change its revision. It does not
prevent the next occurrence from enqueueing independently.

### Deadlines and execution timeouts

| Boundary          | Scope                                                                                                                                        | Behavior when reached                                                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enqueue deadline  | The stable task identity. An absolute wall-clock boundary that keeps advancing while work is ready, scheduled, waiting, retrying, or active. | PostgreSQL prevents the expired task from entering a new claim and materializes one immutable failed outcome with deadline-specific evidence. A deadline never creates another attempt.             |
| Execution timeout | One logical attempt. Active execution consumes the budget. A named durable wait releases the lease and pauses that accounting.               | PostgreSQL closes the attempt with timeout-specific history. It schedules the next attempt through the persisted retry policy, or materializes terminal failure when the retry budget is exhausted. |

Both boundaries are optional. `execution_timeout_ms` is an integer from 1 through 31,536,000,000.

Every SDK reads an omitted execution timeout and an explicit 0 as no timeout. It then sends no
`executionTimeoutMs` value, and `enqueue_many_v1` stores `execution_timeout_ms` as `NULL`.
TypeScript, Python, Go, and Rust send any other value unchanged, and `enqueue_many_v1` refuses a
fraction or a value outside the range. Ruby, the JVM, and .NET round a duration to the nearest
millisecond, half up. They refuse a nonzero duration that rounds to 0 ms, a negative duration, and a
value above 31,536,000,000 ms before any statement.
[ADR 0114](../decisions/0114-read-a-zero-execution-timeout-as-no-timeout.md) records the rule.

`terminalize_deadline_v1` closes an expired task in one of three ways:

- An active row closes the current attempt with the owning worker and fence.
- An inactive row whose current attempt retains a wait, signal, or human-wait row closes that attempt
  with the latest retained attribution.
- Any other inactive row, including a task returned through `release_owned_v1`, closes with fence 0
  and no `attempt_history` row.

A pending cancellation request takes precedence over all three and closes the task `canceled`.

An ordinary handler should complete within 110 seconds. Then rolling deployments keep practical
drain headroom. A longer operation should use durable execution boundaries: idempotent stages,
named checkpoints, and lease-releasing waits. This recommendation is not a hard database limit,
because deployment grace periods are different. An application should still set execution timeouts
on purpose and not rely on an unbounded handler.

#### Local timers

The worker copies the authoritative timestamps into local timers for prompt cooperative delivery.
At the earlier of `deadline_at` and `attempt_timeout_at`, the local timer calls
`expire_owned_telemetry_v1` with the current worker and fence. PostgreSQL then closes the timed-out
attempt and schedules its retry or terminal failure. It does not wait for lease expiry.

A handler can throw its own `DeadlineExceededError` or `ExecutionTimeoutError`. The TypeScript
worker does not read that error as an expiry. It records a deadline or a timeout only if an answer
from PostgreSQL, such as the answer of `expire_owned_telemetry_v1`, confirms the expiry. Otherwise
`fail_v2` settles the error as an ordinary handler error, and the attempt history keeps it.

A handler can also end while an `expire_owned_telemetry_v1` request is in flight. The TypeScript
worker then reads only the answer of that request. If the answer is `not_due`, the worker sends no
further request, and `fail_v2` settles the handler's error. If a heartbeat already reported the
expiry, the worker asks again until PostgreSQL settles it. The worker waits for the answer for at
most 1,000 ms. If the request fails or gives no answer in that time, the worker logs
`workhorse.worker.expiration_request_failed`, and `fail_v2` settles the attempt. `fail_v2` checks
each boundary again under the row lock. A `stale` answer goes to the reconciliation that a stale
failure uses. The other workers also wait for the answer of a request of the local timer, but with
no fixed limit. In Go and Rust, that wait also ends when the lease watchdog ends the attempt.
[Worker log differences](../parity.md#worker-log-differences) states which workers log a failed
request in this case.

Every SDK cancels the handler for an expiry only after PostgreSQL confirms it. If the answer is
`not_due`, the handler continues to run under its lease, and the worker asks again. Thus a worker
clock that runs ahead cannot end an attempt before the database expiry. The shared expiration cases
in `protocol/v1/runtime.json` check this. Each one compares the database clock at the cancellation
with the expiry that PostgreSQL holds.

A failed expiry request does not confirm the expiry either. For example, a connection fails during
a failover, or the pool gives no connection in time. Every SDK then keeps the handler running and
asks again after the backoff that it uses for `not_due`. The worker does not cancel the handler, and
its run does not end with the error. The lease watchdog still ends an attempt that nobody renews.
In Python, Ruby, the JVM, and .NET, a heartbeat round that reports the expiry also sends the
request. If that request fails, the next round reports the expiry again. The error has no effect on
the other leases of the round. The TypeScript worker does not ask again if the request that a
heartbeat answer started fails. [Worker log differences](../parity.md#worker-log-differences) states
why this difference stays.

Every SDK logs the warning event `workhorse.worker.expiration_request_failed`, with `error.type`
and the task and worker identity, for each expiry request of the local timer that fails while the
handler runs ([Warning event names](telemetry.md#warning-event-names), SM-2013). The Go and .NET
workers do not log a request that fails after the stop of the run cancels it.

The shared case `deadline-settles-after-a-failed-expiry-request` checks this rule in the conformance
runner of every SDK (SM-1934). Its first expiry request fails. The handler must see the cancellation
only after the database deadline, the task must fail with `DeadlineExceeded`, and the same worker
must then complete a second task.

Another actor can end the attempt before the local timer fires. For example, a maintenance tick
calls `timeout_owned_v1` for the overdue attempt. Then the expiry request finds no active attempt
under the fence of the worker, and it answers `stale`. Every SDK then gives the handler the
lease-loss reason, not the timeout reason. A `stale` answer is not timeout evidence, because another
worker can already hold the expired lease. The worker writes nothing more for the attempt.

ADR 0013 records this rule. The shared case `execution-timeout-reports-lease-loss-after-stale-expiry`
checks it in the conformance runner of every SDK. Each runner also checks that the first expiry answer is
`stale`. The table gives the SDK names of the lease-loss reason.

| SDK        | Lease-loss reason after a `stale` expiry answer                    |
| ---------- | ------------------------------------------------------------------ |
| TypeScript | An `Error` with the text `Task lease was lost` on `context.signal` |
| Python     | `StaleLeaseError` as `context.cancellation.reason`                 |
| Go         | `*LeaseLostError` as `context.Cause`                               |
| Rust       | `CancelReason::LeaseLost`                                          |
| Ruby       | `:lease_lost` as `context.cancellation.reason`                     |
| JVM        | `CancellationReason.LEASE_LOST`                                    |
| .NET       | `CancelReason.LeaseLost` as `context.CancelReason`                 |

While the handler runs, every SDK waits longer after each `not_due` answer. The first retry waits
5 ms. Each later retry waits twice as long, to a maximum of 1 s. Each `expire_owned_telemetry_v1`
request locks the task row, and a heartbeat that finds the row locked answers `busy`. A fixed short
retry thus can prevent each renewal until the lease ends (SM-1701). The schedule restarts at 5 ms
for each attempt.

| SDK        | Retry wait after `not_due`                                                           | Owner                                           |
| ---------- | ------------------------------------------------------------------------------------ | ----------------------------------------------- |
| TypeScript | `EXPIRATION_RETRY_MIN_MS` (5 ms), doubles to `EXPIRATION_RETRY_MAX_MS` (1 s)         | `TaskAttempt.requestExpiration`                 |
| Go         | `expirationRetryInterval` (5 ms), doubles to `expirationRetryMaximum` (1 s)          | the ownership supervisor in `go/worker.go`      |
| Rust       | `EXPIRATION_RETRY` (5 ms), doubles to `EXPIRATION_RETRY_MAXIMUM` (1 s)               | the select loop in `rust/src/worker/execute.rs` |
| .NET       | `ExpirationRetryNanos` (5 ms), doubles to `ExpirationRetryMaxNanos` (1 s)            | `Worker.AskForExpirationAsync`                  |
| JVM        | `EXPIRATION_RETRY_NANOS` (5 ms), doubles to `EXPIRATION_RETRY_MAX_NANOS` (1 s)       | `Worker.watchExpiration`                        |
| Python     | `_EXPIRATION_RETRY_SECONDS` (5 ms), doubles to `_EXPIRATION_RETRY_MAX_SECONDS` (1 s) | `watch_expiration` in `Worker`                  |
| Ruby       | `EXPIRATION_RETRY` (5 ms), doubles to `EXPIRATION_RETRY_MAX` (1 s)                   | `Worker#watch_expiration`                       |

The Python `AsyncWorker` runs the attempts of a `Worker`, so it uses the same schedule. After the
handler returns, the Go `expireOwnership` and the Rust `expire_ownership` settle an expiry with a
fixed 5 ms retry inside a budget of 1 s. That path does not use this schedule.

The TypeScript `TaskAttempt` does not use the wall clock of the worker for that timer:

1. The claim's database time is `leaseExpiresAt` minus the worker's `leaseMs`, because PostgreSQL
   computes the lease and the attempt timeout from one clock reading.
2. The timer runs on `monotonicNow()` for the time from that reading to the expiry, plus 1 ms for
   millisecond truncation. It starts when the attempt starts, after the claim answer arrived. Thus
   it can fire late but never early.
3. The attempt aborts the handler signal only after PostgreSQL confirms the expiry.
   `deadline_exceeded` aborts with `DeadlineExceededError`, `timeout_exceeded` with
   `ExecutionTimeoutError`, and `stale` with a lease-loss error. `cancel_requested` takes the
   cancellation path.
4. If the answer is `not_due`, the handler continues to run under its lease. The attempt asks again
   after the database-relative due time, and at least after a backoff that starts at 5 ms and
   doubles up to 1 s. It stops asking when another outcome wins. It also stops when the attempt
   stops, unless a heartbeat has reported the expiry.
5. A failed request is not a confirmation either. The handler continues to run. The timer asks again
   after the same backoff. The lease watchdog still ends an attempt whose lease nobody renews.

Every other SDK converts the earlier of `deadline_at` and `attempt_timeout_at` to a monotonic due
time once, when the attempt starts its expiry watch. A past expiry is due at once. Go and Rust add
1 ms to each due time, so that the clock of PostgreSQL agrees that the expiry passed. After that, the
wait for the expiry and each retry wait after `not_due` read only the monotonic clock. Thus, if the
wall clock of the worker steps forward or backward, no wait changes (SM-1688, SM-1869). The table
names the clock and the function that does the conversion.

| SDK    | Monotonic clock                | Conversion                                      |
| ------ | ------------------------------ | ----------------------------------------------- |
| Go     | the `time.Timer` runtime clock | `ownershipExpirationTimer` in `go/worker.go`    |
| Rust   | `tokio::time::Instant`         | `instant_at` in `rust/src/worker/execute.rs`    |
| .NET   | `Monotonic.Now()`              | `Worker.AskForExpirationAsync`                  |
| JVM    | `System.nanoTime()`            | `Worker.watchExpiration`                        |
| Python | `time.monotonic()`             | `_expiration_due`, called by `watch_expiration` |
| Ruby   | `Process::CLOCK_MONOTONIC`     | `Worker#watch_expiration`                       |

A `deadline_exceeded` or `timeout_exceeded` heartbeat answer is already the verdict of the database.
The worker then aborts the handler at once and calls `expire_owned_telemetry_v1` in the background.
The worker continues to ask until PostgreSQL closes the attempt, even if an earlier timer request
got `not_due`.

A `stale` heartbeat answer can come from the expiry of the attempt itself.
`expire_owned_telemetry_v1` commits the expiry. A heartbeat that PostgreSQL evaluates after that
commit finds no active row. Its answer can arrive before the answer of the expiry. Thus, while an
`expire_owned_telemetry_v1` request is in flight, a `stale` heartbeat answer only stops the
heartbeat.

The answer of the expiry selects the abort reason, as step 3 lists. If that request fails, the
attempt aborts with the lease-loss error and stops asking. The lease watchdog continues to run
during this time. Thus, if an answer never arrives, the watchdog still ends the attempt one lease
after the last accepted renewal. If no expiry request is in flight, a `stale` answer aborts with the
lease-loss error at once.

Workhorse does not preempt JavaScript or external effects by force. The completed timeout transition
still fences every late completion, failure, heartbeat, checkpoint, or wait write. Heartbeat and
bounded maintenance stay fallbacks for process loss and races. Row locks order the races between
cancellation, completion, deadline, timeout, and lease expiry. In each race, the first transaction
that commits wins.

### Retry and recovery

#### Failure

`fail_v2` locks the matching unexpired active generation.

- If budget remains, it calls the PostgreSQL delay selector. It increments the attempt with a
  compare-and-set. It persists any next jitter state and puts the row in ready or scheduled state.
- Otherwise it deletes runtime and inserts a failed outcome.

In both cases it closes attempt history and appends an event atomically. `retry_scheduled` details
include `retry_policy`, `retry_delay_ms`, and `retry_delay_source`.

#### Expired-lease recovery

`recover_expired_v1` cooperatively locks expired active rows in bounded batches.

- A row carrying a cancellation request becomes canceled and does not retry.
- For other rows, it does policy selection and an increment-and-requeue or delete-and-outcome
  transition. The observed fence and expiry are the CAS guards.

TypeScript `Queue.recoverExpired` does not deliver pending child cancellation requests.
Only a [maintenance tick](data-model.md#cancellation-and-errors) delivers them.

If the caller omits the delay, `Queue.recoverExpired(limit)` passes SQL `NULL`. This permits
persisted policy selection. An explicit number stays an override. `lease_expired` details include
the policy, selected delay, and source. An old worker cannot complete later, because its active
generation no longer exists.

The timeout scan skips an attempt with a pending cancellation while its deadline is ahead.
`timeout_owned_v1` settles nothing for such an attempt, because the cancellation wins. Before
migration 0089, the scan locked these rows until the tick committed (SM-1866):

1. Each lock made the heartbeat of the owning worker report `busy`, and `acknowledge_cancel_v1`
   waited for the tick.
2. The rows used the limit of the tick, so a real timeout ordered after them waited for their leases
   to expire.

If the deadline of such an attempt passed after its timeout, the deadline scan leaves the row to the
timeout scan. The timeout scan then calls `terminalize_deadline_v1`, which closes the task
`canceled` with event `source = deadline_reaper`. `fast_recover_expired_v1` skips the same rows in
its candidate scan.

On the fast tier, `fast_recover_expired_v1` gives an attempt with a pending cancellation and a
passed deadline to `fast_terminalize_deadline_v1`. It does this also when the attempt timeout is
earlier than the deadline. That function closes the task `canceled`. Before migration 0090, the
deadline branch took the row only when the deadline was not later than the timeout. Thus recovery
locked the row in each tick and settled nothing until the lease expired (SM-1881).

The deadline, timeout, and lease scans compare against one `v_now` read at entry:

- The deadline and timeout scans seek `task_runtime_deadline_idx` and `task_runtime_timeout_idx` to
  the current time.
- The lease scan reads every active row through `task_runtime_expired_active_idx`, which has no
  `expires_at` key. A tick skips it if another tick ran it recently, as
  [Maintenance cadence](#maintenance-cadence) describes.
- The writes and their per-row compare-and-set guards still read `clock_timestamp()`.

The sequence below shows why a resumed worker cannot overwrite newer work. Recovery replaces the
generation that the old worker held. Thus the late write of that worker matches no row. The lease
watchdog of a worker usually abandons the attempt before that write. If the watchdog does not,
Workhorse still rejects the stale write.

The example retries without delay. A delayed retry waits for promotion first.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/lease-recovery-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/lease-recovery-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/lease-recovery-dark.png">
  <img src="../../site/public/diagrams/lease-recovery-light.png" width="960" alt="Recovery replaces the generation, so the late write of the old worker matches no row">
</picture>

#### Recovery telemetry

`recover_expired_v1` also sets transaction-local counts for expired leases and tasks returned to
live work. `recover_expired_telemetry_v1` returns those counts with total affected rows. `tick_v1`
carries them on its `recover` phase. The production worker path and direct `Queue.recoverExpired`
calls therefore emit the same recovery span and counters.

`expire_owned_telemetry_v1` wraps prompt timeout settlement by a live worker. It returns the exact
next state: `ready` or `scheduled` when the timeout starts another attempt, and null otherwise.
Thus `Queue.expireOwned` emits a retry span and increments the retry counter only if PostgreSQL
starts another attempt. A fast-tier row has no `scheduled` state, so the function reports a ready
fast-tier row with a future `run_at` as `scheduled`. Before migration 0086, the function returns
null for a fast-tier retry. The workers of all seven SDKs read `retry_state` and record the same
retry span and retry count.

#### Owned release

`release_owned_v1(task, worker, fence)` returns an owned task to its queue without consuming
`current_attempt`. A worker of this release names the types of its handlers in each claim, so it
does not claim a task of another type ([Task-type filter](#task-type-filter)). A claim without that
filter can still return such a task, for example a claim of an earlier release or a direct call of
`claim_many_v1`. The attempt belongs to the worker that reaches the handler.

`release_owned_v1` locks the matching unexpired active generation, then:

- answers `cancel_requested` when one is pending;
- delegates to `expire_owned_v1` if `deadline_at` or `attempt_timeout_at` has already passed, so
  that a release never hides a boundary that the database was about to record;
- answers `stale` to a worker whose fence PostgreSQL no longer recognizes.

Otherwise it:

1. Sets the row to `ready` with a new `sequence`.
2. Clears `worker_id`, `fence_token`, `acquired_at`, `heartbeat_at`, `expires_at`, `wait_name`,
   `attempt_timeout_at`, and `error`.
3. Adds the elapsed lease to `execution_used_ms` the way `schedule_wait_v2` does.
4. Notifies `workhorse_tasks`.
5. Appends a `released` event carrying `worker_id` and `fence_token`.

It writes no `attempt_history` row, because the attempt is not closed.

The released row keeps `attempt_started_at` and the accumulated `execution_used_ms`. But no wait,
signal, or human-wait row records it. No worker reached the handler. Thus the release leaves no
attribution for the attempt. Until a later claim reaches a handler, cancellation and deadline
recovery close the task like never-started work:

- The outcome carries fence 0.
- They write no `attempt_history` row.
- The terminal event carries no attempt, and a `deadline_exceeded` event reports `started` as false.

A task that suspended earlier in the same logical attempt keeps the attribution that its suspension
retained. Thus a later release does not erase it. Before schema version 56, `cancel_v1` raised for a
released task. Also, `terminalize_deadline_v1` rolled back the whole recovery pass that reached a
released task.

If a claim returns a task of an unregistered type, each SDK releases it through
`release_owned_v1` and records the `released` handler outcome. If the release loses its lease, the worker records `lease_lost` and
continues, as [A stale failure or release](#a-stale-failure-or-release) states. A claim whose tasks
were all released made no progress. The continuous loop then claims again at once in a release run,
and starts a release wait that a notification does not end when the run ends
([ADR 0126](../decisions/0126-claim-past-the-tasks-that-no-handler-serves-before-the-release-wait.md)).

##### Continuous loop

The continuous loop is TypeScript `Worker.run()`, Python `Worker.run()` and `AsyncWorker.run()`, Go
`Worker.Run`, Rust `Worker::run`, Ruby `Worker#run`, JVM `Worker.run()`, and .NET
`Worker.RunAsync`. All seven keep a release run: the claims in a row that released every task that
they claimed, and the ids of those tasks. They do the same steps:

1. The worker claims a task that it has no handler for. The claim adds the task to the run.
2. The worker releases the task. `release_owned_v1` sets the task to `ready` with a new `sequence`
   and calls `pg_notify('workhorse_tasks', queue_name)`. `fast_release_owned_v1` also sets a new
   `run_at`. Thus the task is behind the other ready tasks of its priority.
3. The run claims again at once. The claim reaches the next ready task. With one slot, it starts
   after the release before it.
4. The run ends at the first of these claims: a claim that returns a task that the run already
   released, the tenth claim of the run, or a claim that returns no task.
5. The loop then starts a release wait, which counts as one empty claim. Its deadline is the next
   empty wait: the base poll interval while the listener is active, or the poll backoff without a
   listener. The worker's own release notification wakes dispatch, but the wake does not end the
   wait. The wait ends only at its deadline, on stop, or on pause.

A claim that ran a handler ends the run and starts no wait. An empty claim outside a run starts the
empty wait. An empty claim inside a run starts the release wait, because it can have found only the
tasks whose release is still in flight. With more than one slot, a claim can run before the release
before it commits.

The run limit is 10 claims. The SDKs name it `RELEASE_RUN_LIMIT` (TypeScript, Rust, and Ruby),
`_RELEASE_RUN_LIMIT` (Python), `releaseRunLimit` (Go), `ReleaseRun.LIMIT` (the JVM), and
`ReleaseRun.Limit` (.NET). The JVM and .NET keep the run in a `ReleaseRun` object.

Thus a worker reaches a task that it can run behind up to 9 claims of tasks that it cannot run
without a wait, because the 10th such claim ends the run. A worker that has no handler for any
ready task makes at most 10 released-only claims between two release waits. If such a task is the
only ready task, the worker claims it at most twice in each wait. With one slot, it claims it
exactly twice: the second claim gets back the task that the first released. With more slots, the
second claim can find no task while the release is in flight, and then it starts the wait. With the
default 5,000 ms poll interval and an active listener, a fleet of N such workers claims that task at
most 2N times in about 5 s. The [Polling cadence](operations.md#polling-cadence) table gives the wait.

A release keeps the priority of its task. If a task that the worker cannot run has a higher priority
than the tasks that it can run, each unfiltered claim returns that task first. The run ends at the
second claim, and the worker does not reach the lower-priority tasks until a worker with the handler
claims the task. The task-type filter removes this case for a worker of this release, because its
claims do not return that task.

The release wait replaces an empty wait that a notification could end. Thus the notification of the
release cannot end the wait early. While the release wait is active, a notification for new work
does not start a claim. The worker claims that work at the deadline. Workers that did not release
the task react to the notification as usual.

An empty claim that returned no task keeps the earlier rule: a notification that arrives after the
claim started ends its empty wait. The next claim then waits the notification claim delay, a random
time from 0 through 50 ms. The SDKs name that delay `NOTIFICATION_CLAIM_DELAY_MS` (TypeScript),
`_NOTIFICATION_CLAIM_DELAY_SECONDS` (Python), `notificationClaimDelay` (Go),
`MAX_NOTIFICATION_DELAY_MS` (Rust), `NOTIFICATION_CLAIM_DELAY` (Ruby), and
`NotificationClaimDelayMs` (.NET). Rust and .NET pick the delay in whole milliseconds.

The SDKs mark the release wait in the empty-wait state of the loop. TypeScript and Go set a
`release` flag on `emptyWait`. Python, Rust, and Ruby store no wake version (`None` or `nil`) in
`empty_wait`. The JVM stores a `null` `version` and .NET a `null` `Version` in its `EmptyWait`
record.

The shared runtime fixture
`a-listening-worker-claims-a-task-it-cannot-run-at-most-twice-in-each-poll-interval` runs a
listening worker with one slot and a 1,000 ms poll interval for 2,500 ms. It splits the releases at
each gap of at least 800 ms, and requires 2 or 3 groups of 2 releases. The window can cut the last
group short. The shortest wait is 900 ms. The release statement stamps `occurred_at`, so a late
release makes the next gap shorter than the wait. The 100 ms margin is for this measurement.

The shared runtime fixture `a-listening-worker-claims-past-the-tasks-it-cannot-run-before-it-waits`
enqueues 11 tasks that the worker cannot run and then one task that it can run. The worker has one
slot and a 1,000 ms poll interval. Before the handled task succeeds, the worker releases each of
the 11 tasks once. The gaps between the first 10 releases are below 500 ms, and the gap before the
eleventh release is at least 800 ms. Each released task stays `ready` with its attempt.

Each runner also requires a session in `pg_stat_activity` whose last query is
`LISTEN workhorse_tasks`, because the fixture proves nothing without a listener.

A worker of this release does not claim the tasks of these fixtures, because its claims name only
the registered type. Thus the three release fixtures, the two above and
`missing-handler-releases-the-task-with-its-attempt-intact`, replace `claim_many_v2` with a claim
that ignores the filter for the whole fixture. Their field `unfilteredClaim` holds that function
body. The runner restores the function after the fixture.

A pause ends a release wait. Thus a resume claims at once, as it does after an ordinary empty wait.

The return of the heartbeat connection does not end a release wait. Each of the seven SDKs follows
this rule (SM-2086). While the claim gate is closed, the worker starts no claim. When the gate
opens, the worker waits for the deadline of the release wait. A claim at once would lease the
released task again, and no handler of the worker can run it. The return of the connection ends an
ordinary empty wait, so the worker then claims at once.

A fused completion claim does not start while an empty wait is active. In every SDK, a fused claim
that returns only tasks of unregistered types releases them and does not change the backoff.

##### Task-type filter

`claim_many_v2` and `complete_many_and_claim_v2` take `p_task_types text[]` (SM-2085). A claim
takes only the ready tasks whose type the list names. A null list names every type, and an empty
list names none. The continuous loop and the single-pass call of each SDK pass the types of the
single and batch handlers that the worker has at the time of the claim. The batch claim, the
fast-tier probe, and the fused completion claim pass the same list. A worker with no handler
passes an empty list and claims nothing.

The SDKs differ in when a handler can join the list:

- TypeScript, Python, Go, Rust, and Ruby read the list at each claim. A handler that the worker
  registers later takes part in the next claim.
- The JVM fixes the handlers at `Worker.Builder.build()` (ADR 0103), so the list does not change.
- .NET refuses a registration after the first run starts (ADR 0107), so the list does not change
  during a run.

Only TypeScript gives the list as a public option: `ClaimOptions.taskTypes` of `Queue.claim`,
`Queue.claimMany`, and `Queue.claimFast`, and `CompletionClaim.taskTypes`. `Queue.claim` with a
list calls `claim_many_v2` with a limit of 1, because `claim_v1` takes no list. A custom
`WorkerQueueApi` that leaves out the list claims every type, and the worker releases a task without
a handler as before. The other six SDKs have no public claim call, so the list stays inside the
worker. Go, Rust, Ruby, the JVM, and .NET send the list sorted. TypeScript and Python send it in the
order of registration. The order does not change which tasks a claim takes. TypeScript, Go, Rust,
Ruby, and .NET put the list in the key that groups fused completions into one statement. Python
reads the list when it sends the statement, and the JVM list does not change, so their key has no
list.

**Example.** A queue holds a task of type `order.ship-v2` at priority 5 and two tasks of type
`order.ship` at priority 0. A worker has a handler for `order.ship` only.

1. The worker claims with the list `["order.ship"]`.
2. The claim passes over the `order.ship-v2` task and returns the first `order.ship` task.
3. The worker runs it. The `order.ship-v2` task stays `ready` at its first attempt, with no
   `claimed` or `released` event.

`claim_many_v3` and `complete_many_and_claim_v3` also take a map of up to 100 types to versions.
Each key must be in the type list if the list is not null. The map follows the same registration
rules as the list. A batch that combines completions must not mix maps. `claim_policy_batch_v3`
and `fast_claim_v3` read the first 1,000 ready rows without a version and the first 1,000 of
each matching route from separate partial indexes. They merge these rows in claim order and keep
the first 1,000 without a row lock. Earlier functions pass no map, so they can claim only tasks
without a version. A claim without a filter or map uses the unversioned index directly.
The budget sample and admission window use at most 100 rows of the selected types. See
[ADR 0139](../decisions/0139-route-tasks-by-handler-version.md) for rollout and recovery.

A row that the filter passes over:

- gets no row lock, so a worker with its handler claims it at once;
- holds no line on the direct path, as a row with a budget does;
- takes no rank of its concurrency key or its budget;
- changes no bucket of the queue rate, the key rate, or a budget.

The bound of 1,000 rows keeps each claim finite when many ready rows of other types come first. The
1,000 rows are the first ready rows with a compatible route before the other checks. Thus a row
whose deadline passed, a row whose execution budget is over, and a fast-tier row whose `run_at` is
still in the future also count. The claim then passes over such a row, and the lock rechecks the
state, `run_at`, and deadline of the row that it takes. If a ready row of a full-tier queue names
a budget, the budget sample of a round reads the same set of routes before the pick reads it.
The pick must read the rows after the budget locks and the clock sample, so it does not
use the rows of the sample. If 1,000 or more such rows or rows of other types come before the first
row that the list names, the claim returns no task, and the worker starts its empty wait. It reaches the row after some of the rows before it leave the ready
state. No index on the task type is added, because each write of a ready row would pay for it.

`claim_many_v1`, `complete_many_and_claim_v1`, `claim_policy_batch_v1`, and `fast_claim_v1` call
their successors with a null list, so they claim every type, as before. The release of
[Owned release](#owned-release) and the release run stay for a task that such a claim returns.

`typescript/core/test/integration-type-filtered-claim.test.ts` counts the ready index entries
that one claim reads with `pg_stat_get_xact_tuples_returned`. With 3,000 ready rows of another type
first, a filtered claim on each tier reads from 1,000 to 1,010 entries and returns no task.

On the full tier, the admission window reads the filtered candidates before it looks up each task.
If statistics report an empty `task` table, a plain join can repeat the window scan for each task.
Since schema 145, a lateral query starts at the candidate ID and takes the first ID in primary key order.
The join accepts only an exact match. This keeps the lookup on `task_pkey` even with
[empty table statistics](operations.md#planner-statistics-of-an-empty-task-table).

The shared runtime fixture
`a-worker-claims-the-tasks-it-can-run-behind-a-higher-priority-task-that-it-cannot-run` runs a
listening worker with one slot on a full-tier and on a fast-tier queue. Each queue holds 3 tasks of
an unregistered type at priority 5 and 2 tasks of the registered type at priority 0. The 2 tasks
must succeed within 5,000 ms. After 1,500 ms more, the 3 tasks must have no `claimed` or `released`
event, a fast-tier fence token of 0, and the `ready` state at attempt 1. The SQL scenario
`type-filtered-claim` pins the same claims without a worker.

##### Single-pass call

The single-pass call is TypeScript `runOnce()`, Python `run_once()` and `AsyncWorker.run_once()`,
Go `Worker.RunOnce`, Rust `Worker::run_once`, Ruby `Worker#run_once`, JVM `Worker.runOnce()`, and
.NET `Worker.RunOnceAsync`. It opens no listener, so a notification does not affect it.
[ADR 0099](../decisions/0099-report-a-released-only-single-pass-as-no-progress.md)
gave the six SDKs of that time one result and one wait rule. The .NET SDK follows the same rule:

1. The call returns `true` only if a handler ran. If the call released every task that it claimed,
   it returns `false`, as a call that claimed no task does.
2. The worker keeps no state between single-pass calls for this case. The next call claims at once.
   If the released task is first in its queue, the worker claims it and releases it again.
3. The `false` result is the wait rule. A caller that loops on the single-pass call must wait after
   `false`. `pollMs` and the release wait do not apply to the single-pass call.

Before ADR 0099, TypeScript `runOnce()` returned `true` for a released-only pass. After that pass
or an empty pass, a second call inside `pollMs` returned `false` without a claim.

The shared runtime fixture `missing-handler-releases-the-task-with-its-attempt-intact` checks two
calls of a worker that has no handler for the one ready task. Its poll interval is 5,000 ms, so a
call that waited for it could not claim again:

- The first call returns `false` and writes one `released` event.
- The second call also returns `false`. It writes a second `released` event, because it claims the
  task again at once.

The TypeScript, Python, Go, Rust, Ruby, and JVM runners make both calls before a worker that has the
handler runs the task.

### Terminal transitions

`complete_v1`, exhausted failure, and cancellation consume the matching runtime row. Runtime
deletion, outcome insertion, any truthful attempt closure, and event append commit or roll back
together. Completion and failure reject a runtime that already carries a cancellation request.

### Enqueue and replay

`enqueue_batch_v1` first validates and canonicalizes every request against one classification
timestamp.

1. Keyed requests get scoped-ownership locks in a deterministic sorted order before ordinal
   processing. This prevents a deadlock between overlapping batches.
2. Exact equivalents return the retained task ID and skip all acceptance side effects. A mismatch
   aborts the whole batch.
3. Then, in caller order, new keyed and unkeyed requests insert identity, runtime, one `enqueued`
   event, and FIFO placement when ready. `enqueue_batch_v1` sends at most one commit-delivered
   notification for each ready queue.

This keeps same-batch duplicates, caller transaction rollback, and ordinary unkeyed behavior.

## Delivery semantics

Workhorse provides durable at-least-once execution. Enqueue idempotency can make repeated acceptance
attempts converge on one durable task identity. It does not make handler execution or external
effects exactly once.

A process can die at either of these points:

- after an external effect but before completion commits;
- after completion commits but before observing the response.

Applications must use provider idempotency keys or transactional outbox/inbox patterns for
non-idempotent effects.

Schedule occurrence deduplication prevents duplicate enqueue for one occurrence second. The
evaluator in PostgreSQL supplies the planned occurrence slot as the key. If concurrent workers race
to fire the same occurrence, a per-occurrence advisory lock and the durable key make them converge
on one task. This does not change handler delivery semantics. After a worker crash, a scheduled task
can still run more than once.

## Read models and health

`Admin.getTask(id)` joins the stable `task` identity and accepted definition to both lifecycle
relations. It coalesces the relation that exists. It keeps `retryPolicy` and the
cancellation-request metadata for active work.

### Health snapshot

`queue_health_v1(p_rejected_since timestamptz)` returns the queue health snapshot. These SDK methods
call it:

- TypeScript `Queue.health()`;
- Go `Queue.Health()`;
- Python `Queue.health()` and `AsyncQueue.health()`;
- .NET `Queue.HealthAsync()`.

The function reads every correctness-sensitive value in one statement. One MVCC snapshot covers the
verified schema version, state counts, and dispatch depths. It also covers dependency, child,
deadline, timeout, promotion, concurrency, rate-limit, rollup, and retention pressure.

- `historyPartitionDays` reports whether each required daily history partition exists.
- `capturedAt` is PostgreSQL's transaction timestamp for the statement.
- `terminal_cleanup_backlog_since` copies `maintenance_state.terminal_cleanup_backlog_since`. It is
  the start of the pass that first ended with a full batch. It is null while terminal cleanup has
  no backlog. Go, Python, Rust, and Ruby return the document as a map, and .NET returns it as the
  `QueueHealth.Snapshot` dictionary. Thus the key reaches callers.
  TypeScript `Queue.health()` maps it to `terminalCleanupBacklogSince`.

#### Snapshot cost

The cost of the snapshot depends on live work, not on lifetime history.

- Live-state counts and depths come from `task_runtime` and are exact.
- Terminal state counts stop scanning `task_outcome` at `HEALTH_HISTORY_SCAN_LIMIT` (100,000) rows.
- The `task_stat_bucket` count stops at the same cap.
- `terminalCountsCapped` and `statistics.bucketsCapped` mark capped values as lower bounds that are
  exact until the cap.

- The terminal retention boundaries come from `terminal_retention_boundaries_internal_v2`.
  `queue_health_v1` reads the clock one time and gives it as a parameter, so each walk compares with
  a constant in its index condition. Each step reads one index row in order. Each walk stops at
  `history_retained_before` and at the first row that cannot be due before the earliest due instant
  that it found. It reads the held rows past their windows and the eligible rows that can be due
  before that instant, at most `terminal_retention_walk_rows_internal_v1()` rows (1,000) in each
  walk. It does not read the rows inside their windows, the rows behind a held watermark, or the
  members of finished task groups inside their windows. A walk that reaches the cap with no eligible
  row reports no boundary
  ([ADR 0122](../decisions/0122-give-cleanup-and-health-one-retention-rule.md)). The cap counts the
  rows after the stored start of the walk, so the next poll does not read the same held rows again,
  as [Retention health](#retention-health) states. `terminal_retention_boundaries_internal_v1` stays
  in the schema, and no function calls it.

The rate-limit block uses the same SQL as `Queue.rateLimitStatuses()`. Thus the two surfaces cannot
disagree about throttle semantics.

#### JIT

Singleton CTEs carry `LIMIT 1` planner hints. Without them, the row estimates of PostgreSQL start
JIT compilation. This adds approximately one second to each snapshot.

The hints alone do not prevent JIT when the queue grows. One statement covers every
correctness-sensitive value, so the plan has hundreds of expressions. Above a few thousand ready
rows, the estimated cost is more than the inlining and optimization thresholds of PostgreSQL. LLVM
then uses seconds to compile a statement that runs in tens of milliseconds.

Thus `queue_health_v1` disables JIT for itself. The four dashboard reads that embed the snapshot
also disable it:

- `dashboard_human_waits_v1`
- `dashboard_queues_v1`
- `dashboard_settings_v1`
- `dashboard_system_v1`

#### Observations

PostgreSQL planner and collector readings are observations, not transactional facts.
`queue_health_v1` returns them under `QueueHealth.observations`:

- per-relation size and tuple statistics from `pg_stat_user_tables`, summed across
  `pg_partition_tree`;
- `oldestTransactionAgeMs` and `lockWaitCount` from `pg_stat_activity`;
- `pg_notification_queue_usage()`.

`queue_health_v1` reads them after the correctness snapshot in the same function call. They can lag
until the statistics collector flushes.

### Health verdict

`evaluate_queue_health_v1(snapshot, policy)` produces `status.level` (`healthy`, `degraded`,
`critical`) and `status.reasons`. Each reason is `{ code, severity, observed, budget }`, plus:

- `queue` on queue admission codes;
- `budgetName` on `budget-blocked`;
- `category` on retention lag;
- `routine` on `maintenance-failing`.

A critical code means that work is stopping or is lost:

- `expired-leases`
- `overdue-deadlines`
- `overdue-execution-timeouts`
- `overdue-external-waits`
- `stalled-promotion`, if the oldest due scheduled runtime exceeds `promotionLagMs`
- `missing-history-partitions`, counting each absent partition side across the current day and the
  three days after it

A degraded code costs storage or throughput: `rollup-stalled`, `retention-lag`,
`terminal-cleanup-backlog`, `terminal-cleanup-stalled`, `eligible-history-partitions`,
`default-history-rows`,
`maintenance-failing`, `schedule-failing`, `concurrency-blocked`, `rate-limit-throttled`, and
`budget-blocked`.

`maintenance-failing` fires once for each routine (`tick`, `history_partitions`,
`history_retention`, or `terminal_storage`) whose newest three recorded runs in `maintenance_run`
have the outcome `failed` and started after `maintenance_state.last_completed_at` of the routine.
Its `observed` value is the count of newest runs that failed one after another after that
completion, at most 50, and its `budget` is 2. Thus one or two failed runs do not change the
verdict. A run with the outcome `succeeded` or `incomplete` ends the count, and a completion of the
routine clears the reason. The tick records a successful run only when it changes a task, so the
count reads only the runs after its last completion: a failure before an idle success does not
count again. The snapshot reports the routines in
`failing_maintenance_routines`, each with `routine_name`, `failed_runs`, and `last_failed_at`.

`schedule-failing` fires when an enabled schedule definition that is not paused has a stored
`last_error_at`. A schedule pass stores the error of a definition that fails, and the next pass that
fires the definition clears it (migration 0095). Thus one failed pass raises the reason at once. Its
`observed` value is the count of such definitions, at most 10,000, and its `budget` is 0. The
snapshot reports the count in `failing_schedule_definitions`, and
`failing_schedule_definitions_capped` marks a lower bound.

No reason reads `observations.oldestTransactionAgeMs`. A transaction of any application in the
database changes that value, so it does not show a Workhorse fault
([ADR 0122](../decisions/0122-give-cleanup-and-health-one-retention-rule.md)).

`terminal-cleanup-backlog` fires if `terminal_cleanup_backlog_since` is older than
`terminal_cleanup_backlog_ms`. Its `observed` value is the milliseconds from that start to
`capturedAt`. Its `budget` is `terminal_cleanup_backlog_ms`. The evaluator reads `capturedAt` as a
timestamp. Thus `evaluate_queue_health_v1` is `STABLE`.

The reason covers a state that `retention-lag` misses. If completions are approximately equal to
the cleanup pace, every pass ends with a full batch, and the tables grow. Cleanup deletes the oldest
rows first. Thus the oldest eligible row can stay younger than its budget.

Schemas 62 and 63 judged the backlog by `row_retention_lag_ms`. Schema 64 gives the backlog its own
budget. Thus an operator can warn on a saturated cleanup and not make `retention-lag` stricter. Its
6 h default is equal to the row retention default. Migration 0065 sets its start value from the
installed row retention values.

The default is large enough for a routine daily release. A saturated cleanup drains such a release
within hours. A zero budget would fire after every such release. Observations do not carry the
backlog start. They hold lagging statistics, and this value is exact.

`terminal-cleanup-stalled` fires when terminal cleanup did not complete a pass for longer than its
budget while terminal rows exist (SM-2019). `queue_health_v1` computes two internal values and
removes them from the public document:

- `terminal_cleanup_owed_since` is the earliest instant when one terminal row passed both of its
  row windows: the later of its `created_at` plus the identity window and its `finished_at` plus the
  outcome window. The snapshot takes it over the first five rows of `task_created_retention_idx`, of
  `task_outcome_retention_idx`, and of `fast_task_outcome_retention_idx`, so it reads at most 15
  index rows. Each value comes from one row, so two rows that each passed only one window do not
  count. When the outcome window is not shorter than the identity window, the first outcome row
  gives the exact instant, because a task finishes after it is created. Otherwise the instant can be
  later than the exact one when each of the first rows still waits for its other window. It is null
  when a row window is null or no terminal row exists.
- `terminal_cleanup_stalled_since` is `maintenance_state.last_completed_at` of `terminal_storage`
  when that value is set and `oldest_terminal_outcome_at` is not null. Before a first completion, it is
  `terminal_cleanup_owed_since` once that instant has passed, so a new database with no rows past
  their windows does not report the reason. After a first completion, the value uses no sample and no
  walk, so rows that a read skips cannot hide a cleanup that stopped. It adds no read, because the
  public document already reports `oldest_terminal_outcome_at`.

Its `observed` value is the milliseconds from `terminal_cleanup_stalled_since` to `capturedAt`. Its
`budget` is `row_retention_lag_ms` plus `maintenance_policy.terminal_cleanup_interval_ms`. With the
defaults, that is 21,900,000 milliseconds (6 h 5 min). The reason reads no retention walk, so it also
fires behind more held rows than a walk examines. A pass completes also when it deletes nothing, so
the reason does not fire while cleanup runs. It reports a cleanup that does not run, for example
when no worker runs maintenance. `maintenance-failing` reports a cleanup that runs and fails. A
snapshot of a schema before version 103 has no `terminal_cleanup_stalled_since`, so the reason does
not fire for it.

#### Health policy

`queue_health_policy` uses `singleton` as its primary key. It owns these thresholds:

| Column                        | Default                       | Application default column                |
| ----------------------------- | ----------------------------- | ----------------------------------------- |
| `promotion_lag_ms`            | 10,000 milliseconds           | `application_promotion_lag_ms`            |
| `rollup_stalled_lag_ms`       | 1,800,000 milliseconds        | `application_rollup_stalled_lag_ms`       |
| `row_retention_lag_ms`        | 21,600,000 milliseconds (6 h) | `application_row_retention_lag_ms`        |
| `partition_retention_lag_ms`  | 172,800,000 milliseconds      | `application_partition_retention_lag_ms`  |
| `eligible_history_partitions` | 2 partitions                  | `application_eligible_history_partitions` |
| `terminal_cleanup_backlog_ms` | 21,600,000 milliseconds (6 h) | `application_terminal_cleanup_backlog_ms` |

`operator_overrides` records provenance. `updated_at` records the last policy change. Migration
0065 appended the two backlog columns after `updated_at`. It copied each column from its row
retention counterpart. It also added `terminal_cleanup_backlog_ms` to `operator_overrides` if
`row_retention_lag_ms` had an override. After that, the two budgets are independent.

| Function                          | Behavior                                                                                                                         |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `sync_queue_health_policy_v2`     | Seeds all six application values without replacing overrides unless `p_force` is true.                                           |
| `sync_queue_health_policy_v1`     | Retained. Seeds the first five and does not change `terminal_cleanup_backlog_ms`. `p_force` also restores its application value. |
| `override_queue_health_policy_v1` | Accepts named non-negative integer values.                                                                                       |
| `revert_queue_health_policy_v1`   | Restores named application defaults.                                                                                             |
| `get_queue_health_policy_v1`      | Returns the policy row.                                                                                                          |

`QueueHealth.budgets` reports the values that the returned verdict used. Callers cannot supply
per-call thresholds. `queue_health_v1` reports the backlog budget as
`budgets.terminalCleanupBacklogMs`. If the schema is older than 64, TypeScript `Queue.health()`
reports `rowRetentionLagMs` there, because those schemas apply that budget.

### Health consumers

`workhorse health --json` writes the same `QueueHealth` object. It exits 2 if the level is not
`healthy`. Separately, the CLI can warn on standard error about the
[planner statistics of an empty task table](operations.md#planner-statistics-of-an-empty-task-table).
The warning does not change the verdict or the exit code.

#### Dashboard health cache

`createDashboardQueueHealthReader` reads the raw `queue_health_v1()` document with one SQL
statement. Earlier, it called `Admin.health()`. Its consumers now give the document back to
PostgreSQL as procedure input. A converted `QueueHealth` would need a conversion back.

- It shares an in-flight read and its document for 3,000 milliseconds.
- The readers in the `DashboardRpcContext` of one host workspace use that cache.
- The reader never caches a failed read.
- The Go `backend.queueHealth` method and the Python `DashboardBackend._queue_health` method keep
  the same cache with the same bound.

`dashboard_system_v1` and `dashboard_settings_v1` call `queue_health_v1` inside PostgreSQL instead.

#### System page

`DashboardSystemPage.status` carries `level` and the raw reasons.

- The SPA derives human wording through `healthCheckMessages`.
- It lists all 17 reason-code checks through `systemHealthChecks`, including passing checks.
- Individual critical and degraded checks appear first with advice and documentation links.
- The SPA labels `rate-limit-throttled` as `Start rate limited`. It labels `concurrency-blocked` and
  `budget-blocked` as `Limiting`. These labels show neutral operating states. They do not change
  the protocol severity.
- It does not display `status.level` or add health thresholds.

`DashboardSystemPage.kpis` also projects `dependencies`, `children`, and `externalWaits` from the
same snapshot for current-pressure drill-downs.

`dashboard_system_v1` groups ready rows by `queue_name` and `priority`. Each
`DashboardSystemQueueRow.priorityBacklog` returns `priority`, `ready`, and `oldestReadyMs`, ordered
by priority descending. PostgreSQL orders queue rows by `queue_name`. The SPA applies display-risk
order.

### Retention health

Retention health includes:

- the persisted policy;
- oldest retained timestamps;
- per-category cleanup lag;
- counts of fully eligible event and attempt partitions;
- bounded row counts for both default partitions.

Fallback counts are exact through 10,000 rows. `defaultHistoryRowsCapped` marks 10,001 as a lower
bound.

Terminal identity and terminal outcome lag count only rows that pass both row windows and whose
`history_through_at` is earlier than the `history_retained_before` of the `history_retention`
routine. That cutoff moves forward once a day. Thus a row that only this cutoff holds is not lag. A
stalled history pass appears as task event and attempt history lag instead.

`terminal_retention_boundaries_internal_v2` also skips each row that a hold keeps on purpose. Terminal
cleanup keeps these rows too
([ADR 0122](../decisions/0122-give-cleanup-and-health-one-retention-rule.md)):

1. A redrive source that has a `task_redrive` row. Cleanup deletes the source in the batch that
   deletes its last target, when the batch has room.
2. A member of a task group whose `state` is not `finished`. The group needs its member outcomes when
   it finishes. An open or sealed group can stay unfinished for any length of time.
3. A prerequisite of a `task_dependency` edge whose dependent has no `task_outcome`.
4. A parent with a child that has no outcome, that is inside a row window, or whose history is at or
   after the watermark. `prune_full_terminal_tasks_internal_v1` tests the child in the same way.
5. A task of a `schedule_occurrence` whose `occurrence_at` is inside
   `schedule_occurrence_retention_days`, or of any occurrence when that window is null.
6. A task of an `enqueue_idempotency` row whose `expires_at` is after the snapshot clock.

Health counts a row that cleanup keeps for another reference: a runtime row, a `task_event` or
`attempt_history` row, or an expired occurrence. Cleanup or history retention is then late to remove
that reference. The key phase and the released-edge phase remove an expired key and an edge to a
terminal dependent before the terminal phase. Each statement that removes a reference that a hold
needs saves the end of that hold in `task_outcome.held_until` or in `terminal_hold_end`, so health
still counts the row from that end (ADR 0122).

One history pass releases a whole day of rows at once, and a hold that ends releases its row at
once. The bounded prune then needs several runs to delete them. Thus a row is due at the latest of
these instants:

- the time when the row passes its row window;
- the first scheduled pass due to release the row;
- the `finished_at` of its task group, if the row is a member of a finished group;
- the latest `expires_at` of its expired enqueue keys;
- the first scheduled pass at or after the expiry of each of its schedule occurrences;
- the latest `finished_at` of its terminal dependents;
- the latest instant when one of its children became eligible: the later of the child row windows and
  the pass that releases the history of the child.

Each window of N days is N times 24 hours, so a due instant does not depend on the session
TimeZone. A pass at time t sets the cutoff to the start of the current UTC day, minus the longer of
`task_event_retention_days` and `attempt_history_retention_days`, times 24 hours. Thus history
through h is releasable from the start of the UTC day after h plus that window. The due pass is the
first `history_retention_local_time` in `maintenance_policy.timezone` at or after that instant. The
instant is fixed for each row. Thus, if a prune stops, the lag still grows. If a pass runs late, its
rows also count as late.

Row lag counts from the earliest due instant of an eligible row. The anchor is `created_at` for
identity lag and `finished_at` for outcome lag. The due instants do not follow the order of the
anchors, so each walk keeps the earliest due instant that it finds. A later row is due at or after
the end of its own window and at or after the history pass that releases its anchor, because its
history is not earlier than its anchor. The walk stops at the first row for which that bound is not
earlier than the earliest due instant, because a later row cannot be due earlier. Thus a row that is
not due cannot hide an overdue row behind it. Each walk examines at most
`terminal_retention_walk_rows_internal_v1()` rows (1,000) after its start. If more held rows come
first, the walk reports no boundary. `terminal-cleanup-backlog` then reports a cleanup that falls
behind, and `terminal-cleanup-stalled` reports a cleanup that does not complete. The public
document reports the oldest eligible anchor as
`eligible_task_identity_at` or `eligible_terminal_outcome_at`. `queue_health_v1` removes the due
instants from the public document.

Since migration 0104 (schema version 103), each walk can start after the held rows that an earlier
poll passed (SM-2021). `terminal_retention_walk_start` has one row for each walk: `identity` and
`outcome`. Each row stores the anchor and the task of the last row of a run of rows at the start of
the walk, and `valid_until`:

1. The run starts at the oldest row, or at the stored run.
2. A row keeps the run when it has an outcome, it is not eligible, its history is behind the
   watermark, and each reason that it waits for ends at a known instant: a row window, or the
   enqueue keys and schedule occurrences that `terminal_row_hold_until_internal_v1` reports. That
   function gives `'infinity'` for a hold that ends at an event.
3. `valid_until` is the earliest of those instants over the run.
4. A walk uses the stored run only while the clock is before `valid_until` and the stored identity
   window, outcome window, occurrence window, and `history_retained_before` are the current values.
   A shorter row window can make a row of the run eligible at once, so a change of either window
   ends the use of the run. A history pass moves the
   watermark, so each walk starts from the oldest row again at least once a day.

No statement removes an unexpired key or an occurrence inside its window from a terminal task, and a
new terminal row has a later anchor, so no row behind the run can become eligible before
`valid_until`. A row that a hold keeps until an event, a row that waits for history retention, or a
task with no outcome ends the run. The cap counts the rows after the start. Thus behind many held
rows, each poll reads at most 1,000 more rows of each index, and the next poll starts after them.

`queue_health_v1` writes `terminal_retention_walk_start` after its reads, with one `INSERT ... ON
CONFLICT DO UPDATE`, only when the value changed. It writes only when `transaction_read_only` is
`off`, `transaction_isolation` is `read committed`, the role has `INSERT` and `UPDATE` on the
table, and `pg_try_advisory_xact_lock(hashtextextended('workhorse:terminal-retention-walk-start', 0))` succeeds.
Each writer holds that lock until it commits, so a poll waits for no row lock. A poll in a read-only
transaction or on a standby reads as before and stores nothing. A poll at repeatable read or
serializable stores nothing too, because a write to a row that another poll changed after its
snapshot fails with SQLSTATE `40001`. A poll of a role that can only read the table, such as the
read-only dashboard role, stores nothing and does not fail with SQLSTATE `42501`.

History lag is based only on fully droppable partitions or expired default rows. It excludes the
intentionally retained partial boundary day.

Row lag grows only after the oldest eligible row has waited longer than its budget.
`terminal_cleanup_backlog_since` shows a terminal cleanup backlog earlier. If the value stays set
across several passes, completions are faster than cleanup. When it is older than
`terminal_cleanup_backlog_ms`, the evaluator raises `terminal-cleanup-backlog`, as
[Health verdict](#health-verdict) describes. Each recorded `terminal_storage` run in
`maintenance_run` gives the rows that the pass deleted. Thus successive runs give the deletion rate.

#### Schedule run retention lag

Only the daily `history_retention` routine deletes schedule runs. Thus the oldest run ages by up to
a day between passes. For this reason, their `retention-lag` reason follows that routine, not
`schedule_occurrence_lag_ms`. That value stays the raw time past the occurrence window. It is also
the `observed` value of the reason.

`queue_health_v1` computes two internal lags and removes both from the public document:

- `schedule_occurrence_pass_lag_ms` measures the oldest row with `fired_at` at or before
  `maintenance_state.last_started_at`, as of that start, against
  `schedule_occurrence_retention_days`.
  - A failing or incomplete pass still records its start. Thus rows that it did not delete stay
    visible.
  - It is 0 if `last_completed_local_date` is NULL and the pass started before
    `retention_policy.updated_at`. A retention-policy change resets completion, and that pass used
    the earlier window.
  - A maintenance-policy change also resets completion but keeps the window. Thus it does not
    trigger this guard.
- `schedule_occurrence_due_lag_ms` is the time since the first scheduled pass after the latest start
  fell due.
  - A start at or after `history_retention_local_time` in `maintenance_policy.timezone` counts as
    the pass of that local day. The next pass then becomes due at that time on the next day.
  - A `last_completed_local_date` covers its whole local day. This includes a forced pass before
    the scheduled time.
  - If there is no recorded start or completed date, the due pass is the first scheduled time at or
    after the oldest run passed its window. That pass was the first that could delete the run. Its
    time stays fixed until a pass starts.
  - The lag continues to grow while no pass starts. Incomplete event or attempt retention does not
    affect it.

`evaluate_queue_health_v1` reports schedule runs in either case:

- the pass lag exceeds `row_retention_lag_ms`;
- the due lag exceeds it while `schedule_occurrence_lag_ms` is above 0.

Between on-time passes, expired runs alone do not degrade health. Every other row category keeps the
direct `row_retention_lag_ms` comparison.
