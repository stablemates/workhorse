using System.Collections;
using System.Globalization;
using System.Text;
using Microsoft.Extensions.Logging;

namespace Workhorse.Internal.Telemetry;

/// <summary>
/// The standard output route of the worker records (ADR 0131). A worker without a logger factory
/// writes its records to standard output as JSON lines. Four parts do this: the encoder
/// (<see cref="StdoutLog.Encode"/>), the environment reader (<see cref="StdoutLog.ReadThreshold"/> and
/// <see cref="StdoutLog.ReadServiceName"/>), one <see cref="StdoutLogWriter"/> for each process, and
/// one <see cref="StdoutLogger"/> for each worker. None of them is public.
/// </summary>
internal static class StdoutLog
{
    /// <summary>The text of an invalid <c>WORKHORSE_LOG_LEVEL</c>. Each SDK uses the same text.</summary>
    internal const string LevelErrorMessage = "WORKHORSE_LOG_LEVEL must be debug, info, warn, or off";

    /// <summary>The <c>telemetry.sdk.language</c> value of the .NET SDK.</summary>
    internal const string Language = "dotnet";

    /// <summary>The severity numbers of the format.</summary>
    internal const int Debug = 5;
    internal const int Info = 9;
    internal const int Warn = 13;
    internal const int Error = 17;

    /// <summary>The largest integer that the format writes: 2^53 - 1.</summary>
    private const long MaxInteger = 9_007_199_254_740_991;

    /// <summary>
    /// The lowest severity number that the writer writes for a <c>WORKHORSE_LOG_LEVEL</c> value, or
    /// <c>null</c> for <c>off</c>. No value and an empty value give 9 (info). The comparison ignores
    /// the case of ASCII letters only.
    /// </summary>
    /// <exception cref="InvalidOperationException">The value is not debug, info, warn, or off.</exception>
    internal static int? ReadThreshold(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return Info;
        }

