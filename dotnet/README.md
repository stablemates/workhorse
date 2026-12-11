# Workhorse for .NET

The .NET SDK of the Workhorse durable task queue for PostgreSQL. The C# core has a queue client, an
operator client, a worker runtime, and a durable handler context. Three more packages add Generic
Host integration, EF Core transactions, and an ASP.NET Core dashboard backend.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-dark.png">
  <img src="https://workhorse.run/diagrams/readme-overview-light.png" width="960" alt="One protocol for your workers and your dashboard">
</picture>

An AI agent should read [the Workhorse documentation index](https://workhorse.run/llms.txt) first.

## Install

The .NET SDK has four NuGet packages. All four use one version.

| Package ID                      | Use it for                                                             |
| ------------------------------- | ---------------------------------------------------------------------- |
| `Workhorse`                     | The queue client, `Admin`, the worker, and the durable handler context |
| `Workhorse.Hosting`             | Dependency injection, configuration, the hosted worker, and health     |
| `Workhorse.EntityFrameworkCore` | An enqueue in the transaction of a `DbContext`                         |
| `Workhorse.AspNetCore`          | The embedded dashboard backend, mapped as ASP.NET Core endpoints       |

nuget.org serves the four packages from `0.10.0`. Add the core:

```bash
dotnet add package Workhorse
```

Add each other package that the application uses:

```bash
dotnet add package Workhorse.Hosting
dotnet add package Workhorse.EntityFrameworkCore
dotnet add package Workhorse.AspNetCore
```

[Compatibility](https://workhorse.run/docs/compatibility) states the supported .NET, Npgsql,
EF Core, and ASP.NET Core versions.

Install the schema once, as a deployment step. The application never installs or migrates it.

```bash
npx --package @stablemates/workhorse@1.3.0 workhorse schema install
```

The machine that runs that deployment step needs Node.js 22 or newer. The application itself needs
no Node.js.

Pin that version to the .NET package version the application depends on. The two come from one
commit of this repository, so the numbers match. The application refuses a schema below its schema
floor, the oldest schema version it runs against. A schema at or above the floor is compatible
while it still serves the application's protocol.

Runtime processes verify compatibility instead of changing the schema. Call
`Queue.AssertCompatibleAsync()` or `Admin.AssertCompatibleAsync()` at startup. A refusal is a
`CompatibilityException`, whose `Code` names the reason.

Requires .NET 10 or newer and PostgreSQL 15 through 18.

Each package targets `net10.0`, and CI also runs it on .NET 11. The core needs Npgsql 10.0.3 or
newer. `Workhorse.Hosting` needs the `Microsoft.Extensions.*` packages 10.0.0 or newer.
`Workhorse.EntityFrameworkCore` needs EF Core 10.0.0 or newer. `Workhorse.AspNetCore` needs
ASP.NET Core 10 or newer.

## Run one task

This C# code enqueues one task and runs it with `Worker.RunOnceAsync()`. `Workhorse.Examples.Tests`
runs it against PostgreSQL.

```csharp
var queue = new Queue(dataSource, new QueueOptions { DefaultQueue = "readme" });
var enqueued = await queue.EnqueueAsync("readme.echo", new { packaged = true });

await using var worker = new Worker(
    dataSource,
    new WorkerOptions { Queues = ["readme"], DisableRegistry = true });
worker.Handle(
    "readme.echo",
    (HandlerContext context, JsonElement payload) => Task.FromResult(new { echo = payload }));
if (!await worker.RunOnceAsync())
{
    throw new InvalidOperationException("the worker ran no handler");
}
```

`dataSource` is an `NpgsqlDataSource`. The default JSON options write camelCase names, so the
payload is `{"packaged": true}`. Handlers receive at-least-once delivery. Use stable provider
idempotency keys around external effects.

## Run a worker in a Generic Host

In production, run the worker in a Generic Host. The host stops on `SIGINT`, `SIGQUIT`, or
`SIGTERM`, and the worker then drains. This program reads its settings from the `Workhorse`
configuration section, for example `Workhorse:Worker:Concurrency`.

```csharp
var builder = Host.CreateApplicationBuilder(args);
builder.Services.AddSingleton(dataSource);
builder.Services.AddWorkhorse(builder.Configuration);
builder.Services.AddWorkhorseWorker(handlers => handlers.Handle(
    "readme.echo",
    (HandlerContext context, JsonElement payload) => Task.FromResult(new { echo = payload })));
await builder.Build().RunAsync(stoppingToken);
```

`AddWorkhorse` registers `Queue` and `Admin` on the `NpgsqlDataSource` of the container. A process
that does not call `AddWorkhorseWorker` runs no worker, so a web replica can enqueue without
claiming. `AddWorkhorseHandler<THandler, TPayload>()` registers an `ITaskHandler<TPayload>` class,
which the worker resolves in a new scope for each attempt. Keep `HostOptions.ShutdownTimeout` above
`Workhorse:Worker:ShutdownGrace` plus 250 milliseconds. The defaults, 30 seconds and 25 seconds,
already do that.

## Enqueue in an EF Core transaction

`Workhorse.EntityFrameworkCore` adds `GetWorkhorseConnection()` to `DatabaseFacade`. Begin a
transaction on the `DbContext`, save your rows, and then call
`queue.Using(db.Database.GetWorkhorseConnection()).EnqueueAsync(...)`. The task commits and rolls
back with your rows. The SDK never commits, rolls back, or closes a connection that you give it.
`GetWorkhorseConnection()` does not require a current transaction. On an open connection with no
transaction, the enqueue runs in autocommit, and a later rollback does not remove the task.

If the context uses a retrying execution strategy, such as `EnableRetryOnFailure()`, EF Core
refuses a transaction that your code begins outside the strategy. The first `SaveChangesAsync` in
that transaction then throws `InvalidOperationException` before any Workhorse call. Put the whole
block in
`db.Database.CreateExecutionStrategy().ExecuteAsync(...)`. The strategy can run the block again,
so each run first clears the change tracker.

```csharp
var strategy = db.Database.CreateExecutionStrategy();
await strategy.ExecuteAsync(async () =>
{
    db.ChangeTracker.Clear();
    await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
    db.Accounts.Add(new Account { Id = id, Email = email });
    await db.SaveChangesAsync(cancellationToken);
    await queue.Using(db.Database.GetWorkhorseConnection())
        .EnqueueAsync("account.created", new { accountId = id }, cancellationToken);
    await transaction.CommitAsync(cancellationToken);
});
```

The strategy runs the block again only for an exception that it classifies as transient. It reads
the `InnerException` of a `DbUpdateException` from `SaveChangesAsync`, but not of other exceptions.
If the enqueue fails, `EnqueueAsync` throws `DatabaseException`,
with the `NpgsqlException` as `InnerException`. Thus the default strategy does not run the block
again after a transient failure during `EnqueueAsync`. The transaction rolls back, and your code
gets the `DatabaseException`.

`DatabaseException.IsTransient` is `true` when Npgsql marks the `InnerException` as transient. To
run the block again after a transient enqueue failure, derive a strategy from
`NpgsqlRetryingExecutionStrategy` and accept that exception in `ShouldRetryOn`:

```csharp
public sealed class WorkhorseRetryingExecutionStrategy(ExecutionStrategyDependencies dependencies)
    : NpgsqlRetryingExecutionStrategy(dependencies)
{
    protected override bool ShouldRetryOn(Exception? exception) =>
        exception is DatabaseException { IsTransient: true } || base.ShouldRetryOn(exception);
}
```

Then give the strategy to the context in place of `EnableRetryOnFailure()`:

```csharp
var options = new DbContextOptionsBuilder<AccountsDbContext>()
    .UseNpgsql(dataSource, npgsql => npgsql.ExecutionStrategy(
        dependencies => new WorkhorseRetryingExecutionStrategy(dependencies)))
    .Options;
```

## Examples

`dotnet/examples/Workhorse.Examples/` holds each C# snippet of the documentation. Its tests in
`dotnet/examples/Workhorse.Examples.Tests/` run every snippet against PostgreSQL. It is not a
package and is never published.

`dotnet/examples/Workhorse.Examples.Programs/` holds the scenario programs that the other SDKs also
have. The first argument selects the program: `quickstart`, `transaction`, `dedicated-worker`,
`orchestration`, or `agentic-flow`. Each program reads a PostgreSQL URL from
`WORKHORSE_DATABASE_URL`. It is not a package and is never published.

## Worker log records

A worker writes its log records to standard output, one JSON object on each line. These are the
records of its runs, claims, heartbeats, settlements, maintenance, and handler contexts. The format
is the same in each Workhorse SDK
([ADR 0131](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).

- `WORKHORSE_LOG_LEVEL` sets the threshold of standard output: `debug`, `info`, `warn`, or `off`.
  Without a value, the worker writes its `INFO` and `WARN` records. The `Worker` constructor throws
  `InvalidOperationException` for another value, also when `WorkerOptions.LoggerFactory` is set.
  The variable does not filter the records that go to a logger factory.
- If `WorkerOptions.LoggerFactory` is set, each record goes to that factory and not to standard
  output. `AddWorkhorseWorker` of `Workhorse.Hosting` sets the factory of the container, so a
  hosted worker keeps the logging of its host.
- To write no record, set `WORKHORSE_LOG_LEVEL=off`, or set `WorkerOptions.LoggerFactory` to
  `NullLoggerFactory.Instance`.
- A process that writes data to standard output and also runs a worker must keep the worker records
  out of standard output. Give the worker a logger factory, or turn off the records as the item
  above states.
- A `Queue` or an `Admin` without a logger factory writes no record, also when a handler calls it.
- The .NET console stream hides a closed pipe. If the reader of standard output stops, the worker
  continues, and each later record costs one write that does nothing. A reader that is slow makes
  each write wait, also the writes of the heartbeat and the stop. If this is a risk, give the worker
  a logger factory with its own buffer.

## Package boundary

- `Queue` enqueues, cancels, signals, completes human waits, creates task groups, and synchronizes
  schedules, policies, budgets, and contracts. It takes an `NpgsqlDataSource`. The source form opens
  a connection for each call. `queue.Using(connection)` returns the caller form, which runs in your
  open transaction, so the enqueue becomes part of your commit.
- `Worker` takes an `NpgsqlDataSource` and `WorkerOptions`, registers handlers by task type, and runs
  each handler on the .NET thread pool under a lease. `RunAsync(stoppingToken)` drains when the
  token is cancelled.
- A worker claims only the task types that it has a handler or a batch handler for. Thus a
  higher-priority task of another type does not hide the tasks that the worker can run.
- `HandlerContext` offers checkpoints, durable sleeps, signal and human waits, child tasks, task
  groups, and progress. PostgreSQL owns every durable decision, and an unresolved wait suspends the
  task.
- `Admin` lists, inspects, and repairs tasks, dead letters, waits, workers, queues, and task groups.
- `MapWorkhorseDashboard` in `Workhorse.AspNetCore` serves the dashboard under its own path in your
  ASP.NET Core application.
- Payloads and results go through `System.Text.Json`. The default options are
  `JsonSerializerDefaults.Web` with strict number handling.
- The SDK emits spans and metrics through `ActivitySource` and `Meter`, both named `workhorse`. An
  OpenTelemetry SDK in the application can listen to them. Without a listener, telemetry does
  nothing.

Each Workhorse exception derives from `WorkhorseException`. An invalid argument throws
`ArgumentException`. The SDK never installs or migrates the shared PostgreSQL schema.

## Next

- Follow the [quickstart](https://workhorse.run/docs/quickstart) and deploy
  [worker processes](https://workhorse.run/docs/worker-processes).
- Enqueue in your own transaction with [transactional enqueue](https://workhorse.run/docs/enqueue).
- Read the [compatibility policy](https://workhorse.run/docs/compatibility).
