using System.Collections.Concurrent;
using System.Text.Json;
using Workhorse.Internal;
using Workhorse.Tests.Conformance;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests;

/// <summary>
/// SM-2085. A higher-priority task without a handler hid the lower-priority tasks that the worker
/// can run. The worker now names its handled task types in each claim, so it does not claim a task
/// of another type.
/// </summary>
public sealed class WorkerTypeFilterTests(ScratchDatabase database) : IClassFixture<ScratchDatabase>
{
    /// <summary>The task types of the worker's single and batch handlers, in ordinal order.</summary>
    private static readonly string[] HandledTypes = ["order.pack", "order.ship"];

    /// <summary>
    /// One pass runs the priority-0 task of a handled type behind a priority-5 task of a type without
    /// a handler, and does not claim or release that task. Each claim statement names the types of the
    /// single and batch handlers, in ordinal order.
    /// </summary>
    [Theory]
    [InlineData("full")]
    [InlineData("fast")]
    public async Task TypeFilterReachesAHandledTaskBehindAHigherPriorityUnhandledTask(string tier)
    {
        var queue = UniqueQueue($"type-filter-{tier}");
        if (tier == "fast")
        {
            await WorkerFastTierTests.FastTierAsync(database.DataSource, queue);
        }

        var unhandled = await EnqueueAsync(database.DataSource, queue, "order.ship-v2", new { }, new { priority = 5 });
        var handled = await EnqueueAsync(database.DataSource, queue, "order.ship", new { }, new { priority = 0 });

        // The claim statements and the task-type list of each, which is the last parameter.
        var claims = new ConcurrentQueue<(SqlCatalogue.Statement Statement, object? TaskTypes)>();
        var hook = new Intercept.Callbacks(before: call =>
        {
            if (call.Is(SqlCatalogue.ClaimManyV2))
            {
                claims.Enqueue((SqlCatalogue.ClaimManyV2, call.Parameter(5)));
            }
            else if (call.Is(SqlCatalogue.CompleteManyAndClaimV2))
            {
                claims.Enqueue((SqlCatalogue.CompleteManyAndClaimV2, call.Parameter(8)));
            }
        });
        await using var intercept = Intercept.Create(database.CreateDataSourceBuilder(), hook);
        await using var worker = new Worker(intercept.DataSource, Options(queue, options => options.DisableRegistry = true));
        var ran = new ConcurrentQueue<Guid>();
        worker.Handle<JsonElement>("order.ship", (context, _) =>
        {
            ran.Enqueue(context.Task.Id);
            return Task.CompletedTask;
        });
        worker.HandleBatch<JsonElement>(
            "order.pack",
            new BatchOptions { MaxSize = 1, Linger = TimeSpan.Zero },
            (items, _) => Task.FromResult<IReadOnlyList<BatchHandlerOutcome>>([.. items.Select(_ => new BatchSucceeded(null))]));

        Assert.True(await worker.RunOnceAsync(TestContext.Current.CancellationToken));

        Assert.Equal([handled], ran);
        Assert.NotEmpty(claims);
        Assert.Contains(claims, claim => claim.Statement == (tier == "fast" ? SqlCatalogue.CompleteManyAndClaimV2 : SqlCatalogue.ClaimManyV2));
        Assert.All(claims, claim => Assert.Equal(HandledTypes, claim.TaskTypes));
        var touched = await ScalarAsync(
            database.DataSource,
            """
            SELECT (SELECT count(*) FROM workhorse.task_event WHERE task_id = $1 AND event_type IN ('claimed', 'released'))
                 + (SELECT count(*) FROM workhorse.fast_task_runtime WHERE task_id = $1 AND fence_token <> 0)
            """,
            unhandled);
        Assert.Equal(0L, touched);
        var row = await TaskAsync(database.DataSource, unhandled);
        Assert.Equal("ready", row.Text("state"));
        Assert.Equal(1, row.Integer("current_attempt"));
    }
}
