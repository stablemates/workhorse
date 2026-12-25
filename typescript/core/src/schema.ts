import {
  MAXIMUM_PROTOCOL_VERSION,
  MAXIMUM_SCHEMA_VERSION,
  MINIMUM_PROTOCOL_VERSION,
  MINIMUM_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  SQL_STATEMENTS,
  WORKHORSE_SCHEMA_BASELINE_VERSION,
  WORKHORSE_SCHEMA_VERSION,
} from "./queue/sql-catalogue.generated.js";
import { existsSync } from "node:fs";
import type { QueryResult, QueryResultRow } from "pg";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expectOneRow, SchemaCompatibilityError, type SchemaCompatibilityCode } from "./errors.js";
import {
  ABORT_FAILED_STEP,
  applySchemaMigrationPlan,
  planSchemaContract,
  SCHEMA_MIGRATION_LOCK_TIMEOUT_MS,
  isMissingDatabaseFunctionError,
  isMissingDatabaseRelationError,
  readCompatibilityState,
  readProtocolVersions,
  readSchemaVersion,
  type CompatibilityState,
  type SchemaContractOutcome,
  type SchemaMigrationPlan,
  type SchemaMigrationStep,
} from "./schema-migrations.js";
import {
  describeSchemaMigrateReport,
  formatSchemaMessage,
  SCHEMA_MESSAGES,
} from "./schema-messages.js";
import { assertSupportedPostgres } from "./support.js";
import type { Queryable } from "./types.js";

export {
  MAXIMUM_PROTOCOL_VERSION,
  MAXIMUM_SCHEMA_VERSION,
  MINIMUM_PROTOCOL_VERSION,
  MINIMUM_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  WORKHORSE_SCHEMA_BASELINE_VERSION,
  WORKHORSE_SCHEMA_VERSION,
};

