using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using Npgsql;
using Workhorse.Internal;
using Workhorse.Internal.Database;
using Workhorse.Internal.Runtime;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// The failed-round test runs alone. The counter has no queue attribute, and the meter listener sees
/// the whole process, so a failed round of a parallel test would add a measurement.
/// </summary>
[CollectionDefinition(nameof(HeartbeatRoundFailureTelemetryTests), DisableParallelization = true)]
public sealed class HeartbeatRoundFailureTelemetryRunsAlone;

/// <summary>The telemetry of a heartbeat round that fails before PostgreSQL gives a verdict (SM-1704).</summary>
[Collection(nameof(HeartbeatRoundFailureTelemetryTests))]
public sealed class HeartbeatRoundFailureTelemetryTests(ScratchDatabase database) : TelemetryDatabaseCase(database)
{
    private const string RoundFailure = "workhorse.worker.heartbeat.round_failure";

    /// <summary>The reasons the failed-round test accepts: the injected failure, and a later round that reaches its deadline.</summary>
    private static readonly string[] Reasons = ["connection", "timeout"];

    private readonly ScratchDatabase _database = database;

    /// <summary>
    /// The first heartbeat statement fails with an I/O error before it goes out, as a broken socket
    /// does. The worker counts that round once as a <c>connection</c> failure. The round gives no
    /// ownership verdict, so the ownership counter stays empty. The next rounds renew the lease, and
    /// the task completes.
    /// <para>
    /// SM-1817: with a 100 ms heartbeat, each round of the dedicated heartbeat has a 75 ms bound and a
    /// server budget of about 18 ms. On a loaded host, a later round can reach that bound and count
    /// once as <c>timeout</c>. That is a second failed round, so the test accepts it.
    /// </para>
    /// </summary>
    [Fact]
    public async Task AFailedRoundCountsOnceAndTheTaskStillCompletes()
    {
        var heartbeats = 0;
        // Npgsql calls the command filter only while its activity source has a listener. This one
        // samples nothing.
        using var npgsql = new ActivityListener
        {
            ShouldListenTo = source => source.Name == "Npgsql",
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.None,
        };
        ActivitySource.AddActivityListener(npgsql);
        var builder = _database.CreateDataSourceBuilder();
        builder.ConfigureTracing(tracing => tracing.ConfigureCommandFilter(command =>
        {
            if (command.CommandText == SqlCatalogue.HeartbeatManyV2.Sql && Interlocked.Increment(ref heartbeats) == 1)
            {
                throw new IOException("injected: the heartbeat socket broke");
            }

            return false;
        }));
        await using var dataSource = builder.Build();

        var taskId = await EnqueueAsync("email.send");
        await using var worker = new Worker(dataSource, Options(QueueName, options =>
        {
            options.PollingOnly = true;
            options.DisableRegistry = true;
            options.Lease = TimeSpan.FromSeconds(5);
            options.Heartbeat = TimeSpan.FromMilliseconds(100);
            options.MaintenanceInterval = TimeSpan.FromHours(1);
        }));
        worker.Handle<object?, object?>("email.send", async (_, _) =>
        {
            // A round after the failed one commits a renewal in PostgreSQL before the handler returns.
            // Only a committed renewal ends this wait (SM-1817).
            await EventuallyAsync(() => RenewedAsync(taskId), "a heartbeat round after the failed one renews the lease");
            return new { done = true };
        });
        Assert.True(await worker.RunOnceAsync(Token));

        Assert.Equal("succeeded", (await TaskAsync(DataSource, taskId)).Text("state"));
        var points = Recorder.Of(RoundFailure);
        var point = Assert.Single(points, point => Reason(point) == "connection");
        Assert.Equal(1, point.Value);
        // A later round that reaches its deadline is a second failed round (SM-1817).
        Assert.All(points, point => Assert.Contains(Reason(point), Reasons));
        Assert.Equal("{round}", Recorder.Instruments[RoundFailure].Unit);
        Assert.Empty(Recorder.Of("workhorse.worker.heartbeat.failure"));
        Recorder.AssertGoverned(Surface);
    }

    /// <summary>
    /// Whether a heartbeat has renewed the lease of <paramref name="taskId"/> since its claim. The
    /// claim sets <c>heartbeat_at</c> to <c>acquired_at</c>, and only a committed renewal moves it later.
    /// </summary>
    private async Task<bool> RenewedAsync(Guid taskId) =>
        await ScalarAsync(
            DataSource,
            "SELECT heartbeat_at > acquired_at FROM workhorse.task_runtime WHERE task_id = $1",
            taskId) is true;

