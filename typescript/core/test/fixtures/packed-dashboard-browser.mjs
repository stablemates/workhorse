import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { createDashboardDevServer } from "@stablemates/workhorse-dashboard/dev";
import { Client } from "pg";
import { build } from "vite";

const entry = import.meta.resolve("@stablemates/workhorse-dashboard");
const { output } = await build({
  configFile: false,
  logLevel: "error",
  build: {
    write: false,
    minify: false,
    rollupOptions: {
      input: fileURLToPath(entry),
      preserveEntrySignatures: "strict",
    },
  },
});
assert.ok(output.some((chunk) => chunk.type === "chunk" && chunk.exports.includes("Dashboard")));
assert.ok(
  output.some((asset) => asset.type === "asset" && /--chart-grid-color/.test(asset.source)),
);
for (const chunk of output) {
  if (chunk.type !== "chunk") continue;
  for (const module of chunk.moduleIds) {
    assert.doesNotMatch(
      module,
      /@stablemates\/workhorse\//,
      "The browser must not load the core peer",
    );
  }
}

const development = await createDashboardDevServer();
try {
  const template = await development.readTemplate();
  assert.match(template, /<div id="root"><\/div>/);
  const transformed = await development.transformHtml("/tasks", template);
  assert.match(transformed, /\/@vite\/client/);
  assert.match(transformed, /\/src\/browser.tsx/);
  async function loadModule(url) {
    const request = new IncomingMessage(new Socket());
    request.method = "GET";
    request.url = url;
    request.headers.host = "localhost";
    const response = new ServerResponse(request);
    const source = await new Promise((resolve, reject) => {
      response.end = (data) => resolve(String(data));
      development.middlewares(request, response, (error) => reject(error ?? new Error(url)));
    });
    assert.equal(response.statusCode, 200, url);
    return source;
  }
  const browser = await loadModule("/src/browser.tsx");
  const chart = await loadModule("/src/charts/activity.tsx");
  assert.match(chart, /\/charts\/activity\.css/);
  const files = await loadModule("/src/stats-export/files.ts");
  const serializer = files.match(/from "([^"]+\/dist\/stats-export\/serializer\/index\.js[^"]*)"/);
  assert.ok(serializer);
  assert.match(await loadModule(serializer[1]), /serializeExport/);
  const react = browser.match(/from "([^"]+\/react\.js\?[^"]+)"/);
  assert.ok(react);
  await loadModule(react[1]);
} finally {
  await development.close();
}

const { buildStatsExportDownload } = await import(new URL("./stats-export/files.js", entry));
const database = new Client({ connectionString: process.env.DATABASE_URL_TEST });
await database.connect();
try {
  const { rows } = await database.query("SELECT workhorse.dashboard_stats_export_v1('{}') AS doc");
  const download = buildStatsExportDownload(rows[0].doc, {});
  assert.equal(download.file.generatedAt, rows[0].doc.generatedAt);
  for (const name of ["export.json", "stats.csv", "README.md"]) {
    assert.ok(Buffer.from(download.zip).includes(name), name);
  }
} finally {
  await database.end();
}
