using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace Workhorse.Internal.Telemetry;

/// <summary>
/// The <c>workhorse.enqueue</c> span, the enqueue counters, and the
/// <c>workhorse.tasks.cancellation</c> counter of the queue, as the TypeScript and JVM queues record
/// them.
/// </summary>
internal static class QueueTelemetry
{
    /// <summary>
    /// Holds the two enqueue counters in their own static class, as <see cref="AdminTelemetry"/>
    /// holds the redrive counter. A listener can throw when the meter publishes a counter. Then only
    /// this class stays broken, and the enqueue counts are lost. The spans and the other
    /// instruments of <see cref="Instrumentation"/> stay usable.
    /// </summary>
    internal static class EnqueueCounters
    {
        internal static readonly Counter<long> Outcomes =
            Instrumentation.Meter.CreateCounter<long>(
                "workhorse.tasks.enqueue.outcomes", "{request}", "Enqueue requests by PostgreSQL acceptance outcome");

        internal static readonly Counter<long> Enqueued =
            Instrumentation.Meter.CreateCounter<long>("workhorse.tasks.enqueued", "{task}", "Tasks accepted for durable execution");
    }

    /// <summary>
    /// Counts one <c>enqueue_many_v1</c> result, as TypeScript and the JVM do: each result in
    /// <c>workhorse.tasks.enqueue.outcomes</c>, by queue and outcome, and an accepted result in
    /// <c>workhorse.tasks.enqueued</c>, by queue and task type (SM-2106). The queue calls this after
    /// PostgreSQL returned the result, so a listener that throws does not change the enqueue result,
    /// and that value is lost. An outer caller transaction can still roll back.
    /// </summary>
    internal static void Enqueue(string queue, string taskType, EnqueueOutcome outcome)
    {
        // The first access to EnqueueCounters publishes the counters, and a listener can throw
        // there too, so each check is inside its guard.
        try
        {
            var outcomes = EnqueueCounters.Outcomes;
            if (outcomes.Enabled)
            {
                outcomes.Add(
                    1,
                    new KeyValuePair<string, object?>(Names.QueueName, queue),
                    new KeyValuePair<string, object?>(Names.EnqueueOutcome, Outcome(outcome)));
            }
        }
        catch (Exception)
        {
            // A meter listener can throw. The enqueue result does not change.
        }

        if (outcome != EnqueueOutcome.Accepted)
        {
            return;
        }

        try
        {
            var enqueued = EnqueueCounters.Enqueued;
            if (enqueued.Enabled)
            {
                enqueued.Add(
                    1,
                    new KeyValuePair<string, object?>(Names.QueueName, queue),
                    new KeyValuePair<string, object?>(Names.TaskType, taskType));
            }
        }
        catch (Exception)
        {
            // A meter listener can throw. The enqueue result does not change.
        }
    }

    /// <summary>
    /// Counts one <c>cancel_v1</c> result by its durable <paramref name="status"/>. The queue calls
    /// this after PostgreSQL made the cancellation durable, so a listener that throws does not
    /// change the cancel result, and the count is lost.
    /// </summary>
    internal static void Cancellation(string status)
    {
        // The first access to Instrumentation publishes its instruments, and a listener can throw
        // there too, so the check is inside the guard.
        try
        {
            if (Instrumentation.TasksCancellation.Enabled)
            {
                Instrumentation.TasksCancellation.Add(1, new KeyValuePair<string, object?>(Names.CancellationStatus, status));
            }
        }
        catch (Exception)
        {
            // A meter listener can throw. The cancel result does not change.
        }
    }

    /// <summary>
    /// Starts the span around one enqueue or one batch enqueue. It names the queue when every
    /// request names the same one, the task type of a single request, and the count. A request
    /// without a queue goes to <paramref name="defaultQueue"/>. The requests are read only when a
    /// listener samples the span.
    /// </summary>
    internal static Activity? StartEnqueue<T>(IReadOnlyList<T> requests, string defaultQueue, Func<T, string?> queue, Func<T, string> taskType)
    {
        var span = Instrumentation.StartSpan(Names.SpanEnqueue);
        if (span is not { IsAllDataRequested: true })
        {
            return span;
        }

        string? shared = null;
        for (var index = 0; index < requests.Count; index++)
        {
            var named = queue(requests[index]);
            named = string.IsNullOrEmpty(named) ? defaultQueue : named;
            if (index == 0)
            {
                shared = named;
            }
            else if (!string.Equals(shared, named, StringComparison.Ordinal))
            {
                shared = null;
                break;
            }
        }

        if (shared is not null)
        {
            span.SetTag(Names.QueueName, shared);
        }

        if (requests.Count == 1)
        {
            span.SetTag(Names.TaskType, taskType(requests[0]));
        }

        span.SetTag(Names.EnqueueCount, (long)requests.Count);
        return span;
    }

    /// <summary>Records the result of a single enqueue on its span.</summary>
    internal static void Enqueued(Activity? span, IReadOnlyList<EnqueueResult> results)
    {
        if (span is not { IsAllDataRequested: true } || results.Count != 1)
        {
            return;
        }

        span.SetTag(Names.TaskId, results[0].TaskId.ToString());
        span.SetTag(Names.EnqueueOutcome, Outcome(results[0].Outcome));
    }

    /// <summary>
    /// Marks the span as failed with the simple name of <paramref name="error"/>, as the JVM queue
    /// does.
    /// </summary>
    internal static void Failed(Activity? span, Exception error) => Instrumentation.RecordError(span, error.GetType().Name);

    /// <summary>The outcome as the snake-case value of the other SDKs.</summary>
    private static string Outcome(EnqueueOutcome outcome) => outcome switch
    {
        EnqueueOutcome.Accepted => "accepted",
        EnqueueOutcome.Replayed => "replayed",
        EnqueueOutcome.Replaced => "replaced",
        EnqueueOutcome.NonReplaceable => "non_replaceable",
        EnqueueOutcome.Coalesced => "coalesced",
        _ => "unknown",
    };
}
