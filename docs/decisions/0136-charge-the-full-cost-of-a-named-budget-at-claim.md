# ADR 0136: Charge the full cost of a named budget at claim

- **Status:** Accepted
- **Date:** 2026-12-12
- **Amends:** [ADR 0067](0067-add-named-budgets-that-span-queues.md)
- **Related:** [ADR 0109](0109-keep-a-function-suffix-when-a-body-change-stays-compatible.md),
  [ADR 0134](0134-let-a-handler-stop-refill-of-a-named-budget.md)

## Context

A provider limits the number of records that an account can send. A task can send several
records. If each start uses one token, workers on different queues can exceed the account limit.

## Decision

A request that names a budget can set `budgetCost` to an integer from 1 through 1,000,000.
The default is 1. A start consumes the full cost from the named rate bucket or it waits.
Each queue and key still counts one start. Each concurrency limit still counts one active task.
A missing budget adds no limit. A budget without a rate does not charge tokens.

Under the budget lock, a claim checks the candidates in priority, sequence and task ID order.
For each budget, the sum through a candidate must fit the available tokens. The number through
that candidate must fit the free concurrency slots. The claim charges only the tasks it starts.
It does not borrow tokens or reserve them across queues. Cooldown still delays refill from zero.

If a new task costs more than the configured burst, Workhorse refuses it. This check follows
the replay check. It also applies to a replacement and to a redrive. If a later change reduces
the burst below the cost, the claim skips that task without counting it against either limit.

The SDK omits a unit cost. PostgreSQL omits it from the fingerprint and treats a missing, null
or unit cost as equal on child replay. A different cost gives a conflict on `budget`.
The nullable `budget_cost` columns on `task` and `task_runtime` use null for one token.
Migration 0120 adds the columns and checks new writes. Migration 0121 validates the checks
without an exclusive table lock. The SDK requires schema 120 so an older schema cannot ignore a cost.

### Refusal when the cost exceeds the burst

Only PostgreSQL knows the current burst when it checks new work. A local check could reject an
exact replay after a policy change. PostgreSQL checks replay first. For new work above the burst,
it raises SQLSTATE `P0001` with the message `budgetCost exceeds the configured budget burst`.
Other errors also use `P0001`. Do not identify this refusal by the code alone.

Keep the existing database error path. This refusal depends on a policy, not on a malformed cost
or an idempotency conflict. It adds no protocol code or SDK exception. The driver or its SDK
wrapper reports the error. [SDK differences](../parity.md#named-budget-costs) lists these errors.

Redrive copies the budget name and cost. A dry run and execution check each source on the page
for a request conflict first. For a new copy, they check the task type before the current burst.
An unchanged retained request skips both checks. A cost above the burst gives the same database
error as enqueue, not a task type error. A dry run writes nothing. Execution rolls back the page
on refusal. Neither check reserves tokens. The claim still charges the cost.

## Consequences

If a key has room but the budget cannot pay the cost of one task, that task waits.
Later tasks for that budget wait for the rest of the claim, even on other keys.
None of these tasks uses a key slot or a key token. A task with no budget or a different
budget can use that key. An earlier candidate in claim order can take the last slot in the key
ranking even if it later fails the cumulative budget test. In that case, the claim skips the
lower-ranked task without delaying its budget.

When a queue limits keys and a task needs more tokens than the balance, the claim checks
the candidates in order. It checks at most 100 candidates per round. It then checks the
total cost and the number of tasks for each budget. A task can fit alone but exceed one
of these limits with earlier tasks. Its key slot can stay unused for that round. A later
round can use the slot. Only starts consume tokens.

The 100 candidates can all exceed the burst. Raise the burst or cancel those tasks to let the
queue proceed. Other queues can consume each refill before an expensive task can start.
Use separate budgets when those queues must make independent progress.

`budget_status_v1` keeps its unit test for saturation. `budget_status_v2` and health also count
ready tasks that need more tokens and tasks that exceed the burst. These counts describe a
sample of at most 101 rows, not the next task. The next eligible time still refers to one token.
