import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  DashboardManagedQueueRow,
  DashboardQueuesPage,
} from "@stablemates/workhorse-dashboard-server/wire";
import { describeQueueTier, describeTierSwitch, queueTierActions } from "./queue-tier.js";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  },
});

function queueRow(overrides: Partial<DashboardManagedQueueRow> = {}): DashboardManagedQueueRow {
  return {
    queue: "mail",
    paused: false,
    scheduled: 0,
    ready: 0,
    active: 0,
    succeeded: 0,
    failed: 0,
    canceled: 0,
    terminalCountsApproximate: false,
    concurrencyPolicy: null,
    rateLimitPolicy: null,
    tier: "full",
    recordAttempts: false,
    recordClaims: false,
    ...overrides,
  };
}

function queuesPage(queues: DashboardManagedQueueRow[]): DashboardQueuesPage {
  return {
    capturedAt: "2026-09-27T12:00:00.000Z",
    queues,
    concurrencyPoliciesCapped: false,
    rateLimitPoliciesCapped: false,
    budgets: [],
    budgetsCapped: false,
    canPause: true,
    canPurge: true,
    canSetTier: true,
    canSetHistory: true,
  };
}

async function renderQueues(
  data: DashboardQueuesPage,
  confirmingQueue: string | null = null,
  tierCapabilities = { canSetTier: true, canSetHistory: true },
): Promise<string> {
  const { QueuesPage } = await import("./dashboard.js");
  return renderToStaticMarkup(
    createElement(
      MantineProvider,
      null,
      createElement(QueuesPage as never, {
        data,
        togglingQueue: null,
        purgingQueue: null,
        confirmingQueue,
        setQueuePaused: () => undefined,
        setConfirmingQueue: () => undefined,
        purgeQueue: () => undefined,
        changingQueue: null,
        tierCapabilities,
        setQueueTier: () => undefined,
        setQueueHistory: () => undefined,
      }),
    ),
  );
}

describe("queue counts", () => {
  it("marks only the states that need a qualifier", async () => {
    const html = await renderQueues(
      queuesPage([
        queueRow({
          succeeded: 63838,
          failed: 0,
          canceled: 1001,
          terminalCountsApproximate: true,
          countAccuracy: { succeeded: "estimate", canceled: "lowerBound" },
        }),
      ]),
    );
    expect(html).toContain("~63,838");
    expect(html).toContain("≥1,001");
    expect(html).not.toContain("~0");
  });

  it("uses the queue flag for an older host", async () => {
    const html = await renderQueues(queuesPage([queueRow({ terminalCountsApproximate: true })]));
    expect(html.match(/~0/g)).toHaveLength(3);
  });
});

describe("queue tier text", () => {
  it("names the full tier without a history line", () => {
    const tier = describeQueueTier(queueRow({ tier: "full" }));
    expect(tier.label).toBe("Full");
    expect(tier.historyLabel).toBeNull();
    expect(tier.title).toContain("records every attempt and claim");
  });

  it("says a fast-tier queue with both settings off keeps no history", () => {
    const tier = describeQueueTier(queueRow({ tier: "fast" }));
    expect(tier.label).toBe("Fast");
    expect(tier.historyLabel).toBe("No history");
    expect(tier.title).toContain("keeps no attempt history");
  });

  it("lists the history a fast-tier queue records", () => {
    expect(describeQueueTier(queueRow({ tier: "fast", recordAttempts: true })).historyLabel).toBe(
      "Records attempts",
    );
    expect(describeQueueTier(queueRow({ tier: "fast", recordClaims: true })).historyLabel).toBe(
      "Records claims",
    );
    const both = describeQueueTier(
      queueRow({ tier: "fast", recordAttempts: true, recordClaims: true }),
    );
    expect(both.historyLabel).toBe("Records attempts, claims");
    expect(both.title).toContain("records attempts and claims");
  });

  it("does not guess a tier the installed schema does not report", () => {
    const tier = describeQueueTier({});
    expect(tier.label).toBe("—");
    expect(tier.historyLabel).toBeNull();
    expect(tier.title).toContain("does not report queue tiers");
  });
});

