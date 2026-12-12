import { describe, expect, it } from "vitest";
import type { AdminQueueStatus } from "../src/cli/admin-client.js";
import {
  adminJsonReplacer,
  formatDurationMs,
  formatTable,
  QUEUES_TABLE_HEADERS,
  queuesTableRows,
  TASK_GROUPS_TABLE_HEADERS,
  taskGroupDetailLines,
  taskGroupsTableRows,
  WORKERS_TABLE_HEADERS,
  workersTableRows,
} from "../src/cli/admin-format.js";
import { createTuiState, handleTuiKey, renderTuiFrame, TUI_VIEW_ORDER } from "../src/cli/tui.js";

function queueStatus(overrides: Partial<AdminQueueStatus> = {}): AdminQueueStatus {
  return {
    queue: "default",
    paused: false,
    tier: "full",
    recordAttempts: false,
    recordClaims: false,
    readyDepth: 3,
    scheduledDepth: 1,
    activeLeases: 2,
    blockedReadyDepth: 0,
    oldestReadyAgeMs: 42_000,
    concurrencyLimit: 8,
    concurrencyActive: 2,
    rateLimitPerSecond: null,
    rateLimitThrottledReadyDepth: 0,
    ...overrides,
  };
}

describe("admin formatting", () => {
  it("aligns table columns to the widest cell", () => {
    const table = formatTable(
      ["A", "LONG HEADER"],
      [
        ["wide-value", "x"],
        ["b", "y"],
      ],
    );
    expect(table).toBe(["A           LONG HEADER", "wide-value  x", "b           y"].join("\n"));
  });

  it("renders queue pressure and pause state in one row", () => {
    const rows = queuesTableRows([queueStatus({ paused: true })]);
    expect(rows).toEqual([
      ["default", "yes", "full", "all", "3", "1", "2", "0", "42s", "2/8", "-"],
    ]);
    expect(rows[0]).toHaveLength(QUEUES_TABLE_HEADERS.length);
  });

  it("lists a fast-tier queue's opt-in history instead of full history", () => {
    const rows = queuesTableRows([
      queueStatus({ queue: "bare", tier: "fast", concurrencyLimit: null }),
      queueStatus({ queue: "claims", tier: "fast", recordClaims: true, concurrencyLimit: null }),
      queueStatus({ queue: "both", tier: "fast", recordAttempts: true, recordClaims: true }),
      queueStatus({ queue: "ignored", tier: "full", recordAttempts: true }),
    ]);
    expect(rows.map((row) => row.slice(0, 4))).toEqual([
      ["bare", "no", "fast", "none"],
      ["claims", "no", "fast", "claims"],
      ["both", "no", "fast", "attempts,claims"],
      ["ignored", "no", "full", "all"],
    ]);
  });

  it("formats durations into compact operator units", () => {
    expect(formatDurationMs(null)).toBe("-");
    expect(formatDurationMs(950)).toBe("950ms");
    expect(formatDurationMs(90_000)).toBe("2m");
    expect(formatDurationMs(3 * 24 * 60 * 60 * 1_000)).toBe("3d");
  });

  const worker = {
    workerId: "host-1-00000000-0000-4000-8000-000000000001",
    workerName: "mail\n\u001b[31mred",
    hostname: "host",
    instanceId: "instance",
    pid: 1,
    queue: "mail",
    queues: ["mail"],
    scheduleNamespaces: [],
    concurrency: 1,
    activeSlots: 0,
    draining: false,
    paused: false,
    pausedBy: null,
    reason: null,
    pausedAt: null,
    startedAt: new Date(0),
    lastHeartbeatAt: new Date(0),
  };

  it("keeps worker status visible in a 120-column terminal with a long name", () => {
    const state = createTuiState("test", null);
    state.view = "workers";
    const name = "a".repeat(111) + "🚀" + "b".repeat(141);
    state.workers = [{ ...worker, workerName: name, paused: true, draining: true }, worker];
    const frame = renderTuiFrame(state, 120, 40);
    expect(frame).toContain(worker.workerId);
    expect(frame.replaceAll("\n", "")).toContain(name);
    expect(frame).toContain("mail\\n\\u001b[31mred");
    expect(frame).toContain("SLOTS");
    expect(frame).toContain("PAUSED");
    expect(frame).toContain("DRAINING");
    expect(frame).toContain("HEARTBEAT");
    expect(frame.match(/1970-01-01T00:00:00.000Z/g)).toHaveLength(2);
    expect(frame.split("\n").every((line) => line.length <= 120)).toBe(true);
  });

  it("escapes worker names in terminal rows but keeps the full ID and raw JSON name", () => {
    const table = formatTable(WORKERS_TABLE_HEADERS, workersTableRows([worker]));
    expect(table.split("\n")).toHaveLength(2);
    expect(table).toContain(`${worker.workerId}  mail\\n\\u001b[31mred`);
    expect(workersTableRows([{ ...worker, workerName: null }])[0]?.[1]).toBe("");
    expect(JSON.parse(JSON.stringify(worker, adminJsonReplacer)).workerName).toBe(
      worker.workerName,
    );
  });

  it("escapes legacy worker fields and bidirectional controls in the terminal", () => {
    const legacy = {
      ...worker,
      workerId: "old\u001b]0;title\u0007",
      workerName: "mail\u202eabc",
      hostname: "host\nrow",
      queues: ["mail\rqueue"],
      paused: true,
      pausedBy: "actor\tname",
    };
    expect(workersTableRows([legacy])[0]).toEqual([
      "old\\u001b]0;title\\u0007",
      "mail\\u202eabc",
      "host\\nrow",
      "1",
      "mail\\rqueue",
      "0/1",
      "yes (actor\\tname)",
      "no",
      "1970-01-01T00:00:00.000Z",
    ]);
  });

  it.each([10, 85])("wraps a name with %i double-width characters", (count) => {
    const state = createTuiState("test", null);
    state.view = "workers";
    const name = "日".repeat(count);
    state.workers = [{ ...worker, workerName: name }];
    const frame = renderTuiFrame(state, 120, 40);
    expect(frame.replaceAll("\n", "")).toContain(name);
    expect(frame).toContain("1970-01-01T00:00:00.000Z");
    for (const line of frame.split("\n")) {
      expect(line.replaceAll("日", "xx").length).toBeLessThanOrEqual(120);
    }
  });

  it("escapes line breaks and terminal controls in a task group name, but not in JSON", () => {
    const group = {
      id: "019a0000-0000-7000-8000-000000000001",
      name: "a\nb\r\tc\u001b[31mred\u009b",
      state: "open" as const,
      result: null,
      counts: { total: 0, succeeded: 0, failed: 0, canceled: 0, pending: 0 },
      createdAt: new Date(0),
      sealedAt: null,
      finishedAt: null,
      canceledAt: null,
      canceledBy: null,
      cancelReason: null,
      callbacks: [],
    };
    const escaped = "a\\nb\\r\\tc\\u001b[31mred\\u009b";
    const table = formatTable(TASK_GROUPS_TABLE_HEADERS, taskGroupsTableRows([group]));
    expect(table.split("\n")).toHaveLength(2);
    expect(table).toContain(escaped);
    // eslint-disable-next-line no-control-regex -- the class names the characters that must not stay.
    expect(table).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(
      taskGroupDetailLines(group)
        .find((line) => line.startsWith("name "))
        ?.trimEnd(),
    ).toMatch(new RegExp(`^name +${escaped.replaceAll("\\", "\\\\").replaceAll("[", "\\[")}$`));
    expect(taskGroupsTableRows([{ ...group, name: null }])[0]?.[1]).toBe("-");
    expect(JSON.parse(JSON.stringify({ group }, adminJsonReplacer)).group.name).toBe(group.name);
  });

  it("serializes bigint fence tokens and revisions as strings", () => {
    expect(JSON.stringify({ fenceToken: 7n, id: "a" }, adminJsonReplacer)).toBe(
      '{"fenceToken":"7","id":"a"}',
    );
  });
});

