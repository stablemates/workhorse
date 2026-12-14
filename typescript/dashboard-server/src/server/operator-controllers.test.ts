import {
  NameSizeLimitError,
  SignalIdempotencyConflictError,
  type Admin,
  type Queue,
} from "@stablemates/workhorse";
import { describe, expect, it, vi } from "vitest";
import { createDashboardOperatorControllers } from "./operator-controllers.js";

describe("shared dashboard operator controllers", () => {
  it("routes application and operator calls while delegating host audit plumbing", async () => {
    const queue = {
      cancel: vi.fn<() => Promise<unknown>>().mockResolvedValue({
        status: "canceled",
        taskId: "task-1",
        state: "canceled",
        currentAttempt: 0,
        requestedAt: new Date("2026-08-12T12:01:00.000Z"),
        requestedBy: "configured-operator",
        reason: "deploy",
        finishedAt: new Date("2026-08-12T12:01:00.000Z"),
      }),
      sendSignal: vi.fn<() => Promise<unknown>>().mockResolvedValue({
        status: "delivered",
        taskId: "task-1",
        name: "approval",
        payload: { approved: true },
        deliveredAt: new Date("2026-08-12T12:02:00.000Z"),
        deliveredBy: "configured-operator",
      }),
      completeHumanWait: vi.fn<() => Promise<unknown>>().mockResolvedValue({
        status: "completed",
        taskId: "task-1",
        name: "review",
        payload: { approved: true },
        completedAt: new Date("2026-08-12T12:03:00.000Z"),
        completedBy: "configured-operator",
      }),
    } as unknown as Queue;
    const admin = {
      runTaskNow: vi.fn<() => Promise<unknown>>().mockResolvedValue({
        status: "released",
        taskId: "task-1",
        state: "ready",
        runAt: new Date("2026-08-12T12:00:00.000Z"),
      }),
      pauseQueue: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      resumeQueue: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      purgeQueue: vi.fn<() => Promise<number>>().mockResolvedValue(3),
      setWorkerPaused: vi.fn<() => Promise<{ paused: boolean }>>().mockResolvedValue({
        paused: true,
      }),
      redrive: vi.fn<() => Promise<unknown>>().mockResolvedValue({
        status: "redriven",
        sourceTaskId: "task-1",
        targetTaskId: "task-2",
        sourceState: "failed",
        targetState: "ready",
        requestedAt: new Date("2026-08-12T12:04:00.000Z"),
      }),
      redriveMany: vi.fn<() => Promise<unknown>>().mockResolvedValue({
        results: [
          {
            status: "redriven",
            sourceTaskId: "task-3",
            targetTaskId: "task-4",
            sourceState: "failed",
            targetState: "ready",
            requestedAt: new Date("2026-08-12T12:05:00.000Z"),
          },
          {
            status: "not_failed",
            sourceTaskId: "task-5",
            targetTaskId: null,
            sourceState: "succeeded",
            targetState: null,
            requestedAt: null,
          },
        ],
        nextCursor: { finishedAt: "2026-08-12T12:05:00.000000Z", taskId: "task-5" },
      }),
    } as unknown as Admin;
    const actions: string[] = [];
    const controllers = createDashboardOperatorControllers({
      requestedBy: "configured-operator",
      run: async (action, operation) => {
        actions.push(action.kind);
        return operation({ admin, queue });
      },
    });
    const audit = { actor: "browser-actor", reason: "deploy", requestId: "request-1" };

    await expect(
      controllers.queueController.setQueuePaused?.("critical", true, audit),
    ).resolves.toEqual({ paused: true });
    await expect(
      controllers.queueController.setQueuePaused?.("critical", false, audit),
    ).resolves.toEqual({ paused: false });
    await expect(controllers.queueController.purgeQueue?.("critical", audit)).resolves.toEqual({
      deletedCount: 3,
    });
    await expect(controllers.taskController.runTaskNow?.("task-1", audit)).resolves.toEqual({
      status: "released",
      id: "task-1",
      state: "ready",
      runAt: "2026-08-12T12:00:00.000Z",
    });
    await expect(controllers.taskController.cancelTask?.("task-1", audit)).resolves.toMatchObject({
      status: "canceled",
      requestedAt: "2026-08-12T12:01:00.000Z",
      finishedAt: "2026-08-12T12:01:00.000Z",
    });
    await expect(
      controllers.taskController.signalTask?.(
        "task-1",
        "approval",
        { approved: true },
        "request-1",
        audit,
      ),
    ).resolves.toMatchObject({
      status: "delivered",
      deliveredAt: "2026-08-12T12:02:00.000Z",
    });
    await expect(
      controllers.taskController.completeHumanWait?.(
        "task-1",
        "review",
        { approved: true },
        "request-2",
        audit,
      ),
    ).resolves.toMatchObject({
      status: "completed",
      completedAt: "2026-08-12T12:03:00.000Z",
    });
    await expect(controllers.taskController.redriveTask?.("task-1", audit)).resolves.toEqual({
      status: "redriven",
      sourceTaskId: "task-1",
      targetTaskId: "task-2",
      sourceState: "failed",
      targetState: "ready",
      requestedAt: "2026-08-12T12:04:00.000Z",
    });
    await expect(
      controllers.taskController.redriveDeadLetters?.(
        { queue: "critical", taskType: "charge", tags: ["billing"] },
        25,
        null,
        audit,
      ),
    ).resolves.toEqual({
      results: [
        {
          status: "redriven",
          sourceTaskId: "task-3",
          targetTaskId: "task-4",
          sourceState: "failed",
          targetState: "ready",
          requestedAt: "2026-08-12T12:05:00.000Z",
        },
        {
          status: "not_failed",
          sourceTaskId: "task-5",
          targetTaskId: null,
          sourceState: "succeeded",
          targetState: null,
          requestedAt: null,
        },
      ],
      nextCursor: { finishedAt: "2026-08-12T12:05:00.000000Z", taskId: "task-5" },
    });
    await expect(
      controllers.workerController.setWorkerPaused?.("worker-1", true, audit),
    ).resolves.toEqual({ paused: true });

    expect(actions).toEqual([
      "setQueuePaused",
      "setQueuePaused",
      "purgeQueue",
      "runTaskNow",
      "cancelTask",
      "signalTask",
      "completeHumanWait",
      "redriveTask",
      "redriveDeadLetters",
      "setWorkerPaused",
    ]);
    expect(admin.pauseQueue).toHaveBeenCalledWith("critical", audit);
    expect(admin.resumeQueue).toHaveBeenCalledWith("critical", audit);
    expect(admin.purgeQueue).toHaveBeenCalledWith("critical", audit);
    expect(admin.runTaskNow).toHaveBeenCalledWith("task-1", audit);
    expect(queue.cancel).toHaveBeenCalledWith("task-1", {
      requestedBy: "configured-operator",
      reason: "deploy",
    });
    expect(queue.sendSignal).toHaveBeenCalledWith(
      "task-1",
      "approval",
      { approved: true },
      {
        idempotencyKey: "request-1",
        requestedBy: "configured-operator",
      },
    );
    expect(queue.completeHumanWait).toHaveBeenCalledWith(
      "task-1",
      "review",
      { approved: true },
      { idempotencyKey: "request-2", requestedBy: "configured-operator" },
    );
    // Redrive writes a permanent lineage row, so the configured actor is what it is attributed to.
    expect(admin.redrive).toHaveBeenCalledWith("task-1", {
      actor: "configured-operator",
      reason: "deploy",
      requestId: "request-1",
    });
    expect(admin.redriveMany).toHaveBeenCalledWith(
      { queue: "critical", type: "charge", tags: ["billing"] },
      { actor: "configured-operator", reason: "deploy", requestId: "request-1" },
      { limit: 25 },
    );
    expect(admin.setWorkerPaused).toHaveBeenCalledWith("worker-1", true, {
      actor: "configured-operator",
      reason: "deploy",
      requestId: "request-1",
    });
  });

  it("sends only the dead-letter filters a selection actually set, and continues from a cursor", async () => {
    const redriveMany = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ results: [], nextCursor: null });
    const controllers = createDashboardOperatorControllers({
      run: (_action, operation) =>
        operation({ queue: {} as Queue, admin: { redriveMany } as unknown as Admin }),
    });
    const audit = { actor: "operator", reason: "backlog", requestId: "request-3" };

    await expect(
      controllers.taskController.redriveDeadLetters?.(
        { queue: null, taskType: null, tags: [] },
        100,
        { finishedAt: "2026-08-12T12:05:00.000000Z", taskId: "task-5" },
        audit,
      ),
    ).resolves.toEqual({ results: [], nextCursor: null });

    // An empty queue, type, or tag list is not a filter: Admin.redriveMany rejects an empty one,
    // and sending it would narrow a selection the operator never narrowed.
    expect(redriveMany).toHaveBeenCalledWith({}, audit, {
      limit: 100,
      cursor: { finishedAt: "2026-08-12T12:05:00.000000Z", taskId: "task-5" },
    });
  });

  it("reports the source ID only for a redrive refusal from core", async () => {
    const redrive = vi.fn<Admin["redrive"]>();
    const { taskController } = createDashboardOperatorControllers({
      run: (_action, operation) =>
        operation({ queue: {} as Queue, admin: { redrive } as unknown as Admin }),
    });
    const audit = { actor: "operator", reason: "retry", requestId: "request-1" };
    const sourceTaskId = "task-1";
    redrive.mockRejectedValueOnce(new NameSizeLimitError("task type", 257, 256, sourceTaskId));
    await expect(taskController.redriveTask?.(sourceTaskId, audit)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Cannot redrive task task-1: its task type exceeds 256 UTF-8 bytes.",
    });

    for (const error of [
      new NameSizeLimitError("task type", 257, 256),
      Object.assign(new Error("private"), { name: "NameSizeLimitError", sourceTaskId }),
    ]) {
      redrive.mockRejectedValueOnce(error);
      await expect(taskController.redriveTask?.(sourceTaskId, audit)).rejects.toBe(error);
    }
  });

  it("keeps a signal conflict error when core has no retained delivery", async () => {
    const conflict = new SignalIdempotencyConflictError("task-1", "approval");
    const sendSignal = vi.fn<Queue["sendSignal"]>().mockRejectedValue(conflict);
    const { taskController } = createDashboardOperatorControllers({
      run: (_action, operation) =>
        operation({ queue: { sendSignal } as unknown as Queue, admin: {} as Admin }),
    });
    const audit = { actor: "operator", reason: "retry", requestId: "request-1" };
    await expect(taskController.signalTask?.("task-1", "approval", {}, "key", audit)).rejects.toBe(
      conflict,
    );
  });

  it("reports a missing worker consistently", async () => {
    const controllers = createDashboardOperatorControllers({
      run: (_action, operation) =>
        operation({
          queue: {} as Queue,
          admin: {
            setWorkerPaused: vi.fn<() => Promise<null>>().mockResolvedValue(null),
          } as unknown as Admin,
        }),
    });

    await expect(
      controllers.workerController.setWorkerPaused?.("gone", true, {
        actor: "operator",
        reason: "deploy",
        requestId: "request-2",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Worker not found" });
  });

  it("cancels a task group through Admin and projects the snapshot onto the wire", async () => {
    const cancelTaskGroup = vi.fn<() => Promise<unknown>>().mockResolvedValueOnce({
      id: "group-1",
      state: "finished",
      result: "failed",
      counts: { total: 2, succeeded: 1, failed: 0, canceled: 1, pending: 0 },
      createdAt: new Date("2026-10-11T10:00:00.000Z"),
      sealedAt: new Date("2026-10-11T10:00:01.000Z"),
      finishedAt: new Date("2026-10-11T10:00:02.000Z"),
      canceledAt: new Date("2026-10-11T10:00:02.000Z"),
      canceledBy: "configured-operator",
      cancelReason: "stuck import",
      // Admin may list the callbacks in any order; the wire order is finish, success, failure.
      callbacks: [
        { kind: "onFailure", taskId: "task-9" },
        { kind: "onFinish", taskId: "task-8" },
      ],
    });
    cancelTaskGroup.mockResolvedValueOnce(null);
    const actions: string[] = [];
    const controllers = createDashboardOperatorControllers({
      requestedBy: "configured-operator",
      run: (action, operation) => {
        actions.push(action.kind);
        return operation({ queue: {} as Queue, admin: { cancelTaskGroup } as unknown as Admin });
      },
    });
    const audit = { actor: "browser-actor", reason: "stuck import", requestId: "request-3" };

    await expect(controllers.taskController.cancelTaskGroup?.("group-1", audit)).resolves.toEqual({
      id: "group-1",
      // The Admin snapshot has no name here, as one of an earlier release, so the wire gets null.
      name: null,
      state: "finished",
      result: "failed",
      counts: { total: 2, succeeded: 1, failed: 0, canceled: 1, pending: 0 },
      createdAt: "2026-10-11T10:00:00.000Z",
      sealedAt: "2026-10-11T10:00:01.000Z",
      finishedAt: "2026-10-11T10:00:02.000Z",
      canceledAt: "2026-10-11T10:00:02.000Z",
      canceledBy: "configured-operator",
      cancelReason: "stuck import",
      callbacks: [
        { kind: "onFinish", taskId: "task-8" },
        { kind: "onFailure", taskId: "task-9" },
      ],
    });
    await expect(controllers.taskController.cancelTaskGroup?.("gone", audit)).resolves.toBeNull();
    expect(cancelTaskGroup).toHaveBeenCalledWith("group-1", {
      ...audit,
      actor: "configured-operator",
    });
    expect(actions).toEqual(["cancelTaskGroup", "cancelTaskGroup"]);
  });
});
