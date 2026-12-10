import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  serializeExport,
  statsExportCsvTable,
  STATS_EXPORT_TABLES,
  type StatsExportCell,
  type StatsExportDocument,
} from "@stablemates/workhorse/stats-export";
import { runAdminCommand } from "../../core/src/cli/admin.js";
import { createIntegrationTestContext } from "../../core/test/support/integration.js";
import {
  insertAttempt,
  insertHourBucket,
  insertTask,
  insertWorker,
  resetStatsState,
} from "../../core/test/support/stats-export-seed.js";
import { buildStatsExportDownload } from "../../../dashboard/app/src/stats-export/files.js";
import { createDashboardHost } from "../src/server/host.js";

// One test for spec section 9: the SQL result, the RPC response of the TypeScript host, the CLI
// output, and the CSV files match the column fixture. The byte-equality test of section 4.5, and
// the privacy tests of section 10.
const { pool, databaseUrl } = createIntegrationTestContext(import.meta.url);

interface Fixture {
  tables: {
    name: string;
    columns: { name: string; type: string; unit: string; grain: string; nullable: boolean }[];
    csvAddedColumns: { after: string; columns: string[] } | null;
  }[];
  aliasMap: { columns: { name: string }[] };
}

const fixture = JSON.parse(
  await readFile(new URL("../../../dashboard/v1/stats-export-v1.json", import.meta.url), "utf8"),
) as Fixture;

const SECRETS = {
  queue: "queue-ops.lead@example.com",
  taskType: "type-tok_live_4f9a8b7c6d5e",
  budget: "budget-db-7.internal.example",
  namespace: "ns-secret-namespace",
  errorName: "TokenError_tok_err_abc123",
  message: "connect to db-host-9.internal failed for alice@example.com",
  worker: "worker-on-hostname-secret-77",
};

async function seed(): Promise<void> {
  await resetStatsState(pool);
  await insertHourBucket(pool, 1, SECRETS.queue, SECRETS.taskType, {
    enqueued: 4,
    attemptSucceeded: 3,
    attemptRetry: 1,
    durationMs: 400,
    waitSketch: { "120": 4 },
  });
  await insertHourBucket(pool, 2, "plain-queue", "plain.type", { enqueued: 2 });
  await pool.query(
    `INSERT INTO workhorse.budget(budget_name, namespace, max_active) VALUES ($1, $2, 3)`,
    [SECRETS.budget, SECRETS.namespace],
  );
  await pool.query(
    `INSERT INTO workhorse.rate_limit_policy(queue_name, namespace, rate_limit, rate_interval_ms, rate_burst)
     VALUES ($1, $2, 5, 1000, 5)`,
    [SECRETS.queue, SECRETS.namespace],
  );
  const task = await insertTask(pool, {
    queue: SECRETS.queue,
    taskType: SECRETS.taskType,
    budget: SECRETS.budget,
    key: "tenant-hidden-key",
    retryPolicy: { type: "fixed", delayMs: 500 },
  });
  await insertAttempt(pool, task, "retry", 90, {
    name: SECRETS.errorName,
    message: SECRETS.message,
  });
  await insertAttempt(pool, task, "lease_expired", 80, { name: "LeaseExpired", message: "lease" });
  // A label that a spreadsheet would read as a formula, after a line feed.
  await insertHourBucket(pool, 3, '\n=HYPERLINK("x")', "formula.type", { enqueued: 1 });
  await insertWorker(pool, SECRETS.worker, [SECRETS.queue, "plain-queue"]);
}

async function rpcExport(input: object): Promise<{ text: string; document: StatsExportDocument }> {
  const host = createDashboardHost({
    database: pool,
    path: "/",
    authorize: () => ({ actor: "stats-export-test" }),
  });
  const response = await host.handle(
    new Request("http://dashboard.test/rpc/dashboard/statsExport", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://dashboard.test" },
      body: JSON.stringify({ json: input }),
    }),
  );
  expect(response?.status).toBe(200);
  const text = await response!.text();
  return { text, document: (JSON.parse(text) as { json: StatsExportDocument }).json };
}

async function cliExport(args: readonly string[]): Promise<string> {
  let out = "";
  await runAdminCommand(["stats-export", ...args, "--database-url", databaseUrl], {
    out: (text) => (out += text),
    error: () => undefined,
    confirm: async () => null,
  });
  return out;
}

/** The entries of a stored zip archive. */
function unzip(bytes: Uint8Array): Map<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Map<string, string>();
  let offset = 0;
  const decoder = new TextDecoder();
  while (view.getUint32(offset, true) === 0x04034b50) {
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const name = decoder.decode(bytes.subarray(offset + 30, offset + 30 + nameLength));
    const start = offset + 30 + nameLength;
    entries.set(name, decoder.decode(bytes.subarray(start, start + size)));
    offset = start + size;
  }
  return entries;
}

