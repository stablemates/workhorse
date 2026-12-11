import { afterEach, describe, expect, it, vi } from "vitest";
import { DeadlineExceededError, ExecutionTimeoutError } from "../src/errors.js";
import { createHandlerContext } from "../src/handler-context.js";
import type { ScheduleWaitResult } from "../src/queue/checkpoints-progress-waits.js";
import { WorkerLogSink, stdoutLogResource } from "../src/stdout-log.js";
import { TaskAttempt, type TaskAttemptServices } from "../src/task-attempt.js";
import {
  registerTelemetryProvider,
  type TaskExecutionOutcome,
  type WorkhorseTelemetryProvider,
} from "../src/telemetry.js";
import type { ClaimedTask, ExpireOwnedStatus, HeartbeatBatchStatus } from "../src/types.js";
import type { WorkerQueueApi } from "../src/worker.js";

function claimedTask(overrides: Partial<ClaimedTask> = {}): ClaimedTask {
  return {
    id: "attempt-task",
    queue: "default",
    type: "attempt",
    priority: 0,
    payload: null,
    contractVersion: null,
    resultMaxBytes: 1_048_576,
    redactErrorDetails: false,
    traceContext: null,
    attempt: 1,
    maxAttempts: 1,
    retryPolicy: null,
    deadlineAt: null,
    executionTimeoutMs: null,
    attemptTimeoutAt: null,
    fenceToken: 1n,
    leaseExpiresAt: new Date(Date.now() + 30_000),
    ...overrides,
  };
}

function fakeServices() {
  const heartbeat: {
    status?: (status: HeartbeatBatchStatus, sentAt: number) => void;
    removed: number;
  } = { removed: 0 };
  const services: TaskAttemptServices = {
    workerId: "attempt-worker",
    leaseMs: 30_000,
    // Off: these tests read the records of the registered test provider only.
    logSink: new WorkerLogSink(null, stdoutLogResource("unknown_service:nodejs")),
    acknowledgeCancel: vi.fn<TaskAttemptServices["acknowledgeCancel"]>(async () => true),
    expireOwned: vi.fn<TaskAttemptServices["expireOwned"]>(async () => "deadline_exceeded"),
    addHeartbeatLease: (_task, status) => {
      heartbeat.status = status;
      return () => {
        heartbeat.removed += 1;
      };
    },
  };
  return { services, heartbeat };
}

// An expire_owned_v1 answer the test delivers when it chooses.
function deferredExpiry() {
  let resolve!: (status: ExpireOwnedStatus) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ExpireOwnedStatus>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (thrown) {
    return thrown;
  }
  return undefined;
}

// A telemetry provider that keeps each workhorse.worker.expiration_request_failed record.
function recordExpirationRequestFailures() {
  const records: Parameters<WorkhorseTelemetryProvider["emitLog"]>[0][] = [];
  const unregister = registerTelemetryProvider({
    emitLog(record) {
      if (record.eventName === "workhorse.worker.expiration_request_failed") records.push(record);
    },
    createCounter: () => ({ add() {} }),
    createHistogram: () => ({ record() {} }),
    createGauge: () => ({ record() {} }),
    registerObservations: () => () => {},
    activeContext: () => undefined,
    injectTraceContext: () => null,
    extractTraceContext: () => undefined,
    withSpan: async (_name, _attributes, operation) =>
      operation({
        setAttribute() {
          return this;
        },
        setAttributes() {
          return this;
        },
        setStatus() {
          return this;
        },
        recordException() {},
      }),
  });
  return { records, unregister };
}

function startAttempt(task = claimedTask(), claimSentAt = performance.now()) {
  const { services, heartbeat } = fakeServices();
  const activation: { outcome: TaskExecutionOutcome } = { outcome: "unknown" };
  const attempt = new TaskAttempt(task, services, activation, claimSentAt);
  return { attempt, services, heartbeat, activation };
}

