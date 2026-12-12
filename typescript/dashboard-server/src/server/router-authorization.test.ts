import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";
import { dashboardRouter, isDashboardMutation, type DashboardRpcContext } from "./router.js";

const AUDIT = { actor: "browser", reason: "because", requestId: "request-1" };
const TASK_ID = "00000000-0000-4000-8000-000000000000";

/**
 * One valid input per state-changing procedure.
 *
 * The inputs must validate, because oRPC checks the schema before the handler runs and a rejected
 * input would prove nothing about authorization. The table is asserted to cover exactly the
 * router's mutation set, so a new mutation cannot be added without a row here.
 */
const MUTATION_INPUTS: Readonly<Record<string, unknown>> = {
  enqueueTest: { kind: "success", audit: AUDIT },
  setSchedulePaused: {
    kind: "user",
    namespace: "reports",
    name: "nightly",
    paused: true,
    audit: AUDIT,
  },
  setQueuePaused: { queue: "default", paused: true, audit: AUDIT },
  purgeQueue: { queue: "default", audit: AUDIT },
  setQueueTier: { queue: "default", tier: "fast", audit: AUDIT },
  setQueueHistory: { queue: "default", recordAttempts: true, audit: AUDIT },
  setWorkerPaused: { workerId: "worker-1", paused: true, audit: AUDIT },
  overrideMaintenancePolicy: { definition: { timezone: "UTC" }, audit: AUDIT },
  revertMaintenancePolicy: { settings: ["timezone"], audit: AUDIT },
  overrideRetentionPolicy: { definition: { taskEventRetentionDays: 7 }, audit: AUDIT },
  revertRetentionPolicy: { settings: ["taskEventRetentionDays"], audit: AUDIT },
  runTaskNow: { id: TASK_ID, audit: AUDIT },
  cancelTask: { id: TASK_ID, audit: AUDIT },
  signalTask: {
    id: TASK_ID,
    name: "approved",
    payload: {},
    idempotencyKey: "signal-1",
    audit: AUDIT,
  },
  completeHumanWait: {
    id: TASK_ID,
    name: "approval",
    result: {},
    idempotencyKey: "wait-1",
    audit: AUDIT,
  },
  redriveTask: { id: TASK_ID, audit: AUDIT },
  redriveDeadLetters: { audit: AUDIT },
  previewRedriveDeadLetters: { audit: AUDIT },
  cancelTaskGroup: { id: TASK_ID, audit: AUDIT },
};

