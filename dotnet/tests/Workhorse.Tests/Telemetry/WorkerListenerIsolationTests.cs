using System.Collections.Concurrent;
using System.Diagnostics;
using System.Diagnostics.Metrics;
using System.Text.Json;
using Workhorse.Internal.Database;
using Workhorse.Internal.Runtime;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// A meter listener that throws on a worker instrument does not change a worker result (SM-2111).
/// The listener sees the whole process, so these tests share the collection of
/// <see cref="HeartbeatRoundFailureTelemetryTests"/> and run alone.
/// </summary>
[Collection(nameof(HeartbeatRoundFailureTelemetryTests))]
public sealed class WorkerListenerIsolationTests(ScratchDatabase database) : TelemetryDatabaseCase(database)
{
    /// <summary>Each instrument that the worker records, as theory data.</summary>
    public static TheoryData<string> WorkerInstruments => [.. Instruments];

    /// <summary>Each instrument that the worker records. The queue and the admin record the other two.</summary>
    private static readonly string[] Instruments =
    [
        "workhorse.tasks.claimed",
        "workhorse.tasks.completed",
        "workhorse.tasks.failed",
        "workhorse.tasks.retried",
        "workhorse.leases.expired",
        "workhorse.claim.duration",
        "workhorse.handler.duration",
        "workhorse.handler.runtime",
        "workhorse.handler.executions",
        "workhorse.handler.batch.size",
        "workhorse.handler.batch.linger",
        "workhorse.worker.heartbeat.failure",
        "workhorse.worker.heartbeat.round_failure",
        "workhorse.worker.heartbeat.late_renewal",
        "workhorse.schedule.fired",
        "workhorse.schedule.lag",
        "workhorse.maintenance.runs",
        "workhorse.maintenance.rows",
        "workhorse.maintenance.duration",
        "workhorse.maintenance.errors",
        "workhorse.maintenance.drift",
    ];

    /// <summary>
    /// A listener throws on each measurement of <paramref name="instrument"/>. Each recording method
    /// of <see cref="WorkerTelemetry"/> still returns, and a second listener gets the value of each
    /// other instrument. Thus a throw loses only the value of its own instrument.
    /// </summary>
    [Theory]
    [MemberData(nameof(WorkerInstruments))]
    public void AThrowingListenerLosesOnlyTheValueOfItsInstrument(string instrument)
    {
        var seen = new ConcurrentDictionary<string, int>(StringComparer.Ordinal);
        using var recorder = CountingListener(seen);
        var thrown = new ConcurrentDictionary<string, int>(StringComparer.Ordinal);
        using var listener = ThrowingListener(name => name == instrument, thrown);

        RecordEachWorkerInstrument(QueueName);

        Assert.True(thrown.ContainsKey(instrument), $"the listener threw on {instrument}");

        foreach (var other in Instruments.Where(name => name != instrument))
        {
            Assert.True(seen.ContainsKey(other), $"the second listener got a value of {other}");
        }
    }

    /// <summary>
    /// A listener throws on each measurement of each Workhorse instrument. The worker claims,
    /// completes, fails, and batches tasks, and runs maintenance passes. Each committed result stays,
    /// and each run ends without an exception.
    /// </summary>
    [Fact]
    public async Task AThrowingListenerOnEachInstrumentDoesNotChangeACommittedResult()
    {
        var thrown = new ConcurrentDictionary<string, int>(StringComparer.Ordinal);
        using var listener = ThrowingListener(_ => true, thrown);
        var succeeded = await EnqueueAsync("email.send");
        var failed = await EnqueueAsync("email.fail", new EnqueueOptions { MaxAttempts = 2 });
        var batch = new[] { await EnqueueAsync("charge"), await EnqueueAsync("charge") };

        await using (var worker = new Worker(DataSource, Options(QueueName, options => options.Concurrency = 2)))
        {
            worker.Handle<object?, object?>("email.send", (_, _) => Task.FromResult<object?>(1));
            worker.Handle<object?, object?>("email.fail", (_, _) => throw new InvalidOperationException("declined"));
            worker.HandleBatch<object?>("charge", new BatchOptions { MaxSize = 2, Linger = TimeSpan.FromSeconds(30) }, (items, _) =>
                Task.FromResult<IReadOnlyList<BatchHandlerOutcome>>([.. items.Select(_ => new BatchSucceeded(null))]));
            await using var running = new RunningWorker(worker);
            await TaskInStateAsync(DataSource, succeeded, "succeeded");
            foreach (var member in batch)
            {
                await TaskInStateAsync(DataSource, member, "succeeded");
            }

            await EventuallyAsync(
                async () => (await TaskAsync(DataSource, failed)).Text("state") is "ready" or "scheduled" or "failed",
                "PostgreSQL settles the failed attempt");
            await running.StopAsync();
        }

        // A second worker runs two maintenance passes, so the second pass records a drift value.
        await using (var maintenance = new Worker(DataSource, Options(UniqueQueue("isolation-idle"), options => options.MaintenanceInterval = TimeSpan.FromMilliseconds(100))))
        {
            await using var running = new RunningWorker(maintenance);
            await EventuallyAsync(() => thrown.ContainsKey("workhorse.maintenance.drift"), "a maintenance pass records a drift value");
            await running.StopAsync();
        }

        string[] reached =
        [
            "workhorse.tasks.claimed", "workhorse.tasks.completed", "workhorse.tasks.failed", "workhorse.tasks.retried",
            "workhorse.claim.duration", "workhorse.handler.duration", "workhorse.handler.runtime", "workhorse.handler.executions",
            "workhorse.handler.batch.size", "workhorse.handler.batch.linger",
            "workhorse.maintenance.runs", "workhorse.maintenance.rows", "workhorse.maintenance.duration", "workhorse.maintenance.drift",
        ];
        Assert.All(reached, name => Assert.True(thrown.ContainsKey(name), $"the listener threw on {name}"));
    }

