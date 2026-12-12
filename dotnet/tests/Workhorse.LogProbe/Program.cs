using Microsoft.Extensions.Logging;
using Npgsql;
using Workhorse;
using Workhorse.Internal.Telemetry;

// The probe of the log format gate (ADR 0131 section 8). Without an argument, it runs the gate
// scenario and writes nothing to standard output itself. The modes after it serve the writer tests
// of Workhorse.Tests (StdoutLogProcessTests), which need a child process with a real standard output.
//
//   WORKHORSE_LOG_PROBE_DATABASE_URL=<test database> dotnet Workhorse.LogProbe.dll
return args.Length == 0 ? await GateScenario.RunAsync() : await TestModes.RunAsync(args);

/// <summary>The scenario of the gate, through the public API only.</summary>
internal static class GateScenario
{
    private const string QueueName = "log-probe";
    private const string WorkerNameLabel = "log-probe-worker";
    private static readonly TimeSpan SettleTimeout = TimeSpan.FromSeconds(30);

    internal static async Task<int> RunAsync()
    {
        // The worker reports this maximum as workhorse.worker.pool_max_size.
        await using var dataSource = Database.DataSource(maximumPoolSize: 4);
        var queue = new Queue(dataSource, new QueueOptions { DefaultQueue = QueueName });
        var succeed = await queue.EnqueueAsync("log-probe.succeed", new { }, new EnqueueOptions { Queue = QueueName });
        var fail = await queue.EnqueueAsync("log-probe.fail", new { }, new EnqueueOptions { Queue = QueueName, MaxAttempts = 1 });

        // The probe disposes the worker with await using, as an application does. The disposal comes
        // after the run stopped, so it writes no second workhorse.worker.stop_requested, and the
        // gate sees the records of the TypeScript probe, which also stops the worker once.
        await using var worker = new Worker(dataSource, new WorkerOptions
        {
            Queues = [QueueName],
            Concurrency = 1,
            PollingOnly = true,
            WorkerName = WorkerNameLabel,
        });
        worker.Handle<object?, object>("log-probe.succeed", (_, _) => Task.FromResult<object>(new { }));
        worker.Handle<object?, object>("log-probe.fail", (_, _) => throw new InvalidOperationException("log probe failure"));

        // An Admin record is not a worker record, so these reads write nothing to standard output.
        var admin = new Admin(dataSource);
        using var stop = new CancellationTokenSource();
        var running = worker.RunAsync(stop.Token);
        try
        {
            var deadline = DateTime.UtcNow + SettleTimeout;
            while (true)
            {
                var a = await admin.GetTaskAsync(succeed.TaskId);
                var b = await admin.GetTaskAsync(fail.TaskId);
                if (Final(a) && Final(b))
                {
                    break;
                }

                if (DateTime.UtcNow > deadline)
                {
                    throw new TimeoutException("the probe tasks did not reach a final state");
                }

                await Task.Delay(50);
            }
        }
        finally
        {
            await stop.CancelAsync();
            await running;
        }

        return 0;
    }

    private static bool Final(TaskDetail? task) =>
        task is not null && task.State is TaskState.Succeeded or TaskState.Failed or TaskState.Canceled;
}

/// <summary>
/// The modes for the writer tests. Each mode writes through the internal writer of the process, as a
/// worker does.
/// </summary>
internal static class TestModes
{
    internal static async Task<int> RunAsync(string[] args)
    {
        switch (args[0])
        {
            case "lines":
                // lines <count> <body bytes>: writes numbered records at info, then exits 0.
                Lines(int.Parse(args[1], System.Globalization.CultureInfo.InvariantCulture), int.Parse(args[2], System.Globalization.CultureInfo.InvariantCulture));
                await Console.Error.WriteLineAsync("lines written");
                return 0;
            case "run-once":
            case "run":
                // run-once <copy file> or run <copy file>: one public run path on one task. A recording
                // output copies each line that the writer gets to the file, then gives it to standard output.
                return await RunPathAsync(args[0], args[1]);
            default:
                await Console.Error.WriteLineAsync($"unknown mode {args[0]}");
                return 2;
        }
    }

