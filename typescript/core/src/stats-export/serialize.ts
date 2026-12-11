import { csvText } from "./csv.js";
import { STATS_EXPORT_DICTIONARY, type StatsExportDictionary } from "./dictionary.js";
import {
  STATS_EXPORT_TABLES,
  type StatsExportCell,
  type StatsExportDocument,
  type StatsExportTable,
  type StatsExportTableName,
} from "./document.js";
import { orderedJson, utf8Bytes, utf8Length, type JsonShape } from "./json.js";

/** The largest `export.json` that {@link serializeExport} writes: 16 MiB. */
export const STATS_EXPORT_FILE_LIMIT_BYTES = 16 * 1024 * 1024;

/**
 * The largest alias map that {@link serializeExport} writes: 16 MiB.
 *
 * The row limits of `dashboard_stats_export_v1` keep the alias map of its documents at most
 * 9,060,701 bytes: one row for each of 2,000 queues, 200 task types, 23,005 budgets (2,000 budgets
 * and the 21,005 top rows of taskSettings), 6,000 namespaces and 1,999 application error names,
 * each value at most 257 bytes as a CSV field. Only a document that breaks the row limits reaches
 * this limit.
 */
export const STATS_EXPORT_ALIAS_MAP_LIMIT_BYTES = 16 * 1024 * 1024;

/**
 * An output of {@link serializeExport} is larger than its limit. Either the export file is larger
 * than {@link STATS_EXPORT_FILE_LIMIT_BYTES} after every cut of the cut order, or the alias map is
 * larger than {@link STATS_EXPORT_ALIAS_MAP_LIMIT_BYTES}. The tables that no cut removes and the
 * alias map have hard size bounds far below the limits, so a document from
 * `dashboard_stats_export_v1` never gives this error; a document that breaks the row limits does.
 */
export class StatsExportTooLargeError extends Error {
  /** The output that is too large: `export` for `export.json`, `aliasMap` for the alias map. */
  readonly output: "export" | "aliasMap";

  constructor(
    readonly bytes: number,
    output: "export" | "aliasMap" = "export",
  ) {
    super(
      output === "export"
        ? `The statistics export file has ${bytes} bytes after every size cut, more than the ` +
            `limit of ${STATS_EXPORT_FILE_LIMIT_BYTES} bytes. No file was written.`
        : `The statistics export alias map has ${bytes} bytes, more than the limit of ` +
            `${STATS_EXPORT_ALIAS_MAP_LIMIT_BYTES} bytes. No file was written.`,
    );
    this.output = output;
    this.name = "StatsExportTooLargeError";
  }
}

/** The options of {@link serializeExport}. */
export interface SerializeExportOptions {
  /** Replace queue, task type, budget and namespace names with q1, t1, b1, n1, ... Default false. */
  aliasLabels?: boolean;
  /** Keep application error names. Default false: they become AppError<errorId>. */
  includeErrorNames?: boolean;
}

/** The export document as `export.json` holds it: the aliased document and the dictionary. */
export interface StatsExportFile extends StatsExportDocument {
  dictionary: StatsExportDictionary;
}

/** The kinds of value that an alias replaces. */
export type StatsExportAliasKind = "queue" | "taskType" | "budget" | "namespace" | "errorName";

/** One alias that {@link serializeExport} made. */
export interface StatsExportAlias {
  kind: StatsExportAliasKind;
  alias: string;
  value: string;
}

/** The two outputs of one {@link serializeExport} call. */
export interface SerializedStatsExport {
  /** `export.json`: compact JSON, UTF-8, with one final line feed. */
  json: string;
  /** The UTF-8 bytes of {@link json}. */
  bytes: Uint8Array;
  /** The document that {@link json} holds, after the aliases and any client cut. */
  file: StatsExportFile;
  /** Each alias made, in the order of the alias map. Empty when no alias was made. */
  aliases: StatsExportAlias[];
  /** The alias map as CSV with the columns kind, alias, value. Empty text when no alias was made. */
  aliasMap: string;
}

