# How does Workhorse delete old data without losing the audit trail?

<!-- scenario-names: emails, invoice.send, invoice-7, invoice-7b, welcome-17, report-3 -->

A busy queue writes a large quantity of history. Each state change writes an event, and each
finished attempt writes a row. If nothing deletes these rows, they can fill most of your database.

Retention is the set of rules that decides when Workhorse deletes old rows. Workhorse must not
delete evidence that other data still needs. Thus retention follows more rules than a nightly
`DELETE`.

## Let the workers run the routines

**Example.** A fleet runs only Go workers. Each worker offers the slow maintenance pass
approximately one time each minute. A maintenance pass is one call that runs each routine that is
due.

1. At 02:59, a worker offers the pass. The [statistics rollup](320-statistics.md), the routine that
   summarizes history into buckets, is due. Its last run was one minute ago, so PostgreSQL runs it.
2. At 03:00, another worker offers the pass. The rollup runs again. The daily history retention
   routine is now due, so PostgreSQL runs it after the rollup.
3. Some seconds later, a third worker offers the pass. No routine is due, so the pass does no work.

Each worker runtime offers the same pass. PostgreSQL sets the order of the routines: statistics,
terminal cleanup, registry cleanup, history retention, and partition preparation. Terminal cleanup
deletes finished tasks. Retention and partition preparation run last, because they lock the history
tables exclusively. Then the pass ends directly after them and releases those locks. Each routine has its own due check and its own lock. Thus a fleet that runs
only Python or Go workers keeps the same evidence and partitions as a TypeScript fleet.

PostgreSQL also keeps a short run history for each routine. On the dashboard, the Schedules page
shows the recent outcomes of each routine, its affected rows, its phase times, and its errors. The
page omits successful ticks that changed nothing. The latest completion of the tick already shows
that the loop runs.