        // A culture-aware or Unicode case fold maps U+0130 and U+0131 to i, so it would accept
        // "İNFO". Only the ASCII letters change here.
        var lower = string.Create(value.Length, value, static (span, text) =>
        {
            for (var index = 0; index < text.Length; index++)
            {
                var character = text[index];
                span[index] = character is >= 'A' and <= 'Z' ? (char)(character + 32) : character;
            }
        });
        return lower switch
        {
            "debug" => Debug,
            "info" => Info,
            "warn" => Warn,
            "off" => null,
            _ => throw new InvalidOperationException(LevelErrorMessage),
        };
    }

    /// <summary>The <c>service.name</c> of the resource: <c>OTEL_SERVICE_NAME</c> as it is, or the default name.</summary>
    internal static string ReadServiceName(string? value) =>
        string.IsNullOrEmpty(value) ? $"unknown_service:{Language}" : value;

    /// <summary>
    /// The severity number of a .NET level on standard output (ADR 0131 section 4.3). The catalogue
    /// has no error event, so an error or critical worker record is a warning.
    /// </summary>
    internal static int SeverityOf(LogLevel level) => level switch
    {
        LogLevel.Trace or LogLevel.Debug => Debug,
        LogLevel.Information => Info,
        _ => Warn,
    };

    /// <summary>The bytes of one line: the JSON object of the record and one <c>\n</c> (ADR 0131 section 4).</summary>
    internal static byte[] Encode(StdoutRecord record, StdoutResource resource)
    {
        // The last occurrence of a key decides, also when its value cannot be written. The key keeps
        // its code units, so a lone surrogate stays itself and gets its escape below.
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, value) in record.Attributes)
        {
            // The event name has its own key, so the attribute that some SDKs carry is dropped.
            if (key == "event.name")
            {
                continue;
            }

            values.Remove(key);
            if (EncodeValue(value) is { } encoded)
            {
                values[key] = encoded;
            }
        }

        var keys = values.Keys.ToList();
        keys.Sort(CompareCodePoints);

        var line = new StringBuilder(256);
        var timestamp = Timestamp(record.Time);
        line.Append("{\"timestamp\":\"").Append(timestamp).Append("\",\"observedTimestamp\":\"").Append(timestamp).Append("\",\"severityText\":\"")
            .Append(SeverityText(record.Severity)).Append("\",\"severityNumber\":").Append(record.Severity.ToString(CultureInfo.InvariantCulture)).Append(',');
        if (record.EventName is { } eventName)
        {
            line.Append("\"eventName\":");
            AppendString(line, eventName);
            line.Append(',');
        }

        line.Append("\"body\":");
        AppendString(line, record.Body);
        line.Append(",\"attributes\":{");
        for (var index = 0; index < keys.Count; index++)
        {
            if (index > 0)
            {
                line.Append(',');
            }

            AppendString(line, keys[index]);
            line.Append(':').Append(values[keys[index]]);
        }

        line.Append("},\"resource\":{\"service.name\":");
        AppendString(line, resource.ServiceName);
        line.Append(",\"telemetry.sdk.language\":");
        AppendString(line, resource.Language);
        line.Append("},\"scope\":{\"name\":\"workhorse\"}}\n");

        // Each lone surrogate has its escape, so the text is well formed and UTF-8 encodes each
        // surrogate pair as one four-byte character.
        return Encoding.UTF8.GetBytes(line.ToString());
    }

    /// <summary>
    /// Compares two strings by Unicode code point. <see cref="string.CompareOrdinal(string, string)"/>
    /// compares UTF-16 code units, which puts U+1F600 before U+FF61. A lone surrogate counts as its
    /// own value.
    /// </summary>
    internal static int CompareCodePoints(string left, string right)
    {
        var length = Math.Min(left.Length, right.Length);
        for (var index = 0; index < length;)
        {
            var a = CodePointAt(left, index);
            var b = CodePointAt(right, index);
            if (a != b)
            {
                return a - b;
            }

            index += a > 0xFFFF ? 2 : 1;
        }

        return left.Length - right.Length;
    }

    private static int CodePointAt(string text, int index)
    {
        var character = text[index];
        if (char.IsHighSurrogate(character) && index + 1 < text.Length && char.IsLowSurrogate(text[index + 1]))
        {
            return char.ConvertToUtf32(character, text[index + 1]);
        }

        return character;
    }

    /// <summary>The time in UTC, truncated to whole milliseconds, as <c>YYYY-MM-DDTHH:MM:SS.mmmZ</c>.</summary>
    private static string Timestamp(DateTimeOffset time) =>
        time.UtcDateTime.ToString("yyyy'-'MM'-'dd'T'HH':'mm':'ss'.'fff'Z'", CultureInfo.InvariantCulture);

    private static string SeverityText(int severity) => severity switch
    {
        Debug => "DEBUG",
        Info => "INFO",
        Warn => "WARN",
        _ => "ERROR",
    };

    /// <summary>The JSON text of one attribute value, or <c>null</c> when the value cannot be written.</summary>
    private static string? EncodeValue(object? value)
    {
        if (value is null or string || value is not IEnumerable items)
        {
            return EncodeScalar(value);
        }

        var line = new StringBuilder("[");
        var first = true;
        foreach (var item in items)
        {
            // A list with an item that cannot be written has no key.
            if (EncodeScalar(item) is not { } encoded)
            {
                return null;
            }

            if (!first)
            {
                line.Append(',');
            }

            line.Append(encoded);
            first = false;
        }

        return line.Append(']').ToString();
    }

    private static string? EncodeScalar(object? value) => value switch
    {
        string text => Quoted(text),
        bool flag => flag ? "true" : "false",
        Guid id => Quoted(id.ToString("D")),
        sbyte or byte or short or ushort or int or uint or long => Integer(Convert.ToInt64(value, CultureInfo.InvariantCulture)),
        ulong number => number <= MaxInteger ? number.ToString(CultureInfo.InvariantCulture) : null,
        float number => Truncated(number),
        double number => Truncated(number),
        decimal number => Truncated((double)decimal.Truncate(number)),
        _ => null,
    };

    private static string? Integer(long value) =>
        value is >= -MaxInteger and <= MaxInteger ? value.ToString(CultureInfo.InvariantCulture) : null;

    /// <summary>The integer that truncation toward zero gives. <c>-0</c> is <c>0</c>.</summary>
    private static string? Truncated(double value)
    {
        if (!double.IsFinite(value))
        {
            return null;
        }

        var truncated = Math.Truncate(value);
        return truncated is >= -MaxInteger and <= MaxInteger ? ((long)truncated).ToString(CultureInfo.InvariantCulture) : null;
    }

    private static string Quoted(string text)
    {
        var line = new StringBuilder(text.Length + 2);
        AppendString(line, text);
        return line.ToString();
    }

    /// <summary>
    /// Appends <paramref name="text"/> as <c>JSON.stringify</c> of ECMAScript writes it (ADR 0131
    /// section 4.6). A surrogate pair stays one character, and a lone surrogate gets a lowercase
    /// <c>\u</c> escape.
    /// </summary>
    private static void AppendString(StringBuilder line, string text)
    {
        line.Append('"');
        for (var index = 0; index < text.Length; index++)
        {
            var character = text[index];
            switch (character)
            {
                case '"':
                    line.Append("\\\"");
                    break;
                case '\\':
                    line.Append("\\\\");
                    break;
                case '\b':
                    line.Append("\\b");
                    break;
                case '\t':
                    line.Append("\\t");
                    break;
                case '\n':
                    line.Append("\\n");
                    break;
                case '\f':
                    line.Append("\\f");
                    break;
                case '\r':
                    line.Append("\\r");
                    break;
                case < ' ':
                    AppendEscape(line, character);
                    break;
                default:
                    if (char.IsHighSurrogate(character) && index + 1 < text.Length && char.IsLowSurrogate(text[index + 1]))
                    {
                        line.Append(character).Append(text[index + 1]);
                        index++;
                    }
                    else if (char.IsSurrogate(character))
                    {
                        AppendEscape(line, character);
                    }
                    else
                    {
                        line.Append(character);
                    }

                    break;
            }
        }

        line.Append('"');
    }

    private static void AppendEscape(StringBuilder line, char character) =>
        line.Append("\\u").Append(((int)character).ToString("x4", CultureInfo.InvariantCulture));
}

