import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { MantineProvider } from "@mantine/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: () => null, setItem: () => undefined },
});
const { ClaimBudgetSection } = await import("./components/task-detail-budget.js");
const { BoundaryTimeline } = await import("./components/boundary-timeline.js");
const { formatExact } = await import("./preferences.js");

const current = {
  defined: true,
  rateLimit: 1,
  rateIntervalMs: 15_000,
  burst: 4,
  availableTokens: 1,
  cooldownUntil: null,
  tokensReadyAt: "2026-12-12T13:00:30Z",
  maxActive: null,
  atCapacity: null,
};
const budget = {
  name: "catalog-pages",
  cost: 3,
  current,
} satisfies DashboardTaskDetail["claimBudget"];
const recorded = {
  name: "catalog-pages",
  cost: 1,
  rate_limit: 1,
  rate_interval_ms: 15_000,
  burst: 1,
  ready_wait_ms: 33_000,
  rate_wait_ms: 15_000,
};
const finished = { attempt: 2, outcome: "succeeded", elapsedMs: 55_000, executionMs: 132 };

function event(type: string, fence: string, evidence?: unknown, attempt = 2) {
  return {
    id: `${type}-${fence}`,
    attempt,
    type,
    details:
      evidence === undefined
        ? { fence_token: fence }
        : { fence_token: fence, claim_budget: evidence },
    occurredAt: "2026-12-12T13:01:00Z",
  };
}

function render(claimBudget: unknown, events: DashboardTaskDetail["events"] = [], state = "ready") {
  const task = {
    identity: { state },
    claimBudget,
    events,
    attempts: [finished],
    truncated: { events: false },
  } as DashboardTaskDetail;
  return renderToStaticMarkup(
    createElement(
      MantineProvider,
      null,
      createElement(ClaimBudgetSection, { task }),
      createElement(BoundaryTimeline, { task }),
    ),
  );
}

describe("claim budget in task details", () => {
  it("compares the full cost with whole tokens and labels the refill as an estimate", () => {
    const html = render(budget);
    expect(html).toContain('aria-labelledby="claim-budget-heading"');
    expect(html).toContain(">Claim budget<");
    expect(html).toContain(">catalog-pages</code>");
    expect(html).toContain(">Cost 3 tokens<");
    expect(html).toContain(">Not enough tokens for the full cost.<");
    expect(html).toContain("1 token every 15 s · burst 4 · 1 token available");
    expect(html).toContain(
      `Estimated refill for the full cost: ${formatExact(current.tokensReadyAt)}. This is not a start time.`,
    );
  });

  it("distinguishes the end of cooldown from the refill for the full cost", () => {
    const cooldownUntil = "2026-12-12T13:00:15Z";
    const html = render({ ...budget, current: { ...current, availableTokens: 0, cooldownUntil } });
    expect(html).toContain(`Cooldown stops refill until ${formatExact(cooldownUntil)}.`);
    expect(html).toContain(formatExact(current.tokensReadyAt));
    expect(html).not.toContain("Not enough tokens");
  });

  it("does not offer a refill when the full cost exceeds the burst", () => {
    const html = render({ ...budget, cost: 5 });
    expect(html).toContain("The cost exceeds the burst. A refill cannot cover the cost.");
    expect(html).not.toContain("Estimated refill");
  });

  it("requires positive evidence of concurrency pressure and distinguishes a missing policy", () => {
    const concurrency = { defined: true, rateLimit: null, maxActive: 2, atCapacity: true };
    const full = render({ ...budget, current: concurrency });
    expect(full).toContain("The budget has reached its concurrency limit.");
    expect(full).toContain("No rate limit · up to 2 active");
    const unknown = render({ ...budget, current: { ...concurrency, atCapacity: null } });
    expect(unknown).toContain("No confirmed blocker in this budget.");
    const missing = render({ ...budget, current: { ...current, defined: false } });
    expect(missing).toContain("No policy is defined. This budget adds no limit.");
    expect(missing).not.toContain("every");
  });

  it("does not guess a blocker from invalid, absent or unrelated data", () => {
    expect(render({ name: {}, cost: 1 })).not.toContain("Claim budget");
    expect(render({ name: "catalog-pages", cost: 1 })).toContain(
      "Current budget status is unknown.",
    );
    const html = render({
      ...budget,
      current: { ...current, availableTokens: "0", cooldownUntil: "invalid", futureField: true },
    });
    expect(html).toContain("No confirmed blocker in this budget.");
    expect(html).not.toMatch(/futureField|Cooldown|Not enough|Estimated refill/);
    expect(render(budget, [], "scheduled")).not.toContain("every");
  });
});