    /// <summary>The failure reason of <paramref name="point"/>, its only tag.</summary>
    private static string? Reason(TelemetryRecorder.Measurement point)
    {
        var tag = Assert.Single(point.Tags);
        Assert.Equal(Names.HeartbeatFailureReason, tag.Key);
        return (string?)tag.Value;
    }
}

/// <summary>
/// The record of a failed heartbeat round (ADR 0131 section 6.1). The class shares the collection of
/// <see cref="HeartbeatRoundFailureTelemetryTests"/>, so it runs alone, and it starts no meter
/// listener: the round failure instrument is disabled, and the record must still come.
/// </summary>
[Collection(nameof(HeartbeatRoundFailureTelemetryTests))]
public sealed class HeartbeatRoundFailedRecordTests(ScratchDatabase database) : IClassFixture<ScratchDatabase>
{
    private static readonly string[] Reasons = ["connection", "timeout"];

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    /// <summary>
    /// [heartbeat round failed record] The first heartbeat statement fails with an I/O error. The
    /// worker writes one <c>workhorse.worker.heartbeat_round_failed</c> warning through its sink, with
    /// its ID, the failure reason, and the error type. No meter listener is enabled.
    /// </summary>
    [Fact]
    public async Task AFailedRoundWritesOneWarningThroughTheSinkOfTheWorker()
    {
        var heartbeats = 0;
        using var npgsql = new ActivityListener
        {
            ShouldListenTo = source => source.Name == "Npgsql",
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.None,
        };
        ActivitySource.AddActivityListener(npgsql);
        var builder = database.CreateDataSourceBuilder();
        builder.ConfigureTracing(tracing => tracing.ConfigureCommandFilter(command =>
        {
            if (command.CommandText == SqlCatalogue.HeartbeatManyV2.Sql && Interlocked.Increment(ref heartbeats) == 1)
            {
                throw new IOException("injected: the heartbeat socket broke");
            }

            return false;
        }));
        await using var dataSource = builder.Build();

        var queue = UniqueQueue("round-record");
        var taskId = await EnqueueAsync(dataSource, queue, "email.send", null);
        var capture = new StdoutCapture();
        await using var worker = new Worker(dataSource, Options(queue, options =>
        {
            // The harness gives each worker the test logger. This worker writes to standard output.
            options.LoggerFactory = null;
            options.PollingOnly = true;
            options.DisableRegistry = true;
            options.Lease = TimeSpan.FromSeconds(5);
            options.Heartbeat = TimeSpan.FromMilliseconds(100);
            options.MaintenanceInterval = TimeSpan.FromHours(1);
        }), TestEnvironment.Level("warn"), () => capture.Writer);
        worker.Handle<object?, object?>("email.send", async (_, _) =>
        {
            await EventuallyAsync(() => capture.Of("workhorse.worker.heartbeat_round_failed").Count > 0, "the failed round writes its record");
            await EventuallyAsync(async () => await ScalarAsync(dataSource, "SELECT heartbeat_at > acquired_at FROM workhorse.task_runtime WHERE task_id = $1", taskId) is true, "a later round renews the lease");
            return null;
        });
        Assert.True(await worker.RunOnceAsync(Token));

        var records = capture.Of("workhorse.worker.heartbeat_round_failed");
        // A later round on a loaded host can reach its bound, and that round writes its own record.
        Assert.Contains(records, record => record.GetProperty("attributes").GetProperty("workhorse.heartbeat.failure_reason").GetString() == "connection");
        foreach (var record in records)
        {
            Assert.Equal("WARN", record.GetProperty("severityText").GetString());
            Assert.Equal("Heartbeat round failed; the worker retries", record.GetProperty("body").GetString());
            var attributes = record.GetProperty("attributes");
            Assert.Equal(["error.type", "workhorse.heartbeat.failure_reason", "workhorse.worker.id"], attributes.EnumerateObject().Select(property => property.Name));
            Assert.Equal(worker.WorkerId, attributes.GetProperty("workhorse.worker.id").GetString());
            Assert.Contains(attributes.GetProperty("workhorse.heartbeat.failure_reason").GetString(), Reasons);
            Assert.False(string.IsNullOrEmpty(attributes.GetProperty("error.type").GetString()));
        }

        // At the warn threshold, no accepted heartbeat reaches standard output.
        Assert.Empty(capture.Of("workhorse.task.heartbeat_accepted"));
    }

