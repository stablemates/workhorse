using System.Collections.Concurrent;
using System.Transactions;
using Microsoft.Extensions.Logging;
using Npgsql;
using Workhorse.Internal;
using Workhorse.Internal.Durable;
using Workhorse.Internal.Runtime;
using Workhorse.Tests.Conformance;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Durable;

public sealed class CheckpointPermitUnitTests
{
    [Fact]
    public void TheDefaultChargeHasItsOwnConstructor()
    {
        Assert.NotNull(typeof(CheckpointPermit).GetConstructor([typeof(string)]));
        var explicitCost = typeof(CheckpointPermit).GetConstructor([typeof(string), typeof(int)]);
        Assert.NotNull(explicitCost);
        Assert.False(explicitCost.GetParameters()[1].IsOptional);
    }

    [Fact]
    public void ValidatesTheBudgetAsUtf8AndTheCostAsAWholeCharge()
    {
        Assert.Equal(1, new CheckpointPermit("vendor").Cost);
        Assert.Equal(1_000_000, new CheckpointPermit(new string('é', 128), 1_000_000).Cost);
        foreach (var invalid in new[] { "", "\0", "\ud800", new string('é', 129) })
        {
            Assert.Throws<ArgumentException>(() => new CheckpointPermit(invalid));
        }

        Assert.Throws<ArgumentOutOfRangeException>(() => new CheckpointPermit("vendor", 0));
        Assert.Throws<ArgumentOutOfRangeException>(() => new CheckpointPermit("vendor", 1_000_001));
        Assert.DoesNotContain(typeof(BatchHandlerContext).GetMethods(), method => method.GetParameters().Any(parameter => parameter.ParameterType == typeof(CheckpointPermit)));
    }

    [Fact]
    public void OnlyARealConflictEndsRetriesThroughAWrapper()
    {
        var conflict = new CheckpointPermitConflictException("call", "vendor", 2);
        Assert.Same(conflict, FailureEnvelope.ReplayConflict(new InvalidOperationException("wrapped", conflict)));
        Assert.Null(FailureEnvelope.ReplayConflict(new InvalidOperationException(conflict.Message)));
        Exception error = new CheckpointPermitConfigurationException("call", "vendor", 2, "no_rate");
        Assert.Null(FailureEnvelope.ReplayConflict(new InvalidOperationException(error.Message), out var byText));
        Assert.False(byText);
        for (var depth = 0; depth < FailureEnvelope.CauseDepth; depth++)
        {
            Assert.Null(FailureEnvelope.ReplayConflict(error, out var configuration));
            Assert.True(configuration);
            error = new InvalidOperationException("wrapped", error);
        }

        Assert.Null(FailureEnvelope.ReplayConflict(error, out var tooDeep));
        Assert.False(tooDeep);
    }

    [Fact]
    public void AStaleFenceRemainsVisibleEvenAfterAnEarlierLostReply()
    {
        var gate = new CheckpointAdmissions(CancellationToken.None);
        var lost = new IOException("lost reply");
        gate.Fail(lost);
        Assert.False(gate.IsStale);
        gate.Fail(new LeaseLostException(Guid.NewGuid(), "checkpoint"));
        Assert.True(gate.IsStale);
        Assert.Same(lost, Assert.Throws<IOException>(gate.ThrowIfFailed));
    }

    [Fact]
    public async Task EveryFinishWakesTheDrainButOnlyTheLastOneAllowsSuspension()
    {
        var gate = new CheckpointAdmissions(CancellationToken.None);
        await gate.EnterAsync();
        gate.Grant();
        gate.Grant();
        var drain = gate.DrainAsync();
        gate.Finish();
        Assert.False(drain.IsCompleted);
        Assert.False(gate.CanSuspend);
        gate.Finish();
        await drain.WaitAsync(Patience, TestContext.Current.CancellationToken);
        Assert.True(gate.CanSuspend);
        await gate.DrainAsync();
        gate.Exit();
        await gate.EndAsync();
    }

    [Fact]
    public async Task EndStopsTurnAndDrainWaitersButWaitsForTheDecision()
    {
        var gate = new CheckpointAdmissions(CancellationToken.None);
        await gate.EnterAsync();
        gate.Grant();
        var queued = gate.EnterAsync();
        var drain = gate.DrainAsync();
        var end = gate.EndAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => queued);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => drain);
        Assert.False(end.IsCompleted);
        gate.Exit();
        await end.WaitAsync(Patience, TestContext.Current.CancellationToken);
        gate.Finish();
    }
}

public sealed class CheckpointPermitTests(ScratchDatabase database) : IClassFixture<ScratchDatabase>
{
    private const string Event = "workhorse.task.checkpoint_permit";
    private readonly string _queue = UniqueQueue("permits");
    private static CancellationToken Token => TestContext.Current.CancellationToken;
    private NpgsqlDataSource Source => database.DataSource;

    private async Task<Guid> EnqueueAsync(string? budget = null, TimeSpan? executionTimeout = null)
    {
        await ScalarAsync(Source, """
            SELECT count(*) FROM workhorse.sync_budgets_v1('test', '[
              {"name":"vendor","rate":{"limit":1,"intervalMs":86400000,"burst":5}},
              {"name":"slots","maxActive":1}]')
            """);
        return (await new Queue(Source).EnqueueAsync("translate", 1, new EnqueueOptions
        {
            Queue = _queue,
            Budget = budget,
            ExecutionTimeout = executionTimeout,
            MaxAttempts = executionTimeout is null ? 3 : 1,
            RetryPolicy = RetryPolicy.Fixed(TimeSpan.Zero),
        }, Token)).TaskId;
    }

