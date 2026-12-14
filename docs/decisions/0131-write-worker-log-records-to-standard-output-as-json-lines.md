# ADR 0131: Write worker log records to standard output as JSON lines

- **Status:** Accepted
- **Date:** 2026-12-10
- **Issue:** [SM-2105](https://linear.app/stablemates/issue/SM-2105)
- **Amends:** [ADR 0071](0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)
  (rule 8 does not cover a wait for a log write, section 5.5),
  [ADR 0103](0103-shape-the-jvm-sdk-as-a-java-core-with-kotlin-and-spring-boot-modules.md) (the log
  channels of the JVM worker, section 3.1), and
  [ADR
  0107](0107-shape-the-dotnet-sdk-as-a-csharp-core-with-hosting-ef-core-and-asp-net-core-packages.md)
  (the default logger of the .NET worker, section 3.1)
- **Related:** [ADR 0054](0054-define-what-1-0-0-promises.md),
  [ADR 0083](0083-run-each-language-suite-once-per-change.md),
  [ADR 0125](0125-exit-with-code-0-when-every-handler-stops-at-the-shutdown-abort.md)

## Context

A worker writes log records about its tasks and about itself. Each of the seven SDKs writes these
records through the log channel of its language, as `docs/architecture/telemetry.md` ("Structured
logs") states. Without configuration, the result is different in each SDK:

| SDK        | Without configuration, a worker record goes to                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| TypeScript | Nowhere. The no-op telemetry provider discards it. `reporter_failed` also goes to standard error.          |
| Python     | Nowhere, or nowhere when the OpenTelemetry API is not installed. `reporter_failed` also goes to `logging`. |
| Go         | `slog.Default()`, which writes text to standard error at info.                                             |
| Rust       | Nowhere, when no `tracing` subscriber is installed.                                                        |
| Ruby       | Nowhere. Two warnings go to standard error as text.                                                        |
| JVM        | `System.Logger`, which writes text to standard error at info through `java.util.logging`.                  |
| .NET       | Nowhere. The worker uses `NullLogger`.                                                                     |

Thus an operator who starts a worker sees nothing in four SDKs and text in two other formats in the
other three. The demo hides this, because each demo worker installs a converter that writes one
shared NDJSON format to a file.

The records also differ in content. `docs/parity.md` ("Worker log differences") lists these
differences: `workhorse.queue.name` is missing from some task records, the Rust value of
`workhorse.worker.queues` is one string, and only Go and Rust write a warning without an event
name for a failed heartbeat round. Each successful task also gives two info records:
`workhorse.task.completed` and `workhorse.task.execution_finished`.

## Decision

Each of the seven SDKs writes its worker records to standard output by default. Each line is one
JSON object in one shared format. The same input gives the same bytes in each SDK. If the
application gives Workhorse a logger, Workhorse writes to that logger and not to standard output.

Each SDK has three internal parts for this:

- A **worker log sink**: an object that the worker owns and gives to each part of the worker that
  writes a worker record. The sink selects one destination for each record (section 3).
- An **encoder**: a pure function from one record to the bytes of one line (section 4).
- A **writer**: one for each process. It writes each line to standard output as the standard
  console logger of its language does: on the calling thread, under one lock of the process, with
  no deadline and no queue. The Node.js writer uses `process.stdout.write` (section 5).

### 1. The writer covers worker records only

A worker record is a record that a worker writes. The worker writes the records of its
registration, its run, its claims, its heartbeats, its settlements, its maintenance, its schedule
fires, and the durable calls of a handler context. A record of a `Queue`, `Admin`, or dashboard
object that the application creates is not a worker record, also when a handler calls that object.

The writer does not cover the other records, for three reasons:

- A `Queue` or `Admin` object runs in any process, such as a web server or a command-line tool.
  The standard output of such a process can carry data, such as the JSON output of a command. A
  library must not write to it without a request.
- A process that runs a worker is a worker process. Its operator expects the worker to report on
  its output.
- The dashboard host already has the logger of its web framework.

The sink is explicit. The worker gives it to each part that writes a worker record. No SDK finds a
worker record from a process-wide state, a thread state, or a scope that application code can
inherit. Thus an application callback never writes to standard output through the worker. These are
the application callbacks: a handler, a batch handler, and a reporter callback such as
`onRegistrationError` or `onMaintenance`.

| SDK        | How the worker gives its sink to the code that writes a worker record                                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | Worker code calls the sink directly. The worker calls each built-in `Queue` operation through an internal path that takes the sink as an argument (below).                   |
| Python     | The worker gives its sink to each helper that writes a worker record, also to the internal member add of `context.task_group.add()`. `Queue` and `Admin` keep `emit_log`.    |
| Go         | The worker writes through its own `*slog.Logger`, which wraps the sink.                                                                                                      |
| Rust       | Each worker record goes through the macro `worker_log!`, with the sink of the worker or of the handler context as its first argument. `Queue` and `Admin` keep `log_event!`. |
| Ruby       | The worker gives its log route to its internal `Queue`, its heartbeat, and each handler context.                                                                             |
| JVM        | The worker writes through `Worker.log` and `Worker.logFailure`.                                                                                                              |
| .NET       | The worker writes through its own `ILogger`, which wraps the sink.                                                                                                           |

**Rust shared connections.** The Rust workers on one pool share one heartbeat connection and one
notification listener
([ADR 0071](0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)). The worker
that opens a shared connection gives its sink to the task that keeps the connection. That task
writes only diagnostics about the connection of the pool, such as
`heartbeat connection unavailable; claims pause until it returns` and
`task notification listener stopped`. These records use the threshold and the service name of the
opening worker. This rule stays after that worker stops, until the last worker on the pool leaves
the connection. Each task record and each heartbeat round record goes through the sink of the worker
that owns the task, also when the round shares a heartbeat transaction with other workers.

In TypeScript, a `Worker` gets a `Queue` from the application, and many `Queue` methods write
worker records, such as `complete` and `recoverExpired`. The worker cannot give the sink as an
argument of a public method without a public API change. Thus each such method also has an internal
form that takes the sink:

1. `Queue` gets one method with an internal symbol key, `workerOperation`. It takes the sink, the
   name of a method, and the arguments of that method. It runs the same code as the public method,
   with `this` set to the `Queue` object, and gives the sink to the module that writes the record.
   The public method runs the same code without a sink.
2. The worker reads the method from the `Queue` object each time it calls it. If the method is the
   built-in method of `Queue.prototype`, the worker calls `workerOperation` with its sink. The
   records of the operation then go to the sink.
3. If an application subclass or an instance property replaces the method, the worker calls that
   method on the original `Queue` object, as today. Its `this` is the `Queue` object, so a
   `#private` field and an instance write work as before. The worker gives it no sink.
4. A `super` call in such an override runs the public method of `Queue.prototype`, without a sink.
   Its records are records of a `Queue`: they go to the registered provider, or nowhere. Thus an
   override of `complete` takes `workhorse.task.completed` away from standard output. The records
   that worker code writes stay on standard output.
5. A `Queue` object that the application holds has no sink. If an override or an application
   callback calls such an object, also after an `await`, its records keep their current route.
6. A completion has two paths: the ordinary write, which is `complete`, and the fused write of the
   fast tier, which is `completeAndClaim`. The worker selects the method of each path on its own.
   It calls an override only on the path of that override, and uses the built-in write with the
   sink on the other path. If the fused write gets the `batched completion` rejection, because the
   queue left the fast tier, it falls back to the ordinary write, also after an override. The
   worker watches an override of `completeAndClaim` for a slow statement, and gives it a claim
   without the internal watch, so the statement has one watch.
7. One fused statement can hold the completions of a worker and of a direct
   `Queue.completeAndClaim` call. Each completion writes its own completion record and the
   `workhorse.task.claimed` record of each task that it gets through its own sink. Thus a claim of
   the application never reaches standard output. The claim metrics and the span stay with the
   statement.

The sink is an argument, not data on an object that application code can reach. No
`AsyncLocalStorage` scope exists. Thus no continuation of an application callback can inherit the
sink. The precedent for an internal symbol method on a `Queue` is `workerCheckpointsRead`, which the
worker already calls in `queueAsWorkerApi` (`worker.ts:689`).

If the worker gets a custom `WorkerQueueApi` that is not a Workhorse `Queue`, it uses no internal
path. Worker code still writes its own records to the sink. A record that a `Queue` inside the
custom adapter writes is a record of that `Queue`. It goes to the registered provider, or nowhere.

### 2. `WORKHORSE_LOG_LEVEL` sets the threshold of the writer

| Value             | The writer writes                   |
| ----------------- | ----------------------------------- |
| Not set, or empty | `INFO`, `WARN`, and `ERROR` records |
| `debug`           | all records                         |
| `info`            | `INFO`, `WARN`, and `ERROR` records |
| `warn`            | `WARN` and `ERROR` records          |
| `off`             | no record                           |

The comparison ignores the case of ASCII letters only. `INFO` is valid. ` info`, `info\n`,
`warning`, `error`, and `trace` are invalid. An empty value is the same as no value, because a
container definition often sets a variable to an empty text.

- Each SDK reads the variable in the constructor of its worker, not when the process starts. A
  library has no hook at the start of the process. In Python, `AsyncWorker` builds a `Worker`, so
  the `Worker` constructor reads it for both.
- An invalid value stops the constructor. The message is
  `WORKHORSE_LOG_LEVEL must be debug, info, warn, or off` in each SDK. The error type is the type
  that the SDK uses for an invalid argument or state.
- The constructor checks the value also when the application gives a logger. A mistake in the
  value must never be silent.
- The variable controls only the standard output writer. A logger of the application keeps its
  own level. The variable does not change which records the application logger gets.
- The sink compares the severity of the standard output record with the threshold. The severity
  is the severity after the mapping of section 4.3.
- No API option overrides the variable. An application that wants control in code gives
  Workhorse a logger. One control keeps the API of the seven SDKs the same, and it adds no entry to
  the API snapshots.

`protocol/log-format/environment.json` holds the cases of this rule.

### 3. The logger of the application wins

Workhorse writes a worker record to the logger of the application, or to standard output. It never
writes the record to both. Only an existing logger option or a provider registration API is a
signal that an application logger exists. No SDK reads the configuration of a logging library to
guess.

| SDK        | The application logger wins when                                                                                                                                                                             | Decided                     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| TypeScript | A Workhorse telemetry provider is registered: `registerTelemetryProvider`, which `registerOpenTelemetry` of `@stablemates/workhorse-otel` calls. The check is `telemetryProvider !== noOpTelemetryProvider`. | For each record             |
| Python     | The OpenTelemetry API is installed, and `opentelemetry._logs.get_logger_provider()` is not a `ProxyLoggerProvider`. A provider from `set_logger_provider` or from `OTEL_PYTHON_LOGGER_PROVIDER` counts.      | For each record             |
| Go         | `WorkerOptions.Logger` is not nil.                                                                                                                                                                           | In `NewWorker`              |
| Rust       | The current `tracing` dispatcher, on the thread that writes the record, is not `NoSubscriber`.                                                                                                               | For each record             |
| Ruby       | `Worker.new` gets a `logger:` that is not nil. Or `ActiveJob.handle` gives the worker `Rails.logger`.                                                                                                        | In `Worker.new` or `handle` |
| JVM        | `Worker.Builder.logger` was called, also by the Spring Boot starter. Or the OpenTelemetry instance of the worker telemetry has a logs bridge other than `LoggerProvider.noop()`.                             | For each record             |
| .NET       | `WorkerOptions.LoggerFactory` is not null. `Workhorse.Hosting` sets it from the container.                                                                                                                   | In the `Worker` constructor |

#### 3.1 Rules for each SDK

**TypeScript.** The sink reads `telemetryProvider` for each record. Thus a provider that the
application registers after it creates the worker gets the next record.

**Python.** Until the lookup is done, the sink calls `get_logger_provider()` for each record,
inside the guard that stops a logging failure. After the lookup is done, the sink uses the logger
that it keeps and makes no call. The call can load `OTEL_PYTHON_LOGGER_PROVIDER`, which runs code of the application
and can raise. If it raises, the sink sends that record to standard output. The sink then stops
the lookup for the life of the process, because each new lookup tries the load again and logs an
exception. A provider that the application registers after such a failure does not count. The rule
applies only to the process that made the attempt. A child of `fork` looks up again, unless the
parent was done (5.8).

Two threads can write their first record at the same time. Then both can try the load, and the
failure can occur two times. Thus the sink keeps a lookup state: not started, loading, done, or
failed. A module `threading.Lock` guards only the change of that state. The lock is never held
while code of the application runs, and a lookup never waits for it:

1. The first thread takes the lock with `acquire(blocking=False)`. It reads the state again, sets
   the state to loading, and releases the lock.
2. That thread then calls `get_logger_provider()` without the lock. If the result is not a
   proxy, the thread also gets the logger of Workhorse from that provider, still without the lock
   and still in the loading state.
3. It takes the lock again, keeps the logger, sets the next state, and releases the lock. The
   logger comes before the state, so a record that reads done always finds the logger. If a call
   raised, the next state is failed. If the call returned a provider that is not a proxy, the next
   state is done. If the call returned the proxy, the next state is not started. This `acquire`
   can wait, because the thread holds no lock while it waits. Another holder only changes the
   state and then releases the lock.

While the state is loading, each record goes to standard output. This includes a record that the
provider code writes on the same thread, and a record from another thread. Such a record does not
wait for the load. Thus a provider that calls back into Workhorse cannot deadlock on the lookup
lock. The one-attempt rule stays: a failed state is final for the process that made it.

The logger is part of the load for the same reason. `LoggerProvider.get_logger` of the SDK holds
the lock of its logger cache while it runs the logger configurator of the application. If the
configurator writes a worker record, or a signal handler writes one while the SDK holds that lock,
the record finds the loading state and goes to standard output. If the logger came after the done
state, that record would ask the SDK for the logger again and wait for the lock of its own thread.

The sink uses `opentelemetry.logs` from version 1.46 and `opentelemetry._logs` on older versions.
The proxy is the object that `get_logger_provider()` returns when no provider is set. In
`opentelemetry-api` 1.45.2, that is the module object `_PROXY_LOGGER_PROVIDER`, an instance of
`opentelemetry._logs._internal.ProxyLoggerProvider`. The function returns it while
`_LOGGER_PROVIDER` is `None` and `os.environ` has no `OTEL_PYTHON_LOGGER_PROVIDER`. The function
reads the variable at each call. Thus a later call can load a provider after the application sets
the variable or calls `set_logger_provider`. The proxy is not a provider of the application, so the
record goes to standard output. The state goes back to not started, and the next record does the
guarded lookup again, with the same non-blocking `acquire`. The state is done only when the call
returned a provider that is not a proxy. Then `_LOGGER_PROVIDER` holds that provider, and a later
`get_logger_provider()` loads nothing. Thus a lookup in the done state takes no lock. If the done
state came from a proxy, a later unguarded call could load the provider, and a provider that
writes a worker record from its constructor would load a second time.

A signal handler runs on the main thread between two bytecodes. It can run after the lookup takes
the lock in step 1 or 3 and before the lookup releases it. If that handler writes a worker record,
its lookup finds the lock held. A blocking `acquire` then waits for a lock that its own thread
holds, and the process deadlocks. Thus the lookup of a record never waits for the lock. If the
lock is not free, the lookup sends the worker record to standard output, as a record during
loading goes. A `Queue` or `Admin` record in the same case goes to no destination. This rule
applies only while the state is not started or loading, because a lookup in the done or failed
state takes no lock.

A fork hook of the lookup (5.8) gives the child a new lock. Thus a child never takes a lock that a
thread of the parent held at the fork. In the done state, the child keeps the state and the logger
of the parent. OpenTelemetry sets one global logger provider for each process, so the child has no
other provider to find, and the child does not call `get_logger()` again. In the not started,
loading, or failed state, the hook gives the child the not started state and no logger. It sets
the loading state first and the not started state last. A signal handler that writes a record
during the hook thus finds the loading state, and never reads the lock or the logger of the parent.
A failed attempt of the parent does not stop a provider that the child registers. The lookup has no
process ID check. It never waits for its own lock, so it does not need one for a supported fork
(5.8).

Today `workhorse/_telemetry.py` calls `get_logger(INSTRUMENTATION_NAME)` when the module loads.
`get_logger` calls `get_logger_provider()`, which loads the provider that
`OTEL_PYTHON_LOGGER_PROVIDER` names and raises again on a failure. Thus a bad provider makes
`import workhorse` fail. The module therefore gets its OpenTelemetry logger lazily, at the first
record, in step 2 of the same lookup as the sink. It keeps the logger only with the done state.
While the lookup returns the proxy, it keeps nothing. One lookup failure
stops both paths for the life of the process. Then `emit_log` of `Queue` and `Admin` drops its records, as
it does when the OpenTelemetry API is not installed.

**Go.** A nil `WorkerOptions.Logger` means standard output. The worker does not read
`slog.Default()`. An application that wants its `slog` default passes `slog.Default()` as
`WorkerOptions.Logger`.

**Rust.** `tracing::dispatcher::has_been_set()` stays true for the whole process after one scoped
dispatcher. Thus it cannot tell a current subscriber from an earlier one, and no SDK code calls it.
The sink calls `tracing::dispatcher::get_default` for each record and checks for `NoSubscriber`. If
an application subscriber is current, the sink writes the `tracing` event as today. Else the sink
encodes the record itself and writes it to standard output. It does not make a `tracing` event for
the stdout route. The reason is that `tracing` features of the application's build change each
event: `max_level_off` and the other static level features remove the event at compile time, and
`log-always` also sends it to the `log` facade. Thus a `tracing` event on the stdout route can be
lost or written two times. No subscriber goes into a spawned task or an application callback.

- A global default that the application installs, such as `tracing_subscriber::fmt().init()`, is
  current on each thread. It gets each worker record.
- A scoped default from `tracing::subscriber::set_default` is current only on its thread. A worker
  record from a task that the worker spawns on another thread goes to standard output. An
  application that wants each record in its subscriber installs it as the global default.
- The SDK adds no builder option for this choice. The current dispatcher already states the choice
  of the application, and a new option adds an entry to `api/rust.txt`.

**Ruby.** `ActiveJob.handle(worker, jobs:)` gives `Rails.logger` to a worker that has no `logger:`,
when `Rails.logger` is not nil. The worker keeps a log route object. Its internal `Queue`, its
heartbeat, and its handler contexts hold that object, so a change of its target applies to all of
them. `handle` changes the target only before the first run. A record that the worker wrote before
`handle` went to standard output.

**JVM.** The worker selects one destination for each record, in this order:

1. If `Worker.Builder.logger` was called, the record goes to that `System.Logger` only.
2. Else, if the OpenTelemetry instance has a logs bridge, the record goes to OpenTelemetry only. The
   worker reads the instance for each record through the existing `GlobalSource` boundary. Thus an
   application can register `GlobalOpenTelemetry` after it builds the worker.
3. Else the record goes to standard output.

`Worker.log`, `Worker.reporterFailed`, and `Worker.logFailure` use the same selection for each
worker record. This includes `workhorse.worker.run_failed`, which `logFailure` writes after a run
of `start()` fails. Today that record goes only to the implicit `System.Logger`, also when
OpenTelemetry is configured.

Today the OpenTelemetry path drops an event name that is not in `Names.LOG_EVENTS`. Five worker
events of the JVM are not in it: `workhorse.task.release_failed`,
`workhorse.worker.claim_isolation`, `workhorse.worker.claims_abandoned`,
`workhorse.worker.run_failed`, and `workhorse.worker.stop_step_abandoned`. The JVM change adds them
to `Names.LOG_EVENTS`. Thus each worker record has an OpenTelemetry form, and step 2 never sends a
record to a second destination.

The check of step 2 catches a `RuntimeException` and a `LinkageError`. A failed check selects
standard output. A root handler of `java.util.logging` does not count as a logger. An application
that wants its `java.util.logging` or SLF4J backend calls `Worker.Builder.logger`.

The sink selects the destination and checks the level for each record in one call. The internal
queue of a worker writes one enqueue record for each row of a batch, such as a task group add. It
makes that call for each row, so an OpenTelemetry instance that the application registers during
the batch gets the next row. The `Queue` of the application keeps its own path: it writes to
OpenTelemetry only, and checks the level one time for each batch.

A `System.Logger` gets each record through `log(level, null, text, attributes)`. The text is the
body and the attributes, as before ADR 0131. The one parameter is an unmodifiable map of the
attributes, with `event.name` first. A logger that reads parameters thus gets the attributes as
data. The worker adds no placeholder such as `{0}` to the text, so `java.util.logging` writes the
text unchanged.

**JVM Spring Boot starter.** The maintainer decided that the starter gives the worker the logging of
the application when the context has no OpenTelemetry, as Ruby gives the worker `Rails.logger`:

1. If the context has no `io.opentelemetry.api.OpenTelemetry` bean and no `WorkhorseTelemetry`
   bean, and SLF4J is on the class path, the starter calls `Worker.Builder.logger` with an adapter
   on the SLF4J logger `run.workhorse.Worker`. The records then go to the logging of the
   application, such as Logback, at their levels: `DEBUG` to debug, `INFO` to info, `WARNING` to
   warn, and `ERROR` to error.
2. With the fluent API of SLF4J 2, the adapter writes the body as the log text, and each attribute
   as a key-value pair. Without that API, it writes the text, which names the attributes.
3. If the context has one or more `OpenTelemetry` beans, or a `WorkhorseTelemetry` bean, the starter
   gives no logger. The worker uses the `WorkhorseTelemetry` bean if the context has one. Else, if
   the context has one `OpenTelemetry` bean that Spring can select (the only one, or the `@Primary`
   one), the starter makes the telemetry on that bean. Else the worker uses the default telemetry,
   which reads `GlobalOpenTelemetry`. OpenTelemetry gets each record when the instance of the
   selected telemetry has a logs bridge. Without a logs bridge, the worker writes each record to
   standard output.
4. A `WorkerCustomizer` bean runs after this choice. If it calls `builder.logger(...)`, its logger
   wins.

Before ADR 0131, the worker of a Spring application wrote to `java.util.logging`, and Spring Boot
sends that to SLF4J. Thus the records of such an application stay in its logging. The starter
compiles against SLF4J only. Its POM does not name SLF4J, because each application that uses
`spring-boot-starter` has SLF4J through `spring-boot-starter-logging`. The starter checks the class
path before it loads an SLF4J class.

**.NET.** A null `WorkerOptions.LoggerFactory` means standard output.

#### 3.2 Opt-outs

Each SDK has the opt-out `WORKHORSE_LOG_LEVEL=off`. These opt-outs also send the records to no
destination:

- Go: `WorkerOptions.Logger` set to `slog.New(slog.DiscardHandler)`.
- Ruby: a `Logger` that writes to `File::NULL`.
- JVM: `Worker.Builder.logger` with a `System.Logger` that logs nothing.
- .NET: `LoggerFactory` set to `NullLoggerFactory.Instance`.
- Rust: a global `tracing` subscriber that the application installs before the run.
- TypeScript and Python: a registered provider without a log exporter.

A logger of the application can drop the worker records. For example, a `tracing` filter for the
crate of the application only drops them. Workhorse does not detect this. It is the choice of the
application.

#### 3.3 One destination also for the second channels

The SDK writes each record to the destination that the sink selects, and to no other channel. Thus:

- The TypeScript worker never writes `workhorse.worker.reporter_failed` with `console.error`. Today
  it writes the record to the provider and then calls `console.error` (`worker.ts:2483` and
  `:2488`). The change removes the `console.error` call on both routes. With a provider, the
  provider gets one record. Without a provider, standard output gets one line.
- The Python reporter writes `workhorse.worker.reporter_failed` to one destination: OpenTelemetry
  when a provider wins, else standard output. It does not write to `logging` in either case.
- The JVM worker never writes a record to both `System.Logger` and OpenTelemetry (section 3.1).
- The Ruby worker writes a record instead of its two `Kernel.warn` warnings.

When the logger of the application wins, Go, Rust, Ruby, and .NET keep their current behavior. The
TypeScript and Python changes above and the JVM order are changes. Section 9 records them.

The TypeScript `runWorkerProcess` default logger writes its process messages, such as
`[workhorse] Received SIGTERM`, to standard error instead of standard output. Thus standard output
holds only JSON lines.

### 4. The record format

#### 4.1 Keys

Each line is one JSON object. Its keys come in this order:

| Key                 | Value                                                                            |
| ------------------- | -------------------------------------------------------------------------------- |
| `timestamp`         | The time of the record, in UTC, as `YYYY-MM-DDTHH:MM:SS.mmmZ`.                   |
| `observedTimestamp` | The same text as `timestamp`.                                                    |
| `severityText`      | `DEBUG`, `INFO`, `WARN`, or `ERROR`.                                             |
| `severityNumber`    | 5, 9, 13, or 17, as an integer.                                                  |
| `eventName`         | The Workhorse event name. A record without an event name has no `eventName` key. |
| `body`              | The text body of the record.                                                     |
| `attributes`        | An object with the attributes of the record. It can be empty.                    |
| `resource`          | An object with `service.name` and `telemetry.sdk.language`.                      |
| `scope`             | The object `{"name":"workhorse"}`.                                               |

The standard output record has no trace keys, such as `traceId`, in format 1.
Each record has every key apart from `eventName`.

#### 4.2 Time

The SDK reads the wall clock once when it builds the record. It writes the year with four digits
and the milliseconds with three digits. It truncates the time to whole milliseconds. It does not
round. `observedTimestamp` is the same text, because the writer is the first observer. A separate
read of the clock gives a second value that no reader needs.

#### 4.3 Severity

| Native level of the SDK                                                                                                                                   | `severityText` | `severityNumber` |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ---------------- |
| TypeScript `debug`, Python `DEBUG`, Go below `slog.LevelInfo`, Rust `TRACE` and `DEBUG`, Ruby `:debug`, JVM `TRACE` and `DEBUG`, .NET `Trace` and `Debug` | `DEBUG`        | 5                |
| `info` and the equivalent level                                                                                                                           | `INFO`         | 9                |
| `warn`, Go `slog.LevelWarn` up to `slog.LevelError`, JVM `WARNING`, .NET `Warning`                                                                        | `WARN`         | 13               |
| Go `slog.LevelError` and above, Rust `ERROR`, Ruby `:error`, JVM `ERROR`, .NET `Error` and `Critical`                                                     | `ERROR`        | 17               |

The catalogue has three severities: debug, info, and warning (`docs/architecture/telemetry.md`,
"Severity coverage"). Thus the sink gives the encoder no worker record at `ERROR`. If an SDK writes
a worker record at its error level, the sink writes it at `WARN` 13. Two events have an error level
in some SDKs today: `workhorse.worker.reporter_failed` and the JVM `workhorse.worker.run_failed`.
The TypeScript, Python, and JVM OpenTelemetry records already use warn for them. The sink applies
this rule before it compares the severity with the threshold. A logger of the application keeps the
error level, in Go, Ruby, Rust, the JVM `System.Logger` route, and .NET. The `ERROR` row of the
table is for the encoder only, and the vector `error-severity` checks it.

#### 4.4 Event name and body

`eventName` is the name of the event. It never appears in `attributes`. The writer drops an
`event.name` attribute, because Go, the JVM, and the Rust `tracing` record carry the name as a
field.

`body` is the fixed body text of the event, the text of the TypeScript record. The .NET SDK gives
its rendered template text, such as `Task {workhorse.task.id} completed`, only to `ILogger`. Its
standard output record uses the TypeScript body.

#### 4.5 Attributes

The writer reads the attributes in the order that the SDK gives them. For each attribute, it removes
an earlier value of the same key. Then it adds the new value, if the value can be written. Thus the
last occurrence of a key decides. If that value cannot be written, the key is absent, also when an
earlier value was valid. A Go `slog` record can repeat a key, because the worker appends
attributes. A Go group name joins its keys with `.`.

The writer makes each key valid before it compares keys. In Go and Ruby, it replaces ill-formed
UTF-8 in a key with the rule of 4.6. Thus two keys that become the same text are one key, and the
last value wins. The output never has two equal keys. The vector `invalid-utf8-key` checks this.
In TypeScript, the JVM, and .NET, the writer compares keys by code unit, with no change. A Python
string can hold the two code units of a surrogate pair as two code points. The Python writer joins
each such pair into one code point before it compares and sorts the keys, so it compares the same
strings as TypeScript. A lone surrogate in a key stays itself and gets the escape of 4.6. Two keys
that differ before the escape also differ after it.

The writer sorts the attribute keys by Unicode code point. Each Workhorse key is ASCII, but the rule
also covers other keys. A sort by UTF-16 code unit is wrong: it puts U+1F600 before U+FF61. The
default string comparison of JavaScript, Java, and C# is such a sort. A sort that uses a locale is
also wrong: `workhorse.aB` comes before `workhorse.a_b`.

| Value of the SDK                               | JSON value                                                                                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| A string                                       | A string (4.6).                                                                                                                            |
| An integer from -(2^53 - 1) to 2^53 - 1        | An integer in base 10, with `-` for a negative value, and no `+`, leading zero, or exponent. Outside this range, the writer drops the key. |
| A floating-point number                        | The integer that truncation toward zero gives. `-0` is `0`. Outside the integer range, and for NaN and infinity, the writer drops the key. |
| A boolean                                      | `true` or `false`.                                                                                                                         |
| A list of strings, integers, or booleans       | An array of the values. An empty list is `[]`. If one item is null or cannot be written, the writer drops the key.                         |
| A null value                                   | The writer drops the key.                                                                                                                  |
| A UUID, such as a .NET `Guid` or a Java `UUID` | The lowercase hyphenated text.                                                                                                             |

A floating-point attribute is a duration, such as `workhorse.handler.duration_ms`. Each language
formats a fraction in another way, so the format has no fractions. A whole millisecond is precise
enough for a log line. The OpenTelemetry records keep their fractions.

#### 4.6 Strings

The writer writes each string as `JSON.stringify` of ECMAScript writes it:

- `"` is `\"`, and `\` is `\\`.
- U+0008, U+0009, U+000A, U+000C, and U+000D are `\b`, `\t`, `\n`, `\f`, and `\r`.
- Each other character below U+0020 is `\u00xx`, with lowercase hexadecimal digits.
- A lone surrogate is `\udxxx`, with lowercase hexadecimal digits. Only TypeScript, Python, the
  JVM, and .NET can have one. A high surrogate that a low surrogate follows is not lone: the two
  are one character. A Python string can hold such a pair as two code points, and the Python
  writer joins them into one code point first.
- Each other character is written as UTF-8 bytes, without an escape. This includes `/`, U+007F,
  non-ASCII characters, U+2028, and U+2029.

Thus each SDK needs its own string writer of about 20 lines. The JSON library of Go escapes `<`,
`>`, `&`, U+2028, and U+2029. The Python `json` module escapes non-ASCII text by default. The .NET
`System.Text.Json` escapes non-ASCII text by default. None of them is correct without care.

A Go or Ruby string can hold bytes that are not valid UTF-8. The writer replaces each maximal
subpart of an ill-formed sequence with one U+FFFD. The Unicode Standard (chapter 3, "U+FFFD
Substitution of Maximal Subparts") defines this rule. The WHATWG `TextDecoder`, the Python `replace`
error handler, and Ruby `String#scrub` use it. Go has no function for it: `strings.ToValidUTF8`
replaces a run of bad bytes with one U+FFFD, and a loop over `utf8.DecodeRuneInString` gives one for
each byte. Thus the Go encoder has its own loop. The vector `invalid-utf8` checks the rule.

#### 4.7 Resource

| Key                      | Value                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| `service.name`           | `OTEL_SERVICE_NAME`, when it is set and not empty. Else `unknown_service:<language>`.           |
| `telemetry.sdk.language` | `nodejs`, `python`, `go`, `rust`, `ruby`, `java`, or `dotnet`. Bun and Deno also give `nodejs`. |

The SDK reads `OTEL_SERVICE_NAME` in the worker constructor, with `WORKHORSE_LOG_LEVEL`. It does not
trim the value.

The resource has no `host.name` and no `process.pid`, for these reasons:

- A container platform or a log agent already adds the host, the container, and the process to
  each line that it collects.
- The two values make the same input give different bytes in each process.
- A host name lookup can block or fail, and a PID is 1 in most containers.

The writer does not read `OTEL_RESOURCE_ATTRIBUTES`. An application that needs more resource keys
gives Workhorse an OpenTelemetry logger.

#### 4.8 The line

The writer writes the object with no space and no line break, and then one `\n`. The line has no
byte order mark and no `\r`.

`protocol/log-format/records.json` holds the input and the expected bytes of each rule of this
section. Each SDK unit test must give these bytes.

### 5. A write to standard output never changes the result of an operation

Each SDK has one standard output writer for each process. All workers of the process share it. The
writer acts as the standard console logger of its language acts. It writes each line on the thread
that writes the record, under one lock of the process, and waits for the write. It has no deadline,
no write budget, no drop rule, no writer thread, and no queue. The Node.js writer is the one
exception, because Node.js writes to a pipe asynchronously (5.6).

#### 5.1 Write one record

1. The sink checks the threshold first. A record below the threshold costs no more work.
2. If the writer has turned off the route to standard output (5.3), the sink discards the record.
3. The sink encodes the full line, with its `\n`. An error while it encodes the line drops the
   record. The error never reaches the operation.
4. The writer takes the lock of the process. Only one Workhorse line is in a write at a time, so two
   Workhorse lines never mix.
5. The writer gives the full line to the write path of its SDK (5.6), and then releases the lock.

In each SDK other than TypeScript, the line is complete on standard output when the call that writes
the record returns. No flush is necessary after that call.

#### 5.2 Write errors

The write path of each SDK writes the remaining bytes after a short write, and writes again after
`EINTR` (5.6). For an error, the writer does these steps:

1. If the write fails with `EPIPE`, `EBADF`, or a closed handle, the writer turns off the route
   (5.3).
2. If the write fails with another error, such as `EIO` or `ENOSPC`, the writer drops the rest of
   the line. It reports the first such failure once to standard error, and ignores a failure of
   that report. The next record writes a new line.

After an error of step 2, the next line can follow a fragment. Then a reader sees one line that is
not JSON.

A write failure never changes the result of an operation. No exception of the writer or the encoder
reaches worker code, a handler, or an application callback.

A line of the application can mix with a Workhorse line, if the application writes to the same
standard output without the lock of the writer. In Rust, `println!` takes the same lock as the
writer. In Node.js, the stream of `process.stdout` keeps the order of all writes.

#### 5.3 Standard output is closed

If the reader of a pipe ends, each later write fails. Then the writer turns off the route for the
life of the process:

1. Each later record costs no encode and no write.
2. The writer reports once to standard error: `Workhorse stopped writing log records because
   standard output is closed`. It ignores a failure of that report.
3. Workers continue. A closed standard output never stops a claim, a heartbeat, or a settlement.

The route stays off also when the sink later selects standard output for another worker. The
application logger of a worker that has one is not affected.

A closed pipe must never stop the process. The TypeScript, Python, Rust, Ruby, JVM, and .NET
runtimes ignore `SIGPIPE`, so a write gets `EPIPE`. If an application restores the default action
of `SIGPIPE`, a closed pipe stops the process at any write to standard output, also a Workhorse
write. Workhorse changes no signal setting.

Node.js reports `EPIPE` as an `'error'` event of `process.stdout`, after the write call returns.
Without a listener, that event stops the process. Thus the Node.js writer adds one `'error'`
listener at its first write. The listener turns off the route and never throws. The listener also
receives the error of a write that the application makes to `process.stdout`. Thus, after the first
Workhorse write, a closed standard output does not stop the process, also for an application write.
A bounded check with Node.js 24.22.1 and a closed reader gave exit status 0, one report, and no
crash at a later `console.log`.

Go is different. The Go runtime raises `SIGPIPE` when a write through an `*os.File` for descriptor 1
or 2 gets `EPIPE` (`epipecheck` and `stdoutOrErr` in `os/file_unix.go` of Go 1.26.11). The default
action of that signal stops the process. Thus the Go writer writes to a duplicate of descriptor 1
with a number of 3 or more:

1. On Unix, the writer calls `unix.FcntlInt(1, unix.F_DUPFD_CLOEXEC, 3)` of `golang.org/x/sys/unix`.
   The call gives the lowest free descriptor from 3, with close-on-exec set in the same call.
2. The writer writes to an `*os.File` from `os.NewFile` on that descriptor. A write to it gets
   `EPIPE` back as an error.
3. If the duplicate fails, for example with `EBADF` because descriptor 1 is closed, the route is off
   from the start. The writer reports this once to standard error.

`syscall.Dup(1)` is not safe. It gives the lowest free descriptor. If descriptor 2 is closed, that
is 2, and the Go runtime raises `SIGPIPE` for it. A bounded check with Go 1.26.11 showed this: with
descriptor 2 closed, `syscall.Dup(1)` gave descriptor 2, and the process ended by `SIGPIPE` (exit
status 141). `F_DUPFD_CLOEXEC` from 3 gave descriptor 7, and the write returned `EPIPE`.

The Go writer writes each standard error report through a duplicate of descriptor 2 that it makes
in the same way. If that duplicate fails, the writer makes no report.

`golang.org/x/sys/unix` has no `F_DUPFD_CLOEXEC` for AIX, and the Go runtime raises `SIGPIPE` on
AIX as on the other Unix platforms. Thus, on AIX, the Go writer makes the duplicate with two calls,
`unix.FcntlInt(1, unix.F_DUPFD, 3)` and then `F_SETFD` with `FD_CLOEXEC`. It holds the read lock of
`syscall.ForkLock` across the two calls. The Go runtime holds the write lock of that lock when it
starts a child process, so no child process of the Go runtime gets the duplicate. A child process
that the application starts without the Go runtime, for example through cgo, can get it. The
reports to standard error use the same duplicate. A Linux test checks the two calls, but no test
runs on AIX.

On Windows, the Go writer uses `os.Stdout` and `os.Stderr`, because Windows has no `SIGPIPE`. A
write to a closed pipe on Windows gives a Windows error and not `EPIPE`. Thus `ERROR_BROKEN_PIPE`,
`ERROR_NO_DATA`, `ERROR_PIPE_NOT_CONNECTED`, and `ERROR_INVALID_HANDLE` also turn off the route.
If the process has no standard output handle, the route is off from the start. On `js/wasm` and
`wasip1`, the Go runtime raises no `SIGPIPE`, so the writer also uses `os.Stdout` and `os.Stderr`.
The Go module does not build for Plan 9.

The .NET console stream hides `EPIPE`. `ConsolePal.Unix.Write` of .NET 10 returns without an error
when a write gets `EPIPE`. Thus the .NET writer cannot detect a closed standard output, and it never
turns off the route. Each later record costs one encode and one failed write call. Workers continue.
This is the supported .NET behavior.

The Rust standard library hides a closed descriptor 1. `Stdout` treats `EBADF` as a successful
write, so after the application closes descriptor 1, `Stdout::write_all` returns `Ok` on Linux. Thus
the Rust writer cannot detect a closed descriptor 1, and it never turns off the route for it. Each
later record costs one encode and one write call. Workers continue. A pipe whose reader ended gives
`EPIPE`, and the Rust writer turns off the route for it.

#### 5.4 A non-blocking standard output is not supported

Standard output is non-blocking only if a process sets `O_NONBLOCK` on it. Workhorse does not set
it, and does not support it. Node.js sets it on its own pipe, and libuv handles it (5.6). A child
process that a Node.js parent starts with an inherited standard output gets a blocking descriptor.
A bounded check with Node.js 24.22.1 showed this.

| SDK               | Result of `EAGAIN`                                                                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TypeScript        | libuv keeps the bytes in the buffer of `process.stdout` (5.6).                                                                                                                 |
| Go                | If the descriptor was non-blocking when the writer made its duplicate, `(*os.File).Write` waits in the runtime poller. If it became non-blocking later, step 2 of 5.2 applies. |
| Ruby              | `IO#write` waits until the descriptor accepts bytes. A bounded check with Ruby 3.4.11 gave 2,000 complete lines in order.                                                      |
| .NET              | The console stream waits with `poll`.                                                                                                                                          |
| Python, Rust, JVM | The write fails. Step 2 of 5.2 applies, so the line or its rest is lost. With the JVM `FileOutputStream`, a bounded check gave 112 of 2,000 lines.                             |

#### 5.5 A stalled reader slows the worker

This is a documented trade-off. If the reader of standard output stalls, each write waits, and the
thread that writes the record waits with it. Each other thread that writes a record then waits for
the lock. This includes these threads:

- A heartbeat thread or task that writes a record. A heartbeat can then be late, and a lease can
  expire.
- The stop path. A stop can then take longer than the shutdown grace and the unwind window.
- A handler thread that writes the record of a durable call, a claim loop, and a maintenance loop.

This record makes an exception to rule 8 of
[ADR 0071](0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md). Rule 8 says that
every wait on the stop path has a deadline that comes from the grace. A wait for a log write on the
stop path has no deadline. These are the reasons:

- Each host logger that the SDKs accept today has the same exposure: a `slog` handler, the Python
  `StreamHandler`, a Ruby `Logger`, a `tracing` formatting layer, a `java.util.logging` console
  handler, and the .NET console logger. Rule 8 never covered them.
- A container runtime and a log agent read standard output continuously.
- At the default threshold, an accepted heartbeat writes no record.
  `workhorse.task.heartbeat_accepted` is a debug record.

The operator mitigation is `WORKHORSE_LOG_LEVEL=off`, or a logger of the application with its own
buffer. `docs/architecture/telemetry.md` and the production guide state the trade-off and the
mitigation.

On POSIX, the Node.js writer does not wait for a stalled reader of a pipe or a socket. There, a
stalled reader costs memory: the buffer that reaches the drop threshold of 5.6, plus one accepted
line and one drop record above it. It also costs the lines that the writer drops. The threshold is
not a hard limit of memory.

#### 5.6 The write path of each SDK

| SDK        | Lock                          | Write path                                                                         |
| ---------- | ----------------------------- | ---------------------------------------------------------------------------------- |
| TypeScript | None: one thread              | `process.stdout.write(buffer)`, with the limit below                               |
| Python     | `threading.Lock`              | `os.write(1, view[offset:])` in a loop, until the full line is written             |
| Go         | `sync.Mutex`                  | `(*os.File).Write` on the duplicate of 5.3, in a loop on the count that it returns |
| Rust       | The lock of `std::io::Stdout` | `std::io::stdout().lock().write_all(line)`                                         |
| Ruby       | `Thread::Mutex`               | `STDOUT.flush`, then `STDOUT.syswrite` in a loop on the count that it returns      |
| JVM        | `ReentrantLock`               | `write(line)` on one `FileOutputStream` of `FileDescriptor.out`                    |
| .NET       | `lock` on a private object    | `Write(line)` on one `Stream` from `Console.OpenStandardOutput()`                  |

**TypeScript.** The Node.js 24 documentation ("A note on process I/O") states that
`process.stdout.write` is asynchronous only for a pipe or a socket on POSIX. A file is synchronous
on Windows and POSIX. A terminal is synchronous on POSIX and asynchronous on Windows. A pipe or a
socket is synchronous on Windows. A synchronous write blocks the event loop until it completes. If
the reader of an asynchronous output does not keep up, Node.js keeps the bytes in memory. Thus the
writer has a drop threshold of 1,048,576 bytes (1 MiB):

1. Before each write, the writer reads `process.stdout.writableLength`. The writer gives a `Buffer`,
   so that value counts bytes.
2. If the value is above 1,048,576, the writer drops the line and adds one to its drop count.
3. Else, if the drop count is above 0, the writer first writes one `workhorse.log.records_dropped`
   record, and sets the count to 0. Then it writes the line.

Thus the threshold is not a hard cap: the buffer holds at most 1 MiB, one line, and one drop record.
A file or a POSIX terminal gets synchronous writes, so `writableLength` stays 0 for them. A bounded
check with Node.js 24.22.1 and a reader that stalled for 3 s gave these results: the buffer reached
1,049,319 bytes at most, timers continued to run, and the lines that arrived plus the dropped lines
were equal to the lines written.

The `workhorse.log.records_dropped` record has these values:

- The severity is `WARN`, and the body is `Workhorse dropped log records because standard output
  did not accept them`.
- The attribute `workhorse.log.dropped_records` is the number of lines dropped since the last such
  record, as an integer.
- The resource is the resource of the line that follows it. That line is the record that the writer
  accepts. The time is the time when the writer writes it.
- It has no worker ID, because the writer belongs to the process and not to a worker.
- It is not a member of `WorkhorseLogEvent`, because only the standard output writer writes it. No
  provider gets it.

If no line follows a drop, for example at the end of the process, the drop count is not reported.

Lines that are still in the buffer when the process calls `process.exit` are lost. A bounded check
wrote 1,500 lines to a stalled reader and then called `process.exit(0)`: 112 lines arrived, and
720,872 bytes were lost. A process that ends without `process.exit` waits until the buffer is
empty. A bounded check with a slow reader gave all 1,500 lines in order, and exit status 0.

In a `worker_threads` thread, `process.stdout` sends its data to the main thread. The limit applies
to the stream of that thread.

The TypeScript writer writes its reports of 5.2 and 5.3 with `process.stderr.write`. It does not
use a synchronous write to descriptor 2. A Node.js parent gives a child a blocking descriptor. If
that descriptor is a full pipe, a synchronous write stops the event loop until the reader takes
bytes. A bounded check with a reader that stalled for 3 s gave a delay of 2.5 s. The rules of the
report are these:

1. The writer adds one `'error'` listener to `process.stderr` before its first report. Thus a
   closed standard error loses the report and does not stop the process. The listener also receives
   the errors of the application's own writes to `process.stderr`, as the listener of 5.3 does.
2. If `process.stderr` is destroyed, or holds more than 65,536 bytes, the writer skips the report.
3. Else the writer gives the line to `process.stderr.write` and does not wait for its callback.
   Node.js makes the descriptor non-blocking when it opens `process.stderr`, so the call returns at
   once.
4. A report that fails or that the writer skips is lost. No exception of a report reaches the
   caller.

**Python.** The writer writes to descriptor 1, not to `sys.stdout`. An application or a test can
replace `sys.stdout`, and `sys.stdout` has its own buffer. `os.write` retries `EINTR` itself
(PEP 475). `BrokenPipeError` and `EBADF` turn off the route.

**Go.** `(*os.File).Write` writes the full slice, or returns the count and an error. `EPIPE`,
`EBADF`, a closed file, and on Windows the pipe errors of 5.3 turn off the route. `golang.org/x/sys` becomes a direct dependency for `F_DUPFD_CLOEXEC` (5.3). It is
already an indirect dependency at v0.48.0 in `go/go.sum`.

**Rust.** `write_all` writes again after a short write and after `ErrorKind::Interrupted`. The
`Stdout` handle has a line buffer, and a line that ends with `\n` is flushed before `write_all`
returns. The lock is the lock that `println!` takes. A worker task on a Tokio thread waits in the
write. The writer does not use `spawn_blocking`. `ErrorKind::BrokenPipe` turns off the route.
`write_all` does not tell how many bytes it wrote before an error, so step 2 of 5.2 applies to each
other error.

**Ruby.** The writer uses the constant `STDOUT`, not `$stdout`, because an application or a test can
replace `$stdout`. The writer does these steps under the lock:

1. It calls `STDOUT.flush`. Thus the bytes that the application left in the buffer of `STDOUT` come
   before the line.
2. It gives the line to `STDOUT.syswrite`. After a short write, it gives the rest of the line, until
   the full line is written.
3. After `Errno::EINTR`, it writes again. After `EAGAIN` (`IO::WaitWritable`), it calls
   `STDOUT.wait_writable`, and then writes again.

`syswrite` keeps no byte in the buffer of `STDOUT`, so the line is complete when the call returns.
`Errno::EPIPE`, `Errno::EBADF`, and `IOError` for a closed stream turn off the route.

The writer does not use `STDOUT.write`. Bounded checks with Ruby 3.4.11 found two problems:

- If `STDOUT.write` fails, the line stays in the buffer of `STDOUT`. Ruby flushes `STDOUT` before
  each `Process.fork`. If the pipe is closed, that flush stops the process with `SIGPIPE`.
- A child of a fork of the C library stopped in `STDOUT.reopen`, and did not continue.

This limit stays: if the application has bytes in the buffer of `STDOUT` when the pipe closes, the
flush of Ruby before a fork can still stop the process with `SIGPIPE`. This also occurs without
Workhorse.

**JVM.** The writer keeps one `FileOutputStream` of `FileDescriptor.out` for the process, and never
closes it. `FileOutputStream.write` writes the full array in a loop of native write calls, and
retries `EINTR`. It is not an interruptible channel. A bounded check with Temurin 25.0.4 interrupted
a platform thread and a virtual thread while each waited in a write of 1 MiB to a full pipe. In each
case, the thread continued to wait, descriptor 1 stayed on the pipe, the line arrived complete, and
the thread kept its interrupt status. A later line and a `System.out` line also arrived. The writer
does not use `System.out`, because `PrintStream` hides each `IOException` behind `checkError`, and
an application can replace it with `System.setOut`.

A JVM `IOException` has no error number. The writer reads its message. The messages `Broken pipe`
and `Bad file descriptor` turn off the route. If the message is in another language, the writer
cannot detect a closed pipe. Then each later record costs one encode and one failed write, as in
.NET.

After each other failed write, the writer also calls `FileDescriptor.out.valid()`. An application
that calls `System.out.close()` closes descriptor 1 through the shared `FileDescriptor.out` object.
The next write then fails with `Stream Closed`, and the descriptor is not valid. Thus that failure
also turns off the route, with the one report of 5.3. If the descriptor is valid, the writer applies
step 2 of 5.2.

**.NET.** The stream writes the full span, waits with `poll` after `EAGAIN`, and hides `EPIPE`
(5.3). Another error throws an `IOException`, and the writer applies step 2 of 5.2.

The .NET writer opens standard output at its first record, under the lock. A closed or invalid
handle turns off the route (5.3). On Unix, the duplicate of descriptor 1 then fails with `EBADF`.
On Windows, an invalid handle gives `Stream.Null`. Another error of the open, such as `EMFILE`,
applies step 2 of 5.2 to that record. The next record then opens standard output again.

The .NET writer writes each report of 5.2 and 5.3 to a stream of `Console.OpenStandardError()`.
The write is synchronous, on the thread of the record, after the writer releases its lock. If
standard error is a full pipe and its reader stalls, the write waits, as a write to standard output
waits in 5.5. Thus a failed write to standard output can make the stop path wait for standard
error, also in `DisposeAsync`. This is the accepted .NET behavior, with the reasons and the
mitigation of 5.5. Each kind of report occurs one time at most, so this wait occurs two times at
most in a process.

#### 5.7 The end of a run and the end of a process

The writer has no drain. In each SDK other than TypeScript, each record is complete on standard
output when the call that writes it returns. Thus the last record of a run, such as
`workhorse.worker.stopped` or `workhorse.worker.run_failed`, is complete before the run returns.
This is true for each public run path: a long run, a one-shot method such as `runOnce` or
`run_once`, the Python `worker_process`, the Ruby `Worker::Supervisor` child, and the JVM `start()`
thread. In TypeScript, the record is in the buffer of `process.stdout` (5.6).

No SDK adds an exit hook, an `atexit` function, an `at_exit` block, a shutdown hook, or a
`ProcessExit` handler for the writer. A forced exit from another thread while a write is in progress
can cut the last line. Examples are `System.exit`, `os._exit`, and `exit!`.

The JVM `start()` thread is not a daemon thread, unless the thread that calls `start()` is a daemon
thread. Thus the JVM does not exit before `logFailure` returns. With a stalled reader, the JVM waits
for the reader.

[ADR 0125](0125-exit-with-code-0-when-every-handler-stops-at-the-shutdown-abort.md) sets the exit
code of the TypeScript and Python process runners after the shutdown grace. The writer does not
change those codes:

- The TypeScript `runWorkerProcess` calls `forceExit`, which is `process.exit` by default. The
  deadline is a timer. The writer does not wait for a stalled pipe or socket on POSIX, so the exit
  comes at its time.
  Lines that are still in the buffer of `process.stdout` are lost. After a drain that ends without
  `forceExit`, the process ends when the buffer is empty. With a stalled reader, it waits for the
  reader.
- The Python `run_worker_process` calls `force_exit`, which is `os._exit` by default, from the timer
  thread of the grace. That thread writes no record before the call. `os._exit` does not wait for a
  write of another thread, so it can cut a line. A stalled reader delays that exit only if the
  timer thread waits for a lock that a writing thread holds. After a drain that ends without
  `force_exit`, the main thread returns only after its last write. With a stalled reader, it waits
  for the reader.

#### 5.8 A forked child process

A Python or Ruby process can fork after the writer has started. Ruby `Worker::Supervisor` forks a
child for each worker process. The writer has no thread and no queue, so the child gets only two
items of state: the lock and the closed flag. A lock that another thread held at the fork stays
locked in the child. Thus the child must not use them. The Python module makes its writer at
import, so no lock guards the first use of the writer. A thread of the parent that writes the first
record at the fork thus holds no lock that the child needs.

The writer records the process ID of the process that created its state. It reads the process ID
one time for each record, before it reads the closed flag or takes the lock. If the process ID
differs, it makes a new lock and a clear closed flag for the current process. The Python writer sets
the process ID last. A signal handler that writes a record during the reset thus finds the old
process ID, and does not use the old lock. A hook also resets the state in the child, before code
of the child runs:

- Python: `os.register_at_fork(after_in_child=…)`.
- Ruby: a module that `Process.singleton_class` prepends, with a `_fork` method. In the child,
  `_fork` returns 0, and the module then resets the state. Ruby 3.1 added `Process._fork`, and the
  pinned Ruby is 3.4.11.

The child gets a clear closed flag, because the child can have another standard output. If its
output is also closed, its first write turns off the route again.

The process ID must change in each supported child:

- Python: the process ID comes from `os.getpid()`, which asks the kernel. Python supports only a
  fork that runs the hooks of `os.register_at_fork`, as this section states below.
- Ruby: the process ID comes from `Process.pid`. Ruby caches this value, and clears the cache in
  each child of its own forks. Thus the check covers `Process.daemon`, which does not call
  `Process._fork`. Two threads of the child can find the old value at the same time. A refresh
  mutex, which the writer makes one time and never replaces, lets only one of them make the new
  state. The other thread then uses that state and its lock. The `_fork` hook uses the same
  check, so it keeps a state that another library's fork hook made by an earlier write.

The Ruby writer supports only a fork of Ruby: `Kernel#fork`, `Process.fork`, `Process.daemon`, and
each server or supervisor that forks through Ruby, such as `Worker::Supervisor`. A fork of the C
library, for example through Fiddle or a native extension, does not clear the cache. If the child
of such a fork runs Ruby code, it keeps the state of its parent: a lock that another thread held,
and the closed flag. Then the child can wait for that lock for its full life, or write no record.
Workhorse does not support Ruby code in such a child.

The Ruby writer does not compare the parent process ID. If the parent of a process ends, the kernel
gives the process a new parent, and the parent process ID changes. A reset at that time gives a
second lock while another thread writes a line under the first lock, and the two lines can mix.
The Ruby writer does not read `/proc/self`, because a system can run without procfs. It does not
call `getpid` through Fiddle, because Fiddle is a native extension. Each system that installs the
gem would then need a compiler and libffi.

In Python, the provider lookup of 3.1 has its own `os.register_at_fork` hook, which the module
`_telemetry` registers at import, before the hook of the writer. The hook gives the child a new
lookup lock. After a done state of the parent, the child keeps the done state and the logger of the
parent. After each other state, the child gets the not started state and no logger. A failed
attempt is thus final only in the process that made it.

The child keeps a done lookup for this reason. The SDK `LoggerProvider` gives the child a new logger
cache lock in its own at-fork hook. That hook runs after each hook that was registered before the
provider was made, such as the hooks of Workhorse and of a library that the application imports
early. A hook of another library can call worker code, such as `Worker.handle()`, which writes a
worker record. If the lookup of the child called `get_logger()` before the hook of the SDK, it
could wait for the logger cache lock that a thread of the parent held at the fork. In OpenTelemetry
SDK 1.45.2 that lock is `LoggerProvider._logger_cache_lock`.

One narrow case stays, and Workhorse does not guard it. At the fork, Workhorse has no logger
that it keeps. For example, no provider is set, or the first `get_logger()` call of the parent
has not returned. Thus the lookup of the child starts again. A hook of another library runs after the hook of Workhorse and
before the hook of the SDK, and it writes a worker record. A thread of the parent held the logger
cache lock of the SDK at the fork. Then the lookup of that record can wait for that lock.

Python supports a fork that runs the hooks of `os.register_at_fork`: `os.fork`, `multiprocessing`
with the `fork` start method, and a forking server that uses them. A `fork` call of the C library
whose child continues to run Python code is not supported. CPython states the same limit for its
own locks. In such a child, the provider lookup keeps the state, the lock, and the logger of the
parent, and the SDK keeps the locks of the parent. Workhorse makes no promise that such a child
cannot deadlock. The lookup does not clear the logger of the parent in that case: a new
`get_logger()` call could wait for the logger cache lock that a thread of the parent held at the
fork.

The Python writer keeps its process ID check for a supported fork. A record that the child writes
before the hook of Workhorse runs, from a signal handler or from an earlier hook of another
library, thus also gets a new lock.

The TypeScript, Go, Rust, JVM, and .NET SDKs do not support a worker in a child of `fork` without
`exec`.

### 6. The catalogue changes

1. `workhorse.task.completed` moves from info to debug in each SDK. Thus a successful task gives one
   info record, `workhorse.task.execution_finished`. `workhorse.task.completion_rejected` stays at
   info. This change applies to every channel, not only to standard output.
2. Each task record of a worker carries `workhorse.queue.name`. A task record is a worker record
   that carries `workhorse.task.id` of a claimed task. `workhorse.schedule.fired` carries the ID of
   a new task that is not claimed, so it is not a task record. Only the JVM already does this. The
   other six SDKs add the key at each such site.
3. The Rust standard output record writes `workhorse.worker.queues` as a list of strings. The
   stdout route gives the typed attributes of the record to the encoder directly (3.1), so the
   list needs no conversion. `tracing` 0.1 records only primitive values, so the `tracing` record
   for a subscriber of the application keeps the JSON text. `docs/parity.md` keeps this difference
   for a host subscriber.
4. A failed heartbeat round gets the event `workhorse.worker.heartbeat_round_failed` at warn, in
   each of the seven SDKs (6.1).
5. The body of `workhorse.worker.reporter_failed` names the callback with its shared
   `workhorse.worker.reporter` value, such as
   `Workhorse worker registration_error reporter failed after 2 unreported failures`. Today each
   SDK uses the name of its callback: `onRegistrationError`, `on_registration_error`, or
   `OnRegistrationError`. This change applies to every channel.
6. Each body of an event is the TypeScript body. A body of another SDK that differs changes to the
   TypeScript text in every channel. The .NET `ILogger` message keeps its template, as section 4.4
   states. Some events have more than one TypeScript body (6.3).
7. `error.type` keeps the value of each language, as `docs/parity.md` states. The one exception is
   the round deadline of the heartbeat (6.1).
8. The Go maintenance warning for a failed phase gets a fixed body (6.2).

#### 6.1 The failed heartbeat round

The record carries `workhorse.worker.id`, `workhorse.heartbeat.failure_reason`, and `error.type`.
The body is `Heartbeat round failed; the worker retries`. These rules apply:

- The worker writes the record from a hook that the worker owns. The hook does not depend on the
  metric. A disabled `workhorse.worker.heartbeat.round_failure` instrument does not stop the record.
  The .NET hook is outside the `HeartbeatRoundFailure.Enabled` check of `WorkerTelemetry`.
- A round writes at most one record for each worker, through the sink of that worker. The metric
  keeps its own count rule, as `docs/architecture/telemetry.md` states.
- A worker gets the record if the round did not renew at least one of its leases because of the
  failure. A lease that the round did not renew is in the statement that failed, or in a statement
  that the round did not send because of the failure or its deadline.
- A worker whose leases were all in statements that PostgreSQL answered before the failure gets no
  record. Each of those leases got its answer: renewed, or refused (for example `busy` or `stale`).
  A refused lease has its own record, so the failure record does not count it.

These rules cover the shapes of a round in each SDK:

- A shared round carries the leases of more than one worker. The Ruby, JVM, and .NET workers on one
  pool share one round.
- Ruby and the JVM send a shared round in one `heartbeat_pool_v1` statement. Ruby can split the
  leases of one worker into several batches of that statement
  (`ruby/lib/stablemates/workhorse/worker/heartbeat.rb`, `batches`). The statement fails as one
  unit, so each distinct worker of the round gets one record.
- .NET sends the batches of a round one at a time, and settles each answered batch before it sends
  the next (`dotnet/src/Workhorse/Internal/Runtime/Heartbeat.cs`, `SendBatches`). The send order
  rotates: a round starts at the batch `first`, and position `i` of the round sends
  `batches[(first + i) % count]`. If position `i` fails, or the round reaches its deadline before
  it, the positions from `i` to the end of that order are not renewed. The workers of the earlier
  positions get no record, unless they also have a lease in position `i` or later.
- TypeScript and Python split the leases of one worker into statements of at most 100 leases. If a
  later statement fails, the worker gets one record.
- In .NET, the round does not count the lease of a member that left the heartbeat, or whose local
  lease window ended, before its statement went out. This rule applies to each position after the
  failed position. It also applies to the failed position when its statement did not go out, for
  example because the round got no connection in time. If the statement of the failed position
  went out, its workers are the workers of the leases that it carried, also when the round fails
  after the statement, for example because its `COMMIT` ends after the deadline. The send path
  records whether the statement went out. The type of the error does not decide it.
- If a round reaches its deadline before it sends a statement, no exception exists. Then
  `error.type` is `timeout`, the same text as `workhorse.heartbeat.failure_reason`.
- In Rust, a round that joins the heartbeat transaction of another worker gets a text copy of the
  error of that transaction. Its record has the `error.type` and the reason of the original error.
  Thus each worker of the transaction writes the same values.
- The error of the heartbeat's own round deadline is not an error of PostgreSQL or of the driver.
  Thus its `error.type` is also `timeout`, also when the statement went out before the deadline.
  Each SDK applies this rule to its own deadline errors, and to no other error:

  | SDK        | Deadline errors that give `timeout`                                           |
  | ---------- | ----------------------------------------------------------------------------- |
  | TypeScript | `HeartbeatRoundTimeoutError`                                                  |
  | Python     | `HeartbeatRoundExpired` and its subclass `HeartbeatRoundExpiredCleanly`       |
  | Go         | `errHeartbeatRoundExpired`, also when an error wraps it                       |
  | Rust       | `DEADLINE_EXCEEDED`, `DEADLINE_BEFORE_STATEMENT`, and `DEADLINE_AFTER_COMMIT` |
  | Ruby       | `RoundExpired` and `RoundTimeout`                                             |
  | JVM        | `RoundExpired` and `RoundDeadline`                                            |
  | .NET       | `RoundExpiredException`, `RoundDeadlineException`, and `RoundLostException`   |

  A timeout error of the driver keeps its own type, also when the failure reason is `timeout`.

- The TypeScript `WorkhorseLogEvent` union gets the new member, as it did for
  `workhorse.worker.statement_slow` in 0.10.0 and `workhorse.worker.heartbeat_late` in 1.2.0.
  Section 9.1 records the decision.

A failed heartbeat round gets a record and not a removal. With the new default, many operators read
the log and no metric. A failed round comes before a lost lease. The Go integration tests that read
the warning read the event name instead.

#### 6.2 The Go maintenance warning

Today the Go worker writes the error of `tick_v1` into the body of a warning
(`go/worker.go:1991`). That error holds `SQLERRM`, which can hold data of a row. The log content
limits of `docs/architecture/telemetry.md` forbid an error message in a log record. The new record
has these values:

- The body is the fixed text `Maintenance phase failed; the next tick retries it`.
- `workhorse.maintenance.phase` is the phase name.
- `db.response.status_code` is the `code` of the error, the SQLSTATE. The worker writes it only
  when it is five characters of `0`-`9` and `A`-`Z`.
- `workhorse.worker.id` is the worker ID.

The record has no event name, as today. This change applies to every channel.

#### 6.3 Events with more than one body

The body of these worker events depends on the call site in TypeScript. A full search of the
`logInfo`, `logDebug`, and `logWarn` calls of `typescript/core/src` found them. Each SDK gives the
body of the call site, not one body for each event:

| Event                                        | Body                                                                          | When                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------- |
| `workhorse.task.child_processed`             | `Child task processed`                                                        | One child                                |
|                                              | `Child set processed`                                                         | A set of children                        |
| `workhorse.worker.paused`                    | `Worker paused locally`                                                       | `pause()` of the worker                  |
|                                              | `Worker paused remotely`                                                      | An operator pause, read at registration  |
| `workhorse.worker.resumed`                   | `Worker resumed locally`                                                      | `resume()` of the worker                 |
|                                              | `Worker resumed remotely`                                                     | An operator resume, read at registration |
| `workhorse.handler.registered`               | `Task handler registered`                                                     | A handler                                |
|                                              | `Batch task handler registered`                                               | A batch handler                          |
| `workhorse.handler.batch_evidence_failed`    | `Batch execution evidence is not supported by the queue implementation`       | The queue has no batch evidence method   |
|                                              | `Batch execution evidence could not be persisted`                             | The write failed                         |
| `workhorse.worker_registry.pruned`           | `Stale worker registrations pruned`                                           | At least one row was removed (info)      |
|                                              | `No stale worker registrations found`                                         | No row was removed (debug)               |
| `workhorse.worker.expiration_request_failed` | `Ownership expiration request failed; the worker asks again`                  | The worker asks again                    |
|                                              | `Worker settles a task without the answer of its expiry request`              | The worker settles without an answer     |
| `workhorse.worker.reporter_failed`           | `Workhorse worker <reporter> reporter failed[ after <n> unreported failures]` | Each failure (6, item 5)                 |

`workhorse.worker.paused` and `workhorse.worker.resumed` also have the bodies `Worker paused` and
`Worker resumed` in `queue/worker-registry.ts`. That call is an operator call of a `Queue`, not a
worker record.

### 7. The demo uses the standard output writer

SM-2105 kept the six demo converters, so each demo worker gave the SDK its own logger, and the
standard output writer wrote nothing in the demo. [SM-2126](https://linear.app/stablemates/issue/SM-2126)
removed the converters, the Node file log exporter, and the demo `.ndjson` files. No reader used
those files. Now each demo worker gives the SDK no logger, so the SDK writes each worker record to
standard output:

| Demo worker | How it gives the SDK no logger                                                                                                            |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript  | `typescript/demo/telemetry-register.mjs` calls `registerOpenTelemetry` only when `WORKHORSE_DEMO_TELEMETRY = "true"`                      |
| Python      | `python/examples/demo_worker.py` configures `logging` only and calls no `set_logger_provider`                                             |
| Go          | `go/examples/demo-worker/main.go` gives a nil `WorkerOptions.Logger`                                                                      |
| Rust        | `rust/demo-worker/src/main.rs` installs no `tracing` subscriber, and prints its own lines with `println!`                                 |
| Ruby        | `ruby/examples/demo_worker.rb` gives `Worker.new` no `logger:`                                                                            |
| JVM         | `DemoWorkerProgram` calls no `Worker.Builder.logger` and gives no telemetry. Its class path has no OpenTelemetry API                      |
| .NET        | `DemoWorkerProgram.BuildHost` sets `WorkerOptions.LoggerFactory` to null with `PostConfigure`, after `AddWorkhorse` sets the host factory |

The TypeScript demo keeps its export to SigNoz. When `WORKHORSE_DEMO_TELEMETRY = "true"`, the Node
processes register the Workhorse provider, as before. The provider then wins (section 3), so the
TypeScript workers send each worker record to SigNoz with its trace context, and write no record to
standard output. The demo cannot send one record to both destinations, and SigNoz is the purpose of
that mode. Without telemetry, which is the default and the mode of the demo image, the Node
processes register no provider, and the TypeScript workers write to standard output.

The .NET change is in the demo only. `AddWorkhorse` gives the worker the logger factory of the
container when the options name none. The demo adds a `PostConfigure` step after that step, so the
worker gets a null factory. The host keeps its console logger for its other records. No SDK option
changes.

Each launcher sets `OTEL_SERVICE_NAME` of each process to its service name, so each record names
its process. `scripts/dev.ts` sets `WORKHORSE_LOG_LEVEL=debug` for each demo worker if the variable
is not set or is empty (section 2). A level that the developer sets wins. `scripts/dev.ts` also keeps
the `<service>.console.log` file of each process.

Both launchers, `scripts/dev.ts` and `container-entrypoint.mjs`, write a whole line that is a worker
record without the short name of the process. A launcher accepts a line as a worker record when the
line has the shape of section 4.1: one JSON object with a string `timestamp`, a `severityText` of
`DEBUG`, `INFO`, `WARN`, or `ERROR`, a string `eventName` or `body`, a string `service.name` in
`resource`, and the scope `workhorse`. This is a shape check, not a full check of the format. A part
of a longer line keeps the short name, also when the part looks like a record. Both launchers keep a
line that starts as a worker record whole up to 1,048,576 UTF-16 code units. Thus each worker record
in `docker logs` and on the `pnpm dev` console is one JSON object on its own line. The demo image has no writable log
directory.

### 8. One cross-SDK test is the gate

`scripts/log-format-gate.ts` runs one probe program in each SDK against the test database, one SDK
at a time. Each probe runs the same scenario with no logger. The harness reads the standard output
of each probe. Each line must be a record of format 1. The harness then compares the records of
each SDK with one expected file.

- Each probe uses the same queue name and the same worker ID. The harness resets the database
  before each probe, so no probe sees the state of another probe. Thus `workhorse.queue.name` and
  `workhorse.worker.queues` are compared as values.
- Each probe builds its pool with a maximum size of 4 connections. Thus
  `workhorse.worker.pool_max_size` must be the integer 4. Today an SDK writes the text `unknown`
  when it cannot read the size, in TypeScript, Python, Ruby, the JVM, and .NET. The text `unknown`
  fails the gate. A pending entry cannot excuse it.
- The JVM worker reads the size only from `Worker.Builder.poolMaxSize`, not from the
  `DataSource` (`Worker.java:1613`). Thus the JVM probe calls `.poolMaxSize(4)`.
- These must be identical: the keys, the key order, the type of each value, the event names, the
  severities, the bodies, the attribute keys, and the values apart from the next item.
- These can differ: the task IDs, the time stamps, the durations, the values of `resource`, and
  `error.type`.
- The harness runs each probe two times: one time with `WORKHORSE_LOG_LEVEL=debug`, and one time
  without the variable. The second run must give exactly one `INFO` record for the successful task,
  `workhorse.task.execution_finished`, and no `DEBUG` record.
- The gate scenario cannot force a failed heartbeat round. An SDK test that forces one checks
  `workhorse.worker.heartbeat_round_failed`.

These rules make the gate strict:

- The harness has one explicit list of landed probes. The prepare step, the build step, and the
  run step use only that list. The first change lists only the TypeScript probe. Each SDK change
  adds its probe to the list. The change that adds the seventh probe makes a test require all
  seven.
- A listed probe whose program or build target is missing, a failed build, a failed start, a
  timeout, a line that is not format 1, and a database failure always fail the gate.
- `protocol/log-format/gate-pending.json` can excuse only a comparison mismatch. Each entry names
  the SDK, the issue, and the full set of mismatches of that SDK. Each mismatch names the sequence,
  the index of the record, the key, the expected value, and the actual value. The harness excuses
  the SDK only if its full set of mismatches is equal to the set of the entry. A pending SDK that
  passes fails the gate, so the list gets shorter.
- Before it builds a probe, the harness checks each tool of the probes against its `mise.toml` pin
  in the `pinned` mode of `scripts/verify-toolchain.ts`. The `identity` mode checks only that a
  tool answers. The harness then builds and runs each probe without a network fetch. A separate
  step before it fetches the dependencies of each probe.
- `protocol/log-format/gate-expected.json` is written by hand from this record. No run of a probe
  writes it, and the harness has no option to update it.
- The shape check of an event in the `unordered` set ignores `workhorse.worker.id` for the JVM and
  Ruby when the rule of the event does not name it. `docs/parity.md` documents that these two SDKs
  add the key to each record of the worker, also to the maintenance and recovery records.
- The change that adds the seventh probe deletes `gate-pending.json` and the code that reads it.

The always-run `demo` CI lane runs the gate, because only that lane has PostgreSQL and the
toolchains of the demo workers. The lane does not install the pinned Rust toolchain today, so the
change that adds the Rust probe adds it. The step sets `DATABASE_URL_TEST` and runs
`pnpm db:reset:test` first, because the lane sets only the URL of the development database.
`scripts/log-format-gate.ts` holds the comparison, the probe of each SDK holds the scenario, and
`.github/workflows/ci.yml` holds the CI steps.

### 9. Compatibility decisions under ADR 0054

[ADR 0054](0054-define-what-1-0-0-promises.md) calls a change of an SDK API breaking when caller
code that ran correctly behaves differently. This record makes these decisions:

1. **The default destination.** A worker without a logger writes to standard output. This is not a
   breaking change. A log destination is not the result of an operation, and the governed surfaces
   name no log destination. The changelog of each SDK puts the change first and names
   `WORKHORSE_LOG_LEVEL=off`. A process that writes data to standard output and also runs a worker
   must set a logger or `off`.
2. **An invalid `WORKHORSE_LOG_LEVEL`.** The worker constructor now fails for an invalid value. This
   is not a breaking change. No release before this one reads the variable, so no correct
   configuration of an earlier release sets it with a Workhorse meaning.
3. **The level of `workhorse.task.completed`.** It moves from info to debug in each channel. This is
   not a breaking change. Event names and attribute names stay, and a severity is not a governed
   name.
4. **One destination for each record.** The JVM worker with `Worker.Builder.logger` and an
   OpenTelemetry logs bridge stops writing to OpenTelemetry. A JVM worker with only OpenTelemetry
   stops writing to `java.util.logging`, also for `workhorse.worker.run_failed`. The Python reporter
   stops writing to `logging`. The TypeScript reporter stops writing to `console.error`. The JVM
   Spring Boot starter gives a worker its SLF4J logger if the context has no `OpenTelemetry` bean
   and no `WorkhorseTelemetry` bean (section 3.1). These are not breaking changes, for the reason of
   decision 1. Each changelog names its change.
5. **A new event name.** `workhorse.worker.heartbeat_round_failed` is a new log event in each SDK.
   The five JVM events of section 3.1 get an OpenTelemetry form. A new event name is an addition,
   as ADR 0054 says for surface 7. It is not a breaking change.
6. **A new member of the TypeScript type `WorkhorseLogEvent`.** This is a type-level change of the
   TypeScript API. It ships in a minor release. Section 9.1 records the decision.

#### 9.1 The new member of `WorkhorseLogEvent` is a type-level change

`WorkhorseLogEvent` is an exported union of string literals in `typescript/core/src/telemetry.ts`.
A provider gets it in `WorkhorseTelemetryProvider.emitLog`, as `record.eventName`. Thus it is a type
that Workhorse gives to caller code. A new member can break caller code that compiles today. An
example is an exhaustive map:

```ts
const labels: Record<WorkhorseLogEvent, string> = {/* one entry for each member */};
```

After the change, this map has no entry for `workhorse.worker.heartbeat_round_failed`, and
`tsc` reports an error. A `switch` with an exhaustive `never` check fails in the same way.

ADR 0054 is not clear about this case:

- ADR 0054 says, for the TypeScript, Python, and Go APIs: "A type-level break is a break: a
  narrowed parameter or a widened return that an existing caller cannot hold counts". A wider
  union that a provider gets is a widened value that an exhaustive caller cannot hold.
- ADR 0054 says, for surface 7, that a new name is not breaking. The project also added members to
  this union in minor releases: `workhorse.worker.statement_slow` in 0.10.0, before 1.0.0, and
  `workhorse.worker.heartbeat_late` in 1.2.0, after 1.0.0. The 1.2.0 changelog calls the new event
  an addition.

The maintainer decided that the new member ships in a minor release, as
`workhorse.worker.heartbeat_late` did in 1.2.0. `docs/compatibility.md` states that a minor release can add a member to `WorkhorseLogEvent`. The
documentation comment of `WorkhorseLogEvent` states the same, and tells caller code not to map the
union exhaustively. The changelog of the release names the new member.

## Alternatives considered

- **Keep the default off.** This keeps each process quiet. But a new operator then sees nothing in
  four SDKs, and must learn the logger of each SDK before the first run. It also keeps the formats
  of Go and the JVM different. Rejected.
- **Write the native format of each language.** Go would use `slog.NewJSONHandler`, Python a
  `logging` formatter, and .NET `AddJsonConsole`. Each library has its own key names, time format,
  and level names. One query or alert cannot read the seven formats. Rejected.
- **Require an OpenTelemetry collector.** The collector gives one format, but it is a second
  process that each operator must run. Four SDKs then need an OpenTelemetry dependency, and the Go,
  Ruby, and .NET SDKs have no OpenTelemetry log path. Rejected. An application that has a collector
  gives Workhorse its logger, and that logger wins.
- **Write to standard error.** Standard error is the usual stream for diagnostics. But container
  platforms and log agents read both streams, and the issue states standard output. Some platforms
  mark each standard error line as an error. Rejected.
- **Cover `Queue`, `Admin`, and dashboard records too.** Section 1 gives the reasons. Rejected.
- **Find worker records with a scope or a scoped subscriber.** A TypeScript scope around each public
  method and a Rust scoped subscriber around each run were the first design. The second design had
  an `AsyncLocalStorage` scope around each `Queue` call of the worker. Application code inherits
  such a scope: a `Queue` override or a custom `WorkerQueueApi` can call an application callback
  inside it. The Rust scoped subscriber changes `has_been_set` for the process. Rejected for an
  explicit sink, and for the internal path of section 1.
- **A worker-bound view of the TypeScript `Queue`.** The third design made a view with
  `Object.create(queue)` and put the sink on it as data. The view is then the `this` of each method
  of an application subclass. A read of a `#private` field through the view throws a `TypeError`,
  and an instance write in an override goes to the view and not to the `Queue`. Rejected for the
  internal path of section 1.
- **Detect a logger from the configuration of a logging library.** Examples are a replaced
  `slog` default, or a root handler of `java.util.logging`. These checks read internal types and
  guess. Rejected: only a logger option or a provider registration counts.
- **Add an API option for the level.** Section 2 gives the reason. Rejected.
- **Use the JSON library of each language.** Section 4.6 gives the reason. Rejected.
- **An asynchronous writer with a bounded queue.** The second design had a queue of 1,024 lines
  for each process, one writer thread, a counter of dropped lines, a drain barrier of 1,000 ms at
  the end of a run, and a drop record. It kept a stalled reader away from the heartbeat. Rejected:
  the maintainer decided that the writer acts as the standard console logger of each language
  (section 5). A queue, a writer thread, and a drain barrier are more code in seven SDKs, and the
  common loggers of each language have the trade-off of 5.5. After a fork, the child also had no
  writer thread, so the design had to restart the thread and replace the queue in the child.
- **A deadline or a wait budget for each write.** The third design made each write non-blocking. It
  waited after `EAGAIN` with `poll`, `select`, or a sleep of 1 ms. Rejected, for the reason of the
  previous item. A non-blocking standard output is not supported (5.4).
- **Use `fs.writeSync` in TypeScript.** The third design wrote with `fs.writeSync` and waited with
  `Atomics.wait` after `EAGAIN`. That blocks the event loop of Node.js while the pipe is full. Then
  timers, heartbeats, and the shutdown deadline of `runWorkerProcess` also wait.
  `process.stdout.write` keeps the event loop running, and its limit bounds the memory (5.6).
  Rejected.
- **A writer thread in the JVM.** The third design wrote through a `FileChannel` on one private
  daemon thread, with a hand-off from the calling thread. Its only reason was `EAGAIN`, which is not
  supported now. A blocking `FileOutputStream` write is not interruptible, and an interrupt keeps
  descriptor 1 (5.6). Rejected.
- **Drain a buffer in an exit hook.** A synchronous write in an exit hook cannot stop at a deadline
  when the pipe is full. The writer has no queue, so no hook is necessary. In Node.js, a process
  that ends without `process.exit` already waits for the buffer. Rejected.
- **Write to the JVM `FileChannel` on the calling thread.** `FileChannel` is an interruptible
  channel. A bounded check with Temurin 25.0.4 interrupted a thread that waited in
  `FileChannel.write`. The channel closed with `ClosedByInterruptException`, and the JDK pointed
  descriptor 1 of the process to `/dev/null`. The worker interrupts its handler threads. Rejected.
- **No drop record in Node.js.** The writer could drop lines above the limit without a record. Then
  an operator cannot see the loss. Rejected: the record costs one line, and it has a defined
  resource (5.6).

## Consequences

- The default output of each SDK changes. Section 9 records each change and its class.
- `docs/parity.md` loses the row for the failed heartbeat round and the list of SDKs that add
  `workhorse.queue.name`. It keeps the Rust row for `workhorse.worker.queues` and states that it
  applies only to a `tracing` subscriber of the application.
- `protocol/log-format/` is a shared input of each CI lane, as `protocol/**` already is.
- A standard output record has no trace context. An application that needs trace correlation gives
  Workhorse an OpenTelemetry logger.
- A Go application that called `slog.SetDefault` and gave no `WorkerOptions.Logger` now gets JSON
  lines on standard output and not in its `slog` handler. It must pass `slog.Default()`.
- A stalled reader of standard output slows a worker that writes to it, also its heartbeat and its
  stop (5.5). A wait for a log write is an exception to rule 8 of ADR 0071. The architecture page
  and the production guide state this and the mitigation.
- In Node.js, a stalled reader of a POSIX pipe or socket costs up to 1 MiB of memory, one line, and
  one drop record. The writer drops lines above that threshold. `process.exit` loses the lines in
  the buffer (5.6).
- After the first Workhorse write in Node.js, a closed standard output no longer stops the process,
  also for a write of the application (5.3).
- A non-blocking standard output is not supported. In Python, Rust, and the JVM, a line can then be
  lost (5.4).
- A TypeScript `Queue` subclass that overrides a method takes the records of that method away from
  standard output (section 1).
- The Go SDK gets `golang.org/x/sys` as a direct dependency (5.3).

## Follow-ups

- Add trace keys to a later format, if operators ask for them.
