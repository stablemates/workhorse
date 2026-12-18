import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ActionFilter } from "../entrypoints/panel/action-filter.js";
import { App } from "../entrypoints/panel/app.js";
import { TaskButton, TaskDetails } from "../entrypoints/panel/task-details.js";
import {
  createController,
  type HistoryRead,
  type Panel,
  type PanelView,
} from "../src/controller.js";
import type { Links } from "../src/links.js";
import type { Snapshot } from "../src/protocol.js";
import { filtered } from "../src/recording.js";

const task: Snapshot["tasks"][number] = {
  id: crypto.randomUUID(),
  type: "send_receipt",
  queue: "orders",
  state: "ready",
  attempt: 2,
  createdAt: "2026-12-14T01:02:03.123456Z",
  updatedAt: "2026-12-14T01:02:04.000001Z",
  finishedAt: null,
  queueTier: "full",
  recordAttempts: false,
  recordClaims: false,
};

const api = {
  readHistory: vi.fn<Panel["readHistory"]>(async () => {}),
  clearHistory: vi.fn<Panel["clearHistory"]>(),
};

function render(fields: Partial<typeof task>, links?: Links, history?: HistoryRead) {
  return renderToStaticMarkup(
    <TaskDetails
      task={{ ...task, ...fields }}
      links={links}
      api={api}
      history={history}
      onClose={() => {}}
    />,
  );
}

function attempts(intervals: [string, string, string?][]) {
  const taskId = task.id;
  return render({}, undefined, {
    taskId,
    kind: "attempts",
    result: {
      taskId,
      readAt: task.updatedAt,
      truncated: false,
      attempts: intervals.map(([startedAt, finishedAt, claimedAt = startedAt]) => ({
        attempt: 2,
        outcome: "retry",
        startedAt,
        claimedAt,
        finishedAt,
      })),
    },
  });
}

describe("attempt waterfall", () => {
  it("uses one scale for the returned records, not the task age or the latest claim", () => {
    const html = attempts([
      ["2026-12-14T01:02:03.000000Z", "2026-12-14T01:02:04.000000Z"],
      ["2026-12-14T01:02:00.000000Z", "2026-12-14T01:02:02.000000Z", "2026-12-14T01:02:01.900000Z"],
    ]);
    expect(html).toContain("Start +3 s");
    expect(html).toContain("2 s elapsed");
    expect(html).toContain("2026-12-14T01:02:01.900000Z</time>");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("can include waits");
  });

  it("distinguishes a recorded lease closure from worker execution on a fast queue", () => {
    const html = render({ queueTier: "fast" }, undefined, {
      taskId: task.id,
      kind: "attempts",
      result: {
        taskId: task.id,
        readAt: task.updatedAt,
        truncated: false,
        attempts: [
          {
            attempt: 1,
            outcome: "lease_expired",
            startedAt: task.createdAt,
            claimedAt: task.createdAt,
            finishedAt: task.updatedAt,
          },
        ],
      },
    });
    expect(html).toContain("until Workhorse closed the attempt");
    expect(html).toContain("only the time since its last claim");
    expect(html).toContain("Gaps do not prove a retry delay");
  });

  it("keeps microseconds across midnight and excludes reversed times from the scale", () => {
    const html = attempts([
      ["2026-12-13T23:59:59.999999Z", "2026-12-14T00:00:00.000001Z"],
      ["2026-12-13T00:00:00.000000Z", "2026-12-12T00:00:00.000000Z"],
    ]);
    expect(html).toContain("2 µs elapsed");
    expect(html).toContain('x1="0%" x2="100%"');
    expect(html).toContain("Timing unavailable");
    expect(html).toContain("2026-12-12T00:00:00.000000Z</time>");
  });

  it("handles a zero-length scale and an empty or invalid read", () => {
    const html = attempts([[task.createdAt, task.createdAt]]);
    expect(html).toContain("0 s elapsed");
    expect(html).toContain('x1="0%" x2="0%"');
    expect(html).not.toMatch(/NaN|Infinity/);
    expect(attempts([])).not.toContain("<svg");
    expect(attempts([[task.updatedAt, task.createdAt]])).not.toContain("<svg");
  });
});

function mount() {
  const browser = new Window();
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", browser.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
    await browser.happyDOM.close();
  });
  return { root, container };
}