describe("queues page tier column", () => {
  it("shows each queue's tier and a fast queue's history", async () => {
    const markup = await renderQueues(
      queuesPage([
        queueRow({ queue: "mail", tier: "full" }),
        queueRow({ queue: "events", tier: "fast", recordClaims: true }),
      ]),
    );
    expect(markup).toContain(">Tier<");
    expect(markup).toContain(">. Full tier: Workhorse records every attempt");
    expect(markup).toContain(">Fast<");
    expect(markup).toContain(">Records claims<");
  });

  it("renders a dash when the schema predates tier reporting", async () => {
    const { tier: _tier, recordAttempts: _attempts, recordClaims: _claims, ...legacy } = queueRow();
    const markup = await renderQueues(queuesPage([legacy]));
    expect(markup).toContain("does not report queue tiers");
  });
});

describe("queue tier actions", () => {
  const capable = { canSetTier: true, canSetHistory: true };

  it("offers the other tier and the history of a fast-tier queue", () => {
    const actions = queueTierActions(queueRow({ tier: "fast", recordClaims: true }), capable);
    expect(actions.map((action) => [action.id, action.label, action.unavailable])).toEqual([
      ["tier", "Move to the full tier", null],
      ["recordAttempts", "Record attempts", null],
      ["recordClaims", "Stop recording claims", null],
    ]);
  });

  it("keeps the history actions of a full-tier queue disabled with the reason", () => {
    const [tier, attempts, claims] = queueTierActions(queueRow({ tier: "full" }), capable);
    expect(tier?.label).toBe("Move to the fast tier");
    expect(tier?.unavailable).toBeNull();
    expect(attempts?.unavailable).toContain("records attempts and claims regardless");
    expect(claims?.unavailable).toContain("records attempts and claims regardless");
  });

  it("states that the host cannot change the tier or history", () => {
    const actions = queueTierActions(queueRow({ tier: "fast" }), {
      canSetTier: false,
      canSetHistory: false,
    });
    expect(actions[0]?.unavailable).toBe("This host cannot change the tier of a queue.");
    expect(actions[1]?.unavailable).toBe("This host cannot change the history of a queue.");
  });

  it("disables every action when the schema does not report tiers", () => {
    for (const action of queueTierActions({}, capable)) {
      expect(action.unavailable).toContain("does not report queue tiers");
    }
  });
});

describe("tier switch outcome", () => {
  it("confirms a switch", () => {
    const fast = describeTierSwitch("mail", "fast", "set");
    expect(fast).toMatchObject({ title: "Queue tier changed", tone: "success" });
    expect(fast.message).toContain("mail is on the fast tier");
    expect(describeTierSwitch("mail", "full", "set").message).toContain("full tier");
  });

  it("names the guard that refused a switch", () => {
    const live = describeTierSwitch("mail", "fast", "live_tasks");
    expect(live).toMatchObject({ title: "Queue tier not changed", tone: "failure" });
    expect(live.message).toContain("still holds tasks that are not finished");
    expect(describeTierSwitch("mail", "fast", "concurrency_policy").message).toContain(
      "has a concurrency policy",
    );
    expect(describeTierSwitch("mail", "fast", "rate_limit_policy").message).toContain(
      "has a rate-limit policy",
    );
  });
});

describe("queues page tier menu", () => {
  it("offers a tier and history menu on each row", async () => {
    const markup = await renderQueues(queuesPage([queueRow({ queue: "events", tier: "fast" })]));
    expect(markup).toContain('aria-label="Tier and history for events"');
    expect(markup).toContain("from the queue&#x27;s menu in the Actions column");
  });
});

/** Whether the one control with this accessible label renders with the disabled attribute. */
function disabledControl(markup: string, label: string): boolean {
  const tags = markup.match(/<(?:button|input)\b[^>]*>/g) ?? [];
  const matching = tags.filter((tag) => tag.includes(`aria-label="${label}"`));
  expect(matching).toHaveLength(1);
  return /\sdisabled=""/.test(matching[0] ?? "");
}