    /// <summary>
    /// [split batches] One worker with more leases than one statement holds gets one report for a
    /// round whose first statement fails, not one for each statement.
    /// </summary>
    [Fact]
    public void AWorkerWithSplitBatchesGetsOneReport()
    {
        var round = new FailingRound(sends => sends.Count == 1 ? 1 : 0);
        round.Register("worker-a", 150);
        var reports = round.Run();
        Assert.Equal([("worker-a", "connection", "System.IO.IOException")], reports);
    }

    /// <summary>
    /// [failure after a successful batch] The first position holds worker A and succeeds, and the
    /// second position holds worker B and fails. Only worker B gets a report.
    /// </summary>
    [Fact]
    public void AWorkerWhoseBatchSucceededBeforeTheFailureGetsNoReport()
    {
        var round = new FailingRound(sends => sends.Count == 2 && sends[0] == "worker-a" ? 2 : 0);
        round.Register("worker-a", 1);
        round.Register("worker-b", 1);
        var reports = round.Run();
        Assert.Equal([("worker-b", "connection", "System.IO.IOException")], reports);
    }

    /// <summary>
    /// [failure after a successful batch] Worker A has a lease in each position: its first statement
    /// succeeds and its second fails. Worker A gets one report.
    /// </summary>
    [Fact]
    public void AWorkerWithALeaseInTheFailedPositionGetsOneReport()
    {
        var round = new FailingRound(sends => sends.Count == 2 ? 2 : 0);
        round.Register("worker-a", 101);
        var reports = round.Run();
        Assert.Equal([("worker-a", "connection", "System.IO.IOException")], reports);
    }

    /// <summary>
    /// [rotated send order] A round of three batches that starts at batch 2 sends batch 2, then batch
    /// 0, then batch 1. Batch 0 fails. The workers of batches 0 and 1 get one report each, and the
    /// worker of batch 2 gets none. A report from the list order would name the workers of batches 1
    /// and 2.
    /// </summary>
    [Fact]
    public void TheReportFollowsTheRotatedSendOrder()
    {
        var round = new FailingRound(sends => sends.Count == 2 && sends[0] == "worker-2" ? 2 : 0);
        round.Register("worker-0", 1);
        round.Register("worker-1", 1);
        round.Register("worker-2", 1);
        var reports = round.Run();
        Assert.Equal(
            [("worker-0", "connection", "System.IO.IOException"), ("worker-1", "connection", "System.IO.IOException")],
            reports);
    }

    /// <summary>
    /// A round that reaches its deadline before a statement gives the workers of the statements that
    /// it did not send one report each, with <c>error.type</c> <c>timeout</c>.
    /// </summary>
    [Fact]
    public void ARoundThatReachesItsDeadlineReportsATimeout()
    {
        var round = new FailingRound(sends => sends.Count == 1 && sends[0] == "worker-a" ? -1 : 0, intervalMs: 200);
        round.Register("worker-a", 1);
        round.Register("worker-b", 1);
        var reports = round.Run();
        Assert.Equal([("worker-b", "timeout", "timeout")], reports);
    }

    /// <summary>
    /// [unsent batch] The round gets no connection for the statement of worker A, so the statement
    /// never goes out. The last member of worker A leaves before that. Worker A gets no report,
    /// because the round had no lease of worker A to renew. Worker B, in the later position, gets one.
    /// </summary>
    [Theory]
    [InlineData("expired")]
    [InlineData("no connection")]
    public void AnUnsentBatchDoesNotReportAWorkerWhoseLastMemberLeft(string failure)
    {
        var round = new FailingRound(
            sends => sends.Count == 1 && sends[0] == "worker-a" ? 1 : 0,
            error: () => failure == "expired" ? new RoundExpiredException("injected") : new RoundDeadlineException("injected"),
            leave: ["worker-a"],
            statementSent: false);
        round.Register("worker-a", 1);
        round.Register("worker-b", 1);
        var reports = round.Run();
        Assert.Equal([("worker-b", "timeout", "timeout")], reports);
    }

    /// <summary>
    /// [sent batch] The statement of worker A goes out, and the last member of worker A leaves while
    /// it runs. The statement fails. Worker A still gets a report, because the statement carried its
    /// lease. Worker B, in the later position, also gets one.
    /// </summary>
    [Fact]
    public void ASentBatchReportsTheWorkersThatItCarried()
    {
        var round = new FailingRound(sends => sends.Count == 1 && sends[0] == "worker-a" ? 1 : 0, leave: ["worker-a"]);
        round.Register("worker-a", 1);
        round.Register("worker-b", 1);
        var reports = round.Run();
        Assert.Equal(
            [("worker-a", "connection", "System.IO.IOException"), ("worker-b", "connection", "System.IO.IOException")],
            reports);
    }

