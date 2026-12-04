using Workhorse.Internal.Runtime;

namespace Workhorse.Tests.Telemetry;

public sealed class PollingOnlyGraceTests
{
    [Fact]
    public async Task DoesNotWarnWhenListenerConnectsWithinStartupGrace()
    {
        var listening = 0;
        var warnings = 0;
        var monitor = new PollingOnlyMonitor(
            Monotonic.Millis(150),
            () => Volatile.Read(ref listening) == 1,
            () => Interlocked.Increment(ref warnings));
        try
        {
            await Task.Delay(30, TestContext.Current.CancellationToken);
            monitor.Observe();
            Assert.Equal(0, Volatile.Read(ref warnings));

            Volatile.Write(ref listening, 1);
            monitor.Observe();
            await Task.Delay(160, TestContext.Current.CancellationToken);
            Assert.Equal(0, Volatile.Read(ref warnings));
        }
        finally
        {
            monitor.Stop();
            Volatile.Write(ref listening, 0);
            monitor.Observe();
        }

        Assert.Equal(0, Volatile.Read(ref warnings));
    }

    [Fact]
    public async Task WarnsOnceWhenListenerMissesStartupGrace()
    {
        var warnings = 0;
        var monitor = new PollingOnlyMonitor(
            Monotonic.Millis(60),
            static () => false,
            () => Interlocked.Increment(ref warnings));
        try
        {
            var deadline = Monotonic.Now() + Monotonic.Millis(2_000);
            while (Volatile.Read(ref warnings) == 0 && Monotonic.Now() - deadline < 0)
            {
                await Task.Delay(10, TestContext.Current.CancellationToken);
            }

            Assert.Equal(1, Volatile.Read(ref warnings));
            monitor.Observe();
            await Task.Delay(50, TestContext.Current.CancellationToken);
            Assert.Equal(1, Volatile.Read(ref warnings));
        }
        finally
        {
            monitor.Stop();
        }
    }

    [Fact]
    public void WarnsImmediatelyWhenListenerDropsAfterConnecting()
    {
        var listening = 0;
        var warnings = 0;
        var monitor = new PollingOnlyMonitor(
            Monotonic.Millis(5_000),
            () => Volatile.Read(ref listening) == 1,
            () => Interlocked.Increment(ref warnings));
        try
        {
            Volatile.Write(ref listening, 1);
            monitor.Observe();
            Assert.Equal(0, Volatile.Read(ref warnings));

            Volatile.Write(ref listening, 0);
            monitor.Observe();
            Assert.Equal(1, Volatile.Read(ref warnings));

            monitor.Observe();
            Assert.Equal(1, Volatile.Read(ref warnings));

            Volatile.Write(ref listening, 1);
            monitor.Observe();
            Volatile.Write(ref listening, 0);
            monitor.Observe();
            Assert.Equal(2, Volatile.Read(ref warnings));
        }
        finally
        {
            monitor.Stop();
        }
    }
}
