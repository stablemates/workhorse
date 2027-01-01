# Workhorse for Java and Kotlin

The JVM SDK of the Workhorse durable task queue for PostgreSQL. The Java core has a queue client,
an operator client, a worker runtime, and a dashboard backend. A Kotlin module and a Spring Boot
starter extend it.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-dark.png">
  <img src="https://workhorse.run/diagrams/readme-overview-light.png" width="960" alt="One protocol for your workers and your dashboard">
</picture>

An AI agent should read [the Workhorse documentation index](https://workhorse.run/llms.txt) first.

## Install

The JVM SDK has three artifacts. All three use the group `run.workhorse` and one version.

| Artifact                        | Package                | Use it for                                                       |
| ------------------------------- | ---------------------- | ---------------------------------------------------------------- |
| `workhorse`                     | `run.workhorse`        | The queue client, `Admin`, the worker, and the dashboard backend |
| `workhorse-kotlin`              | `run.workhorse.kotlin` | Suspend handlers, suspend wrappers, and a worker DSL             |
| `workhorse-spring-boot-starter` | `run.workhorse.spring` | Auto-configuration, transactions, lifecycle, and health          |

Maven Central serves these artifacts from `0.9.0`. A Gradle build adds the core:

```groovy
implementation("run.workhorse:workhorse:1.5.0")
```

A Maven build adds the core:

```xml
<dependency><groupId>run.workhorse</groupId><artifactId>workhorse</artifactId><version>1.5.0</version></dependency>
```

The Kotlin module and the starter use the same group and version. Add the Kotlin module for
suspend handlers:

```groovy
implementation("run.workhorse:workhorse-kotlin:1.5.0")
```

```xml
<dependency><groupId>run.workhorse</groupId><artifactId>workhorse-kotlin</artifactId><version>1.5.0</version></dependency>
```

Add the starter for a Spring Boot application:

```groovy
implementation("run.workhorse:workhorse-spring-boot-starter:1.5.0")
```

```xml
<dependency><groupId>run.workhorse</groupId><artifactId>workhorse-spring-boot-starter</artifactId><version>1.5.0</version></dependency>
```

The core puts PgJDBC on the runtime class path only. If your code names a PgJDBC class, such as
`PGSimpleDataSource`, also add `org.postgresql:postgresql` 42.7.15 or newer.

Each command names the version of this release, because a Gradle or Maven dependency has no form
without a version. [Compatibility](https://workhorse.run/docs/compatibility) states the supported
Java, Kotlin, Spring Boot, and PgJDBC versions.

Install the schema once, as a deployment step. The application never installs or migrates it.

```bash
npx --package @stablemates/workhorse@1.5.0 workhorse schema install
```

The machine that runs that deployment step needs Node.js 22 or newer. The application itself needs
no Node.js.

Pin that version to the JVM artifact version the application depends on. The two come from one
commit of this repository, so the numbers match. The application refuses a schema below its schema
floor, the oldest schema version it runs against. A schema at or above the floor is compatible
while it still serves the application's protocol.

Runtime processes verify compatibility instead of changing the schema. Call
`Queue.assertCompatible()` or `Admin.assertCompatible()` at startup. A refusal is a
`CompatibilityException`, whose `code()` names the reason.

Requires Java 21 or newer and PostgreSQL 15 through 18.

The core needs PgJDBC 42.7.15 or newer and JSpecify. The Kotlin module needs Kotlin 2.2 or newer.
Starter 1.5.0 accepts Spring Boot 4.0. The next minor release requires Spring Boot 4.1 or newer.
If Spring Boot selects an older driver, override
`org.postgresql:postgresql` with 42.7.15 or newer. With the Spring Boot Maven parent, set
`postgresql.version`. With the Spring Boot and `io.spring.dependency-management` plugins, set
`extra["postgresql.version"] = "42.7.15"` in `build.gradle.kts` or `ext['postgresql.version'] = '42.7.15'`
in `build.gradle`.

## Run one task

This Java program enqueues one task and runs it with `Worker.runOnce()`. The release check builds
and runs it from `jvm/release-consumer/java`.

```java
PGSimpleDataSource dataSource = new PGSimpleDataSource();
dataSource.setURL(args[0]);
Queue queue =
    new Queue(ConnectionSource.of(dataSource), QueueOptions.builder().defaultQueue(QUEUE).build());
EnqueueResult enqueued = queue.enqueue(TASK_TYPE, Map.of("packaged", true));

try (Worker worker =
    Worker.builder(dataSource)
        .queues(QUEUE)
        .disableRegistry(true)
        .handle(TASK_TYPE, Map.class, (context, payload) -> Map.of("echo", payload))
        .build()) {
  if (!worker.runOnce()) throw new IllegalStateException("the worker ran no handler");
}
```

The same task in Kotlin uses a suspend handler. The release check builds and runs it from
`jvm/release-consumer/kotlin`.

```kotlin
val dataSource = PGSimpleDataSource().apply { setURL(args[0]) }
val queue = Queue(ConnectionSource.of(dataSource))
val taskId = runBlocking {
  queue
    .enqueueSuspend(TASK_TYPE, mapOf("packaged" to true), EnqueueOptions.builder().queue(QUEUE).build())
    .taskId()
}

workhorseWorker(dataSource) {
    queues = listOf(QUEUE)
    disableRegistry = true
    handle<Map<String, Any?>>(TASK_TYPE) { _, payload -> mapOf("echo" to payload) }
  }
  .use { worker -> check(worker.runOnce()) { "the worker ran no handler" } }
```

These examples use `PGSimpleDataSource`, which is not a pool. It opens a new connection for each
statement. In production, give `Queue` and `Worker` a pooled `DataSource`, such as HikariCP. Then
declare the pool size with `poolMaxSize`, because a `DataSource` does not report it.

Handlers receive at-least-once delivery. Use stable provider idempotency keys around external
effects. In production, run the worker with `WorkerProcess.runWorkerProcess(worker)`, or with the
Spring Boot starter.

`jvm/examples/` holds each Java and Kotlin snippet of the documentation. It also holds a JDBC
transaction, a Spring `@Transactional` service, the dashboard filter, and a worker process. Its
tests run every snippet against PostgreSQL. It is not an artifact and is never published.

`jvm/examples/programs/` holds the scenario programs that the other SDKs also have: the quickstart,
a transactional enqueue, a dedicated worker, an orchestration, a demo worker, and an agentic flow.
Each program has a `main` method and reads a JDBC URL from `WORKHORSE_DATABASE_URL`. The demo
worker reads `DATABASE_URL_PRIMARY`. Its tests start each program in a child JVM against
PostgreSQL. It is not an artifact and is never published.

`jvm/connection-budget-probe/` holds the JVM probe of the connection budget benchmark. The
benchmark driver starts it with `java` for each cell. It is not an artifact and is never published.

## Package boundary

The core is the named Java module `run.workhorse`. Every package is `@NullMarked`, so
a Kotlin caller reads each nullable value as a nullable type.

- `Queue` enqueues, cancels, signals, completes human waits, creates task groups, and synchronizes
  schedules, policies, budgets, and contracts. Each method has two forms. The source form takes a
  connection from the `ConnectionSource` for the call. The caller form takes your `Connection`
  first and runs in your open transaction, so the enqueue becomes part of your commit. The SDK
  never commits, rolls back, or closes a connection that you give it.
- `Worker` takes a `DataSource`, registers handlers by task type, and runs each handler on its own
  virtual thread under a lease. Each claim names the task types of its handlers and batch handlers,
  so a higher-priority task of another type does not hide the tasks that the worker can run.
  `WorkerProcess.runWorkerProcess(worker)` drains the worker on `SIGINT` or `SIGTERM`.
- `HandlerContext` offers checkpoints, durable sleeps, signal and human waits, child tasks, task
  groups, and progress. PostgreSQL owns every durable decision, and an unresolved wait suspends the
  task.
- `Admin` lists, inspects, and repairs tasks, dead letters, waits, workers, queues, and task groups.
- `dashboard.Dashboard` is a Jakarta Servlet filter that serves the dashboard under its own path.
- Payloads and results go through a `JsonCodec`. The default codec reads JSON into maps, lists,
  strings, numbers, and booleans. The starter supplies a codec on the application's Jackson
  `JsonMapper`.
- When the OpenTelemetry API is on the class path, the SDK adds spans, metrics, and trace
  propagation. Without it, telemetry does nothing.

Each Workhorse exception extends the unchecked `WorkhorseException`. An invalid argument throws
`IllegalArgumentException`. The SDK never installs or migrates the
shared PostgreSQL schema.

### Kotlin

`workhorse-kotlin` adds no protocol behavior. It gives each `Queue`, `Admin`, and handler context
call a suspend form, such as `enqueueSuspend`. `workhorseWorker` builds a `Worker` with a DSL, and
`handle<P>` registers a `SuspendHandler` with a reified payload type.

### Spring Boot

`workhorse-spring-boot-starter` builds `Queue` and `Admin` beans from the application's
`DataSource`. With several `DataSource` beans, set `workhorse.data-source` to the bean name that
Workhorse uses, or mark one bean `@Primary`. The starter requires only the core, `spring-boot-autoconfigure`, and
`spring-boot-jdbc`. Add Jackson, Spring Boot health, `spring-web`, or the OpenTelemetry API to use
the feature that needs it. An enqueue inside `@Transactional` joins that transaction. The worker is
off by default. A worker process sets `workhorse.worker.enabled=true`, and the starter then
registers every `TaskHandler` bean. Keep `spring.lifecycle.timeout-per-shutdown-phase` above
`workhorse.worker.shutdown-grace` plus 2 seconds. Then Spring waits for the drain and the cleanup.

## Worker log records

A worker writes its log records to standard output, one JSON object on each line. These are the
records of its runs, claims, heartbeats, settlements, maintenance, and handler contexts. The format
is the same in each Workhorse SDK
([ADR 0131](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
The worker writes each record to one destination, in this order:

1. If you call `Worker.Builder.logger`, each record goes to that `System.Logger` only. Use
   `System.getLogger("run.workhorse.Worker")` to send the records to `java.util.logging`, or to
   SLF4J through a `LoggerFinder` bridge. A root handler of `java.util.logging` without this call
   does not count.
2. Else, if the OpenTelemetry instance of the worker telemetry has a logs bridge, each record goes
   to OpenTelemetry only. The worker checks this for each record, so a `GlobalOpenTelemetry` that
   the application registers after `build()` gets the next record.
3. Else each record goes to standard output.

- `WORKHORSE_LOG_LEVEL` sets the threshold of standard output: `debug`, `info`, `warn`, or `off`.
  Without a value, the worker writes its `INFO` and `WARN` records. `Worker.Builder.build()` throws
  `IllegalStateException` for another value, also with a logger. The variable does not filter the
  records that go to a logger or to OpenTelemetry.
- To write no record to standard output, set `WORKHORSE_LOG_LEVEL=off`, or give a logger. A
  process that writes data to standard output and also runs a worker must do one of these.
- A `Queue` or `Admin` object that the application calls, also from a handler, writes no record to
  standard output.
- The worker writes each line on the thread of the record, and waits for the write. If the reader
  of standard output stops, the worker waits for it, also in its heartbeat and its stop. If
  standard output is closed, also by `System.out.close()`, the worker stops writing lines and
  reports this once to standard error.
- A logger gets each record through `log(level, null, text, attributes)`. The text names the body
  and the attributes. The one parameter is a map of the attributes, with `event.name` first.
- The Spring Boot starter gives the worker a logger on the SLF4J logger `run.workhorse.Worker` when
  the context has no `OpenTelemetry` bean and no `WorkhorseTelemetry` bean. The records go to the
  logging of the application, such as Logback, at their levels, with each attribute as a key-value
  pair. With one of these beans, the starter gives no logger. The worker uses the
  `WorkhorseTelemetry` bean if the context has one. Else, if the context has one `OpenTelemetry`
  bean that Spring can select (the only one, or the `@Primary` one), the starter makes the telemetry
  on that bean. Else the worker uses the default telemetry, which reads `GlobalOpenTelemetry`.
  OpenTelemetry gets the records only when the instance of that telemetry has a logs bridge. Without
  one, the records go to standard output. A `WorkerCustomizer` bean that calls `builder.logger(...)`
  sets another logger.

## Next

- Follow the [quickstart](https://workhorse.run/docs/quickstart) and deploy
  [worker processes](https://workhorse.run/docs/worker-processes).
- Enqueue in your own transaction with [transactional enqueue](https://workhorse.run/docs/enqueue).
- Read the [compatibility policy](https://workhorse.run/docs/compatibility).
