using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Workhorse.Internal.Runtime;
using Workhorse.Internal.Telemetry;
using Workhorse.Tests.Testing;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// The encoder, the environment reader, the writer, and the sink of the standard output route
/// (ADR 0131). The encoder test reads <c>protocol/log-format/records.json</c>, and the reader test
/// reads <c>protocol/log-format/environment.json</c>, as <c>protocol/log-format/README.md</c> states.
/// </summary>
public sealed class StdoutLogTests
{
    private static readonly StdoutResource Resource = new("unknown_service:dotnet");

    private static readonly DateTimeOffset Time = new(2026, 12, 10, 12, 30, 45, 678, TimeSpan.Zero);

    // ---------------------------------------------------------------------------------------------
    // Encoder

    [Fact]
    public void EachRecordVectorGivesItsExpectedBytes()
    {
        var vectors = Repository.Json("protocol/log-format/records.json").GetProperty("vectors");
        var checkedVectors = 0;
        foreach (var vector in vectors.EnumerateArray())
        {
            // A .NET string holds no bytes that are not valid UTF-8.
            if (vector.TryGetProperty("rawUtf8Only", out var raw) && raw.GetBoolean())
            {
                continue;
            }

            var id = vector.GetProperty("id").GetString();
            var record = vector.GetProperty("record");
            var resource = vector.GetProperty("resource");
            var actual = StdoutLog.Encode(
                new StdoutRecord(
                    TimeOf(record.GetProperty("timeUnixNano").GetString()!),
                    SeverityOf(record.GetProperty("severity").GetString()!),
                    record.TryGetProperty("eventName", out var eventName) ? eventName.GetString() : null,
                    BodyOf(record),
                    [.. record.GetProperty("attributes").EnumerateArray().Select(Attribute)]),
                new StdoutResource(resource.GetProperty("service.name").GetString()!, resource.GetProperty("telemetry.sdk.language").GetString()!));
            var expected = Encoding.UTF8.GetBytes(vector.GetProperty("expected").GetString()!);
            Assert.True(expected.AsSpan().SequenceEqual(actual), $"vector {id}:\nexpected {Encoding.UTF8.GetString(expected)}actual   {Encoding.UTF8.GetString(actual)}");
            checkedVectors++;
        }

        Assert.True(checkedVectors >= 15, $"only {checkedVectors} vectors were checked");
    }

    /// <summary>
    /// A .NET string is UTF-16. A valid surrogate pair is one character of four UTF-8 bytes, and a
    /// lone surrogate, high or low, is a lowercase <c>\u</c> escape (ADR 0131 section 4.6).
    /// </summary>
    [Fact]
    public void ASurrogatePairIsOneCharacterAndALoneSurrogateIsAnEscape()
    {
        Assert.Equal("\"\U0001F600\"", Body("\uD83D\uDE00"));
        Assert.Equal([0xF0, 0x9F, 0x98, 0x80], Encoding.UTF8.GetBytes(Body("\uD83D\uDE00"))[1..5]);
        Assert.Equal("\"\\ud83d\"", Body("\uD83D"));
        Assert.Equal("\"\\ude00\"", Body("\uDE00"));
        // A low surrogate before a high surrogate is no pair.
        Assert.Equal("\"\\ude00\\ud83d\"", Body("\uDE00\uD83D"));
        Assert.Equal("\"a\\ud83dz\"", Body("a\uD83Dz"));
    }

    /// <summary>
    /// The keys sort by Unicode code point. An ordinal comparison of UTF-16 code units puts U+1F600
    /// (high surrogate U+D83D) before U+FF61, and a culture comparison puts <c>a_b</c> before <c>aB</c>.
    /// </summary>
    [Fact]
    public void AttributeKeysSortByCodePoint()
    {
        var line = Line(new StdoutRecord(Time, StdoutLog.Info, null, "b", [
            new("\U0001F600", 1),
            new("\uFF61", 2),
            new("workhorse.a_b", 3),
            new("workhorse.aB", 4),
        ]));
        Assert.Contains("\"attributes\":{\"workhorse.aB\":4,\"workhorse.a_b\":3,\"\uFF61\":2,\"\U0001F600\":1}", line, StringComparison.Ordinal);
        Assert.True(StdoutLog.CompareCodePoints("\uFF61", "\U0001F600") < 0);
        Assert.True(string.CompareOrdinal("\uFF61", "\U0001F600") > 0, "the ordinal order is the wrong order that the test must tell apart");
    }

