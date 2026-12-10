import type { StatsExportCell, StatsExportDocument, StatsExportTableName } from "./document.js";
import { STATS_EXPORT_TABLES } from "./document.js";
import { canonicalJson } from "./json.js";

/** A text that a spreadsheet can read as a formula. */
const formulaStart = /^[=+\-@\t\r\n]/;

/**
 * One CSV field (RFC 4180).
 *
 * `null` is an empty field and an empty text is `""`. A text that starts with `=`, `+`, `-`, `@`,
 * a tab, a carriage return or a line feed gets a leading apostrophe. A JSON or array value is its
 * compact JSON text. A field with a comma, a quote, CR or LF is quoted, with each quote doubled.
 */
export function csvField(value: StatsExportCell | undefined): string {
  if (value === null || value === undefined) return "";
  let text: string;
  if (typeof value === "string") {
    if (value === "") return '""';
    text = formulaStart.test(value) ? `'${value}` : value;
  } else if (typeof value === "number" || typeof value === "boolean") {
    text = String(value);
  } else {
    text = canonicalJson(value);
    return `"${text.replaceAll('"', '""')}"`;
  }
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Rows as CSV text: a header row and CRLF line ends, UTF-8 without a byte order mark. */
export function csvText(
  header: readonly string[],
  rows: readonly (readonly StatsExportCell[])[],
): string {
  const lines = [header.map((name) => csvField(name)).join(",")];
  for (const row of rows) lines.push(row.map((cell) => csvField(cell)).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

/** The tables whose rows refer to a pair. Their CSV files add `queue` and `taskType` after `pairId`. */
const PAIR_TABLES = new Set<StatsExportTableName>([
  "stats",
  "backlog",
  "taskSettings",
  "keySpread",
  "errors",
  "errorsHourly",
]);

/** The header and the rows of one table as its CSV file has them. */
export function statsExportCsvTable(
  document: StatsExportDocument,
  table: StatsExportTableName,
): { header: string[]; rows: StatsExportCell[][] } {
  const source = document.tables[table];
  const header = source.columns.map((column) => column.name);
  if (!PAIR_TABLES.has(table)) return { header, rows: source.rows };
  const pairColumns = document.tables.pairs.columns.map((column) => column.name);
  const idAt = pairColumns.indexOf("pairId");
  const queueAt = pairColumns.indexOf("queue");
  const typeAt = pairColumns.indexOf("taskType");
  const labels = new Map<StatsExportCell, [StatsExportCell, StatsExportCell]>();
  for (const pair of document.tables.pairs.rows) {
    labels.set(pair[idAt]!, [pair[queueAt]!, pair[typeAt]!]);
  }
  const at = header.indexOf("pairId");
  return {
    header: [...header.slice(0, at + 1), "queue", "taskType", ...header.slice(at + 1)],
    rows: source.rows.map((row) => {
      const [queue, taskType] = labels.get(row[at]!) ?? [null, null];
      return row.slice(0, at + 1).concat([queue, taskType], row.slice(at + 1));
    }),
  };
}

/** One CSV file per table, named `<table>.csv`, in the fixture order. */
export function statsExportCsvFiles(
  document: StatsExportDocument,
): { name: string; text: string }[] {
  return STATS_EXPORT_TABLES.map((table) => {
    const { header, rows } = statsExportCsvTable(document, table);
    return { name: `${table}.csv`, text: csvText(header, rows) };
  });
}