describe("claim budget in Task history", () => {
  it("shows the recorded wait and final execution separately without using the live policy", () => {
    const html = render(
      { ...budget, cost: 1, current: { ...current, rateLimit: 90 } },
      [event("claimed", "7", recorded), event("succeeded", "7")],
      "succeeded",
    );
    expect(html).toContain(">Claim budget<");
    expect(html).toContain(
      "The <code>catalog-pages</code> budget lacked tokens for <strong>at least 15 s</strong> of this wait.",
    );
    expect(html).toContain("<dt>Claim cost</dt><dd>1 token</dd>");
    expect(html).toContain("<dt>Refill rate</dt><dd>1 token every 15 s</dd>");
    expect(html).toContain("<dt>Burst</dt><dd>1 token</dd>");
    expect(html).not.toMatch(/90 tokens|55\.0 s|Estimated refill|denial|claim_budget/);
    expect(html).toMatch(/>33 s<.*Waiting for claim.*>Claimed<.*>132 ms<.*Executing.*>Succeeded</s);
  });

  it("keeps each wait with its claim and never rounds a lower bound up", () => {
    const html = render(undefined, [
      event("claimed", "6", { ...recorded, ready_wait_ms: 100, rate_wait_ms: null }),
      event("claimed", "7", { ...recorded, rate_wait_ms: 14_999 }),
      event("succeeded", "7"),
    ]);
    expect(html).toMatch(/>100 ms<.*>Claimed<.*>33 s<.*at least 14\.9 s.*>Claimed</s);
    expect(html.match(/Executing/g)).toHaveLength(1);
    expect(html.match(/lacked tokens/g)).toHaveLength(1);
    expect(html).toContain("more than one claim for the same attempt");
  });

  it("omits zero units and rounds the shortage down just before an hour", () => {
    const html = render(undefined, [
      event("claimed", "7", { ...recorded, ready_wait_ms: 3_600_000, rate_wait_ms: 3_599_999 }),
    ]);
    expect(html).toContain(">1 hr<");
    expect(html).toContain("at least 59 min 59 s");
  });

  it.each([
    [119_000, "1 min 59 s"],
    [7_140_000, "1 hr 59 min"],
    [71 * 3_600_000, "2 days 23 hr"],
  ])("keeps the second unit of a %i ms ready wait", (wait, label) => {
    const html = render(undefined, [event("claimed", "7", { ...recorded, ready_wait_ms: wait })]);
    expect(html).toContain(`>${label}<`);
  });

  it("does not attach execution to another attempt or a superseded claim", () => {
    const earlier = event("claimed", "6", recorded);
    expect(render(undefined, [earlier, event("succeeded", "7")])).not.toContain("Executing");
    expect(
      render(undefined, [earlier, event("claimed", "7", recorded), event("succeeded", "6")]),
    ).not.toContain("Executing");
    expect(render(undefined, [earlier, event("succeeded", "6", undefined, 1)])).not.toContain(
      "Executing",
    );
    expect(
      render(undefined, [
        event("claimed", "7", recorded, 1),
        event("succeeded", "7", undefined, 1),
      ]),
    ).not.toContain("Executing");
  });

  it("shows known execution for legacy claims but does not infer a wait or rate", () => {
    const events = [event("claimed", "7"), event("succeeded", "7")];
    const legacy = render(undefined, events);
    expect(legacy).toContain(">Claimed<");
    expect(legacy).toContain(">132 ms<");
    expect(legacy).not.toMatch(/Claim budget|Waiting for claim/);
    expect(render(budget, events, "succeeded")).not.toMatch(
      /every|Waiting for claim|lacked tokens/,
    );
  });

  it("keeps other fallback details when the claim budget is malformed", () => {
    const html = render(undefined, [
      {
        ...event("claimed", "7"),
        details: { claim_budget: { name: "opaque", cost: "1" }, source: "scheduler" },
      },
    ]);
    expect(html).toContain("source=scheduler");
    expect(html).not.toMatch(/claim_budget|opaque|Waiting for claim/);
  });

  it("does not dump malformed budget data or infer a token shortage from missing measurements", () => {
    const html = render(undefined, [
      {
        ...event("claimed", "1"),
        details: { claim_budget: { name: "opaque", cost: "1", unknown: true } },
      },
      event("claimed", "2", { ...recorded, rate_wait_ms: 34_000, unknown: true }),
      event("claimed", "3", { ...recorded, ready_wait_ms: -1 }),
      event("claimed", "4", { name: "old", cost: 2 }),
    ]);
    expect(html).not.toMatch(/claim_budget|opaque|unknown|lacked tokens|undefined|NaN/);
    expect(html.match(/Waiting for claim/g)).toHaveLength(1);
    expect(html).toContain(">33 s<");
    expect(html).toContain("<dt>Budget</dt><dd>old</dd>");
    expect(html).toContain("<dt>Claim cost</dt><dd>2 tokens</dd>");
  });
});
