# Language feature parity

This is the authoritative per-language support matrix for the Workhorse SDKs, anchored to schema
version 147. It owns one question: which language can use which capability today. What each
capability does, and its exact limits, stay owned by [docs/features.md](features.md); this
document never restates them.

Statuses:

- **Supported.** Shipped in that language and covered by tests in this repository.
- **Planned.** Deliberately sequenced work with an open Linear Issue. The Issue owns the
  acceptance criteria; this matrix records the resulting language support.
- **Absent.** Not shipped and not scheduled. An Absent cell is a fact, not a commitment.

Two boundaries keep this matrix small:

- PostgreSQL owns accepted JSON values, lifecycle transitions, idempotency, retries, waits,
  fencing, and structured errors (see `protocol/README.md`). Behavior PostgreSQL owns cannot
  diverge between languages, so it has no row here. A language row exists only for behavior a
  client or worker runtime supplies itself.
- PostgreSQL operator capabilities and public SDK reachability are separate tables below. This
  keeps a shared database capability from implying that every language exposes a matching client.

Ruby is the fifth SDK, shipped as the `stablemates-workhorse` gem ([ADR
0075](decisions/0075-shape-the-ruby-sdk-as-one-gem-with-an-active-job-adapter.md)). Its client, `Admin` client,
dashboard backend, worker runtime, durable handler context, fast task tier, and batch delivery ship
today.

The JVM SDK is the sixth SDK ([ADR
0103](decisions/0103-shape-the-jvm-sdk-as-a-java-core-with-kotlin-and-spring-boot-modules.md)). Its
`JVM` column describes the `workhorse` artifact, which Java, Kotlin, and Spring callers use. Its
client, `Admin` client, dashboard backend, worker runtime, durable handler context, fast task tier,
batch delivery, and OpenTelemetry support are tested today. Every JVM cell of the capability tables
below is Supported. Maven Central serves the JVM artifacts from `0.9.0`.

