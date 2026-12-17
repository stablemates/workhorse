# ADR 0147: Keep durable operations with the task

- **Status:** Accepted
- **Date:** 2026-12-17
- **Related decisions:** ADR 0137, ADR 0139, ADR 0143, ADR 0144 and ADR 0145

## Context

A handler can lose its lease after a provider accepts a reservation but before the handler saves
the result. A task retry cannot tell whether to repeat or reverse the reservation. A caller can
also lose the reply to a request to change the reservation. Neither a progress value nor an event
proves that the handler accepted that request.

## Decision

For Workhorse 1.5, keep the following records in PostgreSQL. Require the full tier and a matching
handler version for replay. Require read committed isolation for the new writes.

- Count checkpoint starts before the operation. A timer releases the lease between starts. Do not
  combine retries with checkpoint permits. A permit pays for one start, not a series of starts.
- Register compensation before the operation, not after the checkpoint write. A failed or canceled
  outcome makes cleanup due in the same transaction. A later tick enqueues cleanup independently.
  A problem with the destination must not prevent the source from finishing.
- Publish explicit state for each claim. Deliver updates through a private mailbox, not through a
  name that an application can use. Commit the decision, result and any state change together.
  Keep the receipt with the task even when the state is no longer available to readers.

Allow an operator to terminate a full-tier task with or without a handler version. Close the
attempt under the runtime lock. Keep the first cancellation request and a separate termination
record. Ordinary cancellation stays cooperative for active work.

## Consequences

Migration 0144 raises the SDK floor to schema 143 without changing SQL protocol 5. A successor
does not inherit these records. A pending cleanup request can outlive its source. Do not use
purge to request cleanup. Termination cannot stop a process, and compensation cannot guarantee
that an external effect occurs or that a provider reverses it. Use separate idempotency keys for
the operation and its reversal.

See [checkpoint retries](../architecture/lifecycle.md#checkpoint-retries),
[compensation](../architecture/lifecycle.md#compensation),
[task updates](../architecture/lifecycle.md#published-state-and-task-updates) and
[termination](../architecture/lifecycle.md#termination).
