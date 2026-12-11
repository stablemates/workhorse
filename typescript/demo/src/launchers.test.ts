import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { readLines } from "../console-lines.cjs";

function nextTurn() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// Evaluate the real launchers with process creation replaced: no demo process or database starts.
async function launchPlan(
  path: string,
  secondary?: string,
  {
    serverAnswers = true,
    primary = "postgres://primary/demo",
    keepRunning = false,
    environment = {},
    stdout,
    stderr,
    onKill,
    onSpawn,
    onHealthCheck,
  }: {
    serverAnswers?: boolean;
    primary?: string;
    // Each process runs until the launcher stops it, rather than exiting at once.
    keepRunning?: boolean;
    environment?: NodeJS.ProcessEnv;
    stdout?: { on(event: string, listener: () => void): void; write?(text: string): boolean };
    stderr?: { on(event: string, listener: () => void): void; write?(text: string): boolean };
    onKill?: () => void;
    onSpawn?: () => void;
    // Runs when the launcher asks the server for `/up`, before the answer.
    onHealthCheck?: () => void;
  } = {},
) {
  const launches: {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    stdio: unknown;
  }[] = [];
  // The output streams of each process, by service name.
  const streams = new Map<string, { stdout: PassThrough; stderr: PassThrough }>();
  // How many processes had started when the launcher first asked the server for `/up`.
  const launchedAtFirstHealthCheck: number[] = [];
  // The lines of each console file of `scripts/dev.ts`, by path.
  const consoleFiles = new Map<string, string[]>();
  // The sandbox gives the launcher its imports, so remove every import statement.
  const source = (await readFile(path, "utf8")).replaceAll(/^import [^;]+;$/gm, "");
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  await runInNewContext(`(async () => { ${code} })()`, {
    process: {
      env: {
        DATABASE_URL_PRIMARY: primary,
        ...(secondary ? { DATABASE_URL_SECONDARY: secondary } : {}),
        ...environment,
      },
      stdout,
      stderr,
      execPath: "node",
      platform: "linux",
      on() {},
      once() {},
    },
    console: { log() {}, error() {} },
    // The console files of `scripts/dev.ts`: no file opens. Each file keeps the lines it gets.
    RotatingFile: class {
      constructor(private readonly file: { path: string }) {}
      append(lines: string[]) {
        consoleFiles.set(this.file.path, [...(consoleFiles.get(this.file.path) ?? []), ...lines]);
        return Promise.resolve();
      }
      flush() {
        return Promise.resolve();
      }
    },
    consoleLogFile: (service: string, deployment: string) => ({
      path: `${deployment}/${service}.console.log`,
    }),
    readLines,
    setImmediate,
    setTimeout: () => ({ unref() {} }),
    clearTimeout() {},
    AbortSignal,
    async fetch() {
      launchedAtFirstHealthCheck.push(launches.length);
      onHealthCheck?.();
      if (!serverAnswers) throw new Error("connection refused");
      return { ok: true };
    },
    spawn(command: string, args: string[], options: { env: NodeJS.ProcessEnv; stdio: unknown }) {
      launches.push({ command, args, env: options.env, stdio: options.stdio });
      onSpawn?.();
      const service = options.env.WORKHORSE_DEMO_SERVICE_NAME ?? "dashboard";
      const output = { stdout: new PassThrough(), stderr: new PassThrough() };
      streams.set(service, output);
      return {
        ...output,
        exitCode: keepRunning ? null : 0,
        signalCode: null,
        kill() {
          onKill?.();
        },
        once(event: string, callback: (code: number, signal: null) => void) {
          // A macrotask, so a process outlives the launcher's first health check. A server that
          // does not answer exits first, and the launcher must then start nothing else.
          if (event === "exit" && !keepRunning) setImmediate(() => callback(0, null));
        },
      };
    },
  });
  return { launches, launchedAtFirstHealthCheck, streams, consoleFiles };
}

