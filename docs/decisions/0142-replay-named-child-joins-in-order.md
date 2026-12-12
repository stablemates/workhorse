# ADR 0142: Replay named child joins in order

- **Status:** Accepted
- **Date:** 2026-12-13
- **Amends:** [ADR 0030](0030-distinguish-suspensions-gates-and-child-joins.md),
  [ADR 0139](0139-route-tasks-by-handler-version.md) and
  [ADR 0140](0140-request-cancellation-on-selected-child-edges.md)
- **Related:** [ADR 0109](0109-keep-a-function-suffix-when-a-body-change-stays-compatible.md),
  [ADR 0136](0136-charge-the-full-cost-of-a-named-budget-at-claim.md) and
  [ADR 0137](0137-charge-a-named-budget-before-a-checkpoint-operation.md)

## Context

A handler can need a result before it can choose the next children. If a worker treats an unknown
child name as the next call, a rename after a release can repeat an external operation. An old
worker can also finish a parent before it reaches the new calls.

## Decision

Use new handler methods and `create_child_v3` and `create_children_v3`. Require an immutable
handler version on the full-tier parent. At claim, check that the worker registered that version.
At the join, check the worker, the fence and the lease. Then compare the stored route with the
parent task type and version. Do not read the worker registration again.
A parent without a version gets `conflict`.
The join writes no task, edge, event or replay marker. Keep the existing terminal child conflict
error in each SDK. The worker records the failure through the usual settlement path.

Only a named member can specify its own `handlerVersion`. Use the same 1 through 256 UTF-8 byte
limit as a direct enqueue. Pass the request to `enqueue_many_v2`. Include the version in the
fingerprint only when present. Do not infer it from the parent, task type or accepted contract.
Adding, removing or changing it conflicts. Keep the request version during a contract rebuild.

Keep the earlier methods and their single join. Never convert a stored call to a named join.
The old SQL functions refuse named edges before they select a single child or interpret a set.
The single-child wrappers refuse a named edge before they call the function that checks the lease.
A stale caller can get `conflict` but cannot change the parent. Keep
the earlier checks for an unnamed parent. The new functions refuse an unnamed edge. Neither
direction needs a data conversion. Migration 0098 keeps
`limit_exceeded` for a second unnamed set in the same activation. With a named join, a different
shape under the same name is always a `conflict`.

PostgreSQL locks the active parent. It compares the join name at the next position, the call kind,
the mode and the full request for each child. As in earlier calls, a missing, null or unit budget
cost has the same identity. A different cost conflicts, even when the contract has changed.
Every activation must read all earlier joins in order
before it can append a join. Only a successful read records the current fence. An immediate repeat
can read the same join again. Concurrent identical calls share a result in the SDK. A different
call in flight conflicts. Use a set for parallel work.

Keep the primary key of `task_child`. For each named child, store the child UUID as `child_name`.
Keep the complete join name, position and user child name in separate columns on the same row.
Insert this row and its dependency with the child in one transaction. The function checks for
duplicate member names and compares all stored members under the parent lock before it can
append a join. Keep this check in the function instead of building a second index on all child
history. A direct write to the table would bypass this check. This keeps the same holds,
purge rules, cancellation behavior, counters and wake-up path. No name needs a separator or a
shorter limit. A reader that selects `child_name` directly sees the UUID. Current lineage reads
show both names. Task events include the join name. Worker log records keep their existing fields
so that log consumers can use the same format for old and new workers. Two records can show the
same child name. Use the task ID to read the events when the join name matters.

## Consequences

Each join needs at least one child. A parent can own at most 100 children across at most 100 joins.
This preserves the direct lineage read bound. Check the result size of each join separately.
Look up the accepted contract by join and child name, not by child name alone. A later join can
reuse a name with a different request and contract. The dashboard shows the join name and the
member name as JSON text, for example `["estimate", "calculate"]`.

Apply the cancellation policy of ADR 0140 to each named member. Omit `cancelWithParent` when
it is false. Changing the policy conflicts on replay. The existing trigger stores the policy on
the edge. Only a live child on a selected, unjoined edge gets a request. A tick can deliver it
after the child starts. Neither a failed join nor a deadline requests cancellation. The exception
to ADR 0140 is that a named child can set its own handler version. Delivery needs no version.
