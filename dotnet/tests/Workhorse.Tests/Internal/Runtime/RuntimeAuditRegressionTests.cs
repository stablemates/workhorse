using System.Runtime.CompilerServices;
using Npgsql;
using Workhorse.Internal.Runtime;

namespace Workhorse.Tests.Internal.Runtime;

/// <summary>Regression tests for runtime connection release, ownership release, and cancellation observation.</summary>
public sealed class RuntimeAuditRegressionTests
{
    [Fact]
    public async Task HeldConnectionCompletesReleasedWhenLetGoWithAnUnopenedConnection()
    {
        var held = new HeldConnection(new NpgsqlConnection());
        held.LetGo();
        await held.Released.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
    }

    [Fact]
    public async Task HeldConnectionCompletesReleasedWhenConnectionDisposeThrows()
    {
        var disposeCalled = false;
        using var connection = new NpgsqlConnection();
        var held = new HeldConnection(
            connection,
            dispose: () =>
            {
                disposeCalled = true;
                throw new IOException("simulated socket disposal failure");
            },
            disposeAsync: () => ValueTask.FromException(new IOException("simulated async disposal failure")));

        held.LetGo();
        await held.Released.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
        Assert.True(disposeCalled);
    }

    [Fact]
    public async Task OwnershipReportsIsReleasedOnlyAfterReleaseAsync()
    {
        var ownership = new Ownership(Monotonic.Now(), Monotonic.Millis(1000));
        Assert.False(ownership.IsReleased);

        ownership.Abandon();
        Assert.False(ownership.IsReleased);

        await ownership.ReleaseAsync();
        Assert.True(ownership.IsReleased);
    }

    [Fact]
    public void TaskCancellationObservesCallbackExceptionsWithoutTriggeringUnobservedTaskException()
    {
        var marker = $"cancellation-callback-{Guid.NewGuid():N}";
        var unobserved = new List<Exception>();
        void Handler(object? sender, UnobservedTaskExceptionEventArgs args)
        {
            if (args.Exception.ToString().Contains(marker, StringComparison.Ordinal))
            {
                lock (unobserved)
                {
                    unobserved.Add(args.Exception);
                }

                args.SetObserved();
            }
        }

        TaskScheduler.UnobservedTaskException += Handler;
        try
        {
            var weakTask = RunFaultedCancel(marker, TestContext.Current.CancellationToken);

            // Force GC until the faulted CancelAsync task is finalized so an unobserved exception would fire.
            for (var attempt = 0; attempt < 20 && weakTask.IsAlive; attempt++)
            {
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true);
                GC.WaitForPendingFinalizers();
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true);
            }

            Assert.False(weakTask.IsAlive);
            lock (unobserved)
            {
                Assert.Empty(unobserved);
            }
        }
        finally
        {
            TaskScheduler.UnobservedTaskException -= Handler;
        }
    }

    // Synchronous boundary so the caller's async state machine does not retain the inner TaskAwaiter in Debug builds.
    [MethodImpl(MethodImplOptions.NoInlining)]
    private static WeakReference RunFaultedCancel(string marker, CancellationToken cancellationToken) =>
        TriggerFaultedCancelAsync(marker, cancellationToken).GetAwaiter().GetResult();

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<WeakReference> TriggerFaultedCancelAsync(string marker, CancellationToken cancellationToken)
    {
        using var cancellation = new TaskCancellation();
        using var registration = cancellation.Token.Register(() => throw new InvalidOperationException(marker));
        Assert.True(cancellation.Cancel(CancelReason.Requested, out var cancelTask));
        Assert.NotNull(cancelTask);

        // Wait for the task to reach a terminal state without reading cancelTask.Exception.
        var completed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _ = cancelTask.ContinueWith(
            static (_, state) => ((TaskCompletionSource)state!).TrySetResult(),
            completed,
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
        await completed.Task.WaitAsync(TimeSpan.FromSeconds(5), cancellationToken);
        Assert.True(cancelTask.IsFaulted);
        return new WeakReference(cancelTask);
    }
}
