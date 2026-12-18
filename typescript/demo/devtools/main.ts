import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { startWorkerProcess } from "@stablemates/workhorse";
import { createRequestAdapter } from "../../devtools/src/adapter.js";
import { startDevTools } from "../../devtools/src/server.js";
import { confirm } from "../../devtools/src/terminal.js";
import { createLocalOperator, installDemoSchema } from "../src/app.js";
import { createDemoDatabase } from "../src/database.js";
import { DemoOperatorRateLimiter } from "../src/operator-rate-limit.js";
import { DemoOperatorMutationGuard, DEMO_REQUEST_TIMEOUT_MS } from "../src/request-guards.js";
import { createDemoRequestListener } from "../src/request-listener.js";
import { createDemoWorkerAdapter, createDemoWorkerDefinition } from "../src/worker-definition.js";
import { withDemoDatabase } from "./database.js";
import { linkedDemo } from "./links.js";
import { shutdownSignal } from "./shutdown.js";

async function localCertificate() {
  const options: ExecFileSyncOptions = { timeout: 10000, stdio: ["ignore", "pipe", "ignore"] };
  const root = execFileSync("mkcert", ["-CAROOT"], options).toString().trim();
  await access(join(root, "rootCA.pem"));
  await access(join(root, "rootCA-key.pem"));
  const directory = await mkdtemp("/tmp/workhorse-tls-");
  try {
    const cert = join(directory, "cert.pem");
    const key = join(directory, "key.pem");
    execFileSync("mkcert", ["-cert-file", cert, "-key-file", key, "127.0.0.1"], options);
    return { certificate: await readFile(cert, "utf8"), privateKey: await readFile(key, "utf8") };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function readOrigin(signal: AbortSignal) {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  terminal.once("SIGINT", () => process.emit("SIGINT"));
  try {
    const answer = await terminal.question("Workhorse extension ID from chrome://extensions: ", {
      signal,
    });
    const id = answer.trim().replace(/^chrome-extension:\/\//, "");
    if (!/^[a-p]{32}$/.test(id)) throw new Error();
    return `chrome-extension://${id}`;
  } finally {
    terminal.close();
  }
}

process.umask(0o077);
process.env.WORKHORSE_LOG_LEVEL = "off";
const signal = shutdownSignal();
let hint = "Use a terminal on the same machine as Chrome. Run pnpm build:runtime first.";
try {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error();
  await access(new URL("../../devtools/dist/browser.js", import.meta.url));
  hint = "Check that mkcert has a local CA. See typescript/demo/README.md.";
  const tls = await localCertificate();
  hint = "Enter the 32-letter ID of the Workhorse extension.";
  const extensionOrigin = await readOrigin(signal);
  hint = "Check that pg_config, initdb and pg_ctl come from a PostgreSQL server installation.";
  await withDemoDatabase(async (pool, profile) => {
    signal.throwIfAborted();
    hint = "Cannot prepare the demo schema and worker.";
    const database = createDemoDatabase(pool);
    await installDemoSchema(database);
    const operator = createLocalOperator(database);
    for (const kind of ["success", "retry", "failure"] as const) {
      await operator.enqueueTest!(kind, {
        actor: "local-demo",
        reason: "Show a sample task",
        requestId: randomUUID(),
      });
    }
    const adapter = createDemoWorkerAdapter(pool);
    const worker = await startWorkerProcess({
      adapter: () => adapter,
      workers: [
        createDemoWorkerDefinition(database, adapter, {
          concurrency: 2,
          scheduleNamespaces: [],
          pollMs: 300,
        }),
      ],
    });
    let listener: RequestListener | undefined;
    const web = createServer({ requestTimeout: DEMO_REQUEST_TIMEOUT_MS }, (request, response) => {
      if (listener) listener(request, response);
      else response.writeHead(503).end();
    });
    let companion: Awaited<ReturnType<typeof startDevTools>> | undefined;
    try {
      hint =
        "Cannot start the local dashboard or DevTools server. Check the build and certificate.";
      web.listen(0, "127.0.0.1");
      await once(web, "listening");
      const address = web.address();
      if (!address || typeof address === "string") throw new Error();
      const origin = `http://127.0.0.1:${address.port}`;
      const adapterKey = randomBytes(32).toString("base64url");
      companion = await startDevTools({
        ...tls,
        profile,
        extensionOrigin,
        origins: [origin],
        port: 0,
        adapterKey,
        confirm,
      });
      const handle = await linkedDemo(
        database,
        origin,
        createRequestAdapter({
          application: profile.application,
          workspace: profile.workspace,
          requestOrigin: origin,
          endpoint: companion.endpoint,
          instance: companion.instance,
          adapterKey,
          certificate: tls.certificate,
        }),
      );
      listener = createDemoRequestListener({
        fetch: (request, { incoming }) =>
          "headersDistinct" in incoming
            ? handle(request, incoming)
            : new Response(null, { status: 403 }),
        rateLimiter: new DemoOperatorRateLimiter(),
        mutationGuard: new DemoOperatorMutationGuard(),
      });
      signal.throwIfAborted();
      process.stderr.write(
        `Open in Chrome: ${origin}/tasks\nWorkhorse DevTools: ${companion.endpoint}\nInstance: ${companion.instance}\nTemporary cluster: ${profile.host}/data\nPress Ctrl+C to stop and remove the temporary database.\n`,
      );
      hint = "The local worker stopped unexpectedly.";
      const failure = await Promise.race([worker.failure, once(signal, "abort")]);
      if (failure instanceof Error) throw failure;
    } finally {
      listener = undefined;
      web.close();
      web.closeAllConnections();
      await Promise.all([companion?.close(), worker.shutdown()]);
    }
  });
} catch (error) {
  if (!signal.aborted || !(error instanceof Error && error.name === "AbortError")) {
    const code =
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      /^[A-Z0-9_]{3,24}$/.test(error.code)
        ? ` (${error.code})`
        : "";
    process.stderr.write(
      signal.aborted
        ? "Cannot finish DevTools demo cleanup. Check the temporary PostgreSQL cluster.\n"
        : `Cannot run the DevTools demo${code}. ${hint}\n`,
    );
    process.exitCode = 1;
  }
}
