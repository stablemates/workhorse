namespace Workhorse.Examples.Durable;

public interface IStock
{
    Task<string> ReserveAsync(string orderId, string idempotencyKey, CancellationToken cancellationToken);
}

public sealed class ReservationExamples(IStock stock)
{
    public async Task<string> ReserveWithRetriesAsync(HandlerContext context, string orderId)
    {
        ArgumentNullException.ThrowIfNull(context);
        // docs:start csharp-checkpoint-retries-reserve
        var reservation = await context.RetryCheckpointAsync(
            "reserve", orderId, 3, TimeSpan.FromSeconds(5),
            token => stock.ReserveAsync(orderId, $"reserve:{orderId}", token));
        // docs:end
        return reservation;
    }

    public async Task<string> ReserveWithCompensationAsync(HandlerContext context, string orderId)
    {
        ArgumentNullException.ThrowIfNull(context);
        // docs:start csharp-compensation-register
        var cleanup = new CompensationRequest { Queue = "cleanup", TaskType = "release", Payload = orderId };
        await context.RegisterCompensationAsync("reserve", orderId, cleanup);
        var reservation = await context.CheckpointAsync(
            "reserve", new CheckpointOptions { Input = orderId },
            token => stock.ReserveAsync(orderId, $"reserve:{orderId}", token));
        // docs:end
        return reservation;
    }
}
