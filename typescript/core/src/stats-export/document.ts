/**
 * The statistics export document that `workhorse.dashboard_stats_export_v1` returns.
 *
 * The dashboard procedure `statsExport` and `workhorse admin stats-export` give this document.
 * PostgreSQL owns every value in it. This module only names its shape, so that
 * {@link serializeExport} and the dashboard can read it.
 */

/** The tables of a version 1 export, in the order of the column fixture. */
export const STATS_EXPORT_TABLES = [
  "pairs",
  "stats",
  "queues",
  "backlog",
  "budgets",
  "policies",
  "taskSettings",
  "keySpread",
  "errorNames",
  "errors",
  "errorsHourly",
  "workers",
] as const;

/** One table name of a version 1 export. */
export type StatsExportTableName = (typeof STATS_EXPORT_TABLES)[number];

/** The JSON type of the values of one column. */
export type StatsExportColumnType =
  | "timestamp"
  | "text"
  | "integer"
  | "number"
  | "boolean"
  | "json"
  | "text[]"
  | "integer[]";

/** The unit of the values of one column. */
export type StatsExportUnit = "count" | "ms" | "ratio" | "timestamp" | "none";

/** Whether a count or a measure is about tasks or about attempts. */
export type StatsExportGrain = "task" | "attempt" | "none";

/** The metadata of one column. */
export interface StatsExportColumn {
  name: string;
  type: StatsExportColumnType;
  unit: StatsExportUnit;
  grain: StatsExportGrain;
  nullable: boolean;
}

/** A JSON value in one cell. */
export type StatsExportCell =
  | string
  | number
  | boolean
  | null
  | readonly StatsExportCell[]
  | { readonly [key: string]: StatsExportCell };

/** One table: its columns, and one array of cells per row, in the column order. */
export interface StatsExportTable {
  columns: StatsExportColumn[];
  rows: StatsExportCell[][];
}

/** The request as the function applied it. */
export interface StatsExportRequest {
  windowDays: number;
  grain: "hour" | "day";
  pairLimit: number;
  includeErrorMessages: boolean;
  /** Written by {@link serializeExport}: true when queue, task type, budget and namespace names are aliases. */
  aliasLabels?: boolean;
  /** Written by {@link serializeExport}: false when application error names are aliases. */
  includeErrorNames?: boolean;
}

/** One request number that the function truncated or clamped. */
export interface StatsExportClampedInput {
  field: string;
  requested: StatsExportCell;
  applied: number;
}

/** One cut that the size budget made. */
export interface StatsExportTruncation {
  table: StatsExportTableName;
  rowsRemoved: number;
  /** `sql` for a cut of the SQL budget, `client` for a cut of the final 16 MiB limit. */
  stage: "sql" | "client";
}

/** What the export holds and what it misses. */
export interface StatsExportCoverage {
  inputClamped: StatsExportClampedInput[];
  rollup: {
    enabled: boolean;
    minuteWatermark: string;
    minuteLagMs: number;
    tierWatermark: string;
    tierLagMs: number;
  };
  stats: {
    from: string;
    to: string;
    requestedFrom: string;
    retentionCutoff: string | null;
    earliestBucket: string | null;
    emptyReason: "rollupBehindRetention" | "noRows" | "cutBySize" | null;
    sourceRowsRead: number;
    limitHit: boolean;
    namedPairs: number;
    namedPairsExported: number;
  };
  observed: {
    from: string;
    to: string;
    taskRowsRead: number;
    taskLimitHit: boolean;
    taskRowsOldest: string | null;
    attemptRowsRead: number;
    attemptLimitHit: boolean;
    attemptRowsOldest: string | null;
    errorHours: { from: string; to: string };
  };
  snapshot: {
    at: string;
    liveRowsRead: number;
    liveLimitHit: boolean;
  };
  size: { bytes: number; budgetBytes: number; truncated: StatsExportTruncation[] };
  tables: Record<StatsExportTableName, { rows: number; limitHit: boolean }>;
}

/** The document of `dashboard_stats_export_v1`. */
export interface StatsExportDocument {
  exportVersion: 1;
  generatedAt: string;
  schemaVersion: number;
  request: StatsExportRequest;
  coverage: StatsExportCoverage;
  tables: Record<StatsExportTableName, StatsExportTable>;
}