function panel() {
  const { root, container } = mount();
  const panelApi = {
    ...createController(async () => "http://localhost:3000"),
    link: vi.fn<Panel["link"]>(),
    pause: vi.fn<Panel["pause"]>(),
    exportRows: vi.fn<Panel["exportRows"]>(),
    unlink: vi.fn<Panel["unlink"]>(),
  };
  const view = {
    phase: "connected",
    base: "https://127.0.0.1:4321",
    tabOrigin: "http://localhost:3000",
    scope: {
      application: "shop",
      workspace: "local",
      queues: ["orders"],
      origins: ["http://localhost:3000"],
      instance: crypto.randomUUID(),
      extensionOrigin: `chrome-extension://${"a".repeat(32)}`,
      streaming: true,
      disclosure: "metadata",
      requestLinks: true,
    },
    snapshot: { tasks: [task], next: null },
    recording: { status: "live", gaps: 0, limited: false, preserve: true },
  } satisfies PanelView;
  const show = (state: PanelView) => act(() => root.render(<App api={panelApi} view={state} />));
  const click = (label: string) =>
    act(() =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === label)!
        .click(),
    );
  const dialog = () => container.querySelector("dialog[open]");
  return { panelApi, view, show, click, dialog, container };
}

describe("panel controls", () => {
  it("asks before tracking and offers no modes without server support", async () => {
    const { panelApi, view, show, click, dialog, container } = panel();
    await show({ ...view, scope: { ...view.scope, requestLinks: false } });
    expect(container.textContent).not.toMatch(/Tracking:|This tab/);
    await show(view);
    await click("This tab · 0");
    expect(dialog()?.textContent).toContain(view.tabOrigin);
    await click("Close");
    expect(panelApi.link).not.toHaveBeenCalled();
    await click("Tracking: Off ▾");
    await click("Actions and requests");
    expect(panelApi.link).toHaveBeenCalledExactlyOnceWith(true);
    expect(dialog()).toBeNull();
    await show({
      ...view,
      recording: {
        ...view.recording,
        links: {
          status: "active",
          limited: false,
          pending: 0,
          outcomes: new Map(),
          thisTab: false,
        },
      },
    });
    expect(container.querySelectorAll("th")[2]?.textContent).toBe("Outcome");
    await click("Tracking: Requests ▾");
    expect(dialog()?.textContent).not.toContain("Actions and requests");
    await click("Stop and clear links");
    expect(panelApi.unlink).toHaveBeenCalledOnce();
  });

  it("pauses before review, then requires confirmation for visible rows", async () => {
    const { panelApi, view, show, click, dialog } = panel();
    await show(view);
    await click("Export JSON");
    expect(panelApi.pause).not.toHaveBeenCalled();
    await click("Pause and review");
    expect(panelApi.pause).toHaveBeenCalledOnce();
    const paused = {
      ...view.recording,
      status: "paused" as const,
      links: {
        status: "stopped" as const,
        limited: false,
        pending: 0,
        thisTab: true,
        actionFilter: "click 1",
        outcomes: new Map([[task.id, new Set(["accepted"])]]),
        actions: new Map([
          [
            task.id,
            [{ action: { type: "click" as const, action: 1, request: 1 }, outcome: "accepted" }],
          ],
        ]),
      },
    };
    await show({ ...view, recording: paused });
    expect(dialog()?.textContent).toContain("1 visible task · This tab · click 1");
    expect(dialog()?.textContent).toContain("coverage as partial");
    expect(dialog()?.textContent).toContain("Recording stays paused");
    expect(panelApi.exportRows).not.toHaveBeenCalled();
    await click("Export visible JSON");
    expect(panelApi.exportRows).toHaveBeenCalledExactlyOnceWith("", expect.any(Function));
    expect(dialog()).toBeNull();
  });

  it("dismisses stale reviews on preserved navigation and expiry", async () => {
    const { panelApi, view, show, click, dialog, container } = panel();
    const paused = { ...view, recording: { ...view.recording, status: "paused" as const } };
    await show(paused);
    const search = container.querySelector('input[type="search"]');
    await click("Export JSON");
    await show({ ...paused, navigation: 1 });
    expect(dialog()).toBeNull();
    expect(container.querySelector('input[type="search"]')).toBe(search);
    await click("Export JSON");
    await show({ ...view, navigation: 1, recording: undefined, snapshot: undefined });
    await show({ ...paused, navigation: 1 });
    expect(dialog()).toBeNull();
    expect(panelApi.exportRows).not.toHaveBeenCalled();
  });
});

