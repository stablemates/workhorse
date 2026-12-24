import { readFileSync } from "node:fs";

import { MantineProvider, Table } from "@mantine/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DashboardTaskRow } from "./wire.js";
import { taskEventsLinkProps } from "./task-events-link.js";
import { initialTaskFacetStates } from "./task-facets.js";

Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: () => null, setItem: () => undefined },
});

function render(component: unknown, props: Record<string, unknown>): string {
  return renderToStaticMarkup(
    createElement(MantineProvider, null, createElement(component as never, props)),
  );
}

describe("task indicators", () => {
  const task: DashboardTaskRow = {
    id: "invoice-123",
    queue: "billing",
    type: "billing.invoice",
    state: "ready",
    blockedReason: null,
    prerequisiteTaskIds: [],
    priority: 7,
    keyed: true,
    enqueueMode: "throttle",
    attempt: 1,
    maxAttempts: 1,
    retryPolicy: null,
    cancellation: null,
    runAt: null,
    workerId: null,
    lastWorkerId: null,
    finishedAt: null,
    errorMessage: null,
    createdAt: "2026-09-20T12:00:00Z",
    updatedAt: "2026-09-20T12:00:00Z",
    durability: null,
    waitName: null,
    wakeAt: null,
    wait: null,
    signalWait: null,
    humanWait: null,
    tags: [],
    featureHints: { queuePaused: true, hasBatch: true },
  };

  it("omits zero priority and puts a three-digit priority inside one flag tile", async () => {
    const { TaskFeatureStrip } = await import("./components/task-feature-list.js");
    const plain = { ...task, keyed: false, enqueueMode: null, featureHints: {}, priority: 0 };
    expect(render(TaskFeatureStrip, { task: plain })).not.toContain("task-feature-strip");
    const html = render(TaskFeatureStrip, { task: { ...plain, priority: 100 } });
    expect(html).toContain('aria-label="Indicators: Configured: Priority 100"');
    expect(html.match(/class="task-feature-icon"/g)).toHaveLength(1);
    expect(html).toMatch(/data-indicator="priority"[^>]*><svg.*<\/svg>100<\/span>/);
    expect(html.match(/<button/g)).toHaveLength(1);
  });

  it("shows four indicators instead of a +1 and names their meanings", async () => {
    const { TaskFeatureStrip } = await import("./components/task-feature-list.js");
    const html = render(TaskFeatureStrip, { task });
    expect(html.match(/class="task-feature-icon"/g)).toHaveLength(4);
    expect(html).not.toContain("task-feature-strip__more");
    expect(html).toContain("Waiting now: Queue paused");
    expect(html).toContain("Configured: Priority 7");
    expect(html).toContain("Configured: Throttle");
    expect(html).toContain("Recorded: Batch");
    expect(html).toContain('aria-haspopup="dialog"');
  });

  it("reserves a flag tile after two waits and counts the displaced wait in +N", async () => {
    const { TaskFeatureStrip } = await import("./components/task-feature-list.js");
    const crowded = {
      ...task,
      priority: 15,
      featureHints: {
        ...task.featureHints,
        budgetName: "invoice-api",
        budgetCost: 3,
        budgetRateLimit: 1,
        budgetRateIntervalMs: 1500,
        budgetBurst: 1,
        cooldownUntil: task.updatedAt,
      },
    };
    const strip = render(TaskFeatureStrip, { task: crowded });
    expect(Array.from(strip.matchAll(/data-indicator="([^"]+)"/g), (match) => match[1])).toEqual([
      "cooldown",
      "budget-shortage",
      "priority",
    ]);
    expect(strip).toContain("Waiting now: Queue paused; Configured: Priority 15");
    expect(strip).toContain("</svg>15</span>");
    expect(strip).toContain(">+6<");
  });

  it("keeps hidden indicators in the named trigger and the full grouped list", async () => {
    const { TaskFeatureStrip, TaskFeatureList } = await import("./components/task-feature-list.js");
    const { taskFeatures } = await import("./task-features.js");
    const crowded = { ...task, featureHints: { ...task.featureHints, budgetName: "invoice-api" } };
    const strip = render(TaskFeatureStrip, { task: crowded });
    expect(strip.match(/class="task-feature-icon"/g)).toHaveLength(3);
    expect(strip).toContain(">+2<");
    expect(strip).toContain("Recorded: Batch");
    const features = taskFeatures(crowded);
    const list = render(TaskFeatureList, { features });
    expect(list.match(/<li>/g)).toHaveLength(5);
    expect(list).toContain(">Waiting now<");
    expect(list).toContain(">Configured<");
    expect(list).toContain(">Recorded<");
    expect(list).toContain(">Priority 7<");
    expect(list).not.toContain("</svg>7</span>");
    for (const feature of features) {
      expect(list).toContain(`>${feature.label}<`);
      expect(list).toContain(`>${feature.description}<`);
    }
  });

  it.each([false, true])(
    "keeps a single indicator button outside the task button (compact: %s)",
    async (compact) => {
      const { TaskListRow } = await import("./components/task-row.js");
      const row = createElement(TaskListRow, {
        task,
        compact,
        pendingAction: null,
        shownAt: Date.parse(task.updatedAt),
        timeZone: "UTC",
        eventsHref: "/events?task=invoice-123",
        onOpen: () => undefined,
        onAction: () => undefined,
        canRunNow: true,
        canCompleteHumanWait: false,
      });
      const html = render(Table, { children: createElement(Table.Tbody, null, row) });
      const taskCell = html.slice(
        html.indexOf("task-table__col--task"),
        html.indexOf("task-table__col--tags"),
      );
      expect(taskCell).not.toContain(">P7<");
      expect(taskCell).toContain("Configured: Priority 7");
      expect(taskCell.match(/<\/svg>7<\/span>/g)).toHaveLength(1);
      expect(taskCell).not.toContain(">Throttle<");
      expect(taskCell.match(/aria-label="Indicators:/g)).toHaveLength(1);
      expect(taskCell.indexOf("</button>")).toBeLessThan(taskCell.indexOf("task-feature-strip"));
      expect(taskCell.includes("task-table__col--features")).toBe(!compact);
      expect(taskCell.match(/<\/td>/g)).toHaveLength(compact ? 1 : 2);
    },
  );
});

describe("task listing identity", () => {
  it("links a task menu to its exact Events feed in a new window", () => {
    expect(
      taskEventsLinkProps(
        "3f1c0c8e-0000-4000-8000-000000000001",
        "/dashboard/events?task=3f1c0c8e-0000-4000-8000-000000000001",
      ),
    ).toEqual({
      href: "/dashboard/events?task=3f1c0c8e-0000-4000-8000-000000000001",
      target: "_blank",
      rel: "noopener noreferrer",
      "aria-label": "View all events for task 3f1c0c8e-0000-4000-8000-000000000001 in a new window",
    });
  });

  it("keeps the display name on one line and exposes the full name as its title", async () => {
    const { TaskName } = await import("./dashboard.js");
    const html = render(TaskName, {
      type: "billing.customer.invoice.reconciliation.requested",
      queue: "billing",
    });

    expect(html).toContain('title="customer.invoice.reconciliation.requested"');
    expect(html).toContain("flex:1");
    expect(html).toContain("max-width:100%");
    expect(html).toContain("white-space:nowrap");
    expect(html).toContain("text-overflow:ellipsis");
  });

  it("renders tags as separate badges and exposes the full list on hover", async () => {
    const { TaskTags, TaskTagsTooltipContent } = await import("./dashboard.js");
    const tags = ["billing", "weekly", "durable-checkpoint"];
    const html = render(TaskTags, {
      tags,
    });
    const tooltipHtml = render(TaskTagsTooltipContent, { tags });

    expect(html.match(/mantine-Badge-root/g)).toHaveLength(3);
    expect(html).toContain('aria-label="Tags: billing, weekly, durable-checkpoint"');
    expect(tooltipHtml).toContain("<ul");
    expect(tooltipHtml.match(/<li/g)).toHaveLength(3);
    expect(html).toContain("white-space:nowrap");
    expect(html).toContain("overflow:hidden");
    expect(html).toContain("durable-checkpoint");
  });

  it("uses a named button to open task details from the table", async () => {
    const { TaskOpenButton } = await import("./task-table-ui.js");
    const html = render(TaskOpenButton, {
      taskId: "task-123",
      taskType: "billing.invoice",
      onOpen: () => undefined,
      children: "Invoice",
    });

    expect(html).toContain("<button");
    expect(html).toContain('id="task-open-task-123"');
    expect(html).toContain('aria-label="View task billing.invoice, task-123"');
  });

  it("keeps ordering out of the filters and beside the page size", async () => {
    const { TaskListingFilters, TaskSortSelect } = await import("./dashboard.js");
    const html = render(TaskListingFilters, {
      selected: { tags: [], queues: ["billing", "mail"], workers: [], taskTypes: [] },
      searchInput: "",
      setSearchInput: () => undefined,
      taskFacets: {
        states: initialTaskFacetStates,
        load: () => undefined,
      },
      updateLocation: () => undefined,
    });

    // Each selected value has a pill, so the row shows a filter with several values in full.
    expect(html).toContain(">billing<");
    expect(html).toContain(">mail<");
    expect(html).not.toContain('aria-label="Filter tasks by exact priority"');
    // Ordering selects nothing out of the list, so it left the filter row for the toolbar, where
    // it stands next to the page size: both describe how one selection is presented.
    expect(html).not.toContain('aria-label="Sort tasks"');
    expect(render(TaskSortSelect, { sort: "updated", updateLocation: () => undefined })).toContain(
      'aria-label="Sort tasks"',
    );

    const page = readFileSync(new URL("./pages/tasks.tsx", import.meta.url), "utf8");
    expect(page.indexOf("<TaskSortSelect")).toBeLessThan(
      page.indexOf('aria-label="Tasks per page"'),
    );
  });

  it("states task state without relying on badge color", async () => {
    const { StatusBadge } = await import("./status-badge.js");
    const html = render(StatusBadge, { state: "failed" });

    expect(html).toContain(">Status: failed<");
    expect(html).not.toContain('role="status"');
  });
});
