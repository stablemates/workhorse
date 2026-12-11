using System.Diagnostics.Metrics;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Testing;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// The enqueue counters of the queue (SM-2106). TypeScript and the JVM count each
/// <c>enqueue_many_v1</c> result in <c>workhorse.tasks.enqueue.outcomes</c>, by queue and outcome,
/// and each accepted request in <c>workhorse.tasks.enqueued</c>, by queue and task type.
/// </summary>
public sealed class EnqueueTelemetryTests(ScratchDatabase database) : TelemetryDatabaseCase(database)
{
    [Fact]
    public async Task CountsEachEnqueueOutcomeByQueue()
    {
        var queue = new Queue(DataSource, new QueueOptions { DefaultQueue = QueueName });
        var idempotent = new EnqueueOptions { Idempotency = new Idempotency { Key = "same" } };
        var debounce = new EnqueueOptions { Debounce = new Debounce { Key = "shared", Window = TimeSpan.FromMinutes(5) } };
        var throttle = new EnqueueOptions { Throttle = new Throttle { Key = "throttled", Window = TimeSpan.FromMinutes(5) } };
        // The key of a throttled task belongs to another coalescing mode, so a debounce cannot replace it.
        var rejected = new EnqueueOptions { Debounce = new Debounce { Key = "throttled", Window = TimeSpan.FromMinutes(5) } };
        foreach (var (taskType, options) in new[]
                 {
                     ("mail.send", idempotent), ("mail.send", idempotent),
                     ("mail.digest", debounce), ("mail.digest", debounce),
                     ("mail.throttled", throttle), ("mail.throttled", throttle),
                     ("mail.throttled", rejected),
                 })
        {
            await queue.EnqueueAsync<object?>(taskType, null, options, Token);
        }

        await queue.EnqueueManyAsync([new EnqueueRequest { TaskType = "batch" }, new EnqueueRequest { TaskType = "batch" }], Token);

        // An empty queue name goes to the default queue, and the counters name that queue.
        await queue.EnqueueAsync<object?>("empty.queue", null, new EnqueueOptions { Queue = "" }, Token);

        static Dictionary<string, object?> Outcome(string queue, string outcome) =>
            Tags((Names.QueueName, queue), (Names.EnqueueOutcome, outcome));
        AssertPoints("workhorse.tasks.enqueue.outcomes", [
            Outcome(QueueName, "accepted"), Outcome(QueueName, "replayed"),
            Outcome(QueueName, "accepted"), Outcome(QueueName, "replaced"),
            Outcome(QueueName, "accepted"), Outcome(QueueName, "coalesced"),
            Outcome(QueueName, "non_replaceable"),
            Outcome(QueueName, "accepted"), Outcome(QueueName, "accepted"),
            Outcome(QueueName, "accepted"),
        ]);
        AssertPoints("workhorse.tasks.enqueued", [
            Tags((Names.QueueName, QueueName), (Names.TaskType, "mail.send")),
            Tags((Names.QueueName, QueueName), (Names.TaskType, "mail.digest")),
            Tags((Names.QueueName, QueueName), (Names.TaskType, "mail.throttled")),
            Tags((Names.QueueName, QueueName), (Names.TaskType, "batch")),
            Tags((Names.QueueName, QueueName), (Names.TaskType, "batch")),
            Tags((Names.QueueName, QueueName), (Names.TaskType, "empty.queue")),
        ]);
        Assert.All(
            Recorder.Of("workhorse.tasks.enqueue.outcomes", measurement => Equals(measurement.Tags[Names.QueueName], QueueName)),
            point => Assert.Equal(1, point.Value));
        Assert.Equal(
            ("{request}", "Enqueue requests by PostgreSQL acceptance outcome"),
            (Recorder.Instruments["workhorse.tasks.enqueue.outcomes"].Unit, Recorder.Instruments["workhorse.tasks.enqueue.outcomes"].Description));
        Assert.Equal(
            ("{task}", "Tasks accepted for durable execution"),
            (Recorder.Instruments["workhorse.tasks.enqueued"].Unit, Recorder.Instruments["workhorse.tasks.enqueued"].Description));
        Recorder.AssertGoverned(Surface);
    }

    [Fact]
    public async Task KeepsTheEnqueueResultWhenAListenerThrows()
    {
        using var throwing = new MeterListener
        {
            InstrumentPublished = (instrument, listener) =>
            {
                if (instrument.Meter.Name == Instrumentation.Name && instrument.Name.StartsWith("workhorse.tasks.enqueue", StringComparison.Ordinal))
                {
                    listener.EnableMeasurementEvents(instrument);
                }
            },
        };
        throwing.SetMeasurementEventCallback<long>((_, _, tags, _) =>
        {
            foreach (var tag in tags)
            {
                if (tag.Key == Names.QueueName && Equals(tag.Value, QueueName))
                {
                    throw new InvalidOperationException("listener failed");
                }
            }
        });
        throwing.Start();

        var result = await new Queue(DataSource, new QueueOptions { DefaultQueue = QueueName }).EnqueueAsync<object?>("mail.send", null, new EnqueueOptions(), Token);

        Assert.Equal(EnqueueOutcome.Accepted, result.Outcome);
    }
}
