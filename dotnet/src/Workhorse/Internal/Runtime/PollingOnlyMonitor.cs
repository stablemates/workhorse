namespace Workhorse.Internal.Runtime;

/// <summary>
/// Tracks a notification subscription for a continuous run and emits <c>workhorse.worker.polling_only</c>
/// if the listener does not connect within the startup grace period or drops after having connected.
/// </summary>
internal sealed class PollingOnlyMonitor : IDisposable
{
    private readonly Lock _lock = new();
    private readonly Func<bool> _isListening;
    private readonly Action _onWarn;
    private readonly long _graceDeadline;
    private Timer? _timer;
    private bool _active = true;
    private bool _everListened;
    private bool _warned;

    internal PollingOnlyMonitor(long graceNanos, Func<bool> isListening, Action onWarn)
    {
        _isListening = isListening;
        _onWarn = onWarn;
        var boundedGrace = Math.Max(0L, graceNanos);
        _graceDeadline = Monotonic.Now() + boundedGrace;
        _everListened = isListening();
        if (!_everListened && boundedGrace == 0L)
        {
            _warned = true;
            onWarn();
        }
        else if (!_everListened)
        {
            var graceSpan = Monotonic.Span(boundedGrace);
            lock (_lock)
            {
                _timer = new Timer(static state => ((PollingOnlyMonitor)state!).OnGraceElapsed(), this, graceSpan, Timeout.InfiniteTimeSpan);
            }
        }
    }

    internal void Observe()
    {
        var shouldWarn = false;
        lock (_lock)
        {
            if (!_active)
            {
                return;
            }

            if (_isListening())
            {
                _everListened = true;
                _warned = false;
                DisposeTimerLocked();
                return;
            }

            if (!_warned && (_everListened || Monotonic.Now() - _graceDeadline >= 0))
            {
                _warned = true;
                shouldWarn = true;
            }
        }

        if (shouldWarn)
        {
            _onWarn();
        }
    }

    private void OnGraceElapsed()
    {
        var shouldWarn = false;
        lock (_lock)
        {
            DisposeTimerLocked();
            if (!_active)
            {
                return;
            }

            if (_isListening())
            {
                _everListened = true;
                return;
            }

            if (!_warned)
            {
                _warned = true;
                shouldWarn = true;
            }
        }

        if (shouldWarn)
        {
            _onWarn();
        }
    }

    internal void Stop()
    {
        lock (_lock)
        {
            _active = false;
            DisposeTimerLocked();
        }
    }

    public void Dispose() => Stop();

    private void DisposeTimerLocked()
    {
        _timer?.Dispose();
        _timer = null;
    }
}
