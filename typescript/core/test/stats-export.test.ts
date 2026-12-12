import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  csvField,
  csvText,
  serializeExport,
  STATS_EXPORT_ALIAS_MAP_LIMIT_BYTES,
  STATS_EXPORT_DICTIONARY,
  STATS_EXPORT_FILE_LIMIT_BYTES,
  STATS_EXPORT_TABLES,
  StatsExportTooLargeError,
  type StatsExportCell,
  type StatsExportDocument,
  type StatsExportTableName,
} from "../src/stats-export/index.js";
import {
  NEVER_CUT_ROWS,
  WIDEST_LABEL,
  worstCaseNeverCutRows,
} from "./support/stats-export-worst-case.js";

/**
 * The worst case of the tables that the size budget never cuts, in compact JSON (spec section 7):
 * pairs, queues, backlog, budgets, policies, workers and errorNames at their row limits with the
 * widest cells.
 */
const NEVER_CUT_TABLE_BOUND_BYTES = 7_300_000;
/**
 * The worst case of the alias map for a document inside the row limits: one row for each of 2,000
 * queues (271 bytes), 200 task types (273 bytes), 23,005 budgets (273 bytes), 6,000 namespaces
 * (270 bytes) and 1,999 application error names (282 bytes), and the 18-byte header. A value is at
 * most 257 bytes as a CSV field: a label whose JSON form has 256 bytes has at most 254 bytes of
 * text, and the formula guard and the quotes add 3.
 */
const ALIAS_MAP_BOUND_BYTES = 18 + 2000 * 271 + 200 * 273 + 23_005 * 273 + 6000 * 270 + 1999 * 282;
/** The same tables in a whole export.json, with the dictionary, the columns and the coverage. */
const NEVER_CUT_FILE_BOUND_BYTES = 7_500_000;
import { compareCodePoints } from "../src/stats-export/json.js";

const fixture = JSON.parse(
  await readFile(new URL("../../../dashboard/v1/stats-export-v1.json", import.meta.url), "utf8"),
) as {
  tables: {
    name: StatsExportTableName;
    columns: {
      name: string;
      type: string;
      unit: string;
      grain: string;
      nullable: boolean;
      null: string;
    }[];
  }[];
};

/** An empty document with the fixture columns. */
function emptyDocument(): StatsExportDocument {
  const tables = Object.fromEntries(
    fixture.tables.map((table) => [
      table.name,
      {
        columns: table.columns.map(({ name, type, unit, grain, nullable }) => ({
          name,
          type,
          unit,
          grain,
          nullable,
        })),
        rows: [],
      },
    ]),
  ) as unknown as StatsExportDocument["tables"];
  return {
    exportVersion: 1,
    generatedAt: "2026-12-10T00:05:00.000Z",
    schemaVersion: 113,
    request: { windowDays: 7, grain: "hour", pairLimit: 50, includeErrorMessages: false },
    coverage: {
      inputClamped: [],
      rollup: {
        enabled: true,
        minuteWatermark: "2026-12-10T00:04:00.000Z",
        minuteLagMs: 60000,
        tierWatermark: "2026-12-10T00:00:00.000Z",
        tierLagMs: 300000,
      },
      stats: {
        from: "2026-12-03T00:00:00.000Z",
        to: "2026-12-10T00:00:00.000Z",
        requestedFrom: "2026-12-03T00:00:00.000Z",
        retentionCutoff: "2026-11-10T01:00:00.000Z",
        earliestBucket: null,
        emptyReason: null,
        sourceRowsRead: 0,
        limitHit: false,
        namedPairs: 0,
        namedPairsExported: 0,
      },
      observed: {
        from: "2026-12-09T00:05:00.000Z",
        to: "2026-12-10T00:05:00.000Z",
        taskRowsRead: 0,
        taskLimitHit: false,
        taskRowsOldest: null,
        attemptRowsRead: 0,
        attemptLimitHit: true,
        attemptRowsOldest: null,
        errorHours: { from: "2026-12-09T01:00:00.000Z", to: "2026-12-10T00:00:00.000Z" },
      },
      snapshot: {
        at: "2026-12-10T00:05:00.000Z",
        liveRowsRead: 0,
        liveLimitHit: false,
      },
      size: { bytes: 0, budgetBytes: 15000000, truncated: [] },
      tables: Object.fromEntries(
        STATS_EXPORT_TABLES.map((table) => [table, { rows: 0, limitHit: false }]),
      ) as StatsExportDocument["coverage"]["tables"],
    },
    tables,
  };
}

