# How do I inspect the workflow examples?

The examples show how Workhorse retains a task across retries, child joins and external decisions.
Only the TypeScript worker runs these handlers. They do not contact a provider or change a real order, payment or account.

The primary workspace seeds seven root tasks and repeats each example once an hour.
Staging uses the same handlers but does not seed or schedule the examples. The enqueue menu does not list them.

## Find a task

1. Open **All tasks**. Select the `demo` queue and a **Task type** from the checklist.
2. Open a task. Read `scenario` and `source` in **Input**.
3. Follow **Child** or **Parent** to inspect one related task.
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
An unchecked item needs a product or host change.

### 1. Fulfill an order

- [x] Open [`demo.workflow.order`](https://demo.workhorse.run/production/tasks?type=demo.workflow.order) with `scenario: order`.
      `runChildren` starts `reserve-stock` and `authorize-payment` as independent tasks.
      Only payment retries. The parent joins both outcomes by name and returns `fulfilled` on its first attempt.
- [x] Open `declined-order` under the same type. Payment fails on the second attempt.
      The parent records the stock reservation ID in the `release-stock` checkpoint. Its result is `compensated`.
- [ ] Join another named child after the first set. A parent can create only [one child or one set](../../docs/guides/170-child-tasks.md).

### 2. Clear a shipment

- [x] Follow [`demo.workflow.shipment`](https://demo.workhorse.run/production/tasks?type=demo.workflow.shipment) through `export` and `border` to `customs`.
      Each parent uses `runChild` and remains blocked until its child finishes.
      `Admin.getChildLineage` shows one level of links.
- [x] Find `customs-clearance` and its deadline on [`demo.workflow.customs`](https://demo.workhorse.run/production/tasks?type=demo.workflow.customs).
      If authorized, use **Send signal** with `{"cleared":true}`.
      `waitForSignal` returns the answer. The parents join in reverse order. Without an answer, the shipment fails at the deadline.
- [ ] Show all levels in one execution tree. The current view shows adjacent tasks only.

### 3. Confirm a payment

- [x] Open [`demo.workflow.payment`](https://demo.workhorse.run/production/tasks?type=demo.workflow.payment).
      If authorized, send `{"authorized":true}` to `authorized`. When `settled` appears, send `{"settled":true}`.
      These are separate named signal boundaries, not an inbox.
- [x] Check `Queue.sendSignal` in the test. An early delivery returns `not_waiting`. The sender must try again.
      The same delivery key and payload return `duplicate`. A different key returns `already_delivered` after delivery.
      A changed payload with the original key raises `SignalIdempotencyConflictError`.
- [ ] Retain early signals and consume them in order from an inbox. The current API does not buffer them.

### 4. Change a handler during a deployment

- [ ] Suspend two tasks and verify that each resumes on its assigned handler version. No handler version selector is available.
      A payload contract version does not select a handler.

### 5. Inspect recurring billing

- [ ] Follow linked billing generations through continue-as-new. No such operation is available. Schedule occurrences are independent tasks.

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
- [ ] Compare this result with automatic child cancellation. The current child options have no cancellation policy.

### 8. Approve onboarding

- [x] Open [`demo.workflow.onboarding`](https://demo.workhorse.run/production/tasks?type=demo.workflow.onboarding).
      Inspect `approve-workspace`, the human decision created by `waitForHuman`.
      If authorized, select **Approve**. `Queue.completeHumanWait` records the answer. The task returns `{"approved":true}`.
- [ ] Query published state and acknowledge updates. The current API provides neither operation.

### 9. Compare operator access

- [ ] Verify read-only and administrator access to the same tasks with authenticated principals from the host.
      The host currently sets the operator mode per workspace. A read-only staging workspace does not prove access by role.
      Do not accept an identity from a payload or enable public writes.

## Connect the examples to the demo

- [x] `registerDemoHandlers` gives `registerWorkflowHandlers` the queue and admin clients from the same worker adapter.
- [x] `seedDemoData` calls `seedWorkflows` outside the older marker checks. It includes the seven new IDs in the startup count.
- [x] `syncDemoSchedules` includes `workflowSchedules` in `workhorse-demo` with the other definitions.
      With `SEED_DEMO_DATA=false`, startup skips all seeds and removes only the seven `workflow.*` schedules.
      Existing tasks and markers remain. The `budget-examples` schedule still runs every five minutes.
- [x] The [demo README](README.md) and [coverage page](../../docs/demo-feature-coverage.md) link to this checklist.
- [ ] Extend the closed dashboard menu contract after approval. Use `workflowScenarios` for the allowed keys and labels.
      In `createLocalOperator().enqueueTest`, charge the scenario's `tasks` count against the work budget before enqueue.
      Call `enqueueWorkflowExample(queue, key, audit.requestId, priority)` inside the audited transaction. Store its `record` and return `taskId` and `outcome`.
- [ ] Verify menu actions and access with desktop and mobile screenshots in an isolated fixture.

The `durable-workflows-v1` marker and seven root tasks commit in one transaction. Older markers do not prevent this seed.
Each hourly schedule starts one root at a distinct minute. Missed hours do not create a backlog of examples.
One complete set creates at most 15 tasks, including children. Retries use the same IDs.
Each external decision expires after 10 minutes for scheduled examples and one day for seeded examples.
After history retention removes an old schedule occurrence, the next occurrence creates a new task without a new seed marker.
The test checks that the original failed task still has its `render` checkpoint.

## Verify without starting the demo

Use a configured worktree. The test uses a scratch database and bounded `Worker.runOnce()` calls.

```sh
timeout 180 pnpm build:runtime
timeout 30 pnpm test:build-check
timeout 120 pnpm test:database:typescript typescript/demo/test/workflow-scenarios.integration.test.ts --maxWorkers=1
```