const column: JsonShape = { order: ["name", "type", "unit", "grain", "nullable"] };
const table: JsonShape = { order: ["columns", "rows"], children: { columns: { items: column } } };
const dictionary: { insertion: true; each?: JsonShape; items?: JsonShape } = { insertion: true };
dictionary.each = dictionary;
dictionary.items = dictionary;

/** The member order of `export.json`. */
const fileShape: JsonShape = {
  order: [
    "exportVersion",
    "generatedAt",
    "schemaVersion",
    "request",
    "coverage",
    "tables",
    "dictionary",
  ],
  children: {
    request: {
      order: [
        "windowDays",
        "grain",
        "pairLimit",
        "includeErrorMessages",
        "aliasLabels",
        "includeErrorNames",
      ],
    },
    coverage: {
      order: ["inputClamped", "rollup", "stats", "observed", "snapshot", "size", "tables"],
      children: {
        inputClamped: { items: { order: ["field", "requested", "applied"] } },
        rollup: {
          order: ["enabled", "minuteWatermark", "minuteLagMs", "tierWatermark", "tierLagMs"],
        },
        stats: {
          order: [
            "from",
            "to",
            "requestedFrom",
            "retentionCutoff",
            "earliestBucket",
            "emptyReason",
            "sourceRowsRead",
            "limitHit",
            "namedPairs",
            "namedPairsExported",
          ],
        },
        observed: {
          order: [
            "from",
            "to",
            "taskRowsRead",
            "taskLimitHit",
            "taskRowsOldest",
            "attemptRowsRead",
            "attemptLimitHit",
            "attemptRowsOldest",
            "errorHours",
          ],
          children: { errorHours: { order: ["from", "to"] } },
        },
        snapshot: { order: ["at", "liveRowsRead", "liveLimitHit"] },
        size: {
          order: ["bytes", "budgetBytes", "truncated"],
          children: { truncated: { items: { order: ["table", "rowsRemoved", "stage"] } } },
        },
        tables: { order: STATS_EXPORT_TABLES, each: { order: ["rows", "limitHit"] } },
      },
    },
    tables: { order: STATS_EXPORT_TABLES, each: table },
    dictionary,
  },
};

function cells(document: StatsExportDocument, name: StatsExportTableName): StatsExportTable {
  return document.tables[name];
}

function at(tableValue: StatsExportTable, name: string): number {
  const index = tableValue.columns.findIndex((entry) => entry.name === name);
  if (index < 0) throw new Error(`statistics export column ${name} is missing`);
  return index;
}

function text(value: StatsExportCell | undefined): string | null {
  return typeof value === "string" ? value : null;
}

const SYNC = "sync:";
const OVERFLOW_TYPE = "__other__";

/**
 * Give each id that a label cell refers to the alias `<prefix><n>`. The ids are numbered by the
 * count of rows that refer to them, largest first, then by the id. Each slot is a table, the index
 * of its label column and the index of its id column. `value` gives the text of the alias map from
 * a label cell, or null when the cell names no value.
 */
function idAliases(
  slots: readonly [StatsExportTable, number, number][],
  prefix: string,
  value: (label: string) => string | null,
): Map<number, { alias: string; value: string }> {
  const counts = new Map<number, { rows: number; value: string }>();
  for (const [tableValue, labelAt, idAt] of slots) {
    for (const row of tableValue.rows) {
      const id = row[idAt];
      const label = text(row[labelAt]);
      const named = label === null ? null : value(label);
      if (typeof id !== "number" || named === null) continue;
      const entry = counts.get(id) ?? { rows: 0, value: named };
      entry.rows += 1;
      counts.set(id, entry);
    }
  }
  const ordered = [...counts.entries()].toSorted(
    ([leftId, left], [rightId, right]) => right.rows - left.rows || leftId - rightId,
  );
  return new Map(
    ordered.map(([id, entry], index) => [
      id,
      { alias: `${prefix}${index + 1}`, value: entry.value },
    ]),
  );
}

