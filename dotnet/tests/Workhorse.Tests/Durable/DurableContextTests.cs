using System.Collections.Concurrent;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Npgsql;
using Workhorse.Internal;
using Workhorse.Internal.Database;
using Workhorse.Internal.Durable;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Durable;

/// <summary>
/// The durable context against PostgreSQL: checkpoints, timers, waits, children, task groups,
/// progress, and suspension (ADR 0107, "Durable context" and "Suspension"). Each test drives the
/// worker with <see cref="Worker.RunOnceAsync"/> passes and reads the task state, so no test waits
/// for a fixed time.
/// </summary>
/// <remarks>
/// Each worker pass of these tests runs maintenance, and a maintenance pass skips a routine that
/// another pass holds. This class has a database of its own, so its passes do not make a pass of a
/// parallel class skip a routine (SM-1732).
/// </remarks>
public sealed partial class DurableContextTests(ScratchDatabase database) : IClassFixture<ScratchDatabase>
{
    private readonly string _queue = UniqueQueue("durable");

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private NpgsqlDataSource DataSource => database.DataSource;

    // ---------------------------------------------------------------------------------------------
    // Checkpoints and suspension

    [Fact]
    public async Task SuspendsATaskAndResumesItOnASecondWorkerThatReadsTheCheckpoint()
    {
        var taskId = await EnqueueAsync("prepare-then-wait", null);
        var operations = 0;
        TaskCheckpoint? seen = null;
        var reasons = new ConcurrentQueue<CancelReason?>();
        async Task<object?> Handler(HandlerContext context, object? payload)
        {
            try
            {
                seen = await context.GetCheckpointAsync("prepare");
                var prepared = await context.CheckpointAsync("prepare", _ => Task.FromResult(new Charge(Interlocked.Increment(ref operations))));
                await context.SleepAsync("after-prepare", TimeSpan.FromSeconds(30));
                return new { prepared };
            }
            finally
            {
                reasons.Enqueue(context.CancellationToken.IsCancellationRequested ? context.CancelReason : null);
            }
        }

        await using var first = Worker("dotnet-durable-first");
        first.Handle<object?, object?>("prepare-then-wait", Handler);
        Assert.True(await first.RunOnceAsync(Token));
        var suspended = await TaskAsync(DataSource, taskId);
        Assert.Equal("scheduled", suspended.Text("state"));
        Assert.Null(seen);
        Assert.Equal(0L, await ScalarAsync(DataSource, "SELECT count(*) FROM workhorse.attempt_history WHERE task_id = $1", taskId));
        Assert.Equal(CancelReason.Suspended, Assert.Single(reasons));

        await WakeAsync(taskId);
        await using var second = Worker("dotnet-durable-second");
        second.Handle<object?, object?>("prepare-then-wait", Handler);
        var done = await DriveAsync(second, taskId, "succeeded");
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
        Assert.Equal(1, done.Json("result")!.Value.GetProperty("prepared").GetProperty("operation").GetInt32());
        Assert.Equal(1, operations);
        Assert.NotNull(seen);
        Assert.Equal(first.WorkerId, seen.WorkerId);
        Assert.Equal(1, seen.Value!.Value.GetProperty("operation").GetInt32());
        Assert.Null(seen.InputFingerprint);
    }

    [Fact]
    public async Task ReplaysACheckpointAndANullValueOnTheNextAttempt()
    {
        var taskId = await EnqueueAsync("checkpoint-retry", null, Retrying(2));
        var operations = 0;
        await using var worker = Worker();
        worker.Handle<object?, object?>("checkpoint-retry", async (context, _) =>
        {
            var empty = await context.CheckpointAsync<string?>("empty", _ =>
            {
                Interlocked.Increment(ref operations);
                return Task.FromResult<string?>(null);
            });
            var count = await context.CheckpointAsync("count", _ => Task.FromResult(Interlocked.Increment(ref operations)));
            return context.Task.Attempt == 1 ? throw new InvalidOperationException("the first attempt fails after its checkpoints") : new { empty, count };
        });

        var done = await DriveAsync(worker, taskId, "succeeded");
        Assert.Equal(2, done.RequiredInteger("current_attempt"));
        Assert.Equal("""{"count":2,"empty":null}""", Canonical(done.Json("result")));
        Assert.Equal(2, operations);
    }

    /// <summary>
    /// A worker saves a checkpoint and then loses PostgreSQL, as a crashed process does. Its lease
    /// expires, recovery returns the task to its queue, and another worker replays the checkpoint
    /// without running the operation again.
    /// </summary>
    /// <remarks>
    /// The lease of the first worker is 1 s. On a loaded host, an attempt can lose that lease before
    /// its save, and the worker's maintenance then starts a new attempt. Thus the first worker
    /// crashes in the first run that saves the checkpoint, not in attempt 1, and the test compares
    /// the attempt and the operation count with the values of that run (SM-1793).
    /// </remarks>
    [Fact]
    public async Task ACheckpointWrittenBeforeACrashReplaysAfterAReclaim()
    {
        var direct = new NpgsqlConnectionStringBuilder(DataSource.ConnectionString);
        await using var proxy = new FaultProxy(direct.Host!, direct.Port);
        await using var crashing = database.CreateDataSource(builder =>
        {
            builder.Host = "127.0.0.1";
            builder.Port = proxy.Port;
            // A loaded machine can take seconds to open a connection. After the freeze the proxy
            // refuses connections, so this timeout does not slow the test.
            builder.Timeout = 15;
            builder.CancellationTimeout = 2_000;
        });
        var taskId = await EnqueueAsync("charge", null, Retrying(5));
        var operations = 0;
        var saved = new TaskCompletionSource<(int Attempt, Charge Charge)>(TaskCreationOptions.RunContinuationsAsynchronously);
        var crashed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Func<HandlerContext, object?, Task<object?>> handler = async (context, _) =>
            await context.CheckpointAsync("charge-card", _ => Task.FromResult(new Charge(Interlocked.Increment(ref operations))));
        Func<HandlerContext, object?, Task<object?>> crashingHandler = async (context, _) =>
        {
            var charge = await handler(context, null);
            saved.TrySetResult((context.Task.Attempt, (Charge)charge!));
            // The process is gone: the handler never returns, and nothing renews its lease.
            await crashed.Task;
            return charge;
        };

        var first = new Worker(crashing, Options(_queue, options =>
        {
            options.WorkerName = "dotnet-durable-crashed";
            options.Lease = TimeSpan.FromSeconds(1);
            options.Heartbeat = TimeSpan.FromMilliseconds(250);
            options.PollingOnly = true;
            options.DisableRegistry = true;
            options.ShutdownGrace = TimeSpan.Zero;
        }));
        first.Handle("charge", crashingHandler);
        var running = new RunningWorker(first);
        try
        {
            var (crashedAttempt, crashedCharge) = await saved.Task.WaitAsync(Patience, Token);
            await proxy.FreezeAsync(refuseConnections: true);

            await using var second = Worker("dotnet-durable-survivor");
            second.Handle("charge", handler);
            Row? done = null;
            await EventuallyAsync(
                async () =>
                {
                    await ScalarAsync(DataSource, "SELECT workhorse.recover_expired_v1(100, 0)");
                    await second.RunOnceAsync(Token);
                    done = await TaskAsync(DataSource, taskId);
                    return done.Text("state") == "succeeded";
                },
                "the second worker completes the reclaimed task");
            Assert.Equal(crashedAttempt + 1, done!.RequiredInteger("current_attempt"));
            Assert.Equal(crashedCharge.Operation, done.Json("result")!.Value.GetProperty("operation").GetInt32());
            // The second worker did not run the operation.
            Assert.Equal(crashedCharge.Operation, Volatile.Read(ref operations));
            var checkpoint = await ScalarAsync(DataSource, "SELECT worker_id || ':' || attempt FROM workhorse.task_checkpoint WHERE task_id = $1", taskId);
            Assert.Equal($"{first.WorkerId}:{crashedAttempt}", checkpoint);
        }
        finally
        {
            crashed.TrySetResult();
            proxy.Thaw();
            await running.DisposeAsync();
            await first.DisposeAsync();
        }
    }

