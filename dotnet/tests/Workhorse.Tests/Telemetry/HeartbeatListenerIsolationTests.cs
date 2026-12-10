using System.Collections.Concurrent;
using System.Diagnostics.Metrics;
using Npgsql;
using Workhorse.Internal.Runtime;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// A meter listener that throws on a heartbeat counter (SM-2104). The listener sees the whole
/// process, so these tests share the collection of <see cref="HeartbeatRoundFailureTelemetryTests"/>
/// and run alone.
/// </summary>
internal static class ThrowingMeterListener
{
    /// <summary>Starts a listener that throws on each measurement of the Workhorse instrument <paramref name="name"/>.</summary>
    internal static MeterListener On(string name)
    {
        var listener = new MeterListener
        {
            InstrumentPublished = (instrument, meterListener) =>
            {
                if (instrument.Meter.Name == Instrumentation.Name && instrument.Name == name)
                {
                    meterListener.EnableMeasurementEvents(instrument);
                }
            },
        };
        listener.SetMeasurementEventCallback<long>((_, _, _, _) => throw new InvalidOperationException("listener failed"));
        listener.Start();
        return listener;
    }
}

/// <summary>A throwing listener on <c>workhorse.worker.heartbeat.failure</c> does not change the settlement.</summary>
[Collection(nameof(HeartbeatRoundFailureTelemetryTests))]
public sealed class HeartbeatRejectionListenerTests(ScratchDatabase database) : TelemetryDatabaseCase(database)
{
    /// <summary>
    /// A cancel request reaches the running attempt through a heartbeat status. The worker counts
    /// that status, and the listener throws. The attempt still settles as canceled, and the run
    /// ends without an error.
    /// </summary>
    [Fact]
    public async Task AThrowingListenerOnTheRejectionCounterDoesNotChangeTheSettlement()
    {
        using var listener = ThrowingMeterListener.On("workhorse.worker.heartbeat.failure");
        var taskId = await EnqueueAsync("email.send");
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var worker = new Worker(DataSource, Options(QueueName, options =>
        {
            options.PollingOnly = true;
            options.DisableRegistry = true;
            options.Lease = TimeSpan.FromSeconds(5);
            options.Heartbeat = TimeSpan.FromMilliseconds(100);
            options.MaintenanceInterval = TimeSpan.FromHours(1);
        }));
        worker.Handle<object?, object?>("email.send", async (context, _) =>
        {
            started.SetResult();
            try
            {
                await Task.Delay(Timeout.Infinite, context.CancellationToken);
            }
            catch (OperationCanceledException)
            {
                // The handler returns after the cancellation.
            }

            return null;
        });

        var run = worker.RunOnceAsync(Token);
        await started.Task.WaitAsync(Patience, Token);
        await new Queue(DataSource).CancelAsync(taskId, new CancelOptions(), Token);

        Assert.True(await run.WaitAsync(Patience, Token));
        Assert.Equal("canceled", (await TaskAsync(DataSource, taskId)).Text("state"));
    }
}

/// <summary>
/// A throwing listener on <c>workhorse.worker.heartbeat.round_failure</c> does not replace the
/// exception of the round. The statements go to the test instead of PostgreSQL.
/// </summary>
[Collection(nameof(HeartbeatRoundFailureTelemetryTests))]
public sealed class HeartbeatRoundFailureListenerTests
{
    private const string RoundFailure = "workhorse.worker.heartbeat.round_failure";

    /// <summary>A failed statement leaves the round with its own exception.</summary>
    [Fact]
    public async Task AThrowingListenerDoesNotReplaceTheRoundException()
    {
        using var listener = ThrowingMeterListener.On(RoundFailure);
        var failure = new IOException("injected: the heartbeat socket broke");
        using var dataSource = NpgsqlDataSource.Create("Host=127.0.0.1;Port=1");
        var failures = new ConcurrentQueue<Exception>();
        var heartbeat = new Heartbeat(dataSource, (_, _) => throw failure, failures.Enqueue);
        var leave = heartbeat.Register(new Member());
        try
        {
            await EventuallyAsync(() => !failures.IsEmpty, "a round fails");
        }
        finally
        {
            leave();
        }

        Assert.All(failures, error => Assert.Same(failure, error));
    }

    /// <summary>
    /// A batch that expires before its statement ends the round without an exception. A throwing
    /// listener does not make the round throw.
    /// </summary>
    [Fact]
    public async Task AThrowingListenerDoesNotMakeAnExpiredRoundThrow()
    {
        using var listener = ThrowingMeterListener.On(RoundFailure);
        using var dataSource = NpgsqlDataSource.Create("Host=127.0.0.1;Port=1");
        var failures = new ConcurrentQueue<Exception>();
        var heartbeat = new Heartbeat(dataSource, (_, _) => throw new RoundExpiredException("injected: the round reached its deadline"), failures.Enqueue);
        var leave = heartbeat.Register(new Member());
        try
        {
            await EventuallyAsync(() => heartbeat.RoundsStarted >= 3, "three rounds run");
        }
        finally
        {
            leave();
        }

        Assert.Empty(failures);
    }

    private sealed class Member : Heartbeat.IMember
    {
        public string WorkerId => "worker-a";

        public Guid TaskId { get; } = Guid.NewGuid();

        public long FenceToken => 1;

        public int LeaseMs => 60_000;

        public long IntervalNanos => Monotonic.Millis(20);

        public long LeaseEndsAt { get; } = Monotonic.Now() + Monotonic.Millis(60_000);

        public void Renew(long sentAt)
        {
        }

        public void Settle(string status)
        {
        }

        public void Fail(Exception error)
        {
        }
    }
}