/** Apply the aliases of spec section 6.11 to the copy, and return each alias made. */
function applyAliases(
  document: StatsExportDocument,
  options: Required<SerializeExportOptions>,
): StatsExportAlias[] {
  const made: StatsExportAlias[] = [];
  if (options.aliasLabels) {
    const pairs = cells(document, "pairs");
    const queues = cells(document, "queues");
    const stats = cells(document, "stats");
    const budgets = cells(document, "budgets");
    const settings = cells(document, "taskSettings");

    // Queues: q<queueId>, keyed on the queueId and never on the name, because two queue names can
    // be equal after the label cut. Each pair refers to its queue by queueId; the queueOverflow
    // pair has no queue.
    const queueIdAt = at(queues, "queueId");
    const queueAt = at(queues, "queue");
    const pairQueueAt = at(pairs, "queue");
    const pairQueueIdAt = at(pairs, "queueId");
    const queueAliases: StatsExportAlias[] = [];
    for (const row of queues.rows) {
      const id = row[queueIdAt] as number;
      const name = text(row[queueAt]);
      if (name === null) continue;
      row[queueAt] = `q${id}`;
      queueAliases.push({ kind: "queue", alias: `q${id}`, value: name });
    }
    for (const row of pairs.rows) {
      const id = row[pairQueueIdAt];
      if (typeof id === "number" && text(row[pairQueueAt]) !== null) row[pairQueueAt] = `q${id}`;
    }

    // Task types: t<n>, keyed on the taskTypeId, by enqueued + attempts in stats, largest first,
    // then by pairId.
    const pairIdAt = at(pairs, "pairId");
    const typeAt = at(pairs, "taskType");
    const typeIdAt = at(pairs, "taskTypeId");
    const weightByPair = new Map<StatsExportCell, number>();
    const statPairAt = at(stats, "pairId");
    const enqueuedAt = at(stats, "enqueued");
    const attemptsAt = at(stats, "attempts");
    for (const row of stats.rows) {
      const weight = Number(row[enqueuedAt] ?? 0) + Number(row[attemptsAt] ?? 0);
      weightByPair.set(row[statPairAt]!, (weightByPair.get(row[statPairAt]!) ?? 0) + weight);
    }
    const typeRank = new Map<number, { weight: number; firstPair: number; value: string }>();
    for (const row of pairs.rows) {
      const type = text(row[typeAt]);
      const typeId = row[typeIdAt];
      if (type === null || type === OVERFLOW_TYPE || typeof typeId !== "number") continue;
      const pairId = row[pairIdAt] as number;
      const entry = typeRank.get(typeId) ?? { weight: 0, firstPair: pairId, value: type };
      entry.weight += weightByPair.get(pairId) ?? 0;
      entry.firstPair = Math.min(entry.firstPair, pairId);
      typeRank.set(typeId, entry);
    }
    const typeAlias = new Map(
      [...typeRank.entries()]
        .toSorted(
          ([, left], [, right]) => right.weight - left.weight || left.firstPair - right.firstPair,
        )
        .map(([typeId], index) => [typeId, `t${index + 1}`]),
    );
    for (const row of pairs.rows) {
      const typeId = row[typeIdAt];
      if (typeof typeId === "number" && typeAlias.has(typeId)) row[typeAt] = typeAlias.get(typeId)!;
    }
    const typeAliases = [...typeAlias.entries()].map(([typeId, alias]) => ({
      kind: "taskType" as const,
      alias,
      value: typeRank.get(typeId)!.value,
    }));

    // Budgets and namespaces: keyed on the budgetId and the namespaceId, never on the text,
    // because two names can be equal after the label cut. Ranked by the rows that refer to them,
    // largest first, then by the id, which is the byte order of the label key of the stored name.
    const budgetSlots: [StatsExportTable, number, number][] = [
      [budgets, at(budgets, "budget"), at(budgets, "budgetId")],
      [settings, at(settings, "budget"), at(settings, "budgetId")],
    ];
    const namespaceSlots: [StatsExportTable, number, number][] = [
      [queues, at(queues, "rateLimitSource"), at(queues, "rateLimitNamespaceId")],
      [queues, at(queues, "concurrencySource"), at(queues, "concurrencyNamespaceId")],
      [budgets, at(budgets, "source"), at(budgets, "namespaceId")],
    ];
    const budgetAlias = idAliases(budgetSlots, "b", (value) => value);
    const namespaceAlias = idAliases(namespaceSlots, "n", (value) =>
      value.startsWith(SYNC) ? value.slice(SYNC.length) : null,
    );
    for (const [tableValue, labelAt, idAt] of budgetSlots) {
      for (const row of tableValue.rows) {
        const alias = budgetAlias.get(row[idAt] as number);
        if (alias !== undefined && text(row[labelAt]) !== null) row[labelAt] = alias.alias;
      }
    }
    for (const [tableValue, labelAt, idAt] of namespaceSlots) {
      for (const row of tableValue.rows) {
        const alias = namespaceAlias.get(row[idAt] as number);
        if (alias !== undefined && text(row[labelAt])?.startsWith(SYNC)) {
          row[labelAt] = `${SYNC}${alias.alias}`;
        }
      }
    }

    const byNumber = (left: StatsExportAlias, right: StatsExportAlias): number =>
      Number(left.alias.replace(/^\D+/, "")) - Number(right.alias.replace(/^\D+/, ""));
    const listed = (
      kind: StatsExportAliasKind,
      aliases: Map<number, { alias: string; value: string }>,
    ): StatsExportAlias[] =>
      [...aliases.values()].map(({ alias, value }) => ({ kind, alias, value })).toSorted(byNumber);
    made.push(
      ...queueAliases.toSorted(byNumber),
      ...typeAliases.toSorted(byNumber),
      ...listed("budget", budgetAlias),
      ...listed("namespace", namespaceAlias),
    );
  }
  if (!options.includeErrorNames) {
    const names = cells(document, "errorNames");
    const idAt = at(names, "errorId");
    const kindAt = at(names, "errorKind");
    const nameAt = at(names, "errorName");
    for (const row of names.rows) {
      const value = text(row[nameAt]);
      if (row[kindAt] !== "application" || value === null) continue;
      const alias = `AppError${String(row[idAt])}`;
      row[nameAt] = alias;
      made.push({ kind: "errorName", alias, value });
    }
  }
  return made;
}

