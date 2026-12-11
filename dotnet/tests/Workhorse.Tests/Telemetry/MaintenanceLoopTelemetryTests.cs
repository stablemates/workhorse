using Workhorse.Internal.Database;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Testing;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// The <c>workhorse.maintenance.loop</c> label of the maintenance metrics (SM-2112). A tick phase
/// is <c>tick</c>. A routine phase is <c>background_routines</c>, and a <c>stat_</c> phase is
/// <c>statistics_rollup</c>, as <c>recordMaintenance</c> in <c>typescript/core/src/worker.ts</c>
/// labels them.
/// </summary>
public sealed class MaintenanceLoopTelemetryTests : IDisposable
{
    private readonly TelemetryRecorder _recorder = new();

    public void Dispose() => _recorder.Dispose();

    private static Row Phase(string name, string? error = null) => new(new Dictionary<string, object?>
    {
        ["phase"] = name,
        ["rows_affected"] = 0L,
        ["duration_ms"] = 1L,
        ["skipped_lock"] = false,
        ["error"] = error,
        ["expired_leases"] = 0L,
        ["retried"] = 0L,
    });

    [Fact]
    public void EachMaintenancePhaseGetsTheLoopOfTypeScript()
    {
        System.Diagnostics.ActivityTraceId trace;
        // The caller activity gives the measurements a trace that no parallel test shares.
        using (var caller = TelemetryRecorder.Caller.StartActivity("caller")!)
        {
            trace = caller.TraceId;
            using var pass = WorkerTelemetry.StartMaintenance();
            pass.Phase("tick", Phase("promote"));
            pass.Phase("tick", Phase("recover"));
            pass.Phase("background_routines", Phase("history_retention"));
            pass.Phase("background_routines", Phase("stat_rollup"));
            pass.Phase("background_routines", Phase("terminal_storage", "never-record-this"));
            pass.Phase("background_routines", Phase("stat_retention", "never-record-this"));
        }

        List<(object?, object?)> Loops(string instrument) =>
        [
            .. _recorder.Of(instrument, measurement => measurement.Trace == trace)
                .Select(measurement => (measurement.Tags[Names.MaintenanceLoop], measurement.Tags[Names.MaintenancePhase])),
        ];

        List<(object?, object?)> expected =
        [
            ("tick", "promote"),
            ("tick", "recover"),
            ("background_routines", "history_retention"),
            ("statistics_rollup", "stat_rollup"),
            ("background_routines", "terminal_storage"),
            ("statistics_rollup", "stat_retention"),
        ];
        Assert.Equal(expected, Loops("workhorse.maintenance.runs"));
        Assert.Equal(expected, Loops("workhorse.maintenance.rows"));
        Assert.Equal(expected, Loops("workhorse.maintenance.duration"));
        Assert.Equal([("background_routines", "terminal_storage"), ("statistics_rollup", "stat_retention")], Loops("workhorse.maintenance.errors"));
    }
}