/// <summary>The <c>resource</c> object of each line.</summary>
internal sealed record StdoutResource(string ServiceName, string Language = StdoutLog.Language);

/// <summary>One record as the encoder reads it.</summary>
/// <param name="Time">The time of the record. The encoder truncates it to whole milliseconds.</param>
/// <param name="Severity">5, 9, 13, or 17.</param>
/// <param name="EventName">The event name. A record without one has no <c>eventName</c> key.</param>
/// <param name="Body">The fixed body text of the event.</param>
/// <param name="Attributes">The attributes in the order that the SDK gives them. A later key replaces an earlier one.</param>
internal sealed record StdoutRecord(
    DateTimeOffset Time,
    int Severity,
    string? EventName,
    string Body,
    IEnumerable<KeyValuePair<string, object?>> Attributes);

/// <summary>
/// The standard output writer of one process (ADR 0131 section 5). It writes each line on the
/// calling thread, under one lock, with one call that writes the full buffer, as the console logger
/// of .NET does. It has no deadline, no queue, and no thread. A reader that stalls makes the caller
/// wait (ADR 0131 section 5.5).
/// </summary>
/// <remarks>
/// <para>
/// The stream of <see cref="Console.OpenStandardOutput()"/> writes the full span, waits with
/// <c>poll</c> after <c>EAGAIN</c>, and returns without an error after <c>EPIPE</c>. Thus a closed
/// pipe on standard output does not turn the route off: each later record costs one encode and one
/// write call that does nothing (ADR 0131 section 5.3). A closed or invalid handle, and an
/// <see cref="IOException"/> that names <c>EPIPE</c>, turn the route off. Another error drops the
/// line and is reported once.
/// </para>
/// <para>
/// The writer of the process opens standard output at its first record, under the lock. A closed
/// or invalid handle turns the route off. Another error of the open, such as <c>EMFILE</c>, drops
/// that record, and the next record opens again.
/// </para>
/// <para>
/// No exception of the writer reaches the caller.
/// </para>
/// </remarks>
internal sealed class StdoutLogWriter
{
    /// <summary>The report when the route turns off. Each SDK uses the same text.</summary>
    internal const string ClosedReport = "Workhorse stopped writing log records because standard output is closed";

