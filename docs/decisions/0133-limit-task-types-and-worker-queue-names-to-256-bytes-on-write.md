# ADR 0133: Limit task types and worker queue names to 256 bytes on write

- **Status:** Accepted
- **Date:** 2026-12-11
- **Issue:** [SM-2121](https://linear.app/stablemates/issue/SM-2121)
- **Departs from:** [ADR 0109](0109-keep-a-function-suffix-when-a-body-change-stays-compatible.md)
  condition 3, one time, for the seven functions of section 3
- **Related:** [ADR 0054](0054-define-what-1-0-0-promises.md),
  [ADR 0057](0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md),
  [ADR 0118](0118-isolate-each-schedule-definition-in-a-schedule-pass.md)

## Context

A task type and a queue name identify the rows of each dashboard read. Before this record, only
some writes limited them:

- Since migration 0094, `enqueue_batch_v1` refuses a queue name of more than 256 UTF-8 bytes.
- No write limited a task type.
- `register_worker_v1` kept each queue name of a worker at any length, the first name and the
  others. This record calls the names after the first one the secondary queue names.

The statistics export of #1415 (`dashboard_stats_export_v1`) had to read each long name through a
bounded label key, because a long name could make a `jsonb` value pass its size limit. Each other
dashboard read that groups or returns these names has the same problem. A limit at write time
removes the problem at the source.

A name that is valid today then becomes an error. The maintainer accepted this change in the next
minor release, in all seven SDKs (comment on SM-2121, 2026-12-11).

## Decision

### 1. The limit is 256 UTF-8 bytes

PostgreSQL measures a name with `octet_length`, the number of bytes of its UTF-8 form. The limit is
256 bytes, the limit of a queue name, a concurrency key, a budget name, and a policy namespace. A
name of exactly 256 bytes passes. A name of 257 bytes fails, also when it has fewer than 256
characters.

### 2. The limit applies to these names

| Name                                    | Applies | Reason                                                                                                                           |
| --------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Task type                               | Yes     | No write limited it. The statistics buckets, the settings tables, and the error envelopes group by it.                           |
| Each queue name of a worker             | Yes     | `register_worker_v1` kept each name at any length. The first name is the `queue_name` column, so it gets the limit too.          |
| Queue name of a task                    | Yes     | Unchanged. `enqueue_batch_v1` has refused a longer name since migration 0094. Each SDK now refuses it first, with a typed error. |
| Schedule name                           | No      | No dashboard read of #1415 groups by it, and the issue does not name it. A later issue can limit it.                             |
| Task group name                         | No      | `create_task_group_v2` already limits it to 200 characters after the trim.                                                       |
| Namespace, budget name, concurrency key | No      | Each already has a limit of 256 UTF-8 bytes.                                                                                     |

### 3. PostgreSQL refuses a longer name at each write

Migration 0115 (schema version 114) adds the check `octet_length(name) > 256` to seven functions:

| Function                                | Refused name                     | Message                                                   |
| --------------------------------------- | -------------------------------- | --------------------------------------------------------- |
| `enqueue_batch_v1`                      | `type` of each request           | `task type must contain at most 256 UTF-8 bytes`          |
| `enqueue_debounce_v1`                   | `type`                           | `task type must contain at most 256 UTF-8 bytes`          |
| `enqueue_throttle_v1`                   | `type`                           | `task type must contain at most 256 UTF-8 bytes`          |
| `sync_schedule_definitions_internal_v1` | `type` of each definition        | `schedule task type must contain at most 256 UTF-8 bytes` |
| `sync_contract_definitions_v1`          | `taskType` of each definition    | `contract task type must contain at most 256 UTF-8 bytes` |
| `register_worker_v1`                    | each member of `p_queue_names`   | `queue name must contain at most 256 UTF-8 bytes`         |
| `redrive_v1`                            | the task type of the source task | `task type must contain at most 256 UTF-8 bytes`          |

Each error has SQLSTATE `P0001`. `enqueue_v1`, `enqueue_many_v1`, `add_task_group_members_v1`,
`create_task_group_v2`, and `finish_task_group_internal_v1` enqueue through `enqueue_batch_v1`, so
they refuse a longer task type too. `create_task_group_v2` checks each callback with
`enqueue_batch_v1` before it stores the group. `enqueue_debounce_v1` and `enqueue_throttle_v1` can
return before their call to `enqueue_batch_v1`, so each checks the task type before its first lock.

`redrive_v1` copies the task type of its source task into a new task. If an earlier release
accepted the source with a longer type, the redrive raises the error before it writes. A redrive
writes a new task, so it gets the limit of an enqueue. `redrive_many_v1` calls `redrive_v1` for each
task, so one such task fails the whole call, as a fast-tier refusal does. A filter on the task type
can leave such a task out.

### 4. Each SDK refuses a longer name first

Each SDK checks the task type and the queue name before it sends a statement, also before the
compatibility query and a contract read. It raises a typed error. The message contains
`<kind> must contain at most 256 UTF-8 bytes, but it contains <n>`, where `<kind>` is `task type`
or `queue name`. Go puts the position of the request in a batch before it. `docs/parity.md` ("Name
size limits") lists the other small differences of order and of invalid Unicode.

| SDK        | Error                                                              | Fields                                  |
| ---------- | ------------------------------------------------------------------ | --------------------------------------- |
| TypeScript | `NameSizeLimitError`, a `WorkhorseError`                           | `kind`, `actualBytes`, `maxBytes`       |
| Python     | `NameSizeLimitError`, a `WorkhorseError` and a `ValueError`        | `kind`, `actual_bytes`, `max_bytes`     |
| Go         | `*NameSizeLimitError`                                              | `Kind`, `ActualBytes`, `MaxBytes`       |
| Rust       | `Error::NameSizeLimit`                                             | `kind`, `actual_bytes`, `max_bytes`     |
| Ruby       | `Stablemates::Workhorse::NameSizeLimitError`, a `Workhorse::Error` | `kind`, `actual_bytes`, `max_bytes`     |
| JVM        | `run.workhorse.NameSizeLimitException`, a `WorkhorseException`     | `kind()`, `actualBytes()`, `maxBytes()` |
| .NET       | `Workhorse.NameSizeLimitException`, a `WorkhorseException`         | `Kind`, `ActualBytes`, `MaxBytes`       |

Each SDK checks these calls: an enqueue and a batch enqueue, a task group callback and member, a
schedule definition, a contract definition, the queue name of a child task, and the queue names of
a worker. A worker refuses a longer queue name when the application creates it, before it
registers.

The task type of a child task is the one exception. A durable handler that an earlier release ran
can have a stored child with a longer task type. A replay of that handler sends the same request,
and PostgreSQL returns the stored child and its result. If the SDK refused the type first, the
replay of a parent that started before the upgrade would fail. So no SDK checks the task type of a
child request. PostgreSQL refuses a new child with a longer task type, because
`create_single_child_v2` and `create_children_v2` enqueue each new child through `enqueue_many_v1`.
The handler then gets the plain database error (SQLSTATE `P0001`).

The default queue of a client is the queue of each request that names no queue. TypeScript, Ruby,
the JVM, and .NET check it when the application creates the client or its options. Python, Go, and
Rust check it at each call that uses it, because their client constructors cannot return an error.
Both points come before the first statement. `docs/parity.md` ("Name size limits") records this
difference.

Ruby, the JVM, and .NET refused a longer queue name of an enqueue before this record, with an
argument error. They now raise the typed error of the table. A caller that catches the argument
error for this case must catch the new type.

### 5. The functions keep their suffixes

ADR 0109 condition 3 says that a function body change that refuses an input that the documentation
states the function accepts needs a successor. `docs/architecture/dashboard.md` stated that a task
type has no length limit and that worker registration keeps the secondary queue names at any
length. Thus this change breaks condition 3.

The maintainer decided to keep the seven suffixes. With a successor, each function of an earlier
release keeps its body, so a process of an earlier release keeps writing long names until a
contract step retires the earlier protocol. The problem then stays at the source for months. With
the body change, PostgreSQL refuses a longer name from each writer at the commit of the step.

### 6. The redrive checks require schema 118 (amended 2026-12-12)

The redrive checks require schema 118. Versions 114 through 117 enforce the size limit,
but cannot identify the blocked source or refuse the copy in a dry run. The amendment below
explains why the floor rises from 117 to 118. [ADR 0136](0136-charge-the-full-cost-of-a-named-budget-at-claim.md)
raises the floor again to 120. The SDK check covers only the SDK of
this release. The floor makes sure that the database also refuses each other writer, such as a
process of an earlier release or a direct SQL call.

### 7. Stored rows stay

The step adds no table constraint and changes no stored row. A constraint would fail on a row that
an earlier release accepted. A row with a longer name stays until retention deletes it, and each
dashboard read keeps its label keys for it. A schedule that an earlier release stored with a longer
task type fails each fire, and the schedule pass records the error on its row (ADR 0118). A task
group callback that an earlier release stored with a longer task type records a `callback_failed`
event when the group finishes.

## Consequences

- On replay, Workhorse compares the whole request with the stored request for each child. A different
  type causes a replay conflict, for a single child or a child set. Keep the old type for these
  replays until the parent task is terminal. The [upgrade notes](../upgrading.md) show how to
  find these parents.
- During a rolling deployment, the migration runs first. A process of an earlier release then gets
  a plain database error (SQLSTATE `P0001`) for a longer name, not the typed error of section 4.
  For each name of at most 256 bytes, that process keeps working.
- A worker of an earlier release with a longer queue name gets the same plain error from each
  registration.
- The conformance scenario `name-byte-limits` in `protocol/v1/scenarios.json` holds the SQL side.
  It sends a name of 256 bytes, a name of 257 bytes, and a name that ends at byte 256 or byte 257
  with a three-byte character. Each SDK has a unit test with the same three names for its own
  check.
- The changelog of each SDK states that a name that was valid becomes an error.

## Alternatives considered

- **Successor functions (`_v2`).** This follows ADR 0109. It adds seven functions and changes each
  statement catalogue. Section 5 gives the reason against it.
- **A check in the SDKs only.** This needs no migration. A direct SQL call and a process of an
  earlier release still write long names, so the dashboard keeps the problem.
- **A `NOT VALID` table constraint.** A constraint holds each future row, also of a direct
  `INSERT`. But PostgreSQL checks the constraint on each update of an earlier row too, so a state
  change of a stored task with a long type would fail. The write functions are the only writers that
  Workhorse supports.

## Amendment: identify the source of a redrive refusal (2026-12-12)

[SM-2135](https://linear.app/stablemates/issue/SM-2135) corrects a dry run that returned `eligible`
for a copy that execution refused. Migration 0119 keeps both function signatures and all result
statuses. An earlier SDK can reject an unknown status. The dry run checks each retained request
before it checks the type, in the same order as execution. A conflict still raises `P1002`.
An unchanged request needs no copy. One refusal rolls back the full page.

The SDK does not have the stored type before it sends a redrive. PostgreSQL keeps `P0001` and the
message of section 3 so that an earlier SDK gets the same database error. `DETAIL` and `HINT` carry
`redriveSourceTaskId` and `actualBytes` as JSON. The new SDKs use these fields to distinguish a
redrive refusal from other `P0001` errors. For this refusal, the errors in section 4 also give the
source ID. Go wraps its error in `*RedriveNameSizeLimitError` and Rust adds the non-exhaustive
`Error::RedriveNameSizeLimit` variant. The wrapper lets Go callers use `errors.As` for both errors.
The variant keeps existing Rust patterns valid. See [Name size limits](../parity.md#name-size-limits).

The dashboard uses a separate procedure, `previewRedriveDeadLetters`. An earlier host can ignore an
unknown flag on the execution procedure and create tasks. It cannot execute an unknown procedure.
