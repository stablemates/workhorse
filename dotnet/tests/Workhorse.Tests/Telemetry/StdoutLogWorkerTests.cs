using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;
using Workhorse.Hosting;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Hosting;
using Workhorse.Tests.Testing;
using static Workhorse.Tests.Testing.WorkerHarness;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// The worker log sink against PostgreSQL (ADR 0131 section 3). A worker without a logger factory
/// writes each worker record to standard output, and a logger factory of the application wins. Each
/// test gives its worker a <see cref="StdoutCapture"/> and an environment of its own through the
/// internal constructor, so it changes no process state.
/// </summary>
public sealed class StdoutLogWorkerTests(ScratchDatabase database) : IClassFixture<ScratchDatabase>
{
    private static readonly string[] TaskKeys = ["workhorse.queue.name", "workhorse.task.attempt", "workhorse.task.id", "workhorse.task.type", "workhorse.worker.id"];

    private readonly string _queue = UniqueQueue("stdout");

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private NpgsqlDataSource DataSource => database.DataSource;

    private Worker Worker(StdoutCapture capture, string? level = "debug", Action<WorkerOptions>? configure = null) =>
        new(DataSource, Options(_queue, options =>
        {
            // The harness gives each worker the test logger. This worker writes to standard output.
            options.LoggerFactory = null;
            options.PollingOnly = true;
            options.DisableRegistry = true;
            configure?.Invoke(options);
        }), TestEnvironment.Level(level), () => capture.Writer);

    /// <summary>
    /// [no logger] A worker without a logger factory writes its records to standard output, with the
    /// fixed TypeScript bodies. [task queue name] Each task record carries the queue of the task.
    /// </summary>
    [Fact]
    public async Task AWorkerWithoutALoggerWritesItsRecordsToStandardOutput()
    {
        var taskId = (await new Queue(DataSource, new QueueOptions { DefaultQueue = _queue }).EnqueueAsync("mail", 1, Token)).TaskId;
        var capture = new StdoutCapture();
        await using var worker = Worker(capture);
        worker.Handle<int>("mail", (_, _) => Task.CompletedTask);
        Assert.True(await worker.RunOnceAsync(Token));

        var records = capture.Records;
        Assert.Equal(
            [
                ("workhorse.handler.registered", "DEBUG", "Task handler registered"),
                ("workhorse.task.claimed", "DEBUG", "Task claimed"),
                ("workhorse.handler.started", "DEBUG", "Task handler started"),
                ("workhorse.task.completed", "DEBUG", "Task completed"),
                ("workhorse.task.execution_finished", "INFO", "Task execution finished"),
                ("workhorse.handler.finished", "DEBUG", "Task handler finished"),
            ],
            records.Select(record => (Text(record, "eventName"), Text(record, "severityText"), Text(record, "body"))));
        foreach (var record in records.Skip(1))
        {
            var attributes = record.GetProperty("attributes");
            Assert.Equal(taskId.ToString("D"), attributes.GetProperty("workhorse.task.id").GetString());
            Assert.Equal(_queue, attributes.GetProperty("workhorse.queue.name").GetString());
            Assert.Equal(worker.WorkerId, attributes.GetProperty("workhorse.worker.id").GetString());
            Assert.Equal("""{"service.name":"unknown_service:dotnet","telemetry.sdk.language":"dotnet"}""", record.GetProperty("resource").GetRawText());
        }
    }

    /// <summary>At the default threshold, a successful task gives exactly one record: <c>workhorse.task.execution_finished</c>.</summary>
    [Fact]
    public async Task TheDefaultThresholdWritesOneRecordForASuccessfulTask()
    {
        await new Queue(DataSource, new QueueOptions { DefaultQueue = _queue }).EnqueueAsync("mail", 1, Token);
        var capture = new StdoutCapture();
        await using var worker = Worker(capture, level: null);
        worker.Handle<int>("mail", (_, _) => Task.CompletedTask);
        Assert.True(await worker.RunOnceAsync(Token));

        var record = Assert.Single(capture.Records);
        Assert.Equal("workhorse.task.execution_finished", Text(record, "eventName"));
        Assert.Equal("INFO", Text(record, "severityText"));
        Assert.Equal("succeeded", record.GetProperty("attributes").GetProperty("workhorse.handler.outcome").GetString());
    }