// Version 6 is the baseline, the 0.2.0 schema installed whole from sql/schema.sql; every later
// version arrives as one ordered, immutable step here. Each step declares its kind in this list and
// in the file's own first line, and the runner refuses a step whose two declarations disagree.
// The chain began at version 1 and was pruned to this baseline when 0.1.x support was dropped
// ([ADR 0073](../../../docs/decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)).
export const SCHEMA_MIGRATIONS: readonly SchemaMigrationStep[] = [
  {
    fromVersion: 6,
    toVersion: 7,
    file: "0007-health-snapshot-without-jit.sql",
    description: "health snapshot without JIT",
    kind: "additive",
  },
  {
    fromVersion: 7,
    toVersion: 8,
    file: "0008-index-pruned-task-lists.sql",
    description: "index-pruned task lists",
    kind: "additive",
  },
  {
    fromVersion: 8,
    toVersion: 9,
    file: "0009-composed-task-list-scope.sql",
    description: "composed task-list scope",
    kind: "additive",
  },
  {
    fromVersion: 9,
    toVersion: 10,
    file: "0010-budget-admission-lock.sql",
    description: "budget admission lock",
    kind: "additive",
  },
  {
    fromVersion: 10,
    toVersion: 11,
    file: "0011-debounce-replaces-only-pending-tasks.sql",
    description: "debounce replaces only pending tasks",
    kind: "additive",
  },
  {
    fromVersion: 11,
    toVersion: 12,
    file: "0012-task-counts-guard-the-wait-probe.sql",
    description: "task counts guard the wait probe",
    kind: "additive",
  },
  {
    fromVersion: 12,
    toVersion: 13,
    file: "0013-stable-time-for-promotion-and-recovery.sql",
    description: "stable time for promotion and recovery",
    kind: "additive",
  },
  {
    fromVersion: 13,
    toVersion: 14,
    file: "0014-bin-dashboard-activity-once.sql",
    description: "bin dashboard activity once",
    kind: "additive",
  },
  {
    fromVersion: 14,
    toVersion: 15,
    file: "0015-cached-health-dashboard-reads.sql",
    description: "cached health dashboard reads",
    kind: "additive",
  },
  {
    fromVersion: 15,
    toVersion: 16,
    file: "0016-bounded-dashboard-task-reads.sql",
    description: "bounded dashboard task reads",
    kind: "additive",
  },
  {
    fromVersion: 16,
    toVersion: 17,
    file: "0017-bounded-dashboard-task-values.sql",
    description: "bounded dashboard task values",
    kind: "additive",
  },
  {
    fromVersion: 17,
    toVersion: 18,
    file: "0018-release-a-task-without-a-handler.sql",
    description: "release a task without a handler",
    kind: "additive",
  },
  {
    fromVersion: 18,
    toVersion: 19,
    file: "0019-never-skip-a-busy-schedule-occurrence.sql",
    description: "never skip a busy schedule occurrence",
    kind: "additive",
  },
  {
    fromVersion: 19,
    toVersion: 20,
    file: "0020-enqueue-skips-the-dependency-block.sql",
    description: "enqueue skips the dependency block",
    kind: "additive",
  },
  {
    fromVersion: 20,
    toVersion: 21,
    file: "0021-a-claim-locks-only-the-row-it-takes.sql",
    description: "a claim locks only the row it takes",
    kind: "additive",
  },
  {
    fromVersion: 21,
    toVersion: 22,
    file: "0022-history-staging-through-pg-temp.sql",
    description: "history staging through pg_temp",
    kind: "additive",
  },
  {
    fromVersion: 22,
    toVersion: 23,
    file: "0023-a-canceled-dependent-releases-its-edges.sql",
    description: "a canceled dependent releases its edges",
    kind: "additive",
  },
  {
    fromVersion: 23,
    toVersion: 24,
    file: "0024-row-retention-lag-waits-for-history-retention.sql",
    description: "row retention lag waits for history retention",
    kind: "additive",
  },
  {
    fromVersion: 24,
    toVersion: 25,
    file: "0025-add-a-fast-task-tier.sql",
    description: "add a fast task tier",
    kind: "contract",
    retiresProtocolVersions: [1, 2, 3, 4],
  },
  {
    fromVersion: 25,
    toVersion: 26,
    file: "0026-a-dependent-enqueue-holds-its-prerequisites.sql",
    description: "a dependent enqueue holds its prerequisites against completion",
    kind: "additive",
  },
  {
    fromVersion: 26,
    toVersion: 27,
    file: "0027-write-full-tier-enqueue-rows-set-based.sql",
    description: "write full-tier enqueue rows set-based",
    kind: "additive",
  },
  {
    fromVersion: 27,
    toVersion: 28,
    file: "0028-release-dependents-per-statement.sql",
    description: "release dependents per statement",
    kind: "additive",
  },
  {
    fromVersion: 28,
    toVersion: 29,
    file: "0029-claim-policy-limited-tasks-as-a-set.sql",
    description: "claim policy limited tasks as a set",
    kind: "additive",
  },
  {
    fromVersion: 29,
    toVersion: 30,
    file: "0030-release-dependents-through-a-pending-prerequisite-counter.sql",
    description: "release dependents through a pending-prerequisite counter",
    kind: "additive",
  },
  {
    fromVersion: 30,
    toVersion: 31,
    file: "0031-lock-a-workers-fast-tier-rows-in-task-id-order.sql",
    description: "lock a worker's fast-tier rows in task ID order",
    kind: "additive",
  },
  {
    fromVersion: 31,
    toVersion: 32,
    file: "0032-a-child-terminal-at-creation-settles-its-parent.sql",
    description: "a child terminal at creation settles its parent",
    kind: "additive",
  },
  {
    fromVersion: 32,
    toVersion: 33,
    file: "0033-lock-an-enqueue-batchs-prerequisites-before-its-first-request.sql",
    description: "lock an enqueue batch's prerequisites before its first request",
    kind: "additive",
  },
  {
    fromVersion: 33,
    toVersion: 34,
    file: "0034-reject-an-oversized-fast-tier-result-per-row.sql",
    description: "reject an oversized fast-tier result per row",
    kind: "additive",
  },
  {
    // The file number was reserved for this change; the version still steps by one.
    fromVersion: 34,
    toVersion: 35,
    file: "0036-serialize-the-capacity-notify-with-claims.sql",
    description: "serialize the concurrency capacity notification with claims",
    kind: "additive",
  },
  {
    // The file number was reserved for this change; the version still steps by one.
    fromVersion: 35,
    toVersion: 36,
    file: "0037-plan-dependency-release-once-per-session.sql",
    description: "plan dependency release once per session",
    kind: "additive",
  },
  {
    // The file number was reserved for this change; the version still steps by one.
    fromVersion: 36,
    toVersion: 37,
    file: "0038-report-queue-tier-and-history-in-the-dashboard.sql",
    description: "report queue tier and history in the dashboard",
    kind: "additive",
  },
  {
    // The file number was reserved for this change; the version still steps by one.
    fromVersion: 37,
    toVersion: 38,
    file: "0039-detect-and-repair-pending-prerequisite-counter-drift.sql",
    description: "detect and repair pending-prerequisite counter drift",
    kind: "additive",
  },
  {
    // The file number was reserved for this change; the version still steps by one.
    fromVersion: 38,
    toVersion: 39,
    file: "0040-release-a-fused-claim-lock-before-it-can-deadlock.sql",
    description: "release a fused claim lock before it can deadlock",
    kind: "additive",
  },
  {
    // The file number was reserved for this change; the version still steps by one.
    fromVersion: 39,
    toVersion: 40,
    file: "0041-govern-dependency-counter-drift-repair.sql",
    description: "govern the dependency counter drift check and repair",
    kind: "additive",
  },
  {
    // The file number was reserved for this change; the version still steps by one.
    fromVersion: 40,
    toVersion: 41,
    file: "0042-cut-the-plain-full-tier-per-task-cost.sql",
    description: "cut the plain full-tier per-task claim and trigger cost",
    kind: "additive",
  },
  {
    fromVersion: 41,
    toVersion: 42,
    file: "0043-keep-jit-out-of-the-task-detail-read.sql",
    description: "keep JIT compilation out of the task detail read",
    kind: "additive",
  },
  {
    // The file number was reserved for this change; the version still steps by one.
    fromVersion: 42,
    toVersion: 43,
    file: "0044-shard-the-admission-counters.sql",
    description: "shard the admission counters",
    kind: "additive",
  },
  {
    fromVersion: 43,
    toVersion: 44,
    file: "0045-schedule-run-retention-health-respects-daily-cleanup.sql",
    description: "make schedule-run retention health respect daily cleanup",
    kind: "additive",
  },
  {
    fromVersion: 44,
    toVersion: 45,
    file: "0046-date-an-unrun-history-pass-from-the-oldest-expired-run.sql",
    description: "date an unrun history pass from the oldest expired schedule run",
    kind: "additive",
  },
  {
    fromVersion: 45,
    toVersion: 46,
    file: "0047-reject-a-null-limit-or-lease-before-any-lock.sql",
    description: "reject a NULL limit or lease before any lock",
    kind: "additive",
  },
  {
    fromVersion: 46,
    toVersion: 47,
    file: "0048-refuse-claims-below-read-committed.sql",
    description: "refuse a claim below read committed isolation",
    kind: "additive",
  },
  {
    fromVersion: 47,
    toVersion: 48,
    file: "0049-prune-past-redrive-sources-pinned-by-younger-targets.sql",
    description: "prune past redrive sources pinned by younger targets",
    kind: "additive",
  },
  {
    fromVersion: 48,
    toVersion: 49,
    file: "0050-serialize-budget-synchronization-with-claims.sql",
    description: "serialize budget synchronization with claims",
    kind: "additive",
  },
  {
    fromVersion: 49,
    toVersion: 50,
    file: "0051-sample-the-clock-after-the-row-lock.sql",
    description: "sample the clock after the row lock",
    kind: "additive",
  },
  {
    fromVersion: 50,
    toVersion: 51,
    file: "0052-keep-cold-export-segments-one-utc-day.sql",
    description: "keep cold-export segments one UTC day",
    kind: "additive",
  },
  {
    fromVersion: 51,
    toVersion: 52,
    file: "0053-serialize-schedule-synchronization-with-the-tick.sql",
    description: "serialize schedule synchronization with the tick",
    kind: "additive",
  },
  {
    fromVersion: 52,
    toVersion: 53,
    file: "0054-distinguish-a-single-child-rename-from-a-second-child.sql",
    description: "distinguish a single-child rename from a second child",
    kind: "additive",
  },
  {
    fromVersion: 53,
    toVersion: 54,
    file: "0055-fail-durable-replay-conflicts-without-retrying.sql",
    description: "fail durable replay conflicts without retrying",
    kind: "additive",
  },
  {
    fromVersion: 54,
    toVersion: 55,
    file: "0056-count-row-retention-lag-from-the-history-pass-that-released-the-row.sql",
    description: "count row retention lag from the history pass that released the row",
    kind: "additive",
  },
  {
    fromVersion: 55,
    toVersion: 56,
    file: "0057-close-a-released-task-without-attributing-its-unrun-attempt.sql",
    description: "close a released task without attributing its unrun attempt",
    kind: "additive",
  },
  {
    fromVersion: 56,
    toVersion: 57,
    file: "0058-let-terminal-cleanup-keep-pace-and-share-its-budget-across-tiers.sql",
    description: "let terminal cleanup keep pace and share its budget across tiers",
    kind: "additive",
  },
  {
    fromVersion: 57,
    toVersion: 58,
    file: "0059-close-sql-integrity-gaps-in-rate-refill-dependency-edges-and-mixed-batches.sql",
    description: "close SQL integrity gaps in rate refill, dependency edges, and mixed batches",
    kind: "additive",
  },
  {
    fromVersion: 58,
    toVersion: 59,
    file: "0060-judge-fast-tier-completions-and-cancellation-acknowledgements-after-waits.sql",
    description: "judge fast-tier completions and cancellation acknowledgements after waits",
    kind: "additive",
  },
  {
    fromVersion: 59,
    toVersion: 60,
    file: "0061-bound-the-scan-cost-of-fast-dead-letters-statistics-and-repeated-ticks.sql",
    description: "bound the scan cost of fast dead letters, statistics, and repeated ticks",
    kind: "additive",
  },
  {
    fromVersion: 60,
    toVersion: 61,
    file: "0062-bound-dashboard-worker-and-task-listings.sql",
    description: "bound dashboard worker and task listings",
    kind: "additive",
  },
  {
    fromVersion: 61,
    toVersion: 62,
    file: "0063-raise-a-health-reason-for-a-terminal-cleanup-backlog.sql",
    description: "raise a health reason for a terminal cleanup backlog",
    kind: "additive",
  },
  {
    fromVersion: 62,
    toVersion: 63,
    file: "0064-keep-jit-out-of-the-statistics-aggregate.sql",
    description: "keep JIT out of the statistics aggregate",
    kind: "additive",
  },
  {
    fromVersion: 63,
    toVersion: 64,
    file: "0065-give-the-terminal-cleanup-backlog-reason-its-own-health-budget.sql",
    description: "give the terminal cleanup backlog reason its own health budget",
    kind: "additive",
  },
  {
    fromVersion: 64,
    toVersion: 65,
    file: "0066-add-task-groups-with-completion-callbacks.sql",
    description: "add task groups with completion callbacks",
    kind: "additive",
  },
  {
    fromVersion: 65,
    toVersion: 66,
    file: "0067-count-task-group-outcomes-in-counter-shards.sql",
    description: "count task group outcomes in counter shards",
    kind: "additive",
  },
  {
    fromVersion: 66,
    toVersion: 67,
    file: "0068-read-the-newest-task-group-events.sql",
    description: "read the newest task group events",
    kind: "additive",
  },
  {
    fromVersion: 67,
    toVersion: 68,
    file: "0069-check-the-input-of-a-checkpoint-on-replay.sql",
    description: "check the input of a checkpoint on replay",
    kind: "additive",
  },
  {
    fromVersion: 68,
    toVersion: 69,
    file: "0070-fence-a-task-group-member-add-and-index-the-group-list.sql",
    description: "fence a task group member add and index the group list",
    kind: "additive",
    execution: "nontransactional",
  },
  {
    fromVersion: 69,
    toVersion: 70,
    file: "0071-lock-purged-runtime-rows-in-identity-order.sql",
    description: "lock purged runtime rows in identity order",
    kind: "additive",
  },
  {
    fromVersion: 70,
    toVersion: 71,
    file: "0072-purge-a-queue-that-holds-a-prerequisite-of-a-live-dependent.sql",
    description: "purge a queue that holds a prerequisite of a live dependent",
    kind: "additive",
  },
  {
    fromVersion: 71,
    toVersion: 72,
    file: "0073-skip-a-locked-row-in-a-heartbeat.sql",
    description: "skip a locked row in a heartbeat",
    kind: "additive",
  },
  {
    fromVersion: 72,
    toVersion: 73,
    file: "0074-skip-a-locked-row-in-a-one-lease-heartbeat.sql",
    description: "skip a locked row in a one-lease heartbeat",
    kind: "additive",
  },
  {
    fromVersion: 73,
    toVersion: 74,
    file: "0075-allow-throttle-on-fast-tier-queues.sql",
    description: "allow throttle on fast-tier queues",
    kind: "additive",
  },
  {
    fromVersion: 74,
    toVersion: 75,
    file: "0076-add-the-dashboard-retention-preview-function.sql",
    description: "add the dashboard retention preview function",
    kind: "additive",
  },
  {
    fromVersion: 75,
    toVersion: 76,
    file: "0077-fence-the-worker-deregistration-by-instance.sql",
    description: "fence the worker deregistration by instance",
    kind: "additive",
  },
  {
    fromVersion: 76,
    toVersion: 77,
    file: "0078-copy-the-diagnostic-details-into-hint.sql",
    description: "copy the diagnostic details into hint",
    kind: "additive",
  },
  {
    fromVersion: 77,
    toVersion: 78,
    file: "0079-bound-the-history-partition-lock-waits.sql",
    description: "bound the history partition lock waits",
    kind: "additive",
  },
  {
    fromVersion: 78,
    toVersion: 79,
    file: "0080-compare-the-enqueue-fingerprint-instants-as-values.sql",
    description: "compare the enqueue fingerprint instants as values",
    kind: "additive",
  },
  {
    fromVersion: 79,
    toVersion: 80,
    file: "0081-bound-the-dense-cron-evaluation.sql",
    description: "bound the dense cron evaluation",
    kind: "additive",
  },
  {
    fromVersion: 80,
    toVersion: 81,
    file: "0082-keep-the-operator-pause-after-a-registry-prune.sql",
    description: "keep the operator pause after a registry prune",
    kind: "additive",
  },
  {
    fromVersion: 81,
    toVersion: 82,
    file: "0083-fire-skip-schedules-within-the-supported-delay.sql",
    description: "fire skip schedules within the supported delay",
    kind: "additive",
  },
  {
    fromVersion: 82,
    toVersion: 83,
    file: "0084-recheck-terminal-cleanup-references-and-continue-lease-scans.sql",
    description: "recheck terminal cleanup references and continue lease scans",
    kind: "additive",
  },
  {
    fromVersion: 83,
    toVersion: 84,
    file: "0085-make-the-day-and-schedule-lock-keys-unambiguous.sql",
    description: "make the day and schedule lock keys unambiguous",
    kind: "additive",
  },
  {
    fromVersion: 84,
    toVersion: 85,
    file: "0086-report-the-fast-tier-retry-of-an-expired-timeout.sql",
    description: "report the fast-tier retry of an expired timeout",
    kind: "additive",
  },
  {
    fromVersion: 85,
    toVersion: 86,
    file: "0087-show-the-last-schedule-skip-on-the-dashboard.sql",
    description: "show the last schedule skip on the dashboard",
    kind: "additive",
  },
  {
    fromVersion: 86,
    toVersion: 87,
    file: "0088-count-only-prunable-rows-as-row-retention-lag.sql",
    description: "count only prunable rows as row retention lag",
    kind: "additive",
  },
  {
    fromVersion: 87,
    toVersion: 88,
    file: "0089-settle-cancel-timeouts-and-bound-schedule-reads.sql",
    description: "settle cancel-requested timeouts and bound the dashboard schedule reads",
    kind: "additive",
  },
  {
    fromVersion: 88,
    toVersion: 89,
    file: "0090-settle-a-fast-tier-cancellation-at-its-deadline-after-its-timeout.sql",
    description: "settle a fast-tier cancellation at its deadline after its timeout",
    kind: "additive",
  },
  {
    fromVersion: 89,
    toVersion: 90,
    file: "0091-show-the-task-group-in-the-task-detail.sql",
    description: "show the task group in the task detail",
    kind: "additive",
  },
  {
    fromVersion: 90,
    toVersion: 91,
    file: "0092-scale-the-dashboard-task-estimate-by-the-table-size.sql",
    description: "scale the dashboard task estimate by the current size of the task table",
    kind: "additive",
  },
  {
    fromVersion: 91,
    toVersion: 92,
    file: "0093-decide-debounce-with-one-clock-and-keep-pending-debounce-keys.sql",
    description: "decide debounce with one clock and keep the keys of pending debounced tasks",
    kind: "additive",
  },
  {
    fromVersion: 92,
    toVersion: 93,
    file: "0094-purge-locked-tasks-lock-stale-tiers-and-start-leases-after-locks.sql",
    description:
      "purge only locked tasks, lock a stale tier, limit queue names, and start leases after locks",
    kind: "additive",
  },
  {
    fromVersion: 93,
    toVersion: 94,
    file: "0095-isolate-each-schedule-in-a-pass-and-match-two-wildcard-day-fields.sql",
    description:
      "isolate each schedule in a pass, refuse fast-tier keys, and match two wildcard day fields",
    kind: "additive",
  },
  {
    fromVersion: 94,
    toVersion: 95,
    file: "0096-export-a-day-after-its-snapshot-frontier-and-keep-held-retention-due.sql",
    description:
      "wait for the cold export frontier, keep stat rows for the next tier, and keep held retention due",
    kind: "additive",
  },
  {
    fromVersion: 95,
    toVersion: 96,
    file: "0097-give-cleanup-and-health-one-retention-rule-in-fixed-hours.sql",
    description:
      "give cleanup and health one retention rule, use fixed-hour windows, and bound health walks",
    kind: "additive",
  },
  {
    fromVersion: 96,
    toVersion: 97,
    file: "0098-compare-wait-targets-in-milliseconds-and-report-second-child-sets.sql",
    description:
      "compare wait targets in milliseconds, end signals to terminal tasks, limit a second child set, and show failed callbacks",
    kind: "additive",
  },
  {
    fromVersion: 97,
    toVersion: 98,
    file: "0099-keep-the-settings-audit-withhold-error-stacks-and-find-derived-records.sql",
    description: "keep the settings audit, withhold error stacks, and find derived history records",
    kind: "additive",
  },
  {
    fromVersion: 98,
    toVersion: 99,
    file: "0100-bound-failure-envelopes-and-answer-oversized-checkpoints.sql",
    description: "bound failure envelopes and answer an oversized checkpoint value with a status",
    kind: "additive",
  },
  {
    fromVersion: 99,
    toVersion: 100,
    file: "0101-floor-the-lease-scan-gate-and-count-one-admission-shard.sql",
    description: "floor the expired-lease scan gate and count one admission shard",
    kind: "additive",
  },
  {
    fromVersion: 100,
    toVersion: 101,
    file: "0102-index-the-active-leases-of-each-admission-shard.sql",
    description: "index the active leases of each admission shard",
    kind: "additive",
    execution: "nontransactional",
  },
  {
    fromVersion: 101,
    toVersion: 102,
    file: "0103-take-enqueue-locks-in-key-tier-row-order.sql",
    description: "take the locks of an enqueue call in key, tier, and row order",
    kind: "additive",
  },
  {
    fromVersion: 102,
    toVersion: 103,
    file: "0104-keep-each-hold-end-and-start-health-walks-after-held-rows.sql",
    description:
      "keep each hold end, bound the hold code, start health walks after held rows, and report a stalled cleanup",
    kind: "additive",
  },
  {
    fromVersion: 103,
    toVersion: 104,
    file: "0105-seek-the-task-of-an-event-detail-record.sql",
    description: "let an event detail read seek the task of its record",
    kind: "additive",
  },
  {
    fromVersion: 104,
    toVersion: 105,
    file: "0106-delete-pruned-keys-and-edges-by-row-address.sql",
    description:
      "delete the expired keys and released edges of a cleanup pass by their row address",
    kind: "additive",
  },
  {
    fromVersion: 105,
    toVersion: 106,
    file: "0107-read-each-task-filter-on-its-own.sql",
    description: "read each task filter on its own and read the workers of the fast tier once",
    kind: "additive",
  },
  {
    fromVersion: 106,
    toVersion: 107,
    file: "0108-fix-sql-lock-orders-shard-borrowing-and-bounds.sql",
    description:
      "fix SQL protocol lock orders, shard borrowing, validation guards, and scan bounds",
    kind: "additive",
  },
  {
    fromVersion: 107,
    toVersion: 108,
    file: "0109-bound-retention-reads-and-keep-each-hold-end.sql",
    description: "bound two retention reads and keep each hold end that a window makes irrelevant",
    kind: "additive",
  },
  {
    fromVersion: 108,
    toVersion: 109,
    file: "0110-filter-a-claim-by-the-handled-task-types.sql",
    description: "filter a claim by the task types that the worker has handlers for",
    kind: "additive",
  },
  {
    fromVersion: 109,
    toVersion: 110,
    file: "0111-add-a-default-retry-policy-for-each-queue.sql",
    description: "add a default retry policy for each queue",
    kind: "additive",
  },
  {
    fromVersion: 110,
    toVersion: 111,
    file: "0112-validate-the-default-retry-policy-check-of-each-queue.sql",
    description: "validate the check of the default retry policy of each queue",
    kind: "additive",
  },
  {
    fromVersion: 111,
    toVersion: 112,
    file: "0113-name-a-task-group-and-search-the-group-list.sql",
    description: "give a task group an optional name and search the dashboard group list",
    kind: "additive",
  },
  {
    fromVersion: 112,
    toVersion: 113,
    file: "0114-export-statistics-and-settings.sql",
    description: "export the rolling statistics and the current settings as one document",
    kind: "additive",
  },
  {
    fromVersion: 113,
    toVersion: 114,
    file: "0115-limit-task-types-and-worker-queue-names-to-256-bytes.sql",
    description: "limit a task type and each queue name of a worker to 256 UTF-8 bytes",
    kind: "additive",
  },
  {
    fromVersion: 114,
    toVersion: 115,
    file: "0116-return-the-greatest-instant-as-the-latest-occurrence.sql",
    description: "return the greatest instant as the latest occurrence of a schedule",
    kind: "additive",
  },
  {
    fromVersion: 115,
    toVersion: 116,
    file: "0117-use-the-task-list-worker-in-dashboard-activity.sql",
    description: "use the task list worker in the dashboard activity chart",
    kind: "additive",
  },
  {
    fromVersion: 116,
    toVersion: 117,
    file: "0118-stop-refill-of-a-named-budget.sql",
    description: "let a handler stop refill of a named budget",
    kind: "additive",
  },
  {
    fromVersion: 117,
    toVersion: 118,
    file: "0119-report-the-source-of-a-redrive-task-type-refusal.sql",
    description:
      "report the source of a redrive task type refusal and check new copies in dry runs",
    kind: "additive",
  },
  {
    fromVersion: 118,
    toVersion: 119,
    file: "0120-charge-the-full-cost-of-a-named-budget-at-claim.sql",
    description: "charge the full cost of a named budget at claim",
    kind: "additive",
  },
  {
    fromVersion: 119,
    toVersion: 120,
    file: "0121-validate-the-budget-cost-of-each-task.sql",
    description: "validate the budget cost of each task",
    kind: "additive",
  },
  {
    fromVersion: 120,
    toVersion: 121,
    file: "0122-add-worker-names.sql",
    description: "add worker names to registration and dashboard reads",
    kind: "additive",
  },
  {
    fromVersion: 121,
    toVersion: 122,
    file: "0123-validate-worker-names.sql",
    description: "validate worker names",
    kind: "additive",
  },
  {
    fromVersion: 122,
    toVersion: 123,
    file: "0124-charge-a-named-budget-before-a-checkpoint-operation.sql",
    description: "charge a named budget before a checkpoint operation",
    kind: "additive",
  },
  {
    fromVersion: 123,
    toVersion: 124,
    file: "0125-explain-named-budget-waits.sql",
    description: "explain named budget waits",
    kind: "additive",
  },
  {
    fromVersion: 124,
    toVersion: 125,
    file: "0126-route-tasks-by-handler-version.sql",
    description: "add handler routes to tasks",
    kind: "additive",
  },
  {
    fromVersion: 125,
    toVersion: 126,
    file: "0127-index-ready-handler-routes.sql",
    description: "index ready handler routes",
    kind: "additive",
    execution: "nontransactional",
  },
  {
    fromVersion: 126,
    toVersion: 127,
    file: "0128-activate-handler-version-routing.sql",
    description: "route tasks by handler version",
    kind: "additive",
  },
  {
    fromVersion: 127,
    toVersion: 128,
    file: "0129-dashboard-task-feature-hints.sql",
    description: "add dashboard task feature hints",
    kind: "additive",
  },
  {
    fromVersion: 128,
    toVersion: 129,
    file: "0130-cancel-children-that-opt-in.sql",
    description: "cancel children that opt in when the parent is canceled",
    kind: "additive",
  },
  {
    fromVersion: 129,
    toVersion: 130,
    file: "0131-join-named-children-in-sequence.sql",
    description: "join named children in sequence",
    kind: "additive",
  },
  {
    fromVersion: 130,
    toVersion: 131,
    file: "0132-validate-named-child-joins.sql",
    description: "validate named child joins",
    kind: "additive",
  },
  {
    fromVersion: 131,
    toVersion: 132,
    file: "0133-add-a-durable-signal-inbox.sql",
    description: "add a durable signal inbox to a task",
    kind: "additive",
  },
  {
    fromVersion: 132,
    toVersion: 133,
    file: "0134-continue-as-new.sql",
    description: "continue a full-tier task with a new task identity",
    kind: "additive",
  },
  {
    fromVersion: 133,
    toVersion: 134,
    file: "0135-fork-from-one-verified-checkpoint.sql",
    description: "fork a failed task from one verified checkpoint",
    kind: "additive",
  },
  {
    fromVersion: 134,
    toVersion: 135,
    file: "0136-bound-dashboard-cursor-page.sql",
    description: "bound the first dashboard task cursor page",
    kind: "additive",
  },
  {
    fromVersion: 135,
    toVersion: 136,
    file: "0137-record-outcome-queues.sql",
    description: "record the queue on full-tier task outcomes",
    kind: "additive",
  },
  {
    fromVersion: 136,
    toVersion: 137,
    file: "0138-count-dashboard-outcomes.sql",
    description: "index and count dashboard outcomes by state and queue",
    kind: "additive",
    execution: "nontransactional",
  },
  {
    fromVersion: 137,
    toVersion: 138,
    file: "0139-bound-dashboard-worker-activity.sql",
    description: "bound the dashboard activity lookup by task and attempt",
    kind: "additive",
  },
  {
    fromVersion: 138,
    toVersion: 139,
    file: "0140-retry-task-group-callbacks.sql",
    description: "retry failed task group callback enqueues",
    kind: "additive",
    execution: "nontransactional",
  },
  {
    fromVersion: 139,
    toVersion: 140,
    file: "0141-claim-past-exhausted-budgets.sql",
    description: "claim past exhausted named budgets",
    kind: "additive",
  },
  {
    fromVersion: 140,
    toVersion: 141,
    file: "0142-widen-task-priority-checks.sql",
    description: "widen task priority checks",
    kind: "additive",
  },
  {
    fromVersion: 141,
    toVersion: 142,
    file: "0143-accept-negative-task-priorities.sql",
    description: "accept negative task priorities",
    kind: "additive",
  },
  {
    fromVersion: 142,
    toVersion: 143,
    file: "0144-durable-task-lifecycle.sql",
    description: "add durable task compensation, checkpoint retries, task updates and termination",
    kind: "additive",
  },
  {
    fromVersion: 143,
    toVersion: 144,
    file: "0145-weighted-budget-waits.sql",
    description: "keep weighted budget waits separate from exhausted concurrency",
    kind: "additive",
  },
  {
    fromVersion: 144,
    toVersion: 145,
    file: "0146-bound-filtered-claim-lookups.sql",
    description: "read the filtered claim window once before task lookups",
    kind: "additive",
  },
  {
    fromVersion: 145,
    toVersion: 146,
    file: "0147-start-worker-task-pages-from-the-worker.sql",
    description: "start a worker-filtered task page from the worker",
    kind: "additive",
  },
  {
    fromVersion: 146,
    toVersion: 147,
    file: "0148-match-a-task-search-to-names-and-ids.sql",
    description: "match a dashboard task search to names and task IDs",
    kind: "additive",
  },
  {
    fromVersion: 147,
    toVersion: 148,
    file: "0149-select-several-dashboard-filter-values.sql",
    description: "select several values in a dashboard filter and search its menu",
    kind: "additive",
  },
];

