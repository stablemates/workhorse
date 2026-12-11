using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Workhorse.Internal.Telemetry;

namespace Workhorse.Tests.Testing;

/// <summary>
/// The standard output writer of the test process. A worker without a logger factory writes its
/// records to standard output (ADR 0131), and many tests create such a worker. The module
/// initializer gives the process a writer on <see cref="Stream.Null"/>, so the output of the test
/// runner stays readable. A test that reads the records gives its worker a
/// <see cref="StdoutCapture"/> through the internal constructor of <see cref="Worker"/>.
/// </summary>
internal static class QuietStandardOutput
{
    [ModuleInitializer]
    internal static void Initialize() => StdoutLogWriter.ReplaceProcess(new StdoutLogWriter(Stream.Null));
}

/// <summary>
/// An output that keeps each line that a <see cref="StdoutLogWriter"/> gives it, and the writer on
/// it. A test reads the lines as parsed records.
/// </summary>
internal sealed class StdoutCapture : Stream
{
    private readonly List<byte[]> _writes = [];
    private readonly List<string> _reports = [];

    internal StdoutCapture() => Writer = new StdoutLogWriter(this, report =>
    {
        lock (_reports)
        {
            _reports.Add(report);
        }
    });

    /// <summary>The writer on this output.</summary>
    internal StdoutLogWriter Writer { get; }

    /// <summary>The reports of the writer to standard error.</summary>
    internal IReadOnlyList<string> Reports
    {
        get
        {
            lock (_reports)
            {
                return [.. _reports];
            }
        }
    }

    /// <summary>Each write call, as UTF-8 text.</summary>
    internal IReadOnlyList<string> Lines
    {
        get
        {
            lock (_writes)
            {
                return [.. _writes.Select(bytes => Encoding.UTF8.GetString(bytes))];
            }
        }
    }

    /// <summary>The parsed records.</summary>
    internal IReadOnlyList<JsonElement> Records => [.. Lines.Select(line => JsonDocument.Parse(line).RootElement.Clone())];

    /// <summary>The records of <paramref name="eventName"/>.</summary>
    internal IReadOnlyList<JsonElement> Of(string eventName) =>
        [.. Records.Where(record => record.TryGetProperty("eventName", out var name) && name.GetString() == eventName)];

    /// <summary>The records that carry <c>workhorse.worker.id</c> <paramref name="workerId"/>.</summary>
    internal IReadOnlyList<JsonElement> OfWorker(string workerId) =>
        [.. Records.Where(record => record.GetProperty("attributes").TryGetProperty("workhorse.worker.id", out var id) && id.GetString() == workerId)];

    public override bool CanRead => false;

    public override bool CanSeek => false;

    public override bool CanWrite => true;

    public override long Length => throw new NotSupportedException();

    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

    public override void Write(byte[] buffer, int offset, int count)
    {
        lock (_writes)
        {
            _writes.Add(buffer[offset..(offset + count)]);
        }
    }

    public override void Flush()
    {
    }

    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();

    public override void SetLength(long value) => throw new NotSupportedException();
}

/// <summary>The environment of a worker in a test, without a change of the process environment.</summary>
internal static class TestEnvironment
{
    /// <summary>An environment with <c>WORKHORSE_LOG_LEVEL</c> <paramref name="level"/> and no other variable.</summary>
    internal static Func<string, string?> Level(string? level) =>
        name => name == "WORKHORSE_LOG_LEVEL" ? level : null;
}
