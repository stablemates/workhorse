namespace Workhorse.Examples.Durable;

public sealed class TaskUpdatesExamples(Queue queue)
{
    public async Task<(TaskUpdateStatus Status, TaskUpdateReceipt? Receipt)> RequestQuantityAsync(
        Guid taskId, string version, Guid requestId, string actor)
    {
        // docs:start csharp-task-updates-request
        var status = await queue.RequestTaskUpdateAsync(taskId, version, requestId, actor, 3);
        var receipt = await queue.GetTaskUpdateAsync(taskId, requestId);
        // docs:end
        return (status, receipt);
    }

    public void Register(Worker worker, string version)
    {
        ArgumentNullException.ThrowIfNull(worker);
        worker.HandleVersioned<OrderPayload>(
            "order.quantity",
            version,
            async (context, _) =>
            {
                // docs:start csharp-task-updates-apply
                await context.PublishTaskStateAsync(2);
                var update = await context.ReceiveUpdateAsync("quantity");
                if (update.Status == TaskUpdateDeliveryStatus.Delivered)
                {
                    var current = await queue.GetTaskStateAsync(context.Task.Id)
                        ?? throw new InvalidOperationException("No published state");
                    await context.AcknowledgeUpdateAsync("quantity", update.RequestId, current.Revision,
                        TaskUpdateDecision.Applied, update.Input, "quantity changed");
                }
                // docs:end
            });
    }
}
