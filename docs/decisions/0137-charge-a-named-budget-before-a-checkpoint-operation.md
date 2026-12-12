# ADR 0137: Charge a named budget before a checkpoint operation

- **Status:** Accepted
- **Date:** 2026-12-12
- **Amends:** [ADR 0005](0005-explicit-durable-checkpoints.md), [ADR 0030](0030-distinguish-suspensions-gates-and-child-joins.md), [ADR 0067](0067-add-named-budgets-that-span-queues.md)
- **Related:** [ADR 0006](0006-named-durable-timer-waits.md), [ADR 0098](0098-check-the-input-of-a-checkpoint-on-replay.md), [ADR 0134](0134-let-a-handler-stop-refill-of-a-named-budget.md)

## Context

One task can call a provider several times. A rate limit on task starts cannot count those calls. A checkpoint can also return a stored value without a call.

## Decision

A permit lets a worker start one checkpoint operation. A full-tier handler outside a batch can specify a permit on a checkpoint:

```ts
await ctx.checkpoint("translate", translate, {
  input: text,
  permit: { budget: "provider", cost: 2 },
});
```

The cost is an integer from 1 through 1,000,000. The default is 1. Kotlin suspend calls keep their entry order even when neither call uses a permit. Otherwise, ordinary checkpoints keep their current behavior except when they share a call with a permitted checkpoint or the worker knows that a permit decision or permitted save was stale.

PostgreSQL checks ownership and reads the checkpoint before it checks the permit budget. A stored value costs nothing. Only the input determines the fingerprint. On a miss, a request for the task's own budget gives a conflict. An absent budget, a budget without a rate or a burst below the cost gives a configuration error.

If a permit error escapes the handler, the worker checks the cause even when another error wraps it. For a configuration error, it sends SQL `NULL` instead of a custom retry delay. For a conflict with the task's own budget, it sends `-1` to stop retries.

The worker must confirm that PostgreSQL committed the full charge before it starts the operation. A permit does not use `max_active`. When valid calls for one name overlap in one activation, the first call chooses the permit or none. Other calls with compatible inputs share its outcome, even with different valid permit options.

On one thread or event loop, calls register in the order they enter the checkpoint method. A Kotlin suspend call enters before dispatch to a virtual thread. A direct call through `ctx.java` has no defined order relative to a suspend call. In Rust, the first poll counts, not the creation of the future. Async Python computes fingerprints on bridge threads without changing registration order. Concurrent calls on separate threads can register in either order.

If ownership is stale or the commit result is unknown, the worker stops permit requests for this activation. It does not repeat the request or start the operation. The worker can stop permit requests on any decision error. Only a known rollback allows a bounded retry of the request.

A stale permit decision or stale permitted save stops every new checkpoint operation under that fence, even an ordinary one. Catching the error does not restore ownership. This rule does not change how an SDK handles a stale save on an ordinary checkpoint alone. A stored value or a save that already committed can still be visible if the worker learns of the stale fence at the same time.

An unknown commit result alone does not block unrelated ordinary checkpoints, cancel a running operation or hide its confirmed save from the initiating caller. When the worker stops permit requests, a caller that joined a pending call stops waiting promptly if either call uses a permit. In Rust this applies to all callers that wait for the same operation once any caller uses a permit.

The usual lifecycle rules and caller cancellation still apply. A handler must wait for every checkpoint before it returns. Workhorse does not support detached callbacks. See [SDK differences](../parity.md#checkpoint-permits).

On every handler exit, the worker waits for the pending decision. A stored decision failure prevents normal completion even if the handler caught the error. The worker keeps a handler error or a suspension signal that escapes the handler instead. A propagated signal does not cause a `workhorse.handler.signal_swallowed` warning. The usual lifecycle rules take precedence. The worker uses fenced settlement and checks ownership if PostgreSQL refuses the write.

Permitted operations can run in parallel. A permitted callback must not call any checkpoint, suspension or child method of the handler context, and must not wait for another checkpoint call in the same activation. Unsupported dependency cycles can wait indefinitely without cancellation or a timeout.

If tokens are insufficient, the worker lets other permitted operations finish their saves. It continues heartbeats without a new time limit. Then PostgreSQL can grant the request or schedule a durable suspension. A suspension releases the lease and pauses the execution timeout. The deadline still applies. The worker releases its slot.

After promotion, a new claim must pass normal admission. The handler restarts in the same attempt and checks the permit again. Workhorse adds a random delay to the refill estimate and limits the scheduled delay to one hour. A suspension is not a timer record or a reservation. Workhorse promises no order across queues.

## Consequences

Workhorse stores the result, not the permission. It never refunds a charge. A crash before the save can cause another charge and another call. Unrelated ordinary operations can lose their saves on suspension. Use the task ID and checkpoint name as a stable idempotency key at the provider. A permit does not make an external effect occur exactly once.