If ticks keep failing without a recovery error, [check for a pending child cancellation](170-child-tasks.md#cancel-a-parent-or-a-child).

<details>
<summary>Reference: routines, cadences, and run history</summary>

**Order inside `run_maintenance_v1`**

1. `rollup_stats_v1`
2. `prune_terminal_storage_v1`
3. `prune_worker_registry_v1`, with a one-minute maximum age
4. `retain_history_v1`
5. `prepare_history_partitions_v1`

Retention and partition preparation run last, so the call commits directly after the partition DDL.
Each lock request of that DDL waits at most 250 ms. If a lock stays busy, partition preparation
defers the day and stays due. Its recorded run has the outcome `incomplete` and names the
`deferredDay`. Terminal cleanup uses the retention watermark of the previous pass.

**Cadences** (`maintenance_policy`)

| Column                              | Accepted values              | Default      |
| ----------------------------------- | ---------------------------- | ------------ |
| `timezone`                          | One validated IANA time zone | UTC          |
| `partition_preparation_interval_ms` | 60,000 to 604,800,000        | Six hours    |
| `terminal_cleanup_interval_ms`      | 1,000 to 86,400,000          | Five minutes |
| `history_retention_local_time`      | Second precision             | 03:00        |
| `statistics_rollup_interval_ms`     | 0, or 1,000 to 86,400,000    | One minute   |

PostgreSQL performs the due check and the advisory-lock coordination. A worker only bounds how often
it offers the pass:

| SDK        | Option                                       | Default   |
| ---------- | -------------------------------------------- | --------- |
| TypeScript | `WorkerOptions.maintenanceRoutinePollMs`     | 60,000 ms |
| Python     | `maintenance_routine_poll_ms`                | 60,000 ms |
| Go         | `WorkerOptions.MaintenanceRoutineInterval`   | 60,000 ms |
| Rust       | `WorkerOptions.maintenance_routine_interval` | 60,000 ms |
| Ruby       | `Worker.new(maintenance_routine_interval:)`  | 60,000 ms |
| JVM        | `Worker.Builder.maintenanceRoutineInterval`  | 60,000 ms |
| .NET       | `WorkerOptions.MaintenanceRoutineInterval`   | 60,000 ms |

**Run history.** `maintenance_run` keeps the newest 50 recorded executions per routine. Each row
stores a `run_id`, start and completion instants, a `succeeded`, `failed`, or `incomplete` outcome,
total affected rows, and the ordered phase results. Slow routines record every eligible execution.
`tick_v1` records failures immediately, including errors in the delivery of child cancellation requests.
It samples successful ticks that report affected rows at most once per minute.

More detail: [Data model: `maintenance_policy` and `maintenance_state`](../architecture/data-model.md#maintenance_policy-and-maintenance_state) and [Data model: Partition DDL locks](../architecture/data-model.md#partition-ddl-locks).

</details>

## Set how long Workhorse keeps each kind of data

**Example.** The event window is 14 days. A task writes an event on day 1 at 10:00 UTC. The daily
history pass runs at 03:00 UTC.

1. On day 15 at 03:00, the daily history pass runs. Its cutoff is the start of day 1. The day-1
   events are not older than the cutoff, so the pass keeps them.
2. On day 15 at 10:00, the event becomes 14 days old. No routine deletes it yet.
3. On day 16 at 03:00, the next pass runs. Its cutoff is the start of day 2. All events of day 1
   are older than the cutoff, so the pass deletes day 1.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/retention-window-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/retention-window-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/retention-window-dark.png">
  <img src="../../site/public/diagrams/retention-window-light.png" width="960" alt="A window is a minimum: the event stays until the pass after it expires">
</picture>

The event stays for approximately 14 days and 17 hours, not for exactly 14 days.

A window is the minimum time that Workhorse keeps one kind of data. You set a window for each kind:
finished tasks, outcomes, events, attempts, schedule runs, and statistics. Each kind has its own
default, and you can set each one separately. You can also turn off cleanup for one kind.

A window is a minimum, not a deadline. Workhorse keeps all data that is younger than the cutoff. It
does not delete older data immediately. Cleanup runs in limited batches, deletes whole days, and
skips rows that other data still uses. Thus Workhorse always keeps data a little longer than its
window.

<details>
<summary>Reference: retention policy</summary>

One singleton row, `retention_policy`, holds the policy.

| Column                               | Category             | Default |
| ------------------------------------ | -------------------- | ------- |
| `task_identity_retention_days`       | Task identity        | 14      |
| `terminal_outcome_retention_days`    | Terminal outcome     | 14      |
| `task_event_retention_days`          | Task events          | 14      |
| `attempt_history_retention_days`     | Attempt history      | 14      |
| `schedule_occurrence_retention_days` | Schedule occurrences | 14      |
| `statistics_retention_days`          | Statistics           | 14      |

Each window is an integer from 1 to 36,500 days. A window of N days is N times 24 hours in every
session TimeZone. Null disables automatic deletion for that category.

**History cutoffs.** A pass computes one cutoff per category. The event cutoff is the start of the
current UTC day minus `task_event_retention_days` times 24 hours. The attempt cutoff is the same day
start minus `attempt_history_retention_days` times 24 hours. Each cutoff is then clamped to the statistics rollup watermark,
and, while cold export is enabled, to that category's export watermark. The pass runs once a day at
`history_retention_local_time` in `maintenance_policy.timezone`.

After a complete pass, `maintenance_state.history_retained_before` records the earlier of the two
cutoffs. Terminal-task pruning uses that value as its history cutoff.

**Changing the policy**

| Function                       | Queue method                    | Effect                                                       |
| ------------------------------ | ------------------------------- | ------------------------------------------------------------ |
| `sync_retention_policy_v1`     | `Queue.syncRetentionPolicy`     | Sets application values; keeps operator-owned values         |
| `override_retention_policy_v1` | `Queue.overrideRetentionPolicy` | Sets selected effective values and marks them operator-owned |
| `revert_retention_policy_v1`   | `Queue.revertRetentionPolicy`   | Restores selected application values                         |

`Queue.previewRetentionPolicy` calls `dashboard_retention_preview_v1` and writes nothing. It counts
at most 10,001 eligible rows per category.

More detail: [Data model: `retention_policy`](../architecture/data-model.md#retention_policy).

</details>

## Expect cleanup to delete a whole day at a time

Workhorse stores events and attempts in daily partitions. A partition is a part of a table. Each
daily partition holds the rows of one UTC day.

**Example.** The day-1 events of the first example are in one partition.

1. On day 16 at 03:00, the history pass finds that all rows in the day-1 partition are expired.
2. The pass drops the full partition. This costs approximately the same for a hundred rows or for
   ten million rows.
3. If a long query holds a lock on the partition, the pass cannot get its exclusive lock. The pass
   waits for a short time and then skips the day. Thus live work does not wait behind the pass.
4. The next pass tries to drop the day again.

Usually, cleanup does not delete rows one at a time. It drops a whole day when all rows of that day
are expired.

<details>
<summary>Reference: partition retention</summary>

Event and attempt retention are independent phases inside `retain_history_v1`. Each phase:

- drops only fully expired, completed UTC days;
- retires at most `history_partitions_per_pass` days per pass;
- skips a day whose lock is busy;
- caps each DDL lock wait at 250 ms;
- deletes expired rows from its default partition, up to `default_partition_rows_per_pass`.

| Work limit                        | Accepted values | Default |
| --------------------------------- | --------------- | ------- |
| `history_partitions_per_pass`     | 1 to 52         | 4       |
| `default_partition_rows_per_pass` | 1 to 1,000,000  | 10,000  |

A default partition catches rows when no day partition exists for them.

More detail: [Data model: Retention](../architecture/data-model.md#retention-2) and [Data model: `retention_policy`](../architecture/data-model.md#retention_policy).

</details>

## Keep the task window as long as its history

Each event, attempt, and schedule run points to its task. If Workhorse deletes the task first, that
history points to a task that does not exist.

**Example.** An operator sets the task window to 7 days. The event window stays at 14 days.

1. The operator tries to save the policy.
2. Workhorse finds that the task row can expire 7 days before its events.
3. Workhorse rejects the policy. The old policy stays in use.

The task window must be at least as long as each window that depends on it.

<details>
<summary>Reference: validity rules</summary>

A finite `task_identity_retention_days` requires:

- a finite `terminal_outcome_retention_days`;
- finite event, attempt, and schedule-occurrence windows;
- an identity window at least as long as each of those four.

A finite outcome window also requires a finite identity window. PostgreSQL rejects any other
combination.

More detail: [Data model: Validity rules](../architecture/data-model.md#validity-rules).

</details>

## Keep the statistics rollup running

Workhorse can rebuild statistics only from raw history. Thus cleanup does not delete history that
the rollup has not summarized, even if the window permits it. Retention lag is the time that expired
data waits for deletion.

**Example.** On day 16 at 03:00, the window of the day-1 event has passed. But the statistics
rollup stopped on day 0.

1. On day 16 at 03:00, the history pass can delete day 1 by its window. The rollup has not
   summarized day 1, so the pass keeps it. The pass records `incomplete`.
2. The pass stays due. Each later offer runs it again, and it keeps day 1 again.
3. While the rollup stays stopped, history increases and retention lag increases.
4. At 03:10, the rollup summarizes day 1. The next offer deletes day 1, and the pass records
   `succeeded`. The pass is then not due until 03:00 of the next day.

The same rule applies while [cold export](335-cold-export.md) has not exported a day.

[320-statistics.md](320-statistics.md) explains the rollup watermark.

<details>
<summary>Reference: rollup interlock</summary>

- `retain_history_v1` clamps its event and attempt cutoffs to `task_stat_state.rolled_up_through`.
- A stalled rollup surfaces as growing retention lag and a rising `QueueHealth.statistics.lagMs`.
- While cold export is enabled, a second clamp applies per dataset to
  `cold_export_dataset.exported_through`.
- A pass is complete only when no history before the policy cutoffs remains. A pass that a clamp
  holds back records `incomplete`, leaves `last_completed_local_date` unchanged, and runs again on
  the next offer.

More detail: [Data model: Retention interlock](../architecture/data-model.md#retention-interlock).

</details>

## Expect a redriven task to stay longer

A [redrive](340-redrive.md) makes a new task from a failed task. The new task is a descendant of the
failed task. Workhorse keeps the failed task while its descendant exists, so that the link stays
complete.

**Example.** Task `invoice-7` fails on day 1. On day 10, an operator redrives it. The redrive makes
the new task `invoice-7b`, a descendant of `invoice-7`.

1. On day 16, `invoice-7` is past all its windows. A deletion breaks the link to `invoice-7b`, so
   cleanup keeps `invoice-7`.
2. In the same pass, cleanup skips `invoice-7` and deletes the younger expired tasks as usual.
3. On day 25, `invoice-7b` is past its windows, and cleanup deletes it.
4. In the same batch, `invoice-7` has no descendant, and cleanup deletes it too.

A kept task does not stop the deletion of other tasks. Queue health does not count a kept source as
retention lag.

<details>
<summary>Reference: lineage retention</summary>

- Terminal identity pruning skips any redrive source with a retained descendant edge.
- It skips the source before it bounds the candidate window, so a retained source never keeps a pass
  from reaching younger eligible tasks.
- Deleting the target cascades its inbound edge. If the batch has room, it then deletes the source
  in the same batch, and it continues down a redrive chain while it has room. Otherwise the next
  batch or pass deletes it.
- `terminal_task_prune_limit` bounds each terminal batch: 1 to 100,000 tasks, default 1,000.

More detail: [Data model: Lineage retention](../architecture/data-model.md#lineage-retention) and [Data model: `retention_policy`](../architecture/data-model.md#retention_policy).

</details>

## Expect a task that other rows use to stay longer

Other rows can need a finished task after its windows end. Cleanup keeps such a task, and it
continues to delete the other tasks.

**Example.** Task `report-3` is enqueued with an enqueue key that expires after 30 days. Each
window is 14 days.

1. On day 16, `report-3` is past its windows. Its key has not expired, so cleanup keeps it.
2. In the same pass, cleanup deletes the younger expired tasks that no row needs.
3. Queue health does not count `report-3` as retention lag, because the key keeps it on purpose.
4. On day 31, the key expires. In the next cleanup pass, the key phase deletes the key, and then
   the terminal phase deletes `report-3`.

A kept task does not stop the deletion of other tasks. Queue health counts a kept task as lag only
when cleanup or history retention is late to remove the row that keeps it.

<details>
<summary>Reference: rows that keep a finished task</summary>

| Row that references the task                           | Cleanup | Queue health                              |
| ------------------------------------------------------ | ------- | ----------------------------------------- |
| `task_redrive` row with the task as source             | Keeps   | Not lag                                   |
| Membership of a task group that is not `finished`      | Keeps   | Not lag                                   |
| `task_dependency` edge to a dependent that is live     | Keeps   | Not lag                                   |
| `task_dependency` edge to a dependent that finished    | Keeps   | Lag from the finish of the dependent      |
| `task_child` edge to a child that is not yet eligible  | Keeps   | Not lag                                   |
| `schedule_occurrence` row inside its window            | Keeps   | Not lag                                   |
| `schedule_occurrence` row past its window              | Keeps   | Lag from the history pass after expiry    |
| `enqueue_idempotency` row that has not expired         | Keeps   | Not lag                                   |
| `enqueue_idempotency` row that expired                 | Keeps   | Lag from `expires_at`                     |
| `task_runtime`, `task_event`, or `attempt_history` row | Keeps   | Lag, as for a task that no row references |

- A child is eligible when it is terminal, past both row windows, and behind the history watermark.
- The key phase deletes an expired key, and the released-edge phase deletes an edge to a finished
  dependent. Both run before the terminal phase of the same pass. When the hold ends after the row
  window of one lag, each phase records its end in `task_outcome.held_until`, so queue health still
  counts that lag from it. If another transaction holds the outcome of the task, the key or edge
  stays for a later pass. The daily history pass deletes expired schedule occurrences.
- Each other statement that removes a reference that held a task saves the end of the hold in the
  same way. These are an enqueue that reuses an expired key, the occurrence cleanup, a cleanup batch
  that deletes a child, a dependent, or a redrive target, a queue purge, and the deletion of a
  finished task group. A maintenance statement keeps the reference while another transaction holds
  the outcome. An enqueue or a purge removes the reference and saves the end in `terminal_hold_end`,
  where it stays until cleanup deletes the task. Neither waits for the outcome.
- A fast-tier task keeps each hold end in `terminal_hold_end`, because `fast_task_outcome` has no
  `held_until` column. Queue health counts a fast-tier task from the end of its hold too.
- A reference that cleanup deleted before migration 0097 left no `held_until` value. Queue health
  counts such a task from its windows.
- The lock window of a batch holds only tasks that the batch can delete.

More detail: [Task lifecycle: Terminal-task pruning](../architecture/lifecycle.md#terminal-task-pruning), [Task lifecycle: Retention health](../architecture/lifecycle.md#retention-health), and [Data model: Lineage retention](../architecture/data-model.md#lineage-retention).

</details>

## Expect fast-tier outcomes to follow the history window

A task on a [fast-tier queue](305-fast-tier.md) usually writes no events or attempts. Its outcome
row is its only history.

**Example.** Task `welcome-17` runs on the fast-tier queue `emails`. It succeeds on day 1 at
10:00 UTC. Each window is 14 days.

1. On day 1, Workhorse writes the outcome row of the task. It writes no events or attempts.
2. On day 15 at 10:00, the outcome window and the task window pass. The history pass of that
   morning did not release day 1, so cleanup keeps the row.
3. On day 16 at 03:00, the history pass releases day 1.
4. The next terminal cleanup pass deletes the task and its outcome row.

Cleanup deletes a fast-tier outcome only after three windows pass: the outcome window, the history
window, and the task window.

<details>
<summary>Reference: fast-tier outcome retention</summary>

`prune_terminal_tasks_v1` deletes a fast outcome when all of these hold:

1. `finished_at` is earlier than the outcome cutoff.
2. `finished_at` is earlier than the history cutoff. While cold export is enabled, that cutoff is
   clamped to the `fast_task_outcome` dataset's `exported_through`.
3. The task identity's `created_at` is earlier than the identity cutoff.
4. No `task_event`, `attempt_history`, `schedule_occurrence`, or `enqueue_idempotency` row
   references the task.
5. No `task_redrive` row names the task as its source. A redrive that targets the task does not
   block pruning: deleting the target cascades that edge.

The full and fast tiers share each batch. The tier that goes first gets half the limit, rounded up,
and the first tier alternates on every call. A share that one tier cannot use goes to the other
tier. Cleanup deletes the `task` identity, which cascades to the outcome.

More detail: [Fast tier: Retention](../architecture/fast-tier.md#retention).

</details>

## Keep statistics longer than tasks

Statistics are the only kind of data that can stay longer than its tasks. A summary counts many
tasks and does not point to one task.

**Example.** A deployment keeps tasks for 14 days and statistics for 365 days. An `invoice.send`
task succeeds on day 1. The summary of day 1 counts it.

1. On day 16, cleanup deletes the task and its history.
2. The summary of day 1 stays. It still counts the task in the throughput of day 1.
3. Approximately one year later, the window of the summary passes, and cleanup deletes it.

Thus a deployment can keep a year of daily throughput and two weeks of tasks. In the statistics
window, older summaries use larger buckets. Thus a long window keeps totals and wait percentiles
that can be merged, but not the finest detail.

<details>
<summary>Reference: statistics retention</summary>

| Tier   | Retention                           |
| ------ | ----------------------------------- |
| Minute | At most two days                    |
| Hour   | At most ninety days                 |
| Day    | Follows `statistics_retention_days` |

- A shorter configured window shortens every tier.
- Each table deletes at most `statistics_rows_per_pass` rows per pass: 1 to 1,000,000, default
  10,000.

More detail: [Data model: Bucket retention](../architecture/data-model.md#bucket-retention) and [Data model: `retention_policy`](../architecture/data-model.md#retention_policy).

</details>

## Find cleanup that does not keep up

Cleanup has limits on purpose. Each pass deletes a limited number of tasks, partitions, and rows. If
new data arrives faster, the tables become larger. Queue health shows this condition before the
disk is full.

**Example.** A queue finishes approximately two million tasks each day. At 03:00, the daily history
pass releases a full day, so two million tasks are ready for cleanup at the same time.

1. At 03:01, a terminal cleanup pass runs. Each batch is full, so the pass runs batches until its
   time limit. Expired tasks remain, so the pass records the start of a backlog.
2. While the backlog record exists, the next pass is due after some seconds, not after the full
   cleanup interval.
3. If a pass ends with a batch that is not full, the backlog is gone. The pass clears the record,
   and the usual interval applies again.
4. If tasks finish faster than cleanup deletes them, the record stays. The oldest expired task
   becomes older.
5. When the backlog is older than its limit, queue health reports a terminal cleanup backlog. When
   the oldest task waits too long, queue health also reports retention lag.

Full-tier and fast-tier tasks share each batch. Thus a backlog in one tier cannot stop the deletion
of tasks in the other tier.

Queue health shows a slow cleanup in steps: first the backlog record, then a backlog reason or
retention lag. Usually, a shorter window is a better fix than a larger batch.

Queue health also counts the rows in the default partitions. A default partition holds rows when no
daily partition exists for them. Thus you can see when partition preparation is late. If a long
reader, such as `pg_dump`, holds a history table, partition preparation waits only for a short time.
Then it defers the day, and a later pass creates it.

<details>
<summary>Reference: retention health</summary>

Retention health includes:

- the persisted policy;
- the oldest retained timestamps;
- per-category cleanup lag;
- counts of fully eligible event and attempt partitions;
- bounded row counts for both default partitions.

Fallback counts are exact through 10,000 rows. `defaultHistoryRowsCapped` marks 10,001 as a lower
bound.

Lag differs by category:

- **Task identity and terminal outcome lag** count from the earliest due instant of a task that
  cleanup can delete. A task is due at the latest of the end of its row window, the history pass
  that released the row, and the end of each hold that ended, such as the finish of its task group.
  A task that a hold keeps on purpose is not lag. A member of an unfinished task group is an
  example.
- **Event and attempt lag** count from the configured window alone. A partitioned row counts past
  the start of the UTC day its window reaches, and a default-partition row past the window itself.
  The rollup and export clamps are not applied. So a stalled rollup or exporter shows as growing
  history lag, even while retention may not delete those rows.

| `queue_health_policy` column  | Default          |
| ----------------------------- | ---------------- |
| `row_retention_lag_ms`        | 21,600,000 (6 h) |
| `terminal_cleanup_backlog_ms` | 21,600,000 (6 h) |

**Terminal cleanup pace**

- `terminal_task_prune_limit` bounds each batch. Each tier batch examines one slice of four times
  its share of the limit, at least 1,000 and at most 100,000 rows. `terminal_prune_position` stores
  the position of the main walk and of the sweep walk for each tier. The `terminal_tasks` phase
  repeats batches while each one fills or a main position remains, for at most one second per pass.
- While a main position remains, the batch after each batch that deleted tasks uses the sweep
  walk. The sweep walk stops at the main position, so a task behind it goes within a bounded number
  of batches.
- Queue health examines at most 1,000 rows in each retention walk after the start of the walk.
  Behind more kept rows than that, row lag is null on that poll. The next poll starts after the kept
  rows that the earlier poll passed, while none of them can become eligible.
- A cleanup that has tasks past both row windows and did not complete a pass for longer than
  `row_retention_lag_ms` plus `terminal_cleanup_interval_ms` raises the degraded reason
  `terminal-cleanup-stalled`. It does not depend on the walks.
- A pass whose last batch filled, or that deleted tasks and ended with a main position, sets
  `maintenance_state.terminal_cleanup_backlog_since`, or keeps its earlier value. A pass that deletes
  nothing sets no backlog. The next pass is then due after the follow-up delay of five seconds, or after
  `terminal_cleanup_interval_ms` when that is shorter. The dashboard's `due` flag for the routine
  uses the same delay.
- A successful pass that ends without a full batch clears the column.
- The `queue_health_v1` document reports the column as `terminal_cleanup_backlog_since`. Go,
  Python, Rust, Ruby, Java, and .NET return that key. TypeScript `Queue.health()` maps it to
  `terminalCleanupBacklogSince`.
- A backlog older than `terminal_cleanup_backlog_ms` raises the degraded reason
  `terminal-cleanup-backlog`. Its `observed` value is the backlog's age in milliseconds.
- Each `terminal_storage` row in `maintenance_run` records the rows its pass deleted.

More detail: [Task lifecycle: Retention health](../architecture/lifecycle.md#retention-health), [Task lifecycle: Health policy](../architecture/lifecycle.md#health-policy), [Task lifecycle: Background routines](../architecture/lifecycle.md#background-routines), and [Operations: Maintenance and health bounds](../architecture/operations.md#maintenance-and-health-bounds).

</details>

## Read the lag of schedule runs

Only the daily history pass deletes schedule runs. Thus an expired schedule run can wait almost one
day before deletion.

**Example.** A schedule run passes its window at 04:00. The next history pass runs at 03:00 on the
next day.

1. From 04:00 until 03:00, the expired run waits. This is the usual behavior, so queue health does
   not report it.
2. At 03:00, the pass runs and deletes the run.
3. If that pass does not start, its due time passes and expired runs remain.
4. When this delay is longer than the lag limit, queue health reports schedule-run lag.

Queue health measures schedule runs against the daily pass. It reports them if the latest pass left
late rows. It also reports them if the next pass is late and expired runs remain.

<details>
<summary>Reference: schedule-run lag</summary>

`queue_health_v1` computes two internal lags:

- `schedule_occurrence_pass_lag_ms` measures the oldest run the latest pass should have deleted,
  as of that pass's start.
- `schedule_occurrence_due_lag_ms` is the time since the first scheduled pass after the latest start
  fell due.

`evaluate_queue_health_v1` reports schedule runs when either holds:

1. The pass lag exceeds `row_retention_lag_ms`.
2. The due lag exceeds `row_retention_lag_ms` while `schedule_occurrence_lag_ms` is above 0.

Between on-time passes, expired runs alone do not degrade health.

More detail: [Task lifecycle: Schedule run retention lag](../architecture/lifecycle.md#schedule-run-retention-lag).

</details>

## Clear past-day rows from the default partitions

A default partition catches history rows when no daily partition exists for them. Partition
preparation creates the current UTC day and the days after it. It never creates a past day. Thus,
after a gap in preparation, the rows of the past days stay in the default partitions.

**Example.** No worker runs maintenance for ten days. Before the gap, preparation created the
partitions of the next few days only.

1. After those days, the events and attempts of each day go to the default partitions.
2. The workers start again. Preparation creates the current day and the days after it. The rows of
   the past days stay in the default partitions, and queue health reports them.
3. When the window of those rows ends, the history pass deletes a limited number of them. Expired
   rows remain, so the pass is incomplete, and the next maintenance pass deletes more.
4. When no expired row remains, the history pass completes.

Usually, you can let retention delete these rows. Each pass deletes a limited number of them, and
the pass repeats until no expired row remains. For a shorter drain, raise the row limit of the
default partitions.

You can also move the rows of one past day into a daily partition now. Do this only in a maintenance
window. While the move copies the rows, it holds an exclusive lock on both history tables. Each
claim, completion, and enqueue that writes history waits until the move commits. Thus the queue
stops for the time of the copy, and a day with many rows stops it for longer.

<details>
<summary>Reference: past-day rows in the default partitions</summary>

**What stays.** `prepare_history_partitions_v1` creates days from the current UTC day to the end of
its horizon, and never a past day. A row of a past day stays in `task_event_default` or
`attempt_history_default`. Queue health reports the degraded reason `default-history-rows`.

**Drain by retention.**

- `retain_history_v1` deletes expired rows through `prune_default_history_v1`, at most
  `default_partition_rows_per_pass` rows of each parent in each pass. The default is 10,000, and
  the accepted values are 1 to 1,000,000.
- A pass that leaves an expired row in a default partition is `incomplete`. It does not set
  `maintenance_state.last_completed_local_date`, so the routine stays due on that local date.
- Thus each later `run_maintenance_v1` call after `history_retention_local_time` deletes up to
  `default_partition_rows_per_pass` more rows of each parent. Each worker offers that call at its
  maintenance routine interval.
- The rollup and cold export interlocks also hold the cutoff of these rows.

**Move by partition creation.** `create_history_day_v1(p_day date)` moves the rows of one UTC day:

- It takes `ACCESS EXCLUSIVE` on the `attempt_history` and `task_event` parents and on both default
  partitions. It holds the locks for the full copy, until the transaction commits.
- It copies the rows of the day to a temporary table, deletes them from the default partition,
  creates the day partition, and inserts the rows. The time grows with the rows of the day.
- If both partitions of the day exist, it changes nothing.
- Workhorse sets no `lock_timeout` for a direct call. With the default `lock_timeout` of 0, the
  call waits for each lock without a limit. While it waits, the history writes that arrive after it
  wait behind it.
- `create_history_day_v1` is an internal helper in `protocol/v1/governed-surface.json`, not a
  governed function. A release can change it.

**Procedure.** In a maintenance window, for each past day:

1. Start a transaction.
2. Run `SET LOCAL lock_timeout = '250ms'`.
3. Run `SELECT workhorse.create_history_day_v1(date 'YYYY-MM-DD')`.
4. Commit. If the call fails with `55P03` or `40P01`, run the transaction again.

More detail: [Task lifecycle: Background routines](../architecture/lifecycle.md#background-routines), [Data model: Partition DDL locks](../architecture/data-model.md#partition-ddl-locks), [Data model: Partition DDL lock order](../architecture/data-model.md#partition-ddl-lock-order), [Data model: Retention](../architecture/data-model.md#retention-2), and [Data model: `retention_policy`](../architecture/data-model.md#retention_policy).

</details>

## Do not delete tasks yourself

The cleanup routines apply the rules on this page. Raw SQL ignores these rules.

**Example.** An engineer sees that the `task` table becomes large. The event window is 14 days.

1. With raw SQL, the engineer deletes each task that finished more than three days ago.
2. PostgreSQL also deletes the events and attempts of those tasks.
3. One week later, an operator looks for one of those tasks. The task and its events are gone, but
   the event window promised to keep the events.

Do not write your own `DELETE FROM task WHERE ...`. It deletes the kept history of each task. It can
also delete evidence before the rollup summarizes it.

<details>
<summary>Reference: identity deletion</summary>

- `task_event.task_id` and `attempt_history.task_id` reference `task.id` with `ON DELETE CASCADE`.
  Direct identity deletion therefore deletes that history too.
- `prune_terminal_tasks_v1` excludes identities with retained history.
- `prune_terminal_storage_v1` deletes a terminal identity only behind the retained-through
  watermark, which advances once both history categories are clear before their cutoffs.
- Direct application SQL that deletes package-owned `task` rows is unsupported.

More detail: [Data model: Attribution and identity deletion](../architecture/data-model.md#attribution-and-identity-deletion).

</details>

## Run VACUUM after the task table empties

After cleanup deletes every task, PostgreSQL can record a `task` table with pages but no rows.
An `ANALYZE` of the empty table or a `VACUUM` that cannot remove the empty pages can cause this.
A large enqueue can then be slow.

**Example.** In a staging database, cleanup deletes the last finished tasks.

1. Before autovacuum removes the empty pages, an operator runs `ANALYZE` on the database.
2. A deployment enqueues many `invoice.send` tasks on the `emails` queue, in large calls.
3. Each insert reads more of an index than the insert before it. Each call takes longer than the
   call before it.
4. The calls commit, but autovacuum has not analyzed the table yet. The next call is still slow.
5. The operator runs `ANALYZE workhorse.task` now that the table holds rows. The next call is fast.

Before a large enqueue, run `workhorse health`. A warning about the table size indicates a risk.
It does not tell you which index PostgreSQL uses. If the table is empty, run
`VACUUM (ANALYZE) workhorse.task` and check that PostgreSQL removed the empty pages.
If the table holds rows again, run `ANALYZE workhorse.task`. Keep autovacuum on for the `task` table.

<details>
<summary>Reference: planner statistics of an empty task table</summary>

- The CLI warns on standard error if `reltuples` is 0 and `relpages` is above 0 for `workhorse.task`.
  The warning does not change the verdict or exit code. An `ANALYZE` after a `DELETE` of every
  row can store these values. A `VACUUM` that cannot truncate the table can also store them.
  A lock conflict, an old snapshot, or `vacuum_truncate` set to off can stop truncation.
- In that state, the foreign key check of each task insert can use `task_created_retention_idx`, not
  `task_pkey`. Each check then reads all of that index.
- With the defaults and 0 stored rows, more than 50 committed row changes make the table eligible
  for automatic analysis. This does not guarantee when PostgreSQL updates the statistics.
- After `VACUUM (ANALYZE) workhorse.task`, check that `relpages` is 0. If not, remove the cause
  that stops truncation and run the command again.

More detail: [Operations: Planner statistics of an empty task table](../architecture/operations.md#planner-statistics-of-an-empty-task-table).

</details>

## Next

- [320-statistics.md](320-statistics.md) — the watermark that controls cleanup
- [340-redrive.md](340-redrive.md) — why some failed tasks stay longer
- [010-tasks-and-state.md](010-tasks-and-state.md) — which tables hold which data

---

Exact windows, limits, and health fields:
[`architecture/data-model.md`](../architecture/data-model.md#retention_policy).
