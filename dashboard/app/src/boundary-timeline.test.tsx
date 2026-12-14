/** @vitest-environment happy-dom */

import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { BoundaryTimeline } from "./components/boundary-timeline.js";

type Event = DashboardTaskDetail["events"][number];

const enqueued: Event = {
  id: "enqueue",
  attempt: null,
  type: "enqueued",
  occurredAt: "2026-12-12T12:00:00.000Z",
  details: {
    state: "ready",
    run_at: "2026-12-12T12:00:00.000Z",
    idempotency: { key_preview: "private" },
  },
};
const worker = "production-worker-0123456789-0123456789-0123456789";
const claim: Event = {
  id: "claim-1",
  attempt: 1,
  type: "claimed",
  occurredAt: "2026-12-12T12:00:43.700Z",
  details: {
    worker_id: worker,
    fence_token: "12",
    claim_budget: { name: "imports", cost: 4, ready_wait_ms: 43_700 },
  },
};
const retry: Event = {
  id: "retry-1",
  attempt: 1,
  type: "retry_scheduled",
  occurredAt: "2026-12-12T12:00:44.900Z",
  details: { error: { message: "Request timed out\nStack trace" }, retry_delay_ms: 60_000 },
};
const promoted: Event = {
  id: "promoted",
  attempt: 2,
  type: "promoted",
  occurredAt: "2026-12-12T12:01:44.900Z",
  details: {},
};
const second = {
  ...claim,
  id: "claim-2",
  attempt: 2,
  occurredAt: "2026-12-12T12:01:45.020Z",
  details: { fence_token: "13" },
};

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const render = (
    events: Event[],
    id = "task",
    truncated = false,
    history?: Partial<DashboardTaskDetail["attempts"][number]>[],
  ) => {
    const task = {
      identity: { id, state: events.at(-1)?.type === "succeeded" ? "succeeded" : "active" },
      events,
      attempts:
        history ??
        (events.at(-1)?.type === "succeeded"
          ? [{ attempt: 1, outcome: "succeeded" }]
          : [
              {
                attempt: 1,
                outcome: "retry",
                workerId: worker,
                claimedAt: claim.occurredAt,
                finishedAt: retry.occurredAt,
                executionMs: 1200,
                error: { message: "", name: "ServerUnavailable", stack: "private stack" },
              },
            ]),
      truncated: { events: truncated },
    } as DashboardTaskDetail;
    return act(() => root.render(<BoundaryTimeline task={task} />));
  };
  const attempts = () =>
    Array.from(host.querySelectorAll<HTMLDetailsElement>(".boundary-timeline__attempt"));
  return { render, host, attempts };
}

describe("Checkpoint permit waits", () => {
  const details = {
    name: "fetch-page-2",
    budget: "inventory-calls",
    cost: 1,
    denial_count: 1,
    fence_token: "12",
    wake_at: "2026-12-12T12:01:30.000Z",
  };
  const pending: Event = {
    id: "pending",
    type: "checkpoint_permit_scheduled",
    attempt: 1,
    occurredAt: "2026-12-12T12:00:44.000Z",
    details,
  };
  const promotion = { ...promoted, attempt: 1, occurredAt: "2026-12-12T12:01:40.999Z" };
  const due: Event = {
    ...pending,
    id: "due",
    type: "checkpoint_permit_elapsed",
    occurredAt: "2026-12-12T12:01:41.000Z",
    details: { ...details, reason: "due" },
  };

  it("shows each observed suspension before promotion, not the planned delay or time to claim", async () => {
    const { host, render } = mount();
    const next = {
      ...details,
      fence_token: "13",
      denial_count: 2,
      wake_at: "2026-12-12T12:02:40Z",
    };
    await render([
      enqueued,
      claim,
      pending,
      { ...pending, id: "audit", type: "throttled", attempt: null, details: {} },
      { ...pending, id: "inbox", type: "signal_received", details: { mode: "inbox" } },
      promotion,
      due,
      { ...second, attempt: 1 },
      { ...pending, id: "pending2", occurredAt: "2026-12-12T12:01:46Z", details: next },
      { ...promotion, id: "promoted2", occurredAt: "2026-12-12T12:02:58Z" },
      {
        ...due,
        id: "due2",
        occurredAt: "2026-12-12T12:02:58Z",
        details: { ...next, reason: "due" },
      },
    ]);
    const waits = Array.from(
      host.querySelectorAll('[data-event="promoted"]'),
      (row) => row.previousElementSibling?.textContent,
    );
    expect(waits).toEqual(["57 sWaiting for permit", "1 min 12 sWaiting for permit"]);
    expect(host.textContent).not.toMatch(/Time until promotion|granted/i);
    await render([pending, due], "task", true, []);
    expect(
      host.querySelector('[data-event="checkpoint_permit_elapsed"]')?.previousElementSibling
        ?.textContent,
    ).toBe("57 sWaiting for permit");
  });

  it("omits unfinished, interrupted and mismatched permit waits", async () => {
    const { host, render } = mount();
    for (const events of [
      [pending, promotion],
      [promotion, due],
      [pending, claim, due],
      [pending, { ...due, attempt: 2 }],
      [pending, { ...due, details: { ...details, fence_token: "13" } }],
      [pending, { ...due, details: { ...details, name: "other" } }],
      [pending, { ...due, details: { ...details, budget: "other" } }],
      [pending, { ...due, occurredAt: pending.occurredAt }],
      [pending, { ...due, occurredAt: claim.occurredAt }],
    ]) {
      await render(events);
      expect(host.textContent).not.toContain("Waiting for permit");
    }
  });
});

