using System.Diagnostics;
using Npgsql;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// The shared setup of a telemetry test against PostgreSQL: a recorder of the runtime listeners, a
/// unique queue, and the reads of the captured spans and measurements of that queue.
/// </summary>
public abstract class TelemetryDatabaseCase(ScratchDatabase database) : IDisposable, IClassFixture<ScratchDatabase>
{
    private protected static readonly TelemetrySurface Surface = TelemetrySurface.Read();

    private protected TelemetryRecorder Recorder { get; } = new();

    private protected string QueueName { get; } = UniqueQueue("telemetry");

    private protected NpgsqlDataSource DataSource => database.DataSource;

    private protected static CancellationToken Token => TestContext.Current.CancellationToken;

    public void Dispose()
    {
        Dispose(true);
        GC.SuppressFinalize(this);
    }

    protected virtual void Dispose(bool disposing)
    {
        if (disposing)
        {
            Recorder.Dispose();
        }
    }

    private protected async Task<Guid> EnqueueAsync(string taskType, EnqueueOptions? options = null) =>
        (await new Queue(DataSource).EnqueueAsync<object?>(taskType, null, (options ?? new EnqueueOptions()) with { Queue = QueueName }, Token)).TaskId;

    private protected Activity Single(string name, Func<Activity, bool> match) => Assert.Single(Recorder.SpansNamed(name, match));

    private protected List<Activity> Handlers(Guid taskId) =>
        [.. Recorder.SpansNamed(Names.SpanHandler, span => Equals(span.GetTagItem(Names.TaskId), taskId.ToString())).OrderBy(span => span.StartTimeUtc)];

    private protected Activity Handler(Guid taskId) => Assert.Single(Handlers(taskId));

    private protected static Dictionary<string, object?> Tags(params (string Key, object? Value)[] tags) =>
        tags.ToDictionary(tag => tag.Key, tag => tag.Value, StringComparer.Ordinal);

    /// <summary>The tags of each measurement of <paramref name="instrument"/> on this test's queue.</summary>
    private protected void AssertPoints(string instrument, IReadOnlyList<Dictionary<string, object?>> expected)
    {
        var points = Recorder.Of(instrument, measurement => measurement.Tags.TryGetValue(Names.QueueName, out var queue) && Equals(queue, QueueName));
        Assert.Equal(expected.Count, points.Count);
        for (var index = 0; index < expected.Count; index++)
        {
            Assert.Equal(expected[index].OrderBy(tag => tag.Key), points[index].Tags.OrderBy(tag => tag.Key));
        }
    }

    /// <summary>
    /// Replaces <c>workhorse.<paramref name="name"/></c> with a function of the same signature that
    /// raises an error, until the result is disposed. A <c>null</c> name replaces no function.
    /// </summary>
    private protected async Task<IAsyncDisposable> FailingFunctionAsync(string? name)
    {
        if (name is null)
        {
            return new Restore(() => Task.CompletedTask);
        }

        var identity = (string)(await ScalarAsync(DataSource, "SELECT pg_get_function_identity_arguments(oid) FROM pg_proc WHERE proname = $1 AND pronamespace = 'workhorse'::regnamespace", name))!;
        var arguments = (string)(await ScalarAsync(DataSource, "SELECT pg_get_function_arguments(oid) FROM pg_proc WHERE proname = $1 AND pronamespace = 'workhorse'::regnamespace", name))!;
        var result = (string)(await ScalarAsync(DataSource, "SELECT pg_get_function_result(oid) FROM pg_proc WHERE proname = $1 AND pronamespace = 'workhorse'::regnamespace", name))!;
        await ScalarAsync(DataSource, $"""
            ALTER FUNCTION workhorse.{name}({identity}) RENAME TO test_original_{name};
            CREATE FUNCTION workhorse.{name}({arguments}) RETURNS {result} LANGUAGE plpgsql AS $body$
              BEGIN RAISE EXCEPTION 'injected {name} failure'; END $body$;
            """);
        return new Restore(() => ScalarAsync(DataSource, $"""
            DROP FUNCTION workhorse.{name}({identity});
            ALTER FUNCTION workhorse.test_original_{name}({identity}) RENAME TO {name};
            """));
    }

    private sealed class Restore(Func<Task> restore) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync() => await restore().ConfigureAwait(false);
    }
}
