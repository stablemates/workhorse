using Microsoft.Extensions.Logging;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// The late-renewal tests run alone. The counter has no attributes, and the meter listener sees the
/// whole process, so a late renewal of a parallel test would add a measurement.
/// </summary>
[CollectionDefinition(nameof(HeartbeatLateRenewalTelemetryTests), DisableParallelization = true)]
public sealed class HeartbeatLateRenewalTelemetryRunsAlone;

/// <summary>
/// SM-2103: an accepted renewal is late when the local lease window before it had less than one
/// heartbeat interval left when the answer arrived. The worker writes one warning for each round
/// with a late renewal and counts each late renewal once.
/// </summary>
[Collection(nameof(HeartbeatLateRenewalTelemetryTests))]
public sealed class HeartbeatLateRenewalTelemetryTests(ScratchDatabase database) : TelemetryDatabaseCase(database)
{
    private const string LateRenewal = "workhorse.worker.heartbeat.late_renewal";
    private const string HeartbeatLate = "workhorse.worker.heartbeat_late";

    /// <summary>
    /// The heartbeat interval is two thirds of the lease, so the first round leaves two thirds into
    /// the lease window of the claim. PostgreSQL accepts the renewal with about one third of the lease
    /// left, less than one interval.
    /// </summary>
    [Fact]
    public async Task ALateAcceptedRenewalWarnsOnceForItsRound()
    {
        using var log = new LogRecorder();
        await EnqueueAsync("email.send");
        await using var worker = new Worker(DataSource, Options(QueueName, options =>
        {
            options.PollingOnly = true;
            options.DisableRegistry = true;
            options.Lease = TimeSpan.FromSeconds(3);
            options.Heartbeat = TimeSpan.FromSeconds(2);
            options.MaintenanceInterval = TimeSpan.FromHours(1);
            options.LoggerFactory = log;
        }));
        worker.Handle<object?, object?>("email.send", async (_, _) =>
        {
            await EventuallyAsync(() => log.Of(HeartbeatLate).Count > 0, "the late renewal writes its warning");
            return new { done = true };
        });
        Assert.True(await worker.RunOnceAsync(Token));

        var record = Assert.Single(log.Of(HeartbeatLate));
        Assert.Equal(LogLevel.Warning, record.Level);
        Assert.Equal(worker.WorkerId, record["workhorse.worker.id"]);
        Assert.Equal(1, record["workhorse.task.count"]);
        Assert.Equal(2_000L, record["workhorse.heartbeat.interval_ms"]);
        var margin = Assert.IsType<long>(record["workhorse.heartbeat.margin_ms"]);
        Assert.InRange(margin, 0L, 1_999L);
        var point = Assert.Single(Recorder.Of(LateRenewal));
        Assert.Equal(1, point.Value);
        Assert.Empty(point.Tags);
        Assert.Equal("{renewal}", Recorder.Instruments[LateRenewal].Unit);
        Recorder.AssertGoverned(Surface);
    }

    /// <summary>A meter listener that throws on the late-renewal counter does not stop the warning.</summary>
    [Fact]
    public async Task AThrowingMeterListenerStillLetsTheWarningOut()
    {
        using var log = new LogRecorder();
        using var listener = new System.Diagnostics.Metrics.MeterListener
        {
            InstrumentPublished = (instrument, meterListener) =>
            {
                if (instrument.Name == LateRenewal)
                {
                    meterListener.EnableMeasurementEvents(instrument);
                }
            },
        };
        listener.SetMeasurementEventCallback<long>((_, _, _, _) => throw new InvalidOperationException("listener failed"));
        listener.SetMeasurementEventCallback<int>((_, _, _, _) => throw new InvalidOperationException("listener failed"));
        listener.Start();
        await EnqueueAsync("email.send");
        await using var worker = new Worker(DataSource, Options(QueueName, options =>
        {
            options.PollingOnly = true;
            options.DisableRegistry = true;
            options.Lease = TimeSpan.FromSeconds(3);
            options.Heartbeat = TimeSpan.FromSeconds(2);
            options.MaintenanceInterval = TimeSpan.FromHours(1);
            options.LoggerFactory = log;
        }));
        worker.Handle<object?, object?>("email.send", async (_, _) =>
        {
            await EventuallyAsync(() => log.Of(HeartbeatLate).Count > 0, "the late renewal writes its warning");
            return new { done = true };
        });
        Assert.True(await worker.RunOnceAsync(Token));

        Assert.Single(log.Of(HeartbeatLate));
    }

    /// <summary>A renewal with more than one interval left in its window writes nothing.</summary>
    [Fact]
    public async Task ATimelyRenewalWritesNoLateWarning()
    {
        using var log = new LogRecorder();
        await EnqueueAsync("email.send");
        await using var worker = new Worker(DataSource, Options(QueueName, options =>
        {
            options.PollingOnly = true;
            options.DisableRegistry = true;
            options.Lease = TimeSpan.FromSeconds(10);
            options.Heartbeat = TimeSpan.FromMilliseconds(100);
            options.MaintenanceInterval = TimeSpan.FromHours(1);
            options.LoggerFactory = log;
        }));
        worker.Handle<object?, object?>("email.send", async (_, _) =>
        {
            await EventuallyAsync(() => log.Of("workhorse.task.heartbeat_accepted").Count >= 3, "three renewals are accepted");
            return new { done = true };
        });
        Assert.True(await worker.RunOnceAsync(Token));

        Assert.Empty(log.Of(HeartbeatLate));
        Assert.Empty(Recorder.Of(LateRenewal));
    }
}
