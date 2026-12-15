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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("application request links", () => {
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