/** A minimal RFC 4180 parser for the tests. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let wasQuoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') {
      quoted = true;
      wasQuoted = true;
    } else if (char === ",") {
      row.push(wasQuoted && field === "" ? '""' : field);
      field = "";
      wasQuoted = false;
    } else if (char === "\r" && text[index + 1] === "\n") {
      row.push(wasQuoted && field === "" ? '""' : field);
      rows.push(row);
      row = [];
      field = "";
      wasQuoted = false;
      index += 1;
    } else field += char;
  }
  return rows;
}

/** The CSV text a JSON cell becomes, by the rules of spec section 8. */
function expectedCsvValue(value: StatsExportCell | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    if (value === "") return '""';
    return /^[=+\-@\t\r\n]/.test(value) ? `'${value}` : value;
  }
  if (typeof value === "object") return JSON.stringify(sortKeys(value));
  return String(value);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .toSorted()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

function columnsOf(document: { tables: Record<string, { columns: unknown[] }> }) {
  return Object.fromEntries(
    STATS_EXPORT_TABLES.map((table) => [table, document.tables[table]!.columns]),
  );
}

const expectedColumns = Object.fromEntries(
  fixture.tables.map((table) => [
    table.name,
    table.columns.map(({ name, type, unit, grain, nullable }) => ({
      name,
      type,
      unit,
      grain,
      nullable,
    })),
  ]),
);

beforeEach(async () => {
  await seed();
});

describe("statistics export column fixture", () => {
  it("holds for the SQL result, the RPC response, the CLI output and the CSV files", async () => {
    const sql = await pool.query<{ result: StatsExportDocument }>(
      "SELECT workhorse.dashboard_stats_export_v1('{}'::jsonb) AS result",
    );
    expect(columnsOf(sql.rows[0]!.result)).toEqual(expectedColumns);
    const rpc = await rpcExport({});
    expect(columnsOf(rpc.document)).toEqual(expectedColumns);
    const cli = JSON.parse(await cliExport([])) as StatsExportDocument & {
      dictionary: {
        tables: Record<string, { columns: Record<string, { unit: string; grain: string }> }>;
      };
    };
    expect(columnsOf(cli)).toEqual(expectedColumns);
    // The dictionary defines each column with the fixture's unit and grain.
    for (const table of fixture.tables) {
      for (const column of table.columns) {
        expect(
          cli.dictionary.tables[table.name]!.columns[column.name],
          `${table.name}.${column.name}`,
        ).toMatchObject({
          unit: column.unit,
          grain: column.grain,
        });
      }
    }
    const download = buildStatsExportDownload(rpc.document, {});
    const files = unzip(download.zip);
    for (const table of fixture.tables) {
      const rows = parseCsv(files.get(`${table.name}.csv`)!);
      const header = table.columns.map((column) => column.name);
      if (table.csvAddedColumns) {
        const at = header.indexOf(table.csvAddedColumns.after);
        header.splice(at + 1, 0, ...table.csvAddedColumns.columns);
      }
      expect(rows[0]).toEqual(header);
      // Each CSV value equals its JSON value under the encoding rules.
      const expected = statsExportCsvTable(
        download.file,
        table.name as (typeof STATS_EXPORT_TABLES)[number],
      );
      expect(rows.slice(1)).toEqual(expected.rows.map((row) => row.map(expectedCsvValue)));
    }
    expect(parseCsv(serializeExport(rpc.document, { aliasLabels: true }).aliasMap)[0]).toEqual(
      fixture.aliasMap.columns.map((column) => column.name),
    );
  });
});

/**
 * Make `dashboard_stats_export_v1` return one fixed document while `run` runs, so that the CLI
 * command reads the same document as the browser path.
 */
async function withFixedExport(document: StatsExportDocument, run: () => Promise<void>) {
  const tag = `doc_${Math.random().toString(36).slice(2)}`;
  const literal = JSON.stringify(document);
  if (literal.includes(`$${tag}$`)) throw new Error("the dollar-quote tag is in the document");
  await pool.query(`ALTER FUNCTION workhorse.dashboard_stats_export_v1(jsonb)
                      RENAME TO dashboard_stats_export_v1_before_fixed`);
  try {
    await pool.query(`CREATE FUNCTION workhorse.dashboard_stats_export_v1(p_input jsonb)
                      RETURNS jsonb LANGUAGE sql STABLE AS
                      $fn$ SELECT $${tag}$${literal}$${tag}$::jsonb $fn$`);
    try {
      await run();
    } finally {
      await pool.query("DROP FUNCTION workhorse.dashboard_stats_export_v1(jsonb)");
    }
  } finally {
    await pool.query(`ALTER FUNCTION workhorse.dashboard_stats_export_v1_before_fixed(jsonb)
                        RENAME TO dashboard_stats_export_v1`);
  }
}

