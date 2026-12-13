# ADR 0138: Explain named budget waits at claim

- **Status:** Accepted
- **Date:** 2026-12-12
- **Related:** [ADR 0136](0136-charge-the-full-cost-of-a-named-budget-at-claim.md)

## Context

A task can cost four tokens. The time for one token does not tell an operator when the bucket
can cover all four. The current balance also cannot explain a past claim.

## Decision

Keep `nextEligibleAt` in budget status and health as the time for one token. For a ready task,
**Claim budget** estimates refill for its full cost in `claimBudget.current.tokensReadyAt`.
Earlier tasks can consume the tokens. The estimate does not reserve them or predict a start.

Add `details.claim_budget` only to the existing `claimed` event for a task that names a budget.
Record the budget and cost at claim time and the duration of the last ready interval.
Report a token shortage only for a positive overlap between that interval and the last refill
period that the stored balance can establish. See [Claim budget](../architecture/dashboard.md#claim-budget).

## Consequences

The overlap gives a lower bound, not a count of refused claims or a cause for the entire wait.
This change adds no writes per poll, logs or metrics. Workhorse does not reconstruct older events
from current settings or gaps between claims.