    /// <summary>
    /// [logger wins] A logger factory of the application gets each worker record, and standard
    /// output gets nothing. <see cref="NullLoggerFactory.Instance"/> is a factory, so it is the
    /// opt-out (ADR 0131 section 3.2).
    /// </summary>
    [Theory]
    [InlineData("recorder")]
    [InlineData("null")]
    public async Task ALoggerFactoryWinsOverStandardOutput(string factory)
    {
        await new Queue(DataSource, new QueueOptions { DefaultQueue = _queue }).EnqueueAsync("mail", 1, Token);
        using var recorder = new LogRecorder();
        var capture = new StdoutCapture();
        await using var worker = Worker(capture, configure: options => options.LoggerFactory = factory == "null" ? NullLoggerFactory.Instance : recorder);
        worker.Handle<int>("mail", (_, _) => Task.CompletedTask);
        Assert.True(await worker.RunOnceAsync(Token));

        Assert.Empty(capture.Lines);
        Assert.Equal(factory == "null" ? 0 : 1, recorder.Of("workhorse.task.execution_finished").Count);
    }

    /// <summary>
    /// [logger wins] <c>Workhorse.Hosting</c> gives the worker the logger factory of the container,
    /// so a hosted worker writes nothing to standard output. The test gives the process writer a
    /// capture for its run, and reads only the records of its own worker.
    /// </summary>
    [Fact]
    public async Task AHostedWorkerKeepsTheLoggerOfTheContainer()
    {
        var capture = new StdoutCapture();
        var previous = StdoutLogWriter.ReplaceProcess(capture.Writer);
        try
        {
            var testing = new HostingTesting(DataSource, _queue);
            testing.Services.AddWorkhorseWorker(handlers => handlers.Handle<int>("hosted.mail", (_, _) => Task.CompletedTask));
            using var host = testing.Build();
            await host.StartAsync(Token);
            var task = await host.Services.GetRequiredService<Queue>().EnqueueAsync("hosted.mail", 1, Token);
            await TaskInStateAsync(DataSource, task.TaskId, "succeeded");
            await host.StopAsync(Token);

            var workerId = host.Services.GetRequiredService<Microsoft.Extensions.Options.IOptions<WorkerOptions>>().Value.WorkerId!;
            Assert.Empty(capture.OfWorker(workerId));
            Assert.True(testing.Log.Count("workhorse.task.execution_finished") > 0, "the container logger got no worker record");
        }
        finally
        {
            StdoutLogWriter.ReplaceProcess(previous);
        }
    }

    /// <summary>
    /// [invalid level] Each invalid case of <c>environment.json</c> stops the constructor with
    /// <see cref="InvalidOperationException"/>, also when the worker has a logger factory.
    /// </summary>
    [Fact]
    public void AnInvalidLevelStopsTheConstructorAlsoWithALogger()
    {
        var levels = Repository.Json("protocol/log-format/environment.json").GetProperty("levels").EnumerateArray()
            .Where(level => level.TryGetProperty("error", out _))
            .ToList();
        Assert.NotEmpty(levels);
        foreach (var level in levels)
        {
            foreach (var factory in new ILoggerFactory?[] { null, NullLoggerFactory.Instance })
            {
                var thrown = Assert.Throws<InvalidOperationException>(() => new Worker(
                    DataSource, Options(_queue, options => options.LoggerFactory = factory), TestEnvironment.Level(level.GetProperty("value").GetString()), null));
                Assert.Equal(level.GetProperty("error").GetString(), thrown.Message);
            }
        }
    }

