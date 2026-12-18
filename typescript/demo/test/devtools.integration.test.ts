import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import type { DashboardRouter } from "@stablemates/workhorse-dashboard-server/server";
import { expect, it } from "vitest";
import { createRequestAdapter } from "../../devtools/src/adapter.js";
import { startDevTools } from "../../devtools/src/server.js";
import {
  client,
  extensionOrigin,
  installation,
  localTLS,
  tabOrigin,
} from "../../devtools/test/client.js";
import { withDemoDatabase } from "../devtools/database.js";
import { linkedDemo } from "../devtools/links.js";
import { createDemoApplication, createDemoDatabase, installDemoSchema } from "../src/app.js";

const bin = spawnSync("pg_config", ["--bindir"], {
  encoding: "utf8",
  timeout: 5000,
}).stdout?.trim();
const noServer = !bin || !existsSync(join(bin, "initdb")) || !process.getuid?.();

function incoming(
  url: string,
  requestId = randomUUID(),
  origin = tabOrigin,
  host = new URL(tabOrigin).host,
) {
  const message = new IncomingMessage(new Socket());
  message.url = url;
  message.headersDistinct = {
    host: [host],
    origin: [origin],
    "x-workhorse-request-id": [requestId],
  };
  return message;
}

it.skipIf(noServer)(
  "reports only committed demo requests to the paired extension",
  async () => {
    let directory = "";
    await withDemoDatabase(async (pool, profile) => {
      directory = profile.host;
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(existsSync(join(directory, "password"))).toBe(false);
      expect((await pool.query("SHOW listen_addresses")).rows[0].listen_addresses).toBe("");
      const database = createDemoDatabase(pool);
      await installDemoSchema(database);
      const tls = localTLS();
      const adapterKey = randomBytes(32).toString("base64url");
      const server = await startDevTools({
        ...tls,
        profile,
        adapterKey,
        extensionOrigin,
        origins: [tabOrigin],
        port: 0,
        confirm: async () => true,
      });
      try {
        const post = client(server.endpoint, tls.certificate);
        const key = await installation(server.instance);
        const challenge = JSON.parse((await post("challenge", key.challenge)).text);
        const session = JSON.parse((await post("session", await key.sign(challenge.nonce))).text);
        const headers = { authorization: `Bearer ${session.token}` };
        const handle = await linkedDemo(
          database,
          tabOrigin,
          createRequestAdapter({
            endpoint: server.endpoint,
            certificate: tls.certificate,
            adapterKey,
            instance: server.instance,
            application: profile.application,
            workspace: profile.workspace,
            requestOrigin: tabOrigin,
          }),
        );
        const get = (url: string) => handle(new Request(tabOrigin + url), incoming(url));
        const page = await get("/tasks");
        expect(page.headers.get("content-security-policy")).not.toContain("google");
        const html = await page.text();
        expect(html).toContain("/demo-links.js");
        const entry = html.indexOf("/assets/index-");
        expect(entry).toBeGreaterThan(html.indexOf("/demo-links.js"));
        expect(html).not.toContain("googletagmanager");
        expect(await (await get("/demo-links.js")).text()).toContain(
          "requestLinks = installRequestLinks()",
        );
        const regular = await createDemoApplication(database).app.request(`${tabOrigin}/tasks`);
        const normal = await regular.text();
        expect(normal).toContain("googletagmanager");
        expect(normal).not.toContain("/demo-links.js");
        const path = "/rpc/dashboard/enqueueTest";
        const mutation = new Request(tabOrigin + path, { method: "POST" });
        expect(
          (await handle(mutation, incoming(path, randomUUID(), "https://other.localhost"))).status,
        ).toBe(403);
        expect(
          (await handle(mutation, incoming(path, randomUUID(), tabOrigin, "foreign.test"))).status,
        ).toBe(403);
        const requestIds: string[] = [];
        async function enqueue(kind: "idempotent" | "success") {
          const reply = await post("requests", { tabOrigin, requestOrigin: tabOrigin }, headers);
          const { requestId } = JSON.parse(reply.text);
          requestIds.push(requestId);
          const rpc = createORPCClient<RouterClient<DashboardRouter>>(
            new RPCLink({
              url: `${tabOrigin}/rpc`,
              async fetch(request) {
                expect(new URL(request.url).pathname).toBe(path);
                request.headers.set("origin", tabOrigin);
                return handle(request, incoming(path, requestId));
              },
            }),
          );
          return rpc.dashboard.enqueueTest({
            kind,
            priority: 0,
            audit: { actor: "local-demo", reason: "Test a demo request", requestId: randomUUID() },
          });
        }
        const first = await enqueue("idempotent");
        const replay = await enqueue("idempotent");
        expect(first.outcome).toBe("accepted");
        expect(replay).toMatchObject({ taskId: first.taskId, outcome: "replayed" });
        await pool.query(
          "ALTER TABLE public.workhorse_demo_audit ADD CONSTRAINT reject_test CHECK (false) NOT VALID",
        );
        await expect(enqueue("success")).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
        await expect
          .poll(
            async () =>
              JSON.parse((await post("links", { tabOrigin, requestIds }, headers)).text).requests,
          )
          .toMatchObject([
            { state: "reported", matches: [first] },
            { state: "reported", matches: [replay] },
            { state: "pending", matches: [] },
          ]);
      } finally {
        await server.close();
      }
    });
    expect(existsSync(directory)).toBe(false);
  },
  60000,
);

it.skipIf(noServer)(
  "stops PostgreSQL and removes its directory on a terminal hangup",
  () => {
    const probe = `
      import { once } from "node:events";
      import { withDemoDatabase } from "./typescript/demo/devtools/database.ts";
      import { shutdownSignal } from "./typescript/demo/devtools/shutdown.ts";
      const signal = shutdownSignal();
      await withDemoDatabase(async (_pool, profile) => {
        const received = once(process, "SIGHUP");
        process.kill(process.pid, "SIGHUP");
        await received;
        if (!signal.aborted) throw new Error("Hangup did not initiate cleanup");
        process.stdout.write(profile.host);
      });
    `;
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--conditions=workhorse-source", "--input-type=module", "-e", probe],
      {
        encoding: "utf8",
        timeout: 45000,
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^\/tmp\/workhorse-devtools-/);
    expect(existsSync(result.stdout)).toBe(false);
  },
  60000,
);

it.skipIf(noServer)(
  "removes the private cluster when setup fails",
  async () => {
    let directory = "";
    await expect(
      withDemoDatabase(async (_pool, profile) => {
        directory = profile.host;
        throw new Error("setup failed");
      }),
    ).rejects.toThrow("setup failed");
    expect(existsSync(directory)).toBe(false);
  },
  60000,
);