/**
 * The last release whose migration chain still starts below {@link WORKHORSE_SCHEMA_BASELINE_VERSION}.
 *
 * 0.2.1 shipped the steps `0002`–`0005` that this release dropped, so it is the one route from a
 * 0.1.x database to the current baseline. A refusal below the baseline names it.
 */
export const LAST_RELEASE_BELOW_BASELINE = "0.2.1";

/** Read the body of one shipped migration step. `workhorse schema status` reads it too. */
export async function readSchemaMigrationStep(file: string): Promise<string> {
  return readFile(sqlAsset(`migrations/${file}`), "utf8");
}

function schemaMigrationPlan(lockTimeoutMs?: number): SchemaMigrationPlan {
  return {
    baselineVersion: WORKHORSE_SCHEMA_BASELINE_VERSION,
    lastReleaseBelowBaseline: LAST_RELEASE_BELOW_BASELINE,
    currentVersion: WORKHORSE_SCHEMA_VERSION,
    steps: SCHEMA_MIGRATIONS,
    readStep: readSchemaMigrationStep,
    lockTimeoutMs,
  };
}

function sqlAsset(relativePath: string): URL {
  const packaged = new URL(`../sql/${relativePath}`, import.meta.url);
  if (existsSync(fileURLToPath(packaged))) return packaged;
  const repositoryPath = relativePath === "schema.sql" ? "schema/current.sql" : relativePath;
  return new URL(`../../../sql/${repositoryPath}`, import.meta.url);
}

