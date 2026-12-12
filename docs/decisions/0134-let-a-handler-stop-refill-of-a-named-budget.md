# ADR 0134: Let a handler stop refill of a named budget

- **Status:** Accepted
- **Date:** 2026-12-12
- **Amends:** [ADR 0067](0067-add-named-budgets-that-span-queues.md)
- **Related:** [ADR 0111](0111-define-one-retry-delay-override-range.md)

## Context

A provider tells one handler to wait before it uses an account again. A retry delay affects only
that task. Other workers can still start tasks for the same account, even on other queues.

## Decision

A full-tier handler can call `cooldown` for any named budget. The account can differ from the one
the task named at enqueue. The delay is 1 through 86,400,000 ms. Native durations round to the
nearest millisecond, half up, before the range check. For `cooldown`, Ruby keeps `Integer`,
`Rational` and `BigDecimal` seconds exact until rounding. For a `Float`, multiplication by 1,000
can lose precision before rounding.

At read committed, PostgreSQL takes the budget lock before the runtime row lock. It locks the
bucket if it exists. It then reads the clock and checks the lease, fence, cancellation, deadline
and execution timeout. A stale claim cannot change the budget. If the budget has no rate or does
not exist, the call returns no deadline.

PostgreSQL empties the bucket. It sets `refilled_at` to the later of its previous value and the
database time plus the delay. It returns that instant. This keeps the refill rule of ADR 0067,
including its behavior when the clock moves back. A separate pause flag would need another check
in every claim path and a rule for the balance at resume.

## Consequences

Existing workers respect the cooldown without a change to admission. Active tasks continue.
Refill starts at zero at the deadline. The first token takes one more token interval. A rate
change keeps the deadline. Removal and restoration of the rate, or deletion and recreation of
the budget, starts a full bucket. The call does not retry a task or send a request.

Status reports the effective end of the hold on an empty bucket, not a history of calls. A clock
change can also put the refill time of an empty bucket in the future.
