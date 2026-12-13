using System.Text;
using Npgsql;
using static Workhorse.Tests.Client.QueueTesting;

namespace Workhorse.Tests.Client;

/// <summary>
/// ADR 0133: a task type and a queue name have at most 256 UTF-8 bytes. PostgreSQL refuses a longer
/// name, and the SDK refuses it first, with <see cref="NameSizeLimitException"/> and before any
/// statement. The names are the edge cases of protocol/v1/scenarios.json (name-byte-limits). The
/// data source points at no server, so a statement fails with a database error.
/// </summary>
public sealed class NameSizeLimitTests : IAsyncDisposable
{
    /// <summary>256 bytes: 253 ASCII bytes and one three-byte character.</summary>
    private static readonly string AtTheLimit = new string('a', 253) + "€";

    /// <summary>257 bytes in 255 characters, so a check that counts characters accepts it.</summary>
    private static readonly string PastTheLimit = new string('a', 254) + "€";

    private readonly NpgsqlDataSource _unreachable = NpgsqlDataSource.Create("Host=127.0.0.1;Port=1;Timeout=1");

    public ValueTask DisposeAsync() => _unreachable.DisposeAsync();

    [Fact]
    public void WorkerIdentity()
    {
        Worker Make(string? name) => new(_unreachable, new WorkerOptions { WorkerName = name });
        var first = Make(AtTheLimit);
        Assert.NotEqual(first.WorkerId, Make(AtTheLimit).WorkerId);
        Assert.InRange(first.WorkerId.Length, 38, 200);
        Assert.Equal(4, Guid.Parse(first.WorkerId[^36..]).Version);
        foreach (var invalid in new[] { "", "\0", "\ud800", PastTheLimit + "\0" })
        {
            Assert.Throws<ArgumentException>(() => Make(invalid));
        }

        AssertRefused("worker name", Assert.Throws<NameSizeLimitException>(() => Make(PastTheLimit)));
    }

    private static void AssertRefused(string kind, NameSizeLimitException error)
    {
        Assert.Equal(kind, error.Kind);
        Assert.Equal(257, error.ActualBytes);
        Assert.Equal(256, error.MaxBytes);
        Assert.Equal($"{kind} must contain at most 256 UTF-8 bytes, but it contains 257", error.Message);
    }

    [Fact]
    public void TheEdgeNamesMeasure256And257Utf8Bytes()
    {
        Assert.Equal(256, Encoding.UTF8.GetByteCount(AtTheLimit));
        Assert.Equal(257, Encoding.UTF8.GetByteCount(PastTheLimit));
        Assert.Equal(255, PastTheLimit.Length);
    }

    [Fact]
    public async Task HandlerVersionsUseUtf8BytesAndCannotChangeOnReplacement()
    {
        var queue = new Queue(_unreachable);
        await using var worker = new Worker(_unreachable, new WorkerOptions { Queues = ["default"] });
        foreach (var invalid in new[] { "", "a\0b", "\ud800", PastTheLimit })
        {
            await Assert.ThrowsAsync<ArgumentException>(() => queue.EnqueueAsync("work", 1, new EnqueueOptions { HandlerVersion = invalid }, Token));
            Assert.Throws<ArgumentException>(() => worker.HandleVersioned<int>("work", invalid, (_, _) => Task.CompletedTask));
        }

        worker.HandleVersioned<int, int>("work", AtTheLimit, (_, value) => Task.FromResult(value));
        var batch = new BatchOptions { MaxSize = 1, Linger = TimeSpan.Zero };
        worker.HandleBatchVersioned<int>("work", AtTheLimit, batch, (_, _) => Task.FromResult<IReadOnlyList<BatchHandlerOutcome>>([]));
        Assert.Throws<ArgumentException>(() => worker.HandleVersioned<int>("work", "other", (_, _) => Task.CompletedTask));
        Assert.Throws<ArgumentException>(() => worker.Handle<int>("work", (_, _) => Task.CompletedTask));
        worker.Handle<int>("legacy", (_, _) => Task.CompletedTask);
        Assert.Throws<ArgumentException>(() => worker.HandleBatchVersioned<int>("legacy", "v1", batch, (_, _) => throw new InvalidOperationException()));
    }

    [Fact]
    public async Task AWorkerCountsDistinctVersionedTypesAcrossSingleAndBatchHandlers()
    {
        await using var worker = new Worker(_unreachable, new WorkerOptions());
        var batch = new BatchOptions { MaxSize = 1, Linger = TimeSpan.Zero };
        worker.Handle<int>("legacy", (_, _) => Task.CompletedTask);
        for (var index = 1; index < 100; index++)
        {
            worker.HandleVersioned<int>($"type-{index}", "v1", (_, _) => Task.CompletedTask);
        }

        worker.HandleBatchVersioned<int>("last", "v1", batch, (_, _) => Task.FromResult<IReadOnlyList<BatchHandlerOutcome>>([]));
        worker.HandleVersioned<int>("last", "v1", (_, _) => Task.CompletedTask);
        Assert.Throws<ArgumentException>(() => worker.HandleVersioned<int>("extra", "v1", (_, _) => Task.CompletedTask));
        Assert.Throws<ArgumentException>(() => worker.HandleBatchVersioned<int>("extra", "v1", batch, (_, _) => throw new InvalidOperationException()));
        worker.Handle<int>("extra", (_, _) => Task.CompletedTask);
    }

