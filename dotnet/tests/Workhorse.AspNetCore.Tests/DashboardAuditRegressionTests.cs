using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Numerics;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Npgsql;
using Workhorse.AspNetCore.Internal;
using Workhorse.AspNetCore.Tests.Testing;
using Workhorse.Tests.Testing;

namespace Workhorse.AspNetCore.Tests;

/// <summary>Regression tests for dashboard validation, cancellation, health sharing, and HTTP parity.</summary>
public sealed class DashboardAuditRegressionTests(ScratchDatabase database) : IClassFixture<ScratchDatabase>
{
    private const string ValidUuid = "01950000-0000-7000-8000-000000000001";

    private DashboardOptions Options(NpgsqlDataSource? dataSource = null) => new()
    {
        DataSource = dataSource ?? database.DataSource,
        Authorize = _ => ValueTask.FromResult(DashboardAuthorization.Principal("operator", null)),
        Environment = "aspnetcore-test",
    };

    [Fact]
    public void DeclaredOnlyHandlesDeepFreeJsonQuicklyAndStillStripsUndeclaredKeys()
    {
        // Build a deeply nested payload that previously caused O(N * D) re-validation and cloning.
        JsonNode payload = JsonValue.Create("leaf")!;
        for (var depth = 0; depth < 120; depth++)
        {
            payload = depth % 2 == 0
                ? new JsonObject { ["nested"] = payload, ["sibling"] = depth }
                : new JsonArray(payload, depth);
        }

        var input = new JsonObject
        {
            ["id"] = ValidUuid,
            ["name"] = "approval",
            ["payload"] = payload,
            ["idempotencyKey"] = "key-1",
            ["audit"] = new JsonObject
            {
                ["actor"] = "operator",
                ["reason"] = "approved",
                ["requestId"] = "req-1",
                ["undeclaredAudit"] = true,
            },
            ["undeclaredRoot"] = "drop-me",
        };

        Validator.Validate("signalTask", input);
        var started = Stopwatch.StartNew();
        var declared = Validator.DeclaredOnly("signalTask", input)?.AsObject();
        started.Stop();

        Assert.NotNull(declared);
        Assert.False(declared.ContainsKey("undeclaredRoot"));
        Assert.False(declared["audit"]!.AsObject().ContainsKey("undeclaredAudit"));
        Assert.True(JsonNode.DeepEquals(payload, declared["payload"]));
        Assert.True(started.ElapsedMilliseconds < 1000, $"DeclaredOnly took {started.ElapsedMilliseconds} ms");

        // Also verify anyOf object branches still strip undeclared properties.
        var cursorInput = new JsonObject
        {
            ["cursor"] = new JsonObject
            {
                ["id"] = ValidUuid,
                ["updatedAt"] = "2026-10-22T10:00:00.000000Z",
                ["priority"] = 50,
                ["extra"] = "drop-me",
            },
            ["extraRoot"] = "drop-me",
        };
        Validator.Validate("tasksCursor", cursorInput);
        var declaredCursor = Validator.DeclaredOnly("tasksCursor", cursorInput)?.AsObject();
        Assert.NotNull(declaredCursor);
        Assert.False(declaredCursor.ContainsKey("extraRoot"));
        Assert.False(declaredCursor["cursor"]!.AsObject().ContainsKey("extra"));
        Assert.Equal(ValidUuid, declaredCursor["cursor"]!["id"]!.GetValue<string>());
    }

    [Fact]
    public void ParseRefusesANumberPastTheDoubleRangeInEachField()
    {
        // JSON.parse in the TypeScript host reads such a number as infinity (ADR 0132). 2^1024 - 2^970
        // is the midpoint between the largest double and 2^1024, and it rounds to infinity.
        var overflow = (BigInteger.One << 1024) - (BigInteger.One << 970);
        var common = $"\"id\":\"{ValidUuid}\",\"name\":\"n\",\"idempotencyKey\":\"k\","
            + "\"audit\":{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"q\"},";
        foreach (var body in (string[])[
            $"{{\"json\":{{{common}\"payload\":{{\"count\":[1,-{overflow}]}}}}}}",
            $"{{\"json\":{{{common}\"result\":{overflow}}}}}",
            $"{{\"json\":{{\"queue\":\"q\",\"undeclared\":{{\"deep\":[1e400]}}}}}}",
        ])
        {
            var refused = Assert.Throws<InputValidationException>(() => DashboardHost.Parse(Encoding.UTF8.GetBytes(body)));
            Assert.Equal("request body has a number past the double range", refused.Message);
        }

        // Free JSON keeps an integer inside the double range exactly.
        var kept = DashboardHost.Parse(Encoding.UTF8.GetBytes(
            $"{{\"json\":{{{common}\"payload\":{{\"count\":{overflow - 1}}}}}}}"));
        Assert.Equal($"{{\"count\":{overflow - 1}}}", kept!["json"]!["payload"]!.ToJsonString());
    }