/** One worker record as the SDK writes it to standard output (ADR 0131). */
const workerRecord =
  '{"timestamp":"2026-12-11T00:00:00.000Z","observedTimestamp":"2026-12-11T00:00:00.000Z",' +
  '"severityText":"DEBUG","severityNumber":5,"eventName":"workhorse.task.claimed",' +
  '"body":"Task claimed","attributes":{},' +
  '"resource":{"service.name":"workhorse-demo-worker-python","telemetry.sdk.language":"python"},' +
  '"scope":{"name":"workhorse"}}';

/** The service names of the eight workers that each launcher starts with a staging database. */
const workerServices = [
  "workhorse-demo-worker-typescript",
  "workhorse-demo-worker-python",
  "workhorse-demo-worker-go",
  "workhorse-demo-worker-rust",
  "workhorse-demo-worker-ruby",
  "workhorse-demo-worker-jvm",
  "workhorse-demo-worker-dotnet",
  "workhorse-demo-worker-staging",
];

describe.each(["scripts/dev.ts", "typescript/demo/container-entrypoint.mjs"])("%s", (path) => {
  it("starts exactly one isolated staging worker only when its database exists", async () => {
    const { launches: primaryOnly } = await launchPlan(path);
    expect(primaryOnly).toHaveLength(8);
    const { launches: withStaging } = await launchPlan(path, "postgres://secondary/staging");
    expect(withStaging).toHaveLength(9);
    const staging = withStaging.filter(({ env }) => env.WORKHORSE_DEMO_WORKSPACE === "staging");
    expect(staging).toHaveLength(1);
    expect(staging[0]!.env).toMatchObject({
      DATABASE_URL_PRIMARY:
        "postgres://secondary/staging?application_name=workhorse-demo-worker-staging",
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-worker-staging",
    });
    expect(
      withStaging
        .slice(0, 8)
        .every(({ env }) => env.DATABASE_URL_PRIMARY?.startsWith("postgres://primary/demo?")),
    ).toBe(true);
    expect(staging[0]!.args).toEqual(withStaging[1]!.args);
  });

  // `pg_stat_activity` must name the process of each session, for example the one that holds
  // `LISTEN workhorse_tasks` (SM-1819).
  it("connects each process under its service name and keeps the other URL parameters", async () => {
    const { launches } = await launchPlan(
      path,
      "postgres://secondary/staging?sslmode=disable#note",
      {
        primary:
          "postgres://user:p%2Bw@/demo?host=/run/postgresql&application_name=operator&options=-c%20statement_timeout%3D0",
      },
    );
    for (const { env } of launches) {
      const name = env.WORKHORSE_DEMO_SERVICE_NAME ?? "workhorse-demo-server";
      const suffix = `application_name=${name}`;
      const secondary = `postgres://secondary/staging?sslmode=disable&${suffix}#note`;
      const primary =
        env.WORKHORSE_DEMO_WORKSPACE === "staging"
          ? secondary
          : `postgres://user:p%2Bw@/demo?host=/run/postgresql&options=-c%20statement_timeout%3D0&${suffix}`;
      expect(env.DATABASE_URL_PRIMARY).toBe(primary);
      expect(env.DATABASE_URL_SECONDARY).toBe(secondary);
    }
    expect(new Set(launches.map(({ env }) => env.DATABASE_URL_PRIMARY)).size).toBe(launches.length);
  });

  it("stops every process when its console output fails", async () => {
    let fail: (() => void) | undefined;
    let spawned = 0;
    let kills = 0;
    // The processes run on, so the launch plan does not settle.
    void launchPlan(path, undefined, {
      keepRunning: true,
      stdout: {
        on(event, listener) {
          if (event === "error") fail = listener;
        },
      },
      onSpawn: () => {
        spawned += 1;
      },
      onKill: () => {
        kills += 1;
      },
    });
    // The launch plan reads and transpiles the launcher before it runs it, and the container
    // entry point starts the workers after the server answers.
    await vi.waitFor(() => expect(spawned).toBe(8));
    expect(kills).toBe(0);
    fail!();
    expect(kills).toBe(8);
  });

  it("pipes the output of each process so that it can name the process", async () => {
    const { launches } = await launchPlan(path);
    for (const launch of launches) expect(launch.stdio).toEqual(["inherit", "pipe", "pipe"]);
  });

  it("stops a process while the console is full", async () => {
    const output = Object.assign(new EventEmitter(), { write: () => false });
    const { streams } = await launchPlan(path, undefined, { stdout: output });
    const python = streams.get("workhorse-demo-worker-python")!.stdout;
    python.write("line\n".repeat(20));
    await nextTurn();
    expect(python.isPaused()).toBe(true);
    expect(output.listenerCount("drain")).toBe(1);
  });

  it("writes each line with the short name of its process in front", async () => {
    const written: string[] = [];
    const { streams } = await launchPlan(path, "postgres://secondary/staging", {
      stdout: { on() {}, write: (text) => (written.push(text), true) },
    });
    streams.get("workhorse-demo-worker-python")!.stdout.write("Worker started\n");
    await nextTurn();
    streams.get("workhorse-demo-worker-typescript")!.stdout.end("Task completed");
    await nextTurn();
    // The widest name, `typescript`, sets the width of the name column.
    expect(written).toEqual(["python     | Worker started\n", "typescript | Task completed\n"]);
  });
});

