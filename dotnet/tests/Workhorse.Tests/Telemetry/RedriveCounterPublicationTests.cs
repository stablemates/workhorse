using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// A listener can throw when the meter publishes <c>workhorse.tasks.redrive</c>. The redrive count is
/// then lost, but the spans and the other instruments of the SDK stay usable.
/// </summary>
/// <remarks>
/// The SDK of this process published its instruments before the test starts. So the test loads a
/// fresh copy of the SDK assembly, whose static classes have not run, and throws only for the
/// counter of that copy.
/// </remarks>
public sealed class RedriveCounterPublicationTests
{
    [Fact]
    public void AFailedPublicationOfTheRedriveCounterKeepsTheSpansUsable()
    {
        Meter freshMeter;
        using (var fresh = new FreshSdkCopy("redrive-counter-publication"))
        {
            fresh.FailPublicationOf("workhorse.tasks.redrive");
            fresh.SampleSpans();

            fresh.Invoke("Workhorse.Internal.Telemetry.AdminTelemetry", "Redrive", "not_found", 1L);
            using var span = Assert.IsType<Activity>(fresh.Invoke("Workhorse.Internal.Telemetry.Instrumentation", "StartSpan", "workhorse.enqueue"));

            Assert.Equal("workhorse.enqueue", span.OperationName);
            Assert.Equal(1, fresh.FailedPublications);
            freshMeter = Assert.IsType<Meter>(fresh.FailedMeter);
        }

        // A listener that starts later does not see the instruments of the copy.
        Assert.Empty(FreshSdkCopy.PublishedInstrumentsOf(freshMeter));
    }
}
