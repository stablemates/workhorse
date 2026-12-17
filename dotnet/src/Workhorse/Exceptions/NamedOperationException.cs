namespace Workhorse;

/// <summary>The base of the named-primitive refusals, which carry an operation and a name.</summary>
public class NamedOperationException : WorkhorseException
{
    /// <summary>An exception whose message is the operation, the name, and <paramref name="detail"/>.</summary>
    protected NamedOperationException(string operation, string name, string detail)
        : base($"{operation} {name} {detail}")
    {
        Operation = operation;
        Name = name;
    }

    /// <summary>The operation, such as <c>checkpoint</c> or <c>child</c>.</summary>
    public string Operation { get; }

    /// <summary>The name of the primitive.</summary>
    public string Name { get; }
}

/// <summary>PostgreSQL refused a durable operation with a specific status.</summary>
public sealed class OperationRefusedException : NamedOperationException
{
    /// <summary>An exception for the operation, its name and the refusal status.</summary>
    public OperationRefusedException(string operation, string name, string status)
        : base(operation, name, $"was refused: {status}")
    {
        Status = status;
    }

    /// <summary>The status from PostgreSQL, such as <c>policy_conflict</c> or <c>exhausted</c>.</summary>
    public string Status { get; }
}

/// <summary>A named primitive received a different request under its retained identity.</summary>
public class ConflictException : NamedOperationException
{
    /// <summary>An exception for a conflicting request.</summary>
    public ConflictException(string operation, string name)
        : this(operation, name, null)
    {
    }

    /// <summary>An exception for a conflicting request, with the child name that PostgreSQL stored.</summary>
    public ConflictException(string operation, string name, string? storedName)
        : base(operation, name, Detail(name, storedName))
    {
        StoredName = storedName;
    }

    /// <summary>An exception with its own message detail, for a subclass.</summary>
    protected ConflictException(string operation, string name, string? storedName, string detail)
        : base(operation, name, detail)
    {
        StoredName = storedName;
    }

    /// <summary>The child name that PostgreSQL stored, or <c>null</c>.</summary>
    public string? StoredName { get; }

    private static string Detail(string name, string? storedName) =>
        storedName is null || storedName == name
            ? "conflicts with a different retained request"
            : $"conflicts: stored child \"{storedName}\", requested child \"{name}\"";
}

/// <summary>A checkpoint cannot charge the budget that admits its task.</summary>
public sealed class CheckpointPermitConflictException : ConflictException
{
    /// <summary>The checkpoint and the charge that conflicts with task admission.</summary>
    public CheckpointPermitConflictException(string name, string budget, int cost)
        : base("checkpoint", name, null, $"cannot charge its task budget {budget}")
    {
        Budget = budget;
        Cost = cost;
    }

    /// <summary>The name of the budget.</summary>
    public string Budget { get; }

    /// <summary>The requested number of tokens.</summary>
    public int Cost { get; }

    /// <summary>The protocol reason for the conflict.</summary>
    public string Reason { get; } = "own_budget";
}

/// <summary>The budget is missing, has no rate, or cannot hold enough tokens for the operation.</summary>
public sealed class CheckpointPermitConfigurationException : WorkhorseException
{
    /// <summary>The checkpoint, the requested charge, and the reason that the budget cannot serve it.</summary>
    public CheckpointPermitConfigurationException(string name, string budget, int cost, string reason)
        : base($"checkpoint {name} cannot charge budget {budget}: {reason}")
    {
        Name = name;
        Budget = budget;
        Cost = cost;
        Reason = reason;
    }

    /// <summary>The operation that requested the permit.</summary>
    public string Operation { get; } = "checkpoint";

    /// <summary>The checkpoint name.</summary>
    public string Name { get; }

    /// <summary>The name of the budget.</summary>
    public string Budget { get; }

    /// <summary>The requested number of tokens.</summary>
    public int Cost { get; }

    /// <summary>One of <c>missing_budget</c>, <c>no_rate</c>, or <c>over_burst</c>.</summary>
    public string Reason { get; }
}

/// <summary>
/// A checkpoint call gave an input whose fingerprint differs from the stored fingerprint, or from
/// the fingerprint of an overlapping call with the same name (ADR 0098). The block does not run.
/// </summary>
public sealed class CheckpointInputConflictException : ConflictException
{
    /// <summary>An exception for the checkpoint and its two fingerprints.</summary>
    public CheckpointInputConflictException(string name, string storedFingerprint, string requestedFingerprint)
        : base(
            "checkpoint",
            name,
            null,
            $"input conflicts: stored fingerprint {storedFingerprint}, requested fingerprint {requestedFingerprint}")
    {
        StoredFingerprint = storedFingerprint;
        RequestedFingerprint = requestedFingerprint;
    }

    /// <summary>The fingerprint that PostgreSQL stored.</summary>
    public string StoredFingerprint { get; }

    /// <summary>The fingerprint of the request.</summary>
    public string RequestedFingerprint { get; }
}

/// <summary>
/// PostgreSQL cannot store a checkpoint value, because its <c>jsonb</c> text is above the limit. The
/// operation already ran, and a retry would run it again with its effects, so the worker fails the
/// task without a retry (SM-1982).
/// </summary>
public sealed class CheckpointValueSizeLimitException : WorkhorseException
{
    /// <summary>An exception for the checkpoint name and the two sizes, in bytes.</summary>
    public CheckpointValueSizeLimitException(string name, long actualBytes, long maxBytes)
        : base($"checkpoint {name} has {actualBytes} bytes of jsonb text, above its limit of {maxBytes} bytes")
    {
        Name = name;
        ActualBytes = actualBytes;
        MaxBytes = maxBytes;
    }

    /// <summary>The checkpoint name.</summary>
    public string Name { get; }

    /// <summary>The size of the <c>jsonb</c> text of the value, in bytes.</summary>
    public long ActualBytes { get; }

    /// <summary>The limit, in bytes.</summary>
    public long MaxBytes { get; }
}

/// <summary>A named primitive exceeded its limit.</summary>
public sealed class LimitExceededException : NamedOperationException
{
    /// <summary>An exception for the operation and the name.</summary>
    public LimitExceededException(string operation, string name)
        : base(operation, name, "exceeded its limit")
    {
    }

    /// <summary>The limit error of a second child set.</summary>
    internal static LimitExceededException SecondChildSetLimit() => new("runChildren", "child set");
}

/// <summary>A wait with the same name is already open.</summary>
public sealed class AlreadyWaitingException : NamedOperationException
{
    /// <summary>An exception for the operation and the name.</summary>
    public AlreadyWaitingException(string operation, string name)
        : base(operation, name, "is already waiting")
    {
    }
}