    /// <summary>
    /// [late commit] The statement of worker A goes out, and its <c>COMMIT</c> ends after the round
    /// deadline, so the round fails with a <see cref="RoundDeadlineException"/>. The last member of
    /// worker A leaves while the <c>COMMIT</c> runs. Worker A gets one report, because the statement
    /// carried its lease. The type of the error does not make the batch unsent. Worker B, in the
    /// later position, also gets one.
    /// </summary>
    [Fact]
    public void ALateCommitReportsTheWorkersThatTheStatementCarried()
    {
        var round = new FailingRound(
            sends => sends.Count == 1 && sends[0] == "worker-a" ? 1 : 0,
            error: () => new RoundDeadlineException("injected: the COMMIT ended after the deadline"),
            leave: ["worker-a"]);
        round.Register("worker-a", 1);
        round.Register("worker-b", 1);
        var reports = round.Run();
        Assert.Equal([("worker-a", "timeout", "timeout"), ("worker-b", "timeout", "timeout")], reports);
    }

    /// <summary>The lease of a task that does not exist. The heartbeat statement answers it with a status.</summary>
    private static readonly string UnknownLease = $"[{{\"taskId\":\"{Guid.NewGuid()}\",\"fenceToken\":\"1\",\"leaseMs\":60000}}]";

    /// <summary>
    /// [late commit] The held connection marks the batch as sent when its heartbeat statement goes
    /// out, also when the round then fails at its <c>COMMIT</c>. A round that ends before
    /// <c>BEGIN</c> does not mark it.
    /// </summary>
    [Theory]
    [InlineData("commit fails", true)]
    [InlineData("expired before BEGIN", false)]
    public async Task TheHeldConnectionMarksAStatementThatWentOut(string failure, bool statementSent)
    {
        using var npgsql = new ActivityListener
        {
            ShouldListenTo = source => source.Name == "Npgsql",
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.None,
        };
        ActivitySource.AddActivityListener(npgsql);
        var builder = database.CreateDataSourceBuilder();
        builder.ConfigureTracing(tracing => tracing.ConfigureCommandFilter(command =>
            command.CommandText == SessionCommands.Commit
                ? throw new IOException("injected: the COMMIT socket broke")
                : false));
        await using var dataSource = builder.Build();
        var connection = await dataSource.OpenConnectionAsync(Token);
        var held = new HeldConnection(connection);
        var send = new RoundSend();
        var deadline = Monotonic.Now() + (failure == "commit fails" ? Monotonic.Millis(10_000) : HeldConnection.MinRemainingNanos / 2);
        try
        {
            var error = Assert.ThrowsAny<Exception>(() =>
                held.Round(deadline, SqlCatalogue.HeartbeatManyV2, [Parameters.Text("worker-a"), Parameters.Json(UnknownLease)], send));
            Assert.IsType(failure == "commit fails" ? typeof(IOException) : typeof(RoundExpiredException), error);
            Assert.Equal(statementSent, send.StatementSent);
        }
        finally
        {
            held.LetGo();
            await held.Released.Task.WaitAsync(TimeSpan.FromSeconds(30), Token);
        }
    }

    /// <summary>
    /// [later unsent batch] The statement of worker A fails. The last member of worker B, in the
    /// later position, left while that statement ran. Worker B gets no report, because the round had
    /// no lease of worker B to renew.
    /// </summary>
    [Fact]
    public void ALaterBatchDoesNotReportAWorkerWhoseLastMemberLeft()
    {
        var round = new FailingRound(sends => sends.Count == 1 && sends[0] == "worker-a" ? 1 : 0, leave: ["worker-b"]);
        round.Register("worker-a", 1);
        round.Register("worker-b", 1);
        var reports = round.Run();
        Assert.Equal([("worker-a", "connection", "System.IO.IOException")], reports);
    }

