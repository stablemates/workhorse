import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Queryable } from "@stablemates/workhorse";
import { afterEach, describe, expect, it } from "vitest";
import { startDashboardServer } from "../src/server/standalone.js";
import { PROTOCOL_VERSION, WORKHORSE_SCHEMA_VERSION } from "@stablemates/workhorse";

const database = {
  query: async () => ({
    rows: [
      { kind: "protocol", version: PROTOCOL_VERSION },
      { kind: "schema", version: WORKHORSE_SCHEMA_VERSION },
    ],
  }),
} as Queryable;
const scratchRoots: string[] = [];
const dashboardBrowserTest = existsSync(path.resolve(import.meta.dirname, "../dist/app/index.html"))
  ? it
  : it.skip;
const dashboardBrowserTestName =
  "allows the unauthenticated development bypass on a Unix socket (requires the built dashboard browser bundle)";

afterEach(async () => {
  await Promise.all(
    scratchRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("standalone dashboard listener security", () => {
  it("refuses an unauthenticated listener on a remotely reachable interface", async () => {
    await expect(
      startDashboardServer(database, {
        hostname: "0.0.0.0",
        port: 3000,
        allowMutations: false,
        actor: "test",
      }),
    ).rejects.toThrow(/unauthenticated.*loopback|loopback.*unauthenticated/i);
    await expect(
      startDashboardServer(database, {
        hostname: "127.0.0.1",
        port: 3000,
        publicOrigin: "https://dashboard.example",
        allowMutations: false,
        actor: "test",
      }),
    ).rejects.toThrow(/unauthenticated.*remote public origin/i);
  });

  dashboardBrowserTest(dashboardBrowserTestName, async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "workhorse-dashboard-socket-"));
    scratchRoots.push(scratch);
    const socketPath = path.join(scratch, "dashboard.sock");
    const running = await startDashboardServer(database, {
      hostname: "127.0.0.1",
      port: 3000,
      socketPath,
      allowMutations: false,
      actor: "test",
    });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const request = httpRequest({ socketPath, path: "/login" }, (response) => {
          response.resume();
          response.once("end", () => resolve(response.statusCode ?? 0));
        });
        request.once("error", reject);
        request.end();
      });
      // oxlint-disable-next-line vitest/no-standalone-expect -- the assertion is inside this test's server lifecycle.
      expect(status).toBe(200);
    } finally {
      await running.close();
    }
  });

  it("states one browser policy on every response, including a miss it does not serve", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "workhorse-dashboard-headers-"));
    scratchRoots.push(scratch);
    const socketPath = path.join(scratch, "dashboard.sock");
    const running = await startDashboardServer(database, {
      hostname: "127.0.0.1",
      port: 3000,
      socketPath,
      allowMutations: false,
      actor: "test",
    });
    try {
      // An asset the bundle does not contain reaches the listener's own fallback, so the assertion
      // does not need the built browser bundle to observe the headers.
      const headers = await new Promise<NodeJS.Dict<string | string[]>>((resolve, reject) => {
        const missing = httpRequest({ socketPath, path: "/assets/absent.js" }, (response) => {
          response.resume();
          response.once("end", () => resolve(response.headers));
        });
        missing.once("error", reject);
        missing.end();
      });

      expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(headers["content-security-policy"]).toContain("default-src 'self'");
      expect(headers["content-security-policy"]).not.toContain("http:");
      expect(headers["content-security-policy"]).toContain("script-src 'self'; ");
      expect(headers["content-security-policy"]).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["x-robots-tag"]).toContain("noindex");
    } finally {
      await running.close();
    }
  });

  dashboardBrowserTest(
    "sends each page a policy whose nonce is on every inline script of the page (requires the built dashboard browser bundle)",
    async () => {
      const running = await startDashboardServer(database, {
        hostname: "127.0.0.1",
        port: 0,
        allowMutations: false,
        actor: "test",
      });
      try {
        const response = await fetch(`${running.url}/tasks`);
        const html = await response.text();
        const policy = response.headers.get("content-security-policy") ?? "";
        const nonce = /script-src 'self' 'nonce-([A-Za-z0-9+/]+={0,2})';/.exec(policy)?.[1];
        const inline = [...html.matchAll(/<script\b[^>]*>/gi)]
          .map(([tag]) => tag)
          .filter((tag) => !/\ssrc\s*=/i.test(tag));

        // oxlint-disable-next-line vitest/no-standalone-expect -- the assertion is inside this test's server lifecycle.
        expect(response.status).toBe(200);
        // oxlint-disable-next-line vitest/no-standalone-expect -- the assertion is inside this test's server lifecycle.
        expect(nonce).toBeDefined();
        // oxlint-disable-next-line vitest/no-standalone-expect -- the assertion is inside this test's server lifecycle.
        expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
        // oxlint-disable-next-line vitest/no-standalone-expect -- the assertion is inside this test's server lifecycle.
        expect(policy).toContain("form-action 'self'");
        // oxlint-disable-next-line vitest/no-standalone-expect -- the assertion is inside this test's server lifecycle.
        expect(inline).toEqual([`<script nonce="${nonce}">`, `<script nonce="${nonce}">`]);
      } finally {
        await running.close();
      }
    },
  );

  it("answers 421 on a loopback listener to a host that is not its own address", async () => {
    const running = await startDashboardServer(database, {
      hostname: "127.0.0.1",
      port: 0,
      allowMutations: false,
      actor: "test",
    });
    try {
      const port = new URL(running.url).port;
      const statusFor = (host: string) =>
        new Promise<number>((resolve, reject) => {
          const request = httpRequest(
            { hostname: "127.0.0.1", port, path: "/assets/absent.js", headers: { host } },
            (response) => {
              response.resume();
              response.once("end", () => resolve(response.statusCode ?? 0));
            },
          );
          request.once("error", reject);
          request.end();
        });

      expect(await statusFor(`rebound.example:${port}`)).toBe(421);
      expect(await statusFor("127.0.0.1")).toBe(421);
      expect(await statusFor(`127.0.0.1:${port}`)).not.toBe(421);
      expect(await statusFor(`localhost:${port}`)).not.toBe(421);
    } finally {
      await running.close();
    }
  });

  it("serves any host on a Unix socket, whose address has no host name", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "workhorse-dashboard-host-"));
    scratchRoots.push(scratch);
    const socketPath = path.join(scratch, "dashboard.sock");
    const running = await startDashboardServer(database, {
      hostname: "127.0.0.1",
      port: 3000,
      socketPath,
      allowMutations: false,
      actor: "test",
    });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          { socketPath, path: "/assets/absent.js", headers: { host: "proxy.example" } },
          (response) => {
            response.resume();
            response.once("end", () => resolve(response.statusCode ?? 0));
          },
        );
        request.once("error", reject);
        request.end();
      });
      expect(status).not.toBe(421);
    } finally {
      await running.close();
    }
  });

  it("requires an HTTPS public origin for an authenticated remote listener", async () => {
    const authentication = {
      username: "operator",
      passwordHash:
        "scrypt-v1$d29ya2hvcnNlLWF1dGgtc2FsdA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    };
    await expect(
      startDashboardServer(database, {
        hostname: "0.0.0.0",
        port: 3000,
        allowMutations: false,
        actor: "test",
        authentication,
      }),
    ).rejects.toThrow(/public origin/i);
    await expect(
      startDashboardServer(database, {
        hostname: "0.0.0.0",
        port: 3000,
        allowMutations: false,
        actor: "test",
        authentication,
        publicOrigin: "http://dashboard.example",
      }),
    ).rejects.toThrow(/HTTPS public origin/i);
    await expect(
      startDashboardServer(database, {
        hostname: "0.0.0.0",
        port: 3000,
        allowMutations: false,
        actor: "test",
        authentication,
        publicOrigin: "http://127.0.0.1",
      }),
    ).rejects.toThrow(/HTTPS public origin/i);
  });

  it("answers 500 when the middleware rejects a malformed request target", async () => {
    const running = await startDashboardServer(database, {
      hostname: "127.0.0.1",
      port: 0,
      allowMutations: false,
      actor: "test",
    });
    try {
      const port = Number(new URL(running.url).port);
      const status = await new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: "//a//attacker.example/login",
            headers: { host: `127.0.0.1:${port}` },
          },
          (response) => {
            response.resume();
            response.once("end", () => resolve(response.statusCode ?? 0));
          },
        );
        request.once("error", reject);
        request.end();
      });
      expect(status).toBe(500);
    } finally {
      await running.close();
    }
  });
});
