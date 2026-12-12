using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Npgsql;
using Workhorse.Internal;
using Workhorse.Internal.Database;
using Workhorse.Internal.Runtime;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Testing;

namespace Workhorse.Tests.Conformance;

/// <summary>
/// Drives the failures and runtime fixtures through <see cref="Worker"/> against a scratch
/// database. The counterpart of the JVM <c>RuntimeFixtures</c>. The runner injects faults around
/// the worker's statements through <see cref="Intercept"/>, or into installed functions, never into
/// the worker itself.
/// </summary>
internal sealed class RuntimeFixtures : IAsyncDisposable
{
    /// <summary>The .NET slices that are still open. A listed fixture names one of them.</summary>
    internal static readonly IReadOnlySet<string> OpenSlices = new HashSet<string>(StringComparer.Ordinal);

    /// <summary>The C# key of the language maps in <c>protocol/v1</c>.</summary>
    private const string Language = "csharp";

    /// <summary>
    /// Runtime fixtures that need a surface an open .NET slice owns, by fixture ID. Each one is also
    /// on the expected-unsupported list with the same slice.
    /// </summary>
    private static readonly Dictionary<string, string> Gaps = new(StringComparer.Ordinal);

    private static readonly Dictionary<CancelReason, string> CancelNames = new()
    {
        [CancelReason.Requested] = "CancellationRequestedError",
        [CancelReason.DeadlineExceeded] = "DeadlineExceededError",
        [CancelReason.ExecutionTimeout] = "ExecutionTimeoutError",
        [CancelReason.LeaseLost] = "LeaseLostError",
    };

    /// <summary>
    /// Puts a wrapper in front of <c>expire_owned_telemetry_v1</c>. The wrapper writes each answer to
    /// <c>workhorse.test_expiry_answers</c>, so the test can read what the worker got.
    /// </summary>
    private const string RecordExpiryAnswers = """
        ALTER FUNCTION workhorse.expire_owned_telemetry_v1(uuid, text, bigint)
          RENAME TO expire_owned_telemetry_v1_recorded;
        CREATE TABLE workhorse.test_expiry_answers (answered bigserial PRIMARY KEY, fence_token bigint, status text);
        DO $$
        BEGIN
          EXECUTE format(
            'CREATE FUNCTION workhorse.expire_owned_telemetry_v1(p_task_id uuid, p_worker_id text, '
              || 'p_fence_token bigint) RETURNS %s LANGUAGE sql AS %L',
            pg_get_function_result(
              'workhorse.expire_owned_telemetry_v1_recorded(uuid, text, bigint)'::regprocedure),
            'WITH answer AS (SELECT * FROM workhorse.expire_owned_telemetry_v1_recorded('
              || 'p_task_id, p_worker_id, p_fence_token)), '
              || 'recorded AS (INSERT INTO workhorse.test_expiry_answers (fence_token, status) '
              || 'SELECT p_fence_token, answer.status FROM answer) SELECT * FROM answer');
        END
        $$
        """;

    private const string StopRecordingExpiryAnswers = """
        DROP FUNCTION workhorse.expire_owned_telemetry_v1(uuid, text, bigint);
        ALTER FUNCTION workhorse.expire_owned_telemetry_v1_recorded(uuid, text, bigint)
          RENAME TO expire_owned_telemetry_v1;
        DROP TABLE workhorse.test_expiry_answers
        """;

    private const string FirstExpiryAnswer =
        "SELECT status FROM workhorse.test_expiry_answers ORDER BY answered LIMIT 1";

    /// <summary>
    /// Reads the first answer of each attempt, in attempt order. Each claim takes a new fence token, so
    /// the token names the attempt.
    /// </summary>
    private const string FirstExpiryAnswerOfEachAttempt =
        "SELECT DISTINCT ON (fence_token) status FROM workhorse.test_expiry_answers ORDER BY fence_token, answered";

    /// <summary>
    /// A maintenance tick calls <c>timeout_owned_v1</c> for an overdue attempt. This statement does the
    /// same after it waits until PostgreSQL's clock reaches the attempt timeout.
    /// </summary>
    private static string TimeOutWhenDue(Guid taskId) =>
        "WITH due AS (SELECT task_id, worker_id, fence_token, pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM "
        + "attempt_timeout_at - clock_timestamp())) + 0.01) FROM workhorse.task_runtime "
        + $"WHERE task_id = '{taskId}' AND state = 'active') "
        + "SELECT workhorse.timeout_owned_v1(task_id, worker_id, fence_token)::text FROM due";

    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(10);

    /// <summary>
    /// The shutdown grace of the release-wait worker. It ends before <see cref="Patience"/>, so a run
    /// whose stop comes during a stalled claim returns before the runner stops its wait.
    /// </summary>
    private static readonly TimeSpan ReleaseWaitShutdownGrace = TimeSpan.FromSeconds(5);

    /// <summary>
    /// A wait for a handler to start that measures nothing and only stops a fixture that would hang.
    /// It is longer than the worker's startup budget of <c>max(heartbeat, 5 s)</c>, after which the
    /// worker still ticks and claims.
    /// </summary>
    private static readonly TimeSpan StartGuard = TimeSpan.FromSeconds(15);

    private readonly ConformanceDatabase _database;
    private readonly OrderedDictionary<string, object?> _envelope;
    private readonly Queue _queue;
    private readonly List<Func<Task>> _cleanups = [];

    internal RuntimeFixtures(ConformanceDatabase database, string protocol)
    {
        _database = database;
        _envelope = Runner.Object(Runner.Object(Json.Parse(File.ReadAllText(Path.Combine(protocol, "failures.json"))), "failures")["envelope"], "envelope");
        _queue = new Queue(database.DataSource);
    }

    /// <summary>Why no C# adapter can run <paramref name="fixture"/> yet, or <c>null</c> when one can.</summary>
    internal static string? Gap(OrderedDictionary<string, object?> fixture) => Gaps.GetValueOrDefault(Runner.Text(fixture.GetValueOrDefault("id")));

    /// <summary>
    /// Why the fixture does not apply to C#, or null. A shutdown-cancellation fixture names each SDK
    /// that runs it, and a handler panic exists only in Go and Rust.
    /// </summary>
    internal static string? OutsideCSharp(OrderedDictionary<string, object?> fixture) =>
        fixture.GetValueOrDefault("kind") is "shutdown-cancellation" && !Get(fixture, "shutdownBehavior").ContainsKey(Language)
            ? "the fixture names no C# shutdown behavior"
            : null;

    internal async Task RunAsync(OrderedDictionary<string, object?> fixture)
    {
        try
        {
            await DispatchAsync(fixture);
        }
        catch (Exception error) when (error is not Failure)
        {
            throw new Failure($"{error.GetType().Name}: {error.Message}");
        }
        finally
        {
            await CleanUpAsync();
        }
    }

    public async ValueTask DisposeAsync() => await CleanUpAsync();

    private Task DispatchAsync(OrderedDictionary<string, object?> fixture) =>
        fixture.GetValueOrDefault("kind") switch
        {
            "trace-propagation" => TraceAsync(fixture),
            "cooperative-cancellation" => CancellationAsync(fixture),
            "expiration" => fixture.GetValueOrDefault("databaseTimesOutFirst") is true || (long)fixture["localClockLeadMs"]! > 0
                ? RecordedExpirationAsync(fixture)
                : ExpirationAsync(fixture),
            "heartbeat-cadence" => HeartbeatCadenceAsync(fixture),
            "poll-cadence" => PollCadenceAsync(fixture),
            "graceful-drain" => GracefulDrainAsync(fixture),
            "budget-admission-race" => BudgetRaceAsync(fixture),
            "missing-handler" => UnfilteredClaimAsync(fixture, MissingHandlerAsync),
            "release-wait" => UnfilteredClaimAsync(fixture, ReleaseWaitAsync),
            "release-run" => UnfilteredClaimAsync(fixture, ReleaseRunAsync),
            "type-filtered-claim" => TypeFilteredClaimAsync(fixture),
            "subscription-recovery" => SubscriptionRecoveryAsync(fixture),
            "json-round-trip" => JsonRoundTripAsync(fixture),
            "checkpoint-no-value" => CheckpointNoValueAsync(fixture),
            "durable-script" => new DurableScript(_database.Builder, _database.DataSource).RunAsync(fixture, "all"),
            "oversized-result" => OversizedResultAsync(fixture),
            "oversized-checkpoint" => OversizedCheckpointAsync(fixture),
            "result-contract-failure" => ResultContractFailureAsync(fixture),
            "shutdown-cancellation" => ShutdownCancellationAsync(fixture),
            "heartbeat-failure" => HeartbeatFailureAsync(fixture),
            "heartbeat-busy" => HeartbeatBusyAsync(fixture),
            "maintenance-phase-error" => MaintenancePhaseErrorAsync(fixture),
            "slot-refill" => SlotRefillAsync(fixture),
            "queue-fairness" => QueueFairnessAsync(fixture),
            "queue-fairness-cost" => QueueFairnessCostAsync(fixture),
            "batch" => BatchAsync(fixture),
            "suspension-replay" => SuspensionReplayAsync(fixture),
            "suspension-race" => SuspensionRaceAsync(fixture),
            "lease-loss" => LeaseLossAsync(fixture),
            "refused-completion" => RefusedCompletionAsync(fixture),
            "replay-conflict" => ReplayConflictAsync(fixture),
            var kind => throw new Failure($"unknown runtime fixture kind {Matcher.Render(kind)}"),
        };

    // ----- failures ------------------------------------------------------------------------------

    /// <summary>The error that a failures fixture declares by name. Its type name is the envelope name.</summary>
    private sealed class PaymentDeclined(string message) : Exception(message);

    /// <summary>
    /// The message a failures fixture describes: text, or an array of text parts and unpaired
    /// surrogates. A C# string holds an unpaired surrogate as one <see cref="char"/>.
    /// </summary>
    private static string FixtureMessage(object? message)
    {
        if (message is string text)
        {
            return text;
        }

        var built = new StringBuilder();
        foreach (var part in (List<object?>)message!)
        {
            if (part is string piece)
            {
                built.Append(piece);
                continue;
            }

            var described = Runner.Object(part, "message part");
            if (described.GetValueOrDefault("repeat") is string repeat)
            {
                built.Insert(built.Length, repeat, checked((int)(long)described["count"]!));
                continue;
            }

            var unit = Runner.Text(described["unpairedSurrogate"]);
            built.Append((char)int.Parse(unit, NumberStyles.HexNumber, CultureInfo.InvariantCulture));
        }

        return built.ToString();
    }

    internal async Task FailureAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = $"failures-{Runner.Text(fixture["id"])}";
        var taskId = await EnqueueAsync("protocol.failure", Json.Members(), Options(name) with { MaxAttempts = 1 });
        var redacted = fixture.GetValueOrDefault("redactErrorDetails") is true;
        if (redacted)
        {
            await UpdateAsync($"UPDATE workhorse.task SET payload_redact_keys = ARRAY['secret'] WHERE id = '{taskId}'");
        }

        var declared = Runner.Object(fixture.GetValueOrDefault("error"), "error");
        var message = FixtureMessage(declared["message"]);
        var declaresStack = declared.GetValueOrDefault("declaresStack") is true;
        bool? handedStack = null;
        var sent = new ConcurrentQueue<object?>();

        // PostgreSQL also redacts, so the runner reads the envelope before it leaves the worker.
        var hook = new Intercept.Callbacks(before: call =>
        {
            if (call.Is(SqlCatalogue.FailV2))
            {
                sent.Enqueue(Json.Parse((string)call.Parameter(4)!));
            }
        });
        await using (var pool = Intercept.Create(_database, hook))
        {
            await using var subject = new Worker(pool.DataSource, BaseOptions(name, $"dotnet-{name}"));
            subject.Handle<JsonElement>("protocol.failure", (_, _) =>
            {
                // An error that names nothing is a System.Exception in C#, whose name is the generic name.
#pragma warning disable CA2201
                var error = declared.GetValueOrDefault("declaresName") is true ? new PaymentDeclined(message) : new Exception(message);
#pragma warning restore CA2201
                // An exception that was never thrown has no stack trace.
                if (declaresStack)
                {
                    try
                    {
                        throw error;
                    }
                    catch (Exception thrown)
                    {
                        error = thrown;
                    }
                }

                handedStack = error.StackTrace is not null;
                return Task.FromException(error);
            });
            Failure.Check(await subject.RunOnceAsync(), "the worker did not run the failing task");
        }