describe("TUI key handling", () => {
  it("switches views on the number keys and refreshes", () => {
    const state = createTuiState("workhorse_dev", null);
    for (const [index, view] of TUI_VIEW_ORDER.entries()) {
      expect(handleTuiKey(state, String(index + 1))).toBe("refresh");
      expect(state.view).toBe(view);
    }
  });

  it("quits on q and refreshes on r", () => {
    const state = createTuiState("workhorse_dev", null);
    expect(handleTuiKey(state, "q")).toBe("quit");
    expect(handleTuiKey(state, "ctrl-c")).toBe("quit");
    expect(handleTuiKey(state, "r")).toBe("refresh");
  });

  it("keeps the queue selection inside the loaded rows", () => {
    const state = createTuiState("workhorse_dev", null);
    state.queues = [queueStatus(), queueStatus({ queue: "mail" })];
    expect(handleTuiKey(state, "up")).toBe("render");
    expect(state.selectedQueue).toBe(0);
    handleTuiKey(state, "down");
    handleTuiKey(state, "down");
    expect(state.selectedQueue).toBe(1);
  });

  it("refuses pause without a confirmed environment", () => {
    const state = createTuiState("workhorse_dev", null);
    state.queues = [queueStatus()];
    expect(handleTuiKey(state, "p")).toBe("render");
    expect(state.pendingAction).toBeNull();
    expect(state.message).toContain("Read-only session");
  });

  it("stages a pause behind an explicit confirmation and cancels on any other key", () => {
    const state = createTuiState("workhorse_dev", { database: "workhorse_dev" });
    state.queues = [queueStatus()];
    expect(handleTuiKey(state, "p")).toBe("render");
    expect(state.pendingAction).toEqual({ kind: "pause", queue: "default" });
    expect(handleTuiKey(state, "n")).toBe("render");
    expect(state.pendingAction).toBeNull();
    handleTuiKey(state, "p");
    expect(handleTuiKey(state, "y")).toBe("confirm");
  });

  it("stages resume instead of pause for an already paused queue", () => {
    const state = createTuiState("workhorse_dev", { database: "workhorse_dev" });
    state.queues = [queueStatus({ paused: true })];
    handleTuiKey(state, "p");
    expect(state.pendingAction).toEqual({ kind: "resume", queue: "default" });
  });
});

describe("TUI frame rendering", () => {
  it("renders the queues view with the selection marker and read-only footer", () => {
    const state = createTuiState("workhorse_dev", null);
    state.queues = [queueStatus(), queueStatus({ queue: "mail" })];
    state.selectedQueue = 1;
    const frame = renderTuiFrame(state, 160, 40);
    expect(frame).toContain("workhorse tui — workhorse_dev (read-only) — queues");
    expect(frame).toContain(">  mail");
    expect(frame).toContain("relaunch with --env");
  });

  it("shows the staged action prompt in the footer", () => {
    const state = createTuiState("workhorse_dev", { database: "workhorse_dev" });
    state.queues = [queueStatus()];
    handleTuiKey(state, "p");
    const frame = renderTuiFrame(state);
    expect(frame).toContain('pause queue "default"? y to confirm');
  });

  it("clips every line to the terminal width", () => {
    const state = createTuiState("workhorse_dev", null);
    state.queues = [queueStatus({ queue: "a-very-long-queue-name" })];
    const frame = renderTuiFrame(state, 20, 40);
    for (const line of frame.split("\n")) expect(line.length).toBeLessThanOrEqual(20);
  });
});