    [Fact]
    public void TheEncoderWritesTheValueTypesOfTheSdk()
    {
        var id = Guid.Parse("0193B3F2-7C1E-7D2A-9F00-5A1B2C3D4E5F");
        var line = Line(new StdoutRecord(Time, StdoutLog.Warn, "workhorse.x", "b", [
            new("guid", id),
            new("int", 4),
            new("long", -9_007_199_254_740_991L),
            new("too.big", 9_007_199_254_740_992L),
            new("double", -12.9),
            new("negative.zero", -0.4),
            new("nan", double.NaN),
            new("bool", false),
            new("list", (IReadOnlyList<string>)["a", "b"]),
            new("empty", Array.Empty<string>()),
            new("null.item", new string?[] { "a", null }),
            new("null", null),
            new("object", new object()),
        ]));
        Assert.Equal(
            "{\"timestamp\":\"2026-12-10T12:30:45.678Z\",\"observedTimestamp\":\"2026-12-10T12:30:45.678Z\",\"severityText\":\"WARN\",\"severityNumber\":13,"
            + "\"eventName\":\"workhorse.x\",\"body\":\"b\",\"attributes\":{\"bool\":false,\"double\":-12,\"empty\":[],"
            + "\"guid\":\"0193b3f2-7c1e-7d2a-9f00-5a1b2c3d4e5f\",\"int\":4,\"list\":[\"a\",\"b\"],\"long\":-9007199254740991,\"negative.zero\":0},"
            + "\"resource\":{\"service.name\":\"unknown_service:dotnet\",\"telemetry.sdk.language\":\"dotnet\"},\"scope\":{\"name\":\"workhorse\"}}\n",
            line);
    }

    // ---------------------------------------------------------------------------------------------
    // Environment reader

