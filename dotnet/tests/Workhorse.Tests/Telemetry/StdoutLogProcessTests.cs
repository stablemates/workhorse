using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Npgsql;
using Workhorse.Tests.Testing;

namespace Workhorse.Tests.Telemetry;

/// <summary>
/// The standard output writer in a child process with a real pipe (ADR 0131 section 5). The child
/// is <c>dotnet/tests/Workhorse.LogProbe</c> with a mode argument. The tests send no signal, so they
/// also run on Windows.
/// </summary>
public sealed class StdoutLogProcessTests(ScratchDatabase database) : IClassFixture<ScratchDatabase>
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(120);

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    /// <summary>
    /// A token that cancels at <see cref="Patience"/> and then kills the child. A killed child
    /// closes its pipes, so a blocked read of the test ends and the test fails. A writer that waits
    /// forever thus does not hang the job. Dispose it before the child: it also kills a child that
    /// still runs when a test fails early.
    /// </summary>
    private sealed class ChildDeadline : IDisposable
    {
        private readonly Process _child;
        private readonly CancellationTokenSource _source;
        private readonly CancellationTokenRegistration _registration;

        public ChildDeadline(Process child)
        {
            _child = child;
            _source = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
            _registration = _source.Token.Register(Kill);
            _source.CancelAfter(Patience);
        }

        public CancellationToken Token => _source.Token;

        public void Dispose()
        {
            // Dispose waits for a running callback, so the child is not disposed under the kill.
            _registration.Dispose();
            Kill();
            _source.Dispose();
        }

        private void Kill()
        {
            try
            {
                _child.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException)
            {
                // The child already exited.
            }
        }
    }

    /// <summary>[real pipe] With a slow reader, each line arrives complete and in order, and the child exits 0.</summary>
    [Fact]
    public async Task ASlowReaderGetsEachLineCompleteAndInOrder()
    {
        using var child = Start(["lines", "2000", "300"]);
        using var deadline = new ChildDeadline(child);
        var token = deadline.Token;
        var output = new MemoryStream();
        var buffer = new byte[512];
        var stdout = child.StandardOutput.BaseStream;
        int read;
        while ((read = await stdout.ReadAsync(buffer, token)) > 0)
        {
            output.Write(buffer, 0, read);
            // A reader that takes 512 bytes at a time with a pause fills the pipe of the child.
            await Task.Delay(1, token);
        }

        await child.WaitForExitAsync(token);
        Assert.True(child.ExitCode == 0, await child.StandardError.ReadToEndAsync(token));
        var text = Encoding.UTF8.GetString(output.ToArray());
        Assert.EndsWith("\n", text, StringComparison.Ordinal);
        var lines = text[..^1].Split('\n');
        Assert.Equal(2000, lines.Length);
        for (var index = 0; index < lines.Length; index++)
        {
            using var record = JsonDocument.Parse(lines[index]);
            Assert.Equal(index, record.RootElement.GetProperty("attributes").GetProperty("workhorse.log_probe.index").GetInt32());
            Assert.Equal(300, record.RootElement.GetProperty("body").GetString()!.Length);
        }
    }

    /// <summary>
    /// [real pipe] When the parent closes the read end, the child continues and exits 0. The .NET
    /// console stream hides <c>EPIPE</c>, so the child writes each later record into a closed pipe
    /// without an error (ADR 0131 section 5.3).
    /// </summary>
    [Fact]
    public async Task AClosedReaderDoesNotStopTheChild()
    {
        using var child = Start(["lines", "2000", "2000"]);
        using var deadline = new ChildDeadline(child);
        var token = deadline.Token;
        var first = await child.StandardOutput.ReadLineAsync(token);
        Assert.NotNull(first);
        child.StandardOutput.Close();

        var errors = await child.StandardError.ReadToEndAsync(token);
        await child.WaitForExitAsync(token);
        Assert.True(child.ExitCode == 0, errors);
        Assert.Contains("lines written", errors, StringComparison.Ordinal);
    }

    /// <summary>
    /// [one-shot exit] The last eligible record of a public run path is complete on standard output
    /// when the child exits. The child copies each line that the writer gets to a file, and the test
    /// compares that copy with standard output.
    /// </summary>
    [Theory]
    [InlineData("run-once", null)]
    [InlineData("run-once", "debug")]
    [InlineData("run", null)]
    [InlineData("run", "debug")]
    public async Task TheLastRecordOfARunPathArrivesBeforeTheExit(string mode, string? level)
    {
        var copy = Path.Combine(Path.GetTempPath(), $"workhorse-log-probe-{Guid.NewGuid():N}.ndjson");
        try
        {
            using var child = Start([mode, copy], level, DatabaseUrl());
            using var deadline = new ChildDeadline(child);
            var token = deadline.Token;
            var errors = child.StandardError.ReadToEndAsync(token);
            var output = await child.StandardOutput.ReadToEndAsync(token);
            await child.WaitForExitAsync(token);
            Assert.True(child.ExitCode == 0, await errors);

            Assert.EndsWith("\n", output, StringComparison.Ordinal);
            var lines = output[..^1].Split('\n');
            Assert.Equal(File.ReadAllText(copy)[..^1].Split('\n'), lines);
            var records = lines.Select(line => JsonDocument.Parse(line).RootElement).ToList();
            var events = records.Select(record => record.GetProperty("eventName").GetString()).ToList();
            if (level is null)
            {
                Assert.DoesNotContain(records, record => record.GetProperty("severityText").GetString() == "DEBUG");
            }

            if (mode == "run-once")
            {
                var finished = events.IndexOf("workhorse.task.execution_finished");
                Assert.True(finished >= 0, output);
                Assert.Equal("succeeded", records[finished].GetProperty("attributes").GetProperty("workhorse.handler.outcome").GetString());
                if (level is null)
                {
                    Assert.Equal(["workhorse.task.execution_finished"], events);
                }
                else
                {
                    Assert.True(events.IndexOf("workhorse.handler.finished") > finished, output);
                }
            }
            else
            {
                Assert.Contains("workhorse.worker.stopped", events);
            }
        }
        finally
        {
            File.Delete(copy);
        }
    }

    private static Process Start(string[] arguments, string? level = "info", string? databaseUrl = null)
    {
        var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            StandardOutputEncoding = Encoding.UTF8,
        };
        start.ArgumentList.Add(ProbePath());
        foreach (var argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }

        start.Environment.Remove("WORKHORSE_LOG_LEVEL");
        start.Environment.Remove("OTEL_SERVICE_NAME");
        if (level is not null)
        {
            start.Environment["WORKHORSE_LOG_LEVEL"] = level;
        }

        if (databaseUrl is not null)
        {
            start.Environment["WORKHORSE_LOG_PROBE_DATABASE_URL"] = databaseUrl;
        }

        return Process.Start(start)!;
    }

    /// <summary>The build output of the probe, with the configuration and framework of this test build.</summary>
    private static string ProbePath()
    {
        var output = new DirectoryInfo(AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar));
        return Repository.Path(Path.Combine("dotnet", "tests", "Workhorse.LogProbe", "bin", output.Parent!.Name, output.Name, "Workhorse.LogProbe.dll"));
    }

    /// <summary>The scratch database as a <c>postgres://</c> URL.</summary>
    private string DatabaseUrl()
    {
        NpgsqlConnectionStringBuilder? builder = null;
        using (database.CreateDataSource(value => builder = new NpgsqlConnectionStringBuilder(value.ConnectionString)))
        {
        }

        var user = Uri.EscapeDataString(builder!.Username ?? "");
        var password = Uri.EscapeDataString(builder.Password ?? "");
        var host = builder.Host!.Contains(':', StringComparison.Ordinal) ? $"[{builder.Host}]" : builder.Host;
        return $"postgres://{user}:{password}@{host}:{builder.Port}/{Uri.EscapeDataString(builder.Database!)}";
    }
}