    private static void Lines(int count, int bodyBytes)
    {
        var sink = new StdoutLogger(StdoutLog.Info, new StdoutResource(StdoutLog.ReadServiceName(null)));
        var filler = new string('x', bodyBytes);
        for (var index = 0; index < count; index++)
        {
            sink.Write("workhorse.log_probe.line", LogLevel.Information, filler, [new("workhorse.log_probe.index", index)]);
        }
    }

    private static async Task<int> RunPathAsync(string mode, string copyFile)
    {
        await using var copy = File.Create(copyFile);
        StdoutLogWriter.ReplaceProcess(new StdoutLogWriter(new RecordingStream(Console.OpenStandardOutput(), copy)));
        await using var dataSource = Database.DataSource(maximumPoolSize: 4);
        var queueName = $"log-probe-{Guid.NewGuid():N}";
        var queue = new Queue(dataSource, new QueueOptions { DefaultQueue = queueName });
        var task = await queue.EnqueueAsync("log-probe.succeed", new { }, new EnqueueOptions { Queue = queueName });
        var worker = new Worker(dataSource, new WorkerOptions { Queues = [queueName], PollingOnly = true, DisableRegistry = true });
        worker.Handle<object?, object>("log-probe.succeed", (_, _) => Task.FromResult<object>(new { }));
        if (mode == "run-once")
        {
            if (!await worker.RunOnceAsync())
            {
                throw new InvalidOperationException("the worker claimed no task");
            }
        }
        else
        {
            using var stop = new CancellationTokenSource();
            var running = worker.RunAsync(stop.Token);
            var admin = new Admin(dataSource);
            while ((await admin.GetTaskAsync(task.TaskId))?.State != TaskState.Succeeded)
            {
                await Task.Delay(20);
            }

            await stop.CancelAsync();
            await running;
        }

        return 0;
    }

    /// <summary>Copies each write to a file, and then gives it to the real output.</summary>
    private sealed class RecordingStream(Stream output, Stream copy) : Stream
    {
        public override bool CanRead => false;

        public override bool CanSeek => false;

        public override bool CanWrite => true;

        public override long Length => throw new NotSupportedException();

        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

        public override void Write(byte[] buffer, int offset, int count)
        {
            copy.Write(buffer, offset, count);
            copy.Flush();
            output.Write(buffer, offset, count);
        }

        public override void Flush() => output.Flush();

        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();

        public override void SetLength(long value) => throw new NotSupportedException();
    }
}

/// <summary>The data source of <c>WORKHORSE_LOG_PROBE_DATABASE_URL</c>, a <c>postgres://</c> URL.</summary>
internal static class Database
{
    internal static NpgsqlDataSource DataSource(int maximumPoolSize)
    {
        var url = Environment.GetEnvironmentVariable("WORKHORSE_LOG_PROBE_DATABASE_URL");
        if (string.IsNullOrEmpty(url))
        {
            throw new InvalidOperationException("WORKHORSE_LOG_PROBE_DATABASE_URL is required");
        }

        var uri = new Uri(url);
        var builder = new NpgsqlConnectionStringBuilder
        {
            Host = Uri.UnescapeDataString(uri.Host.Trim('[', ']')),
            Port = uri.IsDefaultPort || uri.Port < 0 ? 5432 : uri.Port,
            Database = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/')),
            Pooling = true,
            MaxPoolSize = maximumPoolSize,
        };
        var userInfo = uri.UserInfo.Split(':', 2);
        if (userInfo[0].Length > 0)
        {
            builder.Username = Uri.UnescapeDataString(userInfo[0]);
        }

        if (userInfo.Length > 1)
        {
            builder.Password = Uri.UnescapeDataString(userInfo[1]);
        }

        foreach (var pair in uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var parts = pair.Split('=', 2);
            if (parts[0] == "sslmode" && parts.Length > 1)
            {
                builder.SslMode = Enum.Parse<SslMode>(Uri.UnescapeDataString(parts[1]), ignoreCase: true);
            }
        }

        return NpgsqlDataSource.Create(builder);
    }
}
