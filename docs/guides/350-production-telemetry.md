# How do I see what workers do in production?

<!-- scenario-names: billing, invoice.send -->

Telemetry is the traces, logs, and metrics that a process sends to a monitoring backend. Workhorse
sends its telemetry through the standard OpenTelemetry APIs of each language. Your application
selects the SDK, the log handler, and the backend. Telemetry does not change the behavior of the
queue.

A telemetry provider is the one destination in a process for Workhorse traces, metrics, and logs.
If no provider is registered, Workhorse discards traces and metrics, and a worker writes its log
records to standard output. The queue and the worker operate as usual.

## Read worker logs on standard output

**Example.** A Python worker runs in a container and processes the queue `billing`. The application
gives Workhorse no logger.

1. The worker starts and writes `workhorse.worker.started` as one JSON line on standard output.
2. The worker runs an `invoice.send` task. It writes `workhorse.task.execution_finished` with the
   outcome `succeeded`.
3. The container platform collects each line, and its log agent sends the line to your log
   aggregator.
4. The aggregator parses the line as JSON. An operator finds the task by its `workhorse.task.id`.

A worker writes a log record when it starts, claims a task, runs a handler, settles a task, and
stops. If your application gives Workhorse no logger, the worker writes each record to standard
output as one line of JSON. Each SDK writes the same format. Thus one parse rule reads the workers
of all languages.

Each line holds one record. `eventName` names the event, `severityText` gives the severity, and
`attributes` holds the identity of the task, the queue, and the worker. A line never holds a
payload, a result, or an error message.

Only the worker writes to standard output. A `Queue` or `Admin` object that your application
creates never writes to it. Thus a web server or a command-line tool that enqueues tasks keeps its
own output.

### Set the log level

`WORKHORSE_LOG_LEVEL` sets which records the worker writes to standard output. Set it in the
environment of the worker process:

- `info` is the default. The worker writes info and warning records.
- `debug` adds the frequent records, such as claims, heartbeats, and handler boundaries.
- `warn` writes only warnings.
- `off` writes no record.

The worker reads the variable when you create it. If the value is not one of these four, the
constructor stops with an error. Thus a mistake in the value is never silent. The variable does not
change the level of a logger that you give Workhorse.

### Send the lines to a log aggregator

A log aggregator, such as Splunk, collects the log lines of many processes and makes them
searchable. Each Workhorse line is a complete JSON object, so the aggregator needs one parse rule:

1. Collect the standard output of each worker process. A container platform does this for each
   container.
2. Tell the aggregator to parse each line as JSON. For example, give the Splunk input the source
   type `_json`.
3. Use `timestamp` as the time of the event, and `severityText` as its level.
4. Set `OTEL_SERVICE_NAME` in the environment of each worker. The `resource` of each line then
   names your service.

If the reader of standard output stops reading, each write of the worker waits. Then a heartbeat
can be late, and a stop can take longer. A container platform reads standard output all the time.
If your reader can stop, set `WORKHORSE_LOG_LEVEL=off`, or give Workhorse a logger that has its own
buffer. On Linux and macOS, the TypeScript worker does not wait for a pipe or a socket. It keeps a
bounded buffer, drops the lines above it, and later writes one `workhorse.log.records_dropped`
record with the count. On Linux and macOS, a write of the TypeScript worker to a file or a
terminal waits.

### Limit the size of the container log

A container runtime keeps the standard output of each container in a log on the host. Workhorse
does not rotate that log. The default log driver of Docker, `json-file`, does not rotate it either.
Thus the log of a worker that runs for a long time can fill the disk of the host.

1. For Docker, set `max-size` and `max-file` for the `json-file` driver. Set them in
   `daemon.json` for all containers, or with `--log-opt` for one container.
2. Alternatively, use the Docker `local` log driver. It rotates its files without configuration.
3. On Kubernetes, the kubelet rotates the log of each container. Its configuration sets the limits.

A setting in `daemon.json` applies only to a container that starts after the Docker daemon
restarts.

<details>
<summary>Reference: container log rotation</summary>

