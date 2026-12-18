# Demo feature coverage

The demo turns the supported task lifecycle into seventeen discoverable feature families. Each family
owns exactly three idempotently seeded one-off scenarios and one namespaced recurring definition. This
keeps the dashboard populated with useful contrasts without pretending that every infrastructure
capability is a task outcome.

| Feature family           | Task type                  | Three startup scenarios                                                     | Recurring variation                                     |
| ------------------------ | -------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------- |
| Ingress and routing      | `demo.ingress-routing`     | immediate tagged work, future delivery, idempotent acceptance               | success, retry/recovery, or terminal failure            |
| Retry policies           | `demo.retry-policy`        | fixed recovery, exponential recovery, jitter exhaustion                     | success, recovery, or exhausted retry budget            |
| Durable checkpoints      | `demo.durable-checkpoint`  | single artifact, replay after retry, three-stage work                       | one to three checkpoints plus mixed outcomes            |
| Durable waits            | `demo.durable-wait`        | short durable timer, absolute-target embargo, wait then retry               | different wait durations plus mixed outcomes            |
| Progress                 | `demo.progress-reporting`  | successful progress, progress through retry, progress before failure        | latest progress ending in success, recovery, or failure |
| Timing controls          | `demo.timing-control`      | expired deadline, execution timeout, completion within both budgets         | varied execution duration and outcome                   |
| Cancellation             | `demo.cancellation`        | ready cancellation, scheduled cancellation, cooperative active cancellation | success, cooperative cancellation, or failure           |
| Dead letters and redrive | `demo.dead-letter-redrive` | terminal failure, successful redrive, idempotent redrive replay             | success, retry/recovery, or terminal failure            |
| Task dependencies        | `demo.task-dependency`     | single prerequisite release, two-prerequisite fan-in, cancel on failure     | a fresh prerequisite-to-dependent chain per occurrence  |
| Child workflows          | `demo.child-workflow`      | one awaited child, three-child fan-out join, child retry before join        | one to three children joined by name                    |
| Signals                  | `demo.signal-wait`         | companion-task delivery, operator delivery, expiring unanswered             | delivered, operator-answerable, or expiring             |
| Human decisions          | `demo.human-decision`      | refund approval, publication sign-off, expiring review                      | operator-answerable or expiring decisions               |
| Keyed debounce           | `demo.keyed-debounce`      | trailing-window replacement, preserved run time, collapsed burst            | a driver returning both keyed dispositions as a result  |
| Keyed throttle           | `demo.keyed-throttle`      | repeat coalesced, batch burst coalesced, independent per-key lanes          | a driver returning the burst's dispositions as a result |
| Priority lanes           | `demo.priority-lane`       | expedited, standard, and bulk `enqueueMany` backfill                        | a driver enqueueing one trio across three priorities    |
| Batch handlers           | `demo.batch-digest`        | grouped digest, partial batch after linger, independent member failure      | one member joining whatever batch is forming            |
| Payload contracts        | `demo.contract-check`      | accepted under `v1`, result rejected at completion, payload rejection probe | accepted under `v1`                                     |

The seventeen definitions are staggered across a seventeen-minute cycle, one family per minute. Their
stable task identity selects a stable variant for that occurrence, so retries preserve one scenario
while later occurrences rotate through different results. Schedule occurrence deduplication still
guarantees one accepted task per definition and second.

## Named budgets

Four examples run separately from the seventeen families. The primary workspace seeds them once
and repeats them through the `budget-examples` schedule every five minutes. The TypeScript worker
runs the handlers in `typescript/demo/src/budget-examples.ts` without external requests.

| Tag                 | Budget            | What to check                                                                                                |
| ------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `claim-spacing`     | `catalog-pages`   | Compare **Claimed** for three `demo.spaced-catalog-page` tasks. Each claim uses the only token.              |
| `weighted-cost`     | `contact-imports` | Each `demo.weighted-import` claim needs its full cost of two or four tokens.                                 |
| `shared-cooldown`   | `provider-429`    | A simulated 429 in `demo.provider-429` holds `demo.provider-follow-up` tasks on `demo` and `report-exports`. |
| `checkpoint-permit` | `inventory-calls` | `demo.paginated-inventory` waits for permits between pages and reuses saved pages on the same attempt.       |

