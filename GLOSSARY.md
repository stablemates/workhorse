# Workhorse

Workhorse is a durable task queue for PostgreSQL, with TypeScript, Python, Go, Rust, Ruby, Java,
Kotlin, and C# workers on one SQL protocol. This glossary names the product terms that public material
and implementation work use consistently.

## Language

**Durable task queue**:
The product category Workhorse claims: a task queue whose scheduling, retries, waits, and recovery
live in PostgreSQL.
_Avoid as the category_: Durable execution protocol, durable execution platform, workflow engine,
workflow system, job queue, background job framework

**Task**:
The unit of work Workhorse enqueues, claims, retries, and records: one row in `workhorse.task`,
with an identity that survives retries, waits, and worker changes.
_Avoid_: Job, message, work item, activity

**Task indicator**:
A dashboard icon and label that show a current wait, a setting, or past use of a feature.
The dashboard uses the task data and the optional `featureHints` field to select the indicators.

**Continuation lineage**:
The tasks that a handler links by completing one task and starting another with explicit input.
Each task is one generation. The first task is the root. A retry keeps the same generation.

**Task group**:
A set of full-tier tasks that Workhorse tracks as one unit. A sealed group finishes when all its
member tasks are terminal. Workhorse tries to enqueue the selected callbacks at that time and can
retry a failed enqueue later. A task joins at most one group, and only when it is enqueued.
_Avoid_: Job batch, task batch, task cohort

**Member task**:
A task that belongs to a task group. A task that redrive creates from a member task is not a member.
_Avoid_: Batch job, group item

**Tier**:
The per-queue setting that decides how much Workhorse records for each of the queue's tasks. It
belongs to the queue, never to a task or a worker, and changes only while the queue holds no live
task.
_Avoid_: Queue mode, tier mode, execution mode, fast mode, lane, class, execution profile

**Full tier**:
The default tier. A task keeps its live state in `workhorse.task_runtime` and its final state in
`workhorse.task_outcome`, writes events and attempt history, and may use every feature, including
durable execution.
_Avoid_: Durable tier, standard queue, slow tier

**Fast tier**:
The opt-in tier for queues whose handlers never suspend. A task keeps its live state in
`workhorse.fast_task_runtime` and closes into one `workhorse.fast_task_outcome` row. It writes
history only when the queue opts in, and Workhorse rejects durable execution and per-task
coordination features for it.
_Avoid_: Lightweight queue, ephemeral task, non-durable task, fire-and-forget

**Handler**:
The function a worker runs for a task type. A handler restarts from the top after a retry, a
crash, or a durable wait.
_Avoid_: Processor, job function, activity, task function

**Worker ID**:
The value that identifies a worker as a lease owner and selects its row in the worker registry.
Two workers must not use the same ID at the same time.

**Worker instance**:
One lifecycle of a worker. The registry uses `instance_id` to distinguish successive runs of the
same worker object. An operator pause applies to one instance.

**Worker name**:
An optional label that an application gives a worker for display. Several workers can have the
same name. A name does not identify a lease owner or select a worker for an operator action.

**Handler version**:
An optional name that a producer stores on a task at enqueue. Only a handler that registers the
same version for that task type can claim the task. The version cannot change. It identifies
handler code, not a payload contract or a worker instance.

**Checkpoint**:
A named piece of handler code whose result Workhorse stores for its task, so a later run of that
task returns the stored result instead of running the code again.
_Avoid_: Durable step, checkpointed step, named step, completed step, workflow step, step result,
sub-task, memoized call

**Checkpoint retry**:
A new start of one checkpoint operation after a durable wait. Workhorse counts starts across
attempts of the same task. The wait does not start a new attempt.

**Compensation**:
A cleanup task that a handler registers before an operation. If the source task fails or ends
canceled, Workhorse schedules the cleanup for dispatch. The cleanup must tolerate a missing effect.

**Termination**:
An operator action that ends a full-tier task as canceled without waiting for the handler to stop.
It prevents later writes from that claim. It does not stop the process.

**Named budget**:
A policy that can limit concurrency, rate, or both across queues. Tasks that name the same budget
share its limits.

**Claim budget**:
The named budget that a task specifies at enqueue. Workhorse checks it when a worker claims the task.
The **Claim budget** section of the dashboard shows the budget name and cost. For a ready task,
it also shows the current limits.
A checkpoint permit applies to one operation in the handler, not to the claim.

**Checkpoint fork**:
An operator action that creates a new task from a failed task and reuses one verified checkpoint.
Redrive creates a new task without copying a checkpoint.

**Permit**:
Permission to start one checkpoint operation after PostgreSQL charges the full cost to a named
rate budget. A checkpoint that returns a stored result needs no permit.

**Permit suspension**:
A pause that releases the lease when a checkpoint cannot get enough tokens. The next claim
continues the same attempt. The suspension does not reserve tokens.