/** The service name of each process a launcher starts, in start order. */
async function serviceNames(path: string) {
  const { launches } = await launchPlan(path, "postgres://secondary/staging");
  return launches.map(({ env }) => env.WORKHORSE_DEMO_SERVICE_NAME ?? "workhorse-demo-server");
}

describe("scripts/dev.ts worker records", () => {
  // ADR 0131: each worker writes its records to standard output. The launcher shows the debug
  // records too.
  it("sets the debug level for each worker and for no other process", async () => {
    const { launches } = await launchPlan("scripts/dev.ts", "postgres://secondary/staging", {
      environment: { WORKHORSE_DEMO_DASHBOARD_DEV: "true" },
    });
    const debug = launches
      .filter(({ env }) => env.WORKHORSE_LOG_LEVEL === "debug")
      .map(({ env }) => env.WORKHORSE_DEMO_SERVICE_NAME);
    expect(debug).toEqual(workerServices);
    expect(launches).toHaveLength(workerServices.length + 2);
  });

  it("shows the JSON line of each worker with its name in front and keeps it in the console file", async () => {
    const written: string[] = [];
    const { streams, consoleFiles } = await launchPlan("scripts/dev.ts", undefined, {
      stdout: { on() {}, write: (text) => (written.push(text), true) },
    });
    streams.get("workhorse-demo-worker-python")!.stdout.write(`${workerRecord}\n`);
    await nextTurn();
    await nextTurn();
    expect(written).toEqual([`python     | ${workerRecord}\n`]);
    const file = consoleFiles.get("development/workhorse-demo-worker-python.console.log");
    expect(file).toHaveLength(1);
    expect(file![0]).toMatch(/^\S+Z stdout \{/);
    expect(file![0]!.endsWith(`stdout ${workerRecord}\n`)).toBe(true);
  });
});

describe.each(["scripts/dev.ts", "typescript/demo/container-entrypoint.mjs"])(
  "%s service name",
  (path) => {
    // The SDK writes `OTEL_SERVICE_NAME` as the `service.name` of each JSON line.
    it("gives each process its own service name, also when the environment sets one", async () => {
      const { launches } = await launchPlan(path, "postgres://secondary/staging", {
        environment: { OTEL_SERVICE_NAME: "one-name-for-all" },
      });
      for (const { env } of launches) {
        expect(env.OTEL_SERVICE_NAME).toBe(
          env.WORKHORSE_DEMO_SERVICE_NAME ?? "workhorse-demo-server",
        );
      }
    });
  },
);

describe("typescript/demo/container-entrypoint.mjs worker records", () => {
  const entrypoint = "typescript/demo/container-entrypoint.mjs";

  async function containerLog(service: string, source: "stdout" | "stderr", lines: string[]) {
    const written: string[] = [];
    const output = { on() {}, write: (text: string) => (written.push(text), true) };
    const { streams } = await launchPlan(entrypoint, "postgres://secondary/staging", {
      stdout: output,
      stderr: output,
    });
    const stream = streams.get(service)![source];
    stream.write(lines.map((line) => `${line}\n`).join(""));
    await nextTurn();
    return written;
  }

  // ADR 0131: `docker logs` gives one JSON object on each line of a worker record.
  it.each(workerServices)("writes a JSON line of %s without a label", async (service) => {
    expect(await containerLog(service, "stdout", [workerRecord])).toEqual([`${workerRecord}\n`]);
  });

  it("keeps the label of each other line of a worker", async () => {
    const written = await containerLog("workhorse-demo-worker-go", "stdout", [
      "Waiting for the demo server to install the Workhorse schema",
      "{not json}",
      "[1,2]",
      '{"timestamp":"2026-12-11T00:00:00.000Z"',
      ` ${workerRecord}`,
    ]);
    expect(written).toEqual([
      "go         | Waiting for the demo server to install the Workhorse schema\n",
      "go         | {not json}\n",
      "go         | [1,2]\n",
      'go         | {"timestamp":"2026-12-11T00:00:00.000Z"\n',
      `go         |  ${workerRecord}\n`,
    ]);
  });

  it("keeps the label of a JSON line on standard error", async () => {
    expect(await containerLog("workhorse-demo-worker-ruby", "stderr", [workerRecord])).toEqual([
      `ruby       | ${workerRecord}\n`,
    ]);
  });

  it("keeps the label of a JSON line of the server", async () => {
    expect(await containerLog("workhorse-demo-server", "stdout", [workerRecord])).toEqual([
      `server     | ${workerRecord}\n`,
    ]);
  });
});

describe("both demo launchers", () => {
  it("start the same workers under the same service names", async () => {
    const development = await serviceNames("scripts/dev.ts");
    expect(await serviceNames("typescript/demo/container-entrypoint.mjs")).toEqual(development);
    expect(development).toEqual(
      expect.arrayContaining(["workhorse-demo-worker-jvm", "workhorse-demo-worker-dotnet"]),
    );
  });
});

// The deploy waits for the server's `/up`, and the container has one CPU. Workers that start
// alongside the server made that check wait for their startup too (SM-859).
describe("typescript/demo/container-entrypoint.mjs start order", () => {
  const entrypoint = "typescript/demo/container-entrypoint.mjs";

  it("starts the server alone and the workers once it answers /up", async () => {
    const { launches, launchedAtFirstHealthCheck } = await launchPlan(
      entrypoint,
      "postgres://secondary/staging",
    );
    expect(launchedAtFirstHealthCheck[0]).toBe(1);
    expect(launches[0]!.env.WORKHORSE_DEMO_SERVICE_NAME).toBe("workhorse-demo-server");
    expect(launches).toHaveLength(9);
  });

  it("starts no worker when the stop comes while the server answers", async () => {
    let fail: (() => void) | undefined;
    const { launches } = await launchPlan(entrypoint, "postgres://secondary/staging", {
      stdout: {
        on(event, listener) {
          if (event === "error") fail = listener;
        },
      },
      onHealthCheck: () => fail!(),
    });
    expect(launches.map(({ env }) => env.WORKHORSE_DEMO_SERVICE_NAME)).toEqual([
      "workhorse-demo-server",
    ]);
  });

  it("starts no worker when the server exits before it answers", async () => {
    const { launches } = await launchPlan(entrypoint, "postgres://secondary/staging", {
      serverAnswers: false,
    });
    expect(launches.map(({ env }) => env.WORKHORSE_DEMO_SERVICE_NAME)).toEqual([
      "workhorse-demo-server",
    ]);
  });
});
