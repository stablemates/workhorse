import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequestAdapter } from "../src/adapter.js";
import { localTLS, tabOrigin } from "./client.js";

const tls = localTLS();
const settings = {
  endpoint: "https://127.0.0.1:4112",
  certificate: tls.certificate,
  adapterKey: randomBytes(32).toString("base64url"),
  instance: randomUUID(),
  application: "orders",
  workspace: "local",
  requestOrigin: tabOrigin,
};

function incoming(...ids: string[]) {
  return { headersDistinct: { "x-workhorse-request-id": ids } };
}

async function receiver(status = 204, identity = tls) {
  const reports: unknown[] = [];
  const server = createServer(
    { key: identity.privateKey, cert: identity.certificate },
    async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const headers = request.headers;
      reports.push({
        path: request.url,
        method: request.method,
        authenticated: headers.authorization === `Workhorse-Adapter ${settings.adapterKey}`,
        origin: headers.origin,
        type: headers["content-type"],
        sized: Number(headers["content-length"]) === body.length && body.length <= 4096,
        data: JSON.parse(body.toString("utf8")),
      });
      if (!status) return;
      response.writeHead(status, { location: "/redirect" }).end();
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  const config = {
    ...settings,
    certificate: identity.certificate,
    endpoint: `https://127.0.0.1:${address.port}`,
  };
  return {
    config,
    reports,
    adapter: createRequestAdapter(config),
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("DevTools request adapter", () => {
  it("drops a ninth report without queueing it and releases slots after replies", async () => {
    await using local = await receiver();
    const begin = () => local.adapter.forRequest(incoming(randomUUID()));
    const pending = Array.from({ length: 8 }, () => begin().committed([]));
    const dropped = begin();
    expect(await dropped.committed([])).toBe(false);
    expect(await Promise.all(pending)).toEqual(Array(8).fill(true));
    expect(await dropped.committed([])).toBe(false);
    expect(await begin().committed([], true)).toBe(true);
    expect(local.reports).toHaveLength(9);
    expect(local.reports.at(-1)).toMatchObject({ data: { limited: true } });
  });

  it("sends only ordered enqueue facts once and omits application fields", async () => {
    await using local = await receiver();
    const requestId = randomUUID();
    const trace = local.adapter.forRequest(incoming(requestId.toUpperCase()));
    const results = (
      ["accepted", "replayed", "coalesced", "replaced", "non_replaceable"] as const
    ).map((outcome) => ({
      taskId: randomUUID(),
      outcome,
      reason: "not_pending",
      payload: "prohibited",
    }));
    const first = trace.committed(results);
    expect(await trace.committed(results)).toBe(false);
    expect(await first).toBe(true);
    expect(local.reports).toEqual([
      {
        method: "POST",
        path: "/devtools/v1/evidence",
        authenticated: true,
        type: "application/json",
        sized: true,
        origin: undefined,
        data: {
          instance: settings.instance,
          application: settings.application,
          workspace: settings.workspace,
          requestOrigin: tabOrigin,
          requestId,
          committed: true,
          limited: false,
          results: results.map(({ taskId, outcome }, ordinal) => ({ taskId, outcome, ordinal })),
        },
      },
    ]);
  });

  it("reports empty commits and marks truncated batches without reading excess entries", async () => {
    await using local = await receiver();
    const start = () => local.adapter.forRequest(incoming(randomUUID()));
    expect(await start().committed([])).toBe(true);
    const results = Array.from({ length: 17 }, () => ({
      taskId: randomUUID(),
      outcome: "accepted" as const,
    }));
    Object.defineProperty(results, 16, {
      get() {
        throw new Error();
      },
    });
    expect(await start().committed(results)).toBe(true);
    expect(local.reports).toMatchObject([
      { data: { limited: false, results: [] } },
      {
        data: {
          limited: true,
          results: results
            .slice(0, 16)
            .map(({ taskId, outcome }, ordinal) => ({ taskId, outcome, ordinal })),
        },
      },
    ]);
  });

  it("trims results to the byte limit even when names need JSON escapes", async () => {
    await using local = await receiver();
    const name = "\u0001".repeat(256);
    const adapter = createRequestAdapter({ ...local.config, application: name, workspace: name });
    const results = Array.from({ length: 16 }, () => ({
      taskId: randomUUID(),
      outcome: "replayed" as const,
    }));
    expect(await adapter.forRequest(incoming(randomUUID())).committed(results)).toBe(true);
    expect(local.reports).toMatchObject([
      {
        sized: true,
        data: { limited: true, results: expect.arrayContaining([{ ordinal: 0, ...results[0] }]) },
      },
    ]);
  });

  it("drops ambiguous, invalid, expired and discarded reports", async () => {
    await using local = await receiver();
    const start = (...ids: string[]) => local.adapter.forRequest(incoming(...ids));
    const id = randomUUID();
    for (const trace of [start(), start(id, id), start(`${id}, ${id}`), start("invalid")]) {
      expect(await trace.committed([])).toBe(false);
    }
    const rolledBack = start(id);
    rolledBack.discard();
    expect(await rolledBack.committed([])).toBe(false);
    expect(await start(id).committed([{ taskId: "invalid", outcome: "replayed" }])).toBe(false);
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const late = start(id);
    vi.advanceTimersByTime(60_000);
    expect(await late.committed([])).toBe(false);
    expect(local.reports).toEqual([]);
  });

  it.each([
    "http://127.0.0.1",
    "https://127.0.0.1:0",
    "https://localhost:443",
    "https://127.0.0.1/path",
    "https://127.0.0.1@other.localhost",
    "https://127.0.0.1?private",
  ])("rejects endpoint %s before connecting", (endpoint) => {
    expect(() => createRequestAdapter({ ...settings, endpoint })).toThrow(
      "Invalid DevTools adapter settings",
    );
  });

  it("accepts an exact leaf signed by a local authority, not the authority alone", async () => {
    const directory = mkdtempSync(join(tmpdir(), "devtools-tls-"));
    const issuer = join(directory, "issuer.pem");
    writeFileSync(issuer, tls.certificate + tls.privateKey, { mode: 0o600 });
    try {
      await using local = await receiver(204, localTLS(issuer));
      expect(await local.adapter.forRequest(incoming(randomUUID())).committed([])).toBe(true);
      const other = createRequestAdapter({ ...local.config, certificate: tls.certificate });
      expect(await other.forRequest(incoming(randomUUID())).committed([])).toBe(false);
      expect(local.reports).toHaveLength(1);
    } finally {
      unlinkSync(issuer);
      rmdirSync(directory);
    }
  });

  it("rejects bad settings without exposing the configuration", () => {
    for (const override of [
      { certificate: "invalid" },
      { adapterKey: "invalid" },
      { requestOrigin: "https://example.org" },
      { instance: "invalid" },
    ]) {
      expect(() => createRequestAdapter({ ...settings, ...override })).toThrow(
        /^Invalid DevTools adapter settings$/,
      );
    }
  });

  it("does not send a report to a different certificate for the same IP", async () => {
    await using local = await receiver();
    const adapter = createRequestAdapter({ ...local.config, certificate: localTLS().certificate });
    expect(await adapter.forRequest(incoming(randomUUID())).committed([])).toBe(false);
    expect(local.reports).toEqual([]);
  });

  it.each([307, 403, 0])("does not retry, redirect or throw on response %i", async (status) => {
    await using local = await receiver(status);
    const trace = local.adapter.forRequest(incoming(randomUUID()));
    expect(await trace.committed([])).toBe(false);
    expect(await trace.committed([])).toBe(false);
    expect(local.reports).toHaveLength(1);
  });
});
