import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const demoDirectory = resolve("typescript/demo");

describe("demo telemetry preload", () => {
  it("places the tsx watch subcommand before Node preload options", async () => {
    const manifest = JSON.parse(
      await readFile(resolve("typescript/demo/package.json"), "utf8"),
    ) as {
      scripts: Record<string, string>;
    };

    const preloads = "--require ./telemetry.cjs --import ./telemetry-register.mjs";
    expect(manifest.scripts["dev:server"]).toContain(
      `tsx watch --conditions workhorse-source ${preloads} src/index.ts`,
    );
    expect(manifest.scripts["dev:worker"]).toContain(
      `tsx watch --conditions workhorse-source ${preloads} src/worker-main.ts`,
    );
    expect(manifest.scripts.start).toContain(`node ${preloads} dist/index.js`);
    expect(manifest.scripts["start:worker"]).toContain(
      "NODE_OPTIONS='--require=./telemetry.cjs --import=./telemetry-register.mjs'",
    );
  });

  // Under the tsx loader, a `require` from the CommonJS preload loaded a second, CommonJS instance
  // of the SDK sources. The provider went to that instance, so no SDK record reached the exporter.
  // Without telemetry, the preload registers no provider, so each worker record goes to standard
  // output (ADR 0131, section 3).
  it.each([
    ["true", "A Workhorse telemetry provider is already registered"],
    ["false", "not registered"],
  ])(
    "with WORKHORSE_DEMO_TELEMETRY=%s, gives the source-mode SDK instance the expected provider",
    async (telemetry, expected) => {
      const script = `
        import("@stablemates/workhorse").then((core) => {
          try {
            core.registerTelemetryProvider({ emitLog() {} });
            console.log("not registered");
          } catch (error) {
            console.log(error.message);
          }
        });
      `;
      const { stdout } = await execFileAsync(
        resolve("node_modules/.bin/tsx"),
        [
          "--conditions",
          "workhorse-source",
          "--require",
          "./telemetry.cjs",
          "--import",
          "./telemetry-register.mjs",
          "--eval",
          script,
        ],
        {
          cwd: demoDirectory,
          env: {
            ...process.env,
            WORKHORSE_DEMO_TELEMETRY: telemetry,
            WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-source-provider",
            OTEL_TRACES_EXPORTER: "none",
            OTEL_METRICS_EXPORTER: "none",
            OTEL_NODE_RESOURCE_DETECTORS: "env",
          },
        },
      );
      expect(stdout.trim()).toBe(expected);
    },
    30_000,
  );

  it("keeps telemetry opt-in at the root demo command", async () => {
    const manifest = JSON.parse(await readFile(resolve("package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };

    expect(manifest.scripts.demo).not.toContain("WORKHORSE_DEMO_TELEMETRY");
    expect(manifest.scripts["demo:otel"]).toBe(
      "pnpm signoz:up && WORKHORSE_DEMO_TELEMETRY=true pnpm demo",
    );
    expect(manifest.scripts["signoz:up"]).toContain("scripts/signoz-portless.ts add");
    expect(manifest.scripts["signoz:down"]).toContain("scripts/signoz-portless.ts remove");
  });

  it("runs database-wide metric observations only in the web process", async () => {
    const [index, app, worker] = await Promise.all([
      readFile(resolve("typescript/demo/src/index.ts"), "utf8"),
      readFile(resolve("typescript/demo/src/app.ts"), "utf8"),
      readFile(resolve("typescript/demo/src/worker.ts"), "utf8"),
    ]);

    expect(index).toContain("startDemoMetricsObserver(pool)");
    expect(index).not.toContain("workhorse.context.queue");
    expect(app).not.toContain("recordMaintenanceTelemetry");
    expect(worker).not.toContain("recordMaintenanceTelemetry");
  });

  it("exports log records only through OTLP, and writes no log file", async () => {
    const preload = await readFile(resolve("typescript/demo/telemetry.cjs"), "utf8");
    const [index, worker] = await Promise.all([
      readFile(resolve("typescript/demo/src/index.ts"), "utf8"),
      readFile(resolve("typescript/demo/src/worker.ts"), "utf8"),
    ]);

    expect(preload.match(/new OTLPLogExporter/g)).toHaveLength(1);
    expect(preload).toContain("const logRecordProcessors = telemetryEnabled");
    expect(preload).not.toMatch(/ndjson|appendFile|createWriteStream/);
    expect(preload).not.toContain("auto-instrumentations-node/register");
    expect(preload).toContain(
      'process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??= "http://127.0.0.1:4318"',
    );
    expect(index).toContain("demoLogger.info");
    expect(worker).toContain("demoLogger.error");
  });

  it("exports records that application shutdown handlers emit", async () => {
    const { endpoint, payloads, close } = await otlpCollector();
    const script = `
      const { logs, SeverityNumber } = require("@opentelemetry/api-logs");
      const keepAlive = setInterval(() => {}, 1_000);
      process.once("SIGTERM", () => {
        logs.getLogger("demo-shutdown").emit({
          severityNumber: SeverityNumber.INFO,
          severityText: "INFO",
          eventName: "workhorse.demo.shutdown_completed",
          body: "Demo shutdown completed"
        });
        clearInterval(keepAlive);
      });
      process.stdout.write("ready\\n");
    `;
    const child = spawn(
      process.execPath,
      ["--require", resolve("typescript/demo/telemetry.cjs"), "-e", script],
      {
        cwd: demoDirectory,
        env: {
          ...process.env,
          WORKHORSE_DEMO_TELEMETRY: "true",
          WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-shutdown-smoke",
          WORKHORSE_DEMO_ENV: "test",
          OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_TRACES_EXPORTER: "none",
          OTEL_METRICS_EXPORTER: "none",
          OTEL_NODE_RESOURCE_DETECTORS: "env",
          // Longer than the test, so only the shutdown exports the record.
          OTEL_BLRP_SCHEDULE_DELAY: "60000",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        child.once("error", rejectReady);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          if (chunk.includes("ready")) resolveReady();
        });
      });
      child.kill("SIGTERM");
      await new Promise<void>((resolveExit, rejectExit) => {
        child.once("error", rejectExit);
        child.once("exit", (code, signal) => {
          if (code === 0) resolveExit();
          else rejectExit(new Error(`Telemetry child exited with code ${code}, signal ${signal}`));
        });
      });

      expect(JSON.stringify(payloads)).toContain("workhorse.demo.shutdown_completed");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await close();
    }
  }, 30_000);

  it("exports OTLP logs with service metadata and active trace correlation", async () => {
    const { endpoint, payloads, close } = await otlpCollector();
    const script = `
      const { trace } = require("@opentelemetry/api");
      const { logs, SeverityNumber } = require("@opentelemetry/api-logs");
      trace.getTracer("demo-log-smoke").startActiveSpan("demo-log-smoke", (span) => {
        logs.getLogger("demo-log-smoke").emit({
          severityNumber: SeverityNumber.INFO,
          severityText: "INFO",
          eventName: "workhorse.demo.log_smoke",
          body: "Demo log smoke test"
        });
        span.end();
      });
    `;
    try {
      await execFileAsync(
        process.execPath,
        ["--require", resolve("typescript/demo/telemetry.cjs"), "-e", script],
        {
          cwd: demoDirectory,
          env: {
            ...process.env,
            WORKHORSE_DEMO_TELEMETRY: "true",
            WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-log-smoke",
            WORKHORSE_DEMO_ENV: "test",
            OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
            OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
            OTEL_TRACES_EXPORTER: "console",
            OTEL_METRICS_EXPORTER: "none",
            OTEL_NODE_RESOURCE_DETECTORS: "env",
            OTEL_BLRP_SCHEDULE_DELAY: "10",
          },
        },
      );
      const exported = JSON.stringify(payloads);
      expect(exported).toContain('"service.name"');
      expect(exported).toContain("workhorse-demo-log-smoke");
      expect(exported).toContain("workhorse.demo.log_smoke");
      expect(exported).toMatch(/"traceId":"[0-9a-f]{32}"/);
    } finally {
      await close();
    }
  }, 10_000);
});

/** A local OTLP/HTTP receiver. It keeps the JSON body of each log export request. */
async function otlpCollector() {
  const payloads: unknown[] = [];
  const collector = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.url === "/v1/logs")
        payloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolveListening) => {
    collector.listen(0, "127.0.0.1", resolveListening);
  });
  const address = collector.address();
  if (!address || typeof address === "string")
    throw new Error("OTLP test collector did not listen");
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    payloads,
    close: () =>
      new Promise<void>((resolveClosed, rejectClosed) => {
        collector.close((error) => (error ? rejectClosed(error) : resolveClosed()));
      }),
  };
}