    // EPIPE on Linux and macOS, and the HRESULTs of ERROR_BROKEN_PIPE and ERROR_NO_DATA on Windows.
    private const int Epipe = 32;
    private const int WindowsBrokenPipe = unchecked((int)0x8007006D);
    private const int WindowsNoData = unchecked((int)0x800700E8);

    private static StdoutLogWriter? _process;

    private readonly Lock _lock = new();
    private readonly Func<Stream>? _open;
    private readonly Action<string> _report;
    private Stream? _output;
    private volatile bool _closed;
    private bool _failureReported;

    /// <summary>A writer on <paramref name="output"/>. A test gives a fake output and a fake report.</summary>
    internal StdoutLogWriter(Stream output, Action<string>? report = null)
    {
        _output = output;
        _report = report ?? ReportToStandardError;
    }

    private StdoutLogWriter(Func<Stream> open, Action<string>? report)
    {
        _open = open;
        _report = report ?? ReportToStandardError;
    }

    /// <summary>The writer of this process, created at its first use.</summary>
    internal static StdoutLogWriter Process =>
        Volatile.Read(ref _process) ?? LazyInitializer.EnsureInitialized(ref _process, OpenProcess);

    /// <summary>True after the route turned off. Later records cost no encode and no write.</summary>
    internal bool Closed => _closed;

    /// <summary>
    /// Replaces the writer of this process, for tests only, and returns the earlier writer. The test
    /// project gives the process a writer on <see cref="Stream.Null"/>, so the output of the test
    /// runner stays readable.
    /// </summary>
    internal static StdoutLogWriter? ReplaceProcess(StdoutLogWriter? writer) => Interlocked.Exchange(ref _process, writer);

    /// <summary>Writes one encoded line. It never throws.</summary>
    internal void Write(byte[] line)
    {
        if (_closed)
        {
            return;
        }

        string? report = null;
        lock (_lock)
        {
            if (_closed)
            {
                return;
            }

            try
            {
                var output = _output ??= OpenLocked();
                if (output is null)
                {
                    _closed = true;
                    report = ClosedReport;
                }
                else
                {
                    output.Write(line, 0, line.Length);
                    output.Flush();
                }
            }
            catch (Exception error)
            {
                report = Failed(error);
            }
        }

        if (report is not null)
        {
            try
            {
                _report(report);
            }
            catch (Exception)
            {
                // A failure of the report is ignored.
            }
        }
    }

    /// <summary>Whether <paramref name="error"/> says that standard output accepts no more bytes.</summary>
    internal static bool IsClosed(Exception error) => error switch
    {
        ObjectDisposedException => true,
        // The Unix console stream maps EBADF to UnauthorizedAccessException.
        UnauthorizedAccessException => true,
        IOException io => io.HResult is Epipe or WindowsBrokenPipe or WindowsNoData,
        _ => false,
    };

    /// <summary>The report of a failed write, or <c>null</c> when the writer reported before. Called under the lock.</summary>
    private string? Failed(Exception error)
    {
        if (IsClosed(error))
        {
            _closed = true;
            return ClosedReport;
        }

        if (_failureReported)
        {
            return null;
        }

        _failureReported = true;
        return $"Workhorse could not write a log record to standard output ({error.GetType().FullName})";
    }

    /// <summary>
    /// A writer that opens its output with <paramref name="open"/> at its first record. A test
    /// gives a fake open and a fake report.
    /// </summary>
    internal static StdoutLogWriter Open(Func<Stream> open, Action<string>? report = null) => new(open, report);

    /// <summary>
    /// The writer on the standard output of the process. On Unix the stream holds a duplicate of
    /// descriptor 1. If descriptor 1 is closed, the duplicate fails with <c>EBADF</c>, which the
    /// stream gives as <see cref="UnauthorizedAccessException"/>. On Windows an invalid handle gives
    /// <see cref="Stream.Null"/>. Both turn the route off.
    /// </summary>
    private static StdoutLogWriter OpenProcess() => Open(Console.OpenStandardOutput);

    /// <summary>
    /// Opens the output, or gives <c>null</c> when the handle is closed or invalid. Another error
    /// goes to the caller, which drops the record, so the next record opens again. Called under the
    /// lock.
    /// </summary>
    private Stream? OpenLocked()
    {
        if (_open is null)
        {
            return null;
        }

        Stream output;
        try
        {
            output = _open();
        }
        catch (Exception error) when (IsClosed(error))
        {
            return null;
        }

        return ReferenceEquals(output, Stream.Null) ? null : output;
    }