describe("queues page capability flags", () => {
  const readOnly = { canPause: false, canPurge: false, canSetTier: false, canSetHistory: false };

  it("keeps every queue action available on a writable host", async () => {
    const markup = await renderQueues(queuesPage([queueRow({ queue: "mail" })]));
    expect(markup).not.toContain("This host does not provide");
    expect(disabledControl(markup, "Clear mail")).toBe(false);
    expect(disabledControl(markup, "Pause mail")).toBe(false);
  });

  it("disables pause and clear and states the reason on a read-only host", async () => {
    const markup = await renderQueues({
      ...queuesPage([queueRow({ queue: "mail" })]),
      ...readOnly,
    });
    expect(markup).toContain(
      "This host does not provide the pause, clear, tier switch and history change actions for queues, so those controls are disabled.",
    );
    expect(disabledControl(markup, "Clear mail")).toBe(true);
    expect(disabledControl(markup, "Pause mail")).toBe(true);
  });

  it("does not offer an open Clear confirmation after the host stops providing purge", async () => {
    const page = queuesPage([queueRow({ queue: "mail" })]);
    expect(await renderQueues(page, "mail")).toContain("Confirm clear");

    const markup = await renderQueues({ ...page, canPurge: false }, "mail");
    expect(markup).not.toContain("Confirm clear");
    expect(disabledControl(markup, "Clear mail")).toBe(true);
  });

  it("names only the action that the host does not provide", async () => {
    const markup = await renderQueues({
      ...queuesPage([queueRow({ queue: "mail" })]),
      canPurge: false,
    });
    expect(markup).toContain(
      "This host does not provide the clear action for queues, so those controls are disabled.",
    );
    expect(disabledControl(markup, "Pause mail")).toBe(false);
    expect(disabledControl(markup, "Clear mail")).toBe(true);
  });
});

/**
 * Mount the whole Queues page with each tier menu open.
 *
 * A static render does not show a closed Mantine menu, and this package has no DOM test
 * environment. The mock keeps every Mantine menu part and the page code. It only opens each menu
 * and renders it in place instead of in a portal.
 */
describe("queues page tier menu with the menu open", () => {
  beforeAll(() => {
    vi.resetModules();
    vi.doMock("./dropdown-activity.js", async () => {
      const actual =
        await vi.importActual<typeof import("./dropdown-activity.js")>("./dropdown-activity.js");
      const { Menu: MantineMenu } =
        await vi.importActual<typeof import("@mantine/core")>("@mantine/core");
      const OpenMenu = ({
        blocksRefresh: _blocksRefresh,
        ...props
      }: Parameters<typeof actual.Menu>[0]) =>
        createElement(MantineMenu, {
          ...props,
          opened: true,
          withinPortal: false,
          transitionProps: { duration: 0 },
        });
      return { ...actual, Menu: Object.assign(OpenMenu, MantineMenu) };
    });
  });

  afterAll(() => {
    vi.doUnmock("./dropdown-activity.js");
    vi.resetModules();
  });

  const fastQueue = queuesPage([queueRow({ queue: "events", tier: "fast" })]);
  const menuLabels = ["Move to the full tier", "Record attempts", "Record claims"];

  /** Every menu item label with the same disabled state. */
  function allMenuItems(disabled: boolean): Record<string, boolean> {
    return Object.fromEntries(menuLabels.map((label) => [label, disabled]));
  }

  /** Each menu item label with the disabled state that the static markup gives it. */
  function menuItems(markup: string): Map<string, boolean> {
    const items = new Map<string, boolean>();
    for (const [tag, body] of markup.matchAll(
      /<button[^>]*role="menuitem"[^>]*>([\s\S]*?)<\/button>/g,
    )) {
      const label = menuLabels.find((candidate) => body?.includes(`>${candidate}<`));
      if (label !== undefined)
        items.set(label, /\sdisabled=""/.test(tag.slice(0, tag.indexOf(">"))));
    }
    expect([...items.keys()].toSorted()).toEqual(menuLabels.toSorted());
    return items;
  }

  it("enables each tier and history action when the server and the client allow it", async () => {
    const items = menuItems(await renderQueues(fastQueue));

    expect(Object.fromEntries(items)).toEqual(allMenuItems(false));
  });

  it("disables each tier and history action with the reason when the server flags are false", async () => {
    const markup = await renderQueues({ ...fastQueue, canSetTier: false, canSetHistory: false });
    const items = menuItems(markup);

    expect(Object.fromEntries(items)).toEqual(allMenuItems(true));
    expect(markup).toContain("This host cannot change the tier of a queue.");
    expect(markup).toContain("This host cannot change the history of a queue.");
  });

  it("disables only the tier action when only canSetTier is false", async () => {
    const items = menuItems(await renderQueues({ ...fastQueue, canSetTier: false }));

    expect(items.get("Move to the full tier")).toBe(true);
    expect(items.get("Record attempts")).toBe(false);
    expect(items.get("Record claims")).toBe(false);
  });

  it("disables each tier and history action when the client has no such method", async () => {
    const markup = await renderQueues(fastQueue, null, { canSetTier: false, canSetHistory: false });
    const items = menuItems(markup);

    expect(Object.fromEntries(items)).toEqual(allMenuItems(true));
    expect(markup).toContain("This host cannot change the tier of a queue.");
  });
});