    [Fact]
    public void AHandlerWithoutTraceContextDoesNotInheritAnUnrelatedActivityWithOnlyAMeterListener()
    {
        Recorder.Dispose();
        using var listener = CountingListener(new());
        using var unrelated = new Activity("unrelated").Start();
        var attempt = WorkerTelemetry.StartAttempt(TaskWithoutTraceContext(QueueName));
        Assert.Null(Activity.Current);
        Assert.NotNull(attempt);
        attempt.Finish(Outcome.Completed);
    }

    private static ClaimedTask TaskWithoutTraceContext(string queue) => new()
    {
        Id = Guid.NewGuid(),
        Queue = queue,
        Type = "email.send",
        Priority = 0,
        Payload = JsonDocument.Parse("null").RootElement.Clone(),
        RedactErrorDetails = false,
        Attempt = 1,
        MaxAttempts = 2,
        FenceToken = 1,
    };

    /// <summary>Calls each recording method of <see cref="WorkerTelemetry"/> one time, with a value for each worker instrument.</summary>
    private static void RecordEachWorkerInstrument(string queue)
    {
        var task = TaskWithoutTraceContext(queue);
        ClaimedTask[] claimed = [task];
        WorkerTelemetry.Claimed(null, queue, Monotonic.Now(), claimed, 0, static entry => entry, fullTier: false);
        WorkerTelemetry.Batch(task.Type, claimed, full: true, lingerMs: 5);
        WorkerTelemetry.StartAttempt(task)!.Finish(Outcome.Completed);
        WorkerTelemetry.Completed(null, task, accepted: true);
        WorkerTelemetry.Failed(null, task, "ready");
        WorkerTelemetry.Expired(task, new Row(new Dictionary<string, object?> { ["retry_state"] = "ready" }));
        WorkerTelemetry.HeartbeatRejected("stale");
        WorkerTelemetry.HeartbeatRoundFailed(new IOException("injected"), deadlineReached: false);
        WorkerTelemetry.HeartbeatRoundReachedDeadline();
        WorkerTelemetry.HeartbeatLateRenewals(1);
        WorkerTelemetry.MaintenanceDriftOf(Monotonic.Millis(80), 50, "tick");
        using (var pass = new WorkerTelemetry.MaintenancePass(null, null))
        {
            pass.Phase("tick", new Row(new Dictionary<string, object?>
            {
                ["phase"] = "recover",
                ["rows_affected"] = 2L,
                ["duration_ms"] = 3L,
                ["skipped_lock"] = false,
                ["error"] = null,
                ["expired_leases"] = 1L,
                ["retried"] = 1L,
            }));
            pass.Phase("tick", new Row(new Dictionary<string, object?>
            {
                ["phase"] = "promote",
                ["rows_affected"] = 0L,
                ["duration_ms"] = 1L,
                ["skipped_lock"] = false,
                ["error"] = "57014",
            }));
        }

        WorkerTelemetry.ScheduleFiredOf(
            new Row(new Dictionary<string, object?>
            {
                ["task_id"] = Guid.NewGuid().ToString(),
                ["namespace"] = "isolation",
                ["schedule_name"] = "nightly",
                ["occurrence_at"] = DateTimeOffset.UtcNow.AddSeconds(-1),
            }),
            DateTimeOffset.UtcNow);
    }

    /// <summary>A listener that counts the measurements of each Workhorse instrument in <paramref name="seen"/>.</summary>
    private static MeterListener CountingListener(ConcurrentDictionary<string, int> seen)
    {
        var listener = Workhorse(_ => true);
        listener.SetMeasurementEventCallback<long>((instrument, _, _, _) => seen.AddOrUpdate(instrument.Name, 1, (_, count) => count + 1));
        listener.SetMeasurementEventCallback<double>((instrument, _, _, _) => seen.AddOrUpdate(instrument.Name, 1, (_, count) => count + 1));
        listener.Start();
        return listener;
    }

    /// <summary>
    /// A listener that throws on each measurement of a Workhorse instrument that <paramref name="throwsOn"/>
    /// accepts. It counts each throw in <paramref name="thrown"/>.
    /// </summary>
    private static MeterListener ThrowingListener(Func<string, bool> throwsOn, ConcurrentDictionary<string, int> thrown)
    {
        var listener = Workhorse(throwsOn);
        listener.SetMeasurementEventCallback<long>((instrument, _, _, _) => Throw(instrument, thrown));
        listener.SetMeasurementEventCallback<double>((instrument, _, _, _) => Throw(instrument, thrown));
        listener.Start();
        return listener;
    }

    private static void Throw(Instrument instrument, ConcurrentDictionary<string, int> thrown)
    {
        thrown.AddOrUpdate(instrument.Name, 1, (_, count) => count + 1);
        throw new InvalidOperationException("listener failed");
    }

    private static MeterListener Workhorse(Func<string, bool> accepts) => new()
    {
        InstrumentPublished = (instrument, listener) =>
        {
            if (instrument.Meter.Name == Instrumentation.Name && accepts(instrument.Name))
            {
                listener.EnableMeasurementEvents(instrument);
            }
        },
    };
}