describe("Task history", () => {
  it("keeps the first success compact and puts the full diagnostic values in closed disclosures", async () => {
    const { host, render, attempts } = mount();
    await render([
      enqueued,
      claim,
      { ...claim, type: "succeeded", id: "success", details: { fence_token: "12" } },
    ]);
    expect(attempts()).toHaveLength(0);
    expect(host.textContent).toContain("1 attempt · 1 claim");
    expect(host.textContent).not.toMatch(/no attempt|private/);
    const row = host.querySelector('[data-event="claimed"]')!;
    const details = row.querySelector('summary[aria-label="Claimed details"]')!.closest("details")!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain(worker);
    expect(details.textContent).toContain("Fence token12");
    expect(details.textContent).toContain(claim.occurredAt);
    expect(row.querySelector("time")?.dateTime).toBe(claim.occurredAt);
    expect(row.querySelector("small")?.textContent).toBe("Claim 1");
    expect(
      host
        .querySelector(".boundary-timeline__interval")
        ?.previousElementSibling?.getAttribute("data-event"),
    ).toBe("enqueued");
    expect(host.querySelector(".boundary-timeline__interval")?.nextElementSibling).toBe(row);
    expect(host.textContent).not.toContain("Executing");
  });

  it("keeps event and budget disclosures independent when a claim has no recorded wait", async () => {
    const { host, render } = mount();
    await render([
      { ...claim, details: { worker_id: worker, claim_budget: { name: "imports", cost: 4 } } },
    ]);
    const row = host.querySelector('[data-event="claimed"]')!;
    const [details, budget] = row.querySelectorAll("details");
    expect(details!.querySelector("summary")?.textContent).toBe("Details");
    expect(budget!.querySelector("summary")?.textContent).toBe("Budget details");
    expect(details!.querySelector("dl")?.textContent).toContain(worker);
    expect(budget!.querySelector("dl")?.textContent).toContain("imports");
    await act(() => details!.querySelector("summary")!.click());
    expect(details!.open).toBe(true);
    expect(budget!.open).toBe(false);
    await act(() => budget!.querySelector("summary")!.click());
    expect([details!.open, budget!.open]).toEqual([true, true]);
  });

  it("moves the default to the latest attempt without resetting operator choices on refresh", async () => {
    const { host, render, attempts } = mount();
    const events = [enqueued, claim, retry, promoted, second];
    const expanded = () => attempts().map((item) => item.open);
    await render(events.slice(0, 3));
    expect(expanded()).toEqual([true]);
    await render(events);
    expect(expanded()).toEqual([false, true]);
    expect(attempts()[0]!.querySelector("summary")?.textContent).toContain(
      "43.7 s wait · 1.2 s run · Request timed out",
    );
    expect(attempts()[0]!.querySelector("summary")?.textContent).not.toContain("Stack trace");
    const promotion = host.querySelector('[data-event="promoted"]')!;
    expect(promotion.textContent).toContain("Promoted");
    expect(promotion.previousElementSibling?.textContent).toBe("1 minTime until promotion");
    expect(
      Array.from(host.querySelectorAll("[data-event]"), (row) => row.getAttribute("data-event")),
    ).toEqual(events.map((event) => event.type));
    await act(() => attempts()[0]!.querySelector("summary")!.click());
    await act(() => attempts()[1]!.querySelector("summary")!.click());
    expect(expanded()).toEqual([true, false]);
    await render(events.map((event) => ({ ...event })));
    expect(expanded()).toEqual([true, false]);
    await render(events.slice(2), "task", true);
    expect(expanded()).toEqual([true, false]);
    await render([...events, { ...second, id: "claim-3", attempt: 3 }]);
    expect(expanded()).toEqual([true, false, true]);
    await render(events, "other-task");
    expect(expanded()).toEqual([false, true]);
  });

  it.each(["failed", "retry_scheduled"] as const)(
    "matches %s when PostgreSQL writes the claim event after lease acquisition",
    async (type) => {
      const { host, render } = mount();
      const end = { ...retry, type };
      const recorded = { ...claim, occurredAt: "2026-12-12T12:00:43.701Z" };
      const attempt: Partial<DashboardTaskDetail["attempts"][number]> = {
        attempt: 1,
        outcome: type === "failed" ? "failed" : "retry",
        workerId: worker,
        claimedAt: claim.occurredAt,
        finishedAt: end.occurredAt,
        executionMs: 1200,
      };
      await render([enqueued, recorded, end], type, false, [attempt]);
      expect(host.textContent).toContain("1.2 sExecuting");
      for (const mismatch of [
        { workerId: "another-worker" },
        { claimedAt: "2026-12-12T12:00:43.702Z" },
        { finishedAt: "2026-12-12T12:00:44.901Z" },
      ]) {
        await render([enqueued, recorded, end], type, false, [{ ...attempt, ...mismatch }]);
        expect(host.textContent).not.toContain("Executing");
      }
    },
  );

  it("shows the observed time until promotion, not the configured retry delay", async () => {
    const { host, render } = mount();
    await render([enqueued, claim, retry, { ...promoted, occurredAt: "2026-12-12T12:02:14.900Z" }]);
    const promotion = host.querySelector('[data-event="promoted"]')!;
    expect(promotion.previousElementSibling?.textContent).toBe("1 min 30 sTime until promotion");
  });

  it("keeps a retry in its attempt after the claim and attempt record expire", async () => {
    const { host, render, attempts } = mount();
    await render([retry, promoted, second], "retained", false, []);
    expect(host.textContent).toContain("Shown: 2 attempts · 1 claim");
    expect(attempts().map((group) => group.open)).toEqual([false, true]);
    const summary = attempts()[0]!.querySelector("summary")!;
    expect(summary.textContent).toContain("Attempt 1");
    expect(summary.textContent).toContain("Request timed out");
    expect(host.textContent).not.toMatch(/Executing|Waiting for claim|Claim 1/);
  });

  it("measures the full retry interval across throttled submissions only until promotion", async () => {
    const { host, render } = mount();
    const throttled = {
      ...enqueued,
      id: "throttle",
      type: "throttled",
      occurredAt: "2026-12-12T12:01:00.000Z",
      details: {},
    };
    const events = [enqueued, claim, retry, throttled, { ...throttled, id: "again" }];
    await render([...events, promoted, second]);
    const promotion = host.querySelector('[data-event="promoted"]')!;
    expect(promotion.previousElementSibling?.textContent).toBe("1 minTime until promotion");
    expect(host.querySelectorAll('[data-event="throttled"]')).toHaveLength(2);
    await render([...events, { ...promoted, attempt: 3 }]);
    expect(host.textContent).not.toContain("Time until promotion");
    await render([...events, second, { ...promoted, occurredAt: "2026-12-12T12:02:00.000Z" }]);
    expect(host.textContent).not.toContain("Time until promotion");
  });

  it.each(["lease_expired", "execution_timed_out"])(
    "shows a promotion interval once for a scheduled %s retry, never for an immediate one",
    async (type) => {
      const { host, render, attempts } = mount();
      const end = { ...retry, type, details: { next_state: "scheduled" } };
      const rejected = { ...enqueued, type: "signal_rejected", occurredAt: retry.occurredAt };
      const later = { ...promoted, id: "later", occurredAt: "2026-12-12T12:02:00.000Z" };
      await render([end, rejected, promoted, later], type, false, []);
      expect(attempts()).toHaveLength(1);
      expect(host.textContent?.match(/Time until promotion/g)).toHaveLength(1);
      await render(
        [{ ...end, details: { next_state: "ready" } }, rejected, promoted],
        type,
        false,
        [],
      );
      expect(host.textContent).not.toContain("Time until promotion");
    },
  );

  it("shows only recorded counts when retention, truncation or the fast tier can hide claims", async () => {
    const { host, render, attempts } = mount();
    const success = { ...claim, type: "succeeded", id: "success", details: { fence_token: "12" } };
    for (const events of [
      [claim, success],
      [enqueued, success],
      [enqueued, claim, success],
      [{ ...enqueued, details: { tier: "fast" } }, claim, success],
    ]) {
      await render(events, "partial", events.length === 3 && events[0] === enqueued);
      expect(host.textContent).toContain("Shown: 1 attempt");
      expect(host.textContent).not.toMatch(/Claim 1|0 claims/);
      expect(attempts()).toHaveLength(1);
    }
  });

  it("uses a recorded retry reason when there is no retry event, never a stack", async () => {
    const { host, render, attempts } = mount();
    await render([{ ...enqueued, details: { tier: "fast" } }, claim, second]);
    expect(attempts()[0]!.querySelector("summary")?.textContent).toContain("ServerUnavailable");
    expect(host.textContent).not.toContain("private stack");
  });

  it("keeps task events between two boundaries of one attempt in chronological order", async () => {
    const { host, render, attempts } = mount();
    const throttled = {
      ...enqueued,
      id: "throttle",
      type: "throttled",
      occurredAt: "2026-12-12T12:00:44.000Z",
      details: {},
    };
    const events = [enqueued, claim, throttled, retry, promoted, second];
    await render(events);
    expect(attempts()).toHaveLength(2);
    expect(attempts()[0]!.querySelector("summary")?.textContent).toContain("Request timed out");
    expect(attempts()[0]!.querySelector('[data-event="throttled"]')).not.toBeNull();
    expect(attempts()[0]!.querySelector('[data-event="promoted"]')).toBeNull();
    expect(
      Array.from(host.querySelectorAll("[data-event]"), (row) => row.getAttribute("data-event")),
    ).toEqual(events.map((event) => event.type));
  });

  it("keeps repeated claims together and numbered within a complete attempt", async () => {
    const { host, render, attempts } = mount();
    await render([enqueued, claim, { ...second, attempt: 1 }]);
    expect(attempts()).toHaveLength(1);
    expect(host.textContent).toContain("1 attempt · 2 claims");
    expect(host.textContent).toMatch(/Claim 1.*Claim 2/s);
    expect(host.textContent).toContain("Attempt 1 has 2 claims.");
  });

  it.each(["canceled", "lease_expired", "execution_timed_out"] as const)(
    "does not label time until %s as handler execution",
    async (type) => {
      const { host, render } = mount();
      const end = {
        ...claim,
        id: "end",
        type,
        occurredAt: "2026-12-15T12:00:43.700Z",
        details: { fence_token: "12", source: "immediate" },
      };
      const events = [enqueued, claim];
      if (type === "canceled") events.push({ ...retry, type: "wait_scheduled", details: {} });
      await render([...events, end], type, false, [
        {
          attempt: 1,
          outcome: type === "execution_timed_out" ? "timeout" : type,
          executionMs: 259_200_000,
        },
      ]);
      expect(host.textContent).not.toMatch(/Executing|Execution since| run|before any handler ran/);
      expect(host.querySelector(`[data-event="${type}"]`)).not.toBeNull();
    },
  );

  it("does not count a cancellation before a claim as another attempt", async () => {
    const { host, render, attempts } = mount();
    const canceled = { ...second, type: "canceled", details: { source: "immediate" } };
    await render([enqueued, { ...canceled, attempt: 1 }], "ready", false, []);
    expect(attempts()).toHaveLength(0);
    expect(host.textContent).not.toContain("1 attempt");
    await render([enqueued, claim, retry, canceled]);
    expect(attempts()).toHaveLength(1);
    expect(host.textContent).toContain("1 attempt · 1 claim");
    expect(host.textContent).not.toMatch(/Shown:|before any handler ran/);
  });

  it("requires a new claim after a suspension or release to show execution", async () => {
    const { host, render } = mount();
    for (const type of [
      "wait_scheduled",
      "released",
      "signal_waiting",
      "human_wait_created",
      "checkpoint_permit_scheduled",
    ]) {
      const pause = { ...claim, id: "pause", type, details: {} };
      const success = { ...retry, type: "succeeded", details: { fence_token: "12" } };
      await render([enqueued, claim, pause, success], type, false, [
        { attempt: 1, outcome: "succeeded", executionMs: 1200 },
      ]);
      expect(host.textContent).not.toMatch(/Executing|Execution since/);
    }
  });

  it("does not reconstruct missing claims or infer waits from event gaps", async () => {
    const { host, render } = mount();
    await render([retry, second], "truncated", true);
    expect(host.textContent).toContain("most recent ones");
    expect(host.textContent).toContain("Shown: 2 attempts · 1 claim");
    expect(host.querySelector(".boundary-timeline__interval")).toBeNull();
    await render([{ ...claim, occurredAt: enqueued.occurredAt }, retry]);
    expect(host.textContent).not.toContain("Executing");
  });
});
