using System.Runtime.ExceptionServices;

namespace Workhorse.Internal.Durable;

/// <summary>One activation's admission turn. A grant holds a count, not the turn, through its save.</summary>
[System.Diagnostics.CodeAnalysis.SuppressMessage("Design", "CA1001", Justification = "A late caller can still exit the turn after the handler returns. Neither resource owns a wait handle or timer.")]
internal sealed class CheckpointAdmissions(CancellationToken cancellation)
{
    private readonly SemaphoreSlim _turn = new(1, 1);
    private readonly CancellationTokenSource _stop = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
    private readonly Lock _lock = new();
    private int _outstanding;
    private TaskCompletionSource? _changed;
    private ExceptionDispatchInfo? _failure;
    private bool _stale;

    internal CancellationToken Token => _stop.Token;

    internal Task EnterAsync() => _turn.WaitAsync(Token);

    internal bool TryEnter() => _turn.Wait(0, Token);

    internal void Exit() => _turn.Release();

    internal bool CanSuspend => Volatile.Read(ref _outstanding) == 0;

    internal bool IsStale => Volatile.Read(ref _stale);

    internal void Grant() => Interlocked.Increment(ref _outstanding);

    internal void Finish()
    {
        lock (_lock)
        {
            Interlocked.Decrement(ref _outstanding);
            _changed?.TrySetResult();
            _changed = null;
        }
    }

    internal async Task DrainAsync()
    {
        while (true)
        {
            Task changed;
            lock (_lock)
            {
                if (CanSuspend)
                {
                    return;
                }

                _changed ??= new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                changed = _changed.Task;
            }

            await changed.WaitAsync(Token).ConfigureAwait(false);
        }
    }

    internal void Fail(Exception error)
    {
        if (error is LeaseLostException)
        {
            Volatile.Write(ref _stale, true);
        }

        Interlocked.CompareExchange(ref _failure, ExceptionDispatchInfo.Capture(error), null);
        _stop.Cancel();
    }

    internal void ThrowIfFailed() => Volatile.Read(ref _failure)?.Throw();

    /// <summary>Wake waiters and let any outstanding SQL decision finish before settlement.</summary>
    internal async Task EndAsync()
    {
        _stop.Cancel();
        await _turn.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        Exit();
    }
}
