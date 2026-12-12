using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace Workhorse.Tests.Telemetry;

public sealed class InstrumentPublicationTests
{
    [Fact]
    public void AFailedPublicationLosesOnlyOneValueAndKeepsSpansUsable()
    {
        const string worker = "Workhorse.Internal.Telemetry.WorkerTelemetry";
        const string drift = "workhorse.maintenance.drift";
        using var fresh = new FreshSdkCopy("instrument-publication");
        fresh.FailPublicationOf(drift);
        fresh.SampleSpans();

        var values = new List<string>();
        using var listener = new MeterListener
        {
            InstrumentPublished = (instrument, listener) =>
            {
                if (ReferenceEquals(instrument.Meter, fresh.FailedMeter))
                {
                    listener.EnableMeasurementEvents(instrument);
                }
            },
        };
        listener.SetMeasurementEventCallback<double>((instrument, _, _, _) => values.Add(instrument.Name));
        listener.SetMeasurementEventCallback<long>((instrument, _, _, _) => values.Add(instrument.Name));
        listener.Start();

        fresh.Invoke(worker, "MaintenanceDriftOf", 2_000_000L, 1L, "tick");
        Assert.Equal(1, fresh.FailedPublications);
        using var span = Assert.IsType<Activity>(fresh.Invoke("Workhorse.Internal.Telemetry.Instrumentation", "StartSpan", "workhorse.enqueue"));
        Assert.Equal("workhorse.enqueue", span.OperationName);

        fresh.Invoke(worker, "HeartbeatLateRenewals", 1);
        fresh.Invoke(worker, "MaintenanceDriftOf", 2_000_000L, 1L, "tick");
        Assert.Equal(["workhorse.worker.heartbeat.late_renewal", drift], values);
    }
}