/** One client protocol version and how many live workers reported it. */
export interface WorkerClientProtocol {
  /** The protocol version, or `null` for workers whose SDK predates the column. */
  readonly version: number | null;
  readonly workers: number;
}

/**
 * Which client protocol versions the visible fleet is still speaking, or `null` when the installed
 * schema is too old to record them.
 *
 * `workhorse schema contract` removes superseded functions and narrows
 * `workhorse.protocol_version`, which stops every process that speaks a removed protocol
 * ([ADR 0057](../../../docs/decisions/0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md)).
 * This is the evidence that step is gated on. It is evidence and not proof: producers never
 * register, so a protocol absent here may still have callers.
 *
 * An older schema may lack this function, which is the normal first half of a rolling
 * upgrade. That returns `null` rather than throwing, because the command an operator runs to
 * discover the schema is behind must not fail on the schema being behind.
 */
export async function readWorkerClientProtocols(
  database: Queryable,
): Promise<WorkerClientProtocol[] | null> {
  try {
    const result = await database.query<{
      client_protocol_version: number | null;
      workers: number;
    }>(SQL_STATEMENTS["worker_client_protocols_v1"]);
    return result.rows.map((row) => ({
      version: row.client_protocol_version,
      workers: row.workers,
    }));
  } catch (error) {
    if (isMissingDatabaseFunctionError(error) || isMissingDatabaseRelationError(error)) return null;
    throw error;
  }
}

