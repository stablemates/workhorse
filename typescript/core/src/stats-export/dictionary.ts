import type { StatsExportGrain, StatsExportTableName, StatsExportUnit } from "./document.js";

/** The meaning of one column. */
export interface StatsExportDictionaryColumn {
  unit: StatsExportUnit;
  grain: StatsExportGrain;
  meaning: string;
  /** What a null value means, for each kind of row. */
  null: string;
}

/** The meaning of one table and of each of its columns. */
export interface StatsExportDictionaryTable {
  meaning: string;
  columns: Record<string, StatsExportDictionaryColumn>;
}

/** The English data dictionary that {@link serializeExport} adds to each export file. */
export interface StatsExportDictionary {
  /** Rules that apply to the whole document. */
  rules: readonly string[];
  /** The meaning of each code that a cell can hold. */
  codes: Record<string, string>;
  /** The settings that Workhorse cannot see. An AI must ask the user for them. */
  notVisible: readonly string[];
  tables: Record<StatsExportTableName, StatsExportDictionaryTable>;
}

const never = "Never null.";
const pairId = {
  unit: "none",
  grain: "none",
  meaning: "The pair of this row. See the pairs table.",
  null: never,
} as const satisfies StatsExportDictionaryColumn;

function count(grain: StatsExportGrain, meaning: string): StatsExportDictionaryColumn {
  return { unit: "count", grain, meaning, null: never };
}

function setting(
  unit: StatsExportUnit,
  grain: StatsExportGrain,
  meaning: string,
  nullMeaning: string,
): StatsExportDictionaryColumn {
  return { unit, grain, meaning, null: nullMeaning };
}

/**
 * The data dictionary of export version 1.
 *
 * The text is English, so it does not come from SQL (ADR 0037). A unit test keeps its serialized
 * size at most 256 KiB and checks that it defines each column of the column fixture.
 */
