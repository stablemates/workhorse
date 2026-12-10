using Workhorse.Tests.Testing;
using static Workhorse.Tests.Client.QueueTesting;

namespace Workhorse.Tests.Client;

/// <summary>Task groups with completion callbacks (ADR 0095).</summary>
public sealed class QueueTaskGroupTests(ScratchDatabase database) : IClassFixture<ScratchDatabase>
{
    [Fact]
    public async Task CreatesAddsListsFindsAndSealsAGroup()
    {
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = UniqueName("group") });
        var group = await queue.CreateTaskGroupAsync(new TaskGroupCallbacks
        {
            OnFinish = new EnqueueRequest { TaskType = "group.finished", Payload = new { kind = "finish" } },
        }, Token);
        Assert.Equal(TaskGroupState.Open, group.State);
        Assert.Equal([TaskGroupCallbackKind.OnFinish], group.Callbacks.Select(callback => callback.Kind));

        var added = await queue.AddToTaskGroupAsync(group.Id, [.. Enumerable.Range(1, 3).Select(index => new EnqueueRequest { TaskType = "member", Payload = index })], Token);
        Assert.Equal(3, added.Count);

        var first = await queue.ListTaskGroupMembersAsync(group.Id, 0, 2, Token);
        Assert.Equal([1L, 2L], first.Members.Select(member => member.Position));
        Assert.Equal(2, first.NextAfter);
        var last = await queue.ListTaskGroupMembersAsync(group.Id, first.NextAfter!.Value, 2, Token);
        Assert.Equal(added[2].TaskId, Assert.Single(last.Members).TaskId);
        Assert.Null(last.NextAfter);
        Assert.Equal(TaskState.Ready, last.Members[0].State);

        var link = await queue.FindTaskGroupAsync(added[0].TaskId, Token);
        Assert.Equal(TaskGroupRole.Member, link!.Role);
        Assert.Equal(group.Id, link.Group.Id);
        Assert.Null(await queue.FindTaskGroupAsync(Guid.NewGuid(), Token));

        var sealedGroup = await queue.SealTaskGroupAsync(group.Id, Token);
        Assert.Equal(TaskGroupState.Sealed, sealedGroup.State);
        Assert.Equal(3, sealedGroup.Counts.Total);
        Assert.Equal(sealedGroup.Id, (await queue.GetTaskGroupAsync(group.Id, Token))!.Id);
        Assert.Null(await queue.GetTaskGroupAsync(Guid.NewGuid(), Token));
    }

    [Fact]
    public async Task AFinishedGroupEnqueuesItsCallbackTask()
    {
        var name = UniqueName("group-callback");
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = name });
        var group = await queue.CreateTaskGroupAsync(new TaskGroupCallbacks
        {
            OnFinish = new EnqueueRequest { TaskType = "group.finished", Payload = new { kind = "finish" } },
        }, Token);
        await queue.AddToTaskGroupAsync(group.Id, [new EnqueueRequest { TaskType = "member", Payload = 1 }], Token);
        await queue.SealTaskGroupAsync(group.Id, Token);

        await using var worker = new Worker(database.DataSource, WorkerHarness.Options(name));
        worker.Handle<int>("member", (_, _) => Task.CompletedTask);
        Assert.True(await worker.RunOnceAsync(Token));

        // The last member finished the group, so PostgreSQL enqueued the callback task.
        var finished = (await queue.GetTaskGroupAsync(group.Id, Token))!;
        Assert.Equal(TaskGroupState.Finished, finished.State);
        var callback = Assert.Single(finished.Callbacks);
        Assert.Equal(TaskGroupCallbackKind.OnFinish, callback.Kind);
        var stored = await TaskAsync(database, callback.TaskId!.Value);
        Assert.Equal("group.finished", stored!.Text("task_type"));
        Assert.Equal(name, stored.Text("queue_name"));
    }

    [Fact]
    public async Task TheBlockFormCreatesAndSealsInOneStatement()
    {
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = UniqueName("block") });
        var result = await queue.TaskGroupAsync(
            new TaskGroupCallbacks { OnSuccess = new EnqueueRequest { TaskType = "group.succeeded" } },
            group => group.Add("member", 1).Add("member", 2, new EnqueueOptions { Priority = 5 }),
            Token);
        Assert.Equal(TaskGroupState.Sealed, result.Group.State);
        Assert.Equal(2, result.Tasks.Count);

        var empty = await queue.TaskGroupAsync(new TaskGroupCallbacks(), _ => { }, Token);
        Assert.Equal(TaskGroupState.Finished, empty.Group.State);
        Assert.Equal(TaskGroupResult.Succeeded, empty.Group.Result);
    }

    [Fact]
    public async Task ABlockThatThrowsEnqueuesNothing()
    {
        var queueName = UniqueName("block-throws");
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = queueName });
        await Assert.ThrowsAsync<InvalidOperationException>(() => queue.TaskGroupAsync(
            new TaskGroupCallbacks(),
            group =>
            {
                group.Add("member", 1);
                throw new InvalidOperationException("stop");
            },
            Token));
        Assert.Equal(0, await CountAsync(database, queueName));
    }

    [Fact]
    public async Task RefusesACallbackWithACoalescingOption()
    {
        var queue = new Queue(database.DataSource);
        await Assert.ThrowsAsync<ArgumentException>(() => queue.CreateTaskGroupAsync(new TaskGroupCallbacks
        {
            OnFailure = new EnqueueRequest { TaskType = "t", Options = new EnqueueOptions { Idempotency = new Idempotency { Key = "k" } } },
        }, Token));
        await Assert.ThrowsAsync<ArgumentException>(() => queue.AddToTaskGroupAsync(
            Guid.NewGuid(),
            [new EnqueueRequest { TaskType = "t", Options = new EnqueueOptions { Throttle = new Throttle { Key = "k", Window = TimeSpan.FromSeconds(1) } } }],
            Token));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => queue.ListTaskGroupMembersAsync(Guid.NewGuid(), 0, 0, Token));
    }

    [Fact]
    public async Task ASealedGroupRefusesAnAddWithItsDetailsByDefault()
    {
        // Npgsql hides the DETAIL by default, so the details come from the HINT (ADR 0107).
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = UniqueName("closed") });
        var group = await queue.TaskGroupAsync(new TaskGroupCallbacks(), _ => { }, Token);
        var error = await Assert.ThrowsAsync<TaskGroupClosedException>(() =>
            queue.AddToTaskGroupAsync(group.Group.Id, [new EnqueueRequest { TaskType = "late" }], Token));
        Assert.Equal(group.Group.Id, error.GroupId);
        Assert.Equal(TaskGroupClosedReason.Finished, error.Reason);
        Assert.Equal(TaskGroupState.Finished, error.State);
    }

    [Fact]
    public async Task ASealedGroupRefusesAnAddWithItsDetailsWhenTheConnectionIncludesThem()
    {
        await using var dataSource = database.CreateDataSource(builder => builder.IncludeErrorDetail = true);
        var queue = new Queue(dataSource, new QueueOptions { DefaultQueue = UniqueName("closed-detail") });
        var group = await queue.TaskGroupAsync(new TaskGroupCallbacks(), _ => { }, Token);
        var error = await Assert.ThrowsAsync<TaskGroupClosedException>(() =>
            queue.AddToTaskGroupAsync(group.Group.Id, [new EnqueueRequest { TaskType = "late" }], Token));
        Assert.Equal(group.Group.Id, error.GroupId);
        Assert.Equal(TaskGroupClosedReason.Finished, error.Reason);
        Assert.Equal(TaskGroupState.Finished, error.State);
    }

    [Fact]
    public async Task EachCallThatReturnsAGroupCarriesItsName()
    {
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = UniqueName("named") });
        var group = await queue.CreateTaskGroupAsync(new TaskGroupCallbacks { Name = "nightly import 2026-12-09" }, Token);
        Assert.Equal("nightly import 2026-12-09", group.Name);
        var added = await queue.AddToTaskGroupAsync(group.Id, [new EnqueueRequest { TaskType = "member", Payload = 1 }], Token);

        Assert.Equal("nightly import 2026-12-09", (await queue.GetTaskGroupAsync(group.Id, Token))!.Name);
        Assert.Equal("nightly import 2026-12-09", (await queue.FindTaskGroupAsync(added[0].TaskId, Token))!.Group.Name);
        Assert.Equal("nightly import 2026-12-09", (await queue.SealTaskGroupAsync(group.Id, Token)).Name);

        var admin = new Admin(database.DataSource);
        Assert.Equal("nightly import 2026-12-09", (await admin.GetTaskGroupAsync(group.Id, Token))!.Name);
        var canceled = await admin.CancelTaskGroupAsync(group.Id, new AdminAudit { Actor = "operator", Reason = "test", RequestId = UniqueName("cancel") }, Token);
        Assert.Equal("nightly import 2026-12-09", canceled!.Name);

        var block = await queue.TaskGroupAsync(new TaskGroupCallbacks { Name = "block" }, builder => builder.Add("member", 2), Token);
        Assert.Equal("block", block.Group.Name);
        Assert.Equal("block", (await queue.GetTaskGroupAsync(block.Group.Id, Token))!.Name);
    }

    [Fact]
    public async Task AGroupWithNoNameReadsNull()
    {
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = UniqueName("unnamed") });
        var group = await queue.CreateTaskGroupAsync(new TaskGroupCallbacks(), Token);
        Assert.Null(group.Name);
        Assert.Null((await queue.GetTaskGroupAsync(group.Id, Token))!.Name);
        var block = await queue.TaskGroupAsync(new TaskGroupCallbacks(), _ => { }, Token);
        Assert.Null(block.Group.Name);
    }

    [Fact]
    public async Task PostgreSqlTrimsTheName()
    {
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = UniqueName("trimmed") });
        var group = await queue.CreateTaskGroupAsync(new TaskGroupCallbacks { Name = " \t nightly import \n " }, Token);
        Assert.Equal("nightly import", group.Name);
        Assert.Equal("nightly import", (await queue.GetTaskGroupAsync(group.Id, Token))!.Name);
    }

    [Fact]
    public async Task ANameOf200CharactersIsTheLongestName()
    {
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = UniqueName("long") });
        var name = new string('n', 200);
        var group = await queue.CreateTaskGroupAsync(new TaskGroupCallbacks { Name = name }, Token);
        Assert.Equal(name, group.Name);
    }

    [Theory]
    [InlineData(" \t\n ")]
    [InlineData("")]
    [InlineData(null)]
    public async Task RefusesAnEmptyOrATooLongNameAndCreatesNoGroup(string? text)
    {
        // A null text stands for the name of 201 characters, because xUnit data must be constant.
        var name = text ?? new string('n', 201);
        var queueName = UniqueName("refused");
        var queue = new Queue(database.DataSource, new QueueOptions { DefaultQueue = queueName });
        var before = await GroupCountAsync();

        var created = await Assert.ThrowsAsync<DatabaseException>(() =>
            queue.CreateTaskGroupAsync(new TaskGroupCallbacks { Name = name }, Token));
        Assert.Equal("P0001", created.SqlState);
        Assert.Contains("task group name must contain between 1 and 200 characters after the trim", created.Message, StringComparison.Ordinal);

        var block = await Assert.ThrowsAsync<DatabaseException>(() =>
            queue.TaskGroupAsync(new TaskGroupCallbacks { Name = name }, builder => builder.Add("member", 1), Token));
        Assert.Equal("P0001", block.SqlState);

        Assert.Equal(before, await GroupCountAsync());
        Assert.Equal(0, await CountAsync(database, queueName));
    }

    private Task<long> GroupCountAsync() => ScalarAsync<long>(database, "SELECT count(*) FROM workhorse.task_group");
}