export {
  isMissingDatabaseRelationError,
  readProtocolVersions,
  readSchemaVersion,
  SCHEMA_MIGRATION_LOCK_TIMEOUT_MS,
};

/**
 * The component that runs a schema compatibility check. The `schema-not-installed` refusal names
 * it, so an application that only enqueues is not told to mount the dashboard.
 */
export type SchemaCheckCaller = "application" | "queue" | "admin" | "worker" | "dashboard";

export interface AssertSchemaCompatibleOptions {
  /** The component that waits for the schema. Defaults to `"application"`. */
  caller?: SchemaCheckCaller;
}

const SCHEMA_NOT_INSTALLED_DEADLINES: Readonly<Record<SchemaCheckCaller, string>> = {
  application: "before the application starts",
  queue: "before you use the Queue",
  admin: "before you use the Admin",
  worker: "before you start the Worker",
  dashboard: "before you mount the dashboard",
};

/** The sentence a caller reads when the database has no Workhorse schema. */
function schemaNotInstalledMessage(caller: SchemaCheckCaller): string {
  return `Workhorse schema is not installed. Install it with \`workhorse schema install\` or installSchema ${SCHEMA_NOT_INSTALLED_DEADLINES[caller]}.`;
}

/**
 * Check compatibility without creating or changing database objects.
 *
 * The runtime declares a floor and no ceiling. Inside a major line a migration only adds
 * ([ADR 0053](../../../docs/decisions/0053-start-migrations-at-0-1-0-and-keep-them-additive.md)),
 * so a schema newer than the one this build was compiled against still carries every function it
 * calls, and refusing it would turn every rolling deployment into an outage. The ceiling comes
 * from the database instead: `workhorse.protocol_version` lists the client protocols the installed
 * schema still answers, and a major release drops the ones it stops serving.
 *
 * A refusal throws {@link SchemaCompatibilityError}, whose `code` names it in the vocabulary
 * Python and Go share. A database this cannot read at all throws a plain `Error`, because an
 * unreachable database is not a verdict about versions. `options.caller` names the component in
 * the `schema-not-installed` message.
 */