describe("statistics export bytes", () => {
  it("writes the same export.json from the CLI command and the browser path for each option", async () => {
    // One document from one call. The browser path receives it through the RPC envelope; a host
    // that is not TypeScript may also reorder its object keys, so one copy is re-encoded with
    // sorted keys. The CLI path is the admin command itself, with its flag parsing, its read-only
    // transaction and its file writes, reading the same document.
    const { text, document } = await rpcExport({ includeErrorMessages: true });
    const viaEnvelope = (JSON.parse(text) as { json: StatsExportDocument }).json;
    const reordered = JSON.parse(JSON.stringify(sortKeys(document))) as StatsExportDocument;
    const directory = await mkdtemp(path.join(tmpdir(), "workhorse-stats-bytes-"));
    try {
      await withFixedExport(document, async () => {
        for (const aliasLabels of [false, true]) {
          for (const includeErrorNames of [false, true]) {
            const options = { aliasLabels, includeErrorNames };
            const output = path.join(directory, `export-${aliasLabels}-${includeErrorNames}.json`);
            const map = path.join(directory, `aliases-${aliasLabels}-${includeErrorNames}.csv`);
            const choices = [
              "--include-error-messages",
              ...(aliasLabels ? ["--alias-labels"] : []),
              ...(includeErrorNames ? ["--include-error-names"] : []),
            ];
            expect(await cliExport([...choices, "--output", output, "--alias-map", map])).toBe("");
            const cliBytes = await readFile(output);
            const cliMap = await readFile(map, "utf8");
            // Standard output gives the same bytes as --output.
            const stdout = await cliExport(choices);
            expect(Buffer.from(stdout, "utf8").equals(cliBytes)).toBe(true);
            for (const copy of [viaEnvelope, reordered]) {
              const browser = buildStatsExportDownload(copy, options);
              const exported = unzip(browser.zip).get("export.json")!;
              expect(Buffer.from(exported, "utf8").equals(cliBytes)).toBe(true);
              expect(browser.aliasMap ?? "kind,alias,value\r\n").toBe(cliMap);
            }
          }
        }
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("statistics export privacy", () => {
  it("shows each sensitive string only where its options allow it", async () => {
    for (const includeErrorMessages of [false, true]) {
      const { document } = await rpcExport({ includeErrorMessages });
      for (const aliasLabels of [false, true]) {
        for (const includeErrorNames of [false, true]) {
          const download = buildStatsExportDownload(document, { aliasLabels, includeErrorNames });
          const files = unzip(download.zip);
          const all = [...files.values()].join("\n");
          const filesWith = (value: string) =>
            [...files]
              .filter(([, content]) => content.includes(value))
              .map(([name]) => name)
              .toSorted();
          // Never exported: the stored worker identifier, its host, and the concurrency keys.
          expect(filesWith(SECRETS.worker)).toEqual([]);
          expect(filesWith("host-secret")).toEqual([]);
          expect(filesWith("tenant-hidden-key")).toEqual([]);
          for (const value of [
            SECRETS.queue,
            SECRETS.taskType,
            SECRETS.budget,
            SECRETS.namespace,
          ]) {
            // The application's own names by default, and no file holds them with aliases.
            expect(filesWith(value).length === 0).toBe(aliasLabels);
            expect(filesWith(value).includes("export.json")).toBe(!aliasLabels);
          }
          expect(filesWith(SECRETS.errorName).length > 0).toBe(includeErrorNames);
          expect(filesWith(SECRETS.errorName).includes("errorNames.csv")).toBe(includeErrorNames);
          expect(filesWith(SECRETS.message)).toEqual(
            includeErrorMessages ? ["errors.csv", "export.json"] : [],
          );
          expect(all).toContain("LeaseExpired");
          // The alias map is a separate download only.
          expect([...files.keys()].filter((name) => name.includes("alias"))).toEqual([]);
          expect(all).not.toContain("kind,alias,value");
          const aliasLines = (download.aliasMap ?? "")
            .trim()
            .split("\r\n")
            .slice(1)
            .filter((line) => line !== "")
            .map((line) => line.split(","));
          expect(aliasLines.filter(([, alias]) => !all.includes(alias!))).toEqual([]);
          expect(
            aliasLines.filter(
              ([, alias, value]) =>
                (alias!.startsWith("AppError") || aliasLabels) && all.includes(value!),
            ),
          ).toEqual([]);
          // One value, one alias: each source names the same namespace alias, and two runs agree.
          const again = buildStatsExportDownload(document, { aliasLabels, includeErrorNames });
          expect(again.aliasMap).toBe(download.aliasMap);
          expect(unzip(again.zip).get("export.json")).toBe(files.get("export.json"));
          const sources = new Set(
            [...files.get("export.json")!.matchAll(/"sync:(n\d+)"/g)].map((match) => match[1]),
          );
          expect([...sources]).toEqual(aliasLabels ? ["n1"] : []);
          expect(/^b1,/m.test(files.get("budgets.csv")!)).toBe(aliasLabels);
          expect(/,b1,/.test(files.get("taskSettings.csv")!)).toBe(aliasLabels);
        }
      }
    }
  });

  it("guards a label that starts with a line break and a formula in each CSV file", async () => {
    const { document } = await rpcExport({ includeErrorMessages: true });
    const files = unzip(buildStatsExportDownload(document, {}).zip);
    expect(files.get("pairs.csv")).toContain(`"'\n=HYPERLINK(""x"")"`);
    expect(files.get("export.json")).toContain('"\\n=HYPERLINK(\\"x\\")"');
  });
});
