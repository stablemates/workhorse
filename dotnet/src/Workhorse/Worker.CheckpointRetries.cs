using Workhorse.Internal;
using Workhorse.Internal.Database;
using Workhorse.Internal.Runtime;

namespace Workhorse;

public sealed partial class Worker
{
    private sealed partial class DurableContext
    {
        private sealed record RetryRequest(string Fingerprint, int MaxStarts, long DelayMs);

        private protected override async Task<CompensationRegistration> RegisterCompensationCoreAsync(string name, object? input, CompensationRequest cleanup)
        {
            const string operation = "registerCompensation";
            DurableName(name, "checkpoint");
            ArgumentNullException.ThrowIfNull(cleanup);
            var fingerprint = Checkpoints.InputFingerprint(input, _worker._codec);
            var request = Queue.SerializeCompensation(cleanup, Storable(cleanup.Payload, "cleanup payload"));
            await DurableAsync("compensation").ConfigureAwait(false);
            Live(operation);
            var row = await FencedAsync(SqlCatalogue.RegisterTaskCompensationV1,
                Parameters.Text(name), Parameters.Text(fingerprint), Parameters.Json(request)).ConfigureAwait(false);
            var status = row.Text("status");
            if (status is not ("registered" or "existing"))
            {
                throw Refusal(operation, name, status);
            }

            lock (_lock)
            {
                _compensationInputs[name] = fingerprint;
            }

            return new CompensationRegistration
            {
                Status = Wire.Required<CompensationStatus>(operation, status),
                Position = row.RequiredInteger("position"),
            };
        }

        private protected override async Task<T> RetryCheckpointCoreAsync<T>(
            string name, object? input, int maxStarts, TimeSpan delay, Func<CancellationToken, Task<T>> operation)
        {
            DurableName(name, "checkpoint");
            ArgumentNullException.ThrowIfNull(operation);
            ArgumentOutOfRangeException.ThrowIfLessThan(maxStarts, 1);
            ArgumentOutOfRangeException.ThrowIfGreaterThan(maxStarts, 100);
            var delayMs = Values.Milliseconds(delay, "checkpoint retry delay", 1, MaxWaitMs);
            if (_batch)
            {
                throw new NotSupportedException("A batch handler cannot use a checkpoint retry");
            }

            var request = new RetryRequest(Checkpoints.InputFingerprint(input, _worker._codec), maxStarts, delayMs);
            var text = (string)(await OnceAsync("checkpoint", name, request, name, null,
                async () => await RunRetryAsync(name, request, operation).ConfigureAwait(false)).ConfigureAwait(false))!;
            return Decode<T>(text);
        }

        private async Task<string> RunRetryAsync<T>(string name, RetryRequest request, Func<CancellationToken, Task<T>> operation)
        {
            const string kind = "retryCheckpoint";
            Task<Row> DecideAsync(string action)
            {
                Live(kind);
                return FencedAsync(SqlCatalogue.CheckpointRetryV1, Parameters.Text(name), Parameters.Text(request.Fingerprint),
                    Parameters.Integer(request.MaxStarts), Parameters.Bigint(request.DelayMs), Parameters.Text(action));
            }

            await DurableAsync("checkpoint retries").ConfigureAwait(false);
            var start = await DecideAsync("start").ConfigureAwait(false);
            switch (start.Text("status"))
            {
                case "existing":
                    return start.RequiredText("checkpoint_value");
                case "execute":
                    break;
                default:
                    throw Refusal(kind, name, start.Text("status"));
            }

            Live(kind);
            T value;
            try
            {
                value = await operation(CancellationToken).ConfigureAwait(false);
            }
            catch (Exception error) when (!CancellationToken.IsCancellationRequested
                && error is not WorkhorseException
                && (error is not OperationCanceledException || error is TaskCanceledException)
                && FailureEnvelope.ReplayConflict(error) is null)
            {
                var failure = await DecideAsync("fail").ConfigureAwait(false);
                switch (failure.Text("status"))
                {
                    case "scheduled":
                        throw Suspend(Outcome.SuspendedForWait);
                    case "exhausted":
                        throw;
                    default:
                        throw Refusal(kind, name, failure.Text("status"));
                }
            }

            Live(kind);
            return await SaveCheckpointAsync(name, request.Fingerprint, value).ConfigureAwait(false);
        }

    }
}