    private static void ReportToStandardError(string message)
    {
        using var error = Console.OpenStandardError();
        var bytes = Encoding.UTF8.GetBytes(message + "\n");
        error.Write(bytes, 0, bytes.Length);
    }
}

/// <summary>
/// The log sink of one worker without a logger factory (ADR 0131 section 3). It writes each worker
/// record to the <see cref="StdoutLogWriter"/> of the process, at or above the
/// <c>WORKHORSE_LOG_LEVEL</c> threshold. <see cref="SdkLog"/> gives it the event name, the fixed
/// body, and the attributes, and does not render the template. It never throws.
/// </summary>
internal sealed class StdoutLogger : ILogger
{
    private readonly int? _threshold;
    private readonly Func<StdoutLogWriter> _writer;
    private readonly TimeProvider _clock;

    /// <summary>A sink with <paramref name="threshold"/> (<c>null</c> for off) and <paramref name="resource"/>.</summary>
    internal StdoutLogger(int? threshold, StdoutResource resource, Func<StdoutLogWriter>? writer = null, TimeProvider? clock = null)
    {
        _threshold = threshold;
        Resource = resource;
        _writer = writer ?? (static () => StdoutLogWriter.Process);
        _clock = clock ?? TimeProvider.System;
    }

    /// <summary>The lowest severity number that the sink writes, or <c>null</c> for off.</summary>
    internal int? Threshold => _threshold;

    internal StdoutResource Resource { get; }

    /// <summary>
    /// Reads <c>WORKHORSE_LOG_LEVEL</c> and <c>OTEL_SERVICE_NAME</c> through
    /// <paramref name="environment"/>. An invalid level throws <see cref="InvalidOperationException"/>.
    /// </summary>
    internal static StdoutLogger FromEnvironment(Func<string, string?> environment, Func<StdoutLogWriter>? writer = null) =>
        new(StdoutLog.ReadThreshold(environment("WORKHORSE_LOG_LEVEL")), new StdoutResource(StdoutLog.ReadServiceName(environment("OTEL_SERVICE_NAME"))), writer);

    public IDisposable? BeginScope<TState>(TState state)
        where TState : notnull => null;

    /// <summary>
    /// Whether a record at <paramref name="logLevel"/> reaches standard output: its mapped severity is
    /// at or above the threshold, and the route is on. Thus a record below the threshold costs no
    /// more work.
    /// </summary>
    public bool IsEnabled(LogLevel logLevel)
    {
        try
        {
            return logLevel != LogLevel.None && _threshold is { } threshold && StdoutLog.SeverityOf(logLevel) >= threshold && !_writer().Closed;
        }
        catch (Exception)
        {
            return false;
        }
    }

    /// <summary>
    /// A record that does not come from <see cref="SdkLog"/>. Its body is the formatted message, and
    /// its attributes are the values of its state. The SDK writes no such record today.
    /// </summary>
    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
    {
        try
        {
            if (!IsEnabled(logLevel))
            {
                return;
            }

            var pairs = state as IEnumerable<KeyValuePair<string, object?>> ?? [];
            Write(eventId.Name, logLevel, formatter(state, exception), [.. pairs.Where(pair => pair.Key != "{OriginalFormat}")]);
        }
        catch (Exception)
        {
            // A failed record never changes the result of an operation.
        }
    }

    /// <summary>Writes one worker record with its fixed <paramref name="body"/>. It never throws.</summary>
    internal void Write(string? eventName, LogLevel level, string body, IEnumerable<KeyValuePair<string, object?>> attributes)
    {
        try
        {
            var severity = StdoutLog.SeverityOf(level);
            if (_threshold is not { } threshold || severity < threshold)
            {
                return;
            }

            var writer = _writer();
            if (writer.Closed)
            {
                return;
            }

            writer.Write(StdoutLog.Encode(new StdoutRecord(_clock.GetUtcNow(), severity, eventName, body, attributes), Resource));
        }
        catch (Exception)
        {
            // An error while the sink encodes the line drops the record (ADR 0131 section 5.1).
        }
    }
}
