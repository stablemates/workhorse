# ADR 0140: Request cancellation on selected child edges

- **Status:** Accepted
- **Date:** 2026-12-12
- **Issue:** SM-890
- **Related:** [ADR 0036](0036-database-owned-slow-maintenance-orchestration.md),
  [ADR 0124](0124-keep-the-lock-order-cases-that-end-one-transaction-with-a-deadlock.md)

## Context

An operator cancels an order. A signal can still release a task several levels below the order.
Some children must stop, but others must finish work that another task needs. Canceling a whole
tree in one transaction would hold locks at every level. It would also reverse the lock order
of a child outcome that resolves a dependency of its parent.

## Decision

The caller selects each link when it creates the child. The default is to leave the child
running. This applies to existing edges, single children and each child in either set mode.
The SDKs use their native option types and errors as described in [SDK parity](../parity.md).
They send `cancelWithParent: true` only for a selected child. PostgreSQL stores the policy on
the edge and compares the request fingerprint on replay. Changing the policy is a conflict.
The parent runtime lock and fence check exclude a create after cancellation wins.

An explicit cancellation of a task or group uses the `CancellationRequested` outcome.
In the same transaction, queue a request for each selected, unjoined edge with a live child.
Carry the requester and reason. If a purge deletes the parent instead, use the deleted edge to
queue the request with reason `queue purge` and no requester. A purge can also remove a child.
No foreign key ties a pending request to history. A tick can discard the request after deletion.
Retention still protects a parent with live children. Keep completed outcomes and joined history.

Do not follow ordinary dependency edges. A child outcome still resolves its dependents under
their own policies. Neither a rejected `all_success` join nor a deadline requests cancellation
of other children. A group does not gain members. A child retry keeps its edge.
The policy does not change the [budget cost](0136-charge-the-full-cost-of-a-named-budget-at-claim.md)
of a child. Replay checks both the normalized cost and the policy.
The [handler version](0139-route-tasks-by-handler-version.md) of a parent stays on the parent.
A child cannot inherit it. As amended by [ADR 0142](0142-replay-named-child-joins-in-order.md),
only a named join member can set its own version. Delivery needs no matching version.
Delivery does not claim a task or charge its budget.

Selection uses the policy and `joined_at` of each edge, not the number of joins on the parent.
Joining a result must not change the policy or remove the request history. A wake-up must
check the current runtime and fence. It cannot revive a terminal task or admit a new write
from an owner with a cancellation request. A wake-up can win before delivery.

### Lock order

1. A child settlement locks its runtime before dependency resolution locks a blocked parent.
2. A parent cancellation holds its own runtime lock. The trigger reads edges and child runtimes
   without locking them. It inserts pending rows in child ID order. It never calls `cancel_v1`
   on the children. A duplicate insert can wait for the tick that removes the same pending row.
   Rollback removes new requests too.
3. Workers commit that transaction before delivery. After recovery, `tick_v1` locks pending rows
   in queue time and child ID order. For each request it locks the child runtime. Both reads use
   `FOR UPDATE SKIP LOCKED`. The tick never waits for the child runtime while holding a parent.
   The ordinary outcome trigger can still lock other dependents in the existing order. Set a
   lock timeout of 50 ms inside delivery so a busy dependent cannot stop the tick indefinitely.
   Delivery does not take the budget advisory lock that a checkpoint permit needs. If a permit
   suspension holds the runtime lock, delivery skips the child. A later tick cancels the scheduled
   child and records the worker ID and fence of the suspended attempt. If delivery wins, the
   active owner's next permit request is stale.
4. The tick calls `cancel_v1` and removes the request in the same transaction. One pending row
   per child and the first accepted cancellation request make retries safe. A child outcome can
   queue the next level, but the delivery scan does not visit those new rows.

Limit the scan to the recovery limit, between 1 and 32. Move a busy child to the end. A lock
timeout on a dependent also means the request must wait. Neither case fails the tick. Leave
a due deadline for recovery. Discard a request if the runtime no longer exists.

Isolate each other delivery error and move the request to the end. Mark the maintenance run
as failed. Store the first delivery error in `deliveryError` in the recovery phase of that run.
Do not put it in the `error` column that `tick_v1` returns. The SDKs use that column to decide
whether to record recovery metrics. A failed `cancel_v1` call cannot undo another delivery.
If the scan or a queue update fails, the delivery batch rolls back, but lease recovery stands.
Keep the two tick phases and their counts. Do not add SDK log records for
database delivery.

## Consequences

Propagation needs ticks. It does not prevent dispatch, a signal, or completion before delivery.
The first terminal outcome stands. After delivery, an active task keeps its lease but cannot
complete, create children or write checkpoints. Acknowledgment or lease recovery ends it.
This does not undo external effects. A task that must not perform an effect after an order ends
needs an application check at the effect.

Migration 0130 raises the schema floor to 129. An older database could accept the request and
ignore the option. Update workers before enabling the option on new parents.
