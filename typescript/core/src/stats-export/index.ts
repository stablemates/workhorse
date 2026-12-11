/**
 * The statistics export: the document of `workhorse.dashboard_stats_export_v1`, its data
 * dictionary, and the one writer of `export.json`, the alias map and the CSV files.
 *
 * This entry point imports no Node.js module and no database driver, so the dashboard browser app
 * and the CLI use the same code.
 */
export {
  STATS_EXPORT_TABLES,
  type StatsExportCell,
  type StatsExportClampedInput,
  type StatsExportColumn,
  type StatsExportColumnType,
  type StatsExportCoverage,
  type StatsExportDocument,
  type StatsExportGrain,
  type StatsExportRequest,
  type StatsExportTable,
  type StatsExportTableName,
  type StatsExportTruncation,
  type StatsExportUnit,
} from "./document.js";
export {
  STATS_EXPORT_DICTIONARY,
  type StatsExportDictionary,
  type StatsExportDictionaryColumn,
  type StatsExportDictionaryTable,
} from "./dictionary.js";
export { STATS_EXPORT_EXAMPLE_PROMPT } from "./prompt.js";
export { csvField, csvText, statsExportCsvFiles, statsExportCsvTable } from "./csv.js";
export {
  STATS_EXPORT_ALIAS_MAP_LIMIT_BYTES,
  STATS_EXPORT_FILE_LIMIT_BYTES,
  StatsExportTooLargeError,
  serializeExport,
  type SerializeExportOptions,
  type SerializedStatsExport,
  type StatsExportAlias,
  type StatsExportAliasKind,
  type StatsExportFile,
} from "./serialize.js";
