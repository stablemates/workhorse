import { afterEach, describe, expect, it, vi } from "vitest";
import { createDashboardClient } from "../src/rpc-client.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("dashboard browser client", () => {
  it("uses a request link only for the selected test enqueue and refuses redirects", async () => {
    vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:3000" } });
    const plain = vi.fn<() => Promise<Response>>(async () => Response.json({ json: {} }));
    vi.stubGlobal("fetch", plain);
    const enqueueFetch = vi.fn<(request: Request) => Promise<Response>>(async (request) => {
      expect(request.redirect).toBe("error");
      expect(request.url).toBe("http://127.0.0.1:3000/rpc/dashboard/enqueueTest");
      expect(await request.json()).toEqual({ json: input });
      return Response.json({ json: { taskId: "task", outcome: "accepted" } });
    });
    const input = {
      kind: "success" as const,
      priority: 0,
      audit: { actor: "demo", reason: "Try a request", requestId: crypto.randomUUID() },
    };
    const client = createDashboardClient("/rpc");
    const options = { context: { enqueueFetch } };
    await client.enqueueTest!(input, options);
    await client.meta(undefined, options);
    await client.enqueueTest!(input);
    expect(enqueueFetch).toHaveBeenCalledOnce();
    expect(plain).toHaveBeenCalledTimes(2);
  });

  it("redirects an expired session without surfacing an RPC failure", async () => {
    const replace = vi.fn<(url: string) => void>();
    vi.stubGlobal("window", {
      location: { origin: "https://dashboard.test", replace },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "Unauthorized" }, { status: 401 })),
    );
    const client = createDashboardClient("/workhorse/rpc", {
      unauthorizedRedirectUrl: "/workhorse/login",
    });

    const request = client.meta();
    let settled = false;
    void request.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());

    expect(replace).toHaveBeenCalledWith("/workhorse/login");
    expect(settled).toBe(false);
  });
});