        Failure.Check(handedStack == declaresStack, $"the handler raised an error with a stack {handedStack}, want declaresStack {declaresStack}");
        Failure.Check(sent.Count == 1, $"the worker sent {sent.Count} fail_v2 calls, want 1");
        var stored = Json.Parse((await ValueAsync($"SELECT error::text FROM workhorse.task_outcome WHERE task_id = '{taskId}'"))!);
        FailureEnvelope(fixture, "sent", Runner.Object(sent.Single(), "sent envelope"));
        FailureEnvelope(fixture, "stored", Runner.Object(stored, "stored envelope"));
    }

    private void FailureEnvelope(OrderedDictionary<string, object?> fixture, string label, OrderedDictionary<string, object?> stored)
    {
        var redacted = fixture.GetValueOrDefault("redactErrorDetails") is true;
        var expected = Runner.Object(fixture.GetValueOrDefault("envelope"), "envelope");
        var limits = Runner.Object(_envelope["limits"], "limits");
        var fields = Runner.Strings(_envelope[redacted ? "redactedFields" : "fields"]).ToHashSet(StringComparer.Ordinal);
        if (expected.GetValueOrDefault("truncated") is true)
        {
            fields.Add(Runner.Text(limits["truncatedField"]));
            Failure.Check(stored.GetValueOrDefault("truncated") is true, $"{label} envelope truncated {Matcher.Render(stored.GetValueOrDefault("truncated"))}, want true");
        }

        Failure.Check(fields.SetEquals(stored.Keys), $"{label} envelope fields [{string.Join(", ", stored.Keys)}], want [{string.Join(", ", fields)}]");
        foreach (var field in new[] { "name", "message", "stack" })
        {
            if (stored.GetValueOrDefault(field) is string text)
            {
                var bytes = Encoding.UTF8.GetByteCount(text);
                var limit = (long)limits[field]!;
                Failure.Check(bytes <= limit, $"{label} envelope {field} has {bytes} bytes, above its limit of {limit}");
            }
        }
        var want = expected.GetValueOrDefault("name");
        if (want is "$generic")
        {
            want = Runner.Object(_envelope["genericName"], "genericName").GetValueOrDefault(Language);
        }

        Failure.Check(Matcher.Same(stored.GetValueOrDefault("name"), want), $"{label} envelope name {Matcher.Render(stored.GetValueOrDefault("name"))}, want {Matcher.Render(want)}");
        Failure.Check(
            Matcher.Same(stored.GetValueOrDefault("message"), FixtureMessage(expected.GetValueOrDefault("message"))),
            $"{label} envelope message {Matcher.Render(stored.GetValueOrDefault("message"))}, want {Matcher.Render(expected.GetValueOrDefault("message"))}");
        var stack = stored.GetValueOrDefault("stack");
        switch (expected.GetValueOrDefault("stack"))
        {
            case "string":
                Failure.Check(stack is string { Length: > 0 }, $"{label} envelope stack is not a string");
                break;
            case "stringOrNull":
                Failure.Check(stack is null or string, $"{label} envelope stack is neither a string nor null");
                break;
            default:
                break;
        }

        foreach (var character in Runner.Strings(_envelope["forbiddenNameCharacters"]))
        {
            Failure.Check(
                !Runner.Text(stored.GetValueOrDefault("name")).Contains(character, StringComparison.Ordinal),
                $"{label} envelope name {Runner.Text(stored.GetValueOrDefault("name"))} contains {character}");
        }
    }

    // ----- fixtures ------------------------------------------------------------------------------

    private async Task CancellationAsync(OrderedDictionary<string, object?> fixture)
    {
        var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(QueueName(fixture)));
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var reasons = new ConcurrentQueue<string?>();
        var grace = TimeSpan.Zero;
        await using var pool = Intercept.Create(_database, Intercept.Hook.None);
        // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1802).
        var subject = NewWorker(pool, fixture, options =>
        {
            options.Lease = Millis(fixture, "leaseMs");
            options.Heartbeat = Millis(fixture, "heartbeatMs");
            grace = options.ShutdownGrace;
        });
        subject.Handle<JsonElement>(TaskType(fixture), async (context, _) =>
        {
            started.TrySetResult();
            await WaitForCancellationAsync("the cancellation never reached the handler", context.CancellationToken);
            reasons.Enqueue(CancelNames.GetValueOrDefault(context.CancelReason ?? CancelReason.Suspended));
            context.CancellationToken.ThrowIfCancellationRequested();
        });
        var result = Running(subject, () => subject.RunOnceAsync());
        try
        {
            await Started(started, "the handler never started");
            var cancel = await _queue.CancelAsync(taskId, new CancelOptions { RequestedBy = "runtime-fixture", Reason = (string?)fixture.GetValueOrDefault("cancelReason") });
            Failure.Check(cancel.Status == CancelStatus.CancelRequested, $"cancel returned {cancel.Status}");
            Failure.Check(await JoinAsync(result), "the worker did not report the cancelled run");
        }
        finally
        {
            subject.Stop();
            await StoppedAsync(result, grace);
        }

        Failure.Check(reasons.SequenceEqual([fixture.GetValueOrDefault("expectedAbortReason") as string]), $"abort reasons [{string.Join(", ", reasons)}]");
        await ExpectStateAsync(taskId, Get(fixture, "expectedState"));
        await ExpectOutcomesAsync(taskId, [fixture.GetValueOrDefault("expectedAttemptOutcome")]);
    }

    /// <summary>
    /// Records each answer to the expiry requests while the expiration attempts run. The runner shares
    /// its database between fixtures, so the wrapper ends with this fixture.
    /// </summary>
    private async Task RecordedExpirationAsync(OrderedDictionary<string, object?> fixture)
    {
        await UpdateAsync(RecordExpiryAnswers);
        try
        {
            await ExpirationAsync(fixture);

            // An attempt that PostgreSQL timed out first leaves the late local timer no active attempt.
            if (fixture.GetValueOrDefault("databaseTimesOutFirst") is true)
            {
                var first = await ValueAsync(FirstExpiryAnswer);
                Failure.Check(first == "stale", $"the first expiry answer {first}, want stale");
            }

            // A local timer that leads the database asks before the expiry, so PostgreSQL first answers
            // not_due. Without that answer, the fixture does not prove that the worker asks again.
            if ((long)fixture["localClockLeadMs"]! > 0)
            {
                var firstAnswers = (await RowsAsync(FirstExpiryAnswerOfEachAttempt))
                    .Select(row => Json.Object(row)!["status"] as string)
                    .ToList();
                var attempts = ((List<object?>)fixture["expectedAbortReasons"]!).Count;
                Failure.Check(
                    firstAnswers.SequenceEqual(Enumerable.Repeat("not_due", attempts)),
                    $"the first expiry answer of each attempt [{string.Join(", ", firstAnswers)}], want not_due");
            }
        }
        finally
        {
            await UpdateAsync(StopRecordingExpiryAnswers);
        }
    }

    /// <summary>
    /// The local timer reads the claimed row, so a claim that returns an earlier expiration models a
    /// clock that runs ahead of PostgreSQL. The runner wraps <c>claim_many_v2</c> in PostgreSQL to
    /// shift the value, because Npgsql has no hook that changes a value the worker reads.
    /// </summary>
    private async Task ExpirationAsync(OrderedDictionary<string, object?> fixture)
    {
        var deadline = fixture.GetValueOrDefault("mode") is "deadline";
        var duration = (long)fixture["durationMs"]!;
        var lead = (long)fixture["localClockLeadMs"]!;
        var options = Options(QueueName(fixture)) with
        {
            MaxAttempts = Runner.Int(fixture.GetValueOrDefault("maxAttempts")),
            RetryPolicy = RetryPolicy.Fixed(TimeSpan.Zero),
        };

        // The deadline budget starts after the claim, inside the claim wrapper. The placeholder only
        // has to be far enough away that the claim never skips the task.
        options = deadline
            ? options with { Deadline = DateTimeOffset.UtcNow.AddHours(1) }
            : options with { ExecutionTimeout = TimeSpan.FromMilliseconds(duration) };
        var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), options);
        var column = deadline ? "deadline_at" : "attempt_timeout_at";
        await ShiftClaimsAsync(taskId, column, lead, deadline ? duration : null);
        var reasons = new ConcurrentQueue<string?>();
        // The expiry PostgreSQL holds for each attempt, and its clock when the handler saw cancellation.
        var expiries = new ConcurrentQueue<string?>();
        var cancelledAt = new ConcurrentQueue<string?>();
        // The cancellation token of each attempt.
        var tokens = new ConcurrentQueue<CancellationToken>();
        var heartbeats = 0;
        Worker? holder = null;
        var hook = new Intercept.Callbacks(
            before: call =>
            {
                if (call.Is(SqlCatalogue.HeartbeatManyV2))
                {
                    Interlocked.Increment(ref heartbeats);
                }
            },
            after: call =>
            {
                if (call.Is(SqlCatalogue.HeartbeatManyV2))
                {
                    Interlocked.Decrement(ref heartbeats);
                }
            });
        await using var pool = Intercept.Create(_database, hook);
        await using var subject = NewWorker(pool, fixture, worker =>
        {
            worker.Lease = Millis(fixture, "leaseMs");
            worker.Heartbeat = Millis(fixture, "heartbeatMs");

            // A maintenance tick during the attempt can fail it in PostgreSQL first. Then the timer's
            // settlement answers stale, and the handler sees LeaseLost (SM-1684, SM-1687). With a
            // long interval only the first pass ticks, before its claim. Thus only the local timer
            // settles the attempt, except in a fixture that times out the attempt in PostgreSQL first.
            worker.MaintenanceInterval = TimeSpan.FromHours(1);
        });
        var timesOutFirst = fixture.GetValueOrDefault("databaseTimesOutFirst") is true;
        subject.Handle<JsonElement>(TaskType(fixture), async (context, _) =>
        {
            tokens.Enqueue(context.CancellationToken);
            expiries.Enqueue(await ValueAsync($"SELECT {column}::text FROM workhorse.task_runtime WHERE task_id = '{taskId}'"));
            if (timesOutFirst)
            {
                var timedOut = await ValueAsync(TimeOutWhenDue(taskId));
                Failure.Check(timedOut == "true", "PostgreSQL did not time out the attempt first");
            }

            await WaitForCancellationAsync("the expiration never reached the handler", context.CancellationToken);
            cancelledAt.Enqueue(await ValueAsync("SELECT clock_timestamp()::text"));
            reasons.Enqueue(CancelNames.GetValueOrDefault(context.CancelReason ?? CancelReason.Suspended));
            holder!.Pause();
            context.CancellationToken.ThrowIfCancellationRequested();
        });
        var injection = fixture.GetValueOrDefault("injection") is null ? null : Get(fixture, "injection");
        if (injection is not null)
        {
            subject.Handle<JsonElement>((string)fixture["followingTaskType"]!, (_, _) =>
            {
                holder!.Pause();
                return Task.CompletedTask;
            });
        }

        holder = subject;
        var runs = (List<object?>)fixture["expectedAfterRuns"]!;
        async Task RunAttemptsAsync()
        {
            for (var index = 0; index < runs.Count; index++)
            {
                // A heartbeat round that began before the last attempt settled holds the task's row
                // lock, and the claim skips a locked row.
                await EventuallyAsync("a heartbeat round outlived the previous attempt", 5, () => Volatile.Read(ref heartbeats) == 0);
                subject.Resume();
                Failure.Check(await subject.RunOnceAsync(), $"run {index + 1} did not run the task");
                await ExpectStateAsync(taskId, Runner.Object(runs[index], "expected"));
            }
        }

        if (injection is null)
        {
            await RunAttemptsAsync();
        }
        else
        {
            // The first expiry request fails. The worker asks again, and the runner holds that request
            // until it has seen that the handler still runs. The run then ends without an error.
            await InjectedBodyAsync(injection, async () =>
            {
                var run = Task.Run(RunAttemptsAsync);
                try
                {
                    var minimum = (long)fixture["expectedMinimumExpiryRequests"]!;
                    await EventuallyAsync("the worker did not ask again after the failed expiry request", 10, async () =>
                        long.Parse(await ValueAsync((string)injection["callsQuery"]!) ?? "0", CultureInfo.InvariantCulture) >= minimum);
                    Failure.Check(tokens.Count == 1 && tokens.All(token => !token.IsCancellationRequested), "a cancellation before PostgreSQL confirms the expiry");
                }
                finally
                {
                    await UpdateAsync((string)injection["release"]!);
                }

                await JoinAsync(run);
            });

            // The same worker claims the next task and completes it.
            var following = await EnqueueAsync((string)fixture["followingTaskType"]!, Json.Members(), Options(QueueName(fixture)));
            await EventuallyAsync("a heartbeat round outlived the previous attempt", 5, () => Volatile.Read(ref heartbeats) == 0);
            subject.Resume();
            Failure.Check(await subject.RunOnceAsync(), "the worker did not run the following task");
            await ExpectStateAsync(following, Get(fixture, "expectedFollowingState"));
        }

        Failure.Check(Matcher.Same(reasons.Cast<object?>().ToList(), fixture.GetValueOrDefault("expectedAbortReasons")), $"abort reasons [{string.Join(", ", reasons)}]");

        // Both times come from the database clock, so the worker clock cannot move either one.
        Failure.Check(expiries.Count == cancelledAt.Count, $"{expiries.Count} attempts, {cancelledAt.Count} cancellations");
        var afterExpiry = new List<bool>();
        foreach (var (at, expiry) in cancelledAt.Zip(expiries))
        {
            afterExpiry.Add(await ValueAsync($"SELECT ('{at}'::timestamptz >= '{expiry}'::timestamptz)::text") == "true");
        }

        var expected = (bool)fixture["expectedCancelledAfterDatabaseExpiry"]!;
        Failure.Check(afterExpiry.All(after => after == expected), $"cancellation after the database expiry: [{string.Join(", ", afterExpiry)}]");
        await ExpectOutcomesAsync(taskId, (List<object?>)fixture["expectedAttemptOutcomes"]!);
    }

    private async Task HeartbeatCadenceAsync(OrderedDictionary<string, object?> fixture)
    {
        await EnqueueAsync(TaskType(fixture), Json.Members(), Options(QueueName(fixture)));
        var handlerStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var releaseHandler = new ManualResetEventSlim();
        using var firstStarted = new ManualResetEventSlim();
        using var releaseFirst = new ManualResetEventSlim();
        var calls = 0;
        var active = 0;
        var overlap = 0;
        var heartbeat = (long)fixture["heartbeatMs"]!;
        var hook = new Intercept.Callbacks(
            before: call =>
            {
                if (!call.Is(SqlCatalogue.HeartbeatManyV2))
                {
                    return;
                }

                var number = Interlocked.Increment(ref calls);
                Maximum(ref overlap, Interlocked.Increment(ref active));
                if (number == 1)
                {
                    firstStarted.Set();
                    if (!releaseFirst.Wait(TimeSpan.FromSeconds(5)))
                    {
                        throw new InvalidOperationException("the first heartbeat was never released");
                    }
                }
            },
            after: call =>
            {
                if (call.Is(SqlCatalogue.HeartbeatManyV2))
                {
                    Interlocked.Decrement(ref active);
                }
            });
        var grace = TimeSpan.Zero;
        await using var pool = Intercept.Create(_database, hook);
        // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1802).
        var subject = NewWorker(pool, fixture, options =>
        {
            options.Lease = Millis(fixture, "leaseMs");
            options.Heartbeat = TimeSpan.FromMilliseconds(heartbeat);
            grace = options.ShutdownGrace;
        });
        // The fixture blocks the first round for three intervals in a client hook. A dedicated round
        // that outlives its bound of three quarters of the interval loses its connection, and a
        // replacement round runs (ADR 0071, rule 5). The fixture checks the round loop, so the driver
        // widens the bound of this heartbeat, which serves only this data source, to half the lease.
        subject.HeartbeatForTests.RoundBoundForTests = Monotonic.Millis((long)fixture["leaseMs"]! / 2);
        subject.Handle<JsonElement>(TaskType(fixture), async (_, _) =>
        {
            handlerStarted.TrySetResult();
            await WaitAsync(releaseHandler, "the handler was never released");
        });
        var result = Running(subject, () => subject.RunOnceAsync());
        try
        {
            await Started(handlerStarted, "the handler never started");
            Failure.Check(await Task.Run(() => firstStarted.Wait(TimeSpan.FromSeconds(5))), "no heartbeat started");
            await Task.Delay(TimeSpan.FromMilliseconds(heartbeat * 3));
            Failure.Check(Volatile.Read(ref calls) == (long)fixture["expectedCallsWhileBlocked"]!, $"{calls} heartbeats started while one was blocked");
            releaseFirst.Set();
            var minimum = (long)fixture["expectedMinimumCallsBeforeSettlement"]!;
            await EventuallyAsync("no heartbeat followed the blocked one", 10, () => Volatile.Read(ref calls) >= minimum);
            Failure.Check(Volatile.Read(ref overlap) == (long)fixture["expectedMaximumOverlap"]!, $"{overlap} heartbeats overlapped");
            releaseHandler.Set();
            Failure.Check(await JoinAsync(result), "the worker did not run the task");
        }
        finally
        {
            releaseFirst.Set();
            releaseHandler.Set();
            subject.Stop();
            await StoppedAsync(result, grace);
        }

        // An in-flight round can end after the attempt settles; it starts no new one.
        await EventuallyAsync("a heartbeat round outlived the attempt", 5, () => Volatile.Read(ref active) == 0);
        var settled = Volatile.Read(ref calls);
        await Task.Delay(TimeSpan.FromMilliseconds(heartbeat * 3));
        Failure.Check(Volatile.Read(ref calls) == settled, "heartbeats continued after the attempt settled");
    }

    /// <summary>
    /// Holds the worker after each empty claim until the driver releases it, so an uncounted poll
    /// cannot advance the backoff step that the delay is measured against.
    /// </summary>
    /// <remarks>
    /// The delay runs from the moment that the last empty claim returns to the worker to the start of
    /// the next claim. That span is the worker's own cadence.
    /// </remarks>
    private async Task PollCadenceAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        var polls = (long)fixture["emptyPollsBeforeEnqueue"]!;
        var maximum = (long)fixture["expectedMaximumDelayMs"]!;
        using var reached = new SemaphoreSlim(0);
        using var released = new SemaphoreSlim(0);
        var holding = 1;

        // Each claim_many_v2 call's start, its return to the worker, and whether it found a task.
        var claims = new ConcurrentQueue<(long Start, long End, long Rows)>();
        var starts = new ConcurrentDictionary<Intercept.Call, long>();
        var handled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var hook = new Intercept.Callbacks(
            before: call =>
            {
                if (call.Is(SqlCatalogue.ClaimManyV2))
                {
                    starts[call] = Stopwatch.GetTimestamp();
                }
            },
            after: call =>
            {
                if (!call.Is(SqlCatalogue.ClaimManyV2))
                {
                    return;
                }

                if (call.Rows == 0 && Volatile.Read(ref holding) == 1)
                {
                    reached.Release();
                    released.Wait(TimeSpan.FromSeconds(5));
                }

                starts.TryRemove(call, out var start);
                claims.Enqueue((start, Stopwatch.GetTimestamp(), call.Rows));
            });
        var grace = TimeSpan.Zero;
        await using (var pool = Intercept.Create(_database, hook))
        {
            // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1801).
            var subject = NewWorker(pool, fixture, options =>
            {
                options.PollInterval = Millis(fixture, "pollMs");
                grace = options.ShutdownGrace;
            });
            subject.Handle<JsonElement>(TaskType(fixture), (_, _) =>
            {
                handled.TrySetResult();
                return Task.CompletedTask;
            });
            var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
            try
            {
                for (var poll = 1; poll <= polls; poll++)
                {
                    Failure.Check(await reached.WaitAsync(TimeSpan.FromMilliseconds(maximum + 1000)), $"the worker did not complete empty poll {poll}");
                    if (poll == polls)
                    {
                        // A stall longer than one backoff step changes nothing for a held worker.
                        await Task.Delay(TimeSpan.FromMilliseconds((long)fixture["enqueueStallMs"]!));
                        await EnqueueAsync(TaskType(fixture), Json.Members(), Options(name));
                        Volatile.Write(ref holding, 0);
                    }

                    released.Release();
                }

                Failure.Check(await Completes(handled.Task, TimeSpan.FromMilliseconds(maximum + 1000)), "the worker never ran the enqueued task");
            }
            finally
            {
                Volatile.Write(ref holding, 0);
                released.Release();
                subject.Stop();
                await StoppedAsync(run, grace);
            }
        }

        var seen = claims.ToList();
        var found = seen.FindIndex(claim => claim.Rows > 0);
        Failure.Check(found > 0, "no claim_many_v2 call after an empty poll returned the enqueued task");
        var empty = seen.Take(found).Count(claim => claim.Rows == 0);
        Failure.Check(empty == polls, $"the worker claimed the task after {empty} empty polls, want {polls}");
        var delay = (long)Stopwatch.GetElapsedTime(seen[found - 1].End, seen[found].Start).TotalMilliseconds;
        var minimum = (long)fixture["expectedMinimumDelayMs"]!;
        Failure.Check(delay >= minimum && delay <= maximum, $"the claim after {polls} empty polls waited {delay} ms, want {minimum} to {maximum} ms");
    }

    private async Task GracefulDrainAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        var taskIds = new List<Guid>();
        for (long sequence = 0; sequence < (long)fixture["taskCount"]!; sequence++)
        {
            taskIds.Add(await EnqueueAsync(TaskType(fixture), Json.Members(("sequence", sequence)), Options(name)));
        }

        using var release = new ManualResetEventSlim();
        var active = 0;
        var expectedActive = (long)fixture["expectedActiveAtStop"]!;
        var grace = TimeSpan.Zero;
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1801).
            var subject = NewWorker(pool, fixture, options =>
            {
                options.Concurrency = checked((int)(long)fixture["concurrency"]!);
                options.PollInterval = TimeSpan.FromSeconds(5);
                grace = options.ShutdownGrace;
            });
            subject.Handle<JsonElement>(TaskType(fixture), async (_, _) =>
            {
                Interlocked.Increment(ref active);
                try
                {
                    await WaitAsync(release, "the handler was never released");
                }
                finally
                {
                    Interlocked.Decrement(ref active);
                }
            });
            var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
            try
            {
                await EventuallyAsync("the worker did not fill its slots", 10, () => Volatile.Read(ref active) == expectedActive);
                subject.Stop();
                Failure.Check(Volatile.Read(ref active) == expectedActive, "stop abandoned an active slot");
                await Task.Delay(TimeSpan.FromMilliseconds((long)fixture["settleCheckMs"]!));
                Failure.Check(!run.IsCompleted, "run returned before its handlers finished");
            }
            finally
            {
                release.Set();
                subject.Stop();
                // The fixture tests the drain, which ShutdownGrace bounds, so the grace stays. The
                // shared server can stall the completions of the drain for longer than Patience. Thus
                // the runner waits for the whole grace, and then for Patience (SM-1801).
                await StoppedAsync(run, grace);
            }

            await JoinAsync(run);
            Failure.Check(Volatile.Read(ref active) == 0, "slots remain active after the drain");
        }

        var states = new List<string?>();
        foreach (var taskId in taskIds)
        {
            states.Add((await StateAsync(taskId))["state"] as string);
        }

        Failure.Check(states.Count(state => state == "succeeded") == (long)fixture["expectedSucceeded"]!, $"states after the drain: [{string.Join(", ", states)}]");
        Failure.Check(states.Count(state => state == "ready") == (long)fixture["expectedReady"]!, $"states after the drain: [{string.Join(", ", states)}]");
    }

    /// <summary>
    /// A busy worker refills free slots with overlapping batched claims. Holding a claim keeps it in
    /// flight, so the next claim is observed while the first is open.
    /// </summary>
    private async Task SlotRefillAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        var concurrency = checked((int)(long)fixture["concurrency"]!);
        var taskCount = (long)fixture["taskCount"]!;
        var taskIds = new List<Guid>();
        for (long sequence = 0; sequence < taskCount; sequence++)
        {
            taskIds.Add(await EnqueueAsync(TaskType(fixture), Json.Members(("sequence", sequence)), Options(name)));
        }

        var gate = new Lock();
        var limits = new List<long>();
        var held = new List<ManualResetEventSlim>();
        var holding = false;
        var inFlight = 0;
        var overlapping = 0;
        var withTasks = 0;

        // `running` and `peak` count handler bodies, so the whole run shows that the concurrency holds.
        var started = new List<ManualResetEventSlim>();
        var open = false;
        var running = 0;
        var peak = 0;
        void ReleaseHeld()
        {
            List<ManualResetEventSlim> waiting;
            lock (gate)
            {
                holding = false;
                waiting = [.. held];
                held.Clear();
            }

            waiting.ForEach(latch => latch.Set());
        }

        void OpenAll()
        {
            List<ManualResetEventSlim> waiting;
            lock (gate)
            {
                open = true;
                waiting = [.. started];
                started.Clear();
            }

            waiting.ForEach(latch => latch.Set());
        }

        int Size<T>(List<T> list)
        {
            lock (gate)
            {
                return list.Count;
            }
        }

        var hook = new Intercept.Callbacks(
            before: call =>
            {
                if (!call.Is(SqlCatalogue.ClaimManyV2))
                {
                    return;
                }

                var release = new ManualResetEventSlim();
                lock (gate)
                {
                    limits.Add(Convert.ToInt64(call.Parameter(3), CultureInfo.InvariantCulture));
                    Maximum(ref overlapping, Interlocked.Increment(ref inFlight));
                    if (holding)
                    {
                        held.Add(release);
                    }
                    else
                    {
                        release.Set();
                    }
                }

                if (!release.Wait(TimeSpan.FromSeconds(10)))
                {
                    Interlocked.Decrement(ref inFlight);
                    throw new InvalidOperationException("a held claim was never released");
                }
            },
            after: call =>
            {
                if (call.Is(SqlCatalogue.ClaimManyV2))
                {
                    if (call.Rows > 0)
                    {
                        Interlocked.Increment(ref withTasks);
                    }

                    Interlocked.Decrement(ref inFlight);
                }
            });
        await using var pool = Intercept.Create(_database, hook);
        var grace = TimeSpan.Zero;
        // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1801).
        var subject = NewWorker(pool, fixture, options =>
        {
            options.Concurrency = concurrency;
            grace = options.ShutdownGrace;
        });
        subject.Handle<JsonElement>(TaskType(fixture), async (_, _) =>
        {
            var finished = new ManualResetEventSlim();
            bool blocked;
            lock (gate)
            {
                peak = Math.Max(peak, ++running);
                blocked = !open;
                if (blocked)
                {
                    started.Add(finished);
                }
            }

            try
            {
                if (blocked)
                {
                    await WaitAsync(finished, "the handler was never finished");
                }
            }
            finally
            {
                lock (gate)
                {
                    running--;
                }
            }
        });
        var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
        try
        {
            await EventuallyAsync("the worker did not fill its slots", 10, () => Size(started) == concurrency);
            lock (gate)
            {
                holding = true;
            }

            for (var finished = 1; finished <= 3; finished++)
            {
                ManualResetEventSlim first;
                lock (gate)
                {
                    first = started[0];
                    started.RemoveAt(0);
                }

                first.Set();
                if (finished == 2)
                {
                    // One more free slot is below the refill batch while the first refill is held.
                    await Task.Delay(TimeSpan.FromMilliseconds((long)fixture["settleCheckMs"]!));
                    Failure.Check(Size(limits) == 2, $"a single free slot started claim {Size(limits)}");
                }
                else
                {
                    var expected = finished == 1 ? 2 : 3;
                    await EventuallyAsync($"the worker did not start claim {expected}", 10, () => Size(limits) >= expected);
                }
            }

            List<object?> seen;
            lock (gate)
            {
                seen = [.. limits.Cast<object?>()];
            }

            Failure.Check(Matcher.Same(seen, fixture.GetValueOrDefault("expectedClaimLimits")), $"claim limits [{string.Join(", ", seen)}]");
            Failure.Check(Volatile.Read(ref overlapping) == (long)fixture["expectedOverlappingClaims"]!, $"{overlapping} claims overlapped");
            ReleaseHeld();
            OpenAll();
            await EventuallyAsync("the worker did not run every task", 20, async () =>
            {
                foreach (var taskId in taskIds)
                {
                    if ((await StateAsync(taskId))["state"] is not "succeeded")
                    {
                        return false;
                    }
                }

                return true;
            });
            var ratio = Volatile.Read(ref withTasks) / (double)taskCount;
            Failure.Check(ratio <= Convert.ToDouble(fixture["expectedMaximumClaimsPerTask"], CultureInfo.InvariantCulture), $"{ratio} claims per task");
            Failure.Check(peak == concurrency, $"{peak} handlers ran at once with concurrency {concurrency}");
        }
        finally
        {
            ReleaseHeld();
            OpenAll();
            subject.Stop();
            await StoppedAsync(run, grace);
        }
    }

    /// <summary>
    /// The injected <c>schedule_wait_v1</c> keeps the request of the worker in flight. Meanwhile the
    /// runner parks the task on its own connection, so the next heartbeat answers <c>stale</c>. Only
    /// then does the runner release the <c>scheduled</c> answer. The handler must stop at the wait
    /// although another outcome won first.
    /// </summary>
    private async Task SuspensionRaceAsync(OrderedDictionary<string, object?> fixture)
    {
        var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(QueueName(fixture)));
        var token = new TaskCompletionSource<CancellationToken>(TaskCreationOptions.RunContinuationsAsynchronously);
        var runsAfterWait = 0;
        var timeout = Millis(fixture, "cancellationTimeoutMs");
        var injection = Get(fixture, "injection");
        Worker? holder = null;
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            await using var subject = NewWorker(pool, fixture, worker =>
            {
                worker.Lease = Millis(fixture, "leaseMs");
                worker.Heartbeat = Millis(fixture, "heartbeatMs");
            });
            subject.Handle<JsonElement>(TaskType(fixture), async (context, _) =>
            {
                holder!.Pause();
                token.TrySetResult(context.CancellationToken);
                await context.SleepAsync((string)fixture["waitName"]!, Millis(fixture, "waitMs"));
                Interlocked.Increment(ref runsAfterWait);
            });
            holder = subject;
            await InjectedBodyAsync(injection, async () =>
            {
                var result = Running(subject, () => subject.RunOnceAsync());
                try
                {
                    var cancellation = await token.Task.WaitAsync(timeout);
                    await EventuallyAsync("the wait request never reached PostgreSQL", (long)timeout.TotalSeconds, async () =>
                        await ValueAsync((string)injection["requestedQuery"]!) == "true");
                    var committed = await ValueAsync((string)injection["commit"]!);
                    Failure.Check(committed == "scheduled", $"the wait that the runner commits: {Matcher.Render(committed)}");
                    await WaitForCancellationAsync("no stale heartbeat cancelled the handler", cancellation);
                }
                finally
                {
                    // The wait answer reaches the worker only after the stale heartbeat won.
                    await UpdateAsync((string)injection["release"]!);
                }

                await JoinAsync(result);
            });
        }

        Failure.Check(runsAfterWait == (long)fixture["expectedRunsAfterWait"]!, $"the code after the wait ran {runsAfterWait} times");
        await ExpectStateAsync(taskId, Get(fixture, "expectedState"));
        var attempts = await AttemptsAsync(taskId);
        Failure.Check(attempts == (long)fixture["expectedAttempts"]!, $"the task recorded {attempts} attempts");
    }

    /// <summary>
    /// A fused refill asks only its own queue. The cold queue's task must still run before the hot
    /// queue's backlog ends (ADR 0076, rule 17).
    /// </summary>
    private async Task QueueFairnessAsync(OrderedDictionary<string, object?> fixture)
    {
        var hot = $"{QueueName(fixture)}-hot";
        var cold = $"{QueueName(fixture)}-cold";
        await QueueFairnessQueuesAsync(fixture, hot, cold);
        var started = new ConcurrentQueue<string>();
        var hotHandler = Millis(fixture, "hotHandlerMs");
        await using var pool = Intercept.Create(_database, Intercept.Hook.None);
        var grace = TimeSpan.Zero;
        // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1801).
        var subject = NewWorker(pool, fixture, options =>
        {
            options.Queues = [hot, cold];
            options.Concurrency = checked((int)(long)fixture["concurrency"]!);
            grace = options.ShutdownGrace;
        });
        subject.Handle<JsonElement>(TaskType(fixture), async (context, _) =>
        {
            started.Enqueue(context.Task.Queue);
            if (context.Task.Queue == hot)
            {
                await Task.Delay(hotHandler);
            }
        });
        var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
        try
        {
            // The cold task arrives while fused refills already hold the slots, so the result does not
            // depend on which queue the first plain claim asks.
            var coldAfter = (long)fixture["coldEnqueueAfterHotStarts"]!;
            await EventuallyAsync($"{Runner.Text(fixture["id"])} started fewer than {coldAfter} hot tasks", 7, () => started.Count >= coldAfter);
            await EnqueueAsync(TaskType(fixture), Json.Members(("cold", true)), Options(cold));
            await EventuallyAsync($"{Runner.Text(fixture["id"])} never ran the cold task", 7, () => started.Contains(cold));
            var position = started.ToList().IndexOf(cold);
            Failure.Check(
                position <= (long)fixture["expectedMaximumHotTasksBeforeCold"]!,
                $"{position} hot tasks started before the cold task");
        }
        finally
        {
            subject.Stop();
            await StoppedAsync(run, grace);
        }
    }

    /// <summary>
    /// Puts the hot and the cold queue of a queue-fairness fixture on the fast tier, and enqueues the
    /// hot backlog.
    /// </summary>
    private async Task QueueFairnessQueuesAsync(OrderedDictionary<string, object?> fixture, string hot, string cold)
    {
        await using (var connection = await _database.DataSource.OpenConnectionAsync())
        {
            foreach (var queue in new[] { hot, cold })
            {
                await Sql.RowsAsync(
                    connection,
                    SqlCatalogue.SetQueueTierV1,
                    [Parameters.Text(queue), Parameters.Text("fast"), Parameters.Text("runtime-fixture"), Parameters.Text(Runner.Text(fixture["id"]))],
                    CancellationToken.None);
            }
        }

        var hotTaskCount = (long)fixture["hotTaskCount"]!;
        for (long sequence = 0; sequence < hotTaskCount; sequence++)
        {
            await EnqueueAsync(TaskType(fixture), Json.Members(("sequence", sequence)), Options(hot));
        }
    }

    /// <summary>
    /// A worker with a refill batch above 1 runs a hot backlog beside an empty cold queue. The
    /// injection records and delays each plain claim. A completion during that delay must still refill
    /// its own slot, or each plain claim after a fairness skip leaves free slots for the next one, and
    /// the worker stays in plain claims (ADR 0076, SM-1833 amendment).
    /// </summary>
    private async Task QueueFairnessCostAsync(OrderedDictionary<string, object?> fixture)
    {
        var hot = $"{QueueName(fixture)}-hot";
        var cold = $"{QueueName(fixture)}-cold";
        await QueueFairnessQueuesAsync(fixture, hot, cold);
        var hotHandler = Millis(fixture, "hotHandlerMs");
        var hotStarts = 0;
        (long Total, long Plain, long Zero) counts = default;
        await using var pool = Intercept.Create(_database, Intercept.Hook.None);
        var grace = TimeSpan.Zero;
        // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1801).
        var subject = NewWorker(pool, fixture, options =>
        {
            options.Queues = [hot, cold];
            options.Concurrency = checked((int)(long)fixture["concurrency"]!);
            options.PollInterval = Millis(fixture, "pollMs");
            grace = options.ShutdownGrace;
        });
        subject.Handle<JsonElement>(TaskType(fixture), async (_, _) =>
        {
            Interlocked.Increment(ref hotStarts);
            await Task.Delay(hotHandler);
        });
        await InjectedBodyAsync(Get(fixture, "injection"), async () =>
        {
            var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
            try
            {
                // A slow start must not count: the window starts once every slot ran a hot task.
                var slots = (long)fixture["concurrency"]!;
                await EventuallyAsync($"{Runner.Text(fixture["id"])} never started its hot tasks", 7, () => Volatile.Read(ref hotStarts) >= slots);
                var before = await FairnessCountsAsync(fixture);
                var startsBefore = Volatile.Read(ref hotStarts);
                await Task.Delay(Millis(fixture, "measureMs"));
                // A completion after the stop claims nothing, so the counts come before it.
                var after = await FairnessCountsAsync(fixture);
                Failure.Check(Volatile.Read(ref hotStarts) > startsBefore, "no hot task started during the measurement");
                // The hot backlog must outlast the run, or the plain claims at its end would count too.
                Failure.Check(Volatile.Read(ref hotStarts) < (long)fixture["hotTaskCount"]!, "every hot task started before the counts");
                counts = (after.Plain, after.Plain - before.Plain, after.Zero - before.Zero);
            }
            finally
            {
                subject.Stop();
                await StoppedAsync(run, grace);
            }
        });
        // The injection recorded the first claim at least.
        Failure.Check(counts.Total > 0, "the injection recorded no plain claim");
        var mostPlain = (long)fixture["expectedMaximumPlainClaims"]!;
        Failure.Check(counts.Plain <= mostPlain, $"{counts.Plain} plain claims, want at most {mostPlain}");
        var mostZero = (long)fixture["expectedMaximumZeroLimitCompletions"]!;
        Failure.Check(counts.Zero <= mostZero, $"{counts.Zero} limit-0 completions, want at most {mostZero}");
    }

    /// <summary>The plain claims and the tasks completed with limit 0 that the fixture's injection recorded.</summary>
    private async Task<(long Plain, long Zero)> FairnessCountsAsync(OrderedDictionary<string, object?> fixture)
    {
        var row = Json.Object((await RowsAsync((string)fixture["countsQuery"]!))[0])!;
        return (
            Convert.ToInt64(row["plain_claims"], System.Globalization.CultureInfo.InvariantCulture),
            Convert.ToInt64(row["zero_limit_completions"], System.Globalization.CultureInfo.InvariantCulture));
    }

    /// <summary>
    /// The handler checkpoints, pauses the worker on its first run, and sleeps durably. The sleep
    /// suspends the attempt and frees the slot for the following task. The runner then rewinds the
    /// wait and promotes it, so the replay runs at once and reuses the checkpoint.
    /// </summary>
    private async Task SuspensionReplayAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        var taskIds = new Dictionary<string, Guid>(StringComparer.Ordinal)
        {
            ["suspension"] = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(name)),
            ["following"] = await EnqueueAsync((string)fixture["followingTaskType"]!, Json.Members(), Options(name)),
        };
        var seen = new ConcurrentQueue<object?>();
        var runs = 0;
        var operations = 0;
        Worker? holder = null;
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            await using var subject = NewWorker(pool, fixture, options => options.MaintenanceInterval = TimeSpan.FromMilliseconds(100));
            subject.Handle<JsonElement, object?>(TaskType(fixture), async (context, _) =>
            {
                var run = Interlocked.Increment(ref runs);
                seen.Enqueue($"suspension:{context.Task.Attempt}");
                var prepared = await context.CheckpointAsync(
                    (string)fixture["checkpointName"]!,
                    _ => Task.FromResult(Json.Element(Json.Members(("operation", (long)Interlocked.Increment(ref operations))))));
                if (run == 1)
                {
                    holder!.Pause();
                }

                await context.SleepAsync((string)fixture["waitName"]!, Millis(fixture, "waitMs"));
                return Json.Members(("prepared", prepared), ("handlerRuns", (long)run));
            });
            subject.Handle<JsonElement, object?>((string)fixture["followingTaskType"]!, (context, _) =>
            {
                seen.Enqueue($"following:{context.Task.Attempt}");
                return Task.FromResult<object?>(Json.Members(("handled", true)));
            });
            holder = subject;
            Failure.Check(await subject.RunOnceAsync(), "the worker did not run the suspending task");
            await ExpectStatesAsync(taskIds, Get(fixture, "expectedAfterSuspension"));
            var suspended = await AttemptsAsync(taskIds["suspension"]);
            Failure.Check(suspended == (long)fixture["expectedAttemptsAfterSuspension"]!, $"the suspended task recorded {suspended} attempts");
            subject.Resume();
            Failure.Check(await subject.RunOnceAsync(), "the released slot did not run the following task");
            await ExpectStatesAsync(taskIds, Get(fixture, "expectedAfterSlotRelease"));

            // The wait is long enough that it cannot elapse on a slow runner, so the runner rewinds it
            // and promotes it instead of sleeping through it.
            await UpdateAsync($"UPDATE workhorse.task_runtime SET run_at = clock_timestamp() - interval '1 millisecond' WHERE task_id = '{taskIds["suspension"]}'");
            await UpdateAsync("SELECT * FROM workhorse.tick_v1(100, 100)");
            Failure.Check(await subject.RunOnceAsync(), "the worker did not replay the woken task");
            await ExpectStatesAsync(taskIds, Get(fixture, "expectedAfterReplay"));
        }

        var replayed = await AttemptsAsync(taskIds["suspension"]);
        Failure.Check(replayed == (long)fixture["expectedAttemptsAfterReplay"]!, $"the replayed task recorded {replayed} attempts");
        Failure.Check(Matcher.Same(seen.ToList(), fixture.GetValueOrDefault("expectedHandlerOrder")), $"handler order [{string.Join(", ", seen)}]");
        Failure.Check(runs == (long)fixture["expectedHandlerRuns"]!, $"the handler ran {runs} times");
        Failure.Check(operations == (long)fixture["expectedCheckpointOperations"]!, $"the checkpoint operation ran {operations} times");
    }

    /// <summary>
    /// A heartbeat locks the task's runtime row, and recovery skips a locked row. So the runner holds
    /// every heartbeat until the recovery ends, as the other lanes do. The first heartbeat after that
    /// finds the recovered task and reports the lease as stale.
    /// </summary>
    private async Task LeaseLossAsync(OrderedDictionary<string, object?> fixture)
    {
        var taskId = await EnqueueAsync(
            TaskType(fixture),
            Json.Members(),
            Options(QueueName(fixture)) with { MaxAttempts = Runner.Int(fixture.GetValueOrDefault("maxAttempts")), RetryPolicy = RetryPolicy.Fixed(TimeSpan.Zero) });
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var recoveryEnded = new ManualResetEventSlim();
        var reasons = new ConcurrentQueue<CancelReason?>();
        var rejected = new ConcurrentQueue<object?>();
        Worker? holder = null;
        var hook = new Intercept.Callbacks(before: call =>
        {
            if (call.Is(SqlCatalogue.HeartbeatManyV2) && !recoveryEnded.Wait(TimeSpan.FromSeconds(5)))
            {
                throw new InvalidOperationException("a held heartbeat was never released");
            }
        });
        var grace = TimeSpan.Zero;
        await using (var pool = Intercept.Create(_database, hook))
        {
            // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1802).
            var subject = NewWorker(pool, fixture, options =>
            {
                options.Lease = Millis(fixture, "leaseMs");
                options.Heartbeat = Millis(fixture, "heartbeatMs");
                grace = options.ShutdownGrace;
            });
            subject.Handle<JsonElement, object?>(TaskType(fixture), async (context, _) =>
            {
                started.TrySetResult();
                await WaitForCancellationAsync("the lease loss never reached the handler", context.CancellationToken);
                reasons.Enqueue(context.CancelReason);
                foreach (var (name, write) in LateWrites(context))
                {
                    try
                    {
                        await write();
                    }
                    catch (LeaseLostException)
                    {
                        rejected.Enqueue(name);
                    }
                }

                // The worker survives the loss and would claim the retried attempt next, so claims
                // pause to keep the ready state observable.
                holder!.Pause();
                return Json.Members(("late", true));
            });
            holder = subject;
            var result = Running(subject, () => subject.RunOnceAsync());
            try
            {
                await Started(started, "the handler never started");
                await UpdateAsync($"UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 millisecond' WHERE task_id = '{taskId}'");
                var recovered = await ValueAsync("SELECT rows_affected FROM workhorse.recover_expired_telemetry_v1(100, 0)");
                recoveryEnded.Set();
                Failure.Check(recovered == "1", $"recovery expired {recovered} leases, want 1");
                Failure.Check(await JoinAsync(result), "the worker did not report the lost run");
            }
            finally
            {
                recoveryEnded.Set();
                subject.Stop();
                await StoppedAsync(result, grace);
            }
        }

        Failure.Check(fixture.GetValueOrDefault("expectedRunOutcome") is "processed", "unexpected run outcome");
        Failure.Check(reasons.SequenceEqual([CancelReason.LeaseLost]), $"abort reasons [{string.Join(", ", reasons)}]");
        Failure.Check(Matcher.Same(rejected.ToList(), fixture.GetValueOrDefault("portableRejectedWrites")), $"rejected writes [{string.Join(", ", rejected)}]");
        await ExpectStateAsync(taskId, Get(fixture, "expectedState"));
        await ExpectOutcomesAsync(taskId, [fixture.GetValueOrDefault("expectedAttemptOutcome")]);
    }

    /// <summary>
    /// Each case changes its task in PostgreSQL from the handler, and the handler then returns at
    /// once. The enqueued boundaries are an hour away, and the heartbeat does not run during the
    /// handler. Thus the worker's own timers cannot fire, and PostgreSQL refuses the completion
    /// write. The worker's maintenance interval is an hour, so only the tick before the claim runs.
    /// No tick can settle the moved boundary before the completion write (SM-1792).
    /// </summary>
    private async Task RefusedCompletionAsync(OrderedDictionary<string, object?> fixture)
    {
        foreach (var item in (List<object?>)fixture["cases"]!)
        {
            var entry = Runner.Object(item, "case");
            var cause = Runner.Text(entry.GetValueOrDefault("cause"));
            var name = $"{QueueName(fixture)}-{cause}";
            var taskId = await EnqueueAsync(
                TaskType(fixture),
                Json.Members(),
                Options(name) with { MaxAttempts = 1, Deadline = DateTimeOffset.UtcNow.AddHours(1), ExecutionTimeout = TimeSpan.FromHours(1) });
            var handled = 0;
            // A failed check in the handler would fail the attempt, so the runner checks the status later.
            var cancelStatuses = new List<CancelStatus>();
            var grace = TimeSpan.Zero;
            await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
            {
                var options = BaseOptions(name, $"dotnet-{name}");
                options.PollInterval = TimeSpan.FromMilliseconds(5);
                options.Lease = Millis(fixture, "leaseMs");
                options.Heartbeat = Millis(fixture, "heartbeatMs");
                options.MaintenanceInterval = TimeSpan.FromHours(1);
                grace = options.ShutdownGrace;

                // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1802).
                var subject = new Worker(pool.DataSource, options);
                subject.Handle<JsonElement, object?>(TaskType(fixture), async (context, _) =>
                {
                    Interlocked.Increment(ref handled);
                    switch (cause)
                    {
                        case "deadline":
                        case "attempt-timeout":
                            var column = cause == "deadline" ? "deadline_at" : "attempt_timeout_at";
                            await UpdateAsync($"UPDATE workhorse.task_runtime SET {column} = clock_timestamp() - interval '1 second' WHERE task_id = '{context.Task.Id}'");
                            break;
                        case "cancellation":
                            var cancel = await _queue.CancelAsync(context.Task.Id, new CancelOptions { RequestedBy = "runtime-fixture" });
                            lock (cancelStatuses)
                            {
                                cancelStatuses.Add(cancel.Status);
                            }

                            break;
                        case "moved-fence":
                            await UpdateAsync(
                                $"UPDATE workhorse.task_runtime SET fence_token = fence_token + 1, deadline_at = clock_timestamp() - interval '1 second' WHERE task_id = '{context.Task.Id}'");
                            break;
                        default:
                            throw new InvalidOperationException($"unknown refused-completion cause {cause}");
                    }

                    return Json.Members(("late", true));
                });
                var result = Running(subject, () => subject.RunOnceAsync());
                try
                {
                    Failure.Check(await JoinAsync(result), $"{cause}: the worker did not report a processed task");
                }
                finally
                {
                    subject.Stop();
                    await StoppedAsync(result, grace);
                }
            }

            Failure.Check(Volatile.Read(ref handled) == 1, $"{cause}: the handler ran {handled} times, want 1");
            CancelStatus[] expectedCancelStatuses = cause == "cancellation" ? [CancelStatus.CancelRequested] : [];
            lock (cancelStatuses)
            {
                Failure.Check(
                    cancelStatuses.SequenceEqual(expectedCancelStatuses),
                    $"{cause}: cancel statuses [{string.Join(", ", cancelStatuses)}]");
            }

            // The attempt settled its cause before the run returned, without a maintenance pass.
            var expected = Runner.Object(entry.GetValueOrDefault("expectedState"), "expectedState");
            try
            {
                await ExpectStateAsync(taskId, expected);
                var detail = await new Admin(_database.DataSource).GetTaskAsync(taskId);
                Failure.Check(detail is not null, $"task {taskId} has no snapshot");
                Failure.Check(detail!.Result is null or { ValueKind: JsonValueKind.Null }, $"result {detail.Result}, want null");
                await ExpectOutcomesAsync(taskId, (List<object?>)entry["expectedAttemptOutcomes"]!);
            }
            catch (Failure failure)
            {
                throw new Failure($"{cause}: {failure.Message}");
            }
        }
    }

    /// <summary>Each durable write that a handler can try after its lease is gone, by its portable name.</summary>
    private static List<(string Name, Func<Task> Write)> LateWrites(HandlerContext context) =>
    [
        ("checkpoint", () => context.CheckpointAsync("too-late", _ => Task.FromResult(Json.Element(Json.Members(("late", true)))))),
        ("sleep", () => context.SleepAsync("too-late", TimeSpan.FromMilliseconds(1))),
        ("sleepUntil", () => context.SleepUntilAsync("too-late-until", DateTimeOffset.UtcNow)),
        ("waitForSignal", () => context.WaitForSignalAsync<JsonElement>("too-late", null)),
        ("waitForHuman", () => context.WaitForHumanAsync<JsonElement, JsonElement>("too-late", Json.Element(Json.Members(("late", true))), null)),
        ("runChild", () => context.RunChildAsync<JsonElement, JsonElement>("too-late", "protocol.child", Json.Element(Json.Members()), new EnqueueOptions())),
        ("runChildren", () => context.RunChildrenAsync([new ChildRequest { Name = "too-late", TaskType = "protocol.child", Payload = Json.Element(Json.Members()) }])),
    ];

    /// <summary>
    /// Each case throws the error that a durable replay raises. A conflict and a child limit are
    /// terminal, so the retry callback never runs; an occupied wait and a plain error retry once.
    /// </summary>
    private async Task ReplayConflictAsync(OrderedDictionary<string, object?> fixture)
    {
        foreach (var item in (List<object?>)fixture["cases"]!)
        {
            var entry = Runner.Object(item, "case");
            var kind = Runner.Text(entry.GetValueOrDefault("errorKind"));
            var name = $"{QueueName(fixture)}-{kind}";
            var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(name) with { MaxAttempts = Runner.Int(fixture.GetValueOrDefault("maxAttempts")) });
            if (entry.GetValueOrDefault("redactErrorDetails") is true)
            {
                await UpdateAsync($"UPDATE workhorse.task SET payload_redact_keys = ARRAY['secret'] WHERE id = '{taskId}'");
            }

            var delayCalls = 0;
            await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
            {
                var options = BaseOptions(name, $"dotnet-{name}");
                options.RetryDelay = (_, _) =>
                {
                    Interlocked.Increment(ref delayCalls);
                    return TimeSpan.FromSeconds(60);
                };
                await using var subject = new Worker(pool.DataSource, options);
                subject.Handle<JsonElement>(TaskType(fixture), async (context, _) =>
                {
                    if (kind == "checkpoint-input")
                    {
                        // The second call replays the saved checkpoint with another input, so the SDK
                        // throws its own input conflict.
                        Func<CancellationToken, Task<JsonElement>> saved = _ => Task.FromResult(Json.Element(Json.Members(("saved", true))));
                        await context.CheckpointAsync("saved", new CheckpointOptions { Input = Json.Members(("version", 1)) }, saved);
                        await context.CheckpointAsync("saved", new CheckpointOptions { Input = Json.Members(("version", 2)) }, saved);
                        throw new InvalidOperationException("the second checkpoint did not conflict");
                    }

                    throw kind switch
                    {
                        "checkpoint" => new ConflictException("checkpoint", "saved"),

                        // A conflict inside a plain wrapper is still terminal (SM-1512).
                        "wrapped-checkpoint" => new InvalidOperationException("wrapped", new ConflictException("checkpoint", "saved")),
                        "wait" => new ConflictException("sleep", "saved"),
                        "child" or "redacted-child" => new ConflictException("runChild", "saved"),
                        "child-set" => new ConflictException("runChildren", "saved"),
                        "human" => new ConflictException("waitForHuman", "saved"),
                        "child-limit" => new LimitExceededException("runChild", "saved"),
                        "child-result-limit" => new ChildResultLimitExceededException(2_048, 1_024),
                        "signal-wait" => new AlreadyWaitingException("waitForSignal", "saved"),

                        // The C# counterpart of the Ruby lane's StandardError, as the JVM lane throws Exception.
#pragma warning disable CA2201
                        "transient" => new Exception("transient"),
#pragma warning restore CA2201
                        _ => new InvalidOperationException($"unknown error kind {kind}"),
                    };
                });
                Failure.Check(await subject.RunOnceAsync(), $"{kind}: the conflict handler did not run");
            }

            var names = Runner.Object(entry.GetValueOrDefault("expectedErrorNames"), "names");
            Failure.Check(names.ContainsKey(Language), $"{kind}: expectedErrorNames has no {Language} entry");
            var expected = Json.Members(("state", entry.GetValueOrDefault("expectedState")), ("attempt", entry.GetValueOrDefault("expectedAttempt")), ("errorName", names[Language]));
            var actual = await StateAsync(taskId);
            Failure.Check(Matcher.Same(expected, actual), $"{kind}: task state {Matcher.Render(actual)}, want {Matcher.Render(expected)}");
            var terminal = entry.GetValueOrDefault("expectedState") is "failed";
            Failure.Check(delayCalls == (terminal ? 0 : 1), $"{kind}: the retry callback ran {delayCalls} times");
            await ExpectOutcomesAsync(taskId, [terminal ? "failed" : "retry"]);
        }
    }

    /// <summary>
    /// Commits a budgeted task on one queue while the claim of that queue is already past its first
    /// read. A test session parks the late claim on the admission shards of its queue. The
    /// counterpart of <c>typescript/core/test/support/budget-race.ts</c>.
    /// </summary>
    private async Task BudgetRaceAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        var lateQueue = $"{name}-late";
        var holderQueue = $"{name}-holder";
        var rate = Get(fixture, "queueRate");
        var lease = checked((int)(long)fixture["leaseMs"]!);
        await _queue.SyncBudgetsAsync(name, [new BudgetDefinition { Name = name, MaxActive = Runner.Int(fixture.GetValueOrDefault("maxActive")) }]);
        await _queue.SyncRateLimitPoliciesAsync(name, [new RateLimitPolicyDefinition
        {
            Queue = lateQueue,
            Rate = new RateLimit { Limit = checked((int)(long)rate["limit"]!), Interval = TimeSpan.FromMilliseconds((long)rate["intervalMs"]!), Burst = checked((int)(long)rate["burst"]!) },
        }]);

        // One unbudgeted start proves that the late queue admits before the blocker parks its claim.
        await EnqueueAsync(TaskType(fixture), Json.Members(("role", "bucket")), Options(lateQueue));
        await using (var bucket = await _database.OpenAsync())
        {
            Failure.Check((await ClaimAsync(bucket, lateQueue, $"{name}-bucket", lease)) == 1, "the late queue did not admit its unbudgeted start");
        }

        await EnqueueAsync(TaskType(fixture), Json.Members(("role", "holder")), Options(holderQueue) with { Budget = name });
        await using var blocker = await _database.OpenAsync();
        await using var late = await _database.OpenAsync();
        await using var holder = await _database.OpenAsync();
        var latePid = late.ProcessID;
        Task<int>? lateClaim = null;
        NpgsqlTransaction? blocking = null;
        NpgsqlTransaction? holding = null;
        try
        {
            blocking = await blocker.BeginTransactionAsync();
            Database.Run(
                blocker,
                $"SELECT pg_advisory_xact_lock(hashtextextended('workhorse:admission-shard:' || '{lateQueue.Replace("'", "''", StringComparison.Ordinal)}' || ':' || shard, 0)) FROM generate_series(0, 7) AS shard");
            lateClaim = Task.Run(() => ClaimAsync(late, lateQueue, $"{name}-late", lease));
            await EventuallyAsync("the late claim never reached the admission shards", 10, () => WaitsOnAsync(latePid, null));
            await EnqueueAsync(TaskType(fixture), Json.Members(("role", "late")), Options(lateQueue) with { Budget = name });
            holding = await holder.BeginTransactionAsync();
            var holderClaims = await ClaimAsync(holder, holderQueue, $"{name}-holder", lease);
            await blocking.CommitAsync();
            var claim = lateClaim;
            await EventuallyAsync("the late claim neither finished nor waited for the budget", 10, async () => claim.IsCompleted || await WaitsOnAsync(latePid, "advisory"));
            await holding.CommitAsync();
            var lateClaims = await lateClaim.WaitAsync(Patience);
            var active = long.Parse(
                (await ValueAsync($"SELECT count(*) FROM workhorse.task_runtime WHERE state = 'active' AND budget_name = '{name}'"))!,
                CultureInfo.InvariantCulture);
            Failure.Check(holderClaims == (long)fixture["expectedHolderClaims"]!, $"the holder claimed {holderClaims}");
            Failure.Check(lateClaims == (long)fixture["expectedLateClaims"]!, $"the late claim admitted {lateClaims}");
            Failure.Check(active == (long)fixture["expectedActive"]!, $"{active} budgeted tasks are active");
        }
        finally
        {
            foreach (var transaction in new[] { blocking, holding })
            {
                if (transaction is { Connection: not null })
                {
                    try
                    {
                        await transaction.RollbackAsync();
                    }
                    catch (InvalidOperationException)
                    {
                        // The transaction already ended.
                    }
                }
            }

            if (lateClaim is not null)
            {
                await Settled(lateClaim);
            }
        }
    }

    /// <summary>The task stores the caller's W3C trace context at enqueue, and the handler span continues it.</summary>
    private async Task TraceAsync(OrderedDictionary<string, object?> fixture)
    {
        using var recording = new TelemetryRecorder();
        Guid taskId;
        ActivityContext caller;
        using (var span = TelemetryRecorder.Caller.StartActivity("caller") ?? throw new Failure("the caller span did not start"))
        {
            caller = span.Context;
            taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(QueueName(fixture)));
        }

        var stored = Json.Parse((await ValueAsync($"SELECT COALESCE(trace_context::text, 'null') FROM workhorse.task WHERE id = '{taskId}'"))!);
        var parts = (Json.Object(stored)?.GetValueOrDefault("traceparent") as string ?? "").Split('-');
        Failure.Check(parts.Length == 4 && parts[1] == caller.TraceId.ToHexString(), "enqueue stored no caller trace context");
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            await using var subject = NewWorker(pool, fixture);
            subject.Handle<JsonElement>(TaskType(fixture), (_, _) => Task.CompletedTask);
            Failure.Check(await subject.RunOnceAsync(), "the worker did not run the traced task");
        }

        var handlers = recording.SpansNamed(Names.SpanHandler, span => Equals(span.GetTagItem(Names.TaskId), taskId.ToString()));
        Failure.Check(handlers.Count == 1, $"recorded {handlers.Count} handler spans, want 1");
        Failure.Check(handlers[0].TraceId == caller.TraceId, "the handler span left the enqueuing trace");
        Failure.Check(handlers[0].ParentSpanId.ToHexString() == parts[2], "the handler span's parent is not the stored context");
    }

    private async Task MissingHandlerAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(("index", 1L)), Options(name));
        var handled = new ConcurrentQueue<object?>();
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            var olderOptions = BaseOptions(name, $"dotnet-{Runner.Text(fixture["id"])}-older");
            olderOptions.Lease = Millis(fixture, "leaseMs");
            olderOptions.PollInterval = Millis(fixture, "pollMs");
            await using var older = new Worker(pool.DataSource, olderOptions);
            older.Handle<JsonElement>((string)fixture["registeredTaskType"]!, (_, _) => Task.CompletedTask);

            // A pass that released each task that it claimed made no progress, so it returns false.
            var processed = fixture.GetValueOrDefault("expectedReleasedPassOutcome") is not "unprocessed";
            Failure.Check(await older.RunOnceAsync() == processed, "the released-only pass reported progress");
            await ExpectStateAsync(taskId, Get(fixture, "expectedAfterRelease"));

            // The refusal belongs to no attempt, so the task keeps the attempt it was enqueued with.
            var attempts = await AttemptsAsync(taskId);
            Failure.Check(attempts == (long)fixture["expectedAttempts"]!, $"the release recorded {attempts} attempts");
            var releases = await ReleasesAsync(taskId);
            Failure.Check(releases == (long)fixture["expectedReleaseEvents"]!, $"the release recorded {releases} events");

            // The worker keeps no state between calls. The next call claims the ready task again at
            // once, inside the poll interval, releases it, and returns false again.
            Failure.Check(await older.RunOnceAsync() == processed, "the pass after the release reported progress");
            attempts = await AttemptsAsync(taskId);
            Failure.Check(attempts == (long)fixture["expectedAttempts"]!, $"the next pass recorded {attempts} attempts");
            releases = await ReleasesAsync(taskId);
            Failure.Check(releases == (long)fixture["expectedReleaseEventsAfterNextPass"]!, $"after the next pass the task had {releases} release events");
            await ExpectStateAsync(taskId, Get(fixture, "expectedAfterRelease"));

            var newerOptions = BaseOptions(name, $"dotnet-{Runner.Text(fixture["id"])}-newer");
            newerOptions.Lease = Millis(fixture, "leaseMs");
            await using var newer = new Worker(pool.DataSource, newerOptions);
            newer.Handle<JsonElement>(TaskType(fixture), (_, payload) =>
            {
                handled.Enqueue(Json.From(payload));
                return Task.CompletedTask;
            });
            Failure.Check(await newer.RunOnceAsync(), "the registered worker did not run the task");
        }

        Failure.Check(Matcher.Same(handled.ToList(), new List<object?> { Json.Members(("index", 1L)) }), $"the handler received {Matcher.Render(handled.ToList())}");
        await ExpectStateAsync(taskId, Get(fixture, "expectedAfterHandled"));
    }

    /// <summary>
    /// Runs a listening worker that has no handler for the one ready task. Each release wakes the
    /// worker, so the gap between two releases shows its bound.
    /// </summary>
    private async Task ReleaseWaitAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(name));
        var listened = false;
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            var subject = ReleaseWorker(pool, name, fixture);
            var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
            try
            {
                // Without a listener, the worker gets no notification, and the fixture proves nothing.
                var start = Stopwatch.GetTimestamp();
                while (Stopwatch.GetElapsedTime(start) < TimeSpan.FromMilliseconds((long)fixture["runMs"]!))
                {
                    listened |= subject.ListeningForTests;
                    await Task.Delay(10);
                }
            }
            finally
            {
                subject.Stop();
                await StoppedAsync(run, ReleaseWaitShutdownGrace);
            }

            await JoinAsync(run);
        }

        Failure.Check(listened, "no session listened while the worker ran");
        var times = (await RowsAsync(
                $"SELECT (extract(epoch FROM occurred_at) * 1000)::float8 AS at_ms FROM workhorse.task_event WHERE task_id = '{taskId}' AND event_type = 'released' ORDER BY occurred_at"))
            .Select(row => Convert.ToDouble(Json.Object(row)!["at_ms"], CultureInfo.InvariantCulture))
            .ToList();
        // A gap of at least the least wait is a release wait. The releases between two waits are one
        // release run: the claim that released the task and the claim that got it back.
        var leastGap = (long)fixture["expectedMinimumReleaseGapMs"]!;
        var runs = new List<List<double>>();
        for (var index = 0; index < times.Count; index++)
        {
            if (index == 0 || times[index] - times[index - 1] >= leastGap)
            {
                runs.Add([]);
            }

            runs[^1].Add(times[index]);
        }

        var sizes = string.Join(", ", runs.Select(run => run.Count));
        Failure.Check(
            runs.Count >= (long)fixture["expectedMinimumWaits"]! && runs.Count <= (long)fixture["expectedMaximumWaits"]!,
            $"the worker made {runs.Count} release runs while it ran, of sizes {sizes}");
        // The end of the window can cut the last run short.
        var perWait = (long)fixture["expectedReleasesPerWait"]!;
        for (var index = 0; index < runs.Count; index++)
        {
            var size = runs[index].Count;
            Failure.Check(size == perWait || (index == runs.Count - 1 && size < perWait), $"release run {index} has {size} releases, of sizes {sizes}");
        }
    }

    /// <summary>A listening worker with the slots of the fixture and a handler only for its registered type.</summary>
    private static Worker ReleaseWorker(Intercept pool, string name, OrderedDictionary<string, object?> fixture)
    {
        var options = BaseOptions(name, $"dotnet-{Runner.Text(fixture["id"])}");
        options.PollingOnly = false;
        options.Concurrency = checked((int)(long)fixture["concurrency"]!);
        options.Lease = Millis(fixture, "leaseMs");
        options.PollInterval = Millis(fixture, "pollMs");
        // The shared server can stall a claim on its WAL flush for longer than Patience. A stop
        // during that claim waits until ShutdownGrace, so the grace must end before Patience
        // (SM-1799).
        options.ShutdownGrace = ReleaseWaitShutdownGrace;
        // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1801).
        var subject = new Worker(pool.DataSource, options);
        subject.Handle<JsonElement>((string)fixture["registeredTaskType"]!, (_, _) => Task.CompletedTask);
        return subject;
    }

    /// <summary>
    /// A worker with one slot reaches a task that it can run behind tasks that it cannot run. Each
    /// release puts its task behind the others, so the worker claims again at once until the release
    /// run reaches its limit.
    /// </summary>
    private async Task ReleaseRunAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        var unhandled = new List<Guid>();
        for (var index = 0L; index < (long)fixture["unhandledTasks"]!; index++)
        {
            unhandled.Add(await EnqueueAsync(TaskType(fixture), Json.Members(("index", index)), Options(name)));
        }

        var handled = await EnqueueAsync((string)fixture["registeredTaskType"]!, Json.Members(), Options(name));
        var afterHandled = Get(fixture, "expectedAfterHandled");
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            var subject = ReleaseWorker(pool, name, fixture);
            var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
            try
            {
                await EventuallyAsync(
                    "the handled task did not succeed",
                    10,
                    async () => Equals((await StateAsync(handled))["state"], afterHandled["state"]));
            }
            finally
            {
                subject.Stop();
                await StoppedAsync(run, ReleaseWaitShutdownGrace);
            }

            await JoinAsync(run);
        }

        // The releases before the handled task succeeded. The worker claims again after it, and the
        // runner ignores those releases.
        var ids = string.Join(", ", unhandled.Select(id => $"'{id}'"));
        var releases = (await RowsAsync(
                $"SELECT event.task_id::text AS task_id, (extract(epoch FROM event.occurred_at) * 1000)::float8 AS at_ms FROM workhorse.task_event event WHERE event.task_id IN ({ids}) AND event.event_type = 'released' AND event.occurred_at < (SELECT succeeded.occurred_at FROM workhorse.task_event succeeded WHERE succeeded.task_id = '{handled}' AND succeeded.event_type = 'succeeded') ORDER BY event.occurred_at, event.task_id"))
            .Select(row => Json.Object(row)!)
            .Select(row => (TaskId: (string)row["task_id"]!, AtMs: Convert.ToDouble(row["at_ms"], CultureInfo.InvariantCulture)))
            .ToList();
        // Each release put its task behind the others, so the worker released each task once.
        var released = releases.Select(release => release.TaskId).Order(StringComparer.Ordinal).ToList();
        var expected = unhandled.Select(id => id.ToString()).Order(StringComparer.Ordinal).ToList();
        Failure.Check(released.SequenceEqual(expected), $"the worker released {string.Join(", ", released)} before the handled task, want each of {string.Join(", ", expected)} once");
        var limit = (long)fixture["expectedReleasesBeforeWait"]!;
        for (var index = 1; index < releases.Count; index++)
        {
            var gap = releases[index].AtMs - releases[index - 1].AtMs;
            Failure.Check(index >= limit || gap < (long)fixture["expectedMaximumRunGapMs"]!, $"release {index + 1} of the run came {Math.Round(gap)} ms after the one before");
            Failure.Check(index != limit || gap >= (long)fixture["expectedMinimumReleaseGapMs"]!, $"the release wait after the run lasted only {Math.Round(gap)} ms");
        }

        var afterRelease = Get(fixture, "expectedAfterRelease");
        foreach (var id in unhandled)
        {
            await ExpectStateAsync(id, afterRelease);
        }

        await ExpectStateAsync(handled, afterHandled);
    }

    /// <summary>
    /// Runs a release fixture with its <c>unfilteredClaim</c> injection, if it has one. A worker names
    /// its handled task types in each claim (SM-2085), so it never claims a task without a handler.
    /// The injection makes <c>claim_many_v2</c> ignore that list, so the worker reaches the release
    /// path of ADR 0126. The injection stays for the whole fixture.
    /// </summary>
    private Task UnfilteredClaimAsync(OrderedDictionary<string, object?> fixture, Func<OrderedDictionary<string, object?>, Task> run) =>
        fixture.GetValueOrDefault("unfilteredClaim") is null
            ? run(fixture)
            : InjectedBodyAsync(Get(fixture, "unfilteredClaim"), () => run(fixture));

    /// <summary>
    /// Puts higher-priority tasks that the worker has no handler for ahead of tasks that it can run,
    /// on each tier of the fixture. The worker names its handled task types in each claim (SM-2085),
    /// so it runs the lower-priority tasks and does not claim, release, or hold the others.
    /// </summary>
    private async Task TypeFilteredClaimAsync(OrderedDictionary<string, object?> fixture)
    {
        var registered = (string)fixture["registeredTaskType"]!;
        var handledTasks = (long)fixture["handledTasks"]!;
        foreach (var tier in Runner.Strings(fixture["tiers"]))
        {
            var name = $"{QueueName(fixture)}-{tier}";
            if (tier == "fast")
            {
                await using var connection = await _database.DataSource.OpenConnectionAsync();
                await Sql.RowsAsync(
                    connection,
                    SqlCatalogue.SetQueueTierV1,
                    [Parameters.Text(name), Parameters.Text("fast"), Parameters.Text("runtime-fixture"), Parameters.Text(Runner.Text(fixture["id"]))],
                    CancellationToken.None);
            }

            for (var index = 0L; index < (long)fixture["unhandledTasks"]!; index++)
            {
                await EnqueueAsync(TaskType(fixture), Json.Members(("index", index)), Options(name) with { Priority = checked((int)(long)fixture["unhandledPriority"]!) });
            }

            for (var index = 0L; index < handledTasks; index++)
            {
                await EnqueueAsync(registered, Json.Members(("index", index)), Options(name) with { Priority = checked((int)(long)fixture["handledPriority"]!) });
            }

            await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
            {
                var options = BaseOptions(name, $"dotnet-{Runner.Text(fixture["id"])}-{tier}");
                options.PollingOnly = false;
                options.Concurrency = checked((int)(long)fixture["concurrency"]!);
                options.Lease = Millis(fixture, "leaseMs");
                options.PollInterval = Millis(fixture, "pollMs");
                options.ShutdownGrace = ReleaseWaitShutdownGrace;
                // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1801).
                var subject = new Worker(pool.DataSource, options);
                subject.Handle<JsonElement>(registered, (_, _) => Task.CompletedTask);
                var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
                try
                {
                    var within = Millis(fixture, "expectedHandledWithinMs");
                    var start = Stopwatch.GetTimestamp();
                    while (true)
                    {
                        var succeeded = (await FixtureCountsAsync((string)fixture["succeededQuery"]!, name, registered, "succeeded"))[0];
                        if (succeeded >= handledTasks)
                        {
                            break;
                        }

                        Failure.Check(
                            Stopwatch.GetElapsedTime(start) <= within,
                            $"{succeeded} of the {handledTasks} handled tasks of the {tier} tier succeeded in {within.TotalMilliseconds} ms");
                        await Task.Delay(20);
                    }

                    await Task.Delay(Millis(fixture, "observeAfterHandledMs"));
                }
                finally
                {
                    subject.Stop();
                    await StoppedAsync(run, ReleaseWaitShutdownGrace);
                }

                await JoinAsync(run);
            }

            var unhandled = await FixtureCountsAsync((string)fixture["unhandledQuery"]!, name, TaskType(fixture), "claims", "ready");
            var want = new[] { (long)fixture["expectedUnhandledClaims"]!, (long)fixture["expectedUnhandledReady"]! };
            Failure.Check(
                unhandled.SequenceEqual(want),
                $"the unhandled tasks of the {tier} tier have claims={unhandled[0]} ready={unhandled[1]}, want claims={want[0]} ready={want[1]}");
        }
    }

    /// <summary>
    /// Runs a fixture query that takes the queue name as <c>$1</c> and a task type as <c>$2</c>, and
    /// reads the named integer columns of its one row.
    /// </summary>
    private async Task<long[]> FixtureCountsAsync(string sql, string queue, string taskType, params string[] columns)
    {
        await using var connection = await _database.DataSource.OpenConnectionAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        command.Parameters.Add(Parameters.Text(queue));
        command.Parameters.Add(Parameters.Text(taskType));
        await using var reader = await command.ExecuteReaderAsync();
        Failure.Check(await reader.ReadAsync(), "the fixture query returned no row");
        return [.. columns.Select(column => Convert.ToInt64(reader.GetValue(reader.GetOrdinal(column)), CultureInfo.InvariantCulture))];
    }

    /// <summary>The shortest wait at the notification base: 5 s less its jitter of 10 %.</summary>
    private const long NotificationWaitMinimumMs = 4_500;

    /// <summary>
    /// Runs a worker that can listen, but holds its <c>LISTEN</c> until the first task ran. Without a
    /// live subscription, the worker polls at the polling-only base. With one, it waits for the
    /// notification poll interval after each empty claim. When the runner ends the listener session,
    /// the loss wakes the worker, and it polls at the polling-only base again.
    /// </summary>
    /// <remarks>
    /// The bounds after the loss start at events that the runner controls, not at the moment the
    /// runner sees them. A loaded runner sees an event late, and the worker's backoff grows in that
    /// time. A late observation would thus charge the runner's delay to the worker.
    /// </remarks>
    private async Task SubscriptionRecoveryAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        // The runner can replace the gate to hold the next LISTEN. Each gate opens in the finally path.
        var listenGate = new ManualResetEventSlim(false);
        var gates = new ConcurrentQueue<ManualResetEventSlim>([listenGate]);
        // The backend process id of the connection that ran the last LISTEN.
        var listenerPid = 0;
        var recording = 1;
        var recoveryEnd = 0;
        long lostAt = 0;
        (long Deadline, bool Wakeable)? waitEnd = null;
        long enqueuedAfterLoss = 0;
        // The runner can hold the first empty claim that starts at or after holdFrom. The hook
        // records that claim, sets reached, and returns it to the worker only after released.
        var holdFrom = long.MaxValue;
        using var reached = new ManualResetEventSlim(false);
        using var released = new ManualResetEventSlim(false);

        // Each claim_many_v2 call's start, its return to the worker, and whether it found a task.
        var claims = new ConcurrentQueue<(long Start, long End, long Rows)>();
        var starts = new ConcurrentDictionary<Intercept.Call, long>();
        var handled = new ConcurrentQueue<string>();
        var hook = new Intercept.Callbacks(
            before: call =>
            {
                if (call.Sql == SessionCommands.Listen)
                {
                    // Until the runner releases it, the worker has no live subscription.
                    Volatile.Read(ref listenGate).Wait();
                    Volatile.Write(ref listenerPid, call.ProcessId);
                }
                else if (call.Is(SqlCatalogue.ClaimManyV2))
                {
                    starts[call] = Stopwatch.GetTimestamp();
                }
            },
            after: call =>
            {
                if (!call.Is(SqlCatalogue.ClaimManyV2))
                {
                    return;
                }

                starts.TryRemove(call, out var start);
                if (Volatile.Read(ref recording) == 1)
                {
                    claims.Enqueue((start, Stopwatch.GetTimestamp(), call.Rows));
                }

                var from = Volatile.Read(ref holdFrom);
                if (call.Rows == 0 && start >= from && Interlocked.CompareExchange(ref holdFrom, long.MaxValue, from) == from)
                {
                    reached.Set();
                    Failure.Check(released.Wait(TimeSpan.FromSeconds(15)), "the held claim was never released");
                }
            });
        await using (var pool = Intercept.Create(_database, hook))
        {
            var options = BaseOptions(name, $"dotnet-{Runner.Text(fixture["id"])}");
            options.PollingOnly = false;
            // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1801).
            var subject = new Worker(pool.DataSource, options);
            subject.Handle<JsonElement>(TaskType(fixture), (_, payload) =>
            {
                handled.Enqueue(payload.GetProperty("task").GetString()!);
                return Task.CompletedTask;
            });
            var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
            try
            {
                await EventuallyAsync("the worker made no empty claim before the first enqueue", 5, () => claims.Any(claim => claim.Rows == 0));
                await EnqueueAsync(TaskType(fixture), Json.Members(("task", "first")), Options(name));
                await EventuallyAsync("the worker did not run the first task", 5, () => handled.Count == 1);

                listenGate.Set();
                await EventuallyAsync("the listener did not run LISTEN", 5, () => subject.ListeningForTests);
                await EnqueueAsync(TaskType(fixture), Json.Members(("task", "second")), Options(name));
                await EventuallyAsync("the worker did not run the second task", 7, () => handled.Count == 2);
                await Task.Delay(Millis(fixture, "observeAfterRecoveryMs"));
                recoveryEnd = claims.Count;

                // The next empty claim starts a new wait at the notification base. Then the runner ends
                // the live listener session and holds the next LISTEN, so the subscription is lost.
                // The runner first waits until the worker has installed that wait. A loss before that
                // moment gives the polling base without a wake.
                await EventuallyAsync("the worker made no empty claim after the second task", 7, () => claims.Skip(recoveryEnd).Any(claim => claim.Rows == 0));
                var emptyEnd = claims.Skip(recoveryEnd).First(claim => claim.Rows == 0).End;
                await EventuallyAsync("the worker did not wait at the notification base after the second task", 7, () =>
                    subject.EmptyWaitForTests is { Wakeable: true } wait
                    && Stopwatch.GetElapsedTime(emptyEnd, wait.Deadline).TotalMilliseconds >= NotificationWaitMinimumMs);
                var held = new ManualResetEventSlim(false);
                gates.Enqueue(held);
                Volatile.Write(ref listenGate, held);
                var pid = Volatile.Read(ref listenerPid);
                Failure.Check(pid != 0, "the runner did not see the pid of the listener session");

                // The loss starts when the runner ends the session. The hook holds the first empty
                // claim after that moment, which is the claim that the loss wakes. The worker thus
                // cannot advance its backoff before the runner enqueues the third task.
                waitEnd = subject.EmptyWaitForTests;
                lostAt = Stopwatch.GetTimestamp();
                Volatile.Write(ref holdFrom, lostAt);
                await ValueAsync($"SELECT pg_terminate_backend({pid})::text");
                await EventuallyAsync("the worker made no claim after the subscription was lost", 7, () => reached.IsSet);
                enqueuedAfterLoss = Stopwatch.GetTimestamp();
                await EnqueueAsync(TaskType(fixture), Json.Members(("task", "third")), Options(name));
                released.Set();
                await EventuallyAsync("the worker did not run the third task", 7, () => handled.Count == 3);
            }
            finally
            {
                Volatile.Write(ref recording, 0);
                released.Set();
                foreach (var gate in gates)
                {
                    gate.Set();
                }

                subject.Stop();
                await StoppedAsync(run, options.ShutdownGrace);
                foreach (var gate in gates)
                {
                    gate.Dispose();
                }
            }
        }

        var ordered = claims.OrderBy(claim => claim.Start).ToList();
        var found = Enumerable.Range(0, ordered.Count).Where(index => ordered[index].Rows > 0).ToList();
        Failure.Check(found.Count == 3, $"{found.Count} claims found a task, want 3");
        Failure.Check(found[0] > 0, "no empty claim came before the first task");
        var first = (long)Stopwatch.GetElapsedTime(ordered[found[0] - 1].End, ordered[found[0]].Start).TotalMilliseconds;
        var maximum = (long)fixture["expectedMaximumClaimDelayMs"]!;
        Failure.Check(first <= maximum, $"without a live subscription, the claim of the first task waited {first} ms, want at most {maximum} ms");
        // With a live subscription, the worker waits the notification base after an empty claim.
        var recovered = claims.Take(recoveryEnd).OrderBy(claim => claim.Start).ToList();
        var lastFound = recovered.FindLastIndex(claim => claim.Rows > 0);
        var empty = recovered.Skip(Math.Max(0, lastFound)).Count(claim => claim.Rows == 0);
        var allowed = (long)fixture["expectedMaximumEmptyClaimsAfterRecovery"]!;
        Failure.Check(empty <= allowed, $"with a live subscription, {empty} empty claims followed the second task, want at most {allowed}");

        // After the loss, the worker claims at once and then polls at the polling-only base again.
        var lossMaximum = (long)fixture["expectedMaximumClaimDelayAfterLossMs"]!;
        var woken = ordered.FindIndex(claim => claim.Start >= lostAt);
        Failure.Check(woken > 0, "no claim after the subscription was lost had a claim before it");
        var afterLoss = (long)Stopwatch.GetElapsedTime(lostAt, ordered[woken].Start).TotalMilliseconds;
        Failure.Check(afterLoss <= lossMaximum, $"after the subscription was lost, the first claim waited {afterLoss} ms, want at most {lossMaximum} ms");

        // When the runner ended the session, the claim before the woken one had installed a wait at
        // the notification base. The woken claim started before that wait ended, so the loss started it.
        var before = ordered[woken - 1];
        Failure.Check(waitEnd is { Wakeable: true }, "the worker had no empty-claim wait when the session ended");
        var waitDeadline = waitEnd!.Value.Deadline;
        Failure.Check(
            Stopwatch.GetElapsedTime(before.End, waitDeadline).TotalMilliseconds >= NotificationWaitMinimumMs,
            "the claim before the loss did not install a wait at the notification base");
        Failure.Check(
            ordered[woken].Start < waitDeadline,
            "the first claim after the subscription was lost started when the wait ended, so the wait, not the loss, started it");
        var third = (long)Stopwatch.GetElapsedTime(enqueuedAfterLoss, ordered[found[2]].Start).TotalMilliseconds;
        Failure.Check(third <= lossMaximum, $"after the subscription was lost, the claim of the third task waited {third} ms, want at most {lossMaximum} ms");
    }

    private async Task JsonRoundTripAsync(OrderedDictionary<string, object?> fixture)
    {
        var payload = fixture.GetValueOrDefault("payload");
        var taskId = await EnqueueAsync(TaskType(fixture), payload, Options(QueueName(fixture)));
        var received = new ConcurrentQueue<object?>();
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            await using var subject = NewWorker(pool, fixture);
            subject.Handle<JsonElement, JsonElement>(TaskType(fixture), (_, handled) =>
            {
                received.Enqueue(Json.From(handled));
                return Task.FromResult(handled);
            });
            Failure.Check(await subject.RunOnceAsync(), "the worker did not run the task");
        }

        Failure.Check(received.Count == 1 && Exact(received.Single(), payload), $"the handler received {Matcher.Render(received.ToList())}");
        var stored = Json.Parse((await ValueAsync($"SELECT payload::text FROM workhorse.task WHERE id = '{taskId}'"))!);
        Failure.Check(Exact(stored, payload), $"the stored payload is {Matcher.Render(stored)}");
        var result = Json.Parse((await ValueAsync($"SELECT result::text FROM workhorse.task_outcome WHERE task_id = '{taskId}'"))!);
        Failure.Check(Exact(result, payload), $"the stored result is {Matcher.Render(result)}");
        await ExpectStateAsync(taskId, Get(fixture, "expectedState"));
        await ExpectOutcomesAsync(taskId, [fixture.GetValueOrDefault("expectedAttemptOutcome")]);

        // C# has two forms: a result of null, and a handler that returns a plain Task.
        foreach (var item in (List<object?>)fixture["resultCases"]!)
        {
            var resultCase = Runner.Object(item, "resultCase");
            var caseType = Runner.Text(resultCase["taskType"]);
            var caseId = await EnqueueAsync(caseType, Json.Members(), Options(QueueName(fixture)));
            await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
            {
                await using var subject = NewWorker(pool, fixture);
                if (Runner.Text(resultCase["handlerReturns"]) == "null")
                {
                    subject.Handle<JsonElement, object?>(caseType, (_, _) => Task.FromResult<object?>(null));
                }
                else
                {
                    subject.Handle<JsonElement>(caseType, (_, _) => Task.CompletedTask);
                }

                Failure.Check(await subject.RunOnceAsync(), $"the worker did not run the {caseType} task");
            }

            var resultType = await ValueAsync($"SELECT jsonb_typeof(result) FROM workhorse.task_outcome WHERE task_id = '{caseId}'");
            Failure.Check(Equals(resultType, resultCase["expectedResultJsonType"]), $"the {caseType} result is stored as JSON type {resultType}");
            await ExpectStateAsync(caseId, Get(fixture, "expectedState"));
            await ExpectOutcomesAsync(caseId, [fixture.GetValueOrDefault("expectedAttemptOutcome")]);
        }
    }

    /// <summary>
    /// A checkpoint operation that returns null stores JSON null, so a retry does not run it again.
    /// One pass can also run the immediate retry, so the runner passes until the task settles.
    /// </summary>
    private async Task CheckpointNoValueAsync(OrderedDictionary<string, object?> fixture)
    {
        var maxAttempts = checked((int)(long)fixture["maxAttempts"]!);
        var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(QueueName(fixture)) with { MaxAttempts = maxAttempts, RetryPolicy = RetryPolicy.Fixed(TimeSpan.Zero) });
        var settled = Get(fixture, "expectedSettled");
        var runs = 0;
        var operations = 0;
        var values = new ConcurrentQueue<object?>();
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            await using var subject = NewWorker(pool, fixture);
            subject.Handle<JsonElement, object?>(TaskType(fixture), async (context, _) =>
            {
                var run = Interlocked.Increment(ref runs);
                values.Enqueue(await context.CheckpointAsync<object?>(
                    (string)fixture["checkpointName"]!,
                    _ =>
                    {
                        Interlocked.Increment(ref operations);
                        return Task.FromResult<object?>(null);
                    }));
                if (run == 1)
                {
                    throw new InvalidOperationException("fail the first attempt after the checkpoint");
                }

                return Json.Members();
            });
            for (var attempt = 0; attempt < maxAttempts; attempt++)
            {
                if (Matcher.Same((await StateAsync(taskId))["state"], settled["state"]))
                {
                    break;
                }

                Failure.Check(await subject.RunOnceAsync(), "the worker did not run the checkpoint task");
            }
        }

        Failure.Check(
            operations == (long)fixture["expectedCheckpointOperations"]! && runs == (long)fixture["expectedHandlerRuns"]!,
            $"the operation ran {operations} times and the handler {runs} times");
        Failure.Check(values.Count == runs && values.All(value => value is null), $"the checkpoint returned {Matcher.Render(values.ToList())}");
        var stored = await ValueAsync($"SELECT jsonb_typeof(checkpoint_value) FROM workhorse.task_checkpoint WHERE task_id = '{taskId}'");
        Failure.Check(Equals(stored, fixture["expectedCheckpointValueJsonType"]), $"the checkpoint value is stored as JSON type {stored}");
        await ExpectStateAsync(taskId, settled);
        await ExpectOutcomesAsync(taskId, (List<object?>)fixture["expectedAttemptOutcomes"]!);
    }

    /// <summary>
    /// The checkpoint operation returns an array of zeros, whose <c>jsonb</c> text is above the
    /// checkpoint limit. The worker fails the task without a retry, so the operation runs one time
    /// (SM-1982).
    /// </summary>
    private async Task OversizedCheckpointAsync(OrderedDictionary<string, object?> fixture)
    {
        var maxAttempts = checked((int)(long)fixture["maxAttempts"]!);
        var taskId = await EnqueueAsync(TaskType(fixture), fixture.GetValueOrDefault("oversizedZeros"), Options(QueueName(fixture)) with { MaxAttempts = maxAttempts, RetryPolicy = RetryPolicy.Fixed(TimeSpan.Zero) });
        var settled = Get(fixture, "expectedSettled");
        var runs = 0;
        var operations = 0;
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
        {
            await using var subject = NewWorker(pool, fixture);
            subject.Handle<long, object?>(TaskType(fixture), async (context, count) =>
            {
                Interlocked.Increment(ref runs);
                await context.CheckpointAsync<IReadOnlyList<long>>(
                    (string)fixture["checkpointName"]!,
                    _ =>
                    {
                        Interlocked.Increment(ref operations);
                        return Task.FromResult<IReadOnlyList<long>>(new long[count]);
                    });
                return Json.Members();
            });
            for (var attempt = 0; attempt < maxAttempts; attempt++)
            {
                if (Matcher.Same((await StateAsync(taskId))["state"], settled["state"]))
                {
                    break;
                }

                Failure.Check(await subject.RunOnceAsync(), "the worker did not run the checkpoint task");
            }
        }

        Failure.Check(
            operations == (long)fixture["expectedCheckpointOperations"]! && runs == (long)fixture["expectedHandlerRuns"]!,
            $"the operation ran {operations} times and the handler {runs} times");
        var errorName = Get(fixture, "expectedErrorNames")[Language];
        var task = await StateAsync(taskId);
        Failure.Check(Matcher.Same(task["errorName"], errorName), $"the task records the error {task["errorName"]}, want {errorName}");
        var stored = await ValueAsync($"SELECT count(*)::text FROM workhorse.task_checkpoint WHERE task_id = '{taskId}'");
        Failure.Check(Equals(stored, Convert.ToString(fixture["expectedStoredCheckpoints"], CultureInfo.InvariantCulture)), $"the task stores {stored} checkpoints");
        await ExpectStateAsync(taskId, settled);
        await ExpectOutcomesAsync(taskId, (List<object?>)fixture["expectedAttemptOutcomes"]!);
    }

    /// <summary>
    /// The handler returns an array of zeros, whose <c>jsonb</c> text is longer than its compact JSON.
    /// One pass can also run the immediate retry, so the runner passes until the task settles.
    /// </summary>
    private async Task OversizedResultAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        if (fixture.GetValueOrDefault("tier") is "fast")
        {
            await using var connection = await _database.DataSource.OpenConnectionAsync();
            await Sql.RowsAsync(
                connection,
                SqlCatalogue.SetQueueTierV1,
                [Parameters.Text(name), Parameters.Text("fast"), Parameters.Text("runtime-fixture"), Parameters.Text(Runner.Text(fixture["id"]))],
                CancellationToken.None);
        }

        var maxAttempts = checked((int)(long)fixture["maxAttempts"]!);
        var taskId = await EnqueueAsync(TaskType(fixture), fixture.GetValueOrDefault("oversizedZeros"), Options(name) with { MaxAttempts = maxAttempts, RetryPolicy = RetryPolicy.Fixed(TimeSpan.Zero) });
        var settled = Get(fixture, "expectedSettled");
        var names = Get(fixture, "expectedErrorNames");
        Failure.Check(names.ContainsKey(Language), $"expectedErrorNames has no {Language} entry");
        var errorName = names[Language];
        await using var pool = Intercept.Create(_database, Intercept.Hook.None);
        await using var subject = NewWorker(pool, fixture);
        subject.Handle<long, IReadOnlyList<long>>(TaskType(fixture), (_, count) => Task.FromResult<IReadOnlyList<long>>(new long[count]));
        for (var attempt = 0; attempt < maxAttempts; attempt++)
        {
            if (Matcher.Same((await StateAsync(taskId))["state"], settled["state"]))
            {
                break;
            }

            Failure.Check(await subject.RunOnceAsync(), "the worker did not run the oversized task");
        }

        var task = await StateAsync(taskId);
        Failure.Check(
            Matcher.Same(task["state"], settled["state"]) && Matcher.Same(task["attempt"], settled["attempt"]) && Matcher.Same(task["errorName"], errorName),
            $"the oversized task is {task["state"]}/{task["attempt"]} with error {task["errorName"]}, want {settled["state"]}/{settled["attempt"]} with {errorName}");
        var fittingId = await EnqueueAsync(TaskType(fixture), fixture.GetValueOrDefault("fittingZeros"), Options(name));
        Failure.Check(await subject.RunOnceAsync(), "the worker did not run the fitting task");
        var fitting = await StateAsync(fittingId);
        var expected = Get(fixture, "expectedFitting");
        Failure.Check(
            Matcher.Same(fitting["state"], expected["state"]) && Matcher.Same(fitting["attempt"], expected["attempt"]),
            $"the fitting task is {fitting["state"]}/{fitting["attempt"]}: {fitting["errorName"]}");
    }

    /// <summary>
    /// The runner syncs the result contract, and the handler returns its payload. A payload that the
    /// result schema refuses fails each attempt through the retry policy.
    /// </summary>
    private async Task ResultContractFailureAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        await using (var connection = await _database.DataSource.OpenConnectionAsync())
        {
            await using var sync = new NpgsqlCommand("SELECT workhorse.sync_contract_definitions_v1($1::text::jsonb)::text", connection);
            sync.Parameters.Add(new NpgsqlParameter { Value = Json.Write(new List<object?> { Get(fixture, "contract") }) });
            await sync.ExecuteNonQueryAsync();
        }

        var maxAttempts = checked((int)(long)fixture["maxAttempts"]!);
        var taskId = await EnqueueAsync(TaskType(fixture), fixture.GetValueOrDefault("rejectedResult"), Options(name) with { MaxAttempts = maxAttempts, RetryPolicy = RetryPolicy.Fixed(TimeSpan.Zero) });
        var settled = Get(fixture, "expectedSettled");
        var names = Get(fixture, "expectedErrorNames");
        Failure.Check(names.ContainsKey(Language), $"expectedErrorNames has no {Language} entry");
        var errorName = names[Language];
        await using var pool = Intercept.Create(_database, Intercept.Hook.None);
        await using var subject = NewWorker(pool, fixture);
        subject.Handle<JsonElement, JsonElement>(TaskType(fixture), (_, payload) => Task.FromResult(payload));
        for (var attempt = 0; attempt < maxAttempts; attempt++)
        {
            if (Matcher.Same((await StateAsync(taskId))["state"], settled["state"]))
            {
                break;
            }

            Failure.Check(await subject.RunOnceAsync(), "the worker did not run the rejected task");
        }

        var task = await StateAsync(taskId);
        Failure.Check(
            Matcher.Same(task["state"], settled["state"]) && Matcher.Same(task["attempt"], settled["attempt"]) && Matcher.Same(task["errorName"], errorName),
            $"the rejected task is {task["state"]}/{task["attempt"]} with error {task["errorName"]}, want {settled["state"]}/{settled["attempt"]} with {errorName}");
        var acceptedResult = fixture.GetValueOrDefault("acceptedResult");
        var acceptedId = await EnqueueAsync(TaskType(fixture), acceptedResult, Options(name));
        Failure.Check(await subject.RunOnceAsync(), "the worker did not run the accepted task");
        var accepted = await StateAsync(acceptedId);
        var expected = Get(fixture, "expectedAccepted");
        var stored = Json.Parse((await ValueAsync($"SELECT result::text FROM workhorse.task_outcome WHERE task_id = '{acceptedId}'")) ?? "null");
        Failure.Check(
            Matcher.Same(accepted["state"], expected["state"]) && Matcher.Same(accepted["attempt"], expected["attempt"]) && Exact(stored, acceptedResult),
            $"the accepted task is {accepted["state"]}/{accepted["attempt"]} with result {Matcher.Render(stored)}: {accepted["errorName"]}");
    }

    /// <summary>
    /// One batch handler receives every task, highest priority first. Each member settles on its own:
    /// one succeeds, one retries, and one fails. The handler pauses the worker, so the first pass ends
    /// after one batch, and the second pass runs the retry.
    /// </summary>
    private async Task BatchAsync(OrderedDictionary<string, object?> fixture)
    {
        var name = QueueName(fixture);
        var taskIds = new Dictionary<string, Guid>(StringComparer.Ordinal);
        foreach (var item in (List<object?>)fixture["tasks"]!)
        {
            var task = Runner.Object(item, "task");
            var key = Runner.Text(task["key"]);
            taskIds[key] = await EnqueueAsync(
                TaskType(fixture),
                Json.Members(("key", key), ("outcome", task.GetValueOrDefault("outcome"))),
                Options(name) with
                {
                    Priority = Runner.Int(task.GetValueOrDefault("priority")),
                    MaxAttempts = Runner.Int(task.GetValueOrDefault("maxAttempts")),
                    RetryPolicy = RetryPolicy.Fixed(TimeSpan.Zero),
                });
        }

        var seen = new ConcurrentQueue<object?>();
        Worker? holder = null;
        await using var pool = Intercept.Create(_database, Intercept.Hook.None);
        await using var subject = NewWorker(pool, fixture, options => options.Concurrency = checked((int)(long)fixture["concurrency"]!));
        subject.HandleBatch<JsonElement>(
            TaskType(fixture),
            new BatchOptions { MaxSize = checked((int)(long)fixture["batchMaxSize"]!), Linger = TimeSpan.FromMilliseconds(100) },
            (items, _) =>
            {
                holder?.Pause();
                var outcomes = new List<BatchHandlerOutcome>();
                foreach (var item in items)
                {
                    var payload = Runner.Object(Json.From(item.Payload), "payload");
                    seen.Enqueue(Runner.Text(payload["key"]));
                    var attempt = item.Context.Task.Attempt;
                    outcomes.Add(payload.GetValueOrDefault("outcome") is "succeed" || attempt > 1
                        ? new BatchSucceeded(Json.Element(Json.Members(("attempt", (long)attempt))))
                        : new BatchFailed(new InvalidOperationException($"{payload.GetValueOrDefault("outcome")} on attempt {attempt}")));
                }

                return Task.FromResult<IReadOnlyList<BatchHandlerOutcome>>(outcomes);
            });
        holder = subject;
        Failure.Check(await subject.RunOnceAsync(), "the first run delivered no batch");
        Failure.Check(Matcher.Same(seen.ToList(), fixture.GetValueOrDefault("expectedHandlerOrder")), $"handler order [{string.Join(", ", seen)}], want {Matcher.Render(fixture.GetValueOrDefault("expectedHandlerOrder"))}");
        await BatchStatesAsync(taskIds, Get(fixture, "expectedAfterFirstRun"), "first");
        subject.Resume();
        Failure.Check(await subject.RunOnceAsync(), "the second run delivered no batch");
        await BatchStatesAsync(taskIds, Get(fixture, "expectedAfterSecondRun"), "second");
    }

    private async Task BatchStatesAsync(Dictionary<string, Guid> taskIds, OrderedDictionary<string, object?> expected, string run)
    {
        foreach (var (key, value) in expected)
        {
            var want = Runner.Object(value, "state");
            Failure.Check(taskIds.TryGetValue(key, out var taskId), $"the fixture names no task {key}");
            var actual = await StateAsync(taskId);
            Failure.Check(
                Matcher.Same(want["state"], actual["state"]) && Matcher.Same(want["attempt"], actual["attempt"]),
                $"after the {run} run {key} is {Matcher.Render(actual)}, want {Matcher.Render(want)}");
        }
    }

    /// <summary>
    /// The handler waits for its cancellation. With an <c>error</c> handler result it then throws the
    /// cancellation of its token; with a <c>value</c> one it returns a value. With
    /// <c>application-error</c> it throws an exception of its own, and with <c>oversized-value</c> it
    /// returns a result above the default result limit (ADR 0117). One attempt makes a charged
    /// attempt fail the task for good.
    /// </summary>
    /// <remarks>
    /// The worker cancels the handler at the shutdown deadline. So the settlement always starts then,
    /// and it must commit inside the 250 ms unwind window, whatever the grace is. With
    /// <c>synchronous_commit</c> on, a commit waits for the WAL flush of the PostgreSQL cluster, which
    /// the other test suites on a shared host also use. Such a flush can take 700 ms, and then the
    /// worker counts the handler as abandoned (SM-1747). So the worker's pool commits without that
    /// wait. The fixture proves the cancellation and the unwind window, not the durability of a commit.
    /// </remarks>
    private async Task ShutdownCancellationAsync(OrderedDictionary<string, object?> fixture)
    {
        var behavior = Get(fixture, "shutdownBehavior");
        Failure.Check(behavior.ContainsKey(Language), $"shutdownBehavior has no {Language} entry");
        Failure.Check(behavior[Language] is "cancel", "the fixture does not expect a cancelling C# worker");
        var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(QueueName(fixture)) with { MaxAttempts = Runner.Int(fixture.GetValueOrDefault("maxAttempts")) });
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var reasons = new ConcurrentQueue<CancelReason?>();
        await using (var pool = Intercept.Create(_database, Intercept.Hook.None, connection => connection.Options = "-c synchronous_commit=off"))
        {
            await using (var connection = await pool.DataSource.OpenConnectionAsync())
            {
                Failure.Check(Database.Rows(connection, "SHOW synchronous_commit") is [{ } row] && Matcher.Same(Json.Object(row)!["synchronous_commit"], "off"), "the worker pool waits for the WAL flush");
            }

            // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1802).
            var subject = NewWorker(pool, fixture, options => options.ShutdownGrace = Millis(fixture, "shutdownGraceMs"));
            subject.Handle<JsonElement, object?>(TaskType(fixture), async (context, _) =>
            {
                started.TrySetResult();
                await WaitForCancellationAsync("the shutdown never reached the handler", context.CancellationToken);
                reasons.Enqueue(context.CancelReason);
                switch (fixture.GetValueOrDefault("handlerResult"))
                {
                    case "error":
                        context.CancellationToken.ThrowIfCancellationRequested();
                        break;
                    case "application-error":
                        throw new InvalidOperationException("the cleanup timed out");
                    case "oversized-value":
                        return new int[Runner.Int(fixture.GetValueOrDefault("resultZeros")) ?? 0];
                }

                return Json.Members(("finished", true));
            });
            var run = Running(subject, () => subject.RunAsync(CancellationToken.None));
            try
            {
                await Started(started, "the handler never started");
                subject.Stop();
                await JoinAsync(run);
            }
            finally
            {
                subject.Stop();
                await StoppedAsync(run, Millis(fixture, "shutdownGraceMs"));
            }
        }

        Failure.Check(reasons.SequenceEqual([CancelReason.Shutdown]), $"the handler saw cancellation reasons [{string.Join(", ", reasons)}]");
        var expected = Get(fixture, "expectedCancelled");
        var actual = await StateAsync(taskId);
        Failure.Check(
            Matcher.Same(actual["state"], expected["state"]) && Matcher.Same(actual["attempt"], expected["attempt"]),
            $"the stopped task is {actual["state"]}/{actual["attempt"]}, want {expected["state"]}/{expected["attempt"]}");
        var events = (await RowsAsync($"SELECT event_type FROM workhorse.task_event WHERE task_id = '{taskId}' ORDER BY occurred_at, event_id"))
            .Select(row => Json.Object(row)!["event_type"])
            .ToList();
        Failure.Check(Matcher.Same(events, expected.GetValueOrDefault("events")), $"the stopped task recorded events {Matcher.Render(events)}, want {Matcher.Render(expected.GetValueOrDefault("events"))}");
    }

    private async Task HeartbeatFailureAsync(OrderedDictionary<string, object?> fixture)
    {
        var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(QueueName(fixture)));
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        var cancellations = 0;
        var timeout = (long)fixture["renewalTimeoutMs"]! / 1000;
        var grace = TimeSpan.Zero;
        await using var pool = Intercept.Create(_database, Intercept.Hook.None);
        // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1802).
        var subject = NewWorker(pool, fixture, options =>
        {
            options.Lease = Millis(fixture, "leaseMs");
            options.Heartbeat = Millis(fixture, "heartbeatMs");
            grace = options.ShutdownGrace;
        });
        subject.Handle<JsonElement>(TaskType(fixture), async (context, _) =>
        {
            started.TrySetResult();
            await WaitAsync(release, "the handler was never released");
            if (context.CancellationToken.IsCancellationRequested)
            {
                Interlocked.Increment(ref cancellations);
            }
        });
        var result = Running(subject, () => subject.RunOnceAsync());
        try
        {
            await Started(started, "the handler never started");
            var renewed = await RenewalAsync(taskId, await ExpiryAsync(taskId), timeout);
            var minimum = (long)fixture["expectedMinimumFailedRounds"]!;
            var during = renewed;
            await InjectedAsync(Get(fixture, "injection"), async failedCalls =>
            {
                await EventuallyAsync($"fewer than {minimum} heartbeat rounds failed", timeout, async () => await failedCalls() >= minimum);
                during = await ExpiryAsync(taskId);
            });

            // Once the rounds answer again the lease renews, so the failures cost the attempt nothing.
            await RenewalAsync(taskId, during, timeout);
            release.Set();
            Failure.Check(await JoinAsync(result), "the worker did not run the task");
        }
        finally
        {
            release.Set();
            subject.Stop();
            await StoppedAsync(result, grace);
        }

        Failure.Check(cancellations == (long)fixture["expectedCancellations"]!, "the handler saw a cancellation");
        await ExpectStateAsync(taskId, Get(fixture, "expectedState"));
        await ExpectOutcomesAsync(taskId, [fixture.GetValueOrDefault("expectedAttemptOutcome")]);
    }

    /// <summary>
    /// Busy heartbeat rounds renew nothing, and the worker retries only the busy lease sooner than the
    /// next regular round. The injected function answers <c>busy</c> for its first calls and records
    /// each one, then hands every call to the real function, which renews the lease.
    /// </summary>
    /// <remarks>
    /// <para>
    /// The retry gap runs from the return of a busy round to the start of the worker's next round, at
    /// the worker's side (<see cref="HeartbeatRounds"/>). That span is the worker's own retry
    /// schedule. It excludes the latency of both rounds, so a round that a loaded host stalls or
    /// fails is not charged to the schedule. A worker that waits for the next regular round still fails.
    /// </para>
    /// <para>
    /// The worker connections do not wait for a WAL flush at <c>COMMIT</c>. On a shared server, the
    /// other databases can make that flush take seconds, and a round that waits for it can fail. The
    /// busy answers renew nothing, so failed rounds after them can consume the lease. Then the worker
    /// abandons the lease, as it must (SM-1445), and no runner can pass the fixture. A host stall
    /// that fails three rounds in a row stays a known limit of the fixture (SM-1786).
    /// </para>
    /// </remarks>
    private async Task HeartbeatBusyAsync(OrderedDictionary<string, object?> fixture)
    {
        var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(QueueName(fixture)));
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        var cancellations = 0;
        var timeout = (long)fixture["renewalTimeoutMs"]! / 1000;
        var expected = (long)fixture["expectedBusyRounds"]!;
        var injection = Get(fixture, "injection");
        var rounds = new List<object?>();
        var sent = new HeartbeatRounds();
        var grace = TimeSpan.Zero;
        await using (var pool = Intercept.Create(_database, sent, connection => connection.Options = "-c synchronous_commit=off"))
        {
            await using (var connection = await pool.DataSource.OpenConnectionAsync())
            {
                Failure.Check(Database.Rows(connection, "SHOW synchronous_commit") is [{ } row] && Matcher.Same(Json.Object(row)!["synchronous_commit"], "off"), "the worker pool waits for the WAL flush");
            }

            // The runner does not dispose the worker, because DisposeAsync waits for the run without a bound (SM-1802).
            var subject = NewWorker(pool, fixture, options =>
            {
                options.Lease = Millis(fixture, "leaseMs");
                options.Heartbeat = Millis(fixture, "heartbeatMs");
                options.LoggerFactory = sent;
                grace = options.ShutdownGrace;
            });
            sent.Heartbeat = subject.HeartbeatForTests;
            subject.Handle<JsonElement>(TaskType(fixture), async (context, _) =>
            {
                started.TrySetResult();
                await WaitAsync(release, "the handler was never released", TimeSpan.FromSeconds(30));
                if (context.CancellationToken.IsCancellationRequested)
                {
                    Interlocked.Increment(ref cancellations);
                }
            });
            var result = Running(subject, () => subject.RunOnceAsync());
            try
            {
                await Started(started, "the handler never started", StartGuard);
                await RenewalAsync(taskId, await ExpiryAsync(taskId), timeout);
                await InjectedBodyAsync(injection, async () =>
                {
                    var query = (string)injection["roundsQuery"]!;
                    await EventuallyAsync($"fewer than {expected} busy heartbeat rounds ran", timeout, async () =>
                    {
                        rounds = await RowsAsync(query);
                        return rounds.Count >= expected;
                    });

                    // The busy rounds renewed nothing. The next round reaches the real function.
                    await RenewalAsync(taskId, await ExpiryAsync(taskId), timeout);
                });
                release.Set();
                Failure.Check(await JoinAsync(result), "the worker did not run the task");
            }
            finally
            {
                release.Set();
                subject.Stop();
                await StoppedAsync(result, grace);
            }
        }

        // Each retry sent only the busy lease.
        var busy = rounds.Take((int)expected).Select(row => Json.Object(row)!).ToList();
        for (var index = 0; index < busy.Count; index++)
        {
            var leases = Convert.ToInt64(busy[index]["lease_count"], CultureInfo.InvariantCulture);
            Failure.Check(leases == 1, $"busy round {index} sent {leases} leases, want 1");
        }

        // Each retry came sooner than the next regular round.
        var maximumGap = Convert.ToDouble(fixture["maximumRetryGapMs"], CultureInfo.InvariantCulture);
        var gaps = sent.RetryGaps((int)expected);
        Failure.Check(gaps.All(gap => gap < maximumGap), $"the worker started the next round [{string.Join(", ", gaps.Select(gap => Math.Round(gap)))}] ms after a busy round, want less than {maximumGap} ms");

        Failure.Check(cancellations == (long)fixture["expectedCancellations"]!, "the handler saw a cancellation");
        await ExpectStateAsync(taskId, Get(fixture, "expectedState"));
        await ExpectOutcomesAsync(taskId, [fixture.GetValueOrDefault("expectedAttemptOutcome")]);
    }

    /// <summary>
    /// Records each heartbeat round of one worker on its reserved connection. A round starts when the
    /// worker sends its <c>BEGIN</c> batch with the round's settings. A busy round returns when the
    /// worker logs <c>workhorse.task.heartbeat_rejected</c> with status <c>busy</c>. The worker logs it on
    /// the heartbeat thread when it settles the round, before it schedules the retry.
    /// </summary>
    /// <remarks>
    /// <see cref="Heartbeat.RoundsStarted"/> also counts a round that sent nothing, for example one
    /// that reached its deadline before <c>BEGIN</c>. The start of such a round is not known, so no
    /// gap is measured across it.
    /// </remarks>
    private sealed class HeartbeatRounds : Intercept.Hook, ILoggerFactory, ILogger
    {
        private readonly Lock _lock = new();
        private readonly List<(long Started, long Sequence)> _rounds = [];
        private readonly List<long> _busy = [];

        /// <summary>The heartbeat of the worker. Set it before the worker runs.</summary>
        internal Heartbeat? Heartbeat { get; set; }

        internal override bool SeesBatches => true;

        internal override void Before(Intercept.Call call)
        {
            if (Heartbeat is not { } heartbeat || !call.Statements.Contains(SessionCommands.RoundTimeouts))
            {
                return;
            }

            var round = (Stopwatch.GetTimestamp(), heartbeat.RoundsStarted);
            lock (_lock)
            {
                _rounds.Add(round);
            }
        }

        /// <summary>
        /// The time in milliseconds from the return of each of the first <paramref name="expected"/>
        /// busy rounds but the last to the start of the next round.
        /// </summary>
        internal List<double> RetryGaps(int expected)
        {
            List<(long Started, long Sequence)> rounds;
            List<long> busy;
            lock (_lock)
            {
                rounds = [.. _rounds];
                busy = [.. _busy];
            }

            // A busy answer belongs to the latest round that started before it.
            var answers = new List<(int Round, long Returned)>();
            for (var index = 0; index < rounds.Count; index++)
            {
                var end = index + 1 < rounds.Count ? rounds[index + 1].Started : long.MaxValue;
                if (busy.FirstOrDefault(at => at >= rounds[index].Started && at < end) is var returned and not 0)
                {
                    answers.Add((index, returned));
                }
            }

            Failure.Check(answers.Count >= expected, $"the worker saw {answers.Count} busy rounds, want {expected}");
            var gaps = new List<double>();
            foreach (var (index, returned) in answers.Take(expected - 1))
            {
                Failure.Check(index + 1 < rounds.Count, "the worker sent no round after a busy round");
                if (rounds[index + 1].Sequence - rounds[index].Sequence == 1)
                {
                    gaps.Add(Stopwatch.GetElapsedTime(returned, rounds[index + 1].Started).TotalMilliseconds);
                }
            }

            Failure.Check(gaps.Count > 0, "a round that sent nothing came after each busy round, so no retry gap was measured");
            return gaps;
        }

        public ILogger CreateLogger(string categoryName) => this;

        public void AddProvider(ILoggerProvider provider)
        {
        }

        public void Dispose()
        {
        }

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (eventId.Name == "workhorse.task.heartbeat_rejected"
                && state is IReadOnlyList<KeyValuePair<string, object?>> values
                && values.Any(value => value is { Key: "workhorse.heartbeat.status", Value: "busy" }))
            {
                var at = Stopwatch.GetTimestamp();
                lock (_lock)
                {
                    _busy.Add(at);
                }
            }

            TestLog.Instance.Log(logLevel, eventId, state, exception, formatter);
        }
    }

    /// <summary>
    /// <c>tick_v1</c> returns a phase failure as data, so a raising <c>promote_v1</c> models a lock
    /// timeout inside the promote phase. The runner records the rows of each <c>tick_v1</c> call in
    /// PostgreSQL, because Npgsql has no hook that shows the rows the worker reads.
    /// </summary>
    private async Task MaintenancePhaseErrorAsync(OrderedDictionary<string, object?> fixture)
    {
        var injection = Get(fixture, "injection");
        await InjectedAsync(injection, async _ =>
        {
            var taskId = await EnqueueAsync(TaskType(fixture), Json.Members(), Options(QueueName(fixture)));
            await RecordResultsAsync("tick_v1");
            using var recording = new TelemetryRecorder();
            await using (var pool = Intercept.Create(_database, Intercept.Hook.None))
            {
                // The first pass is due at once. A long interval keeps a slow pass from starting a
                // second tick, so the pass runs exactly the failing one.
                await using var subject = NewWorker(pool, fixture, options => options.MaintenanceInterval = TimeSpan.FromMinutes(1));
                subject.Handle<JsonElement>(TaskType(fixture), (_, _) => Task.CompletedTask);

                // The failing phase runs on this pass, and the pass still claims and settles the task.
                Failure.Check(await subject.RunOnceAsync(), "the worker did not run the task");
            }

            var ticks = (await RowsAsync("SELECT call, row FROM public.conformance_results WHERE function_name = 'tick_v1' ORDER BY sequence"))
                .Select(row => Json.Object(row)!)
                .ToList();
            var calls = ticks.Select(row => row["call"]).Distinct().Count();
            Failure.Check(calls == 1, $"the worker ran {calls} ticks, want 1");
            object? error = null;
            foreach (var row in ticks.Select(tick => Runner.Object(tick["row"], "tick row")))
            {
                if (Matcher.Same(row.GetValueOrDefault("phase"), fixture.GetValueOrDefault("expectedPhase")))
                {
                    error = row.GetValueOrDefault("error");
                }
            }

            Failure.Check(Matcher.Render(error).Contains((string)injection["message"]!, StringComparison.Ordinal), $"the worker's tick reported {Matcher.Render(error)}");

            // The rows above are what PostgreSQL returned. The error metric shows that the worker read
            // the error of that phase from them.
            var phase = Runner.Text(fixture.GetValueOrDefault("expectedPhase"));
            Failure.Check(
                recording.Of("workhorse.maintenance.errors", point => Equals(point.Tags.GetValueOrDefault(Names.MaintenancePhase), phase)).Count > 0,
                $"the worker recorded no maintenance error for the {phase} phase");
            await ExpectStateAsync(taskId, Get(fixture, "expectedState"));
        });
    }

    // ----- database interposition ----------------------------------------------------------------

    /// <summary>
    /// Wraps <c>claim_many_v2</c> so that the claim of <paramref name="taskId"/> returns
    /// <paramref name="column"/> <paramref name="leadMs"/> earlier than PostgreSQL holds it. With
    /// <paramref name="deadlineMs"/>, the wrapper first moves the stored deadline to that many
    /// milliseconds after the claim. A cleanup restores the function.
    /// </summary>
    private async Task ShiftClaimsAsync(Guid taskId, string column, long leadMs, long? deadlineMs)
    {
        var function = Json.Object((await RowsAsync(
            """
            SELECT p.oid::regprocedure::text AS signature, pg_get_function_arguments(p.oid) AS arguments,
                   pg_get_function_identity_arguments(p.oid) AS identity, pg_get_function_result(p.oid) AS result,
                   (SELECT array_agg(a.name ORDER BY a.position) FROM unnest(p.proargnames, p.proargmodes::text[]) WITH ORDINALITY AS a(name, mode, position) WHERE a.mode = 't') AS columns
              FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'workhorse' AND p.proname = 'claim_many_v2'
            """)).Single())!;
        var columns = Runner.Strings(function["columns"]).ToList();
        Failure.Check(columns.Contains(column), $"claim_many_v2 returns no {column} column");
        var move = deadlineMs is { } milliseconds
            ? $"UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp() + ({milliseconds} * interval '1 millisecond') WHERE task_runtime.task_id = claimed.task_id RETURNING task_runtime.deadline_at INTO anchor;"
            : "";
        var assign = string.Join(" ", columns.Select(name => name == column ? $"{name} := anchor;" : $"{name} := claimed.{name};"));
        await UpdateAsync($"ALTER FUNCTION {function["signature"]} RENAME TO claim_many_v2__shifted");
        _cleanups.Add(async () =>
        {
            await UpdateAsync($"DROP FUNCTION IF EXISTS workhorse.claim_many_v2({function["identity"]})");
            await UpdateAsync("ALTER FUNCTION workhorse.claim_many_v2__shifted RENAME TO claim_many_v2");
        });
        await UpdateAsync(
            $"""
            CREATE FUNCTION workhorse.claim_many_v2({function["arguments"]}) RETURNS {function["result"]} LANGUAGE plpgsql AS $shift$
            #variable_conflict use_column
            DECLARE claimed record; anchor timestamptz;
            BEGIN
              FOR claimed IN SELECT * FROM workhorse.claim_many_v2__shifted($1, $2, $3, $4, $5) LOOP
                anchor := claimed.{column};
                IF claimed.task_id = '{taskId}'::uuid THEN
                  {move}
                  anchor := anchor - ({leadMs} * interval '1 millisecond');
                END IF;
                {assign}
                RETURN NEXT;
              END LOOP;
            END $shift$
            """);
    }

    /// <summary>
    /// Wraps <paramref name="function"/> so that each call records the rows it returns in
    /// <c>public.conformance_results</c>. A cleanup restores the function.
    /// </summary>
    private async Task RecordResultsAsync(string function)
    {
        var overload = Json.Object((await RowsAsync(
            $"""
            SELECT p.oid::regprocedure::text AS signature, pg_get_function_arguments(p.oid) AS arguments,
                   pg_get_function_identity_arguments(p.oid) AS identity, pg_get_function_result(p.oid) AS result, p.pronargs::integer AS arity
              FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'workhorse' AND p.proname = '{function}'
            """)).Single())!;
        var arguments = string.Join(", ", Enumerable.Range(1, (int)(long)overload["arity"]!).Select(position => $"${position}"));
        await UpdateAsync(
            "CREATE TABLE IF NOT EXISTS public.conformance_results (sequence bigserial PRIMARY KEY, function_name text NOT NULL, call bigint NOT NULL, row jsonb NOT NULL)");
        await UpdateAsync("CREATE SEQUENCE IF NOT EXISTS public.conformance_result_calls");
        await UpdateAsync($"DELETE FROM public.conformance_results WHERE function_name = '{function}'");
        await UpdateAsync($"ALTER FUNCTION {overload["signature"]} RENAME TO {function}__results");
        _cleanups.Add(async () =>
        {
            await UpdateAsync($"DROP FUNCTION IF EXISTS workhorse.{function}({overload["identity"]})");
            await UpdateAsync($"ALTER FUNCTION workhorse.{function}__results RENAME TO {function}");
        });
        await UpdateAsync(
            $"""
            CREATE FUNCTION workhorse.{function}({overload["arguments"]}) RETURNS {overload["result"]} LANGUAGE sql AS $results$
              WITH call AS (SELECT nextval('public.conformance_result_calls') AS n),
                   returned AS (SELECT * FROM workhorse.{function}__results({arguments})),
                   logged AS (INSERT INTO public.conformance_results (function_name, call, row)
                              SELECT '{function}', call.n, to_jsonb(returned) FROM returned, call)
              SELECT * FROM returned
            $results$
            """);
    }

    /// <summary>
    /// Replaces one installed function with a raising body, and restores it afterwards. The exception
    /// rolls the call back, so only a sequence carries the count of raised calls out.
    /// </summary>
    private async Task InjectedAsync(OrderedDictionary<string, object?> injection, Func<Func<Task<long>>, Task> body)
    {
        var original = await ValueAsync($"SELECT pg_get_functiondef('{injection["function"]}'::regprocedure)");
        var sequence = injection.GetValueOrDefault("counterSequence") as string;
        try
        {
            if (sequence is not null)
            {
                await UpdateAsync($"CREATE SEQUENCE {sequence} MINVALUE 0 START 0");
            }

            await UpdateAsync(
                $"CREATE OR REPLACE FUNCTION {injection["header"]} LANGUAGE plpgsql AS $injected$ BEGIN {(sequence is null ? "" : $"PERFORM nextval('{sequence}');")} RAISE EXCEPTION '{injection["message"]}' USING ERRCODE = '{injection["errorCode"]}'; END; $injected$");
            await body(async () => sequence is null ? 0 : long.Parse((await ValueAsync($"SELECT last_value FROM {sequence}"))!, CultureInfo.InvariantCulture));
        }
        finally
        {
            await UpdateAsync(original!);
            if (sequence is not null)
            {
                await UpdateAsync($"DROP SEQUENCE IF EXISTS {sequence}");
            }
        }
    }

    /// <summary>
    /// Replaces one installed function with the body of the fixture while <paramref name="body"/>
    /// runs. It runs every <c>setup</c> statement first. Afterwards it restores the definition that
    /// the database reported, then runs every <c>teardown</c> statement, whatever the body does.
    /// </summary>
    private async Task InjectedBodyAsync(OrderedDictionary<string, object?> injection, Func<Task> body)
    {
        var original = await ValueAsync($"SELECT pg_get_functiondef('{injection["function"]}'::regprocedure)");
        Failure.Check(original is not null, $"the function {injection["function"]} is not installed");
        try
        {
            foreach (var statement in Runner.Strings(injection["setup"]))
            {
                await UpdateAsync(statement);
            }

            await UpdateAsync($"CREATE OR REPLACE FUNCTION {injection["header"]} LANGUAGE plpgsql AS $injected$ {injection["body"]} $injected$");
            try
            {
                await body();
            }
            finally
            {
                await UpdateAsync(original!);
            }
        }
        finally
        {
            foreach (var statement in Runner.Strings(injection["teardown"]))
            {
                await UpdateAsync(statement);
            }
        }
    }

    // ----- support -------------------------------------------------------------------------------

    private static string QueueName(OrderedDictionary<string, object?> fixture) => $"runtime-{Runner.Text(fixture["id"])}";

    private static string TaskType(OrderedDictionary<string, object?> fixture) => (string)fixture["taskType"]!;

    private static TimeSpan Millis(OrderedDictionary<string, object?> fixture, string key) => TimeSpan.FromMilliseconds((long)fixture[key]!);

    private static OrderedDictionary<string, object?> Get(OrderedDictionary<string, object?> fixture, string key) => Runner.Object(fixture.GetValueOrDefault(key), key);

    private static EnqueueOptions Options(string queue) => new() { Queue = queue };

    private async Task<Guid> EnqueueAsync(string taskType, object? payload, EnqueueOptions options) =>
        (await _queue.EnqueueAsync(taskType, Json.Element(payload), options)).TaskId;

    /// <summary>The options of every fixture worker: one queue, polling only, no registry row, and a 5 ms poll.</summary>
    private static WorkerOptions BaseOptions(string queue, string workerId) => new()
    {
        Queues = [queue],
        WorkerName = workerId,
        PollingOnly = true,
        DisableRegistry = true,
        LoggerFactory = TestLog.Instance,
    };

    private static Worker NewWorker(Intercept pool, OrderedDictionary<string, object?> fixture, Action<WorkerOptions>? configure = null)
    {
        var options = BaseOptions(QueueName(fixture), $"dotnet-{Runner.Text(fixture["id"])}");
        options.PollInterval = TimeSpan.FromMilliseconds(5);
        configure?.Invoke(options);
        return new Worker(pool.DataSource, options);
    }

    /// <summary>A worker call in the background. A fixture that fails early skips its own stop, so a cleanup stops the worker.</summary>
    private Task<T> Running<T>(Worker subject, Func<Task<T>> action)
    {
        var task = Task.Run(action);
        _cleanups.Add(async () =>
        {
            subject.Stop();
            await Settled(task);
        });
        return task;
    }

    private Task<bool> Running(Worker subject, Func<Task> action) =>
        Running(subject, async () =>
        {
            await action();
            return true;
        });

    /// <summary>
    /// Runs each cleanup in reverse order, and waits for each one. A cleanup that fails does not stop
    /// the others, and the first failure is thrown after the last cleanup.
    /// </summary>
    private async Task CleanUpAsync()
    {
        var cleanups = _cleanups.AsEnumerable().Reverse().ToList();
        _cleanups.Clear();
        Exception? first = null;
        foreach (var cleanup in cleanups)
        {
            try
            {
                await cleanup();
            }
            catch (Exception error)
            {
                first ??= error;
            }
        }

        if (first is not null)
        {
            throw new Failure($"a cleanup failed: {first.GetType().Name}: {first.Message}");
        }
    }

    /// <summary>The result of a worker call, with its error.</summary>
    private static async Task<T> JoinAsync<T>(Task<T> task)
    {
        try
        {
            return await task.WaitAsync(Patience);
        }
        catch (TimeoutException)
        {
            throw new Failure("the worker run did not return");
        }
    }

    private static async Task JoinAsync(Task task)
    {
        try
        {
            await task.WaitAsync(Patience);
        }
        catch (TimeoutException)
        {
            throw new Failure("the worker run did not return");
        }
    }

    /// <summary>
    /// Waits for a stopped <paramref name="run"/> for its shutdown <paramref name="grace"/> and then
    /// <see cref="Patience"/>, and ignores its result. A run that has not returned by then fails the
    /// fixture. The runner calls it in a <c>finally</c> block, so the wait also bounds a fixture that
    /// fails early. <c>Worker.DisposeAsync</c> waits for the run without a bound, so without this
    /// wait the suite hangs instead of failing (SM-1801).
    /// </summary>
    private static async Task StoppedAsync(Task run, TimeSpan grace)
    {
        try
        {
            await run.WaitAsync(grace + Patience);
        }
        catch (TimeoutException)
        {
            throw new Failure($"the worker run did not return within its shutdown grace of {grace.TotalSeconds} s and then {Patience.TotalSeconds} s");
        }
        catch (Exception)
        {
            // The fixture reports its own outcome; this wait only bounds the run.
        }
    }

    /// <summary>Waits a bounded time for <paramref name="task"/>, and ignores its result.</summary>
    private static async Task Settled(Task task)
    {
        try
        {
            await task.WaitAsync(Patience);
        }
        catch (Exception)
        {
            // The fixture already reported its outcome; this wait only bounds the task.
        }
    }

    private static async Task<bool> Completes(Task task, TimeSpan timeout)
    {
        try
        {
            await task.WaitAsync(timeout);
            return true;
        }
        catch (TimeoutException)
        {
            return false;
        }
    }

    private static async Task Started(TaskCompletionSource started, string message, TimeSpan? timeout = null) =>
        Failure.Check(await Completes(started.Task, timeout ?? TimeSpan.FromSeconds(5)), message);

    /// <summary>Waits until <paramref name="token"/> is cancelled, or fails after 5 s.</summary>
    private static async Task WaitForCancellationAsync(string message, CancellationToken token)
    {
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(5), token);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            return;
        }

        throw new InvalidOperationException(message);
    }

    /// <summary>Waits until <paramref name="latch"/> is set, or throws after 10 s.</summary>
    private static async Task WaitAsync(ManualResetEventSlim latch, string message, TimeSpan? timeout = null)
    {
        var deadline = Stopwatch.GetTimestamp();
        while (!latch.IsSet)
        {
            if (Stopwatch.GetElapsedTime(deadline) > (timeout ?? Patience))
            {
                throw new InvalidOperationException(message);
            }

            await Task.Delay(2);
        }
    }

    private static void Maximum(ref int target, int value)
    {
        var current = Volatile.Read(ref target);
        while (value > current)
        {
            var seen = Interlocked.CompareExchange(ref target, value, current);
            if (seen == current)
            {
                return;
            }

            current = seen;
        }
    }

    private static Task EventuallyAsync(string message, long timeoutSeconds, Func<bool> condition) =>
        EventuallyAsync(message, timeoutSeconds, () => Task.FromResult(condition()));

    private static async Task EventuallyAsync(string message, long timeoutSeconds, Func<Task<bool>> condition)
    {
        var start = Stopwatch.GetTimestamp();
        while (!await condition())
        {
            if (Stopwatch.GetElapsedTime(start) > TimeSpan.FromSeconds(timeoutSeconds))
            {
                throw new Failure(message);
            }

            await Task.Delay(5);
        }
    }

    private static async Task<int> ClaimAsync(NpgsqlConnection connection, string queue, string workerId, int lease) =>
        (await Sql.RowsAsync(connection, SqlCatalogue.ClaimV1, [Parameters.Text(queue), Parameters.Text(workerId), Parameters.Integer(lease)], CancellationToken.None)).Count;

    private async Task<DateTimeOffset> ExpiryAsync(Guid taskId)
    {
        var text = await ValueAsync($"SELECT expires_at::text FROM workhorse.task_runtime WHERE task_id = '{taskId}'");
        Failure.Check(text is not null, $"task {taskId} holds no lease");
        return Database.Instant(text!);
    }

    private async Task<DateTimeOffset> RenewalAsync(Guid taskId, DateTimeOffset previous, long timeoutSeconds)
    {
        var renewed = previous;
        await EventuallyAsync($"the lease of {taskId} was not renewed", timeoutSeconds, async () => (renewed = await ExpiryAsync(taskId)) > previous);
        return renewed;
    }

    private async Task<bool> WaitsOnAsync(int pid, string? lockName) =>
        await ValueAsync(
            $"SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = {pid} AND wait_event_type = 'Lock'{(lockName is null ? "" : $" AND wait_event = '{lockName}'")})") == "t";

    private async Task<long> AttemptsAsync(Guid taskId) =>
        long.Parse((await ValueAsync($"SELECT count(*) FROM workhorse.attempt_history WHERE task_id = '{taskId}'"))!, CultureInfo.InvariantCulture);

    private async Task<long> ReleasesAsync(Guid taskId) =>
        long.Parse((await ValueAsync($"SELECT count(*) FROM workhorse.task_event WHERE task_id = '{taskId}' AND event_type = 'released'"))!, CultureInfo.InvariantCulture);

    private async Task<OrderedDictionary<string, object?>> StateAsync(Guid taskId)
    {
        var rows = await RowsAsync(
            $"""
            SELECT state::text AS state, current_attempt, error->>'name' AS error_name FROM workhorse.task_runtime WHERE task_id = '{taskId}'
            UNION ALL SELECT state::text, current_attempt, error->>'name' FROM workhorse.task_outcome WHERE task_id = '{taskId}'
            UNION ALL SELECT state, attempt, NULL FROM workhorse.fast_task_runtime WHERE task_id = '{taskId}'
            UNION ALL SELECT state, attempt, error->>'name' FROM workhorse.fast_task_outcome WHERE task_id = '{taskId}'
            """);
        Failure.Check(rows.Count == 1, $"task {taskId} has {rows.Count} state rows");
        var row = Json.Object(rows[0])!;
        return Json.Members(("state", row["state"]), ("attempt", row["current_attempt"]), ("errorName", row["error_name"]));
    }

    private async Task ExpectStateAsync(Guid taskId, OrderedDictionary<string, object?> expected)
    {
        var actual = await StateAsync(taskId);
        var want = Json.Members(("state", expected.GetValueOrDefault("state")), ("attempt", expected.GetValueOrDefault("attempt")));
        var got = Json.Members(("state", actual["state"]), ("attempt", actual["attempt"]));
        if (expected.TryGetValue("errorName", out var errorName))
        {
            want["errorName"] = errorName;
            got["errorName"] = actual["errorName"];
        }

        Failure.Check(Matcher.Same(want, got), $"task state {Matcher.Render(actual)}, want {Matcher.Render(want)}");
    }

    private async Task ExpectStatesAsync(Dictionary<string, Guid> taskIds, OrderedDictionary<string, object?> expected)
    {
        foreach (var (key, want) in expected)
        {
            await ExpectStateAsync(taskIds[key], Runner.Object(want, key));
        }
    }

    private async Task ExpectOutcomesAsync(Guid taskId, List<object?> expected)
    {
        var outcomes = (await RowsAsync($"SELECT outcome::text AS outcome FROM workhorse.attempt_history WHERE task_id = '{taskId}' ORDER BY attempt"))
            .Select(row => Json.Object(row)!["outcome"])
            .ToList();
        Failure.Check(Matcher.Same(outcomes, expected), $"attempt outcomes {Matcher.Render(outcomes)}, want {Matcher.Render(expected)}");
    }

    /// <summary>The first column of the one row that <paramref name="sql"/> returns, as text, or <c>null</c>.</summary>
    private async Task<string?> ValueAsync(string sql)
    {
        await using var connection = await _database.DataSource.OpenConnectionAsync();
        await using var command = new NpgsqlCommand(sql, connection) { AllResultTypesAreUnknown = true };
        await using var reader = await command.ExecuteReaderAsync();
        return await reader.ReadAsync() && !await reader.IsDBNullAsync(0) ? reader.GetString(0) : null;
    }

    private async Task<List<object?>> RowsAsync(string sql)
    {
        await using var connection = await _database.DataSource.OpenConnectionAsync();
        return Database.Rows(connection, sql);
    }

    private async Task UpdateAsync(string sql)
    {
        await using var connection = await _database.DataSource.OpenConnectionAsync();
        Database.Run(connection, sql);
    }

    /// <summary>
    /// Two JSON values that agree, with the same kind of each number. Object keys compare as a set,
    /// because <c>jsonb</c> reorders them.
    /// </summary>
    private static bool Exact(object? left, object? right)
    {
        if (left is long or double or System.Numerics.BigInteger || right is long or double or System.Numerics.BigInteger)
        {
            return left is not null && right is not null && left.GetType() == right.GetType() && left.Equals(right);
        }

        if (left is List<object?> list)
        {
            return right is List<object?> other && list.Count == other.Count && list.Zip(other).All(pair => Exact(pair.First, pair.Second));
        }

        if (Json.Object(left) is { } members || Json.Object(right) is not null)
        {
            var leftMembers = Json.Object(left);
            var rightMembers = Json.Object(right);
            return leftMembers is not null && rightMembers is not null
                && leftMembers.Keys.ToHashSet(StringComparer.Ordinal).SetEquals(rightMembers.Keys)
                && leftMembers.All(member => Exact(member.Value, rightMembers[member.Key]));
        }

        return Matcher.Same(left, right);
    }
}