export async function assertSchemaCompatible(
  database: Queryable,
  options: AssertSchemaCompatibleOptions = {},
): Promise<void> {
  const caller = options.caller ?? "application";
  if (!Object.hasOwn(SCHEMA_NOT_INSTALLED_DEADLINES, caller)) {
    throw new TypeError(
      `Schema check caller must be one of ${Object.keys(SCHEMA_NOT_INSTALLED_DEADLINES).join(", ")}`,
    );
  }
  const refusal = await readSchemaRefusal(database, (error) => {
    throw new Error(
      "Unable to verify Workhorse schema compatibility because the database query failed.",
      { cause: error },
    );
  });
  if (refusal !== null) throw refusal(caller);
}

/** A refusal before it names its caller. Each call builds a new error. */
type SchemaRefusal = (caller: SchemaCheckCaller) => SchemaCompatibilityError;

/**
 * The check of {@link assertSchemaCompatible}: the refusal, or `null` when this runtime accepts
 * the schema. `unreadable` decides what a query failure that is not a missing relation throws.
 */
async function readSchemaRefusal(
  database: Queryable,
  unreadable: (error: unknown) => never,
): Promise<SchemaRefusal | null> {
  let state: CompatibilityState;
  try {
    state = await readCompatibilityState(database);
  } catch (error) {
    // A missing relation is a version disagreement an operator can act on, so it carries a code.
    // Any other query failure is the database being unreachable or unreadable, which is not a
    // compatibility verdict and must not be catchable as one.
    if (isMissingDatabaseRelationError(error)) {
      return (caller) =>
        new SchemaCompatibilityError(
          "schema-not-installed",
          schemaNotInstalledMessage(caller),
          { installedVersion: null, expectedVersion: WORKHORSE_SCHEMA_VERSION },
          { cause: error },
        );
    }
    unreadable(error);
  }
  const refusal = schemaCompatibilityRefusal(state);
  if (refusal === null) return null;
  return () =>
    new SchemaCompatibilityError(refusal.code, refusal.message, {
      installedVersion: state.schemaVersion,
      expectedVersion: WORKHORSE_SCHEMA_VERSION,
    });
}