    /// <summary>
    /// [application queue] A <see cref="Queue"/> of the application is not the worker, so its
    /// records do not go to standard output, also when a handler calls it. A task group add from the
    /// handler context is a durable call of the worker, so its enqueue record does.
    /// </summary>
    [Fact]
    public async Task AnApplicationQueueInAHandlerWritesNothingToStandardOutput()
    {
        var application = new Queue(DataSource, new QueueOptions { DefaultQueue = _queue });
        var block = await application.TaskGroupAsync(
            new TaskGroupCallbacks { Name = "stdout group" }, builder => builder.Add("member", null, new EnqueueOptions { Queue = _queue }), Token);
        var memberId = block.Tasks[0].TaskId;
        Guid? added = null;
        Guid? byApplication = null;
        var capture = new StdoutCapture();
        await using var worker = Worker(capture);
        worker.Handle<object?>("member", async (context, _) =>
        {
            if (context.Task.Id == memberId)
            {
                byApplication = (await application.EnqueueAsync("other", 1, Token)).TaskId;
                added = (await context.TaskGroup.AddAsync([new EnqueueRequest { TaskType = "member" }]))[0].TaskId;
            }
        });
        Assert.True(await worker.RunOnceAsync(Token));
        await TaskInStateAsync(DataSource, memberId, "succeeded");

        var enqueued = Assert.Single(capture.Of("workhorse.task.enqueued"));
        Assert.Equal("Task enqueued", Text(enqueued, "body"));
        Assert.Equal(added!.Value.ToString("D"), enqueued.GetProperty("attributes").GetProperty("workhorse.task.id").GetString());
        Assert.DoesNotContain(capture.Lines, line => line.Contains(byApplication!.Value.ToString("D"), StringComparison.Ordinal));
    }

    /// <summary>
    /// [task queue name] The durable records of a handler context carry the queue of the task, and
    /// [body variants] the child records give the body of their call site.
    /// </summary>
    [Fact]
    public async Task TheDurableRecordsCarryTheQueueOfTheTask()
    {
        var queue = new Queue(DataSource, new QueueOptions { DefaultQueue = _queue });
        var parentId = (await queue.EnqueueAsync("parent", 1, Token)).TaskId;
        // An activation has one child set, so a second parent runs the set.
        var setParentId = (await queue.EnqueueAsync("set-parent", 1, Token)).TaskId;
        var capture = new StdoutCapture();
        await using var worker = Worker(capture);
        worker.Handle<int, int>("parent", async (context, _) =>
        {
            await context.CheckpointAsync("step", _ => Task.FromResult(1));
            await context.SetProgressAsync(new { stage = "one" });
            await context.SleepAsync("nap", TimeSpan.FromMilliseconds(1));
            return await context.RunChildAsync<int, int>("kid", "child", 2, new EnqueueOptions());
        });
        worker.Handle<int, int>("set-parent", async (context, _) =>
            (await context.RunChildrenAllAsync([new ChildRequest { Name = "a", TaskType = "child", Payload = 3 }]))["a"].GetInt32());
        worker.Handle<int, int>("child", (_, payload) => Task.FromResult(payload));
        for (var pass = 0; pass < 30; pass++)
        {
            if ((await TaskAsync(DataSource, parentId)).Text("state") == "succeeded" && (await TaskAsync(DataSource, setParentId)).Text("state") == "succeeded")
            {
                break;
            }

            await ScalarAsync(DataSource, "SELECT count(*) FROM workhorse.tick_v1(100, 100)");
            await worker.RunOnceAsync(Token);
        }

        foreach (var id in new[] { parentId, setParentId })
        {
            var done = await TaskAsync(DataSource, id);
            Assert.True(done.Text("state") == "succeeded", done.Text("error"));
        }

        var parents = new[] { parentId.ToString("D"), setParentId.ToString("D") };
        var expected = new (string Event, string Body)[]
        {
            ("workhorse.task.checkpoint_saved", "Task checkpoint persisted"),
            ("workhorse.task.progress_updated", "Task progress persisted"),
            ("workhorse.task.wait_processed", "Durable task wait processed"),
            ("workhorse.task.child_processed", "Child task processed"),
            ("workhorse.task.child_processed", "Child set processed"),
        };
        foreach (var (name, body) in expected)
        {
            var record = capture.Of(name).First(record =>
                Text(record, "body") == body && parents.Contains(record.GetProperty("attributes").GetProperty("workhorse.task.id").GetString()));
            Assert.Equal(_queue, record.GetProperty("attributes").GetProperty("workhorse.queue.name").GetString());
        }
    }