    /// <summary>
    /// A heartbeat whose statements the test answers. In the first round after the registrations whose
    /// sends match the rule, the rule fails one send: a positive value is the send number that throws
    /// <paramref name="error"/> (an <see cref="IOException"/> by default), and -1 makes the send wait
    /// past the round deadline. Before the failing send throws, the members of the workers in
    /// <paramref name="leave"/> leave the heartbeat. The failing send marks its statement as sent
    /// when <paramref name="statementSent"/> is true. Each other send marks its statement. Each later
    /// round succeeds.
    /// </summary>
    private sealed class FailingRound(
        Func<IReadOnlyList<string>, int> rule,
        int intervalMs = 20,
        Func<Exception>? error = null,
        string[]? leave = null,
        bool statementSent = true)
    {
        private readonly ConcurrentQueue<(string Worker, string Reason, string ErrorType)> _reports = new();
        private readonly List<Member> _members = [];
        private readonly Dictionary<string, List<Action>> _leaves = new(StringComparer.Ordinal);
        private readonly List<string> _sends = [];
        private long _armedAfter = long.MaxValue;
        private long _round = -1;
        private long _failedRound = -1;

        internal void Register(string workerId, int leases)
        {
            for (var index = 0; index < leases; index++)
            {
                _members.Add(new Member(workerId, intervalMs, _reports));
            }
        }

        internal List<(string Worker, string Reason, string ErrorType)> Run()
        {
            using var dataSource = NpgsqlDataSource.Create("Host=127.0.0.1;Port=1");
            Heartbeat? heartbeat = null;
            heartbeat = new Heartbeat(dataSource, (workerId, leases, send) =>
            {
                var round = heartbeat!.RoundsStarted;
                if (round != _round)
                {
                    _round = round;
                    _sends.Clear();
                }

                _sends.Add(workerId);
                if (_failedRound < 0 && round > Interlocked.Read(ref _armedAfter))
                {
                    var failure = rule(_sends);
                    if (failure != 0)
                    {
                        Volatile.Write(ref _failedRound, round);
                        if (failure > 0)
                        {
                            if (statementSent)
                            {
                                send.MarkStatementSent();
                            }

                            foreach (var worker in leave ?? [])
                            {
                                _leaves[worker].ForEach(remove => remove());
                            }

                            throw error?.Invoke() ?? new IOException("injected: the heartbeat statement failed");
                        }

                        send.MarkStatementSent();
                        var bound = Heartbeat.RoundBoundNanos(Monotonic.Millis(intervalMs));
                        var entered = Monotonic.Now();
                        while (Monotonic.Now() - entered <= bound)
                        {
                            Thread.Sleep(1);
                        }
                    }
                }

                send.MarkStatementSent();
                using var document = JsonDocument.Parse(leases);
                return [.. document.RootElement.EnumerateArray().Select(lease =>
                    new Row(new Dictionary<string, object?> { ["task_id"] = lease.GetProperty("taskId").GetString(), ["status"] = "accepted" }))];
            });
            var removes = new List<Action>();
            foreach (var member in _members)
            {
                var remove = heartbeat.Register(member);
                removes.Add(remove);
                if (!_leaves.TryGetValue(member.WorkerId, out var list))
                {
                    _leaves[member.WorkerId] = list = [];
                }

                list.Add(remove);
            }

            // A round counts itself after its selection, so the round that counts next can have
            // selected before the last registration. Each round after it selected every member.
            Interlocked.Exchange(ref _armedAfter, heartbeat.RoundsStarted + 1);
            try
            {
                var deadline = Monotonic.Now() + Monotonic.Millis(30_000);
                while (Volatile.Read(ref _failedRound) < 0 || heartbeat.RoundsStarted < Volatile.Read(ref _failedRound) + 3)
                {
                    Assert.True(Monotonic.Now() - deadline < 0, "the failing round and two rounds after it did not run");
                    Thread.Sleep(5);
                }
            }
            finally
            {
                removes.ForEach(remove => remove());
            }

            return [.. _reports.OrderBy(report => report.Worker, StringComparer.Ordinal)];
        }
    }

    private sealed class Member(string workerId, int intervalMs, ConcurrentQueue<(string Worker, string Reason, string ErrorType)> reports) : Heartbeat.IMember
    {
        public string WorkerId { get; } = workerId;

        public Guid TaskId { get; } = Guid.NewGuid();

        public long FenceToken => 1;

        public int LeaseMs => 60_000;

        public long IntervalNanos => Monotonic.Millis(intervalMs);

        public long LeaseEndsAt { get; } = Monotonic.Now() + Monotonic.Millis(60_000);

        public void Renew(long sentAt)
        {
        }

        public void Settle(string status)
        {
        }

        public void Fail(Exception error)
        {
        }

        public void RoundFailed(string failureReason, string errorType) => reports.Enqueue((WorkerId, failureReason, errorType));
    }
}
