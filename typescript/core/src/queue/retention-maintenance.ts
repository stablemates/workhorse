import { SQL_STATEMENTS } from "./sql-catalogue.generated.js";
import { expectOneRow } from "../errors.js";
import { writeLog, type WorkerLogSink } from "../stdout-log.js";
import { logInfo, withSpan } from "../telemetry.js";
import type {
  ColdExportDataset,
  ColdExportDatasetStatus,
  ColdExportPolicyDefinition,
  ColdExportStatus,
  Json,
  MaintenancePolicy,
  MaintenancePolicyDefinition,
  MaintenancePolicySetting,
  PolicyChangeAudit,
  PolicyChangeOptions,
  PolicyValueProvenance,
  RetentionPolicy,
  RetentionPolicyDefinition,
  RetentionPolicyImpact,
  RetentionPolicySetting,
} from "../types.js";
import { logLeasesRecovered, recordRecoveryTelemetry } from "./claim-lease-fence.js";
import { QueueModule } from "./module-context.js";
import { encodeStoredJson } from "./stored-json.js";
import { DATABASE_NOW, RUN_MAINTENANCE_SQL } from "./maintenance-contract.js";

export type MaintenancePhase =
  | "promote"
  | "recover"
  | "history_partitions"
  | "stat_rollup"
  | "stat_retention"
  | "event_retention"
  | "attempt_retention"
  | "schedule_occurrences"
  | "enqueue_idempotency"
  | "released_dependencies"
  | "terminal_tasks"
  | "task_groups";

export interface MaintenancePhaseResult {
  phase: MaintenancePhase;
  rowsAffected: number;
  durationMs: number;
  skippedLock: boolean;
  error: Json;
}

type MaintenancePhaseRow = {
  phase: MaintenancePhase;
  rows_affected: number;
  duration_ms: number;
  skipped_lock: boolean;
  error: Json;
  expired_leases: number;
  retried: number;
  retry_dimensions: Array<{ queue: string; type: string }>;
};

export type RetentionPolicyRow = {
  task_identity_retention_days: number | null;
  terminal_outcome_retention_days: number | null;
  task_event_retention_days: number | null;
  attempt_history_retention_days: number | null;
  schedule_occurrence_retention_days: number | null;
  statistics_retention_days: number | null;
  terminal_task_prune_limit: number;
  history_partitions_per_pass: number;
  default_partition_rows_per_pass: number;
  occurrence_rows_per_pass: number;
  statistics_rows_per_pass: number;
  application_task_identity_retention_days: number | null;
  application_terminal_outcome_retention_days: number | null;
  application_task_event_retention_days: number | null;
  application_attempt_history_retention_days: number | null;
  application_schedule_occurrence_retention_days: number | null;
  application_statistics_retention_days: number | null;
  application_terminal_task_prune_limit: number;
  application_history_partitions_per_pass: number;
  application_default_partition_rows_per_pass: number;
  application_occurrence_rows_per_pass: number;
  application_statistics_rows_per_pass: number;
  operator_overrides: string[];
  updated_at: Date;
};

type ColdExportStatusRow = {
  enabled: boolean;
  dataset: ColdExportDataset;
  exported_through: Date | null;
  exportable_through: Date;
  complete_segments: string | number;
  exporting_segment_start: Date | null;
  exporting_attempts: number | null;
  last_error: Json | null;
  updated_at: Date | null;
};

type MaintenancePolicyRow = {
  timezone: string;
  partition_preparation_interval_ms: number;
  terminal_cleanup_interval_ms: number;
  history_retention_local_time: string;
  statistics_rollup_interval_ms: number;
  statistics_group_limit: number;
  statistics_recompute_buckets: number;
  application_timezone: string;
  application_partition_preparation_interval_ms: number;
  application_terminal_cleanup_interval_ms: number;
  application_history_retention_local_time: string;
  application_statistics_rollup_interval_ms: number;
  application_statistics_group_limit: number;
  application_statistics_recompute_buckets: number;
  operator_overrides: string[];
  updated_at: Date;
};

const RETENTION_POLICY_COLUMNS: Readonly<Record<RetentionPolicySetting, string>> = {
  taskIdentityRetentionDays: "task_identity_retention_days",
  terminalOutcomeRetentionDays: "terminal_outcome_retention_days",
  taskEventRetentionDays: "task_event_retention_days",
  attemptHistoryRetentionDays: "attempt_history_retention_days",
  scheduleOccurrenceRetentionDays: "schedule_occurrence_retention_days",
  statisticsRetentionDays: "statistics_retention_days",
  terminalTaskPruneLimit: "terminal_task_prune_limit",
  historyPartitionsPerPass: "history_partitions_per_pass",
  defaultPartitionRowsPerPass: "default_partition_rows_per_pass",
  occurrenceRowsPerPass: "occurrence_rows_per_pass",
  statisticsRowsPerPass: "statistics_rows_per_pass",
};

