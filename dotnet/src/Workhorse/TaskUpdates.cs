using System.Text.Json;

namespace Workhorse;

/// <summary>The state that a live task explicitly published, not its lifecycle state.</summary>
public sealed record PublishedTaskState
{
    /// <summary>The current JSON value, which can be JSON null.</summary>
    public required JsonElement State { get; init; }

    /// <summary>The revision to use when the handler acknowledges an update.</summary>
    public required int Revision { get; init; }
}

/// <summary>The status of an update request. Only the first four statuses are stored in receipts.</summary>
public enum TaskUpdateStatus
{
    /// <summary>The task has not decided the request.</summary>
    Pending,

    /// <summary>The task applied the update.</summary>
    Applied,

    /// <summary>The task rejected the update.</summary>
    Rejected,

    /// <summary>The task finished before it decided the request.</summary>
    Closed,

    /// <summary>The request ID already identifies another request.</summary>
    Conflict,

    /// <summary>The task does not accept updates now.</summary>
    Unavailable,

    /// <summary>The request is invalid.</summary>
    Invalid,

    /// <summary>The task reached its limit of 64 receipts.</summary>
    Full,

    /// <summary>The task or handler version no longer matches.</summary>
    Stale,

    /// <summary>The task reached the inbox limit.</summary>
    LimitExceeded,

    /// <summary>No such task exists.</summary>
    NotFound,
}

/// <summary>Why a task closed an update request without a decision.</summary>
public enum TaskUpdateCloseReason
{
    /// <summary>The task was canceled.</summary>
    Canceled,

    /// <summary>The task failed.</summary>
    Failed,

    /// <summary>The task finished.</summary>
    Finished,
}

/// <summary>The retained receipt for one update request.</summary>
public sealed record TaskUpdateReceipt
{
    /// <summary>Pending, applied, rejected, or closed.</summary>
    public required TaskUpdateStatus Status { get; init; }

    /// <summary>The JSON result, including JSON null, or <c>null</c> if there is no result.</summary>
    public JsonElement? Result { get; init; }

    /// <summary>Why the task closed the request, or <c>null</c> for other statuses.</summary>
    public TaskUpdateCloseReason? Reason { get; init; }
}

/// <summary>Whether a receive needs a decision or replays a decision.</summary>
public enum TaskUpdateDeliveryStatus
{
    /// <summary>The handler must decide this request.</summary>
    Delivered,

    /// <summary>The handler already applied this update.</summary>
    Applied,

    /// <summary>The handler already rejected this update.</summary>
    Rejected,
}

/// <summary>One update from the task inbox. Use the stored identity, not fields from the input.</summary>
public sealed record TaskUpdateDelivery
{
    /// <summary>Only a delivered request needs a decision.</summary>
    public required TaskUpdateDeliveryStatus Status { get; init; }

    /// <summary>The request ID that PostgreSQL stored.</summary>
    public required Guid RequestId { get; init; }

    /// <summary>The actor that submitted the request.</summary>
    public required string RequestedBy { get; init; }

    /// <summary>The caller's JSON input.</summary>
    public required JsonElement Input { get; init; }
}

/// <summary>The handler's decision for one update.</summary>
public enum TaskUpdateDecision
{
    /// <summary>Replace the published state and advance the revision.</summary>
    Applied,

    /// <summary>Keep the published state and its revision.</summary>
    Rejected,
}
