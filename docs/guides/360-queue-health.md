# How do I know the queue is healthy?

<!-- scenario-names: billing, invoice-7 -->

A health check tells you if the queue does its work on time. `Queue.health()` returns one snapshot
of the queue: backlog depths, lease state, external waits, statistics, retention progress, and
admission pressure. Workhorse adds a verdict to the snapshot: `healthy`, `degraded`, or `critical`. For each budget that the queue
exceeds, the verdict gives a reason that a program can read.

## Read the whole queue at one instant

**Example.** A health report reads queue `billing` with two separate queries. Worker A stopped, and
its lease on task `invoice-7` expired. A lease is the time in which one worker owns a running task.

1. At 0 ms, the report counts expired leases. It finds `invoice-7`.
2. At 3 ms, recovery makes `invoice-7` ready again. Recovery is the part of the worker tick that
   gives expired leases back to the queue.
3. At 5 ms, the report counts tasks by state. It counts `invoice-7` as ready.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/queue-health-snapshot-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/queue-health-snapshot-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/queue-health-snapshot-dark.png">
  <img src="../../site/public/diagrams/queue-health-snapshot-light.png" width="960" alt="Two queries can report a problem that does not exist; one statement cannot">
</picture>

The report shows an expired lease and also the result of its recovery. The queue has no problem,
but the report shows one.

To prevent this result, Workhorse reads all exact values in one SQL statement. PostgreSQL gives one
statement one consistent view of the database. Thus every count, depth, and watermark in the
snapshot is from the same instant. The snapshot gives this instant as `capturedAt`.

<details>
<summary>Reference: the snapshot function</summary>

`queue_health_v1(p_rejected_since timestamptz)` returns the snapshot. These SDK methods call it:

- TypeScript `Queue.health()`;
- Go `Queue.Health()`;
- Python `Queue.health()` and `AsyncQueue.health()`.

The Rust and Ruby clients call it through `queue.health()` and `queue.health`. Java calls
`Queue.health()`, and Kotlin calls `healthSuspend()`. C# calls `Queue.HealthAsync()`.

One MVCC snapshot covers the verified schema version, state counts, and dispatch depths. It also
covers dependency, child, deadline, timeout, promotion, concurrency, rate-limit, rollup, and
retention pressure.

| Field                  | Meaning                                                            |
| ---------------------- | ------------------------------------------------------------------ |
| `capturedAt`           | PostgreSQL's transaction timestamp for the statement.              |
| `historyPartitionDays` | Whether each required daily history partition exists.              |
| `budgets`              | The thresholds PostgreSQL used for this snapshot's verdict.        |
| `observations`         | Statistics read after the snapshot. They are not exact. See below. |

`queue_health_v1` disables JIT for itself.

