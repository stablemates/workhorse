import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deadlineAfter } from "../src/deadline.js";
import { createEvidence } from "../src/evidence.js";

const requestOrigin = "https://api.localhost";
const scope = { instance: randomUUID(), application: "shop", workspace: "local" };
const grant = randomUUID();
const other = randomUUID();

function setup(duration = 300_000) {
  const server = createEvidence(
    { ...scope, origins: [requestOrigin, "http://localhost"] },
    randomBytes(32).toString("base64url"),
  );
  const session = deadlineAfter(duration);
  const { requestId } = server.issue(grant, session, requestOrigin)!;
  const taskId = randomUUID();
  const report = {
    ...scope,
    requestOrigin,
    requestId,
    committed: true,
    limited: false,
    results: [{ ordinal: 0, taskId, outcome: "accepted" }],
  };
  const visible = vi.fn<(ids: string[]) => Promise<Set<string>>>(async (ids) => new Set(ids));
  const read = async () => (await server.links(grant, [requestId], visible)).requests[0]!;
  return { server, session, report, visible, read, taskId, requestId };
}

afterEach(() => vi.useRealTimers());

describe("request evidence", () => {
  it.each(["accepted", "replayed", "coalesced", "replaced", "non_replaceable"])(
    "requires confirmation and an independent scoped read for %s",
    async (outcome) => {
      const { server, report, visible, read, taskId, requestId } = setup();
      const results = [{ ordinal: 0, taskId, outcome }];
      expect(() => server.receive({ ...report, results, committed: false })).toThrow(/committed/);
      expect(await read()).toEqual({ requestId, state: "pending", matches: [] });
      server.receive({ ...report, results });
      visible.mockResolvedValueOnce(new Set());
      expect(await read()).toEqual({ requestId, state: "reported", matches: [] });
      expect(await read()).toEqual({
        requestId,
        state: "reported",
        matches: [{ taskId, outcome }],
      });
      server.end(grant);
    },
  );

  it("does not join on a different destination, grant or request ID", async () => {
    const { server, report, visible, read, requestId } = setup();
    server.receive({ ...report, requestOrigin: "http://localhost" });
    server.receive({ ...report, requestId: randomUUID() });
    expect(await read()).toEqual({ requestId, state: "pending", matches: [] });
    server.receive(report);
    expect(await server.links(other, [requestId], visible)).toEqual({
      requests: [{ requestId, state: "unavailable", matches: [] }],
    });
    expect(visible).toHaveBeenLastCalledWith([]);
    server.end(grant);
  });

  it("orders batch results without disclosing omitted positions or duplicate lookups", async () => {
    const { server, report, visible, taskId, requestId } = setup();
    server.receive({
      ...report,
      results: [
        { ordinal: 2, taskId, outcome: "coalesced" },
        { ordinal: 1, taskId: randomUUID(), outcome: "accepted" },
        { ordinal: 0, taskId, outcome: "accepted" },
      ],
    });
    visible.mockResolvedValueOnce(new Set([taskId]));
    expect(await server.links(grant, [requestId, requestId], visible)).toEqual({
      requests: [
        {
          requestId,
          state: "reported",
          matches: [
            { taskId, outcome: "accepted" },
            { taskId, outcome: "coalesced" },
          ],
        },
      ],
    });
    server.end(grant);
  });

  it.each(["report", "ordinal"])("drops ambiguous results on duplicate %s", async (duplicate) => {
    const { server, report, read } = setup();
    if (duplicate === "report") server.receive(report);
    else report.results.push(...report.results);
    server.receive(report);
    expect(await read()).toEqual({ requestId: report.requestId, matches: [], state: "limited" });
    server.end(grant);
  });

  it.each(["expiry", "revoke", "backward clock", "conflict"])(
    "checks %s again after the database read",
    async (reason) => {
      vi.useFakeTimers();
      const { server, report, read } = setup();
      server.receive(report);
      const pending = read();
      if (reason === "revoke") server.end(grant);
      if (reason === "expiry") vi.setSystemTime(Date.now() + 60_001);
      if (reason === "backward clock") {
        vi.setSystemTime(Date.now() - 30_000);
        vi.advanceTimersByTime(60_000);
      }
      if (reason === "conflict") server.receive(report);
      expect((await pending).matches).toEqual([]);
      server.end(grant);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("bounds tickets per grant, expires them at session end and frees slots", async () => {
    vi.useFakeTimers();
    const { server, session, read, report } = setup(5_000);
    server.receive(report);
    for (let index = 1; index < 64; index++)
      expect(server.issue(grant, session, requestOrigin)).not.toBeNull();
    expect(server.issue(grant, session, requestOrigin)).toBeNull();
    expect(server.issue(other, session, requestOrigin)).not.toBeNull();
    vi.advanceTimersByTime(5000);
    expect(await read()).toEqual({
      requestId: report.requestId,
      state: "unavailable",
      matches: [],
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(server.issue(grant, deadlineAfter(300_000), requestOrigin)).not.toBeNull();
    server.end(grant);
  });

  it("keeps the state of each request separate and defers reports that race the read", async () => {
    const { server, session, report, visible, requestId, taskId } = setup();
    const pending = server.issue(grant, session, requestOrigin)!.requestId;
    const empty = server.issue(grant, session, requestOrigin)!.requestId;
    const missing = randomUUID();
    server.receive({ ...report, requestId: requestId.toUpperCase(), limited: true });
    server.receive({ ...report, requestId: empty, results: [] });
    const reading = server.links(grant, [requestId, pending, empty, missing], visible);
    server.receive({ ...report, requestId: pending });
    expect((await reading).requests).toEqual([
      { requestId, state: "limited", matches: [{ taskId, outcome: "accepted" }] },
      { requestId: pending, state: "pending", matches: [] },
      { requestId: empty, state: "reported", matches: [] },
      { requestId: missing, state: "unavailable", matches: [] },
    ]);
    expect((await server.links(grant, [pending], visible)).requests).toEqual([
      { requestId: pending, state: "reported", matches: [{ taskId, outcome: "accepted" }] },
    ]);
    server.end(grant);
  });
});
