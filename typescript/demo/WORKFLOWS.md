# How do I inspect the workflow examples?

The examples show how Workhorse retains a task across retries, child joins and external decisions.
Only the TypeScript worker runs these handlers. They do not contact a provider or change a real order, payment or account.

The primary workspace seeds fourteen root tasks and repeats each example once an hour.
Staging uses the same handlers but does not seed or schedule the examples. The enqueue menu does not list them.

## Find a task

1. Open **All tasks**. Select the `demo` queue and a **Task type** from the checklist.
2. Open a task. Read `scenario` and `source` in **Input**.
3. In **Execution tree**, expand a child or open its task link. Use **Parent** to return.
4. Check the timeline, checkpoints and result. A suspension releases the lease. The handler starts again on the same attempt.

Use **Task type** to find both seeded and scheduled tasks. The `workflow` tag finds only seeded roots until retention removes them.
Scheduled roots have no tags. Use `workflow-child` for children.
Check `scenario` in the payload to distinguish the two order examples.

Use the CLI with a configured database to find the same evidence. Replace `TASK_ID` with the ID from the first command.

```sh
workhorse admin tasks --queue demo --type demo.workflow.customs --json
workhorse admin task TASK_ID --json
workhorse admin timeline TASK_ID --json
workhorse admin checkpoints TASK_ID --json
workhorse admin external-waits --json
```

## Check each feature

The isolated tests check task outcomes and dashboard reads. They use `Queue` to send signals and complete human decisions.
An unchecked item is not part of this demo.

### 1. Fulfill an order