    [Fact]
    public void EachLevelCaseGivesItsThresholdOrItsError()
    {
        var file = Repository.Json("protocol/log-format/environment.json");
        foreach (var level in file.GetProperty("levels").EnumerateArray())
        {
            var value = level.GetProperty("value").ValueKind == JsonValueKind.Null ? null : level.GetProperty("value").GetString();
            if (level.TryGetProperty("error", out var error))
            {
                var thrown = Assert.Throws<InvalidOperationException>(() => StdoutLog.ReadThreshold(value));
                Assert.Equal(error.GetString(), thrown.Message);
            }
            else
            {
                var threshold = level.GetProperty("threshold");
                Assert.Equal(threshold.ValueKind == JsonValueKind.Null ? null : threshold.GetInt32(), StdoutLog.ReadThreshold(value));
            }
        }

        var language = file.GetProperty("languages").GetProperty("dotnet").GetString()!;
        Assert.Equal(StdoutLog.Language, language);
        foreach (var name in file.GetProperty("serviceNames").EnumerateArray())
        {
            var value = name.GetProperty("value").ValueKind == JsonValueKind.Null ? null : name.GetProperty("value").GetString();
            Assert.Equal(name.GetProperty("expected").GetString()!.Replace("<language>", language, StringComparison.Ordinal), StdoutLog.ReadServiceName(value));
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Writer

    /// <summary>
    /// [closed output] A closed or invalid handle turns the route off for the life of the writer:
    /// the writer calls the output no more, a later record costs no encode, and one report goes to
    /// standard error.
    /// </summary>
    [Theory]
    [InlineData("disposed")]
    [InlineData("bad descriptor")]
    [InlineData("broken pipe")]
    public void AClosedOutputTurnsTheRouteOff(string failure)
    {
        var output = new FailingOutput(call => call == 2 ? failure switch
        {
            "disposed" => new ObjectDisposedException("stdout"),
            "bad descriptor" => new UnauthorizedAccessException(),
            _ => new IOException("Broken pipe", 32),
        } : null);
        var reports = new List<string>();
        var writer = new StdoutLogWriter(output, reports.Add);
        var sink = new StdoutLogger(StdoutLog.Info, Resource, () => writer);

        for (var index = 0; index < 5; index++)
        {
            sink.Write("workhorse.x", LogLevel.Information, "line", [new("index", index)]);
        }

        Assert.True(writer.Closed);
        Assert.Equal(2, output.Calls);
        Assert.Single(output.Lines);
        Assert.Equal([StdoutLogWriter.ClosedReport], reports);
        // A later record costs no encode: the sink is not enabled for it.
        Assert.False(sink.IsEnabled(LogLevel.Warning));
    }

    /// <summary>
    /// [closed output] The .NET console stream hides <c>EPIPE</c>: it returns without an error. The
    /// writer then cannot see the closed pipe, keeps the route on, and each record costs one write
    /// call (ADR 0131 section 5.3).
    /// </summary>
    [Fact]
    public void AHiddenBrokenPipeKeepsTheRouteOn()
    {
        var output = new FailingOutput(_ => null) { Discard = true };
        var reports = new List<string>();
        var writer = new StdoutLogWriter(output, reports.Add);
        var sink = new StdoutLogger(StdoutLog.Info, Resource, () => writer);
        for (var index = 0; index < 3; index++)
        {
            sink.Write("workhorse.x", LogLevel.Information, "line", []);
        }

        Assert.False(writer.Closed);
        Assert.Equal(3, output.Calls);
        Assert.Empty(reports);
    }

    /// <summary>[other error] The writer drops the line, writes the next line, and reports once.</summary>
    [Fact]
    public void AnotherErrorDropsOneLineAndReportsOnce()
    {
        var output = new FailingOutput(call => call is 2 or 4 ? new IOException("Input/output error", 5) : null);
        var reports = new List<string>();
        var writer = new StdoutLogWriter(output, reports.Add);
        for (var index = 0; index < 5; index++)
        {
            writer.Write(Encoding.UTF8.GetBytes($"line {index}\n"));
        }

        Assert.False(writer.Closed);
        Assert.Equal(["line 0\n", "line 2\n", "line 4\n"], output.Lines);
        var report = Assert.Single(reports);
        Assert.Contains("System.IO.IOException", report, StringComparison.Ordinal);
    }

    /// <summary>
    /// [open failure] A transient error when the writer opens standard output, such as
    /// <c>EMFILE</c>, drops that record and reports once. A later record opens standard output
    /// again, and the route stays on.
    /// </summary>
    [Fact]
    public void ATransientOpenErrorDropsOneRecordAndALaterRecordOpensAgain()
    {
        var output = new FailingOutput(_ => null);
        var opens = 0;
        var reports = new List<string>();
        var writer = StdoutLogWriter.Open(
            () => ++opens is 1 or 2 ? throw new IOException("Too many open files", 24) : output,
            reports.Add);
        for (var index = 0; index < 4; index++)
        {
            writer.Write(Encoding.UTF8.GetBytes($"line {index}\n"));
        }

        Assert.False(writer.Closed);
        Assert.Equal(3, opens);
        Assert.Equal(["line 2\n", "line 3\n"], output.Lines);
        var report = Assert.Single(reports);
        Assert.Contains("System.IO.IOException", report, StringComparison.Ordinal);
    }

    /// <summary>
    /// [open failure] A closed or invalid handle when the writer opens standard output turns the
    /// route off, with one report, and the writer does not open again. On Unix, a closed descriptor
    /// 1 gives <see cref="UnauthorizedAccessException"/> (<c>EBADF</c>). On Windows, an invalid handle
    /// gives <see cref="Stream.Null"/>.
    /// </summary>
    [Theory]
    [InlineData("bad descriptor")]
    [InlineData("disposed")]
    [InlineData("null stream")]
    public void AClosedHandleAtOpenTurnsTheRouteOff(string failure)
    {
        var opens = 0;
        var reports = new List<string>();
        var writer = StdoutLogWriter.Open(
            () =>
            {
                opens++;
                return failure switch
                {
                    "bad descriptor" => throw new UnauthorizedAccessException(),
                    "disposed" => throw new ObjectDisposedException("stdout"),
                    _ => Stream.Null,
                };
            },
            reports.Add);
        var sink = new StdoutLogger(StdoutLog.Info, Resource, () => writer);
        for (var index = 0; index < 3; index++)
        {
            sink.Write("workhorse.x", LogLevel.Information, "line", []);
        }

        Assert.True(writer.Closed);
        Assert.Equal(1, opens);
        Assert.Equal([StdoutLogWriter.ClosedReport], reports);
        Assert.False(sink.IsEnabled(LogLevel.Warning));
    }

    /// <summary>[no mixed lines] Two threads with 10,000 lines each give 20,000 complete lines.</summary>
    [Fact]
    public async Task TwoThreadsNeverMixTheirLines()
    {
        var output = new FailingOutput(_ => null) { CheckOverlap = true };
        var writer = new StdoutLogWriter(output, _ => { });
        var sink = new StdoutLogger(StdoutLog.Debug, Resource, () => writer);
        using var start = new Barrier(2);
        void Write(string thread)
        {
            start.SignalAndWait(TestContext.Current.CancellationToken);
            for (var index = 0; index < 10_000; index++)
            {
                sink.Write("workhorse.x", LogLevel.Debug, thread, [new("index", index)]);
            }
        }

        await Task.WhenAll(Task.Run(() => Write("a"), TestContext.Current.CancellationToken), Task.Run(() => Write("b"), TestContext.Current.CancellationToken));

        Assert.False(output.Overlapped, "two write calls ran at the same time");
        Assert.Equal(20_000, output.Lines.Count);
        foreach (var thread in new[] { "a", "b" })
        {
            var indexes = output.Lines
                .Select(line => JsonDocument.Parse(line).RootElement)
                .Where(record => record.GetProperty("body").GetString() == thread)
                .Select(record => record.GetProperty("attributes").GetProperty("index").GetInt32());
            Assert.Equal(Enumerable.Range(0, 10_000), indexes);
        }
    }

    /// <summary>[no throw] An unexpected error of the output or of the report never reaches the caller.</summary>
    [Fact]
    public void AnUnexpectedErrorNeverReachesTheCaller()
    {
        var output = new FailingOutput(_ => new InvalidOperationException("unexpected"));
        var writer = new StdoutLogWriter(output, _ => throw new InvalidOperationException("the report failed"));
        var sink = new StdoutLogger(StdoutLog.Info, Resource, () => writer);
        sink.Write("workhorse.x", LogLevel.Information, "line", []);
        sink.Write("workhorse.x", LogLevel.Information, "line", []);
        Assert.Equal(2, output.Calls);

        // A writer accessor that throws, as an output that cannot open, drops the record.
        var broken = new StdoutLogger(StdoutLog.Info, Resource, () => throw new IOException("no output"));
        broken.Write("workhorse.x", LogLevel.Information, "line", []);
        Assert.False(broken.IsEnabled(LogLevel.Information));
    }

    // ---------------------------------------------------------------------------------------------
    // Sink

    /// <summary>The sink maps the level before it checks the threshold (ADR 0131 section 4.3).</summary>
    [Fact]
    public void TheSinkMapsTheLevelBeforeTheThreshold()
    {
        var capture = new StdoutCapture();
        var sink = new StdoutLogger(StdoutLog.Info, Resource, () => capture.Writer);
        Assert.False(sink.IsEnabled(LogLevel.Debug));
        Assert.False(sink.IsEnabled(LogLevel.Trace));
        Assert.True(sink.IsEnabled(LogLevel.Information));
        Assert.True(sink.IsEnabled(LogLevel.Critical));
        Assert.False(sink.IsEnabled(LogLevel.None));
        WorkerLog.Completed(sink, Guid.NewGuid(), "mail", 1, "q", "w", true);
        Assert.Empty(capture.Lines);

        var off = new StdoutLogger(null, Resource, () => capture.Writer);
        Assert.False(off.IsEnabled(LogLevel.Critical));
        WorkerLog.Started(off, "w", 1, ["q"]);
        Assert.Empty(capture.Lines);
    }

    /// <summary>
    /// [reporter severity] With <c>WORKHORSE_LOG_LEVEL=warn</c>, <c>workhorse.worker.reporter_failed</c>
    /// goes to standard output at <c>WARN</c>. An application logger keeps the error level.
    /// </summary>
    [Fact]
    public void AFailedReporterIsAWarningOnStandardOutput()
    {
        var capture = new StdoutCapture();
        var sink = new StdoutLogger(StdoutLog.Warn, Resource, () => capture.Writer);
        WorkerLog.ReporterFailed(sink, "w", "registration_error", "System.InvalidOperationException", 2);
        WorkerLog.ReporterFailed(sink, "w", "notification_error", "System.InvalidOperationException", 0);

        Assert.Equal(2, capture.Records.Count);
        foreach (var record in capture.Records)
        {
            Assert.Equal("WARN", record.GetProperty("severityText").GetString());
            Assert.Equal(13, record.GetProperty("severityNumber").GetInt32());
            Assert.Equal("workhorse.worker.reporter_failed", record.GetProperty("eventName").GetString());
        }

        Assert.Equal("Workhorse worker registration_error reporter failed after 2 unreported failures", capture.Records[0].GetProperty("body").GetString());
        Assert.Equal("Workhorse worker notification_error reporter failed", capture.Records[1].GetProperty("body").GetString());

        using var log = new LogRecorder();
        WorkerLog.ReporterFailed(log, "w", "registration_error", "System.InvalidOperationException", 2);
        Assert.Equal(LogLevel.Error, log.Single("workhorse.worker.reporter_failed").Level);
    }

    /// <summary>
    /// The standard output record has the fixed TypeScript body and the values as data. The
    /// application logger keeps the rendered template (ADR 0131 section 4.4).
    /// </summary>
    [Fact]
    public void TheStandardOutputRecordHasTheFixedBody()
    {
        var capture = new StdoutCapture();
        var sink = new StdoutLogger(StdoutLog.Debug, Resource, () => capture.Writer, new FixedClock(Time));
        var taskId = Guid.Parse("0193b3f2-7c1e-7d2a-9f00-5a1b2c3d4e5f");
        WorkerLog.ExecutionFinished(sink, taskId, "mail", 2, "q", "w", "succeeded");
        Assert.Equal(
            "{\"timestamp\":\"2026-12-10T12:30:45.678Z\",\"observedTimestamp\":\"2026-12-10T12:30:45.678Z\",\"severityText\":\"INFO\",\"severityNumber\":9,"
            + "\"eventName\":\"workhorse.task.execution_finished\",\"body\":\"Task execution finished\",\"attributes\":{\"workhorse.handler.outcome\":\"succeeded\","
            + "\"workhorse.queue.name\":\"q\",\"workhorse.task.attempt\":2,\"workhorse.task.id\":\"0193b3f2-7c1e-7d2a-9f00-5a1b2c3d4e5f\",\"workhorse.task.type\":\"mail\","
            + "\"workhorse.worker.id\":\"w\"},\"resource\":{\"service.name\":\"unknown_service:dotnet\",\"telemetry.sdk.language\":\"dotnet\"},\"scope\":{\"name\":\"workhorse\"}}\n",
            Assert.Single(capture.Lines));
    }

    /// <summary>[body variants] Each event with more than one body gives the body of its call site (ADR 0131 section 6.3).</summary>
    [Fact]
    public void EachBodyVariantComesFromItsCallSite()
    {
        var capture = new StdoutCapture();
        var sink = new StdoutLogger(StdoutLog.Debug, Resource, () => capture.Writer);
        WorkerLog.Paused(sink, "w", "locally", ["q"]);
        WorkerLog.Paused(sink, "w", "remotely", ["q"]);
        WorkerLog.Resumed(sink, "w", "locally", ["q"]);
        WorkerLog.Resumed(sink, "w", "remotely", ["q"]);
        Workhorse.Internal.Durable.DurableLog.ChildProcessed(sink, Guid.NewGuid(), "q", "w", "kid", "created");
        Workhorse.Internal.Durable.DurableLog.ChildSetProcessed(sink, Guid.NewGuid(), "q", "w", 2, "created");
        WorkerLog.HandlerRegistered(sink, "mail", "w");
        BatchRegistrationLog.Registered(sink, "mail", 10, 25, "w");

        Assert.Equal(
            ["Worker paused locally", "Worker paused remotely", "Worker resumed locally", "Worker resumed remotely",
                "Child task processed", "Child set processed", "Task handler registered", "Batch task handler registered"],
            capture.Records.Select(record => record.GetProperty("body").GetString()));
    }

    private static string Line(StdoutRecord record) => Encoding.UTF8.GetString(StdoutLog.Encode(record, Resource));

    /// <summary>The JSON text of the body of a record with <paramref name="body"/>.</summary>
    private static string Body(string body)
    {
        var line = Line(new StdoutRecord(Time, StdoutLog.Info, null, body, []));
        var start = line.IndexOf("\"body\":", StringComparison.Ordinal) + 7;
        var end = line.IndexOf(",\"attributes\"", StringComparison.Ordinal);
        return line[start..end];
    }

    private static DateTimeOffset TimeOf(string unixNanos) =>
        DateTimeOffset.UnixEpoch.AddTicks(long.Parse(unixNanos, CultureInfo.InvariantCulture) / 100);

    private static int SeverityOf(string severity) => severity switch
    {
        "debug" => StdoutLog.Debug,
        "info" => StdoutLog.Info,
        "warn" => StdoutLog.Warn,
        "error" => StdoutLog.Error,
        _ => throw new InvalidOperationException(severity),
    };

    private static string BodyOf(JsonElement record)
    {
        if (record.TryGetProperty("bodyUtf16", out var units))
        {
            return new string([.. units.EnumerateArray().Select(unit => (char)unit.GetInt32())]);
        }

        return record.GetProperty("body").GetString()!;
    }

    private static KeyValuePair<string, object?> Attribute(JsonElement attribute)
    {
        var value = attribute.GetProperty("value");
        object? converted = attribute.GetProperty("type").GetString() switch
        {
            "string" => value.GetString(),
            "int" => value.GetInt64(),
            "double" => value.GetDouble(),
            "bool" => value.GetBoolean(),
            "null" => null,
            "string[]" => (IReadOnlyList<string?>)[.. value.EnumerateArray().Select(item => item.ValueKind == JsonValueKind.Null ? null : item.GetString())],
            "int[]" => (IReadOnlyList<long?>)[.. value.EnumerateArray().Select(item => item.ValueKind == JsonValueKind.Null ? null : (long?)item.GetInt64())],
            "bool[]" => (IReadOnlyList<bool?>)[.. value.EnumerateArray().Select(item => item.ValueKind == JsonValueKind.Null ? null : (bool?)item.GetBoolean())],
            var type => throw new InvalidOperationException($"unknown attribute type {type}"),
        };
        return new(attribute.GetProperty("key").GetString()!, converted);
    }

    private sealed class FixedClock(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }

    /// <summary>
    /// An output that keeps each line, and throws the error that <paramref name="failure"/> gives for
    /// a call number (from 1).
    /// </summary>
    private sealed class FailingOutput(Func<int, Exception?> failure) : Stream
    {
        private readonly List<string> _lines = [];
        private int _inside;

        internal int Calls { get; private set; }

        /// <summary>Whether the output accepts each line without keeping it, as the console stream after EPIPE.</summary>
        internal bool Discard { get; init; }

        internal bool CheckOverlap { get; init; }

        internal bool Overlapped { get; private set; }

        internal List<string> Lines => _lines;

        public override bool CanRead => false;

        public override bool CanSeek => false;

        public override bool CanWrite => true;

        public override long Length => throw new NotSupportedException();

        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

        public override void Write(byte[] buffer, int offset, int count)
        {
            if (CheckOverlap && Interlocked.Increment(ref _inside) != 1)
            {
                Overlapped = true;
            }

            try
            {
                Calls++;
                if (failure(Calls) is { } error)
                {
                    throw error;
                }

                if (!Discard)
                {
                    _lines.Add(Encoding.UTF8.GetString(buffer, offset, count));
                }
            }
            finally
            {
                if (CheckOverlap)
                {
                    Interlocked.Decrement(ref _inside);
                }
            }
        }

        public override void Flush()
        {
        }

        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();

        public override void SetLength(long value) => throw new NotSupportedException();
    }
}