export const STATS_EXPORT_DICTIONARY: StatsExportDictionary = {
  rules: [
    "Workhorse supplies this data only. Workhorse does not analyze it and does not apply a change from it.",
    "All times are UTC, with three fractional digits and Z. Each interval is half-open: [from, to).",
    "Each count is in the bucket of its own event time. The enqueue, the attempts and the terminal state of one task can be in different buckets, so the counts of one bucket do not balance.",
    "The last buckets of the stats window can still change by a small amount: the rollup writes its recent buckets again to include late commits.",
    "Inside [coverage.stats.from, coverage.stats.to), a missing (bucket, pair) row in stats means zero activity only from coverage.stats.earliestBucket on. Outside that interval the export has no data.",
    "A bucket before coverage.stats.earliestBucket can be unavailable, not idle: retention can have deleted it, and the rollup does not rebuild a deleted bucket when statisticsRetentionDays rises. Do not count such buckets as idle. If coverage.stats.earliestBucket is null, no bucket exists.",
    "Inside [coverage.observed.errorHours.from, coverage.observed.errorHours.to), a missing (hour, pair, error) row in errorsHourly means zero failing attempts.",
    "Settings are current values at generatedAt. They can differ from the values that were in effect during the window. A column whose name ends in UpdatedAt, ChangedAt or updatedAt shows the latest change that the source keeps, not a history.",
    "A rate limit, a concurrency policy and a budget come from the namespaced sync calls of the application. The source is sync:<namespace>. No operator override exists for them.",
    "queue_control rows (tier, pause, history switches, default retry policy) are operator state. queue_control.updated_at also changes on a pause or a history change, so controlUpdatedAt is the latest change of any of them. The first default retry policy call of a queue without a row creates the row, so controlUpdatedAt can also be the time of that call.",
    "A queue default retry policy (queues.defaultRetryPolicy) applies at enqueue only: an enqueue copies it into each new task of the queue whose request has no policy. A change of the default does not change a task that Workhorse accepted before. taskSettings.retryPolicy shows the stored policy and cannot tell a request policy from a copied default.",
    "attemptDurationMeanMs is a mean. The rollup keeps a sum of durations, not a sketch, so no duration percentile is available.",
    "The wait percentiles (waitP50Ms, waitP95Ms, waitP99Ms) come from a logarithmic sketch with a relative error of about 1 percent. A merged row merges the sketches, never the percentiles.",
    "A merged row (export overflow) computes attemptDurationMeanMs as the sum of durations over the sum of attempts, and retryRatio as the sum of attemptRetry over the sum of attempts. It never averages a mean or a ratio.",
    "No bucket records the tier that wrote it. queues.tierInWindow is the current tier only when the export can prove that the tier did not change since coverage.stats.from; otherwise it is unknown.",
    "Fast-tier attempts are derived from retry entries and terminal claims, and a fast-tier task keeps only its last ten retry entries, so attempt counts of a fast-tier queue can be low (attemptCoverage mayUndercount). The coverage values say that data can be missing, not how much.",
    "A full-tier wait needs both the claimed and the enqueued event. Event retention can delete the enqueued event of a delayed task before its first claim, so the waits of tasks that start later than the event retention are missing (waitCoverage missesLongDelays). A fast-tier first-claim sample is lost when the retry entries no longer hold attempt one and no recorded attempt exists (waitCoverage mayUndercount).",
    "The errors and errorsHourly tables come from recorded attempt history only. A fast-tier queue is in them only when it records attempts. They read at most 50,000 attempt rows, newest first. At about 3,500 attempts an hour, that is about 14 hours: compare error hours with stats hours inside coverage.observed.errorHours only.",
    "Queue, task type, budget and namespace names are the application's own names by default. When request.aliasLabels is true they are aliases (q1, t1, b1, n1). Application error names are aliases (AppError1, ...) unless request.includeErrorNames is true. Workhorse error names stay readable. The aliases are stable within one export only. The alias map is a separate file and is never part of this document.",
    "Error names and messages come from the application. They can contain customer data, secrets and host names. Workhorse does not remove them. An error message, when included, can repeat a queue name, a task type or an error name that an alias hides.",
    "Each text cell is cut so that its JSON form is at most 256 bytes (message: 2,048 bytes). A cut text ends with the character U+2026. pairId and errorId keep two cut names apart.",
    "Each read has a hard row limit. A hit limit never fails the export; the limitHit flags of coverage show it. When the export is larger than its size budget, rows are removed in a fixed order and coverage.size.truncated lists each cut.",
    "queueId, taskTypeId, budgetId and namespaceId are export-local numbers in byte order of the label key of the full stored name, assigned before any cut. Two names that are equal after the cut keep two ids. The label key of a name of at most 256 bytes is the name. The label key of a longer name is its first 256 bytes (cut on a character boundary), the character ':', and the SHA-256 digest of the full name in hexadecimal: at most 321 bytes. Where two pairs or two queues have the same load, the byte order of the label key breaks the tie. For names of at most 256 bytes, that is the byte order of the name. With aliases, the alias of a queue is q<queueId>, and budgets and namespaces get b<n> and n<n> by id.",
    "In a CSV file, a text that starts with =, +, -, @, a tab, a carriage return or a line feed gets a leading apostrophe, so that a spreadsheet does not run it as a formula. export.json keeps the exact value.",
  ],
  codes: {
    "pairKind named": "A real (queue, task type) pair.",
    "pairKind rollupOverflow":
      "The rollup's own __other__ row. The rollup folds the pairs past statistics_group_limit in each minute into it. A real task type with the name __other__ is in this row too; its attribution is lost.",
    "pairKind exportOverflow":
      "The pairs of one queue that the export folded because of request.pairLimit. taskType is null. One such pair per queue at most. The same pairId means the same set of task types in every table.",
    "pairKind queueOverflow":
      "The rows of every queue that the queues row limit (2,000) dropped. queue, queueId and taskType are null. One such pair per export at most; coverage.tables.queues.limitHit is true when it exists.",
    "errorKind builtin":
      "A name that Workhorse writes: DeadlineExceeded, DependencyCanceled, DependencyFailed, ExecutionTimeout, LeaseExpired, RedactedTaskError.",
    "errorKind application":
      "Each other stored name, as the application set it. A literal OtherError from the application is an application name.",
    "errorKind overflow":
      "The error names past the top 10 of a pair, and the names past the 1,999 error identities that the export keeps. errorName is null. One such row per export.",
    "source sync:<namespace>": "The application set the value with a namespaced sync call.",
    "source application": "The application set the value with a policy sync call.",
    "source operator": "An operator set the value, and it overrides the application value.",
    "source default": "No row exists, so the value is the default.",
    "source enqueue-value": "The value as stored on the task row at enqueue.",
    "source worker-report": "The worker process reported the value when it registered.",
    "tier full": "The queue keeps full history: events, attempts and outcomes.",
    "tier fast": "The queue keeps a live row and an outcome row, and optional history.",
    "tierInWindow unknown":
      "The export cannot prove that the tier stayed the same since coverage.stats.from.",
    "attemptCoverage complete": "Every attempt is counted.",
    "attemptCoverage mayUndercount": "Some attempts can be missing (fast tier).",
    "waitCoverage missesLongDelays":
      "The waits of tasks that start later than the event retention are missing.",
    "waitCoverage mayUndercount": "Some first-claim samples can be missing (fast tier).",
    "coverage.stats.emptyReason rollupBehindRetention":
      "The retention cutoff is at or after the rollup watermark, so the window is empty.",
    "coverage.stats.emptyReason noRows": "The interval is not empty but holds no row.",
    "coverage.stats.emptyReason cutBySize":
      "The row limit or the size budget removed every bucket.",
    "coverage.inputClamped":
      "Each request number that the function truncated toward zero or moved into its range. requested is the number as the nearest double, and applied is the value that the export used.",
    "coverage.size.truncated":
      "Each cut that the size budget made, with its table, the rows removed, and the stage (sql or client).",
    "coverage.tables.errorNames.limitHit":
      "The attempt read hit its limit (coverage.observed.attemptLimitHit), or the export had more than 1,999 error identities and folded the rest into the overflow identity.",
    "coverage.tables.workers.limitHit":
      "More than 1,000 workers are live, so the workers table misses the workers seen least recently. liveWorkers and liveWorkerSlots of queues still count every live worker.",
    limitHit: "A read reached its hard row limit, so the table can miss rows.",
  },
  notVisible: [
    "Worker cohorts.",
    "The worker retryDelayMs override, which changes the retry delay at failure time and is not stored.",
    "The connection pool size of each process.",
    "The schedule catch-up limit of each worker.",
    "Workers that do not register (registryIntervalMs 0).",
  ],
  tables: {
    pairs: {
      meaning:
        "Each (queue, task type) label once. Each other pair table refers to a pair by pairId. pairId values are stable within one export only.",
      columns: {
        pairId: {
          unit: "none",
          grain: "none",
          meaning:
            "Export-local number, in byte order of the label keys of (queue, pairKind, task type). The queueOverflow pair is last.",
          null: never,
        },
        queue: setting("none", "none", "The queue name.", "Null only for the queueOverflow pair."),
        taskType: setting(
          "none",
          "none",
          "The task type. __other__ for a rollupOverflow pair.",
          "Null for an exportOverflow pair and for the queueOverflow pair.",
        ),
        pairKind: setting(
          "none",
          "none",
          "named, rollupOverflow, exportOverflow or queueOverflow.",
          never,
        ),
        queueId: setting(
          "none",
          "none",
          "The queue of the pair, as a queueId of the queues table. Each pair refers to a queues row, except the queueOverflow pair. With aliases, the queue alias is q<queueId>.",
          "Null only for the queueOverflow pair.",
        ),
        taskTypeId: setting(
          "none",
          "none",
          "Export-local number of the full stored task type, in byte order of its label key. Two pairs with the same taskTypeId have the same task type, also when a cut makes two task types look the same.",
          "Null when taskType is null.",
        ),
      },
    },
    stats: {
      meaning:
        "One row per bucket per pair, from the hour or day rollup in [coverage.stats.from, coverage.stats.to).",
      columns: {
        bucketStart: setting("timestamp", "none", "The start of the bucket.", never),
        pairId,
        enqueued: count("task", "Tasks enqueued in the bucket."),
        taskSucceeded: count("task", "Tasks that succeeded in the bucket."),
        taskFailed: count("task", "Tasks that failed for good in the bucket."),
        taskCanceled: count("task", "Tasks canceled in the bucket."),
        attempts: count(
          "attempt",
          "Attempts that closed in the bucket: the sum of the six attempt outcome columns.",
        ),
        attemptSucceeded: count("attempt", "Attempts that succeeded."),
        attemptFailed: count("attempt", "Attempts that failed with no retry left."),
        attemptRetry: count("attempt", "Attempts that failed and were scheduled again."),
        attemptLeaseExpired: count("attempt", "Attempts whose worker lease expired."),
        attemptCanceled: count("attempt", "Attempts closed by a cancellation."),
        attemptDeadlineOrTimeout: count(
          "attempt",
          "Attempts closed by a task deadline or an execution timeout.",
        ),
        attemptDurationMeanMs: setting(
          "ms",
          "attempt",
          "Mean attempt duration: the sum of durations over attempts. Not a percentile.",
          "Null when attempts is 0.",
        ),
        retryRatio: setting(
          "ratio",
          "attempt",
          "attemptRetry over attempts.",
          "Null when attempts is 0.",
        ),
        waitP50Ms: setting(
          "ms",
          "task",
          "Median wait from enqueue to first claim, of tasks first claimed in the bucket.",
          "Null when no task was first claimed in the bucket.",
        ),
        waitP95Ms: setting(
          "ms",
          "task",
          "95th percentile of the wait from enqueue to first claim.",
          "Null when no task was first claimed in the bucket.",
        ),
        waitP99Ms: setting(
          "ms",
          "task",
          "99th percentile of the wait from enqueue to first claim.",
          "Null when no task was first claimed in the bucket.",
        ),
      },
    },
    queues: {
      meaning:
        "One row per queue that an exported row names, that has a setting, or that a live worker names. The settings are current values at generatedAt.",
      columns: {
        queueId: setting(
          "none",
          "none",
          "Export-local number, in byte order of the label key of the queue name. workers.queueIds refers to it.",
          never,
        ),
        queue: setting("none", "none", "The queue name.", never),
        tier: setting(
          "none",
          "none",
          "Current tier: full or fast. No queue_control row means full.",
          never,
        ),
        tierInWindow: setting(
          "none",
          "none",
          "The tier during the stats window: full, fast, or unknown when the tier, the pause or the history switches changed at or after coverage.stats.from.",
          never,
        ),
        attemptCoverage: setting("none", "none", "complete, mayUndercount or unknown.", never),
        waitCoverage: setting("none", "none", "missesLongDelays, mayUndercount or unknown.", never),
        paused: setting("none", "none", "Whether an operator paused the queue.", never),
        controlSource: setting(
          "none",
          "none",
          "operator when a queue_control row exists, else default.",
          never,
        ),
        controlUpdatedAt: setting(
          "timestamp",
          "none",
          "The latest change of tier, pause or history switches.",
          "Null when no queue_control row exists.",
        ),
        recordAttempts: setting(
          "none",
          "none",
          "Whether a fast-tier queue records attempts.",
          "Null for a full-tier queue, which records all history.",
        ),
        recordClaims: setting(
          "none",
          "none",
          "Whether a fast-tier queue records claims.",
          "Null for a full-tier queue, which records all history.",
        ),
        rateLimit: setting(
          "count",
          "task",
          "Starts allowed per interval.",
          "Null when the queue has no rate limit policy.",
        ),
        rateIntervalMs: setting(
          "ms",
          "none",
          "The interval of rateLimit.",
          "Null when the queue has no rate limit policy.",
        ),
        rateBurst: setting(
          "count",
          "task",
          "The bucket size of the queue rate limit.",
          "Null when the queue has no rate limit policy.",
        ),
        perKeyLimit: setting(
          "count",
          "task",
          "Starts allowed per interval for each concurrency key.",
          "Null when the queue has no per-key rate limit.",
        ),
        perKeyIntervalMs: setting(
          "ms",
          "none",
          "The interval of perKeyLimit.",
          "Null when the queue has no per-key rate limit.",
        ),
        perKeyBurst: setting(
          "count",
          "task",
          "The bucket size of the per-key rate limit.",
          "Null when the queue has no per-key rate limit.",
        ),
        rateLimitSource: setting(
          "none",
          "none",
          "sync:<namespace> of the rate limit policy.",
          "Null when the queue has no rate limit policy.",
        ),
        rateLimitUpdatedAt: setting(
          "timestamp",
          "none",
          "The latest write of the rate limit policy row.",
          "Null when the queue has no rate limit policy.",
        ),
        availableTokens: setting(
          "count",
          "task",
          "Queue tokens at generatedAt, refilled by the policy rate and capped at the burst. A value near 0 with ready tasks in backlog means the rate limit holds the queue back.",
          "Null when the queue has no rate limit policy.",
        ),
        maxActive: setting(
          "count",
          "task",
          "Concurrency policy: active tasks allowed in the queue.",
          "Null when the queue has no concurrency policy.",
        ),
        maxActivePerKey: setting(
          "count",
          "task",
          "Concurrency policy: active tasks allowed for each concurrency key.",
          "Null when the policy has no per-key limit or the queue has no concurrency policy.",
        ),
        concurrencySource: setting(
          "none",
          "none",
          "sync:<namespace> of the concurrency policy.",
          "Null when the queue has no concurrency policy.",
        ),
        concurrencyUpdatedAt: setting(
          "timestamp",
          "none",
          "The latest write of the concurrency policy row.",
          "Null when the queue has no concurrency policy.",
        ),
        liveWorkers: setting(
          "count",
          "none",
          "Live registered workers that have this queue in their queue list, every live worker included, also a worker that the workers table does not keep. workers.queueIds shows only the first 32 queues of a worker, so a worker can count here without its queueIds naming this queue.",
          never,
        ),
        liveWorkerSlots: setting(
          "count",
          "none",
          "The sum of the concurrency of those workers. A worker with many queues counts in each of them.",
          never,
        ),
        rateLimitNamespaceId: setting(
          "none",
          "none",
          "The namespace of rateLimitSource, as an export-local namespaceId. budgets.namespaceId uses the same numbers.",
          "Null when the queue has no rate limit policy.",
        ),
        concurrencyNamespaceId: setting(
          "none",
          "none",
          "The namespace of concurrencySource, as an export-local namespaceId.",
          "Null when the queue has no concurrency policy.",
        ),
        defaultRetryPolicy: setting(
          "none",
          "none",
          "The default retry policy of the queue (queue_control.default_retry_policy), in the form of taskSettings.retryPolicy. An enqueue copies it into each new task of the queue whose request has no policy. It does not change a task that exists.",
          "Null when the queue has no default: a new task without a policy of its own then has no policy, and taskSettings.retryPolicy describes that case.",
        ),
        defaultRetryPolicySource: setting(
          "none",
          "none",
          "operator: an operator or the application set the default with the queue retry policy call (set_queue_retry_policy_v1).",
          "Null when the queue has no default.",
        ),
        defaultRetryPolicyUpdatedAt: setting(
          "timestamp",
          "none",
          "The latest call that set or cleared the default. A call that writes the same value also moves it. Not null after a default was cleared, while defaultRetryPolicy is null.",
          "Null when no call ever set or cleared the default of the queue.",
        ),
      },
    },
    backlog: {
      meaning:
        "One row per pair with live tasks at the snapshot. The five state columns count each live task once. When coverage.snapshot.liveLimitHit is true, each count is a lower bound.",
      columns: {
        pairId,
        ready: count("task", "Tasks ready to run now."),
        scheduled: count(
          "task",
          "Tasks with a later run time: a delay, a retry backoff, or a fast-tier task with a future run time.",
        ),
        waiting: count(
          "task",
          "Full-tier tasks in a durable wait: a signal, a timer or a human decision. A parent that waits for a child is blocked, not waiting.",
        ),
        blocked: count(
          "task",
          "Full-tier tasks that wait for prerequisites, and parents that wait for a child task. Always 0 for the fast tier.",
        ),
        active: count("task", "Tasks that a worker runs now."),
        oldestReadyAgeMs: setting(
          "ms",
          "task",
          "The age of the oldest ready task, from the time it became ready to generatedAt.",
          "Null when the pair has no ready task, or when the live read hit its limit, because the oldest ready task can be in the rows not read.",
        ),
      },
    },
    budgets: {
      meaning: "One row per budget (a limit that spans queues), in name order.",
      columns: {
        budget: setting("none", "none", "The budget name.", never),
        maxActive: setting(
          "count",
          "task",
          "Active tasks allowed across all queues.",
          "Null when the budget has no concurrency limit.",
        ),
        rateLimit: setting(
          "count",
          "task",
          "Tokens added per interval. A start uses the number of tokens in taskSettings.budgetCost.",
          "Null when the budget has no rate.",
        ),
        rateIntervalMs: setting(
          "ms",
          "none",
          "The interval of rateLimit.",
          "Null when the budget has no rate.",
        ),
        rateBurst: setting(
          "count",
          "task",
          "The bucket size of the rate.",
          "Null when the budget has no rate.",
        ),
        source: setting("none", "none", "sync:<namespace>.", never),
        updatedAt: setting("timestamp", "none", "The latest write of the budget row.", never),
        availableTokens: setting(
          "count",
          "task",
          "Budget tokens at generatedAt.",
          "Null when the budget has no rate.",
        ),
        activeNow: setting(
          "count",
          "task",
          "Active leases of the budget that did not expire at generatedAt. The export reads at most 1,001 entries for each budget.",
          "Null for a budget past the first 100 in name order (statusAvailable is false).",
        ),
        activeNowLowerBound: setting(
          "none",
          "none",
          "True when the read reached 1,001 entries, so activeNow is a lower bound.",
          never,
        ),
        statusAvailable: setting(
          "none",
          "none",
          "False for a budget past the first 100 in name order.",
          never,
        ),
        budgetId: setting(
          "none",
          "none",
          "Export-local number of the full stored budget name, in byte order of its label key. taskSettings.budgetId uses the same numbers.",
          never,
        ),
        namespaceId: setting(
          "none",
          "none",
          "The namespace of source, as an export-local namespaceId. queues.rateLimitNamespaceId and queues.concurrencyNamespaceId use the same numbers.",
          never,
        ),
      },
    },
    policies: {
      meaning:
        "One row per field of the maintenance, retention and queue-health policies, with the source of each value.",
      columns: {
        policy: setting("none", "none", "maintenance, retention or queueHealth.", never),
        field: setting("none", "none", "The field name.", never),
        value: setting(
          "none",
          "none",
          "The current value as JSON.",
          "A retention window of null means that the category is kept without a time limit.",
        ),
        source: setting("none", "none", "application or operator.", never),
        applicationValue: setting(
          "none",
          "none",
          "The value that the application set. When source is operator, an operator value overrides it.",
          "A retention window of null means that the category is kept without a time limit.",
        ),
        changedAt: setting(
          "timestamp",
          "none",
          "Maintenance and retention: the time of the latest operator change of the field when its action matches the current source (an override for an operator value, a revert for an application value).",
          "Null when no such audit entry exists, which includes a value that the application set and nobody reverted. Always null for queueHealth, which keeps no audit per field.",
        ),
        rowUpdatedAt: setting(
          "timestamp",
          "none",
          "queueHealth only: the latest write of the policy row. A sync writes the row also when no value changes.",
          "Null for maintenance and retention.",
        ),
      },
    },
    taskSettings: {
      meaning:
        "The settings stored on retained task rows created in the observed window (the newest 100,000 at most), per pair: the top 5 combinations by task count, and one other row with the rest. These are the current accepted values on the task row: a debounced enqueue replaces the definition and keeps the original creation time.",
      columns: {
        pairId,
        combination: setting("none", "none", "top or other.", never),
        maxAttempts: setting(
          "count",
          "attempt",
          "Attempts allowed for the task.",
          "In an other row: several values. Never null in a top row.",
        ),
        retryPolicy: setting(
          "none",
          "none",
          "The retry policy as stored. When the request had no policy and the queue had a default retry policy at the enqueue, this is the copied default; the export cannot tell the two apart.",
          "In a top row: no policy, because neither the request nor a queue default at the enqueue gave one. A handler failure then waits ((attempt - 1)^4 + 15 + floor(random() * 10) * attempt) seconds, and a lease recovery or an execution timeout retries at once. A queue default set later does not change such a task. In an other row: several values.",
        ),
        executionTimeoutMs: setting(
          "ms",
          "attempt",
          "The execution timeout of each attempt.",
          "In a top row: no timeout (0 also means no timeout). In an other row: several values.",
        ),
        hasDeadline: setting(
          "none",
          "task",
          "Whether the task has a deadline.",
          "In an other row: several values.",
        ),
        priority: setting(
          "none",
          "task",
          "The task priority, -100 to 100.",
          "In an other row: several values. Never null in a top row.",
        ),
        budget: setting(
          "none",
          "none",
          "The budget that the task names.",
          "In a top row: no budget. In an other row: several values.",
        ),
        tasks: count("task", "Tasks with this combination."),
        source: setting("none", "none", "Always enqueue-value.", never),
        budgetId: setting(
          "none",
          "none",
          "The budget of the row, as an export-local budgetId. budgets.budgetId uses the same numbers; a budget that has no budgets row has an id too.",
          "Null when budget is null.",
        ),
        budgetCost: setting(
          "count",
          "none",
          "Tokens per start from the named budget when it has a rate. The default is 1.",
          "Null when budget is null.",
        ),
      },
    },
    keySpread: {
      meaning:
        "One row per pair with tasks in the rows that taskSettings read. The concurrency keys themselves are not exported.",
      columns: {
        pairId,
        tasks: count("task", "Tasks read for the pair."),
        tasksWithoutKey: count("task", "Tasks with no concurrency key."),
        distinctKeys: setting("count", "none", "Distinct concurrency keys.", never),
        topKeyShare: setting(
          "ratio",
          "task",
          "The tasks of the most common key over all tasks of the pair.",
          "Null when no task of the pair has a key.",
        ),
      },
    },
    errorNames: {
      meaning:
        "One row per error identity that an exported row refers to. Each distinct full stored name has its own errorId, assigned before any cut.",
      columns: {
        errorId: setting(
          "none",
          "none",
          "Export-local number by attempt count over the export, largest first. The overflow row is last.",
          never,
        ),
        errorKind: setting("none", "none", "builtin, application or overflow.", never),
        errorName: setting(
          "none",
          "none",
          "The stored error name, or its alias AppError<errorId>.",
          "Null for the overflow row, and for attempts that stored no name.",
        ),
      },
    },
    errors: {
      meaning:
        "Recorded failing attempts in the observed window: failed, retry, timeout, deadline_exceeded and lease_expired. The top 10 error identities per pair, and one overflow row per pair and outcome for the rest.",
      columns: {
        pairId,
        errorId: setting("none", "none", "The error identity. See errorNames.", never),
        outcome: setting("none", "none", "The attempt outcome.", never),
        attempts: count("attempt", "Failing attempts with this pair, identity and outcome."),
        firstAt: setting("timestamp", "none", "The first such attempt read.", never),
        lastAt: setting("timestamp", "none", "The last such attempt read.", never),
        message: setting(
          "none",
          "none",
          "The message of the latest such attempt, cut to 2,048 bytes. Workhorse does not clean it.",
          "Null unless request.includeErrorMessages is true, and for overflow rows.",
        ),
      },
    },
    errorsHourly: {
      meaning:
        "Failing recorded attempts per complete UTC hour, pair and error identity, inside coverage.observed.errorHours. Use it to match error bursts with the hourly load in stats.",
      columns: {
        hourStart: setting("timestamp", "none", "The start of the hour.", never),
        pairId,
        errorId: setting("none", "none", "The error identity. See errorNames.", never),
        attempts: count("attempt", "Failing attempts in the hour."),
      },
    },
    workers: {
      meaning:
        "One row per live registered worker at the snapshot, the most recently seen first, 1,000 at most. A worker that does not register is not in it.",
      columns: {
        worker: setting(
          "none",
          "none",
          "Export-local identifier w1, w2, ..., most recently seen first, then in byte order of the stored identifier. The stored identifier holds the host name and is never exported.",
          never,
        ),
        queueIds: setting(
          "none",
          "none",
          "The queues of the worker, by queueId, at most 32, in the worker's order.",
          never,
        ),
        queuesTruncated: setting(
          "none",
          "none",
          "True when queueIds misses a queue of the worker: the worker has more than 32 queues, or the queues row limit dropped one of its first 32 queues.",
          never,
        ),
        concurrency: count("attempt", "Attempts that the worker runs at the same time."),
        activeSlots: count("attempt", "Slots in use at the last report."),
        draining: setting("none", "none", "Whether the worker stops taking work.", never),
        leaseMs: setting("ms", "none", "The lease length of an attempt.", never),
        heartbeatMs: setting("ms", "none", "The heartbeat interval.", never),
        pollMs: setting("ms", "none", "The poll interval.", never),
        lastSeenAt: setting("timestamp", "none", "The last registration heartbeat.", never),
        reportSource: setting("none", "none", "Always worker-report.", never),
        paused: setting(
          "none",
          "none",
          "Whether an operator paused the worker. Operator state, not a worker report.",
          never,
        ),
        pausedSource: setting("none", "none", "Always operator.", never),
      },
    },
  },
};
