import { MantineProvider, Table } from "@mantine/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  DashboardEventsPage,
  DashboardEventRow,
  DashboardTaskDetail,
} from "@stablemates/workhorse-dashboard-server/wire";
import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import { dashboardTaskEventTypes } from "@stablemates/workhorse-dashboard-server/wire";
import { DashboardClientContext } from "./core.js";
import { defaultEventsLocation, parseEventsLocation } from "./events-location.js";
import { taskStatusColors } from "./status-colors.js";

Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: () => null, setItem: () => undefined },
});

const newlyPersistedEventTypes = [
  "debounced",
  "debounce_rejected",
  "throttled",
  "checkpoint_permit_scheduled",
  "checkpoint_permit_elapsed",
  "dependency_blocked",
  "dependency_released",
  "dependency_failed",
  "dependency_canceled",
  "dependency_counter_repaired",
  "child_created",
  "child_joined",
  "children_created",
  "children_joined",
  "parent_linked",
  "human_wait_created",
  "human_wait_completed",
  "human_wait_replayed",
  "human_wait_rejected",
] as const;

function taskWithEvents(events: DashboardTaskDetail["events"]): DashboardTaskDetail {
  return {
    identity: { id: "task-1", type: "example", state: "scheduled" },
    events,
    truncated: { attempts: false, checkpoints: false, waits: false, events: false },
  } as DashboardTaskDetail;
}

/**
 * An `execution_timed_out` event as timeout_owned_v1 writes it when the task gets a next attempt. It
 * records the retry on the event itself, writes no retry_scheduled event, and does not copy the
 * policy into the details.
 */
function timedOut(id: string, delayMs: number, source: string) {
  return {
    id,
    attempt: 1,
    type: "execution_timed_out",
    details: {
      fence_token: "7",
      execution_timeout_ms: 30_000,
      next_state: delayMs === 0 ? "ready" : "scheduled",
      next_attempt: 2,
      retry_delay_ms: delayMs,
      retry_delay_source: source,
    },
    occurredAt: "2026-08-15T12:00:00.000Z",
  };
}

async function renderExport(
  name: "BoundaryTimeline" | "CoalescingSection",
  task: DashboardTaskDetail,
) {
  const dashboard = await import("./dashboard.js");
  const Component = dashboard[name];
  return renderToStaticMarkup(
    createElement(MantineProvider, null, createElement(Component, { task })),
  );
}

