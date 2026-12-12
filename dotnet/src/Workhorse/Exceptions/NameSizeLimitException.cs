using System.Text;

namespace Workhorse;

/// <summary>
/// A task type or a queue name has more than 256 UTF-8 bytes (ADR 0133). For a redrive, the SDK
/// identifies the source task.
/// </summary>
public sealed class NameSizeLimitException : WorkhorseException
{
    /// <summary>The UTF-8 size limit of a task type and of a queue name.</summary>
    internal const int MaxNameBytes = 256;

    /// <summary>An exception for the kind of the name and the two sizes.</summary>
    public NameSizeLimitException(string kind, long actualBytes, long maxBytes)
        : base($"{kind} must contain at most {maxBytes} UTF-8 bytes, but it contains {actualBytes}")
    {
        Kind = kind;
        ActualBytes = actualBytes;
        MaxBytes = maxBytes;
    }

    /// <summary><c>task type</c> or <c>queue name</c>.</summary>
    public string Kind { get; }

    /// <summary>The UTF-8 size of the name, in bytes.</summary>
    public long ActualBytes { get; }

    /// <summary>The limit, in bytes.</summary>
    public long MaxBytes { get; }

    /// <summary>The source of a refused redrive, or null for an input name.</summary>
    public Guid? SourceTaskId { get; internal init; }

    /// <summary>Throws for a task type of more than 256 UTF-8 bytes, and returns it otherwise.</summary>
    internal static string? CheckTaskType(string? taskType) => Check("task type", taskType);

    /// <summary>Throws for a queue name of more than 256 UTF-8 bytes, and returns it otherwise.</summary>
    internal static string? CheckQueueName(string? queue) => Check("queue name", queue);

    internal static string? Check(string kind, string? name)
    {
        if (name is null)
        {
            return null;
        }

        var bytes = Encoding.UTF8.GetByteCount(name);
        return bytes <= MaxNameBytes ? name : throw new NameSizeLimitException(kind, bytes, MaxNameBytes);
    }
}