**Routine**:
A scheduled maintenance activity a worker offers to PostgreSQL, such as the tick, history
partitions, history retention, and terminal storage. A routine is not a task and never has a
handler.
_Avoid_: Maintenance task, background task, cron job

**Cold export**:
The optional copy of each finished UTC day of history to an export store, recorded in
PostgreSQL so retention waits for it. It is off by default and is not a routine: an operator runs
the exporter.
_Avoid_: Archive, backup, offload, tiering

**Statistics export**:
A read-only document that holds the rolling statistics of one database, the current settings
of its queues, and the source of each setting, for analysis outside Workhorse. Workhorse never
applies a change from it.
_Avoid_: stats dump, metrics export, report. Do not confuse it with a **cold export**, which
moves raw history to an export store.

**Export store**:
The storage an operator owns, such as an object store, that holds the files cold export writes for
each finished day. PostgreSQL records which days it holds, and Workhorse does not read from it.
_Avoid_: Archive, backup, cold storage

**Schedule pause**:
A durable operator override that prevents a configured recurring schedule from firing until an
operator resumes it. Deployment synchronization does not clear it.
_Avoid_: Schedule disable, operator disable

**Protocol**:
The versioned schema and SQL functions inside PostgreSQL that every Workhorse SDK calls, so eight
languages share one behaviour.
_Avoid_: Durable execution protocol, wire protocol

**Durable execution**:
The feature family that lets a handler survive a crash: named checkpoints, durable waits, and
signals replayed from PostgreSQL. It is not a workflow runtime and persists no program stack.
_Avoid as the product category_: Durable workflows, durable functions

**Signal inbox**:
The bounded set of signals and pending receives that PostgreSQL keeps for one full-tier task
with a handler version.
A sender can put a signal in the inbox before the handler asks for it.

**Mailbox**:
A named part of a task's signal inbox. Each new receive takes the oldest unassigned signal in
that mailbox. A mailbox and a legacy signal wait cannot share a name on the same task.

**Receive ID**:
The name of one receive within a task. It identifies the same mailbox and signal on each replay,
even when the attempt or worker changes. It is not the sender's idempotency key.

**Published state**:
A JSON value and revision that a handler makes available during its current claim. It is separate
from task progress and the task outcome.

**Task update**:
A request for a handler to change its published state. A receipt records the decision and result
for the request ID. A plain signal does not request a decision.

**Public beta**:
A usable 0.x Workhorse release for evaluation and early production adoption. A minor release may
change behaviour, but it upgrades an installed database rather than replacing it. The label retired
at 1.0.0, where **stable** replaced it.
_Avoid as a stability label_: Alpha, pre-release, validation MVP, validation release

**Stable**:
A Workhorse release at 1.0.0 or above, whose governed surfaces change only as SemVer allows.
It is the absence of a qualifier, not a tier above one.
_Avoid as a stability label_: GA, general availability, production-ready, battle-tested

**Governed surface**:
One of the twelve artifacts SemVer covers: the SQL protocol and schema, the TypeScript, Python, Go,
Rust, Ruby, Java, Kotlin, and C# APIs, the `workhorse` CLI, the `dashboard/v1` wire contract, and the
OpenTelemetry instrument, span, and attribute names. Everything else is internal and may change in
any release.
_Avoid_: Public API, public interface, stable API

**Supported runtime**:
A runtime version in the support matrix. The weekly CI run exercises every declared combination. A
regression on one of these is a release blocker.

**Smoke-tested runtime**:
A runtime exercised only by CI's `runtime-smoke` lane. The lane runs one enqueue, claim, and
complete round-trip on each change and promises nothing beyond that.

**Contract step**:
The one migration that removes rather than adds: it drops superseded functions and narrows the
protocols the installed schema serves. A release ships it; the operator applies it with
`workhorse schema contract` once their fleet has moved, so no release ever performs it for them.
_Avoid_: Cleanup migration, breaking migration, down migration

**Schema plan**:
The generated file `sql/schema-plan.json`. It holds the install script and the rendered queries of
each migration step, so a schema runner in any SDK sends them and decides nothing of its own. Each
Python, Go, and Rust package embeds a copy.
_Avoid_: Migration manifest, migration bundle

**Release train**:
The staged publication of Python, npm, Go, Rust, Ruby, JVM, and .NET artifacts from one source
commit within one controlled release window.
_Avoid_: Simultaneous release, coordinated release

**Telemetry provider**:
The single process-wide destination for Workhorse traces, metrics, logs, and queue observations.
If none is registered, Workhorse discards those signals without changing queue behaviour.

**OpenTelemetry adapter**:
The free integration that translates Workhorse telemetry signals into OpenTelemetry signals.
It does not own Workhorse's signal names or meanings.