describe("TaskAttempt", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // SM-1884: a stale failure or release reconciles through the expiration request in flight.
  it("reconciles a stale settlement with the answer of the expiration request in flight", async () => {
    const { attempt, services, heartbeat, activation } = startAttempt();
    const expiry = deferredExpiry();
    vi.mocked(services.expireOwned).mockImplementation(() => expiry.promise);
    heartbeat.status?.("deadline_exceeded", performance.now());

    const reconciled = attempt.reconcileStale();
    expiry.resolve("deadline_exceeded");

    await expect(reconciled).resolves.toBe("deadline_exceeded");
    expect(services.expireOwned).toHaveBeenCalledTimes(1);
    expect(activation.outcome).toBe("deadline_exceeded");
    attempt.stop();
  });

  it("waits at most one second for an expiration request that keeps answering not_due", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat, activation } = startAttempt();
    vi.mocked(services.expireOwned).mockResolvedValue("not_due");
    heartbeat.status?.("deadline_exceeded", performance.now());
    let settled = false;
    const reconciled = attempt.reconcileStale().then((outcome) => {
      settled = true;
      return outcome;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(reconciled).resolves.toBe("stale");
    expect(activation.outcome).toBe("lease_lost");
    expect(attempt.arbiter.is("lease_expired")).toBe(true);
    attempt.stop();
  });

  it("logs a failed expiration request and settles with an empty arbiter", async () => {
    const { records, unregister } = recordExpirationRequestFailures();
    try {
      const { attempt, services, heartbeat } = startAttempt();
      vi.mocked(services.expireOwned).mockRejectedValue(new TypeError("connection lost"));
      heartbeat.status?.("deadline_exceeded", performance.now());

      await expect(attempt.settleExpiration()).resolves.toBeUndefined();

      expect(attempt.arbiter.outcome).toBeUndefined();
      expect(records).toEqual([
        expect.objectContaining({
          severity: "warn",
          attributes: expect.objectContaining({
            "workhorse.worker.id": "attempt-worker",
            "error.type": "TypeError",
          }),
        }),
      ]);
      attempt.stop();
    } finally {
      unregister();
    }
  });

  it("waits at most one second for an expiration request that never answers", async () => {
    vi.useFakeTimers({ now: 0 });
    const { records, unregister } = recordExpirationRequestFailures();
    const unhandled: unknown[] = [];
    const recordUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", recordUnhandled);
    try {
      const { attempt, services, heartbeat } = startAttempt();
      const expiry = deferredExpiry();
      vi.mocked(services.expireOwned).mockImplementation(() => expiry.promise);
      heartbeat.status?.("deadline_exceeded", performance.now());
      let settled = false;
      const settlement = attempt.settleExpiration().then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await settlement;

      expect(attempt.arbiter.outcome).toBeUndefined();
      expect(records).toEqual([
        expect.objectContaining({
          severity: "warn",
          attributes: expect.objectContaining({ "error.type": "timeout" }),
        }),
      ]);
      // A late rejection after the wait ended is consumed, not left unhandled.
      expiry.reject(new Error("connection closed"));
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(unhandled).toEqual([]);
      attempt.stop();
    } finally {
      process.off("unhandledRejection", recordUnhandled);
      unregister();
    }
  });

  it("allows durable effects while the lease is held and refuses them after it is lost", () => {
    const { attempt, heartbeat } = startAttempt();
    expect(() => attempt.requireLease()).not.toThrow();

    heartbeat.status!("stale", Date.now());

    expect(attempt.signal.aborted).toBe(true);
    expect(() => attempt.requireLease()).toThrow("Task lease was lost");
    expect(attempt.arbiter.is("lease_expired")).toBe(true);
    expect(heartbeat.removed).toBe(1);
  });

  // SM-2073: the process runner logs how many handlers the shutdown abort stopped.
  it("reports only the shutdown abort that changed the signal", () => {
    const { attempt } = startAttempt();

    expect(attempt.abortForShutdown()).toBe(true);
    expect(attempt.abortForShutdown()).toBe(false);
    expect(attempt.signal.reason).toMatchObject({ name: "WorkerShutdownError" });
  });

  it("reports no shutdown abort when another outcome already aborted the signal", () => {
    const { attempt, heartbeat } = startAttempt();
    heartbeat.status!("stale", Date.now());

    expect(attempt.abortForShutdown()).toBe(false);
  });

  it("rethrows the abort reason when an expiry ended the attempt", () => {
    const { attempt, heartbeat } = startAttempt();

    heartbeat.status!("timeout_exceeded", Date.now());

    expect(() => attempt.requireLease()).toThrow(ExecutionTimeoutError);
  });

  it("suspends once, and a later suspension still throws without replacing the outcome", () => {
    const { attempt } = startAttempt();

    const childSuspension = thrownBy(() => attempt.suspend("suspended_for_child"));
    expect(typeof childSuspension).toBe("symbol");
    expect(attempt.arbiter.is("suspended_for_child")).toBe(true);
    expect(attempt.signal.reason).toBe(childSuspension);

    const waitSuspension = thrownBy(() => attempt.suspend("suspended_for_wait"));
    expect(typeof waitSuspension).toBe("symbol");
    expect(waitSuspension).not.toBe(childSuspension);
    expect(attempt.arbiter.is("suspended_for_child")).toBe(true);
    expect(thrownBy(() => attempt.requireLease())).toBe(childSuspension);
  });

  // SM-1929: PostgreSQL parked the task, so the code after the sleep must not run before the wake,
  // whatever outcome won while the wait request was in flight.
  it.each([
    {
      winner: "a stale heartbeat",
      task: claimedTask({ leaseExpiresAt: new Date(30_000) }),
      win: async (attempt: ReturnType<typeof startAttempt>) =>
        attempt.heartbeat.status!("stale", performance.now()),
      reason: "Task lease was lost",
    },
    {
      winner: "a stale expiry answer",
      task: claimedTask({ deadlineAt: new Date(1_000), leaseExpiresAt: new Date(30_000) }),
      win: async ({ services }: ReturnType<typeof startAttempt>) => {
        vi.mocked(services.expireOwned).mockResolvedValue("stale");
        await vi.advanceTimersByTimeAsync(1_001);
      },
      reason: "Task lease was lost",
    },
    {
      winner: "the lease watchdog",
      task: claimedTask({ leaseExpiresAt: new Date(30_000) }),
      win: async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      },
      reason: "No heartbeat was accepted within the task lease",
    },
  ])("stops the handler at a scheduled sleep after $winner", async ({ task, win, reason }) => {
    vi.useFakeTimers({ now: 0 });
    const started = startAttempt(task, performance.now());
    const { attempt } = started;
    let answer!: (result: ScheduleWaitResult) => void;
    const scheduleWait = vi.fn<WorkerQueueApi["scheduleWait"]>(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const context = createHandlerContext(
      { scheduleWait } as unknown as WorkerQueueApi,
      "attempt-worker",
      task,
      attempt,
    );
    let ranAfterSleep = false;
    const handler = (async () => {
      await context.sleep("cooling-off", 60_000);
      ranAfterSleep = true;
    })();
    const outcome = handler.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(scheduleWait).toHaveBeenCalledTimes(1);

    await win(started);
    expect(attempt.arbiter.is("lease_expired")).toBe(true);
    expect(attempt.signal.reason).toMatchObject({ message: reason });
    answer({
      status: "scheduled",
      wait: {
        taskId: task.id,
        name: "cooling-off",
        mode: "relative",
        durationMs: 60_000,
        requestedWakeAt: null,
        wakeAt: new Date(60_000),
        attempt: 1,
        fenceToken: task.fenceToken,
        workerId: "attempt-worker",
        createdAt: new Date(0),
      },
    });

    expect(typeof (await outcome)).toBe("symbol");
    expect(ranAfterSleep).toBe(false);
    // The suspension does not replace the outcome that won first.
    expect(attempt.arbiter.is("lease_expired")).toBe(true);
    attempt.stop();
  });

  it("fires the local deadline and aborts once PostgreSQL confirms the expiry", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat } = startAttempt(
      claimedTask({ deadlineAt: new Date(1_000) }),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(attempt.signal.aborted).toBe(false);
    expect(services.expireOwned).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(services.expireOwned).toHaveBeenCalledTimes(1);
    expect(attempt.signal.reason).toBeInstanceOf(DeadlineExceededError);
    expect(heartbeat.removed).toBe(1);
    await attempt.settleExpiration();
    expect(attempt.arbiter.is("deadline_exceeded")).toBe(true);
  });

  it("measures the attempt timeout from database time when the worker clock runs ahead", async () => {
    // PostgreSQL claimed the task at its time 0 and granted a 10-second timeout. The worker's
    // wall clock reads 5 seconds later than the database's.
    vi.useFakeTimers({ now: 5_000 });
    const { attempt, services } = startAttempt(
      claimedTask({ attemptTimeoutAt: new Date(10_000), leaseExpiresAt: new Date(30_000) }),
    );
    const startedAt = performance.now();
    vi.mocked(services.expireOwned).mockImplementation(async () =>
      performance.now() - startedAt > 10_000 ? "timeout_exceeded" : "not_due",
    );

    await vi.advanceTimersByTimeAsync(5_001);
    expect(attempt.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(attempt.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2);

    expect(attempt.signal.reason).toBeInstanceOf(ExecutionTimeoutError);
    await attempt.settleExpiration();
    expect(attempt.arbiter.is("attempt_timeout")).toBe(true);
  });

  it("keeps the handler running on not_due and asks PostgreSQL again", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat } = startAttempt(
      claimedTask({ attemptTimeoutAt: new Date(1_000) }),
    );
    const answers: ExpireOwnedStatus[] = ["not_due", "not_due", "timeout_exceeded"];
    vi.mocked(services.expireOwned).mockImplementation(async () => answers.shift()!);

    await vi.advanceTimersByTimeAsync(1_001);
    expect(services.expireOwned).toHaveBeenCalledTimes(1);
    expect(attempt.signal.aborted).toBe(false);
    expect(heartbeat.removed).toBe(0);
    expect(() => attempt.requireLease()).not.toThrow();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(services.expireOwned).toHaveBeenCalledTimes(3);
    expect(attempt.signal.reason).toBeInstanceOf(ExecutionTimeoutError);
    expect(heartbeat.removed).toBe(1);
  });

  it("stops asking PostgreSQL once another outcome wins", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services } = startAttempt(claimedTask({ attemptTimeoutAt: new Date(1_000) }));
    vi.mocked(services.expireOwned).mockImplementation(async () => "not_due");

    await vi.advanceTimersByTimeAsync(1_001);
    attempt.arbiter.submit("completed");
    attempt.stop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(services.expireOwned).toHaveBeenCalledTimes(1);
    expect(attempt.signal.aborted).toBe(false);
    await attempt.settleExpiration();
  });

  it("stops asking PostgreSQL once the attempt stops without an outcome", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services } = startAttempt(claimedTask({ attemptTimeoutAt: new Date(1_000) }));
    vi.mocked(services.expireOwned).mockImplementation(async () => "not_due");

    await vi.advanceTimersByTimeAsync(1_001);
    attempt.stop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(services.expireOwned).toHaveBeenCalledTimes(1);
    await attempt.settleExpiration();
  });

  it("keeps asking after a heartbeat reports the expiry that PostgreSQL first called not_due", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat } = startAttempt(
      claimedTask({ deadlineAt: new Date(1_000) }),
    );
    const answers: ExpireOwnedStatus[] = ["not_due", "deadline_exceeded"];
    vi.mocked(services.expireOwned).mockImplementation(async () => answers.shift()!);

    await vi.advanceTimersByTimeAsync(1_001);
    heartbeat.status!("deadline_exceeded", performance.now());
    expect(attempt.signal.reason).toBeInstanceOf(DeadlineExceededError);
    await vi.advanceTimersByTimeAsync(1_000);
    await attempt.settleExpiration();

    expect(services.expireOwned).toHaveBeenCalledTimes(2);
    expect(attempt.arbiter.is("deadline_exceeded")).toBe(true);
  });

  it("reports the confirmed deadline when a heartbeat answers stale before the expiry answer", async () => {
    // expire_owned_v1 commits the deadline, a heartbeat evaluated after that commit finds no
    // active row, and its stale answer arrives before expire_owned_v1's own answer.
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat } = startAttempt(
      claimedTask({ deadlineAt: new Date(1_000) }),
    );
    const expiry = deferredExpiry();
    vi.mocked(services.expireOwned).mockReturnValue(expiry.promise);

    await vi.advanceTimersByTimeAsync(1_001);
    expect(services.expireOwned).toHaveBeenCalledTimes(1);
    heartbeat.status!("stale", performance.now());
    expect(attempt.signal.aborted).toBe(false);
    expect(heartbeat.removed).toBe(1);

    expiry.resolve("deadline_exceeded");
    await attempt.settleExpiration();
    await vi.advanceTimersByTimeAsync(0);

    expect(attempt.signal.reason).toBeInstanceOf(DeadlineExceededError);
    expect(attempt.arbiter.is("deadline_exceeded")).toBe(true);
  });

  it("reports the confirmed attempt timeout when a heartbeat answers stale before the expiry answer", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat } = startAttempt(
      claimedTask({ attemptTimeoutAt: new Date(1_000) }),
    );
    const expiry = deferredExpiry();
    vi.mocked(services.expireOwned).mockReturnValue(expiry.promise);

    await vi.advanceTimersByTimeAsync(1_001);
    heartbeat.status!("stale", performance.now());
    expiry.resolve("timeout_exceeded");
    await attempt.settleExpiration();
    await vi.advanceTimersByTimeAsync(0);

    expect(attempt.signal.reason).toBeInstanceOf(ExecutionTimeoutError);
    expect(attempt.arbiter.is("attempt_timeout")).toBe(true);
  });

  it("reports a lost lease when the expiry in flight also finds the task gone", async () => {
    // Another worker recovered the task. Both the heartbeat and expire_owned_v1 answer stale.
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat } = startAttempt(
      claimedTask({ deadlineAt: new Date(1_000) }),
    );
    const expiry = deferredExpiry();
    vi.mocked(services.expireOwned).mockReturnValue(expiry.promise);

    await vi.advanceTimersByTimeAsync(1_001);
    heartbeat.status!("stale", performance.now());
    expiry.resolve("stale");
    await attempt.settleExpiration();
    await vi.advanceTimersByTimeAsync(0);

    expect(() => attempt.requireLease()).toThrow("Task lease was lost");
    expect(attempt.arbiter.is("lease_expired")).toBe(true);
  });

  it("reports a lost lease when the expiry in flight fails after a heartbeat answered stale", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat } = startAttempt(
      claimedTask({ deadlineAt: new Date(1_000) }),
    );
    const expiry = deferredExpiry();
    vi.mocked(services.expireOwned).mockReturnValue(expiry.promise);

    await vi.advanceTimersByTimeAsync(1_001);
    heartbeat.status!("stale", performance.now());
    expiry.reject(new Error("connection refused"));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(services.expireOwned).toHaveBeenCalledTimes(1);
    expect(() => attempt.requireLease()).toThrow("Task lease was lost");
    expect(attempt.arbiter.is("lease_expired")).toBe(true);
  });

  it("ends the lease window when the expiry in flight never answers after a stale heartbeat", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat } = startAttempt(
      claimedTask({ deadlineAt: new Date(1_000) }),
    );
    vi.mocked(services.expireOwned).mockReturnValue(deferredExpiry().promise);

    await vi.advanceTimersByTimeAsync(1_001);
    heartbeat.status!("stale", performance.now());
    await vi.advanceTimersByTimeAsync(28_998);
    expect(attempt.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(attempt.arbiter.is("lease_expired")).toBe(true);
    expect(() => attempt.requireLease()).toThrow("No heartbeat was accepted within the task lease");
  });

  it("keeps the handler running when PostgreSQL cannot be asked, and asks again", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services } = startAttempt(claimedTask({ deadlineAt: new Date(1_000) }));
    vi.mocked(services.expireOwned)
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValue("deadline_exceeded");

    await vi.advanceTimersByTimeAsync(1_001);
    expect(attempt.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(services.expireOwned).toHaveBeenCalledTimes(2);
    expect(attempt.signal.reason).toBeInstanceOf(DeadlineExceededError);
  });

  // SM-2013: the other six SDKs log each failed expiry request while the handler runs.
  it("logs each failed expiration request while the handler runs", async () => {
    vi.useFakeTimers({ now: 0 });
    const { records, unregister } = recordExpirationRequestFailures();
    try {
      const { attempt, services } = startAttempt(claimedTask({ deadlineAt: new Date(1_000) }));
      vi.mocked(services.expireOwned)
        .mockRejectedValueOnce(new TypeError("connection refused"))
        .mockRejectedValueOnce("pool exhausted")
        .mockResolvedValue("deadline_exceeded");

      await vi.advanceTimersByTimeAsync(1_001);
      expect(records).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);

      expect(services.expireOwned).toHaveBeenCalledTimes(3);
      expect(attempt.signal.reason).toBeInstanceOf(DeadlineExceededError);
      expect(records).toEqual(
        ["TypeError", "string"].map((errorType) =>
          expect.objectContaining({
            severity: "warn",
            eventName: "workhorse.worker.expiration_request_failed",
            attributes: expect.objectContaining({
              "workhorse.task.id": "attempt-task",
              "workhorse.queue.name": "default",
              "workhorse.worker.id": "attempt-worker",
              "error.type": errorType,
            }),
          }),
        ),
      );
    } finally {
      unregister();
    }
  });

  it("keeps asking when the name of the error of a failed request throws", async () => {
    vi.useFakeTimers({ now: 0 });
    const { records, unregister } = recordExpirationRequestFailures();
    try {
      const { attempt, services } = startAttempt(claimedTask({ deadlineAt: new Date(1_000) }));
      const failure = new Error("connection lost");
      Object.defineProperty(failure, "name", {
        get() {
          throw new Error("the name is unavailable");
        },
      });
      vi.mocked(services.expireOwned)
        .mockRejectedValueOnce(failure)
        .mockResolvedValue("deadline_exceeded");

      await vi.advanceTimersByTimeAsync(2_001);

      expect(services.expireOwned).toHaveBeenCalledTimes(2);
      expect(attempt.signal.reason).toBeInstanceOf(DeadlineExceededError);
      expect(records).toEqual([
        expect.objectContaining({ attributes: expect.objectContaining({ "error.type": "Error" }) }),
      ]);
    } finally {
      unregister();
    }
  });

  it("logs a timer request that fails after the handler ended once, at settlement", async () => {
    vi.useFakeTimers({ now: 0 });
    const { records, unregister } = recordExpirationRequestFailures();
    try {
      const { attempt, services } = startAttempt(claimedTask({ deadlineAt: new Date(1_000) }));
      const expiry = deferredExpiry();
      vi.mocked(services.expireOwned).mockImplementation(() => expiry.promise);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(services.expireOwned).toHaveBeenCalledTimes(1);

      const settlement = attempt.settleExpiration();
      expiry.reject(new TypeError("connection lost"));
      await settlement;

      expect(records).toEqual([
        expect.objectContaining({
          body: "Worker settles a task without the answer of its expiry request",
        }),
      ]);
      attempt.stop();
    } finally {
      unregister();
    }
  });

  it("stop cancels the expiration timer and releases the heartbeat lease", () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services, heartbeat } = startAttempt(
      claimedTask({ attemptTimeoutAt: new Date(1_000) }),
    );

    attempt.stop();
    vi.advanceTimersByTime(10_000);

    expect(attempt.signal.aborted).toBe(false);
    expect(services.expireOwned).not.toHaveBeenCalled();
    expect(heartbeat.removed).toBe(1);
    heartbeat.status!("accepted", Date.now());
    vi.advanceTimersByTime(60_000);
    expect(attempt.signal.aborted).toBe(false);
  });

  it("aborts as lease_expired once no renewal has been accepted for one lease", () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt } = startAttempt();

    vi.advanceTimersByTime(29_999);
    expect(attempt.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);

    expect(attempt.arbiter.is("lease_expired")).toBe(true);
    expect(thrownBy(() => attempt.requireLease())).toBeInstanceOf(Error);
  });

  it("extends the lease window from the send time of each accepted heartbeat", () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, heartbeat } = startAttempt();

    vi.advanceTimersByTime(20_000);
    heartbeat.status!("accepted", 15_000);
    vi.advanceTimersByTime(24_999);
    expect(attempt.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);

    expect(attempt.arbiter.is("lease_expired")).toBe(true);
  });

  it("ends the lease window on time when the worker clock jumps backward", () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt } = startAttempt();

    vi.setSystemTime(-60_000);
    vi.advanceTimersByTime(30_000);

    expect(attempt.arbiter.is("lease_expired")).toBe(true);
  });

  it("fires the attempt timeout on time when the worker clock jumps backward", async () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, services } = startAttempt(claimedTask({ attemptTimeoutAt: new Date(1_000) }));
    vi.mocked(services.expireOwned).mockResolvedValue("timeout_exceeded");

    vi.setSystemTime(-60_000);
    await vi.advanceTimersByTimeAsync(1_001);

    expect(services.expireOwned).toHaveBeenCalledTimes(1);
    expect(attempt.signal.reason).toBeInstanceOf(ExecutionTimeoutError);
  });

  it("ends the lease window at once when the claim answer arrives a full lease late", () => {
    vi.useFakeTimers({ now: 0 });
    vi.advanceTimersByTime(30_000);
    const { attempt } = startAttempt(claimedTask(), 0);

    expect(attempt.arbiter.is("lease_expired")).toBe(true);
    expect(() => attempt.requireLease()).toThrow("No heartbeat was accepted within the task lease");
  });

  it("ends the lease window at once when a heartbeat answer arrives a full lease late", () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, heartbeat } = startAttempt();

    vi.advanceTimersByTime(29_000);
    heartbeat.status!("accepted", 0);
    expect(attempt.arbiter.is("lease_expired")).toBe(false);
    vi.advanceTimersByTime(500);
    heartbeat.status!("accepted", -1_000);

    expect(attempt.arbiter.is("lease_expired")).toBe(true);
  });

  it("keeps the lease window when a heartbeat answers busy", () => {
    vi.useFakeTimers({ now: 0 });
    const { attempt, heartbeat } = startAttempt();

    vi.advanceTimersByTime(20_000);
    heartbeat.status!("busy", 15_000);
    vi.advanceTimersByTime(9_999);
    expect(attempt.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);

    expect(attempt.arbiter.is("lease_expired")).toBe(true);
  });

  it("never reopens an ended window with a late accepted answer, even before its timer fires", () => {
    // The window ended at 30,000 ms, but the watchdog timer has not run yet, for example because
    // the event loop was busy. An accepted answer from a round sent at 20,000 ms arrives at
    // 30,100 ms. It must end the window, not extend it to 50,000 ms.
    const startedAt = performance.now();
    const { attempt, heartbeat } = startAttempt(claimedTask(), startedAt - 30_000 + 50);
    const now = vi.spyOn(performance, "now").mockReturnValue(startedAt + 100);
    try {
      heartbeat.status!("accepted", startedAt - 10_000);
      expect(attempt.arbiter.is("lease_expired")).toBe(true);
      expect(() => attempt.requireLease()).toThrow(
        "No heartbeat was accepted within the task lease",
      );
    } finally {
      now.mockRestore();
      attempt.stop();
    }
  });

  it("records the first execution outcome only", () => {
    const { attempt, activation } = startAttempt();

    attempt.recordFailure("ready");
    attempt.recordFailure("failed");

    expect(activation.outcome).toBe("retry");
    expect(attempt.arbiter.is("failed")).toBe(true);
  });
});