describe("dashboard event history", () => {
  it("places pagination beside the window selector and the page size after bottom pagination", async () => {
    const { EventsPage } = await import("./pages/events.js");
    const data = {
      capturedAt: "2026-08-16T12:00:00.000Z",
      window: "1h",
      windowSeconds: 3600,
      rangeStart: "2026-08-16T11:00:00.000Z",
      rangeEnd: "2026-08-16T12:00:00.000Z",
      events: [],
      page: 1,
      pageSize: 50,
      total: 101,
      retention: { taskEventDays: null, attemptHistoryDays: null },
    } satisfies DashboardEventsPage;
    const client = {
      taskFacets: async () => ({ queues: [], workers: [], taskTypes: [], tags: [] }),
    } as DashboardClient;
    const html = renderToStaticMarkup(
      createElement(
        MantineProvider,
        null,
        createElement(
          DashboardClientContext.Provider,
          { value: client },
          createElement(EventsPage, {
            data,
            query: defaultEventsLocation,
            setQuery: () => undefined,
            inspectEvent: () => undefined,
          }),
        ),
      ),
    );

    const windowSelector = html.indexOf(">Window<");
    const topPagination = html.indexOf('aria-label="Events pagination above table"');
    const topPageSize = html.indexOf('aria-label="Events per page above table"');
    const filters = html.indexOf('aria-label="Event filters"');
    const bottomPagination = html.indexOf('aria-label="Events pagination below table"');
    const bottomPageSize = html.indexOf('aria-label="Events per page below table"');

    expect(windowSelector).toBeGreaterThan(-1);
    expect(topPagination).toBeGreaterThan(windowSelector);
    expect(topPageSize).toBeGreaterThan(topPagination);
    expect(filters).toBeGreaterThan(topPageSize);
    expect(bottomPagination).toBeGreaterThan(filters);
    expect(bottomPageSize).toBeGreaterThan(bottomPagination);
  });

  it("caps the pager at the page the server accepts and offers to continue", async () => {
    const { EventsPage } = await import("./pages/events.js");
    const { dashboardPageMax } = await import("@stablemates/workhorse-dashboard-server/wire");
    const event = {
      id: "event:018f0000-0000-7000-8000-000000000044",
      kind: "event",
      recordId: "018f0000-0000-7000-8000-000000000044",
      taskId: "task-9",
      queue: "billing",
      taskType: "invoice.send",
      occurredAt: "2026-08-16T11:20:00.123Z",
      attempt: 1,
      type: "claimed",
      details: null,
      workerId: null,
      fenceToken: null,
      durationMs: null,
      errorMessage: null,
    } satisfies DashboardEventRow;
    const render = (page: number, setQuery: (next: unknown) => void = () => undefined) =>
      renderToStaticMarkup(
        createElement(
          MantineProvider,
          null,
          createElement(
            DashboardClientContext.Provider,
            {
              value: {
                taskFacets: async () => ({ queues: [], workers: [], taskTypes: [], tags: [] }),
              } as DashboardClient,
            },
            createElement(EventsPage, {
              data: {
                capturedAt: "2026-08-16T12:00:00.000Z",
                window: "1h",
                windowSeconds: 3600,
                rangeStart: "2026-08-16T11:00:00.000Z",
                rangeEnd: "2026-08-16T12:00:00.000Z",
                events: [event],
                page,
                pageSize: 25,
                count: "none",
                hasMore: true,
                total: page * 25 + 1,
                retention: { taskEventDays: null, attemptHistoryDays: null },
              } satisfies DashboardEventsPage,
              query: { ...defaultEventsLocation, page, pageSize: 25 },
              setQuery,
              inspectEvent: () => undefined,
            }),
          ),
        ),
      );

    expect(dashboardPageMax).toBe(100);
    // Short of the cap, the pager grows by one page while more events remain.
    expect(render(3)).not.toContain("Continue with older events");
    const last = render(dashboardPageMax);
    expect(last).not.toContain(`>${dashboardPageMax + 1}<`);
    expect(last).toContain(`>${dashboardPageMax}<`);
    expect(last).toContain("newest 2,500 events");
    expect(last).toContain(">Continue with older events<");
  });

  it("continues from the oldest event shown without losing ties at that instant", async () => {
    const { continueEventsRange } = await import("./pages/events.js");
    const range = { rangeStart: "2026-08-16T11:00:00.000Z", rangeEnd: "2026-08-16T12:00:00.000Z" };
    expect(continueEventsRange(range, "2026-08-16T11:20:00.123Z")).toEqual({
      from: "2026-08-16T11:00:00.000Z",
      to: "2026-08-16T11:20:00.124Z",
      skipsTies: false,
    });
  });

  it("always moves the range back, even when one instant fills every page", async () => {
    const { continueEventsRange } = await import("./pages/events.js");
    // The previous Continue ended the range 1 ms after this instant, and all 100 pages share it.
    // Ending there again would repeat the same window, so the range ends at the instant itself.
    const range = { rangeStart: "2026-08-16T11:00:00.000Z", rangeEnd: "2026-08-16T11:20:00.124Z" };
    expect(continueEventsRange(range, "2026-08-16T11:20:00.123Z")).toEqual({
      from: "2026-08-16T11:00:00.000Z",
      to: "2026-08-16T11:20:00.123Z",
      skipsTies: true,
    });
    // Nothing older than the range start exists in the range, so there is nothing to continue to.
    expect(
      continueEventsRange(
        { rangeStart: "2026-08-16T11:00:00.000Z", rangeEnd: "2026-08-16T11:00:00.001Z" },
        "2026-08-16T11:00:00.000Z",
      ),
    ).toBeNull();
  });

  it("validates and converts local custom event ranges", async () => {
    const { parseEventRange } = await import("./dashboard.js");
    const range = parseEventRange("2026-08-15T12:00", "2026-08-15T13:30");
    expect(range).toEqual({
      from: new Date("2026-08-15T12:00").toISOString(),
      to: new Date("2026-08-15T13:30").toISOString(),
    });
    expect(parseEventRange("", "2026-08-15T13:30")).toEqual({
      error: "Choose both a start and end time.",
    });
    expect(parseEventRange("2026-08-15T14:00", "2026-08-15T13:30")).toEqual({
      error: "The end time must be after the start time.",
    });
  });

  it("opens the event task in a new window without replacing the Events page", async () => {
    const { EventDetails } = await import("./dashboard.js");
    const event = {
      id: "event:018f0000-0000-7000-8000-000000000042",
      kind: "event",
      recordId: "018f0000-0000-7000-8000-000000000042",
      taskId: "task-123",
      queue: "billing",
      taskType: "invoice.send",
      occurredAt: "2026-08-16T12:00:00.000Z",
      attempt: 1,
      type: "claimed",
      details: null,
      workerId: null,
      fenceToken: null,
      durationMs: null,
      errorMessage: null,
    } satisfies DashboardEventRow;
    const html = renderToStaticMarkup(
      createElement(
        MantineProvider,
        null,
        createElement(EventDetails, {
          event,
          taskLinkHref: (taskId: string) => `/dashboard/tasks?task=${taskId}`,
        }),
      ),
    );

    expect(html).toContain('href="/dashboard/tasks?task=task-123"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('aria-label="Open task task-123 in a new window"');
  });

  it("offers every new lifecycle type as an Events feed filter", () => {
    expect(dashboardTaskEventTypes).toEqual(expect.arrayContaining(newlyPersistedEventTypes));
  });

  it("shows permit evidence without interpreting the wake time as a grant", async () => {
    const wakeAt = "2026-08-15T12:01:00.000Z";
    const types = ["checkpoint_permit_scheduled", "checkpoint_permit_elapsed"];
    const task = taskWithEvents(
      types.map((type) => ({
        id: type,
        attempt: 1,
        type,
        occurredAt: wakeAt,
        details: {
          name: "translate",
          budget: "provider",
          cost: 3,
          denial_count: 2,
          wake_at: wakeAt,
          fence_token: "42",
        },
      })),
    );
    const history = await renderExport("BoundaryTimeline", task);
    expect(history).toContain("Permit pending");
    expect(history).toContain("Permit check due");
    expect(history).toContain("translate · budget provider · cost 3 · denials 2");
    expect(history).not.toMatch(/granted|Wait elapsed/i);
  });

  it("shows the configured execution timeout between the deadline and the current target", async () => {
    const { TimingPolicyLine } = await import("./components/task-detail-durability.js");
    const { formatExact } = await import("./preferences.js");
    const task = taskWithEvents([]);
    const render = () =>
      renderToStaticMarkup(
        createElement(MantineProvider, null, createElement(TimingPolicyLine, { task })),
      );
    expect(render()).toContain("Time limits: No lifetime deadline and no execution timeout.");
    const deadlineAt = "2026-08-15T12:01:00.000Z";
    const attemptTimeoutAt = "2026-08-15T12:00:05.000Z";
    task.identity.deadlineAt = deadlineAt;
    task.identity.executionTimeoutMs = 5_000;
    task.current = { runtime: { attemptTimeoutAt } } as DashboardTaskDetail["current"];
    expect(render()).toContain(
      `deadline ${formatExact(deadlineAt)} · execution timeout 5.0 s · current timeout target ${formatExact(attemptTimeoutAt)}`,
    );
  });

  it("reads the current permit without history and never uses an earlier worker", async () => {
    const { CheckpointPermitLine } = await import("./components/task-detail-durability.js");
    const { lastTaskWorker } = await import("./components/task-detail-overview.js");
    const wakeAt = "2026-08-15T12:01:00.000Z";
    const task = taskWithEvents([]);
    const { formatExact } = await import("./preferences.js");
    const render = () =>
      renderToStaticMarkup(
        createElement(MantineProvider, null, createElement(CheckpointPermitLine, { task })),
      );
    task.current = {
      runtime: { attempt: 2, waitName: "permit:42" },
    } as DashboardTaskDetail["current"];
    expect(render()).not.toMatch(/permit:42|needs a permit/);
    task.current.runtime!.checkpointPermit = {
      name: "translate",
      budget: "provider",
      cost: 3,
      denialCount: 2,
      wakeAt,
    };
    const detail = render();
    expect(detail).toContain("Checkpoint translate needs a permit");
    expect(detail).toContain("Budget: provider · Cost: 3 · Denials: 2");
    expect(detail).toContain(formatExact(wakeAt));
    expect(detail).not.toContain("permit:42");
    expect(lastTaskWorker(task)).toBeNull();
    const event = { attempt: 2, occurredAt: wakeAt };
    task.events = [
      {
        ...event,
        id: "first",
        type: "claimed",
        details: { fence_token: "41", worker_id: "earlier" },
      },
      {
        ...event,
        id: "second",
        type: "claimed",
        details: { fence_token: "42", worker_id: "suspending" },
      },
      {
        ...event,
        id: "permit",
        type: "checkpoint_permit_scheduled",
        details: {
          fence_token: "42",
          name: "translate",
          wake_at: "2026-08-15T12:01:00.000999+00:00",
        },
      },
    ];
    expect(lastTaskWorker(task)).toBe("suspending");
    task.events.splice(1, 1);
    expect(lastTaskWorker(task)).toBeNull();
  });

  it("filters the Events feed by a repaired dependency counter and shows the repair source", async () => {
    // The drift repair writes this type from three places, and `source` names which one ran.
    expect(parseEventsLocation("?events=dependency_counter_repaired")).toEqual({
      ...defaultEventsLocation,
      types: ["dependency_counter_repaired"],
    });
    const { EventRow } = await import("./pages/events.js");
    const { eventTypeColor } = await import("./dashboard.js");
    expect(eventTypeColor("dependency_counter_repaired")).toBe("orange");
    const event = {
      id: "event:018f0000-0000-7000-8000-000000000043",
      kind: "event",
      recordId: "018f0000-0000-7000-8000-000000000043",
      taskId: "task-123",
      queue: "billing",
      taskType: "invoice.send",
      occurredAt: "2026-09-28T12:00:00.000Z",
      attempt: null,
      type: "dependency_counter_repaired",
      details: {
        source: "resolver",
        prerequisite_task_id: "parent-1",
        recorded_pending_prerequisites: 0,
        resolved_edges: 1,
        pending_edges: 0,
        dependency_rejected: false,
      },
      workerId: null,
      fenceToken: null,
      durationMs: null,
      errorMessage: null,
    } satisfies DashboardEventRow;
    const row = renderToStaticMarkup(
      createElement(
        MantineProvider,
        null,
        createElement(
          Table,
          null,
          createElement(
            Table.Tbody,
            null,
            createElement(EventRow, { event, inspectEvent: () => undefined }),
          ),
        ),
      ),
    );
    expect(row).toContain(">Task dependency counter repaired<");
    expect(row).toContain("source=resolver");
    // The row keeps its table role, so a screen reader still pairs each cell with its column.
    expect(row).not.toMatch(/<tr[^>]*role=/);
    expect(row).not.toMatch(/<tr[^>]*tabindex=/);
    expect(row).toMatch(
      /<td[^>]*><button[^>]*aria-label="Task dependency counter repaired event, inspect for invoice\.send"/,
    );

    const timeline = await renderExport(
      "BoundaryTimeline",
      taskWithEvents([
        {
          id: "repaired",
          attempt: null,
          type: event.type,
          details: event.details,
          occurredAt: event.occurredAt,
        },
      ]),
    );
    expect(timeline).toContain("Dependency counter repaired");
    expect(timeline).toContain("source=resolver");
  });

  it("renders known and future event types instead of dropping them", async () => {
    const html = await renderExport(
      "BoundaryTimeline",
      taskWithEvents([
        {
          id: "known",
          attempt: null,
          type: "dependency_blocked",
          details: { prerequisite_task_id: "parent-1" },
          occurredAt: "2026-08-15T12:00:00.000Z",
        },
        {
          id: "future",
          attempt: null,
          type: "future_boundary_added_by_sql",
          details: { reason: "new protocol" },
          occurredAt: "2026-08-15T12:01:00.000Z",
        },
      ]),
    );
    expect(html).toContain("Dependency blocked");
    expect(html).toContain("Future boundary added by sql");
    expect(html).toContain("parent-1");
    expect(html).toContain("new protocol");
  });

  it("attributes operator-initiated boundary events", async () => {
    const html = await renderExport(
      "BoundaryTimeline",
      taskWithEvents([
        {
          id: "cancel-request",
          attempt: 2,
          type: "cancel_requested",
          details: { requested_by: "operator@example.com", reason: "stuck deployment" },
          occurredAt: "2026-08-15T12:00:00.000Z",
        },
      ]),
    );

    expect(html).toContain("operator@example.com");
    expect(html).toContain("stuck deployment");
    expect(html).toContain(
      'title="attempt 2 · by operator@example.com · reason stuck deployment · awaiting handler',
    );
  });

  it("describes the retry of an execution timeout that schedules a next attempt", async () => {
    const immediate = await renderExport(
      "BoundaryTimeline",
      taskWithEvents([timedOut("timeout-immediate", 0, "execution-timeout-immediate")]),
    );
    expect(immediate).toContain("Immediate retry after timeout");
    expect(immediate).toContain("Immediate execution-timeout compatibility default");
    // The summary text holds the retry explanation, not only the hover title, and its class lets
    // it wrap on a narrow screen.
    expect(immediate).toMatch(
      /class="[^"]*boundary-timeline__summary[^"]*"[^>]*>[^<]*fence 7[^<]*Immediate retry after timeout/,
    );

    const exponential = {
      ...taskWithEvents([timedOut("timeout-policy", 20_000, "policy:exponential")]),
    };
    exponential.identity = {
      ...exponential.identity,
      retryPolicy: {
        type: "exponential",
        initialDelayMs: 20_000,
        multiplier: 2,
        maxDelayMs: 600_000,
      },
    } as DashboardTaskDetail["identity"];
    const withPolicy = await renderExport("BoundaryTimeline", exponential);
    expect(withPolicy).toContain("Exponential · 20s delay");
    expect(withPolicy).not.toContain("Default backoff");

    const terminal = await renderExport(
      "BoundaryTimeline",
      taskWithEvents([
        {
          id: "timeout-final",
          attempt: 3,
          type: "execution_timed_out",
          details: { fence_token: "9", execution_timeout_ms: 30_000, next_state: "failed" },
          occurredAt: "2026-08-15T12:00:00.000Z",
        },
      ]),
    );
    expect(terminal).not.toContain("retry after timeout");
    expect(terminal).not.toContain("Default backoff");
  });

  it("attributes a finalized cancellation to Workhorse", async () => {
    const html = await renderExport(
      "BoundaryTimeline",
      taskWithEvents([
        {
          id: "canceled",
          attempt: 2,
          type: "canceled",
          details: { source: "acknowledged" },
          occurredAt: "2026-08-15T12:01:00.000Z",
        },
      ]),
    );

    expect(html).toContain("Workhorse recorded");
    expect(html).not.toContain("PostgreSQL recorded");
  });

  it("gives the new Events feed categories meaningful colors", async () => {
    const { eventTypeColor } = await import("./dashboard.js");
    expect(eventTypeColor("dependency_blocked")).toBe(taskStatusColors.blocked);
    expect(eventTypeColor("dependency_released")).toBe("teal");
    expect(eventTypeColor("child_created")).toBe("blue");
    expect(eventTypeColor("human_wait_completed")).toBe("teal");
    expect(eventTypeColor("debounce_rejected")).toBe("orange");
  });

  it("explains debounce replacement using safe key evidence and absorbed counts", async () => {
    const html = await renderExport(
      "CoalescingSection",
      taskWithEvents([
        {
          id: "accepted",
          attempt: null,
          type: "enqueued",
          details: {
            debounce: {
              scope: "search",
              key_digest: "0123456789ab",
              key_length: 18,
              window_ms: 60000,
              schedule: "reset",
              expires_at: "2026-08-15T12:01:00.000Z",
            },
          },
          occurredAt: "2026-08-15T12:00:00.000Z",
        },
        {
          id: "absorbed",
          attempt: null,
          type: "debounced",
          details: {},
          occurredAt: "2026-08-15T12:00:30.000Z",
        },
        {
          id: "rejected",
          attempt: null,
          type: "debounce_rejected",
          details: { reason: "not_pending" },
          occurredAt: "2026-08-15T12:00:45.000Z",
        },
      ]),
    );
    expect(html).toContain("Debounce");
    expect(html).toContain(">Scope<");
    expect(html).toContain(">search</code>");
    expect(html).toContain(">Key digest<");
    expect(html).toContain(">0123456789ab</code>");
    expect(html).toContain("1 replaced enqueue");
    expect(html).toContain("1 rejected enqueue");
    expect(html).not.toContain("super-secret");
  });

  it("does not present rejected debounce settings as the task's accepted mode", async () => {
    const html = await renderExport(
      "CoalescingSection",
      taskWithEvents([
        {
          id: "rejected",
          attempt: null,
          type: "debounce_rejected",
          details: {
            reason: "incompatible_key_mode",
            debounce: {
              scope: "search",
              key_digest: "0123456789ab",
              key_length: 18,
              window_ms: 60000,
              schedule: "reset",
            },
          },
          occurredAt: "2026-08-15T12:00:45.000Z",
        },
      ]),
    );
    expect(html).not.toContain("coalescing-heading");
    expect(html).not.toContain(">search</code>");
  });
});
