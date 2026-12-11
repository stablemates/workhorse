import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";
import { dashboardRouter, type DashboardRpcContext } from "./router.js";

function context(): DashboardRpcContext {
  const database = {
    execute: vi.fn<DashboardRpcContext["database"]["execute"]>(),
  } as DashboardRpcContext["database"];
  return {
    database,
    queue: {} as DashboardRpcContext["queue"],
    admin: {} as DashboardRpcContext["admin"],
    configuredWorkers: [],
    environment: "test",
    authenticatedActor: "operator",
    readQueueHealth: vi.fn<DashboardRpcContext["readQueueHealth"]>(),
    maintenanceLoops: { tickIntervalMs: 1_000 },
    operator: { mode: "read-only" },
  };
}

describe("dashboard read RPC input bounds", () => {
  it.each(["tasks", "events"] as const)("rejects a deep %s page before querying", async (rpc) => {
    const rpcContext = context();
    const client = createRouterClient(dashboardRouter, { context: rpcContext });

    await expect(client.dashboard[rpc]({ page: 101 })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(rpcContext.database.execute).not.toHaveBeenCalled();
  });

  it.each([
    ["tasks", { search: "x".repeat(201) }],
    ["tasks", { queue: "x".repeat(201) }],
    ["activity", { worker: "x".repeat(201) }],
    ["events", { taskType: "x".repeat(201) }],
  ] as const)("rejects an oversized %s filter before querying", async (rpc, input) => {
    const rpcContext = context();
    const client = createRouterClient(dashboardRouter, { context: rpcContext });

    await expect(client.dashboard[rpc](input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(rpcContext.database.execute).not.toHaveBeenCalled();
  });

  it.each([
    { rangeStart: "2026-08-15T12:00:00.000Z" },
    { rangeEnd: "2026-08-15T13:00:00.000Z" },
    {
      rangeStart: "2026-08-15T14:00:00.000Z",
      rangeEnd: "2026-08-15T13:00:00.000Z",
    },
  ])("rejects an incomplete or reversed event range before querying", async (input) => {
    const rpcContext = context();
    const client = createRouterClient(dashboardRouter, { context: rpcContext });

    await expect(client.dashboard.events(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(rpcContext.database.execute).not.toHaveBeenCalled();
  });
});

describe("dashboard numbers past the double range", () => {
  // JSON.parse reads a number past the double range as infinity. Each host refuses it in each
  // field, also in a field that the schema drops (ADR 0132).
  it("refuses an infinite number in an undeclared field before querying", async () => {
    const rpcContext = context();
    const client = createRouterClient(dashboardRouter, { context: rpcContext });
    const input = { queue: "mail", undeclared: { deep: [Number.POSITIVE_INFINITY] } };

    await expect(client.dashboard.tasks(input as { queue: string })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "request body has a number past the double range",
    });
    expect(rpcContext.database.execute).not.toHaveBeenCalled();
  });

  it("refuses a mutation on a read-only host before it reads the numbers", async () => {
    const client = createRouterClient(dashboardRouter, { context: context() });
    const input = {
      id: "00000000-0000-4000-8000-000000000001",
      name: "approval",
      payload: { count: Number.NEGATIVE_INFINITY },
      idempotencyKey: "key",
      audit: { actor: "operator", reason: "test", requestId: "request" },
    };

    await expect(client.dashboard.signalTask(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
