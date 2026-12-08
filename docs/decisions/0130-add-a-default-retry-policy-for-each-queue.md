# ADR 0130: Add a default retry policy for each queue

- **Status:** Accepted
- **Date:** 2026-12-07
- **Amends:** [ADR 0008](0008-persisted-retry-policies.md)
- **Related:** [ADR 0054](0054-define-what-1-0-0-promises.md),
  [ADR 0057](0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md),
  [ADR 0109](0109-keep-a-function-suffix-when-a-body-change-stays-compatible.md),
  [ADR 0111](0111-define-one-retry-delay-override-range.md)

## Context

ADR 0008 stores a retry policy with each task. It has three types: `fixed`, `exponential`, and
`decorrelated-jitter`. A task without a policy uses a default for each path. After a handler
failure, the default is `(n - 1)^4 + 15 + floor(random() * 10) * n` seconds for failed attempt `n`.
After an expired lease and after an execution timeout, the default is a retry at once.

Four problems remain:

1. An exponential policy gives the same delay to each task that fails at the same attempt. If an
   outage of a dependency fails 10,000 tasks at the same time, all of them retry at the same time.
2. The handler-failure default has a useful curve, but no policy gives it. The default uses
   `random()`, so a replay can select another delay. ADR 0008 does not let a stored policy use
   `random()`.
3. After an execution timeout, a task without a policy retries at once. The handler of the
   timed-out attempt can still run, because a handler that does not read its cancellation does not
   stop. The next attempt can then run at the same time as the earlier one.
4. Each task must carry its own policy. An operator cannot set one policy for all the tasks of a
   queue.

## Decision

Migration 0111 (schema version 110) makes the SQL changes of this record. Migration 0112 (schema
version 111) validates the check constraint of change 4. The SDK schema floor rises from 109 to
110, because each SDK calls the two new functions of migration 0111. No SDK needs migration 0112,
so the floor stays at 110, and schema version 111 is current.

This record solves problem 4 in 1.x. It solves problem 3 only for a task that gets a policy. It
defers problems 1 and 2 to 2.0.0.

### 1. Exponential jitter waits for 2.0.0

A first version of this record added an optional boolean `jitter` to the exponential policy. With
`jitter: true`, PostgreSQL changed the exponential delay `d` to an integer from `ceil(d / 2)`
through `d`, which a hash of the task ID and the attempt selected. The TypeScript `RetryPolicy`
union then added `jitter?: boolean` to its exponential member.

That key is a widened return. `TaskSnapshot.retryPolicy` and the other results that return a stored
policy return the `RetryPolicy` union, so each of these results gets the new key. ADR 0054 calls "a
widened return that an existing caller cannot hold" a break. Two compiler probes against the built
declarations show callers that compile on 1.1.0 and stop compiling with the key:

- A caller declares
  `const keys: Record<keyof Extract<RetryPolicy, { type: "exponential" }>, true>` with the four
  earlier keys. The new key is missing from the object, so the line fails with TS2741.
- A caller passes the policy to a function that takes the fields of a log record:

  ```ts
  declare const task: TaskSnapshot;
  declare function writeLogFields(fields: Record<string, string | number>): void;
  if (task.retryPolicy) writeLogFields(task.retryPolicy);
  ```

  A `boolean` is not a `string | number`, so the call fails with TS2345.

The second probe uses no key set of the result and no exact type of the result. It only assigns the
result to a wider record type that each earlier member fits. Thus an added optional key of a new
type on a result union is a break under ADR 0054, also when the key is optional and also when the
`apidiff` rule of Go calls an added field compatible. The first version of this record read the
rule the other way. This record withdraws that reading.

The key cannot stay in SQL alone. Each SDK can store any policy that PostgreSQL accepts, so a policy
that one SDK enqueues reaches a TypeScript snapshot. Thus `normalize_retry_policy_v1` and
`retry_delay_v1` keep their bodies of schema version 109. An exponential policy with `jitter`, also
`jitter: false`, is a rejection, as before. The check constraint of change 4 holds the queue default
to the output of `normalize_retry_policy_v1`, so no stored policy and no queue default contains
`jitter`.

### 2. A new policy type waits for 2.0.0

A policy type with the curve `(n - 1)^4 + 15 + r * n` seconds, with `r` from a hash of the task ID
and the attempt, gives the handler-failure curve with a reproducible delay. This record defers it
to 2.0.0.

A new type is a new member of the `RetryPolicy` union, so each result that returns a stored policy
returns a wider type. A caller that switches over the three types and assigns the rest to `never`
stops compiling (TS2322). Thus `normalize_retry_policy_v1` keeps the three
types in 1.x.

