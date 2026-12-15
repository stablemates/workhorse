import { afterEach, describe, expect, it, vi } from "vitest";
import { installRequestLinks } from "../src/browser.js";

const header = "X-Workhorse-Request-Id";
const origin = "http://localhost:4000";
const order = () =>
  new Request(`${origin}/orders`, {
    method: "POST",
    body: "order",
    redirect: "error",
    referrer: "",
    referrerPolicy: "no-referrer",
    headers: { traceparent: "existing" },
  });

function setup(address = origin) {
  vi.stubGlobal("location", { origin: address });
  vi.stubGlobal("workhorseRequestLinksV1", undefined);
  const send = vi.fn<(request: Request, options?: RequestInit) => Promise<Request>>(
    async (request: Request, options?: RequestInit) => new Request(request, options),
  );
  vi.stubGlobal("fetch", send);
  const app = installRequestLinks();
  const exchange = Reflect.get(globalThis, "workhorseRequestLinksV1");
  const documentId = exchange?.();
  return { app, send, exchange, documentId };
}

class Dispatch extends Event {
  #trusted = true;
  override get isTrusted() {
    return this.#trusted;
  }
  override get eventPhase() {
    return 2 as const;
  }
  override get type() {
    return super.type;
  }
}

function captureActions() {
  vi.stubGlobal("Event", Dispatch);
  const test = setup();
  const capture = crypto.randomUUID();
  const offer = (count = 0) =>
    test.exchange(
      test.documentId,
      Array.from({ length: count }, () => crypto.randomUUID()),
      capture,
    );
  return { ...test, offer, capture };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("application request links", () => {
  it("numbers only ticketed actions and preserves call order across overlapping handlers", async () => {
    const { app, offer, capture } = captureActions();
    const before = app.fromEvent(new Event("click"));
    offer(4);
    const event = new Event("submit");
    const first = app.fromEvent(event);
    app.fromEvent(new Event("keydown"));
    const second = app.fromEvent(new Event("click"));
    await before.fetch(order());
    await second.fetch(order());
    await first.fetch(order());
    await app.fromEvent(event).fetch(order());
    expect(offer()).toMatchObject({
      capture,
      actions: [
        null,
        { type: "click", action: 1, request: 1 },
        { type: "submit", action: 2, request: 1 },
        { type: "submit", action: 2, request: 2 },
      ],
    });
  });

  it("keeps the old exchange shape until separate consent and drops stale action context", async () => {
    const { app, exchange, documentId, offer } = captureActions();
    const id = crypto.randomUUID();
    exchange(documentId, [id]);
    await app.fromEvent(new Event("click")).fetch(order());
    expect(exchange(documentId, [])).toEqual({ capacity: 4, consumed: [id], limited: false });
    offer(2);
    const stale = app.fromEvent(new Event("keydown"));
    await stale.fetch(order());
    const fresh = crypto.randomUUID();
    const capture = crypto.randomUUID();
    expect(exchange(documentId, [fresh], capture)).toEqual({
      capture,
      capacity: 3,
      actions: [],
      consumed: [],
      limited: false,
    });
    expect((await stale.fetch(order())).headers.get(header)).toBe(fresh);
    expect(exchange(documentId, [], capture).actions).toEqual([null]);
  });

  it("does not accept lookalikes, proxies, synthetic events or events outside dispatch", async () => {
    const { app, exchange, documentId } = setup();
    const capture = crypto.randomUUID();
    exchange(
      documentId,
      Array.from({ length: 4 }, () => crypto.randomUUID()),
      capture,
    );
    const event = new Event("click");
    const fake = { type: "click", isTrusted: true, eventPhase: 2 } as Event;
    for (const input of [event, fake, new Proxy(event, {})])
      await app.fromEvent(input).fetch(order());
    const target = new EventTarget();
    target.addEventListener("click", (input) => void app.fromEvent(input).fetch(order()));
    target.dispatchEvent(event);
    expect(exchange(documentId, [], capture).actions).toEqual([null, null, null, null]);
  });

  it("counts missed calls and sends plain links after eight calls or ten seconds", async () => {
    vi.useFakeTimers();
    const { app, offer } = captureActions();
    offer();
    const action = app.fromEvent(new Event("keydown"));
    await action.fetch(order());
    expect(offer(4).limited).toBe(true);
    for (let call = 0; call < 4; call++) await action.fetch(order());
    expect(offer(4).actions[0]).toEqual({ type: "keydown", action: 1, request: 2 });
    for (let call = 0; call < 4; call++) await action.fetch(order());
    expect(offer(1).actions).toEqual(
      [6, 7, 8, null].map((request) => request && { type: "keydown", action: 1, request }),
    );
    const delayed = app.fromEvent(new Event("submit"));
    for (let step = 0; step < 5; step++) {
      vi.advanceTimersByTime(2000);
      offer();
    }
    await delayed.fetch(order());
    expect(offer().actions).toEqual([null]);
  });

  it("reports used request IDs once after a lost lease and discards unused IDs", async () => {
    vi.useFakeTimers();
    const { app, exchange, documentId } = setup();
    const id = crypto.randomUUID();
    exchange(documentId, [id, crypto.randomUUID()]);
    await app.fetch(order());
    vi.advanceTimersByTime(3100);
    expect(exchange(documentId, [])).toEqual({ capacity: 4, limited: true, consumed: [id] });
    expect(exchange(documentId, []).consumed).toEqual([]);
  });

  it("keeps sent actions but expires queued IDs and wrappers after a lost lease", async () => {
    vi.useFakeTimers();
    const { app, offer } = captureActions();
    offer(2);
    const stale = app.fromEvent(new Event("click"));
    const sent = await stale.fetch(order());
    vi.advanceTimersByTime(3000);
    expect(offer(1)).toMatchObject({
      capacity: 3,
      limited: true,
      consumed: [sent.headers.get(header)],
      actions: [{ type: "click", action: 1, request: 1 }],
    });
    await stale.fetch(order());
    expect(offer().actions).toEqual([null]);
    offer(1);
    await app.fromEvent(new Event("submit")).fetch(order());
    expect(offer().actions).toEqual([{ type: "submit", action: 2, request: 1 }]);
  });

  it("uses each ID once without changing the original headers, trace or body", async () => {
    const { app, exchange, documentId, send } = setup();
    expect((await app.fetch(order())).headers.has(header)).toBe(false);
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    expect(exchange(documentId, ids)).toEqual({ capacity: 2, limited: false, consumed: [] });
    const input = order();
    const first = await app.fetch(input);
    expect(first.headers.get(header)).toBe(ids[0]);
    expect(first.headers.get("traceparent")).toBe("existing");
    const outgoing = await send.mock.results[1]!.value;
    expect(outgoing.referrer).toBe("");
    expect(outgoing.referrerPolicy).toBe("no-referrer");
    expect(input.headers.has(header)).toBe(false);
    expect(await first.text()).toBe("order");
    expect((await app.fetch(order())).headers.get(header)).toBe(ids[1]);
    expect((await app.fetch(order())).headers.has(header)).toBe(false);
    expect(exchange(documentId, [])).toEqual({ capacity: 4, limited: true, consumed: ids });
    expect(exchange(documentId, []).consumed).toEqual([]);
  });

  it("never edits a foreign, redirectable, no-cors or already tagged request", async () => {
    const { app, exchange, documentId, send } = setup();
    const id = crypto.randomUUID();
    exchange(documentId, [id]);
    for (const input of [
      new Request(`${origin}/api`),
      new Request("http://localhost:4001", { redirect: "error" }),
      new Request("https://example.com", { redirect: "error" }),
      new Request(origin, { mode: "no-cors", redirect: "error" }),
      new Request(origin, { redirect: "error", headers: { [header]: "already set" } }),
    ]) {
      await app.fetch(input);
      expect(send).toHaveBeenLastCalledWith(input);
    }
    expect(exchange(documentId, [])).toEqual({ capacity: 3, limited: false, consumed: [] });
    send.mockRejectedValueOnce(new Error("offline"));
    await expect(app.fetch(new Request(origin, { redirect: "error" }))).rejects.toThrow("offline");
    expect(send).toHaveBeenCalledTimes(6);
  });

  it.each(["close", "stop", "lease", "ticket", "document"])(
    "stops sharing IDs on %s",
    async (reason) => {
      vi.useFakeTimers();
      const { app, exchange, documentId } = setup();
      exchange(reason === "document" ? crypto.randomUUID() : documentId, [crypto.randomUUID()]);
      if (reason === "close") app.close();
      if (reason === "stop") exchange(documentId, null);
      if (reason === "lease") vi.advanceTimersByTime(3000);
      if (reason === "ticket") {
        vi.advanceTimersByTime(20_000);
        exchange(documentId, []);
      }
      expect(
        (await app.fetch(new Request(origin, { redirect: "error" }))).headers.has(header),
      ).toBe(false);
    },
  );

  it("does not register a bridge outside local development", () => {
    expect(setup("https://localhost.example.com").exchange).toBeUndefined();
  });
});
