# ADR 0143: Replay signal inbox deliveries by receive ID

- **Status:** Accepted
- **Date:** 2026-12-13
- **Related:** [ADR 0139](0139-route-tasks-by-handler-version.md),
  [ADR 0140](0140-request-cancellation-on-selected-child-edges.md) and
  [ADR 0142](0142-replay-named-child-joins-in-order.md)

## Context

A service can send two changes to an order before a worker claims the task. A legacy signal
needs an open wait. If a retry takes the next change instead of the first change, the handler
can repeat an operation with different input. A sender also needs to retry after a lost reply
without adding the same change twice.

## Decision

Keep legacy signals and human decisions separate. Add an opt-in mailbox on a full-tier task.
Use a dedicated handler version on a direct enqueue or a named child request. The child does
not inherit the parent version. Register the version only on workers that can replay the
mailbox. The service checks the sender's authority and supplies the expected version and the
actor from trusted data. The version is a routing check, not a credential.

Both calls require PostgreSQL read committed isolation. Lock the full-tier runtime row for
update, then the task row for key share. Check the immutable task version and the runtime route.
Read the mailbox in a separate statement after the lock, so it includes a send that committed
while the caller waited. Do not lock a pending child cancellation. A send in the caller's
transaction has no independent commit. Rollback removes the receipt, event, assignment and
wake. Keep the transaction short. It can block a claim, heartbeat or completion. Child
cancellation delivery skips a locked runtime and tries again on a later tick.

### Send

1. A missing task gives `not_found`. A terminal task, an expired deadline, a fast task, a
   missing or different version, a different route or a legacy wait with that name gives
   `stale`. Compare versions exactly, before the key lookup. A caller on another route must
   not discover receipts or wake the task. A receipt must not imply that a task past its
   deadline can still receive a signal.
2. Scope each key to the task and mailbox. Store its digest. A retained key with equal JSONB
   payload and actor gives `duplicate`. A change to either gives `conflict`. While a task
   with a cancellation request is still live, keep this answer for a retry of an earlier
   send, but refuse a new key with `stale`. A request queued on a selected child edge takes
   effect on the child only at delivery. Parent cancellation and purge use the same rule.
3. Accept a new signal into a matching reservation or append it. Only a reservation for the
   current scheduled receive and attempt can wake the task. Restore the task deadline and
   keep its route. A send to a parent that waits for a child does not complete the join.
   A wait that ends by cancellation or deadline cannot wake again.

### Receive and replay

Require the active worker, its fence and a live lease. A stale owner cannot assign a row.
A repeated declaration from the owner of a pending receive gives `already_waiting` for the
same mailbox. With a valid lease, an unversioned task, a legacy signal name or a change of
mailbox for a stored ID gives `conflict`. An uncaught receive conflict fails the task without
a retry. It is not a lost lease. The first accepted wait, receive or inbox send selects the
mode of that name for the task. Keep the existing `already_waiting` reply and retry policy
for a legacy wait on a mailbox. Old workers already understand that reply.

Use a stable receive ID across attempts, unique within the task. Replay its assignment.
For a new ID, take the first unread signal in that mailbox in position order. Under the
runtime lock, unread rows have `sent_at IS NOT NULL AND receive_id IS NULL`. If there is no
such row, reserve one slot and suspend the task. Keep the worker, attempt and fence for
deadline and cancellation history. A current checkpoint permit keeps precedence. A receive
ID is not a timer name or a join position. It does not change the ordered child replay rules.

## Consequences

- Limit the task to 1,000 rows across all mailboxes, including the pending slot and assigned
  rows. Limit each JSONB payload to 65,536 bytes of PostgreSQL text. A full inbox can still
  fill a reservation or replay an assignment. New rows give `limit_exceeded`. Removing an
  assigned row early would lose both replay and duplicate detection. Delete the rows with
  the task. Do not copy them on redrive.
- Record `signal_waiting` for suspension, `signal_received` for acceptance and
  `signal_replayed` for replay. Assignment of a buffered signal changes only its row.
  A refusal adds no event. The common SDK log omits mode and version. A `stale` result does
  not distinguish a wrong route from a finished task. Health counts pending receives.
  The dashboard shows only legacy waits as actionable signals. It shows an inbox wait as
  scheduled. Do not expose the receive ID as a timer or a legacy wait. Even if the dashboard
  offers **Run now**, the database refuses it with `waiting`.
- Record a delivery against the current attempt only if it has started. A child join clears the
  start time. Keep the attempt number on the runtime row when a versioned parent blocks on a child.
  Compare it with the current attempt after release. A retry can leave an unjoined child from
  a previous attempt, and retention can remove the events. Neither proves which attempt is open.
  Leave the attempt null until the next claim for a child wait that predates migration 0133.
- Keep the SDK conventions for errors, timeout types and validation order in
  [Signal inbox differences](../parity.md#signal-inbox-differences). Do not infer a handler
  version in an adapter. Use names without surrounding whitespace across languages.
- Migration 0133 adds a table with a foreign key to `task`. This can briefly block writes.
  Adding the nullable column takes an `ACCESS EXCLUSIVE` lock on `task_runtime` until the step commits.
  It does not rewrite the rows.
  Require schema 132 for all mutations by the new SDKs, including those that do not use a
  mailbox, so a worker does not discover a missing function after claim. SQL protocol 5
  stays compatible. Repeat the [grants](../upgrading.md) for restricted roles, including
  legacy workers, cancellation, health and dashboard readers, before resuming traffic.
