using System.Diagnostics;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// The error status of the worker spans that an error leaves (SM-2113, SM-2117). As the TypeScript
/// <c>withSpan</c> does, the span gets the error status and one <c>exception</c> event with only
/// <c>exception.type</c> and <c>exception.escaped</c>.
/// </summary>
/// <remarks>
/// Each test replaces one function of the database of this class with a function that raises an
/// error, so no other class uses that database. The run goes inside a caller activity of the test,
/// so its maintenance spans carry a trace that no parallel test shares.
/// </remarks>
public sealed class WorkerSpanErrorTelemetryTests(ScratchDatabase database) : TelemetryDatabaseCase(database)
{
    [Theory]
    [InlineData("claim_many_v2")]
    [InlineData("complete_v1")]
    [InlineData("fail_v2")]
    [InlineData("tick_v1")]
    [InlineData("run_maintenance_v1")]
    public async Task AFailedStatementMarksEachSpanThatItLeaves(string function)
    {
        var taskId = await EnqueueAsync("email.send", new EnqueueOptions { MaxAttempts = 1 });
        Exception error;
        ActivityTraceId trace;
        await using (await FailingFunctionAsync(function))
        {
            await using var worker = new Worker(DataSource, Options(QueueName, options =>
            {
                options.PollingOnly = true;
                options.PollInterval = TimeSpan.FromMilliseconds(10);
                options.DisableRegistry = true;
                options.MaintenanceInterval = TimeSpan.FromHours(1);
            }));
            worker.Handle<object?, object?>("email.send", (_, _) => function == "fail_v2"
                ? throw new InvalidOperationException("the handler failed")
                : Task.FromResult<object?>(null));
            using var caller = TelemetryRecorder.Caller.StartActivity("caller")!;
            trace = caller.TraceId;
            error = await Assert.ThrowsAnyAsync<Exception>(() => worker.RunOnceAsync(Token));
        }

        var errorType = error.GetType().FullName!;
        bool OfTask(Activity span) => Equals(span.GetTagItem(Names.TaskId), taskId.ToString());
        var marked = function switch
        {
            "claim_many_v2" => [Single(Names.SpanClaim, span => Equals(span.GetTagItem(Names.QueueName), QueueName))],
            "complete_v1" => [Single(Names.SpanComplete, OfTask)],
            "fail_v2" => [Single(Names.SpanRetry, OfTask)],
            _ => new[]
            {
                Single(Names.SpanMaintenance, span => span.TraceId == trace),
                Single(Names.SpanRecovery, span => span.TraceId == trace),
            },
        };
        foreach (var span in marked)
        {
            Assert.Equal(ActivityStatusCode.Error, span.Status);
            Assert.Null(span.StatusDescription);
            var exception = Assert.Single(span.Events);
            Assert.Equal("exception", exception.Name);
            Assert.Equal(
                [new KeyValuePair<string, object?>("exception.type", errorType), new KeyValuePair<string, object?>("exception.escaped", false)],
                exception.Tags);
        }
    }

    [Fact]
    public async Task AWorkerSpanWithoutAnErrorKeepsTheUnsetStatus()
    {
        var taskId = await EnqueueAsync("email.send");
        await using var worker = new Worker(DataSource, Options(QueueName, options =>
        {
            options.PollingOnly = true;
            options.DisableRegistry = true;
        }));
        worker.Handle<object?, object?>("email.send", (_, _) => Task.FromResult<object?>(null));
        ActivityTraceId trace;
        using (var caller = TelemetryRecorder.Caller.StartActivity("caller")!)
        {
            trace = caller.TraceId;
            Assert.True(await worker.RunOnceAsync(Token));
        }

        foreach (var span in new[]
        {
            Single(Names.SpanClaim, span => Equals(span.GetTagItem(Names.TaskId), taskId.ToString())),
            Single(Names.SpanComplete, span => Equals(span.GetTagItem(Names.TaskId), taskId.ToString())),
            Single(Names.SpanMaintenance, span => span.TraceId == trace),
            Single(Names.SpanRecovery, span => span.TraceId == trace),
        })
        {
            Assert.Equal(ActivityStatusCode.Unset, span.Status);
            Assert.Empty(span.Events);
        }
    }
}