const MAINTENANCE_POLICY_COLUMNS: Readonly<Record<MaintenancePolicySetting, string>> = {
  timezone: "timezone",
  partitionPreparationIntervalMs: "partition_preparation_interval_ms",
  terminalCleanupIntervalMs: "terminal_cleanup_interval_ms",
  historyRetentionLocalTime: "history_retention_local_time",
  statisticsRollupIntervalMs: "statistics_rollup_interval_ms",
  statisticsGroupLimit: "statistics_group_limit",
  statisticsRecomputeBuckets: "statistics_recompute_buckets",
};

function policyProvenance<TSetting extends string>(
  row: { operator_overrides: string[] },
  columns: Readonly<Record<TSetting, string>>,
  read: (value: unknown, setting: TSetting) => unknown = (value) => value,
): Record<TSetting, PolicyValueProvenance<unknown>> {
  const overrides = new Set(row.operator_overrides);
  const values = row as unknown as Record<string, unknown>;
  const entries = Object.entries(columns) as [TSetting, string][];
  return Object.fromEntries(
    entries.map(([setting, column]) => [
      setting,
      {
        source: overrides.has(column) ? "operator" : "application",
        applicationDefault: read(values[`application_${column}`], setting),
      },
    ]),
  ) as Record<TSetting, PolicyValueProvenance<unknown>>;
}

function policyColumnNames<TSetting extends string>(
  settings: readonly TSetting[],
  columns: Readonly<Record<TSetting, string>>,
): string[] {
  return settings.map((setting) => columns[setting]);
}

export function retentionPolicy(row: RetentionPolicyRow): RetentionPolicy {
  return {
    taskIdentityRetentionDays: row.task_identity_retention_days,
    terminalOutcomeRetentionDays: row.terminal_outcome_retention_days,
    taskEventRetentionDays: row.task_event_retention_days,
    attemptHistoryRetentionDays: row.attempt_history_retention_days,
    scheduleOccurrenceRetentionDays: row.schedule_occurrence_retention_days,
    statisticsRetentionDays: row.statistics_retention_days,
    terminalTaskPruneLimit: row.terminal_task_prune_limit,
    historyPartitionsPerPass: row.history_partitions_per_pass,
    defaultPartitionRowsPerPass: row.default_partition_rows_per_pass,
    occurrenceRowsPerPass: row.occurrence_rows_per_pass,
    statisticsRowsPerPass: row.statistics_rows_per_pass,
    provenance: policyProvenance(row, RETENTION_POLICY_COLUMNS) as RetentionPolicy["provenance"],
    updatedAt: new Date(row.updated_at),
  };
}

function localMaintenanceTime(value: string): string {
  return value.slice(0, 5);
}

function maintenancePolicy(row: MaintenancePolicyRow): MaintenancePolicy {
  const read = (value: unknown, setting: MaintenancePolicySetting): unknown =>
    setting === "historyRetentionLocalTime" ? localMaintenanceTime(value as string) : value;
  return {
    timezone: row.timezone,
    partitionPreparationIntervalMs: row.partition_preparation_interval_ms,
    terminalCleanupIntervalMs: row.terminal_cleanup_interval_ms,
    historyRetentionLocalTime: localMaintenanceTime(row.history_retention_local_time),
    statisticsRollupIntervalMs: row.statistics_rollup_interval_ms,
    statisticsGroupLimit: row.statistics_group_limit,
    statisticsRecomputeBuckets: row.statistics_recompute_buckets,
    provenance: policyProvenance(
      row,
      MAINTENANCE_POLICY_COLUMNS,
      read,
    ) as MaintenancePolicy["provenance"],
    updatedAt: row.updated_at,
  };
}

function coldExportStatus(rows: readonly ColdExportStatusRow[]): ColdExportStatus {
  const datasets = Object.fromEntries(
    rows.map((row): [ColdExportDataset, ColdExportDatasetStatus] => [
      row.dataset,
      {
        exportedThrough: row.exported_through,
        exportableThrough: row.exportable_through,
        completeSegments: Number(row.complete_segments),
        exporting:
          row.exporting_segment_start === null
            ? null
            : { segmentStart: row.exporting_segment_start, attempts: row.exporting_attempts ?? 0 },
        lastError: row.last_error,
      },
    ]),
  ) as ColdExportStatus["datasets"];
  const updatedAt = rows
    .map((row) => row.updated_at)
    .filter((value): value is Date => value !== null)
    .reduce<Date | null>(
      (latest, value) => (latest === null || value > latest ? value : latest),
      null,
    );
  return { enabled: rows[0]?.enabled ?? false, datasets, updatedAt };
}