describe("statistics export CSV", () => {
  it("quotes commas, quotes and line ends, and keeps an embedded line end inside the field", () => {
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField("one\r\ntwo")).toBe('"one\r\ntwo"');
    expect(csvField("plain")).toBe("plain");
  });

  it("writes null as an empty field and an empty text as two quotes", () => {
    expect(csvField(null)).toBe("");
    expect(csvField("")).toBe('""');
    expect(csvText(["a", "b"], [[null, ""]])).toBe('a,b\r\n,""\r\n');
  });

  it("guards a text that a spreadsheet reads as a formula, also after a line break", () => {
    for (const value of ["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx"]) {
      expect(csvField(value).replace(/^"/, "")).toMatch(/^'/);
    }
    expect(csvField("\n=HYPERLINK(1)")).toBe(`"'\n=HYPERLINK(1)"`);
    expect(csvField("a=b")).toBe("a=b");
    // Numbers are values, not text.
    expect(csvField(-1)).toBe("-1");
  });

  it("writes a JSON or array value as quoted compact JSON with sorted keys", () => {
    expect(csvField({ type: "fixed", delayMs: 5 })).toBe('"{""delayMs"":5,""type"":""fixed""}"');
    expect(csvField([1, 2])).toBe('"[1,2]"');
  });
});

describe("statistics export dictionary", () => {
  it("stays at most 256 KiB", () => {
    expect(Buffer.byteLength(JSON.stringify(STATS_EXPORT_DICTIONARY))).toBeLessThanOrEqual(
      256 * 1024,
    );
  });

  it("defines every fixture column with its unit, grain and null rule", () => {
    for (const table of fixture.tables) {
      const entry = STATS_EXPORT_DICTIONARY.tables[table.name];
      expect(Object.keys(entry.columns)).toEqual(table.columns.map((column) => column.name));
      for (const column of table.columns) {
        expect(entry.columns[column.name]).toMatchObject({
          unit: column.unit,
          grain: column.grain,
          null: column.null,
        });
      }
    }
  });

  it("lists the Workhorse error names that the SQL and the SDK write", async () => {
    const sql = await readFile(new URL("../../../sql/schema/current.sql", import.meta.url), "utf8");
    const sdk = await readFile(
      new URL("../src/queue/claim-lease-fence.ts", import.meta.url),
      "utf8",
    );
    const builtin = [
      "DeadlineExceeded",
      "DependencyCanceled",
      "DependencyFailed",
      "ExecutionTimeout",
      "LeaseExpired",
      "RedactedTaskError",
    ];
    for (const name of builtin) {
      expect(`${sql}
${sdk}`).toMatch(new RegExp(`'name', '${name}'|'${name}'|"${name}"`));
      expect(STATS_EXPORT_DICTIONARY.codes["errorKind builtin"]).toContain(name);
    }
    const start = sql.indexOf("FUNCTION workhorse.dashboard_stats_export_v1");
    const exportFunction = sql.slice(start, sql.indexOf("CREATE OR REPLACE FUNCTION", start));
    const listed = /WHEN n IN \(([^)]*)\) THEN 'builtin'/.exec(exportFunction)![1]!;
    expect([...listed.matchAll(/'(\w+)'/g)].map((match) => match[1])).toEqual(builtin);
  });
});

