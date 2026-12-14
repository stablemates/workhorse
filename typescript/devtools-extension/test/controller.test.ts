import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createController, type PanelView } from "../src/controller.js";

const address = "https://127.0.0.1:4321";
const extensionOrigin = `chrome-extension://${"a".repeat(32)}`;
const tabOrigin = "http://shop.localhost:3000";
const timestamp = "2026-12-14T01:02:03.000000Z";
const row = {
  id: crypto.randomUUID(),
  type: "send_receipt",
  queue: "orders",
  state: "ready",
  attempt: 1,
  createdAt: timestamp,
  updatedAt: timestamp,
  finishedAt: null,
  recordClaims: false,
  recordAttempts: false,
  queueTier: "full",
};

async function setup() {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const scope = {
    application: "shop",
    instance: crypto.randomUUID(),
    extensionOrigin,
    origins: [tabOrigin],
    workspace: "local",
    queues: ["orders"],
    disclosure: "metadata",
    streaming: true,
  };
  const origin = vi.fn<() => Promise<string>>(async () => tabOrigin);
  const request = vi.fn<(access: chrome.permissions.Permissions) => Promise<boolean>>(
    async () => true,
  );
  vi.stubGlobal("chrome", { permissions: { request } });
  vi.stubGlobal("location", { origin: extensionOrigin });
  const grants: string[] = [];
  const live = new Map<string, string>();
  const beforeReply = vi.fn<() => Promise<void>>(async () => undefined);
  const grantId = crypto.randomUUID();
  const calls: string[] = [];
  const proofs: boolean[] = [];
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const snapshot = vi.fn<() => Promise<Response>>(async () =>
    Response.json({ tasks: [row], next: null }),
  );
  const fetch = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(
    async (url, options) => {
      const route = url.slice(`${address}/devtools/v1/`.length);
      calls.push(route);
      const body = JSON.parse(String(options.body));
      if (route === "capabilities") return Response.json(scope);
      if (route === "challenge") return Response.json({ code: "123456", nonce });
      if (route === "session") {
        const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString(
          "base64url",
        );
        const message = JSON.stringify([
          "devtools/v1",
          scope.instance,
          extensionOrigin,
          tabOrigin,
          publicKey,
          grants.length ? grantId : null,
          nonce,
        ]);
        proofs.push(
          await crypto.subtle.verify(
            { name: "ECDSA", hash: "SHA-256" },
            key.publicKey,
            Buffer.from(body.signature, "base64url"),
            Buffer.from(message),
          ),
        );
        const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
        grants.push(token);
        live.set(grantId, `Bearer ${token}`);
        await beforeReply();
        return Response.json({
          token,
          grantId,
          instance: scope.instance,
          expiresAt: Date.now() + 300_000,
        });
      }
      if (route === "snapshot") return snapshot();
      if (route === "disconnect") {
        if (new Headers(options.headers).get("Authorization") !== live.get(grantId))
          return new Response(null, { status: 403 });
        live.delete(grantId);
        return new Response(null, { status: 204 });
      }
      throw new Error();
    },
  );
  vi.stubGlobal("fetch", fetch);
  const panel = createController(origin, async () => key);
  const updates: PanelView[] = [];
  panel.attach((state) => updates.push(state));
  async function connect() {
    await panel.review(address);
    await panel.connect();
  }
  return {
    panel,
    updates,
    scope,
    origin,
    calls,
    proofs,
    fetch,
    grants,
    live,
    beforeReply,
    request,
    connect,
    snapshot,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Workhorse panel", () => {
  it("builds only a DevTools page with optional HTTPS loopback access", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../dist/chrome-mv3/manifest.json", import.meta.url), "utf8"),
    );
    expect(manifest).toMatchObject({
      manifest_version: 3,
      devtools_page: "devtools.html",
      optional_host_permissions: ["https://127.0.0.1/*"],
    });
    for (const field of [
      "permissions",
      "host_permissions",
      "content_scripts",
      "background",
      "externally_connectable",
      "web_accessible_resources",
    ])
      expect(manifest).not.toHaveProperty(field);
  });

  it.each([
    "http://127.0.0.1:42",
    "https://example.com",
    "https://localhost",
    "https://127.0.0.1:0",
    "https://127.1",
    "https://user@127.0.0.1",
    `${address}/path`,
    `${address}?key`,
    `${address}#value`,
  ])("rejects %s before asking for host access", async (value) => {
    const { panel, request, fetch } = await setup();
    await panel.review(value);
    expect(request).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not contact the server after permission denial or a nonlocal tab origin", async () => {
    const { panel, request, fetch, origin } = await setup();
    request.mockResolvedValueOnce(false);
    await panel.review(address);
    origin.mockResolvedValueOnce("https://example.com");
    await panel.review(address);
    expect(request).toHaveBeenCalledWith({ origins: ["https://127.0.0.1/*"] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("separates scope review, proof, and reads and keeps credentials out of the panel", async () => {
    vi.useFakeTimers();
    const { panel, updates, scope, calls, grants, fetch, proofs } = await setup();
    await panel.review(address);
    expect(updates.at(-1)).toMatchObject({ phase: "review", scope, tabOrigin });
    expect(calls).toEqual(["capabilities"]);
    await panel.connect();
    expect(updates).toContainEqual(expect.objectContaining({ phase: "pairing", code: "123456" }));
    expect(calls).toEqual(["capabilities", "capabilities", "challenge", "session"]);
    await panel.read();
    expect(updates.at(-1)).toMatchObject({ phase: "connected", snapshot: { tasks: [row] } });
    vi.advanceTimersByTime(300_000);
    expect(updates.at(-1)).not.toHaveProperty("snapshot");
    await panel.read();
    expect(proofs).toEqual([true, true]);
    expect(updates.filter((state) => "code" in state)).toHaveLength(1);
    expect(fetch.mock.lastCall![1].headers).toMatchObject({ Authorization: `Bearer ${grants[1]}` });
    for (const [url, options] of fetch.mock.calls) {
      expect(url.startsWith(`${address}/devtools/v1/`)).toBe(true);
      expect(options).toMatchObject({
        method: "POST",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
      for (const token of grants)
        expect(JSON.stringify([url, options.body, updates])).not.toContain(token);
    }
    panel.disconnect();
    expect(updates.at(-1)).toEqual({ phase: "idle" });
    await vi.waitFor(() => expect(calls.at(-1)).toBe("disconnect"));
  });

  it.each([
    { instance: crypto.randomUUID() },
    { queues: ["billing"] },
    { workspace: "another" },
    { origins: ["http://localhost"] },
    { extensionOrigin: "chrome-extension://other" },
    { disclosure: "values" },
  ])("does not send proof after a change to %o", async (change) => {
    const { panel, scope, calls, updates } = await setup();
    await panel.review(address);
    Object.assign(scope, change);
    await panel.connect();
    expect(updates.at(-1)?.phase).toBe("idle");
    expect(calls).toEqual(["capabilities", "capabilities"]);
  });

  it("does not send a bearer token to a new instance at the same endpoint", async () => {
    const { panel, scope, connect, calls, updates } = await setup();
    await connect();
    scope.instance = crypto.randomUUID();
    await panel.read();
    expect(updates.at(-1)?.phase).toBe("idle");
    expect(calls).not.toContain("snapshot");
    expect(calls).not.toContain("disconnect");
  });

  it.each([
    () => Response.json({ tasks: [{ ...row, payload: "private" }], next: null }),
    () => Response.json({ tasks: [{ ...row, queue: "another" }], next: null }),
    () => Response.json({ tasks: [row], next: null }, { status: 403 }),
    () => Response.json({ tasks: [row], next: null }, { status: 302 }),
    () =>
      new Response(" ".repeat(2_097_152) + JSON.stringify({ tasks: [row], next: null }), {
        headers: { "content-type": "application/json" },
      }),
  ])("clears the panel on invalid, unauthorized, or oversized reads", async (response) => {
    const { panel, connect, snapshot, updates } = await setup();
    await connect();
    snapshot.mockResolvedValueOnce(response());
    await panel.read();
    expect(updates.at(-1)?.phase).toBe("idle");
    expect(JSON.stringify(updates)).not.toContain(row.id);
  });

  it.each(["disconnect", "navigate"] as const)("revokes an idle grant on %s", async (action) => {
    vi.useFakeTimers();
    const { panel, connect, proofs, live, calls, updates } = await setup();
    await connect();
    await panel.read();
    vi.advanceTimersByTime(301_000);
    panel[action]("https://other.localhost/");
    await vi.waitFor(() => expect(live.size).toBe(0));
    expect(proofs).toEqual([true, true]);
    expect(calls.slice(-3)).toEqual(["challenge", "session", "disconnect"]);
    expect(updates.at(-1)?.phase).toBe("idle");
  });

  it("revokes the grant when navigation interrupts a renewal after the server rotated the token", async () => {
    vi.useFakeTimers();
    const { panel, connect, beforeReply, live, calls, updates, proofs } = await setup();
    await connect();
    vi.advanceTimersByTime(301_000);
    let finish!: () => void;
    beforeReply.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const read = panel.read();
    await vi.waitFor(() => expect(beforeReply).toHaveBeenCalledTimes(2));
    panel.navigate("https://other.localhost/");
    finish();
    await read;
    await vi.waitFor(() => expect(live.size).toBe(0));
    expect(proofs).toEqual([true, true, true]);
    expect(calls).not.toContain("snapshot");
    expect(updates.at(-1)?.phase).toBe("idle");
  });

  it("clears tasks but keeps an idle approval on a same-origin reload", async () => {
    const { panel, connect, updates, calls } = await setup();
    await connect();
    await panel.read();
    panel.navigate(`${tabOrigin}/orders`);
    expect(updates.at(-1)?.phase).toBe("connected");
    expect(updates.at(-1)).not.toHaveProperty("snapshot");
    await panel.read();
    expect(calls.filter((route) => route === "session")).toHaveLength(1);
    expect(updates.at(-1)).toMatchObject({ snapshot: { tasks: [row] } });
    panel.navigate(`blob:${tabOrigin}/${crypto.randomUUID()}`);
    expect(updates.at(-1)?.phase).toBe("idle");
  });

  it("ignores a late read after navigation even if the fetch returns", async () => {
    const { panel, connect, snapshot, updates, fetch } = await setup();
    await connect();
    let finish!: (response: Response) => void;
    snapshot.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const read = panel.read();
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledOnce());
    const signal = fetch.mock.lastCall![1].signal;
    panel.navigate(`${tabOrigin}/orders`);
    expect(signal?.aborted).toBe(true);
    finish(Response.json({ tasks: [row], next: null }));
    await read;
    expect(updates.at(-1)?.phase).toBe("idle");
    expect(JSON.stringify(updates)).not.toContain(row.id);
  });
});
