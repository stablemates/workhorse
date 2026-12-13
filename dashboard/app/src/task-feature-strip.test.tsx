/** @vitest-environment happy-dom */

import { MantineProvider } from "@mantine/core";
import type { DashboardTaskRow } from "@stablemates/workhorse-dashboard-server/wire";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { TaskFeatureStrip } from "./components/task-feature-list.js";
import {
  dashboardRefreshBlockers,
  RefreshBlockerProvider,
  useRefreshBlockers,
} from "./refresh-blockers.js";

function RefreshStatus() {
  return <output>{useRefreshBlockers().description}</output>;
}

function panel() {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

async function mountStrip() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const openRow = vi.fn<() => void>();
  const task = { state: "ready", priority: 7 } as DashboardTaskRow;
  const render = (visible: boolean) =>
    act(() => {
      root.render(
        <MantineProvider>
          <RefreshBlockerProvider>
            <RefreshStatus />
            <div onClick={openRow}>{visible && <TaskFeatureStrip task={task} />}</div>
          </RefreshBlockerProvider>
        </MantineProvider>,
      );
    });
  await render(true);
  const trigger = container.querySelector("button")!;
  const expectOpen = (open: boolean) => {
    expect(Boolean(container.querySelector('button[aria-expanded="true"]'))).toBe(open);
    expect(Boolean(panel())).toBe(open);
    expect(container.querySelector("output")!.textContent).toBe(
      open ? dashboardRefreshBlockers.taskFeatures.description : "",
    );
  };
  return { trigger, expectOpen, openRow, removeStrip: () => render(false) };
}

function dispatch(target: EventTarget, event: Event) {
  return act(() => {
    target.dispatchEvent(event);
  });
}

function advance(ms: number) {
  return act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe("task indicator popover", () => {
  it("delays mouse hover and keeps the panel pinned after a click without opening the row", async () => {
    const { trigger, expectOpen, openRow } = await mountStrip();
    const mouse = { bubbles: true, pointerType: "mouse" };
    const enter = () => dispatch(trigger, new PointerEvent("pointerover", mouse));
    const leave = () => dispatch(trigger, new PointerEvent("pointerout", mouse));
    await enter();
    await advance(100);
    expectOpen(false);
    await advance(100);
    expectOpen(true);
    expect(panel()!.textContent).toContain("Priority 7");
    await leave();
    await advance(200);
    expectOpen(false);
    await enter();
    await advance(200);
    await dispatch(trigger, new MouseEvent("click", { bubbles: true, detail: 1 }));
    await leave();
    await advance(200);
    expectOpen(true);
    await act(() => panel()!.click());
    await act(() => trigger.click());
    expectOpen(false);
    expect(openRow).not.toHaveBeenCalled();
  });

  it("opens on tap, dismisses outside and releases the refresh blocker on unmount", async () => {
    const { trigger, expectOpen, openRow, removeStrip } = await mountStrip();
    const touch = { bubbles: true, pointerType: "touch", detail: 1 };
    await dispatch(trigger, new PointerEvent("pointerover", touch));
    await advance(200);
    expectOpen(false);
    await dispatch(trigger, new PointerEvent("click", touch));
    expectOpen(true);
    await dispatch(document.body, new Event("touchstart", { bubbles: true }));
    expectOpen(false);
    await dispatch(trigger, new PointerEvent("click", touch));
    expectOpen(true);
    await removeStrip();
    expectOpen(false);
    expect(openRow).not.toHaveBeenCalled();
  });

  it("opens on focus, returns focus on Escape and closes on blur", async () => {
    const { trigger, expectOpen } = await mountStrip();
    await act(() => trigger.focus());
    expectOpen(true);
    await dispatch(trigger, new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(panel());
    await dispatch(panel()!, new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.activeElement).toBe(trigger);
    expectOpen(false);
    await act(() => trigger.blur());
    await act(() => trigger.focus());
    expectOpen(true);
    await act(() => trigger.blur());
    expectOpen(false);
  });
});
