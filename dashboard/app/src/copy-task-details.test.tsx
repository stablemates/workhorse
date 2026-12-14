/** @vitest-environment happy-dom */

import { MantineProvider } from "@mantine/core";
import { notifications, notificationsStore } from "@mantine/notifications";
import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CopyTaskDetailsButton } from "./components/copy-task-details.js";
import { DashboardClientContext } from "./core.js";

async function mountCopyButton(overrides: Partial<DashboardTaskDetail> = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const writeText = vi.fn<Clipboard["writeText"]>().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const taskValue = vi.fn<({ kind }: { kind: string }) => Promise<{ value: unknown }>>(
    async ({ kind }) => ({ value: { kind } }),
  );
  const checkpointValue = vi.fn<() => Promise<{ value: unknown }>>(async () => ({ value: [1, 2] }));
  const client = { taskValue, checkpointValue } as unknown as DashboardClient;
  const task = {
    identity: { id: "task-1", state: "succeeded" },
    payload: null,
    payloadOmitted: false,
    current: { outcome: null },
    checkpoints: [],
    attempts: [{ attempt: 1 }],
    events: [{ type: "enqueued" }],
    truncated: { events: false },
    childLineage: { truncated: false },
    redriveLineage: { truncated: false },
    dependencyLineage: { truncated: false },
    ...overrides,
  } as DashboardTaskDetail;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(() => root.unmount());
    container.remove();
    notifications.clean();
    vi.unstubAllGlobals();
  });
  await act(() => {
    root.render(
      <MantineProvider>
        <DashboardClientContext.Provider value={client}>
          <CopyTaskDetailsButton task={task} />
        </DashboardClientContext.Provider>
      </MantineProvider>,
    );
  });
  const button = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Copy task details"]',
  )!;
  return {
    task,
    taskValue,
    checkpointValue,
    writeText,
    button,
    copy: () => act(() => button.click()),
  };
}

describe("Copy task details", () => {
  it("copies the formatted detail without fetching inline values or replacing null", async () => {
    const { task, copy, writeText, taskValue, checkpointValue } = await mountCopyButton();
    await copy();
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(task, null, 2));
    expect(taskValue).not.toHaveBeenCalled();
    expect(checkpointValue).not.toHaveBeenCalled();
  });

  it("starts the clipboard write during the click while the payload is still loading", async () => {
    const { button, copy, taskValue, writeText } = await mountCopyButton({ payloadOmitted: true });
    const pending = Promise.withResolvers<{ value: unknown }>();
    taskValue.mockReturnValueOnce(pending.promise);
    const write = vi.fn<Clipboard["write"]>(async ([item]) => {
      const content = await item!.getType("text/plain");
      await writeText(await content.text());
    });
    vi.stubGlobal("navigator", { clipboard: { write } });
    button.focus();
    await copy();
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-busy")).toBe("true");
    await copy();
    expect(write).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
    await act(async () => pending.resolve({ value: "full input" }));
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(JSON.parse(writeText.mock.calls[0]![0]).payload).toBe("full input");
  });

  it("handles a failed read even if the browser already refused the write", async () => {
    const { copy, taskValue } = await mountCopyButton({ payloadOmitted: true });
    const pending = Promise.withResolvers<{ value: unknown }>();
    taskValue.mockReturnValueOnce(pending.promise);
    const write = vi.fn<Clipboard["write"]>().mockRejectedValue(new Error("Denied"));
    vi.stubGlobal("navigator", { clipboard: { write } });
    await copy();
    expect(notificationsStore.getState().notifications[0]?.title).toBe("Task details not copied");
    pending.reject(new Error("Unavailable"));
  });

  it("fills only omitted values, preserves the view, and reports limited history", async () => {
    const { task, copy, writeText, taskValue, checkpointValue } = await mountCopyButton({
      payloadOmitted: true,
      current: { outcome: { result: null, resultOmitted: true } } as DashboardTaskDetail["current"],
      checkpoints: [
        { name: "first", value: false, valueOmitted: false },
        { name: "second", value: null, valueOmitted: true },
      ] as DashboardTaskDetail["checkpoints"],
      truncated: { attempts: false, checkpoints: false, events: true, waits: false },
    });
    const original = structuredClone(task);
    expect(taskValue).not.toHaveBeenCalled();
    expect(checkpointValue).not.toHaveBeenCalled();
    await copy();
    expect(taskValue).toHaveBeenCalledWith({ id: "task-1", kind: "payload" });
    expect(taskValue).toHaveBeenCalledWith({ id: "task-1", kind: "result" });
    expect(checkpointValue).toHaveBeenCalledExactlyOnceWith({ id: "task-1", name: "second" });
    expect(JSON.parse(writeText.mock.calls[0]![0])).toEqual({
      ...original,
      payload: { kind: "payload" },
      payloadOmitted: false,
      current: { outcome: { result: { kind: "result" }, resultOmitted: false } },
      checkpoints: [
        original.checkpoints[0],
        { name: "second", value: [1, 2], valueOmitted: false },
      ],
    });
    expect(task).toEqual(original);
    const message = notificationsStore.getState().notifications[0]?.message;
    expect(renderToStaticMarkup(<MantineProvider>{message}</MantineProvider>)).toContain(
      "only the most recent history",
    );
  });

  it("does not copy partial JSON and allows a retry after a read or clipboard failure", async () => {
    const { copy, writeText, taskValue } = await mountCopyButton({ payloadOmitted: true });
    taskValue.mockRejectedValueOnce(new Error("Unavailable"));
    await copy();
    expect(writeText).not.toHaveBeenCalled();
    expect(notificationsStore.getState().notifications[0]?.title).toBe("Task details not copied");
    writeText.mockRejectedValueOnce(new Error("Denied"));
    await copy();
    expect(notificationsStore.getState().notifications[0]?.title).toBe("Task details not copied");
    await copy();
    expect(notificationsStore.getState().notifications[0]?.title).toBe("Task details copied");
  });
});
