using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Npgsql;
using Npgsql.EntityFrameworkCore.PostgreSQL;
using Workhorse.EntityFrameworkCore;
using Workhorse.Examples.Enqueue;
using Workhorse.Hosting;

namespace Workhorse.Examples.Readme;

/// <summary>
/// The Npgsql retrying strategy that also runs the block again after a transient Workhorse error.
/// </summary>
// docs:start csharp-readme-ef-core-transient
public sealed class WorkhorseRetryingExecutionStrategy(ExecutionStrategyDependencies dependencies)
    : NpgsqlRetryingExecutionStrategy(dependencies)
{
    protected override bool ShouldRetryOn(Exception? exception) =>
        exception is DatabaseException { IsTransient: true } || base.ShouldRetryOn(exception);
}
// docs:end

/// <summary>The C# fences of dotnet/README.md.</summary>
public static class ReadmeExamples
{
    public static async Task<Guid> RunOneTaskAsync(NpgsqlDataSource dataSource)
    {
        // docs:start csharp-readme-run-one-task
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
        // docs:end

        return enqueued.TaskId;
    }

    public static async Task RunWorkerHostAsync(string[] args, NpgsqlDataSource dataSource, CancellationToken stoppingToken)
    {
        // docs:start csharp-readme-hosting
        var builder = Host.CreateApplicationBuilder(args);
        builder.Services.AddSingleton(dataSource);
        builder.Services.AddWorkhorse(builder.Configuration);
        builder.Services.AddWorkhorseWorker(handlers => handlers.Handle(
            "readme.echo",
            (HandlerContext context, JsonElement payload) => Task.FromResult(new { echo = payload })));
        await builder.Build().RunAsync(stoppingToken);
        // docs:end
    }

    public static async Task CreateAccountWithRetriesAsync(
        Queue queue, AccountsDbContext db, string id, string email, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(db);
        // docs:start csharp-readme-ef-core-retry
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
        // docs:end
    }

    /// <summary>The context options that use <see cref="WorkhorseRetryingExecutionStrategy"/>.</summary>
    public static DbContextOptions<AccountsDbContext> WorkhorseRetryOptions(NpgsqlDataSource dataSource)
    {
        // docs:start csharp-readme-ef-core-transient-options
        var options = new DbContextOptionsBuilder<AccountsDbContext>()
            .UseNpgsql(dataSource, npgsql => npgsql.ExecutionStrategy(
                dependencies => new WorkhorseRetryingExecutionStrategy(dependencies)))
            .Options;
        // docs:end
        return options;
    }
}
