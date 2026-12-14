# How do I give my statistics and settings to my own AI for advice?

<!-- scenario-names: billing, invoice.send, errorLoadByHour -->

Workhorse keeps rolling statistics for each queue and task type
([320-statistics.md](320-statistics.md)), and it keeps the settings that control them in several
places: rate limits, concurrency policies, budgets, worker reports, and the values on each task. The
statistics export puts both into one document, with the source of each setting. You give the
document to your own AI, and the AI tells you what to change. Workhorse supplies the data only. It
does not analyze the data, and it does not apply a change.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/statistics-export-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/statistics-export-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/statistics-export-dark.png">
  <img src="../../site/public/diagrams/statistics-export-light.png" width="800" alt="Settings saves a zip file with JSON and CSV. The CLI writes JSON. Check coverage before you share either export.">
</picture>

## Download the export from the Settings page

**Example.** The `billing` queue falls behind each afternoon, and an operator wants advice about its
rate limit.

1. The operator opens Settings and selects **Export statistics** in the last section.
2. The operator keeps the 7-day window and the default check boxes, and selects **Export**.
3. The browser saves one zip file with `export.json`, one CSV file for each table, and `README.md`.
4. The operator gives the zip file and the example prompt below to an AI.
5. The AI compares the afternoon hours of `invoice.send` with the rate limit of `billing`, and
   suggests a new limit with its evidence.

The dialog reads the export once and builds the files in the browser. It offers hour buckets for 1,
7, or 14 days, and it disables a window longer than the hour-row retention. The README and the dialog
show the interval that the statistics really cover, because a retention setting does not show which
buckets still exist.

<details>
<summary>Reference: dialog and zip file</summary>

| Option                                                       | Default | Effect                                                           |
| ------------------------------------------------------------ | ------- | ---------------------------------------------------------------- |
| Window                                                       | 7 days  | 1, 7, or 14 days of hour buckets                                 |
| Use aliases for queue, task type, budget and namespace names | off     | names become `q1`, `t1`, `b1`, `n1`                              |
| Include application error names                              | off     | off: application error names become `AppError<errorId>`          |
| Include error messages                                       | off     | adds the error message of the latest attempt, cut to 2,048 bytes |

- Zip file: `workhorse-stats-<generatedAt>.zip`, stored without compression. The colons of
  `generatedAt` become hyphens in the file name.
- Alias map: `workhorse-stats-<generatedAt>-aliases.csv`, a separate download. The zip file never
  holds it.
- CSV files: UTF-8 without a byte order mark, CRLF line ends, a header row. A text that starts with
  `=`, `+`, `-`, `@`, a tab, CR, or LF gets a leading apostrophe.

