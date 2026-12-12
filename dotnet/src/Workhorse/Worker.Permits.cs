using Workhorse.Internal;
using Workhorse.Internal.Database;
using Workhorse.Internal.Durable;
using Workhorse.Internal.Runtime;

namespace Workhorse;

public sealed partial class Worker
{
    private sealed partial class DurableContext
    {
        private readonly Ownership _ownership;
        private readonly bool _batch;
        private volatile CheckpointAdmissions? _admissions;
        private bool _ended;

        private CheckpointAdmissions Admissions(string name)
        {
            if (name.Contains('\0', StringComparison.Ordinal))
            {
                throw new ArgumentException("checkpoint name must not contain NUL", nameof(name));
            }

            if (_batch)
            {
                throw new NotSupportedException("A batch handler cannot use a checkpoint permit");
            }

            CheckpointAdmissions gate;
            lock (_lock)
            {
                if (_ended)
                {
                    throw new LeaseLostException(Task.Id, "checkpoint");
                }

                gate = _admissions ??= new CheckpointAdmissions(CancellationToken);
            }

            PermitLive(gate);
            return gate;
        }

        internal async Task EndAdmissionsAsync(bool handlerReturned)
        {
            CheckpointAdmissions? gate;
            lock (_lock)
            {
                _ended = true;
                gate = _admissions;
            }

            if (gate is not null)
            {
                await gate.EndAsync().ConfigureAwait(false);
                if (handlerReturned && !_arbiter.Suspended)
                {
                    gate.ThrowIfFailed();
                }
            }
        }

        private void PermitLive(CheckpointAdmissions gate, bool saved = false)
        {
            if (_arbiter.Suspended)
            {
                throw new SuspensionException(CancellationToken);
            }

            Live("checkpoint", allowShutdown: saved);
            if (_arbiter.Current is not null || gate.IsStale || _ownership.IsReleased || _ownership.LeaseRemaining(Monotonic.Now()) <= 0)
            {
                throw new LeaseLostException(Task.Id, "checkpoint");
            }

            if (!saved)
            {
                gate.ThrowIfFailed();
                gate.Token.ThrowIfCancellationRequested();
            }
        }

        private async Task<string> PermittedCheckpointAsync<T>(CheckpointAdmissions gate, string name, string? fingerprint, CheckpointPermit permit, Func<CancellationToken, Task<T>> operation)
        {
            try
            {
                await gate.EnterAsync().ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                PermitLive(gate);
                throw;
            }

            try
            {
                PermitLive(gate);
                await DurableAsync("checkpoint permits").ConfigureAwait(false);
                PermitLive(gate);
                var decision = await DecideAsync(gate, name, fingerprint, permit, gate.CanSuspend).ConfigureAwait(false);
                if (decision.Status == "denied")
                {
                    try
                    {
                        await gate.DrainAsync().ConfigureAwait(false);
                    }
                    finally
                    {
                        PermitLive(gate);
                    }

                    decision = await DecideAsync(gate, name, fingerprint, permit, true).ConfigureAwait(false);
                }

                var status = decision.Status;
                var suspension = status == "scheduled" ? Suspend(Outcome.SuspendedForWait) : null;
                var lost = status == "stale" ? new LeaseLostException(Task.Id, "checkpoint") : null;
                if (lost is not null)
                {
                    gate.Fail(lost);
                }

                DurableLog.CheckpointPermitDecided(_worker._logger, Task, _worker.WorkerId, name, permit, status);
                switch (status)
                {
                    case "scheduled":
                        throw suspension!;
                    case "stale":
                        throw lost!;
                    case "existing":
                        Remember(name, decision.Saved!);
                        PermitLive(gate);
                        return decision.Saved!.Text;
                    case "input_conflict":
                        throw new CheckpointInputConflictException(name, decision.Saved!.Checkpoint.InputFingerprint!, fingerprint!);
                    case "own_budget":
                        throw new CheckpointPermitConflictException(name, permit.Budget, permit.Cost);
                    case "missing_budget" or "no_rate" or "over_burst":
                        throw new CheckpointPermitConfigurationException(name, permit.Budget, permit.Cost, status);
                    case "granted":
                        gate.Grant();
                        break;
                    default:
                        throw new UnexpectedStatusException("checkpointPermit", status);
                }
            }
            finally
            {
                gate.Exit();
            }

            try
            {
                PermitLive(gate);
                var text = await RunAndSaveAsync(name, fingerprint, operation, gate).ConfigureAwait(false);
                PermitLive(gate, saved: true);
                return text;
            }
            finally
            {
                gate.Finish();
            }
        }

        private async Task<(string Status, Saved? Saved)> DecideAsync(CheckpointAdmissions gate, string name, string? fingerprint, CheckpointPermit permit, bool suspend)
        {
            try
            {
                var row = await FencedAsync(SqlCatalogue.CheckpointPermitV1, Parameters.Text(name), Parameters.Text(fingerprint),
                    Parameters.Text(permit.Budget), Parameters.Integer(permit.Cost), Parameters.Boolean(suspend)).ConfigureAwait(false);
                var status = row.RequiredText("status");
                if (status is "existing" or "input_conflict")
                {
                    var saved = CheckpointRecord(row, name);
                    var stored = saved.Checkpoint.InputFingerprint;
                    var conflict = stored is not null && fingerprint is not null && stored != fingerprint;
                    if (conflict != (status == "input_conflict") || (stored is not null && (stored.Length != 64 || !stored.All(char.IsAsciiHexDigitLower))))
                    {
                        throw new WorkhorseException("checkpoint_permit_v1 returned inconsistent fingerprints");
                    }

                    return (status, saved);
                }

                if (row.Value("checkpoint_value") is not null || row.Value("attempt") is not null || row.Value("fence_token") is not null
                    || row.Value("worker_id") is not null || row.Value("created_at") is not null || row.Value("input_fingerprint") is not null)
                {
                    throw new WorkhorseException("checkpoint_permit_v1 returned unexpected checkpoint fields");
                }

                return status switch
                {
                    "stale" or "granted" or "own_budget" or "missing_budget" or "no_rate" or "over_burst" => (status, null),
                    "denied" when !suspend => (status, null),
                    "scheduled" when suspend => (status, null),
                    _ => throw new UnexpectedStatusException("checkpointPermit", status),
                };
            }
            catch (Exception error)
            {
                gate.Fail(error);
                throw;
            }
        }
    }
}
