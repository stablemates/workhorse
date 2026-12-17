using Workhorse.Internal;
using Workhorse.Internal.Database;
using Workhorse.Internal.Json;

namespace Workhorse;

public sealed partial class Queue
{
    /// <summary>Reads the state that a live task published, or <c>null</c> if none is available.</summary>
    public Task<PublishedTaskState?> GetTaskStateAsync(Guid taskId, CancellationToken cancellationToken = default) =>
        RunAsync(
            async call =>
            {
                await AssertCompatibleAsync(call, cancellationToken).ConfigureAwait(false);
                var rows = await Sql.RowsAsync(call.Connection, SqlCatalogue.GetTaskStateV1, [Parameters.Uuid(taskId)], cancellationToken)
                    .ConfigureAwait(false);
                return rows.SingleOrDefault() is { } row
                    ? new PublishedTaskState { State = row.RequiredJson("state"), Revision = row.RequiredInteger("revision") }
                    : null;
            },
            cancellationToken);

    /// <summary>
    /// Requests an update from the specified handler version. Keep the same request ID, actor and
    /// input on retries. A task can retain 64 receipts. The input limit is 65,536 bytes.
    /// </summary>
    public Task<TaskUpdateStatus> RequestTaskUpdateAsync<T>(
        Guid taskId, string expectedHandlerVersion, Guid requestId, string requestedBy, T input, CancellationToken cancellationToken = default)
    {
        RequireHandlerVersion(expectedHandlerVersion);
        ArgumentNullException.ThrowIfNull(requestedBy);
        Utf16.Require(requestedBy, "requested by");
        var document = _shared.Codec.Serialize(input, "update input");
        return RunAsync(
            async call =>
            {
                await AssertCompatibleAsync(call, cancellationToken).ConfigureAwait(false);
                var statement = SqlCatalogue.RequestTaskUpdateV1;
                var rows = await Sql.RowsAsync(call.Connection, statement,
                    [Parameters.Uuid(taskId), Parameters.Text(expectedHandlerVersion), Parameters.Uuid(requestId), Parameters.Text(requestedBy), Parameters.Json(document)],
                    cancellationToken).ConfigureAwait(false);
                return Wire.Required<TaskUpdateStatus>(statement.Name, TaskGroups.ExactlyOne(rows, statement.Name).Text("status"));
            },
            cancellationToken);
    }

    /// <summary>
    /// Reads the retained receipt, or <c>null</c>. A missing receipt does not mean it is safe to
    /// submit the update again.
    /// </summary>
    public Task<TaskUpdateReceipt?> GetTaskUpdateAsync(Guid taskId, Guid requestId, CancellationToken cancellationToken = default) =>
        RunAsync(
            async call =>
            {
                await AssertCompatibleAsync(call, cancellationToken).ConfigureAwait(false);
                var statement = SqlCatalogue.GetTaskUpdateV1;
                var rows = await Sql.RowsAsync(call.Connection, statement, [Parameters.Uuid(taskId), Parameters.Uuid(requestId)], cancellationToken)
                    .ConfigureAwait(false);
                if (rows.SingleOrDefault() is not { } row)
                {
                    return null;
                }

                var status = Wire.Required<TaskUpdateStatus>(statement.Name, row.Text("status"));
                return new TaskUpdateReceipt
                {
                    Status = status is TaskUpdateStatus.Pending or TaskUpdateStatus.Applied or TaskUpdateStatus.Rejected or TaskUpdateStatus.Closed
                        ? status : throw new UnexpectedStatusException(statement.Name, row.Text("status")),
                    Result = row.Json("result"),
                    Reason = row.Text("reason") is { } reason ? Wire.Required<TaskUpdateCloseReason>(statement.Name, reason) : null,
                };
            },
            cancellationToken);
}