More detail: [Task lifecycle: Health snapshot](../architecture/lifecycle.md#health-snapshot).

</details>

## Tell exact values from statistics

Some values in the report are not exact facts. PostgreSQL collects table statistics in the
background. Table sizes, dead-row estimates, and vacuum times come from these statistics, so they
can be late.

**Example.** Retention deletes a large batch of old rows from the history of `billing`.

1. The exact counts in the next snapshot become smaller immediately.
2. The estimate of dead rows for that table continues to show the old value.
3. The estimate changes when the PostgreSQL statistics collector flushes.

The report keeps the two kinds of values apart. Exact values are at the top level of `QueueHealth`.
Values from the PostgreSQL statistics are under `observations`, and they can be late. If a value
under `observations` is different from an exact count, use the exact count.

<details>
<summary>Reference: observations</summary>

`QueueHealth.observations` holds:

- per-relation size and tuple statistics from `pg_stat_user_tables`, summed across
  `pg_partition_tree`;
- `oldestTransactionAgeMs` and `lockWaitCount` from `pg_stat_activity`;
- `pg_notification_queue_usage()`.

`queue_health_v1` reads them after the correctness snapshot, in the same function call. They can be
late until the statistics collector flushes.

More detail: [Task lifecycle: Observations](../architecture/lifecycle.md#observations).

</details>

## Poll health on a long history

A health poll must not scan every old task. If it does, each poll becomes slower as the history
grows.

**Example.** Queue `billing` runs for two years. Its history has millions of finished tasks, and a
few hundred live tasks.

1. The snapshot counts the live tasks exactly.
2. The snapshot counts finished tasks until it reaches a limit.
3. At the limit, it stops. It reports the limit as a lower bound and sets `terminalCountsCapped`.

The count of statistics buckets has the same limit. Thus the cost of the snapshot follows the live
work, not the full history.

The snapshot also finds the oldest finished task that cleanup can delete, so that it can report
retention lag. It walks the finished tasks from the oldest, and it stops at the first task that is
inside its windows. It also stops at the tasks whose history daily retention has not passed. Thus a
history pass that stops does not make each poll read the tasks behind it. The walk also reads the
tasks that cleanup keeps on purpose past their windows, for example a task with an enqueue key that
lives longer than the task window, but it stops after 1,000 tasks. If more kept tasks come first, the
walk reports no lag, also when a task behind them is overdue. A terminal cleanup backlog then shows
a late cleanup.

Rejected signal deliveries and rejected human decisions use a recent time window, not the full
retained history. The window keeps the value relevant to current operation. It also lets a partial
index skip unrelated task events during each health poll.

<details>
<summary>Reference: scan caps and windows</summary>

| Value                                  | Bound                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live-state counts and depths           | Exact. Read from `task_runtime`.                                                                                                                                                                                                                                                                                                                  |
| Terminal state counts (`task_outcome`) | Exact up to `HEALTH_HISTORY_SCAN_LIMIT` (100,000). `terminalCountsCapped`.                                                                                                                                                                                                                                                                        |
| `task_stat_bucket` count               | Exact up to 100,000. `statistics.bucketsCapped`.                                                                                                                                                                                                                                                                                                  |
| `externalWaits` pending and rejected   | Exact up to 10,000 each. `externalWaits.capped`.                                                                                                                                                                                                                                                                                                  |
| Default history partition rows         | Exact through 10,000. `defaultHistoryRowsCapped` marks 10,001 a lower bound.                                                                                                                                                                                                                                                                      |
| Terminal retention boundaries          | Walk `task_created_retention_idx` and the outcome retention indexes. Each walk stops at its cutoff, at `history_retained_before`, at the first row that cannot be due before the earliest due instant, and after `terminal_retention_walk_rows_internal_v1()` (1,000) rows. A walk that reaches the cap with no eligible row reports no boundary. |

A capped value is a lower bound that is exact until the cap.

**Rejected deliveries.** `externalWaits.rejectedDeliveries` counts `signal_rejected` and
`human_wait_rejected` events since `p_rejected_since`. The SDKs pass
`EXTERNAL_WAIT_REJECTION_WINDOW_MS` (86,400,000 ms, 24 hours) before now. The SQL default is also
one day. The partial index `task_event_rejected_delivery_idx` covers only those two event types.

More detail: [Task lifecycle: Snapshot cost](../architecture/lifecycle.md#snapshot-cost), [Task lifecycle: External wait health](../architecture/lifecycle.md#external-wait-health), and [Task lifecycle: Retention health](../architecture/lifecycle.md#retention-health).

</details>

## Act on the verdict and its reasons

A raw number is useful only if you know its normal value. A health budget gives that normal value.
A budget is the limit to which a value can increase before it is a problem. Each budget is large
compared to the interval of the work that it watches. Thus a small delay does not cause an alert.

**Example.** A bad deployment stops all workers of queue `billing`.

1. Scheduled tasks become due. No worker tick moves them to `ready`.
2. The oldest due task waits longer than its budget. The verdict becomes `critical`, with the
   reason `stalled-promotion`.
3. The leases of the tasks that were running expire. No worker tick recovers them.
4. The verdict adds a second critical reason, `expired-leases`.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/queue-health-verdict-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/queue-health-verdict-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/queue-health-verdict-dark.png">
  <img src="../../site/public/diagrams/queue-health-verdict-light.png" width="960" alt="The verdict collects one reason for each budget that the queue exceeds">
</picture>

Each reason has a stable code, the observed value, and the budget that the value exceeds. The codes
have two severities:

- **Critical** means that work stops or that Workhorse loses work now. For example, a lease
  expired, an external wait is late, scheduled tasks do not become ready, or daily history storage
  is missing.
- **Degraded** means that the queue runs, but a problem costs storage or throughput. For example,
  the statistics rollup stopped, retention cleanup is late, or terminal cleanup is too slow.
  Other examples are history rows in fallback storage, a maintenance routine or a schedule that
  fails on each pass, or ready tasks that a concurrency or rate-limit policy holds back.

The codes are stable strings. Thus your automation can use the code and does not have to parse
text. If the queue exceeds a budget, `workhorse health --json` exits with a non-zero code.

```ts
const health = await queue.health();
if (health.status.level !== "healthy") {
  for (const reason of health.status.reasons) {
    console.warn(reason.code, reason.observed, reason.budget);
  }
}
```

Each client returns the same reason codes and the same `capped` lower-bound markers.

<details>
<summary>Reference: verdict and reason codes</summary>

`evaluate_queue_health_v1(snapshot, policy)` produces `status.level` and `status.reasons`.

- `level` is `critical` if any reason is critical, `degraded` if any reason exists, else `healthy`.
- Each reason is `{ code, severity, observed, budget }`.
- Queue admission codes add `queue`. `budget-blocked` adds `budgetName`. `retention-lag` adds
  `category`. `maintenance-failing` adds `routine`.
- `maintenance-failing` has the budget 2: its `observed` value counts the newest runs of the
  routine that failed one after another after its last completion, so one or two failed runs do not
  change the verdict.
- `schedule-failing` has the budget 0: its `observed` value counts the enabled schedules with a
  stored error. The next schedule pass that fires a schedule clears its error.
- `terminal-cleanup-stalled` has the budget `row_retention_lag_ms` plus
  `terminal_cleanup_interval_ms`. Its `observed` value is the milliseconds since terminal cleanup
  last completed a pass while finished tasks exist. Before a first completion, it counts from when
  the first finished task passed both of its row windows. It does not depend on the retention
  walks.
- No reason reads `observations.oldestTransactionAgeMs`, the age of the oldest open transaction in
  the database. Read it there, or in `pg_stat_activity`.

| Code                          | Severity | Raised when                                                                          |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------ |
| `expired-leases`              | critical | Any lease has expired.                                                               |
| `overdue-deadlines`           | critical | Any deadline is overdue.                                                             |
| `overdue-execution-timeouts`  | critical | Any execution timeout is overdue.                                                    |
| `overdue-external-waits`      | critical | Any signal or human wait is past its deadline.                                       |
| `stalled-promotion`           | critical | The oldest due scheduled runtime exceeds `promotionLagMs`.                           |
| `missing-history-partitions`  | critical | A partition side is absent for the current day or the three days after.              |
| `rollup-stalled`              | degraded | Rollup lag exceeds `rollupStalledLagMs`.                                             |
| `retention-lag`               | degraded | A retention category's cleanup lag exceeds its budget.                               |
| `terminal-cleanup-backlog`    | degraded | A terminal cleanup backlog has lasted longer than `terminalCleanupBacklogMs`.        |
| `terminal-cleanup-stalled`    | degraded | Terminal cleanup has work and did not complete a pass within its budget.             |
| `eligible-history-partitions` | degraded | Fully eligible event and attempt partitions exceed the budget.                       |
| `default-history-rows`        | degraded | Any row sits in a default history partition.                                         |
| `maintenance-failing`         | degraded | Three recorded runs of a routine failed one after another after its last completion. |
| `schedule-failing`            | degraded | An enabled schedule stored an error in its last schedule pass.                       |
| `concurrency-blocked`         | degraded | A concurrency policy holds ready tasks back.                                         |
| `rate-limit-throttled`        | degraded | A rate limit holds ready tasks back.                                                 |
| `budget-blocked`              | degraded | A shared budget holds ready tasks back.                                              |

Promotion and expired-lease recovery are the two phases of the worker tick, `tick_v1`.

**Clients.** TypeScript `Queue.health()` returns a typed `QueueHealth` object. Go, Python, and Rust
return the document as a map type named `QueueHealth`. Ruby returns it as a `Hash`. Java returns a
`QueueHealth` record whose `snapshot()` holds the document as one map. C# returns a `QueueHealth`
record whose `Snapshot` holds the document as one `IReadOnlyDictionary<string, JsonElement>`.

**CLI.** `workhorse health --json` writes the same `QueueHealth` object. `workhorse health` exits 2
when the level is not `healthy`, with or without `--json`. A separate warning on standard error
about the planner statistics of `workhorse.task` does not change the verdict or the exit code.

More detail: [Task lifecycle: Health verdict](../architecture/lifecycle.md#health-verdict), [Task lifecycle: Health snapshot](../architecture/lifecycle.md#health-snapshot), [Task lifecycle: Maintenance cadence](../architecture/lifecycle.md#maintenance-cadence), [Schema and SQL protocol: JVM queue](../architecture/schema-and-protocol.md#jvm-queue), and [Schema and SQL protocol: .NET queue](../architecture/schema-and-protocol.md#net-queue).

</details>

## Change a health budget

PostgreSQL keeps the budgets. Thus each SDK, the dashboard, and `workhorse health --json` get the
same verdict.

**Example.** The staging database for `billing` is slow, so the operator increases the promotion
budget.

1. The operator overrides `promotion_lag_ms`. PostgreSQL records the override.
2. Later, the application syncs its default budgets. PostgreSQL stores them as application
   defaults. The value of the operator stays in effect.
3. The `budgets` field of the next snapshot shows the value of the operator, because PostgreSQL
   used it.

An application sync records defaults. An operator override stays in effect after each later sync.
The `budgets` field shows the budget that each reason uses. Thus your automation can explain a
reason and does not have to find which process set the budget.

<details>
<summary>Reference: health policy</summary>

`queue_health_policy` is a single row keyed by `singleton`.

| Column                        | Default                  | `QueueHealth.budgets` field |
| ----------------------------- | ------------------------ | --------------------------- |
| `promotion_lag_ms`            | 10,000 milliseconds      | `promotionLagMs`            |
| `rollup_stalled_lag_ms`       | 1,800,000 milliseconds   | `rollupStalledLagMs`        |
| `row_retention_lag_ms`        | 21,600,000 milliseconds  | `rowRetentionLagMs`         |
| `partition_retention_lag_ms`  | 172,800,000 milliseconds | `partitionRetentionLagMs`   |
| `eligible_history_partitions` | 2 partitions             | `eligibleHistoryPartitions` |
| `terminal_cleanup_backlog_ms` | 21,600,000 milliseconds  | `terminalCleanupBacklogMs`  |

| Function                          | Behavior                                                                                      |
| --------------------------------- | --------------------------------------------------------------------------------------------- |
| `sync_queue_health_policy_v2`     | Seeds application values without replacing overrides unless `p_force` is true.                |
| `sync_queue_health_policy_v1`     | Retained. Seeds the other five values; `p_force` also restores `terminal_cleanup_backlog_ms`. |
| `override_queue_health_policy_v1` | Accepts named non-negative integer values.                                                    |
| `revert_queue_health_policy_v1`   | Restores named application defaults.                                                          |
| `get_queue_health_policy_v1`      | Returns the policy row.                                                                       |

`operator_overrides` records which values an operator set. Callers cannot supply per-call
thresholds.

More detail: [Task lifecycle: Health policy](../architecture/lifecycle.md#health-policy).

</details>

## Report Workhorse to a .NET health check

A .NET host reports the health of its process through health checks. The `Workhorse.Hosting`
package adds a health check named `workhorse`. It tells if this process can use Workhorse. It does
not tell if the queue does its work on time, as `Queue.health()` does.

**Example.** A .NET worker process serves the queue `billing`. The orchestrator of the process reads
its health endpoint.

1. At start, the process adds the check with `AddHealthChecks().AddWorkhorse()`.
2. The database is available and the schema is compatible, so the check reports `Healthy`.
3. Later, a migration installs a schema that is too new for the client. The next check reports
   `Unhealthy`.
4. The orchestrator reports the process as unhealthy, with the description of the check.

Thus, the check reports the state of the connection, the schema, and the hosted worker of one
process. Use `Queue.health()` for the verdict about the queue.

<details>
<summary>Reference: the .NET health check</summary>

`IHealthChecksBuilder.AddWorkhorse()` registers the check `workhorse`. Each run opens a new
connection and runs the compatibility query. The check reports the failure status of the
registration, `Unhealthy` by default, in these conditions:

1. The database is unavailable.
2. The schema is not compatible with the client.
3. The hosted worker stopped without a stop request.
4. The hosted worker abandoned handlers at shutdown.

The last two conditions apply only in a process that calls `AddWorkhorseWorker`. The result data holds
`state`, and while a worker runs, also `workerId`, `queues`, and `paused`.

More detail: [Schema and SQL protocol: .NET hosting](../architecture/schema-and-protocol.md#net-hosting).

</details>

## Read health on the dashboard

The System page of the dashboard shows each health check with its status. Critical and degraded
checks are first, with advice to fix them.

**Example.** The workers of `billing` are stopped, as in the earlier example.

1. An operator opens the System page. The failed `stalled-promotion` check is first, with advice.
2. The checks that pass stay visible below it.
3. A minute later, the operator selects the last hour as the time range.
4. The Activity over time section shows the new range. The health checks show a new snapshot.

Some checks show a neutral state, not a failure. A rate limit shows "Start rate limited" when ready tasks
wait for tokens. A concurrency limit or a shared budget shows "Limiting" when it holds ready tasks
back. The dashboard does not show the verdict of the full queue. `QueueHealth.status` still holds
the verdict from the database.

The time range applies only to the Activity over time section. That section labels its
[statistics](320-statistics.md) as "Full + fast tiers". The health checks and the Current operations
section show the latest snapshot. When you change the range, the dashboard also reads a new
snapshot.

<details>
<summary>Reference: System page health</summary>

- `DashboardSystemPage.status` carries `level` and the raw reasons.
- The SPA lists all 17 reason-code checks through `systemHealthChecks`, including passing checks.
- It labels `rate-limit-throttled` as `Start rate limited`. It labels `concurrency-blocked` and
  `budget-blocked` as `Limiting`. Their protocol severity does not change.
- It does not display `status.level` or add thresholds.
- `dashboard_system_v1` calls `queue_health_v1()` once per invocation. Its `window` is `15m`, `1h`,
  or `24h`.
- Health checks carry a `Now` label. External-wait rejected deliveries keep their trailing-day
  scope whatever the window.

More detail: [Task lifecycle: System page](../architecture/lifecycle.md#system-page) and [Dashboard: System page](../architecture/dashboard.md#system-page).

</details>

## Next

- [320-statistics.md](320-statistics.md) — the rollup watermark that health watches
- [330-retention.md](330-retention.md) — the cleanup lag that health budgets watch
- [355-observability.md](355-observability.md) — export metrics instead of polling health

---

Exact fields, scan caps, budget defaults, and reason codes:
[`architecture/lifecycle.md`](../architecture/lifecycle.md#read-models-and-health).
