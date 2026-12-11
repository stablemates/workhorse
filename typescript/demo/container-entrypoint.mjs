import { spawn } from "node:child_process";
import { readLines } from "./console-lines.cjs";

// This entry point starts processes and installs nothing.
//
// It used to run `dist/prepare-schema.js` first, which made every container its own migrator. That
// is the one thing ADR 0053 rules out: no component migrates on start, because no component is a
// singleton. The demo runs on one node today, so the old shape was harmless — and it was the
// product's own showcase doing the opposite of what the product documents.
//
// The schema step now runs once from the deployment pipeline, in this same image, before any
// container boots. `.kamal/hooks/pre-deploy` runs it. A deployment that skips it leaves the server
// refusing to start with the message `assertSchemaCompatible` throws, which is the designed
// failure rather than a surprise.

const workerArguments = [
  "--require",
  "./telemetry.cjs",
  "--import",
  "./telemetry-register.mjs",
  "node_modules/@stablemates/workhorse/dist/src/cli/workhorse.js",
  "worker",
  "--config",
  "dist/worker.js",
];

const processes = [
  {
    name: "server",
    command: process.execPath,
    arguments: [
      "--require",
      "./telemetry.cjs",
      "--import",
      "./telemetry-register.mjs",
      "dist/index.js",
    ],
    environment: {
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-server",
    },
  },
  {
    name: "TypeScript worker",
    command: process.execPath,
    arguments: workerArguments,
    environment: {
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-worker-typescript",
    },
  },
  {
    name: "Python worker",
    command: "python3",
    arguments: ["/opt/workhorse-python-worker.py"],
    environment: {
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-worker-python",
      PYTHONPATH: "/opt/workhorse-python",
    },
  },
  {
    name: "Go worker",
    command: "/usr/local/bin/workhorse-go-demo-worker",
    arguments: [],
    environment: {
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-worker-go",
    },
  },
  {
    name: "Rust worker",
    command: "/usr/local/bin/workhorse-rust-demo-worker",
    arguments: [],
    environment: {
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-worker-rust",
    },
  },
  {
    name: "Ruby worker",
    command: "ruby",
    arguments: ["-rbundler/setup", "/opt/workhorse-ruby/demo_worker.rb"],
    environment: {
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-worker-ruby",
      // The image's Bundler configuration beside this Gemfile names the locked gems' directory.
      BUNDLE_GEMFILE: "/opt/workhorse-ruby/Gemfile",
    },
  },
  {
    name: "JVM worker",
    command: "/opt/java/openjdk/bin/java",
    // These flags and the Node heap ceiling share the container's memory limit. See the resource
    // section of DEPLOYMENT.md before changing either.
    arguments: [
      "-XX:+UseSerialGC",
      "-Xmx32m",
      "-XX:MaxMetaspaceSize=24m",
      "-XX:ReservedCodeCacheSize=16m",
      "-XX:TieredStopAtLevel=1",
      "-Xss512k",
      "-cp",
      "/opt/workhorse-jvm/*",
      "run.workhorse.examples.programs.DemoWorkerProgram",
    ],
    environment: {
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-worker-jvm",
    },
  },
  {
    name: ".NET worker",
    command: "/usr/share/dotnet/dotnet",
    arguments: ["/opt/workhorse-dotnet/Workhorse.DemoWorker.dll"],
    environment: {
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-worker-dotnet",
    },
  },
];

if (process.env.DATABASE_URL_SECONDARY) {
  processes.push({
    name: "staging TypeScript worker",
    command: process.execPath,
    arguments: workerArguments,
    environment: {
      DATABASE_URL_PRIMARY: process.env.DATABASE_URL_SECONDARY,
      WORKHORSE_DEMO_WORKSPACE: "staging",
      WORKHORSE_DEMO_SERVICE_NAME: "workhorse-demo-worker-staging",
    },
  });
}

const children = [];
let stopping = false;
let shutdownRequested = false;
let forceKillTimer;
let markStopped;
const stopped = new Promise((resolve) => {
  markStopped = resolve;
});
const shutdownGraceMs = Number(process.env.WORKHORSE_DEMO_SHUTDOWN_GRACE_MS ?? 30_000);
if (!Number.isFinite(shutdownGraceMs) || shutdownGraceMs < 0) {
  throw new Error("WORKHORSE_DEMO_SHUTDOWN_GRACE_MS must be a non-negative number");
}

function stop(signal) {
  if (stopping) return;
  stopping = true;
  markStopped();
  for (const { child } of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  }
  forceKillTimer = setTimeout(() => {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, shutdownGraceMs);
  forceKillTimer.unref();
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    shutdownRequested = true;
    stop(signal);
  });
}

// A line of a process goes to the container log with the short name of the process in front, such
// as `python     | ...`, as `scripts/dev.ts` writes it. Thus `docker logs` tells which process wrote
// a line. A JSON line of a worker is the exception (see `forward`).
function consoleLabel(serviceName) {
  return serviceName.replace(/^workhorse-demo-(worker-)?/, "");
}