    /// <summary>
    /// [task queue name] The accepted and the rejected heartbeat records carry the queue of the
    /// task. A cancellation request makes the next heartbeat a rejection.
    /// </summary>
    [Fact]
    public async Task TheHeartbeatRecordsCarryTheQueueOfTheTask()
    {
        var queue = new Queue(DataSource, new QueueOptions { DefaultQueue = _queue });
        var taskId = (await queue.EnqueueAsync("slow", 1, Token)).TaskId;
        var capture = new StdoutCapture();
        await using var worker = Worker(capture, configure: options =>
        {
            options.Lease = TimeSpan.FromSeconds(3);
            options.Heartbeat = TimeSpan.FromMilliseconds(100);
        });
        worker.Handle<int>("slow", async (context, _) =>
        {
            await EventuallyAsync(() => capture.Of("workhorse.task.heartbeat_accepted").Count > 0, "a heartbeat is accepted");
            await queue.CancelAsync(taskId, new CancelOptions(), Token);
            try
            {
                await Task.Delay(Timeout.Infinite, context.CancellationToken);
            }
            catch (OperationCanceledException)
            {
                // The handler returns after the cancellation.
            }
        });
        Assert.True(await worker.RunOnceAsync(Token));

        foreach (var name in new[] { "workhorse.task.heartbeat_accepted", "workhorse.task.heartbeat_rejected" })
        {
            var record = capture.Of(name)[0];
            var attributes = record.GetProperty("attributes");
            Assert.Equal(taskId.ToString("D"), attributes.GetProperty("workhorse.task.id").GetString());
            Assert.Equal(_queue, attributes.GetProperty("workhorse.queue.name").GetString());
            Assert.Superset(TaskKeys.ToHashSet(), attributes.EnumerateObject().Select(property => property.Name).ToHashSet());
        }
    }

    /// <summary>
    /// [body variants] A local pause and resume and an operator pause and resume give their four
    /// bodies on standard output (ADR 0131 section 6.3).
    /// </summary>
    [Fact]
    public async Task EachPauseAndResumeGivesTheBodyOfItsSource()
    {
        var capture = new StdoutCapture();
        await using var worker = Worker(capture, configure: options =>
        {
            options.DisableRegistry = false;
            options.RegistryInterval = TimeSpan.FromMilliseconds(100);
            options.MaintenanceInterval = TimeSpan.FromHours(1);
            options.MaintenanceRoutineInterval = TimeSpan.FromHours(1);
        });
        await using var running = new RunningWorker(worker);
        await EventuallyAsync(() => capture.Of("workhorse.worker.registered").Count > 0, "the worker registers");
        worker.Pause();
        worker.Resume();
        var admin = new Admin(DataSource);
        var audit = new AdminAudit { Actor = "dotnet-test", Reason = "stdout body test", RequestId = Guid.NewGuid().ToString("N") };
        Assert.NotNull(await admin.SetWorkerPausedAsync(worker.WorkerId, true, audit, Token));
        await EventuallyAsync(() => capture.Of("workhorse.worker.paused").Count == 2, "the remote pause is logged");
        Assert.NotNull(await admin.SetWorkerPausedAsync(worker.WorkerId, false, audit, Token));
        await EventuallyAsync(() => capture.Of("workhorse.worker.resumed").Count == 2, "the remote resume is logged");
        await running.StopAsync();

        Assert.Equal(["Worker paused locally", "Worker paused remotely"], capture.Of("workhorse.worker.paused").Select(record => Text(record, "body")));
        Assert.Equal(["Worker resumed locally", "Worker resumed remotely"], capture.Of("workhorse.worker.resumed").Select(record => Text(record, "body")));
        // An operator call of an Admin object is not a worker record.
        Assert.DoesNotContain(capture.Records, record => Text(record, "body") is "Worker paused" or "Worker resumed");
    }

