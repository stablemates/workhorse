using Workhorse.Internal;
using Workhorse.Internal.Database;
using Workhorse.Internal.Runtime;

namespace Workhorse;

public sealed partial class Worker
{
    private sealed partial class DurableContext
    {
        private protected override async Task PublishTaskStateCoreAsync<T>(T initial)
        {
            const string operation = "publishTaskState";
            var encoded = Storable(initial, "initial state");
            await DurableAsync("task state").ConfigureAwait(false);
            Live(operation);
            var row = await FencedAsync(SqlCatalogue.PublishTaskStateV1, Parameters.Json(encoded)).ConfigureAwait(false);
            if (row.Text("status") != "published")
            {
                throw Refusal(operation, Task.Id.ToString(), row.Text("status"));
            }
        }

        private protected override async Task<TaskUpdateDelivery> ReceiveUpdateCoreAsync(string receiveId)
        {
            const string operation = "receiveUpdate";
            ExternalName(receiveId, "receive ID");
            await DurableAsync("task updates").ConfigureAwait(false);
            return (TaskUpdateDelivery)(await OnceAsync(operation, receiveId, null, receiveId, null, async () =>
            {
                Live(operation);
                var row = await FencedAsync(SqlCatalogue.ReceiveTaskUpdateV1, Parameters.Text(receiveId)).ConfigureAwait(false);
                var status = row.Text("status");
                if (status == "waiting")
                {
                    throw Suspend(Outcome.SuspendedForWait);
                }

                if (status is not ("delivered" or "applied" or "rejected"))
                {
                    throw Refusal(operation, receiveId, status);
                }

                return new TaskUpdateDelivery
                {
                    Status = Wire.Required<TaskUpdateDeliveryStatus>(operation, status),
                    RequestId = row.RequiredUuid("request_id"),
                    RequestedBy = row.RequiredText("requested_by"),
                    Input = row.RequiredJson("input"),
                };
            }).ConfigureAwait(false))!;
        }

        private protected override async Task<TaskUpdateDecision> AcknowledgeUpdateCoreAsync(
            string receiveId, Guid requestId, int revision, TaskUpdateDecision decision, object? state, object? result)
        {
            const string operation = "acknowledgeUpdate";
            ExternalName(receiveId, "receive ID");
            var requested = Wire.Text(decision);
            if (decision == TaskUpdateDecision.Rejected && state is not null)
            {
                throw new ArgumentException("A rejected update cannot change the state", nameof(state));
            }

            var next = decision == TaskUpdateDecision.Applied ? Storable(state, "update state") : null;
            var encoded = Storable(result, "update result");
            await DurableAsync("task updates").ConfigureAwait(false);
            Live(operation);
            var row = await FencedAsync(SqlCatalogue.AcknowledgeTaskUpdateV1, Parameters.Text(receiveId), Parameters.Uuid(requestId),
                Parameters.Integer(revision), Parameters.Text(requested), Parameters.Json(next), Parameters.Json(encoded)).ConfigureAwait(false);
            return row.Text("status") == requested ? decision : throw Refusal(operation, receiveId, row.Text("status"));
        }
    }
}