More detail: [Dashboard: Statistics export](../architecture/dashboard.md#statistics-export).

</details>

## Write the export from the CLI

An agent or a script runs `workhorse admin stats-export`. It writes the same `export.json` as the
browser, from the same writer, to standard output or to a file. Day buckets and windows longer than
14 days are available only here.

```sh
workhorse admin stats-export --window-days 30 --output export.json
workhorse admin stats-export --grain day --window-days 365 --alias-labels --alias-map aliases.csv
```

The CLI checks its flags before it reads, and it refuses a value out of range. The read runs in its
own read-only transaction with its own statement timeout. A partial answer is not an error.

<details>
<summary>Reference: CLI flags and exit codes</summary>

| Flag                       | Default         | Range or effect                                                        |
| -------------------------- | --------------- | ---------------------------------------------------------------------- |
| `--window-days <n>`        | 7               | 1 to 90 for hour grain, 1 to 400 for day grain                         |
| `--grain hour\|day`        | `hour`          |                                                                        |
| `--pair-limit <n>`         | 50              | 1 to 200                                                               |
| `--alias-labels`           | off             | aliases for queue, task type, budget and namespace names               |
| `--include-error-names`    | off             | keeps application error names                                          |
| `--include-error-messages` | off             | adds error messages                                                    |
| `--alias-map <file>`       | none            | a regular file, not the export file, standard output or standard error |
| `--timeout-ms <n>`         | 15,000          | 1,000 to 600,000                                                       |
| `--output <file>`          | standard output |                                                                        |

- Exit 0: the export, also when it is partial.
- Exit 1: the read exceeded `--timeout-ms`, or the file is over 16 MiB after every size cut.
- Exit 64: a usage error, such as a value out of range or a refused alias-map path.

If the `--output` or `--alias-map` file does not exist, the CLI creates it. It refuses a symbolic
link to a missing file with exit 64 and creates no file. Give the path of the file. If the export
fails, the CLI removes only a file that it created.

More detail: [Dashboard: Statistics export](../architecture/dashboard.md#statistics-export).

</details>

## Read what the export covers

Each table has a fixed row limit, so a large database gives a smaller export, not an error. The
`coverage` section says what the export holds and what it misses: the interval of the statistics,
the first bucket that still exists, the reads that hit their limit, and the rows that the size
budget removed. Settings are current values, and they can differ from the values that were in
effect during the window.

For a task that names a budget, `taskSettings.budgetCost` gives the cost of each start. Compare it
with the burst in `budgets` to find tasks that cannot start at the current limit.

The error tables read only the newest recorded attempts. At about 3,500 failing attempts an hour,
they cover about 14 hours. So compare error hours with statistics hours only inside the error-hour
interval that `coverage` gives.

<details>
<summary>Reference: limits and intervals</summary>

| Read                 | Limit                                                |
| -------------------- | ---------------------------------------------------- |
| Stats rows           | 200,000 rows read, 20,000 rows exported              |
| Task rows            | 100,000, newest first, in the last 24 hours          |
| Attempt rows         | 50,000, newest first, in the last 24 hours           |
| Live rows            | 200,000 for each runtime table, lowest task ID first |
| Budget active leases | 1,001 entries for each of the first 100 budgets      |
| Queues and budgets   | 2,000 rows each                                      |
| Error identities     | 2,000, the overflow identity included                |
| Workers              | 1,000, with 32 queue ids each                        |
| Worker queue counts  | every queue of each live worker                      |

- `coverage.stats.from` to `coverage.stats.to`: inside it, a missing (bucket, pair) row means zero
  tasks and no attempts, but only from `coverage.stats.earliestBucket` on.
- Before `coverage.stats.earliestBucket`, a bucket can be unavailable, not idle. Retention can have
  deleted it, and the rollup does not rebuild a deleted bucket when `statisticsRetentionDays` rises.
  So `coverage.stats.from` can be before `coverage.stats.earliestBucket`.
- `coverage.observed.errorHours`: complete UTC hours; inside it, a missing (hour, pair, error) row
  means zero failing attempts.
- `taskSettings.budgetCost` is null without a named budget. The default with a budget is 1.
- Size budget: 15,000,000 bytes in SQL and 16 MiB for the final file. A cut is listed in
  `coverage.size.truncated`.

More detail: [Dashboard: Statistics export](../architecture/dashboard.md#statistics-export).

</details>

## Keep names private

Queue, task type, budget and namespace names are your application's own names by default, because
advice about q3 and t7 is hard to apply to your code. Select aliases when you must hide them,
and keep the alias map to read the advice back. Application error names are aliases by default,
because an application can put any text in an error name. By default the export holds no error messages. Error
names and error messages come from your application, and they can contain customer data, secrets, and
host names. Workhorse does not remove them.

The export never holds task payloads, results, checkpoint values, concurrency keys, pause reasons,
operator identities, or stored worker identifiers.

<details>
<summary>Reference: aliases</summary>

- Queues: `q<queueId>`. Task types: `t1`, `t2`, ... by load. Budgets and namespaces: `b1`, `n1`, ...
  by the rows that refer to them.
- Application error names: `AppError<errorId>`. The names that Workhorse writes stay readable.
- The aliases are stable within one export only.

More detail: [Dashboard: Statistics export](../architecture/dashboard.md#statistics-export).

</details>

## Ask your AI

Give the files and a prompt that asks for evidence. The README of the zip file repeats this prompt.

```text
You help me tune a Workhorse deployment. Workhorse is a durable task queue on PostgreSQL.
The attached files are a statistics export of one database. Read README.md first: it defines
each table and column, the coverage rules, and the settings that the export cannot see.

1. For each queue, compare the load in stats (enqueued, attempts, waitP95Ms) with the capacity:
   queues.liveWorkerSlots, queues.maxActive, queues.rateLimit, queues.availableTokens, and
   backlog.ready.
2. Find rate-limit pressure: hours where waits grow while enqueued stays high. Use errorsHourly
   with stats for the same pairId and hourStart = bucketStart, and only inside
   coverage.observed.errorHours.
3. Check retries: retryRatio, attemptRetry, attemptLeaseExpired, attemptDeadlineOrTimeout,
   maxAttempts, retryPolicy and executionTimeoutMs in taskSettings, and the default retry policy
   of each queue in queues.defaultRetryPolicy.
4. For each change, name the setting, its current value and source, the new value, the evidence
   (table, pairId, hours), and the risk.

Do not change a setting that README.md lists as not visible; ask me for its value. Say which
conclusions the coverage section limits.
```

Step 2 of the prompt matches error bursts with the hourly load. The function `errorLoadByHour` does
the same match in code. It keeps only the hours inside both the error-hour interval and the
statistics interval:

```js
function errorLoadByHour(file) {
  const table = (name) =>
    file.tables[name].rows.map((row) =>
      Object.fromEntries(file.tables[name].columns.map((column, at) => [column.name, row[at]])),
    );
  const hours = file.coverage.observed.errorHours;
  const stats = file.coverage.stats;
  const load = new Map(table("stats").map((row) => [`${row.pairId} ${row.bucketStart}`, row]));
  return table("errorsHourly")
    .filter((row) => row.hourStart >= hours.from && row.hourStart < hours.to)
    .filter((row) => row.hourStart >= stats.from && row.hourStart < stats.to)
    .map((row) => {
      const hour = load.get(`${row.pairId} ${row.hourStart}`);
      return {
        pairId: row.pairId,
        hourStart: row.hourStart,
        failingAttempts: row.attempts,
        attempts: hour ? hour.attempts : 0,
        waitP95Ms: hour ? hour.waitP95Ms : null,
      };
    });
}
```

Some settings are in worker processes and are not stored: worker cohorts, the worker retry-delay
override, the connection pool size, the schedule catch-up limit, and workers that do not register.
The README lists them, so the AI can ask you for them.

## Next

- [320-statistics.md](320-statistics.md) — where the rolling statistics come from
- [250-rate-limits.md](250-rate-limits.md) — the rate limits that the advice can change
- [385-agent-integration.md](385-agent-integration.md) — how an agent runs Workhorse commands

---

Column contract, limits, and size budget:
[`architecture/dashboard.md`](../architecture/dashboard.md#statistics-export).