describe("app action filter", () => {
  const other = { ...task, id: crypto.randomUUID(), type: "ship" };
  const outside = crypto.randomUUID();
  const snapshot = { tasks: [other, task], next: null };
  const click = { type: "click", action: 2, request: 1 } as const;
  const submit = { type: "submit", action: 1, request: 1 } as const;
  const links: Links = {
    status: "active",
    limited: false,
    pending: 0,
    thisTab: true,
    actionFilter: "click 2",
    outcomes: new Map([task.id, other.id, outside].map((id) => [id, new Set(["accepted"])])),
    actions: new Map([
      [other.id, [{ action: click, outcome: "accepted" }]],
      [
        task.id,
        [
          { action: click, outcome: "accepted" },
          { action: { ...click, request: 2 }, outcome: "replayed" },
          { action: submit, outcome: "replaced" },
          { outcome: "replayed" },
        ],
      ],
      [outside, [{ action: { ...click, action: 3 }, outcome: "accepted" }]],
    ]),
  };

  it("counts tasks before search, keeps other outcomes and retains an empty option", async () => {
    const { root, container } = mount();
    const change = vi.fn<(label: string) => void>();
    const result = filtered(snapshot, "receipt", links);
    expect(result).toMatchObject({ rows: [task], total: 2, linked: 2 });
    expect(render({}, links)).toContain("submit 1 → request 1 → replaced");
    const show = (groups: NonNullable<typeof result.groups>, disabled: boolean) =>
      act(() =>
        root.render(
          <ActionFilter
            selected={links.actionFilter}
            groups={groups}
            disabled={disabled}
            onChange={change}
          />,
        ),
      );
    await show(result.groups!, false);
    const select = container.querySelector("select")!;
    expect(select.closest("label")?.textContent).toContain("App action");
    expect(select.value).toBe("click 2");
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "All actions",
      "submit 1 · 1 task",
      "click 2 · 2 tasks",
      "Unknown action · 1 task",
    ]);
    await act(() => {
      select.value = "submit 1";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    expect(change).toHaveBeenCalledExactlyOnceWith("submit 1");
    await show(new Map(), true);
    expect(select.disabled).toBe(true);
    expect(select.value).toBe("click 2");
    expect(select.selectedOptions[0]?.textContent).toBe("click 2 · 0 tasks");
  });

  it("does not widen a selected action when records leave the sample", () => {
    for (const change of [
      { actions: undefined },
      { actionFilter: "click 3" },
      { actions: new Map() },
      { outcomes: new Map() },
    ]) {
      expect(filtered(snapshot, "", { ...links, ...change })).toMatchObject({ rows: [], total: 0 });
    }
    expect(filtered(snapshot, "", { ...links, thisTab: false }).groups).toBeUndefined();
    expect(filtered(snapshot, "", { ...links, actions: undefined }).groups).toBeUndefined();
  });
});