### 3. The execution-timeout default does not change in 1.x

A change of the default is a breaking change in a 1.x minor release:

- `docs/guides/110-retries.md` and `docs/architecture/data-model.md` state the delay of 0 after an
  execution timeout as a reference value. ADR 0109 condition 3 therefore needs a successor of each
  function that settles a timeout: `timeout_owned_v1`, `fast_timeout_owned_v1`, `expire_owned_v1`,
  `fast_expire_owned_v1`, `recover_expired_v1`, and `fast_recover_expired_v1`.
- A successor does not make the change compatible. ADR 0054 calls a change breaking when caller
  code that ran correctly against the earlier release behaves differently. A new SDK release that
  calls the successors makes a task of the same application wait where it retried at once.
- A successor also gives a mixed fleet two behaviors. The worker that owns the attempt settles a
  timeout, and the recovery of any worker in the fleet also settles it. A worker of each release
  then selects a different delay for the same task.

Thus 1.x keeps the default. It gives two compatible ways to delay the retry, and both are opt-in:

- a retry policy on the task, which applies to every path, as ADR 0008 states
- a default retry policy for the queue, from change 4

For example, an operator sets the queue default
`{type: "exponential", initialDelayMs: 20000, multiplier: 2, maxDelayMs: 600000}`. A new task of
the queue then waits 20 s after its first timeout, instead of 0 s.

The expired-lease default stays a retry at once. ADR 0008 rejected that change, and this record
adds no new argument. A dedicated per-queue delay for the timeout path is rejected too: a queue
default already reaches every task of the queue that has no policy.

A change of the default is a candidate for 2.0.0. A maintainer decides it.

### 4. An operator can set a default retry policy for a queue

`queue_control.default_retry_policy` holds a normalized policy or NULL. `set_queue_retry_policy_v1`
sets or clears the default with the actor and the reason of queue pause, and
`queue_retry_policy_v1` reads it. Each SDK has a call for each function.

The setter records its actor, reason, and time in its own columns:
`default_retry_policy_updated_by`, `default_retry_policy_reason`, and
`default_retry_policy_updated_at`. A shared use of `updated_by`, `reason`, and `updated_at` is
rejected: a row then kept the request ID digest of the last pause next to the actor and the reason
of the last policy change. The setter does not record the request ID of the audit, so it needs no
request ID columns.

The setter takes the shared tier lock of the queue before it writes the row, in the order of an
enqueue and of `set_queue_tier_v1`. Without the lock, a deadlock occurs. Transaction A sets the
default and holds the row. Transaction B changes the tier, holds the exclusive tier lock, and waits
for the row. Then A enqueues on the queue and waits for the shared tier lock, and PostgreSQL ends
one transaction with SQLSTATE `40P01`.

The tier-lock order does not make each composition of calls safe. A transaction that composes two
queue administration calls on one queue, or one such call and an enqueue, can still deadlock with a
second transaction. These cases occur at read committed:

- Transaction A pauses the queue or changes its history settings. Transaction B starts a tier
  change, takes the exclusive tier lock, and waits for the row. A then sets the default and waits
  for the tier lock.
- Transaction A sets the default of a new queue and holds the new row. Transaction B starts a
  purge, takes the purge lock, and waits for the row. A then purges and waits for the purge lock.
- Transaction A enqueues with an idempotency key. Transaction B sets the default, holds the row,
  and enqueues with the same key, so it waits for A. A then sets the default and waits for the row.

A pause, a tier change, and an enqueue on one queue can deadlock in the same way before this record.
A fix of each order changes the pause, history, and purge functions, and their lock orders are
older than this record. This record keeps those functions. It states a rule instead: run each queue
administration call (pause, resume, history settings, tier change, purge, and the default retry
policy) in its own transaction, and do not compose one with an enqueue. When each call commits
before the next call, the second transaction waits for the commit and continues.
`docs/architecture/operations.md` states the rule, and the tests `queue administration calls at
read committed` pin each case with the calls composed and with each call in its own transaction.

Migration 0111 adds the constraint only when `queue_control` does not have it. An operator can
then apply the steps again from an earlier schema version. A drop and a new `NOT VALID` add is
rejected, because the guard of ADR 0053 refuses a migration that drops a constraint and adds it
again `NOT VALID`.

A check constraint holds the column to the output of `normalize_retry_policy_v1`. Migration 0111
adds the constraint `NOT VALID`, so the step does not scan `queue_control` while it holds
`ACCESS EXCLUSIVE`. The table has one row for each queue, with no upper bound. Migration 0112
validates the constraint alone, under `SHARE UPDATE EXCLUSIVE`, as the schema lifecycle requires.
A clean installation creates the same validated constraint.