For `claim-spacing`, select tasks with the same `run` in **Input**. In **Task history**, expand
**Budget details** to see a burst of one token and a refill rate of one token every 15 seconds.
The third task can spend about 30 seconds ready. The last refill can confirm that the budget
lacked tokens for at least 15 seconds of that wait. The timeline shows the wait before **Claimed**
and execution time before **Succeeded**.

In **All tasks**, select `budget-demo` in **Any tag**. See the
[demo instructions](../typescript/demo/README.md#inspect-the-four-budget-examples) for the results
and events to check. The short durable timer in `demo.durable-wait` does not change a budget.

## Workflow examples

The primary workspace adds fourteen root tasks separately from the seventeen families and the four budget examples.
In **All tasks**, select a **Task type** to find seeded and scheduled tasks. For orders, check `scenario` in **Input** for `order` or `declined-order`.
The [workflow checklist](../typescript/demo/WORKFLOWS.md#check-each-feature) gives the inputs, CLI commands and limits for each example.

- [x] [Order](https://demo.workhorse.run/production/tasks?type=demo.workflow.order): check that only payment retries. If payment fails twice, check `release-stock` on the parent.
- [x] [Customs](https://demo.workhorse.run/production/tasks?type=demo.workflow.customs): check the deadline and the result after clearance or timeout.
      From the [shipment](https://demo.workhorse.run/production/tasks?type=demo.workflow.shipment), expand each child in **Execution tree**.
- [x] [Delivery](https://demo.workhorse.run/production/tasks?type=demo.workflow.delivery): compare the two quotes and the next named join for the booking. Check `registeredVersion` in the result.
      The [hourly starter](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-delivery) returns the delivery ID. The test checks that only a matching worker resumes each task.
- [x] [Payment](https://demo.workhorse.run/production/tasks?type=demo.workflow.payment): check the `authorized` and `settled` signal boundaries. The test also checks early and duplicate deliveries.
- [x] [Payment inbox](https://demo.workhorse.run/production/tasks?type=demo.workflow.payment-inbox): compare `not_waiting` with two accepted early sends and a duplicate key in `early-signals`.
      Check the order of `updates` after the first receive replays. The [inbox starter](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-payment-inbox) returns the task ID.
- [x] [Pipeline](https://demo.workhorse.run/production/tasks?type=demo.workflow.pipeline): inspect the `snapshot` and `render` checkpoints after publication fails.
- [x] [Canceled order](https://demo.workhorse.run/production/tasks?type=demo.workflow.canceled-order): check that the receipt succeeds and the parent stays canceled.
- [x] [Canceled delivery](https://demo.workhorse.run/production/tasks?type=demo.workflow.canceled-delivery): compare the receipt with the [shipping label](https://demo.workhorse.run/production/tasks?type=demo.workflow.label).
      Only the label opts into cancellation. A tick delivers the request. The label can finish first.
- [x] [Onboarding](https://demo.workhorse.run/production/tasks?type=demo.workflow.onboarding): inspect the human decision and the answer from **Approve**.

The Workhorse 1.5 preview adds four examples:

- [x] [Checkpoint retry](https://demo.workhorse.run/production/tasks?type=demo.workflow.checkpoint-retry): check that the quote succeeds after a timer on attempt 1.
      The [quote starter](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-checkpoint-retry) returns the task ID.
- [x] [Compensation](https://demo.workhorse.run/production/tasks?type=demo.workflow.compensation): match the failed reservation to its independent [release](https://demo.workhorse.run/production/tasks?type=demo.workflow.release-reservation) by `sourceTaskId`.
      The [reservation starter](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-compensation) returns the source ID.
- [x] [Task update](https://demo.workhorse.run/production/tasks?type=demo.workflow.task-update): compare the applied receipt with the saved quantity and revision.
      The [update starter](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-task-update) returns the task ID.
- [x] [Termination](https://demo.workhorse.run/production/tasks?type=demo.workflow.termination): compare `terminated` and `replayed` in the controller result.
      The [obsolete export](https://demo.workhorse.run/production/tasks?type=demo.workflow.obsolete-export) never starts, so its timeline shows an ordinary cancellation. The audit record is in `workhorse.task_termination`, not in the dashboard.

`typescript/demo/test/workflow-scenarios.integration.test.ts` checks these results, upgrades, restarts and schedule retention.
The TypeScript worker runs the handlers. `SEED_DEMO_DATA=false` skips the seed and removes the `workflow.*` schedules only.
The [remaining checks](../typescript/demo/WORKFLOWS.md#connect-the-examples-to-the-demo) include the enqueue menu and operator access.

## Coverage of the feature matrix

The seventeen families exercise immediate and delayed enqueue, tags, named queues, enqueue
idempotency, keyed debounce and throttle with their durable `enqueueWithResult` dispositions,
`enqueueMany` batch acceptance, priority, all persisted retry policies, recurring schedules,
checkpoints, relative and absolute durable waits, progress, deadlines, execution timeouts,
cancellation, task dependencies with terminal policies, child tasks with named join, external signals,
human wait tokens, batch handlers with independent settlement, payload and result contracts,
terminal outcomes, dead-letter queries, redrive lineage, and idempotent redrive. Every task also
remains available through cross-state listing and the merged lifecycle timeline.

External boundaries stay answerable from the dashboard: the seeded operator-handoff signal and both
pending human decisions wait a full day for a person, while every recurring occurrence of those
families expires on its own so unanswered boundaries never accumulate. The local operator menu can
also trigger a live redrive of the newest unredriven dead letter, complementing the pre-seeded
redrive lineage.

Built-in dashboard authentication is available as a documented toggle: setting
`WORKHORSE_DEMO_ADMIN_USERNAME` and `WORKHORSE_DEMO_ADMIN_PASSWORD_HASH` switches the demo host from
its default open access to the packaged single-administrator login.

Operational capabilities are demonstrated through their own surfaces rather than fabricated task failures:

- leases, heartbeats, fencing, recovery, worker concurrency, pause, and drain appear on Workers and System;
- queue pause, resume, purge, and statistics appear in the local operator controls;
- the `report-exports` queue carries the concurrency policy: three active exports and one for each
  customer key. Twice an hour, a burst of 20 exports for the noisy tenant `customer-northwind` fills
  its key. The Queues page then shows a saturated key and `blockedReady` exports, while the exports
  of `customer-acme`, `customer-globex`, and `customer-initech` still run;
- the `partner-api` queue consumes its initial queue and per-key token bursts, leaving a visible
  throttled backlog with a PostgreSQL-calculated next eligibility time. The TypeScript worker serves
  this queue. Its seeded tasks share `vendor-api` with the seeded long-running tasks on `report-exports`;
- retention, partition preparation, cleanup, and health remain deterministic on System;
- Drizzle transactional enqueue and generic dashboard embedding remain application-level proofs;
- indexes, notification hints, dedicated worker CLI behavior, bounds, and validation remain integration-test
  and benchmark concerns.

The catalog is declared in `typescript/demo/src/feature-showcase.ts`. Seed orchestration lives in
`typescript/demo/src/app.ts`, the handlers in `typescript/demo/src/handlers.ts`, and the shared
contract options in `typescript/demo/src/contracts.ts`.
`typescript/demo/test/app-surface.integration.test.ts` verifies the three-per-family invariant,
schedule sync, idempotent startup, redrive artifacts, and dashboard discoverability. It is one of
the `typescript/demo/test/*.integration.test.ts` pieces that share
`typescript/demo/test/support/demo-integration.ts`.