The .NET SDK is the seventh SDK ([ADR
0107](decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md)).
Its `.NET` column describes the `Workhorse` package. Every `Workhorse.Hosting`,
`Workhorse.EntityFrameworkCore`, and `Workhorse.AspNetCore` caller uses that package. Its client,
`Admin` client, dashboard backend, worker runtime, durable handler context, fast task tier, batch
delivery, and telemetry are tested today. Every .NET cell of the capability tables below is
Supported. The public demo container starts the .NET demo worker of
[SM-1630](https://linear.app/stablemates/issue/SM-1630) with the other six demo workers
([SM-1680](https://linear.app/stablemates/issue/SM-1680)).

One known difference does not change a cell. CI tests `Workhorse.EntityFrameworkCore` on EF Core 10
only. EF Core 11 waits for its Npgsql provider
([SM-1678](https://linear.app/stablemates/issue/SM-1678)). The "Transactional enqueue in a
caller-owned tx" cell describes the `Workhorse` package, so EF Core 10 does not limit it.

## Client (enqueue side)

<!-- BEGIN GENERATED PARITY CLIENT -->

| Capability                                    | TypeScript | Python    | Go        | Rust      | Ruby      | JVM       | .NET      |
| --------------------------------------------- | ---------- | --------- | --------- | --------- | --------- | --------- | --------- |
| Read published task state and request updates | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Transactional enqueue in a caller-owned tx    | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Atomic batch enqueue                          | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Task groups with completion callbacks         | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Task group names                              | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Delayed enqueue (`runAt` / `run_at`)          | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Priority                                      | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Tags and max attempts                         | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Persisted retry policies                      | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Absolute deadlines and execution timeouts     | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Enqueue idempotency                           | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Keyed debounce                                | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Keyed throttle                                | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Task dependencies with terminal policies      | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Concurrency keys                              | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Concurrency policy management                 | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Rate-limit policy management                  | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Minimum claim interval factory                | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Named budget management                       | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Weighted named budget admission               | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Recurring schedule definition sync            | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Payload and result contracts                  | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Compatibility refusal before mutation         | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Public startup schema compatibility check     | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| SQL protocol conformance fixtures executed    | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Enqueue trace-context propagation             | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |

<!-- END GENERATED PARITY CLIENT -->

All seven SDKs treat an empty queue name in an enqueue request as an omitted name. A single
request, each request in a batch, and a scheduled task use the default queue of the client.
The same rule applies in a transaction. A child task uses the queue of its parent. A replay
keeps the queue of the stored child. If a handler adds a task to its task group, the new task
uses the queue of the member task
([ADR 0097](decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md)).

**Minimum claim interval factory.** Each SDK keeps the interval until synchronization. TypeScript
(`number`), Python (`int`), Go (`int`), and Rust (`i32`) take whole milliseconds. PostgreSQL checks
the range and integer value for rates that reach it. An SDK can refuse a value it cannot encode.
Ruby takes `Numeric` seconds. Java and Kotlin use the same Java factory with `java.time.Duration`.
.NET takes `TimeSpan`. These SDKs round durations half up to whole milliseconds and check the range
before they send the synchronization statement.

Ruby uses the same conversion for both constructors and all three rate fields. As for the retry
delay in [ADR 0111](decisions/0111-define-one-retry-delay-override-range.md), `Integer`, `Rational`,
and `BigDecimal` keep their precision until rounding. A `Float` uses floating-point multiplication.
For throttle and debounce windows, Ruby converts seconds to `Float` before it rounds the milliseconds.
See [Rate policy columns](architecture/data-model.md#policy-columns) for the rounding example.

The .NET "Enqueue trace-context propagation" cell cites the C# implementation and its test.
`Instrumentation.InjectTraceContext` in `dotnet/src/Workhorse/Internal/Telemetry/Instrumentation.cs`
stores the W3C trace context of the caller at enqueue. The test
`TelemetryDatabaseTests.TheHandlerSpanContinuesTheTraceOfTheEnqueue` checks that the handler span
continues that trace.

A .NET caller gets the PostgreSQL diagnostic details with the default Npgsql settings. Npgsql hides
DETAIL unless the connection string sets `Include Error Detail=true`. So the SDK reads the same JSON
from HINT when DETAIL is hidden ([ADR
0107](decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md),
"Amendment: HINT carries the diagnostic details"). The test
`ErrorDetailTests.ADefaultDataSourceFillsTheTypedValuesFromTheHint` holds this.

## Worker runtime

Every worker row is the runtime's own responsibility above the SQL protocol: local validation,
handler dispatch, concurrency, heartbeats, polling or notifications, cancellation delivery,
telemetry, and graceful shutdown.

<!-- BEGIN GENERATED PARITY WORKER -->

| Capability                                                  | TypeScript | Python    | Go        | Rust      | Ruby      | JVM       | .NET      |
| ----------------------------------------------------------- | ---------- | --------- | --------- | --------- | --------- | --------- | --------- |
| Claiming and handler execution                              | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Bounded worker concurrency                                  | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Fast task tier with one outcome row per task                | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Fused fast-tier completion and refill claim in slot cohorts | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Fused refill gives the other queues of a worker a claim     | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Unhandled task type released to its queue                   | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Claim only the task types that the worker has handlers for  | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Route a task to a handler version                           | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Heartbeats, lease recovery, fenced ownership                | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Cooperative cancellation delivery                           | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Notification-assisted dispatch with polling                 | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Register compensation before an operation                   | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Retry a checkpoint across claims                            | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Publish state and acknowledge updates                       | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Durable checkpoints (handler context)                       | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Checkpoint permits                                          | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Checkpoint input check                                      | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Durable timers (`sleep` / `sleepUntil`)                     | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Signal and human-decision waits                             | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Durable signal inbox                                        | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Linked child fan-out and result join                        | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Sequential named child joins                                | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Task group reads and adds from a handler                    | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Bounded continuation with explicit input                    | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Shared cooldown for a named budget                          | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Latest-value progress reporting                             | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Batch handler delivery                                      | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Schedule firing (database cron evaluation)                  | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Worker fleet registration and remote pause                  | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Graceful stop and signal drain                              | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Retention maintenance participation                         | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| OpenTelemetry tracing and metrics                           | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Shared runtime fixtures executed                            | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |

<!-- END GENERATED PARITY WORKER -->

All seven SDKs support [named child joins](architecture/data-model.md#named-child-joins) on a
single-task handler. This includes async Python and suspend Kotlin handlers. Each SDK uses its
own argument errors and child errors. The error text can differ. All keep the same fields in
`workhorse.task.child_processed`. Only TypeScript offers `replayHandler`, `replayVersionedHandler`
and `Admin.getChildLineage`.
Only TypeScript exposes the lower-level `Queue.createChildIn`, `Queue.createChildrenIn` and
`Queue.createChildrenAllIn` methods.

If a TypeScript handler catches a suspension and repeats the same named join, `replayHandler`
reports the original suspension only once. A live worker stops at the suspension. Offline replay
still reports a conflict if the handler changes the request or returns to an earlier join.

Go encodes each named child payload once per call. It uses the same JSON for calls that overlap,
contract checks and the database write, even if the child needs its original contract on replay.

All seven require a handler version on the parent. A missing version gives the same terminal
child conflict as a changed request. The join writes no event. The worker reports the conflict
as it does for a replay mismatch. No SDK adds the handler version to log records.
Only named members can set an independent version. The [enqueue errors](#handler-versions),
including the Ruby encoding rule and the JVM construction check, also apply to these options.
If several arguments are invalid, an SDK can check the version before or after the other arguments.
Calls that overlap must agree on the presence and value of the version. TypeScript also checks
this option in `replayHandler` and accepts it in the named `Queue` methods. Lineage shows the
names, not the versions. Use a core worker with a versioned registration. A framework adapter
that does not register a version cannot claim a pinned parent.

Go returns results in request order. Rust returns a sorted map. The other SDKs return objects
or maps by child name. Do not use key order to identify a join. Java takes an explicit result
type. Kotlin also has a reified suspend method. TypeScript excludes child calls from the batch
context type. A context without support can instead reject a call at run time.
In TypeScript a custom worker queue without the named methods raises `TypeError`.
This is a handler error, not a terminal child conflict.

An invalid join name or an empty named set gives `TypeError` in TypeScript, `ValueError` in Python,
an error in Go, `Error::InvalidArgument` in Rust, `ArgumentError` in Ruby, `IllegalArgumentException`
on the JVM and `ArgumentException` in .NET. Each SDK uses its existing child errors for a replay
conflict, a child limit or a result limit.

For different named calls that overlap, Rust reports `child join` in the `name` field of
`Error::Conflict`. The other SDKs identify the child or the child set. The earlier unnamed
set calls keep their behavior: a different overlapping set gives a child conflict in TypeScript
and a child limit error in the other SDKs. SDKs can reuse a contract lookup for children of the
same type. The number of reads is not part of the replay contract.

Use the same options for calls that overlap. TypeScript compares the options after it normalizes
the budget cost and the cancellation policy. An explicit parent queue and an omitted queue can conflict in TypeScript even
when another SDK fills in the queue before it compares requests. This does not change the stored
request that PostgreSQL compares on replay. If both the tier and the join name are invalid, the
first error can differ. Go checks the tier first. Python checks the join name first.

The `workhorse-kotlin` module reaches every cell of the JVM column through the core. Its suspend
handlers, its worker DSL, and its suspend wrappers call the `workhorse` artifact and add no protocol
behavior. Except for handler version registration, the Spring Boot starter reaches every Client,
Worker, and Operator cell through the `Queue` and `Admin` beans and the `Worker` that it builds.

Except for handler version registration, `Workhorse.Hosting` reaches every Client and Worker cell
of the .NET column through the services it registers: the `Queue`, the `Admin`, and the hosted
`Worker`. A .NET `Worker` installs no signal
handler. The Generic Host stops it when the process gets a stop signal. The "Graceful stop and
signal drain" cell cites the test that drains a hosted worker when the host stops.

The "Batch handler delivery" cells agree on a task that waits for its batch. A cancel request or a
lease loss can cancel a waiting task. In all seven SDKs, the worker then removes that task from the
batch at once. The task settles with its cancellation, and the batch handler never gets it. The
other waiting tasks keep their order and dispatch.

In all seven SDKs, the shutdown cancellation at the end of the drain grace has the same effect. A task that still waits then leaves its batch, and the handler does not
run it. The
[Batch handlers](architecture/lifecycle.md#batch-handlers) section of the lifecycle page states the
rule.

The "OpenTelemetry tracing and metrics" cells say Supported in all seven SDKs. Each worker emits
the `workhorse.handler` and `workhorse.retry` spans and the shared task, claim, handler, and
heartbeat instruments with the same names. The SDKs do not emit the same set of the other spans and
instruments, and some spans and labels differ in coverage or error details. [Span and instrument
differences](#span-and-instrument-differences) lists each difference. It states why the difference
stays, or names the open issue that closes it.

All the workers on one pool share one listener and one heartbeat connection (ADR 0071). In Ruby,
each of the two registries is an `ObjectSpace::WeakMap`. It compares pools by identity and holds
the pool and its listener or heartbeat weakly. While a worker or the thread of the listener or the
heartbeat holds that object, each new worker on the pool finds it. Thus a registry entry does not
keep a pool alive after its last worker stops, as in Python, the JVM, and Rust.

## Restart of one worker

Each SDK generates a read-only ID when it constructs a worker. A later continuous run of that
object keeps the ID and uses a fresh instance ID. A name is only a label. Overlapping use of
one ID is not supported. A late registration can still replace a newer instance. The check in
`deregister_worker_v2` protects only the delete, so the SDKs keep their restart guards.

The SDKs keep their host name sources because operating systems differ. The fallback host names
are `unknown-host` in TypeScript, `python-worker` in Python, `go-worker` in Go, `rust-worker` in
Rust and `localhost` on the JVM. Ruby uses `Socket.gethostname` and .NET uses
`Environment.MachineName` without a fallback. No SDK uses a host name and PID alone if it cannot
generate the UUID. Go and Rust return an error. The other SDKs raise an exception.

| SDK        | Wait for the previous run                                                                                                                | Can dispatch start while the write is pending?    |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| TypeScript | Wait for the stop statements. The startup limit is the longer of 5 seconds and one heartbeat interval.                                   | No. Startup fails at the limit.                   |
| Python     | Skip a refresh if the previous registration call is still running. Retry at a later interval.                                            | Yes. Dispatch does not wait for that call.        |
| Go         | Wait for the run permit until the context is canceled. There is no separate time limit.                                                  | No. Cancellation ends the wait without dispatch.  |
| Rust       | Wait for the previous stop within the startup budget, the longer of 5 seconds and one heartbeat interval.                                | No. Startup fails at the limit.                   |
| Ruby       | Wait for the previous stop threads within the startup budget, the longer of 5 seconds and one heartbeat interval.                        | No. Startup fails at the limit.                   |
| JVM        | Order registry writes. The first wait checks the stop deadline, not the startup budget. There is no separate startup limit on this wait. | No. The first registration waits before dispatch. |
| .NET       | Order registry writes. The first wait checks the stop deadline, not the startup budget. There is no separate startup limit on this wait. | No. The first registration waits before dispatch. |

TypeScript gives the stop statements and the readiness check separate time limits. Rust and
Ruby share one limit between the two steps. A stop can end the wait in a continuous run in all
three SDKs. In TypeScript, `runOnce` waits without a stop signal.

Python reports the skipped refresh as `workhorse.worker.registration_failed` with `TimeoutError`
and calls `on_registration_error` if set. Until a refresh succeeds, the new run can claim tasks
without a registry row. Operators cannot see or pause a worker without a row. The default refresh
interval is 5 seconds. The JVM and .NET do not log the wait itself. If a stop starts, the wait can
continue until the shutdown deadline. See [worker registration logs](architecture/telemetry.md#worker-registration-logs).

The guards differ because each SDK owns its run and stop tasks. They do not order writes from
independent objects. Give old SDKs and direct SQL callers distinct IDs, or stop the old owner
and wait for all its writes before reuse, including after rollback. See [ADR 0135](decisions/0135-generate-worker-ids-and-let-applications-name-workers.md).

## Durable task operations

[ADR 0147](decisions/0147-keep-durable-operations-with-the-task.md) applies to all seven core SDKs.
Use a versioned full-tier handler. The operator can terminate an unversioned full-tier task too.
Use the native SDK, not an Active Job handler, to register cleanup, retry a checkpoint or receive
an update. The dashboard and CLI can request cancellation but cannot terminate a task.

In TypeScript, `handleVersioned` and `replayVersionedHandler` give the handler a `VersionedHandlerContext`.
Use `VersionedHandler` for a handler that needs these operations. Existing `Handler` functions
still work with both calls. The `HandlerContext` and `BatchHandlerContext` types do not change.

| SDK        | Register cleanup            | Retry delay                        | Publish state           | General refusal                                                |
| ---------- | --------------------------- | ---------------------------------- | ----------------------- | -------------------------------------------------------------- |
| TypeScript | `registerCompensation`      | `retryCheckpoint`, milliseconds    | `publishState`          | `DurableOperationError`                                        |
| Python     | `register_compensation`     | `retry_checkpoint`, milliseconds   | `publish_task_state`    | `TaskActionError`                                              |
| Go         | `RegisterCompensation`      | `RetryCheckpoint`, `time.Duration` | `PublishTaskState`      | `CompensationError`, `CheckpointRetryError`, `TaskUpdateError` |
| Rust       | `register_compensation`     | `retry_checkpoint`, `Duration`     | `publish_task_state`    | `Error::DurableRefusal`                                        |
| Ruby       | `register_compensation`     | `retry_checkpoint`, milliseconds   | `publish_task_state`    | `OperationRefusedError`                                        |
| JVM        | `registerCompensation`      | `retryCheckpoint`, `Duration`      | `publishTaskState`      | `OperationRefusedException`                                    |
| .NET       | `RegisterCompensationAsync` | `RetryCheckpointAsync`, `TimeSpan` | `PublishTaskStateAsync` | `OperationRefusedException`                                    |

Use whole milliseconds for portable delays. The TypeScript handler returns the registration
position. The other handlers also report whether the registration already existed. Each SDK
uses its own lease, conflict and input errors where available. A checkpoint permit after retry
tracking starts raises SQLSTATE `0A000`. Do not overlap operations on the same checkpoint.
For a checkpoint retry, Python, the JVM and .NET share matching calls in one handler.
TypeScript, Go, Rust and Ruby refuse a second start with `in_flight` while the first runs.
All SDKs count the start before calling the operation. They do not retry a failed checkpoint
save as an operation failure. On the last start, an operation failure keeps its original error.
Use the same retry method, input and policy for the name on every claim. The start limit counts
only calls through that method. It cannot stop an ordinary checkpoint or a direct provider call.

If a handler propagates `conflict` from registration, publication, delivery or acknowledgement,
the worker fails the task without another attempt. The same rule applies to `input_conflict`,
`policy_conflict` and `exhausted` from a checkpoint start. The worker also checks wrapped errors.
This rule applies to handler errors, not a status that a client reads from a receipt.
TypeScript and Python keep the refusal error name. Go and Rust use a name for each conflict or
exhaustion. Ruby uses its conflict errors or `OperationRefusedError` for exhaustion. The JVM and
.NET use their conflict or refusal exceptions.
Go names a publication conflict `TaskUpdateConflictError`. Rust names it `TaskStateConflictError`.
Go also checks each branch of a joined error. For portable handling, propagate the refusal
directly or as the cause, not as one of several errors in an aggregate.

On each claim, wait for registration to finish before you call the checkpoint. All seven handler
contexts check the registered input before an ordinary checkpoint operation runs. A different or
omitted input is a terminal conflict. Supply JSON null explicitly if you registered JSON null.

Do not put durable calls inside the operation. A nested replay conflict does not schedule a
checkpoint retry. Go recognizes typed refusals, replay conflicts and cancellation or suspension
errors, not all driver errors. The other SDKs exclude their base SDK errors. Rust also excludes
panics and terminal handler errors. The JVM excludes `Error`. For wrapped errors other than
replay conflicts, Go, Ruby and Rust can also recognize an SDK error in the cause chain. In Ruby the retry delay uses
milliseconds, even though `sleep` uses seconds. The JVM and .NET round delays to the nearest
millisecond. Do not rely on rounding in other SDKs.

A provider timeout can use another checkpoint start while the worker still owns the task.
This includes `AbortError` in TypeScript, a deadline or cancellation on a separate Go context,
and `TaskCanceledException` in .NET. An explicit `OperationCanceledException` that is not a
`TaskCanceledException` still interrupts the .NET operation. The JVM treats `InterruptedException`
and `CancellationException` as interruptions. Python does the same for
`concurrent.futures.CancelledError`. Worker cancellation stops retries.

Read published state and update receipts through the queue or client. In Java, Kotlin and .NET,
handlers also use the queue to read state. The other SDKs offer a handler context method.
Ruby returns `:published` when publication succeeds. Other handlers return no state or status.
Python and Ruby take the input as the second argument of `request_task_update` and the actor
as the `requested_by` keyword. .NET calls the actor `requestedBy`.

Only a `delivered` update needs a decision. A replay can report `applied` or `rejected`.
Go returns only an error from acknowledgement. Rust takes the new state in `TaskUpdateDecision::Apply`
and returns the update status. The other SDKs return the decision. A missing row differs from a
row that holds JSON null. For rejection, omit the new state. The database stores the receipt
and the state change in one transaction. The request and termination statuses use strings in
TypeScript and Python, named strings in Go, symbols in Ruby and enums in Rust, the JVM and .NET.

These operations add no SDK log event or span. A retry or an update wait uses the existing
suspension path. A handler can observe a lost lease after termination while the database records
`canceled`. See [worker log differences](#worker-log-differences) and
[settlement records and spans](#settlement-records-and-spans). Cleanup dispatch runs in SQL.

## Checkpoint permits

All seven workers use the same [permit decision](architecture/data-model.md#checkpoint-permits)
and [suspension rules](architecture/lifecycle.md#permit-suspension). Only a full-tier handler
outside a batch can request a permit. A claim of several tasks does not imply a batch handler.
Upgrade every handler that can run the task. An older handler can ignore the option.

The calls differ to preserve existing signatures and input options. `CheckpointPermit` supplies
the budget and cost. Omit the cost for 1 token. Each SDK requires an integer from 1 through
1,000,000. A null cost is invalid except for the Go pointer that indicates omission. Python and
Ruby reject booleans. All workers validate arguments before a local lease check, even for a caller
that joins an operation.

| Language   | Call with a permit                                                                                        | Defaults and input                                                                                                                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | `checkpoint(name, operation, { input, permit })`                                                          | Operations that return a value or `void` accept `{ budget, cost? }`. Omit `input` for no fingerprint.                                                                                                            |
| Python     | `checkpoint(name, operation, input, permit=permit)`                                                       | Sync and async use a keyword-only `permit`, default `None`. Use `CheckpointPermit(budget, cost=1)`. Omitted input differs from `None`. Both batch contexts reject permits.                                       |
| Go         | `CheckpointWithPermit(name, operation, permit, options...)`                                               | `CheckpointPermit{Budget: budget, Cost: &cost}` uses `*int`. A nil pointer means 1. `CheckpointOptions{input}` stays valid. Nil input omits the digest. Use `json.RawMessage("null")` for JSON null.             |
| Rust       | `checkpoint_with_permit(name, permit, op)` or `checkpoint_with_input_and_permit(name, input, permit, op)` | Use `CheckpointPermit::new(budget)` and optional `.with_cost(cost)` with `u32`. Only the second method fingerprints an input.                                                                                    |
| Ruby       | `checkpoint(name, input: value, permit: permit) { … }`                                                    | Use `CheckpointPermit.new(budget: budget, cost: 1)`. The default permit is `nil`. Omitted input differs from `nil`. The batch wrapper has no permit option.                                                      |
| Java       | `checkpoint(name, type, options, permit, operation)`                                                      | Use `new CheckpointPermit(budget)` or `new CheckpointPermit(budget, cost)`. `TaskContext` implements the call. The default on `HandlerContext` throws `UnsupportedOperationException` for other implementations. |
| Kotlin     | `checkpoint<T>(name, permit, options) { … }`                                                              | Options default to null. The suspend function uses the Java value and the five-argument method through the coroutine bridge.                                                                                     |
| C#         | `CheckpointAsync<T>(name, options, permit, operation)`                                                    | Use `new CheckpointPermit(budget)` for one token or `new CheckpointPermit(budget, cost)` for an `int` cost. The operation receives a `CancellationToken`. The batch interface does not change.                   |

On the JVM and .NET, null options mean no input. An options object with null input means JSON
null. In each SDK, only two different supplied fingerprints conflict. When valid calls for one
name overlap in one activation, the first call chooses the permit or none. Other compatible
calls share its outcome without another charge.

On one thread or event loop, calls register in the order they enter the checkpoint method.
Concurrent calls on separate threads can register in either order. In Kotlin, the order of
suspend calls is their entry order before dispatch to virtual threads. A direct `ctx.java` call
has no defined order relative to a suspend call. In Rust, the first poll counts, not the creation
of the future. Async Python computes fingerprints on bridge threads without changing registration
order.

Cancellation can stop an ordinary caller that joins a permitted call or a permitted caller that
joins an ordinary call. The cancelled caller does not take over or start another operation.
When the worker stops permit requests, callers that joined a pending call stop waiting promptly
if either call uses a permit. In Rust, once any caller uses a permit, this applies to all callers
that wait for the same operation.
When neither call has a permit, each SDK keeps its usual cancellation behavior.
In async Python and Kotlin, a retry after an operation fails starts a new call. A caller that
joined the failed call still receives its error, even if the retry starts first.

Wait for every checkpoint before the handler returns. In an async handler, await each call.
The worker waits for pending permit decisions, but that does not guarantee that a detached
callback finishes or saves its result. No SDK supports detached callbacks.

**Argument and tier checks.** A valid permit cannot enable checkpoints on the fast tier.
TypeScript, Python, Go and Ruby report `FastTierUnsupportedError`. Rust uses that name on a
`HandlerError`. Java, Kotlin and C# report `FastTierUnsupportedException`.

- TypeScript rejects invalid names and permit shapes with `TypeError` and invalid costs with
  `RangeError`. The batch type rejects `permit` in an options literal. A shared `CheckpointOptions`
  variable can contain a permit. The batch call then throws `TypeError` before a database query.
- Python uses `TypeError` for the wrong type and `ValueError` for an invalid value. Both sync and
  async batch contexts reject the keyword with `TypeError`. Ruby uses `ArgumentError` for invalid
  arguments and for a permit in a batch.
- Go returns an error for invalid arguments. Its batch type has no `CheckpointWithPermit` method.
  The worker also rejects a call on the underlying batch member. Rust returns an unnamed
  `HandlerError` for invalid arguments. Its batch type has no permit methods.
- The JVM constructor throws `IllegalArgumentException` for an invalid budget or cost. The .NET
  constructor throws `ArgumentException` for an invalid budget and `ArgumentOutOfRangeException`
  for an invalid cost. Neither batch interface has a permit overload. The underlying JVM context
  also checks for a batch and throws `UnsupportedOperationException`. The .NET guard throws
  `NotSupportedException`.

**Errors.** `CheckpointPermitConflictError` carries `own_budget`.
`CheckpointPermitConfigurationError` carries `missing_budget`, `no_rate` or `over_burst`.
If either escapes the handler, the worker checks wrapped causes too. It sends `-1` to `fail_v2`
to stop retries for the conflict. For the configuration error it sends SQL `NULL` to use the
task retry policy, even with a custom worker delay. A changed input keeps its separate conflict error.

The text of a permit error can differ by SDK, even in a task failure.
Use the error type and the reason, when available, not the error text.

- The errors identify the checkpoint, budget, cost and reason. TypeScript uses `checkpointName`:
  `error.name` identifies the error type. Python uses `name`. Both derive the errors from
  `WorkhorseError`. Ruby uses the same suffix under `Stablemates::Workhorse`. Its `reason` is a
  `Symbol`, for example `:own_budget`.
- Go returns pointers to these errors. The JVM and .NET use `CheckpointPermitConflictException`
  and `CheckpointPermitConfigurationException`. The configuration exception derives directly
  from `WorkhorseException` in both SDKs. Its `operation()` (JVM) or `Operation` (.NET) is `checkpoint`.
- Rust exposes `name`, `budget`, `cost` and `reason` on `Error::CheckpointPermitConflict` and
  `Error::CheckpointPermitConfiguration`. The checkpoint call returns a `HandlerError` with the
  error name and text, not those four fields.

**Commit confirmation.** An open application transaction cannot authorize an operation.

- TypeScript requires a root queue whose database passes `instanceof Pool` for the SDK's `pg.Pool`.
  The connection must be idle. A `Queryable`, a `connect` method or a heartbeat pool alone is
  insufficient. `Queue.forDatabase` and `adapter.forTransaction` cannot supply permits. A custom
  `WorkerQueueApi` must implement `checkpointPermit` and return only committed results. Without it,
  the call fails with `TypeError`. Offline `replayHandler` checks stored inputs but raises
  `HandlerReplayError` instead of starting a new permitted operation.
- Python accepts only its built-in worker pool executors, not a custom executor. It requires an
  idle psycopg connection with autocommit or an asyncpg connection outside a transaction.
  Ruby requires an idle `PG::Connection`. Go takes an idle connection from the
  worker's `*pgxpool.Pool`. A caller's transaction or an arbitrary executor cannot replace it.
- On the JVM, use a worker pool that supplies idle connections and exposes the pgjdbc transaction
  state. Do not use a `DataSource` bound to an application transaction. The worker checks the state
  before and after each permit decision and permitted save. It also checks the deferred queue tier
  read if a permitted checkpoint triggers it. If an idle connection has autocommit off, the worker
  enables it for the statement and then restores the previous setting.
- Rust checks the connection before each permit decision and each permitted save. It runs a
  separate `DO` block that can commit only its own empty transaction, not an application transaction.
  The worker role needs `USAGE` on the `plpgsql` language. If the check fails, the worker discards
  the connection and returns an error.
- .NET opens a connection from the worker's `NpgsqlDataSource` outside any ambient transaction.
  By default, Npgsql resets the connection on return to the pool. The default Go and Python pools
  also discard or reset connections with open transactions.

Commit or roll back each transaction before you return a connection to a worker pool.
In TypeScript (`pg.Pool`) and Ruby (`ConnectionPool`), the worker checks the transaction state
for the permit request, but not for later saves, task settlement or claims. If the application
returns a connection with an open transaction, those writes can appear to succeed and then roll back.
This applies to both ordinary and permitted checkpoint saves. The permit charge stays committed.

**Decision errors.** If the result is `stale` or the commit result is unknown, the worker stops
permit requests for this activation. It neither starts the operation nor repeats the request.
Only a known rollback allows a bounded resend. Workers can stop permit requests on any decision
error. An unknown commit result alone does not block unrelated ordinary checkpoints or cancel
a callback that already runs under a valid fence. A lifecycle outcome, explicit caller cancellation or dropping the handler or its
future can still stop that callback.
If its fenced save succeeds, the initiating caller receives the saved value. The stored failure
of the other decision still prevents normal task completion.

On every handler exit, the worker waits for the pending decision. A stored failure replaces a
normal return even if the handler caught it. The worker keeps a handler error or a private
suspension signal that escapes the handler. A propagated signal does not cause a
`workhorse.handler.signal_swallowed` warning. The usual lifecycle rules take precedence.

The worker uses fenced settlement and checks ownership if PostgreSQL refuses a write.
TypeScript also checks `expire_owned_v1` before it fails the task. It can share an expiry check
already in progress. Rust calls `expire_owned_once` for an uncertain decision if no rejection,
expiry or cancellation already decides the outcome. If ownership still holds, the retry policy
applies to an unknown commit result.
The worker can report a native driver error or an SDK error. There is no common transport error type.

TypeScript, Python, Ruby, the JVM and .NET can stop permit requests after a query or result check
fails. Go retries only a confirmed deadlock within its retry limit. A remaining query error or an
invalid reply stops new permit requests without cancelling the handler context. Rust keeps
admission open after a pool error or a PostgreSQL error that
confirms rollback. A SQLSTATE alone does not prove rollback. These checks do not make an
unconfirmed charge safe to repeat.

**Ownership and cancellation.** After a `stale` permit decision or a stale permitted save, the
worker starts no new checkpoint callback under that fence, even an ordinary one. Catching the
error does not change this rule. TypeScript, Go and Rust cancel the activation. Python, Ruby,
the JVM and .NET refuse new callbacks without cancelling the handler. This rule does not change
how an SDK handles a stale save on an ordinary checkpoint alone.

Stored reads and saves that already committed can still be visible. If the worker learns about
a stale fence as a save commits, SDKs can differ on whether the caller sees a value or an error.
In Go, an ordinary lookup that is still in progress can return a context cancellation or a
driver error instead of a stored value. In TypeScript, a caller that joins a pending permitted
call checks the lease before it compares inputs. A stale fence or another lifecycle outcome can
therefore reach the caller before an input conflict. An unknown commit result alone does not
hide an input conflict from an ordinary caller.

TypeScript, Python and Go use `CheckpointLeaseLostError`. Go unwraps it to `ErrLeaseLost`. Ruby uses
`LeaseLostError`, Rust uses `Error::LeaseLost`, and the JVM and .NET use `LeaseLostException`.
Lease error details vary by SDK. For example, Go can report the name of the checkpoint that
lost the lease. Python can report the name of the later checkpoint that the worker refused.
If a lifecycle outcome precedes a stale permit result, a caller can receive the lifecycle error
or the SDK's lease loss error. Go keeps the first cause of context cancellation. The usual
lifecycle rules still control settlement. A shutdown abort stops callers that wait for admission
or for outstanding saves. The drain has no timeout of its own.

After a shutdown abort, the worker starts no new callback. A value that a callback already returned
uses the usual fenced save. This save is not a new admission. Cancellation can still prevent it.

- Python propagates async cancellation through the bridge to callers that wait for admission and
  to running operations. Async cancellation can discard a result.
- Go can cancel the wait for a pool connection. After it sends the permit query, it waits for the
  result before settlement even if the handler context is cancelled. A `scheduled` or `stale`
  decision cancels that context. Go uses it for ordinary and permitted saves, so shutdown can
  prevent the save. Ruby uses cooperative cancellation. .NET uses its cancellation
  token. Cancellation of one caller does not cancel the activation or prove that SQL rolled back.
- Rust does not let a caller take over after the initiating future drops if any call involved a
  permit. If the channel closes while the activation remains live, callers receive an unnamed
  `HandlerError` with the text `Checkpoint initiator was dropped`, not a typed cancellation.
  Shutdown can drop a pending callback but preserves a result that is already ready for the
  fenced save. A dropped waiter releases its place. The activation processes pending SQL.
- Kotlin cancellation wakes callers that wait for admission or saves. It does not interrupt JDBC.
  The worker checks cancellation before it calls the operation. If the operation returns a value,
  the bridge lets the save finish before it reports coroutine cancellation.

**Dashboard detail.** TypeScript and Python type the optional `current.runtime.checkpointPermit`
field. Go adds `DashboardTaskDetailWithPermit` and keeps `DashboardTaskDetail` unchanged. The other
hosts forward the JSON. See [task detail](architecture/dashboard.md#task-detail) for the wire fields.

**Worker logs.** Each worker uses its configured sink for one `DEBUG` record,
`workhorse.task.checkpoint_permit`, per initiating call with a final confirmed decision. There is
no record for `denied` alone or for a caller that joins. The [log attributes](architecture/telemetry.md#debug-event-names)
are the same.

If the handler catches a recorded suspension and returns normally, the worker warns with
`workhorse.handler.signal_swallowed`. A `stale` heartbeat can win before the worker receives
`scheduled`. TypeScript and Python also check the recorded `scheduled` decision. Ruby, the JVM
and .NET include the recorded release in the suspension check, even if another outcome won.
Go and Rust set a suspension flag before they cancel the handler. In Go, if a worker stop wins
the race with an ordinary suspension, it can suppress the warning. A confirmed `scheduled`
permit decision still counts as a recorded suspension. A lost reply alone does not.
See [worker log differences](#worker-log-differences) for errors that wrap
the suspension signal.

## Handler versions

All seven core SDKs support a handler version on an enqueue, on each request of a batch, and on
single and batch handler registrations. The map of versions follows the [task-type
filter](architecture/lifecycle.md#task-type-filter). TypeScript, Python, Go, Rust and Ruby take
the map at each claim. The JVM takes it at build time. .NET fixes it at the first run. A worker
cannot change the version of a type that it already handles. It can register at most 100 distinct
versioned types. The errors in the table also apply to a change of version or a registration
above the limit. An empty map and SQL null both authorize only tasks without a version.
See [ADR 0139](decisions/0139-route-tasks-by-handler-version.md).

A [continuation](#continuation) keeps the exact task type and version, including no version.
Keep a matching worker until the last generation finishes, or use `cancel_continuation_v1`.
Without a match, the next generation stays ready.

| SDK        | Enqueue option    | Single handler     | Batch handler                       | Invalid version at registration |
| ---------- | ----------------- | ------------------ | ----------------------------------- | ------------------------------- |
| TypeScript | `handlerVersion`  | `handleVersioned`  | `handleBatch` with `handlerVersion` | `TypeError`                     |
| Python     | `handler_version` | `handle_versioned` | `handle_batch_versioned`            | `ValueError`                    |
| Go         | `HandlerVersion`  | `HandleVersioned`  | `HandleBatchVersioned`              | Panic                           |
| Rust       | `handler_version` | `handle_versioned` | `handle_batch_versioned`            | Panic                           |
| Ruby       | `handler_version` | `handle_versioned` | `handle_batch_versioned`            | `ArgumentError`                 |
| JVM        | `handlerVersion`  | `handleVersioned`  | `handleBatchVersioned`              | `IllegalArgumentException`      |
| .NET       | `HandlerVersion`  | `HandleVersioned`  | `HandleBatchVersioned`              | `ArgumentException`             |

These differences follow each SDK's registration API. Python includes `AsyncWorker`. Kotlin
uses the Java worker through `WorkerScope`. The JVM also accepts a handler object through
`handleVersioned(version, TaskHandler)`. .NET accepts delegates and handler objects. Only
TypeScript has public manual claim options. Its `handlerVersions` map also applies to a fast
claim and a completion that claims more tasks. Use the core worker for versioned registrations.
Automatic registration through Spring Boot, .NET hosting, Active Job or Django Tasks does not
infer a version. Do not rely on a framework adapter to add one.

Go reports an invalid enqueue option with `ErrInvalidEnqueueOptions`. Rust returns an invalid
input error. The other SDKs use their argument errors. The JVM checks the version when it builds
`EnqueueOptions`. The other SDKs check it at enqueue. In Ruby, a version with non-ASCII
characters must be a UTF-8 string, not a binary string. Error text can differ, including the
name of an unsupported option or the task type. A schedule type that has no version field
prevents the option at construction. TypeScript also checks at run time, as do Python and Ruby.
The SQL protocol uses `handlerVersion` for the field in an idempotency conflict. TypeScript names
it in its field union. The other SDKs carry the field name as text.

TypeScript checks the map inside the claim span for `Queue.claim` and `Queue.claimMany`.
An invalid map can end that span before a statement runs. The other SDKs have no manual claim map.
No SDK adds the handler version to worker log records, spans or metric labels. A skipped task
does not start an attempt. No handler runs to report a mismatch. Compare the stored versions
with the handlers that the deployment serves instead.

## Reporter callback failures

A reporter callback is a worker option that observes the worker, such as the registration error
callback. A reporter is not part of the dispatch contract. Thus, if a reporter fails, the worker
continues to claim and run tasks, and the result of the run does not change.

In every SDK, the worker catches the failure and writes a bounded report. For each callback, it
writes the first failure. Then it writes at most one failure in each 60 s, with the count of the
failures that it did not write. It never calls the failed reporter for its own failure. If the
report itself fails, the worker ignores that failure.

Every report is the `workhorse.worker.reporter_failed` log event. It carries `workhorse.worker.id`,
`workhorse.worker.reporter`, and `error.type`, and never the error message. The
[warning event names](architecture/telemetry.md#warning-event-names) state the values.

| SDK        | Reporter callbacks                                            | Failure that the worker catches                | Report                                                                                       |
| ---------- | ------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| TypeScript | `onRegistrationError`, `onNotificationError`, `onMaintenance` | A throw, or a promise or thenable that rejects | The telemetry provider at warn, or standard output at `WARN`                                 |
| Python     | `on_registration_error`, `on_notification_error`              | An `Exception`                                 | OpenTelemetry logs at warn, or standard output at `WARN`                                     |
| Go         | `OnRegistrationError`                                         | A panic                                        | `WorkerOptions.Logger` at error, or standard output at `WARN`                                |
| Rust       | `on_registration_error`                                       | A panic                                        | `tracing` at error, or standard output at `WARN` without a subscriber                        |
| Ruby       | `on_registration_error`, `on_notification_error`              | A `StandardError`                              | `logger` at error, or standard output at `WARN`                                              |
| JVM        | `onRegistrationError`, `onNotificationError`                  | A `RuntimeException`                           | `Builder.logger` at `ERROR`, else OpenTelemetry logs at warn, else standard output at `WARN` |
| .NET       | The `RegistrationError` and `NotificationError` events        | An `Exception`                                 | `WorkerOptions.LoggerFactory` at error, or standard output at `WARN`                         |

Only TypeScript has a maintenance reporter. Go and Rust have no notification reporter: their
workers write a listener failure to their logger. A Python, Go, Rust, Ruby, JVM, or .NET reporter
returns no value that the worker awaits. Thus, these SDKs have no asynchronous reporter failure.
The worker does not await an awaitable that a Python callback returns. An `async void` .NET event
handler fails outside the worker.

The value of `error.type` follows the type system of each SDK. A Go worker gives the Go type of the
panic value, such as `string`. A Rust worker gives `panic`, because a panic payload has no type
name. A Rust panic also goes to the panic hook of the process, which writes each panic to standard
error by default.

## Signal inbox differences

All seven SDKs use the handler version checks of their own enqueue API. A missing or different
version on the task gives the sender `stale`, even for a key the task accepted earlier.
With a valid lease, a receive on a task without a handler version is a conflict, not a lost lease.
This includes an old task that a worker with a version claims. Framework adapters do not set a
version for the caller. See [Handler versions](#handler-versions).

An uncaught receive conflict fails the task without a retry. TypeScript, Go and Python use
`SignalReceiveConflictError`. Rust uses `Error::Conflict` with `Operation::ReceiveSignal` and
records `SignalReceiveConflictError` in the task error. Ruby uses `ConflictError`. The JVM and
.NET use `ConflictException`. These three SDKs keep their general conflict names in the task
error. The receive conflict identifies the receive ID. TypeScript also gives the mailbox name.

On a legacy send conflict, TypeScript and .NET can report the retained delivery. An inbox send
conflict does not return the retained delivery in any SDK. It reports only a key conflict.

A legacy signal wait on a mailbox uses the normal retry policy in all seven SDKs. TypeScript,
Python and Go use `SignalWaitConflictError`, Rust uses `Error::AlreadyWaiting`, Ruby uses
`AlreadyWaitingError`, and the JVM and .NET use `AlreadyWaitingException`. The same errors
identify the mailbox when a receive is already waiting. At the inbox limit, TypeScript, Python
and Go identify the task. Rust, Ruby, the JVM and .NET name the mailbox.

For a stale receive, TypeScript, Python and Go give `SignalWaitLeaseLostError` with the mailbox
name. Ruby, the JVM and .NET identify the receive operation in their lease errors. Rust uses
its standard lease error. Send status values are the same in all seven SDKs. TypeScript, Go
and Python use strings, Ruby uses symbols, and Rust, the JVM and .NET use enums.

Each SDK uses its own argument errors. If several arguments are invalid, do not rely on which
one the SDK reports first. Go, Rust, the JVM and .NET check the expected handler version before
the delivery arguments. TypeScript, Python and Ruby check the delivery arguments first.
As for legacy waits, TypeScript, Python, Go and Rust refuse a fast task before they check the names.
Ruby, the JVM and .NET check the names first. These checks precede the SQL call.
Do not put whitespace at either end of a mailbox name or receive ID. TypeScript, Python,
Go and Rust use the whitespace rules of their language. Ruby uses `String#strip`. The JVM
and .NET check the same ASCII characters as Ruby. SQL `btrim` checks ordinary spaces.
Rust checks only ordinary spaces for a legacy wait. A name that one SDK accepts can fail in another.
Overlapping receives with one ID and mailbox share the first call, including its timeout.
TypeScript and Python use milliseconds. Ruby uses seconds. Go uses `time.Duration`, Rust and
the JVM use `Duration`, and .NET uses `TimeSpan`.

Use each SDK's normal queue or transaction binding for a send. Python and Ruby take the expected
version by keyword. Java has a `Connection` overload and Kotlin has a `connection` parameter.
The isolation error `0A000` uses the driver's SQL error type. A custom TypeScript worker queue
or Python handler context without receive support gives `TypeError`. The Java default method
gives `UnsupportedOperationException`. The other SDKs have no equivalent fallback.

Rust `receive_signal` returns the payload `T`, not the `SignalOutcome<T>` of `wait_for_signal`.
In Kotlin, use a nullable type to receive JSON `null`. Only TypeScript has the `replayHandler`
helper. It reports a `conflict` if overlapping calls use one receive ID for different mailboxes,
even if the first call suspends or the handler catches the error. It also reports a change
between a stored mailbox and a legacy wait, or the reverse, as a replay `conflict`.
That report identifies incompatible handler code. It does not predict worker retries
or check a database route.
All seven SDKs replay a [signal inbox](architecture/data-model.md#signal-inbox) by receive ID.

## Worker log differences

A worker log record is one log event that a worker writes about a task or about itself. The seven
SDKs give each worker log event the same name. Some details of the records still differ. An
operator who writes one query or one alert for the workers of all seven SDKs must know these
differences. The [warning event names](architecture/telemetry.md#warning-event-names) state each
record.

[SM-2054](https://linear.app/stablemates/issue/SM-2054) listed the differences that remained after
the event names became the same. The maintainer decided that the differences in the table stay.
[SM-2064](https://linear.app/stablemates/issue/SM-2064),
[SM-2065](https://linear.app/stablemates/issue/SM-2065),
[SM-2066](https://linear.app/stablemates/issue/SM-2066), and
[SM-2067](https://linear.app/stablemates/issue/SM-2067) removed four more differences: the names of
the .NET values, the error text of a failed expiry request, the warning for a handler that throws
after a suspension, and the Rust record of a request that fails after the handler ended. An audit
of the severity, the body, the attributes, and the condition of each record added three rows of
the table. [SM-2068](https://linear.app/stablemates/issue/SM-2068) checked the differences that
the reviews of SM-2054 found, and it added two rows.
[ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md) gave each
SDK the failed heartbeat round record, and added the last four rows for the standard output writer.
Each row states why the difference stays.

| Difference                                 | SDKs                      | What an operator sees                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Why it stays                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The value of `error.type`                  | All seven                 | The same failure has a different `error.type` in each SDK. TypeScript gives the error name, and Python gives the type name. Ruby, the JVM, and .NET give the full type name. Go gives the `%T` type. Rust gives the variant of `workhorse::Error`, such as `Postgres`.                                                                                                                                                                                                                                                                                                                                                                                                               | The OpenTelemetry convention for `error.type` is the type of the error in its language. A shared list of error kinds is a new vocabulary that each SDK must keep current.                                                                                                                              |
| An error that wraps the suspension         | Go, Rust                  | A handler can return an error that wraps the suspension of a durable call. Go and Rust read that error as the suspension, so they emit no `workhorse.handler.signal_swallowed`. TypeScript, Python, Ruby, the JVM, and .NET compare the thrown error itself, so a wrapping error gives the warning.                                                                                                                                                                                                                                                                                                                                                                                  | Go and Rust read an error through the errors that it wraps. Each SDK applies the suspension, and nothing is lost, so no warning is correct.                                                                                                                                                            |
| An expiry request that the stop cancels    | Go, .NET                  | The worker writes no `workhorse.worker.expiration_request_failed` record for a request that fails after the stop of the run cancels it. The Go stop cancels the request at the end of the shutdown grace period. The .NET stop cancels it after the drain, at the latest lease end of the attempts in flight.                                                                                                                                                                                                                                                                                                                                                                        | A request that fails during a stop is, in most cases, a result of the stop. Lease recovery settles the task in each SDK. The difference changes no task state.                                                                                                                                         |
| An expiry that a heartbeat reported        | TypeScript                | A heartbeat answer reports the deadline or the attempt timeout, and the worker aborts the handler. If no request of the [local timer](architecture/lifecycle.md#local-timers) is in flight, the worker then sends its own expiry request. If that request fails, the worker does not ask again. The `workhorse.worker.expiration_request_failed` record comes when the worker settles the attempt.                                                                                                                                                                                                                                                                                   | The heartbeat answer came from PostgreSQL, so the expiry is confirmed before the worker aborts the handler. `fail_v1` checks each boundary again, and the task gets the same result.                                                                                                                   |
| A request in flight after the handler ends | TypeScript                | A handler can end while a request of the local timer is in flight. Each worker then waits for the answer. Only the TypeScript worker gives that wait a fixed limit, 1,000 ms. If no answer comes in that time, it writes the record with `error.type` `timeout`.                                                                                                                                                                                                                                                                                                                                                                                                                     | The limit protects the settlement of the attempt. No answer gives no error object, so `timeout` is the only value that the worker can write.                                                                                                                                                           |
| A panic in a database call of the worker   | Go                        | A worker goroutine can run application code, such as a pgx tracer, inside a database call. The goroutine of `Run` and each worker goroutine other than the execution goroutine turn a panic of that code into an error of the call. The goroutine then takes its usual error path. A panic during a `pgxpool` acquire or release in such a call ends the process.                                                                                                                                                                                                                                                                                                                    | It is a property of the Go tracer hook. No other SDK has a hook with the same risk.                                                                                                                                                                                                                    |
| The value of `workhorse.worker.queues`     | Rust                      | A `tracing` subscriber of the application gets one string, the JSON text of the queue list, such as `["mail","billing"]`. The other six SDKs write a list value. Without a subscriber, the Rust worker writes a list value to standard output too ([ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).                                                                                                                                                                                                                                                                                                                                         | `tracing` 0.1 records only primitive field values. A list value needs the unstable `valuable` feature of `tracing`. The standard output route gives the typed attributes to its encoder directly, so it needs no `tracing` value.                                                                      |
| The severity of a failed reporter          | Go, Ruby, Rust, JVM, .NET | A logger of the application gets `workhorse.worker.reporter_failed` at error: the `slog` logger in Go, the `logger:` in Ruby, a `tracing` subscriber in Rust, `Worker.Builder.logger` in the JVM, and the `ILogger` in .NET. Standard output gets `WARN` in each of the seven SDKs. The TypeScript, Python, and JVM OpenTelemetry records also use warn ([ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section 4.3).                                                                                                                                                                                                                      | A failed reporter callback is a failure of application code, so a logger of the application keeps the error level of its language. The format of standard output has the three severities of the catalogue, and the OpenTelemetry records keep the TypeScript severity.                                |
| A request that the lease watchdog ends     | Go, Rust                  | A handler can end while a request of the local timer is in flight, and the worker waits for the answer. In Go and Rust, the wait also ends when the lease watchdog ends the attempt. The worker then cancels the request and writes no `workhorse.worker.expiration_request_failed` record for it. Go writes the watchdog warning `workhorse.task.lease_expired`. Rust writes no record for the watchdog in this wait. Each of the two records the outcome `lease_lost`.                                                                                                                                                                                                             | The worker cancels the request, so no error and no `error.type` exist. A record would state a failure that did not occur. The outcome `lease_lost` states the lost lease.                                                                                                                              |
| A closed standard output                   | .NET, Rust                | If the reader of standard output ends, the writer of the other SDKs turns off its route and reports once to standard error. The .NET console stream hides `EPIPE`, so the .NET writer cannot detect a closed pipe. The Rust standard library treats `EBADF` as a successful write, so the Rust writer cannot detect a closed descriptor 1. The JVM writer reads the text of the error, so it cannot detect a closed pipe when that text is in another language. In these cases, the worker continues, and each later record costs one encode and one write that does nothing ([ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section 5.3). | The runtime hides the error from the writer. The worker continues in each SDK, so no claim, heartbeat, or settlement changes.                                                                                                                                                                          |
| A non-blocking standard output             | Python, Rust, JVM         | Workhorse does not support a standard output with `O_NONBLOCK`. If a write gets `EAGAIN`, the Python, Rust, and JVM writers lose the line or its rest, and report the first such failure once to standard error. The Node.js stream, Ruby, and .NET wait until the output accepts bytes. Go waits only if the descriptor was non-blocking when its writer made its duplicate ([ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section 5.4).                                                                                                                                                                                                 | Workhorse does not set `O_NONBLOCK`, and a process gets a blocking standard output unless it sets the flag itself. A wait loop in each writer adds code for an output that no supported setup gives.                                                                                                   |
| A memory limit and a drop record           | TypeScript                | On POSIX, Node.js writes to a pipe or a socket asynchronously. Thus the TypeScript writer drops a line when the buffer of `process.stdout` holds more than 1 MiB (1,048,576 bytes). The buffer can hold 1 MiB, one accepted line, and one drop record. Later, the writer writes one `workhorse.log.records_dropped` warning with the count. A file, a POSIX terminal, and a Windows pipe get synchronous writes, which block the event loop. The writers of the other six SDKs wait for each write, so they have no limit and no drop record ([ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section 5.6).                                 | The Node.js writer does not wait for a slow reader of an asynchronous output. The writers of the other SDKs act as the console logger of their language, and a stalled reader slows the worker ([ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section 5.5). |
| A worker in a child of `fork`              | Python, Ruby              | The Python and Ruby writers give a forked child a new lock and a clear closed flag. Python supports a fork that runs the hooks of `os.register_at_fork`, such as `os.fork` and `multiprocessing`. Ruby supports a fork of Ruby, such as `Process.fork`, `Process.daemon`, and `Worker::Supervisor`. A `fork` of the C library whose child runs Python or Ruby code is not supported: its writer can wait for a lock of the parent, or write no record. The TypeScript, Go, Rust, JVM, and .NET SDKs do not support a worker in a child of `fork` without `exec` ([ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section 5.8).              | A fork of the C library runs no fork hook of the language. CPython states the same limit for its own locks.                                                                                                                                                                                            |

Some SDKs add bounded identity attributes that the TypeScript record does not have. A query that
filters on these attributes finds only the records of these SDKs:

- The JVM adds `workhorse.worker.id` to each record of the worker, also to the maintenance,
  recovery, and schedule records.
- Ruby adds `workhorse.worker.id` to each record of the worker, also to the maintenance, recovery,
  and schedule records.

Each task record of a worker carries `workhorse.queue.name` in each of the seven SDKs
([ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section
6).

Each SDK writes each event of the TypeScript `WorkhorseLogEvent` union. Six events come only from
operations that only the TypeScript SDK has. Thus only TypeScript writes them:

- `workhorse.task.run_now_requested`, from `Admin.runTaskNow`.
- `workhorse.retention_policy.synchronized`, from the retention policy methods.
- `workhorse.maintenance_policy.synchronized`, from the maintenance policy methods.
- `workhorse.cold_export_policy.synchronized`, from the cold export methods.
- `workhorse.tasks.promoted`, from `Queue.promote`. The workers of the other SDKs promote due tasks
  through `tick_v1`, and `workhorse.maintenance.completed` records that phase.
- `workhorse.worker_registry.pruned`, from `Queue.pruneWorkerRegistry`.

[Public SDK operator surface](#public-sdk-operator-surface) lists the first four operations.
`Queue.promote` and `Queue.pruneWorkerRegistry` are also only in TypeScript.
`scripts/log-event-parity.test.ts` reads the source of each SDK. It fails when the source of an SDK
does not name an event of the union and the event is not one of these six. The check reads names
only. A constant or a comment also satisfies it. The log tests of each SDK check that the worker,
the queue, and `Admin` write each record with its severity and attributes.

These rows are not capability cells, so `pnpm parity:check` does not check them. The code and the
tests that show each row are:

- The value of `error.type`: `expirationErrorType` in `typescript/core/src/task-attempt.ts`,
  `_log_expiration_request_failure` in `python/src/workhorse/worker.py`, `request_expiration` in
  `ruby/lib/stablemates/workhorse/worker.rb`, `requestExpiration` in
  `jvm/workhorse/src/main/java/run/workhorse/Worker.java`, `RequestExpirationAsync` in
  `dotnet/src/Workhorse/Worker.Execution.cs`, `superviseOwnership` in `go/worker.go`, and
  `Error::type_name` in `rust/src/error.rs`. These tests check the value:
  `logs a failed expiration request and settles with an empty arbiter` in
  `typescript/core/test/task-attempt.test.ts` (`TypeError`),
  `AFailedExpiryRequestLogsItsEventWithTheWorkerAndTheErrorType` in
  `dotnet/tests/Workhorse.Tests/Durable/DurableContextTests.cs` (`Workhorse.DatabaseException`), and
  `a_failed_expiry_request_logs_its_event` in `rust/tests/worker_log_events_postgres.rs`
  (`Postgres`). `TestWorkerLogsTheEventOfAFailedExpiryRequest` in `go/worker_log_events_test.go`
  checks only that the Go record has a value.
- An error that wraps the suspension: `errors.Is` in `execute` in `go/worker.go`, and the
  `From<E>` conversion of `HandlerError` in `rust/src/worker/handler.rs`, which reads at most 16
  sources. TypeScript compares the thrown value with the signal in `settleFailure` in
  `typescript/core/src/worker.ts`. Python catches `_DurableWaitSuspension` in
  `_run_supervised_attempt` in `python/src/workhorse/worker.py`. Ruby rescues
  `HandlerContext::Suspension`, the JVM catches `Suspension`, and .NET checks
  `error is not SuspensionException`. `TestWorkerWarnsWhenAHandlerSwallowsItsSuspension` in
  `go/worker_log_events_test.go` and `a_swallowed_suspension_logs_one_warning` in
  `rust/tests/worker_log_events_postgres.rs` test a handler that returns the suspension itself. No
  test returns a wrapped suspension.
- An expiry request that the stop cancels: the check `ctx.Err() == nil` before the record in
  `superviseOwnership` in `go/worker.go`, and the filter on `StopPath` in `RequestExpirationAsync` in
  `dotnet/src/Workhorse/Worker.Execution.cs`. No test covers this case.
- An expiry that a heartbeat reported: `refreshOwnership`, `expireOwnershipInBackground`, and
  `settleExpiration` in `typescript/core/src/task-attempt.ts`. If a request of the local timer is in
  flight, `expireOnConfirmation` asks again after its failure. The test
  `logs a failed expiration request and settles with an empty arbiter` in
  `typescript/core/test/task-attempt.test.ts` shows the record at settlement. It does not count the
  requests. `fail_v1` in `sql/schema/current.sql` calls `expire_owned_v1` when the deadline or the
  attempt timeout has passed.
- A request in flight after the handler ends: `settleExpiration` and `SHARED_EXPIRATION_BUDGET_MS`
  in `typescript/core/src/task-attempt.ts`. The test
  `waits at most one second for an expiration request that never answers` in
  `typescript/core/test/task-attempt.test.ts` checks the limit and the value `timeout`. The test
  `logs a timer request that fails after the handler ended once, at settlement` checks the record of
  a failed request. For the other workers, only Rust has a test of the wait. Their waits are in these
  places:
  - Go: `superviseOwnership` in `go/worker.go`.
  - Rust: the select loop after the handler in `rust/src/worker/execute.rs`. The test
    `renewals_continue_while_a_returned_handler_waits_for_its_expiry_answer` in
    `rust/tests/worker_postgres.rs` checks the wait.
    `a_failed_expiry_request_after_the_handler_returned_logs_its_event` in
    `rust/tests/worker_log_events_postgres.rs` checks the record of a failed request (SM-2067).
  - Python: the join of `expiration_thread` in `python/src/workhorse/worker.py`.
  - Ruby: `Ownership#release` in `ruby/lib/stablemates/workhorse/worker.rb`.
  - JVM: `Ownership.release` in `jvm/workhorse/src/main/java/run/workhorse/Worker.java`.
  - .NET: `Ownership.ReleaseAsync` in `dotnet/src/Workhorse/Internal/Runtime/Attempt.cs`.
- The value of `workhorse.worker.queues`: the `[queues]` field of `worker_log!` and `json_text` in
  `rust/src/stdout_log.rs`. The test `failed_worker_statements_log_their_events` in
  `rust/tests/worker_log_events_postgres.rs` checks the text, and
  `the_macro_gives_typed_attributes_to_the_encoder` in `rust/src/stdout_log.rs` checks the list.
- The severity of a failed reporter: `reporterFailed` in `typescript/core/src/worker.ts`,
  `_reporters.py` in `python/src/workhorse`, `callReporter` in `go/reporter.go`, and
  `ReporterFailed` in `dotnet/src/Workhorse/Internal/Runtime/WorkerLog.cs`. The standard output
  sink of each SDK maps an error record to `WARN`, and the vector `error-severity` of
  `protocol/log-format/records.json` checks the encoder.
- A closed standard output: `AHiddenBrokenPipeKeepsTheRouteOn` in
  `dotnet/tests/Workhorse.Tests/Telemetry/StdoutLogTests.cs` checks the .NET writer. The Rust writer
  is in `rust/src/stdout_log.rs`. No Rust test closes descriptor 1, because the result comes from the
  standard library.
- A non-blocking standard output: these tests check the step that drops the line:
  `test_blocking_io_error_drops_the_line` in
  `python/tests/test_stdout_log.py`, `another_error_drops_the_line_and_reports_once` in
  `rust/src/stdout_log.rs`, and `anotherErrorDropsOnlyThatLineAndReportsOnce` in
  `jvm/workhorse/src/test/java/run/workhorse/internal/telemetry/StdoutLogTest.java`.
- A memory limit and a drop record: `typescript/core/src/stdout-log.ts`. The test
  `[pending limit] drops lines above the limit and reports them before the next line` in
  `typescript/core/test/stdout-log.test.ts` checks it.
- A worker in a child of `fork`: `python/src/workhorse/_stdout_log.py` and
  `ruby/lib/stablemates/workhorse/stdout_log.rb`. The fork tests are in
  `python/tests/test_stdout_log.py`, such as `test_fork_held_lock`, and in
  `ruby/spec/unit/stdout_log_spec.rb`, such as `[fork held lock] writes the records of a
  Worker::Supervisor child`.
- A request that the lease watchdog ends: the `watchdog` case of `superviseOwnership` in
  `go/worker.go`, and the `watchdog` arm of the select loop after the handler in
  `rust/src/worker/execute.rs`. No test covers the record in this case.
- A panic in a database call of the worker: `recoverQueryPanic` and `callerCodeFrames` in
  `go/query_panic.go`. The tests are `TestWorkerGoroutinesSurviveAQueryTracerPanic` and
  `TestWorkerAsksAgainWhenTheQueryTracerPanicsInAnExpiryRequest` in `go/worker_query_panic_test.go`,
  and `TestCallerCodeFramesAcceptsOnlyAPanicThatPgxCalled` in `go/query_panic_internal_test.go`.
  [Go query panics on other worker
  goroutines](architecture/schema-and-protocol.md#go-query-panics-on-other-worker-goroutines) lists
  each covered call.

## Settlement records and spans

Each worker writes `workhorse.task.failure_processed` inside `workhorse.retry`. Each worker writes
`workhorse.task.release_processed` for a `stale` answer before it starts the [reconciliation](architecture/lifecycle.md#after-the-handler-returns).
These rules concern the two records. They do not change which statements the worker sends or when
it records metrics. The following differences remain.

| Case                                                                                       | What differs                                                                                                                                                 | Why it stays separate from the record order                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A refused completion or a `stale` failure or release                                       | Go and Rust try `acknowledge_cancel_v1` before the expiry request. Each answer adds a `workhorse.task.cancellation_acknowledged` record, even for a refusal. | Both paths use the same check. It can settle a pending cancellation in one call while the lease is valid. After the lease lapses, it always refuses. If the expiry answer is `cancel_requested`, the worker then tries again and writes a second record for the answer. |
| An expiry request during reconciliation                                                    | Rust asks again after `not_due` for up to 1 s. TypeScript can wait for a request in flight.                                                                  | Rust uses the same retry period as for a local expiry. TypeScript checks whether a request from the local timer already settled the attempt.                                                                                                                            |
| A heartbeat round already settled a refused completion                                     | Ruby, the JVM and .NET use the outcome of the round without another write.                                                                                   | They check the outcome under the settlement lock to avoid a second settlement.                                                                                                                                                                                          |
| `fail_v2` or `release_owned_v1` answers `cancel_requested`, then the acknowledgement fails | Python and Ruby record `unknown` on the handler span. The other five keep `cancel_requested`.                                                                | Python and Ruby return the status to the span only after the acknowledgement. This is a second write after a known status, not a check of a `stale` answer.                                                                                                             |
| Failure and retry counters for `fail_v2`                                                   | Ruby and the JVM count after the retry span ends. The other five count inside it.                                                                            | Moving the counters would also change the span that a metric exemplar can identify.                                                                                                                                                                                     |
| A release status outside the protocol                                                      | Go rejects the status before it writes the release record. The other six write the record first.                                                             | Go validates the status before it logs it. No supported release answer takes this path.                                                                                                                                                                                 |

## Maintenance timing

All seven workers check the background routines only on a tick pass. Before the tick statement,
they record `workhorse.maintenance.drift` for each due loop that has a previous marker. Both markers
use the monotonic start time of the pass. The worker stores the routine marker after a successful
tick, just before it offers the routines. It stores the tick marker after the tick and any due
routines succeed, before it fires schedules.

For `workhorse.schedule.lag`, the worker reads the host clock once after `fire_due_schedules_v2`
returns. It uses that reading for all new occurrences and records zero for a negative lag.
See [Schedule lag observations](architecture/telemetry.md#schedule-lag-observations) and
[Maintenance drift observations](architecture/telemetry.md#maintenance-drift-observations).

These rules apply to a pass, not to the wait between passes. The workers keep their dispatch and
timer behavior:

- In a long run, Python and .NET use the start of the last pass to calculate the next wait.
  TypeScript waits one interval after the pass ends unless a wake ends the wait early. Thus its
  tick drift can include the duration of the previous pass.
- Go and Rust use periodic timers. If one pass starts late, the next can start less than one
  interval later. Go `RunOnce` and Rust `run_once` also run a tick before each claim pass so that
  they can promote due tasks. The other five single-pass calls skip a tick that is not due. An
  early tick still checks the routines and evaluates configured schedules. It starts the next
  interval on success but records no tick drift because only due loops contribute to the histogram.
- After startup, Ruby and the JVM start maintenance from the dispatch loop. A pause, a wait after
  an empty claim, or a lack of free slots can delay the next pass. Ruby runs it in that loop, so a
  slow pass can also delay claims. The JVM starts a separate thread for the pass.
- On a single-pass call, TypeScript checks for due maintenance before it checks the pause.
  The other six workers skip maintenance if they detect a pause first. In Go and Rust, this is
  the operator pause that the worker reads at registration.

The TypeScript worker uses `Queue.fireDueSchedules`, so a direct call also records schedule
metrics. On the JVM, the clock reading includes the time to return the connection because the
worker reads the result outside the connection scope.

## Span and instrument differences

A span is one timed operation in a trace. An instrument is one named metric, such as a counter, a
histogram, or a gauge. The seven SDKs give each span and each instrument the same name, but they do
not all emit the same spans and instruments. Some spans and labels also cover a different part of
the work in some SDKs. An operator who builds one dashboard or one alert for the workers of all
seven SDKs must know these differences. [Telemetry](architecture/telemetry.md) states the spans and
the instruments of each SDK.

[SM-2093](https://linear.app/stablemates/issue/SM-2093) listed each span and instrument that some
SDKs emit and other SDKs do not. Its review added the differences in coverage, labels, and error
details. The maintainer made a decision for each difference. The table lists the differences that
stay, and each row states why. The issues that closed the other differences changed the code and
removed their rows.

The idiom of an SDK is not a difference. For example, Rust spans are `tracing` spans, and .NET uses
an `ActivitySource` and a `Meter`.

A meter that fails is not a difference. If a meter cannot make an instrument, each SDK discards
that value and tries again on the next value. The operation keeps its result
([Metric failures](architecture/telemetry.md#metric-failures)).

The Go and Rust workers select their meter provider at construction. Their queues and admins read
it for each call or batch, because the application can register a provider after it creates them.
The Python and Ruby SDKs wait for a provider because their OpenTelemetry proxies create
instruments outside the guard when the application registers a provider.

Three rows of the table are about the spans that the Go and Rust workers do not emit. They
have different conditions:

- The `workhorse.claim` row has no condition. `workhorse.claim.duration` already gives the latency
  of each claim probe that PostgreSQL answers.
- The `workhorse.complete` row stays only if the Go and Rust handler spans carry
  `workhorse.handler.outcome`. [SM-2109](https://linear.app/stablemates/issue/SM-2109) added it to
  the Rust span.
- The `workhorse.recovery` and `workhorse.maintenance` row stays only if the Go and Rust workers
  record the maintenance metrics. [SM-2107](https://linear.app/stablemates/issue/SM-2107) added
  them to both workers.

If one of these issues closes without its change, the row with that condition becomes a change.

| Difference                                                 | SDKs                                                          | What an operator sees                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Why it stays                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The database gauges                                        | TypeScript                                                    | Only TypeScript records the gauges of the whole database. `WorkhorseMetricsObserver` records the gauges of its queue, worker, and maintenance queries, such as `workhorse.tasks.count`, `workhorse.wait.pending`, `workhorse.worker.capacity`, and `workhorse.maintenance.routine.overdue`. `registerQueueMetrics` records the `workhorse.queue.*` observable gauges. If its source has `budgetMetricSnapshot`, it also records the six `workhorse.budget.*` observable gauges for a bounded number of budgets ([Baseline queue metrics](architecture/telemetry.md#baseline-queue-metrics)). The other six SDKs record none of these gauges.                                                                                                         | Each gauge reads the state of the whole database, not the state of one worker. One TypeScript process records the gauges for the workers of every SDK. A second process only records each series again. [ADR 0110](decisions/0110-export-maintenance-freshness-and-retention-lag-from-the-metrics-observer.md) keeps the observer in TypeScript only. No decision record names the `registerQueueMetrics` gauges, so this row is their record.                                                                                                                                                                           |
| The `workhorse.enqueue` span                               | Python, Go, Rust, Ruby; for task group members also JVM, .NET | The queue emits no `workhorse.enqueue` span. It stores the active context of the caller in `task.trace_context`. Thus the handler span joins the trace of the caller, but the trace has no span for the enqueue and no `workhorse.enqueue.outcome`. For an ordinary enqueue, the TypeScript, JVM, and .NET queues emit the span and store its context. TypeScript `createTaskGroup`, `taskGroup`, `addToTaskGroup`, and `addToTaskGroupAsMember` also emit it, so the handler span of each member is its child. The JVM and .NET task group methods emit no enqueue span, and they store the context of the caller.                                                                                                                                  | The stored context keeps one trace from the caller to the handler in all seven SDKs, as the "Enqueue trace-context propagation" row states. A new span changes the parent of each handler span in the traces of an application. This reason also applies to the members of a task group. The enqueue counters of all seven SDKs give the outcome of each request ([SM-2106](https://linear.app/stablemates/issue/SM-2106)).                                                                                                                                                                                              |
| The `workhorse.claim` span                                 | Go, Rust                                                      | The worker emits no `workhorse.claim` span. It records `workhorse.claim.duration` with `workhorse.claim.result` for each queue probe that PostgreSQL answers, as the next row states. A failed claim statement records no observation. The Go worker then returns the error from `Run`, and the Rust worker writes the warning `task claim failed`.                                                                                                                                                                                                                                                                                                                                                                                                  | A claim span is a root span for each poll, outside the trace of a task. For a probe that PostgreSQL answers, the histogram gives its latency at a lower cost. This row has no condition.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| The unit of a claim observation                            | All seven                                                     | A `workhorse.claim.duration` point and a `workhorse.claim` span cover different work in each SDK ([Claim duration observations](architecture/telemetry.md#claim-duration-observations)). TypeScript records one point for each claim statement that PostgreSQL answers. Its tier read gets no span and no point. A fast claim that a full-tier queue rejects gets a span with `workhorse.queue.tier` `full`, but no point. The other six workers record one point for each queue probe, which can include the tier read, a rejected fast claim, and the full-tier claim. Python, Ruby, the JVM, and .NET put the probe in one span and can set `workhorse.queue.tier` `full` on it ([TypeScript spans](architecture/telemetry.md#typescript-spans)). | Each form follows the claim loop of its SDK. A change alters the number of spans and points that the dashboards of an application count. Thus compare the claim latency of one SDK with its own history, not with another SDK. The tier attribute marks the span that found the full tier in the claim loop of its SDK.                                                                                                                                                                                                                                                                                                  |
| The `workhorse.complete` span                              | Go, Rust                                                      | The worker emits no `workhorse.complete` span. The handler span covers the settlement, and `workhorse.tasks.completed` counts each accepted completion. The Go and Rust handler spans carry the settled `workhorse.handler.outcome`, which is `succeeded` for an accepted completion.                                                                                                                                                                                                                                                                                                                                                                                                                                                                | The handler span outcome and the counter identify each accepted completion. They do not give the latency of the completion statement or the `workhorse.complete.accepted` attribute. This row has the condition above.                                                                                                                                                                                                                                                                                                                                                                                                   |
| The `workhorse.complete` span of a fast-tier completion    | TypeScript, Python, Ruby, JVM, .NET                           | TypeScript collects the fast-tier completions of one worker by queue, lease duration, cohort, task types, and handler versions. It sends them in statements of at most 100 completions and 100 requested tasks. It emits one `workhorse.complete` span for each statement, with `workhorse.queue.name` and `workhorse.complete.batch_size`, so a count of spans is a count of statements. If the statement claims tasks, the span also gets the task attributes of the first claimed task. Python, Ruby, the JVM, and .NET emit one span for each task, around its wait for the shared statement, with `workhorse.complete.accepted`. There, a count of spans is a count of completion attempts, also of rejected ones.                              | Each form follows the settlement design of its SDK. A change alters the number of spans in the existing traces of an application. `workhorse.tasks.completed` counts each accepted completion in each SDK.                                                                                                                                                                                                                                                                                                                                                                                                               |
| The `workhorse.recovery` and `workhorse.maintenance` spans | Go, Rust                                                      | The worker emits no `workhorse.recovery` span and no `workhorse.maintenance` span. It records `workhorse.leases.expired`. It writes the `workhorse.maintenance.completed` log record for a phase that changed rows or returned an error. If a maintenance statement fails before it returns its phases, the worker writes no phase record. The Go worker then returns the error from `Run`. The Rust worker writes the error `maintenance failed; the worker stops`.                                                                                                                                                                                                                                                                                 | In the SDKs that emit these spans, they are outside the trace of a task. The worker starts the maintenance span, and the recovery span is its child. An operator needs the maintenance metrics more than the spans, and SM-2107 added them.                                                                                                                                                                                                                                                                                                                                                                              |
| The warning of a failed maintenance phase                  | Go                                                            | If a phase of `tick_v1` returns an error, the Go worker writes a warning without an `event.name`: `Maintenance phase failed; the next tick retries it`, with `workhorse.maintenance.phase`, `workhorse.worker.id`, and the SQLSTATE in `db.response.status_code`. If the code is missing or is not five characters of `0`-`9` and `A`-`Z`, the warning has no `db.response.status_code`. It has no error text. The other SDKs write only the `workhorse.maintenance.completed` record for such a phase.                                                                                                                                                                                                                                              | The Go worker had a warning with the error text. [ADR 0131](decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section 6.2, keeps the warning and removes the error text, which can hold data of a row.                                                                                                                                                                                                                                                                                                                                                                                       |
| The coverage of the `workhorse.recovery` span              | TypeScript, Python, Ruby, JVM, .NET                           | On each worker path that emits it, `workhorse.recovery` is a child of a `workhorse.maintenance` span. The TypeScript span of `tick` covers the `tick_v1` statement and the processing of its result. `Queue.recoverExpired` also emits the span, with no maintenance span, and that span gets the three recovery counts but no `workhorse.recovery.skipped`. The Python, Ruby, JVM, and .NET spans stay open through the background routines of the same pass.                                                                                                                                                                                                                                                                                       | The span follows the maintenance pass of its SDK. On a worker path, its attributes come from the `recover` phase of `tick_v1` in each SDK. `Queue.recoverExpired` is a TypeScript queue call, and its statement returns no `skipped_lock`. `workhorse.maintenance.duration` with the phase `recover` gives the duration of recovery itself in each SDK.                                                                                                                                                                                                                                                                  |
| The `workhorse.heartbeat` span                             | TypeScript                                                    | Only the TypeScript single-lease methods `Queue.heartbeat`, `Queue.heartbeatStatus`, and `Queue.tryHeartbeat` emit `workhorse.heartbeat`. The span gets `workhorse.heartbeat.status` only after PostgreSQL returns a status. A worker heartbeat round emits no span in any SDK. A TypeScript worker on a custom queue without `heartbeatMany` and without the shared heartbeat connection calls the `heartbeatStatus` of that queue for each lease. That call emits a span only if the custom queue emits one. The other six SDKs have no single-lease method.                                                                                                                                                                                       | One heartbeat round renews each lease of a worker, or of each worker on a pool, in one request ([ADR 0071](decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)). A span for each task does not fit that round. Each SDK has the three heartbeat counters and the heartbeat log records.                                                                                                                                                                                                                                                                                                     |
| The `workhorse.schedule.synchronize` span                  | Python, Go, Rust, Ruby, .NET                                  | The schedule synchronization of the queue emits no `workhorse.schedule.synchronize` span. Only TypeScript and the JVM emit it, with `workhorse.schedule.definition_count`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | A synchronization is usually a call at deploy time, and it is not part of the trace of a task. All seven SDKs write the `workhorse.schedules.synchronized` log record with the namespace and the count of definitions. The record reaches an operator only if the queue has an enabled log destination. For example, a Go queue writes it only after `WithLogger`.                                                                                                                                                                                                                                                       |
| The `exception` event on the handler and retry spans       | Rust                                                          | The Rust handler span gets only the error status. It gets no `exception` event and no status description. If the write of a handler failure fails, the Rust `workhorse.retry` span gets the error status and no `exception` event. Its status description holds the text of the error. The other six workers add the event with only `exception.type` and `exception.escaped`. They set no status description ([Handler span status](architecture/telemetry.md#handler-span-status), [Worker span errors](architecture/telemetry.md#worker-span-errors)).                                                                                                                                                                                            | The Rust worker sets the error status by the same rule as the other six workers. Thus a trace query on the error status finds each failed attempt and each failed retry write in each SDK. The event of the other six SDKs gives only the type of the error, not its text ([SM-2116](https://linear.app/stablemates/issue/SM-2116)). [Handler span status](architecture/telemetry.md#handler-span-status) recorded this decision before SM-2093. [ADR 0074](decisions/0074-shape-the-rust-sdk-as-one-python-shaped-crate.md) keeps the form of the retry span ([SM-2113](https://linear.app/stablemates/issue/SM-2113)). |
| The operation of the `workhorse.maintenance` span          | Python, Ruby, JVM, .NET                                       | The worker emits one `workhorse.maintenance` span for each maintenance pass, with `workhorse.maintenance.operation` `tick`. The background routines of that pass run in the same span. Its `workhorse.maintenance.rows_affected` adds the rows of the tick and of these routines. TypeScript emits one span for each maintenance call, so a span can carry `background_routines`, `history_partitions`, `statistics_rollup`, `history_retention`, or `terminal_storage`. A TypeScript `tick` span counts only the rows of `tick_v1`.                                                                                                                                                                                                                 | The span is outside the trace of a task. The `workhorse.maintenance.phase` label of the maintenance metrics names each routine phase. The `workhorse.maintenance.completed` log record carries the operation `background_routines` for a routine phase that changed rows or returned an error.                                                                                                                                                                                                                                                                                                                           |
| The scope of `workhorse.worker.heartbeat.failure`          | TypeScript                                                    | The TypeScript counter also counts each answer of `Queue.heartbeatStatus` and `Queue.tryHeartbeat` other than `accepted`. In the other six SDKs, the counter counts only the statuses of worker heartbeat rounds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Only TypeScript has the single-lease methods. A rejected single-lease renewal is the same signal as a rejected renewal in a round.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| The error envelope and the `workhorse.retry` span          | All seven                                                     | TypeScript and Go build the envelope inside the retry span. If the `message` getter throws, TypeScript marks the handler and retry spans. If `Error()` panics in Go, the first retry span ends unmarked. The worker starts another retry span to record `HandlerPanicError`. Python, Ruby, the JVM, .NET and Rust build the envelope before the retry span. A failure there marks only the handler span.                                                                                                                                                                                                                                                                                                                                             | Only an error that fails when the worker reads it exposes this difference. Rust reads plain data from `HandlerError` ([SM-2134](https://linear.app/stablemates/issue/SM-2134)).                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| The error type on the `workhorse.handler` span             | Python, Ruby                                                  | The handler span uses `raised.__class__.__name__` in Python and `error.class` in Ruby. The other worker spans use the runtime type. Ruby also uses the reported type in the stored error envelope. Python uses the runtime type there. Some log records in both SDKs use the reported type ([Handler span status](architecture/telemetry.md#handler-span-status)).                                                                                                                                                                                                                                                                                                                                                                                   | The names differ only if an error overrides `__class__` or `class` ([SM-2134](https://linear.app/stablemates/issue/SM-2134)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

These rows are not capability cells, so `pnpm parity:check` does not check them. The telemetry
surface check and the generated matrix also do not enforce these decisions for each SDK. Some SDK
tests check one absent span. For example, the Go and Rust retry tests check that a last attempt
timeout emits no `workhorse.retry` span. The code that shows each row is:

- The span names:
  - TypeScript: `withSpan` calls in `typescript/core/src/queue/` and `typescript/core/src/worker.ts`.
  - Python: `_start_span` calls in `python/src/workhorse/worker.py`.
  - Go: `handlerSpanName` and `retrySpanName` in `go/statements.go`.
  - Rust: `handler_span` and `retry_span` in `rust/src/telemetry.rs`.
  - Ruby: `Telemetry.span` calls in `ruby/lib/stablemates/workhorse/worker.rb`.
  - JVM: `jvm/workhorse/src/main/java/run/workhorse/internal/telemetry/Names.java`.
  - .NET: `dotnet/src/Workhorse/Internal/Telemetry/Names.cs`.
- The instruments: `typescript/core/src/telemetry.ts`, `python/src/workhorse/_telemetry.py`,
  `go/telemetry.go`, `rust/src/telemetry.rs`, `ruby/lib/stablemates/workhorse/telemetry.rb`,
  `jvm/workhorse/src/main/java/run/workhorse/internal/telemetry/Instrument.java`, and
  `dotnet/src/Workhorse/Internal/Telemetry/Instrumentation.cs`.
- The database gauges: `typescript/core/src/metrics-observer.ts` and `registerQueueMetrics` in
  `typescript/core/src/telemetry.ts`.
- The `workhorse.heartbeat` span and the scope of the heartbeat failure counter: `heartbeatOneLease`
  and `heartbeatMany` in `typescript/core/src/queue/claim-lease-fence.ts`, and the heartbeat round
  of `typescript/core/src/worker.ts`.
- The operation of the maintenance span: `maintenanceSpan` in
  `typescript/core/src/queue/retention-maintenance.ts`, `_run_due_maintenance` in
  `python/src/workhorse/worker.py`, `run_maintenance_pass` in
  `ruby/lib/stablemates/workhorse/worker.rb`, `maintenance` in
  `jvm/workhorse/src/main/java/run/workhorse/internal/telemetry/WorkerTelemetry.java`, and
  `StartMaintenance` in `dotnet/src/Workhorse/Internal/Telemetry/WorkerTelemetry.cs`.
- The schedule synchronization: `workhorse.schedules.synchronized` in
  `typescript/core/src/queue/cron-schedules.ts`, `python/src/workhorse/client.py`,
  `go/statements.go`, `rust/src/queue.rs`, `ruby/lib/stablemates/workhorse/queue.rb`,
  `jvm/workhorse/src/main/java/run/workhorse/Queue.java`, and
  `dotnet/src/Workhorse/Internal/ClientLog.cs`.
- The fast-tier completion span: `flushCompletionChunk` in
  `typescript/core/src/queue/claim-lease-fence.ts`, and the `workhorse.complete` span around the
  fast completion in `python/src/workhorse/worker.py`, `ruby/lib/stablemates/workhorse/worker.rb`,
  `jvm/workhorse/src/main/java/run/workhorse/Worker.java`, and
  `dotnet/src/Workhorse/Worker.Execution.cs`.
- The recovery span: `tick` in `typescript/core/src/queue/retention-maintenance.ts`,
  `recoverExpired` in `typescript/core/src/queue/claim-lease-fence.ts`, and the maintenance pass
  code named in the item about the maintenance span.
- The exception event of the retry span: `write_failure` in `rust/src/worker/execute.rs`, and
  `writeFailure` in `go/worker.go`.

## Heartbeat connection after a failed round

A heartbeat round can fail on a connection that stays open, for example when PostgreSQL ends the
heartbeat statement with an error and rolls back the round. The SDKs do not keep the connection in
the same cases. [SM-2068](https://linear.app/stablemates/issue/SM-2068) row 6 recorded the
difference, and the maintainer decided that it stays.

| Difference                                    | SDKs      | What an operator sees                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Why it stays                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The heartbeat connection after a failed round | JVM, .NET | The JVM and .NET workers keep the connection of a failed round if it is still open and not aborted or broken. The next round uses it, and the claim gate stays open. The TypeScript, Python, Go, Rust, and Ruby workers discard the connection of a failed round and take a replacement at once. TypeScript and Go keep the connection only when the round reached its deadline before its heartbeat statement and left the connection clean: it sent nothing, or its `ROLLBACK` returned. While no replacement is ready, the claim gate of Python, Go, Rust, and Ruby is closed. | Each worker renews the same leases in the next round, and each attempt keeps its watchdog, so the task state does not change. The JVM and .NET workers can see that the rollback ended the transaction. The drivers of Go, Python, and Rust report a lost connection only on the next statement. A statement of a cancelled Rust round can still run. Thus a discard is the safe choice in those SDKs. A change in either direction changes the heartbeat connection and the claim gate of ADR 0071, not only a log record. |

The code that shows the row is `discard` in
`jvm/workhorse/src/main/java/run/workhorse/internal/Heartbeat.java`, `Discard` in
`dotnet/src/Workhorse/Internal/Runtime/Heartbeat.cs`, `lead` and `keepsConnection` in
`go/heartbeat_connection.go`, `HeartbeatRoundExpiredCleanly` in `typescript/core/src/heartbeat-connection.ts`, and `Holding::settle` in `rust/src/worker/heartbeat.rs`.
[Pool renewal](architecture/lifecycle.md#pool-renewal) states the connection of each SDK.

## Late heartbeat renewals

A late renewal is a renewal that PostgreSQL accepts when the local lease window before it has less
than one heartbeat interval left. It is the early sign that a starved worker can lose a lease while
its task still runs. Every SDK reports it with the same names and the same rule
([Telemetry: Late heartbeat renewals](architecture/telemetry.md#late-heartbeat-renewals)):

- The threshold is the heartbeat interval of the worker that holds the lease.
- The worker compares the end of the local lease window with the arrival of the answer. It reads
  both times from its monotonic clock, before it renews a window of the answer.
- For each heartbeat round with a late renewal, each worker writes one warning,
  `workhorse.worker.heartbeat_late`. The record carries `workhorse.worker.id`,
  `workhorse.task.count`, `workhorse.heartbeat.margin_ms`, and `workhorse.heartbeat.interval_ms`.
  The margin is the smallest remaining time in whole milliseconds, rounded down and at least 0.
- The worker adds the count of the late renewals to the counter
  `workhorse.worker.heartbeat.late_renewal`, with the unit `{renewal}` and no attributes.

No SDK needs a new record of the lease. Each SDK already keeps the end of the local lease window for
its lease watchdog and its busy retry:

| SDK        | End of the local lease window                                                   | Clock                  |
| ---------- | ------------------------------------------------------------------------------- | ---------------------- |
| TypeScript | `leaseEndsAt()` of the heartbeat lease, from `TaskAttempt.leaseWindowEndsAt`    | `monotonicNow()`       |
| Python     | `lease_ends_at()` of `_HeartbeatMember`, from `lease_deadline()` of the attempt | `time.monotonic()`     |
| Go         | `heartbeatMember.leaseEnd`, or the later `acceptedUntil` of the heartbeat loop  | monotonic `time.Time`  |
| Rust       | `Member::lease_ends_at`                                                         | `tokio::time::Instant` |
| Ruby       | `lease_ends_at` of `Heartbeat::Member`, from `lease_deadline` of the ownership  | `CLOCK_MONOTONIC`      |
| JVM        | `Heartbeat.Member.leaseEndsAt()`, from `Ownership.leaseDeadline()`              | `System.nanoTime()`    |
| .NET       | `Heartbeat.IMember.LeaseEndsAt`, from `Ownership.LeaseDeadline`                 | `Monotonic.Now()`      |

The Go attempt applies an accepted renewal on its own goroutine, so `leaseEnd` can lag behind the
answer. Thus the Go heartbeat loop keeps the end that it granted last in `acceptedUntil`, and uses
the later of the two ends. The .NET worker sends one transaction for each batch of one worker. Thus
it reads the arrival time once for each batch, and the other workers read it once for each round.
These are not differences in the result: each SDK measures the window that its watchdog uses.

The TypeScript, Python, Ruby, JVM, and .NET workers apply the accepted renewals of a round before
they write the warning. The Go and Rust heartbeat loops send each renewal to its attempt, which
applies it on its own goroutine or task, so the warning can come first. The Go and Rust attempts
judge each renewal by the arrival time of its answer, not by the time when they read it. Thus a slow
log handler or a delayed attempt does not refuse a renewal that arrived inside its window. This is
not a difference in the result.

## Active Job reachability

The Ruby column above records the native SDK. A Rails application can also reach Workhorse through
Active Job, and that path cannot express everything the native SDK can. This table records which
capabilities an Active Job job reaches, by the job format ADR 0075 defines. A default job carries
Active Job's own serialization under the `active_job` task type. A typed job declares a task type
and carries one JSON `Hash`, so any SDK can enqueue or handle it.

- **Native only.** Active Job has no vocabulary for the capability. A caller reaches it through the
  native Ruby SDK.
- **Payload only.** The typed job's payload is the task's payload, so a payload contract applies.
  A result contract does not, because the adapter stores no result for either format. The worker
  does not check the result of an adapter handler, so a result contract of the task type never
  fails the task, and `perform` runs one time for each attempt. A native Ruby handler keeps its
  result check.

<!-- BEGIN GENERATED PARITY ACTIVE JOB -->

| Capability                                   | Default job | Typed job               |
| -------------------------------------------- | ----------- | ----------------------- |
| Transactional enqueue in a caller-owned tx   | Supported   | Supported               |
| Atomic batch enqueue                         | Supported   | Supported               |
| Delayed enqueue (`runAt` / `run_at`)         | Supported   | Supported               |
| Priority                                     | Supported   | Supported               |
| Tags and max attempts                        | Supported   | Supported               |
| Concurrency keys                             | Supported   | Supported               |
| Enqueue trace-context propagation            | Supported   | Supported               |
| Claiming and handler execution               | Supported   | Supported               |
| Bounded worker concurrency                   | Supported   | Supported               |
| Heartbeats, lease recovery, fenced ownership | Supported   | Supported               |
| Graceful stop and signal drain               | Supported   | Supported               |
| Payload and result contracts                 | Native only | Payload only, Supported |
| Persisted retry policies                     | Native only | Native only             |
| Absolute deadlines and execution timeouts    | Native only | Native only             |
| Enqueue idempotency                          | Native only | Native only             |
| Keyed debounce                               | Native only | Native only             |
| Keyed throttle                               | Native only | Native only             |
| Task groups with completion callbacks        | Supported   | Supported               |
| Task dependencies with terminal policies     | Native only | Native only             |
| Recurring schedule definition sync           | Native only | Native only             |
| Cooperative cancellation delivery            | Native only | Native only             |
| Register compensation before an operation    | Native only | Native only             |
| Retry a checkpoint across claims             | Native only | Native only             |
| Publish state and acknowledge updates        | Native only | Native only             |
| Durable checkpoints (handler context)        | Native only | Native only             |
| Checkpoint permits                           | Native only | Native only             |
| Durable timers (`sleep` / `sleepUntil`)      | Native only | Native only             |
| Signal and human-decision waits              | Native only | Native only             |
| Durable signal inbox                         | Native only | Native only             |
| Linked child fan-out and result join         | Native only | Native only             |
| Sequential named child joins                 | Native only | Native only             |
| Bounded continuation with explicit input     | Native only | Native only             |
| Shared cooldown for a named budget           | Native only | Native only             |
| Latest-value progress reporting              | Native only | Native only             |
| Batch handler delivery                       | Native only | Native only             |

<!-- END GENERATED PARITY ACTIVE JOB -->

Durable execution stays native-only for both formats. Checkpoints, timers, waits, child fan-out,
progress, and batch delivery need a handler context, and `perform` never receives one. An Active
Job cell can be Supported only while the native Ruby cell for the same capability is Supported.

## Worker runtime defaults

A capability row answers whether a language can do something. It says nothing about what that
language does when the caller configures nothing, and that is the behavior an operator actually
runs. Seven runtimes can agree on every row above and still drain, poll, and retry differently out
of the box.

The table below is the whole list. A default differs only where the host language forces it, which
[ADR 0072](decisions/0072-converge-the-worker-runtime-defaults.md) records as the rule. Two rows
differ today, and the reasons follow the table.

<!-- BEGIN GENERATED PARITY DEFAULTS -->

| Setting                                           | TypeScript                                                | Python                                                    | Go                                                        | Rust                                                      | Ruby                                                      | JVM                                                       | .NET                                                      |
| ------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------- |
| Worker concurrency                                | 1                                                         | 1                                                         | 1                                                         | 1                                                         | 1                                                         | 1                                                         | 1                                                         |
| Lease duration                                    | 30,000 ms                                                 | 30,000 ms                                                 | 30,000 ms                                                 | 30,000 ms                                                 | 30,000 ms                                                 | 30,000 ms                                                 | 30,000 ms                                                 |
| Heartbeat interval                                | max(100 ms, lease duration / 3)                           | max(100 ms, lease duration / 3)                           | max(100 ms, lease duration / 3)                           | max(100 ms, lease duration / 3)                           | max(100 ms, lease duration / 3)                           | max(100 ms, lease duration / 3)                           | max(100 ms, lease duration / 3)                           |
| Claim poll interval (subscription live)           | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  |
| Claim poll interval (polling only)                | 250 ms                                                    | 250 ms                                                    | 250 ms                                                    | 250 ms                                                    | 250 ms                                                    | 250 ms                                                    | 250 ms                                                    |
| Empty-claim backoff ceiling                       | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  |
| Maintenance tick interval                         | 1,000 ms                                                  | 1,000 ms                                                  | 1,000 ms                                                  | 1,000 ms                                                  | 1,000 ms                                                  | 1,000 ms                                                  | 1,000 ms                                                  |
| Maintenance routine offer interval                | 60,000 ms                                                 | 60,000 ms                                                 | 60,000 ms                                                 | 60,000 ms                                                 | 60,000 ms                                                 | 60,000 ms                                                 | 60,000 ms                                                 |
| Worker registry interval                          | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  | 5,000 ms                                                  |
| Schedule catch-up limit                           | 100                                                       | 100                                                       | 100                                                       | 100                                                       | 100                                                       | 100                                                       | 100                                                       |
| Dispatch cohorts                                  | 1 below concurrency 8, else concurrency / 8 within 2 to 8 | 1 below concurrency 8, else concurrency / 8 within 2 to 8 | 1 below concurrency 8, else concurrency / 8 within 2 to 8 | 1 below concurrency 8, else concurrency / 8 within 2 to 8 | 1 below concurrency 8, else concurrency / 8 within 2 to 8 | 1 below concurrency 8, else concurrency / 8 within 2 to 8 | 1 below concurrency 8, else concurrency / 8 within 2 to 8 |
| Shutdown grace, then                              | 25,000 ms, cancel, then exit the process                  | 25,000 ms, cancel, then exit the process                  | 25,000 ms, cancel, then abandon the handlers              | 25,000 ms, cancel, then abandon the handlers              | 25,000 ms, cancel, then abandon the handlers              | 25,000 ms, cancel, then abandon the handlers              | 25,000 ms, cancel, then abandon the handlers              |
| Handler retry delay override                      | `retryDelayMs`, unset                                     | `retry_delay_ms`, unset                                   | `RetryDelay`, unset                                       | `retry_delay`, unset                                      | `retry_delay`, unset                                      | `retryDelay`, unset                                       | `RetryDelay`, unset                                       |
| Handler retry delay override range                | 0 to 2,147,483,647 ms, refused outside                    | 0 to 2,147,483,647 ms, refused outside                    | 0 to 2,147,483,647 ms, refused outside                    | 0 to 2,147,483,647 ms, refused outside                    | 0 to 2,147,483,647 ms, refused outside                    | 0 to 2,147,483,647 ms, refused outside                    | 0 to 2,147,483,647 ms, refused outside                    |
| Enqueue execution timeout                         | Unset or 0 is none; else 1 to 31,536,000,000 ms           | Unset or 0 is none; else 1 to 31,536,000,000 ms           | Unset or 0 is none; else 1 to 31,536,000,000 ms           | Unset or 0 is none; else 1 to 31,536,000,000 ms           | Unset or 0 is none; else 1 to 31,536,000,000 ms           | Unset or 0 is none; else 1 to 31,536,000,000 ms           | Unset or 0 is none; else 1 to 31,536,000,000 ms           |
| Enqueue max attempts                              | 0 is 25; else 1 to 100, refused outside                   | 0 is 25; else 1 to 100, refused outside                   | 0 is 25; else 1 to 100, refused outside                   | 0 is 25; else 1 to 100, refused outside                   | 0 is 25; else 1 to 100, refused outside                   | 0 is 25; else 1 to 100, refused outside                   | 0 is 25; else 1 to 100, refused outside                   |
| Enqueue idempotency TTL                           | 0 is 86,400,000 ms; else 1 to 31,536,000,000 ms           | 0 is 86,400,000 ms; else 1 to 31,536,000,000 ms           | 0 is 86,400,000 ms; else 1 to 31,536,000,000 ms           | 0 is 86,400,000 ms; else 1 to 31,536,000,000 ms           | 0 is 86,400,000 ms; else 1 to 31,536,000,000 ms           | 0 is 86,400,000 ms; else 1 to 31,536,000,000 ms           | 0 is 86,400,000 ms; else 1 to 31,536,000,000 ms           |
| Queue of a handler task group add without a queue | The queue of the member task                              | The queue of the member task                              | The queue of the member task                              | The queue of the member task                              | The queue of the member task                              | The queue of the member task                              | The queue of the member task                              |
| Queue of a child task request without a queue     | The queue of the parent task                              | The queue of the parent task                              | The queue of the parent task                              | The queue of the parent task                              | The queue of the parent task                              | The queue of the parent task                              | The queue of the parent task                              |

<!-- END GENERATED PARITY DEFAULTS -->

Seven rows carry a condition the setting name alone cannot.

- **Claim poll interval.** A worker claims on one of two schedules. While its `LISTEN` subscription
  is live, a notification wakes it, so polling is only a fallback and the worker waits the ceiling
  between empty claims. A worker without a live subscription starts at 250 ms and doubles toward
  that same ceiling. That includes a worker that cannot subscribe, because a connection pooler
  forbids `LISTEN` or the caller asked for polling only. It also includes a worker whose listener
  has not run `LISTEN` yet, or reconnects after a lost connection. All seven read the subscription
  state before each wait. A lost subscription wakes the worker, and the backoff then restarts at
  250 ms, because the empty claims of the live period do not count. The `subscription-recovery`
  runtime fixture checks these rules.
- **Dispatch cohorts.** A worker splits its slots into cohorts so fused fast-tier completions do
  not run in lockstep. The quotient rounds up, and a worker that knows its pool size caps the
  default at the connections left after its listener and heartbeat connection. A worker that
  only polls reserves no listener connection. Every worker reserves the heartbeat connection. A JVM `DataSource` reports no size, so the JVM worker caps the default only
  at a declared `poolMaxSize`. A .NET `NpgsqlDataSource` reports its `Max Pool Size` when pooling
  is on, so the .NET worker caps the default only on a pooled data source. An explicit cohort count
  is never capped.
- **Maintenance routine offer interval.** All seven use a default tick interval of 1,000 ms.
  [Maintenance timing](#maintenance-timing) describes when a pass can start early or late.
  The slower retention routines keep their own minute, because PostgreSQL owns
  the global due decision and a faster offer only adds rejected calls. All seven bind the text
  `now` as the maintenance time, so the database clock sets due times and retention cutoffs. The
  Python asyncpg driver reads `database_time` first, which adds one round trip to each routine
  pass.
- **Handler retry delay override range.** `fail_v1` takes the delay as a PostgreSQL `integer`, so
  the range is 0 through 2,147,483,647 ms. Zero retries at once. TypeScript and Python take integer
  milliseconds and refuse any other number. Go, Rust, Ruby, the JVM, and .NET take a duration and
  round it to the nearest millisecond, half up. Then they check the range. Each SDK refuses a
  negative value, also one that rounds to 0, and no SDK clamps. A fixed value is refused at
  construction. A callback result is refused before `fail_v1`, as
  [ADR 0111](decisions/0111-define-one-retry-delay-override-range.md) records.
- **Enqueue execution timeout.** An omitted timeout and an explicit 0 both mean no timeout. The SDK
  then sends no value to PostgreSQL. A Go caller cannot tell 0 from an omitted value, so all seven
  SDKs read 0 as Go does. TypeScript, Python, Go, and Rust take integer milliseconds, and
  PostgreSQL refuses a fraction or a value outside 1 through 31,536,000,000 ms. Ruby, the JVM, and
  .NET take a duration and round it to the nearest millisecond, half up. They refuse a nonzero
  value that rounds to 0 ms, so a value below the precision cannot remove the timeout, as
  [ADR 0114](decisions/0114-read-a-zero-execution-timeout-as-no-timeout.md) records.
- **Enqueue max attempts.** An omitted attempt limit and an explicit 0 both give 25 attempts, for
  an enqueue, a child task, and the task of a schedule. A Go caller cannot tell 0 from an omitted
  value, so all seven SDKs read 0 as Go does. Each SDK refuses any other value outside 1 through
  100 before the statement that writes the task. A child set, a task group create, and a task
  group add check the options of every request before their first statement. That statement can
  be the compatibility query, a payload contract read, a membership read, or a tier read. Thus an
  option that the SDK refuses sends no statement in any SDK, also when a valid request comes first.
  PostgreSQL still checks the options that the SDK does not check.
- **Enqueue idempotency TTL.** An omitted TTL and an explicit 0 both keep the key for
  86,400,000 ms. TypeScript, Python, Go, and Rust take integer milliseconds, and PostgreSQL refuses
  a fraction or a value outside 1 through 31,536,000,000 ms. Ruby, the JVM, and .NET take a
  duration and round it to the nearest millisecond, half up. They refuse a nonzero value that
  rounds to 0 ms, so a unit mistake cannot select the default, as
  [ADR 0115](decisions/0115-read-a-zero-max-attempts-and-a-zero-idempotency-ttl-as-the-default.md)
  records.

The shutdown deadline agrees at 25,000 ms, and it sits under the 30 second termination grace a
container platform gives a process by default. What PostgreSQL sees after that deadline also
agrees. [ADR 0116](decisions/0116-give-back-a-task-at-the-end-of-the-shutdown-grace-in-every-sdk.md)
records the rule.

At the deadline, all seven SDKs cancel the handlers that still run and give them a 250 ms window to
unwind. Every SDK keeps an unwinding handler in the heartbeat round, so its lease stays alive. The
SDKs differ during the final write, as
[After the handler returns](architecture/lifecycle.md#after-the-handler-returns) describes. A
TypeScript, Python, or Go task stays in the round until that write ends. A Rust task leaves it when
its handler returns. A Ruby, JVM, or .NET task leaves it after the worker checks the result.

If a handler returns a value in the window, the worker completes the task. If it fails, the worker
releases the task through `release_owned_v1`, and the task keeps its `current_attempt`. A result
that the task cannot store, such as a result above `result_max_bytes` or a result that its result
contract refuses, also releases the task. In all seven SDKs, the shutdown cancellation decides this,
not the type of the error, as
[ADR 0117](decisions/0117-let-the-shutdown-cancellation-decide-the-settlement-in-the-unwind-window.md)
records. A failure that a handler returns before the cancellation keeps its usual settlement. A
handler panic in Go or Rust fails the attempt, so the attempt record keeps the panic. A handler
that does not return in the window holds a lease that nobody renews.
`recover_expired_telemetry_v1` then recovers its task and charges the attempt.

The other difference is what comes after the window. A TypeScript or Python worker owns a process,
so its process runner exits that process. Both runners exit with code 0 if a signal started the
shutdown and every handler stopped in the window, and with code 1 otherwise (ADR 0125). The
TypeScript runner also waits for the adapter close in that window. A completion or release write
that fails in the window makes the stop fail in all seven SDKs: the two runners exit with code 1,
and the `Worker` of the others reports the error. A Go, Rust, Ruby, JVM, or .NET
`Worker` runs inside a caller's process, and a library must not end the process of another program.
It stops renewing the leases of the handlers that still run. It returns `ErrShutdownIncomplete` in
Go or `Error::ShutdownIncomplete` in Rust. It raises `ShutdownIncompleteError` in Ruby and throws
`ShutdownIncompleteException` on the JVM and in .NET. If every handler stopped in the window and
each write succeeded, the `Worker` reports no error, so the stop is clean as in the two runners. The caller decides
whether to exit.

The queue of a handler task group add agrees. A handler can add a task to its own task group. If
the request names no queue, all seven SDKs put the task in the queue of the member task that adds it.
A worker just ran that member task, so a worker serves its queue. The queue of a child task request
agrees for the same reason. If a child task request names no queue, all seven SDKs put the child in
the queue of the parent task. [ADR
0097](decisions/0097-put-work-that-a-handler-creates-on-the-queue-of-its-task.md) records the rule.

Every SDK accepts a cancellation policy on one child or each member of either child set,
including named joins. A missing options object, empty options and an explicit false policy
are equivalent on overlap and replay. This includes TypeScript `replayHandler`. A change to or
from true conflicts. TypeScript uses `cancelWithParent` in `ChildTaskOptions` and
`NamedChildTaskOptions`. Ruby uses the `cancel_with_parent`
keyword. The other SDKs use shared enqueue options: `CancelWithParent` in Go and .NET,
`cancel_with_parent` in Python and Rust, and `cancelWithParent` on the Java builder for Java
and Kotlin. TypeScript and Python reject a non-boolean child option with `TypeError`. Ruby
uses `ArgumentError`. The other SDKs use a boolean type. All omit false from the child request.

On ordinary enqueue, true gives `TypeError` in TypeScript, `ValueError` in Python,
`ErrInvalidEnqueueOptions` in Go, an invalid option error in Rust, `IllegalArgumentException`
on the JVM and `ArgumentException` in .NET. Ruby rejects the keyword with `ArgumentError`,
even for false. The other SDKs accept false at run time. The TypeScript type exposes the
option only on child requests. Python checks the boolean type before it checks whether the
request is for a child. TypeScript reports `TypeError` for both errors. The exact error message
depends on the SDK. When several options are invalid, the SDK can report either error first.
Group members and callbacks cannot opt in. They can report the same error as an ordinary enqueue.

Only a tick delivers requests. The TypeScript `Queue.recoverExpired` call does not deliver them.
No SDK adds a log record or a span for delivery. The usual cancellation and
recovery records still apply. See [ADR 0140](decisions/0140-request-cancellation-on-selected-child-edges.md).

### Task group callback retries

All seven SDKs use the same [callback retries](architecture/task-groups.md#create-and-callbacks).
Only a tick runs them. TypeScript `Queue.recoverExpired` does not. No SDK adds a span or log record.
The failure shows the last enqueue error, not the retry schedule. The schedule and the operator
request to restart retries are available only in SQL.

### Named budget costs

All seven SDKs can set the [cost of a named budget](architecture/data-model.md#naming-a-budget-on-a-task)
at enqueue. An explicit cost requires a nonempty name, even for 1. Each SDK checks the name before
the cost range. The cost must be an integer from 1 through 1,000,000. The SDK omits a cost of 1.

| SDK             | Option                        | Local error for a missing name or an invalid cost   | Database error for a cost above the burst                          |
| --------------- | ----------------------------- | --------------------------------------------------- | ------------------------------------------------------------------ |
| TypeScript      | `budgetCost?: number`         | `TypeError` for the name, `RangeError` for the cost | `DatabaseError` with `pg`                                          |
| Python          | `budget_cost: int \| None`    | `ValueError`                                        | `psycopg.errors.RaiseException` or `asyncpg.exceptions.RaiseError` |
| Go              | `BudgetCost *int`             | Wraps `ErrInvalidEnqueueOptions`                    | `*pgconn.PgError` with pgx                                         |
| Rust            | `budget_cost: Option<i32>`    | `Error::InvalidArgument`                            | `Error::Postgres` with tokio-postgres, `Error::Database` with SQLx |
| Ruby            | `budget_cost:`                | `ArgumentError`                                     | `Stablemates::Workhorse::DatabaseError` with a `PG::Error` cause   |
| Java and Kotlin | `Builder.budgetCost(Integer)` | `IllegalArgumentException`                          | `DatabaseException` with an `SQLException` cause                   |
| .NET            | `BudgetCost` (`int?`)         | `ArgumentException`                                 | `DatabaseException` with an inner `PostgresException`              |

TypeScript treats `undefined` as omission. It rejects `null` for a new cost, even with a name.
Python accepts `int` but not `bool`. Ruby requires `Integer`. Neither accepts a float such as
`2.0`. Python `None` and Ruby `nil` omit the cost. The other SDKs also
omit their native absent value.

For a task budget, Ruby, Java, Kotlin and .NET check the 256-byte UTF-8 limit locally. TypeScript,
Python, Go and Rust leave that limit to PostgreSQL, with or without a cost. Without a cost, Go,
Rust, Ruby, Java, Kotlin and .NET treat an empty name as absent. TypeScript and Python send the
empty name to PostgreSQL, which rejects it.

PostgreSQL checks replay before it checks the current burst. An exact replay can therefore succeed
after a burst reduction. For new work above the burst, PostgreSQL raises SQLSTATE `P0001` with
`budgetCost exceeds the configured budget burst`. Other errors also use `P0001`. The policy can
change after local validation, so the SDK keeps its database error instead of adding a cost error.
The table names the usual drivers and wrappers. Other adapters can return different errors.
Redrive copies the budget name and cost. Both a dry run and execution check the current burst
only for new copies on the page, after the request conflict and task type checks. A cost above
the burst gives the same database error, not a name size error. An exact replay skips this check.
See [ADR 0136](decisions/0136-charge-the-full-cost-of-a-named-budget-at-claim.md).

The TypeScript checkpoint fork preview and execution keep the same database error above the
burst. They return `unsupported_history` for an oversized task type before the burst check.
An exact replay skips both checks. See [ADR 0145](decisions/0145-fork-from-one-verified-checkpoint.md).

Only TypeScript reports `waitingForTokens` and `aboveBurst` as typed fields in `Queue.budgetStatuses`
and `Queue.health()`. Its `budget_status_v2` read includes token waits and costs above the burst in
`blockedReady` even when the budget is not saturated. The older `budget_status_v1` counts blocked
tasks only when the budget is saturated. Only the TypeScript `Admin.getTask` returns
`TaskSnapshot.budget` and `TaskSnapshot.budgetCost`.
For a task with a budget, `workhorse admin task <task-id> --json` includes both fields. The text
output omits them. In offline child replay, `replayHandler` treats an absent, null or unit stored
cost as 1. A different cost gives a replay conflict. Offline replay cannot check the live burst.

### Shared cooldown

A full-tier handler or batch member in every SDK can stop refill of a named budget. TypeScript and
Python take integer milliseconds. Go, Rust, Ruby, Java, Kotlin and C# take a duration. The call
returns the time that refill starts again, or no value for a missing budget or rate.
[Shared cooldown](architecture/data-model.md#shared-cooldown) gives the method names and limits.

Kotlin suspend handlers get an `Instant?`. Kotlin batch handlers use the Java `BatchHandlerContext`
and get an `Optional<Instant>`. Only TypeScript has `replayHandler` for offline replay. It rejects
`cooldown` with a `TypeError` because there is no live lease.

Only TypeScript derives `cooldownUntil` for the typed budget rows in `Queue.budgetStatuses()` and
`Queue.health()`. It is the time when an empty bucket starts to refill, not the time of the first
token. The other SDKs keep the SQL health fields. During a cooldown, `next_eligible_at` includes
both the wait for refill to start and the time to earn the first token. There is no separate
cooldown field in that response. PostgreSQL keeps microseconds. TypeScript `Date` values have
millisecond precision for the call result and both status fields.

Each SDK keeps its usual lease and cancellation errors. The table shows the error when PostgreSQL
returns `stale`, and the order of local checks on the full tier. If both local checks fail, the
first one determines the error. A local cancellation can stop the call before PostgreSQL sees it.

| SDK             | Error for `stale`        | First local check      | Second local check     |
| --------------- | ------------------------ | ---------------------- | ---------------------- |
| TypeScript      | `CooldownLeaseLostError` | Lease and abort signal | Arguments              |
| Python          | `StaleLeaseError`        | Arguments              | Cancellation           |
| Go              | `ErrLeaseLost`           | Arguments              | Context cancellation   |
| Rust            | `Error::LeaseLost`       | Arguments              | Lease and cancellation |
| Ruby            | `LeaseLostError`         | Arguments              | Lease and cancellation |
| Java and Kotlin | `LeaseLostException`     | Arguments              | Lease and cancellation |
| .NET            | `LeaseLostException`     | Arguments              | Lease and cancellation |

The retry delay override sends one attempt's delay to `fail_v1` in place of the persisted policy's
choice. All seven SDKs carry it and all seven leave it unset, so the persisted retry policy chooses
every delay until a caller says otherwise.

## Continuation

Each native single-task context supports [bounded continuation](architecture/lifecycle.md#bounded-continuation).
The call does not return normally on success. Pass the new payload, not a task definition.
Propagate the exit signal. The source reports `succeeded` in `workhorse.task.execution_finished`
and the handler span. No SDK starts a separate enqueue span. Catching the signal causes
`workhorse.handler.signal_swallowed`. Go and Rust also recognize a wrapped signal. The other
SDKs compare the exception itself. In Go and Rust, ignoring the returned error lets the handler
run more code. The warning does not undo that code. The Active Job and Django adapters have no continuation API.

| SDK             | Call                                                                   | Stale lease                  | Other SQL refusals              |
| --------------- | ---------------------------------------------------------------------- | ---------------------------- | ------------------------------- |
| TypeScript      | `await ctx.continueAsNew(payload)`                                     | `ContinuationLeaseLostError` | `WorkhorseError`                |
| Python          | `ctx.continue_as_new(payload)` or `await ctx.continue_as_new(payload)` | `StaleLeaseError`            | `ValueError`                    |
| Go              | `return nil, ctx.ContinueAsNew(payload)`                               | `ErrLeaseLost`               | Error with the status           |
| Rust            | `ctx.continue_as_new(&payload).await?`                                 | `Error::LeaseLost`           | Conflict or invalid input error |
| Ruby            | `ctx.continue_as_new(payload)`                                         | `LeaseLostError`             | `Error`                         |
| Java and Kotlin | `ctx.continueAsNew(payload)`                                           | `LeaseLostException`         | `IllegalArgumentException`      |
| .NET            | `await ctx.ContinueAsNewAsync(payload)`                                | `LeaseLostException`         | `InvalidOperationException`     |

The generation limit has a separate error. TypeScript, Python and Go use
`ContinuationLimitExceededError`. Rust uses `Error::LimitExceeded`, Ruby uses `LimitExceededError`,
and the JVM and .NET use `LimitExceededException`. A handler can catch this error and finish the
source. The first three errors identify the task. The others identify the operation and name.
The other refusals in the table exclude this limit. Rust uses `Error::UnexpectedStatus` for an
unknown status. A cancellation request on the runtime row gives the stale lease error if PostgreSQL
refuses the write. If the handler already knows about cancellation, its usual local cancellation check can
stop the call before the write. Batch contexts have no continuation method. TypeScript omits it
from the batch type and removes it at dispatch. The other SDKs use separate batch contexts.

An unassigned inbox signal gives `unsupported`. Each SDK uses its error in the **Other SQL refusals**
column. In Rust, `unsupported` and `too_large` give `Error::InvalidArgument`.
Receive the expected signals before continuing. A retry alone does not receive them. Assigned signals
stay on the source and do not prevent continuation. A legacy signal wait still prevents it.

All seven SDKs use the ordinary `unsupported` error for a retained child link or a queued child
cancellation, even if a purge removed the link. An uncaught error follows the usual handler
failure, log and retry rules. A terminal outcome can win before delivery. No request moves to
another generation.

A known fast tier takes precedence over payload validation. If a tier read is necessary, TypeScript
and .NET validate the payload before the read. Ruby and the JVM read the tier first, as they do
for progress. Python, Go and Rust know the tier at claim time. No SDK writes an invalid payload.
TypeScript requires the handler payload type. The other SDKs accept a JSON value or an object
their encoder can serialize. All seven SDKs reject nonfinite numbers before the write. For some
other inputs, such as a Python string with a zero byte, the driver or PostgreSQL can report the
error instead of the encoder. A cost above the current burst gives
a database error (`P0001`), as for [named budget costs](#named-budget-costs), not a status.

Finish permitted operations first. A stored permit failure stops continuation. For an overlapping
permit decision or operation, TypeScript throws `Error`, Python `RuntimeError`, Ruby `Error`,
the JVM `IllegalStateException` and .NET `InvalidOperationException`. Go returns an error and
Rust returns an invalid input error. The error text is not a contract. Rust also uses an invalid
input error after a permit decision with an unknown result. The other SDKs report the stored
failure. Local cancellation can take precedence, for example `OperationCanceledException` in .NET.
Do not rely on the order of concurrent calls, including
Kotlin coroutine calls. If the caller cancels the write before it gets a reply, the transaction
can still commit. Check the lineage or retry the same fenced call. Do not enqueue another task.

In Rust, dropping the caller's future does not cancel a continuation already in progress.
The worker waits for the reply before it can grant a checkpoint permit or settle the handler.
If the write succeeds and the handler returns without the exit signal, the worker logs
`workhorse.handler.signal_swallowed` with outcome `succeeded`.
If it cannot determine the outcome, it stops permit admission and records the failure even if
the handler returns success. The other SDKs do not guarantee this after a lost reply.

In Go, if the ownership supervisor observes cancellation of `RunOnce` during handler cleanup
after a confirmed continuation, `RunOnce` returns the cancellation error. The execution record
and handler span still report `succeeded`.

Only TypeScript also exposes the fenced `Queue.continueAsNew` write. It returns the successor
ID to a caller that manages the lease and must exclude permit work itself. This call does not
check the handler's permit state. Offline handler replay refuses continuation because
it has no live lease. All languages use SQL for lineage reads and cancellation across generations.

## Poll, interval, and shutdown boundaries

The defaults above agree, but an explicit value meets a boundary too. This section states three
boundaries: the order of the poll wait steps, the accepted maintenance and poll intervals, and what
a zero shutdown grace does. [ADR 0112](decisions/0112-define-the-poll-wait-order-and-the-worker-interval-range.md)
sets one rule for the first two. The per-SDK option tables in
[Schema and protocol](architecture/schema-and-protocol.md) own the exact ranges.

### Poll wait order

Every SDK computes the wait after an empty claim in the same order.

1. It takes the explicit poll interval, or else 5,000 ms with a live subscription and 250 ms
   without one.
2. With a live subscription, it waits that base. It does not back off, and it does not cap an
   explicit poll interval.
3. Without a live subscription, it doubles the base for each empty claim after the first and caps
   the result at 5,000 ms.
4. It applies ±10% jitter after the cap. The wait is at least 1 ms.

One step differs, because of where each SDK refreshes the registry.

| Step                                           | TypeScript | Python | Go  | Rust | Ruby | JVM | .NET |
| ---------------------------------------------- | ---------- | ------ | --- | ---- | ---- | --- | ---- |
| Wait cut to the registry interval after jitter | No         | Yes    | No  | No   | Yes  | Yes | Yes  |

The registry cut applies only while registration is on. Python, Ruby, the JVM, and .NET refresh the
registry from the dispatch loop. With the default 5,000 ms registry interval, their longest idle
wait is 5,000 ms, and in TypeScript, Go, and Rust it is about 5,500 ms.
[Operations: Polling cadence](architecture/operations.md#polling-cadence) gives the steps.

### Accepted maintenance intervals

The maintenance tick, the maintenance routine offer, and the registry refresh intervals accept
100 through 2,147,483,647 ms in all seven SDKs. `register_worker_v2` takes each one as a
PostgreSQL `integer`, and its check refuses a value below 100. Each SDK refuses another value at
construction. Go reads a zero duration as the default, because it cannot tell zero from an unset
option. Each SDK keeps its own way to turn registration off.

| SDK        | Turn off registration    |
| ---------- | ------------------------ |
| TypeScript | `registryIntervalMs: 0`  |
| Python     | `registry_interval_ms=0` |
| Go         | `DisableRegistry`        |
| Rust       | `disable_registry`       |
| Ruby       | `disable_registry: true` |
| JVM        | `disableRegistry(true)`  |
| .NET       | `DisableRegistry`        |

### Accepted poll intervals

An explicit poll interval accepts 1 through 2,147,483,647 ms in all seven SDKs. The upper limit is
the PostgreSQL `integer` maximum, so the worker can write the value to `worker_registry.poll_ms`.
Each SDK refuses another value at construction, and an unset option keeps the default. Go reads a zero `PollInterval` as the default, because it cannot
tell zero from an unset option. The other six SDKs refuse zero.

| SDK        | Option                         | Zero                | Value that is not a whole millisecond |
| ---------- | ------------------------------ | ------------------- | ------------------------------------- |
| TypeScript | `pollMs`                       | Refused             | Refused                               |
| Python     | `poll_ms`                      | Refused             | Refused                               |
| Go         | `WorkerOptions.PollInterval`   | Selects the default | Refused                               |
| Rust       | `WorkerOptions::poll_interval` | Refused             | Refused                               |
| Ruby       | `poll_interval:`               | Refused             | Rounded to the nearest millisecond    |
| JVM        | `Worker.Builder.pollInterval`  | Refused             | Rounded to the nearest millisecond    |
| .NET       | `WorkerOptions.PollInterval`   | Refused             | Rounded to the nearest millisecond    |

### Zero shutdown grace

| SDK and API                                       | Accepted range               | Zero                                                           |
| ------------------------------------------------- | ---------------------------- | -------------------------------------------------------------- |
| TypeScript `runWorkerProcess` `shutdownTimeoutMs` | 1 to 3,600,000 ms            | Refused                                                        |
| Python `run_worker_process` `shutdown_timeout_ms` | 1 to 3,600,000 ms            | Refused                                                        |
| Go `WorkerOptions.ShutdownGracePeriod`            | 1 to 86,400,000 ms, whole ms | Selects the 25,000 ms default                                  |
| Rust `WorkerOptions::shutdown_grace_period`       | 1 to 86,400,000 ms, whole ms | Refused                                                        |
| Ruby `Worker.new(shutdown_grace:)`                | 0 to 86,400 s                | No handler wait; the stop ends within the 250 ms unwind window |
| Ruby `run_worker_processes(shutdown_grace:)`      | 0 to 86,400 s                | Sends `SIGKILL` to the child processes at once                 |
| JVM `Worker.Builder.shutdownGrace`                | 0 to 1 day                   | No handler wait; the stop ends within the 250 ms unwind window |
| .NET `WorkerOptions.ShutdownGrace`                | 0 to 1 day                   | No handler wait; the stop ends within the 250 ms unwind window |

Go, Rust, Ruby, the JVM, and .NET refuse a grace above one day, 86,400,000 ms, at construction. The
TypeScript and Python process runners keep their limit of 3,600,000 ms. The TypeScript and Python
`Worker.stop()` take no grace. The Kotlin `WorkerScope.shutdownGrace` and the Spring Boot property
`workhorse.worker.shutdown-grace` pass their value to the JVM builder. Go cannot tell an unset
`time.Duration` from zero, so a zero grace is the default and not an error.
In Ruby, the JVM, and .NET, the claims in flight, the handler cancellation, and the cleanup share
that one window, so a cancelled handler can get less than 250 ms to return.

## Integer semantics

PostgreSQL stores a `jsonb` number at full precision, but the SDKs do not read one the same way.
Python decodes a JSON integer as a Python `int`, which is unbounded. Ruby decodes it through
`JSON.parse` as an `Integer`, which is also unbounded. The JVM default codec,
`JsonCodec.standard()`, decodes it as a `Long` inside the signed 64-bit range and as a `BigInteger`
outside it. The Spring Boot `JacksonJsonCodec` also keeps an integer exact. Rust's `serde_json`
holds an integer exactly within the signed and unsigned 64-bit ranges. TypeScript and Go decode it
as an IEEE-754 double, which holds integers exactly only up to 2^53 - 1.

.NET reads a value through `System.Text.Json` as the type that the caller declares. An untyped
value is a `JsonElement`, which keeps the integer text exactly at any size. A `long` holds an
integer exactly within the signed 64-bit range. A `decimal` holds an integer exactly up to 2^96 - 1
in magnitude. If the integer is outside the range of a `decimal` or of a declared integer type, the
read throws `JsonException`. A `double` rounds the integer as TypeScript and Go do, and reports no
error.

The .NET SDK does not support `BigInteger`, because `System.Text.Json` has no number converter for
it. [ADR 0107](decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md)
records that rule. If a value holds a `BigInteger` at any depth, the write throws
`ArgumentException` ([SM-1746](https://linear.app/stablemates/issue/SM-1746)). A
`JsonConverter<BigInteger>` that the caller adds to the JSON options or to a property still writes
the value.

So a payload, result, checkpoint, or progress value that carries an integer larger than
9,007,199,254,740,991 in magnitude is not portable. Enqueued from Python and handled by a Python,
Ruby, or JVM worker, it survives. A Rust worker keeps it while it fits in 64 bits. A .NET worker
keeps it in a `JsonElement`, and in a `long` while it fits in 64 bits. Enqueued from Python and
handled by a TypeScript or Go worker, it arrives rounded: the worker never sees the value the caller
sent, and never reports an error.

Workhorse does not reject such a value, because PostgreSQL accepts it and some languages read it
correctly. Send an identifier beyond that bound as a string instead. Within the bound every SDK
round-trips an integer exactly, and `typescript/core/test/json-integers.test.ts`,
`python/tests/test_json_integers.py`, and `go/json_integers_test.go` hold those languages to that.
`jvm/workhorse/src/test/java/run/workhorse/internal/JsonTest.java` holds the JVM parser to a
`BigInteger` above the 64-bit range.
`dotnet/tests/Workhorse.Tests/Internal/Json/JsonIntegersTests.cs` holds the .NET codec to the bound,
to an exact `JsonElement` and `long` beyond it, and to `JsonException` above the `long` range.

A dashboard host reads each number of a request body as `JSON.parse` reads it in the TypeScript host
([ADR 0132](decisions/0132-read-each-request-number-as-json-parse-reads-it-in-each-dashboard-host.md)).
A token with a fraction or an exponent reads as the nearest double in each field of the input. A number in a
declared `integer` or `number` field reads as its double. A number past the double range, about
1.8e308, is `BAD_REQUEST` in each field of the request body in each host. This includes free JSON, such as a signal
payload or a human decision, and a field that the procedure does not declare.

An integer token inside the double range keeps the value of the parser of each host in free JSON.
So the Python, Ruby, JVM, .NET, and Go hosts keep an integer above 2^53 exactly, and PostgreSQL
stores it. The Rust host keeps it within the 64-bit ranges and rounds a larger one to a double. The
TypeScript host rounds it to a double. The `number-reading` scenario of
`dashboard/v1/conformance.json` checks the rule in each host.

## Dashboard requests

The hosts use one [request rule](architecture/dashboard.md#request-numbers). These differences
remain after [SM-2131](https://linear.app/stablemates/issue/SM-2131).

| Difference                                                               | Hosts                                                                                                                                                                              | Reason                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An integer token above 2^53 in a payload                                 | Python, Ruby, JVM, .NET and Go keep it exact within the double range. Rust keeps signed and unsigned 64-bit integers exact. TypeScript and Rust outside those ranges can round it. | Python and Ruby use integers of arbitrary size. The JVM uses `BigInteger` for large values. .NET and Go keep the token text. Rust uses a double outside its integer ranges. TypeScript uses a double for each number. [ADR 0132](decisions/0132-read-each-request-number-as-json-parse-reads-it-in-each-dashboard-host.md) keeps the precision of each parser for free JSON. |
| `workhorse.dashboard.rpc_completed` and `workhorse.dashboard.rpc_failed` | TypeScript only                                                                                                                                                                    | The TypeScript host records each matched RPC with the OpenTelemetry Logs API. A status of 400 or more selects `rpc_failed`. The other hosts log specific failures, not each HTTP result. See [RPC logs](architecture/telemetry.md#rpc-logs).                                                                                                                                 |
| Many short float tokens                                                  | Ruby                                                                                                                                                                               | The json gem calls the reader once for each float token. In SM-2131 a 2 MiB request with about 300,000 short float tokens took about 0.55 s. The time depends on the machine. The length limit on one token does not bound the number of calls.                                                                                                                              |
| Many request objects                                                     | Ruby with json before 2.20.0                                                                                                                                                       | The host scans object keys before it parses the request. This takes more time for a body with many objects. Older versions lack the option to refuse comments. Some also lack the duplicate check or have the parser defect in CVE-2026-33210.                                                                                                                               |
| A body breaks more than one rule                                         | All hosts give 400 `BAD_REQUEST`. The error text can differ.                                                                                                                       | Each parser reports the first error it finds. For example, a parser can read a number past the double range before it checks the key for a duplicate.                                                                                                                                                                                                                        |
| Maximum nesting depth                                                    | Ruby: 100. Python and Rust: 128. Go, JVM and .NET: 256. TypeScript has no separate depth limit.                                                                                    | Each host keeps its parser or host limit. Python, Go and the JVM name the depth in the error. Ruby, Rust and .NET use the malformed request error text.                                                                                                                                                                                                                      |
| Invalid UTF-8                                                            | TypeScript and Go replace invalid bytes. Ruby can accept them. Python, Rust, .NET and the JVM refuse them.                                                                         | The hosts use the text decoder of each runtime. The JVM names UTF-8 in the error. The other hosts that refuse the body use the malformed request error text.                                                                                                                                                                                                                 |
| An escape for a lone surrogate                                           | TypeScript and Python can accept it. Go replaces it. Rust, the JVM, .NET and Ruby with json 3 refuse it. Older Ruby parsers can accept a lone low surrogate.                       | The hosts keep the Unicode rules of their JSON parsers.                                                                                                                                                                                                                                                                                                                      |
| A UTF-8 byte order mark or UTF-16 input                                  | TypeScript and Python accept a UTF-8 byte order mark. Python also accepts UTF-16. The others expect UTF-8 without a byte order mark.                                               | Python detects the encoding of input bytes. The TypeScript decoder removes the byte order mark.                                                                                                                                                                                                                                                                              |
| A request envelope that is not an object                                 | TypeScript can report an input validation error. The other six hosts require an object before input validation.                                                                    | The TypeScript host uses the oRPC codec to extract the input. The others check the envelope themselves.                                                                                                                                                                                                                                                                      |
| Original delivery on a signal conflict error                             | TypeScript and .NET queues only                                                                                                                                                    | These two hosts call the queue and get the delivery from its exception. The other five hosts read the SQL result directly. All seven hosts return the same delivery.                                                                                                                                                                                                         |
| A repeated human wait key with a different result                        | TypeScript and .NET can give 500. The other hosts give 200 with `conflict`.                                                                                                        | The first two hosts use queue methods that throw exceptions. The other five return the SQL status. The rule for `signalTask` does not change `completeHumanWait`.                                                                                                                                                                                                            |

**Earlier TypeScript core versions.** With `@stablemates/workhorse` 1.0.x through 1.3.x, the
TypeScript dashboard returns HTTP 500 for a signal conflict. These versions do not supply the
original delivery on the error. The host checks the minimum schema version of the installed core.
Migrate the database with the dashboard release before you deploy it.

**Claim budget in task detail.** If a task names a claim budget, all hosts return its name and
cost in `claimBudget`. Only a `ready` task includes `claimBudget.current`. Schema 124 introduced
`claimBudget`. TypeScript and Python mark both fields as optional. In Go, use
`DashboardTaskDetailWithClaimBudget` to read them. `DashboardTaskDetail`, `TaskDetailOutput` and
`DashboardTaskDetailWithPermit` keep their fields so that existing positional literals still compile.
The Rust, Ruby, JVM and .NET hosts return the raw JSON document from PostgreSQL without mapping
the fields to a task detail type.

**Dashboard counts.** All hosts return the same optional `countAccuracy` from PostgreSQL for
`taskCounts` and each queue. TypeScript and Python restrict each value to `estimate` or
`lowerBound`. Go uses `*string` for each value. The other hosts pass the JSON through.
See [Sidebar counts](architecture/dashboard.md#sidebar-counts).

**Task indicators.** All hosts can return optional `featureHints` on rows of `tasks` and `tasksCursor`
and on `taskDetail`. TypeScript and Python use `DashboardTaskFeatureHints`. Rust, Ruby, JVM and
.NET return the raw JSON. On the fast tier, the retained enqueue record distinguishes throttle
from idempotency. See [Task indicators](architecture/dashboard.md#task-indicators).

In Go, `DashboardTasksPageWithFeatureHints` and `DashboardTasksCursorPageWithFeatureHints` use
`DashboardTaskRowWithFeatureHints` for each row. Use `DashboardTaskDetailWithFeatureHints` for
task detail. `TasksOutput`, `TasksCursorOutput` and `TaskDetailOutput` stay unchanged and omit
the optional hints.

## Integral float text

The SDKs do not write an integral float, such as one point zero, in the same form. Python
encodes a payload or a result with `json.dumps`, which writes `1.0`. Go (`json.Marshal`) and
TypeScript (`JSON.stringify`) write `1`. PostgreSQL keeps the text of a `jsonb` number, so the
stored text is different. Thus a Python handler that reads a value that Go wrote gets the `int` 1,
not the `float` 1.0.

The two values are equal in `jsonb`, so a comparison in PostgreSQL treats them as one value. The
checkpoint input fingerprint writes each number in the ECMAScript form, so `1.0` and `1` give the
same fingerprint in each SDK. The vector `one-with-a-fraction` in
`protocol/v1/checkpoint-fingerprints.json` holds the SDKs to that. Thus a replay sees no input
conflict. Only a handler that tests the type of a number, or that compares JSON text, can see the
difference.

When you [verify a checkpoint input](guides/130-durable-waits.md#check-the-input-of-a-checkpoint),
use the JSON value that the worker encoded. The public JVM helper uses the default codec even if
the worker uses a custom codec. The .NET helper accepts the worker's `JsonSerializerOptions`.

Linear owns the SDK roadmap, sequencing, blockers, and completion state in the `stablemates`
workspace, `SM` team, and `workhorse` project. This document changes only
when repository tests prove a capability has shipped or been withdrawn.

## Values that JSON cannot store as given

Each SDK encodes a payload as JSON before it sends the enqueue statement. Some values of a language
have no JSON form that reads back as the same value. If the encoder changed such a value with no
error, the stored payload would differ from the value of the caller.

- **TypeScript** refuses a `NaN` or infinite number, a `Map`, and a `Set` at any depth, before any
  statement, also before the compatibility query of a new `Queue` and a contract read. Thus no task
  with a changed value is stored. The rule applies to a payload, a task group callback, a schedule
  payload, a handler result, a child payload, a signal payload, a human-wait value, a checkpoint
  value, a progress value, a retry policy, a contract definition, and a policy definition. Each call encodes its value
  one time and sends that text, so a `toJSON` method runs one time for each call. A contract
  validates the value of that text. The `TypeError` names the
  path of the value, such as `$.items[2]`. It also names the task type, or the task ID for a signal
  payload and a human-wait result, because their sender does not read the task type.
  `JSON.stringify` writes a `Map` or a `Set` as `{}` and a non-finite number as `null`, so before
  this rule the stored value was different. An `undefined` property of an object is left out, and
  an `undefined` member of an array becomes `null`, as `JSON.stringify` does. A handler or a
  checkpoint operation that returns `undefined` stores `null`, as the other SDKs do for their "no
  value"
  ([ADR 0119](decisions/0119-store-null-when-a-typescript-handler-or-checkpoint-returns-no-value.md)).
- **Python** refuses an enqueue value that has a key that is not a `str`, or a `NaN` or infinite
  `float`, before any statement, also before the compatibility query of a new client. The
  `ValueError` names the task type and the path of the
  value. Before this rule, `json.dumps` turned such a key into a string, so two keys could become
  one key and `jsonb` kept only the last. It wrote a non-finite number as a bare token, and
  PostgreSQL then refused the statement and aborted the transaction of the caller.
- **Go** encodes a string with `encoding/json`, which replaces each byte sequence that is not valid
  UTF-8 with U+FFFD. Workhorse does not refuse such a string. Send binary data as base64 text.

`typescript/core/test/stored-json-values.test.ts` and
`python/tests/test_enqueue.py::test_refuses_a_payload_that_json_cannot_store_before_the_enqueue`
hold TypeScript and Python to this rule.

## Name size limits

PostgreSQL refuses a task type and a queue name of more than 256 UTF-8 bytes at each write
([ADR 0133](decisions/0133-limit-task-types-and-worker-queue-names-to-256-bytes-on-write.md)). Each
SDK refuses such a name first, before any statement, with one typed error: `NameSizeLimitError` in
TypeScript, Python, and Ruby, `*NameSizeLimitError` in Go, `Error::NameSizeLimit` in Rust, and
`NameSizeLimitException` in the JVM and .NET SDKs. The Python error is also a `ValueError`.

An optional worker name has the same limit. Each SDK checks for an empty string, invalid Unicode
and U+0000 before the size check. A longer name gives the typed error with kind `worker name`.
This limit does not apply to an existing worker ID.

For an invalid name other than a size error, the SDK uses its argument error: `TypeError` in
TypeScript, `ValueError` in Python, `error` in Go, `Error::InvalidArgument` in Rust, `ArgumentError`
in Ruby, `IllegalArgumentException` on the JVM and `ArgumentException` in .NET. A Rust `String`
already contains valid UTF-8.

For a redrive, PostgreSQL checks the stored type after the replay check. From schema version 118,
the error identifies the source task. TypeScript, Python, Ruby, the JVM, and .NET use the name
size error with `sourceTaskId`, `source_task_id`, `source_task_id`, `sourceTaskId()`, and
`SourceTaskId`, respectively. Go returns `*RedriveNameSizeLimitError` with `SourceTaskID` and
wraps `*NameSizeLimitError`. Rust returns `Error::RedriveNameSizeLimit` with `source_task_id`.
Go keeps the original struct unchanged. Use `errors.As` to match the wrapped error. A direct type
assertion to `*NameSizeLimitError` does not match the wrapper. In Rust, match the new variant
separately. It always means a task type, so it has no `kind` field.
The source ID is a string in TypeScript, Python, Ruby, and Go. Rust and the JVM use a UUID, and
.NET uses a nullable `Guid`. The Python error remains a `ValueError`. All seven hosts answer
400 `BAD_REQUEST` with the same [redrive error text](architecture/dashboard.md#redrive-controllers).
With `@stablemates/workhorse` 1.0.x through 1.3.x, the TypeScript dashboard instead returns HTTP 500.
These versions pass the database error to the controller without a typed source ID.

No SDK checks the task type of a child task first, so the replay of a parent that started before
the upgrade still gets its stored child. PostgreSQL refuses a new child with a longer task type.

These differences remain:

- The default queue of a client is the queue of a request that names no queue. TypeScript, Ruby,
  the JVM, and .NET refuse a longer default queue when the application creates the client or its
  options. Python, Go, and Rust refuse it at the first enqueue or schedule call that uses it,
  because their client constructors return no error. Both points come before the first statement.
- Go puts the position of the request before the error text, such as `enqueue request 2: ` or
  `schedule definition 1: `. `errors.As` still finds `*NameSizeLimitError`. The other SDKs give the
  error text alone.
- If both the task type and the queue name of one request are too long, .NET and the single
  `enqueue` of TypeScript report the queue name. The other SDKs, and `enqueueMany` of TypeScript,
  report the task type.
- The JVM and Rust check the names of a whole batch before its other checks. So for a batch with a
  bad priority in request 1 and a long task type in request 2, the JVM and Rust report the name, and
  the other SDKs report the priority.
- A string that is not valid Unicode counts differently. Go counts each invalid byte as U+FFFD,
  three bytes, as `encoding/json` sends it. TypeScript and Python count a lone surrogate as three
  bytes, and the JVM counts it as one byte. .NET refuses a lone surrogate with `ArgumentException`
  before it counts the bytes. PostgreSQL or the JSON encoder refuses or replaces
  such a value, so no SDK sends a name that PostgreSQL then stores past the limit.

The tests `name-size-limits` (TypeScript), `test_name_size_limits.py` (Python),
`name_size_limits_internal_test.go` (Go), `name_size_limits.rs` (Rust), `name_size_limits_spec.rb`
(Ruby), `NameSizeLimitTest` (JVM), and `NameSizeLimitTests` (.NET) hold each SDK to this rule.

## Product operator capability

PostgreSQL implements every operator read and control. The standalone or embedded dashboard and
the `workhorse` CLI expose the subsets shown below against any database, whatever language
enqueued the work. That product capability does not vary by worker language.

The [checkpoint fork](decisions/0145-fork-from-one-verified-checkpoint.md) is outside this table.
PostgreSQL and the TypeScript operator client support it. The dashboard and CLI have no fork action.

Every Planned cell below must be Supported before 1.0.0
(WH-581). Adding a command or a procedure later
would not break anything, so this is not a compatibility requirement; it is the point at which an
operator surface stops being excused as beta-incomplete. An operator should not have to change
tools mid-incident because one action is only in the browser. The rule also applies to each
capability that the table gets after WH-581, so the Planned task group cell must be Supported
before 1.0.0.

<!-- BEGIN GENERATED PARITY PRODUCT -->

| Capability                                 | PostgreSQL | Dashboard | CLI       |
| ------------------------------------------ | ---------- | --------- | --------- |
| Audited task termination                   | Supported  | Absent    | Absent    |
| Task lookup, listing, and timeline         | Supported  | Supported | Supported |
| Queue health snapshot                      | Supported  | Supported | Supported |
| Cancellation requests                      | Supported  | Supported | Supported |
| Queue pause and resume                     | Supported  | Supported | Supported |
| Queue purge                                | Supported  | Supported | Supported |
| Dead-letter listing                        | Supported  | Supported | Supported |
| Redrive                                    | Supported  | Supported | Supported |
| Checkpoint, wait, and human-decision reads | Supported  | Supported | Supported |
| Durable operator worker pause              | Supported  | Supported | Supported |
| Task group listing, detail, and cancel     | Supported  | Supported | Supported |
| Statistics export                          | Supported  | Supported | Supported |

<!-- END GENERATED PARITY PRODUCT -->

The [execution tree](architecture/dashboard.md#follow-a-task-in-the-execution-tree) combines task
lookups. In the CLI, use `workhorse admin task` for each task and `workhorse admin timeline` for
retained events for single children, child sets and permits. The CLI does not draw a tree.
Its task snapshot omits the permit and the join and release fields of each link.

`workhorse health` also checks the [planner statistics of the task table](architecture/operations.md#planner-statistics-of-an-empty-task-table)
in `pg_class`. Only the CLI writes this warning to standard error. The statistics indicate a risk,
not an exceeded budget. The warning is not part of the queue health snapshot that the seven SDKs,
the TUI, and the dashboard read.

## Public SDK operator surface

The dashboard in every SDK can export [statistics and settings](architecture/dashboard.md#statistics-export).
Only TypeScript publishes the shared writer as `@stablemates/workhorse/stats-export`.
Only a TypeScript host can supply a `DashboardDurabilityProjector`. The other hosts return
`durability: null`. The [execution tree](architecture/dashboard.md#follow-a-task-in-the-execution-tree)
does not need this field.

This table records the narrower fact of which language lets application code invoke an operation
through its own public SDK.

<!-- BEGIN GENERATED PARITY OPERATOR -->

| Capability                                 | TypeScript | Python    | Go        | Rust      | Ruby      | JVM       | .NET      |
| ------------------------------------------ | ---------- | --------- | --------- | --------- | --------- | --------- | --------- |
| Audited task termination                   | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Task lookup, listing, and timeline         | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Queue health snapshot                      | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Cancellation requests                      | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Queue pause, resume, and purge             | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Queue tier and history controls            | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Queue default retry policy                 | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Dead-letter listing and redrive            | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Task group cancel                          | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Task group drift listing and repair        | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Checkpoint, wait, and human-decision reads | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Durable operator worker pause              | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |
| Embedded dashboard backend                 | Supported  | Supported | Supported | Supported | Supported | Supported | Supported |

<!-- END GENERATED PARITY OPERATOR -->

TypeScript, Go, Rust, Ruby, the JVM, and .NET expose these methods through dedicated public `Admin`
clients. Python provides synchronous `Admin` over Psycopg and `AsyncAdmin` over Psycopg or asyncpg.
Their embedded dashboards call the same clients for shared operator reads and controls. Cancellation
remains application-shaped, so every queue client exposes it with audit attribution.

The table above lists the operator operations that every SDK exposes. It is not the full TypeScript
operator surface. Only the TypeScript SDK has public methods for these operator operations:

- `Admin.runTaskNow`, which releases a future-scheduled task now.
- `Admin.previewCheckpointFork`, `Admin.forkFromCheckpoint`, and `Admin.getCheckpointForkLineage`.
  A handler version override raises `TypeError`. The SQL signature has no override.
  These are separate from redrive. Only TypeScript has public methods and typed fork refusals.
  The other six SDKs have the SQL statements but no public fork API.
  All seven SDKs use the same SQL protocol and can run the new task. No SDK adds a fork log record.
- The lineage reads `Admin.getRedriveLineage`, `Admin.getDependencyLineage`, and
  `Admin.getChildLineage`.
- The dependency drift list and repair, `Admin.listDependencyDrift` and
  `Admin.repairDependencyDrift`.
- The metric snapshots `queueMetricSnapshot` and `budgetMetricSnapshot`, on `Admin` and `Queue`.
- The schedule reads and controls `schedules`, on `Admin` and `Queue`, and `Queue.fireSchedule`.
- The status reads `Queue.rateLimitStatuses` and `Queue.budgetStatuses`.
- The retention policy methods `Queue.syncRetentionPolicy`, `overrideRetentionPolicy`,
  `revertRetentionPolicy`, `previewRetentionPolicy`, and `getRetentionPolicy`.
- The maintenance policy methods `Queue.syncMaintenancePolicy`, `overrideMaintenancePolicy`,
  `revertMaintenancePolicy`, and `getMaintenancePolicy`.
- The cold export methods `Queue.setColdExportPolicy` and `Queue.getColdExportStatus`.

`Admin` also has `getRetentionPolicy`, `previewRetentionPolicy`, and `getMaintenancePolicy` in
TypeScript only. The statement catalogue of each SDK holds the SQL of many of these operations,
for example `run_task_now_v1` and `get_retention_policy_v1`. No public method in Python, Go, Rust,
Ruby, the JVM, or .NET uses those statements. In those languages, the embedded dashboard gives some of
these operations: run now, the lineage reads, and the retention and maintenance policy controls.
For the other operations, an operator must run TypeScript code.

ADR 0059 sets the 1.0.0 parity bar, and the TypeScript-only methods are not part of it.
Amendments to [ADR 0074](decisions/0074-shape-the-rust-sdk-as-one-python-shaped-crate.md),
[ADR 0075](decisions/0075-shape-the-ruby-sdk-as-one-gem-with-an-active-job-adapter.md), and
[ADR 0103](decisions/0103-shape-the-jvm-sdk-as-a-java-core-with-kotlin-and-spring-boot-modules.md)
state this bar for the Rust, Ruby, and JVM `Admin` clients. [ADR
0107](decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md)
states it for the .NET `Admin` client.

The queue tier and history controls are in the `Admin` client of all seven SDKs.
[SM-1417](https://linear.app/stablemates/issue/SM-1417) added them to Ruby and the JVM.

The embedded dashboard backend row records which language can serve the dashboard from its own HTTP
server ([ADR 0029](decisions/0029-embeddable-dashboard-backends.md)). A cell is Supported only when
that backend passes the shared `dashboard/v1` HTTP fixtures. [ADR
0074](decisions/0074-shape-the-rust-sdk-as-one-python-shaped-crate.md) gives Rust a `tower::Service`
backend behind the `dashboard` feature. Ruby serves it as a Rack application that a Rails route or
`Rack::Builder#map` mounts. The JVM serves it as `run.workhorse.dashboard.Dashboard`, a Jakarta
Servlet filter that the host application registers. .NET serves it from `Workhorse.AspNetCore`,
whose `MapWorkhorseDashboard` maps it on an ASP.NET Core route.

## Schema tooling

This section records which SDK can install and migrate the schema without Node.js. A deployment
must run the schema step at the version of its SDK, so each team must know which tool its pipeline
needs.

[ADR 0128](decisions/0128-drive-sdk-schema-runners-from-a-pre-rendered-schema-plan.md) gives the
Python, Go, and Rust SDKs a native schema runner. Each runner sends the queries of the schema plan
that its package holds, and it needs no Node.js. The TypeScript runner keeps the only
implementation of the guards and of the SQL rendering. The native runners and their commands need
Workhorse 1.2.0 or later. With 1.1.0 and earlier, Python, Go, and Rust use the Node.js CLI.

| SDK        | Runner in the package                                              | Commands of the SDK                                             | Uses the Node.js CLI for                                  |
| ---------- | ------------------------------------------------------------------ | --------------------------------------------------------------- | --------------------------------------------------------- |
| TypeScript | `installSchema`, `migrateSchema`                                   | `workhorse schema install`, `migrate`, `contract`, `status`     | Nothing. The CLI is in `@stablemates/workhorse`.          |
| Python     | `workhorse.schema`: `install_schema`, `migrate_schema`             | `workhorse-schema install`, `workhorse-schema migrate`          | `workhorse schema status` and `workhorse schema contract` |
| Go         | `github.com/stablemates/workhorse/go/schema`: `Install`, `Migrate` | `go/cmd/workhorse-schema`: `install`, `migrate`                 | `workhorse schema status` and `workhorse schema contract` |
| Rust       | `workhorse::schema`. TLS needs the `tls` feature.                  | `workhorse-schema install`, `migrate`, behind the `cli` feature | `workhorse schema status` and `workhorse schema contract` |
| Ruby       | None                                                               | None                                                            | Each schema command                                       |
| JVM        | None                                                               | None                                                            | Each schema command                                       |
| .NET       | None                                                               | None                                                            | Each schema command                                       |

Each native command gives the report lines, the refusal sentences, and the exit codes 0, 1, and 64
of the Node.js CLI. `protocol/v1/schema-runner.json` checks the reports and the refusals of each
runner. [The connection failure output of the schema
commands](../protocol/README.md#connection-failure-output-of-the-schema-commands) states the rules
for a failed connection and the accepted differences between the commands.
[Compatibility](compatibility.md#tls-of-the-schema-commands) compares how each command reads the
TLS options of the database URL.

`workhorse schema contract` stays in the Node.js CLI. A contract step is a rare and deliberate act of
the operator, and its gate lists the live workers on each retiring protocol. A native runner stops
before a contract step and reports it. `workhorse schema status` also stays in the Node.js CLI.
Thus a Python, Go, or Rust deployment that gates on `workhorse schema status --json` still runs
Node.js for that check.

A Ruby, Java, Kotlin, or .NET deployment runs the Node.js CLI as a pipeline step, at the version
that its own SDK declares. No row above records this as Absent, because the step does not need a
runner in each language.

No component migrates the schema when it starts. No component is a singleton: the dashboard and
each worker deploy on many nodes as part of an ordinary application deploy. A component that
migrated itself would be many concurrent migrators, not one deliberate step
([ADR 0053](decisions/0053-start-migrations-at-0-1-0-and-keep-them-additive.md)). Each SDK ships
the startup check that reads the result of the step. The "Public startup schema compatibility
check" row above is Supported in each SDK. It turns a missed migration into a refused start, not a
corrupted write.

The 1.0.0 parity bar is the product table
([ADR 0059](decisions/0059-assemble-the-1-0-0-specification.md)). The dashboard and the CLI give
each operator capability against any database, whatever language enqueued the work. 1.0.0 also promises that each
language refuses to start against a schema it cannot speak. Each SDK `Admin` client covers the rows
of the public SDK operator table. 1.0.0 does not promise the TypeScript-only operator methods in
other languages. The native runners are not part of that bar, and the `workhorse` CLI and the TUI
stay in `@stablemates/workhorse`.

## Keeping this document honest

If a cell says Supported, tests in this repository must exercise that capability in that language.
The conformance fixtures under `protocol/v1/` are the intended enforcement point. The TypeScript
suite runs the SQL fixtures through `scripts/verify-sql-protocol.ts` and the runtime fixtures through
`Worker`. All seven SDKs execute `protocol/v1/contracts.json`. The Python suite runs the SQL
fixtures through `python/tests/test_protocol_conformance.py` and every runtime fixture through
`python/tests/test_worker_runtime_conformance.py`. The Rust suite runs every `protocol/v1` fixture
category through `rust/tests/protocol_conformance.rs`, and
`rust/tests/conformance/expected-unsupported.json` lists no exception. The unit tests of the crate
run the contract fixtures and the runtime fixtures that read private worker state
(`rust/tests/crate_private`). The Ruby suite runs every
`protocol/v1` fixture through `ruby/spec/conformance/protocol_conformance_spec.rb`. The JVM suite
runs every `protocol/v1` fixture through
`jvm/workhorse/src/test/java/run/workhorse/conformance/ProtocolConformanceTest.java`. The .NET suite
runs every `protocol/v1` fixture through
`dotnet/tests/Workhorse.Tests/Conformance/ProtocolConformanceTests.cs`. The Ruby, JVM, and .NET
`expected-unsupported.json` files list no exception. Each suite fails if a fixture that the file
does not list does not pass.

`scripts/generate-parity-tables.ts` renders every capability matrix from
`typescript/core/test/support/parity-capabilities.ts`. `pnpm parity:check` fails if the checked-in
document is stale. Every Supported cell must name an existing test file for that surface. The file
must match every evidence pattern. Every Absent cell must record why it is absent. Every Planned
cell must name a Linear `SM-*` issue, whose link the generator also writes.

A Rust Supported cell cites executed evidence instead of a pattern in a test file. It names either
`protocol/v1` fixtures or one test function in a file that `pnpm rust:integration` runs. The Rust
runner in `rust/tests/protocol_conformance.rs` executes every fixture, or records that the unit tests
of the crate run it. It fails on a fixture that neither passes nor appears in
`rust/tests/conformance/expected-unsupported.json`. `pnpm parity:check`
fails when a cited fixture does not exist or the list still holds it. It also fails when the cited
file is not in that script or has no test function by that name. That script requires a database,
so the named test cannot skip there.

A Ruby Supported cell follows the same rule. It names either `protocol/v1` fixtures or one example
in a `ruby/spec` file that `pnpm ruby:test` runs. The Ruby runner fails on a fixture that neither
passes nor appears on its expected-unsupported list. It also fails on a listed fixture that passes,
so a gap closes by removing its entry. `pnpm parity:check` fails when a cited fixture does not
exist or the list still holds it. It also fails when no `ruby/spec` file by that name exists or the
file has no example by that name. CI runs that suite with `WORKHORSE_REQUIRE_DATABASE=1`, so the
named example cannot skip there. The same check covers the Active Job table.

A JVM Supported cell follows the same rule. It names either `protocol/v1` fixtures or one JUnit
test method in a `jvm/workhorse/src/test/java` file that `pnpm jvm:test` runs. The JVM runner fails
on a fixture that neither passes nor appears on its expected-unsupported list. It also fails on a
listed fixture that passes, so a gap closes by removing its entry. `pnpm parity:check` fails when a
cited fixture does not exist or the list still holds it. It also fails when no test file by that
name exists or the file has no `@Test` method by that name. CI runs that suite with
`WORKHORSE_REQUIRE_DATABASE=1`, so a database test cannot skip there.

A .NET Supported cell follows the same rule. It names either `protocol/v1` fixtures or one xUnit
test method in a test project that `pnpm dotnet:test` runs. The .NET runner fails on a fixture that
neither passes nor appears on its expected-unsupported list. It also fails on a listed fixture that
passes, so a gap closes by removing its entry. `pnpm parity:check` fails when a cited fixture does
not exist or the list still holds it. It also fails when no test file by that name exists, or the
file has no `[Fact]` or `[Theory]` method by that name, or that method sets `Skip`. CI sets `CI`, so
a .NET database test cannot skip there. A cell can also name the C# implementation that its test
proves. Then `pnpm parity:check` fails when that file does not contain the named text.

That check binds the document to declared evidence, not to a proof of behaviour — no static check
can supply one. Naming a test file that never exercises the capability would satisfy it. The rule
this document states still governs: a cell says Supported because tests prove it, and generation
stops the published view from becoming another source of truth.

<!-- BEGIN GENERATED PARITY LINEAR LINKS -->
<!-- END GENERATED PARITY LINEAR LINKS -->