function maintenancePhaseResult(row: MaintenancePhaseRow): MaintenancePhaseResult {
  return {
    phase: row.phase,
    rowsAffected: row.rows_affected,
    durationMs: row.duration_ms,
    skippedLock: row.skipped_lock,
    error: row.error,
  };
}

/**
 * The actor, the reason, and the request ID, in the order of the last parameters of each `_v2`
 * policy function. No audit gives no parameters, for the `_v1` function.
 */
function auditParameters(audit: PolicyChangeAudit | undefined): string[] {
  return audit === undefined ? [] : [audit.actor, audit.reason, audit.requestId];
}

/** Owns retention policy and maintenance operations behind the Queue facade. */
export class RetentionMaintenanceModule extends QueueModule {
  async tick(
    options: { promoteLimit?: number; recoverLimit?: number } = {},
    sink?: WorkerLogSink,
  ): Promise<MaintenancePhaseResult[]> {
    return this.maintenanceSpan("tick", sink, () =>
      withSpan("workhorse.recovery", {}, async (span) => {
        const result = await this.context.database.query<MaintenancePhaseRow>(
          SQL_STATEMENTS["tick_v1"],
          [options.promoteLimit ?? 1_000, options.recoverLimit ?? 1_000],
        );
        const recovery = result.rows.find((row) => row.phase === "recover");
        if (recovery !== undefined) {
          span.setAttribute("workhorse.recovery.skipped", recovery.skipped_lock);
          if (!recovery.skipped_lock && recovery.error === null) {
            recordRecoveryTelemetry(span, recovery);
            // Every worker logs the recovery of its tick, as the other SDKs do.
            logLeasesRecovered(recovery, sink);
          }
        }
        return result.rows.map(maintenancePhaseResult);
      }),
    );
  }

  async runMaintenance(
    options: { now?: Date } = {},
    sink?: WorkerLogSink,
  ): Promise<MaintenancePhaseResult[]> {
    return this.maintenanceSpan("background_routines", sink, async () => {
      const result = await this.context.database.query<MaintenancePhaseRow>(RUN_MAINTENANCE_SQL, [
        options.now ?? DATABASE_NOW,
      ]);
      return result.rows.map(maintenancePhaseResult);
    });
  }

  async prepareHistoryPartitions(
    options: { force?: boolean; now?: Date } = {},
  ): Promise<MaintenancePhaseResult[]> {
    return this.maintenanceSpan("history_partitions", undefined, async () => {
      const result = await this.context.database.query<MaintenancePhaseRow>(
        SQL_STATEMENTS["prepare_history_partitions_v1"],
        [options.force ?? false, options.now ?? DATABASE_NOW],
      );
      return result.rows.map(maintenancePhaseResult);
    });
  }

  async rollupStatistics(
    options: { force?: boolean; now?: Date; maxBuckets?: number } = {},
  ): Promise<MaintenancePhaseResult[]> {
    return this.maintenanceSpan("statistics_rollup", undefined, async () => {
      const result = await this.context.database.query<MaintenancePhaseRow>(
        SQL_STATEMENTS["rollup_stats_v1"],
        [options.force ?? false, options.now ?? DATABASE_NOW, options.maxBuckets ?? 240],
      );
      return result.rows.map(maintenancePhaseResult);
    });
  }

  async retainHistory(
    options: { force?: boolean; now?: Date } = {},
  ): Promise<MaintenancePhaseResult[]> {
    return this.maintenanceSpan("history_retention", undefined, async () => {
      const result = await this.context.database.query<MaintenancePhaseRow>(
        SQL_STATEMENTS["retain_history_v1"],
        [options.force ?? false, options.now ?? DATABASE_NOW],
      );
      return result.rows.map(maintenancePhaseResult);
    });
  }

  async pruneTerminalStorage(
    options: { force?: boolean; now?: Date } = {},
  ): Promise<MaintenancePhaseResult[]> {
    return this.maintenanceSpan("terminal_storage", undefined, async () => {
      const result = await this.context.database.query<MaintenancePhaseRow>(
        SQL_STATEMENTS["prune_terminal_storage_v1"],
        [options.force ?? false, options.now ?? DATABASE_NOW],
      );
      return result.rows.map(maintenancePhaseResult);
    });
  }

