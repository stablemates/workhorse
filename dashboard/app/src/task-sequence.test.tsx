import { MantineProvider } from "@mantine/core";
import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DashboardClientContext } from "./core.js";

Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: () => null, setItem: () => undefined },
});

const timestamp = "2026-12-10T10:00:00Z";
const current = { runtime: null, outcome: null, error: null };

async function render(overrides: Partial<DashboardTaskDetail> = {}) {
  const { TaskSequence } = await import("./components/task-sequence.js");
  const task = {
    identity: { id: "task-1", state: "active" },
    payload: { run: "example", contacts: 400, enabled: false, cost: null, reference: "400" },
    payloadOmitted: false,
    current,
    checkpoints: [],
    events: [],
    truncated: { checkpoints: false },
    ...overrides,
  } as DashboardTaskDetail;
  return renderToStaticMarkup(
    <MantineProvider>
      <DashboardClientContext.Provider value={{} as DashboardClient}>
        <TaskSequence task={task} />
      </DashboardClientContext.Provider>
    </MantineProvider>,
  );
}

describe("task sequence", () => {
  it("shows input fields first and keeps the empty state explanations available", async () => {
    const html = await render();
    expect(html.match(/<section aria-labelledby="[^"]+"/g)).toEqual([
      '<section aria-labelledby="task-input-heading"',
      '<section aria-labelledby="task-progress-heading"',
      '<section aria-labelledby="saved-checkpoints-heading"',
      '<section aria-labelledby="task-outcome-heading"',
    ]);
    expect(html).toContain("Copy the task input as JSON");
    expect(html).toContain("<dt>contacts</dt>");
    expect(html).toContain(">400</dd>");
    expect(html).toContain(">&quot;400&quot;</dd>");
    expect(html).toContain(">false</dd>");
    expect(html).toContain(">null</dd>");
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(3);
    expect(html).toContain(">Reported progress<");
    expect(html).toContain("Not reported");
    expect(html).toContain("No worker has reported progress for this task.");
    expect(html).toContain("0 checkpoints");
    expect(html).toContain(">Saved checkpoints<");
    expect(html).toContain("Later attempts reuse the result");
    expect(html).toContain("No final outcome yet");
    expect(html).not.toContain("Final result");
  });

  it("keeps nested input and the latest attempt error visible during a retry", async () => {
    const html = await render({
      payload: { items: [{ name: "nested" }] },
      current: { ...current, error: { message: "retry me" } },
    });
    expect(html).toContain("nested");
    expect(html).not.toContain("[object Object]");
    expect(html).toContain("Latest attempt error");
    expect(html).toContain("retry me");
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
  });

  it("keeps a plan and its persistent failure visible before the first checkpoint", async () => {
    const html = await render({
      durability: {
        source: "example",
        scenario: "blocked",
        label: "Order",
        description: "Process the order",
        steps: [
          { name: "read", label: "Read", description: "Read the order" },
          { name: "ship", label: "Ship", description: "Ship the order" },
        ],
        persistentFailure: {
          afterStepIndex: 0,
          afterStepName: "read",
          beforeStepName: "ship",
          reason: "No inventory",
        },
      },
    });
    expect(html).toContain("No inventory");
    expect(html).toContain("This demo fails every attempt");
    expect(html).not.toContain('aria-controls="saved-checkpoints-heading-details"');
    expect(html).not.toContain('aria-controls="task-outcome-heading-details"');
  });

  it("shows progress and checkpoints but loads omitted input and results only on request", async () => {
    const attempt = { attempt: 1, fenceToken: "3", workerId: "worker", createdAt: timestamp };
    const html = await render({
      payload: null,
      payloadOmitted: true,
      payloadBytes: 50000,
      progress: { ...attempt, updatedAt: timestamp, revision: "2", value: "complete" },
      checkpoints: [{ ...attempt, name: "archive", value: 42, valueBytes: 2, valueOmitted: false }],
      current: {
        ...current,
        outcome: {
          state: "succeeded",
          attempt: 1,
          finishedAt: timestamp,
          result: null,
          resultBytes: 60000,
          resultOmitted: true,
          error: null,
        },
      },
    });
    expect(html).not.toContain('aria-expanded="false"');
    expect(html).toContain("Revision 2");
    expect(html).toContain("Each progress update replaces the previous one.");
    expect(html).toContain("Copy the reported progress");
    expect(html).toContain("1 checkpoint");
    expect(html).toContain("archive");
    expect(html).toContain("Final result");
    expect(html.match(/Show this value/g)).toHaveLength(2);
  });
});
