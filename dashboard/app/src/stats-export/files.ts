import {
  STATS_EXPORT_TABLES,
  serializeExport,
  statsExportCsvFiles,
  type SerializeExportOptions,
  type StatsExportDocument,
  type StatsExportFile,
  STATS_EXPORT_EXAMPLE_PROMPT,
} from "@stablemates/workhorse/stats-export";
import { storedZip } from "./zip.js";

const encoder = new TextEncoder();

function line(label: string, value: unknown): string {
  return `- ${label}: ${value === null || value === undefined ? "none" : String(value)}`;
}

/** The README of the archive: the window, the coverage, the dictionary as text, and the prompt. */
function statsExportReadme(file: StatsExportFile, aliasMapOffered: boolean): string {
  const { coverage, request, dictionary } = file;
  const limits = STATS_EXPORT_TABLES.filter((table) => coverage.tables[table].limitHit);
  const parts: string[] = [
    "# Workhorse statistics export",
    "",
    "A read-only export of the rolling statistics, the current settings, and the source of each setting of one Workhorse database. Workhorse supplies the data only. It does not analyze the data and does not apply a change.",
    "",
    "## Files",
    "",
    "- `export.json`: the whole document, with this dictionary in its `dictionary` member.",
    ...STATS_EXPORT_TABLES.map(
      (table) => `- \`${table}.csv\`: ${dictionary.tables[table].meaning}`,
    ),
    "- `README.md`: this file.",
    "",
    "## Window and coverage",
    "",
    line("Generated at", file.generatedAt),
    line("Schema version", file.schemaVersion),
    line("Grain", request.grain),
    line("Requested days", request.windowDays),
    line("Pair limit", request.pairLimit),
    line("Stats interval", `[${coverage.stats.from}, ${coverage.stats.to})`),
    line("Stats empty reason", coverage.stats.emptyReason),
    line("Earliest bucket that exists", coverage.stats.earliestBucket),
    line("Retention cutoff", coverage.stats.retentionCutoff),
    line("Rollup enabled", coverage.rollup.enabled),
    line("Rollup lag (ms)", coverage.rollup.tierLagMs),
    line("Observed window", `[${coverage.observed.from}, ${coverage.observed.to})`),
    line(
      "Error hours",
      `[${coverage.observed.errorHours.from}, ${coverage.observed.errorHours.to})`,
    ),
    line("Live snapshot", coverage.snapshot.at),
    line("Reads that hit their row limit", limits.length === 0 ? "none" : limits.join(", ")),
    line(
      "Size cuts",
      coverage.size.truncated.length === 0
        ? "none"
        : coverage.size.truncated
            .map((cut) => `${cut.table} (${cut.rowsRemoved} rows, ${cut.stage})`)
            .join(", "),
    ),
    line(
      "Clamped request values",
      coverage.inputClamped.length === 0
        ? "none"
        : coverage.inputClamped
            .map((entry) => `${entry.field} ${JSON.stringify(entry.requested)} to ${entry.applied}`)
            .join(", "),
    ),
    "",
    "## Names",
    "",
    request.aliasLabels
      ? "Queue, task type, budget and namespace names are aliases (q1, t1, b1, n1)."
      : "Queue, task type, budget and namespace names are the application's own names.",
    request.includeErrorNames
      ? "Application error names are the stored names."
      : "Application error names are aliases (AppError<errorId>). Workhorse error names stay readable.",
    request.includeErrorMessages
      ? "Error messages are included. They come from the application, can contain customer data, secrets and host names, and can repeat a name that an alias hides. Workhorse does not clean them."
      : "Error messages are not included.",
    aliasMapOffered
      ? "The alias map is a separate download and is not in this archive."
      : "No alias was made, so no alias map exists.",
    "",
    "## CSV files",
    "",
    'UTF-8 without a byte order mark, comma separator, a header row, CRLF line ends. An empty field is null; an empty text is "". A JSON or array value is its compact JSON text. The tables that refer to a pair add the columns queue and taskType after pairId. A text that starts with =, +, -, @, a tab, a carriage return or a line feed gets a leading apostrophe, so that a spreadsheet does not run it as a formula. export.json keeps the exact value.',
    "",
    "## Rules",
    "",
    ...dictionary.rules.map((rule) => `- ${rule}`),
    "",
    "## Codes",
    "",
    ...Object.entries(dictionary.codes).map(([code, meaning]) => `- \`${code}\`: ${meaning}`),
    "",
    "## Settings that Workhorse cannot see",
    "",
    "Ask the user for these values:",
    "",
    ...dictionary.notVisible.map((entry) => `- ${entry}`),
    "",
    "## Tables",
  ];
  for (const table of STATS_EXPORT_TABLES) {
    const entry = dictionary.tables[table];
    parts.push("", `### ${table}`, "", entry.meaning, "");
    parts.push(
      "| Column | Type | Unit | Grain | Meaning | Null |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const column of file.tables[table].columns) {
      const meaning = entry.columns[column.name];
      parts.push(
        `| ${column.name} | ${column.type} | ${column.unit} | ${column.grain} | ${meaning?.meaning ?? ""} | ${meaning?.null ?? ""} |`,
      );
    }
  }
  parts.push("", "## Example prompt", "", "```text", STATS_EXPORT_EXAMPLE_PROMPT, "```", "");
  return parts.join("\n");
}

/** The time part of a file name, without the colons that some file systems refuse. */
function statsExportFileStamp(generatedAt: string): string {
  return generatedAt.replaceAll(":", "-");
}

/** The two downloads of one export: the archive and, when an alias was made, the alias map. */
export interface StatsExportDownload {
  zipName: string;
  zip: Uint8Array;
  aliasMapName: string;
  /** The alias map CSV, or null when no alias was made. It is never in the archive. */
  aliasMap: string | null;
  file: StatsExportFile;
}

/**
 * Build the archive from one export document: `export.json` from `serializeExport`, one CSV file
 * per table, and `README.md`. The CSV and README files come from the aliased document, so a user can
 * send the archive and keep the alias map.
 */
export function buildStatsExportDownload(
  document: StatsExportDocument,
  options: SerializeExportOptions,
): StatsExportDownload {
  const serialized = serializeExport(document, options);
  const aliasMapOffered = serialized.aliases.length > 0;
  const entries = [
    { name: "export.json", data: serialized.bytes },
    ...statsExportCsvFiles(serialized.file).map((csv) => ({
      name: csv.name,
      data: encoder.encode(csv.text),
    })),
    {
      name: "README.md",
      data: encoder.encode(statsExportReadme(serialized.file, aliasMapOffered)),
    },
  ];
  const stamp = statsExportFileStamp(document.generatedAt);
  return {
    zipName: `workhorse-stats-${stamp}.zip`,
    zip: storedZip(entries, new Date(document.generatedAt)),
    aliasMapName: `workhorse-stats-${stamp}-aliases.csv`,
    aliasMap: aliasMapOffered ? serialized.aliasMap : null,
    file: serialized.file,
  };
}