    [Fact]
    public void StatsExportReadsItsTwoNumbersAsDoubles()
    {
        var query = Backend.StatsExportQuery(JsonNode.Parse(
            "{\"windowDays\":2,\"pairLimit\":-1e-20000,\"grain\":\"day\",\"includeErrorMessages\":true}")!.AsObject());
        Assert.Equal("{\"windowDays\":2,\"pairLimit\":0,\"grain\":\"day\",\"includeErrorMessages\":true}", query!.ToJsonString());

        var refused = Assert.Throws<DashboardRpcException>(() =>
            Backend.StatsExportQuery(JsonNode.Parse("{\"pairLimit\":1" + new string('0', 309) + "}")!.AsObject()));
        Assert.Equal(400, refused.Status);
        Assert.Equal("BAD_REQUEST", refused.Code);
    }

    [Fact]
    public async Task StatementsPropagatesOperationCanceledOnClientAbortInsteadOfTimeout408()
    {
        var statements = new Statements(database.DataSource, TimeSpan.FromSeconds(30));
        using var abort = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => statements.ReadAsync(
            async (connection, token) =>
            {
                await using var command = new NpgsqlCommand("SELECT pg_sleep(5)", connection);
                return await command.ExecuteScalarAsync(token);
            },
            abort.Token));