function readOnlyContext(): DashboardRpcContext {
  return {
    database: { execute: vi.fn<DashboardRpcContext["database"]["execute"]>() },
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

describe("dashboard mutation authorization", () => {
  it("names every state-changing procedure the router declares", () => {
    const declared = Object.keys(dashboardRouter.dashboard).filter((name) =>
      isDashboardMutation(`dashboard.${name}`),
    );

    expect(new Set(declared)).toEqual(new Set(Object.keys(MUTATION_INPUTS)));
  });

  it.each(Object.entries(MUTATION_INPUTS))(
    "refuses %s on a read-only dashboard before touching the database",
    async (name, input) => {
      const context = readOnlyContext();
      const client = createRouterClient(dashboardRouter, { context });

      await expect(
        (client.dashboard as Record<string, (value: unknown) => Promise<unknown>>)[name]?.(input),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "This dashboard is read-only" });
      expect(context.database.execute).not.toHaveBeenCalled();
    },
  );

  it.each(Object.entries(MUTATION_INPUTS))(
    "names %s when a writable host does not provide it",
    async (name, input) => {
      // A writable host that wires no demo operator and no controllers.
      const context: DashboardRpcContext = { ...readOnlyContext(), operator: { mode: "writable" } };
      const client = createRouterClient(dashboardRouter, { context });

      await expect(
        (client.dashboard as Record<string, (value: unknown) => Promise<unknown>>)[name]?.(input),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
        status: 403,
        message: `This dashboard host does not provide the ${name} action`,
      });
      expect(context.database.execute).not.toHaveBeenCalled();
    },
  );

  it.each(Object.entries(MUTATION_INPUTS))(
    "refuses a %s request ID of more than 512 UTF-8 bytes before touching the database",
    async (name, input) => {
      const context: DashboardRpcContext = { ...readOnlyContext(), operator: { mode: "writable" } };
      const client = createRouterClient(dashboardRouter, { context });
      const document = input as { audit: typeof AUDIT };
      const oversized = {
        ...document,
        audit: { ...document.audit, requestId: `${"é".repeat(256)}x` },
      };

      await expect(
        (client.dashboard as Record<string, (value: unknown) => Promise<unknown>>)[name]?.(
          oversized,
        ),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        data: {
          issues: [
            {
              code: "custom",
              path: ["audit", "requestId"],
              message: "The request ID must contain at most 512 UTF-8 bytes",
            },
          ],
        },
      });
      expect(context.database.execute).not.toHaveBeenCalled();
    },
  );

  it("measures the request ID as sent, before it removes whitespace", async () => {
    const context: DashboardRpcContext = { ...readOnlyContext(), operator: { mode: "writable" } };
    const client = createRouterClient(dashboardRouter, { context });

    await expect(
      client.dashboard.cancelTaskGroup({
        id: TASK_ID,
        audit: { ...AUDIT, requestId: `${"a".repeat(512)} ` },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(context.database.execute).not.toHaveBeenCalled();
  });

  it.each(Object.keys(MUTATION_INPUTS))(
    "requires a matching Origin for %s, because the host classifies it as a mutation",
    (name) => {
      expect(isDashboardMutation(`dashboard.${name}`)).toBe(true);
    },
  );
});

describe("queues capability flags", () => {
  const page = {
    capturedAt: "2026-12-04T12:00:00.000Z",
    queues: [],
    concurrencyPoliciesCapped: false,
    rateLimitPoliciesCapped: false,
    budgets: [],
    budgetsCapped: false,
  };

  function contextWith(overrides: Partial<DashboardRpcContext>): DashboardRpcContext {
    const context = { ...readOnlyContext(), ...overrides };
    vi.mocked(context.database.execute).mockResolvedValue({ rows: [{ result: page }] } as never);
    return context;
  }

  type QueueController = Required<NonNullable<DashboardRpcContext["queueController"]>>;
  const controller: QueueController = {
    setQueuePaused: vi.fn<QueueController["setQueuePaused"]>(),
    purgeQueue: vi.fn<QueueController["purgeQueue"]>(),
    setQueueTier: vi.fn<QueueController["setQueueTier"]>(),
    setQueueHistory: vi.fn<QueueController["setQueueHistory"]>(),
  };

  it("reports each queue mutation on a writable host with a full controller", async () => {
    const client = createRouterClient(dashboardRouter, {
      context: contextWith({ operator: { mode: "writable" }, queueController: controller }),
    });

    await expect(client.dashboard.queues()).resolves.toEqual({
      ...page,
      canPause: true,
      canPurge: true,
      canSetTier: true,
      canSetHistory: true,
    });
  });

  it("reports no queue mutation on a read-only host, also with a controller", async () => {
    const client = createRouterClient(dashboardRouter, {
      context: contextWith({ queueController: controller }),
    });

    await expect(client.dashboard.queues()).resolves.toMatchObject({
      canPause: false,
      canPurge: false,
      canSetTier: false,
      canSetHistory: false,
    });
  });

  it("reports only the methods that the controller of a writable host provides", async () => {
    const client = createRouterClient(dashboardRouter, {
      context: contextWith({
        operator: { mode: "writable" },
        queueController: { setQueuePaused: controller.setQueuePaused },
      }),
    });

    await expect(client.dashboard.queues()).resolves.toMatchObject({
      canPause: true,
      canPurge: false,
      canSetTier: false,
      canSetHistory: false,
    });
  });
});