const labelWidth = Math.max(
  ...processes.map(
    ({ environment }) => consoleLabel(environment.WORKHORSE_DEMO_SERVICE_NAME).length,
  ),
);
const brokenOutputs = new Set();

// A container log that closes must not end the entry point before it stops the processes.
for (const output of [process.stdout, process.stderr]) {
  output?.on("error", () => {
    brokenOutputs.add(output);
    stop("SIGTERM");
  });
}

/** Whether `line` is one JSON object, such as a worker record that the SDK writes (ADR 0131). */
function isJsonObject(line) {
  if (!line.startsWith("{") || !line.endsWith("}")) return false;
  try {
    const value = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

// Each worker writes its records to standard output as JSON lines. Such a line goes to the container
// log without the label, so each line of `docker logs` is one JSON object that a log collector can
// read. The `service.name` of its resource names the worker. Each other line keeps the label. A line
// longer than the limit of `readLines` comes in parts, and each part keeps the label.
function forward(stream, tag, output, { jsonWithoutLabel = false } = {}) {
  if (!stream) return;
  readLines(
    stream,
    output,
    (line) =>
      brokenOutputs.has(output) ||
      output.write(jsonWithoutLabel && isJsonObject(line) ? `${line}\n` : `${tag}${line}\n`),
  );
}

// Each process connects under its service name, so `pg_stat_activity` names the process that holds a
// session (SM-1819). The name replaces an `application_name` in the URL. The other parameters keep
// their text, because a form encoder writes a space as `+`, which libpq does not decode. A fragment
// stays last, so the driver does not read the name as fragment text.
function withApplicationName(url, name) {
  const hash = url.indexOf("#");
  const fragment = hash === -1 ? "" : url.slice(hash);
  const head = hash === -1 ? url : url.slice(0, hash);
  const start = head.indexOf("?");
  const parameters = start === -1 ? [] : head.slice(start + 1).split("&");
  const kept = parameters.filter(
    (pair) => pair !== "" && pair.split("=")[0] !== "application_name",
  );
  const base = start === -1 ? head : head.slice(0, start);
  return `${base}?${[...kept, `application_name=${encodeURIComponent(name)}`].join("&")}${fragment}`;
}

function launch({ name, command, arguments: arguments_, environment }) {
  const env = { ...process.env, ...environment };
  for (const variable of ["DATABASE_URL_PRIMARY", "DATABASE_URL_SECONDARY"]) {
    if (env[variable])
      env[variable] = withApplicationName(env[variable], env.WORKHORSE_DEMO_SERVICE_NAME);
  }
  // The SDK writes this name as `service.name` in each JSON line. Each process gets its own name,
  // also when the container environment sets one.
  env.OTEL_SERVICE_NAME = env.WORKHORSE_DEMO_SERVICE_NAME;
  const child = spawn(command, arguments_, {
    env,
    stdio: ["inherit", "pipe", "pipe"],
  });
  const tag = `${consoleLabel(env.WORKHORSE_DEMO_SERVICE_NAME).padEnd(labelWidth)} | `;
  const worker = env.WORKHORSE_DEMO_SERVICE_NAME.startsWith("workhorse-demo-worker-");
  forward(child.stdout, tag, process.stdout, { jsonWithoutLabel: worker });
  forward(child.stderr, tag, process.stderr);
  const exited = new Promise((resolve) => {
    child.once("error", (error) => {
      console.error(`Could not start the demo ${name}`, error);
      stop("SIGTERM");
      resolve(1);
    });
    child.once("exit", (code, signal) => {
      if (!stopping) stop("SIGTERM");
      resolve(code ?? (signal ? 1 : 0));
    });
  });
  children.push({ name, child, exited });
}

// The deploy waits for the server to answer `/up`, and the container has one CPU. Starting every
// process at once made that check wait for the workers' startup as well: about four times as long
// (SM-859). The server starts alone, and the workers start once it answers `/up` itself. A server
// that exits first, or a shutdown that arrives first, starts no worker.
const healthUrl = `http://127.0.0.1:${process.env.PORT ?? 3000}/up`;

async function serverAnswers() {
  for (;;) {
    // stop() sets `stopping` from an exit or signal handler while this loop waits.
    if (stopping) return false;
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(1_000) });
      // A stop can come while the request runs. Then no worker starts.
      if (response.ok) return !stopping;
    } catch {
      // Not listening yet.
    }
    const retry = new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    await Promise.race([retry, stopped]);
  }
}

const [server, ...workers] = processes;
launch(server);
if (await serverAnswers()) {
  for (const worker of workers) launch(worker);
}

const exitCodes = await Promise.all(children.map(({ exited }) => exited));

if (forceKillTimer) clearTimeout(forceKillTimer);
process.exitCode = shutdownRequested ? 0 : (exitCodes.find((code) => code !== 0) ?? 0);