  async syncRetentionPolicy(
    definition: RetentionPolicyDefinition,
    options: { force?: boolean } = {},
  ): Promise<RetentionPolicy> {
    const result = await this.context.database.query<RetentionPolicyRow>(
      SQL_STATEMENTS["sync_retention_policy_v1"],
      [
        definition.taskIdentityRetentionDays,
        definition.terminalOutcomeRetentionDays,
        definition.taskEventRetentionDays,
        definition.attemptHistoryRetentionDays,
        definition.scheduleOccurrenceRetentionDays,
        definition.statisticsRetentionDays,
        definition.terminalTaskPruneLimit ?? null,
        definition.historyPartitionsPerPass ?? null,
        definition.defaultPartitionRowsPerPass ?? null,
        definition.occurrenceRowsPerPass ?? null,
        definition.statisticsRowsPerPass ?? null,
        options.force ?? false,
      ],
    );
    const policy = retentionPolicy(expectOneRow(result, "workhorse.sync_retention_policy_v1"));
    logInfo("workhorse.retention_policy.synchronized", "Retention policy synchronized");
    return policy;
  }

  // With an audit, each policy change calls the `_v2` function, which stores the audit for each
  // changed setting. Without one, it calls the released `_v1` function, which removes that entry.
  /** Encode the column overrides of a retention override, before any statement. */
  encodeRetentionOverrides(definition: Partial<RetentionPolicyDefinition>): string {
    return encodeStoredJson(
      Object.fromEntries(
        Object.entries(definition)
          .filter(
            (entry): entry is [RetentionPolicySetting, number | null] => entry[1] !== undefined,
          )
          .map(([setting, value]) => [RETENTION_POLICY_COLUMNS[setting], value]),
      ),
      "Retention policy overrides",
    );
  }

  /** Override the settings that {@link encodeRetentionOverrides} encoded. */
  async overrideRetentionPolicy(
    overrides: string,
    { audit }: PolicyChangeOptions = {},
  ): Promise<RetentionPolicy> {
    const name =
      audit === undefined ? "override_retention_policy_v1" : "override_retention_policy_v2";
    const result = await this.context.database.query<RetentionPolicyRow>(SQL_STATEMENTS[name], [
      overrides,
      ...auditParameters(audit),
    ]);
    return retentionPolicy(expectOneRow(result, `workhorse.${name}`));
  }

  async revertRetentionPolicy(
    settings: readonly RetentionPolicySetting[],
    { audit }: PolicyChangeOptions = {},
  ): Promise<RetentionPolicy> {
    const name = audit === undefined ? "revert_retention_policy_v1" : "revert_retention_policy_v2";
    const result = await this.context.database.query<RetentionPolicyRow>(SQL_STATEMENTS[name], [
      policyColumnNames(settings, RETENTION_POLICY_COLUMNS),
      ...auditParameters(audit),
    ]);
    return retentionPolicy(expectOneRow(result, `workhorse.${name}`));
  }

  /**
   * Encode the input of a retention preview, before any statement. JSON writes `NaN` as `null`,
   * which the preview reads as a disabled category, so such a value fails here.
   */
  encodeRetentionPreview(definition: Partial<RetentionPolicyDefinition>): string {
    return encodeStoredJson({ definition }, "Retention policy preview");
  }

  /** Preview the retention change that {@link encodeRetentionPreview} encoded. */
  async previewRetentionPolicy(input: string): Promise<RetentionPolicyImpact> {
    // dashboard_retention_preview_v1 merges the definition into the current policy. An absent or
    // undefined setting keeps its current value, and an explicit null disables its category.
    const result = await this.context.database.query<{ result: RetentionPolicyImpact }>(
      SQL_STATEMENTS["dashboard_retention_preview_v1"],
      [input],
    );
    return expectOneRow(result, "workhorse.dashboard_retention_preview_v1").result;
  }

  async getRetentionPolicy(): Promise<RetentionPolicy> {
    const result = await this.context.database.query<RetentionPolicyRow>(
      SQL_STATEMENTS["get_retention_policy_v1"],
    );
    return retentionPolicy(expectOneRow(result, "workhorse.get_retention_policy_v1"));
  }