    [Fact]
    public async Task UnsupportedRequestsRefuseHandlerVersionsBeforeAnyStatement()
    {
        var queue = new Queue(_unreachable);
        var options = new EnqueueOptions { HandlerVersion = AtTheLimit };
        var request = new EnqueueRequest { TaskType = "work", Options = options };
        var window = TimeSpan.FromSeconds(1);
        foreach (var invalid in new[]
        {
            options with { Debounce = new Debounce { Key = "key", Window = window } },
            options with { Throttle = new Throttle { Key = "key", Window = window } },
        })
        {
            await Assert.ThrowsAsync<ArgumentException>(() => queue.EnqueueManyAsync([request, request with { Options = invalid }], Token));
        }

        await Assert.ThrowsAsync<ArgumentException>(() => queue.CreateTaskGroupAsync(new TaskGroupCallbacks { OnFinish = request }, Token));
        await Assert.ThrowsAsync<ArgumentException>(() => queue.TaskGroupAsync(new TaskGroupCallbacks(), group => group.Add(request), Token));
        await Assert.ThrowsAsync<ArgumentException>(() => queue.AddToTaskGroupAsync(Guid.NewGuid(), [request], Token));
        var parent = new ClaimedTask
        {
            Id = Guid.NewGuid(),
            Queue = "default",
            Type = "parent",
            Priority = 0,
            Payload = default,
            RedactErrorDetails = false,
            Attempt = 1,
            MaxAttempts = 1,
            FenceToken = 1,
        };
        Assert.Throws<ArgumentException>(() => queue.ChildInput(parent, "work", "null", options, null));
        var named = queue.ChildInput(parent, "work", "null", options, null, "join");
        Assert.Equal(AtTheLimit, named["handlerVersion"]!.GetValue<string>());
        foreach (var invalid in new[] { "", "a\0b", "\ud800", PastTheLimit })
        {
            Assert.Throws<ArgumentException>(() => queue.ChildInput(parent, "work", "null", options with { HandlerVersion = invalid }, null, "join"));
        }
    }

    [Fact]
    public async Task AnEnqueueRefusesATaskTypeOrAQueueNameOf257Bytes()
    {
        var queue = new Queue(_unreachable);
        AssertRefused("task type", await Assert.ThrowsAsync<NameSizeLimitException>(
            () => queue.EnqueueAsync(PastTheLimit, 1, Token)));
        AssertRefused("task type", await Assert.ThrowsAsync<NameSizeLimitException>(
            () => queue.EnqueueManyAsync(
                [new EnqueueRequest { TaskType = "ok" }, new EnqueueRequest { TaskType = PastTheLimit }], Token)));
        AssertRefused("queue name", await Assert.ThrowsAsync<NameSizeLimitException>(
            () => queue.EnqueueAsync("ok", 1, new EnqueueOptions { Queue = PastTheLimit }, Token)));
        AssertRefused("queue name", Assert.Throws<NameSizeLimitException>(
            () => new Queue(_unreachable, new QueueOptions { DefaultQueue = PastTheLimit })));
    }

    [Fact]
    public async Task AnEnqueueSendsATaskTypeOf256Bytes()
    {
        var queue = new Queue(_unreachable);
        var error = await Assert.ThrowsAnyAsync<Exception>(() => queue.EnqueueAsync(AtTheLimit, 1, Token));
        Assert.IsNotType<NameSizeLimitException>(error);
        Assert.IsNotType<ArgumentException>(error);
    }

    [Fact]
    public async Task ATaskGroupRefusesATaskTypeOf257Bytes()
    {
        var queue = new Queue(_unreachable);
        var request = new EnqueueRequest { TaskType = PastTheLimit };
        AssertRefused("task type", await Assert.ThrowsAsync<NameSizeLimitException>(
            () => queue.CreateTaskGroupAsync(new TaskGroupCallbacks { OnFinish = request }, Token)));
        AssertRefused("task type", await Assert.ThrowsAsync<NameSizeLimitException>(
            () => queue.AddToTaskGroupAsync(Guid.NewGuid(), [request], Token)));
    }

    [Fact]
    public async Task AScheduleRefusesATaskTypeOrAQueueNameOf257Bytes()
    {
        var queue = new Queue(_unreachable);
        AssertRefused("task type", await Assert.ThrowsAsync<NameSizeLimitException>(
            () => queue.SyncSchedulesAsync("app", [
                new ScheduleDefinition { Name = "nightly", Schedule = "0 3 * * *", Task = new ScheduledTask { TaskType = PastTheLimit } },
            ], Token)));
        AssertRefused("queue name", await Assert.ThrowsAsync<NameSizeLimitException>(
            () => queue.SyncSchedulesAsync("app", [
                new ScheduleDefinition
                {
                    Name = "nightly", Schedule = "0 3 * * *", Task = new ScheduledTask { TaskType = "report", Queue = PastTheLimit },
                },
            ], Token)));
    }

    [Fact]
    public async Task AContractRefusesATaskTypeOf257Bytes()
    {
        var queue = new Queue(_unreachable);
        var contracts = new Dictionary<string, TaskTypeContracts>
        {
            [PastTheLimit] = new() { CurrentVersion = "v1", Versions = new Dictionary<string, TaskContractVersion> { ["v1"] = new() } },
        };
        AssertRefused("task type", await Assert.ThrowsAsync<NameSizeLimitException>(
            () => queue.SyncContractsAsync(contracts, Token)));
    }

    [Fact]
    public void AWorkerRefusesASecondaryQueueNameOf257Bytes()
    {
        AssertRefused("queue name", Assert.Throws<NameSizeLimitException>(
            () => new Worker(_unreachable, new WorkerOptions { WorkerName = "names", Queues = ["mail", PastTheLimit] })));
        var worker = new Worker(_unreachable, new WorkerOptions { WorkerName = "names", Queues = ["mail", AtTheLimit] });
        Assert.Equal(["mail", AtTheLimit], worker.Queues);
    }
}