describe("task details", () => {
  it("handles Escape before DevTools and drops the selection when the row disappears", async () => {
    const { root, container } = mount();
    const forward = vi.fn<(event: KeyboardEvent) => void>((event) => event.preventDefault());
    document.addEventListener("keydown", forward);
    const show = (state: string) =>
      act(() => root.render(<TaskButton task={{ ...task, state }} api={api} />));
    const open = () => act(() => container.querySelector("button")!.click());
    await show("ready");
    await open();
    const dialog = document.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(api.readHistory).not.toHaveBeenCalled();
    await act(() => dialog.querySelectorAll("button")[1]!.click());
    expect(api.readHistory).toHaveBeenCalledExactlyOnceWith(task.id, "attempts");
    await act(() => dialog.querySelectorAll("button")[2]!.click());
    expect(api.readHistory).toHaveBeenLastCalledWith(task.id, "events");
    await show("running");
    expect(dialog.textContent).toContain("running");
    await act(() => {
      dialog
        .querySelector("button")!
        .dispatchEvent(
          new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
    });
    expect(forward).not.toHaveBeenCalled();
    expect(api.clearHistory).toHaveBeenCalledExactlyOnceWith(task.id);
    expect(document.querySelector("dialog")).toBeNull();
    await open();
    expect(document.querySelector("dialog[open]")).not.toBeNull();
    await act(() => root.render(null));
    expect(api.clearHistory).toHaveBeenCalledTimes(2);
    expect(document.querySelector("dialog")).toBeNull();
    await show("ready");
    expect(document.querySelector("dialog")).toBeNull();
  });

  it("distinguishes a missing task, an empty read and a truncated retry history", () => {
    const taskId = task.id;
    const result = { taskId, readAt: task.updatedAt, truncated: false, attempts: [] };
    const kind = "attempts";
    expect(render({}, undefined, { taskId, kind, result: null })).toContain("not available");
    expect(render({}, undefined, { taskId, kind, result })).toContain("No retained records");
    const attempt = {
      attempt: 1,
      outcome: "retry" as const,
      startedAt: task.createdAt,
      claimedAt: task.createdAt,
      finishedAt: "2026-12-14T01:02:03.999999Z",
    };
    const html = render({}, undefined, {
      taskId,
      kind,
      result: { ...result, truncated: true, attempts: [attempt] },
    });
    expect(html).toContain("Only the newest 50");
    expect(html).toContain("Retained attempts</h3>");
    expect(html).toContain("The scale covers only the attempts shown");
    expect(html).toContain("First start +0 s");
    expect(html).toContain("Last finish +876.543 ms");
    expect(html).toContain("876.543 ms elapsed");
    expect(html).toContain("Retry scheduled");
    expect(html).toContain(`>${attempt.finishedAt}</time>`);
  });

  it("shows a zero delay, the recorded source and exact event times without guessing an attempt", () => {
    const taskId = task.id;
    const html = render({}, undefined, {
      taskId,
      kind: "events",
      result: {
        taskId,
        readAt: task.updatedAt,
        truncated: true,
        events: [
          {
            type: "execution_timed_out",
            attempt: 1,
            occurredAt: task.updatedAt,
            retry: { delayMs: 0, source: "override" },
          },
          { type: "enqueued", attempt: null, occurredAt: task.createdAt, retry: null },
        ],
      },
    });
    expect(html).toContain("Execution timed out</strong> · Attempt 1");
    expect(html).toContain("Retry delay: 0 ms · Explicit override");
    expect(html).toContain(`Enqueued</strong><time dateTime="${task.createdAt}">`);
    expect(html).toContain("Only the newest 50");
    expect(html).toContain("Refresh events");
    expect(html).toContain("Retained events</h3>");
    expect(html).toContain("including progress updates and claims");
    expect(html).not.toContain("Retry scheduled");
  });

  it("explains why a fast task can have no stored events", () => {
    const html = render({ queueTier: "fast" }, undefined, {
      taskId: task.id,
      kind: "events",
      result: { taskId: task.id, readAt: task.updatedAt, truncated: false, events: [] },
    });
    expect(html).toContain("claim events if enabled. They do not record retry delays");
    expect(html).toContain("No retained records");
  });

  it("shows exact times without inferring history from the attempt or full-tier defaults", () => {
    const html = render({});
    expect(html).toContain(`>${task.createdAt}</time>`);
    expect(html).toContain(`>${task.updatedAt}</time>`);
    expect(html).toContain("Not finished when sampled");
    expect(html).toContain("Attempt</dt><dd>2</dd>");
    expect(html).not.toMatch(/Record attempts|Record claims|Not linked/);
  });

  it("separates the finish time from the sampled fast queue settings", () => {
    const finishedAt = "2026-12-14T01:02:05.654321Z";
    const html = render({
      state: "succeeded",
      updatedAt: finishedAt,
      finishedAt,
      queueTier: "fast",
      recordClaims: true,
    });
    expect(html).toContain(`Finished</dt><dd><time dateTime="${finishedAt}">${finishedAt}</time>`);
    expect(html).toContain("Record attempts</dt><dd>Off</dd>");
    expect(html).toContain("Record claims</dt><dd>On</dd>");
  });

  it("shows only the selected task's matches, including requests without action labels", () => {
    const links: Links = {
      status: "stopped",
      limited: true,
      pending: 0,
      thisTab: false,
      outcomes: new Map([[task.id, new Set(["accepted", "replayed"])]]),
      actions: new Map([
        [
          task.id,
          [
            { action: { type: "submit", action: 2, request: 1 }, outcome: "accepted" },
            { outcome: "replayed" },
          ],
        ],
      ]),
    };
    const html = render({}, links);
    expect(html).toContain("submit 2 → request 1 → accepted");
    expect(html).toContain("Unknown action → replayed");
    expect(html).toContain("Request coverage is limited");
    const other = render({ id: crypto.randomUUID() }, links);
    expect(other).toContain("Not linked");
    expect(other).not.toMatch(/submit 2|replayed|accepted/);
    expect(render({}, { ...links, actions: undefined })).toContain("accepted, replayed");
  });
});
