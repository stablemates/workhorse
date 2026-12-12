using Npgsql;
using static Workhorse.Tests.Client.QueueTesting;

namespace Workhorse.Tests.Client;

public sealed class BudgetCostTests : IAsyncDisposable
{
    private readonly NpgsqlDataSource _unreachable = NpgsqlDataSource.Create("Host=127.0.0.1;Port=1;Timeout=1");

    private static readonly ClaimedTask Parent = new()
    {
        Id = Guid.NewGuid(),
        Queue = "parent",
        Type = "sample",
        Priority = 0,
        Payload = default,
        RedactErrorDetails = false,
        Attempt = 1,
        MaxAttempts = 1,
        FenceToken = 1,
    };

    public ValueTask DisposeAsync() => _unreachable.DisposeAsync();

    [Theory]
    [InlineData(null, 0)]
    [InlineData(null, 1)]
    [InlineData("", 2)]
    [InlineData("vendor", 0)]
    [InlineData("vendor", 1_000_001)]
    public async Task InvalidBudgetCostsFailBeforeAStatement(string? budget, int cost)
    {
        var queue = new Queue(_unreachable);
        var options = new EnqueueOptions { Budget = budget, BudgetCost = cost };
        var request = new EnqueueRequest { TaskType = "invalid", Options = options };
        var error = await Assert.ThrowsAsync<ArgumentException>(() => queue.EnqueueAsync("invalid", 1, options, Token));
        if (budget is null)
        {
            Assert.Contains("requires a named budget", error.Message, StringComparison.Ordinal);
        }

        await Assert.ThrowsAsync<ArgumentException>(() => queue.EnqueueManyAsync([new EnqueueRequest { TaskType = "valid" }, request], Token));
        Assert.Throws<ArgumentException>(() => queue.ChildInput(Parent, "invalid", "null", options, null));
    }

    [Fact]
    public void OnlyANonDefaultCostChangesTheChildRequestOnReplay()
    {
        var queue = new Queue(_unreachable);
        var stored = new Queue.ChildVersion(null, "stored");
        var options = new EnqueueOptions { Budget = "vendor" };
        var expected = queue.ChildInput(Parent, "child", "null", options, stored);
        Assert.Equal("vendor", expected["budget"]!.GetValue<string>());
        Assert.False(expected.ContainsKey("budgetCost"));
        var unit = queue.ChildInput(Parent, "child", "null", options with { BudgetCost = 1 }, stored);
        Assert.Equal(expected.ToJsonString(), unit.ToJsonString());
        foreach (var cost in new[] { 2, 1_000_000 })
        {
            var weighted = queue.ChildInput(Parent, "child", "null", options with { BudgetCost = cost }, stored);
            Assert.Equal(cost, weighted["budgetCost"]!.GetValue<int>());
            weighted.Remove("budgetCost");
            Assert.Equal(expected.ToJsonString(), weighted.ToJsonString());
        }
    }
}