/** The rows that a client cut can remove, in the cut order of spec section 7. */
interface CutUnit {
  table: StatsExportTableName;
  rows: StatsExportCell[][];
  bytes: number;
  /** The bucket or hour that the unit holds, for the coverage. */
  time?: string;
}

function rowBytes(row: StatsExportCell[]): number {
  return utf8Length(orderedJson(row)) + 1;
}

function cutUnits(document: StatsExportDocument): CutUnit[] {
  const units: CutUnit[] = [];
  const byTime = (name: "errorsHourly" | "stats", timeColumn: string): void => {
    const source = cells(document, name);
    const index = at(source, timeColumn);
    const groups = new Map<string, StatsExportCell[][]>();
    for (const row of source.rows) {
      const key = String(row[index]);
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    for (const time of [...groups.keys()].toSorted()) {
      const rows = groups.get(time)!;
      units.push({
        table: name,
        rows,
        bytes: rows.reduce((sum, row) => sum + rowBytes(row), 0),
        time,
      });
    }
  };
  byTime("errorsHourly", "hourStart");
  byTime("stats", "bucketStart");
  const errors = cells(document, "errors");
  const attemptsAt = at(errors, "attempts");
  const errorPairAt = at(errors, "pairId");
  for (const row of [...errors.rows].toSorted(
    (left, right) =>
      Number(left[attemptsAt]) - Number(right[attemptsAt]) ||
      Number(right[errorPairAt]) - Number(left[errorPairAt]),
  )) {
    units.push({ table: "errors", rows: [row], bytes: rowBytes(row) });
  }
  const settings = cells(document, "taskSettings");
  const spread = cells(document, "keySpread");
  const settingPairAt = at(settings, "pairId");
  const combinationAt = at(settings, "combination");
  const spreadPairAt = at(spread, "pairId");
  const others = settings.rows
    .filter((row) => row[combinationAt] === "other")
    .toSorted((left, right) => Number(right[settingPairAt]) - Number(left[settingPairAt]));
  for (const row of others)
    units.push({ table: "taskSettings", rows: [row], bytes: rowBytes(row) });
  const rest: { table: StatsExportTableName; row: StatsExportCell[]; pair: number }[] = [
    ...settings.rows
      .filter((row) => row[combinationAt] !== "other")
      .map((row) => ({ table: "taskSettings" as const, row, pair: Number(row[settingPairAt]) })),
    ...spread.rows.map((row) => ({
      table: "keySpread" as const,
      row,
      pair: Number(row[spreadPairAt]),
    })),
  ].toSorted((left, right) => right.pair - left.pair);
  for (const entry of rest) {
    units.push({ table: entry.table, rows: [entry.row], bytes: rowBytes(entry.row) });
  }
  return units;
}

/**
 * Remove rows in the fixed cut order until the file has at most `overflow` fewer bytes, and update
 * the coverage from the rows kept.
 */
function cutForSize(document: StatsExportDocument, overflow: number): number {
  const removed = new Set<StatsExportCell[]>();
  const counts = new Map<StatsExportTableName, number>();
  let newestBucket: string | undefined;
  let newestHour: string | undefined;
  let freed = 0;
  for (const unit of cutUnits(document)) {
    if (freed >= overflow) break;
    for (const row of unit.rows) removed.add(row);
    counts.set(unit.table, (counts.get(unit.table) ?? 0) + unit.rows.length);
    freed += unit.bytes;
    if (unit.table === "stats") newestBucket = unit.time;
    if (unit.table === "errorsHourly") newestHour = unit.time;
  }
  for (const name of STATS_EXPORT_TABLES) {
    const source = cells(document, name);
    source.rows = source.rows.filter((row) => !removed.has(row));
  }
  // Drop the pairs and error names that no kept row refers to.
  const pairRefs = new Set<StatsExportCell>();
  for (const name of [
    "stats",
    "backlog",
    "taskSettings",
    "keySpread",
    "errors",
    "errorsHourly",
  ] as const) {
    const source = cells(document, name);
    const index = at(source, "pairId");
    for (const row of source.rows) pairRefs.add(row[index]!);
  }
  const errorRefs = new Set<StatsExportCell>();
  for (const name of ["errors", "errorsHourly"] as const) {
    const source = cells(document, name);
    const index = at(source, "errorId");
    for (const row of source.rows) errorRefs.add(row[index]!);
  }
  const pairs = cells(document, "pairs");
  const pairIdAt = at(pairs, "pairId");
  const pairsBefore = pairs.rows.length;
  pairs.rows = pairs.rows.filter((row) => pairRefs.has(row[pairIdAt]!));
  const names = cells(document, "errorNames");
  const errorIdAt = at(names, "errorId");
  const namesBefore = names.rows.length;
  names.rows = names.rows.filter((row) => errorRefs.has(row[errorIdAt]!));
  if (pairs.rows.length < pairsBefore) counts.set("pairs", pairsBefore - pairs.rows.length);
  if (names.rows.length < namesBefore) counts.set("errorNames", namesBefore - names.rows.length);

  const coverage = document.coverage;
  for (const name of STATS_EXPORT_TABLES) {
    const removedRows = counts.get(name);
    if (removedRows === undefined) continue;
    if (name !== "pairs" && name !== "errorNames") {
      coverage.size.truncated.push({ table: name, rowsRemoved: removedRows, stage: "client" });
    }
  }
  for (const name of STATS_EXPORT_TABLES) {
    coverage.tables[name] = { ...coverage.tables[name], rows: cells(document, name).rows.length };
  }
  if (newestBucket !== undefined) {
    const step = document.request.grain === "day" ? 86_400_000 : 3_600_000;
    const from = new Date(Math.min(Date.parse(newestBucket) + step, Date.parse(coverage.stats.to)));
    if (Date.parse(coverage.stats.from) < from.getTime()) coverage.stats.from = from.toISOString();
  }
  if (coverage.stats.emptyReason === null) {
    // A cut that removed the last stats rows gives cutBySize, also when an idle tail of the
    // interval stays.
    if (
      Date.parse(coverage.stats.from) >= Date.parse(coverage.stats.to) ||
      (cells(document, "stats").rows.length === 0 && newestBucket !== undefined)
    ) {
      coverage.stats.emptyReason = "cutBySize";
    } else if (cells(document, "stats").rows.length === 0) {
      coverage.stats.emptyReason = "noRows";
    }
  }
  if (newestHour !== undefined) {
    const hours = coverage.observed.errorHours;
    const from = Math.min(Date.parse(newestHour) + 3_600_000, Date.parse(hours.to));
    if (Date.parse(hours.from) < from) hours.from = new Date(from).toISOString();
  }
  return [...counts.values()].reduce((sum, rows) => sum + rows, 0);
}

/** Write `export.json` with `coverage.size.bytes` set to its own final length. */
function writeFile(file: StatsExportFile): string {
  // The count changes the length only by its own digits, so a few passes reach the fixed point.
  for (;;) {
    const json = `${orderedJson(file, fileShape)}\n`;
    const bytes = utf8Length(json);
    if (file.coverage.size.bytes === bytes) return json;
    file.coverage.size.bytes = bytes;
  }
}

/**
 * Write the export file and the alias map from one statistics export document.
 *
 * The CLI and the dashboard browser app both write through this function, so both write the same
 * bytes for the same document and options. It does not change `document`.
 *
 * 1. It applies the aliases to a copy: application error names become AppError<errorId> unless
 *    `includeErrorNames` is true, and with `aliasLabels` each queue, task type, budget and
 *    namespace name becomes q1, t1, b1 or n1.
 * 2. It adds the dictionary and records the options in `request`.
 * 3. It writes compact JSON in a fixed member order, UTF-8, with one final line feed.
 * 4. When the file is larger than 16 MiB, it removes rows in the cut order of the SQL budget and
 *    records each cut with the stage `client`. When the file is still larger after every cut, it
 *    throws {@link StatsExportTooLargeError} and returns no file.
 * 5. When the alias map is larger than 16 MiB, it throws {@link StatsExportTooLargeError} and
 *    returns no file. The row limits of the SQL function keep the alias map under 9.1 MB.
 */
export function serializeExport(
  document: StatsExportDocument,
  options: SerializeExportOptions = {},
): SerializedStatsExport {
  const resolved: Required<SerializeExportOptions> = {
    aliasLabels: options.aliasLabels ?? false,
    includeErrorNames: options.includeErrorNames ?? false,
  };
  const copy = JSON.parse(JSON.stringify(document)) as StatsExportDocument;
  const aliases = applyAliases(copy, resolved);
  copy.request = {
    ...copy.request,
    aliasLabels: resolved.aliasLabels,
    includeErrorNames: resolved.includeErrorNames,
  };
  const file: StatsExportFile = { ...copy, dictionary: STATS_EXPORT_DICTIONARY };
  let json = writeFile(file);
  let bytes = utf8Length(json);
  while (bytes > STATS_EXPORT_FILE_LIMIT_BYTES) {
    // A small reserve for the coverage entries that the cut adds. Each pass removes at least one
    // row while a row in the cut order is left; with none left, the file cannot fit.
    const removed = cutForSize(file, bytes - STATS_EXPORT_FILE_LIMIT_BYTES + 4096);
    if (removed === 0) throw new StatsExportTooLargeError(bytes);
    json = writeFile(file);
    bytes = utf8Length(json);
  }
  const aliasMap =
    aliases.length === 0
      ? ""
      : csvText(
          ["kind", "alias", "value"],
          aliases.map((entry) => [entry.kind, entry.alias, entry.value]),
        );
  const aliasMapBytes = utf8Length(aliasMap);
  if (aliasMapBytes > STATS_EXPORT_ALIAS_MAP_LIMIT_BYTES) {
    throw new StatsExportTooLargeError(aliasMapBytes, "aliasMap");
  }
  return { json, bytes: utf8Bytes(json), file, aliases, aliasMap };
}