    /// <summary>
    /// [dispose after a run] <c>await using</c> disposes a worker after its run stopped. The
    /// disposal has no run to stop, so it writes no second <c>workhorse.worker.stop_requested</c>,
    /// and <c>workhorse.worker.stopped</c> stays the last record.
    /// </summary>
    [Fact]
    public async Task DisposalAfterACompletedRunWritesNoSecondStopRecord()
    {
        var capture = new StdoutCapture();
        await using (var worker = Worker(capture, level: "info"))
        {
            using var stop = CancellationTokenSource.CreateLinkedTokenSource(Token);
            var running = worker.RunAsync(stop.Token);
            await EventuallyAsync(() => capture.Of("workhorse.worker.started").Count > 0, "the worker starts");
            await stop.CancelAsync();
            await running;
        }

        Assert.Single(capture.Of("workhorse.worker.stop_requested"));
        Assert.Equal("workhorse.worker.stopped", Text(capture.Records[^1], "eventName"));
    }

    /// <summary>
    /// [dispose during a run] A disposal during a run stops the run and waits for it. It writes one
    /// <c>workhorse.worker.stop_requested</c> before <c>workhorse.worker.stopped</c>.
    /// </summary>
    [Fact]
    public async Task DisposalDuringARunStopsItWithOneStopRecord()
    {
        var capture = new StdoutCapture();
        Task running;
        await using (var worker = Worker(capture, level: "info"))
        {
            running = worker.RunAsync(Token);
            await EventuallyAsync(() => capture.Of("workhorse.worker.started").Count > 0, "the worker starts");
        }

        Assert.True(running.IsCompleted, "the disposal returned before the run ended");
        await running;
        Assert.Equal(
            ["workhorse.worker.started", "workhorse.worker.stop_requested", "workhorse.worker.stopped"],
            capture.Records.Select(record => Text(record, "eventName")).Where(name => name is not null && name.StartsWith("workhorse.worker.st", StringComparison.Ordinal)));
    }

    /// <summary>
    /// [failed output] Each write to standard output fails with an error that does not close the
    /// route, and the report to standard error also fails. The run still stops, and the disposal
    /// returns within its bound. The worker writes each later record again, and reports once.
    /// </summary>
    [Fact]
    public async Task DisposalCompletesWhenStandardOutputAndTheReportBothThrow()
    {
        var output = new ThrowingOutput();
        var reports = 0;
        var writer = new StdoutLogWriter(output, _ =>
        {
            Interlocked.Increment(ref reports);
            throw new IOException("injected: standard error failed");
        });
        var worker = new Worker(DataSource, Options(_queue, options =>
        {
            options.LoggerFactory = null;
            options.PollingOnly = true;
            options.DisableRegistry = true;
        }), TestEnvironment.Level("info"), () => writer);
        var running = worker.RunAsync(Token);
        await EventuallyAsync(() => output.Calls > 0, "the worker writes its first record");

        await worker.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(30), Token);
        await running.WaitAsync(TimeSpan.FromSeconds(30), Token);

        Assert.False(writer.Closed);
        // workhorse.worker.started, workhorse.worker.stop_requested, and workhorse.worker.stopped.
        Assert.True(output.Calls >= 3, $"the worker wrote {output.Calls} records");
        Assert.Equal(1, Volatile.Read(ref reports));
    }

    private static string? Text(JsonElement record, string key) => record.TryGetProperty(key, out var value) ? value.GetString() : null;

    /// <summary>An output whose each write fails with <c>EIO</c>, which does not close the route.</summary>
    private sealed class ThrowingOutput : Stream
    {
        private int _calls;

        internal int Calls => Volatile.Read(ref _calls);

        public override bool CanRead => false;

        public override bool CanSeek => false;

        public override bool CanWrite => true;

        public override long Length => throw new NotSupportedException();

        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

        public override void Write(byte[] buffer, int offset, int count)
        {
            Interlocked.Increment(ref _calls);
            throw new IOException("injected: Input/output error", 5);
        }

        public override void Flush()
        {
        }

        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();

        public override void SetLength(long value) => throw new NotSupportedException();
    }
}
