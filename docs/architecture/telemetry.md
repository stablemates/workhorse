# Workhorse architecture: telemetry

This page is part of the [Workhorse architecture reference](../architecture.md). It owns
OpenTelemetry metrics, traces, logs, and baseline metrics.

A span or log record with `workhorse.worker.id` carries the generated ID, never the display name.
Neither value is a metric label. Keep historical ID and name pairs outside Workhorse. After a
crash, the observer can count both workers for 30 seconds. It then counts the old worker as
`offline` in `workhorse.worker.count` until maintenance removes the row.

## OpenTelemetry metrics

### Telemetry provider contract

`@stablemates/workhorse` has no OpenTelemetry dependency or emitted OpenTelemetry import.
`typescript/core/src/telemetry.ts` owns every instrument definition. It routes records through the
process-wide `WorkhorseTelemetryProvider`.

- Its permanent no-op provider discards records until `registerTelemetryProvider(provider)`
  installs one provider. A worker record does not go to the no-op provider: the worker writes it to
  standard output ([Standard output records](#standard-output-records)).
- Registration rejects another active provider.
- Registration returns an idempotent cleanup function that restores the no-op provider.
- Every log, span, context, and synchronous metric operation reads the current provider.
- If the provider identity changes, `lazyCounter`, `lazyHistogram`, and `lazyGauge` re-create their
  provider instrument. Thus registration can happen after core import.
- If the provider throws when it makes a counter or a histogram, or when it takes a value,
  `lazyCounter` and `lazyHistogram` discard that value ([Metric failures](#metric-failures)). A
  gauge of the metrics observer has no guard: the observer gives the error to its `onError`.

ADR 0024 records the measurement that selected this lifecycle over module-scope instrument
creation.

### OpenTelemetry adapter

`@stablemates/workhorse-otel` implements the contract. `registerOpenTelemetry()` has no import side
effect. It returns `registerTelemetryProvider()`'s cleanup function.

The adapter declares these peer dependencies:

- `@opentelemetry/api >=1.9.0 <2`
- `@opentelemetry/api-logs >=0.200.0 <0.300.0`
- `@stablemates/workhorse >=1.0.0 <2.0.0`

The adapter resolves tracer, meter, logger, context, and propagation state from those host-owned API
copies. Its synchronous metric and log wrappers read the OpenTelemetry global provider again each
time. Thus, if the host registers the SDK after the adapter registration, the SDK registration still
takes effect.

### Synchronous instruments

The counters measure SDK calls. A [continuation](lifecycle.md#bounded-continuation) settles the
source and inserts the successor inside PostgreSQL. It increments neither `workhorse.tasks.completed`
nor `workhorse.tasks.enqueued`. The SDK starts no enqueue span for the successor.

Queue and worker operations emit these synchronous instruments:

| Instrument                                 | Kind and unit           | Recording point and attributes                                                                                                                                                                                                                                            |
| ------------------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workhorse.tasks.enqueued`                 | counter, `{task}`       | One accepted `enqueue_batch_v1` member, grouped by `workhorse.queue.name` and `workhorse.task.type`. An outer caller transaction can still roll back after this statement returns. Every SDK records it.                                                                  |
| `workhorse.tasks.enqueue.outcomes`         | counter, `{request}`    | Every `enqueue_many_v1` result, grouped by `workhorse.queue.name` and bounded `workhorse.enqueue.outcome`. Outcomes are `accepted`, `replayed`, `replaced`, `non_replaceable`, and `coalesced`. An outer caller transaction can still roll back. Every SDK records it.    |
| `workhorse.tasks.claimed`                  | counter, `{task}`       | One successfully claimed task, by queue and task type. Empty claim polls emit nothing.                                                                                                                                                                                    |
| `workhorse.tasks.completed`                | counter, `{task}`       | One accepted SDK call to `complete_v1`, by queue and task type. A rejected stale completion emits nothing.                                                                                                                                                                |
| `workhorse.tasks.failed`                   | counter, `{task}`       | One `fail_v1` result, by queue, task type, and `workhorse.attempt.outcome`.                                                                                                                                                                                               |
| `workhorse.tasks.retried`                  | counter, `{task}`       | Each attempt returned to live work by failure, owned expiry, or bounded recovery, by queue and task type. Recovery rows without dimensions use `unknown` for both.                                                                                                        |
| `workhorse.tasks.cancellation`             | counter, `{request}`    | One `cancel_v1` result of `Queue.cancel` or of a dashboard cancel, by `workhorse.cancellation.status`. Every SDK records it. A task group cancel does not count its member tasks.                                                                                         |
| `workhorse.tasks.redrive`                  | counter, `{request}`    | One result of `Admin.redrive`, or one row of `Admin.redriveMany`, by `workhorse.redrive.status`. A page adds each status once, with the number of its rows. A dry run counts its rows too. Every SDK records it, also for a dashboard redrive, which calls the admin.     |
| `workhorse.handler.executions`             | counter, `{execution}`  | One worker handler activation, by queue, task type, and `workhorse.handler.outcome`. Outcomes are `succeeded`, `retry`, `failed`, `canceled`, `deadline_exceeded`, `timeout`, `lease_lost`, `released`, and `suspended`. An activation without an outcome is not counted. |
| `workhorse.handler.duration`               | histogram, `ms`         | Wall-clock duration of the same activation, with the same attributes. An activation that ends without a recorded outcome reports `unknown`. Durable wait suspension closes an activation without closing its logical attempt.                                             |
| `workhorse.handler.runtime`                | counter, `ms`           | Cumulative handler execution time by queue and task type.                                                                                                                                                                                                                 |
| `workhorse.handler.batch.size`             | histogram, `{task}`     | Tasks delivered in one `BatchHandler` invocation, by queue, task type, and bounded full/partial flag.                                                                                                                                                                     |
| `workhorse.handler.batch.linger`           | histogram, `ms`         | Time from the first member reaching its coordinator until batch dispatch, with the same attributes.                                                                                                                                                                       |
| `workhorse.claim.duration`                 | histogram, `ms`         | One claim observation, by queue and the bounded `workhorse.claim.result` values `claimed` and `empty`. An observation is a claim statement in TypeScript and a queue probe in the other SDKs ([Claim duration observations](#claim-duration-observations)).               |
| `workhorse.leases.expired`                 | counter, `{lease}`      | Leases that `recover_expired_v1` recovers. A zero-result pass emits nothing in each SDK ([Recovery counter zero values](#recovery-counter-zero-values)).                                                                                                                  |
| `workhorse.schedule.fired`                 | counter, `{occurrence}` | One occurrence that `fire_schedule_v1` or `fire_due_schedules_v2` fires with a new task ID, by schedule namespace and name.                                                                                                                                               |
| `workhorse.schedule.lag`                   | histogram, `s`          | Delay from the planned occurrence to a reading of the host clock, with the schedule attributes ([Schedule lag observations](#schedule-lag-observations)).                                                                                                                 |
| `workhorse.worker.heartbeat.failure`       | counter, `{heartbeat}`  | Every per-task `heartbeat_many_v2` status other than `accepted`, `busy` too, by `workhorse.heartbeat.status`. TypeScript also counts the answers of `Queue.heartbeatStatus` and `Queue.tryHeartbeat`.                                                                     |
| `workhorse.worker.heartbeat.round_failure` | counter, `{round}`      | One heartbeat round that failed before PostgreSQL returned a status, by the bounded `workhorse.heartbeat.failure_reason`. Every worker records it.                                                                                                                        |
| `workhorse.worker.heartbeat.late_renewal`  | counter, `{renewal}`    | One accepted renewal that found less than one heartbeat interval left in the lease window before it ([Late heartbeat renewals](#late-heartbeat-renewals)). It has no attributes. Every worker records it.                                                                 |
| `workhorse.maintenance.runs`               | counter, `{run}`        | Each maintenance result, by loop, phase, and skipped-lock flag.                                                                                                                                                                                                           |
| `workhorse.maintenance.rows`               | counter, `{row}`        | Rows affected by the same result and attributes.                                                                                                                                                                                                                          |
| `workhorse.maintenance.duration`           | histogram, `ms`         | SQL-reported duration for the same result and attributes.                                                                                                                                                                                                                 |
| `workhorse.maintenance.errors`             | counter, `{error}`      | Maintenance results whose `error` is non-null, with the same attributes.                                                                                                                                                                                                  |
| `workhorse.maintenance.drift`              | histogram, `ms`         | Delay beyond a worker maintenance loop's configured cadence, by loop ([Maintenance drift observations](#maintenance-drift-observations)).                                                                                                                                 |

Each of the seven workers gives `workhorse.maintenance.runs`, `.rows`,
`.duration`, and `.errors` the same `workhorse.maintenance.loop` label:

- `tick` for a phase that `tick_v1` returns.
- `background_routines` for a phase that `run_maintenance_v1` returns.
- `statistics_rollup` for a phase of `run_maintenance_v1` whose name starts with `stat_`, such as
  `stat_rollup` and `stat_retention`.

The `workhorse.maintenance.phase` label names the phase. Before
[SM-2112](https://linear.app/stablemates/issue/SM-2112), the Python, Ruby, JVM, and .NET workers
labeled each phase `tick`, also a phase of the background routines. The Go and Rust workers record
the maintenance metrics since [SM-2107](https://linear.app/stablemates/issue/SM-2107).

#### Recovery counter zero values

Each SDK adds to `workhorse.leases.expired` only a count above zero. A recovery that recovers no
lease adds nothing. Thus the series has no point until a recovery recovers a lease. This rule
applies to `Queue.recoverExpired` in TypeScript and to the `recover` phase of `tick` in each SDK.

Before [SM-2119](https://linear.app/stablemates/issue/SM-2119), the TypeScript
`recordRecoveryTelemetry` also added zero. A metric reader then exported a point with the value zero
before the first recovered lease, and a query that checked if the series existed gave a different
result for a TypeScript process.

#### Claim duration observations

Handler versions do not add a log field, span attribute or metric label. A task that the claim
skips has no claim or handler event. To find tasks that need a version the deployment does not
serve, use the [backlog read](../decisions/0139-route-tasks-by-handler-version.md#rollout-and-recovery).

A worker claims from each of its queues in turn. Each SDK records `workhorse.claim.duration` for a
different unit of this work. The SDKs differ as follows:

- TypeScript records one point for each claim statement that PostgreSQL answers: `claim_v1`,
  `claim_many_v2`, `claim_many_v3`, or an accepted fast claim. The point covers that statement only. The tier read
  of the worker gets no point. A fast claim that PostgreSQL rejects for a full-tier queue gets no
  point, and the `claimMany` call that follows gets its own point.
- Python, Go, Rust, Ruby, the JVM, and .NET record one point for each queue probe. The clock starts
  before the probe. Thus one point can cover the tier read, a rejected fast claim, and the full-tier
  claim.
- In these six SDKs, a probe of a fast-tier queue without a free fast slot sends no claim statement.
  It still records an `empty` point. The TypeScript worker records no point for it.
- A fused fast-tier completion claims replacement tasks in the same statement. TypeScript records
  one point for each such statement, also for a statement that requests no task. It records the
  point under the `workhorse.complete` span of the statement.
- Python, Ruby, the JVM, and .NET record a point for a fused statement only if it requests tasks.
  The four SDKs start the clock before the executor call or the wait for a connection. Thus the
  point can include the wait for a pool connection. Go and Rust record no point for a fused
  statement.

A failed claim statement records no point in any SDK. [Span and instrument
differences](../parity.md#span-and-instrument-differences) records why these units stay.

#### Schedule lag observations

`workhorse.schedule.lag` is the time from the planned occurrence to a reading of the host clock.
Each SDK reads the clock after the statement returns:

- Each worker reads the clock once after `fire_due_schedules_v2` returns, before it processes any
  row. It uses that reading for all occurrences with a new task ID. Thus the lag includes the time
  of the statement but not the time to process earlier rows.
- Each worker records zero for an occurrence after that reading. No worker records a negative lag.
- Direct calls to TypeScript `Queue.fireDueSchedules` and `Queue.fireSchedule` also record
  `workhorse.schedule.fired` and `workhorse.schedule.lag` after the statement returns.

The Go and Rust workers record the schedule metrics since
[SM-2107](https://linear.app/stablemates/issue/SM-2107).

#### Maintenance drift observations

`workhorse.maintenance.drift` shows when a worker cannot keep the cadence of a maintenance loop. A
worker has two loops. The maintenance interval sets the target cadence of `tick`. The routine poll
interval sets the target cadence of `background_routines`. The wait between passes can differ by
SDK. Each of the seven workers records the histogram in the same way:

- The worker reads the monotonic clock one time when a maintenance pass starts. It uses this reading
  for each loop of the pass.
- The worker stores a cadence marker for each loop. The marker holds the start time of a pass.
- For each loop that is due, the value is the time since the marker, minus the cadence of the loop,
  in milliseconds. A loop that runs on time records zero. An early tick records no value.
- The worker records no value for a loop until the loop has a marker. Thus the first pass of a loop
  records no value.
- The only attribute is `workhorse.maintenance.loop`, with the value `tick` or
  `background_routines`.

Each worker uses this order:

1. Only on a tick pass, the worker checks whether the background routines are due. Their drift
   includes the wait for that pass. [Maintenance timing](../parity.md#maintenance-timing) describes
   early ticks and dispatch waits that can delay a pass.
2. Before `tick_v1`, the worker records the drift of each due loop that has a marker, tick first.
3. If `tick_v1` succeeds and the routines are due, the worker stores the `background_routines`
   marker before it calls `run_maintenance_v1`.
4. After `tick_v1` and any due `run_maintenance_v1` succeed, the worker stores the `tick` marker.
   Then it calls `fire_due_schedules_v2` if it has schedule namespaces.

A failed tick statement moves neither marker. A failed routine statement moves only the routine
marker. Thus the next tick can run before the next routine offer. A failed schedule statement does
not undo either change. A phase error in a result row is not a failed statement.

If the meter fails at a drift, phase, recovery, or schedule value, each of the seven workers
discards that value, and the pass continues ([Metric failures](#metric-failures)).

#### Failed heartbeat rounds

A heartbeat round renews every lease of a worker in one request. The request can fail before
PostgreSQL answers, for example when the connection breaks or the round reaches its deadline. Such a
round gives no ownership verdict. Thus `workhorse.worker.heartbeat.failure` does not count it, and
every handler keeps running. The next regular round retries, and the lease watchdog of each attempt
still aborts it when its last accepted renewal is one full lease old.

Every worker counts each failed round once in `workhorse.worker.heartbeat.round_failure`. A round
is the unit that the heartbeat scheduler of the SDK sends:

- The TypeScript, Go, Python, and Rust workers each send their own round. In these SDKs, the rounds
  of several workers can go out in one transaction on the shared heartbeat connection. Then each
  worker counts its own round, with the same reason.
- The Ruby, JVM, and .NET workers on one pool share one dedicated heartbeat. Its round carries the
  leases of every worker on the pool, so the round counts once. The JVM counts it once for each
  distinct `WorkhorseTelemetry` among the workers of the round.

A scheduler sends at most one round at a time, so the count rate stays bounded by the heartbeat
interval and the busy retries. The counter adds no log record. Each of the seven workers writes
`workhorse.worker.heartbeat_round_failed` for a failed round, also when the counter is off. Only a
worker with a lease that the failure left without an answer gets the record
([`workhorse.worker.heartbeat_round_failed`](#warning-event-names) states the rule).

Every SDK sets `workhorse.heartbeat.failure_reason` with the same rule. The rule reads the error and
its chain of causes. The first row that matches gives the value:

| Value        | Failure                                                                                                                                                                                                                                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeout`    | The round deadline of the SDK, `statement_timeout` (`57014`), or `idle_in_transaction_session_timeout` (`25P03`)                                                                                                                                                                                                       |
| `connection` | The round did not reach PostgreSQL or lost its connection: a socket, I/O, DNS, or closed-connection error of the driver, a connect or socket timeout that the round deadline did not cause, a pool wait that ends at the pool's own limit, a SQLSTATE that starts with `08`, or a server shutdown (`57P01` to `57P03`) |
| `database`   | Any other SQLSTATE                                                                                                                                                                                                                                                                                                     |
| `other`      | A failure without a SQLSTATE, a deadline, or a connection error                                                                                                                                                                                                                                                        |

A real socket, I/O, or closed-connection error in the chain gives `connection`, also next to another
SQLSTATE. A driver wrapper type, such as a connect error type that carries a server error, gives
`connection` only when the chain has no SQLSTATE. For example, if PostgreSQL refuses the password of
a new pool connection (`28P01`), the reason is `database`, also when the driver wraps that error.

The classifier of each SDK maps its driver types to these rows:

| SDK        | Classifier                                                               | `timeout`                                                                                                                                                | `connection`                                                                                                                                                                                        |
| ---------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | `heartbeatRoundFailureReason` in `typescript/core/src/telemetry.ts`      | `HeartbeatRoundTimeoutError`                                                                                                                             | A socket or DNS error code (`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, and others), a terminated `pg` connection, or the `pg-pool` wait limit                                                       |
| Go         | `heartbeatRoundFailureReason` in `go/heartbeat_round_failure.go`         | `errHeartbeatRoundExpired`, or `context.DeadlineExceeded` after the round deadline                                                                       | `*pgconn.ConnectError`, `pgconn.ErrConnClosed`, a `net.Error`, `io.EOF`, `io.ErrUnexpectedEOF`, or `context.DeadlineExceeded` before the round deadline, such as a pgx connect timeout              |
| Python     | `heartbeat_round_failure_reason` in `python/src/workhorse/_telemetry.py` | `HeartbeatRoundExpired`                                                                                                                                  | An `OSError` (`ConnectionError`, `BrokenPipeError`, `socket.gaierror`, and a socket `TimeoutError`), a psycopg `OperationalError` without a SQLSTATE, `PoolTimeout`, or a closed asyncpg connection |
| Rust       | `heartbeat_round_failure_reason` in `rust/src/worker/heartbeat.rs`       | The deadline errors of the round                                                                                                                         | `std::io::Error`, a closed `tokio_postgres::Error`, `PoolError::Closed`, or any `PoolError::Timeout`                                                                                                |
| Ruby       | `Telemetry.heartbeat_round_failure_reason`                               | `Worker::Heartbeat::RoundTimeout` or `RoundExpired`                                                                                                      | `PG::ConnectionBad`, `PG::UnableToSend`, `IOError`, `SystemCallError`, `SocketError`, or a pool error of `connection_pool`, Sequel, or Active Record that gives no connection                       |
| JVM        | `Heartbeat.roundFailureReason`                                           | `RoundExpired`, `RoundDeadline`, or a driver `SQLTimeoutException`, `SocketTimeoutException`, or `TimeoutException` at the deadline of a dedicated round | An `IOException`, `SQLNonTransientConnectionException`, `SQLTransientConnectionException`, or a driver timeout before the deadline                                                                  |
| .NET       | `WorkerTelemetry.HeartbeatRoundFailureReason`                            | `RoundLostException`, `RoundExpiredException`, `RoundDeadlineException`, or a `TimeoutException` at the deadline of a dedicated round                    | `SocketException`, `IOException`, a transient `NpgsqlException` that is not a `PostgresException`, or another `TimeoutException`, such as a pool wait                                               |

A socket timeout counts as `timeout` only when the round deadline causes it. The Go worker gives pgx
a context with the round deadline, and pgx then reports `context.DeadlineExceeded`. The worker
counts that error as `timeout` only after the round deadline, because a pgx connect timeout reports
the same error. The JVM worker
sets the network timeout of the dedicated heartbeat connection to the round deadline, so a driver
timeout after that deadline is `timeout`. A JDBC login timeout before the deadline is `connection`. The .NET worker does the same for a
`TimeoutException`. A dial timeout or a driver socket timeout
before the deadline is `connection`. The Python worker
converts each of its own deadline waits to `HeartbeatRoundExpired`. Thus a plain `TimeoutError` there
is a socket failure, and it counts as `connection`, as `ETIMEDOUT` does in TypeScript.

A round that reaches its deadline before it sends a statement counts as `timeout`. A round that ends
before its heartbeat statement only because it got a new heartbeat connection does not count. It
sent nothing, and a full round runs on the new connection at once.

The Python classifier also reads `__context__` and the members of an `ExceptionGroup`. The JVM
classifier also reads suppressed exceptions and `SQLException.getNextException`. The .NET classifier
also reads the members of an `AggregateException`. On the shared heartbeat connection of the Rust
worker, the worker that sends the statement classifies the error once. Each worker that joined the
statement gets the same reason.

Each lifecycle event reaches exactly one instrument. `workhorse.handler.executions` counts a handler
activation, and `workhorse.handler.duration` times it. Both are dimensioned by outcome. If the
settlement of an activation fails, the activation has no outcome. Each worker then records its
duration with the outcome `unknown` and counts no execution, as TypeScript does. The queue
operation that performs the write of the activation counts that write. That counter is
`workhorse.tasks.completed`, `workhorse.tasks.failed`, or `workhorse.tasks.retried`.

#### Late heartbeat renewals

A worker can renew a lease so late that one more slow round loses it. For example, CPU starvation
during a deploy can delay the rounds of a worker. Each renewal still succeeds, so no other signal
shows the risk before a lease expires while its task still runs. A late renewal is that early
signal.

A renewal is late when PostgreSQL accepts it and the local lease window before it has less than one
heartbeat interval left when the answer reaches the worker. The threshold is the heartbeat interval
of the worker that holds the lease, `heartbeatMs` or the option of its SDK. The local lease window
starts when the request of the claim or of the last accepted round leaves, and it lasts one lease.
The lease watchdog of the attempt ends the attempt at the end of the same window. PostgreSQL starts
its lease later, when it accepts the round, so the local window never ends after it. Thus the
remaining time is a lower bound of the time that the lease in PostgreSQL had left.

The worker reads both times from the monotonic clock of its SDK, the clock of the heartbeat
schedule ([Heartbeat schedule](lifecycle.md#heartbeat-schedule)). The wall clock of the worker host
does not change the result. The worker reads the time once for each answer, before it renews any
window of the answer. The .NET worker sends one transaction for each batch, so it reads the time
once for each batch.

For each heartbeat round with one or more late renewals, each worker writes one warning,
`workhorse.worker.heartbeat_late` ([Warning event names](#warning-event-names)). A busy retry is a
round for this rule. The Ruby, JVM, and .NET round carries the leases of several workers, so each
of those workers writes its own record. The worker also adds the count of the late renewals of the
round to `workhorse.worker.heartbeat.late_renewal`. The counter has no attributes.

The margin of the record is the smallest remaining time of the late renewals of the round. The
record states it in whole milliseconds, rounded down. A window that ended before the answer arrived
gives a negative remaining time, and the record states 0. Then the watchdog ended the attempt or
ends it soon, although PostgreSQL accepted the renewal. A late answer never opens a window again.

With the default interval, one third of the lease, one failed round followed by an accepted round
gives a late renewal. The accepted round starts two intervals into the window, so less than one
interval remains.

The Go worker keeps the end of the window that its heartbeat loop granted last. The attempt applies
the same renewal on its own goroutine, so the shared window can lag behind the answer. The loop uses
the later of the two ends. The Go and Rust attempts judge a renewal by the arrival time of its
answer ([Lease watchdog](lifecycle.md#lease-watchdog)). Thus a late warning that the loop writes
after it sends the renewal cannot use up the window that the renewal moves.

#### Metric failures

A metric value observes an operation that already happened, such as a committed write or a
heartbeat verdict. Thus a meter that fails must not change the result of that operation, and must
not stop a worker loop or a handler task. Each of the seven SDKs has the same rule (SM-2110,
SM-2111):

- If the meter provider, an instrument, or a .NET `MeterListener` throws or panics when it takes a
  value, the SDK discards that value.
- Each instrument call has its own guard. Thus the other instruments of the same step still get
  their values.
- The operation keeps its result. A heartbeat still settles each lease with the status that
  PostgreSQL returned. A failed heartbeat round keeps its own error in its record, and the next
  round runs. A maintenance pass continues with its next statement.

This applies to each queue and worker instrument of the table, also to the drift and the enqueue
counters. Each SDK applies the rule in one place:

| SDK        | Guard                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| TypeScript | `lazyCounter` and `lazyHistogram` in `typescript/core/src/telemetry.ts`                                                        |
| Go         | `lazyCounter` and `lazyHistogram` in `go/telemetry.go`, `cancellationmetric`, `redrivemetric`, and `enqueuemetric`             |
| Python     | `_guarded_add`, `_guarded_record`, and `record_heartbeat_round_failure` in `_telemetry.py`                                     |
| Rust       | `Metrics::add` and `Metrics::record` in `rust/src/telemetry.rs`, `record_cancellation`, `record_redrive`, and `record_enqueue` |
| Ruby       | `Telemetry.add` and `Telemetry.record`                                                                                         |
| JVM        | The default and explicit telemetry, which discard a `RuntimeException` ([JVM worker metrics](#jvm-worker-metrics))             |
| .NET       | `WorkerTelemetry.Measure`, `QueueTelemetry.Cancellation`, `QueueTelemetry.Enqueue`, and `AdminTelemetry.Redrive`               |

Each SDK makes an instrument on its first value, inside the guard (SM-2132). If creation fails,
only that value is lost. The next value tries again. The SDK keeps the instrument only after
creation succeeds. A failure cannot stop an import, worker construction, or a later span or metric.

The Python and Ruby SDKs discard values before the application sets a meter provider (SM-2129,
SM-2132). Otherwise, the OpenTelemetry proxy would create the instruments outside the guard when
the application calls `set_meter_provider` in Python or `OpenTelemetry.meter_provider=` in Ruby.

The Go and Rust workers keep their instruments for the life of the worker. Their queues and admins
read the provider for each call or batch, because an application can register it after construction.
Within one enqueue batch, each counter retries a failed creation on its next value.

These cases also differ:

- A Rust panic of the meter also goes to the panic hook of the process. The default hook writes it
  to standard error. The heartbeat counts a rejected lease while it holds the lock of its members,
  so the hook runs while the heartbeat holds that lock.
- The gauges of the TypeScript metrics observer have no such guard. The observer gives a failed
  collection to its `onError` ([Metrics observer](#metrics-observer)).

### Go worker metrics

The Go worker emits these instruments from the table:

- `workhorse.tasks.claimed`, `workhorse.tasks.completed`, `workhorse.tasks.failed`, and
  `workhorse.tasks.retried`
- `workhorse.leases.expired`
- `workhorse.claim.duration`
- all five `workhorse.handler.*` instruments
- `workhorse.worker.heartbeat.failure`, `workhorse.worker.heartbeat.round_failure`, and
  `workhorse.worker.heartbeat.late_renewal`
- `workhorse.schedule.fired` and `workhorse.schedule.lag`
- `workhorse.maintenance.runs`, `workhorse.maintenance.rows`, `workhorse.maintenance.duration`, and
  `workhorse.maintenance.errors`
- `workhorse.maintenance.drift`, with the `tick` loop and the `background_routines` loop
  ([Maintenance drift observations](#maintenance-drift-observations))

The worker selects the global meter provider at construction. If the process registered no meter
provider, the worker builds no instrument and records no metric. Otherwise, it makes each
instrument on its first value. A provider error or panic loses only that value.

`Queue.Cancel` and the dashboard backend also record `workhorse.tasks.cancellation`, through
`go/internal/cancellationmetric`. A queue has no moment that each caller passes after it registers a
meter provider. Thus the package reads the global meter provider on each record. It records nothing
if the process registered no meter provider.

The worker and `go/internal/cancellationmetric` use the same check in `go/internal/otelglobal`.
Before the first registration, the global provider is a delegate that OpenTelemetry installs at
start. The check uses the type of that delegate, `*global.meterProvider`, not the provider at
package start. Thus a provider that another package registered before the Workhorse packages
started also gets the metrics.

After the first registration, the delegate sends its records to that provider. A test cleanup can
set the delegate back as the global provider. Thus the check also asks the delegate for a meter. The
delegate gives its own `*global.meter` type only while no provider is registered, and then the
check finds no provider. A worker that was built before the cleanup keeps its instruments.

`Admin.Redrive` and `Admin.RedriveMany` record `workhorse.tasks.redrive` in the same way, through
`go/internal/redrivemetric`. The dashboard calls the admin, so a dashboard redrive counts once.

Each enqueue path of the queue records `workhorse.tasks.enqueue.outcomes` and
`workhorse.tasks.enqueued` through `go/internal/enqueuemetric`: `Queue.Enqueue`,
`Queue.EnqueueMany`, their `WithResult` forms, and the task group methods that enqueue members. The
package reads the global meter provider once for each batch, with the check of
`go/internal/cancellationmetric`.

It uses the same units and attribute keys as the TypeScript runtime. A phase of the maintenance
metrics carries the loop `tick`, `background_routines`, or `statistics_rollup`, as in TypeScript.
`workhorse.maintenance.duration` is the `duration_ms` that the phase reports. A failed maintenance
statement stops the run, so the worker records no later value of that pass.

Recovery adds one to `workhorse.tasks.retried` for each entry in the `retry_dimensions` of its
result. An entry without a queue or a task type uses `unknown` for that attribute. If the `retried`
count is larger than the number of entries, recovery adds the difference with `unknown` for both
attributes.

### Rust worker metrics

The Rust worker records metrics only when the crate's `opentelemetry` feature is on.
`rust/src/telemetry.rs` selects the global meter provider at worker construction. The worker asks
that provider for a meter on its first value. The Rust worker emits these 21 instruments from the table:

- `workhorse.tasks.claimed`, `workhorse.tasks.completed`, `workhorse.tasks.failed`, and
  `workhorse.tasks.retried`
- `workhorse.leases.expired`
- `workhorse.claim.duration`
- all five `workhorse.handler.*` instruments
- `workhorse.worker.heartbeat.failure`, `workhorse.worker.heartbeat.round_failure`, and
  `workhorse.worker.heartbeat.late_renewal`
- `workhorse.schedule.fired` and `workhorse.schedule.lag`
- `workhorse.maintenance.runs`, `workhorse.maintenance.rows`, `workhorse.maintenance.duration`, and
  `workhorse.maintenance.errors`
- `workhorse.maintenance.drift`, with the `tick` loop and the `background_routines` loop
  ([Maintenance drift observations](#maintenance-drift-observations))

`Queue::cancel` and the dashboard backend also record `workhorse.tasks.cancellation`.
`record_cancellation` in `rust/src/telemetry.rs` reads the global meter provider on each record,
because a queue has no build step that each caller passes after it registers a provider.
`Admin::redrive` and `Admin::redrive_many` record `workhorse.tasks.redrive` through
`record_redrive`, which reads the global meter provider in the same way. The dashboard calls the
admin. Each enqueue path of the queue, also a task group method that enqueues members, records
`workhorse.tasks.enqueue.outcomes` and `workhorse.tasks.enqueued` through `record_enqueue`. It reads
the global meter provider once for each batch.

It uses the same units, descriptions, and attribute keys as the TypeScript runtime. A phase of the
maintenance metrics carries the loop `tick`, `background_routines`, or `statistics_rollup`, as in
TypeScript. A failed maintenance statement stops the run, so the worker records no later value of
that pass.

Recovery adds one to `workhorse.tasks.retried` for each entry in the `retry_dimensions` of its
result. An entry without a queue or a task type uses `unknown` for that attribute. If the `retried`
count of the result is larger than the number of entries, recovery adds the difference with
`unknown` for both attributes, as the other workers do.

### Ruby worker metrics

The Ruby worker records metrics only when the application loads `opentelemetry-metrics-api` and a
global meter provider exists. `Stablemates::Workhorse::Telemetry` declares these 25 instruments:

- `workhorse.tasks.claimed`, `workhorse.tasks.completed`, `workhorse.tasks.failed`, and
  `workhorse.tasks.retried`
- `workhorse.leases.expired`
- `workhorse.claim.duration`
- all five `workhorse.handler.*` instruments
- `workhorse.worker.heartbeat.failure`, `workhorse.worker.heartbeat.round_failure`, and
  `workhorse.worker.heartbeat.late_renewal`
- `workhorse.schedule.fired` and `workhorse.schedule.lag`
- `workhorse.maintenance.runs`, `workhorse.maintenance.rows`, `workhorse.maintenance.duration`, and
  `workhorse.maintenance.errors`
- `workhorse.maintenance.drift`
- `workhorse.tasks.cancellation`, which `Queue#cancel` and the dashboard backend record
- `workhorse.tasks.redrive`, which `Admin#redrive` and `Admin#redrive_many` record
- `workhorse.tasks.enqueue.outcomes` and `workhorse.tasks.enqueued`, which each enqueue path of the
  queue records, also a task group method that enqueues members

It uses the same units, descriptions, and attribute keys as the Python worker. Recovery uses
`unknown` for the queue and the task type of a retry that its result does not attribute. The worker
records `workhorse.maintenance.drift` with the `tick` loop and the `background_routines` loop
([Maintenance drift observations](#maintenance-drift-observations)).

Each measurement reads the current global meter provider, as TypeScript reads its provider at each
use. `Telemetry` keeps the instruments of one provider: the provider of the last measurement. The
application can set or replace the global meter provider after it builds a queue or a worker. Then
the next measurement creates its instruments on the new provider. Each span reads the current global
tracer provider in the same way. Without `opentelemetry-api` or `opentelemetry-metrics-api`, a
measurement reads no provider and does no other work.

If the meter provider or an instrument raises, `Telemetry.add` and `Telemetry.record` discard the
measurement. If the tracer provider, the tracer, or the context storage raises before a span
starts, `Telemetry.span` runs its block one time without the span. If the span raises after it
starts, the block keeps the span and its result, and that signal is lost. If the current span or
the propagator raises, the queue stores no trace context. The error does not reach the queue or the
worker operation, and an error of the block itself reaches the caller.

### JVM worker metrics

The Java worker records metrics only when the application includes the optional OpenTelemetry API.
By default, `run.workhorse.internal.telemetry.Telemetry` reads the current `GlobalOpenTelemetry`
instance at each use. TypeScript reads its provider at each use in the same way.
`WorkhorseTelemetry.of(OpenTelemetry)` gives an explicit instance instead. Without the API,
telemetry does nothing and loads no OpenTelemetry code. The Kotlin module and the Spring Boot
starter run the same Java worker.

If no instance is set, the first `GlobalOpenTelemetry.get()` of a process installs the no-op
instance. A later `GlobalOpenTelemetry.set` then throws `IllegalStateException`. Thus the default
telemetry calls `get()` only after `GlobalOpenTelemetry.isSet()` is true. Before that, each span,
measurement, and log record goes to the no-op instance, and the SDK installs no global instance.
Thus the application can set its global instance after it builds and uses a `Queue`, an `Admin`, or
a `Worker`. The SDK records through that instance from the next use.

The default telemetry also calls `get()` in two other cases:

- The global autoconfiguration of OpenTelemetry is on. Then `get()` configures the global instance,
  as the application asked. Before the instance is set, each use reads the system property
  `otel.java.global-autoconfigure.enabled` or `otel.java.global.autoconfigure.enabled`. Then it
  reads the environment variable `OTEL_JAVA_GLOBAL_AUTOCONFIGURE_ENABLED`. OpenTelemetry also reads
  a property key in another letter case, and the SDK does not.
- The OpenTelemetry API is older than 1.57.0 and has no `isSet`. An example is the 1.55.0 of the
  Spring Boot 4.0 BOM. On that API, the first use still installs the no-op instance. The
  application must set its global instance before the first use, or give an explicit instance.

The API 1.55.0 also has no `Logger.isEnabled`. On that API, `Telemetry.logEnabled` reports each
severity as enabled, and the logger of the OpenTelemetry SDK decides.

If the OpenTelemetry instance, an instrument, a logger, a span, or the context storage throws a
`RuntimeException`, the default and explicit telemetry discard the signal. A span that fails to
start is the no-op span, and its operation runs without it. If the trace context cannot be read,
the queue stores none. Thus a telemetry failure never changes the result of a queue, `Admin`, or
worker operation. The telemetry does not catch an `Error`, because an `Error` can be a failure of
the JVM. An error of the operation itself reaches the caller.

The Java SDK emits the 25 instruments of the Ruby SDK. The `Instrument` enum declares
them with the same units and descriptions, and `WorkerTelemetry` and `Queue` record the same
attribute keys. `Queue.enqueue`, `Queue.enqueueMany`, and task group member enqueues record
`workhorse.tasks.enqueue.outcomes` and `workhorse.tasks.enqueued`. `Queue.cancel` and the dashboard
backend record `workhorse.tasks.cancellation` through `Telemetry.countCancellation`. `Admin.redrive`
and `Admin.redriveMany` record `workhorse.tasks.redrive` through `Telemetry.countRedrive`. Recovery
uses `unknown` for the queue and the task type of a retry that its result does not attribute. The
worker records `workhorse.maintenance.drift` with the `tick` loop and the `background_routines`
loop. The first pass of a loop records no drift.

### .NET worker metrics

The .NET worker records metrics through a `System.Diagnostics.Metrics.Meter` named `workhorse`. The
runtime supplies that type, so the core has no OpenTelemetry package dependency. Without a listener,
an instrument records nothing. An application that uses OpenTelemetry adds the meter with
`AddMeter("workhorse")`.

`Workhorse.Internal.Telemetry.Instrumentation` declares all 25 instruments of the .NET SDK.
They have the same units, descriptions, and attribute keys as in Ruby.

`Queue.CancelAsync` records `workhorse.tasks.cancellation` through
`QueueTelemetry.Cancellation`. The dashboard calls the queue, so a dashboard cancel counts once.
`Admin.RedriveAsync` and `Admin.RedriveManyAsync` record `workhorse.tasks.redrive` through
`AdminTelemetry.Redrive`. The dashboard calls the admin, so a dashboard redrive counts once. Each
enqueue path of the queue, also a task group method that enqueues members, records
`workhorse.tasks.enqueue.outcomes` and `workhorse.tasks.enqueued` through `QueueTelemetry.Enqueue`.

The meter publishes each instrument on its first value, not when `Instrumentation` starts.
Each `Lazy<T>` uses `LazyThreadSafetyMode.PublicationOnly`. If a listener throws at publication,
the next value can try again. The `ActivitySource` and the other instruments stay usable.

Each measurement of the worker goes through one guard, `WorkerTelemetry.Measure` (SM-2104,
SM-2111). If a listener throws at a measurement, the guard catches the exception, and that value is
lost ([Metric failures](#metric-failures)). A listener that comes after the throwing listener can
miss that measurement.

Recovery uses `unknown` for the queue and the task type of a retry that its result does not
attribute. The worker records `workhorse.maintenance.drift` with the `tick` loop and the
`background_routines` loop. The first pass of a loop records no drift.

### Metrics observer

`WorkhorseMetricsObserver` is in `typescript/core/src/metrics-observer.ts`. It records its gauges
through the same lazy lifecycle. It does two concurrent read-only queries every `intervalMs`, and
one read-only maintenance query every `maintenanceIntervalMs`. `intervalMs` defaults to 10,000, and
`maintenanceIntervalMs` defaults to 60,000. Each must be a safe integer from 1,000 through
2,147,483,647. If a timer delay is longer than that maximum, Node runs the timer every millisecond.

| Member      | Behavior                                                                           |
| ----------- | ---------------------------------------------------------------------------------- |
| `start()`   | Collects immediately, then repeats each query group on its own unreferenced timer. |
| `stop()`    | Clears both timers.                                                                |
| `collect()` | Provides a one-shot collection of both query groups. Each group is serialized.     |
| `onError`   | Receives interval failures of each query group.                                    |

Applications must run at most one observer per database. Every observer sees the same global
PostgreSQL state. Only the TypeScript SDK has the observer. One TypeScript process records the
gauges of a database for workers of every SDK ([ADR
0110](../decisions/0110-export-maintenance-freshness-and-retention-lag-from-the-metrics-observer.md)).

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/observability-sources-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/observability-sources-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/observability-sources-dark.png">
  <img src="../../site/public/diagrams/observability-sources-light.png" width="960" alt="Each worker records its own metrics, and one service records the database gauges">
</picture>

The timer calls `onError` and does not await it. A reporter can be synchronous or return a promise.
If the reporter throws or its promise rejects, the observer writes that failure to `console.error`.
The failure never becomes an unhandled rejection. A direct `collect()` call rejects to its caller
and does not call `onError`.

#### Queue query

`protocol/v1/manifest.json` pins the queue query as `metrics_observer`. The query joins
`queue_control` for the pause flag. It counts live rows from both `task_runtime` and
`fast_task_runtime`. A fast-tier row has no scheduled state. Thus the query counts a ready row with
a future `run_at` as scheduled, as `queue_health_v1` does. The observer records these gauges from
the query:

- `workhorse.tasks.count` for scheduled, ready, and active rows, by queue and state
- `workhorse.queue.oldest_ready.age`, which is 0 for a queue with no ready task
- `workhorse.queue.paused`
- `workhorse.lease.expired`
- `workhorse.deadline.overdue`
- `workhorse.execution_timeout.overdue`
- `workhorse.wait.pending`, the signal and human waits that still own a live suspension boundary
- `workhorse.wait.overdue`, the signal and human waits past their effective PostgreSQL timeout
- `workhorse.wait.delivery.rejected`, the rejected signal deliveries and human-wait completions in
  the trailing 24 hours

The three `workhorse.wait.*` gauges have `workhorse.queue.name` and the bounded `workhorse.wait.kind`
values `signal` and `human`. [External wait health](lifecycle.md#external-wait-health) describes
the same waits in queue health. A pending inbox receive counts as `signal`. A buffered signal
does not count as a wait. An inbox refusal adds no rejection event, so it does not increase
`workhorse.wait.delivery.rejected`.

#### Worker query

The second query groups `worker_registry` rows into mutually exclusive states for every queue in
`queue_names`:

- `running`
- `paused`
- `draining`
- `offline`, meaning the last heartbeat is at least 30 seconds old

The observer then records `workhorse.worker.count`, `workhorse.worker.capacity`, and
`workhorse.worker.active` by queue and worker state.

Capacity and active-slot observations repeat a multi-queue worker under every queue it can serve.
They describe eligible shared capacity per queue. Do not sum them across queue labels.

#### Maintenance query

`protocol/v1/manifest.json` pins the maintenance query as `maintenance_observer`. It calls
`queue_health_v1` for the retention lags and budgets. That call scans the retention boundaries, so
the query runs on the slower `maintenanceIntervalMs`. The query also reads `maintenance_state`,
`maintenance_policy`, `retention_policy`, `task_stat_state`, `worker_registry`, and
`schema_version`. [ADR 0110](../decisions/0110-export-maintenance-freshness-and-retention-lag-from-the-metrics-observer.md)
records the names.

The observer does not report the [planner statistics warning](operations.md#planner-statistics-of-an-empty-task-table).
Only `workhorse health` checks for this risk. The CLI writes the warning to standard error, not to
the telemetry provider.

| Gauge                                   | Unit | Attribute                       | Value                                                        |
| --------------------------------------- | ---- | ------------------------------- | ------------------------------------------------------------ |
| `workhorse.maintenance.routine.age`     | `s`  | `workhorse.maintenance.routine` | Time since the last completion                               |
| `workhorse.maintenance.routine.overdue` | `s`  | `workhorse.maintenance.routine` | Time past the next due time; 0 when on time or turned off    |
| `workhorse.retention.lag`               | `s`  | `workhorse.retention.category`  | The lag in the `queue_health_v1` snapshot; 0 when it is null |
| `workhorse.retention.lag_budget`        | `s`  | `workhorse.retention.category`  | The queue health budget of the category                      |
| `workhorse.retention.enabled`           | `1`  | `workhorse.retention.category`  | 1 when the retention days are set, 0 when they are null      |

Each routine has a completion time and a due time. Each due time follows the gate of the routine's
scheduler.

| `workhorse.maintenance.routine` | Completion time                       | Next due time                                                                                                                                                                          |
| ------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tick`                          | `maintenance_state.last_completed_at` | Completion plus the shortest `maintenance_interval_ms` of the live workers                                                                                                             |
| `history_partitions`            | `maintenance_state.last_completed_at` | Completion plus `partition_preparation_interval_ms`                                                                                                                                    |
| `history_retention`             | `maintenance_state.last_completed_at` | The first second of the local date after `last_completed_local_date` whose local time in `timezone` reaches `history_retention_local_time`                                             |
| `terminal_storage`              | `maintenance_state.last_completed_at` | Completion plus `terminal_cleanup_interval_ms`. With `terminal_cleanup_backlog_since` set, completion plus the shorter of that interval and `terminal_cleanup_follow_up_delay_ms_v1()` |
| `statistics_rollup`             | `task_stat_state.last_run_at`         | Completion plus `statistics_rollup_interval_ms`; none when the interval is 0                                                                                                           |

- A routine that never completed counts its age from the earliest `schema_version.installed_at`.
  The tick, `history_partitions`, `terminal_storage`, and an active rollup are due at that time,
  because each of their scheduler gates runs a routine with no completion at once.
  `history_retention` keeps its local-time gate, as the next items state. A rollup that
  `statistics_rollup_interval_ms = 0` turns off has no due time.
- A worker is live while its `last_heartbeat_at` is within its own `lease_ms`, as
  `worker_client_protocols_v1` counts it. If no worker is live, the tick is due at its completion.
  Its overdue time then equals its age.
- A time zone change can skip or repeat the retention time. The query then takes the first second
  that the gate accepts: the end of a skipped period, or the first of two repeated times. It
  searches the 26 hours before the local retention time, first by minute and then by second.
- Only a change to the retention or maintenance policy clears `last_completed_local_date`. The
  daily pass is then due from the latest of the last completion, the installation, and the
  `updated_at` of `maintenance_policy` and `retention_policy`. It is due at that time if the local
  time is at or after the retention time, or else at the retention time of that local date. A
  policy sync also moves `updated_at`, so after a sync the overdue time can count from a later time.
- A failed tick does not move `last_completed_at`. A routine that stops, or that fails at each run,
  thus gives a value that grows at each collection with no new phase error.

Each category has a lag and a budget:

| `workhorse.retention.category` | Lag field                    | Budget                       | Retention days                       |
| ------------------------------ | ---------------------------- | ---------------------------- | ------------------------------------ |
| `taskIdentity`                 | `task_identity_lag_ms`       | `row_retention_lag_ms`       | `task_identity_retention_days`       |
| `terminalOutcome`              | `terminal_outcome_lag_ms`    | `row_retention_lag_ms`       | `terminal_outcome_retention_days`    |
| `taskEvents`                   | `task_event_lag_ms`          | `partition_retention_lag_ms` | `task_event_retention_days`          |
| `attemptHistory`               | `attempt_history_lag_ms`     | `partition_retention_lag_ms` | `attempt_history_retention_days`     |
| `scheduleOccurrences`          | `schedule_occurrence_lag_ms` | `row_retention_lag_ms`       | `schedule_occurrence_retention_days` |
| `statistics`                   | `statistics_lag_ms`          | `row_retention_lag_ms`       | `statistics_retention_days`          |

The values match the `category` of the `retention-lag` health reason. The query records 5 routines
with 2 gauges and 6 categories with 3 gauges. That is a fixed 28 series for each database.

`evaluate_queue_health_v1` gives `retention-lag` when the lag is larger than the budget, with one
exception. For `scheduleOccurrences`, the reason also waits until the daily history pass is due.
The gauge can thus pass its budget for up to one day before the reason appears.

#### Maintenance alerts

These rules separate an overdue routine from a disabled retention category. Set each threshold
from the cadence of your deployment.

| Condition                   | Rule                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------ |
| A routine is overdue        | `workhorse.maintenance.routine.overdue > 600`                                                                |
| A category lags its budget  | `workhorse.retention.lag > workhorse.retention.lag_budget` while `workhorse.retention.enabled == 1`          |
| A category has no retention | `workhorse.retention.enabled == 0`. This is information. Alert on it only if your policy requires retention. |
| The observer stopped        | `workhorse.maintenance.routine.age` for `tick` has no data, or does not change, for 5 minutes                |

- A disabled category records a lag of 0. The lag rule thus stays clear, and the overdue rule does
  not fire for it.
- The overdue time is already a duration, so the rule needs no pending period. A threshold of 600
  seconds fires 10 minutes after a missed due time. A pending period adds to that delay.
- A rollup that `statistics_rollup_interval_ms = 0` turns off records an overdue time of 0. Its age
  still grows.
- Each collection computes the age again from the database clock, so the value changes at each
  collection that succeeds.
- If `stop()` runs, or each maintenance collection fails, the process keeps exporting the last
  recorded values. The age then stays the same. If the process exits, the series have no data. The
  last rule covers both cases. `onError` receives each failed collection.

#### Series that disappear

Every observer gauge is synchronous. Thus an exporter with cumulative temporality repeats the last
recorded value of a series. For this reason, each observer remembers the series that its last
collection recorded. If a later collection no longer returns a series, the observer records 0 for it
once and then forgets it. This rule covers a worker group whose workers change state or leave
`worker_registry`. It also covers a queue that no longer has live rows or a `queue_control` row.

A failed collection records nothing. It keeps the remembered series for the next collection.

The maintenance query always returns the same 28 series, so this rule does not apply to it.

#### Observer attributes

The observer never uses these values as metric attributes: task IDs, worker IDs, payloads, error
text, cancellation attribution, or redrive attribution.

## OpenTelemetry traces, logs, and baseline metrics

### Host setup

The TypeScript host does these steps:

1. Install `@stablemates/workhorse-otel` and compatible API peers.
2. Configure the OpenTelemetry context manager, propagator, readers, processors, exporters, and
   resource.
3. Call `registerOpenTelemetry()` once.

Importing core or the adapter does not register a provider. If the adapter or an SDK is absent,
queue correctness does not change.

The operational instruments above provide the detailed queue, task type, outcome, and fleet
dimensions. The bundled SigNoz dashboards use those dimensions. The baseline instruments below keep
a smaller set of attributes for deployments that enforce a fixed cardinality cap.

### Go worker setup

The Go worker imports only `go.opentelemetry.io/otel`, `otel/metric`, and `otel/trace` in production
files. Its SDK metric and trace packages are test dependencies.

The application installs global providers and a W3C `propagation.TraceContext`. If they are absent,
the API instruments are no-ops.

The Go worker accepts an optional `*slog.Logger` as `WorkerOptions.Logger`. A nil logger selects
standard output ([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
The worker does not read `slog.Default()`. An application that wants its `slog` default passes
`slog.Default()`. `Queue.WithLogger` and `Admin.WithLogger` give the queue and the operator client a
`*slog.Logger`. Without one, the queue and the operator client write no record, as in the other
SDKs. If the handler of a logger panics, the SDK drops that record, and the operation continues.

### Trace context propagation

Each enqueue path stores a W3C trace context in the new task's `task.trace_context`:

- TypeScript `Queue.enqueueMany` creates `workhorse.enqueue` and injects that span's context. The
  task group calls `createTaskGroup`, `taskGroup`, `addToTaskGroup`, and `addToTaskGroupAsMember`
  do the same.
- Python `Queue.enqueue_many` and `AsyncQueue.enqueue_many` inject the active caller context.
- Go `Queue.EnqueueMany` injects the active caller context.
- Rust enqueue injects the active OpenTelemetry context when the `opentelemetry` feature is on.
- Ruby `Queue` injects the active caller context when the application loads `opentelemetry-api`.
- The Java `Queue` creates `workhorse.enqueue` and injects that span's context. Its task group
  methods create no enqueue span, and they inject the active caller context.
- The .NET `Queue` creates `workhorse.enqueue`. It injects the context of `Activity.Current`
  through `DistributedContextPropagator.Current`. While a listener samples the enqueue span,
  `Activity.Current` is that span. Its task group methods create no enqueue span, so they inject
  the active caller context.

Each language enforces 1,024 bytes before enqueue. The constants are TypeScript
`MAX_TRACE_CONTEXT_BYTES`, Python `_telemetry.MAX_TRACE_CONTEXT_BYTES`, Go `maxTraceContextBytes`,
Ruby `Telemetry::MAX_TRACE_CONTEXT_BYTES`, Java `Telemetry.MAX_TRACE_CONTEXT_BYTES`, and .NET
`Instrumentation.MaxTraceContextBytes`. Rust
`queue::trace_context` checks the same limit inline.

The `task.trace_context` column has these rules:

- It accepts only `traceparent` and optional `tracestate`.
- It requires `traceparent`.
- It caps canonical JSONB text at the same size.
- It is separate from `task.payload`. Operator projections exclude it.
- An idempotent replay keeps the first accepted context.
- Workhorse never persists baggage.

`claim_v1` returns the stored value. Each worker extracts it before it creates the
`workhorse.handler` consumer span. The Go worker does the same extraction and creates the same
consumer span. Thus a stored enqueue or caller context can parent the handler span of any language.

Every worker parents a handler span only to the stored context of its task. A task without one
starts a new trace, even when a span is active where the worker runs. Each worker does this as
follows:

- TypeScript extracts a stored context onto `ROOT_CONTEXT`.
- Python `_telemetry.start_span` starts a consumer span from an empty `Context` and extracts a
  stored context onto it.
- Go `extractTraceContext` replaces the span in the worker's context with an empty span context
  before extraction. The Go handler context keeps the worker context's cancellation and values.
- Rust `telemetry::handler_span` sets the span's OpenTelemetry parent to the stored context, or to
  an empty `Context`. The `tracing` span keeps its contextual parent, so its log events still nest
  under the caller's `tracing` span.
- Ruby `Telemetry.span` starts a consumer span from `OpenTelemetry::Context.empty` and extracts a
  stored context onto it.
- Java `OpenTelemetryTelemetry.consumerSpan` starts from `Context.root()` and extracts a stored
  context onto it.
- .NET `WorkerTelemetry.StartAttempt` sets `Activity.Current` to `null` when the task has no stored
  context. It starts the consumer span with the extracted `ActivityContext` as its parent.

Child tasks prefer the stored context of the parent task over the ambient handler context. Thus
replay keeps the original trace chain.

### Spans

The seven SDKs use the same span names. Not every SDK emits every span. Some spans also cover a
different part of the work, or get different attributes or error details, in some SDKs. [Span and
instrument differences](../parity.md#span-and-instrument-differences) lists each difference, and
states why it stays or which issue closes it.

#### TypeScript spans

The TypeScript runtime emits these spans:

- `workhorse.enqueue`
- `workhorse.claim`
- `workhorse.handler`
- `workhorse.heartbeat`, only for a single-lease renewal
- `workhorse.retry`
- `workhorse.complete`
- `workhorse.recovery`
- `workhorse.maintenance`
- `workhorse.schedule.synchronize`

`Queue.heartbeat`, `Queue.heartbeatStatus`, and `Queue.tryHeartbeat` renew one lease, and each
call emits one `workhorse.heartbeat` span. The span gets `workhorse.heartbeat.status` only after
PostgreSQL returns a status. If the statement fails, the span gets the error status and an
`exception` event. A worker heartbeat round renews through `Queue.heartbeatMany` or the shared
heartbeat connection, and it starts no span ([ADR
0071](../decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)).

A worker on a custom queue without `heartbeatMany` and without the shared heartbeat connection
calls the `heartbeatStatus` of that queue once for each lease. The worker itself starts no span for
these calls. A span comes only from the custom queue, for example if its `heartbeatStatus` calls
`Queue.heartbeatStatus`.

Each maintenance call of the `Queue` emits its own `workhorse.maintenance` span. The span carries
`workhorse.maintenance.operation`: `tick` for `tick`, `background_routines` for `runMaintenance`,
and `history_partitions`, `statistics_rollup`, `history_retention`, or `terminal_storage` for
`prepareHistoryPartitions`, `rollupStatistics`, `retainHistory`, or `pruneTerminalStorage`. The
worker calls `tick` and `runMaintenance` separately, so its routines get their own maintenance span.

The `workhorse.recovery` span of `tick` is a child of its `workhorse.maintenance` span. It covers
the `tick_v1` statement, the recovery counters, and the `workhorse.leases.recovered` record of its
`recover` phase. The `workhorse.maintenance.completed` record comes after it, in the parent span. The
span gets `workhorse.recovery.skipped`. It gets `workhorse.recovery.rows_affected`,
`.expired_leases`, and `.retried` only for an unskipped phase without an error.
`Queue.recoverExpired` also emits `workhorse.recovery`, with no maintenance span. That span reads
`recover_expired_telemetry_v1`, and it gets the three counts but no `workhorse.recovery.skipped`.

The fast-tier completions of one worker go to PostgreSQL together (ADR 0077). The worker collects
them by queue, lease duration, cohort, and task types until the current turn of the event loop
ends. It sends them in statements of at most 100 completions, with a total claim limit of at most 100. One `workhorse.complete` span covers each statement. It carries `workhorse.queue.name` and
`workhorse.complete.batch_size`, the number of completions in the statement. If the statement claims
replacement tasks, the span also gets the task attributes of the first claimed task.

A completion outside the fast tier gets one `workhorse.complete` span for its task, with
`workhorse.complete.accepted`.

Span attributes can include `workhorse.task.id`, `workhorse.task.type`, `workhorse.task.attempt`,
and `workhorse.queue.name`. Spans can carry these attributes because spans are sampled event
records, not metric dimensions. Single-request enqueue spans also carry the bounded
`workhorse.enqueue.outcome` that PostgreSQL returns.

A worker reads the tier of a queue before its first fast claim. A queue that moved to the full tier
after the read rejects the fast claim. Then the `workhorse.claim` span ends without an error
status. The SDKs set `workhorse.queue.tier = "full"` on different spans:

- The TypeScript worker sets it only on the span of a fast claim that PostgreSQL rejects for a
  full-tier queue. The tier read gets no span. The `claimMany` call that follows gets its own
  `workhorse.claim` span without the attribute.
- The Python and Ruby workers set it on the claim span before they send the full-tier claim. Thus
  the span of a failed full-tier claim also gets it.
- The JVM and .NET workers set it when they record a full-tier claim that PostgreSQL answered. The
  span of a failed full-tier claim does not get it.
- In these four SDKs, one span can cover the tier read, a rejected fast claim, and the full-tier
  claim.

[Span and instrument differences](../parity.md#span-and-instrument-differences) records why this
difference stays, together with the unit of a claim observation.

Workhorse emits at most eight attributes on one span. It exports `TRACE_ATTRIBUTE_COUNT_LIMIT = 8`
so that SDK span limits can match it.

#### Handler span status

If the first settlement write fails, each worker sets `workhorse.handler.outcome` to `unknown`
on the `workhorse.handler` span. A `stale` answer of `fail_v2` or `release_owned_v1` starts a
reconciliation. The worker checks whether a cancellation, a deadline, or an attempt timeout caused
the refusal. If a statement of that check fails, the span outcome is `unknown`, not `stale`.

If the first write instead answers `cancel_requested` and `acknowledge_cancel_v1` fails, the span
keeps `cancel_requested` in TypeScript, Go, Rust, the JVM, and .NET. Python and Ruby record
`unknown`. This is not a reconciliation of a `stale` answer.

The `workhorse.handler` span gets the error status and an `exception` event in these cases only:

1. The handler fails, and the worker sends the failure to `fail_v1`. The worker records the handler
   error on the span before the write. Thus the span keeps the error status also when PostgreSQL
   then reports a lost lease, or when the write fails.
2. A statement of the settlement fails, such as `fail_v1`, `release_owned_v1`,
   `acknowledge_cancel_v1`, or `expire_owned_v1`.
3. In Python, Ruby, and the JVM, the handler raises or throws an error that the worker does not
   settle, and the run ends with it: a `BaseException` that is not an `Exception` in Python, an
   `Exception` that is not a `StandardError` in Ruby, or a `java.lang.Error` in the JVM.

If cases 1 and 2 both occur, the span records the handler error first and the error of the
statement second. The statement can be `fail_v1`, the reconciliation after a `stale` answer, or the
acknowledgement after a `cancel_requested` answer. The worker records the handler error before it
reads the retry delay. In TypeScript, Python, Ruby, the JVM, and .NET, an error of the retry delay
thus also comes second. The Go worker sends a panic of the retry delay to `fail_v1` as the failure
of the attempt. After the shutdown cancellation, the stop of the handler is not a failure. If the release
or the completion after the stop then fails, the span records only the error of the statement.

The Rust span records neither error as an `exception` event. It gets only the error status, as
[Rust spans](#rust-spans) states.

A lost lease is an outcome of the attempt, not an error. If no handler error came first, the span
then has the outcome `stale` and no error status. This rule applies to each of these cases:

- A heartbeat answer or the lease watchdog ends the lease while the handler runs.
- A heartbeat delivers a cancellation, and PostgreSQL refuses `acknowledge_cancel_v1`.
- `fail_v1` or `release_owned_v1` answers `cancel_requested`, and PostgreSQL refuses the
  acknowledgement.
- `fail_v1` or `release_owned_v1` answers `stale`, and the reconciliation settles no cause.
- `complete_v1` refuses the result, and the reconciliation settles no cause. A refused completion
  is not a handler error, so no worker sends it to `fail_v1`. Each worker reconciles it through
  `expire_owned_v1`, as [the lifecycle](lifecycle.md#after-the-handler-returns) states.

The worker raises or throws its lost-lease error, such as `StaleLeaseError` in Python,
`LeaseLostError` in Ruby, or `LeaseLostException` in the JVM and .NET. That error is not a span
error. A handler that stops for a cancellation, a deadline, an attempt timeout, a durable wait, or
the shutdown also gives no error status.

The TypeScript, Python, Go, Rust, Ruby, JVM, and .NET workers follow this rule, also for a task
without a handler. This difference stays:

- The Rust worker sets only the error status. Its span gets no `exception` event, as
  [Rust spans](#rust-spans) states. [Span and instrument
  differences](../parity.md#span-and-instrument-differences) records the decision.

An error can hold any text, also a value of a task. Thus each `exception` event of the TypeScript,
Python, Go, Ruby, JVM, and .NET SDKs carries only two fields, and no error message or stack trace:

- `exception.type`, the type of the error
- `exception.escaped`, always `false`

This rule applies to each span that records an error, such as the handler, retry, enqueue,
heartbeat, and schedule synchronization spans, and the worker spans that [Worker span
errors](#worker-span-errors) names. The task option that redacts the error details does not change
it. These workers also set the error status without a status description. The Rust
handler span gets no `exception` event, as [Rust spans](#rust-spans) states.

The value of `exception.type` follows the SDK. Each worker gives `RedactedTaskError` for a handler
error of a task that redacts its error details. For other errors, the values are:

- TypeScript: a non-empty string `code` or a number `code` other than `0` and `NaN`, else a
  non-empty string `name`, else `Error`. This is the choice of the `recordException` of
  OpenTelemetry for these values. The adapter does not convert a `code` of another type to text,
  because that conversion can give any text. A thrown value that is not an `Error` gives `string`.
  A string `code` or `name` goes into the event as it is, so an application must not put a value of
  a task in them.
- Go: the type of the error, such as `*pgconn.PgError`. This is the choice of the `RecordError` of
  OpenTelemetry.
- Python: the short name of the exception type. The handler span reads `raised.__class__.__name__`.
- Ruby: the full name of the exception type, or of its first named parent type. The handler span
  reads `error.class`.
- JVM and .NET: the full name of the exception type on the spans of the worker, and the short name
  on the queue spans. Thus the handler span and the retry span give the same name for an error of
  `fail_v2`.

If a Python or Ruby error reports a different type, the handler span can differ from the other
worker spans. Those spans read the runtime type. The `workhorse.worker.registration_failed` log
record also uses the reported type in both SDKs. Python does the same for
`workhorse.handler.batch_evidence_failed`. Ruby does the same for `workhorse.worker.reporter_failed`
and `workhorse.worker.shutdown_settlement_failed`. See [Span and instrument differences](../parity.md#span-and-instrument-differences).

A span that does not record gets no event, and the TypeScript adapter then does not read the error.

Before [SM-2116](https://linear.app/stablemates/issue/SM-2116), a TypeScript event could also carry
`exception.message` and `exception.stacktrace`, and a Go event carried `exception.message`. The Go
worker also set a status description, such as `handler failed` or the text of a failed statement.

#### Worker span errors

A trace query or an alert on the error status must find each failed step of a worker that a span
covers, in each SDK. If an error leaves one of these spans, the span gets the error status and one
`exception` event, in the form that [Handler span status](#handler-span-status) states:

- `workhorse.claim`
- `workhorse.complete`
- `workhorse.retry`
- `workhorse.recovery`
- `workhorse.maintenance`

The TypeScript `withSpan` helper marks the span. The Python `start_span`, the Ruby `Telemetry.span`,
the JVM `WorkerTelemetry`, and the .NET `WorkerTelemetry.SpanFailed` mark it in the same way. Each
error that leaves the span counts, for example a failed statement, a lost connection, or an answer
that the worker cannot read. A failed meter value is not such an error, because each SDK discards it
([Metric failures](#metric-failures)). A span that ends without an error keeps the unset status. The
handler span does not use this rule, because [Handler span status](#handler-span-status) states its
own rule. An error outside these five spans marks none of them. For example, the Python, Ruby, JVM,
and .NET claim span covers the read of the queue tier, but the TypeScript tier read has no span.

These cases have a different result:

1. A closed claim gate is not a claim error. The heartbeat connection can close the gate after the
   claim took its connection. The TypeScript, Python, and Ruby claims then end with
   `HeartbeatGateClosedError`, `_ClaimGateClosed`, or `ClaimWithdrawn`, and the claim span ends
   without the error status. The JVM and .NET claims return no task in this case, and no error
   leaves the span.
2. If PostgreSQL refuses a fused completion with `P1007`, the worker uses `complete_v1` regardless
   of the error detail. The Python, Ruby, JVM, and .NET workers do this in one `workhorse.complete`
   span. TypeScript emits one span for each statement. The refusal does not mark the span of the
   fused statement. A direct call of `Queue.completeAndClaim` still rejects with
   `FastTierUnsupportedError`.
3. The TypeScript, Python, Ruby, JVM, and .NET workers read the retry delay before the
   `workhorse.retry` span starts. Thus an error of the retry delay marks only the handler span.
4. The Python, Ruby, JVM, and .NET `workhorse.recovery` span also covers the background routines of
   its pass, as [Span and instrument differences](../parity.md#span-and-instrument-differences)
   states. Thus a failed `run_maintenance_v1` marks the recovery span and the maintenance span of
   the pass. A failed TypeScript `runMaintenance` marks only its own maintenance span.
5. The Go `workhorse.retry` span gets the same error status and `exception` event. The Go worker
   emits none of the other four spans.
6. The Rust `workhorse.retry` span gets the error status and a status description, and no
   `exception` event ([ADR 0074](../decisions/0074-shape-the-rust-sdk-as-one-python-shaped-crate.md)).
   The Rust worker emits none of the other four spans.

Before [SM-2113](https://linear.app/stablemates/issue/SM-2113) and
[SM-2117](https://linear.app/stablemates/issue/SM-2117), only the TypeScript worker marked these
spans, and the Go and Rust workers marked a failed retry write. The Python, Ruby, JVM, and .NET
spans ended without the error status.

#### Go spans

The Go worker emits the `workhorse.handler` consumer span and the `workhorse.retry` span. It reads
the global tracer provider each time it starts one of them. If the process registered no tracer
provider, the worker starts no span, and the handler gets the context of the worker without a new
span. `go/internal/otelglobal` makes this check for the `*global.tracerProvider` delegate as it does
for the meter provider. Thus a provider that another package registered before the Workhorse
package started also gets the spans. The handler span carries these attributes:

- `workhorse.queue.name`
- `workhorse.task.id`
- `workhorse.task.type`
- `workhorse.task.attempt`
- the bounded `workhorse.handler.outcome`

The handler span outcome has the values of the TypeScript span, not the metric outcome. A
`fail_v1` or `release_owned_v1` answer sets the status that PostgreSQL returned, such as `ready`,
`scheduled`, or `released`. A reconciliation sets the cause that it settled. A lost lease is `stale`,
and an attempt timeout is `timeout_exceeded`. A cancellation that a heartbeat or an expiry
request delivered is `canceled` only after PostgreSQL accepts its acknowledgement. A refused
acknowledgement is `stale`, and a failed request is `unknown`. If the reconciliation fails, the
span and the duration metric both have the outcome `unknown`.

The `workhorse.retry` span is a child of the handler span. It carries `workhorse.task.id`,
`workhorse.task.type`, `workhorse.task.attempt`, and `workhorse.retry.outcome`, as the TypeScript
span does. `startRetrySpan` in `go/telemetry.go` starts it in two cases:

1. `writeFailure` sends a handler failure to `fail_v1`. The span covers the write, its metrics, and
   its log record. `workhorse.retry.outcome` is the state that `fail_v1` returns, also when that
   state starts no attempt. If the write fails, the span has the error status.
2. `expireOwnedOnce` gets an answer from `expire_owned_telemetry_v1` with a `retry_state` that is
   not null. The span then records that state as `workhorse.retry.outcome`, and the worker adds one
   to `workhorse.tasks.retried`.

The Go worker does not emit `workhorse.enqueue`, `workhorse.claim`, `workhorse.complete`,
`workhorse.heartbeat`, `workhorse.recovery`, `workhorse.maintenance`, or
`workhorse.schedule.synchronize`.

#### Python spans

The Python `Worker` and `AsyncWorker` emit `workhorse.claim`, `workhorse.handler`, `workhorse.retry`,
`workhorse.complete`, `workhorse.recovery`, and `workhorse.maintenance`. They have the same names
and parent relationships as the TypeScript spans. Their attributes differ in some cases. One claim
span covers a full queue probe, and one complete span covers one task. The recovery span covers the
pass. An error that leaves a span other than the handler span marks it, as [Worker span
errors](#worker-span-errors) states. [Span and instrument
differences](../parity.md#span-and-instrument-differences) lists each difference.

The Python worker does not emit `workhorse.heartbeat`. It records a rejected heartbeat only as a log
record and in `workhorse.worker.heartbeat.failure`.

The worker emits one `workhorse.maintenance` span for each maintenance pass, with
`workhorse.maintenance.operation` set to `tick`. If the background routines are due, they run in
the same pass and in the same span. The span gets no `background_routines` operation. A
`workhorse.recovery` child span covers the tick and also the routines of that pass. A
`workhorse.maintenance.completed` log record of a routine phase carries the operation
`background_routines`, but only if the phase changed rows or returned an error.

The Python queue emits no span. Thus it does not emit `workhorse.enqueue`: `Queue.enqueue_many`
and `AsyncQueue.enqueue_many` store the context of the caller, as [Trace context
propagation](#trace-context-propagation) states. It also does not emit
`workhorse.schedule.synchronize`: `Queue.sync_schedules` and `AsyncQueue.sync_schedules` write only
the `workhorse.schedules.synchronized` log record.

`python/src/workhorse/_telemetry.py` exports `TRACE_ATTRIBUTE_COUNT_LIMIT = 8` and
`METRIC_ATTRIBUTE_CARDINALITY_LIMIT = 2,000`.

The `stablemates-workhorse[telemetry]` extra installs `opentelemetry-api` but no SDK. In both of
these cases, worker behavior does not change:

- If the API extra is absent, the module supplies local no-op instruments.
- If the API is present without an SDK, the OpenTelemetry providers stay no-ops.

#### Rust spans

The Rust worker emits the `workhorse.handler` consumer span and the `workhorse.retry` span.
`telemetry::handler_span` and `telemetry::retry_span` create them as `tracing` spans. With the
`opentelemetry` feature, a `tracing-opentelemetry` layer that the application installs exports them.
The handler span carries `workhorse.queue.name`, `workhorse.task.id`, `workhorse.task.type`, and
`workhorse.task.attempt`. The worker sets the span status by the rule that
[Handler span status](#handler-span-status) states, also for a task without a handler.
`fail_with_state` records the handler error before the `fail_v1` write. `lease_lost_is_an_outcome`
records a failed statement after the settlement. The worker sets only `otel.status_code`, so the
span gets no `exception` event and no status description.

The handler span also carries the bounded `workhorse.handler.outcome` (SM-2109). The span declares
it empty, and `SpanOutcome::record` in `rust/src/worker/execute.rs` records it when the attempt
settles. It has the values of the Go span, as [Go spans](#go-spans) states. Thus a `fail_v2` or
`release_owned_v1` answer gives the status that PostgreSQL returned, such as `ready`, `scheduled`,
or `released`. If the reconciliation fails, the span outcome is `unknown`.

The `workhorse.retry` span is a child of the handler span. It carries `workhorse.task.id`,
`workhorse.task.type`, `workhorse.task.attempt`, and `workhorse.retry.outcome`, as the TypeScript
span does. The worker creates it in two cases:

1. `write_failure` sends a handler failure to `fail_v1`. The span covers the write, its metrics,
   and its log record. `workhorse.retry.outcome` is the state that `fail_v1` returns, also when that
   state starts no attempt. If the write fails, the worker sets the span status to error.
2. `expire_owned_once` gets an answer from `expire_owned_telemetry_v1` with a `retry_state` that is
   not null. The span then records that state as `workhorse.retry.outcome`, and the worker adds one
   to `workhorse.tasks.retried`.

The Rust worker does not emit `workhorse.enqueue`, `workhorse.claim`, `workhorse.complete`,
`workhorse.heartbeat`, `workhorse.recovery`, `workhorse.maintenance`, or
`workhorse.schedule.synchronize`.

#### Ruby spans

The Ruby worker emits `workhorse.claim`, `workhorse.handler`, `workhorse.retry`,
`workhorse.complete`, `workhorse.recovery`, and `workhorse.maintenance`. They have the same
attributes and parent relationships as the Python spans. The worker emits spans only when the
application loads `opentelemetry-api`. As in Python, one `workhorse.maintenance` span with the
operation `tick` covers each maintenance pass, also the background routines of that pass. Each pass
runs the tick, so its `workhorse.recovery` child span also covers those routines.

The Ruby worker does not emit `workhorse.heartbeat`. It records a rejected heartbeat only as a log
record and in `workhorse.worker.heartbeat.failure`. The Ruby queue emits no span. Thus it emits no
`workhorse.enqueue` span, and `Queue#sync_schedules` emits no `workhorse.schedule.synchronize`
span. `Queue#sync_schedules` writes only the `workhorse.schedules.synchronized` log record.

#### JVM spans

The Java worker and queue emit `workhorse.enqueue`, `workhorse.claim`, `workhorse.handler`,
`workhorse.retry`, `workhorse.complete`, `workhorse.recovery`, `workhorse.maintenance`, and
`workhorse.schedule.synchronize`. `run.workhorse.internal.telemetry.Names` declares these names. The
`workhorse.enqueue` span has the TypeScript attributes: the queue when every request names one
queue, the task type of a single request, and `workhorse.enqueue.count`. `Queue.syncSchedules` emits
`workhorse.schedule.synchronize` with `workhorse.schedule.definition_count`.

`run.workhorse.internal.telemetry.Telemetry` exports `TRACE_ATTRIBUTE_COUNT_LIMIT = 8` and
`MAX_TRACE_CONTEXT_BYTES = 1,024`. The Java SDK does not emit `workhorse.heartbeat`. As in Python,
one `workhorse.maintenance` span with the operation `tick` covers each maintenance pass, also the
background routines of that pass. Each pass runs the tick, so its `workhorse.recovery` child span
also covers those routines.

#### .NET spans

The .NET worker and queue emit `workhorse.enqueue`, `workhorse.claim`, `workhorse.handler`,
`workhorse.retry`, `workhorse.complete`, `workhorse.recovery`, and `workhorse.maintenance`. `Workhorse.Internal.Telemetry.Names` declares these names. They come from
a `System.Diagnostics.ActivitySource` named `workhorse`. An application that uses OpenTelemetry
adds it with `AddSource("workhorse")`. The `workhorse.enqueue` span has the attributes of the JVM
span.

`Instrumentation` holds `TraceAttributeCountLimit = 8` and `MaxTraceContextBytes = 1,024` as
internal constants. The .NET SDK does not emit `workhorse.heartbeat` or
`workhorse.schedule.synchronize`. As in Python, one `workhorse.maintenance` span with the operation
`tick` covers each maintenance pass, also the background routines of that pass. Each pass runs the
tick, so its `workhorse.recovery` child span also covers those routines.

### Structured logs

The TypeScript runtime submits vendor-neutral structured records to `WorkhorseTelemetryProvider`.
The OpenTelemetry adapter emits them through `@opentelemetry/api-logs`. Each other SDK writes the
same event names through the log channel of its language. If no logger of the application wins, a
worker writes each worker record to standard output as one JSON line
([Standard output records](#standard-output-records)):

| SDK        | Worker records                                                                          | Queue and `Admin` records                                                              |
| ---------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| TypeScript | The registered `WorkhorseTelemetryProvider`. Without one, JSON lines on standard output | The registered provider. Without one, no record.                                       |
| Python     | The OpenTelemetry logger provider. Without one, JSON lines on standard output           | The application provider. Without one, no record.                                      |
| Go         | `WorkerOptions.Logger`. Without one, JSON lines on standard output                      | `Queue.WithLogger` and `Admin.WithLogger`. Without one, they write no record.          |
| Rust       | `tracing`. Without a subscriber, JSON lines on standard output                          | `tracing`. Without a subscriber, they write no record.                                 |
| Ruby       | The `logger:` of `Worker.new`. Without one, JSON lines on standard output               | The `logger:` of `Queue.new` and `Admin.new`. Without one, they write no record.       |
| JVM        | `Builder.logger`, else OpenTelemetry, else JSON lines on standard output                | OpenTelemetry only, as [JVM logs](#jvm-logs) states.                                   |
| .NET       | `ILogger` of `WorkerOptions.LoggerFactory`. Without one, JSON lines on standard output  | `QueueOptions.LoggerFactory` and `AdminOptions.LoggerFactory`. Without one, no record. |

[Worker log differences](../parity.md#worker-log-differences) lists the events that only the
TypeScript SDK writes, and the details of the records that differ.

A log record observes an operation, so a logger failure must not change the operation. If the
logger throws or raises, the TypeScript `emitLog`, the Python `emit_log`, the Ruby `Telemetry.log`,
and the JVM `Telemetry.log` and `Worker.log` stop the failure, and the record is lost. The queue,
`Admin`, dashboard, or worker operation then returns its usual result, and the handler runs.

The Python, Ruby, and JVM queues check that the logger is enabled before they build the attributes
of a record. The Python queue uses `Logger.enabled` of the OpenTelemetry API. The Ruby queue
compares the event severity with the `level` of its logger. The JVM queue uses `Logger.isEnabled`.

A one-pass call, such as `runOnce()` or `run_once`, is not a run. Each of the seven workers writes
`workhorse.worker.started` and `workhorse.worker.stopped` only for a run. A run writes
`workhorse.worker.started` first, before its readiness check and its first registration. It writes
`workhorse.worker.stopped` only when it ends without an error.
`workhorse.task.execution_finished` states a known outcome. If the settlement of an attempt fails,
also the acknowledgement of a cancellation, the attempt has no outcome, and the worker writes no
execution record for it. A cancellation that a heartbeat delivered and that PostgreSQL refuses to
acknowledge also leaves the attempt without an outcome. The worker still writes
`workhorse.handler.finished`. A write after the shutdown that settled the attempt gives it an
outcome, so the worker writes the execution record also then. For one attempt, each of the seven
workers writes `workhorse.task.execution_finished` first and `workhorse.handler.finished` last.

Each worker writes `workhorse.task.failure_processed` inside the `workhorse.retry` span. A logger
that reads the current trace context can attach the trace ID and span ID of that span to the record.
For this write, Ruby and the JVM update `workhorse.tasks.failed` and `workhorse.tasks.retried`
after the span ends. The other five workers update these counters inside the span.
If `release_owned_v1` answers `stale`, each worker writes `workhorse.task.release_processed` before
it starts the reconciliation. The record gives the release status, not the result of the check.
The [settlement records and spans](../parity.md#settlement-records-and-spans) table explains why
Go and Rust can write two acknowledgement records during that check.

A heartbeat can deliver a cancellation before the worker calls `acknowledge_cancel_v1`. The
`workhorse.handler` span gets the outcome `canceled` only after PostgreSQL accepts that
acknowledgement. If the acknowledgement is not accepted, the worker settled nothing, and lease
recovery settles the task later:

| Acknowledgement       | Span outcome | `workhorse.handler.duration` | `workhorse.handler.executions` |
| --------------------- | ------------ | ---------------------------- | ------------------------------ |
| PostgreSQL accepts it | `canceled`   | `canceled`                   | `canceled`                     |
| PostgreSQL refuses it | `stale`      | `unknown`                    | not counted                    |
| The statement fails   | `unknown`    | `unknown`                    | not counted                    |

The table describes each of the seven workers. A refused acknowledgement gives the span no error status, as
[Handler span status](#handler-span-status) states. The table covers the direct settlement of a
delivered cancellation. During the reconciliation of a refused settlement, a refused acknowledgement
is a lost lease: the metric outcome is `lease_lost` and the span outcome is `stale`, as
[the lifecycle](lifecycle.md) states. This rule also applies when a heartbeat delivered the
cancellation before the reconciliation.

The TypeScript dashboard calls the queue for a cancel, a signal, or a human decision, so the queue
writes `workhorse.task.cancellation_processed`, `workhorse.task.signal_processed`, or
`workhorse.task.human_wait_processed`. The .NET dashboard also calls its queue. The Python, Go,
Rust, Ruby, and Java dashboards run the statement themselves, and they write the same record. The
Go dashboard writes it to `slog.Default()`, as its host error records. The Ruby dashboard writes it to the `logger:` of
`Dashboard.new`, which it also gives to its `Admin`. Without a logger, the Ruby dashboard writes no
record. No host writes `workhorse.task.signal_processed` for a signal conflict.

A failing logger never changes the result of an operation. The Go SDK drops a record whose
`slog.Handler` panics. The Rust SDK writes each record through one of two internal macros:
`worker_log!` for a worker record and `log_event!` for each other record. Each macro stops a panic
of the `tracing` subscriber, and `worker_log!` also stops a failure of the standard output writer.

#### Standard output records

A worker record is a record that a worker writes about its registration, its run, its claims, its
heartbeats, its settlements, its maintenance, its schedule fires, and the durable calls of a
handler context. A record of a `Queue`, `Admin`, or dashboard object that the application creates
is not a worker record, also when a handler calls that object. Each of the seven SDKs writes a
worker record to one destination: the logger of the application, or standard output. It never
writes the record to both ([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).

**Format.** Each line is one JSON object and one `\n`, with no space, no byte order mark, and no
`\r`. The keys come in this order: `timestamp`, `observedTimestamp`, `severityText`,
`severityNumber`, `eventName`, `body`, `attributes`, `resource`, and `scope`. A record without an
event name has no `eventName` key. The same input gives the same bytes in each SDK. Thus a log
aggregator reads the lines of each SDK with one JSON parse rule, for example the Splunk source type
`_json`, with `timestamp` as the time of the event.

| Key                 | Value                                                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `timestamp`         | UTC time as `YYYY-MM-DDTHH:MM:SS.mmmZ`, truncated to whole milliseconds.                                                   |
| `observedTimestamp` | The same text as `timestamp`.                                                                                              |
| `severityText`      | `DEBUG`, `INFO`, or `WARN`. A worker record at the error level of an SDK is `WARN` on standard output.                     |
| `severityNumber`    | 5, 9, or 13.                                                                                                               |
| `body`              | The fixed body of the TypeScript record.                                                                                   |
| `attributes`        | The attributes, sorted by Unicode code point. A fraction becomes an integer by truncation, and a null value drops the key. |
| `resource`          | `service.name`, from `OTEL_SERVICE_NAME` or else `unknown_service:<language>`, and `telemetry.sdk.language`.               |
| `scope`             | `{"name":"workhorse"}`.                                                                                                    |

`protocol/log-format/` holds the test vectors of the format and of the environment variables. Its
[README](../../protocol/log-format/README.md) states how each SDK test reads them.
`scripts/log-format-gate.ts` (`pnpm test:log-format`) runs one probe for each SDK against
PostgreSQL and compares the lines with `protocol/log-format/gate-expected.json`.

**Threshold.** `WORKHORSE_LOG_LEVEL` sets the threshold of standard output only. A logger of the
application keeps its own level.

| `WORKHORSE_LOG_LEVEL` | Standard output gets      |
| --------------------- | ------------------------- |
| Not set, or empty     | `INFO` and `WARN` records |
| `debug`               | All records               |
| `info`                | `INFO` and `WARN` records |
| `warn`                | `WARN` records            |
| `off`                 | No record                 |

The comparison ignores the case of ASCII letters only. The worker constructor reads the variable,
also when the application gives a logger. Another value stops the constructor with
`WORKHORSE_LOG_LEVEL must be debug, info, warn, or off`. No API option overrides the variable. An
application that wants control in code gives Workhorse a logger.

**The logger of the application wins.** The table above names the logger option of each SDK. Only
that option or a provider registration is a signal. No SDK reads the configuration of a logging
library. TypeScript, Python, Rust, and the JVM decide for each record, so a provider that the
application registers after it creates the worker gets the next record. Go, Ruby, and .NET decide
in the worker constructor. Each SDK also has an opt-out in code, for example a Go logger with
`slog.DiscardHandler` or the .NET `NullLoggerFactory.Instance` (ADR 0131, section 3.2).

**Write path.** Each process has one writer, which all its workers share. Except in Node.js, the
writer writes each line on the thread that writes the record, under one lock of the process, and
waits for the write. It has no deadline, no queue, and no writer thread, as the console logger of
each language. In each SDK other than TypeScript, the line is complete on standard output when the
call that writes the record returns. The writer has no drain and no exit hook. A forced exit from
another thread, such as `System.exit` or `os._exit`, can cut the last line.

| SDK        | Write path                                                                   |
| ---------- | ---------------------------------------------------------------------------- |
| TypeScript | `process.stdout.write`, with the memory limit below                          |
| Python     | `os.write` on descriptor 1, in a loop                                        |
| Go         | `(*os.File).Write` on a duplicate of descriptor 1 with a number of 3 or more |
| Rust       | `std::io::stdout().lock().write_all`                                         |
| Ruby       | `STDOUT.flush`, then `STDOUT.syswrite` in a loop                             |
| JVM        | One `FileOutputStream` of `FileDescriptor.out`                               |
| .NET       | One `Stream` from `Console.OpenStandardOutput()`                             |

**A stalled reader slows the worker.** If the reader of standard output stalls, each write waits,
and each other thread that writes a record waits for the lock. A heartbeat can then be late, and a
stop can take longer than the shutdown grace. This is an exception to rule 8 of
[ADR 0071](../decisions/0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md): a
wait for a log write on the stop path has no deadline. Each host logger that the SDKs accept has
the same exposure, and a container runtime or a log agent reads standard output continuously. At
the default threshold, an accepted heartbeat writes no record. The mitigation is
`WORKHORSE_LOG_LEVEL=off`, or a logger of the application with its own buffer.

**The platform keeps the lines.** The writer keeps no copy of a line, and it rotates no file. The
platform that collects standard output keeps the lines. The default log driver of Docker,
`json-file`, does not rotate its files by default. Thus a deployment sets the `max-size` and
`max-file` options of that driver, or uses another log driver.

**Write errors and a closed output.** An error of the encoder or the writer never reaches worker
code, a handler, or an application callback. If a write fails with `EPIPE`, `EBADF`, or a closed
handle, the writer turns off the route for the life of the process. It reports
`Workhorse stopped writing log records because standard output is closed` once to standard error,
and the workers continue. After another error, such as `EIO`, the writer drops the rest of that line
and reports the first such failure once. The .NET writer cannot detect a closed pipe, and the Rust
writer cannot detect a closed descriptor 1, because the runtime hides the error. Then each later
record costs one encode and one write. A non-blocking standard output is not supported: the Python,
Rust, and JVM writers lose a line that gets `EAGAIN`. [Worker log
differences](../parity.md#worker-log-differences) lists these differences, and the limits of a
Python or Ruby worker in a forked child.

**The Node.js limit.** The TypeScript writer calls `process.stdout.write`. The Node.js 24
documentation ("A note on process I/O") gives the write mode of each output:

| Output           | POSIX        | Windows      |
| ---------------- | ------------ | ------------ |
| A file           | Synchronous  | Synchronous  |
| A terminal (TTY) | Synchronous  | Asynchronous |
| A pipe or socket | Asynchronous | Synchronous  |

A synchronous write blocks the event loop until the write completes. An asynchronous write keeps the
bytes in the buffer of `process.stdout` while the reader does not keep up. Thus the writer has a
drop threshold of 1,048,576 bytes (1 MiB). Before each line, it reads
`process.stdout.writableLength`. If that value is above 1,048,576, the writer drops the line and
counts it. Else it writes the line. Before the next line that it writes after a drop, it writes one
`workhorse.log.records_dropped` record at `WARN` with the count in `workhorse.log.dropped_records`.

The threshold is not a hard cap. A buffer of exactly 1,048,576 bytes accepts the next line, so the
buffer can hold 1 MiB, one accepted line, and one drop record. Only the TypeScript standard output
writer writes the drop record. It is not a member of `WorkhorseLogEvent`, and no provider gets it.
Lines that are still in the buffer when the process calls `process.exit` are lost.

#### JVM logs

The Java worker writes each worker record to one destination. It selects the destination for each
record, in this order
([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section
3.1):

1. If the application called `Worker.Builder.logger`, the record goes to that `System.Logger` only.
2. Else, if the OpenTelemetry instance of the worker telemetry has a logs bridge other than
   `LoggerProvider.noop()`, the record goes to OpenTelemetry only. The worker reads the instance
   for each record, so a `GlobalOpenTelemetry` that the application registers after it builds the
   worker gets the next record.
3. Else the record goes to standard output as one JSON line, at or above the threshold of
   `WORKHORSE_LOG_LEVEL`.

A root handler of `java.util.logging` does not count as a logger. An application that wants its
`java.util.logging` or SLF4J backend calls `Worker.Builder.logger`, for example with
`System.getLogger("run.workhorse.Worker")`. `workhorse.worker.run_failed`, which the worker writes
after a run of `start()` fails, and `workhorse.worker.reporter_failed` take the same route. The
internal queue of a worker selects the route of each enqueue record when it writes that record, so
the rows of one batch can take different routes.

A `System.Logger` gets each record through `log(level, null, text, attributes)`. The text is the
body and the attributes. The one parameter is an unmodifiable map of the attributes, with
`event.name` first.

The Spring Boot starter calls `Worker.Builder.logger` with an adapter on the SLF4J logger
`run.workhorse.Worker` when the context has no `OpenTelemetry` bean and no `WorkhorseTelemetry`
bean. The adapter gives SLF4J the body as the log text, and each attribute as a key-value pair of
the fluent API of SLF4J 2. With one of these beans, the starter gives no logger. The worker uses the
`WorkhorseTelemetry` bean if the context has one. Else, if the context has one `OpenTelemetry` bean
that Spring can select (the only one, or the `@Primary` one), the starter makes the telemetry on
that bean. Else the worker uses the default telemetry, which reads `GlobalOpenTelemetry`. If the
OpenTelemetry instance of the selected telemetry has no logs bridge, the worker writes each record
to standard output. A `WorkerCustomizer` bean that calls `builder.logger(...)` runs later, so its
logger wins.

On the OpenTelemetry route, `Telemetry.log` uses `io.opentelemetry.api.logs` of the optional
OpenTelemetry API. It sets the event name, the severity, the severity text, and the body, and keeps
the current context. The worker maps the `System.Logger` levels to severities in this way, on the
OpenTelemetry route and on standard output:

| `System.Logger` level | Severity |
| --------------------- | -------- |
| `TRACE`, `DEBUG`      | Debug    |
| `INFO`                | Info     |
| `WARNING`, `ERROR`    | Warning  |

A `System.Logger` from `Worker.Builder.logger` keeps the level of the record, so it gets
`workhorse.worker.run_failed` and `workhorse.worker.reporter_failed` at `ERROR`.

`Telemetry.log` emits a record only for an event name in `Names.LOG_EVENTS`. That set holds the
`WorkhorseLogEvent` union and the five worker events that only the JVM writes:
`workhorse.task.release_failed`, `workhorse.worker.claim_isolation`,
`workhorse.worker.claims_abandoned`, `workhorse.worker.run_failed`, and
`workhorse.worker.stop_step_abandoned`. It also holds `workhorse.connection.release_failed`, which
is a worker record when the internal queue of a worker writes it, for example in a task group add
of a handler context. A queue or `Admin` object of the application writes that record to
`System.Logger` only. Thus each worker record has an OpenTelemetry form. The attributes of these
events are constants of `Names`, and `api/telemetry.txt` lists them: `workhorse.worker.claims`,
`workhorse.worker.stop_step`, and `workhorse.isolation_level`. Only one worker record has no event
name: the warning for a cancellation callback that throws. It goes to OpenTelemetry without an event
name. No JVM worker, queue, or `Admin` record gives a throwable to
`System.Logger`. A diagnostic record, such as `workhorse.worker.run_failed` or
`workhorse.connection.release_failed`, writes `error.type` only, because the error text and the
stack trace can hold application data.

The queue and `Admin` emit their events only to OpenTelemetry. The queue emits the enqueue,
debounce, and throttle events, `workhorse.task.cancellation_processed`,
`workhorse.task.signal_processed`, `workhorse.task.human_wait_processed`, and
`workhorse.schedules.synchronized`. `Admin` emits the queue administration and redrive events.
`Admin(ConnectionSource, WorkhorseTelemetry)` selects the telemetry instance, and
`Admin(ConnectionSource)` uses `WorkhorseTelemetry.global()`, as `QueueOptions` does. The worker
has an internal queue for the task group add of a handler context. Each record of that queue, such
as an enqueue record, is a worker record and goes to the destination of the worker.

#### .NET logs

The .NET worker logs through `ILogger` from `Microsoft.Extensions.Logging.Abstractions`. It gets its
logger from `WorkerOptions.LoggerFactory`. Without a factory, it writes each worker record to
standard output as one JSON line
([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)). A
factory always wins, also `NullLoggerFactory.Instance`, which is the opt-out in code.
`WORKHORSE_LOG_LEVEL=off` is the opt-out in the environment. The .NET console stream hides
`EPIPE`, so the worker cannot detect a closed standard output. It continues, and each later record
costs one encode and one write that does nothing. The internal types
`WorkerLog`, `DurableLog`, and `ClientLog` declare each record. The `EventId` name of a record is
its Workhorse event name, such as `workhorse.task.heartbeat_rejected`. The `Workhorse.Hosting`
package logs its own `workhorse.hosting.*` events with `LoggerMessage`.

The .NET `Queue` and `Admin` log in the same way through `QueueOptions.LoggerFactory` and
`AdminOptions.LoggerFactory`. Without a factory, they log nothing. `Workhorse.Hosting` gives the
worker, the queue, and `Admin` the logger factory of the container. A queue options object that
names a factory keeps it. The worker writes `workhorse.leases.recovered` from the `recover` phase
of its maintenance tick, as the workers of the other six SDKs do.

Each record of the `Workhorse` package carries the values of the TypeScript record under the
TypeScript keys, as the other six SDKs do (SM-2064). A task record carries `workhorse.task.id`,
`workhorse.task.type`, `workhorse.task.attempt`, `workhorse.queue.name`, and
`workhorse.worker.id`. `workhorse.worker.queues` is a list value. The rendered text of the record
states the values, and `{OriginalFormat}` is the template with one hole for each key. A value that
only the TypeScript body states, such as the place of a worker pause, is in the rendered text only.
A record
of the `Workhorse` package never carries an exception, because the exception holds the error
message. A diagnostic record carries `error.type`, the full name of the exception type. The
[ADR 0107 amendment of 2026-11-23](../decisions/0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md#amendment-a-log-record-carries-the-keys-of-the-other-sdks-2026-11-23)
states the rule. Two packages give the
exception to `ILogger` by design. `Workhorse.Hosting` gives it in `workhorse.hosting.worker_failed`,
because that record is the only place where an operator sees why the host stopped. The
`Workhorse.AspNetCore` dashboard host gives it for a failed authorizer, compatibility check, or
procedure, because the answer of the dashboard hides a driver error and the log must keep it
(SM-1473). The Rust and JVM dashboards keep the error text in their logs for the same reason. If the logger
of the dashboard host throws, the dashboard drops that record and answers as before.

If the `ILogger` of the application throws, the .NET worker, queue, `Admin`, `Workhorse.Hosting`,
and the dashboard host drop that record. A logger factory that throws gives a logger that writes
nothing.
The result of the operation does not change, and a handler still runs.

The .NET SDK has no OpenTelemetry logs dependency. It emits no OpenTelemetry log record itself.

#### Severity coverage

| Severity | Records cover                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Debug    | Enqueue acceptance and replay, claims, accepted heartbeats, handler registration and execution boundaries, task completion, checkpoints, progress, schedule replay, and worker deregistration.                                                                                                                                                                                                                                                                                                                                                                                     |
| Info     | Queue and worker lifecycle, final execution outcomes, rejected heartbeats, rejected completion and failure, cancellation, durable waits, promotion and recovery, schedule changes, redrive, and maintenance that changes rows or returns an error.                                                                                                                                                                                                                                                                                                                                 |
| Warning  | Handlers that catch a durable-wait suspension signal and then return or throw another error, a claimed task that has no handler, batch evidence that the worker cannot record, a worker that polls without a notification listener, a reporter callback that fails, a completion or a release after the shutdown abort that fails, a maintenance pass or a claim that waits longer than the stop budget, a heartbeat round that renews a lease with less than one heartbeat interval left, a heartbeat round that fails, and a Django connection that does not close after a task. |

#### Debug event names

- `workhorse.task.enqueued`
- `workhorse.task.enqueue_replayed`
- `workhorse.task.debounced`
- `workhorse.task.debounce_rejected`
- `workhorse.task.throttled`
- `workhorse.task.claimed`
- `workhorse.task.heartbeat_accepted`
- `workhorse.task.checkpoint_permit`
- `workhorse.task.checkpoint_saved`
- `workhorse.task.progress_updated`
- `workhorse.handler.registered`
- `workhorse.handler.started`
- `workhorse.handler.finished`
- `workhorse.task.completed`
- `workhorse.schedule.fire_replayed`
- `workhorse.worker.registered`
- `workhorse.worker.deregistered`

The worker sends `workhorse.task.checkpoint_permit` at `DEBUG` with body `Checkpoint permit decided`
once for the initiating call's final confirmed [decision](data-model.md#checkpoint-permits).
`denied` alone, other callers that share the result, and resends add no record. A save still has
its own `workhorse.task.checkpoint_saved` record.

The string attributes are `workhorse.task.id`, `workhorse.task.type`, `workhorse.queue.name`,
`workhorse.worker.id`, `workhorse.checkpoint.name`, `workhorse.budget.name` and
`workhorse.operation.status`. `workhorse.task.attempt` and `workhorse.checkpoint.permit.cost` are
integers. The record excludes input, result, exception text and the suspension marker. The permit
adds no metric labels.

#### Info event names

- `workhorse.tasks.promoted`
- `workhorse.leases.recovered`
- `workhorse.queue.paused`
- `workhorse.queue.resumed`
- `workhorse.queue.tier_set`
- `workhorse.queue.purged`
- `workhorse.schedules.synchronized`
- `workhorse.schedule.fired`
- `workhorse.tasks.redrive_processed`
- `workhorse.task.run_now_requested`
- `workhorse.task.cancellation_processed`
- `workhorse.task.cancellation_acknowledged`
- `workhorse.task.redrive_processed`
- `workhorse.task.wait_processed`
- `workhorse.task.signal_processed`
- `workhorse.task.human_wait_processed`
- `workhorse.task.child_processed`
- `workhorse.task.release_processed`
- `workhorse.handler.batch_dispatched`
- `workhorse.task.completion_rejected`
- `workhorse.task.failure_processed`
- `workhorse.task.heartbeat_rejected`
- `workhorse.task.ownership_expired`
- `workhorse.task.execution_finished`
- `workhorse.worker.paused`
- `workhorse.worker.resumed`
- `workhorse.worker.registration_failed`
- `workhorse.worker.started`
- `workhorse.worker.stop_requested`
- `workhorse.worker.stopped`

`workhorse.retention_policy.synchronized`, `workhorse.maintenance_policy.synchronized`, and
`workhorse.cold_export_policy.synchronized` record successful configuration changes at info.

`workhorse.task.completed` is a debug record in each channel. A continuation emits no such debug
record. In both cases a successful task gives one info
record, `workhorse.task.execution_finished`
([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md),
section 6).

#### Conditional events

| Event                              | Severity and condition                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workhorse.maintenance.completed`  | Info. Workhorse emits it only when the phase changes rows or returns an error. Successful no-ops and skipped advisory locks emit no log. Maintenance counters and duration histograms still record them. Each worker emits it for the phases of `tick_v1`, with the operation `tick`, and for the phases of `run_maintenance_v1`, with the operation `background_routines`. |
| `workhorse.leases.recovered`       | Info. Each worker emits it when the `recover` phase of `tick_v1` changes rows. `Queue.recoverExpired` in TypeScript also emits it.                                                                                                                                                                                                                                          |
| `workhorse.worker_registry.pruned` | Debug when no stale registrations exist. Info when PostgreSQL removes registrations.                                                                                                                                                                                                                                                                                        |

#### Warning event names

- `workhorse.handler.signal_swallowed` carries bounded task and worker identity plus
  `workhorse.handler.outcome`. The value is `suspended` after a suspension and `succeeded` after a
  continuation. The warning never carries the swallowed value or error. Each of the seven workers
  emits it when a handler returns a value or reports a different error instead of the exit signal
  ([Worker suspension](lifecycle.md#worker-suspension)).
- `workhorse.handler.missing` carries `workhorse.task.id`, `workhorse.task.type`,
  `workhorse.task.attempt`, `workhorse.queue.name`, and `workhorse.worker.id`. The worker emits it
  when it claims a task of a type that it has no handler for. The worker then returns the task to
  its queue through `release_owned_v1` ([Owned release](lifecycle.md#owned-release)).
- `workhorse.handler.batch_evidence_failed` carries `workhorse.queue.name`, `workhorse.task.type`,
  `workhorse.handler.batch.full`, `workhorse.handler.batch.size`,
  `workhorse.handler.batch.evidence_phase` (`dispatch` or `failure`), `workhorse.worker.id`, and
  `error.type`. The worker emits it when it cannot record the dispatch or the failure evidence of a
  batch. The worker still calls the batch callback ([Batch evidence](lifecycle.md#batch-evidence)).
  The TypeScript worker also emits it with `error.type` `UnsupportedOperation` when its queue
  implementation has no batch evidence operation.
- `workhorse.worker.polling_only` carries `workhorse.worker.id`, `workhorse.worker.queues`, and
  `workhorse.worker.pool_max_size`, the pool maximum size that the worker found or `unknown`. If a
  continuous run starts with no notification subscription, or under the polling-only option of its
  SDK, the worker emits this event once after `workhorse.worker.started`. If a continuous run has a
  notification subscription, the worker waits up to a 5,000 ms startup grace period for `LISTEN` to
  succeed. If the listener connects within 5,000 ms, the worker emits no
  `workhorse.worker.polling_only`. If the listener is still not listening after 5,000 ms, the
  worker emits `workhorse.worker.polling_only` once for that outage. If the listener drops or stops
  after it connected, the worker emits `workhorse.worker.polling_only` at once, once for each
  disconnect. A one-pass run and a listener close during shutdown emit no
  `workhorse.worker.polling_only`.
- `workhorse.worker.statement_slow` carries `workhorse.worker.id`, `workhorse.worker.statement`
  (`maintenance` or `claim`), and `workhorse.worker.elapsed_ms`, the milliseconds that the statement
  waited at the moment of the warning. A maintenance pass or a claim that waits longer than the stop
  budget emits it once, and the statement can continue to wait after it.
  [Statement bounds](lifecycle.md#statement-bounds) states the stop budget of each SDK.

- `workhorse.worker.heartbeat_late` carries `workhorse.worker.id`, `workhorse.task.count`, the
  count of the late renewals of the round, `workhorse.heartbeat.margin_ms`, the smallest remaining
  time in whole milliseconds and at least 0, and `workhorse.heartbeat.interval_ms`, the threshold.
  Each of the seven workers emits it once for each heartbeat round that renews a lease late. The
  body is "Worker renewed leases with less than one heartbeat interval left". [Late heartbeat
  renewals](#late-heartbeat-renewals) states the rule.

- `workhorse.worker.heartbeat_round_failed` carries `workhorse.worker.id`,
  `workhorse.heartbeat.failure_reason`, and `error.type`. A worker emits it once for a heartbeat
  round that failed to renew at least one of its leases because of the failure: the lease was in the
  statement that failed, or in a statement that the round did not send. An earlier statement of the
  same round can renew other leases of that worker. A worker whose leases all got an answer before
  the failure, renewed or refused (for example `busy` or `stale`), gets no record. A refused lease
  has its own record. The body is "Heartbeat round failed; the worker retries". Each of the
  seven workers emits it, also when the metric instrument is disabled. A round writes at most one
  record for each worker
  ([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md),
  section 6.1). [Failed heartbeat rounds](#failed-heartbeat-rounds) states the metric.

  If the heartbeat's own round deadline ends the round, `error.type` is `timeout`. This rule
  applies also when the statement went out before the deadline. A timeout error of the driver keeps
  its own type, also when `workhorse.heartbeat.failure_reason` is `timeout`. Section 6.1 of ADR 0131
  lists the deadline errors of each SDK.

- `workhorse.worker.shutdown_settlement_failed` carries bounded task and worker identity and
  `error.type`. Each of the seven workers emits it when the completion or the release
  after the shutdown abort fails. The run then ends with that error, and lease recovery settles the
  task ([Shutdown deadline and failure](operations.md#shutdown-deadline-and-failure)). A lost lease
  is not a failed write. If PostgreSQL answers that settlement with a lost lease, no worker emits
  the record, and the outcome is `lease_lost` (SM-2074).

- `workhorse.worker.expiration_request_failed` carries bounded task and worker identity and
  `error.type`. Each of the seven workers emits it once for each expiry request that fails while the
  handler runs. The worker then asks again, and the handler keeps running ([Local
  timers](lifecycle.md#local-timers)). `error.type` is the type of the error. It is the error name
  in TypeScript and the type name in Python. It is the full type name in Ruby and Java, and the `%T`
  type in Go. In Rust, it is the variant of `workhorse::Error`, such as `Postgres`. The .NET worker
  logs the event name through `ILogger` without the exception. No record carries the error text. A
  heartbeat answer can report the expiry while no request of the local timer is in flight. Then the
  TypeScript worker sends its own request. It does not ask again after a failed request, and the
  record comes at settlement. A handler can end while a request of the local timer is in flight.
  Each worker then waits for its answer. If that request fails, each worker emits the record
  (SM-2067). The TypeScript and Rust records of this case have the body "Worker settles a task
  without the answer of its expiry request". In Go and Rust, the wait also ends when the lease
  watchdog ends the attempt. The worker then cancels the request and emits no record for it. Only
  the TypeScript worker gives the wait a fixed limit, 1,000 ms. If no answer comes in that time, it
  emits the record with `error.type` `timeout`. In TypeScript, either result proves nothing about
  the expiry, so `fail_v1` then settles the attempt. The Go and .NET workers write no record for a
  request that fails after the stop of the run cancels it. [Worker log
  differences](../parity.md#worker-log-differences) states which of these differences stay.

- `workhorse.django.connection_close_failed` carries bounded task and worker identity,
  `workhorse.django.database_alias`, and `error.type`. Only the Python SDK writes it, because only
  the Python SDK has a Django Tasks backend. After each task, the worker of `WorkhorseTaskBackend`
  closes the Django connections of the task thread. If the close of one alias raises an
  `Exception`, the worker emits this record and closes the other aliases. The outcome and the error
  of the task do not change. The record never carries the error message.

- `workhorse.worker.reporter_failed` carries `workhorse.worker.id`, `workhorse.worker.reporter`,
  and `error.type`. `workhorse.worker.reporter` names the reporter callback that failed:
  `registration_error`, `notification_error`, or `maintenance`. `error.type` is the type of the
  failure, such as the error class name or `panic` in Rust. The record never carries the error
  message or the value that the worker gave to the callback.

  For each callback, the worker emits the first failure and then at most one in each 60 s. The body
  states the count of the failures that the worker did not emit.
  [Reporter callbacks](lifecycle.md#reporter-callbacks) states the isolation rule.

  Each worker writes the record to one destination. A logger of the application in Go, Ruby, Rust,
  the JVM, and .NET gets it at error. The TypeScript provider and the Python and JVM OpenTelemetry
  records get it at warn. Standard output gets it at `WARN` in each SDK. No worker writes it a
  second time, for example with `console.error` or the Python `logging` module.

#### Log record attributes

The internal `logDebug`, `logInfo`, and `logWarn` functions accept the closed `WorkhorseLogEvent`
union. They set `eventName`, `severityNumber`, `severityText`, and a stable text body.

| Record kind | Attributes                                                                                                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task        | Can use `workhorse.task.id`, `workhorse.task.type`, `workhorse.task.attempt`, `workhorse.task.state`, and `workhorse.operation.status`. Owned transitions add `workhorse.worker.id`. A task record of a worker carries `workhorse.queue.name`. |
| Queue       | Use `workhorse.queue.name` and can add `workhorse.task.count`.                                                                                                                                                                                 |
| Schedule    | Can use `workhorse.schedule.namespace`, `workhorse.schedule.name`, and `workhorse.schedule.count`.                                                                                                                                             |
| Recovery    | Use `workhorse.recovery.rows_affected`, `workhorse.recovery.expired_leases`, and `workhorse.recovery.retried`.                                                                                                                                 |
| Redrive     | Can use `workhorse.redrive.target_task_id` and `workhorse.redrive.dry_run`.                                                                                                                                                                    |
| Durable     | Use the bounded status plus `workhorse.checkpoint.name` or `workhorse.wait.name`. They never use the stored value.                                                                                                                             |
| Maintenance | Use `workhorse.maintenance.operation`, `workhorse.maintenance.phase`, `workhorse.maintenance.rows_affected`, and `workhorse.maintenance.skipped_lock`. The Go warning for a failed phase adds `db.response.status_code`, the SQLSTATE.         |
| Worker      | Life-cycle records use `workhorse.worker.queues` for the complete configured queue array. Registration records can also use concurrency, active slots, draining, and pause state.                                                              |
| Handler     | Completion adds `workhorse.handler.duration_ms`.                                                                                                                                                                                               |

#### Worker registration logs

`Worker.refreshRegistration` emits `workhorse.worker.registered` in two cases:

- after the first successful registration
- when `activeSlots`, `draining`, or the PostgreSQL-owned pause result changes

The durable heartbeat still runs at `registryIntervalMs`. An unchanged refresh emits no log.

If a registration fails, the worker emits `workhorse.worker.registration_failed` at info. The record
carries `workhorse.worker.id`, `workhorse.worker.queues`, and `error.type`, the type of the error in
the language of the SDK. It never carries the error message. The worker keeps its last pause state
and gives the error to its registration reporter callback.

On restart, TypeScript, Rust, Ruby, the JVM and .NET write `workhorse.worker.started` before
the continuous run waits for registry writes of the previous run. Python writes the start record
before it checks for an earlier registration. Go writes it only after it gets the run permit.
If the context is canceled while Go waits for the permit, it writes no start or stop record.
The start record does not mean dispatch has started.
Python reports a `TimeoutError` as a registration failure if a registration from the previous run
is still in progress. Dispatch can start before the next refresh. The JVM and .NET wait for the
earlier write. The wait itself does not produce a log record. If a stop reaches its deadline during
the wait, they write `workhorse.worker.stop_step_abandoned`. See [Restart of one worker](../parity.md#restart-of-one-worker).

#### Log content limits

Logs can include task, worker, schedule, and checkpoint identity because logs are event records.

The structured lifecycle records never carry these values:

- payloads
- results
- error messages
- cancellation reasons
- idempotency keys
- progress and checkpoint values

A diagnostic record of the worker names the kind of an error in `error.type`, not its text. Other
records keep the error text by design. They go to the log channel of the host, or to standard
error. The answer of a dashboard hides a driver error, which can name the database host, user, or
path, so the log keeps it (SM-1473).

Each dashboard host keeps the error text when the compatibility check fails before it gives a
verdict. A schema that is not compatible gets an answer, not a log record. Each host logs these
errors:

| SDK        | Errors that the dashboard host logs                                                                                                                      | Log channel                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| TypeScript | The compatibility check                                                                                                                                  | OpenTelemetry Logs API                 |
| Go         | The compatibility check, a failed read of the request body, and a failed read of the bundle                                                              | `slog`                                 |
| Python     | The compatibility check, and an unexpected failure of a procedure, with the exception                                                                    | Python `logging`                       |
| Rust       | The compatibility check, and a failed read of the request body                                                                                           | `tracing`                              |
| Ruby       | The compatibility check, and an unexpected failure of a procedure                                                                                        | `rack.errors`, when the request has it |
| JVM        | The compatibility check, an unexpected failure of a procedure, and a failed encoding of a result. An authorizer exception goes to the servlet container. | `System.Logger`                        |
| .NET       | The compatibility check, and an unexpected failure of an authorizer or a procedure                                                                       | `ILogger`                              |

Worker hosts and process helpers also keep error text:

- The .NET `Workhorse.Hosting` record `workhorse.hosting.worker_failed` gives the exception of a
  failed hosted worker (ADR 0107). It is the only place where an operator sees why the host stopped.
- The Spring Boot starter logs the exception of a failed worker, and a failed lookup of the
  transaction state. The standalone JVM process helper writes the exception to standard error
  (ADR 0103).
- The TypeScript metrics observer and the worker process helper give a failure to `console.error`
  by default.
- The Ruby process helper and the forking supervisor write the text of the exception to standard
  error.

If a phase of `tick_v1` returns an error, the Go worker also writes a warning without an
`event.name`. Its body is the fixed text `Maintenance phase failed; the next tick retries it`. It
carries `workhorse.maintenance.phase`, `workhorse.worker.id`, and the SQLSTATE of the error in
`db.response.status_code`, but not the error text. If the code is missing or is not five characters
of `0`-`9` and `A`-`Z`, the warning has no `db.response.status_code`
([ADR 0131](../decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md), section
6.2).

The Go and Rust workers also write the `workhorse.maintenance.completed` record for such a phase.
That record has no error text and no error field. It shows that the phase changed rows or returned
an error. A record with zero rows shows a returned error. A failed maintenance statement is
different: it returns no phase, so the worker writes no phase record for it.

An exception can hold any text, also a value of a task. Thus an operator who exports these records,
or the standard error of a worker process, must treat them as sensitive.

The TypeScript dashboard host sends its record to the OpenTelemetry Logs API, so an installed Logs
provider gets it. The other records go to the log channel of the host. An OpenTelemetry Logs
provider gets them only if the host connects that channel to it, for example with a bridge for
`slog`.

A failure of the logger itself never changes the result of an operation. The SDK drops that record.

The active OpenTelemetry context stays attached at emission. Thus an SDK can correlate handler logs
with the current trace. If the host installs no Logs SDK, the API stays a no-op. Queue behavior does
not change.

### Dashboard host

#### RPC body limit

`createDashboardHost` reads at most `MAX_RPC_BODY_BYTES`, 131,072 bytes, of an RPC request body.

- A request that declares a larger `content-length` receives `413` with the `PAYLOAD_TOO_LARGE`
  error envelope. This happens before the host matches any procedure.
- If a body declares no length, `checkedRequest` enforces the same bound while oRPC reads the body.

The bound is twice the 65,536-byte cap the database places on a signal payload or a human-wait
result. Every `audit.reason` accepts at most 2,000 characters, the limit the database enforces.

The embedded SDK hosts read at most 2,097,152 bytes (`2 << 20`) of an RPC request body.

- Python `DashboardHost` (`_MAX_REQUEST_BYTES`) and Ruby `Dashboard` (`MAX_REQUEST_BYTES`) check the
  declared length first. If it is larger or is not decimal digits, they answer `413` with the
  `PAYLOAD_TOO_LARGE` envelope before they read. If there is no declared length, they read at most
  one byte past the bound. They answer `413` when that byte arrives. Python reads such a body only
  when the server sets `wsgi.input_terminated`.
- Go `Handler` decodes the first JSON value from at most the bound. An envelope that crosses the
  bound fails decoding with `400`. Bytes after a complete envelope are never read.
- Rust `MAX_REQUEST_BYTES` bounds the body with `http_body_util::Limited`. A longer body answers
  `400`.
- .NET `DashboardHost.MaxRequestBytes` in `Workhorse.AspNetCore` checks the declared length first.
  If it is larger, the host answers `413` with the `PAYLOAD_TOO_LARGE` envelope before it reads.
  Otherwise, it reads the body and answers `413` when the body passes the bound.

#### RPC logs

Only the TypeScript host writes these two records. `createDashboardHost` records the status and
duration of a matched RPC. The other hosts log [specific failures](#log-content-limits) instead of
each HTTP result. A signal conflict gives HTTP 200 and counts as a completed RPC.

| Event                               | Severity and condition                                                  |
| ----------------------------------- | ----------------------------------------------------------------------- |
| `workhorse.dashboard.rpc_completed` | Debug below 1,000 milliseconds. Warning at or above 1,000 milliseconds. |
| `workhorse.dashboard.rpc_failed`    | Error for an HTTP status of 400 or greater.                             |

Both events set these attributes:

- `rpc.system = "orpc"`
- `rpc.method`, the dot-separated procedure path
- `http.response.status_code`
- `workhorse.dashboard.rpc.duration_ms`
- `workhorse.dashboard.workspace`, the serving workspace name, in workspaces mode only.
  Single-workspace mode omits the attribute.

They never include the request input, response output, error details, headers, or URL query.

Dashboard assets, application pages, authorization failures, and schema compatibility failures do
not produce these RPC records. If there is no Logs SDK, the OpenTelemetry API discards them.

#### Compatibility check records

If the schema-compatibility check fails without a compatibility verdict, `createDashboardHost` emits
one error record, `workhorse.dashboard.compatibility_check_failed`. An example is a query that
cannot reach the database. The record carries these attributes:

- `exception.message`, the text of the underlying error
- `workhorse.dashboard.workspace`, in workspaces mode only

A compatibility verdict, such as a schema that is too old, emits no record. Its version message is
the `503` answer.

#### Workspace records

In workspaces mode, `createDashboardHost` also emits one info record at construction,
`workhorse.dashboard.workspaces_configured`. The record carries these attributes:

- `workhorse.dashboard.workspace_count`
- `workhorse.dashboard.workspace_names`
- `workhorse.dashboard.default_workspace`

Single-workspace mode emits no construction record.

The demo states its workspace mode at startup:

- `workhorse.demo.workspaces_enabled` when `DATABASE_URL_SECONDARY` provisions the staging
  workspace
- `workhorse.demo.single_workspace_fallback` when the variable is absent and the dashboard serves a
  single workspace

### Demo server

#### Write rate limit

The demo HTTP server applies a process-local token bucket to writable dashboard RPC paths and to
the `statsExport` read. One statistics export reads the rolling statistics of its whole window and
can run for seconds.

- Each client can spend a burst of five tokens.
- Tokens refill at twelve per minute.
- The server selects the right-most `X-Forwarded-For` address that the trusted deployment proxy
  appends. If that address is absent, the server uses the socket address.
- It keeps at most 10,000 client buckets. Above that bound, it evicts the least recently used
  bucket.
- Rejected requests return `429`, `Retry-After`, and `Cache-Control: no-store`. The rejection
  happens before the request reaches the dashboard host or appends an audit row.
- Other reads, assets, login routes, and `/up` do not spend tokens.

#### Request bounds

The demo server applies three further bounds before a request reaches the application:

1. If the declared `Content-Length` of a request exceeds 131,072 bytes, the server refuses it with
   `413`. If a `POST`, `PUT`, or `PATCH` arrives with `Transfer-Encoding` but no declared length,
   the server refuses it with `411`.
2. At most four operator mutations and `statsExport` reads can run concurrently. Admissions beyond
   that answer `503` with `Retry-After`.
3. The server sets `server.requestTimeout` to 60,000 milliseconds. This value also bounds how slowly
   an in-limit body can arrive.

`createDemoRequestListener` returns the slot of a mutation when the answer of the application
settles, not when the response closes. Thus, if a client disconnects during a mutation, it keeps its
slot until the transaction of the mutation ends. If the client leaves before the application starts
a mutation, the application does not start it.

The application has `DEMO_REQUEST_TIMEOUT_MS`, 60,000 milliseconds, to answer. After that time, the
client receives `504`. The slot stays held until the work settles.

`runOperatorTransaction` sets a transaction-local `statement_timeout` of
`DEMO_OPERATOR_STATEMENT_TIMEOUT_MS`, 10,000 milliseconds. That value bounds each statement of an
operator transaction, not the transaction as a whole.

#### Operator work budget

Independently of the HTTP layer, every RPC that creates tasks shares a budget of
`DEMO_OPERATOR_MAX_PENDING_TASKS`, 50 tasks. Those RPCs are `enqueueTest`, `redriveTask`, and
`redriveDeadLetters`.

`assertDemoOperatorWorkBudget` counts these rows:

- `task_runtime` rows in `ready` or `active` state
- `fast_task_runtime` rows that are `active`, or `ready` with `run_at <= statement_timestamp()`

A fast-tier task delayed into the future does not count. Scheduled and blocked tasks do not count.
The count uses `statement_timestamp()` because `now()` is earlier than the lock wait. If the count
used `now()`, fast-tier work that commits during that wait would look delayed.

Each admission first takes `pg_advisory_xact_lock(hashtext('workhorse-demo:operator-work-budget'))`.
Thus concurrent admissions count the committed work of each other. They cannot go above the budget.

- An RPC refuses with `TOO_MANY_REQUESTS` unless the budget has room for every task it creates.
- A feature example of `enqueueTest` seeds up to three tasks.
- `redriveDeadLetters` clips its `limit` to the remaining room and returns a continuation cursor.
  The audit row records `admittedLimit` beside `limit`.
- Mutations that act on existing tasks stay available when the budget is full.

#### Audit retention

`public.workhorse_demo_audit` keeps rows for seven days. The demo server deletes the oldest 1,000
expired rows once at startup and once per minute. It uses the `(occurred_at, id)` index. Thus one
pass can remove more rows than the rate limiter can admit between passes.

- A failed periodic pass emits `workhorse.demo.audit_retention_failed`.
- A failed startup pass prevents the server from accepting traffic.

#### Demo log output

The demo writes no log file for worker records. Each demo worker gives the SDK no logger, so it writes each
worker record to standard output as one JSON line
([Standard output records](#standard-output-records)). The demo launchers read the standard output
of each process.

| Demo worker | How it gives the SDK no logger                                                                                                      |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript  | `telemetry-register.mjs` registers no Workhorse provider, unless `WORKHORSE_DEMO_TELEMETRY = "true"`.                               |
| Python      | `configure_logging` in `python/examples/demo_worker.py` configures `logging` only. It sets no OpenTelemetry logger provider.        |
| Go          | `main` gives `newWorker` a nil `WorkerOptions.Logger`.                                                                              |
| Rust        | `rust/demo-worker/src/main.rs` installs no `tracing` subscriber.                                                                    |
| Ruby        | `build_worker` gives `Worker.new` no `logger:`.                                                                                     |
| JVM         | `DemoWorkerProgram.buildWorker` calls no `Worker.Builder.logger` and gives no telemetry. The JVM demo has no OpenTelemetry API jar. |
| .NET        | `BuildHost` sets `WorkerOptions.LoggerFactory` to null with `PostConfigure`, after `AddWorkhorse` gives it the factory of the host. |

Each launcher sets `OTEL_SERVICE_NAME` of each process to its `WORKHORSE_DEMO_SERVICE_NAME`, such as
`workhorse-demo-worker-go`. Thus the `resource` of each worker record names its process.
`scripts/dev.ts` also sets `WORKHORSE_LOG_LEVEL=debug` for each demo worker if the variable is not
set or is empty. An empty value is the same as no value (ADR 0131, section 2). A level that the
developer sets wins, so `WORKHORSE_LOG_LEVEL=info pnpm demo` gives fewer records. The demo image does
not set `WORKHORSE_LOG_LEVEL`, so its workers write the `INFO` and `WARN` records.

The other output of a demo worker goes to its console in the format of its language. Examples are
the line that tells that the worker waits for the schema, and the records of its libraries.

##### Node processes

The demo preload `telemetry.cjs` installs one `NodeSDK`. `WORKHORSE_DEMO_ENV` supplies the
OpenTelemetry `deployment.environment.name` and `deployment.environment` resource attributes, and
defaults to `development`.

If `WORKHORSE_DEMO_TELEMETRY = "true"`, the SDK adds exactly one OTLP log processor plus automatic
trace and metric instrumentation. A second preload, `telemetry-register.mjs`, then registers the
Workhorse OpenTelemetry provider. The provider gets each worker record of the TypeScript workers, so
these workers write no record to standard output. A record has one destination.

`telemetry-register.mjs` loads with `--import`, so it registers the provider on the ESM instance of
`@stablemates/workhorse` that the application imports. Under the `tsx` loader of the development
demo, a `require` from the CommonJS preload gets a second, CommonJS instance of the SDK sources. A
provider on that instance receives no SDK record.

Otherwise, the SDK has no log processor, and the trace and metric exporters stay disabled. The
second preload registers no provider, so the TypeScript workers write their worker records to
standard output. The demo server writes its own `workhorse.demo.*` records to its console. With
telemetry, it also sends them to the OTLP log processor.

##### Console output

`scripts/dev.ts` reads the standard output and the standard error of each process. It writes each
line to its own console with the short service name in front, such as `python | ...`. A worker
record is the exception: it goes to the console unchanged, as the worker writes it in production
(see the rule of `isWorkerRecord` below). It also
appends each line to `logs/<environment>/<service>.console.log` under the repository, with a UTC
timestamp and the stream name. `WORKHORSE_DEMO_ENV` supplies `<environment>` and defaults to
`development`. The file keeps each line, such as a worker record, compiler output, and a crash.
`scripts/console-log-file.ts` rotates the file before the next line would take it past 10,485,760
bytes, and keeps five numbered archives. The demo image does not write this file.

`container-entrypoint.mjs` also puts the short service name in front of each line, so the container
log tells which process wrote a line. Both launchers make the same exception for a worker record,
because the record names its service in `resource`. `isWorkerRecord` in
`typescript/demo/console-lines.cjs` accepts a line as a worker record when it is one JSON object
with all of these keys (ADR 0131, section 4.1):

- a string `timestamp`
- a `severityText` of `DEBUG`, `INFO`, `WARN`, or `ERROR`
- a string `eventName`, or a string `body`
- a `resource` object with a string `service.name`
- a `scope` object with the `name` `workhorse`

This is a shape check, not a full check of the format. The launchers apply it to a whole line only.
`readLines` tells each whole line from a part of a longer line. A part keeps the short service name,
also when the part looks like a record. Both launchers write a whole line with this shape unchanged. Thus each worker record in `docker logs` and on the
`pnpm dev` console is one JSON object on its own line. The entry point writes no color codes and no console file.

Both launchers split the output with `readLines` in `typescript/demo/console-lines.cjs`. A line
longer than 65,536 UTF-16 code units (`MAX_LINE_LENGTH`) goes out in parts of at most that length,
so a line without a line end cannot fill the memory of the launcher. A part does not cut a character
in two. A line that starts with `{"timestamp":"`, the first key of each worker record, is the
exception. It stays whole up to 1,048,576 UTF-16 code units (`MAX_RECORD_LENGTH`), so a long worker
record stays one JSON object. Thus the launcher keeps at most `MAX_RECORD_LENGTH` code units of one
line in memory for each stream. A line longer than `MAX_RECORD_LENGTH` goes out in parts of
`MAX_LINE_LENGTH`. A part is not one JSON object, so it gets the short service name.
`scripts/dev.ts` uses the same rules, so its console and its console file also keep a worker
record on one line.
When the console or the container log cannot take more output, the launcher stops reading the
process, so the process waits as it did when it wrote to the console itself. Each stream of a
process is read on its own, so a line of standard output and a line of standard error can come in
a different order than the process wrote them.

### Baseline queue metrics

`registerQueueMetrics` adds these observable instruments. The meter reads them at collection time,
not on an emission path.

- `workhorse.queue.depth` is an observable gauge split by `workhorse.queue.name` and the
  `workhorse.task.state` values `ready`, `scheduled`, and `active`.
- `workhorse.queue.oldest_ready_age` is an observable gauge in milliseconds, split by
  `workhorse.queue.name`.
- `workhorse.queue.concurrency.limit` is the queue's configured active-task limit.
- `workhorse.queue.concurrency.active` counts active rows with unexpired leases in governed queues.
- `workhorse.queue.concurrency.blocked_ready` reports bounded ready work that policy admission
  rejects.
- `workhorse.queue.dependencies.blocked`, `workhorse.queue.dependencies.pending_edges`, and
  `workhorse.queue.dependencies.failed_resolutions` report bounded dependency pressure by queue.
  `workhorse.queue.dependencies.capped` reports lower-bound samples. None uses stable task
  identities as attributes.
- `workhorse.queue.children.waiting_parents`, `workhorse.queue.children.pending`,
  `workhorse.queue.children.unjoined_results`, `workhorse.queue.children.failed_parents`, and
  `workhorse.queue.children.canceled_parents` report bounded child orchestration by parent queue.
  `workhorse.queue.children.capped` reports lower-bound samples.
- `workhorse.queue.rate_limit.configured`, `workhorse.queue.rate_limit.available_tokens`,
  `workhorse.queue.rate_limit.throttled_ready`, and
  `workhorse.queue.rate_limit.next_eligible_delay` report rate-policy state for governed queues.

The registration also adds six observable gauges for shared
[budgets](data-model.md#budget-and-budget_bucket). It adds them for each source, but a gauge gets
observations only if the source has `budgetMetricSnapshot`, as `Queue` has.
`Queue.budgetMetricSnapshot` reads `budget_status_v2`, which reports at most 100 budgets in the
order of their names. Thus a database with more budgets gets no observations for the others. Each
gauge has only the attribute `workhorse.budget.name`:

- `workhorse.budget.concurrency.limit` and `workhorse.budget.concurrency.active`, only for a budget
  with a concurrency limit
- `workhorse.budget.rate_limit.configured` and `workhorse.budget.rate_limit.available_tokens`, only
  for a budget with a rate limit
- `workhorse.budget.blocked_ready`, the sampled ready tasks that wait for capacity or tokens,
  including tasks whose cost exceeds the burst
- `workhorse.budget.next_eligible_delay`, in milliseconds, only when the budget status has a next
  eligible time

`api/telemetry.txt` states the unit and the description of each gauge. Only the TypeScript SDK has
`registerQueueMetrics`, as [Span and instrument
differences](../parity.md#span-and-instrument-differences) records.

#### Oldest-ready age

Two gauges report the age of the oldest ready task in a queue. They have different sources and
units, and they report an empty queue differently. Use one of them for each alert. Their names and
units do not change.

| Gauge                              | Source                                                                   | Unit | Queue with no ready task                  |
| ---------------------------------- | ------------------------------------------------------------------------ | ---- | ----------------------------------------- |
| `workhorse.queue.oldest_ready.age` | `WorkhorseMetricsObserver`, `metrics_observer` query, every `intervalMs` | `s`  | Records 0                                 |
| `workhorse.queue.oldest_ready_age` | `registerQueueMetrics`, `queue_metric_snapshot`, at each collection      | `ms` | Records no point, so the series has a gap |

The SigNoz dashboards in `ops/signoz/dashboards/` and `docs/signoz/` chart the seconds gauge.

Set a threshold from the queue-delay SLO of the application, in the unit of the gauge. For example,
for an SLO of 60 seconds:

- `workhorse.queue.oldest_ready.age > 60`
- `workhorse.queue.oldest_ready_age > 60000`

An empty queue reads 0 on the seconds gauge, so its alert clears. On the milliseconds gauge, the
alert sees no data for that queue. Configure the backend to treat missing data as healthy for that
alert.

#### Shared aggregates

`workhorse.queue.depth` and `WorkhorseMetricsObserver`'s `workhorse.tasks.count` measure the same
live work. Both use manifest-pinned statements. `queue_health_v1`, `queue_metric_snapshot`, and
`metrics_observer` in `protocol/v1/manifest.json` own their exact aggregates over
`workhorse.task_runtime` and `workhorse.fast_task_runtime`. Each counts a fast-tier ready row with a
future `run_at` as scheduled.

Every count aggregates the `task_id` primary key. Thus a queue with no runtime rows reports zero
across the outer join, not one. Callers supply their own queue-name source and name the aggregates
they need. No caller writes its own aggregate.

#### Registration lifecycle

`registerQueueMetrics(queue)` stores the database-wide observation in core and returns a cleanup
function.

- If the no-op provider is active, core activates the observation when a provider registers.
- Provider cleanup detaches it.
- Later provider registration attaches it again until the queue cleanup runs.

Register it once per database and telemetry resource. Registering it for every worker duplicates
observations.

`Queue.queueMetricSnapshot()` groups live pressure by every queue present in any of these sources:

- `task_runtime`
- `queue_control`
- any `worker_registry.queue_names` member
- `concurrency_policy`
- `rate_limit_policy`
- `Queue.defaultQueue`

Concurrency metrics carry only `workhorse.queue.name`. Raw key values never become metric
attributes.

### Metric attributes

| Instruments                                                     | Attributes                                                                       |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Lifecycle counters and handler instruments                      | `workhorse.queue.name` and `workhorse.task.type`                                 |
| `workhorse.tasks.enqueue.outcomes`                              | Queue and bounded `workhorse.enqueue.outcome`, without task type or key material |
| `workhorse.handler.executions` and `workhorse.handler.duration` | Add the bounded `workhorse.handler.outcome`                                      |
| `workhorse.tasks.failed`                                        | Also uses the bounded `workhorse.attempt.outcome`                                |
| Claim latency                                                   | `workhorse.queue.name` and the bounded `workhorse.claim.result`                  |
| Maintenance instruments                                         | Retain their bounded loop attribute                                              |
| `workhorse.worker.heartbeat.round_failure`                      | Only the bounded `workhorse.heartbeat.failure_reason`                            |
| `workhorse.worker.heartbeat.late_renewal`                       | None                                                                             |

The `workhorse.attempt.outcome` values are those `fail_v1` returns: `ready`, `scheduled`, `failed`,
`cancel_requested`, `deadline_exceeded`, `timeout_exceeded`, and `stale`.

Task IDs, worker IDs, schedule names, namespaces, tags, payload values, and error messages stay
forbidden metric attributes.

### Python worker metrics

The Python worker records these worker instruments:

- `workhorse.tasks.claimed`, `workhorse.tasks.completed`, `workhorse.tasks.failed`, and
  `workhorse.tasks.retried`
- `workhorse.claim.duration`
- `workhorse.handler.duration`, `workhorse.handler.runtime`, `workhorse.handler.executions`,
  `workhorse.handler.batch.size`, and `workhorse.handler.batch.linger`
- `workhorse.worker.heartbeat.failure`, `workhorse.worker.heartbeat.round_failure`, and
  `workhorse.worker.heartbeat.late_renewal`

Maintenance and schedule firing also record these instruments:

- `workhorse.leases.expired`
- `workhorse.schedule.fired` and `workhorse.schedule.lag`
- `workhorse.maintenance.runs`, `workhorse.maintenance.rows`, `workhorse.maintenance.duration`, and
  `workhorse.maintenance.errors`
- `workhorse.maintenance.drift`, with the `tick` loop and the `background_routines` loop
  ([Maintenance drift observations](#maintenance-drift-observations))

`Queue.cancel`, `AsyncQueue.cancel`, and the dashboard backend record
`workhorse.tasks.cancellation`. Each enqueue path of `Queue` and `AsyncQueue`, also a task group
method that enqueues members, records `workhorse.tasks.enqueue.outcomes` and
`workhorse.tasks.enqueued`. `Admin.redrive`, `Admin.redrive_many`, and their `AsyncAdmin`
methods record `workhorse.tasks.redrive`. The dashboard calls the admin.

Their attributes follow the same restrictions and bounded outcome vocabularies as the TypeScript
instruments.

### Cardinality

Queue and task type multiply the number of time series. Applications must keep both as stable
identifiers. Applications must not embed customer or request identity in either value.

Workhorse exports `METRIC_ATTRIBUTE_CARDINALITY_LIMIT = 2,000` for applications that configure
explicit reader limits. The value matches the OpenTelemetry JavaScript SDK default. Values beyond
the configured SDK limit enter its overflow series.

### Dashboards and alerts

The host sets deployment-wide filters as OpenTelemetry resource attributes:

- `deployment.environment.name` for the environment
- `service.name` for the emitting process

The SigNoz v6 import artifact at `docs/signoz/workhorse-business-metrics-v1.json` defines dynamic
environment, service, queue, and task-type variables.

Start production dashboards with these panels:

- ready and scheduled depth
- oldest-ready age
- claiming and handler latency percentiles
- rates for enqueueing, claiming, and completing tasks
- failure and retry rates
- expired leases
- maintenance drift

| Condition                                                                  | Alert                     | Critical                     |
| -------------------------------------------------------------------------- | ------------------------- | ---------------------------- |
| Ready depth stays above zero while claiming and completion rates stay zero | for 5 minutes             | for 15 minutes               |
| Maintenance drift, for three consecutive observations                      | exceeds twice the cadence | above five times the cadence |
| Expired leases as a share of tasks workers claim, over 10 minutes          | exceeds 1%                | —                            |
| Failures as a share of handler settlements, over 10 minutes                | exceeds 5%                | above 20%                    |

Replace the age and latency thresholds with the queue-delay and handler-duration SLOs of the
application. Do not use a library-wide guess.

### Telemetry overhead scenario

The `telemetry-context` operational scenario compares full enqueue and claiming durations for equal
baseline and instrumented cohorts. The instrumented cohort activates in-memory span and metric
exporters.

The scenario verifies these properties:

- exports
- payload isolation
- context recovery
- the absence of a dispatch index

Its stable order makes the timings diagnostic, not a performance claim.
