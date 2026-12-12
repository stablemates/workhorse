# ADR 0145: Fork from one verified checkpoint

- **Status:** Accepted
- **Date:** 2026-12-13
- **Extends:** [ADR 0005](0005-explicit-durable-checkpoints.md) and [ADR 0014](0014-dead-letter-redrive.md)
- **Related:** [ADR 0098](0098-check-the-input-of-a-checkpoint-on-replay.md), [ADR 0135](0135-generate-worker-ids-and-let-applications-name-workers.md), [ADR 0136](0136-charge-the-full-cost-of-a-named-budget-at-claim.md), [ADR 0137](0137-charge-a-named-budget-before-a-checkpoint-operation.md)

## Context

An operator repairs a handler after it saves a result and fails. Redrive must still start without
that result. A separate action can reuse the result when the operator verifies the input and
knows that the new handler can use it.

Checkpoint names identify results. Neither their names nor their save times show which operation
depended on another. A worker can save independent results concurrently. A child edge can also
disappear before the failed task. A later read cannot reconstruct that history.

## Decision

Accept one named checkpoint and no other saved checkpoint. Require the only retained attempt
to be the first attempt, with a matching worker, fence and failed outcome. Refuse a task that
lost ownership, suspended, had a child, was a child, had prerequisites or participated in a task
group. Record exclusions when the transitions occur. Do not infer eligibility for existing tasks
at migration. A downstream task that depends on the source stays attached to the source.

Refuse both ends of a child edge, including [named joins](0142-replay-named-child-joins-in-order.md).
Record the exclusion when the edge is inserted. It survives a join, a queue purge that removes
the other task, and delivery of a [child cancellation](0140-request-cancellation-on-selected-child-edges.md).
Check for an edge or pending delivery as well. A child can fail before the tick processes the
request. The fork must neither consume the request nor transfer it to a new task.

Require a fingerprint and an explicit confirmation from the preview. The operator must compare
the fingerprint with the expected input. The confirmation binds the source, name, fingerprint,
attempt, fence, worker ID, budget, cost, queue, task type and nullable handler version. It does
not authenticate the caller. Workhorse cannot prove that an operation
outside the database stopped or that the handler still supplies its input. ADR 0098 still applies:
if the handler omits its input, replay does not check it. Effects remain at least once.

Refuse a source that received a checkpoint permit or suspended for one. A charge can precede
an operation without a saved result. The budget balance alone cannot identify which task paid.
Record a barrier in the transaction that grants the permit, even if the caller loses the reply.
Never copy or refund a permit. A stored result on the target still needs no permit.

Keep the source route from [ADR 0139](0139-route-tasks-by-handler-version.md). Lock the task
for share and repeat the preview before insertion. Copy the exact version or leave the new task
unpinned. Build the ready route from the task type and version, not from the worker that saved
the checkpoint. Never copy a claim. SQL has no override argument. TypeScript rejects an override
with `TypeError`. The version does not prove that the new handler checks the same input.

Preserve the task budget and cost. Refuse an oversized task type with `unsupported_history`
before the burst check. This does not change the name size error that redrive returns. Check
the burst for a new fork, not for a replay. Keep the database error `P0001` for a cost above
the burst. Only a claim charges the target. Copy the checkpoint writer's ID to the checkpoint,
event and both lineage records. Never use the worker's display name as proof of ownership.
The new claim records its own [budget evidence](0138-explain-named-budget-waits-at-claim.md).

Create at most one fork per source. Refuse a fork of a fork. A redrive target has its own history
and can qualify independently. Keep the same audit record with each identity. This gives the
source a receipt and the target provenance without a retention hold. Do not change redrive or
write an event on the source. A redrive and a fork have separate request records. Both can run
for the same source, even with the same request ID. The limit applies to forks, not to all copies.

Only the TypeScript operator client exposes these methods. All SDKs have the SQL statements and
can execute the target. This first version adds no dashboard action or CLI command.
Unlike redrive, a fork has no dedicated log record, span or metric.
The target timeline identifies the copy. The dashboard has no filter for this new event type.
Checkpoint reads show the original writer. All seven SDKs require schema 134 because they share
the statement catalogue. The other six must also upgrade before they can mutate tasks, even
though only TypeScript exposes the operator methods.

## Consequences

The barrier writes use the caller's privileges. Even a 1.3.x caller can lose a group callback
or get SQLSTATE `42501` when migration 0135 commits. Check the
[grants for restricted callers](../upgrading.md#function-grants-for-restricted-callers) before migration.

The new protocol refuses an unreviewed schema for a new fork. Before a schema change enables
forks, check each new routing field, admission rule and durable record. Never transfer a live
permit. Superseding the guard requires a migration and tests for those rules.

Refuse every inbox reservation, unread signal and consumed delivery. A new task cannot replay
the receive without the delivery. Refuse each generation in a continuation chain. Cancellation
of the chain would not reach a copy. A fork target can later continue as new. Its fork record
stays with that target, not the successor.

Check the indexed rows in `task_signal_inbox` and `task_continuation` directly. A send and a
failure lock the same runtime row. Neither a send nor a continuation can add a row after failure.
Each task keeps its own rows until deletion, even after event pruning or deletion of another
generation. If a later migration removes these rows earlier, record the exclusion before removal.

The exclusion table adds writes for tasks that cannot fork. Retention removes each exclusion
with its task. A future design for several checkpoints needs explicit causal evidence, not a
sort order. See [checkpoint fork](../architecture/data-model.md#checkpoint-fork).
