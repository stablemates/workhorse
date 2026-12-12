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
