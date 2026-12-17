import { FlagIcon } from "@phosphor-icons/react";
import type {
  DashboardTaskDetail,
  DashboardTaskRow,
} from "@stablemates/workhorse-dashboard-server/wire";
import { describe, expect, it } from "vitest";
import { taskFeatures } from "./task-features.js";

const timestamp = "2026-12-12T15:30:00Z";

function row(overrides: Partial<DashboardTaskRow> = {}): DashboardTaskRow {
  return {
    id: "task-1",
    queue: "batch",
    type: "scheduled.checkpoints",
    tags: ["debounce", "wait", "priority", "budget"],
    state: "ready",
    priority: 0,
    blockedReason: null,
    prerequisiteTaskIds: [],
    attempt: 1,
    maxAttempts: 25,
    retryPolicy: null,
    keyed: false,
    cancellation: null,
    runAt: timestamp,
    workerId: null,
    lastWorkerId: null,
    finishedAt: null,
    errorMessage: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    durability: null,
    waitName: null,
    wakeAt: null,
    wait: null,
    signalWait: null,
    humanWait: null,
    ...overrides,
  };
}

function event(type: string, details: unknown = null) {
  return { id: type, type, details, attempt: 1, occurredAt: timestamp };
}

describe("task indicators", () => {
  it("does not infer indicators from names, tags, the default attempt cap or an ordinary scheduled run", () => {
    expect(taskFeatures(row())).toEqual([]);
    expect(taskFeatures(row({ state: "scheduled", maxAttempts: 1 }))).toEqual([]);
    expect(taskFeatures(row({ attempt: 2 }))).toMatchObject([
      { label: "Retries", description: "Attempt 2 of 25. Default backoff." },
    ]);
    expect(taskFeatures(row({ maxAttempts: 3 }))).toMatchObject([{ label: "Retries" }]);
  });

  it.each([-100, 100])("shows priority %i for rows and task details", (priority) => {
    const task = row({ priority });
    const detail = { identity: task, events: [] } as unknown as DashboardTaskDetail;
    expect(taskFeatures(task)).toMatchObject([
      { id: "priority", icon: FlagIcon, label: `Priority ${priority}`, stripValue: priority },
    ]);
    expect(taskFeatures(detail)).toEqual(taskFeatures(task));
  });

  it("explains the fast tier timeout reset in rows and task details", () => {
    const task = row({ featureHints: { executionTimeoutMs: 5_000 } });
    const detail = {
      identity: { state: "ready", executionTimeoutMs: 5_000 },
      events: [event("enqueued", { tier: "fast" })],
    } as DashboardTaskDetail;
    expect(taskFeatures(task)).toMatchObject([
      {
        label: "Execution timeout",
        description: "5s of active execution. On the fast tier, each claim restarts the timeout.",
      },
    ]);
    expect(taskFeatures(detail)).toEqual(taskFeatures(task));
  });

  it("puts current waits before configuration and history, with one distinct icon per indicator", () => {
    const features = taskFeatures(
      row({
        priority: 9,
        retryPolicy: { type: "fixed", delayMs: 300 },
        featureHints: {
          enqueueMode: "debounce",
          enqueueWindowMs: 5_000,
          debounceSchedule: "preserve",
          deadlineAt: timestamp,
          executionTimeoutMs: 850,
          hasConcurrencyKey: true,
          queueMaxActive: 8,
          queueMaxActivePerKey: 2,
          queueRateLimit: 1,
          queueRateIntervalMs: 500,
          queueBurst: 1,
          keyRateLimit: 1,
          keyRateIntervalMs: 2500,
          keyBurst: 3,
          budgetName: "catalog",
          budgetCost: 4,
          budgetMaxActive: 6,
          budgetRateLimit: 5,
          budgetRateIntervalMs: 1000,
          budgetBurst: 8,
          cooldownUntil: timestamp,
          groupId: "group-1",
          scheduleName: "hourly",
          scheduleNamespace: "billing",
          hasCheckpoints: true,
          hasBatch: true,
          isChild: true,
        },
      }),
    );
    expect(features[0]).toMatchObject({ kind: "wait", label: "Budget cooldown" });
    expect(features.filter((item) => item.kind === "configured").map((item) => item.label)).toEqual(
      [
        "Priority 9",
        "Debounce",
        "Claim budget",
        "Weighted cost",
        "Budget concurrency",
        "Budget rate limit",
        "Queue claim spacing",
        "Queue concurrency",
        "Per-key rate limit",
        "Per-key concurrency",
        "Task group",
        "Deadline",
        "Execution timeout",
        "Schedule",
        "Retries",
      ],
    );
    expect(features.slice(-3).map((item) => item.label)).toEqual([
      "Child task",
      "Checkpoints",
      "Batch",
    ]);
    expect(new Set(features.map((item) => item.icon)).size).toBe(features.length);
    expect(new Set(features.map((item) => item.id)).size).toBe(features.length);
    const descriptions = features.map((item) => item.description).join(" ");
    for (const text of [
      "Initial window: 5s",
      "Initial schedule: preserve",
      "catalog",
      "4 tokens",
      "500ms",
      "2500ms",
      "Burst: 3",
      "850ms",
      "billing / hourly",
      "300 ms",
    ]) {
      expect(descriptions).toContain(text);
    }
  });

  it("uses retained throttle evidence ahead of a synthetic idempotency event or row mode", () => {
    const featureHints = { enqueueMode: "throttle", enqueueWindowMs: 10_000 } as const;
    const detail = {
      identity: { state: "ready" },
      featureHints,
      events: [
        event("enqueued", {
          tier: "fast",
          idempotency: {
            scope: "private",
            key_digest: "private",
            key_length: 4,
            request_digest: "private",
            ttl_ms: 600_000,
          },
        }),
      ],
    } as DashboardTaskDetail;
    const features = taskFeatures(row({ featureHints, enqueueMode: "idempotency", keyed: true }));
    expect(features).toEqual(taskFeatures(detail));
    expect(features).toMatchObject([
      { label: "Throttle", description: expect.stringContaining("Window: 10s") },
    ]);
    expect(taskFeatures(row({ keyed: true }))).toMatchObject([{ label: "Keyed" }]);
  });

  it("shows only Keyed for ambiguous fast-tier events, even on hosts without feature hints", () => {
    const keyed = taskFeatures(row({ keyed: true }));
    for (const idempotency of [
      { scope: "private", expires_at: timestamp },
      {
        scope: "private",
        key_digest: "private",
        key_length: 4,
        request_digest: "private",
        ttl_ms: 86_400_000,
      },
    ]) {
      const detail = {
        identity: { state: "succeeded" },
        events: [event("enqueued", { tier: "fast", idempotency })],
      } as DashboardTaskDetail;
      expect(taskFeatures(detail)).toEqual(keyed);
      expect(taskFeatures({ ...detail, featureHints: {} })).toEqual(keyed);
    }
  });

  it.each([
    [3_600_000, "1 hour"],
    [86_400_000, "24 hours"],
    [172_800_000, "2 days"],
    [3_600_001, "3600001ms"],
  ] as const)("shows an exact enqueue window for %i ms", (enqueueWindowMs, label) => {
    const features = taskFeatures(
      row({ featureHints: { enqueueMode: "idempotency", enqueueWindowMs } }),
    );
    expect(features[0]?.description).toContain(`Window: ${label}.`);
  });

  it("uses only complete applicable limits and does not infer a wait from a budget or rate", () => {
    const features = taskFeatures(
      row({
        featureHints: {
          budgetName: "catalog",
          budgetCost: 1,
          budgetRateLimit: 1,
          budgetRateIntervalMs: 1500,
          budgetBurst: 1,
          queueRateLimit: 1,
          queueRateIntervalMs: 500,
          queueMaxActivePerKey: 2,
          keyRateLimit: 1,
          keyRateIntervalMs: 500,
          keyBurst: 1,
          executionTimeoutMs: 0,
          deadlineAt: "invalid",
        },
      }),
    );
    expect(features).toMatchObject([
      { label: "Claim budget", kind: "configured" },
      { label: "Budget claim spacing", kind: "configured" },
    ]);
    expect(taskFeatures(row({ featureHints: { queuePaused: true } }))).toMatchObject([
      { kind: "wait", label: "Queue paused" },
    ]);
  });

  it("distinguishes external decisions, signals, timer waits and permits from each other", () => {
    const scheduled = row({ state: "scheduled", waitName: "review" });
    expect(taskFeatures(scheduled)).toEqual([]);
    const decision = { name: "review", deadlineAt: timestamp, quickAction: null };
    expect(taskFeatures({ ...scheduled, humanWait: decision })).toMatchObject([
      { kind: "wait", label: "Human decision" },
    ]);
    expect(taskFeatures({ ...scheduled, signalWait: decision })).toMatchObject([
      { kind: "wait", label: "Signal" },
    ]);
    expect(
      taskFeatures({ ...scheduled, wait: { name: "review", mode: "relative", wakeAt: timestamp } }),
    ).toMatchObject([{ kind: "wait", label: "Durable wait" }]);
    const permit = taskFeatures({
      ...scheduled,
      featureHints: {
        permitName: "translate",
        permitBudget: "catalog",
        permitCost: 2,
        permitWakeAt: timestamp,
      },
    });
    expect(permit).toMatchObject([
      {
        kind: "wait",
        label: "Checkpoint permit",
        description: expect.stringContaining("catalog. Cost: 2"),
      },
    ]);
  });

  it("does not count child joins twice as ordinary dependency gates", () => {
    const blocked = row({
      state: "blocked",
      blockedReason: "prerequisite_pending",
      prerequisiteTaskIds: ["child"],
    });
    expect(taskFeatures(blocked)).toMatchObject([{ kind: "wait", label: "Dependencies" }]);
    expect(
      taskFeatures({ ...blocked, featureHints: { hasDependencies: true, hasChildren: true } }),
    ).toMatchObject([{ kind: "wait", label: "Child tasks" }]);
  });

  it("uses older detail evidence without exposing raw keys, values, payloads or rejected submissions", () => {
    const detail = {
      identity: {
        state: "ready",
        concurrencyKey: "private-key",
        executionTimeoutMs: 700,
        deadlineAt: timestamp,
      },
      concurrencyPolicy: { maxActive: 12, maxActivePerKey: 3 },
      group: { id: "g1" },
      claimBudget: {
        name: "vendor",
        cost: 2,
        current: {
          defined: true,
          rateLimit: 1,
          burst: 3,
          rateIntervalMs: 5000,
          availableTokens: 1,
        },
      },
      payload: "private-payload",
      checkpoints: [{ value: "private-checkpoint" }],
      batchExecutions: [{ id: "batch-1" }],
      events: [
        event("debounce_rejected", { debounce: { window_ms: 500 } }),
        event("enqueued", { throttle: { window_ms: 2000, key_preview: "private-preview" } }),
        event("checkpoint_saved"),
        event("batch_dispatched"),
      ],
    } as DashboardTaskDetail;
    const features = taskFeatures(detail);
    expect(features[0]).toMatchObject({ kind: "wait", label: "Insufficient tokens" });
    expect(features.map((item) => item.label)).toEqual([
      "Insufficient tokens",
      "Throttle",
      "Claim budget",
      "Weighted cost",
      "Budget rate limit",
      "Queue concurrency",
      "Per-key concurrency",
      "Task group",
      "Deadline",
      "Execution timeout",
      "Checkpoints",
      "Batch",
    ]);
    expect(JSON.stringify(features)).not.toContain("private");
  });

  it("does not turn past events or stale limits into current waits on a terminal task", () => {
    const detail = {
      identity: {
        state: "canceled",
        blockedReason: "prerequisite_pending",
        prerequisiteTaskIds: ["p1"],
      },
      featureHints: {
        budgetName: "provider",
        cooldownUntil: timestamp,
        queuePaused: true,
        queueMaxActive: 2,
        hasCheckpoints: true,
      },
      events: [
        "human_wait_created",
        "human_wait_completed",
        "signal_received",
        "wait_elapsed",
        "checkpoint_permit_scheduled",
        "checkpoint_saved",
        "cancel_requested",
        "canceled",
      ].map((type) => event(type)),
    } as DashboardTaskDetail;
    const features = taskFeatures(detail);
    expect(features.some((item) => item.kind === "wait")).toBe(false);
    expect(features.map((item) => item.label)).toEqual([
      "Claim budget",
      "Human decision",
      "Signal",
      "Checkpoint permit",
      "Durable wait",
      "Dependencies",
      "Checkpoints",
      "Cancellation",
    ]);
  });

  it("ignores malformed or unrelated event data", () => {
    const detail = {
      identity: { state: "active" },
      events: [
        event("enqueued", { debounce: { window_ms: [] }, idempotency: {} }),
        event("debounce_rejected", { debounce: { window_ms: 400 } }),
        event("claimed", { claim_budget: "private" }),
        event("signal_rejected"),
        event("human_wait_rejected"),
      ],
    } as DashboardTaskDetail;
    expect(taskFeatures(detail)).toEqual([]);
  });

  it("reads safe enqueue evidence and retained joins from old detail events", () => {
    const detail = {
      identity: { state: "succeeded" },
      events: [
        event("enqueued", {
          idempotency: {
            scope: "private",
            key_digest: "private",
            key_length: 4,
            request_digest: "private",
            ttl_ms: 600_000,
          },
        }),
        event("children_joined"),
      ],
    } as DashboardTaskDetail;
    const features = taskFeatures(detail);
    expect(features).toMatchObject([
      { label: "Idempotency", description: expect.stringContaining("Window: 10m") },
      { label: "Child tasks", kind: "recorded" },
    ]);
    expect(JSON.stringify(features)).not.toContain("private");
  });

  it("reports a full budget only when current evidence confirms it on a ready task", () => {
    const detail = {
      identity: { state: "ready" },
      claimBudget: {
        name: "vendor",
        cost: 1,
        current: { defined: true, maxActive: 3, atCapacity: true },
      },
    } as DashboardTaskDetail;
    expect(taskFeatures(detail)[0]).toMatchObject({ label: "Budget concurrency", kind: "wait" });
    detail.identity.state = "active";
    expect(taskFeatures(detail).every((item) => item.kind === "configured")).toBe(true);
  });
});
