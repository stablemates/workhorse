using System.Text.Json;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Durable;

public sealed partial class DurableContextTests
{
    [Fact]
    public async Task CheckpointRetryRetriesAProviderTimeoutInTheSameAttempt()
    {
        var taskId = await EnqueueAsync("timeout", null, new EnqueueOptions { HandlerVersion = "v1", MaxAttempts = 1 });
        var starts = 0;
        await using var worker = Worker();
        worker.HandleVersioned<object?>("timeout", "v1", async (context, _) =>
        {
            var result = await context.RetryCheckpointAsync("pay", null, 2, TimeSpan.FromHours(1), token =>
            {
                token.ThrowIfCancellationRequested();
                return ++starts == 1 ? Task.FromCanceled<int>(new CancellationToken(true)) : Task.FromResult(42);
            });
            Assert.Equal(42, result);
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("scheduled", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.Single(await new Admin(DataSource).ListWaitsAsync(taskId, Token));
        await WakeAsync(taskId);
        var done = await DriveAsync(worker, taskId, "succeeded");
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
        Assert.Equal(2, starts);
    }

    [Fact]
    public async Task CheckpointRetryDoesNotRetryWhenTheHandlerTokenIsCancelled()
    {
        var taskId = await EnqueueAsync("cancel", null, new EnqueueOptions { HandlerVersion = "v1" });
        await using var worker = Worker(configure: options => options.Heartbeat = TimeSpan.FromMilliseconds(100));
        Exception? observed = null;
        worker.HandleVersioned<object?>("cancel", "v1", async (context, _) =>
        {
            observed = await Record.ExceptionAsync(() => context.RetryCheckpointAsync<int>("pay", null, 2, TimeSpan.FromHours(1), async token =>
            {
                await new Queue(DataSource).CancelAsync(taskId, new CancelOptions(), Token);
                await Task.Delay(Patience, token);
                return 42;
            }));
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.IsType<TaskCanceledException>(observed);
        Assert.Equal("canceled", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.Empty(await new Admin(DataSource).ListWaitsAsync(taskId, Token));
    }

    [Fact]
    public async Task CheckpointRetrySuspendsOnceAndReplaysTheSavedNull()
    {
        var taskId = await EnqueueAsync("charge", null, new EnqueueOptions { HandlerVersion = "v1" });
        var delay = TimeSpan.FromHours(1);
        var starts = 0;
        var input = new { order = 12, amount = 30 };
        var cleanup = new CompensationRequest { Queue = _queue, TaskType = "refund", Payload = "refund-12" };
        var registrations = new List<CompensationStatus>();
        Task<string?> Charge(CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            return ++starts == 1 ? throw new InvalidOperationException("try again") : Task.FromResult<string?>(null);
        }

        await using var worker = Worker();
        worker.HandleVersioned<object?>("charge", "v1", async (context, _) =>
        {
            registrations.Add((await context.RegisterCompensationAsync("pay", input, cleanup)).Status);
            Assert.Null(await context.RetryCheckpointAsync("pay", input, 2, delay, Charge));
            Assert.Null(await context.RetryCheckpointAsync("pay", input, 2, delay, Charge));
            var changed = await Assert.ThrowsAsync<OperationRefusedException>(
                () => context.RetryCheckpointAsync("pay", input, 3, delay, Charge));
            Assert.Equal("policy_conflict", changed.Status);
            var mismatch = await Assert.ThrowsAsync<OperationRefusedException>(
                () => context.RetryCheckpointAsync("pay", null, 2, delay, Charge));
            Assert.Equal("input_conflict", mismatch.Status);
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("scheduled", (await TaskAsync(DataSource, taskId)).Text("state"));
        var admin = new Admin(DataSource);
        Assert.Single(await admin.ListWaitsAsync(taskId, Token));
        await WakeAsync(taskId);
        var done = await DriveAsync(worker, taskId, "succeeded");
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
        Assert.Equal(2, starts);
        Assert.Equal([CompensationStatus.Registered, CompensationStatus.Existing], registrations);
        Assert.Equal(Checkpoints.InputFingerprint(input), (await admin.GetCheckpointAsync(taskId, "pay", Token))?.InputFingerprint);
    }

    [Fact]
    public async Task CheckpointRetryRethrowsTheOperationErrorAndKeepsTheLimitAcrossTaskAttempts()
    {
        var taskId = await EnqueueAsync("exhaust", null, Retrying(2) with { HandlerVersion = "v1" });
        var original = new InvalidOperationException("last start");
        Exception? observed = null;
        var starts = 0;
        await using var worker = Worker();
        worker.HandleVersioned<object?>("exhaust", "v1", async (context, _) =>
        {
            Task<int> Run() => context.RetryCheckpointAsync<int>("pay", null, 1, TimeSpan.FromMinutes(1), _ =>
            {
                starts++;
                throw original;
            });

            if (context.Task.Attempt == 1)
            {
                observed = await Record.ExceptionAsync(Run);
                throw original;
            }

            Assert.Equal("exhausted", (await Assert.ThrowsAsync<OperationRefusedException>(Run)).Status);
        });

        var done = await DriveAsync(worker, taskId, "succeeded");
        Assert.Equal(2, done.RequiredInteger("current_attempt"));
        Assert.Same(original, observed);
        Assert.Equal(1, starts);
    }

    [Fact]
    public async Task CheckpointRetrySharesOnlyMatchingConcurrentOperations()
    {
        var taskId = await EnqueueAsync("overlap", null, new EnqueueOptions { HandlerVersion = "v1" });
        var starts = 0;
        var delay = TimeSpan.FromSeconds(2);
        await using var worker = Worker();
        worker.HandleVersioned<object?>("overlap", "v1", async (context, _) =>
        {
            var finish = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
            Task<int> Run(CancellationToken token)
            {
                Interlocked.Increment(ref starts);
                return finish.Task.WaitAsync(Patience, token);
            }

            var first = context.RetryCheckpointAsync("pay", 1, 2, delay, Run);
            var same = context.RetryCheckpointAsync("pay", 1, 2, delay, Run);
            await Assert.ThrowsAsync<ConflictException>(() => context.RetryCheckpointAsync("pay", 1, 3, delay, Run));
            await Assert.ThrowsAsync<ConflictException>(() => context.CheckpointAsync("pay", Run));
            finish.SetResult(42);
            Assert.Equal(42, await first);
            Assert.Equal(42, await same);
        });

        await DriveAsync(worker, taskId, "succeeded");
        Assert.Equal(1, starts);
    }

    [Fact]
    public async Task CheckpointRetryDoesNotScheduleCancellationLeaseLossOrSaveErrors()
    {
        var taskId = await EnqueueAsync("stop", null, new EnqueueOptions { HandlerVersion = "v1" });
        var delay = TimeSpan.FromMinutes(1);
        await using var worker = Worker();
        worker.HandleVersioned<object?>("stop", "v1", async (context, _) =>
        {
            await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => context.RetryCheckpointAsync<int>("invalid", null, 101, delay, _ => throw new InvalidOperationException()));
            await Assert.ThrowsAsync<ArgumentException>(() => context.RetryCheckpointAsync<int>("invalid", null, 1, TimeSpan.Zero, _ => throw new InvalidOperationException()));
            await Assert.ThrowsAsync<OperationCanceledException>(() => context.RetryCheckpointAsync<int>("cancel", null, 2, delay, _ => throw new OperationCanceledException()));
            await Assert.ThrowsAsync<LeaseLostException>(() => context.RetryCheckpointAsync<int>("lost", null, 2, delay, _ => throw new LeaseLostException(taskId, "lost")));
            await Assert.ThrowsAsync<CheckpointValueSizeLimitException>(() => context.RetryCheckpointAsync("large", null, 2, delay, _ => Task.FromResult(new string('x', 1_048_576))));
            Assert.Equal("in_flight", (await Assert.ThrowsAsync<OperationRefusedException>(
                () => context.RetryCheckpointAsync("large", null, 2, delay, _ => Task.FromResult("again")))).Status);
        });

        await DriveAsync(worker, taskId, "succeeded");
        Assert.Empty(await new Admin(DataSource).ListWaitsAsync(taskId, Token));
    }

    [Fact]
    public async Task CompensationBindsInputAndCleanupBeforeTheTickDispatchesIt()
    {
        var taskId = await EnqueueAsync("reserve", null, new EnqueueOptions { HandlerVersion = "v1", MaxAttempts = 1 });
        var cleanup = new CompensationRequest { Queue = _queue, TaskType = "release", Payload = "release-123", HandlerVersion = "v2" };
        var released = new List<string>();
        await using var worker = Worker();
        worker.HandleVersioned<object?>("reserve", "v1", async (context, _) =>
        {
            var registered = await context.RegisterCompensationAsync("hold", "123", cleanup);
            Assert.Equal(1, registered.Position);
            Assert.Equal(CompensationStatus.Registered, registered.Status);
            Assert.Equal(CompensationStatus.Existing, (await context.RegisterCompensationAsync("hold", "123", cleanup)).Status);
            var mismatch = await Assert.ThrowsAsync<OperationRefusedException>(() =>
                context.CheckpointAsync<bool>("hold", _ => throw new InvalidOperationException("operation ran")));
            Assert.Equal("input_conflict", mismatch.Status);
            await Assert.ThrowsAsync<ConflictException>(() => context.RegisterCompensationAsync("hold", "456", cleanup));
            await Assert.ThrowsAsync<ConflictException>(() => context.RegisterCompensationAsync("hold", "123", cleanup with { Payload = null }));
            throw new InvalidOperationException("reservation failed");
        });
        worker.HandleVersioned<string>("release", "v2", (_, key) =>
        {
            released.Add(key);
            return Task.CompletedTask;
        });

        var done = await DriveAsync(worker, taskId, "failed");
        Assert.Equal("reservation failed", done.RequiredJson("error").GetProperty("message").GetString());
        await TickAsync();
        Assert.True(await worker.RunOnceAsync(Token));
        Assert.False(await worker.RunOnceAsync(Token));
        Assert.Equal(["release-123"], released);
    }

    [Fact]
    public async Task UpdatesSuspendAndReplayDecisionsWithoutChangingStateTwice()
    {
        var taskId = await EnqueueAsync("updates", null, new EnqueueOptions { HandlerVersion = "v1" });
        var queue = new Queue(DataSource);
        var firstId = Guid.NewGuid();
        var secondId = Guid.NewGuid();
        var input = new { requestedBy = "spoofed", requestId = secondId };
        var decisions = 0;
        await using var worker = Worker();
        worker.HandleVersioned<object?>("updates", "v1", async (context, _) =>
        {
            await context.PublishTaskStateAsync("initial");
            await Assert.ThrowsAsync<ConflictException>(() => context.PublishTaskStateAsync("changed"));
            var first = await context.ReceiveUpdateAsync("first");
            Assert.Equal(firstId, first.RequestId);
            Assert.Equal("operator", first.RequestedBy);
            Assert.Equal("spoofed", first.Input.GetProperty("requestedBy").GetString());
            if (first.Status == TaskUpdateDeliveryStatus.Delivered)
            {
                decisions++;
                var state = await queue.GetTaskStateAsync(taskId, Token);
                Assert.NotNull(state);
                Assert.Equal("initial", state.State.GetString());
                Assert.Equal("out_of_order", (await Assert.ThrowsAsync<OperationRefusedException>(() => context.ReceiveUpdateAsync("next"))).Status);
                await Assert.ThrowsAsync<ConflictException>(() => context.AcknowledgeUpdateAsync("first", firstId, state.Revision + 1, TaskUpdateDecision.Applied, null, null));
                Assert.Equal(TaskUpdateDecision.Applied, await context.AcknowledgeUpdateAsync("first", firstId, state.Revision, TaskUpdateDecision.Applied, null, null));
            }
            else
            {
                Assert.Equal(TaskUpdateDeliveryStatus.Applied, first.Status);
            }

            var second = await context.ReceiveUpdateAsync("next");
            Assert.Equal(secondId, second.RequestId);
            Assert.Equal(JsonValueKind.Null, second.Input.ValueKind);
            var latest = await queue.GetTaskStateAsync(taskId, Token);
            Assert.NotNull(latest);
            Assert.Equal(1, latest.Revision);
            Assert.Equal(JsonValueKind.Null, latest.State.ValueKind);
            Assert.Equal(TaskUpdateDecision.Rejected, await context.AcknowledgeUpdateAsync("next", secondId, latest.Revision, TaskUpdateDecision.Rejected, null, "no"));
            Assert.Equal(TaskUpdateDeliveryStatus.Rejected, (await context.ReceiveUpdateAsync("next")).Status);
            Assert.Equal(latest.Revision, (await queue.GetTaskStateAsync(taskId, Token))?.Revision);
        });

        Assert.Null(await queue.GetTaskUpdateAsync(taskId, firstId, Token));
        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("scheduled", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.Null(await queue.GetTaskStateAsync(taskId, Token));
        Assert.Equal(TaskUpdateStatus.Stale, await queue.RequestTaskUpdateAsync(taskId, "v2", firstId, "operator", input, Token));
        Assert.Equal(TaskUpdateStatus.Invalid, await queue.RequestTaskUpdateAsync(taskId, "v1", firstId, "operator", new string('x', 65_536), Token));
        Assert.Equal(TaskUpdateStatus.Pending, await queue.RequestTaskUpdateAsync(taskId, "v1", firstId, "operator", input, Token));
        Assert.Equal(TaskUpdateStatus.Pending, await queue.RequestTaskUpdateAsync(taskId, "v1", firstId, "operator", input, Token));
        Assert.Equal(TaskUpdateStatus.Conflict, await queue.RequestTaskUpdateAsync(taskId, "v1", firstId, "another", input, Token));
        Assert.Equal(TaskUpdateStatus.Pending, (await queue.GetTaskUpdateAsync(taskId, firstId, Token))?.Status);
        Assert.True(await worker.RunOnceAsync(Token));
        var receipt = await queue.GetTaskUpdateAsync(taskId, firstId, Token);
        Assert.Equal(TaskUpdateStatus.Applied, receipt?.Status);
        Assert.Equal(JsonValueKind.Null, receipt?.Result?.ValueKind);
        Assert.Equal(TaskUpdateStatus.Pending, await queue.RequestTaskUpdateAsync<object?>(taskId, "v1", secondId, "operator", null, Token));
        var done = await DriveAsync(worker, taskId, "succeeded");
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
        Assert.Equal(1, decisions);
        Assert.Null(await queue.GetTaskStateAsync(taskId, Token));
        var rejected = await queue.GetTaskUpdateAsync(taskId, secondId, Token);
        Assert.Equal(TaskUpdateStatus.Rejected, rejected?.Status);
        Assert.Equal("no", rejected?.Result?.GetString());
    }

    [Fact]
    public async Task TerminationFencesAnActiveHandlerAndClosesItsPendingUpdate()
    {
        var taskId = await EnqueueAsync("terminate", null, new EnqueueOptions { HandlerVersion = "v1" });
        var queue = new Queue(DataSource);
        var admin = new Admin(DataSource);
        var requestId = Guid.NewGuid();
        var audit = new AdminAudit { Actor = "ops", Reason = "stop", RequestId = "terminate-1" };
        LeaseLostException? lost = null;
        await using var worker = Worker();
        worker.HandleVersioned<object?>("terminate", "v1", async (context, _) =>
        {
            await context.PublishTaskStateAsync(1);
            Assert.Equal(TaskUpdateStatus.Pending, await queue.RequestTaskUpdateAsync(taskId, "v1", requestId, "ops", 2, Token));
            Assert.Equal(TerminationStatus.Terminated, await admin.TerminateTaskAsync(taskId, audit, Token));
            lost = await Assert.ThrowsAsync<LeaseLostException>(() => context.PublishTaskStateAsync(1));
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal(taskId, lost?.TaskId);
        Assert.Equal("canceled", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.Null(await queue.GetTaskStateAsync(taskId, Token));
        var closed = await queue.GetTaskUpdateAsync(taskId, requestId, Token);
        Assert.Equal(TaskUpdateStatus.Closed, closed?.Status);
        Assert.Equal(TaskUpdateCloseReason.Canceled, closed?.Reason);
        Assert.Null(closed?.Result);
        Assert.Equal(TerminationStatus.Replayed, await admin.TerminateTaskAsync(taskId, audit, Token));
        Assert.Equal(TerminationStatus.RequestConflict, await admin.TerminateTaskAsync(taskId, audit with { Reason = "changed" }, Token));
        Assert.Equal(TerminationStatus.AlreadyTerminal, await admin.TerminateTaskAsync(taskId, audit with { RequestId = "another" }, Token));
        Assert.Equal(TerminationStatus.NotFound, await admin.TerminateTaskAsync(Guid.NewGuid(), audit, Token));
    }
}