- [x] Open [`demo.workflow.order`](https://demo.workhorse.run/production/tasks?type=demo.workflow.order) with `scenario: order`.
      `runChildren` starts `reserve-stock` and `authorize-payment` as independent tasks.
      Only payment retries. The parent joins both outcomes by name and returns `fulfilled` on its first attempt.
- [x] Open `declined-order` under the same type. Payment fails on the second attempt.
      The parent records the stock reservation ID in the `release-stock` checkpoint. Its result is `compensated`.
- [x] Open [`demo.workflow.delivery`](https://demo.workhorse.run/production/tasks?type=demo.workflow.delivery). In **Execution tree**, compare `["quotes", "road"]` and `["quotes", "rail"]`.
      `runChildrenAllIn` starts both quotes in parallel. After both succeed, `runChildIn` starts `["booking", "reserve"]` with the lower quote.
      Check the result for `rail`, cost `12` and the reservation ID. The parent replays both [named joins](../../docs/guides/170-child-tasks.md) in order on attempt 1.

### 2. Clear a shipment

- [x] Follow [`demo.workflow.shipment`](https://demo.workhorse.run/production/tasks?type=demo.workflow.shipment) through `export` and `border` to `customs`.
      Each parent uses `runChild` and remains blocked until its child finishes.
      `Admin.getChildLineage` shows one level of links.
- [x] Find `customs-clearance` and its deadline on [`demo.workflow.customs`](https://demo.workhorse.run/production/tasks?type=demo.workflow.customs).
      If authorized, use **Send signal** with `{"cleared":true}`.
      `waitForSignal` returns the answer. The parents join in reverse order. Without an answer, the shipment fails at the deadline.
- [x] From the shipment, expand `export`, `border` and `customs` in **Execution tree**. The dashboard reads each branch when you expand it.

### 3. Confirm a payment

- [x] Open [`demo.workflow.payment`](https://demo.workhorse.run/production/tasks?type=demo.workflow.payment).
      If authorized, send `{"authorized":true}` to `authorized`. When `settled` appears, send `{"settled":true}`.
      These are separate named signal boundaries, not an inbox.
- [x] Check `Queue.sendSignal` in the test. An early delivery returns `not_waiting`. The sender must try again.
      The same delivery key and payload return `duplicate`. A different key returns `already_delivered` after delivery.
      A changed payload with the original key raises `SignalIdempotencyConflictError`.
- [x] Compare a completed [`demo.workflow.payment-inbox`](https://demo.workhorse.run/production/tasks?type=demo.workflow.payment-inbox).
      Before the first receive, the task sends fixed examples to itself. Open the `early-signals` checkpoint or `sends` in the result.
      The ordinary send returns `not_waiting`. The [inbox](../../docs/guides/135-signals.md#receive-more-than-one-signal) accepts `authorized`, returns `duplicate` for the same key and payload, then accepts `settled`.
      The test also sends both updates before the first claim. In that case, all three inbox sends in the handler return `duplicate`.
- [x] Check `updates` in the result. The `payment-updates` mailbox supplies `authorized` first, then `settled`, in send order.
      After a short sleep, `first-update` replays the first payload. `second-update` takes the next one.
      Look for two **Signal received** events and one **Signal replayed** event. Neither receive needs to wait for a sender.

The demo sends after the claim. A sender can also use `Queue.sendInboxSignal` before the first claim if it supplies the matching handler version.
The dashboard does not send to an inbox or list its rows.

### 4. Check the handler version after a suspension

- [x] Check `registeredVersion: delivery-v1` in the delivery result. This identifies the handler, not the stored route or a payload contract.
      The seed sets `handlerVersion` on the task. The worker registers that version with `handleVersioned`.
- [x] Open [`demo.workflow.start-delivery`](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-delivery). Find `deliveryTaskId` in its result.
      A schedule cannot set a handler version. This task checks its schedule occurrence and enqueues one separate delivery with the version.
      Its own task ID is the idempotency key. No child link connects these tasks.
- [x] Open [`demo.workflow.start-payment-inbox`](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-payment-inbox). Its result gives the `inboxTaskId` of the task it starts with `payment-inbox-v1`.
- [x] Run the test below to compare two worker versions. For delivery, the demo runs only `delivery-v1`. The test also registers `delivery-v2` on a separate worker.
      Both tasks suspend. Only the matching worker can claim each task again.

The dashboard does not show the stored version. On a configured database, compare live tasks with the versions you supply:

```sql
SELECT task_type, handler_version, state, tasks, matched, next_after_task_id
FROM workhorse.handler_version_backlog_v1('demo',
  '{"demo.workflow.delivery":["delivery-v1"],"demo.workflow.payment-inbox":["payment-inbox-v1"],
    "demo.workflow.checkpoint-retry":["checkpoint-retry-v1"],"demo.workflow.compensation":["compensation-v1"],
    "demo.workflow.task-update":["task-update-v1"]}', NULL);
```

Finished tasks do not appear. `matched` checks your list, not worker availability.
Keep a worker for each version until no live task needs it. See the [rollout rules](../../docs/decisions/0139-route-tasks-by-handler-version.md#rollout-and-recovery).

### 5. Inspect recurring billing

- [ ] Follow linked billing generations through continue-as-new. The demo uses independent schedule occurrences instead.

### 6. Recover a failed publication

- [x] Open [`demo.workflow.pipeline`](https://demo.workhorse.run/production/tasks?type=demo.workflow.pipeline).
      `checkpoint` retains `snapshot` and `render` before publication fails.
      Check the rendered value `12,18,24` on the failed task.
- [ ] Preview and create a fork from a safe checkpoint. Verify recovery and compare the unchanged original. Redrive is not a checkpoint fork.

The existing redrive action can select a failed workflow task, including a child that timed out.
It creates a separate task. It does not resume the original parent.

### 7. Cancel an order

- [x] Open [`demo.workflow.canceled-order`](https://demo.workhorse.run/production/tasks?type=demo.workflow.canceled-order).
      Its receipt reads its parent ID through `Admin.getTask` and checks the parent type and queue.
      It calls `Queue.cancel` on the blocked parent. The parent stays canceled. The `demo.workflow.receipt` child succeeds.
- [x] Compare [`demo.workflow.canceled-delivery`](https://demo.workhorse.run/production/tasks?type=demo.workflow.canceled-delivery). Its receipt also cancels its own parent.
      Only the [shipping label](https://demo.workhorse.run/production/tasks?type=demo.workflow.label) sets `cancelWithParent: true`. Its higher priority lets it start its one-minute print delay before the receipt runs.
      Follow the two child links. Compare the independent receipt with the label outcome and its cancellation reason.

Canceling the parent queues a request for the live, unjoined label. A later tick delivers the request.
The label can start or finish before delivery. A request does not reverse a result. The test checks the pending request before the tick and the canceled label after it.

### 8. Approve onboarding

- [x] Open [`demo.workflow.onboarding`](https://demo.workhorse.run/production/tasks?type=demo.workflow.onboarding).
      Inspect `approve-workspace`, the human decision created by `waitForHuman`.
      If authorized, select **Approve**. `Queue.completeHumanWait` records the answer. The task returns `{"approved":true}`.

### 9. Inspect the task operations in Workhorse 1.5

These examples need no operator input. The first three use versioned handlers. Each hourly starter returns the new `taskId`.

- [x] Open a [checkpoint retry](https://demo.workhorse.run/production/tasks?type=demo.workflow.checkpoint-retry) or follow the [quote starter](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-checkpoint-retry).
      The first quote request times out. `retryCheckpoint` releases the worker for 150 ms. The next claim reuses `prepare-quote` and saves `quote`.
      Compare `firstFence` and `resumedFence` in the result. Two claims complete the quote on `attempt: 1`. An ordinary task retry would use a new attempt.
- [x] Open a failed [reservation](https://demo.workhorse.run/production/tasks?type=demo.workflow.compensation) or follow the [reservation starter](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-compensation).
      The handler calls `registerCompensation` before `reserve-stock`. Payment then fails on purpose. A maintenance tick enqueues an independent [release](https://demo.workhorse.run/production/tasks?type=demo.workflow.release-reservation).
      Match `sourceTaskId` and `reservation` in the release result to the failed task and its checkpoint.
      Unlike `declined-order`, the source stays failed. The release is not a child. A redrive creates a new reservation and a separate cleanup.
- [x] Open a [task update](https://demo.workhorse.run/production/tasks?type=demo.workflow.task-update) or follow the [update starter](https://demo.workhorse.run/production/tasks?type=demo.workflow.start-task-update).
      The handler publishes quantity 1, requests quantity 2 and acknowledges its own request. The actor is the demo task type, not a signed-in user.
      Compare `receipt.result.before`, `receipt.result.after` and `published` in the result. The receipt says `applied` and the revision is 1.
      This is a saved copy. After completion, the receipt remains available but the live state does not.
- [x] Open the [termination controller](https://demo.workhorse.run/production/tasks?type=demo.workflow.termination). In its result, compare `first: terminated` with `replay: replayed`, the actor and the reason.
      Match `targetTaskId` to the [obsolete export](https://demo.workhorse.run/production/tasks?type=demo.workflow.obsolete-export). It depends on the controller and is canceled before its first attempt.
      The export timeline shows an ordinary `canceled` event because the export never started. The dashboard does not show the audit record in `workhorse.task_termination`.
      The controller uses `Admin.terminateTask` only on its own export. The dashboard does not offer termination. Termination cannot stop a process.

### 10. Compare operator access

- [ ] Verify read-only and administrator access to the same tasks with authenticated principals from the host.
      The host currently sets the operator mode per workspace. A read-only staging workspace does not prove access by role.
      Do not accept an identity from a payload or enable public writes.

## Connect the examples to the demo

- [x] `registerDemoHandlers` gives `registerWorkflowHandlers` the queue and admin clients from the same worker adapter.
- [x] `seedDemoData` calls `seedWorkflows` outside the older marker checks. It counts only the new task IDs.
- [x] `syncDemoSchedules` includes `workflowSchedules` in `workhorse-demo` with the other definitions.
      With `SEED_DEMO_DATA=false`, startup skips all seeds and removes only the fourteen `workflow.*` schedules.
      Existing tasks and markers remain. The `budget-examples` schedule still runs every five minutes.
- [x] The [demo README](README.md) and [coverage page](../../docs/demo-feature-coverage.md) link to this checklist.
- [ ] Extend the closed dashboard menu contract after approval. Use `workflowScenarios` for the allowed keys and labels.
      In `createLocalOperator().enqueueTest`, charge the scenario's `tasks` count against the work budget before enqueue.
      Call `enqueueWorkflowExample(queue, key, audit.requestId, priority)` inside the audited transaction. Store its `record` and return `taskId` and `outcome`.
- [ ] Verify menu actions and access with desktop and mobile screenshots in an isolated fixture.

The `durable-workflows-v1` marker covers the original seven roots. `durable-workflows-v2` adds only delivery and canceled delivery.
`durable-workflows-v3` adds only the payment inbox. The four markers for 1.5 are `workflow-checkpoint-retry-v1`, `workflow-compensation-v1`, `workflow-task-update-v1` and `workflow-termination-v1`.
All new markers and their roots commit in one transaction.
On failure, no new set remains. A restart tries only the missing sets.
Each hourly schedule fires at a distinct minute. Missed hours do not create a backlog of examples.
One seed creates at most 29 tasks, including children, cleanup and the obsolete export. One hourly set adds five starters for a total of 34. Retries use the same IDs.
External decisions expire after 10 minutes for scheduled examples and one day for seeded examples. Both inbox receives have a 10-minute timeout.
After history retention removes an old schedule occurrence, the next occurrence creates a new task without a new seed marker.
The test checks that the original failed task still has its `render` checkpoint.

## Verify without starting the demo

Use a configured worktree. The test uses a scratch database and bounded `Worker.runOnce()` calls.

```sh
timeout 180 pnpm build:runtime
timeout 30 pnpm test:build-check
timeout 120 pnpm test:database:typescript typescript/demo/test/workflow-scenarios.integration.test.ts --maxWorkers=1
```
