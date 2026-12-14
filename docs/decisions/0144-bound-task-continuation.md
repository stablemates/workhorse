# ADR 0144: Bound the history of a task with an explicit continuation

- **Status:** Accepted
- **Date:** 2026-12-13
- **Related decisions:** ADR 0135, ADR 0136, ADR 0137, ADR 0139, ADR 0140, ADR 0142 and ADR 0143

## Context

A handler reads a large report in pages. Each wait starts the handler from the first line.
If the handler keeps a checkpoint for each page, the next replay needs more history. If it
enqueues another task before it returns, a crash can start the next page twice.

## Decision

Only an explicit call from the owner of a full-tier task starts a new generation. One fenced
transaction completes the source and inserts the successor. The call takes one JSON value.
It cannot change the queue, task type, effective policy or deadline. It copies no history.
The successor starts a new attempt budget. Use an absolute deadline to limit the whole run.
Each lineage has at most 100 transitions. Each task owns only its own receipt. Deleting a task
must not delete or retain another generation. A redrive starts a separate task, not another
generation. It inherits neither the continuation limit count nor a run cancellation request.

Bind the receipt to the generated worker ID, not the display name. Keep the named budget and
cost on the task and its runtime row. Check the burst for new work, not for a replay of the
receipt. The next claim must pay the full cost again. A checkpoint permit pays for one operation
on the source. Do not copy a grant, saved value or suspension record to the successor.
Continuation ends the handler. Refuse it during a permit decision or operation and after a
stored permit failure. Do not wait for the operation: its own callback can make the call.

In Rust, keep the permit gate until the continuation statement finishes, even if the caller
drops the future. The worker must see a confirmed continuation before it settles the handler.
If the outcome is unknown, stop permit admission. A callback could otherwise run after the
source succeeds and lose its checkpoint. A known refusal releases the gate normally.

Each generation is a task, not another attempt or an alias for the root. Keep the existing
terminal states, result reads, statistics and cancellation by task ID. The source succeeds with
JSON null. Record the link separately. A caller that wants to stop the whole run must request
cancellation of the continuation. A task with another obligation, such as a child join or a
group callback, cannot continue. Do not redirect that obligation or count the successor twice.

Refuse both ends of each retained child link, including a completed join. A purge can remove
the link and queue cancellation for the child in one transaction. After locking the runtime
row, check the links and queued requests in one statement at read committed isolation. Do not
lock the delivery row. A queued request gives `unsupported`, not an effective cancellation.
If the handler lets the error escape, normal failure and retry rules apply. A terminal outcome
can win before delivery. After delivery requests cancellation, the fence gives `stale`.

Keep the exact task type and handler version, including no version. A continuation cannot select
a different version. Keep workers for the required version until the chain finishes, or cancel
the chain. Without a match the successor stays ready.

Use the same handler exit rule as a durable wait. A successful continuation has already settled
the task, so its log record and span report success, not suspension. Do not emit a client enqueue
span for a server insert. Keep the version 1 dashboard filter unchanged. Event search and the
task timeline show the new event without a change to the filter in each client.
The [SDK differences](../parity.md#continuation) are deliberate.

## Consequences

Callers that need one task ID, a final result on that ID, or previous checkpoints must use the
same task. Applications must make external effects safe to repeat. A receipt answers a retry only
while the source exists. A missing receipt does not authorize a new enqueue. See the
[lifecycle reference](../architecture/lifecycle.md#bounded-continuation) for the restrictions.

## Signal inbox

Lock the source runtime row with `FOR UPDATE`, as a send does. In a new statement at read
committed isolation, check every mailbox for unassigned signals (`sent_at IS NOT NULL AND
receive_id IS NULL`). If a send commits first, an unassigned signal gives `unsupported`. Use the
same refusal as for other obligations. Receive the expected signals before continuing. A retry
alone does not receive them. A task that waits for a signal has no active lease. An assigned
signal does not block continuation. Keep the signal, receive ID and send key on the source only.

If continuation commits first, a send to the source gives `stale`, even for a key that the
source already accepted. Do not retry the send on the successor. Its keys are independent,
so the same send can succeed again. Make the effect safe to repeat.