    [Fact]
    public async Task ConcurrentCallsWithOneNameShareOneOperation()
    {
        var taskId = await EnqueueAsync("concurrent-checkpoint", null);
        var operations = 0;
        await using var worker = Worker();
        worker.Handle<object?, object?>("concurrent-checkpoint", async (context, _) =>
        {
            var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var proceed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var mine = context.CheckpointAsync("shared", async _ =>
            {
                started.SetResult();
                await proceed.Task;
                return Interlocked.Increment(ref operations);
            });
            await started.Task;
            // The second call starts while the operation of the first runs, and shares it.
            var other = context.CheckpointAsync("shared", _ => Task.FromResult(Interlocked.Increment(ref operations)));
            proceed.SetResult();
            return new[] { await mine, await other };
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("[1,1]", Canonical((await TaskAsync(DataSource, taskId)).Json("result")));
        Assert.Equal(1, operations);
    }

    [Fact]
    public async Task ADifferentCheckpointInputFailsTheTaskWithoutRunningTheOperation()
    {
        var taskId = await EnqueueAsync("checkpoint-input", null, Retrying(3));
        var operations = 0;
        await using var worker = Worker();
        worker.Handle<object?>("checkpoint-input", async (context, _) =>
        {
            // The first two attempts give the same input, and the third another one.
            var cents = context.Task.Attempt < 3 ? 1000 : 900;
            await context.CheckpointAsync(
                "charge-card",
                new CheckpointOptions { Input = new { amountCents = cents } },
                _ => Task.FromResult(new { chargedCents = Interlocked.Increment(ref operations) }));
            throw new InvalidOperationException($"attempt {context.Task.Attempt} fails");
        });

        var failed = await DriveAsync(worker, taskId, "failed");
        Assert.Equal(3, failed.RequiredInteger("current_attempt"));
        Assert.Equal("CheckpointInputConflictException", failed.Json("error")!.Value.GetProperty("name").GetString());
        Assert.Equal(1, operations);
        Assert.Equal(
            Checkpoints.InputFingerprint(new { amountCents = 1000 }),
            await ScalarAsync(DataSource, "SELECT input_fingerprint FROM workhorse.task_checkpoint WHERE task_id = $1", taskId));
    }

    [Fact]
    public async Task AHandlerThatCatchesTheSuspensionStillSuspends()
    {
        var taskId = await EnqueueAsync("swallowing", null);
        Exception? caught = null;
        Exception? refused = null;
        Exception? cooldownRefused = null;
        var logs = new RecordingLoggerFactory();
        await using var worker = Worker(configure: options => options.LoggerFactory = logs);
        worker.Handle<object?, string>("swallowing", async (context, _) =>
        {
            try
            {
                await context.SleepAsync("nap", TimeSpan.FromSeconds(30));
            }
            catch (Exception error)
            {
                caught = error;
            }

            try
            {
                await context.SetProgressAsync(1);
            }
            catch (CancelledException error)
            {
                refused = error;
            }

            cooldownRefused = await Record.ExceptionAsync(() => context.CooldownAsync("vendor", TimeSpan.FromSeconds(1)));
            return "ignored";
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("scheduled", (await TaskAsync(DataSource, taskId)).Text("state"));
        var cancelled = Assert.IsAssignableFrom<OperationCanceledException>(caught);
        Assert.True(cancelled.CancellationToken.IsCancellationRequested);
        Assert.Equal(CancelReason.Suspended, Assert.IsType<CancelledException>(refused).Reason);
        Assert.Equal(CancelReason.Suspended, Assert.IsType<CancelledException>(cooldownRefused).Reason);
        Assert.Equal(0L, await ScalarAsync(DataSource, "SELECT count(*) FROM workhorse.task_progress WHERE task_id = $1", taskId));
        // SM-2016: the warning is the only record that the handler swallowed its suspension.
        var swallowed = Assert.Single(logs.Records, record => record.Event == "workhorse.handler.signal_swallowed");
        Assert.Equal(LogLevel.Warning, swallowed.Level);
        Assert.Equal("suspended", swallowed.Values["workhorse.handler.outcome"]);
        Assert.Equal(taskId, swallowed.Values["workhorse.task.id"]);
        Assert.Equal(worker.WorkerId, swallowed.Values["workhorse.worker.id"]);
    }

    /// <summary>
    /// SM-2013: each failed expiry request while the handler runs logs one warning with the task, the
    /// worker, and the error type. The first expire_owned request fails with lock_not_available, as in
    /// the shared fixture deadline-settles-after-a-failed-expiry-request.
    /// </summary>
    [Fact]
    public async Task AFailedExpiryRequestLogsItsEventWithTheWorkerAndTheErrorType()
    {
        await ScalarAsync(DataSource, """
            DO $setup$ BEGIN
              CREATE SEQUENCE workhorse.test_expiry_calls;
              EXECUTE replace(
                pg_get_functiondef('workhorse.expire_owned_telemetry_v1(uuid,text,bigint)'::regprocedure),
                'FUNCTION workhorse.expire_owned_telemetry_v1(',
                'FUNCTION workhorse.test_original_expire_owned_telemetry_v1(');
              EXECUTE $create$
                CREATE OR REPLACE FUNCTION workhorse.expire_owned_telemetry_v1(
                  p_task_id uuid, p_worker_id text, p_fence_token bigint)
                  RETURNS TABLE (status text, retry_state text) LANGUAGE plpgsql AS $body$
                  BEGIN
                    IF nextval('workhorse.test_expiry_calls') = 1 THEN
                      RAISE EXCEPTION 'injected expiry request failure' USING ERRCODE = '55P03';
                    END IF;
                    RETURN QUERY SELECT * FROM workhorse.test_original_expire_owned_telemetry_v1(
                      p_task_id, p_worker_id, p_fence_token);
                  END $body$
              $create$;
            END $setup$
            """);
        try
        {
            var taskId = await EnqueueAsync("expiring", null, new EnqueueOptions
            {
                MaxAttempts = 1,
                Deadline = DateTimeOffset.UtcNow.AddMilliseconds(300),
            });
            var logs = new RecordingLoggerFactory();
            await using var worker = Worker(configure: options => options.LoggerFactory = logs);
            worker.Handle<object?, string>("expiring", async (context, _) =>
            {
                await Task.Delay(Timeout.Infinite, context.CancellationToken);
                return "not reached";
            });

            Assert.True(await worker.RunOnceAsync(Token));
            var failed = Assert.Single(logs.Records, record => record.Event == "workhorse.worker.expiration_request_failed");
            Assert.Equal(LogLevel.Warning, failed.Level);
            Assert.Equal(taskId, failed.Values["workhorse.task.id"]);
            Assert.Equal(worker.WorkerId, failed.Values["workhorse.worker.id"]);
            Assert.Equal("Workhorse.DatabaseException", failed.Values["error.type"]);
            // SM-2065: the record holds no part of the error text.
            Assert.Null(failed.Exception);
            Assert.DoesNotContain("injected expiry request failure", failed.Message, StringComparison.Ordinal);
            Assert.DoesNotContain(failed.Values.Values, value => value?.ToString()?.Contains("injected expiry request failure", StringComparison.Ordinal) == true);
            Assert.Equal("failed", (await TaskAsync(DataSource, taskId)).Text("state"));
        }
        finally
        {
            await ScalarAsync(DataSource, """
                DO $teardown$ BEGIN
                  EXECUTE replace(
                    pg_get_functiondef('workhorse.test_original_expire_owned_telemetry_v1(uuid,text,bigint)'::regprocedure),
                    'FUNCTION workhorse.test_original_expire_owned_telemetry_v1(',
                    'FUNCTION workhorse.expire_owned_telemetry_v1(');
                  DROP FUNCTION workhorse.test_original_expire_owned_telemetry_v1(uuid,text,bigint);
                  DROP SEQUENCE workhorse.test_expiry_calls;
                END $teardown$
                """);
        }
    }

    /// <summary>
    /// A handler that catches the suspension and returns a result keeps nothing: the worker does not
    /// encode the result, so a result that blocks or throws cannot hold the slot.
    /// </summary>
    [Fact]
    public async Task TheWorkerDoesNotEncodeTheResultOfASuspendedHandler()
    {
        var taskId = await EnqueueAsync("suspended-result", null);
        var enumerated = false;
        IEnumerable<int> Result()
        {
            enumerated = true;
            yield return 1;
        }

        await using var worker = Worker();
        worker.Handle<object?, IEnumerable<int>>("suspended-result", async (context, _) =>
        {
            try
            {
                await context.SleepAsync("nap", TimeSpan.FromSeconds(30));
            }
            catch (OperationCanceledException)
            {
                // The handler keeps the suspension and returns a result.
            }

            return Result();
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("scheduled", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.False(enumerated);
    }

    /// <summary>
    /// The bookkeeping after a durable write cannot change its effect. A logger that throws after
    /// the release still suspends the task with <see cref="CancelReason.Suspended"/>, and a logger
    /// that throws after a checkpoint save does not run the operation again.
    /// </summary>
    [Fact]
    public async Task ALoggerFailureAfterADurableWriteChangesNothing()
    {
        var sleeping = await EnqueueAsync("failing-log-sleep", null);
        var checkpointing = await EnqueueAsync("failing-log-checkpoint", null);
        CancelReason? reason = null;
        var operations = 0;
        await using var worker = Worker(configure: options => options.LoggerFactory = new FailingLoggerFactory("workhorse.task.wait_processed", "workhorse.task.checkpoint_saved"));
        worker.Handle<object?, string>("failing-log-sleep", async (context, _) =>
        {
            try
            {
                await context.SleepAsync("nap", TimeSpan.FromSeconds(30));
            }
            finally
            {
                reason = context.CancelReason;
            }

            return "not reached";
        });
        worker.Handle<object?, int>("failing-log-checkpoint", async (context, _) =>
        {
            try
            {
                await context.CheckpointAsync("charge-card", _ => Task.FromResult(Interlocked.Increment(ref operations)));
            }
            catch (InvalidOperationException)
            {
                // The handler retries the call after the logger failed.
            }

            return await context.CheckpointAsync("charge-card", _ => Task.FromResult(Interlocked.Increment(ref operations)));
        });

        await DriveAsync(worker, checkpointing, "succeeded");
        Assert.Equal("scheduled", (await TaskAsync(DataSource, sleeping)).Text("state"));
        Assert.Equal(CancelReason.Suspended, reason);
        Assert.Equal(1, operations);
    }

    /// <summary>
    /// A cancellation of the handler does not cut a durable write in the middle: the statement takes
    /// the stop-path token, so it runs to its own end, and the handler sees its status (ADR 0107,
    /// "Cancellation and statements"; SM-1447). The test holds the row lock of the task, so the
    /// checkpoint write waits, and the heartbeat reports the lease as busy until the lease window
    /// ends and the worker cancels the token.
    /// </summary>
    [Fact]
    public async Task ACancellationDoesNotCutADurableWriteInTheMiddle()
    {
        var taskId = await EnqueueAsync("held-checkpoint", null);
        var operating = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var proceed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelled = new TaskCompletionSource<CancelReason?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var outcome = new TaskCompletionSource<Exception?>(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var worker = new Worker(DataSource, Options(_queue, options =>
        {
            options.Lease = TimeSpan.FromSeconds(1);
            options.Heartbeat = TimeSpan.FromMilliseconds(200);
            options.PollingOnly = true;
            options.DisableRegistry = true;
            // On a loaded host, the lease can end before the test holds the row lock. The worker's
            // own maintenance then recovers the expired lease, and a second attempt runs this
            // handler again. No maintenance pass runs here, so only the held write ends the attempt
            // (SM-1793).
            options.MaintenanceInterval = TimeSpan.FromHours(1);
        }));
        worker.Handle<object?>("held-checkpoint", async (context, _) =>
        {
            using var registration = context.CancellationToken.Register(() => cancelled.TrySetResult(context.CancelReason));
            try
            {
                await context.CheckpointAsync("charge-card", async _ =>
                {
                    operating.SetResult();
                    await proceed.Task;
                    return "charged";
                });
                outcome.SetResult(null);
            }
            catch (Exception error)
            {
                outcome.SetResult(error);
            }
        });

        await using var running = new RunningWorker(worker);
        await operating.Task.WaitAsync(Patience, Token);
        await using var holder = await DataSource.OpenConnectionAsync(Token);
        await using var transaction = await holder.BeginTransactionAsync(Token);
        await using (var lockRow = new NpgsqlCommand("SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", holder, transaction))
        {
            lockRow.Parameters.Add(new NpgsqlParameter { Value = taskId });
            await lockRow.ExecuteScalarAsync(Token);
        }

        proceed.SetResult();
        await EventuallyAsync(async () => await WaitingWritesAsync() == 1, "the checkpoint write waits for the row lock");
        Assert.Equal(CancelReason.LeaseLost, await cancelled.Task.WaitAsync(Patience, Token));
        // The cancellation sent no cancel request for the statement: it still waits for the lock.
        Assert.Equal(1L, await WaitingWritesAsync());
        Assert.False(outcome.Task.IsCompleted);

        await transaction.RollbackAsync(Token);
        // The statement ends on its own and returns its status. PostgreSQL saves the checkpoint when
        // its lease has not expired yet, and fences the write when it has: the local lease window
        // ends a little before the expiry that PostgreSQL holds. A cut statement would throw a
        // database or cancellation exception instead.
        var error = await outcome.Task.WaitAsync(Patience, Token);
        Assert.True(error is null or LeaseLostException, $"the write ended with {error}");
        await running.StopAsync();
    }

    private async Task<long> WaitingWritesAsync() =>
        (long)(await ScalarAsync(
            DataSource,
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%save_checkpoint_v3%'"))!;

    [Fact]
    public async Task AnInvalidNameThrowsBeforeAnyStatement()
    {
        var taskId = await EnqueueAsync("invalid-names", null);
        var thrown = 0;
        await using var worker = Worker();
        worker.Handle<object?>("invalid-names", async (context, _) =>
        {
            var tooLong = new string('x', 201);
            Func<Task>[] calls =
            [
                () => context.CheckpointAsync(string.Empty, _ => Task.FromResult(1)),
                () => context.CheckpointAsync(tooLong, _ => Task.FromResult(1)),
                () => context.SleepAsync(string.Empty, TimeSpan.FromSeconds(1)),
                () => context.SleepAsync("nap", TimeSpan.Zero),
                () => context.SleepUntilAsync("nap", DateTimeOffset.UtcNow.AddDays(366)),
                () => context.WaitForSignalAsync<object?>(" padded", null),
                () => context.WaitForSignalAsync<object?>("approved", TimeSpan.FromDays(8)),
                () => context.ReceiveSignalAsync<object?>(" padded", "first", null),
                () => context.ReceiveSignalAsync<object?>("updates", " padded", null),
                () => context.ReceiveSignalAsync<object?>("updates", tooLong, null),
                () => context.ReceiveSignalAsync<object?>("updates", "first", TimeSpan.Zero),
                () => context.WaitForHumanAsync<object?, object?>("review ", null, null),
                () => context.RunChildAsync<object?, object?>(string.Empty, "child", null, new EnqueueOptions()),
                () => context.RunChildInAsync<object?, object?>(string.Empty, "one", "child", null, new EnqueueOptions()),
                () => context.RunChildrenInAsync(tooLong, [new ChildRequest { Name = "one", TaskType = "child" }]),
                () => context.RunChildrenInAsync("empty", []),
                () => context.RunChildrenAllInAsync("empty", []),
                () => context.RunChildrenInAsync("\0", [new ChildRequest { Name = "one", TaskType = "child" }]),
                () => context.RunChildrenAllInAsync("\ud800", [new ChildRequest { Name = "one", TaskType = "child" }]),
                () => context.RunChildrenAsync(
                [
                    new ChildRequest { Name = "same", TaskType = "child" },
                    new ChildRequest { Name = "same", TaskType = "child" },
                ]),
            ];
            foreach (var call in calls)
            {
                try
                {
                    await call();
                }
                catch (ArgumentException)
                {
                    thrown++;
                }
            }
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal(20, thrown);
        Assert.Equal("succeeded", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.Equal(0L, await ScalarAsync(DataSource, "SELECT count(*) FROM workhorse.task_wait WHERE task_id = $1", taskId));
    }

    [Fact]
    public async Task AHumanWaitContextIsMeasuredAsJsonbTextBeforeItsStatement()
    {
        // Compact JSON writes 30,000 zeros in 60,001 bytes. PostgreSQL's jsonb text puts a space
        // after each comma, so it writes the same array in 90,000 bytes, which is above the limit.
        var zeros = new int[30_000];
        Assert.True(JsonSerializer.Serialize(zeros).Length < 65_536);
        var taskId = await EnqueueAsync("oversized-human-context", null);
        string? message = null;
        await using var worker = Worker();
        worker.Handle<object?>("oversized-human-context", async (context, _) =>
        {
            var error = await Assert.ThrowsAsync<ArgumentException>(
                () => context.WaitForHumanAsync<int[], object?>("review", zeros, null));
            message = error.Message;
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.StartsWith("human wait context must be at most 65536 bytes of JSON", message, StringComparison.Ordinal);
        Assert.Equal("succeeded", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.Equal(0L, await ScalarAsync(DataSource, "SELECT count(*) FROM workhorse.task_human_wait WHERE task_id = $1", taskId));
    }

    // ---------------------------------------------------------------------------------------------
    // Durable timers

    [Fact]
    public async Task ATimerThatElapsedReturnsAtOnce()
    {
        var taskId = await EnqueueAsync("past-timer", null);
        await using var worker = Worker();
        worker.Handle<object?, string>("past-timer", async (context, _) =>
        {
            await context.SleepUntilAsync("past", DateTimeOffset.UtcNow.AddSeconds(-1));
            return "woke";
        });

        Assert.True(await worker.RunOnceAsync(Token));
        var done = await TaskAsync(DataSource, taskId);
        Assert.Equal("succeeded", done.Text("state"));
        Assert.Equal("woke", done.Json("result")!.Value.GetString());
    }

    [Fact]
    public async Task AnAbsoluteTimerSuspendsUntilItsTimeAndThenReturns()
    {
        var taskId = await EnqueueAsync("future-timer", null);
        var wakeAt = DateTimeOffset.UtcNow.AddSeconds(60);
        var runs = 0;
        await using var worker = Worker();
        worker.Handle<object?, int>("future-timer", async (context, _) =>
        {
            Interlocked.Increment(ref runs);
            await context.SleepUntilAsync("later", wakeAt);
            return runs;
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("scheduled", (await TaskAsync(DataSource, taskId)).Text("state"));
        await WakeAsync(taskId);
        Assert.Equal(2, (await DriveAsync(worker, taskId, "succeeded")).Json("result")!.Value.GetInt32());
    }

    // ---------------------------------------------------------------------------------------------
    // Signal and human-decision waits

    [Fact]
    public async Task ASignalWaitSuspendsAndReturnsTheDeliveredPayload()
    {
        var taskId = await EnqueueAsync("await-signal", null);
        await using var worker = Worker();
        worker.Handle<object?, object?>("await-signal", async (context, _) =>
            new { signal = await context.WaitForSignalAsync<Approval>("approved", TimeSpan.FromHours(1)) });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.NotEqual("succeeded", (await TaskAsync(DataSource, taskId)).Text("state"));
        await new Queue(DataSource).SendSignalAsync(taskId, "approved", new Approval("ops"), "signal-1", "test", Token);
        var done = await DriveAsync(worker, taskId, "succeeded");
        Assert.Equal("""{"signal":{"by":"ops"}}""", Canonical(done.Json("result")));
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
    }

    [Fact]
    public async Task AnInboxReceiveReplaysWithinAndAcrossHandlerRuns()
    {
        var queue = new Queue(DataSource);
        var taskId = await EnqueueAsync("inbox", null, new EnqueueOptions { HandlerVersion = "inbox-v1" });
        Assert.Equal(InboxSignalStatus.Accepted, await queue.SendInboxSignalAsync(taskId, "updates", "one", "send-1", "ops", "inbox-v1", Token));
        await using var worker = Worker();
        worker.HandleVersioned<object?, string[]>("inbox", "inbox-v1", async (context, _) =>
        {
            var first = await context.ReceiveSignalAsync<string>("updates", "first", null);
            var replay = await context.ReceiveSignalAsync<string>("updates", "first", TimeSpan.FromHours(1));
            await Assert.ThrowsAsync<ConflictException>(() => context.ReceiveSignalAsync<string>("other", "first", null));
            var second = await context.ReceiveSignalAsync<string>("updates", "second", TimeSpan.FromHours(1));
            return [first, replay, second];
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("scheduled", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.Equal(InboxSignalStatus.Accepted, await queue.SendInboxSignalAsync(taskId, "updates", "two", "send-2", "ops", "inbox-v1", Token));
        var done = await DriveAsync(worker, taskId, "succeeded");
        Assert.Equal("""["one","one","two"]""", Canonical(done.Json("result")));
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
    }

    [Fact]
    public async Task AHumanWaitSuspendsAndReturnsTheRecordedDecision()
    {
        var taskId = await EnqueueAsync("await-human", null);
        await using var worker = Worker();
        worker.Handle<object?, JsonElement>("await-human", (context, _) =>
            context.WaitForHumanAsync<object, JsonElement>("review", new { z = 1, a = "refund" }, TimeSpan.FromHours(1)));

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.NotEqual("succeeded", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.Equal(
            """{"a":"refund","z":1}""",
            Canonical(Json(await ScalarAsync(DataSource, "SELECT context::text FROM workhorse.task_human_wait WHERE task_id = $1", taskId))));
        await new Queue(DataSource).CompleteHumanWaitAsync(taskId, "review", new { approved = true }, "decision-1", "reviewer", Token);
        Assert.Equal("""{"approved":true}""", Canonical((await DriveAsync(worker, taskId, "succeeded")).Json("result")));
    }

    // ---------------------------------------------------------------------------------------------
    // Linked children

    /// <summary>The worker has one slot, so the child runs only because the suspended parent released it.</summary>
    [Fact]
    public async Task RunChildCreatesTheChildAndReturnsItsResult()
    {
        var parentId = await EnqueueAsync("parent", new Amount(7));
        var parentRuns = 0;
        await using var worker = Worker(configure: options => options.Concurrency = 1);
        worker.Handle<Amount, object?>("parent", async (context, payload) =>
        {
            Interlocked.Increment(ref parentRuns);
            return new { child = await context.RunChildAsync<Amount, Amount>("double", "double", payload, new EnqueueOptions { CancelWithParent = true }) };
        });
        worker.Handle<Amount, Amount>("double", (_, payload) => Task.FromResult(new Amount(payload.Value * 2)));

        var done = await DriveAsync(worker, parentId, "succeeded");
        Assert.Equal("""{"child":{"value":14}}""", Canonical(done.Json("result")));
        Assert.Equal(2, parentRuns);
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
        Assert.Equal(
            1L,
            await ScalarAsync(
                DataSource,
                "SELECT count(*) FROM workhorse.task_child edge JOIN workhorse.task child ON child.id = edge.child_task_id WHERE edge.parent_task_id = $1 AND child.queue_name = $2 AND edge.request_fingerprint->'cancelWithParent' = 'true'::jsonb",
                parentId,
                _queue));
    }

    [Fact]
    public async Task RunChildrenReturnsEachOutcomeByName()
    {
        var parentId = await EnqueueAsync("fan-out", null);
        await using var worker = Worker();
        worker.Handle<object?, object?>("fan-out", async (context, _) =>
        {
            var outcomes = await context.RunChildrenAsync(
            [
                new ChildRequest { Name = "good", TaskType = "child-ok", Payload = 1 },
                new ChildRequest { Name = "bad", TaskType = "child-fails", Payload = 2, Options = new EnqueueOptions { MaxAttempts = 1 } },
            ]);
            return new
            {
                good = outcomes["good"].Status.ToString(),
                goodResult = outcomes["good"].Result,
                bad = outcomes["bad"].Status.ToString(),
                badError = outcomes["bad"].Error!.Value.GetProperty("name").GetString(),
            };
        });
        worker.Handle<int, int>("child-ok", (_, payload) => Task.FromResult(payload * 10));
        worker.Handle<int, int>("child-fails", (_, _) => throw new InvalidOperationException("child fails"));

        var done = await DriveAsync(worker, parentId, "succeeded");
        Assert.Equal(
            """{"bad":"Failed","badError":"InvalidOperationException","good":"Succeeded","goodResult":10}""",
            Canonical(done.Json("result")));
    }

    [Fact]
    public async Task RunChildrenAllReturnsEachResultByName()
    {
        var parentId = await EnqueueAsync("fan-out-all", null);
        await using var worker = Worker();
        worker.Handle<object?, IReadOnlyDictionary<string, JsonElement>>("fan-out-all", (context, _) =>
            context.RunChildrenAllAsync(
            [
                new ChildRequest { Name = "one", TaskType = "child-ok", Payload = 1, Options = new EnqueueOptions { CancelWithParent = true } },
                new ChildRequest { Name = "two", TaskType = "child-ok", Payload = 2 },
            ]));
        worker.Handle<int, int>("child-ok", (_, payload) => Task.FromResult(payload * 10));

        Assert.Equal("""{"one":10,"two":20}""", Canonical((await DriveAsync(worker, parentId, "succeeded")).Json("result")));
        Assert.Equal(
            2L,
            await ScalarAsync(
                DataSource,
                """
                SELECT count(*) FROM workhorse.task_child WHERE parent_task_id = $1
                  AND ((child_name = 'one' AND request_fingerprint->'cancelWithParent' = 'true'::jsonb)
                    OR (child_name = 'two' AND request_fingerprint->'cancelWithParent' IS NULL))
                """,
                parentId));
    }

    [Fact]
    public async Task ChangingOnlyCancelWithParentConflictsOnReplay()
    {
        var parentId = await EnqueueAsync("parent", null);
        var runs = 0;
        await using var worker = Worker();
        worker.Handle<object?, IReadOnlyDictionary<string, ChildOutcome>>("parent", (context, _) =>
        {
            var options = new EnqueueOptions { CancelWithParent = Interlocked.Increment(ref runs) > 1 };
            return context.RunChildrenAsync([new ChildRequest { Name = "one", TaskType = "child", Payload = 1, Options = options }]);
        });
        worker.Handle<int, int>("child", (_, payload) => Task.FromResult(payload));

        var after = await DriveAsync(worker, parentId, "failed");
        Assert.Equal("ConflictException", after.Json("error")!.Value.GetProperty("name").GetString());
        Assert.Equal(1, after.RequiredInteger("current_attempt"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ANamedJoinWithoutAParentVersionFailsBeforeCreatingChildren(bool set)
    {
        var parentId = await EnqueueAsync("parent", null, new EnqueueOptions { MaxAttempts = 5 });
        var options = new EnqueueOptions { HandlerVersion = "calculate-green" };
        await using var worker = Worker();
        worker.HandleVersioned<object?>("parent", "parent-blue", async (context, _) =>
        {
            if (set)
            {
                await context.RunChildrenInAsync("first", [new ChildRequest { Name = "calculate", TaskType = "tool", Payload = 1, Options = options }]);
            }
            else
            {
                await context.RunChildInAsync<int, object?>("first", "calculate", "tool", 1, options);
            }
        });

        Assert.True(await worker.RunOnceAsync(Token));
        var failed = await TaskAsync(DataSource, parentId);
        Assert.Equal("failed", failed.Text("state"));
        Assert.Equal(1, failed.RequiredInteger("current_attempt"));
        Assert.Equal("ConflictException", failed.Json("error")!.Value.GetProperty("name").GetString());
        Assert.Equal(0L, await ScalarAsync(DataSource, "SELECT count(*) FROM workhorse.task_child WHERE parent_task_id = $1", parentId));
        Assert.Equal(1L, await ScalarAsync(DataSource, "SELECT count(*) FROM workhorse.task WHERE queue_name = $1", _queue));
    }

    private static EnqueueOptions NamedJoinOptions(int cost, string? version = null, bool cancelWithParent = false) =>
        new() { Budget = "named-join-budget", BudgetCost = cost, HandlerVersion = version, CancelWithParent = cancelWithParent };

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ChangingOnlyCancelWithParentConflictsOnNamedReplay(bool set)
    {
        var parentId = await EnqueueAsync("parent", null, new EnqueueOptions { HandlerVersion = "parent-blue" });
        var runs = 0;
        await using var worker = Worker();
        worker.HandleVersioned<object?>("parent", "parent-blue", async (context, _) =>
        {
            var options = NamedJoinOptions(2, "calculate-green", Interlocked.Increment(ref runs) > 1);
            if (set)
            {
                await context.RunChildrenInAsync("first", [new ChildRequest { Name = "calculate", TaskType = "tool", Payload = 1, Options = options }]);
            }
            else
            {
                await context.RunChildInAsync<int, int>("first", "calculate", "tool", 1, options);
            }
        });
        worker.HandleVersioned<int, int>("tool", "calculate-green", (_, payload) => Task.FromResult(payload));

        var failed = await DriveAsync(worker, parentId, "failed");
        Assert.Equal(2, runs);
        Assert.Equal("ConflictException", failed.Json("error")!.Value.GetProperty("name").GetString());
        Assert.Equal(1, failed.RequiredInteger("current_attempt"));
    }

    [Fact]
    public async Task NamedJoinsReplayTheContractAndCostOfEachChildWithTheSameName()
    {
        var parentId = await EnqueueAsync("parent", null, new EnqueueOptions { HandlerVersion = "parent-blue" });
        var queue = new Queue(DataSource);
        var versions = new Dictionary<string, TaskContractVersion>
        {
            ["v1"] = new(),
            ["v2"] = new() { PayloadSchema = Json("""{"type":"integer"}""") },
            ["v3"] = new() { PayloadSchema = Json("""{"type":"integer","minimum":2}""") },
            ["v4"] = new() { PayloadSchema = Json("""{"type":"integer","minimum":4}""") },
        };
        Task SetVersionAsync(string version) => queue.SyncContractsAsync(new Dictionary<string, TaskTypeContracts>
        {
            ["tool"] = new() { CurrentVersion = version, Versions = versions },
        }, Token);
        await SetVersionAsync("v1");
        await using var worker = Worker();
        worker.HandleVersioned<object?, object?>("parent", "parent-blue", async (context, _) =>
        {
            var first = await context.RunChildInAsync<int, string>(string.Concat(Enumerable.Repeat("\U0001f40e", 200)), "calculate", "tool", 1, NamedJoinOptions(2, "calculate-green", cancelWithParent: true));
            var second = await context.RunChildrenInAsync(" ", [new ChildRequest { Name = "calculate", TaskType = "tool", Payload = 2, Options = NamedJoinOptions(3) }]);
            var third = await context.RunChildrenAllInAsync("third", [new ChildRequest { Name = "calculate", TaskType = "tool", Payload = 3, Options = NamedJoinOptions(4, "calculate-green", cancelWithParent: true) }]);
            return new object?[] { first, second["calculate"].Result, third["calculate"] };
        });
        worker.HandleVersioned<int, string?>("tool", "calculate-green", async (context, payload) =>
        {
            await SetVersionAsync($"v{payload + 1}");
            return context.Task.ContractVersion;
        });

        var done = await DriveAsync(worker, parentId, "succeeded");
        Assert.Equal("""["v1","v2","v3"]""", Canonical(done.Json("result")));
        Assert.Equal(1, done.RequiredInteger("current_attempt"));
        Assert.Equal(
            3L,
            await ScalarAsync(
                DataSource,
                """
                SELECT count(*) FROM workhorse.task_child edge JOIN workhorse.task child
                ON child.id = edge.child_task_id WHERE edge.parent_task_id = $1
                AND child.budget_name = 'named-join-budget'
                AND edge.member_name = 'calculate'
                AND edge.request_fingerprint->'budgetCost' = to_jsonb(child.budget_cost)
                AND CASE WHEN child.contract_version = 'v2' THEN child.handler_version IS NULL
                    AND NOT jsonb_exists(edge.request_fingerprint, 'handlerVersion')
                    AND NOT edge.cancel_with_parent
                    AND NOT jsonb_exists(edge.request_fingerprint, 'cancelWithParent')
                    ELSE child.handler_version = 'calculate-green'
                    AND edge.cancel_with_parent
                    AND edge.request_fingerprint->'cancelWithParent' = 'true'::jsonb
                    AND edge.request_fingerprint->>'handlerVersion' = 'calculate-green' END
                AND (child.contract_version, child.budget_cost) IN (('v1', 2), ('v2', 3), ('v3', 4))
                """,
                parentId));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task OverlappingNamedJoinsWithoutABudgetShareOnlyTheDefaultPolicy(bool set)
    {
        var parentId = await EnqueueAsync("parent", null, new EnqueueOptions { HandlerVersion = "parent-blue" });
        var calls = new List<Task>();
        Exception? conflict = null;
        await using var worker = Worker();
        worker.HandleVersioned<object?>("parent", "parent-blue", async (context, _) =>
        {
            Task Run(EnqueueOptions? options = null)
            {
                if (!set)
                {
                    return context.RunChildInAsync<object?, int>("first", "calculate", "tool", null, options ?? new());
                }

                var child = new ChildRequest { Name = "calculate", TaskType = "tool" };
                return context.RunChildrenInAsync("first", [options is null ? child : child with { Options = options }]);
            }

            await using var holder = await DataSource.OpenConnectionAsync(Token);
            await using var transaction = await holder.BeginTransactionAsync(Token);
            await using var lockRow = new NpgsqlCommand("SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", holder, transaction);
            lockRow.Parameters.Add(new NpgsqlParameter { Value = parentId });
            await lockRow.ExecuteScalarAsync(Token);
            calls.Add(Run());
            calls.Add(Run(new()));
            calls.Add(Run(new() { Budget = "", CancelWithParent = false }));
            conflict = await Record.ExceptionAsync(() => Run(new() { CancelWithParent = true }).WaitAsync(Patience, Token));
            await transaction.RollbackAsync(Token);
            await calls[0];
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.IsType<ConflictException>(conflict);
        var first = await Assert.ThrowsAsync<SuspensionException>(() => calls[0]);
        Assert.Same(first, await Record.ExceptionAsync(() => calls[1]));
        Assert.Same(first, await Record.ExceptionAsync(() => calls[2]));
    }

    [Fact]
    public async Task OverlappingNamedJoinsShareOnlyTheSameRequestAndReportTheParentResultLimit()
    {
        await new Queue(DataSource).SyncContractsAsync(new Dictionary<string, TaskTypeContracts>
        {
            ["parent"] = new()
            {
                CurrentVersion = "v1",
                Versions = new Dictionary<string, TaskContractVersion> { ["v1"] = new() { MaxResultBytes = 8 } },
            },
        }, Token);
        var parentId = await EnqueueAsync("parent", null, new EnqueueOptions { MaxAttempts = 5, HandlerVersion = "parent-blue" });
        await using var worker = Worker();
        worker.HandleVersioned<object?, string>("parent", "parent-blue", async (context, _) =>
        {
            Task<string> Run(string join, int cost = 2, string? version = null) => context.RunChildInAsync<object?, string>(join, "calculate", "tool", null, NamedJoinOptions(cost, version));
            await using var holder = await DataSource.OpenConnectionAsync(Token);
            await using var transaction = await holder.BeginTransactionAsync(Token);
            await using var lockRow = new NpgsqlCommand("SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", holder, transaction);
            lockRow.Parameters.Add(new NpgsqlParameter { Value = parentId });
            await lockRow.ExecuteScalarAsync(Token);
            var first = Run("first");
            var same = Run("first");
            await Assert.ThrowsAsync<ConflictException>(() => Run("first", 3).WaitAsync(Patience, Token));
            await Assert.ThrowsAsync<ConflictException>(() => Run("first", version: "calculate-green").WaitAsync(Patience, Token));
            await Assert.ThrowsAsync<ConflictException>(() => Run("other").WaitAsync(Patience, Token));
            await Assert.ThrowsAsync<ConflictException>(() => context.RunChildrenInAsync("first",
                [new ChildRequest { Name = "calculate", TaskType = "tool", Options = NamedJoinOptions(2) }]).WaitAsync(Patience, Token));
            await transaction.RollbackAsync(Token);
            try
            {
                return await first;
            }
            catch (Exception error)
            {
                Assert.Same(error, await Record.ExceptionAsync(() => same));
                if (error is ChildResultLimitExceededException limit)
                {
                    Assert.Equal(9, limit.ResultBytes);
                    Assert.Equal(8, limit.LimitBytes);
                }

                throw;
            }
        });
        worker.Handle<object?, string>("tool", (_, _) => Task.FromResult("1234567"));
        var failed = await DriveAsync(worker, parentId, "failed");
        Assert.Equal(1, failed.RequiredInteger("current_attempt"));
        Assert.Equal("ChildResultLimitExceededException", failed.Json("error")!.Value.GetProperty("name").GetString());
    }

    // ---------------------------------------------------------------------------------------------
    // Task groups

    // A handler replays the same child calls on each attempt, so each child limit refusal ends the
    // task with no retry (SM-2025).
    [Theory]
    [InlineData("second-set", "failed", 1, "LimitExceededException")]
    [InlineData("second-single", "failed", 1, "LimitExceededException")]
    [InlineData("large-set", "failed", 1, "LimitExceededException")]
    [InlineData("changed-set", "failed", 1, "ConflictException")]
    public async Task ChildLimitRefusalsAndAChangedSet(string shape, string state, int attempt, string name)
    {
        var parentId = await EnqueueAsync("agent-loop", null, new EnqueueOptions { MaxAttempts = 5 });
        var tools = UniqueQueue("tools");
        var options = new EnqueueOptions { Queue = tools };
        var value = 1;
        await using var parent = Worker();
        parent.Handle<object?, object?>("agent-loop", async (context, _) =>
        {
            switch (shape)
            {
                case "large-set":
                    await context.RunChildrenAsync([.. Enumerable.Range(0, 101).Select(index => new ChildRequest { Name = $"t{index}", TaskType = "tool", Payload = 1, Options = options })]);
                    break;
                case "second-single":
                    await context.RunChildAsync<int, int>("research", "tool", 1, options);
                    await context.RunChildAsync<int, int>("calculate", "tool", 2, options);
                    break;
                default:
                    await context.RunChildrenAsync([new ChildRequest { Name = "research", TaskType = "tool", Payload = value, Options = options }]);
                    if (shape == "second-set")
                    {
                        await context.RunChildrenAsync([new ChildRequest { Name = "calculate", TaskType = "tool", Payload = 2, Options = options }]);
                    }

                    break;
            }

            return null;
        });
        await using var toolWorker = new Worker(DataSource, Options(tools, configure =>
        {
            configure.WorkerName = "dotnet-tool-worker";
            configure.PollingOnly = true;
            configure.PollInterval = TimeSpan.FromMilliseconds(10);
            configure.DisableRegistry = true;
        }));
        toolWorker.Handle<int, int>("tool", (_, payload) => Task.FromResult(payload));

        Assert.True(await parent.RunOnceAsync(Token));
        if (shape != "large-set")
        {
            Assert.True(await toolWorker.RunOnceAsync(Token));
            if (shape == "changed-set")
            {
                value = 2;
            }

            Assert.True(await parent.RunOnceAsync(Token));
        }

        var row = await TaskAsync(DataSource, parentId);
        Assert.Equal(state, row.Text("state"));
        Assert.Equal(attempt, row.RequiredInteger("current_attempt"));
        Assert.Equal(name, row.Json("error")!.Value.GetProperty("name").GetString());
    }

    // The SDK cuts an absolute target to whole milliseconds by its ticks before it binds it, so a
    // target of .1239996 s sends .123 on both sides of the year 2000. schedule_wait_v2 compares at
    // milliseconds, as TypeScript, Ruby, and the JVM send.
    [Fact]
    public async Task SleepUntilSendsTheTargetCutToMilliseconds()
    {
        var taskId = await EnqueueAsync("precision", null);
        await using var worker = Worker();
        worker.Handle<object?, object?>("precision", async (context, _) =>
        {
            await context.SleepUntilAsync("after-2000", new DateTimeOffset(2026, 1, 1, 12, 0, 0, TimeSpan.Zero).AddTicks(1_239_996));
            await context.SleepUntilAsync("before-2000", new DateTimeOffset(1999, 12, 31, 23, 59, 59, TimeSpan.Zero).AddTicks(1_239_996));
            return null;
        });
        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal(
            "after-2000=00.123000,before-2000=59.123000",
            await ScalarAsync(
                DataSource,
                "SELECT string_agg(wait_name || '=' || to_char(requested_wake_at AT TIME ZONE 'UTC', 'SS.US'), ',' ORDER BY wait_name) FROM workhorse.task_wait WHERE task_id = $1",
                taskId));
    }

    [Fact]
    public async Task ACallbackThatFailedToEnqueueHasAFailure()
    {
        var lost = UniqueQueue("lost-callbacks");
        var members = UniqueQueue("lost-members");
        var groupId = (Guid)(await ScalarAsync(
            DataSource,
            "SELECT DISTINCT group_id FROM workhorse.create_task_group_v1($1::text::jsonb, $2::text::jsonb, true)",
            JsonSerializer.Serialize(new { onFinish = new { queue = lost, type = "done", payload = new { }, concurrencyKey = "tenant-7" } }),
            JsonSerializer.Serialize(new[] { new { queue = members, type = "work", payload = new { } } })))!;
        await ScalarAsync(DataSource, "SELECT workhorse.set_queue_tier_v1($1, 'fast', 'dotnet-test', 'test')", lost);
        await ScalarAsync(
            DataSource,
            "SELECT workhorse.complete_v1(task_id, 'dotnet-member-worker', fence_token, 'null'::jsonb) FROM workhorse.claim_v1($1, 'dotnet-member-worker', 30000)",
            members);
        var occurredAt = (DateTime)(await ScalarAsync(
            DataSource,
            "SELECT occurred_at FROM workhorse.task_group_event WHERE group_id = $1 AND event_type = 'callback_failed'",
            groupId))!;

        var group = await new Queue(DataSource).GetTaskGroupAsync(groupId, Token);
        var callback = Assert.Single(group!.Callbacks);
        Assert.Null(callback.TaskId);
        Assert.NotNull(callback.Failure);
        Assert.Equal("P1007", callback.Failure.Code);
        Assert.Equal($"fast-tier queue {lost} does not support concurrency keys", callback.Failure.Message);
        Assert.Equal(new DateTimeOffset(DateTime.SpecifyKind(occurredAt, DateTimeKind.Utc)), callback.Failure.FailedAt);
    }

    [Fact]
    public async Task AMemberTaskReadsItsGroupAndAddsATaskToIt()
    {
        var queue = new Queue(DataSource);
        var block = await queue.TaskGroupAsync(
            new TaskGroupCallbacks { Name = "member group" }, builder => builder.Add("member", null, new EnqueueOptions { Queue = _queue }), Token);
        var memberId = block.Tasks[0].TaskId;
        TaskGroupLink? link = null;
        Guid? added = null;
        await using var worker = Worker();
        worker.Handle<object?>("member", async (context, _) =>
        {
            link = await context.TaskGroup.GetAsync();
            if (context.Task.Id == memberId)
            {
                added = (await context.TaskGroup.AddAsync([new EnqueueRequest { TaskType = "member" }]))[0].TaskId;
            }
        });

        await DriveAsync(worker, memberId, "succeeded");
        Assert.NotNull(link);
        Assert.Equal(TaskGroupRole.Member, link.Role);
        Assert.Null(link.Callback);
        Assert.Equal(block.Group.Id, link.Group.Id);
        Assert.Equal("member group", link.Group.Name);
        Assert.NotNull(added);
        Assert.Equal(_queue, (await TaskAsync(DataSource, added.Value)).Text("queue_name"));
        await DriveAsync(worker, added.Value, "succeeded");
        Assert.Equal(2, (await queue.ListTaskGroupMembersAsync(block.Group.Id, Token)).Members.Count);
    }

    [Fact]
    public async Task ATaskWithNoGroupReadsNoneAndCannotAdd()
    {
        var taskId = await EnqueueAsync("ungrouped", null);
        TaskGroupLink? link = null;
        Exception? refused = null;
        await using var worker = Worker();
        worker.Handle<object?>("ungrouped", async (context, _) =>
        {
            link = await context.TaskGroup.GetAsync();
            try
            {
                await context.TaskGroup.AddAsync([new EnqueueRequest { TaskType = "ungrouped" }]);
            }
            catch (ArgumentException error)
            {
                refused = error;
            }
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("succeeded", (await TaskAsync(DataSource, taskId)).Text("state"));
        Assert.Null(link);
        Assert.IsType<ArgumentException>(refused);
    }

    // ---------------------------------------------------------------------------------------------
    // Progress

    [Fact]
    public async Task SetProgressStoresTheLatestValueAndANewAttemptReadsIt()
    {
        var taskId = await EnqueueAsync("progress", null, Retrying(2));
        var reads = new ConcurrentQueue<string>();
        TaskProgress? written = null;
        TaskProgress? readBack = null;
        await using var worker = Worker();
        worker.Handle<object?, long>("progress", async (context, _) =>
        {
            reads.Enqueue(Canonical((await context.GetProgressAsync())?.Value));
            if (context.Task.Attempt == 1)
            {
                // The handler records the values, and the test asserts them after the run, because
                // the worker treats any exception of this attempt as the expected failure.
                written = await context.SetProgressAsync(new { done = 1 });
                readBack = await context.GetProgressAsync();
                throw new InvalidOperationException("retry");
            }

            return (await context.GetProgressAsync())!.Revision;
        });

        var done = await DriveAsync(worker, taskId, "succeeded");
        Assert.NotNull(written);
        Assert.Equal("""{"done":1}""", Canonical(written.Value));
        Assert.Equal(written, readBack);
        Assert.Equal(["null", """{"done":1}"""], reads);
        Assert.Equal(written.Revision, done.Json("result")!.Value.GetInt64());
    }

    [Fact]
    public async Task ContinueAsNewStopsTheHandler()
    {
        await ScalarAsync(DataSource, """
            SELECT count(*) FROM workhorse.sync_budgets_v1('test', '[
              {"name":"vendor","rate":{"limit":1,"intervalMs":86400000,"burst":1}}]')
            """);
        var taskId = await EnqueueAsync("report", null);
        await using var worker = Worker();
        worker.Handle<object?>("report", async (context, payload) =>
        {
            if (payload is not null)
            {
                return;
            }
            await context.CheckpointAsync("page", null, new CheckpointPermit("vendor"), async _ =>
            {
                await Assert.ThrowsAsync<InvalidOperationException>(() => context.ContinueAsNewAsync("early"));
                return "saved";
            });
            await context.ContinueAsNewAsync("next");
            Assert.Fail("Continuation must stop the handler");
        });

        await DriveAsync(worker, taskId, "succeeded");
        Assert.Equal("next", await ScalarAsync(DataSource, "SELECT payload #>> '{}' FROM workhorse.task JOIN workhorse.task_continuation ON id = successor_task_id"));
    }

    [Fact]
    public async Task ContinueAsNewReportsSuccessAfterSwallowedExit()
    {
        var taskId = await EnqueueAsync("report", null);
        var logs = new RecordingLoggerFactory();
        await using var worker = Worker(configure: options => options.LoggerFactory = logs);
        worker.Handle<object?, string>("report", async (context, payload) =>
        {
            if (payload is not null)
            {
                return "done";
            }
            await Record.ExceptionAsync(() => context.ContinueAsNewAsync("next"));
            return "ignored";
        });
        Assert.True(await worker.RunOnceAsync(Token));
        var source = logs.Records.Where(record => record.Values.TryGetValue("workhorse.task.id", out var id) && Equals(id, taskId)).ToList();
        foreach (var name in new[] { "workhorse.handler.signal_swallowed", "workhorse.task.execution_finished" })
        {
            var entry = Assert.Single(source, record => record.Event == name);
            Assert.Equal("succeeded", entry.Values["workhorse.handler.outcome"]);
            Assert.Equal(taskId, entry.Values["workhorse.task.id"]);
        }
        Assert.DoesNotContain(source, record => record.Event == "workhorse.task.completed");
    }

    [Fact]
    public async Task ContinueAsNewAtLimit()
    {
        var taskId = await EnqueueAsync("report", null);
        await ScalarAsync(DataSource, """
            INSERT INTO workhorse.task_continuation(task_id, root_task_id, generation, predecessor_task_id)
            VALUES ($1, gen_random_uuid(), 100, gen_random_uuid())
            """, taskId);
        await using var worker = Worker();
        worker.Handle<object?>("report", async (context, payload) =>
        {
            await Assert.ThrowsAsync<LimitExceededException>(() => context.ContinueAsNewAsync("next"));
        });
        await DriveAsync(worker, taskId, "succeeded");
    }

    [Fact]
    public async Task CooldownReturnsTheEffectiveEndOnlyForARateBudget()
    {
        await ScalarAsync(
            DataSource,
            """
            SELECT count(*) FROM workhorse.sync_budgets_v1('test', '[
              {"name":"vendor","rate":{"limit":1,"intervalMs":1000,"burst":1}},
              {"name":"slots","maxActive":1}]')
            """);
        var taskId = await EnqueueAsync("cooldown", null);
        var day = TimeSpan.FromDays(1);
        DateTimeOffset? until = null;
        await using var worker = Worker();
        worker.Handle<object?>("cooldown", async (context, _) =>
        {
            var limit = new string('é', 128);
            Assert.Null(await context.CooldownAsync(limit, TimeSpan.FromTicks(5_000)));
            Assert.Null(await context.CooldownAsync("slots", day));
            foreach (var name in new[] { "", "a\0b", limit + "x", "\ud800" })
            {
                await Assert.ThrowsAsync<ArgumentException>(() => context.CooldownAsync(name, day));
            }

            foreach (var delay in new[] { TimeSpan.FromTicks(-1), TimeSpan.Zero, TimeSpan.FromTicks(4_999), day + TimeSpan.FromTicks(5_000) })
            {
                await Assert.ThrowsAsync<ArgumentException>(() => context.CooldownAsync("vendor", delay));
            }

            until = await context.CooldownAsync("vendor", day + TimeSpan.FromTicks(4_999));
            var member = new BatchHandlerContext(context);
            Assert.Equal(until, await member.CooldownAsync("vendor", TimeSpan.FromMilliseconds(1)));
        });

        await DriveAsync(worker, taskId, "succeeded");
        Assert.NotNull(until);
        Assert.Equal(until.Value.UtcDateTime, await ScalarAsync(DataSource, "SELECT refilled_at FROM workhorse.budget_bucket WHERE budget_name = 'vendor'"));
    }

    [Fact]
    public async Task CooldownRefusesAStaleFenceEvenForAMissingBudget()
    {
        var taskId = await EnqueueAsync("cooldown", null);
        Exception? refused = null;
        await using var worker = Worker();
        worker.Handle<object?>("cooldown", async (context, _) =>
        {
            await ScalarAsync(DataSource, "UPDATE workhorse.task_runtime SET fence_token = fence_token + 1 WHERE task_id = $1", taskId);
            refused = await Record.ExceptionAsync(() => context.CooldownAsync("missing", TimeSpan.FromSeconds(1)));
        });

        await worker.RunOnceAsync(Token);
        Assert.Equal("cooldown", Assert.IsType<LeaseLostException>(refused).Operation);
    }

    // ---------------------------------------------------------------------------------------------
    // The fast tier

    [Fact]
    public async Task ALoggerFailureCannotChangeAPermitDecision()
    {
        await ScalarAsync(DataSource, """
            SELECT count(*) FROM workhorse.sync_budgets_v1('test', '[{"name":"vendor","rate":{"limit":1,"intervalMs":1000,"burst":1}}]')
            """);
        var id = await EnqueueAsync("failing-permit-log", null);
        var calls = 0;
        await using var worker = Worker(configure: options => options.LoggerFactory = new FailingLoggerFactory("workhorse.task.checkpoint_permit"));
        worker.Handle<object?>("failing-permit-log", (context, _) =>
            context.CheckpointAsync("page", null, new CheckpointPermit("vendor"), _ => Task.FromResult(Interlocked.Increment(ref calls))));
        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal("succeeded", (await TaskAsync(DataSource, id)).Text("state"));
        Assert.Equal(1, calls);
    }

    [Fact]
    public async Task AFastTierTaskRefusesEachDurableCallBeforeAnyWrite()
    {
        await using (var connection = await DataSource.OpenConnectionAsync(Token))
        {
            await Sql.RowsAsync(
                connection,
                SqlCatalogue.SetQueueTierV1,
                [Parameters.Text(_queue), Parameters.Text("fast"), Parameters.Text("operator"), Parameters.Text("test")],
                Token);
        }

        var taskId = await EnqueueAsync("fast", null);
        var features = new ConcurrentQueue<string>();
        await using var worker = Worker();
        worker.Handle<object?>("fast", async (context, _) =>
        {
            Func<Task>[] calls =
            [
                () => context.CheckpointAsync("step", _ => Task.FromResult(1)),
                () => context.CheckpointAsync("step", null, new CheckpointPermit("vendor"), _ => Task.FromResult(1)),
                () => context.SetProgressAsync(1),
                () => context.CooldownAsync("vendor", TimeSpan.FromSeconds(1)),
                () => context.SleepAsync("nap", TimeSpan.FromSeconds(1)),
                () => context.WaitForSignalAsync<object?>("approved", null),
                () => context.ReceiveSignalAsync<object?>("updates", "first", null),
                () => context.RegisterCompensationAsync("pay", null, new CompensationRequest { Queue = _queue, TaskType = "refund" }),
                () => context.RetryCheckpointAsync("pay", null, 2, TimeSpan.FromSeconds(1), _ => Task.FromResult(1)),
                () => context.PublishTaskStateAsync(1),
                () => context.ReceiveUpdateAsync("first"),
                () => context.AcknowledgeUpdateAsync("first", Guid.NewGuid(), 0, TaskUpdateDecision.Applied, null, null),
            ];
            foreach (var call in calls)
            {
                try
                {
                    await call();
                }
                catch (FastTierUnsupportedException refused)
                {
                    features.Enqueue(refused.Feature);
                }
            }
        });

        Assert.True(await worker.RunOnceAsync(Token));
        Assert.Equal(["checkpoints", "checkpoint permits", "progress", "cooldown", "durable waits", "signal waits", "signal waits",
            "compensation", "checkpoint retries", "task state", "task updates", "task updates"], features);
        var audit = new AdminAudit { Actor = "ops", Reason = "stop", RequestId = "stop-fast" };
        Assert.Equal(TerminationStatus.Unsupported, await new Admin(DataSource).TerminateTaskAsync(taskId, audit, Token));
        Assert.Equal(0L, await ScalarAsync(DataSource, "SELECT count(*) FROM workhorse.task_checkpoint WHERE task_id = $1", taskId));
    }

    // ---------------------------------------------------------------------------------------------
    // Support

    /// <summary>A logger factory whose loggers keep each record with its named template values.</summary>
    private sealed class RecordingLoggerFactory : ILoggerFactory, ILogger
    {
        public System.Collections.Concurrent.ConcurrentQueue<LogRecord> Records { get; } = new();

        public ILogger CreateLogger(string categoryName) => this;

        public void AddProvider(ILoggerProvider provider)
        {
        }

        public void Dispose()
        {
        }

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            var values = state is IEnumerable<KeyValuePair<string, object?>> pairs
                ? pairs.ToDictionary(pair => pair.Key, pair => pair.Value)
                : new Dictionary<string, object?>();
            Records.Enqueue(new LogRecord(logLevel, eventId.Name, values, exception, formatter(state, exception)));
        }
    }

    private sealed record LogRecord(LogLevel Level, string? Event, Dictionary<string, object?> Values, Exception? Exception, string Message);

    /// <summary>A logger factory whose loggers throw for the named events.</summary>
    private sealed class FailingLoggerFactory(params string[] events) : ILoggerFactory, ILogger
    {
        public ILogger CreateLogger(string categoryName) => this;

        public void AddProvider(ILoggerProvider provider)
        {
        }

        public void Dispose()
        {
        }

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (events.Contains(eventId.Name))
            {
                throw new InvalidOperationException($"the logger fails for {eventId.Name}");
            }
        }
    }

    private sealed record Charge(int Operation);

    private sealed record Amount(int Value);

    private sealed record Approval(string By);

    private Worker Worker(string workerName = "dotnet-durable-worker", Action<WorkerOptions>? configure = null) =>
        new(DataSource, Options(_queue, options =>
        {
            options.WorkerName = workerName;
            options.PollingOnly = true;
            options.PollInterval = TimeSpan.FromMilliseconds(10);
            options.DisableRegistry = true;
            configure?.Invoke(options);
        }));

    private static EnqueueOptions Retrying(int maxAttempts) =>
        new() { MaxAttempts = maxAttempts, RetryPolicy = RetryPolicy.Fixed(TimeSpan.Zero) };

    private async Task<Guid> EnqueueAsync(string taskType, object? payload, EnqueueOptions? options = null) =>
        (await new Queue(DataSource).EnqueueAsync(taskType, payload, (options ?? new EnqueueOptions()) with { Queue = _queue }, Token)).TaskId;

    /// <summary>
    /// Wakes a task that a durable timer suspended. The timer is long enough that it cannot elapse on
    /// a slow machine, so the test moves it back and promotes it, as the shared runtime fixture does.
    /// </summary>
    private async Task WakeAsync(Guid taskId)
    {
        await ScalarAsync(DataSource, "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() - interval '1 millisecond' WHERE task_id = $1", taskId);
        await TickAsync();
    }

    private Task<object?> TickAsync() => ScalarAsync(DataSource, "SELECT count(*) FROM workhorse.tick_v1(100, 100)");

    /// <summary>Runs passes of <paramref name="worker"/> until <paramref name="taskId"/> reaches <paramref name="expected"/>.</summary>
    private async Task<Row> DriveAsync(Worker worker, Guid taskId, string expected)
    {
        for (var pass = 0; pass < 20; pass++)
        {
            var current = await TaskAsync(DataSource, taskId);
            if (current.Text("state") == expected)
            {
                return current;
            }

            await TickAsync();
            await worker.RunOnceAsync(Token);
        }

        var last = await TaskAsync(DataSource, taskId);
        Assert.Fail($"the task did not reach {expected}: {last.Text("state")} {last.Text("error")}");
        return last;
    }

    private static JsonElement Json(object? text)
    {
        using var document = JsonDocument.Parse((string)text!);
        return document.RootElement.Clone();
    }

    /// <summary>A value as text with sorted keys, so a test compares it as one string.</summary>
    private static string Canonical(JsonElement? value) =>
        value is { } element ? CanonicalJson.Canonical(element.GetRawText()) : "null";
}