        var shortTimeout = new Statements(database.DataSource, TimeSpan.FromMilliseconds(50));
        var timeoutError = await Assert.ThrowsAsync<DashboardRpcException>(() => shortTimeout.ReadAsync(
            async (connection, token) =>
            {
                await using var command = new NpgsqlCommand("SELECT pg_sleep(5)", connection);
                return await command.ExecuteScalarAsync(token);
            },
            TestContext.Current.CancellationToken));
        Assert.Equal(408, timeoutError.Status);
        Assert.Equal("TIMEOUT", timeoutError.Code);
    }

    [Fact]
    public async Task MethodNotSupportedIncludesAllowPostHeader()
    {
        await using var server = await DashboardServer.StartAsync(app => app.MapWorkhorseDashboard("/workhorse", Options()));
        var response = await server.GetAsync("/workhorse/rpc/dashboard/meta");
        Assert.Equal(405, response.Status);
        Assert.Equal("POST", response.Header("Allow"));
        Assert.Contains("\"code\":\"METHOD_NOT_SUPPORTED\"", response.Text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task QueuesSettingsAndSystemShareCachedQueueHealthSnapshot()
    {
        using var listener = new ActivityListener
        {
            ShouldListenTo = source => source.Name == "Npgsql",
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllData,
        };
        ActivitySource.AddActivityListener(listener);

        var recorded = new ConcurrentQueue<(string Sql, string? Param)>();
        var builder = database.CreateDataSourceBuilder();
        builder.ConfigureTracing(tracing => tracing.ConfigureCommandFilter(command =>
        {
            var first = command.Parameters.Count > 0 ? command.Parameters[0].Value as string : null;
            recorded.Enqueue((command.CommandText, first));
            return false;
        }));
        await using var dataSource = builder.Build();

        await using var server = await DashboardServer.StartAsync(app => app.MapWorkhorseDashboard("/workhorse", Options(dataSource)));

        Assert.Equal(200, (await server.PostAsync("/workhorse/rpc/dashboard/queues", "{}")).Status);
        Assert.Equal(200, (await server.PostAsync("/workhorse/rpc/dashboard/settings", "{}")).Status);
        Assert.Equal(200, (await server.PostAsync("/workhorse/rpc/dashboard/system", "{\"json\":{\"window\":\"24h\"}}")).Status);

        var commands = recorded.ToArray();
        Assert.Equal(1, commands.Count(command => command.Sql.Contains("queue_health_v1", StringComparison.Ordinal)));

        foreach (var function in new[] { "dashboard_queues_v1", "dashboard_settings_v1", "dashboard_system_v1" })
        {
            var call = Assert.Single(commands, command => command.Sql.Contains(function, StringComparison.Ordinal));
            Assert.NotNull(call.Param);
            using var doc = JsonDocument.Parse(call.Param);
            Assert.True(doc.RootElement.TryGetProperty("health", out var health) && health.ValueKind == JsonValueKind.Object);
        }
    }

    [Fact]
    public async Task RejectsEmptyPolicyDefinitionsInvalidRollupIntervalAndBlankRequiredStrings()
    {
        await using var server = await DashboardServer.StartAsync(app => app.MapWorkhorseDashboard("/workhorse", Options()));

        var emptyMaintenance = await server.PostAsync(
            "/workhorse/rpc/dashboard/overrideMaintenancePolicy",
            "{\"json\":{\"definition\":{},\"audit\":{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"q\"}}}");
        Assert.Equal(400, emptyMaintenance.Status);

        var emptyRetention = await server.PostAsync(
            "/workhorse/rpc/dashboard/overrideRetentionPolicy",
            "{\"json\":{\"definition\":{},\"audit\":{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"q\"}}}");
        Assert.Equal(400, emptyRetention.Status);

        foreach (var badInterval in new[] { 1, 500, 999 })
        {
            var invalid = await server.PostAsync(
                "/workhorse/rpc/dashboard/overrideMaintenancePolicy",
                $"{{\"json\":{{\"definition\":{{\"statisticsRollupIntervalMs\":{badInterval}}},\"audit\":{{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"q\"}}}}}}");
            Assert.Equal(400, invalid.Status);
        }

        foreach (var goodInterval in new[] { 0, 1000 })
        {
            var valid = await server.PostAsync(
                "/workhorse/rpc/dashboard/overrideMaintenancePolicy",
                $"{{\"json\":{{\"definition\":{{\"statisticsRollupIntervalMs\":{goodInterval}}},\"audit\":{{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"q\"}}}}}}");
            Assert.Equal(200, valid.Status);
        }

        var blankCases = new (string Path, string Body)[]
        {
            ("/workhorse/rpc/dashboard/setQueuePaused", "{\"json\":{\"queue\":\"   \",\"paused\":true,\"audit\":{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"q\"}}}"),
            ("/workhorse/rpc/dashboard/setQueuePaused", "{\"json\":{\"queue\":\"default\",\"paused\":true,\"audit\":{\"actor\":\"a\",\"reason\":\"   \",\"requestId\":\"q\"}}}"),
            ("/workhorse/rpc/dashboard/setQueuePaused", "{\"json\":{\"queue\":\"default\",\"paused\":true,\"audit\":{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"   \"}}}"),
            ("/workhorse/rpc/dashboard/overrideMaintenancePolicy", "{\"json\":{\"definition\":{\"timezone\":\"   \"},\"audit\":{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"q\"}}}"),
            ("/workhorse/rpc/dashboard/checkpointValue", $"{{\"json\":{{\"id\":\"{ValidUuid}\",\"name\":\"   \"}}}}"),
        };

        foreach (var (path, body) in blankCases)
        {
            var response = await server.PostAsync(path, body);
            Assert.Equal(400, response.Status);
        }
    }

    [Fact]
    public void QueueHealthReadDoesNotLeaveUnobservedTaskExceptionWhenWaiterCancels()
    {
        var unobserved = new List<Exception>();
        void Handler(object? sender, UnobservedTaskExceptionEventArgs args)
        {
            lock (unobserved)
            {
                unobserved.Add(args.Exception);
            }

            args.SetObserved();
        }

        TaskScheduler.UnobservedTaskException += Handler;
        try
        {
            var weakTask = RunFaultedQueueHealth(TestContext.Current.CancellationToken);

            // Force GC until the faulted health task (and its Backend) are finalized so an unobserved exception would fire.
            for (var attempt = 0; attempt < 20 && weakTask.IsAlive; attempt++)
            {
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true);
                GC.WaitForPendingFinalizers();
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true);
            }

            Assert.False(weakTask.IsAlive);
            lock (unobserved)
            {
                Assert.Empty(unobserved);
            }
        }
        finally
        {
            TaskScheduler.UnobservedTaskException -= Handler;
        }
    }

    // Synchronous boundary so the caller's async state machine does not retain the inner TaskAwaiter in Debug builds.
    [MethodImpl(MethodImplOptions.NoInlining)]
    private static WeakReference RunFaultedQueueHealth(CancellationToken cancellationToken) =>
        TriggerFaultedQueueHealthAsync(cancellationToken).GetAwaiter().GetResult();

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<WeakReference> TriggerFaultedQueueHealthAsync(CancellationToken cancellationToken)
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        await using var dataSource = NpgsqlDataSource.Create(
            $"Host=127.0.0.1;Port={port};Database=unreachable;Username=nobody;Timeout=15;Pooling=false;SSL Mode=Disable");

        var backend = new Backend(
            dataSource,
            "test",
            [],
            new Dictionary<string, JsonElement>(),
            readOnly: false,
            TimeSpan.FromSeconds(15),
            redactErrorStacks: false);
        var queues = backend.Procedures()["queues"];

        using var canceled = new CancellationTokenSource();
        canceled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => queues([], "operator", canceled.Token));

        var healthTask = backend.CurrentHealthTask;
        Assert.NotNull(healthTask);

        // Close the accepted socket after the waiter cancels so the background health read faults deterministically.
        using (var socket = await listener.AcceptSocketAsync(cancellationToken).AsTask().WaitAsync(TimeSpan.FromSeconds(5), cancellationToken))
        {
            socket.Close();
        }

        listener.Stop();

        // Wait for the background health read to fault without observing healthTask.Exception.
        var completed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _ = healthTask.ContinueWith(
            static (_, state) => ((TaskCompletionSource)state!).TrySetResult(),
            completed,
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
        await completed.Task.WaitAsync(TimeSpan.FromSeconds(10), cancellationToken);
        Assert.True(healthTask.IsFaulted);
        return new WeakReference(healthTask);
    }
}