/**
 * Run the compatibility check until PostgreSQL answers it, then reuse that answer.
 *
 * The answer is success or a refusal, which reaches each call as a {@link SchemaCompatibilityError}
 * that names the caller of that call. A driver error is not an answer, so the next call queries
 * again. The call gets the driver error unchanged, so a caller that branches on its SQLSTATE sees
 * the same error as from the statement of the call. Each `Queue` and each `Admin` holds one for its
 * lifetime, as the `Queue` and `Admin` of the other SDKs do. A worker shares the one of its queue.
 *
 * The answer is shared, but a query in flight is not: calls that overlap on one connection share
 * its query, and a call on another connection sends its own. Otherwise a caller transaction that
 * holds the last pooled connection would wait for a check that waits for that connection.
 */
export class CachedSchemaCompatibilityCheck {
  private answer: { readonly refusal: SchemaRefusal | null } | undefined;
  private readonly inFlight = new WeakMap<Queryable, Promise<void>>();

  /** Check through `database`, the connection the call uses, unless an answer is known. */
  async assert(database: Queryable, caller: SchemaCheckCaller): Promise<void> {
    if (this.answer === undefined) {
      let check = this.inFlight.get(database);
      if (check === undefined) {
        check = this.query(database);
        this.inFlight.set(database, check);
      }
      await check;
    }
    if (this.answer?.refusal) throw this.answer.refusal(caller);
  }

  private async query(database: Queryable): Promise<void> {
    try {
      const refusal = await readSchemaRefusal(database, (error) => {
        throw error;
      });
      this.answer ??= { refusal };
    } finally {
      this.inFlight.delete(database);
    }
  }
}

/** `database`, with the compatibility check for `caller` before each statement. */
export function schemaCheckedQueryable(
  database: Queryable,
  check: CachedSchemaCompatibilityCheck,
  caller: SchemaCheckCaller,
): Queryable {
  return {
    async query<R extends QueryResultRow = QueryResultRow>(
      text: string,
      values?: readonly unknown[],
    ): Promise<QueryResult<R>> {
      await check.assert(database, caller);
      return database.query<R>(text, values);
    },
  };
}

/** A refusal in both vocabularies: the code a caller branches on, the sentence a person reads. */
export interface SchemaCompatibilityRefusal {
  /** The code Python and Go spell identically. See {@link SchemaCompatibilityCode}. */
  readonly code: SchemaCompatibilityCode;
  /** The sentence `assertSchemaCompatible` throws and `workhorse schema status` prints. */
  readonly message: string;
}

/**
 * Say why this runtime refuses an installed schema, or `null` when it accepts one.
 *
 * `assertSchemaCompatible` throws this refusal and `workhorse schema status` reports it, so the
 * deployment gate and the process that starts after it cannot reach opposite verdicts. The order
 * of the tests is the order in `protocol/v1/compatibility.json`, which Python's
 * `compatibility_refusal` and Go's `CheckCompatibility` also follow.
 *
 * `clientProtocolVersion` defaults to the protocol this build speaks. A caller passes another
 * version only to ask what a different client would meet.
 */
export function schemaCompatibilityRefusal(
  state: CompatibilityState,
  clientProtocolVersion: number = PROTOCOL_VERSION,
): SchemaCompatibilityRefusal | null {
  if (state.schemaVersion === null) {
    return {
      code: "schema-not-installed",
      message:
        "Workhorse schema version is missing or ambiguous. Reinstall the schema before starting.",
    };
  }
  if (state.schemaVersion < MINIMUM_SCHEMA_VERSION) {
    return {
      code: "schema-too-old",
      message: `Workhorse schema version ${state.schemaVersion} is below the minimum ${MINIMUM_SCHEMA_VERSION} this runtime requires. Migrate the database before starting this release.`,
    };
  }
  if (clientProtocolVersion < MINIMUM_PROTOCOL_VERSION) {
    return {
      code: "client-protocol-too-old",
      message: `SQL protocol ${clientProtocolVersion} is below the minimum ${MINIMUM_PROTOCOL_VERSION} this runtime supports. Use a client build that speaks a supported protocol.`,
    };
  }
  if (clientProtocolVersion > MAXIMUM_PROTOCOL_VERSION) {
    return {
      code: "client-protocol-too-new",
      message: `SQL protocol ${clientProtocolVersion} is above the maximum ${MAXIMUM_PROTOCOL_VERSION} this runtime supports. Use a client build that speaks a supported protocol.`,
    };
  }
  const served = state.servedProtocolVersions;
  if (served.length > 0 && !served.includes(clientProtocolVersion)) {
    const oldest = Math.min(...served);
    return clientProtocolVersion < oldest
      ? {
          code: "schema-too-new",
          message: `Workhorse schema serves SQL protocol ${served.join(", ")} and no longer serves protocol ${clientProtocolVersion} this runtime speaks. Upgrade this release.`,
        }
      : {
          code: "schema-too-old",
          message: `Workhorse schema serves SQL protocol ${served.join(", ")} and does not yet serve protocol ${clientProtocolVersion} this runtime speaks. Migrate the database before starting this release.`,
        };
  }
  return null;
}