    private WorkerOptions Settings(ILoggerFactory? logger) => Options(_queue, options =>
    {
        options.PollingOnly = true;
        options.DisableRegistry = true;
        options.Heartbeat = TimeSpan.FromMilliseconds(100);
        options.LoggerFactory = logger;
    });

    [Theory]
    [InlineData("propagate")]
    [InlineData("return")]
    [InlineData("throw")]
    public async Task AStaleSiblingSaveDoesNotMaskTheTimerSignal(string action)
    {
        var id = await EnqueueAsync();
        using var log = new LogRecorder();
        await using var worker = new Worker(Source, Settings(log));
        Exception? saveError = null;
        worker.Handle<int>("translate", async (context, _) =>
        {
            var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var sibling = context.CheckpointAsync("page", null, new CheckpointPermit("vendor"), async _ =>
            {
                started.SetResult();
                await release.Task.WaitAsync(Patience, Token);
                return 1;
            });
            await started.Task.WaitAsync(Patience, Token);
            try
            {
                await context.SleepAsync("later", TimeSpan.FromHours(1));
            }
            catch (SuspensionException) when (action != "propagate")
            {
                if (action == "throw")
                {
                    throw new InvalidOperationException("caught the signal");
                }
            }
            finally
            {
                release.SetResult();
                saveError = await Record.ExceptionAsync(() => sibling);
            }
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.IsType<LeaseLostException>(saveError);
        Assert.Equal("scheduled", (await TaskAsync(Source, id)).Text("state"));
        Assert.Equal(action == "propagate" ? 0 : 1, log.Of("workhorse.handler.signal_swallowed").Count);
    }

    [Fact]
    public async Task ThePermitAndSaveCommitOutsideTheHandlersTransaction()
    {
        var id = await EnqueueAsync();
        await using var worker = new Worker(Source, Settings(TestLog.Instance));
        object? balance = null;
        worker.Handle<int>("translate", async (context, _) =>
        {
            using var ambient = new TransactionScope(TransactionScopeAsyncFlowOption.Enabled);
            await context.CheckpointAsync("page", null, new CheckpointPermit("vendor", 2), async token =>
            {
                using var independent = new TransactionScope(TransactionScopeOption.Suppress, TransactionScopeAsyncFlowOption.Enabled);
                balance = await ScalarAsync(Source, "SELECT floor(tokens) FROM workhorse.budget_bucket WHERE budget_name = 'vendor'");
                return 42;
            });
        });
        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal(3m, balance);
        Assert.Equal("42", await ScalarAsync(Source, "SELECT checkpoint_value::text FROM workhorse.task_checkpoint WHERE task_id = $1", id));
        Assert.Equal("succeeded", (await TaskAsync(Source, id)).Text("state"));
    }

    [Fact]
    public async Task TheDurableScriptCountsOnlyCallbacksAndDoesNotCountPermitReturnsAsWaits()
    {
        await ScalarAsync(Source, """
            SELECT count(*) FROM workhorse.sync_budgets_v1('test', '[{"name":"vendor","rate":{"limit":1,"intervalMs":86400000,"burst":3}}]')
            """);
        var fixture = Runner.Object(Json.Parse("""
            {
              "id":"permit-counters", "taskType":"translate",
              "script":[
                {"op":"checkpoint","name":"one","value":null,"input":null,"permit":{"budget":"vendor","cost":2}},
                {"op":"checkpoint","name":"one","value":"unused","permit":{"budget":"absent"}},
                {"op":"checkpoint","name":"two","value":2,"permit":{"budget":"vendor"}}
              ],
              "observe":"SELECT json_build_array(count(*), count(input_fingerprint), (SELECT floor(tokens) FROM workhorse.budget_bucket WHERE budget_name = 'vendor'))::text FROM workhorse.task_checkpoint WHERE task_id = $1",
              "steps":[
                {"action":"run"},
                {"action":"expect","observed":[2,1,0],"handlerRuns":1,"completedScripts":1,"checkpointOperations":2,"returnedSuspendingCalls":0}
              ]
            }
            """), "fixture");
        await new DurableScript(database.CreateDataSourceBuilder, Source).RunAsync(fixture, "all");
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TenNamesDrainFiveSavesThenGrantOrSuspendAndReplay(bool refill)
    {
        var id = await EnqueueAsync();
        using var log = new LogRecorder();
        var settings = Settings(log);
        settings.Concurrency = 1;
        var builder = database.CreateDataSourceBuilder();
        builder.ConnectionStringBuilder.MaxPoolSize = 6;
        var longHold = refill && Environment.GetEnvironmentVariable("WORKHORSE_TEST_LONG_PERMIT_DRAIN") == "1";
        if (longHold)
        {
            settings.Lease = TimeSpan.FromMinutes(2);
            settings.Heartbeat = TimeSpan.FromSeconds(1);
            builder.ConnectionStringBuilder.CommandTimeout = 90;
        }

        var modes = new ConcurrentQueue<bool>();
        var calls = new ConcurrentQueue<int>();
        var fences = new ConcurrentQueue<long>();
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var denied = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var saves = 0;
        var savesAtRecheck = -1;
        var decisions = 0;
        await using var traced = Intercept.Create(builder, new Intercept.Callbacks(before: call =>
        {
            if (call.Is(SqlCatalogue.CheckpointPermitV1) && Interlocked.Increment(ref decisions) == 7)
            {
                savesAtRecheck = Volatile.Read(ref saves);
            }
        }, after: call =>
        {
            if (call.Is(SqlCatalogue.CheckpointPermitV1))
            {
                modes.Enqueue((bool)call.Parameter(8)!);
                if (modes.Count == 6)
                {
                    denied.TrySetResult();
                }
            }
            else if (call.Is(SqlCatalogue.SaveCheckpointV3))
            {
                Interlocked.Increment(ref saves);
            }
        }));
        await using var worker = new Worker(traced.DataSource, settings);
        CancelReason? reason = null;
        worker.Handle<int>("translate", async (context, _) =>
        {
            fences.Enqueue(context.Task.FenceToken);
            try
            {
                await Task.WhenAll(Enumerable.Range(0, 10).Select(index => context.CheckpointAsync(
                    $"page-{index}", null, new CheckpointPermit("vendor"), async token =>
                    {
                        calls.Enqueue(index);
                        await release.Task.WaitAsync(Patience, token);
                        return index;
                    })));
            }
            catch (OperationCanceledException)
            {
                reason = context.CancelReason;
                throw new InvalidOperationException("after suspension");
            }
        });

        var run = worker.RunOnceAsync(Token);
        try
        {
            await denied.Task.WaitAsync(Patience, Token);
            await EventuallyAsync(() => calls.Count == 5, "five concurrent operations start");
            var heartbeat = await ScalarAsync(Source, "SELECT heartbeat_at FROM workhorse.task_runtime WHERE task_id = $1", id);
            await EventuallyAsync(async () => !Equals(heartbeat, await ScalarAsync(Source, "SELECT heartbeat_at FROM workhorse.task_runtime WHERE task_id = $1", id)), "heartbeat renews during drain");
            Assert.Equal([true, false, false, false, false, false], modes);
            Assert.Equal(5, log.Of(Event).Count);
            Assert.Equal(0L, await ScalarAsync(Source, "SELECT count(*) FROM workhorse.task_permit_suspension"));
            await using var connection = await Source.OpenConnectionAsync(Token);
            await using var transaction = await connection.BeginTransactionAsync(Token);
            await using var hold = new NpgsqlCommand("SELECT task_id FROM workhorse.task_runtime FOR UPDATE", connection);
            await hold.ExecuteNonQueryAsync(Token);
            release.TrySetResult();
            async Task<bool> AllSavesBlockedAsync() => Equals(5L, await ScalarAsync(Source, """
                SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
                AND wait_event_type = 'Lock' AND query LIKE '%save_checkpoint_v3%'
                """));
            await EventuallyAsync(AllSavesBlockedAsync, "all five saves wait for the runtime lock");
            if (longHold)
            {
                for (var half = 0; half < 2; half++)
                {
                    var busy = worker.HeartbeatForTests.BusyLeases;
                    await Task.Delay(TimeSpan.FromSeconds(30), Token);
                    Assert.True(worker.HeartbeatForTests.BusyLeases > busy);
                    Assert.True(await AllSavesBlockedAsync());
                }
            }

            Assert.False(run.IsCompleted);
            Assert.Equal(6, Volatile.Read(ref decisions));
            Assert.Equal(0, Volatile.Read(ref saves));
            Assert.Equal(0L, await ScalarAsync(Source, "SELECT count(*) FROM workhorse.task_permit_suspension"));
            if (refill)
            {
                await RefillAsync();
            }

            await transaction.RollbackAsync(Token);
        }
        finally
        {
            release.TrySetResult();
        }

        Assert.True(await run.WaitAsync(Patience, Token));
        Assert.Equal(0, worker.ActiveAttempts);
        Assert.Equal(5, savesAtRecheck);
        Assert.True(modes.ElementAt(6));
        if (!refill)
        {
            Assert.Equal(CancelReason.Suspended, reason);
            Assert.Equal("scheduled", (await TaskAsync(Source, id)).Text("state"));
            Assert.Equal(5, saves);
            Assert.Equal(1, await ScalarAsync(Source, "SELECT denial_count FROM workhorse.task_permit_suspension"));
            Assert.Single(log.Of("workhorse.handler.signal_swallowed"));
            Assert.Equal("scheduled", log.Of(Event).Last()["workhorse.operation.status"]);
            await RefillAsync();
            await ScalarAsync(Source, "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE task_id = $1", id);
            await ScalarAsync(Source, "SELECT count(*) FROM workhorse.tick_v1(100, 100)");
            Assert.True(await worker.RunOnceAsync(Token));
            Assert.Equal(2, fences.Distinct().Count());
        }

        var done = await TaskAsync(Source, id);
        Assert.Equal("succeeded", done.Text("state"));
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
        Assert.Equal(Enumerable.Range(0, 10), calls.Order());
        Assert.Equal(10, saves);
        Assert.Equal(10, log.Of("workhorse.task.checkpoint_saved").Count);
        Assert.Equal(refill ? 10 : 16, log.Of(Event).Count);
        Assert.DoesNotContain(log.Of(Event), entry => Equals("denied", entry["workhorse.operation.status"]));
    }

    private Task<object?> RefillAsync() => ScalarAsync(Source,
        "UPDATE workhorse.budget_bucket SET refilled_at = clock_timestamp() - interval '6 days' WHERE budget_name = 'vendor'");

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TheFirstCallerSelectsThePermitAndOnlyInputsConflict(bool metered)
    {
        var id = await EnqueueAsync("slots");
        using var log = new LogRecorder();
        await using var worker = new Worker(Source, Settings(log));
        var calls = 0;
        var input = new CheckpointOptions { Input = null };
        worker.Handle<int>("translate", async (context, _) =>
        {
            var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            async Task<string?> Operation(CancellationToken token)
            {
                Interlocked.Increment(ref calls);
                if (metered)
                {
                    Assert.Equal(3m, await ScalarAsync(Source, "SELECT tokens FROM workhorse.budget_bucket WHERE budget_name = 'vendor'"));
                }

                await release.Task.WaitAsync(Patience, token);
                return null;
            }

            var first = metered ? context.CheckpointAsync("page", input, new CheckpointPermit("vendor", 2), Operation)
                : context.CheckpointAsync("page", input, Operation);
            var other = context.CheckpointAsync("page", null, new CheckpointPermit("missing"), Operation);
            var ordinary = context.CheckpointAsync("page", Operation);
            await Assert.ThrowsAsync<CheckpointInputConflictException>(() => context.CheckpointAsync("page", new CheckpointOptions { Input = 1 }, new CheckpointPermit("vendor"), Operation));
            release.SetResult();
            Assert.All(await Task.WhenAll(first, other, ordinary), Assert.Null);
            Assert.Null(await context.CheckpointAsync("page", input, new CheckpointPermit("slots"), Operation));
            Assert.Equal(Checkpoints.InputFingerprint<object?>(null), (await context.GetCheckpointAsync("page"))!.InputFingerprint);
            var conflict = await Assert.ThrowsAsync<CheckpointInputConflictException>(() => context.CheckpointAsync("page", new CheckpointOptions { Input = 1 }, new CheckpointPermit("slots"), Operation));
            Assert.Equal(Checkpoints.InputFingerprint(1), conflict.RequestedFingerprint);
            Assert.Equal(Checkpoints.InputFingerprint<object?>(null), conflict.StoredFingerprint);
            await context.CheckpointAsync("blank", null, new CheckpointPermit("vendor"), _ => Task.FromResult(1));
            Assert.Null((await context.GetCheckpointAsync("blank"))!.InputFingerprint);
        });
        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("succeeded", (await TaskAsync(Source, id)).Text("state"));
        Assert.Equal(1, calls);
        string[] expected = metered ? ["granted", "existing", "input_conflict", "granted"] : ["existing", "input_conflict", "granted"];
        Assert.Equal(expected, log.Of(Event).Select(record => (string)record["workhorse.operation.status"]!));
        var entry = log.Of(Event).First();
        Assert.Equal(LogLevel.Debug, entry.Level);
        Assert.Equal(9, entry.Values.Count);
        Assert.Equal(id.ToString("D"), entry["workhorse.task.id"]);
        Assert.Equal("translate", entry["workhorse.task.type"]);
        Assert.Equal(_queue, entry["workhorse.queue.name"]);
        Assert.Equal(worker.WorkerId, entry["workhorse.worker.id"]);
        Assert.Equal(1, entry["workhorse.task.attempt"]);
        Assert.Equal("page", entry["workhorse.checkpoint.name"]);
        Assert.Equal(metered ? "vendor" : "slots", entry["workhorse.budget.name"]);
        Assert.Equal(metered ? 2 : 1, entry["workhorse.checkpoint.permit.cost"]);
    }

    [Theory]
    [InlineData("vendor", 1, "own_budget")]
    [InlineData("vendor", 6, "over_burst")]
    [InlineData("slots", 1, "no_rate")]
    [InlineData("absent", 1, "missing_budget")]
    public async Task OnlyOwnBudgetIsTerminalThroughAWrapper(string budget, int cost, string reason)
    {
        var terminal = reason == "own_budget";
        var id = await EnqueueAsync(terminal ? budget : null);
        var errors = new List<Exception>();
        using var capture = new StdoutCapture();
        var settings = Settings(null);
        var delayCalls = 0;
        var overrides = new List<object?>();
        await using var traced = Intercept.Create(database.CreateDataSourceBuilder(), new Intercept.Callbacks(before: call =>
        {
            if (call.Is(SqlCatalogue.FailV2))
            {
                overrides.Add(call.Parameter(5));
            }
        }));
        settings.RetryDelay = (_, _) =>
        {
            delayCalls++;
            return TimeSpan.FromHours(1);
        };
        await using var worker = new Worker(traced.DataSource, settings, TestEnvironment.Level("debug"), () => capture.Writer);
        worker.Handle<int>("translate", async (context, _) =>
        {
            if (context.Task.Attempt == 1)
            {
                try
                {
                    await context.CheckpointAsync("page", null, new CheckpointPermit(budget, cost), _ => Task.FromResult(1));
                }
                catch (Exception error)
                {
                    errors.Add(error);
                    throw new InvalidOperationException("wrapper", error);
                }
            }
        });
        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal(0, delayCalls);
        Assert.Equal(terminal ? -1 : (object)DBNull.Value, Assert.Single(overrides));
        if (terminal)
        {
            var error = Assert.IsType<CheckpointPermitConflictException>(Assert.Single(errors));
            Assert.Equal(("page", budget, cost, reason), (error.Name, error.Budget, error.Cost, error.Reason));
        }
        else
        {
            var error = Assert.IsType<CheckpointPermitConfigurationException>(Assert.Single(errors));
            Assert.Equal(("page", budget, cost, reason), (error.Name, error.Budget, error.Cost, error.Reason));
            if ((await TaskAsync(Source, id)).Text("state") != "succeeded")
            {
                await ScalarAsync(Source, "SELECT count(*) FROM workhorse.tick_v1(100, 100)");
                Assert.True(await worker.RunOnceAsync(Token));
            }
        }

        var done = await TaskAsync(Source, id);
        Assert.Equal(terminal ? "failed" : "succeeded", done.Text("state"));
        Assert.Equal(terminal ? 1 : 2, done.RequiredInteger("current_attempt"));
        var record = Assert.Single(capture.Records, entry => entry.GetProperty("eventName").GetString() == Event);
        Assert.Equal("DEBUG", record.GetProperty("severityText").GetString());
        Assert.Equal("Checkpoint permit decided", record.GetProperty("body").GetString());
        Assert.Equal(reason, record.GetProperty("attributes").GetProperty("workhorse.operation.status").GetString());
    }

    [Theory]
    [InlineData(CancelReason.Requested, "canceled")]
    [InlineData(CancelReason.Shutdown, "ready")]
    [InlineData(CancelReason.ExecutionTimeout, "failed")]
    public async Task CancellationBreaksTheCallbackJoinDrainAndQueuedAdmissionWithoutAnotherDecision(CancelReason reason, string state)
    {
        var expires = reason == CancelReason.ExecutionTimeout;
        var id = await EnqueueAsync(executionTimeout: expires ? TimeSpan.FromSeconds(1) : null);
        var denied = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var joined = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        var statements = 0;
        var stopped = new ConcurrentQueue<Exception?>();
        await using var traced = Intercept.Create(database.CreateDataSourceBuilder(), new Intercept.Callbacks(after: call =>
        {
            if (call.Is(SqlCatalogue.CheckpointPermitV1) && Interlocked.Increment(ref statements) == 2)
            {
                denied.TrySetResult();
            }
        }));
        using var log = new LogRecorder();
        var settings = Settings(log);
        settings.MaintenanceInterval = TimeSpan.FromMinutes(10);
        settings.ShutdownGrace = TimeSpan.FromMilliseconds(100);
        await using var worker = new Worker(traced.DataSource, settings);
        worker.Handle<int>("translate", async (context, _) =>
        {
            async Task<int> Operation(CancellationToken token)
            {
                Interlocked.Increment(ref calls);
                var join = expires
                    ? context.CheckpointAsync("nested", null, new CheckpointPermit("vendor"), _ => Task.FromResult(99))
                    : context.CheckpointAsync("first", _ => Task.FromResult(99));
                joined.TrySetResult();
                return await join.WaitAsync(Patience, Token);
            }

            var first = context.CheckpointAsync("first", null, new CheckpointPermit("vendor", 5), Operation);
            await joined.Task.WaitAsync(Patience, Token);
            var second = context.CheckpointAsync("second", null, new CheckpointPermit("vendor"), Operation);
            var third = context.CheckpointAsync("third", null, new CheckpointPermit("vendor"), Operation);
            foreach (var call in new[] { first, second, third })
            {
                stopped.Enqueue(await Record.ExceptionAsync(() => call));
            }

            stopped.Enqueue(await Record.ExceptionAsync(() => context.CheckpointAsync("\0", null, new CheckpointPermit("vendor"), Operation)));
            stopped.Enqueue(await Record.ExceptionAsync(() => context.CheckpointAsync("first", null, new CheckpointPermit("vendor"), Operation)));
            context.CancellationToken.ThrowIfCancellationRequested();
        });

        await using var running = new RunningWorker(worker);
        await denied.Task.WaitAsync(Patience, Token);
        if (reason == CancelReason.Requested)
        {
            await new Queue(Source).CancelAsync(id, new CancelOptions(), Token);
        }

        if (reason != CancelReason.Shutdown)
        {
            await TaskInStateAsync(Source, id, state);
        }

        await running.StopAsync();
        Assert.Equal(state, (await TaskAsync(Source, id)).Text("state"));
        Assert.Equal(1, calls);
        Assert.Equal(2, statements);
        Assert.Equal(5, stopped.Count);
        Assert.IsType<ArgumentException>(stopped.ElementAt(3));
        Assert.All(stopped.Where((_, index) => index != 3), error => Assert.Equal(reason, Assert.IsType<CancelledException>(error).Reason));
        Assert.Equal("granted", log.Single(Event)["workhorse.operation.status"]);
    }

    [Fact]
    public async Task ACallbackThatSucceedsAfterShutdownStillSavesAndCompletes()
    {
        var id = await EnqueueAsync();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var settings = Settings(TestLog.Instance);
        settings.ShutdownGrace = TimeSpan.FromMilliseconds(100);
        await using var worker = new Worker(Source, settings);
        CancelReason? reason = null;
        worker.Handle<int, int>("translate", (context, _) => context.CheckpointAsync("page", null, new CheckpointPermit("vendor"), async token =>
        {
            started.SetResult();
            await Task.Delay(Timeout.Infinite, token).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            reason = context.CancelReason;
            return 42;
        }));
        await using var running = new RunningWorker(worker);
        await started.Task.WaitAsync(Patience, Token);
        await running.StopAsync();
        Assert.Equal(CancelReason.Shutdown, reason);
        var done = await TaskAsync(Source, id);
        Assert.Equal("42", await ScalarAsync(Source, "SELECT checkpoint_value::text FROM workhorse.task_checkpoint WHERE task_id = $1", id));
        Assert.Equal("succeeded", done.Text("state"));
        Assert.Equal(42, done.Json("result")!.Value.GetInt32());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ACommittedDecisionSurvivesCancellationBeforeItsReply(bool schedule)
    {
        var id = await EnqueueAsync();
        var committed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelled = new TaskCompletionSource<CancelReason?>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var reply = new ManualResetEventSlim();
        await using var traced = Intercept.Create(database.CreateDataSourceBuilder(), new Intercept.Callbacks(after: call =>
        {
            if (call.Is(SqlCatalogue.CheckpointPermitV1))
            {
                committed.TrySetResult();
                reply.Wait(Patience, Token);
            }
        }));
        using var log = new LogRecorder();
        await using var worker = new Worker(traced.DataSource, Settings(log));
        Exception? observed = null;
        var calls = 0;
        worker.Handle<int>("translate", async (context, _) =>
        {
            using var registration = context.CancellationToken.Register(() => cancelled.TrySetResult(context.CancelReason));
            if (schedule)
            {
                await context.CooldownAsync("vendor", TimeSpan.FromHours(1));
            }

            observed = await Record.ExceptionAsync(() => context.CheckpointAsync("page", null, new CheckpointPermit("vendor"), _ => Task.FromResult(Interlocked.Increment(ref calls))));
        });
        var run = worker.RunOnceAsync(Token);
        try
        {
            await committed.Task.WaitAsync(Patience, Token);
            if (!schedule)
            {
                await new Queue(Source).CancelAsync(id, new CancelOptions(), Token);
            }

            Assert.Equal(schedule ? CancelReason.LeaseLost : CancelReason.Requested, await cancelled.Task.WaitAsync(Patience, Token));
            Assert.False(run.IsCompleted);
        }
        finally
        {
            reply.Set();
        }

        Assert.True(await run.WaitAsync(Patience, Token));
        Assert.Equal(0, calls);
        Assert.Equal(0, worker.ActiveAttempts);
        Assert.Equal(schedule ? "scheduled" : "canceled", (await TaskAsync(Source, id)).Text("state"));
        Assert.Equal(schedule ? "scheduled" : "granted", log.Single(Event)["workhorse.operation.status"]);
        if (schedule)
        {
            Assert.IsType<SuspensionException>(observed);
            Assert.Single(log.Of("workhorse.handler.signal_swallowed"));
        }
        else
        {
            Assert.IsType<CancelledException>(observed);
        }
    }

    [Fact]
    public async Task AStaleDecisionStopsOrdinaryOperationsBeforeItsLogReturns()
    {
        var id = await EnqueueAsync();
        var lookup = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var logging = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var releaseLookup = new ManualResetEventSlim();
        using var releaseLog = new ManualResetEventSlim();
        using var log = new LogRecorder
        {
            OnRecord = record =>
            {
                if (record.Event == Event && Equals(record["workhorse.operation.status"], "stale"))
                {
                    logging.TrySetResult();
                    releaseLog.Wait(Patience, Token);
                }
            },
        };
        var saves = 0;
        await using var traced = Intercept.Create(database.CreateDataSourceBuilder(), new Intercept.Callbacks(before: call =>
        {
            if (call.Is(SqlCatalogue.SaveCheckpointV3))
            {
                Interlocked.Increment(ref saves);
            }
        }, after: call =>
        {
            if (call.Is(SqlCatalogue.ListCheckpoints))
            {
                lookup.TrySetResult();
                releaseLookup.Wait(Patience, Token);
            }
        }));
        var settings = Settings(log);
        settings.Heartbeat = TimeSpan.FromSeconds(10);
        await using var worker = new Worker(traced.DataSource, settings);
        var calls = 0;
        var errors = new List<Exception?>();
        var finishedDuringLog = false;
        worker.Handle<int>("translate", async (context, _) =>
        {
            Task<int> Operation(CancellationToken token) => Task.FromResult(Interlocked.Increment(ref calls));
            var early = context.CheckpointAsync("early", Operation);
            Task<int> decision;
            try
            {
                await lookup.Task.WaitAsync(Patience, Token);
                await ScalarAsync(Source, "UPDATE workhorse.task_runtime SET fence_token = fence_token + 1 WHERE task_id = $1", id);
                decision = Task.Run(() => context.CheckpointAsync("metered", null, new CheckpointPermit("vendor"), Operation), Token);
                await logging.Task.WaitAsync(Patience, Token);
                var late = context.CheckpointAsync("late", Operation);
                releaseLookup.Set();
                errors.Add(await Record.ExceptionAsync(() => early.WaitAsync(Patience, Token)));
                errors.Add(await Record.ExceptionAsync(() => late.WaitAsync(Patience, Token)));
                finishedDuringLog = !decision.IsCompleted && !context.CancellationToken.IsCancellationRequested;
            }
            finally
            {
                releaseLookup.Set();
                releaseLog.Set();
            }

            errors.Add(await Record.ExceptionAsync(() => decision));
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.True(finishedDuringLog);
        Assert.Equal(0, calls);
        Assert.Equal(0, saves);
        Assert.Equal(3, errors.Count);
        Assert.All(errors, error => Assert.IsType<LeaseLostException>(error));
        Assert.Equal("stale", log.Single(Event)["workhorse.operation.status"]);
        Assert.Equal("active", (await TaskAsync(Source, id)).Text("state"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AStaleFenceClosesAdmissionEvenWhenTheHandlerCatchesTheError(bool duringSave)
    {
        var id = await EnqueueAsync();
        using var log = new LogRecorder();
        var settings = Settings(log);
        settings.Heartbeat = TimeSpan.FromSeconds(5);
        await using var worker = new Worker(Source, settings);
        var errors = new List<Exception?>();
        var ordinaryCalls = 0;
        bool? cancelled = null;
        worker.Handle<int>("translate", async (context, _) =>
        {
            async Task<int> LoseFenceAsync(CancellationToken token)
            {
                await ScalarAsync(Source, "UPDATE workhorse.task_runtime SET fence_token = fence_token + 1 WHERE task_id = $1", id);
                return 1;
            }

            if (!duringSave)
            {
                await LoseFenceAsync(Token);
            }

            var permit = new CheckpointPermit("vendor");
            errors.Add(await Record.ExceptionAsync(() => context.CheckpointAsync("first", null, permit, LoseFenceAsync)));
            errors.Add(await Record.ExceptionAsync(() => context.CheckpointAsync("ordinary", _ => Task.FromResult(++ordinaryCalls))));
            errors.Add(await Record.ExceptionAsync(() => context.CheckpointAsync("another", null, permit, LoseFenceAsync)));
            cancelled = context.CancellationToken.IsCancellationRequested;
        });
        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal(0, ordinaryCalls);
        Assert.False(cancelled);
        Assert.Equal(3, errors.Count);
        Assert.All(errors, error => Assert.IsType<LeaseLostException>(error));
        Assert.Equal(duringSave ? "granted" : "stale", log.Single(Event)["workhorse.operation.status"]);
        Assert.Empty(log.Of("workhorse.task.checkpoint_saved"));
        Assert.Equal("active", (await TaskAsync(Source, id)).Text("state"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task AfterALostReplyOnlyAStalePermittedSaveStopsNewOrdinaryOperations(bool permittedSave)
    {
        var id = await EnqueueAsync();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var effects = new List<string>();
        var errors = new List<Exception?>();
        await using var traced = Intercept.Create(database.CreateDataSourceBuilder(), new Intercept.Callbacks(after: call =>
        {
            if (call.Is(SqlCatalogue.CheckpointPermitV1) && Equals(call.Parameter(4), "lost"))
            {
                throw new NpgsqlException("lost reply", new IOException("disconnected"));
            }
        }));
        var settings = Settings(TestLog.Instance);
        settings.Heartbeat = TimeSpan.FromSeconds(5);
        await using var worker = new Worker(traced.DataSource, settings);
        worker.Handle<int>("translate", async (context, _) =>
        {
            Task<int> Hold(CancellationToken token)
            {
                started.SetResult();
                return release.Task.WaitAsync(Patience, token);
            }

            Task<int> Ordinary(string name) => context.CheckpointAsync(name, _ =>
            {
                effects.Add(name);
                return Task.FromResult(1);
            });

            var permit = new CheckpointPermit("vendor");
            var first = permittedSave ? context.CheckpointAsync("first", null, permit, Hold) : context.CheckpointAsync("first", Hold);
            await started.Task.WaitAsync(Patience, Token);
            try
            {
                errors.Add(await Record.ExceptionAsync(() => context.CheckpointAsync("lost", null, permit, _ => Task.FromResult(1))));
                await Ordinary("before");
                await ScalarAsync(Source, "UPDATE workhorse.task_runtime SET fence_token = fence_token + 1 WHERE task_id = $1", id);
            }
            finally
            {
                release.TrySetResult(42);
            }

            errors.Add(await Record.ExceptionAsync(() => first));
            errors.Add(await Record.ExceptionAsync(() => Ordinary("after")));
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal(3, errors.Count);
        Assert.True(Assert.IsType<DatabaseException>(errors[0]).IsTransient);
        Assert.IsType<LeaseLostException>(errors[1]);
        Assert.IsType<LeaseLostException>(errors[2]);
        string[] expected = permittedSave ? ["before"] : ["before", "after"];
        Assert.Equal(expected, effects);
        Assert.Equal("active", (await TaskAsync(Source, id)).Text("state"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AFailedAdmissionStopsWaitersButOnlyAStaleFenceBlocksASiblingsSavedResult(bool stale)
    {
        var id = await EnqueueAsync();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var admissions = 0;
        var completions = 0;
        var unexpectedCalls = 0;
        var errors = new List<Exception?>();
        var pending = false;
        int? result = null;
        Exception? firstError = null;
        await using var traced = Intercept.Create(database.CreateDataSourceBuilder(), new Intercept.Callbacks(after: call =>
        {
            if (call.Is(SqlCatalogue.CheckpointPermitV1) && Interlocked.Increment(ref admissions) == 2)
            {
                if (stale)
                {
                    throw new LeaseLostException(id, "checkpoint");
                }

                throw new NpgsqlException("lost reply", new IOException("disconnected"));
            }

            if (call.Is(SqlCatalogue.CompleteV1))
            {
                Interlocked.Increment(ref completions);
            }
        }));
        var settings = Settings(TestLog.Instance);
        settings.RetryDelay = (_, _) => TimeSpan.FromHours(1);
        await using var worker = new Worker(traced.DataSource, settings);
        worker.Handle<int>("translate", async (context, _) =>
        {
            var permit = new CheckpointPermit("vendor");
            Task<int> Unexpected(CancellationToken token) => Task.FromResult(Interlocked.Increment(ref unexpectedCalls));
            var first = context.CheckpointAsync("first", null, permit, async token =>
            {
                started.SetResult();
                await release.Task.WaitAsync(Patience, token);
                return 42;
            });
            await started.Task.WaitAsync(Patience, Token);
            var join = context.CheckpointAsync("first", null, permit, Unexpected);
            try
            {
                errors.Add(await Record.ExceptionAsync(() => context.CheckpointAsync("second", null, permit, Unexpected)));
                errors.Add(await Record.ExceptionAsync(() => join.WaitAsync(Patience, Token)));
                pending = !first.IsCompleted;
            }
            finally
            {
                release.TrySetResult();
            }

            firstError = await Record.ExceptionAsync(async () => result = await first);
            errors.Add(await Record.ExceptionAsync(() => context.CheckpointAsync("third", null, permit, Unexpected)));
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.True(pending);
        Assert.Equal("42", await ScalarAsync(Source, "SELECT checkpoint_value::text FROM workhorse.task_checkpoint WHERE task_id = $1 AND checkpoint_name = 'first'", id));
        Assert.Equal(3, errors.Count);
        if (stale)
        {
            Assert.Null(result);
            Assert.IsType<LeaseLostException>(firstError);
            Assert.All(errors, error => Assert.IsType<LeaseLostException>(error));
        }
        else
        {
            Assert.Null(firstError);
            Assert.Equal(42, result);
            Assert.All(errors, error => Assert.True(Assert.IsType<DatabaseException>(error).IsTransient));
        }

        Assert.Equal(0, unexpectedCalls);
        Assert.Equal(2, admissions);
        Assert.Equal(0, completions);
        var task = await TaskAsync(Source, id);
        Assert.Equal("scheduled", task.Text("state"));
        Assert.Equal(2, task.RequiredInteger("current_attempt"));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public async Task ALostReplyClosesAdmissionWithoutReplacingATerminalHandlerError(bool schedule, bool terminal)
    {
        var id = await EnqueueAsync();
        var admissions = 0;
        var reconciliations = 0;
        var errors = new List<Exception?>();
        var effects = new List<int>();
        await using var traced = Intercept.Create(database.CreateDataSourceBuilder(), new Intercept.Callbacks(after: call =>
        {
            if (call.Is(SqlCatalogue.CheckpointPermitV1) && Interlocked.Increment(ref admissions) == 1)
            {
                throw new NpgsqlException("lost reply", new IOException("disconnected"));
            }

            if (call.Is(SqlCatalogue.ExpireOwnedTelemetryV1))
            {
                Interlocked.Increment(ref reconciliations);
            }
        }));
        using var log = new LogRecorder();
        var settings = Settings(log);
        settings.Heartbeat = TimeSpan.FromSeconds(5);
        await using var worker = new Worker(traced.DataSource, settings);
        worker.Handle<int>("translate", async (context, _) =>
        {
            Task<int> Operation(CancellationToken token)
            {
                effects.Add(context.Task.Attempt);
                return Task.FromResult(1);
            }

            var permit = new CheckpointPermit("vendor");
            if (context.Task.Attempt == 1)
            {
                if (schedule)
                {
                    await context.CooldownAsync("vendor", TimeSpan.FromHours(1));
                }

                errors.Add(await Record.ExceptionAsync(() => context.CheckpointAsync("page", null, permit, Operation)));
                errors.Add(await Record.ExceptionAsync(() => context.CheckpointAsync("other", null, permit, Operation)));
                errors.Add(await Record.ExceptionAsync(() => context.ContinueAsNewAsync("next")));
                if (terminal)
                {
                    throw new InvalidOperationException("handler conflict", new ConflictException("checkpoint", "independent"));
                }

                return;
            }

            await context.CheckpointAsync("page", null, permit, Operation);
        });
        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal(3, errors.Count);
        Assert.All(errors, error => Assert.True(Assert.IsType<DatabaseException>(error).IsTransient));
        if (terminal)
        {
            Assert.Empty(effects);
            Assert.Equal(1, admissions);
            var failed = await TaskAsync(Source, id);
            Assert.Equal("failed", failed.Text("state"));
            Assert.Equal(1, failed.RequiredInteger("current_attempt"));
            Assert.Equal(nameof(ConflictException), failed.Json("error")!.Value.GetProperty("name").GetString());
            return;
        }

        if (schedule)
        {
            Assert.Empty(effects);
            Assert.Empty(log.Of(Event));
            Assert.Equal(1, admissions);
            Assert.Equal(1, reconciliations);
            Assert.Equal(0, worker.ActiveAttempts);
            Assert.Equal(1, await ScalarAsync(Source, "SELECT denial_count FROM workhorse.task_permit_suspension WHERE task_id = $1", id));
            var task = await TaskAsync(Source, id);
            Assert.Equal("scheduled", task.Text("state"));
            Assert.Equal(1, task.RequiredInteger("current_attempt"));
            return;
        }

        if ((await TaskAsync(Source, id)).Text("state") != "succeeded")
        {
            await ScalarAsync(Source, "SELECT count(*) FROM workhorse.tick_v1(100, 100)");
            Assert.True(await worker.RunOnceAsync(Token));
        }

        Assert.Equal("succeeded", (await TaskAsync(Source, id)).Text("state"));
        Assert.Equal(2, admissions);
        Assert.Equal([2], effects);
        Assert.Equal("granted", log.Single(Event)["workhorse.operation.status"]);
        Assert.Equal(3m, await ScalarAsync(Source, "SELECT floor(tokens) FROM workhorse.budget_bucket WHERE budget_name = 'vendor'"));
    }

    [Fact]
    public async Task AnOversizedPermittedValueStillEndsTheTask()
    {
        var id = await EnqueueAsync();
        await using var worker = new Worker(Source, Settings(TestLog.Instance));
        worker.Handle<int>("translate", (context, _) => context.CheckpointAsync("page", null, new CheckpointPermit("vendor"), _ => Task.FromResult(new string('x', 1_048_576))));
        Assert.True(await worker.RunOnceAsync(Token));
        var done = await TaskAsync(Source, id);
        Assert.Equal("failed", done.Text("state"));
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
        Assert.Equal(nameof(CheckpointValueSizeLimitException), done.Json("error")!.Value.GetProperty("name").GetString());
    }
}