describe("serializeExport", () => {
  it("writes compact JSON in the fixed member order with one final line feed", () => {
    const document = emptyDocument();
    document.tables.taskSettings.rows = [
      [
        1,
        "top",
        3,
        { type: "fixed", delayMs: 1 },
        null,
        false,
        0,
        null,
        2,
        "enqueue-value",
        null,
        null,
      ],
    ];
    const { json, file } = serializeExport(document);
    expect(json.endsWith("}\n")).toBe(true);
    expect(json.slice(0, -1)).not.toMatch(/\n/);
    expect(json).not.toMatch(/": |, "/);
    expect(Object.keys(JSON.parse(json) as object)).toEqual([
      "exportVersion",
      "generatedAt",
      "schemaVersion",
      "request",
      "coverage",
      "tables",
      "dictionary",
    ]);
    expect(Object.keys((JSON.parse(json) as { tables: object }).tables)).toEqual([
      ...STATS_EXPORT_TABLES,
    ]);
    expect(json).toContain('{"delayMs":1,"type":"fixed"}');
    expect(json).toContain(
      '{"name":"pairId","type":"integer","unit":"none","grain":"none","nullable":false}',
    );
    expect(file.coverage.size.bytes).toBe(Buffer.byteLength(json));
    expect(file.request).toMatchObject({ aliasLabels: false, includeErrorNames: false });
    // The input document does not change.
    expect(document.request).not.toHaveProperty("aliasLabels");
  });

  it("numbers task types by load and budgets and namespaces by rows, then byte order", () => {
    const document = emptyDocument();
    document.tables.pairs.rows = [
      [1, "q", "light", "named", 1, 3],
      [2, "q", "heavy", "named", 1, 2],
      [3, "q", "__other__", "rollupOverflow", 1, 1],
      [4, "q", null, "exportOverflow", 1, null],
    ];
    document.tables.stats.rows = [
      [
        "2026-12-09T00:00:00.000Z",
        1,
        1,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        null,
        null,
        null,
        null,
        null,
      ],
      [
        "2026-12-09T00:00:00.000Z",
        2,
        9,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        null,
        null,
        null,
        null,
        null,
      ],
    ];
    document.tables.queues.rows = [
      [
        1,
        "q",
        "full",
        "full",
        "complete",
        "missesLongDelays",
        false,
        "default",
        null,
        null,
        null,
        1,
        1000,
        1,
        null,
        null,
        null,
        "sync:zeta",
        null,
        1,
        null,
        null,
        "sync:alpha",
        null,
        0,
        0,
        2,
        1,
      ],
    ];
    document.tables.budgets.rows = [
      [
        "b-two",
        1,
        null,
        null,
        null,
        "sync:alpha",
        "2026-12-09T00:00:00.000Z",
        null,
        0,
        false,
        true,
        2,
        1,
      ],
      [
        "b-one",
        1,
        null,
        null,
        null,
        "sync:alpha",
        "2026-12-09T00:00:00.000Z",
        null,
        0,
        false,
        true,
        1,
        1,
      ],
    ];
    const { aliases, file } = serializeExport(document, { aliasLabels: true });
    expect(aliases.filter((alias) => alias.kind !== "errorName")).toEqual([
      { kind: "queue", alias: "q1", value: "q" },
      { kind: "taskType", alias: "t1", value: "heavy" },
      { kind: "taskType", alias: "t2", value: "light" },
      { kind: "budget", alias: "b1", value: "b-one" },
      { kind: "budget", alias: "b2", value: "b-two" },
      { kind: "namespace", alias: "n1", value: "alpha" },
      { kind: "namespace", alias: "n2", value: "zeta" },
    ]);
    expect(file.tables.pairs.rows).toEqual([
      [1, "q1", "t2", "named", 1, 3],
      [2, "q1", "t1", "named", 1, 2],
      [3, "q1", "__other__", "rollupOverflow", 1, 1],
      [4, "q1", null, "exportOverflow", 1, null],
    ]);
    expect(file.tables.queues.rows[0]![17]).toBe("sync:n2");
    expect(file.tables.budgets.rows.map((row) => row[5])).toEqual(["sync:n1", "sync:n1"]);
  });

  it("keeps the final file under 16 MiB when aliases grow 1-byte application error names", () => {
    const document = emptyDocument();
    // 2,000 error names of one byte, and enough errorsHourly rows to put the file just under the
    // limit before the aliases: AppError<id> then pushes it over.
    document.tables.errorNames.rows = Array.from({ length: 2000 }, (_, index) => [
      index + 1,
      "application",
      String.fromCharCode(65 + (index % 26)),
    ]);
    document.tables.pairs.rows = [[1, "q", "t", "named", 1, 1]];
    const base = serializeExport(document, { includeErrorNames: true }).bytes.length;
    // The widest row: an errorId of four digits.
    const row = ["2026-12-09T05:00:00.000Z", 1, 2000, 1];
    const rowBytes = JSON.stringify(row).length + 1;
    const hours = 23;
    const perHour = Math.floor((STATS_EXPORT_FILE_LIMIT_BYTES - base - 1000) / rowBytes / hours);
    document.tables.errorsHourly.rows = [];
    for (let hour = 0; hour < hours; hour += 1) {
      const start = new Date(
        Date.parse("2026-12-09T01:00:00.000Z") + hour * 3_600_000,
      ).toISOString();
      for (let index = 0; index < perHour; index += 1) {
        document.tables.errorsHourly.rows.push([start, 1, 1000 + (index % 1000), 1]);
      }
    }
    const raw = serializeExport(document, { includeErrorNames: true });
    expect(raw.bytes.length).toBeLessThanOrEqual(STATS_EXPORT_FILE_LIMIT_BYTES);
    expect(raw.file.coverage.size.truncated).toEqual([]);
    const aliased = serializeExport(document);
    expect(aliased.bytes.length).toBeLessThanOrEqual(STATS_EXPORT_FILE_LIMIT_BYTES);
    expect(aliased.file.coverage.size.truncated).toEqual([
      { table: "errorsHourly", rowsRemoved: perHour, stage: "client" },
    ]);
    expect(aliased.file.coverage.observed.errorHours.from).toBe("2026-12-09T02:00:00.000Z");
    expect(aliased.file.coverage.size.bytes).toBe(aliased.bytes.length);
  });
});