export interface MigrateSchemaOptions {
  /**
   * Milliseconds a migration body waits for a table lock before it gives up. Defaults to
   * `SCHEMA_MIGRATION_LOCK_TIMEOUT_MS`. Waiting for another migrator is separate and unbounded.
   */
  lockTimeoutMs?: number;
}

/** Where a `migrateSchema` run finished. */
export interface MigrateSchemaResult {
  /** The installed schema version after the run. */
  readonly finishedVersion: number;
  /**
   * The contract step the run stopped before, when one was next in the chain.
   *
   * A stop is not a failure: the schema still serves every protocol it served, so the deployment
   * proceeds and the operator applies the step later with `workhorse schema contract`.
   */
  readonly contractStop: SchemaMigrationStep | null;
}

/**
 * Apply the immutable forward-only steps from the supported baseline to the current schema.
 *
 * The run applies additive steps and stops before the first contract step, which only
 * {@link contractSchema} applies.
 */
export async function migrateSchema(
  database: Queryable,
  options: MigrateSchemaOptions = {},
): Promise<MigrateSchemaResult> {
  const { finishedVersion, contractStop } = await runSchemaMigration(
    database,
    schemaMigrationPlan(options.lockTimeoutMs),
  );
  return { finishedVersion, contractStop };
}

/**
 * Migrate the schema, and give the line that `workhorse schema migrate` writes.
 *
 * The line starts from the version that this run read before its first step. If a peer migrator
 * finishes before that read, the line says that the schema is already current, because this run
 * applied no step.
 */
export async function migrateSchemaWithReport(
  database: Queryable,
  options: MigrateSchemaOptions = {},
): Promise<string> {
  const run = await runSchemaMigration(database, schemaMigrationPlan(options.lockTimeoutMs));
  return describeSchemaMigrateReport({
    beforeVersion: run.startVersion,
    finishedVersion: run.finishedVersion,
    currentVersion: WORKHORSE_SCHEMA_VERSION,
    contractStop: run.contractStop,
  });
}

/** Where a migration run finished, and the version that its own read gave before the first step. */
interface SchemaMigrationRun extends MigrateSchemaResult {
  readonly startVersion: number;
}

/**
 * Do what `migrateSchema` does along `plan`. First refuse an unsupported server, then read the
 * installed version, then apply the steps. A database with no schema gets the sentence that names
 * `installSchema`.
 */
export async function runSchemaMigration(
  database: Queryable,
  plan: SchemaMigrationPlan,
): Promise<SchemaMigrationRun> {
  await assertSupportedPostgres(database);
  let startVersion: number | null;
  try {
    startVersion = await readSchemaVersion(database);
  } catch (error) {
    throw new Error(
      isMissingDatabaseRelationError(error)
        ? SCHEMA_MESSAGES.migrateNotInstalled
        : SCHEMA_MESSAGES.migrateVersionUnreadable,
      { cause: error },
    );
  }
  if (startVersion === null) throw new Error(SCHEMA_MESSAGES.migrateVersionAmbiguous);
  const result = await applySchemaMigrationPlan(database, plan, startVersion);
  return { startVersion, ...result };
}

export interface ContractSchemaOptions {
  /**
   * The explicit confirmation the command requires. Without it the outcome is `unconfirmed` and
   * nothing is applied; with it the step applies even while the gate still sees workers on a
   * retiring protocol, because the registry is evidence and never proof.
   */
  confirmed?: boolean;
  /** Same bound {@link MigrateSchemaOptions.lockTimeoutMs} gives the additive path. */
  lockTimeoutMs?: number;
}

export type { SchemaContractOutcome };

/**
 * Apply the one contract step pending at the installed version, on the operator's schedule.
 *
 * The gate is the registry: the step refuses to apply unconfirmed while
 * `workhorse.worker_registry` can name a worker on a retiring protocol heartbeating inside its
 * lease. Producers never register, so the evidence can never prove no caller remains —
 * confirmation is required either way.
 */
export async function contractSchema(
  database: Queryable,
  options: ContractSchemaOptions = {},
): Promise<SchemaContractOutcome> {
  await assertSupportedPostgres(database);

  let version: number | null;
  try {
    version = await readSchemaVersion(database);
  } catch (error) {
    throw new Error(
      isMissingDatabaseRelationError(error)
        ? "Workhorse schema is not installed. Run installSchema for a fresh database."
        : "Unable to read the Workhorse schema version before applying a contract step.",
      { cause: error },
    );
  }

  return planSchemaContract(database, schemaMigrationPlan(options.lockTimeoutMs), {
    confirmed: options.confirmed,
    installedVersion: version,
  });
}

export async function installSchema(database: Queryable): Promise<void> {
  // An unsupported server must fail here, with its own version in the message, rather than part
  // way through executing schema.sql.
  await assertSupportedPostgres(database);
  // Validation uses a canonical clean-database schema rather than incremental migrations.
  // Production callers must not treat this as a safe upgrade mechanism for an existing schema.
  const existing = await database.query<{
    schema_exists: boolean;
    version_table_exists: boolean;
    legacy_relation_exists: boolean;
  }>(SQL_STATEMENTS["schema_installation_probe"]);
  const state = expectOneRow(existing, "the schema installation probe");
  if (state.schema_exists) {
    if (!state.version_table_exists) throw new Error(SCHEMA_MESSAGES.installUnversioned);
    const versions = await database.query<{ version: number }>(SQL_STATEMENTS["schema_version"]);
    if (
      versions.rows.length !== 1 ||
      versions.rows[0]?.version !== WORKHORSE_SCHEMA_VERSION ||
      state.legacy_relation_exists
    )
      throw new Error(
        formatSchemaMessage(SCHEMA_MESSAGES.installNotClean, {
          currentVersion: WORKHORSE_SCHEMA_VERSION,
        }),
      );
  }
  const schemaUrl = sqlAsset("schema.sql");
  const sql = await readFile(schemaUrl, "utf8");
  try {
    await database.query(sql);
  } catch (error) {
    // schema.sql holds its own BEGIN. On a dedicated Client, a failed statement leaves that session
    // in an aborted transaction, where each later statement fails with 25P02. End it, so that the
    // connection of the caller is usable again. The original error goes to the caller unchanged.
    await database.query(ABORT_FAILED_STEP).catch(() => undefined);
    throw error;
  }
}
