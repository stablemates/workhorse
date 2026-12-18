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
const attempt = {
  attempt: 1,
  outcome: "retry",
  startedAt: timestamp,
  claimedAt: timestamp,
  finishedAt: timestamp,
};
const history = { taskId: row.id, readAt: timestamp, attempts: [attempt], truncated: false };
const retry = {
  type: "retry_scheduled",
  attempt: 1,
  occurredAt: timestamp,
  retry: { delayMs: 0, source: "override" },
};
const lifecycle = { taskId: row.id, readAt: timestamp, events: [retry], truncated: false };

async function setup(requestLinks = false) {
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
    ...(requestLinks ? { requestLinks } : {}),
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
  const attempts = vi.fn<(options: RequestInit) => Promise<Response>>(async () =>
    Response.json(history),
  );
  const taskEvents = vi.fn<(options: RequestInit) => Promise<Response>>(async () =>
    Response.json(lifecycle),
  );
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const events = vi.fn<(options: RequestInit) => Response>((options) => {
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        streams.push(stream);
        options.signal?.addEventListener("abort", () => stream.error(new Error()), { once: true });
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  });
  const issue = vi.fn<() => Promise<Response>>(async () =>
    Response.json({ requestId: crypto.randomUUID() }),
  );
  const links = vi.fn<(ids: string[]) => Promise<Response>>(async (requestIds: string[]) =>
    Response.json({
      requests: requestIds.map((requestId) => ({
        requestId,
        state: "reported",
        matches: [{ taskId: row.id, outcome: "replayed" }],
      })),
    }),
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
      if (
        route === "requests" ||
        route === "links" ||
        route === "forget" ||
        route === `tasks/${row.id}/attempts` ||
        route === `tasks/${row.id}/events`
      ) {
        if (
          new Headers(options.headers).get("Authorization") !== live.get(grantId) ||
          body.tabOrigin !== tabOrigin
        )
          return new Response(null, { status: 403 });
        if (route === `tasks/${row.id}/attempts`) return attempts(options);
        if (route === `tasks/${row.id}/events`) return taskEvents(options);
        if (route === "requests" && body.requestOrigin === tabOrigin) return issue();
        if (route === "links") return links(body.requestIds);
        if (route === "forget") return new Response(null, { status: 204 });
      }
      if (route === "events") {
        if (new Headers(options.headers).get("Authorization") !== live.get(grantId))
          return new Response(null, { status: 403 });
        return events(options);
      }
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
    attempts,
    taskEvents,
    streams,
    events,
    issue,
    links,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function frame(epoch: string, kind: string, data: object = {}) {
  const value = { kind, epoch, sequence: 0, ...data };
  return `event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`;
}

function ready(epoch: string, sequence?: number) {
  return frame(epoch, "ready", {
    mode: sequence === undefined ? "snapshot" : "resume",
    sequence: sequence ?? 0,
    intervalMs: 1000,
    coverage: "sampled",
  });
}

async function recording(requestLinks = false) {
  const test = await setup(requestLinks);
  const { connect, panel, streams, events, updates } = test;
  await connect();
  expect(events).not.toHaveBeenCalled();
  panel.start();
  await vi.waitFor(() => expect(streams).toHaveLength(1));
  const epoch = crypto.randomUUID();
  function send(text: string) {
    streams.at(-1)!.enqueue(new TextEncoder().encode(text));
  }
  async function live() {
    const bytes = new TextEncoder().encode(
      ready(epoch) + frame(epoch, "snapshot", { tasks: [row] }) + ": heartbeat\n\n",
    );
    for (const byte of bytes) streams[0]!.enqueue(Uint8Array.of(byte));
    await vi.waitFor(() =>
      expect(updates.at(-1)).toMatchObject({
        recording: { status: "live" },
        snapshot: { tasks: [row] },
      }),
    );
  }
  return { ...test, epoch, liveStream: live, send };
}

const tick = () => vi.advanceTimersByTimeAsync(1000);

async function linking(legacy = false) {
  vi.useFakeTimers();
  const test = await recording(true);
  const documentId = crypto.randomUUID();
  const pool: string[] = [];
  const consumed: string[] = [];
  const actions: unknown[] = [];
  const captures = new Set<string>();
  const evaluate = vi.fn<(expression: string, reply: (value: unknown) => void) => void>(
    (expression, reply) => {
      expect(expression).toContain(`window.location.origin === "${tabOrigin}"`);
      const [target, ids, capture] = JSON.parse(expression.split("?.(...")[1]!.split(") ??")[0]!);
      if (!target) return reply(documentId);
      expect(target).toBe(documentId);
      if (ids === null) {
        pool.length = 0;
        return reply(null);
      }
      pool.push(...ids);
      const batch = { capacity: 4 - pool.length, consumed: consumed.splice(0), limited: false };
      if (capture) captures.add(capture);
      reply(capture && !legacy ? { ...batch, capture, actions: actions.splice(0) } : batch);
    },
  );
  Object.assign(chrome, { devtools: { inspectedWindow: { eval: evaluate } } });
  await test.liveStream();
  expect(evaluate).not.toHaveBeenCalled();
  expect(test.issue).not.toHaveBeenCalled();
  return { ...test, pool, consumed, evaluate, actions, captures };
}

describe("request links", () => {
  it("exports distinct tasks for an app action and the text filter without exporting links", async () => {
    const { panel, links, pool, consumed, actions, updates, send, epoch, calls } = await linking();
    const other = { ...row, id: crypto.randomUUID(), type: "ship" };
    const unrelated = { ...row, id: crypto.randomUUID(), type: "archive" };
    send(frame(epoch, "upsert", { sequence: 1, task: other }));
    send(frame(epoch, "upsert", { sequence: 2, task: unrelated }));
    panel.link(true);
    await vi.waitFor(() => expect(pool).toHaveLength(4));
    consumed.push(...pool.splice(0));
    const click = { type: "click", action: 1, request: 1 };
    actions.push(
      click,
      { ...click, request: 2 },
      { ...click, type: "submit" },
      { ...click, action: 4 },
    );
    const matches = [[row], [row, other], [unrelated], [other]];
    links.mockImplementationOnce(async (ids) =>
      Response.json({
        requests: ids.map((requestId, index) => ({
          requestId,
          state: index === 3 ? "limited" : "reported",
          matches: matches[index]!.map(({ id }) => ({ taskId: id, outcome: "replayed" })),
        })),
      }),
    );
    await tick();
    const before = calls.length;
    panel.filterAction("click 1");
    expect(updates.at(-1)).toMatchObject({ recording: { links: { thisTab: false } } });
    panel.thisTab(true);
    panel.filterAction("click 1");
    panel.filterAction("click 99");
    expect(calls).toHaveLength(before);
    await tick();
    panel.pause();
    expect(updates.at(-1)).toMatchObject({
      recording: { links: { status: "stopped", actionFilter: "click 1" } },
    });
    const saved = vi.fn<(json: string) => void>();
    const exported = async (filter = "") => {
      saved.mockClear();
      const writing = panel.exportRows(filter, saved);
      panel.filterAction("");
      panel.thisTab(false);
      await writing;
      const data = saved.mock.calls[0]![0];
      expect(data).not.toMatch(/action|click|submit|requestId|replayed/i);
      return JSON.parse(data).tasks;
    };
    expect(await exported()).toEqual([other, row]);
    expect(await exported("RECEIPT")).toEqual([row]);
    panel.filterAction("Unknown action");
    expect(await exported()).toEqual([other]);
    panel.filterAction("submit 1");
    expect(await exported()).toEqual([unrelated]);
    panel.filterAction("");
    expect(await exported()).toEqual([unrelated, other, row]);
    panel.filterAction("submit 1");
    panel.thisTab(false);
    expect(updates.at(-1)).toMatchObject({
      recording: { links: { thisTab: false, actionFilter: undefined } },
    });
    expect(await exported()).toEqual([unrelated, other, row]);
    panel.disconnect();
  });

  it("keeps an empty selection when a match disappears and drops it with the links", async () => {
    const { panel, pool, actions, consumed, updates, send, epoch } = await linking();
    panel.link(true);
    await vi.waitFor(() => expect(pool).toHaveLength(4));
    const other = { ...row, id: crypto.randomUUID() };
    send(frame(epoch, "upsert", { sequence: 1, task: other }));
    consumed.push(pool.shift()!);
    actions.push({ type: "click", action: 1, request: 1 });
    await tick();
    panel.thisTab(true);
    panel.filterAction("click 1");
    send(frame(epoch, "remove", { sequence: 2, id: row.id }));
    await tick();
    expect(updates.at(-1)).toMatchObject({
      snapshot: { tasks: [other] },
      recording: { links: { actionFilter: "click 1" } },
    });
    panel.pause();
    const saved = vi.fn<(json: string) => void>();
    await panel.exportRows("", saved);
    expect(saved).not.toHaveBeenCalled();
    panel.start();
    expect(updates.at(-1)).toMatchObject({ recording: { links: { actionFilter: "click 1" } } });
    const next = crypto.randomUUID();
    await tick();
    send(ready(next) + frame(next, "snapshot", { tasks: [row] }));
    await tick();
    expect(updates.at(-1)).toMatchObject({
      recording: { status: "live", links: { actionFilter: "click 1" } },
    });
    panel.unlink();
    panel.link(true);
    await tick();
    expect(updates.at(-1)).toMatchObject({ recording: { links: { thisTab: false } } });
    expect(updates.at(-1)).not.toHaveProperty("recording.links.actionFilter");
    panel.disconnect();
  });

  it("shows actions only for verified matches, even when reports arrive out of order", async () => {
    const { panel, links, pool, consumed, actions, captures, updates } = await linking();
    panel.link(true);
    await vi.waitFor(() => expect(pool).toHaveLength(4));
    expect(captures.size).toBe(1);
    const click = { type: "click", action: 1, request: 1 };
    const submit = { type: "submit", action: 2, request: 1 };
    consumed.push(...pool.splice(0));
    actions.push(click, submit, { ...click, request: 2 }, null);
    links.mockImplementationOnce(async (ids) =>
      Response.json({
        requests: ids.map((requestId, index) => ({
          requestId,
          state: index === 0 ? "pending" : "reported",
          matches: index === 0 ? [] : [{ taskId: row.id, outcome: "accepted" }],
        })),
      }),
    );
    await tick();
    const verified = [
      { action: submit, outcome: "accepted" },
      { action: { ...click, request: 2 }, outcome: "accepted" },
      { action: undefined, outcome: "accepted" },
    ];
    expect(updates.at(-1)).toMatchObject({
      recording: { links: { pending: 1, actions: new Map([[row.id, verified]]) } },
    });
    await tick();
    panel.pause();
    expect(updates.at(-1)).toMatchObject({
      recording: {
        links: {
          actions: new Map([[row.id, [...verified, { action: click, outcome: "replayed" }]]]),
        },
      },
    });
    expect(JSON.stringify(links.mock.calls)).not.toMatch(/action|submit|click/);
    panel.thisTab(true);
    const save = vi.fn<(json: string) => void>();
    await panel.exportRows("", save);
    expect(save.mock.calls[0]![0]).not.toMatch(/"action|"submit"|"click"|replayed|accepted/);
    panel.disconnect();
  });

  it("keeps request-only helpers compatible and replaces consent on restart", async () => {
    const { panel, pool, captures, consumed, updates } = await linking(true);
    panel.link(true);
    await vi.waitFor(() => expect(pool).toHaveLength(4));
    consumed.push(pool.shift()!);
    await tick();
    expect(updates.at(-1)).toMatchObject({
      recording: {
        links: {
          limited: true,
          actions: new Map([[row.id, [{ action: undefined, outcome: "replayed" }]]]),
        },
      },
    });
    panel.unlink();
    panel.link(true);
    await tick();
    expect(captures.size).toBe(2);
    expect(updates.at(-1)).toMatchObject({ recording: { links: { actions: new Map() } } });
    panel.disconnect();
  });

  it.each([
    [],
    [{ type: "click", action: 1, request: 1, key: "private" }],
    [{ type: "input", action: 1, request: 1 }],
    [{ type: "submit", action: 1, request: 9 }],
  ])("stops malformed action handoffs without stopping the recording (%#)", async (...invalid) => {
    const { panel, pool, consumed, actions, updates, links } = await linking();
    panel.link(true);
    await vi.waitFor(() => expect(pool).toHaveLength(4));
    consumed.push(pool.shift()!);
    actions.push(...invalid);
    await tick();
    expect(links).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({
      recording: { status: "live", links: { status: "stopped", actions: new Map() } },
    });
    panel.disconnect();
  });

  it("discards associations for repeated and unissued tickets", async () => {
    const { panel, pool, consumed, actions, updates, links } = await linking();
    panel.link(true);
    await vi.waitFor(() => expect(pool).toHaveLength(4));
    const id = pool.shift()!;
    consumed.push(id, id, crypto.randomUUID());
    actions.push(...[1, 2, 3].map((request) => ({ type: "click", action: 1, request })));
    await tick();
    expect(links).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({
      recording: { links: { limited: true, actions: new Map() } },
    });
    panel.disconnect();
  });

  it.each(["removed", "error"])(
    "keeps recording when the page helper reports %s",
    async (reason) => {
      const { panel, pool, updates, evaluate, calls, issue } = await linking();
      panel.link();
      await vi.waitFor(() => expect(pool).toHaveLength(4));
      evaluate.mockImplementationOnce((_expression, reply) => {
        if (reason === "error") throw new Error("No document");
        reply(null);
      });
      await tick();
      expect(updates.at(-1)).toMatchObject({
        phase: "connected",
        snapshot: { tasks: [row] },
        recording: { status: "live", links: { status: "stopped" } },
      });
      expect(calls).toContain("forget");
      await tick();
      expect(issue).toHaveBeenCalledTimes(4);
      panel.disconnect();
    },
  );

  it("links only consumed IDs, retries pending reports and exports only matching rows", async () => {
    const {
      panel,
      pool,
      consumed,
      evaluate,
      links,
      grants,
      epoch,
      send,
      updates,
      calls,
      captures,
    } = await linking();
    panel.link();
    await vi.waitFor(() => expect(pool).toHaveLength(4));
    expect(links).not.toHaveBeenCalled();
    const id = pool.shift()!;
    consumed.push(id, crypto.randomUUID());
    links.mockResolvedValueOnce(
      Response.json({ requests: [{ requestId: id, state: "pending", matches: [] }] }),
    );
    send(
      frame(epoch, "upsert", {
        sequence: 1,
        task: { ...row, id: crypto.randomUUID(), type: "other" },
      }),
    );
    await tick();
    expect(links).toHaveBeenCalledWith([id]);
    expect(updates.at(-1)).toMatchObject({ recording: { links: { pending: 1, limited: true } } });
    await tick();
    expect(updates.at(-1)).toMatchObject({
      recording: { links: { pending: 0, outcomes: new Map([[row.id, new Set(["replayed"])]]) } },
    });
    expect(JSON.stringify(evaluate.mock.calls)).not.toContain(grants[0]);
    expect(JSON.stringify(evaluate.mock.calls)).not.toContain(row.id);
    expect(captures.size).toBe(0);
    panel.thisTab(true);
    panel.pause();
    await tick();
    expect(pool).toHaveLength(0);
    expect(calls).toContain("forget");
    const saved = vi.fn<(json: string) => void>();
    await panel.exportRows("", saved);
    const data = saved.mock.calls[0]![0];
    expect(JSON.parse(data)).toMatchObject({
      tasks: [row],
      requestLinks: { scope: "this-tab", coverage: "partial" },
    });
    expect(data).not.toContain(id);
    panel.disconnect();
  });

  it.each(["navigate", "gap", "clear", "unlink", "disconnect"])(
    "stops handoff on %s",
    async (reason) => {
      const { panel, pool, issue, updates, send } = await linking();
      panel.link();
      await vi.waitFor(() => expect(pool).toHaveLength(4));
      panel.preserve(true);
      if (reason === "navigate") panel.navigate(`${tabOrigin}/other`);
      if (reason === "gap") send(frame(crypto.randomUUID(), "gap", { reason: "window" }));
      if (reason === "clear") panel.clear();
      if (reason === "unlink") panel.unlink();
      if (reason === "disconnect") panel.disconnect();
      await tick();
      expect(pool).toHaveLength(0);
      expect(issue).toHaveBeenCalledTimes(4);
      expect(updates.at(-1)).not.toMatchObject({ recording: { links: { status: "active" } } });
      panel.disconnect();
    },
  );

  it("backs off on 429 and reports limited coverage", async () => {
    const { panel, issue, updates } = await linking();
    issue.mockResolvedValueOnce(new Response(null, { status: 429 }));
    panel.link();
    await vi.waitFor(() =>
      expect(updates.at(-1)).toMatchObject({ recording: { links: { limited: true } } }),
    );
    await tick();
    expect(issue).toHaveBeenCalledTimes(1);
    panel.disconnect();
  });

  it("rejects matches for a different request and clears the view", async () => {
    const { panel, links, pool, consumed, updates } = await linking();
    panel.link();
    await vi.waitFor(() => expect(pool).toHaveLength(4));
    consumed.push(pool.shift()!);
    links.mockResolvedValueOnce(
      Response.json({
        requests: [{ requestId: crypto.randomUUID(), state: "reported", matches: [] }],
      }),
    );
    await tick();
    expect(updates.at(-1)?.phase).toBe("idle");
  });
});

describe("retained history", () => {
  it("reads attempts once without reading events or changing the export", async () => {
    const { panel, liveStream, attempts, taskEvents } = await recording();
    const save = vi.fn<(json: string) => void>();
    await liveStream();
    panel.pause();
    await panel.exportRows("", save);
    await panel.readHistory(row.id, "attempts");
    await panel.exportRows("", save);
    expect(attempts).toHaveBeenCalledOnce();
    expect(taskEvents).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![0]).toBe(save.mock.calls[0]![0]);
    panel.disconnect();
  });

  it("discards event replies when switching to attempts and leaves the stream live", async () => {
    const { panel, taskEvents, liveStream, updates, events } = await recording();
    await liveStream();
    expect(taskEvents).not.toHaveBeenCalled();
    let reply!: (response: Response) => void;
    taskEvents.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    const pending = panel.readHistory(row.id, "events");
    await vi.waitFor(() => expect(taskEvents).toHaveBeenCalledOnce());
    await panel.readHistory(row.id, "attempts");
    expect(taskEvents.mock.calls[0]![0].signal?.aborted).toBe(true);
    reply(Response.json(lifecycle));
    await pending;
    expect(updates.at(-1)).toMatchObject({ history: { kind: "attempts", result: history } });
    taskEvents.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await panel.readHistory(row.id, "events");
    expect(updates.at(-1)).toMatchObject({ history: { kind: "events", result: null } });
    await panel.readHistory(row.id, "events");
    expect(updates.at(-1)).toMatchObject({ history: { kind: "events", result: lifecycle } });
    expect(events.mock.calls[0]![0].signal?.aborted).toBe(false);
    panel.disconnect();
  });

  it.each([
    { ...lifecycle, events: [{ ...retry, details: { error: "private" } }] },
    { ...lifecycle, events: [{ ...retry, type: "private" }] },
    { ...lifecycle, events: [{ ...retry, type: "claimed" }] },
    { ...lifecycle, events: [{ ...retry, retry: { delayMs: 1, source: "private" } }] },
    { ...lifecycle, events: [{ ...retry, retry: { delayMs: -1, source: "override" } }] },
    {
      ...lifecycle,
      events: [{ ...retry, retry: { delayMs: 31_536_000_001, source: "policy:fixed" } }],
    },
    { ...lifecycle, events: Array.from({ length: 51 }, () => ({ ...retry })) },
    { ...lifecycle, taskId: crypto.randomUUID() },
    history,
  ])("rejects invalid event replies %#", async (data) => {
    const { panel, connect, taskEvents, updates } = await setup();
    await connect();
    await panel.read();
    taskEvents.mockResolvedValueOnce(Response.json(data));
    await panel.readHistory(row.id, "events");
    expect(updates.at(-1)?.phase).toBe("idle");
    expect(JSON.stringify(updates)).not.toContain("private");
  });

  it("reads only a sampled task on request without renewing or changing a snapshot", async () => {
    vi.useFakeTimers();
    const { panel, connect, updates, attempts, grants } = await setup();
    await connect();
    await panel.read();
    await panel.readHistory(crypto.randomUUID(), "attempts");
    expect(attempts).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(280_000);
    await panel.readHistory(row.id, "attempts");
    expect(grants).toHaveLength(1);
    expect(updates.at(-1)).toMatchObject({
      snapshot: { tasks: [row] },
      history: { result: history },
    });
    attempts.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await panel.readHistory(row.id, "attempts");
    expect(updates.at(-1)).toMatchObject({ phase: "connected", history: { result: null } });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(updates.at(-1)).not.toHaveProperty("history");
    panel.disconnect();
  });

  it.each([
    { ...history, taskId: crypto.randomUUID() },
    { ...history, attempts: [{ ...attempt, error: "private" }] },
    { ...history, attempts: [{ ...attempt, outcome: "private" }] },
    { ...history, attempts: Array.from({ length: 51 }, () => ({ ...attempt })) },
    { ...history, readAt: "yesterday" },
    null,
  ])("clears access on invalid or denied history %#", async (data) => {
    const { panel, connect, attempts, updates } = await setup();
    await connect();
    await panel.read();
    attempts.mockResolvedValueOnce(
      data ? Response.json(data) : new Response(null, { status: 403 }),
    );
    await panel.readHistory(row.id, "attempts");
    expect(updates.at(-1)?.phase).toBe("idle");
    expect(JSON.stringify(updates)).not.toContain("private");
  });

  it.each(["close", "navigate", "clear", "disconnect", "remove", "gap"])(
    "discards a late reply after %s",
    async (action) => {
      const { panel, attempts, liveStream, updates, send, epoch } = await recording();
      await liveStream();
      panel.preserve(true);
      let reply!: (response: Response) => void;
      attempts.mockReturnValueOnce(
        new Promise((resolve) => {
          reply = resolve;
        }),
      );
      const pending = panel.readHistory(row.id, "attempts");
      await vi.waitFor(() => expect(attempts).toHaveBeenCalledOnce());
      if (action === "navigate") panel.navigate(`${tabOrigin}/next`);
      if (action === "close") panel.clearHistory(row.id);
      if (action === "clear") panel.clear();
      if (action === "disconnect") panel.disconnect();
      if (action === "remove") send(frame(epoch, "remove", { sequence: 1, id: row.id }));
      if (action === "gap") send(frame(crypto.randomUUID(), "gap", { reason: "window" }));
      await vi.waitFor(() => expect(attempts.mock.calls[0]![0].signal?.aborted).toBe(true));
      reply(Response.json(history));
      await pending;
      const latest = updates.at(-1);
      expect(latest?.phase).toBe(action === "disconnect" ? "idle" : "connected");
      expect(latest?.phase === "connected" ? latest.history : undefined).toBeUndefined();
      const snapshot = latest?.phase === "connected" ? latest.snapshot : undefined;
      expect(snapshot?.tasks).toEqual(
        action === "navigate" || action === "close" ? [row] : action === "remove" ? [] : undefined,
      );
      panel.disconnect();
    },
  );

  it("drops the result when the tab changes during the read", async () => {
    const { panel, connect, origin, updates } = await setup();
    await connect();
    await panel.read();
    origin.mockResolvedValueOnce(tabOrigin).mockResolvedValueOnce("http://localhost:3000");
    await panel.readHistory(row.id, "events");
    expect(updates.at(-1)?.phase).toBe("idle");
  });
});

describe("task recording", () => {
  it("starts only on request, updates by ID and ignores duplicates across panel switches", async () => {
    const { panel, events, liveStream, epoch, send, grants } = await recording();
    await liveStream();
    expect(JSON.parse(String(events.mock.calls[0]![0].body))).toEqual({ tabOrigin });
    const changed = { ...row, state: "running" };
    const states: PanelView[] = [];
    panel.attach((state) => states.push(state));
    send(
      frame(epoch, "upsert", { sequence: 1, task: changed }) +
        frame(epoch, "upsert", { sequence: 1, task: row }),
    );
    await vi.waitFor(() => expect(states.at(-1)).toMatchObject({ snapshot: { tasks: [changed] } }));
    send(frame(epoch, "remove", { sequence: 2, id: row.id }));
    await vi.waitFor(() => expect(states.at(-1)).toMatchObject({ snapshot: { tasks: [] } }));
    expect(JSON.stringify(states)).not.toContain(grants[0]);
    panel.clear();
    expect(events.mock.calls[0]![0].signal?.aborted).toBe(true);
    expect(states.at(-1)).not.toHaveProperty("recording");
  });

  it("recovers a missing sequence from the last continuous cursor and replaces rows on a gap", async () => {
    const { panel, events, liveStream, send, epoch, updates } = await recording();
    await liveStream();
    send(
      frame(epoch, "upsert", { sequence: 1, task: row }) +
        frame(epoch, "remove", { sequence: 3, id: row.id }),
    );
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(events.mock.calls[1]![0].body))).toEqual({
      tabOrigin,
      resume: { epoch, sequence: 1 },
    });
    const changed = { ...row, attempt: 2 };
    send(ready(epoch, 1) + frame(epoch, "upsert", { sequence: 2, task: changed }));
    await vi.waitFor(() =>
      expect(updates.at(-1)).toMatchObject({
        snapshot: { tasks: [changed] },
        recording: { gaps: 0 },
      }),
    );
    const next = crypto.randomUUID();
    send(frame(next, "gap", { reason: "window" }) + frame(next, "snapshot", { tasks: [] }));
    await vi.waitFor(() =>
      expect(updates.at(-1)).toMatchObject({ snapshot: { tasks: [] }, recording: { gaps: 1 } }),
    );
    panel.disconnect();
  });

  it("renews before expiry and reports unavailable replay after the server drops the feed", async () => {
    vi.useFakeTimers();
    const { panel, liveStream, epoch, events, proofs, send, updates } = await recording();
    await liveStream();
    for (let seconds = 0; seconds < 285; seconds += 10) {
      send(": heartbeat\n\n");
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    expect(proofs).toEqual([true, true]);
    expect(JSON.parse(String(events.mock.calls[1]![0].body)).resume).toEqual({
      epoch,
      sequence: 0,
    });
    const next = crypto.randomUUID();
    send(
      ready(next) +
        frame(next, "gap", { reason: "unavailable" }) +
        frame(next, "snapshot", { tasks: [] }),
    );
    await vi.waitFor(() =>
      expect(updates.at(-1)).toMatchObject({ recording: { status: "live", gaps: 1 } }),
    );
    panel.disconnect();
  });

  it("does not send a token to a replacement instance on reconnect", async () => {
    const { liveStream, streams, scope, events, updates } = await recording();
    await liveStream();
    scope.instance = crypto.randomUUID();
    streams[0]!.close();
    await vi.waitFor(() => expect(updates.at(-1)?.phase).toBe("idle"));
    expect(events).toHaveBeenCalledOnce();
  });

  it.each(["foreign", "payload", "oversize", "wrong epoch", "before ready", "malformed"])(
    "fails closed on a %s frame",
    async (failure) => {
      const { send, epoch, updates } = await recording();
      const bad = {
        ...row,
        ...(failure === "foreign"
          ? { queue: "other" }
          : failure === "payload"
            ? { payload: "hidden" }
            : {}),
      };
      if (failure === "oversize") send("a".repeat(2_097_153));
      else if (failure === "malformed") send("event: ready\ndata: {}\n\n");
      else
        send(
          (failure === "before ready" ? "" : ready(epoch)) +
            frame(failure === "wrong epoch" ? crypto.randomUUID() : epoch, "snapshot", {
              tasks: [bad],
            }),
        );
      await vi.waitFor(() => expect(updates.at(-1)?.phase).toBe("idle"));
      expect(JSON.stringify(updates)).not.toContain(row.id);
    },
  );

  it("limits recording to 1,000 tasks and shows when it drops a row", async () => {
    const { panel, epoch, send, liveStream, updates } = await recording();
    await liveStream();
    send(
      Array.from({ length: 1000 }, (_, index) =>
        frame(epoch, "upsert", { sequence: index + 1, task: { ...row, id: crypto.randomUUID() } }),
      ).join(""),
    );
    await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ recording: { limited: true } }));
    const view = updates.at(-1)!;
    if (view.phase !== "connected") throw new Error();
    expect(view.snapshot?.tasks).toHaveLength(1000);
    expect(view.snapshot?.tasks).not.toContainEqual(row);
    const next = crypto.randomUUID();
    send(frame(next, "gap", { reason: "window" }) + frame(next, "snapshot", { tasks: [row] }));
    await vi.waitFor(() =>
      expect(updates.at(-1)).toMatchObject({
        snapshot: { tasks: [row] },
        recording: { gaps: 1, limited: false },
      }),
    );
    panel.pause();
    const save = vi.fn<(json: string) => void>();
    await panel.exportRows("", save);
    expect(JSON.parse(save.mock.calls[0]![0])).toMatchObject({ gaps: 1, limited: false });
    panel.disconnect();
  });

  it("clears on reload unless explicitly preserved, and never preserves across origins", async () => {
    const { panel, updates, events, liveStream } = await recording();
    await liveStream();
    panel.navigate(`${tabOrigin}/reload`);
    expect(updates.at(-1)).not.toHaveProperty("snapshot");
    panel.start();
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    panel.preserve(true);
    panel.navigate(`${tabOrigin}/next`);
    expect(events.mock.calls[1]![0].signal?.aborted).toBe(false);
    panel.navigate("http://localhost:3000");
    expect(events.mock.calls[1]![0].signal?.aborted).toBe(true);
    expect(updates.at(-1)?.phase).toBe("idle");
  });

  it("freezes on pause, checks access for filtered export, and resumes without replaying the pause", async () => {
    const { panel, epoch, send, events, liveStream, snapshot, updates } = await recording();
    await liveStream();
    const save = vi.fn<(json: string) => void>();
    await panel.exportRows("", save);
    expect(save).not.toHaveBeenCalled();
    send(
      frame(epoch, "upsert", {
        sequence: 1,
        task: { ...row, id: crypto.randomUUID(), type: "ship" },
      }),
    );
    await vi.waitFor(() =>
      expect(updates.at(-1)).toMatchObject({ snapshot: { tasks: [{ type: "ship" }, row] } }),
    );
    panel.pause();
    expect(events.mock.calls[0]![0].signal?.aborted).toBe(true);
    await panel.readHistory(row.id, "attempts");
    expect(updates.at(-1)).toMatchObject({ history: { result: history } });
    await panel.readHistory(row.id, "events");
    expect(updates.at(-1)).toMatchObject({ history: { result: lifecycle } });
    snapshot.mockResolvedValueOnce(Response.json({ tasks: [], next: null }));
    await panel.exportRows("RECEIPT", save);
    expect(updates.at(-1)).toMatchObject({ history: undefined });
    expect(snapshot).toHaveBeenCalledOnce();
    expect(JSON.parse(save.mock.calls[0]![0])).toEqual({
      tasks: [row],
      coverage: "sampled",
      limited: false,
      gaps: 0,
    });
    panel.start();
    await vi.waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    expect(JSON.parse(String(events.mock.calls[1]![0].body))).toEqual({ tabOrigin });
    expect(updates.at(-1)).toMatchObject({ recording: { gaps: 1 } });
    panel.disconnect();
  });

  it("keeps a navigation preference changed during export", async () => {
    const { panel, liveStream, updates } = await recording();
    await liveStream();
    panel.pause();
    const pending = panel.exportRows("", vi.fn<(json: string) => void>());
    panel.preserve(true);
    await pending;
    panel.navigate(`${tabOrigin}/reload`);
    expect(updates.at(-1)).toMatchObject({
      navigation: 1,
      recording: { status: "paused", preserve: true },
      snapshot: { tasks: [row] },
    });
    panel.disconnect();
  });

  it.each(["revoked", "expired", "navigation", "clear"])(
    "cancels a pending export on %s",
    async (reason) => {
      vi.useFakeTimers();
      const { panel, snapshot, liveStream, updates } = await recording();
      await liveStream();
      panel.pause();
      const save = vi.fn<(json: string) => void>();
      let finish!: (response: Response) => void;
      snapshot.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const pending = panel.exportRows("", save);
      await vi.waitFor(() => expect(snapshot).toHaveBeenCalledOnce());
      if (reason === "expired") vi.advanceTimersByTime(300_000);
      if (reason === "navigation") panel.navigate(`${tabOrigin}/next`);
      if (reason === "clear") panel.clear();
      finish(
        reason === "revoked"
          ? new Response(null, { status: 403 })
          : Response.json({ tasks: [], next: null }),
      );
      await pending;
      expect(save).not.toHaveBeenCalled();
      expect(updates.at(-1)).not.toHaveProperty("snapshot");
    },
  );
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
    { requestLinks: true },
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