  async syncMaintenancePolicy(
    definition: MaintenancePolicyDefinition,
    options: { force?: boolean } = {},
  ): Promise<MaintenancePolicy> {
    this.validateMaintenanceTime(definition.historyRetentionLocalTime);
    const result = await this.context.database.query<MaintenancePolicyRow>(
      SQL_STATEMENTS["sync_maintenance_policy_v1"],
      [
        definition.timezone,
        definition.partitionPreparationIntervalMs ?? null,
        definition.terminalCleanupIntervalMs ?? null,
        definition.historyRetentionLocalTime ?? null,
        definition.statisticsRollupIntervalMs ?? null,
        definition.statisticsGroupLimit ?? null,
        definition.statisticsRecomputeBuckets ?? null,
        options.force ?? false,
      ],
    );
    const policy = maintenancePolicy(expectOneRow(result, "workhorse.sync_maintenance_policy_v1"));
    logInfo("workhorse.maintenance_policy.synchronized", "Maintenance policy synchronized", {
      "workhorse.maintenance.timezone": policy.timezone,
    });
    return policy;
  }

  async overrideMaintenancePolicy(
    definition: Partial<MaintenancePolicyDefinition>,
    { audit }: PolicyChangeOptions = {},
  ): Promise<MaintenancePolicy> {
    this.validateMaintenanceTime(definition.historyRetentionLocalTime);
    const name =
      audit === undefined ? "override_maintenance_policy_v1" : "override_maintenance_policy_v2";
    const result = await this.context.database.query<MaintenancePolicyRow>(SQL_STATEMENTS[name], [
      definition.timezone ?? null,
      definition.partitionPreparationIntervalMs ?? null,
      definition.terminalCleanupIntervalMs ?? null,
      definition.historyRetentionLocalTime ?? null,
      definition.statisticsRollupIntervalMs ?? null,
      definition.statisticsGroupLimit ?? null,
      definition.statisticsRecomputeBuckets ?? null,
      ...auditParameters(audit),
    ]);
    return maintenancePolicy(expectOneRow(result, `workhorse.${name}`));
  }

  async revertMaintenancePolicy(
    settings: readonly MaintenancePolicySetting[],
    { audit }: PolicyChangeOptions = {},
  ): Promise<MaintenancePolicy> {
    const name =
      audit === undefined ? "revert_maintenance_policy_v1" : "revert_maintenance_policy_v2";
    const result = await this.context.database.query<MaintenancePolicyRow>(SQL_STATEMENTS[name], [
      policyColumnNames(settings, MAINTENANCE_POLICY_COLUMNS),
      ...auditParameters(audit),
    ]);
    return maintenancePolicy(expectOneRow(result, `workhorse.${name}`));
  }

  async setColdExportPolicy(definition: ColdExportPolicyDefinition): Promise<ColdExportStatus> {
    const result = await this.context.database.query<ColdExportStatusRow>(
      SQL_STATEMENTS["set_cold_export_policy_v1"],
      [definition.enabled, definition.from ?? null],
    );
    const status = coldExportStatus(result.rows);
    logInfo("workhorse.cold_export_policy.synchronized", "Cold export policy synchronized", {
      "workhorse.cold_export.enabled": status.enabled,
    });
    return status;
  }

  async getColdExportStatus(): Promise<ColdExportStatus> {
    const result = await this.context.database.query<ColdExportStatusRow>(
      SQL_STATEMENTS["get_cold_export_status_v1"],
    );
    return coldExportStatus(result.rows);
  }

  async getMaintenancePolicy(): Promise<MaintenancePolicy> {
    const result = await this.context.database.query<MaintenancePolicyRow>(
      SQL_STATEMENTS["get_maintenance_policy_v1"],
    );
    return maintenancePolicy(expectOneRow(result, "workhorse.get_maintenance_policy_v1"));
  }

  private validateMaintenanceTime(value: string | undefined): void {
    if (value !== undefined && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) {
      throw new RangeError("historyRetentionLocalTime must use 24-hour HH:mm form");
    }
  }

  private maintenanceSpan(
    operation: string,
    sink: WorkerLogSink | undefined,
    run: () => Promise<MaintenancePhaseResult[]>,
  ): Promise<MaintenancePhaseResult[]> {
    return withSpan(
      "workhorse.maintenance",
      { "workhorse.maintenance.operation": operation },
      async (span) => {
        const results = await run();
        span.setAttribute(
          "workhorse.maintenance.rows_affected",
          results.reduce((total, result) => total + result.rowsAffected, 0),
        );
        for (const result of results) {
          const attributes = {
            "workhorse.maintenance.operation": operation,
            "workhorse.maintenance.phase": result.phase,
            "workhorse.maintenance.rows_affected": result.rowsAffected,
            "workhorse.maintenance.skipped_lock": result.skippedLock,
          };
          if (result.rowsAffected === 0 && result.error === null) continue;
          writeLog(
            sink,
            "info",
            "workhorse.maintenance.completed",
            "Maintenance phase completed",
            attributes,
          );
        }
        return results;
      },
    );
  }
}
