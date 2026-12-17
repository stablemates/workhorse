import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { TaskButton, TaskDetails } from "../entrypoints/panel/task-details.js";
import type { HistoryRead, Panel } from "../src/controller.js";
import type { Links } from "../src/links.js";
import type { Snapshot } from "../src/protocol.js";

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

describe("task details", () => {
  it("handles Escape before DevTools and drops the selection when the row disappears", async () => {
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