/** One stats row of a pair in an hour bucket, with every measure at 1. */
function statsRow(bucket: string, pairId: number): StatsExportCell[] {
  return [bucket, pairId, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
}

describe("serializeExport aliases", () => {
  it("gives two queues and two task types that are equal after the label cut their own aliases", () => {
    const document = emptyDocument();
    const cut = `${"q".repeat(250)}\u2026`;
    const cutType = `${"t".repeat(250)}\u2026`;
    document.tables.queues.rows = [1, 2].map((queueId) => [
      queueId,
      cut,
      "full",
      "full",
      "complete",
      "missesLongDelays",
      false,
      "default",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      0,
    ]);
    document.tables.pairs.rows = [
      [1, cut, cutType, "named", 1, 1],
      [2, cut, cutType, "named", 2, 2],
    ];
    document.tables.stats.rows = [statsRow("2026-12-09T00:00:00.000Z", 2)];
    const { aliases, file } = serializeExport(document, { aliasLabels: true });
    expect(file.tables.queues.rows.map((row) => [row[0], row[1]])).toEqual([
      [1, "q1"],
      [2, "q2"],
    ]);
    // The task type of pair 2 has the larger load, so it is t1.
    expect(file.tables.pairs.rows.map((row) => row.slice(0, 3))).toEqual([
      [1, "q1", "t2"],
      [2, "q2", "t1"],
    ]);
    expect(aliases).toEqual([
      { kind: "queue", alias: "q1", value: cut },
      { kind: "queue", alias: "q2", value: cut },
      { kind: "taskType", alias: "t1", value: cutType },
      { kind: "taskType", alias: "t2", value: cutType },
    ]);
  });
});

/** A queues row with every setting null, and the given namespace ids of its two policies. */
function queueRow(
  queueId: number,
  name: string,
  rateSource: string | null = null,
  rateNamespaceId: number | null = null,
  concurrencySource: string | null = null,
  concurrencyNamespaceId: number | null = null,
): StatsExportCell[] {
  return [
    queueId,
    name,
    "full",
    "full",
    "complete",
    "missesLongDelays",
    false,
    "default",
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    rateSource,
    null,
    null,
    null,
    null,
    concurrencySource,
    null,
    0,
    0,
    rateNamespaceId,
    concurrencyNamespaceId,
    null,
    null,
    null,
  ];
}

/** A budgets row with the given label, source and ids. */
function budgetRow(
  budget: string,
  source: string,
  budgetId: number,
  namespaceId: number,
): StatsExportCell[] {
  return [
    budget,
    1,
    null,
    null,
    null,
    source,
    "2026-12-09T00:00:00.000Z",
    null,
    0,
    false,
    true,
    budgetId,
    namespaceId,
  ];
}

/** A top taskSettings row of a pair with the given budget. */
function settingRow(
  pairId: number,
  budget: string | null,
  budgetId: number | null,
  budgetCost = 1,
) {
  return [
    pairId,
    "top",
    3,
    null,
    null,
    false,
    0,
    budget,
    1,
    "enqueue-value",
    budgetId,
    budget === null ? null : budgetCost,
  ];
}

describe("serializeExport budget and namespace aliases", () => {
  it("gives two budgets and two namespaces that are equal after the label cut their own aliases", () => {
    const document = emptyDocument();
    const cutBudget = `${"\\".repeat(126)}\u2026`;
    const cutSource = `sync:${"\\".repeat(123)}\u2026`;
    document.tables.queues.rows = [queueRow(1, "q", cutSource, 2, cutSource, 1)];
    document.tables.pairs.rows = [[1, "q", "t", "named", 1, 1]];
    document.tables.budgets.rows = [
      budgetRow(cutBudget, cutSource, 1, 1),
      budgetRow(cutBudget, cutSource, 2, 2),
    ];
    document.tables.taskSettings.rows = [
      settingRow(1, cutBudget, 2, 25),
      settingRow(1, cutBudget, 3),
      settingRow(1, null, null),
    ];
    const { aliases, file } = serializeExport(document, { aliasLabels: true });
    // Budget 2 has two rows and budget 1 and 3 one each, so budget 2 is b1, then by id.
    expect(file.tables.budgets.rows.map((row) => [row[0], row[5]])).toEqual([
      ["b2", "sync:n1"],
      ["b1", "sync:n2"],
    ]);
    expect(file.tables.taskSettings.rows.map((row) => row[7])).toEqual(["b1", "b3", null]);
    expect(file.tables.taskSettings.rows.map((row) => row[11])).toEqual([25, 1, null]);
    // The rate limit policy shares namespace 2 with budget 2, and the concurrency policy shares
    // namespace 1 with budget 1: each namespace has two rows, so the id decides.
    expect([file.tables.queues.rows[0]![17], file.tables.queues.rows[0]![22]]).toEqual([
      "sync:n2",
      "sync:n1",
    ]);
    expect(
      aliases.filter((alias) => alias.kind === "budget" || alias.kind === "namespace"),
    ).toEqual([
      { kind: "budget", alias: "b1", value: cutBudget },
      { kind: "budget", alias: "b2", value: cutBudget },
      { kind: "budget", alias: "b3", value: cutBudget },
      { kind: "namespace", alias: "n1", value: cutSource.slice(5) },
      { kind: "namespace", alias: "n2", value: cutSource.slice(5) },
    ]);
  });
});

/** A text of `bytes` bytes whose CSV field is as long as it can be: a formula guard and quotes. */
function widestCsvLabel(bytes: number): string {
  return `=,${"x".repeat(bytes - 2)}`;
}

describe("serializeExport alias map bound", () => {
  it("keeps the alias map of a document at every row limit under the computed bound", () => {
    const document = emptyDocument();
    // A label whose JSON form is 256 bytes, and a namespace whose sync:<namespace> form is.
    const label = widestCsvLabel(254);
    const namespace = widestCsvLabel(249);
    expect(Buffer.byteLength(JSON.stringify(label))).toBe(256);
    expect(Buffer.byteLength(JSON.stringify(`sync:${namespace}`))).toBe(256);
    expect(csvField(label)).toHaveLength(257);
    document.tables.queues.rows = Array.from({ length: 2000 }, (_, index) =>
      queueRow(index + 1, label, `sync:${namespace}`, index + 1, `sync:${namespace}`, 2001 + index),
    );
    document.tables.pairs.rows = Array.from({ length: 200 }, (_, index) => [
      index + 1,
      label,
      label,
      "named",
      1,
      index + 1,
    ]);
    document.tables.budgets.rows = Array.from({ length: 2000 }, (_, index) =>
      budgetRow(label, `sync:${namespace}`, index + 1, 4001 + index),
    );
    // 21,005 top rows: five for each of 4,201 pairs, each with a budget of its own.
    document.tables.taskSettings.rows = Array.from({ length: 21_005 }, (_, index) =>
      settingRow(1 + Math.floor(index / 5), label, 2001 + index),
    );
    document.tables.errorNames.rows = [
      ...Array.from({ length: 1999 }, (_, index) => [index + 1, "application", label]),
      [2000, "overflow", null],
    ];
    const { aliases, aliasMap } = serializeExport(document, { aliasLabels: true });
    const bytes = Buffer.byteLength(aliasMap);
    console.info(`alias map at every row limit: ${aliases.length} rows, ${bytes} bytes`);
    expect(aliases).toHaveLength(2000 + 200 + 23_005 + 6000 + 1999);
    expect(bytes).toBeLessThanOrEqual(ALIAS_MAP_BOUND_BYTES);
    // The bound is close: the shorter aliases of the first ids are the only slack.
    expect(ALIAS_MAP_BOUND_BYTES - bytes).toBeLessThan(150_000);
    expect(ALIAS_MAP_BOUND_BYTES).toBe(9_060_701);
    expect(ALIAS_MAP_BOUND_BYTES).toBeLessThan(STATS_EXPORT_ALIAS_MAP_LIMIT_BYTES);
  });

  it("throws, and writes no file, when the alias map is larger than 16 MiB", () => {
    // A document that breaks the row limits: 70,000 budgets in taskSettings.
    const document = emptyDocument();
    document.tables.pairs.rows = [[1, "q", "t", "named", 1, 1]];
    document.tables.taskSettings.rows = Array.from({ length: 70_000 }, (_, index) =>
      settingRow(1, widestCsvLabel(254), index + 1),
    );
    // The export file fits, so only the alias map is too large.
    expect(serializeExport(document).bytes.length).toBeLessThan(STATS_EXPORT_FILE_LIMIT_BYTES);
    let thrown: unknown;
    try {
      serializeExport(document, { aliasLabels: true });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(StatsExportTooLargeError);
    expect(thrown).toMatchObject({ output: "aliasMap" });
    expect((thrown as StatsExportTooLargeError).bytes).toBeGreaterThan(
      STATS_EXPORT_ALIAS_MAP_LIMIT_BYTES,
    );
  });
});

describe("serializeExport size bound", () => {
  it("keeps the never-cut tables at their row limits inside the worst-case bound", () => {
    expect(Buffer.byteLength(JSON.stringify(WIDEST_LABEL))).toBe(256);
    const document = emptyDocument();
    const rows = worstCaseNeverCutRows();
    for (const [table, tableRows] of Object.entries(rows)) {
      document.tables[table as StatsExportTableName].rows = tableRows!;
    }
    const sizes = Object.fromEntries(
      Object.entries(rows).map(([table, tableRows]) => [
        table,
        Buffer.byteLength(JSON.stringify(tableRows)),
      ]),
    );
    console.info(`never-cut worst case by table: ${JSON.stringify(sizes)}`);
    const tables = Object.values(sizes).reduce((sum, bytes) => sum + bytes, 0);
    expect(tables).toBeLessThanOrEqual(NEVER_CUT_TABLE_BOUND_BYTES);
    // With every label aliased and the dictionary, the file stays far under the limit.
    for (const options of [{}, { aliasLabels: true }, { includeErrorNames: true }]) {
      const file = serializeExport(document, options);
      expect(file.bytes.length).toBeLessThanOrEqual(NEVER_CUT_FILE_BOUND_BYTES);
      expect(file.file.coverage.size.truncated).toEqual([]);
    }
    expect(NEVER_CUT_FILE_BOUND_BYTES).toBeLessThan(STATS_EXPORT_FILE_LIMIT_BYTES);
    expect(rows.pairs!.length).toBe(NEVER_CUT_ROWS.pairs);
  });

  it("cuts only the cut tables when the never-cut tables are at their bound", () => {
    const document = emptyDocument();
    for (const [table, tableRows] of Object.entries(worstCaseNeverCutRows())) {
      document.tables[table as StatsExportTableName].rows = tableRows!;
    }
    // 20,000 stats rows, 50,000 error hours and 10,000 errors with 2,048-byte messages: about
    // 25 MB that the cuts must remove.
    const message = "m".repeat(2040);
    document.tables.stats.rows = Array.from({ length: 20_000 }, (_, index) =>
      statsRow(
        new Date(Date.parse("2026-12-01T00:00:00.000Z") + (index % 200) * 3_600_000).toISOString(),
        1 + (index % 4201),
      ),
    );
    document.tables.errorsHourly.rows = Array.from({ length: 50_000 }, (_, index) => [
      new Date(Date.parse("2026-12-09T01:00:00.000Z") + (index % 23) * 3_600_000).toISOString(),
      1 + (index % 4201),
      1 + (index % 2000),
      1,
    ]);
    document.tables.errors.rows = Array.from({ length: 10_000 }, (_, index) => [
      1 + (index % 4201),
      1 + (index % 2000),
      "failed",
      1 + (index % 7),
      "2026-12-09T01:00:00.000Z",
      "2026-12-09T02:00:00.000Z",
      message,
    ]);
    const before = structuredClone(worstCaseNeverCutRows());
    const file = serializeExport(document, { aliasLabels: true });
    expect(file.bytes.length).toBeLessThanOrEqual(STATS_EXPORT_FILE_LIMIT_BYTES);
    expect(file.file.coverage.size.truncated.every((cut) => cut.stage === "client")).toBe(true);
    for (const table of ["queues", "backlog", "budgets", "policies", "workers"] as const) {
      expect(file.file.tables[table].rows).toHaveLength(before[table]!.length);
    }
  });

  it("throws, and writes no file, when the cuts cannot reach 16 MiB", () => {
    // A document that breaks the row limits: 70,000 backlog pairs, which no cut removes.
    const document = emptyDocument();
    document.tables.pairs.rows = Array.from({ length: 70_000 }, (_, index) => [
      index + 1,
      WIDEST_LABEL,
      null,
      "exportOverflow",
      index + 1,
      null,
    ]);
    document.tables.backlog.rows = Array.from({ length: 70_000 }, (_, index) => [
      index + 1,
      1,
      0,
      0,
      0,
      0,
      1000,
    ]);
    document.tables.stats.rows = [statsRow("2026-12-09T00:00:00.000Z", 1)];
    expect(() => serializeExport(document)).toThrow(StatsExportTooLargeError);
    expect(() => serializeExport(document)).toThrow(/after every size cut/);
  });

  it("says cutBySize when the client cut removes the last stats rows before an idle tail", () => {
    const document = emptyDocument();
    document.tables.pairs.rows = [[1, "q", "t", "named", 1, 1]];
    // Stats rows only in the oldest hour of the interval; the later hours are idle.
    document.tables.stats.rows = [statsRow("2026-12-03T00:00:00.000Z", 1)];
    const message = "m".repeat(2040);
    document.tables.errors.rows = Array.from({ length: 9000 }, (_, index) => [
      1,
      1,
      "failed",
      1,
      "2026-12-09T01:00:00.000Z",
      "2026-12-09T02:00:00.000Z",
      `${message}${index}`,
    ]);
    const file = serializeExport(document);
    expect(file.file.tables.stats.rows).toEqual([]);
    expect(file.file.coverage.stats.from).toBe("2026-12-03T01:00:00.000Z");
    expect(file.file.coverage.stats.emptyReason).toBe("cutBySize");
  });
});

describe("code-point order", () => {
  it("orders by code point, which is the UTF-8 byte order", () => {
    // U+FFFD is after U+1F600 in UTF-16 code units and before it in code points.
    const replacement = "\u{fffd}";
    const emoji = "\u{1f600}";
    expect(compareCodePoints(replacement, emoji)).toBeLessThan(0);
    expect([replacement, emoji].toSorted()).toEqual([emoji, replacement]);
    expect(compareCodePoints("a", "ab")).toBeLessThan(0);
  });
});