The precedence is: the policy of the request, then the default of the queue, then the defaults of a
task without a policy.

The enqueue copies the default into the task. `retry_delay_v1` does not read the queue. This keeps
the rule of ADR 0008: the stored policy of a task decides its delays. Thus:

- A change of the default does not change a task that already exists. An enqueue copies the
  default that it reads with the tier, so an enqueue in progress during a change can keep the
  earlier default.
- A snapshot and a claim show the policy that applies.
- A failure, a recovery, and a timeout read no other table.

The copy occurs after the idempotency fingerprint, so the fingerprint holds the policy of the
request. A replay of the same request after a change of the default returns the first task and
does not conflict. The replacement path of `enqueue_debounce_v1` copies the default in the same way.
A schedule fire enqueues through `enqueue_batch_v1`, so it copies the default in force at the fire.
A redrive copies the stored policy of its source task.

A lookup at retry time is rejected. It changes accepted tasks when an operator changes a default,
and it adds a read of `queue_control` to each failure.

### 5. The SDK calls keep the idioms of each SDK

Each SDK adds a setter and a getter for the queue default. These differences between the SDKs are
intended:

- .NET takes the typed `RetryPolicy` record and returns a `JsonElement?`. The other SDKs take and
  return the JSON object type of their enqueue option: the TypeScript `RetryPolicy` union, a Python
  `RetryPolicy` mapping, a Go `map[string]any`, a Rust `RetryPolicy` map, a Ruby `Hash`, and a
  Java `Map`.
- Java returns `Optional.empty()` when the queue has no default, as its other optional reads do.
  The Kotlin extension returns `null`. The other SDKs return `null`, `None`, or `nil`.
- Ruby, the JVM, and .NET check the shape and bounds of an enqueue policy before the statement, as
  before this record. For the new setter, only .NET checks the policy before the statement, because
  it must convert its typed record to JSON. Ruby checks only that the setter policy is a `Hash` or
  `nil`, before it checks the audit. Ruby and the JVM send the setter policy to PostgreSQL, which
  checks its shape. PostgreSQL is the authority in each SDK.
- A later .NET option of `RetryPolicy` must be an `init` property, not an overload of a factory.
  A second overload gives the method group no natural type. Then the line
  `var factory = RetryPolicy.Exponential;`, which compiles on 1.1.0, fails with CS8917.
  `RetryPolicyFactoryTests` checks that each factory has one overload.
- Each SDK rejects an empty queue name in the setter and in the getter before the statement. Before
  this record, TypeScript, Python, Go, and Rust sent an empty name to PostgreSQL. For the getter,
  PostgreSQL returned NULL, so these four SDKs now check the name too.
- Python checks schema compatibility before it checks the audit, as each Python `Admin` call does.
  The other SDKs check the audit first. Both orders reject the call before its statement.

## Consequences

- The changes of the bodies of `enqueue_batch_v1` and `enqueue_debounce_v1` are compatible, as ADR
  0109 requires. No name, argument, or result changes. Each input that the earlier bodies accepted
  gives the same result. `normalize_retry_policy_v1` and `retry_delay_v1` do not change.
- No public type of an SDK changes, and no result gets a new key. A policy has the three types and
  the keys of 1.1.0, so a process of 1.1.x can read and enqueue each task that got a queue default.
  A mixed fleet needs no order beyond the schema migration.
- Each SDK calls the two new functions, so the SDK schema floor rises from 109 to 110. The current
  schema version is 111.
- The enqueue reads the default in the statement that reads the tier. The new internal function
  `lock_queue_controls_internal_v1` takes the shared tier lock and reads both, and
  `lock_queue_tiers_v1` reads its fast-tier queues from it. Thus an enqueue reads `queue_control`
  as often as before.
- The scenario `retry-policy-defaults` in `protocol/v1/scenarios.json` pins the queue default and
  the rejection of `jitter` in all seven SDKs.
- A task without a policy, on a queue without a default, still retries at once after an execution
  timeout. The documentation tells the reader to set a policy or a queue default.
- A caller that composes queue administration calls in one transaction can get SQLSTATE `40P01`.
  The documentation states the rule of one call for each transaction.

## Follow-ups

- Add exponential jitter in 2.0.0, where a new key of the `RetryPolicy` result type can break a
  caller.
- Add the policy type with the curve `(n - 1)^4 + 15 + r * n` seconds in 2.0.0, where a new member
  of the `RetryPolicy` union can break a caller.
- Add a CLI command and a dashboard control that set and read the default retry policy of a queue.
- Decide in 2.0.0 whether a task without a policy waits after an execution timeout.