| Runtime                        | Rotation without configuration | Settings                                                                 |
| ------------------------------ | ------------------------------ | ------------------------------------------------------------------------ |
| Docker, `json-file` log driver | None                           | `max-size` and `max-file` in `log-opts` of `daemon.json`, or `--log-opt` |
| Docker, `local` log driver     | Yes                            | `max-size` and `max-file`                                                |
| Kubernetes                     | Yes, by the kubelet            | `containerLogMaxSize` and `containerLogMaxFiles`                         |

`json-file` is the default log driver of Docker.

More detail: [Telemetry: Standard output records](../architecture/telemetry.md#standard-output-records).

</details>

### Use your own logger instead

If you give Workhorse a logger, or register a telemetry provider, the worker writes each record
there. It then writes no record to standard output. Workhorse never writes one record to both
destinations. Each SDK has its own option, as the reference block lists. A provider that you
register after you create a TypeScript, Python, Rust, or Java worker gets the next record.

If your application also writes its own data to standard output, give Workhorse a logger, or set
`WORKHORSE_LOG_LEVEL=off`. Then your data and the Workhorse lines do not mix.

<details>
<summary>Reference: standard output records</summary>

**Line.** One JSON object and one `\n`. The keys come in this order: `timestamp`,
`observedTimestamp`, `severityText`, `severityNumber`, `eventName`, `body`, `attributes`,
`resource`, and `scope`.

| Key            | Value                                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `timestamp`    | UTC time as `YYYY-MM-DDTHH:MM:SS.mmmZ`. `observedTimestamp` is the same text.                             |
| `severityText` | `DEBUG`, `INFO`, or `WARN`, with `severityNumber` 5, 9, or 13.                                            |
| `eventName`    | The Workhorse event name, such as `workhorse.task.execution_finished`.                                    |
| `attributes`   | The attributes of the record, sorted by key.                                                              |
| `resource`     | `service.name` from `OTEL_SERVICE_NAME`, else `unknown_service:<language>`, and `telemetry.sdk.language`. |
| `scope`        | `{"name":"workhorse"}`.                                                                                   |

**`WORKHORSE_LOG_LEVEL`.** `debug`, `info`, `warn`, or `off`, in any ASCII case. Not set or empty is
`info`. Another value stops the worker constructor with
`WORKHORSE_LOG_LEVEL must be debug, info, warn, or off`.

**The logger that wins over standard output:**

| SDK        | Logger                                                                                                                                                                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | A registered telemetry provider, such as `registerOpenTelemetry()`                                                                                                                                                                                                                          |
| Python     | An OpenTelemetry logger provider                                                                                                                                                                                                                                                            |
| Go         | `WorkerOptions.Logger`                                                                                                                                                                                                                                                                      |
| Rust       | A `tracing` subscriber                                                                                                                                                                                                                                                                      |
| Ruby       | The `logger:` of `Worker.new`. `ActiveJob.handle` gives `Rails.logger`.                                                                                                                                                                                                                     |
| JVM        | `Worker.Builder.logger`, else an OpenTelemetry instance with a logs bridge. If the context has no `OpenTelemetry` bean and no `WorkhorseTelemetry` bean, the Spring Boot starter gives a logger on SLF4J. With one of these beans and no logs bridge, the worker writes to standard output. |
| .NET       | `WorkerOptions.LoggerFactory`. `Workhorse.Hosting` gives the factory of the host, and `NullLoggerFactory.Instance` writes no record.                                                                                                                                                        |

**Writer.** Each process has one writer. Except in TypeScript, it writes each line on the thread of
the record, under one lock, and waits for the write. On POSIX, the TypeScript writer waits only for
a file or a terminal. For a pipe or a socket, it drops a line while the buffer of `process.stdout`
holds more than 1,048,576 bytes. If standard output is closed, the writer stops writing and reports
once to standard error. The .NET and Rust writers cannot always detect a closed output. In each
case, the workers continue.

More detail: [Telemetry: Standard output records](../architecture/telemetry.md#standard-output-records) and [Telemetry: Structured logs](../architecture/telemetry.md#structured-logs).

</details>

## Register a telemetry provider

**Example.** A TypeScript worker process starts, runs tasks, and stops.

1. At startup, the process imports core and creates a worker. No provider is registered, so core
   discards each span and metric. The worker writes its log records to standard output.
2. The process configures the global OpenTelemetry SDK. Then it calls `registerOpenTelemetry()`.
   Core now sends its records to that SDK, and the worker writes no more lines to standard output.
3. Later, another library tries to register its own provider. Workhorse rejects it. The first
   provider continues to get the records.
4. At shutdown, the process stops its workers and metric observers. Then it calls the cleanup
   function that registration returned. Core discards records again.

In TypeScript, OpenTelemetry is not part of core. To connect it:

1. Install `@stablemates/workhorse-otel` and the OpenTelemetry API packages that it accepts.
2. Configure the global SDK providers.
3. Call `registerOpenTelemetry()` one time when the process starts.

```ts
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";

const unregisterTelemetry = registerOpenTelemetry();
```

An import of either package does not register a provider. Until a provider is registered, core
sends no span or metric. At shutdown, stop the workers and metric observers first. Then call
`unregisterTelemetry()`.

Workhorse rejects a second active provider. Thus, two libraries cannot replace the telemetry of each
other.

Python workers use the optional `telemetry` package extra. Go applications install their own
providers. The Go worker writes its logs to the `*slog.Logger` that you give it, or else to standard
output.

The .NET SDK emits through the `ActivitySource` and the `Meter` of the runtime. Both are named
`workhorse`, and the SDK depends on no OpenTelemetry package. An application that uses the
OpenTelemetry SDK for .NET calls `AddSource("workhorse")` and `AddMeter("workhorse")`. Without a
listener, the SDK starts no span and records no measurement.

<details>
<summary>Reference: TypeScript provider registration</summary>

`@stablemates/workhorse-otel` declares these peer dependencies:

- `@opentelemetry/api >=1.9.0 <2`
- `@opentelemetry/api-logs >=0.200.0 <0.300.0`
- `@stablemates/workhorse >=1.0.0 <2.0.0`

`registerOpenTelemetry()` calls `registerTelemetryProvider(provider)` and returns its cleanup
function.

- Until a provider registers, core's permanent no-op provider discards every record. A worker
  writes its log records to standard output instead.
- Registration rejects another active provider.
- The cleanup function is idempotent and restores the no-op provider.
- Core re-creates its instruments when the provider changes, so registration can occur after
  import.

More detail: [Telemetry: Telemetry provider contract](../architecture/telemetry.md#telemetry-provider-contract) and [Telemetry: OpenTelemetry adapter](../architecture/telemetry.md#opentelemetry-adapter).

</details>

<details>
<summary>Reference: .NET instrumentation</summary>

- The `ActivitySource` and the `Meter` both use the instrumentation name `workhorse` and the SDK
  version.
- The application calls `AddSource("workhorse")` on its tracer provider and `AddMeter("workhorse")`
  on its meter provider.
- The SDK uses `Counter<T>` and `Histogram<T>` from `System.Diagnostics.Metrics`.
- The enqueue injects W3C trace context through `DistributedContextPropagator.Current`. The worker
  extracts it and starts the handler span with the enqueue as its parent.
- The worker logs through the `ILoggerFactory` in `WorkerOptions.LoggerFactory`. Without one, it
  writes JSON lines to standard output at the `WORKHORSE_LOG_LEVEL` threshold.

More detail: [Schema and SQL protocol: .NET telemetry](../architecture/schema-and-protocol.md#net-telemetry).

</details>

## Follow a task from enqueue to execution

A trace shows the spans of one request across processes. A span is one timed operation in a trace.
Workhorse keeps the trace of a task across the time between enqueue and execution.

**Example.** A web request places an order. The request handler enqueues an `invoice.send` task
with a run time 10 minutes later. A worker in another process runs the task.

1. At 0 min, the web request is in an HTTP server span. The TypeScript queue makes an enqueue span
   below it.
2. PostgreSQL stores the trace context of the enqueue span next to the payload. The payload does
   not change.
3. At 10 min, a worker claims the task. The claim returns the stored trace context.
4. The worker makes the stored context the parent of the handler span. The handler span joins the
   first trace.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/production-telemetry-trace-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/production-telemetry-trace-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/production-telemetry-trace-dark.png">
  <img src="../../site/public/diagrams/production-telemetry-trace-light.png" width="960" alt="One trace connects the enqueue and the handler run in another process">
</picture>

In your backend, one trace shows the HTTP request, the enqueue, and the handler run. The handler ran
10 minutes later in another process.

For a single task or a batch, the TypeScript, Java, and .NET queues make an enqueue span and store
its context. Python, Go, Rust, and Ruby queues store the active context of the caller. Each worker
can restore the two forms, and all workers use the same span names. Thus, one trace can include
workers in different languages. The Go host installs its own providers, and the library adds no SDK
or exporter.

Not every runtime emits every span. For example, the Go and Rust workers emit only the handler span
and the retry span. No worker emits a span for its heartbeat round. Thus a trace query can find
fewer spans for the workers of one runtime than for the workers of another runtime.

The web request can also carry baggage, for example the email address of the customer. Baggage is a
set of values that OpenTelemetry sends with a request. Workhorse does not store baggage. Baggage
often holds sensitive values or values that a user controls. In durable storage, these values are
difficult to limit and to remove.

<details>
<summary>Reference: trace context and spans</summary>

**Stored context.** `task.trace_context` holds `traceparent` and an optional `tracestate`.

- Each language enforces 1,024 bytes before enqueue: TypeScript `MAX_TRACE_CONTEXT_BYTES`, Python
  `_telemetry.MAX_TRACE_CONTEXT_BYTES`, Go `maxTraceContextBytes`, Ruby
  `Telemetry::MAX_TRACE_CONTEXT_BYTES`, Java `Telemetry.MAX_TRACE_CONTEXT_BYTES`, and .NET
  `MaxTraceContextBytes`. Rust checks
  the same limit inline.
- The column is separate from `task.payload` and excluded from operator projections.
- An idempotent replay keeps the first accepted context.
- Workhorse never persists baggage.
- A child task prefers its parent task's stored context over the ambient handler context.
- The TypeScript task group calls `createTaskGroup`, `taskGroup`, `addToTaskGroup`, and
  `addToTaskGroupAsMember` also make an enqueue span. The Java and .NET task group methods store the
  active context of the caller.

**TypeScript spans:** `workhorse.enqueue`, `workhorse.claim`, `workhorse.handler`,
`workhorse.heartbeat`, `workhorse.retry`, `workhorse.complete`, `workhorse.recovery`,
`workhorse.maintenance`, and `workhorse.schedule.synchronize`. Only the single-lease methods
`Queue.heartbeat`, `Queue.heartbeatStatus`, and `Queue.tryHeartbeat` emit `workhorse.heartbeat`. The
span gets `workhorse.heartbeat.status` only after PostgreSQL returns a status. A worker heartbeat
round emits no span in any runtime. A TypeScript worker on a custom queue without `heartbeatMany`
and without the shared heartbeat connection calls the `heartbeatStatus` of that queue for each
lease. That call emits a span only if the custom queue emits one.

`workhorse.handler` is a consumer span. Span attributes can include `workhorse.task.id`,
`workhorse.task.type`, `workhorse.task.attempt`, and `workhorse.queue.name`. Workhorse emits at most
eight attributes on one span and exports `TRACE_ATTRIBUTE_COUNT_LIMIT = 8`.

**Spans in other runtimes.** The other runtimes emit a subset of the TypeScript spans with the same
names:

- Python and Ruby workers: `workhorse.claim`, `workhorse.handler`, `workhorse.retry`,
  `workhorse.complete`, `workhorse.recovery`, and `workhorse.maintenance`.
- The Java queue and worker: the same six spans, `workhorse.enqueue`, and
  `workhorse.schedule.synchronize`.
- The .NET queue and worker: the same six spans and `workhorse.enqueue`.
- The Go and Rust workers: `workhorse.handler` and `workhorse.retry`.

More detail: [Telemetry: Trace context propagation](../architecture/telemetry.md#trace-context-propagation), [Telemetry: TypeScript spans](../architecture/telemetry.md#typescript-spans), [Telemetry: Python spans](../architecture/telemetry.md#python-spans), [Telemetry: Go spans](../architecture/telemetry.md#go-spans), [Telemetry: Rust spans](../architecture/telemetry.md#rust-spans), [Telemetry: Ruby spans](../architecture/telemetry.md#ruby-spans), [Telemetry: JVM spans](../architecture/telemetry.md#jvm-spans), [Schema and SQL protocol: JVM telemetry](../architecture/schema-and-protocol.md#jvm-telemetry), and [Schema and SQL protocol: .NET telemetry](../architecture/schema-and-protocol.md#net-telemetry).

</details>

## Read lifecycle logs without task data

Workhorse logs tell you what changed in a task, a queue, or a worker. The structured lifecycle
records do not contain the data of your application. A few error records are different, and this
section names them.

**Example.** An `invoice.send` task fails on its last attempt.

1. The worker writes `workhorse.task.failure_processed` at info severity.
2. The record names the task ID, the task type, the attempt outcome, and the worker ID.
3. The record does not contain the error message or the invoice payload.
4. To read the error, you open the task by its ID.

At the same time, another worker looks for expired leases and finds none. That worker writes no log.

Info logs show state changes that are important to an operator. Examples are worker lifecycle,
execution outcomes, cancellation, recovery, routines, and schedule changes. Debug logs show
frequent details, such as claims, heartbeats, handler boundaries, completions, checkpoints, and
progress.

If a routine finds nothing to change, Workhorse records it only in metrics. This includes an
expected lock conflict between workers. Thus, a routine log shows changed rows or a failed phase.

The lifecycle records carry stable event names and the identifiers of the task, queue, worker, and
schedule. They do not carry payloads, results, error messages, idempotency keys, or durable values
that a handler saved. Thus, a shared backend does not get a copy of your application data with each
lifecycle record.

Other records can keep the text of an error. An error can hold a value of a task, or a driver
error can name the database host, user, or path. These records include:

- the errors that a dashboard host logs, for example a failed compatibility check
- the failures that a worker host or a process helper logs or writes to standard error
- the Go worker warning of a failed `tick_v1` phase

If you export logs, treat each record of a dashboard host or a worker host as sensitive. Treat each
warning or error record without a lifecycle event name as sensitive too. Also treat the standard
error of a worker process as sensitive.

Go applications give an `*slog.Logger` in `WorkerOptions.Logger`. The Go worker then uses the same
event names and attributes as the JavaScript worker. This applies to handler boundaries, claims,
settlements, rejected heartbeats, recovery, and batch dispatch.

.NET applications give an `ILoggerFactory` in `WorkerOptions.LoggerFactory`, and in
`QueueOptions.LoggerFactory` and `AdminOptions.LoggerFactory` for the queue and operator records. In
a Generic Host, `Workhorse.Hosting` gives all three the logger factory of the host.

<details>
<summary>Reference: log severities and content</summary>

| Severity | Records cover                                                                                                                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Debug    | Enqueue acceptance and replay, claims, accepted heartbeats, handler registration and execution boundaries, task completion, checkpoints, progress, schedule replay, and worker deregistration.                                                                                                                      |
| Info     | Queue and worker lifecycle, final execution outcomes, rejected heartbeats, rejected completion and failure, cancellation, durable waits, promotion and recovery, schedule changes, and redrive.                                                                                                                     |
| Warning  | `workhorse.handler.signal_swallowed`, `workhorse.handler.missing`, `workhorse.handler.batch_evidence_failed`, `workhorse.worker.polling_only`, `workhorse.worker.reporter_failed`, `workhorse.worker.shutdown_settlement_failed`, `workhorse.worker.statement_slow`, and `workhorse.worker.heartbeat_round_failed`. |

`workhorse.maintenance.completed` is info, and only when the phase changes rows or returns an error.
Successful no-ops and skipped advisory locks emit no log. Maintenance counters and duration
histograms still record them.

**Never logged:** payloads, results, error messages, cancellation reasons, idempotency keys, and
progress and checkpoint values in a lifecycle record. The other records that this section names can
keep error text.

**Go.** A nil `WorkerOptions.Logger` writes each worker record to standard output as one JSON
line. `WORKHORSE_LOG_LEVEL` sets the threshold: `debug`, `info`, `warn`, or `off`. The worker does
not read `slog.Default()`. To use it, pass `slog.Default()` as `WorkerOptions.Logger`.
`Queue.WithLogger` and `Admin.WithLogger` set the logger of the queue and the operator client.
Without one, they write no record.

**.NET.** A null `WorkerOptions.LoggerFactory` makes the worker write JSON lines to standard
output. `WORKHORSE_LOG_LEVEL=off` or `NullLoggerFactory.Instance` turns the records off. A null
`QueueOptions.LoggerFactory` or `AdminOptions.LoggerFactory` uses `NullLoggerFactory`, so the queue
and `Admin` log nothing.

More detail: [Telemetry: Structured logs](../architecture/telemetry.md#structured-logs), [Telemetry: Log content limits](../architecture/telemetry.md#log-content-limits), and [Schema and SQL protocol: .NET telemetry](../architecture/schema-and-protocol.md#net-telemetry).

</details>

### Read the logs of dashboard requests

The dashboard host writes one log record for each operator request. The record shows the request
and its result, but not the data that the operator sent.

**Example.** An operator pauses the queue `billing` from the dashboard and types a reason.

1. The request takes 1.5 seconds.
2. After the procedure returns, the dashboard host writes one record at warning severity.
3. The record names the procedure, the HTTP status, and the duration.
4. The record does not contain the reason or the queue name.

The dashboard host writes one structured log after each matched oRPC procedure returns. A
successful request uses debug severity. A slow request uses warning severity. A failed request uses
error severity. Thus, frequent polling does not fill the views of higher severity.

A request record does not contain inputs, outputs, error details, headers, or query values. You can
trace an operator action, and the logging backend gets no application data. Assets and application
pages do not make these records.

<details>
<summary>Reference: dashboard RPC logs</summary>

| Event                               | Severity and condition                              |
| ----------------------------------- | --------------------------------------------------- |
| `workhorse.dashboard.rpc_completed` | Debug below 1,000 ms. Warning at or above 1,000 ms. |
| `workhorse.dashboard.rpc_failed`    | Error for an HTTP status of 400 or greater.         |

Both set `rpc.system = "orpc"`, `rpc.method`, `http.response.status_code`, and
`workhorse.dashboard.rpc.duration_ms`. In workspaces mode they add `workhorse.dashboard.workspace`.

Assets, application pages, authorization failures, and schema compatibility failures produce no
RPC record.

More detail: [Telemetry: RPC logs](../architecture/telemetry.md#rpc-logs).

</details>

### Read the demo logs

The demo runs one worker for each of the seven languages. Each demo worker gives the SDK no logger,
so it writes its records to standard output in the format of this guide.

**Example.** A developer runs the demo. A demo worker fails a task.

1. The Go worker writes its failure record as one JSON line on standard output.
2. The demo launcher shows the line on the console, with the name `go` in front.
3. The developer starts the demo again in telemetry mode.
4. The TypeScript workers now send their records to the OTLP backend. The other workers still write
   to standard output.

The development launcher sets the debug level for each worker, so the console also shows the
claims and the handler boundaries. It also keeps each line of a process in a console log file. In
the demo image, each worker record goes to the container log as one JSON line without a name in
front, so `docker logs` gives one JSON object on each line.

<details>
<summary>Reference: demo logs</summary>

- The development launcher sets `WORKHORSE_LOG_LEVEL=debug` for each demo worker.
- Each launcher sets `OTEL_SERVICE_NAME` of each process to its service name, such as
  `workhorse-demo-worker-go`.
- Console log file: `logs/<environment>/<service>.console.log` under the repository root.
  `WORKHORSE_DEMO_ENV` sets `<environment>`. The default is `development`.
- A console log file rotates before it would pass 10,485,760 bytes. The launcher keeps five numbered
  archives.
- `WORKHORSE_DEMO_TELEMETRY = "true"` adds one OTLP log processor plus trace and metric
  instrumentation to the Node processes. The TypeScript workers then register a telemetry provider.

More detail: [Telemetry: Demo logs](../architecture/telemetry.md#demo-logs).

</details>

## Collect database metrics

The state of all queues is in the database. The metrics of one process cannot show it, so you need
a collector. The [metrics guide](355-observability.md#collect-database-metrics-in-one-service)
explains the two public collectors and their instruments. It also tells how to prevent duplicate
observations.

## Group metrics by task type and queue

**Example.** Your team wants to know which task type got slower after the release on Tuesday.

1. You group the handler duration histogram by task type.
2. The runtime of `invoice.send` is two times longer than before.
3. You group the failures by queue. All failures come from `billing`.

Lifecycle counters and handler timing metrics have the task type and the queue name as attributes.
SigNoz can group throughput, failures, retries, and runtime by either value. To see how frequently
Workhorse combines keyed requests, use the
[enqueue outcome metric](355-observability.md#read-the-signals-together).

Keep the queue names and task types as stable application identifiers. The
[metrics guide](355-observability.md) tells which attributes metrics can carry. It also tells why
values without a bound are not attributes. Traces keep the identity of each task.

<details>
<summary>Reference: metric attributes and cardinality</summary>

| Instruments                                                     | Attributes                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------ |
| Lifecycle counters and handler instruments                      | `workhorse.queue.name` and `workhorse.task.type`             |
| `workhorse.tasks.enqueue.outcomes`                              | Queue and bounded `workhorse.enqueue.outcome`                |
| `workhorse.handler.executions` and `workhorse.handler.duration` | Add the bounded `workhorse.handler.outcome`                  |
| `workhorse.schedule.fired` and `workhorse.schedule.lag`         | `workhorse.schedule.namespace` and `workhorse.schedule.name` |

Task IDs, worker IDs, tags, payload values, and error messages are forbidden metric attributes.
Schedule namespace and name appear only on the two schedule instruments.

Workhorse exports `METRIC_ATTRIBUTE_CARDINALITY_LIMIT = 2,000` for explicit SDK reader limits.

More detail: [Telemetry: Metric attributes](../architecture/telemetry.md#metric-attributes) and [Telemetry: Cardinality](../architecture/telemetry.md#cardinality).

</details>

## Filter each signal by deployment

Set the environment and the service name in the host application. Then you can filter each log,
metric, and trace by deployment.

**Example.** Your staging and production deployments both run `billing` workers. Both send
telemetry to one SigNoz.

1. At startup, each host application sets its environment and service name on its OpenTelemetry
   resource.
2. While the process runs, the SDK adds the two values to each log, metric, and trace.
3. During an incident, an operator opens the Workhorse tasks dashboard in SigNoz and selects
   production.
4. Each panel shows only production.

Set `deployment.environment.name` and `service.name` as OpenTelemetry resource attributes in the
host application. The SDK adds them to logs, metrics, and traces. Thus, Workhorse does not repeat
them at each recording site. Producer calls, such as `Queue.enqueue`, get the same attributes.

`pnpm demo:otel` loads the Workhorse tasks dashboard into SigNoz. To apply dashboard changes
without a restart of SigNoz, run `pnpm signoz:dashboards`. The dashboard variables filter by
environment, service, queue, and task type. The panels show throughput, terminal failures, runtime
percentiles, worker slots, queue pressure, success rate, and the estimated time to empty the queue.

The table of slow tasks ranks task types from handler spans. Trace sampling can change that rank.
For percentiles of one task type without sampling, use the handler histogram.

<details>
<summary>Reference: SigNoz dashboard</summary>

The import artifact is `docs/signoz/workhorse-business-metrics-v1.json`, dashboard
`workhorse-tasks`.

| Variable    | Attribute                     |
| ----------- | ----------------------------- |
| Environment | `deployment.environment.name` |
| Service     | `service.name`                |
| Queue       | `workhorse.queue.name`        |
| Task type   | `workhorse.task.type`         |

Panels: Enqueued tasks, Started tasks, Running and waiting tasks, Completed tasks, Execution
outcomes, Handler runtime percentiles, 10 slowest task types, Worker slots, Queue depth, Oldest
ready task, Estimated queue drain time, Terminal success rate, and 10 slowest task executions.

More detail: [Telemetry: Dashboards and alerts](../architecture/telemetry.md#dashboards-and-alerts).

</details>

## Next

- [355-observability.md](355-observability.md) — collect and read runtime and database metrics
- [310-workers.md](310-workers.md) — where telemetry runs in a deployment
- [320-statistics.md](320-statistics.md) — how the dashboard gets statistics for long windows

---

Exact instruments, attributes, storage bounds, and alert thresholds:
[`architecture/telemetry.md`](../architecture/telemetry.md#opentelemetry-traces-logs-and-baseline-metrics).
