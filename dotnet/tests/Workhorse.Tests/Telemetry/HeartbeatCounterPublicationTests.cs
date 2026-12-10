using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// A listener can throw when the meter publishes a heartbeat counter (SM-2104). The heartbeat
/// count is then lost, but the worker step that counts it returns, and the spans and the other
/// instruments of the SDK stay usable.
/// </summary>
/// <remarks>
/// The SDK of this process published its instruments before the test starts. So the test loads a
/// fresh copy of the SDK assembly, whose static classes have not run, and throws only for the
/// counter of that copy, as <see cref="RedriveCounterPublicationTests"/> does.
/// </remarks>
public sealed class HeartbeatCounterPublicationTests
{
    [Theory]
    [InlineData("workhorse.worker.heartbeat.failure")]
    [InlineData("workhorse.worker.heartbeat.round_failure")]
    [InlineData("workhorse.worker.heartbeat.late_renewal")]
    public void AFailedPublicationOfAHeartbeatCounterKeepsTheSpansUsable(string counter)
    {
        // The worker step that counts on the counter.
        (string Method, object[] Arguments) step = counter switch
        {
            "workhorse.worker.heartbeat.failure" => ("HeartbeatRejected", ["canceled"]),
            "workhorse.worker.heartbeat.round_failure" => ("HeartbeatRoundReachedDeadline", []),
            _ => ("HeartbeatLateRenewals", [1]),
        };

        Meter freshMeter;
        using (var fresh = new FreshSdkCopy("heartbeat-counter-publication"))
        {
            fresh.FailPublicationOf(counter);
            fresh.SampleSpans();

            fresh.Invoke("Workhorse.Internal.Telemetry.WorkerTelemetry", step.Method, step.Arguments);
            using var span = Assert.IsType<Activity>(fresh.Invoke("Workhorse.Internal.Telemetry.Instrumentation", "StartSpan", "workhorse.enqueue"));

            Assert.Equal("workhorse.enqueue", span.OperationName);
            Assert.Equal(1, fresh.FailedPublications);
            freshMeter = Assert.IsType<Meter>(fresh.FailedMeter);
            Assert.Contains(FreshSdkCopy.PublishedInstrumentsOf(freshMeter), instrument => instrument.Name == counter);
        }

        // A listener that starts later does not see the instruments of the copy.
        Assert.Empty(FreshSdkCopy.PublishedInstrumentsOf(freshMeter));
    }
}
