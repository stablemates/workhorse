import {
  CheckpointConflictError,
  WaitConflictError,
} from "../src/queue/checkpoints-progress-waits.js";
import {
  ChildConflictError,
  ChildLimitExceededError,
  ChildResultLimitExceededError,
} from "../src/queue/child-tasks.js";
import { HumanWaitConflictError } from "../src/queue/human-waits.js";
import { SignalWaitConflictError } from "../src/queue/signals.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { context as otelContext, propagation, trace, type Context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { registerOpenTelemetry } from "@stablemates/workhorse-otel";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  ClaimedTask,
  EnqueueRequest,
  ExpireOwnedStatus,
  TaskAttemptOutcome,
  Json,
  Queryable,
} from "../src/index.js";
import {
  assertFixtureValue,
  assertProtocolErrorValue,
  loadSqlProtocolFixtures,
  normalizeFixtureValue,
  assertSqlProtocolCompatible,
  verifySqlProtocolFixtures,
  verifyFixtureExecution,
  readPointer,
} from "../../../scripts/verify-sql-protocol.js";
import type {
  RuntimeFixture,
  ReplayConflictRuntimeFixture,
  BatchRuntimeFixture,
  BudgetAdmissionRaceRuntimeFixture,
  CheckpointNoValueRuntimeFixture,
  CooperativeCancellationRuntimeFixture,
  ExpirationRuntimeFixture,
  GracefulDrainRuntimeFixture,
  HeartbeatCadenceRuntimeFixture,
  HeartbeatBusyRuntimeFixture,
  HeartbeatFailureRuntimeFixture,
  JsonRoundTripRuntimeFixture,
  JsonValue,
  LeaseLossRuntimeFixture,
  RefusedCompletionRuntimeFixture,
  MaintenancePhaseErrorRuntimeFixture,
  MissingHandlerRuntimeFixture,
  OversizedResultRuntimeFixture,
  OversizedCheckpointRuntimeFixture,
  ResultContractFailureRuntimeFixture,
  ShutdownCancellationRuntimeFixture,
  PollCadenceRuntimeFixture,
  ReleaseRunRuntimeFixture,
  TypeFilteredClaimRuntimeFixture,
  ReleaseWaitRuntimeFixture,
  SlotRefillRuntimeFixture,
  QueueFairnessRuntimeFixture,
  QueueFairnessCostRuntimeFixture,
  SubscriptionRecoveryRuntimeFixture,
  RuntimeBodyInjection,
  RuntimeFunctionInjection,
  RuntimeWriteOperation,
  SuspensionRaceRuntimeFixture,
  SuspensionReplayRuntimeFixture,
  TracePropagationRuntimeFixture,
} from "../../../scripts/verify-sql-protocol.js";
import {
  Admin,
  MINIMUM_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  Queue,
  Worker,
  WORKHORSE_SCHEMA_VERSION,
} from "../src/index.js";
import { Pool } from "pg";
import { raceBudgetAdmission } from "./support/budget-race.js";
import { createDatabaseTestHarness } from "./support/db.js";
import { runDurableScriptPhase } from "./support/durable-script.js";
import { answerSchemaCheck } from "./support/schema-check.js";
import { workerHeartbeatReservation, type WorkerHeartbeatChannel } from "../src/worker-internal.js";
import { unreservedQueue } from "../src/worker-internal.js";
import { abortWorkerHandlers } from "../src/worker-failure.js";

const compatibilityDatabase = createDatabaseTestHarness(
  new URL("?compatibility", import.meta.url).href,
);
const sqlDatabase = createDatabaseTestHarness(new URL("?sql", import.meta.url).href);
const runtimeDatabase = createDatabaseTestHarness(new URL("?runtime", import.meta.url).href);
const requestDatabase = createDatabaseTestHarness(new URL("?requests", import.meta.url).href);
const conflictDatabase = createDatabaseTestHarness(
  new URL("?replay-conflict", import.meta.url).href,
);
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const traceExporter = new InMemorySpanExporter();
const traceProvider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(traceExporter)],
});
const contextManager = new AsyncLocalStorageContextManager();
// Loaded when Vitest collects the file, so that each runtime fixture can be its own test.
const sharedFixtures = await loadSqlProtocolFixtures(repository);

beforeAll(() => {
  otelContext.setGlobalContextManager(contextManager.enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(traceProvider);
});

afterAll(async () => {
  await traceProvider.shutdown();
  otelContext.disable();
  propagation.disable();
  trace.disable();
});

type RuntimeQueue = Queue & Pick<Admin, keyof Admin>;

function runtimeQueue(database: Queryable): RuntimeQueue {
  const queue = Reflect.construct(Queue, [database]) as Queue;
  const admin = new Admin(database);
  return new Proxy(queue, {
    get(target, property, receiver) {
      if (property in target) {
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
      const value = Reflect.get(admin, property, admin) as unknown;
      return typeof value === "function" ? value.bind(admin) : value;
    },
  }) as RuntimeQueue;
}

async function expectTaskStates(
  admin: Admin,
  ids: Map<string, string>,
  expected: Record<string, { state: string; attempt: number }>,
): Promise<void> {
  for (const [key, state] of Object.entries(expected)) {
    const id = ids.get(key);
    expect(id, `runtime fixture has no task named ${key}`).toBeDefined();
    await expect(admin.getTask(id!)).resolves.toMatchObject({
      state: state.state,
      currentAttempt: state.attempt,
    });
  }
}

async function expectAttemptCount(
  database: Queryable,
  taskId: string,
  expected: number,
): Promise<void> {
  const attempts = await database.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM workhorse.attempt_history WHERE task_id = $1",
    [taskId],
  );
  expect(attempts.rows).toEqual([{ count: expected }]);
}

async function expectAttemptOutcome(
  database: Queryable,
  taskId: string,
  expected: TaskAttemptOutcome | TaskAttemptOutcome[],
): Promise<void> {
  const attempts = await database.query<{ outcome: TaskAttemptOutcome }>(
    "SELECT outcome FROM workhorse.attempt_history WHERE task_id = $1 ORDER BY attempt",
    [taskId],
  );
  const outcomes = Array.isArray(expected) ? expected : [expected];
  expect(attempts.rows).toEqual(outcomes.map((outcome) => ({ outcome })));
}

function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function waitForCondition(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await sleep(5);
  }
}

// A bounded wait that is longer than the notification base.
async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  message: string,
): Promise<void> {
  const deadline = Date.now() + 7_000;
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error(message);
    await sleep(10);
  }
}

function waitForAbort(signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve) => {
    const onAbort = () => resolve(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function executeBatchRuntimeFixture(
  queue: Queue,
  admin: Admin,
  fixture: BatchRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const ids = new Map<string, string>();
  for (const task of fixture.tasks) {
    ids.set(
      task.key,
      await queue.enqueue(
        fixture.taskType,
        { key: task.key, outcome: task.outcome },
        {
          queue: queueName,
          priority: task.priority,
          maxAttempts: task.maxAttempts,
        },
      ),
    );
  }
  const seen: string[] = [];
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    concurrency: fixture.concurrency,
    retryDelayMs: 0,
  }).handleBatch<{ key: string; outcome: string }, { attempt: number }>(
    fixture.taskType,
    // SM-1538: a full batch dispatches at once. A short linger can split the batch when one member
    // starts late under host load, which changes the handler order.
    { maxSize: fixture.batchMaxSize, lingerMs: 1_000 },
    (items) => {
      seen.push(...items.map((item) => item.payload.key));
      return items.map(({ payload, context }) =>
        payload.outcome === "succeed" || context.task.attempt > 1
          ? { status: "succeeded" as const, result: { attempt: context.task.attempt } }
          : {
              status: "failed" as const,
              error: new Error(`${payload.outcome} on attempt ${context.task.attempt}`),
            },
      );
    },
  );

  await expect(worker.runOnce()).resolves.toBe(true);
  expect(seen).toEqual(fixture.expectedHandlerOrder);
  await expectTaskStates(admin, ids, fixture.expectedAfterFirstRun);
  await expect(worker.runOnce()).resolves.toBe(true);
  await expectTaskStates(admin, ids, fixture.expectedAfterSecondRun);
}

async function executeSuspensionReplayRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: SuspensionReplayRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const ids = new Map<string, string>();
  ids.set("suspension", await queue.enqueue(fixture.taskType, {}, { queue: queueName }));
  ids.set("following", await queue.enqueue(fixture.followingTaskType, {}, { queue: queueName }));
  let handlerRuns = 0;
  let checkpointOperations = 0;
  const seen: string[] = [];
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    maintenanceIntervalMs: 100,
  })
    .handle(fixture.taskType, async (_payload, context) => {
      handlerRuns += 1;
      seen.push(`suspension:${context.task.attempt}`);
      const prepared = await context.checkpoint(fixture.checkpointName, () => {
        checkpointOperations += 1;
        return { operation: checkpointOperations };
      });
      await context.sleep(fixture.waitName, fixture.waitMs);
      return { prepared, handlerRuns };
    })
    .handle(fixture.followingTaskType, (_payload, context) => {
      seen.push(`following:${context.task.attempt}`);
      return { handled: true };
    });

  await expect(worker.runOnce()).resolves.toBe(true);
  await expectTaskStates(admin, ids, fixture.expectedAfterSuspension);
  await expectAttemptCount(
    database,
    ids.get("suspension")!,
    fixture.expectedAttemptsAfterSuspension,
  );

  await expect(worker.runOnce()).resolves.toBe(true);
  await expectTaskStates(admin, ids, fixture.expectedAfterSlotRelease);

  // The wait is long enough that it cannot elapse between the suspension and the slot
  // release check on a slow runner. Rewind it, as the Go fixture does, instead of
  // sleeping through it, and promote it explicitly rather than waiting for the worker's
  // maintenance interval.
  await database.query(
    "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() - interval '1 millisecond' WHERE task_id = $1",
    [ids.get("suspension")!],
  );
  await database.query("SELECT * FROM workhorse.tick_v1(100, 100)");
  await expect(worker.runOnce()).resolves.toBe(true);
  await expectTaskStates(admin, ids, fixture.expectedAfterReplay);
  await expectAttemptCount(database, ids.get("suspension")!, fixture.expectedAttemptsAfterReplay);
  expect(seen).toEqual(fixture.expectedHandlerOrder);
  expect(handlerRuns).toBe(fixture.expectedHandlerRuns);
  expect(checkpointOperations).toBe(fixture.expectedCheckpointOperations);
}

/**
 * The injected `schedule_wait_v1` keeps the request of the worker in flight. Meanwhile the runner
 * parks the task on a connection of its own, so the next heartbeat answers `stale` and the handler
 * signal aborts. Only then does the runner release the `scheduled` answer. The handler must stop at
 * the wait although another outcome won first.
 */
async function executeSuspensionRaceRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Pool,
  fixture: SuspensionRaceRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(fixture.taskType, {}, { queue: queueName });
  const handlerSignal = deferred<AbortSignal>();
  let runsAfterWait = 0;
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    leaseMs: fixture.leaseMs,
    heartbeatMs: fixture.heartbeatMs,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (_payload, context) => {
    handlerSignal.resolve(context.signal);
    await context.sleep(fixture.waitName, fixture.waitMs);
    runsAfterWait += 1;
    return null;
  });

  const control = await database.connect();
  let runError: unknown;
  try {
    await withInjectedFunctionBody(control, fixture.injection, async () => {
      const execution = worker.runOnce().then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        const signal = await handlerSignal.promise;
        await waitUntil(async () => {
          const requested = await control.query<{ requested: string }>(
            fixture.injection.requestedQuery,
          );
          return requested.rows[0]?.requested === "true";
        }, `${fixture.id}: the wait request never reached PostgreSQL`);
        const committed = await control.query<{ status: string }>(fixture.injection.commit);
        expect(committed.rows, "the wait that the runner commits").toEqual([
          { status: "scheduled" },
        ]);
        const abort = waitForAbort(signal);
        const timeout = sleep(fixture.cancellationTimeoutMs, "timeout" as const);
        if ((await Promise.race([abort, timeout])) === "timeout") {
          throw new Error(`${fixture.id}: no stale heartbeat cancelled the handler`);
        }
      } finally {
        // The wait answer reaches the worker only after the stale heartbeat won.
        await control.query(fixture.injection.release);
        runError = await execution;
      }
    });
  } finally {
    control.release();
  }

  expect(runError, "the error of the worker run").toBeUndefined();
  expect(runsAfterWait, "runs of the code after the wait").toBe(fixture.expectedRunsAfterWait);
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedState.state,
    currentAttempt: fixture.expectedState.attempt,
  });
  await expectAttemptCount(database, id, fixture.expectedAttempts);
}

async function executeCooperativeCancellationRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: CooperativeCancellationRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(fixture.taskType, {}, { queue: queueName });
  const started = deferred();
  let abortReason: unknown;
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    leaseMs: fixture.leaseMs,
    heartbeatMs: fixture.heartbeatMs,
  }).handle(fixture.taskType, async (_payload, context) => {
    started.resolve();
    abortReason = await waitForAbort(context.signal);
    throw abortReason;
  });

  const execution = worker.runOnce();
  await started.promise;
  await expect(queue.cancel(id, { reason: fixture.cancelReason })).resolves.toMatchObject({
    status: "cancel_requested",
  });
  await expect(execution).resolves.toBe(true);
  expect(abortReason).toMatchObject({ name: fixture.expectedAbortReason });
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedState.state,
    currentAttempt: fixture.expectedState.attempt,
  });
  await expectAttemptOutcome(database, id, fixture.expectedAttemptOutcome);
}

// A maintenance tick calls timeout_owned_v1 for an overdue attempt. This statement does the same
// after it waits until PostgreSQL's clock reaches the attempt timeout.
const TIME_OUT_WHEN_DUE = `WITH due AS (
    SELECT task_id, worker_id, fence_token,
           pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM attempt_timeout_at - clock_timestamp())) + 0.01)
      FROM workhorse.task_runtime
     WHERE task_id = $1::uuid AND state = 'active'
  )
  SELECT workhorse.timeout_owned_v1(task_id, worker_id, fence_token) AS timed_out FROM due`;

// The TypeScript worker aborts a lost lease with a plain Error, so its message names the reason.
function abortReasonName(reason: unknown): string | undefined {
  if (!(reason instanceof Error)) return undefined;
  return reason.name === "Error" && reason.message === "Task lease was lost"
    ? "LeaseLostError"
    : reason.name;
}

async function executeExpirationRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Pool,
  fixture: ExpirationRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  // The expiry PostgreSQL holds for each attempt, from the start of its handler.
  const databaseExpiries: Date[] = [];
  // What PostgreSQL answered to the expiry requests of each attempt, in order.
  const expiryAnswers = new Map<number, ExpireOwnedStatus[]>();
  const [field, column] =
    fixture.mode === "deadline"
      ? (["deadlineAt", "deadline_at"] as const)
      : (["attemptTimeoutAt", "attempt_timeout_at"] as const);
  // The worker counts its local expiry from the clock reading of the claim. That reading is the
  // lease expiry less the lease. The worker starts to count when the attempt starts. So the claim
  // answer gives the worker an expiry `durationMs - localClockLeadMs` after that reading. The
  // handler then sets the database expiry `durationMs` after the attempt starts. Thus a slow claim
  // answer makes both expiries later, and the lead stays. An expiry that the database holds before
  // the attempt starts loses the lead to that delay. On a new connection, the delay can be longer
  // than one second.
  const earlyTimerQueue = new Proxy(queue, {
    get(target, property, receiver) {
      if (property === "claimMany") return undefined;
      if (property === "expireOwned") {
        return async (...args: Parameters<Queue["expireOwned"]>) => {
          const status = await target.expireOwned(...args);
          expiryAnswers.set(args[0].attempt, [
            ...(expiryAnswers.get(args[0].attempt) ?? []),
            status,
          ]);
          return status;
        };
      }
      if (property !== "claim") return Reflect.get(target, property, receiver);
      return async (...args: Parameters<Queue["claim"]>) => {
        const claimed = await target.claim(...args);
        if (claimed) {
          claimed[field] = new Date(
            claimed.leaseExpiresAt.getTime() -
              fixture.leaseMs +
              fixture.durationMs -
              fixture.localClockLeadMs,
          );
        }
        return claimed;
      };
    },
  });
  // The handler sets the expiry that PostgreSQL holds. The enqueued one only has to be far enough
  // away that the database cannot reach it first.
  const id = await queue.enqueue(
    fixture.taskType,
    {},
    fixture.mode === "deadline"
      ? {
          queue: queueName,
          deadline: new Date(Date.now() + 3_600_000),
          maxAttempts: fixture.maxAttempts,
        }
      : { queue: queueName, executionTimeoutMs: 3_600_000, maxAttempts: fixture.maxAttempts },
  );
  const abortReasons: unknown[] = [];
  // PostgreSQL's clock when each handler observed its cancellation.
  const cancelledAt: Date[] = [];
  const handled: { id: string; attempt: number }[] = [];
  const handlerSignals: AbortSignal[] = [];
  const worker = new Worker(earlyTimerQueue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    leaseMs: fixture.leaseMs,
    heartbeatMs: fixture.heartbeatMs,
  }).handle(fixture.taskType, async (_payload, context) => {
    handlerSignals.push(context.signal);
    handled.push({ id: context.task.id, attempt: context.task.attempt });
    const expiry = await database.query<{ expiry: Date }>(
      `UPDATE workhorse.task_runtime
          SET ${column} = clock_timestamp() + $2::integer * interval '1 millisecond'
        WHERE task_id = $1::uuid
        RETURNING ${column} AS expiry`,
      [context.task.id, fixture.durationMs],
    );
    databaseExpiries.push(expiry.rows[0]!.expiry);
    if (fixture.databaseTimesOutFirst) {
      const timedOut = await database.query<{ timed_out: boolean }>(TIME_OUT_WHEN_DUE, [
        context.task.id,
      ]);
      expect(timedOut.rows, "the timeout that PostgreSQL settles first").toEqual([
        { timed_out: true },
      ]);
    }
    const reason = await waitForAbort(context.signal);
    const now = await database.query<{ now: Date }>("SELECT clock_timestamp() AS now");
    cancelledAt.push(now.rows[0]!.now);
    abortReasons.push(reason);
    throw reason;
  });

  if ("injection" in fixture) worker.handle(fixture.followingTaskType, () => null);
  const runAll = async (): Promise<void> => {
    for (const expected of fixture.expectedAfterRuns) {
      // Each pass claims the task at once: no heartbeat holds the row of the settled attempt.
      await expect(worker.runOnce()).resolves.toBe(true);
      await expect(admin.getTask(id)).resolves.toMatchObject({
        state: expected.state,
        currentAttempt: expected.attempt,
        ...(expected.errorName === undefined ? {} : { error: { name: expected.errorName } }),
      });
    }
  };
  if ("injection" in fixture) {
    // The first expiry request fails. The worker asks again, and the runner holds that request on
    // a connection of its own until it has seen that the handler still runs. The run then ends
    // without an error.
    const { injection } = fixture;
    const control = await database.connect();
    const calls = async () =>
      Number((await control.query<{ calls: string }>(injection.callsQuery)).rows[0]!.calls);
    const requests = await withInjectedFunctionBody(control, injection, async () => {
      const runs = runAll().then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await waitUntil(
          async () => (await calls()) >= fixture.expectedMinimumExpiryRequests,
          `${fixture.id}: the worker did not ask again after the failed expiry request`,
        );
        expect(
          handlerSignals.map((signal) => signal.aborted),
          "a cancellation before PostgreSQL confirms the expiry",
        ).toEqual([false]);
      } finally {
        await control.query(injection.release);
      }
      const runError = await runs;
      if (runError !== undefined) throw runError;
      return calls();
    }).finally(() => control.release());
    expect(requests, "the expiry requests that reached PostgreSQL").toBeGreaterThanOrEqual(
      fixture.expectedMinimumExpiryRequests,
    );
    // The same worker claims the next task and completes it.
    const following = await queue.enqueue(fixture.followingTaskType, {}, { queue: queueName });
    await expect(worker.runOnce()).resolves.toBe(true);
    await expect(admin.getTask(following)).resolves.toMatchObject({
      state: fixture.expectedFollowingState.state,
      currentAttempt: fixture.expectedFollowingState.attempt,
    });
  } else {
    await runAll();
  }
  // A local timer that leads the database asks before the expiry, so PostgreSQL first answers
  // not_due. Without that answer, the fixture does not prove that the worker asks again.
  // An attempt that PostgreSQL timed out first leaves the late local timer no active attempt.
  if (fixture.databaseTimesOutFirst) {
    expect(
      handled.map(({ attempt }) => expiryAnswers.get(attempt)?.[0]),
      "the first answer to each attempt's expiry request",
    ).toEqual(handled.map(() => "stale"));
  }
  if (fixture.localClockLeadMs > 0) {
    expect(
      handled.map(({ attempt }) => expiryAnswers.get(attempt)?.[0]),
      "the first answer to each attempt's expiry request",
    ).toEqual(handled.map(() => "not_due"));
  }
  // Each pass ran the same task, at the next attempt.
  expect(handled).toEqual(fixture.expectedAfterRuns.map((_, run) => ({ id, attempt: run + 1 })));
  expect(abortReasons.map(abortReasonName)).toEqual(fixture.expectedAbortReasons);
  // Both times come from the database clock, so the worker clock cannot move either one.
  expect(databaseExpiries).toHaveLength(cancelledAt.length);
  expect(
    cancelledAt.map((at, attempt) => at.getTime() >= databaseExpiries[attempt]!.getTime()),
  ).toEqual(cancelledAt.map(() => fixture.expectedCancelledAfterDatabaseExpiry));
  await expectAttemptOutcome(database, id, fixture.expectedAttemptOutcomes);
}

// A fixture that stalls heartbeatMany pins round scheduling on the shared pool. A reserved heartbeat
// connection would bound the stalled round instead, so those fixtures hide the reservation.
function withoutHeartbeatReservation<T extends object>(queue: T): T {
  return new Proxy(queue, {
    get(target, property, receiver) {
      if (property === workerHeartbeatReservation) return undefined;
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

async function executeLeaseLossRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: LeaseLossRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(
    fixture.taskType,
    {},
    {
      queue: queueName,
      maxAttempts: fixture.maxAttempts,
    },
  );
  const started = deferred();
  const allowHeartbeat = deferred();
  let abortMessage: string | undefined;
  const rejectedWrites = new Map<string, string>();
  const heartbeatMany = queue.heartbeatMany.bind(queue);
  const heartbeat = vi.spyOn(queue, "heartbeatMany").mockImplementation(async (...arguments_) => {
    await allowHeartbeat.promise;
    return heartbeatMany(...arguments_);
  });
  const worker = new Worker(withoutHeartbeatReservation(queue), {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    leaseMs: fixture.leaseMs,
    heartbeatMs: fixture.heartbeatMs,
  }).handle(fixture.taskType, async (_payload, context) => {
    started.resolve();
    const reason = await waitForAbort(context.signal);
    abortMessage = reason instanceof Error ? reason.message : String(reason);
    const writes: Array<[RuntimeWriteOperation, () => Promise<unknown>]> = [
      ["setProgress", () => context.setProgress({ tooLate: true })],
      ["checkpoint", () => context.checkpoint("too-late", () => ({ tooLate: true }))],
      ["sleep", () => context.sleep("too-late", 1)],
      ["sleepUntil", () => context.sleepUntil("too-late-until", new Date())],
      ["waitForSignal", () => context.waitForSignal("too-late")],
      ["waitForHuman", () => context.waitForHuman("too-late", { prompt: "too late" })],
      ["runChild", () => context.runChild("too-late", "protocol.child", {})],
      [
        "runChildren",
        () => context.runChildren([{ name: "too-late", type: "protocol.child", payload: {} }]),
      ],
    ];
    for (const [name, write] of writes) {
      try {
        await write();
      } catch (error) {
        rejectedWrites.set(name, error instanceof Error ? error.message : String(error));
      }
    }
    return { tooLate: true };
  });

  let execution: Promise<boolean> | undefined;
  try {
    execution = worker.runOnce();
    await started.promise;
    await database.query(
      "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 millisecond' WHERE task_id = $1",
      [id],
    );
    await expect(queue.recoverExpired(100, 0)).resolves.toBe(1);
    allowHeartbeat.resolve();
    await expect(execution).resolves.toBe(fixture.expectedRunOutcome === "processed");
    expect(abortMessage).toBe(fixture.expectedAbortMessage);
    expect([...rejectedWrites.keys()]).toEqual(fixture.expectedRejectedWrites);
    expect(fixture.expectedRejectedWrites).toEqual(
      expect.arrayContaining(fixture.portableRejectedWrites),
    );
    expect(new Set(rejectedWrites.values())).toEqual(new Set([fixture.expectedRejectedWriteError]));
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: fixture.expectedState.state,
      currentAttempt: fixture.expectedState.attempt,
      result: null,
    });
    await expectAttemptOutcome(database, id, fixture.expectedAttemptOutcome);
  } finally {
    allowHeartbeat.resolve();
    await execution?.catch(() => undefined);
    heartbeat.mockRestore();
  }
}

async function executeRefusedCompletionRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: RefusedCompletionRuntimeFixture,
): Promise<void> {
  for (const testCase of fixture.cases) {
    const queueName = `runtime-${fixture.id}-${testCase.cause}`;
    // The enqueued boundaries are far away, so the worker's own timers cannot reach them.
    const id = await queue.enqueue(
      fixture.taskType,
      {},
      {
        queue: queueName,
        maxAttempts: 1,
        deadline: new Date(Date.now() + 3_600_000),
        executionTimeoutMs: 3_600_000,
      },
    );
    let handled = 0;
    // An assertion in the handler would fail the attempt, so the runner checks the status later.
    const cancelStatuses: string[] = [];
    // With an interval of one hour, only the tick before the claim runs. A later tick could settle
    // the changed boundary before the completion write.
    const worker = new Worker(queue, {
      workerName: `runtime-${fixture.id}-${testCase.cause}`,
      queue: queueName,
      leaseMs: fixture.leaseMs,
      heartbeatMs: fixture.heartbeatMs,
      registryIntervalMs: 0,
      maintenanceIntervalMs: 3_600_000,
    }).handle(fixture.taskType, async (_payload, context) => {
      handled += 1;
      switch (testCase.cause) {
        case "deadline":
        case "attempt-timeout":
          await database.query(
            `UPDATE workhorse.task_runtime
                SET ${testCase.cause === "deadline" ? "deadline_at" : "attempt_timeout_at"}
                    = clock_timestamp() - interval '1 second'
              WHERE task_id = $1::uuid`,
            [context.task.id],
          );
          break;
        case "cancellation":
          cancelStatuses.push((await queue.cancel(context.task.id)).status);
          break;
        case "moved-fence":
          await database.query(
            `UPDATE workhorse.task_runtime
                SET fence_token = fence_token + 1,
                    deadline_at = clock_timestamp() - interval '1 second'
              WHERE task_id = $1::uuid`,
            [context.task.id],
          );
          break;
      }
      return { late: true };
    });

    // Each comparison names the cause, so a failure shows which case broke.
    const { cause } = testCase;
    const processed = await worker.runOnce();
    expect({ cause, processed, handled, cancelStatuses }).toEqual({
      cause,
      processed: true,
      handled: 1,
      cancelStatuses: cause === "cancellation" ? ["cancel_requested"] : [],
    });
    // The attempt settled its cause before the run returned, without a maintenance pass.
    const task = await admin.getTask(id);
    expect({ cause, task }).toMatchObject({
      cause,
      task: {
        state: testCase.expectedState.state,
        currentAttempt: testCase.expectedState.attempt,
        result: null,
        ...(testCase.expectedState.errorName === undefined
          ? {}
          : { error: { name: testCase.expectedState.errorName } }),
      },
    });
    await expectAttemptOutcome(database, id, testCase.expectedAttemptOutcomes);
  }
}

async function executeHeartbeatCadenceRuntimeFixture(
  queue: RuntimeQueue,
  fixture: HeartbeatCadenceRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  await queue.enqueue(fixture.taskType, {}, { queue: queueName });
  const handlerStarted = deferred();
  const releaseHandler = deferred();
  const firstHeartbeatStarted = deferred();
  const releaseFirstHeartbeat = deferred();
  let heartbeatCalls = 0;
  let activeHeartbeats = 0;
  let maximumOverlap = 0;
  const delayedHeartbeatQueue = new Proxy(queue, {
    get(target, property, receiver) {
      if (property === workerHeartbeatReservation) return undefined;
      if (property !== "heartbeatMany") return Reflect.get(target, property, receiver);
      return async (...args: Parameters<Queue["heartbeatMany"]>) => {
        heartbeatCalls += 1;
        activeHeartbeats += 1;
        maximumOverlap = Math.max(maximumOverlap, activeHeartbeats);
        try {
          if (heartbeatCalls === 1) {
            firstHeartbeatStarted.resolve();
            await releaseFirstHeartbeat.promise;
          }
          return await target.heartbeatMany(...args);
        } finally {
          activeHeartbeats -= 1;
        }
      };
    },
  });
  const worker = new Worker(delayedHeartbeatQueue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    leaseMs: fixture.leaseMs,
    heartbeatMs: fixture.heartbeatMs,
  }).handle(fixture.taskType, async () => {
    handlerStarted.resolve();
    await releaseHandler.promise;
    return null;
  });

  const execution = worker.runOnce();
  try {
    await handlerStarted.promise;
    await firstHeartbeatStarted.promise;
    await sleep(fixture.heartbeatMs * 3);
    expect(heartbeatCalls).toBe(fixture.expectedCallsWhileBlocked);
    releaseFirstHeartbeat.resolve();
    await waitForCondition(
      () => heartbeatCalls >= fixture.expectedMinimumCallsBeforeSettlement,
      `${fixture.id} did not schedule the next heartbeat after the first settled`,
    );
    expect(maximumOverlap).toBe(fixture.expectedMaximumOverlap);
    releaseHandler.resolve();
    await expect(execution).resolves.toBe(true);
    const callsAtSettlement = heartbeatCalls;
    await sleep(fixture.heartbeatMs * 3);
    expect(heartbeatCalls).toBe(callsAtSettlement);
  } finally {
    releaseFirstHeartbeat.resolve();
    releaseHandler.resolve();
    await execution.catch(() => undefined);
  }
}

async function executePollCadenceRuntimeFixture(
  database: Queryable,
  fixture: PollCadenceRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  // The worker is held at the end of every empty claim until the test releases it. Counting
  // empty polls is not enough: an uncounted poll between the count and the enqueue advances
  // the backoff step, and the delay is then measured against the wrong one.
  //
  // The delay runs from the moment the last empty claim returns to the worker to the start of
  // the next claim. That span is the worker's own cadence. It leaves out the claim that finds
  // the task and the dispatch to the handler, so a slow runner cannot charge them to the backoff.
  let holding = true;
  let pollReached = deferred<void>();
  let pollReleased = deferred<void>();
  // Each claim_many_v2 call's start, its return to the worker, and whether it found a task.
  const claims: { started: number; returned: number; found: boolean }[] = [];
  const pollingDatabase = {
    async query(text: string, values?: readonly unknown[]) {
      if (!text.includes("claim_many_v2")) {
        return await database.query(text, values);
      }
      const started = performance.now();
      const result = await database.query(text, values);
      const found = result.rows.length > 0;
      if (holding && !found) {
        pollReached.resolve();
        await pollReleased.promise;
      }
      claims.push({ started, returned: performance.now(), found });
      return result;
    },
  } as Queryable;
  const queue = new Queue(pollingDatabase);
  const handled = deferred<void>();
  // The polling wrapper has no pool to lend a heartbeat connection from.
  const worker = new Worker(unreservedQueue(queue), {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    pollMs: fixture.pollMs,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, () => {
    handled.resolve();
    return null;
  });
  const running = worker.run();
  try {
    for (let poll = 1; poll <= fixture.emptyPollsBeforeEnqueue; poll += 1) {
      await pollReached.promise;
      const release = pollReleased;
      if (poll === fixture.emptyPollsBeforeEnqueue) {
        // A stall longer than one backoff step. A held worker cannot advance past the
        // pinned step, so this changes nothing; an unheld one fails on every run.
        await sleep(fixture.enqueueStallMs);
        await queue.enqueue(fixture.taskType, {}, { queue: queueName });
        holding = false;
      }
      pollReached = deferred<void>();
      pollReleased = deferred<void>();
      release.resolve();
    }
    await handled.promise;
  } finally {
    holding = false;
    pollReleased.resolve();
    worker.stop();
    await running;
  }
  const ordered = claims.toSorted((left, right) => left.started - right.started);
  const found = ordered.findIndex((claim) => claim.found);
  expect(found, "no claim_many_v2 call after an empty poll returned the task").toBeGreaterThan(0);
  expect(
    ordered.slice(0, found).filter((claim) => !claim.found),
    "empty polls before the claim that found the task",
  ).toHaveLength(fixture.emptyPollsBeforeEnqueue);
  const delayMs = ordered[found]!.started - ordered[found - 1]!.returned;
  expect(delayMs).toBeGreaterThanOrEqual(fixture.expectedMinimumDelayMs);
  expect(delayMs).toBeLessThanOrEqual(fixture.expectedMaximumDelayMs);
}

// The shortest wait at the notification base: 5 s less its jitter of 10 %.
const NOTIFICATION_WAIT_MS = 4_500;

async function executeSubscriptionRecoveryRuntimeFixture(
  database: Pool,
  fixture: SubscriptionRecoveryRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  // The worker can listen, but the runner holds its LISTEN until it releases it. Until then the
  // worker has no live subscription.
  let listenGate = deferred<void>();
  let listenerPid: number | undefined;
  let recording = true;
  // Each claim_many_v2 call's start, its return to the worker, and whether it found a task.
  const claims: { started: number; returned: number; found: boolean }[] = [];
  // The runner can hold the first empty claim that starts at or after `holdFrom`. The recorder
  // records that claim, sets `reached`, and returns it to the worker only after `released`.
  let holdFrom: number | undefined;
  let reached = false;
  const released = deferred<void>();
  const recorded = async (
    text: unknown,
    run: () => Promise<{ rows: unknown[] }>,
  ): Promise<{ rows: unknown[] }> => {
    if (typeof text !== "string" || !text.includes("claim_many_v2")) return await run();
    const started = performance.now();
    const result = await run();
    if (recording) {
      claims.push({ started, returned: performance.now(), found: result.rows.length > 0 });
    }
    if (holdFrom !== undefined && started >= holdFrom && result.rows.length === 0) {
      holdFrom = undefined;
      reached = true;
      await released.promise;
    }
    return result;
  };
  const pool = {
    options: { max: 8 },
    query: (text: string, values?: unknown[]) => recorded(text, () => database.query(text, values)),
    async connect() {
      const client = await database.connect();
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<{ rows: [] }>;
      return new Proxy(client, {
        get(target, property) {
          if (property === "query") {
            return async (text: unknown, ...rest: unknown[]) => {
              if (typeof text === "string" && text.startsWith("LISTEN")) {
                await listenGate.promise;
                listenerPid = (target as unknown as { processID: number }).processID;
              }
              return await recorded(text, () => query(text, ...rest));
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? (value as () => unknown).bind(target) : value;
        },
      });
    },
  };
  const queue = new Queue(pool as unknown as Queryable);
  const handled: string[] = [];
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, (payload) => {
    handled.push((payload as { task: string }).task);
    return null;
  });
  // The worker chooses each wait in nextDispatchPollMs and records there whether it listens. After
  // an empty claim it installs the chosen wait with the wake version of that claim, so a wake after
  // the claim ends the wait. A wake also ends each other wait that the worker chooses here.
  const internals = worker as unknown as {
    nextDispatchPollMs(): number;
    listenedAtLastWait: boolean;
  };
  const chooseWait = internals.nextDispatchPollMs.bind(worker);
  let chosenWait: { at: number; deadline: number; listening: boolean } | undefined;
  internals.nextDispatchPollMs = () => {
    const at = performance.now();
    const waitMs = chooseWait();
    chosenWait = { at, deadline: at + waitMs, listening: internals.listenedAtLastWait };
    return waitMs;
  };
  let recoveryEnd = 0;
  let lostAt = 0;
  let waitEnd: number | undefined;
  let enqueuedAfterLoss = 0;
  const running = worker.run();
  try {
    await waitForCondition(
      () => claims.some((claim) => !claim.found),
      "the worker made no empty claim before the first enqueue",
    );
    await queue.enqueue(fixture.taskType, { task: "first" }, { queue: queueName });
    await waitForCondition(() => handled.length === 1, "the worker did not run the first task");

    listenGate.resolve();
    const listenDeadline = Date.now() + 5_000;
    for (;;) {
      const listening = await database.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM pg_stat_activity
          WHERE datname = current_database() AND query = 'LISTEN workhorse_tasks'
            AND state = 'idle'`,
      );
      if (listening.rows[0]!.count > 0) break;
      if (Date.now() >= listenDeadline) throw new Error("the listener did not run LISTEN");
      await sleep(10);
    }
    await queue.enqueue(fixture.taskType, { task: "second" }, { queue: queueName });
    await waitUntil(() => handled.length === 2, "the worker did not run the second task");
    await sleep(fixture.observeAfterRecoveryMs);
    recoveryEnd = claims.length;

    // The next empty claim starts a new wait at the notification base. Then the runner ends the
    // live listener session and holds the next LISTEN, so the subscription is lost. The runner
    // first waits until the worker has chosen that wait. A loss before that moment gives the
    // polling base without a wake.
    await waitUntil(
      () => claims.slice(recoveryEnd).some((claim) => !claim.found),
      "the worker made no empty claim after the second task",
    );
    const emptyEnd = claims.slice(recoveryEnd).find((claim) => !claim.found)!.returned;
    await waitUntil(
      () =>
        chosenWait !== undefined &&
        chosenWait.listening &&
        chosenWait.at >= emptyEnd &&
        chosenWait.deadline >= emptyEnd + NOTIFICATION_WAIT_MS,
      "the worker did not wait at the notification base after the second task",
    );
    listenGate = deferred<void>();
    // The loss starts when the runner ends the session. The recorder holds the first empty claim
    // after that moment, which is the claim that the loss wakes. The worker thus cannot advance
    // its backoff before the runner enqueues the third task.
    waitEnd = chosenWait!.deadline;
    lostAt = holdFrom = performance.now();
    await database.query("SELECT pg_terminate_backend($1)", [listenerPid]);
    await waitUntil(() => reached, "the worker made no claim after the subscription was lost");
    enqueuedAfterLoss = performance.now();
    await queue.enqueue(fixture.taskType, { task: "third" }, { queue: queueName });
    released.resolve();
    await waitUntil(() => handled.length === 3, "the worker did not run the third task");
  } finally {
    recording = false;
    released.resolve();
    listenGate.resolve();
    worker.stop();
    await running;
  }
  const ordered = claims.toSorted((left, right) => left.started - right.started);
  const found = ordered.flatMap((claim, index) => (claim.found ? [index] : []));
  expect(found, "claims that found a task").toHaveLength(3);
  const [first, , third] = found as [number, number, number];
  expect(first, "no empty claim came before the first task").toBeGreaterThan(0);
  expect(
    ordered[first]!.started - ordered[first - 1]!.returned,
    "wait before the claim that found the first task, without a live subscription",
  ).toBeLessThanOrEqual(fixture.expectedMaximumClaimDelayMs);
  // With a live subscription, the worker waits the notification base after an empty claim.
  const recovered = claims
    .slice(0, recoveryEnd)
    .toSorted((left, right) => left.started - right.started);
  expect(
    recovered.slice(recovered.findLastIndex((claim) => claim.found)).filter((claim) => !claim.found)
      .length,
    "empty claims after the second task, with a live subscription",
  ).toBeLessThanOrEqual(fixture.expectedMaximumEmptyClaimsAfterRecovery);
  // After the loss, the worker claims at once and then polls at the polling-only base again. The
  // bounds start at events that the runner controls, not at the moment the runner sees them. A
  // loaded runner sees an event late, and the worker's backoff grows in that time.
  const woken = ordered.findIndex((claim) => claim.started >= lostAt);
  expect(woken, "no claim started after the subscription was lost").toBeGreaterThan(0);
  expect(
    ordered[woken]!.started - lostAt,
    "wait for the first claim after the subscription was lost",
  ).toBeLessThanOrEqual(fixture.expectedMaximumClaimDelayAfterLossMs);
  // When the runner ended the session, the claim before the woken one had a wait at the
  // notification base. The woken claim started before that wait ended, so the loss started it.
  expect(waitEnd, "the worker had no wait when the session ended").toBeDefined();
  expect(
    waitEnd! - ordered[woken - 1]!.returned,
    "wait after the claim before the loss, at the notification base",
  ).toBeGreaterThanOrEqual(NOTIFICATION_WAIT_MS);
  expect(
    ordered[woken]!.started,
    "start of the first claim after the subscription was lost, before its wait ended",
  ).toBeLessThan(waitEnd!);
  expect(
    ordered[third]!.started - enqueuedAfterLoss,
    "wait for the claim that found the third task, after the subscription was lost",
  ).toBeLessThanOrEqual(fixture.expectedMaximumClaimDelayAfterLossMs);
}

async function executeGracefulDrainRuntimeFixture(
  queue: Queue,
  admin: Admin,
  fixture: GracefulDrainRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const ids = await Promise.all(
    Array.from({ length: fixture.taskCount }, (_, sequence) =>
      queue.enqueue(fixture.taskType, { sequence }, { queue: queueName }),
    ),
  );
  const releaseHandlers = deferred();
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    concurrency: fixture.concurrency,
    pollMs: 1,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async () => {
    await releaseHandlers.promise;
    return null;
  });

  const running = worker.run();
  try {
    await waitForCondition(
      () => worker.runtimeState().activeSlots === fixture.expectedActiveAtStop,
      `${fixture.id} did not fill its active slots`,
    );
    worker.stop();
    expect(worker.runtimeState()).toMatchObject({
      activeSlots: fixture.expectedActiveAtStop,
      draining: true,
    });
    let settled = false;
    void running.then(() => {
      settled = true;
    });
    await sleep(fixture.settleCheckMs);
    expect(settled).toBe(false);
    releaseHandlers.resolve();
    await expect(running).resolves.toBeUndefined();
    expect(worker.runtimeState()).toMatchObject({ activeSlots: 0, draining: false });
    const states = await Promise.all(ids.map(async (id) => (await admin.getTask(id))?.state));
    expect(states.filter((state) => state === "succeeded")).toHaveLength(fixture.expectedSucceeded);
    expect(states.filter((state) => state === "ready")).toHaveLength(fixture.expectedReady);
  } finally {
    worker.stop();
    releaseHandlers.resolve();
    await running.catch(() => undefined);
  }
}

async function executeSlotRefillRuntimeFixture(
  database: Queryable,
  admin: Admin,
  fixture: SlotRefillRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  // Records every claim's limit, and can hold a claim before it reaches PostgreSQL so the next one
  // is observed while the first is still in flight.
  const limits: number[] = [];
  let claimsWithTasks = 0;
  let inFlight = 0;
  let maximumInFlight = 0;
  let holding = false;
  const held: Array<() => void> = [];
  let claimArrived = deferred<void>();
  const claimingDatabase = {
    async query(text: string, values?: readonly unknown[]) {
      if (!text.includes("claim_many_v2")) return database.query(text, values);
      limits.push(Number(values?.[2]));
      inFlight += 1;
      maximumInFlight = Math.max(maximumInFlight, inFlight);
      claimArrived.resolve();
      try {
        if (holding) {
          await new Promise<void>((resolve) => {
            held.push(resolve);
          });
        }
        const result = await database.query(text, values);
        if (result.rows.length > 0) claimsWithTasks += 1;
        return result;
      } finally {
        inFlight -= 1;
      }
    },
  } as Queryable;
  const queue = new Queue(claimingDatabase);
  const ids = await Promise.all(
    Array.from({ length: fixture.taskCount }, (_, sequence) =>
      queue.enqueue(fixture.taskType, { sequence }, { queue: queueName }),
    ),
  );
  // Handlers block until the fixture finishes them in the order they started.
  const started: Array<() => void> = [];
  let openHandlers = false;
  const worker = new Worker(unreservedQueue(queue), {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    concurrency: fixture.concurrency,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async () => {
    if (openHandlers) return null;
    await new Promise<void>((resolve) => {
      started.push(resolve);
    });
    return null;
  });
  const claimsReceived = async (count: number): Promise<void> => {
    while (limits.length < count) {
      await claimArrived.promise;
      claimArrived = deferred<void>();
    }
  };

  const running = worker.run();
  try {
    await waitForCondition(
      () => started.length === fixture.concurrency,
      `${fixture.id} did not fill its slots`,
    );
    holding = true;
    started.shift()!();
    await claimsReceived(2);
    // One more free slot is below the refill batch while the first refill is held.
    started.shift()!();
    await sleep(fixture.settleCheckMs);
    expect(limits).toHaveLength(2);
    started.shift()!();
    await claimsReceived(3);
    expect(limits).toEqual(fixture.expectedClaimLimits);
    expect(maximumInFlight).toBe(fixture.expectedOverlappingClaims);

    holding = false;
    openHandlers = true;
    for (const release of held.splice(0)) release();
    for (const finish of started.splice(0)) finish();
    await waitForCondition(
      () => worker.runtimeState().activeSlots === 0 && inFlight === 0,
      `${fixture.id} did not settle`,
    );
    await expect
      .poll(async () => {
        const states = await Promise.all(ids.map(async (id) => (await admin.getTask(id))?.state));
        return states.filter((state) => state === "succeeded").length;
      })
      .toBe(fixture.taskCount);
    expect(claimsWithTasks / fixture.taskCount).toBeLessThanOrEqual(
      fixture.expectedMaximumClaimsPerTask,
    );
  } finally {
    holding = false;
    openHandlers = true;
    for (const release of held.splice(0)) release();
    for (const finish of started.splice(0)) finish();
    worker.stop();
    await running;
  }
}

async function releaseEvidence(
  database: Queryable,
  taskId: string,
): Promise<{ attempts: number; releases: number }> {
  const evidence = await database.query<{ attempts: number; releases: number }>(
    `SELECT
      (SELECT count(*)::integer FROM workhorse.attempt_history WHERE task_id = $1) AS attempts,
      (SELECT count(*)::integer FROM workhorse.task_event
        WHERE task_id = $1 AND event_type = 'released') AS releases`,
    [taskId],
  );
  return evidence.rows[0]!;
}

async function executeMissingHandlerRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: MissingHandlerRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(fixture.taskType, { index: 1 }, { queue: queueName });
  const older = new Worker(queue, {
    workerName: `runtime-${fixture.id}-older`,
    queue: queueName,
    leaseMs: fixture.leaseMs,
    pollMs: fixture.pollMs,
    registryIntervalMs: 0,
  }).handle(fixture.registeredTaskType, async () => null);

  // A pass that released each task that it claimed made no progress, so it returns false.
  const releasedPassProgress = fixture.expectedReleasedPassOutcome !== "unprocessed";
  await expect(older.runOnce()).resolves.toBe(releasedPassProgress);
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedAfterRelease.state,
    currentAttempt: fixture.expectedAfterRelease.attempt,
  });
  const evidence = await releaseEvidence(database, id);
  // The refusal belongs to no attempt, so the task keeps the attempt it was enqueued with.
  expect(evidence.attempts).toBe(fixture.expectedAttempts);
  expect(evidence.releases).toBe(fixture.expectedReleaseEvents);
  // The worker keeps no state between calls. The next call claims the ready task again at once,
  // inside the poll interval, releases it, and returns false again.
  await expect(older.runOnce()).resolves.toBe(releasedPassProgress);
  const again = await releaseEvidence(database, id);
  expect(again.attempts).toBe(fixture.expectedAttempts);
  expect(again.releases).toBe(fixture.expectedReleaseEventsAfterNextPass);
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedAfterRelease.state,
    currentAttempt: fixture.expectedAfterRelease.attempt,
  });

  const handled: unknown[] = [];
  const newer = new Worker(queue, {
    workerName: `runtime-${fixture.id}-newer`,
    queue: queueName,
    leaseMs: fixture.leaseMs,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (payload) => {
    handled.push(payload);
    return null;
  });
  await expect(newer.runOnce()).resolves.toBe(true);
  expect(handled).toEqual([{ index: 1 }]);
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedAfterHandled.state,
    currentAttempt: fixture.expectedAfterHandled.attempt,
  });
}

async function executeReleaseWaitRuntimeFixture(
  queue: Queue,
  database: Queryable,
  fixture: ReleaseWaitRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(fixture.taskType, {}, { queue: queueName });
  // The worker listens on its queue, so each release wakes it. It has no handler for the task.
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    concurrency: fixture.concurrency,
    leaseMs: fixture.leaseMs,
    pollMs: fixture.pollMs,
    registryIntervalMs: 0,
  }).handle(fixture.registeredTaskType, async () => null);
  const running = worker.run();
  let listeners = 0;
  try {
    await sleep(fixture.runMs);
    // Without a listener, the worker gets no notification, and the fixture proves nothing.
    const listening = await database.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM pg_stat_activity
        WHERE datname = current_database() AND query = 'LISTEN workhorse_tasks'`,
    );
    listeners = listening.rows[0]!.count;
  } finally {
    worker.stop();
    await running;
  }
  expect(listeners, "sessions that listen while the worker runs").toBeGreaterThan(0);
  const released = await database.query<{ at_ms: number }>(
    `SELECT (extract(epoch FROM occurred_at) * 1000)::float8 AS at_ms
       FROM workhorse.task_event
      WHERE task_id = $1 AND event_type = 'released'
      ORDER BY occurred_at`,
    [id],
  );
  const times = released.rows.map((row) => Number(row.at_ms));
  // A gap of at least the least wait is a release wait. The releases between two waits are one
  // release run: the claim that released the task and the claim that got it back.
  const runs: number[][] = [];
  for (const [index, time] of times.entries()) {
    if (index === 0 || time - times[index - 1]! >= fixture.expectedMinimumReleaseGapMs) {
      runs.push([]);
    }
    runs.at(-1)!.push(time);
  }
  expect(runs.length, "release waits while the worker ran").toBeGreaterThanOrEqual(
    fixture.expectedMinimumWaits,
  );
  expect(runs.length, "release waits while the worker ran").toBeLessThanOrEqual(
    fixture.expectedMaximumWaits,
  );
  // The end of the window can cut the last run short.
  const sizes = runs.map((run) => run.length);
  expect(sizes.slice(0, -1), "releases of each release run").toEqual(
    sizes.slice(0, -1).map(() => fixture.expectedReleasesPerWait),
  );
  expect(sizes.at(-1), "releases of the last release run").toBeLessThanOrEqual(
    fixture.expectedReleasesPerWait,
  );
}

async function executeReleaseRunRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: ReleaseRunRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const unhandled: string[] = [];
  for (let index = 0; index < fixture.unhandledTasks; index += 1) {
    unhandled.push(await queue.enqueue(fixture.taskType, { index }, { queue: queueName }));
  }
  const handled = await queue.enqueue(fixture.registeredTaskType, {}, { queue: queueName });
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    concurrency: fixture.concurrency,
    leaseMs: fixture.leaseMs,
    pollMs: fixture.pollMs,
    registryIntervalMs: 0,
  }).handle(fixture.registeredTaskType, async () => null);
  const running = worker.run();
  try {
    const deadline = Date.now() + 10_000;
    while ((await admin.getTask(handled))?.state !== fixture.expectedAfterHandled.state) {
      expect(Date.now(), "the handled task succeeds").toBeLessThan(deadline);
      await sleep(20);
    }
  } finally {
    worker.stop();
    await running;
  }
  // The releases before the handled task succeeded. The worker claims again after it, and the
  // runner ignores those releases.
  const released = await database.query<{ task_id: string; at_ms: number }>(
    `SELECT event.task_id::text AS task_id,
            (extract(epoch FROM event.occurred_at) * 1000)::float8 AS at_ms
       FROM workhorse.task_event event
      WHERE event.task_id = ANY($1::uuid[]) AND event.event_type = 'released'
        AND event.occurred_at < (
          SELECT succeeded.occurred_at FROM workhorse.task_event succeeded
           WHERE succeeded.task_id = $2 AND succeeded.event_type = 'succeeded'
        )
      ORDER BY event.occurred_at, event.task_id`,
    [unhandled, handled],
  );
  // Each release put its task behind the others, so the worker released each task once.
  expect(
    released.rows.map((row) => row.task_id).toSorted(),
    "tasks released before the handled one",
  ).toEqual(unhandled.toSorted());
  const times = released.rows.map((row) => Number(row.at_ms));
  const gaps = times.slice(1).map((time, index) => time - times[index]!);
  const runGaps = gaps.slice(0, fixture.expectedReleasesBeforeWait - 1);
  expect(Math.max(...runGaps), "most time between two releases of the run").toBeLessThan(
    fixture.expectedMaximumRunGapMs,
  );
  expect(gaps[fixture.expectedReleasesBeforeWait - 1], "the release wait").toBeGreaterThanOrEqual(
    fixture.expectedMinimumReleaseGapMs,
  );
  for (const id of unhandled) {
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: fixture.expectedAfterRelease.state,
      currentAttempt: fixture.expectedAfterRelease.attempt,
    });
  }
  await expect(admin.getTask(handled)).resolves.toMatchObject({
    state: fixture.expectedAfterHandled.state,
    currentAttempt: fixture.expectedAfterHandled.attempt,
  });
}

// Each claim names the types that the worker has handlers for, so the worker reaches the tasks that
// it can run behind higher-priority tasks that it cannot run, and never claims those (SM-2085).
async function executeTypeFilteredClaimRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: TypeFilteredClaimRuntimeFixture,
): Promise<void> {
  for (const tier of fixture.tiers) {
    const queueName = `runtime-${fixture.id}-${tier}`;
    if (tier === "fast") await setFastTier(admin, fixture.id, [queueName]);
    for (let index = 0; index < fixture.unhandledTasks; index += 1) {
      await queue.enqueue(
        fixture.taskType,
        { index },
        { queue: queueName, priority: fixture.unhandledPriority },
      );
    }
    for (let index = 0; index < fixture.handledTasks; index += 1) {
      await queue.enqueue(
        fixture.registeredTaskType,
        { index },
        { queue: queueName, priority: fixture.handledPriority },
      );
    }
    const succeeded = async (): Promise<number> =>
      (
        await database.query<{ succeeded: number }>(fixture.succeededQuery, [
          queueName,
          fixture.registeredTaskType,
        ])
      ).rows[0]!.succeeded;
    const worker = new Worker(queue, {
      workerName: `runtime-${fixture.id}-${tier}`,
      queue: queueName,
      concurrency: fixture.concurrency,
      leaseMs: fixture.leaseMs,
      pollMs: fixture.pollMs,
      registryIntervalMs: 0,
    }).handle(fixture.registeredTaskType, async () => null);
    const running = worker.run();
    try {
      const deadline = Date.now() + fixture.expectedHandledWithinMs;
      while ((await succeeded()) < fixture.handledTasks) {
        expect(Date.now(), `the handled tasks of the ${tier} tier succeed`).toBeLessThan(deadline);
        await sleep(20);
      }
      await sleep(fixture.observeAfterHandledMs);
    } finally {
      worker.stop();
      await running;
    }
    const unhandled = await database.query<{ claims: number; ready: number }>(
      fixture.unhandledQuery,
      [queueName, fixture.taskType],
    );
    expect(unhandled.rows[0], `the unhandled tasks of the ${tier} tier`).toEqual({
      claims: fixture.expectedUnhandledClaims,
      ready: fixture.expectedUnhandledReady,
    });
  }
}

async function executeJsonRoundTripRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: JsonRoundTripRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(fixture.taskType, fixture.payload as Json, { queue: queueName });
  const received: unknown[] = [];
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (payload) => {
    received.push(payload);
    return payload as Json;
  });

  await expect(worker.runOnce()).resolves.toBe(true);
  expect(received).toEqual([fixture.payload]);
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedState.state,
    currentAttempt: fixture.expectedState.attempt,
    payload: fixture.payload,
    result: fixture.payload,
  });
  await expectAttemptOutcome(database, id, fixture.expectedAttemptOutcome);

  for (const resultCase of fixture.resultCases) {
    // A handler can return no value (ADR 0119), so the no-value case returns undefined.
    worker.handle(resultCase.taskType, () =>
      resultCase.handlerReturns === "null" ? null : undefined,
    );
    const caseId = await queue.enqueue(resultCase.taskType, {}, { queue: queueName });
    await expect(worker.runOnce()).resolves.toBe(true);
    await expect(storedJsonType(database, "result", caseId)).resolves.toBe(
      resultCase.expectedResultJsonType,
    );
    await expect(admin.getTask(caseId)).resolves.toMatchObject({
      state: fixture.expectedState.state,
      currentAttempt: fixture.expectedState.attempt,
    });
    await expectAttemptOutcome(database, caseId, fixture.expectedAttemptOutcome);
  }
}

// The jsonb_typeof of a stored value, so that JSON null differs from SQL NULL.
async function storedJsonType(
  database: Queryable,
  value: "result" | "checkpoint",
  taskId: string,
): Promise<string | null> {
  const statement =
    value === "result"
      ? "SELECT jsonb_typeof(result) AS type FROM workhorse.task_outcome WHERE task_id = $1"
      : "SELECT jsonb_typeof(checkpoint_value) AS type FROM workhorse.task_checkpoint WHERE task_id = $1";
  const rows = await database.query<{ type: string | null }>(statement, [taskId]);
  expect(rows.rows).toHaveLength(1);
  return rows.rows[0]!.type;
}

async function executeCheckpointNoValueRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: CheckpointNoValueRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(
    fixture.taskType,
    {},
    {
      queue: queueName,
      maxAttempts: fixture.maxAttempts,
      retryPolicy: { type: "fixed", delayMs: 0 },
    },
  );
  let operations = 0;
  let handlerRuns = 0;
  const checkpointValues: unknown[] = [];
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (_payload, context) => {
    handlerRuns += 1;
    checkpointValues.push(
      await context.checkpoint(fixture.checkpointName, async () => {
        operations += 1;
      }),
    );
    if (handlerRuns === 1) throw new Error("fail the first attempt after the checkpoint");
    return {};
  });

  for (let pass = 0; pass < fixture.maxAttempts; pass += 1) {
    if ((await admin.getTask(id))?.state === fixture.expectedSettled.state) break;
    await expect(worker.runOnce()).resolves.toBe(true);
  }
  expect({ operations, handlerRuns }).toEqual({
    operations: fixture.expectedCheckpointOperations,
    handlerRuns: fixture.expectedHandlerRuns,
  });
  expect(checkpointValues).toEqual(Array.from({ length: fixture.expectedHandlerRuns }, () => null));
  await expect(storedJsonType(database, "checkpoint", id)).resolves.toBe(
    fixture.expectedCheckpointValueJsonType,
  );
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedSettled.state,
    currentAttempt: fixture.expectedSettled.attempt,
  });
  await expectAttemptOutcome(database, id, fixture.expectedAttemptOutcomes);
}

async function executeOversizedResultRuntimeFixture(
  queue: Queue,
  admin: Admin,
  fixture: OversizedResultRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  if (fixture.tier === "fast") {
    await admin.setQueueTier(queueName, "fast", {
      actor: "runtime-fixture",
      reason: fixture.id,
      requestId: fixture.id,
    });
  }
  const id = await queue.enqueue(fixture.taskType, fixture.oversizedZeros, {
    queue: queueName,
    maxAttempts: fixture.maxAttempts,
    retryPolicy: { type: "fixed", delayMs: 0 },
  });
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (zeros) => Array.from({ length: zeros as number }, () => 0));

  for (let pass = 0; pass < fixture.maxAttempts; pass += 1) {
    if ((await admin.getTask(id))?.state === fixture.expectedSettled.state) break;
    await expect(worker.runOnce()).resolves.toBe(true);
  }
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedSettled.state,
    currentAttempt: fixture.expectedSettled.attempt,
    error: { name: fixture.expectedErrorNames.typescript },
  });
  const fitting = await queue.enqueue(fixture.taskType, fixture.fittingZeros, { queue: queueName });
  await expect(worker.runOnce()).resolves.toBe(true);
  await expect(admin.getTask(fitting)).resolves.toMatchObject({
    state: fixture.expectedFitting.state,
    currentAttempt: fixture.expectedFitting.attempt,
  });
}

async function executeOversizedCheckpointRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: OversizedCheckpointRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(fixture.taskType, fixture.oversizedZeros, {
    queue: queueName,
    maxAttempts: fixture.maxAttempts,
    retryPolicy: { type: "fixed", delayMs: 0 },
  });
  let operations = 0;
  let handlerRuns = 0;
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (zeros, context) => {
    handlerRuns += 1;
    await context.checkpoint(fixture.checkpointName, () => {
      operations += 1;
      return Array.from({ length: zeros as number }, () => 0);
    });
    return {};
  });

  for (let pass = 0; pass < fixture.maxAttempts; pass += 1) {
    if ((await admin.getTask(id))?.state === fixture.expectedSettled.state) break;
    await expect(worker.runOnce()).resolves.toBe(true);
  }
  expect({ operations, handlerRuns }).toEqual({
    operations: fixture.expectedCheckpointOperations,
    handlerRuns: fixture.expectedHandlerRuns,
  });
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedSettled.state,
    currentAttempt: fixture.expectedSettled.attempt,
    error: { name: fixture.expectedErrorNames.typescript },
  });
  const stored = await database.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM workhorse.task_checkpoint WHERE task_id = $1",
    [id],
  );
  expect(stored.rows).toEqual([{ count: fixture.expectedStoredCheckpoints }]);
  await expectAttemptOutcome(database, id, fixture.expectedAttemptOutcomes);
}

async function executeResultContractFailureRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Pool,
  fixture: ResultContractFailureRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  await database.query("SELECT workhorse.sync_contract_definitions_v1($1::jsonb)", [
    JSON.stringify([fixture.contract]),
  ]);
  const id = await queue.enqueue(fixture.taskType, fixture.rejectedResult, {
    queue: queueName,
    maxAttempts: fixture.maxAttempts,
    retryPolicy: { type: "fixed", delayMs: 0 },
  });
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (payload) => payload);

  for (let pass = 0; pass < fixture.maxAttempts; pass += 1) {
    if ((await admin.getTask(id))?.state === fixture.expectedSettled.state) break;
    await expect(worker.runOnce()).resolves.toBe(true);
  }
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedSettled.state,
    currentAttempt: fixture.expectedSettled.attempt,
    error: { name: fixture.expectedErrorNames.typescript },
  });
  const accepted = await queue.enqueue(fixture.taskType, fixture.acceptedResult, {
    queue: queueName,
  });
  await expect(worker.runOnce()).resolves.toBe(true);
  await expect(admin.getTask(accepted)).resolves.toMatchObject({
    state: fixture.expectedAccepted.state,
    currentAttempt: fixture.expectedAccepted.attempt,
    result: fixture.acceptedResult,
  });
}

/**
 * The TypeScript worker has no shutdown grace of its own. `runWorkerProcess` aborts the handlers
 * at the end of its grace through `abortWorkerHandlers`, so the runner calls that after `stop()`,
 * as the process runner does. The handler then answers its abort as `handlerResult` says, inside
 * the unwind window (ADR 0116, ADR 0117).
 */
async function executeShutdownCancellationRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Pool,
  fixture: ShutdownCancellationRuntimeFixture,
): Promise<void> {
  // A fixture that names no TypeScript behavior, such as a handler panic, does not apply.
  if (fixture.shutdownBehavior.typescript === undefined) return;
  expect(fixture.shutdownBehavior.typescript).toBe("cancel");
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(fixture.taskType, null, {
    queue: queueName,
    maxAttempts: fixture.maxAttempts,
  });
  const started = deferred();
  let reason: unknown;
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    pollMs: 1,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (_payload, context): Promise<Json> => {
    started.resolve();
    await new Promise<void>((resolve) => {
      if (context.signal.aborted) resolve();
      else context.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    reason = context.signal.reason;
    switch (fixture.handlerResult) {
      case "error":
        throw context.signal.reason;
      case "value":
        return { finished: true };
      case "application-error":
        throw new Error("the cleanup timed out");
      case "oversized-value":
        return Array.from({ length: fixture.resultZeros ?? 0 }, () => 0);
      case "panic":
        throw new Error("TypeScript has no handler panic");
      default: {
        const exhaustive: never = fixture.handlerResult;
        throw new Error(`unknown handler result ${String(exhaustive)}`);
      }
    }
  });

  const running = worker.run();
  try {
    await started.promise;
    worker.stop();
    await sleep(fixture.shutdownGraceMs);
    abortWorkerHandlers(worker);
    await expect(running).resolves.toBeUndefined();
    expect(reason).toMatchObject({ name: "WorkerShutdownError" });
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: fixture.expectedCancelled.state,
      currentAttempt: fixture.expectedCancelled.attempt,
    });
    const events = await database.query<{ event_type: string }>(
      `SELECT event_type FROM workhorse.task_event WHERE task_id = $1
        ORDER BY occurred_at, event_id`,
      [id],
    );
    expect(events.rows.map((row) => row.event_type)).toEqual(fixture.expectedCancelled.events);
  } finally {
    worker.stop();
    abortWorkerHandlers(worker);
    await running.catch(() => undefined);
  }
}

/**
 * Replaces one installed function with a raising body for the duration of `observe`, and restores
 * the definition the database reports afterwards, whatever `observe` does.
 */
async function withInjectedFunctionFailure<T>(
  database: Queryable,
  injection: RuntimeFunctionInjection,
  observe: (failedCalls: () => Promise<number>) => Promise<T>,
): Promise<T> {
  const definition = await database.query<{ source: string }>(
    "SELECT pg_get_functiondef($1::regprocedure) AS source",
    [injection.function],
  );
  const original = definition.rows[0]!.source;
  const sequence = injection.counterSequence;
  if (sequence) await database.query(`CREATE SEQUENCE ${sequence} MINVALUE 0 START 0`);
  // The exception rolls the call back, so only a sequence can carry the count out of it.
  const count = sequence ? `PERFORM nextval('${sequence}');` : "";
  await database.query(
    `CREATE OR REPLACE FUNCTION ${injection.header} LANGUAGE plpgsql AS $injected$
       BEGIN
         ${count}
         RAISE EXCEPTION '${injection.message}' USING ERRCODE = '${injection.errorCode}';
       END;
       $injected$`,
  );
  try {
    return await observe(async () => {
      if (!sequence) return 0;
      const counted = await database.query<{ calls: string }>(
        `SELECT last_value::text AS calls FROM ${sequence}`,
      );
      return Number(counted.rows[0]!.calls);
    });
  } finally {
    await database.query(original);
    if (sequence) await database.query(`DROP SEQUENCE IF EXISTS ${sequence}`);
  }
}

/**
 * Replaces one installed function with the fixture's body for the duration of `observe`, and
 * restores the definition the database reports afterwards, whatever `observe` does.
 */
async function withInjectedFunctionBody<T>(
  database: Queryable,
  injection: RuntimeBodyInjection,
  observe: () => Promise<T>,
): Promise<T> {
  const definition = await database.query<{ source: string }>(
    "SELECT pg_get_functiondef($1::regprocedure) AS source",
    [injection.function],
  );
  const original = definition.rows[0]!.source;
  for (const statement of injection.setup) await database.query(statement);
  try {
    await database.query(
      `CREATE OR REPLACE FUNCTION ${injection.header} LANGUAGE plpgsql AS $injected$ ${injection.body} $injected$`,
    );
    try {
      return await observe();
    } finally {
      await database.query(original);
    }
  } finally {
    for (const statement of injection.teardown) await database.query(statement);
  }
}

async function setFastTier(admin: Admin, fixtureId: string, queueNames: string[]): Promise<void> {
  for (const queueName of queueNames) {
    await admin.setQueueTier(queueName, "fast", {
      actor: "runtime-fixture",
      reason: fixtureId,
      requestId: `${fixtureId}-${queueName}`,
    });
  }
}

// A fused refill asks only its own queue. The cold queue's task must still run before the hot
// queue's backlog ends (ADR 0076, rule 17).
async function executeQueueFairnessRuntimeFixture(
  queue: Queue,
  admin: Admin,
  fixture: QueueFairnessRuntimeFixture,
): Promise<void> {
  const hot = `runtime-${fixture.id}-hot`;
  const cold = `runtime-${fixture.id}-cold`;
  await setFastTier(admin, fixture.id, [hot, cold]);
  await Promise.all(
    Array.from({ length: fixture.hotTaskCount }, (_, sequence) =>
      queue.enqueue(fixture.taskType, { sequence }, { queue: hot }),
    ),
  );
  const started: string[] = [];
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queues: [hot, cold],
    concurrency: fixture.concurrency,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (_payload, context) => {
    started.push(context.task.queue);
    if (context.task.queue === hot) await sleep(fixture.hotHandlerMs);
    return null;
  });
  const running = worker.run();
  try {
    // The cold task arrives while fused refills already hold the slots, so the result does not
    // depend on which queue the first plain claim asks.
    await waitUntil(
      () => started.length >= fixture.coldEnqueueAfterHotStarts,
      `${fixture.id} never started its hot tasks`,
    );
    await queue.enqueue(fixture.taskType, { cold: true }, { queue: cold });
    await waitUntil(() => started.includes(cold), `${fixture.id} never ran the cold task`);
    expect(started.indexOf(cold)).toBeLessThanOrEqual(fixture.expectedMaximumHotTasksBeforeCold);
  } finally {
    worker.stop();
    await running;
  }
}

// A completion during a plain claim must still refill its own slot. Otherwise each plain claim
// after a fairness skip leaves free slots for the next one, and the worker stays in plain claims
// (ADR 0076, SM-1833 amendment).
async function executeQueueFairnessCostRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: QueueFairnessCostRuntimeFixture,
): Promise<void> {
  const hot = `runtime-${fixture.id}-hot`;
  const cold = `runtime-${fixture.id}-cold`;
  await setFastTier(admin, fixture.id, [hot, cold]);
  await Promise.all(
    Array.from({ length: fixture.hotTaskCount }, (_, sequence) =>
      queue.enqueue(fixture.taskType, { sequence }, { queue: hot }),
    ),
  );
  const counts = await withInjectedFunctionBody(database, fixture.injection, async () => {
    let hotStarts = 0;
    const worker = new Worker(queue, {
      workerName: `runtime-${fixture.id}`,
      queues: [hot, cold],
      concurrency: fixture.concurrency,
      pollMs: fixture.pollMs,
      registryIntervalMs: 0,
    }).handle(fixture.taskType, async () => {
      hotStarts += 1;
      await sleep(fixture.hotHandlerMs);
      return null;
    });
    const read = async () =>
      (
        await database.query<{ plain_claims: number; zero_limit_completions: number }>(
          fixture.countsQuery,
        )
      ).rows[0]!;
    const running = worker.run();
    try {
      // A slow start must not count: the window starts once every slot ran a hot task.
      await waitUntil(
        () => hotStarts >= fixture.concurrency,
        `${fixture.id} never started its hot tasks`,
      );
      const before = await read();
      const startsBefore = hotStarts;
      await sleep(fixture.measureMs);
      // A completion after the stop claims nothing, so the counts come before it.
      const after = await read();
      expect(hotStarts).toBeGreaterThan(startsBefore);
      // The hot backlog must outlast the run, or the plain claims at its end would count too.
      expect(hotStarts).toBeLessThan(fixture.hotTaskCount);
      return {
        total: after.plain_claims,
        plain: after.plain_claims - before.plain_claims,
        zero: after.zero_limit_completions - before.zero_limit_completions,
      };
    } finally {
      worker.stop();
      await running;
    }
  });
  // The injection recorded the first claim at least.
  expect(counts.total).toBeGreaterThan(0);
  expect(counts.plain).toBeLessThanOrEqual(fixture.expectedMaximumPlainClaims);
  expect(counts.zero).toBeLessThanOrEqual(fixture.expectedMaximumZeroLimitCompletions);
}

async function executeHeartbeatBusyRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: HeartbeatBusyRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(fixture.taskType, {}, { queue: queueName });
  const started = deferred();
  const release = deferred();
  let cancellations = 0;
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    leaseMs: fixture.leaseMs,
    heartbeatMs: fixture.heartbeatMs,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (_payload, context) => {
    started.resolve();
    await release.promise;
    if (context.signal.aborted) cancellations += 1;
    return null;
  });

  const sent = recordHeartbeatRounds(worker);
  const execution = worker.runOnce();
  let rounds: { round_at_ms: number; lease_count: number }[] = [];
  try {
    await started.promise;
    const claimed = await leaseExpiry(database, id);
    await waitForRenewal(database, id, claimed, fixture.renewalTimeoutMs);
    await withInjectedFunctionBody(database, fixture.injection, async () => {
      const deadline = Date.now() + fixture.renewalTimeoutMs;
      for (;;) {
        rounds = (
          await database.query<{ round_at_ms: number; lease_count: number }>(
            fixture.injection.roundsQuery,
          )
        ).rows;
        if (rounds.length >= fixture.expectedBusyRounds) break;
        if (Date.now() >= deadline)
          throw new Error(`${fixture.id} saw ${rounds.length} busy heartbeat rounds`);
        await sleep(5);
      }
      // The busy rounds renewed nothing. The next round reaches the real function and renews.
      await waitForRenewal(database, id, await leaseExpiry(database, id), fixture.renewalTimeoutMs);
    });
  } finally {
    release.resolve();
  }
  await expect(execution).resolves.toBe(true);

  const busy = rounds.slice(0, fixture.expectedBusyRounds);
  // Each retry sent only the busy lease.
  expect(busy.map((round) => Number(round.lease_count))).toEqual(busy.map(() => 1));
  // Each retry came sooner than the next regular round.
  expectBusyRetryGaps(sent, fixture);
  expect(cancellations).toBe(fixture.expectedCancellations);
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedState.state,
    currentAttempt: fixture.expectedState.attempt,
  });
  await expectAttemptOutcome(database, id, fixture.expectedAttemptOutcome);
}

/**
 * One heartbeat round of a worker at the worker's own stamps: its start, its return to the worker,
 * and whether a lease was busy. A round that failed has `busy` undefined.
 */
interface HeartbeatRoundStamp {
  startedAt: number;
  returnedAt: number;
  busy: boolean | undefined;
}

/**
 * Records each heartbeat round of `worker` on its reserved heartbeat connection. The worker sends
 * one round at a time, so the entries are in the order of the rounds.
 */
function recordHeartbeatRounds(worker: Worker): HeartbeatRoundStamp[] {
  const rounds: HeartbeatRoundStamp[] = [];
  const internals = worker as unknown as {
    reservedHeartbeatChannel(): WorkerHeartbeatChannel | undefined;
  };
  const reserved = internals.reservedHeartbeatChannel.bind(worker);
  const recorded = new WeakSet<WorkerHeartbeatChannel>();
  internals.reservedHeartbeatChannel = () => {
    const channel = reserved();
    if (channel === undefined || recorded.has(channel)) return channel;
    recorded.add(channel);
    const send = channel.heartbeatMany.bind(channel);
    channel.heartbeatMany = async (...round) => {
      const startedAt = performance.now();
      try {
        const statuses = await send(...round);
        const busy = [...statuses.values()].includes("busy");
        rounds.push({ startedAt, returnedAt: performance.now(), busy });
        return statuses;
      } catch (error) {
        rounds.push({ startedAt, returnedAt: performance.now(), busy: undefined });
        throw error;
      }
    };
    return channel;
  };
  return rounds;
}

/**
 * Checks the retry after each busy round at the worker's stamps. The gap runs from the return of a
 * busy round to the start of the worker's next round. That span is the worker's own retry
 * schedule. It excludes the latency of both rounds, so a round that a loaded host stalls or fails
 * is not charged to the schedule. A worker that waits for the next regular round still fails.
 */
function expectBusyRetryGaps(sent: HeartbeatRoundStamp[], fixture: HeartbeatBusyRuntimeFixture) {
  const answers = sent.flatMap((round, index) => (round.busy === true ? [index] : []));
  if (answers.length < fixture.expectedBusyRounds) {
    throw new Error(
      `the worker saw ${answers.length} busy rounds, want ${fixture.expectedBusyRounds}`,
    );
  }
  const retried = answers.slice(0, fixture.expectedBusyRounds - 1);
  if (retried.some((index) => index + 1 >= sent.length)) {
    throw new Error("the worker sent no round after a busy round");
  }
  const gaps = retried.map((index) => sent[index + 1]!.startedAt - sent[index]!.returnedAt);
  if (gaps.some((gap) => gap >= fixture.maximumRetryGapMs)) {
    throw new Error(
      `the worker started the next round ${JSON.stringify(gaps.map(Math.round))} ms after a ` +
        `busy round, want less than ${fixture.maximumRetryGapMs} ms`,
    );
  }
}

async function leaseExpiry(database: Queryable, taskId: string): Promise<Date> {
  const runtime = await database.query<{ expires_at: Date }>(
    "SELECT expires_at FROM workhorse.task_runtime WHERE task_id = $1",
    [taskId],
  );
  return runtime.rows[0]!.expires_at;
}

async function executeHeartbeatFailureRuntimeFixture(
  queue: Queue,
  admin: Admin,
  database: Queryable,
  fixture: HeartbeatFailureRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  const id = await queue.enqueue(fixture.taskType, {}, { queue: queueName });
  const started = deferred();
  const release = deferred();
  let cancellations = 0;
  const worker = new Worker(queue, {
    workerName: `runtime-${fixture.id}`,
    queue: queueName,
    leaseMs: fixture.leaseMs,
    heartbeatMs: fixture.heartbeatMs,
    registryIntervalMs: 0,
  }).handle(fixture.taskType, async (_payload, context) => {
    started.resolve();
    await release.promise;
    if (context.signal.aborted) cancellations += 1;
    return null;
  });

  const execution = worker.runOnce();
  let failedRounds = 0;
  try {
    await started.promise;
    const claimed = await leaseExpiry(database, id);
    await waitForRenewal(database, id, claimed, fixture.renewalTimeoutMs);

    const afterFailures = await withInjectedFunctionFailure(
      database,
      fixture.injection,
      async (failedCalls) => {
        const deadline = Date.now() + fixture.renewalTimeoutMs;
        while ((failedRounds = await failedCalls()) < fixture.expectedMinimumFailedRounds) {
          if (Date.now() >= deadline)
            throw new Error(`${fixture.id} saw ${failedRounds} failed heartbeat rounds`);
          await sleep(5);
        }
        return leaseExpiry(database, id);
      },
    );
    // Once the rounds answer again the lease renews, so the failures cost the attempt nothing.
    await waitForRenewal(database, id, afterFailures, fixture.renewalTimeoutMs);
  } finally {
    release.resolve();
  }
  await expect(execution).resolves.toBe(true);

  expect(failedRounds).toBeGreaterThanOrEqual(fixture.expectedMinimumFailedRounds);
  expect(cancellations).toBe(fixture.expectedCancellations);
  await expect(admin.getTask(id)).resolves.toMatchObject({
    state: fixture.expectedState.state,
    currentAttempt: fixture.expectedState.attempt,
  });
  await expectAttemptOutcome(database, id, fixture.expectedAttemptOutcome);
}

async function waitForRenewal(
  database: Queryable,
  taskId: string,
  after: Date,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await leaseExpiry(database, taskId)).getTime() > after.getTime()) return;
    if (Date.now() >= deadline) throw new Error(`no lease renewal for ${taskId}`);
    await sleep(5);
  }
}

async function executeMaintenancePhaseErrorRuntimeFixture(
  queue: RuntimeQueue,
  admin: Admin,
  database: Queryable,
  fixture: MaintenancePhaseErrorRuntimeFixture,
): Promise<void> {
  const queueName = `runtime-${fixture.id}`;
  // tick_v1 catches a phase failure and returns it as data, so a raising promote_v1 models a lock
  // timeout inside the promote phase.
  await withInjectedFunctionFailure(database, fixture.injection, async () => {
    const phases = await queue.tick();
    const failing = phases.find((phase) => phase.phase === fixture.expectedPhase);
    expect(failing?.error).toMatchObject({ message: fixture.injection.message });

    const id = await queue.enqueue(fixture.taskType, {}, { queue: queueName });
    const telemetry: string[] = [];
    const worker = new Worker(queue, {
      workerName: `runtime-${fixture.id}`,
      queue: queueName,
      maintenanceIntervalMs: 100,
      registryIntervalMs: 0,
      onMaintenance: (observed) => {
        if (observed.phase === fixture.expectedPhase && observed.error !== null)
          telemetry.push(observed.phase);
      },
    }).handle(fixture.taskType, async () => null);

    // The failing phase runs on this pass, and the pass still claims and settles the task.
    await expect(worker.runOnce()).resolves.toBe(true);
    expect(telemetry).toEqual([fixture.expectedPhase]);
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: fixture.expectedState.state,
      currentAttempt: fixture.expectedState.attempt,
    });
  });
}

async function executeBudgetAdmissionRaceRuntimeFixture(
  queue: Queue,
  pool: Pool,
  fixture: BudgetAdmissionRaceRuntimeFixture,
): Promise<void> {
  const outcome = await raceBudgetAdmission(pool, queue, {
    name: `runtime-${fixture.id}`,
    taskType: fixture.taskType,
    maxActive: fixture.maxActive,
    queueRate: fixture.queueRate,
    leaseMs: fixture.leaseMs,
  });
  expect(outcome).toEqual({
    holderClaims: fixture.expectedHolderClaims,
    lateClaims: fixture.expectedLateClaims,
    active: fixture.expectedActive,
  });
}

async function executeTracePropagationRuntimeFixture(
  queue: Queue,
  database: Queryable,
  fixture: TracePropagationRuntimeFixture,
): Promise<void> {
  traceExporter.reset();
  const unregisterTelemetry = registerOpenTelemetry();
  try {
    const queueName = `runtime-${fixture.id}`;
    const caller = trace.getTracer("runtime-fixture").startSpan("caller");
    const callerContext: Context = trace.setSpan(otelContext.active(), caller);
    const taskId = await otelContext.with(callerContext, () =>
      queue.enqueue(fixture.taskType, {}, { queue: queueName }),
    );
    caller.end();

    const stored = await database.query<{ trace_context: { traceparent: string } }>(
      "SELECT trace_context FROM workhorse.task WHERE id = $1::uuid",
      [taskId],
    );
    const traceparent = stored.rows[0]?.trace_context.traceparent;
    expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);

    const worker = new Worker(queue, {
      workerName: `runtime-${fixture.id}`,
      queue: queueName,
      registryIntervalMs: 0,
    }).handle(fixture.taskType, () => null);
    await expect(worker.runOnce()).resolves.toBe(true);

    const handler = traceExporter
      .getFinishedSpans()
      .find((span) => span.name === "workhorse.handler");
    expect(handler?.spanContext().traceId).toBe(caller.spanContext().traceId);
    expect(handler?.parentSpanContext?.spanId).toBe(traceparent!.split("-")[2]);
  } finally {
    unregisterTelemetry();
  }
}

async function exerciseQueue<TResult>(
  rows: unknown[],
  operation: (queue: RuntimeQueue) => Promise<TResult>,
): Promise<{ parameters: readonly unknown[] | undefined; result: TResult }> {
  let parameters: readonly unknown[] | undefined;
  const database: Queryable = {
    async query() {
      parameters = arguments[1];
      return { rows } as never;
    },
  };
  // The fake answers the compatibility check, so the parameters it records are the call's own.
  const result = await operation(runtimeQueue(answerSchemaCheck(database)));
  return { parameters, result };
}

const adapterTask: ClaimedTask<Json> = {
  id: "00000000-0000-4000-8000-000000000001",
  queue: "protocol-adapter",
  type: "protocol.adapter",
  priority: 70,
  payload: { value: 1 },
  contractVersion: null,
  resultMaxBytes: 1_048_576,
  redactErrorDetails: false,
  traceContext: null,
  attempt: 1,
  maxAttempts: 2,
  retryPolicy: { type: "fixed", delayMs: 0 },
  deadlineAt: null,
  executionTimeoutMs: null,
  attemptTimeoutAt: null,
  fenceToken: 17n,
  leaseExpiresAt: new Date("2030-01-01T00:00:30.000Z"),
};

function materializeInterpreterValue(value: JsonValue): unknown {
  if (Array.isArray(value)) return value.map(materializeInterpreterValue);
  if (value && typeof value === "object") {
    if (Object.keys(value).length === 2 && "$native" in value && "value" in value) {
      const native = String(value.$native);
      switch (native) {
        case "integer":
        case "number":
          return Number(value.value);
        case "timestamp":
          return new Date(String(value.value));
        case "uuid":
          return String(value.value);
        case "json":
          return value.value;
        default:
          throw new Error(`Unknown interpreter native value ${native}`);
      }
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, materializeInterpreterValue(item)]),
    );
  }
  return value;
}

async function executeRuntimeFixture(
  queue: RuntimeQueue,
  admin: Admin,
  database: Pool,
  fixture: RuntimeFixture,
): Promise<void> {
  switch (fixture.kind) {
    case "replay-conflict":
      await executeReplayConflictRuntimeFixture(queue, admin, database, fixture);
      break;
    case "batch":
      await executeBatchRuntimeFixture(queue, admin, fixture);
      break;
    case "suspension-replay":
      await executeSuspensionReplayRuntimeFixture(queue, admin, database, fixture);
      break;
    case "suspension-race":
      await executeSuspensionRaceRuntimeFixture(queue, admin, database, fixture);
      break;
    case "cooperative-cancellation":
      await executeCooperativeCancellationRuntimeFixture(queue, admin, database, fixture);
      break;
    case "expiration": {
      // On a busy disk, a commit can wait seconds for its WAL flush. Meanwhile, the expiry request
      // waits for the row lock of that transaction, and only then reads the clock. That wait can
      // use up the whole lead. So these fixtures commit without the flush. They prove the expiry
      // answers, not durability.
      const unflushed = new Pool({
        connectionString: runtimeDatabase.databaseUrl,
        options: "-c synchronous_commit=off",
      });
      try {
        await executeExpirationRuntimeFixture(
          runtimeQueue(unflushed),
          new Admin(unflushed),
          unflushed,
          fixture,
        );
      } finally {
        await unflushed.end();
      }
      break;
    }
    case "lease-loss":
      await executeLeaseLossRuntimeFixture(queue, admin, database, fixture);
      break;
    case "refused-completion":
      await executeRefusedCompletionRuntimeFixture(queue, admin, database, fixture);
      break;
    case "heartbeat-cadence":
      await executeHeartbeatCadenceRuntimeFixture(queue, fixture);
      break;
    case "poll-cadence":
      await executePollCadenceRuntimeFixture(database, fixture);
      break;
    case "subscription-recovery":
      await executeSubscriptionRecoveryRuntimeFixture(database, fixture);
      break;
    case "graceful-drain":
      await executeGracefulDrainRuntimeFixture(queue, admin, fixture);
      break;
    case "slot-refill":
      await executeSlotRefillRuntimeFixture(database, admin, fixture);
      break;
    case "queue-fairness":
      await executeQueueFairnessRuntimeFixture(queue, admin, fixture);
      break;
    case "queue-fairness-cost":
      await executeQueueFairnessCostRuntimeFixture(queue, admin, database, fixture);
      break;
    case "trace-propagation":
      await executeTracePropagationRuntimeFixture(queue, database, fixture);
      break;
    case "budget-admission-race":
      await executeBudgetAdmissionRaceRuntimeFixture(queue, database, fixture);
      break;
    case "missing-handler":
      await withInjectedFunctionBody(database, fixture.unfilteredClaim, () =>
        executeMissingHandlerRuntimeFixture(queue, admin, database, fixture),
      );
      break;
    case "release-wait":
      await withInjectedFunctionBody(database, fixture.unfilteredClaim, () =>
        executeReleaseWaitRuntimeFixture(queue, database, fixture),
      );
      break;
    case "release-run":
      await withInjectedFunctionBody(database, fixture.unfilteredClaim, () =>
        executeReleaseRunRuntimeFixture(queue, admin, database, fixture),
      );
      break;
    case "type-filtered-claim":
      await executeTypeFilteredClaimRuntimeFixture(queue, admin, database, fixture);
      break;
    case "json-round-trip":
      await executeJsonRoundTripRuntimeFixture(queue, admin, database, fixture);
      break;
    case "checkpoint-no-value":
      await executeCheckpointNoValueRuntimeFixture(queue, admin, database, fixture);
      break;
    case "durable-script":
      await runDurableScriptPhase({ pool: database, fixture, phase: "all" });
      break;
    case "oversized-result":
      await executeOversizedResultRuntimeFixture(queue, admin, fixture);
      break;
    case "oversized-checkpoint":
      await executeOversizedCheckpointRuntimeFixture(queue, admin, database, fixture);
      break;
    case "result-contract-failure":
      await executeResultContractFailureRuntimeFixture(queue, admin, database, fixture);
      break;
    case "shutdown-cancellation":
      await executeShutdownCancellationRuntimeFixture(queue, admin, database, fixture);
      break;
    case "heartbeat-failure":
      await executeHeartbeatFailureRuntimeFixture(queue, admin, database, fixture);
      break;
    case "heartbeat-busy": {
      // The fixture checks the retry schedule, not durability. On a shared server, the other
      // databases can make a WAL flush take seconds. A COMMIT that waits for that flush can make a
      // round fail. So the worker connections of this fixture do not wait for the flush.
      const unflushed = new Pool({
        connectionString: runtimeDatabase.databaseUrl,
        options: "-c synchronous_commit=off",
      });
      try {
        const commit = await unflushed.query<{ synchronous_commit: string }>(
          "SHOW synchronous_commit",
        );
        if (commit.rows[0]?.synchronous_commit !== "off") {
          throw new Error("the worker pool waits for the WAL flush");
        }
        await executeHeartbeatBusyRuntimeFixture(runtimeQueue(unflushed), admin, database, fixture);
      } finally {
        await unflushed.end();
      }
      break;
    }
    case "maintenance-phase-error":
      await executeMaintenancePhaseErrorRuntimeFixture(queue, admin, database, fixture);
      break;
    default: {
      const unknown: never = fixture;
      throw new Error(`no executor for runtime fixture ${JSON.stringify(unknown)}`);
    }
  }
}

describe("SQL protocol conformance fixtures", () => {
  // Hooks create and drop these scratch databases, not the tests. A drop waits for a
  // cluster-wide checkpoint, and under load that wait alone can be longer than the test
  // timeout. vitest.config.ts gives the hooks of a database test file a longer timeout.
  const scratchDatabases = [sqlDatabase, conflictDatabase, runtimeDatabase, requestDatabase];
  beforeAll(async () => {
    // Wait for every setup before a failure stops the hook, so that afterAll cannot drop a
    // database that a setup still creates.
    const results = await Promise.allSettled(scratchDatabases.map((database) => database.setup()));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  });
  afterAll(async () => {
    await Promise.all(scratchDatabases.map((database) => database.teardown()));
  });

  it("declare the stable protocol, compatibility range, and complete lifecycle coverage", async () => {
    const fixtures = await loadSqlProtocolFixtures(repository);

    expect(fixtures.manifest).toMatchObject({
      formatVersion: 1,
      protocolVersion: PROTOCOL_VERSION,
      schema: {
        installedVersion: WORKHORSE_SCHEMA_VERSION,
        minimumVersion: MINIMUM_SCHEMA_VERSION,
        maximumVersion: WORKHORSE_SCHEMA_VERSION,
      },
      supportedClientProtocol: {
        minimumVersion: PROTOCOL_VERSION,
        maximumVersion: PROTOCOL_VERSION,
      },
      views: [
        expect.objectContaining({ name: "dashboard_signal_wait_v1" }),
        expect.objectContaining({ name: "dashboard_human_wait_v1" }),
      ],
    });
    expect(new Set(fixtures.manifest.coverage)).toEqual(
      new Set([
        "enqueue",
        "enqueue-trace-propagation",
        "claim",
        "heartbeat",
        "completion",
        "failure",
        "cancellation",
        "retry",
        "checkpoint",
        "timer-wait",
        "batch-handling",
        "durable-wait-suspension",
        "worker-slot-release",
        "single-attempt-replay",
        "checkpoint-replay",
        "cooperative-cancellation-delivery",
        "deadline-settlement",
        "execution-timeout-settlement",
        "database-authoritative-expiration",
        "lease-loss-fencing",
        "non-overlapping-heartbeats",
        "graceful-drain",
        "coalescing",
        "dependencies",
        "children",
        "signals",
        "human-tokens",
        "retention-maintenance",
        "unknown-type-release",
        "terminal-replay-conflict",
        "task-groups",
      ]),
    );
    expect(fixtures.compatibility).toContainEqual(
      expect.objectContaining({ id: "current", compatible: true }),
    );
    expect(fixtures.compatibility.filter((fixture) => !fixture.compatible)).toHaveLength(38);
  });

  // Recreating the compatibility database mid-test waits on the same cluster-wide checkpoint
  // queue as the suite's teardown hooks; see vitest.database.config.ts.
  it(
    "refuses incompatible schemas and client protocols before mutation",
    { timeout: 120_000 },
    async () => {
      await compatibilityDatabase.setup();
      const fixtures = await loadSqlProtocolFixtures(repository);
      try {
        await expect(
          assertSqlProtocolCompatible(
            compatibilityDatabase.pool,
            fixtures.manifest,
            PROTOCOL_VERSION + 1,
          ),
        ).rejects.toMatchObject({
          name: "SqlProtocolCompatibilityError",
          code: "client-protocol-too-new",
        });
        const client = await compatibilityDatabase.pool.connect();
        try {
          await client.query("BEGIN");
          // Below the supported minimum, which is 1 now that the baseline was reset.
          await client.query("UPDATE workhorse.schema_version SET version = 0");
          await expect(
            assertSqlProtocolCompatible(client, fixtures.manifest, PROTOCOL_VERSION),
          ).rejects.toMatchObject({
            name: "SqlProtocolCompatibilityError",
            code: "schema-too-old",
          });
          const tasks = await client.query<{ count: number }>(
            "SELECT count(*)::integer AS count FROM workhorse.task",
          );
          expect(tasks.rows).toEqual([{ count: 0 }]);
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      } finally {
        await compatibilityDatabase.teardown();
      }
    },
  );

  it("verifies canonical requests, results, transitions, and structured errors through PostgreSQL", async () => {
    const report = await verifySqlProtocolFixtures(sqlDatabase.pool, repository);
    expect(report.coverage).toEqual(
      new Set(
        report.manifest.coverage.filter(
          (capability) => !report.manifest.runtimeCoverage.includes(capability),
        ),
      ),
    );
    expect(report.scenarios).toBeGreaterThan(0);
    expect(report.steps).toBeGreaterThan(report.scenarios);
  });

  it("fails replay conflicts on their first occurrence", async () => {
    const fixture = sharedFixtures.runtime.find(
      (candidate): candidate is ReplayConflictRuntimeFixture =>
        candidate.kind === "replay-conflict",
    )!;
    expect(fixture).toBeDefined();
    await executeReplayConflictRuntimeFixture(
      runtimeQueue(conflictDatabase.pool),
      new Admin(conflictDatabase.pool),
      conflictDatabase.pool,
      fixture,
    );
  });

  it("covers each runtime capability that the manifest declares", () => {
    expect(new Set(sharedFixtures.runtime.flatMap((fixture) => fixture.covers))).toEqual(
      new Set(sharedFixtures.manifest.runtimeCoverage),
    );
  });

  // Each fixture is a separate test, so that each one gets the full test timeout. The fixtures
  // run in file order and share one database, one queue, and one admin.
  const fixtureQueue = runtimeQueue(runtimeDatabase.pool);
  const fixtureAdmin = new Admin(runtimeDatabase.pool);
  it.each(sharedFixtures.runtime)(
    "verifies language-runtime behavior through the $kind fixture $id",
    async (fixture) => {
      await expect(
        executeRuntimeFixture(fixtureQueue, fixtureAdmin, runtimeDatabase.pool, fixture),
      ).resolves.toBeUndefined();
    },
  );

  it("keeps the manifest, scenarios, and TypeScript SQL contract in sync", async () => {
    const fixtures = await loadSqlProtocolFixtures(repository);
    const queueSources = await Promise.all(
      fixtures.manifest.typescriptContractSources.map((source) =>
        readFile(path.join(repository, source), "utf8"),
      ),
    );
    const contract = queueSources.join("\n");
    const normalizedContract = contract.replace(/\s+/g, " ");
    const scenarioContract = fixtures.scenarios
      .flatMap(({ steps }) => steps.map(({ sql }) => sql))
      .join("\n");
    const intentionallyUnpinnedSqlFunctions = new Set<string>();
    const pinnedFunctions = new Set([
      ...fixtures.manifest.functions.map(({ name }) => name),
      ...fixtures.manifest.statements.flatMap(({ contract: statementContract }) =>
        [...statementContract.matchAll(/workhorse\.([a-z0-9_]+_v\d+)\s*\(/g)].map(
          (match) => match[1]!,
        ),
      ),
    ]);
    const pinnedViews = new Set([
      ...fixtures.manifest.views.map(({ name }) => name),
      ...fixtures.manifest.statements.flatMap(({ contract: statementContract }) =>
        [...statementContract.matchAll(/FROM workhorse\.(dashboard_[a-z0-9_]+_v\d+)/g)].map(
          (match) => match[1]!,
        ),
      ),
    ]);
    const contractFunctions = new Set(
      [...contract.matchAll(/workhorse\.([a-z0-9_]+_v\d+)\s*\(/g)].map((match) => match[1]!),
    );
    const contractViews = new Set(
      [...contract.matchAll(/FROM workhorse\.(dashboard_[a-z0-9_]+_v\d+)/g)].map(
        (match) => match[1]!,
      ),
    );

    expect(
      [...contractFunctions].filter(
        (functionName) =>
          !pinnedFunctions.has(functionName) &&
          !intentionallyUnpinnedSqlFunctions.has(functionName),
      ),
      "TypeScript SQL contract functions are absent from the language-neutral manifest",
    ).toEqual([]);

    expect(
      [...contractViews].filter((viewName) => !pinnedViews.has(viewName)),
      "TypeScript SQL contract views are absent from the language-neutral manifest",
    ).toEqual([]);

    for (const { name: functionName, arity, contract: callContract } of fixtures.manifest
      .functions) {
      expect(
        scenarioContract,
        `${functionName} has no language-neutral conformance scenario`,
      ).toContain(`workhorse.${functionName}(`);
      expect(contract, `${functionName} is absent from the TypeScript SQL contract`).toContain(
        `workhorse.${functionName}`,
      );
      const call = contract.match(new RegExp(`workhorse\\.${functionName}\\(([^)]*)\\)`, "m"))?.[1];
      expect(call, `${functionName} has no inspectable TypeScript call`).toBeDefined();
      const placeholders = [...(call ?? "").matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
      expect(Math.max(...placeholders), `${functionName} parameter arity drifted`).toBe(arity);
      expect(
        normalizedContract,
        `${functionName} TypeScript projection or casts drifted`,
      ).toContain(callContract);
    }

    for (const { name: viewName, contract: readContract } of fixtures.manifest.views) {
      expect(
        scenarioContract,
        `${viewName} has no language-neutral conformance scenario`,
      ).toContain(`FROM workhorse.${viewName}`);
      expect(contract, `${viewName} is absent from the TypeScript SQL contract`).toContain(
        `FROM workhorse.${viewName}`,
      );
      expect(normalizedContract, `${viewName} TypeScript projection drifted`).toContain(
        readContract,
      );
    }
  });

  it("pins TypeScript request serialization to the language-neutral contract", async () => {
    const fixtures = await loadSqlProtocolFixtures(repository);
    const executed = new Set<string>();
    for (const fixture of fixtures.requests) {
      let serialized: unknown;
      let statement = "";
      const transaction: Queryable = {
        async query(text: string) {
          statement = text;
          serialized = JSON.parse(String(arguments[1]?.[0]));
          return {
            rows: [{ ordinal: 1, task_id: fixture.id, outcome: "accepted", reason: null }],
          } as never;
        },
      };
      const queue = runtimeQueue(answerSchemaCheck(transaction));
      await queue.enqueueMany([fixture.application as EnqueueRequest], transaction);
      assertFixtureValue(
        [fixture.postgres],
        serialized as JsonValue,
        `${fixture.id}.postgres`,
        new Map(),
      );

      expect(statement).toContain(
        fixture.postgres.handlerVersion ? "enqueue_many_v2" : "enqueue_many_v1",
      );
      const accepted = await requestDatabase.pool.query<{
        ordinal: number;
        task_id: string;
        outcome: string;
        reason: string | null;
      }>(statement, [JSON.stringify(serialized)]);
      expect(accepted.rows).toEqual([
        { ordinal: 1, task_id: expect.any(String), outcome: "accepted", reason: null },
      ]);
      const stored = await requestDatabase.pool.query(
        "SELECT queue_name, task_type, payload, priority, concurrency_key, max_attempts, retry_policy, tags FROM workhorse.dashboard_task_v1 WHERE id = $1::uuid",
        [accepted.rows[0]!.task_id],
      );
      expect(stored.rows).toEqual([
        {
          queue_name: fixture.postgres.queue,
          task_type: fixture.postgres.type,
          payload: fixture.postgres.payload,
          priority: fixture.postgres.priority,
          concurrency_key: fixture.postgres.concurrencyKey,
          max_attempts: fixture.postgres.maxAttempts,
          retry_policy: fixture.postgres.retryPolicy,
          tags: fixture.postgres.tags,
        },
      ]);
      executed.add(fixture.id);
    }
    verifyFixtureExecution(
      fixtures.manifest,
      "requests",
      fixtures.requests.map((fixture) => fixture.id),
      executed,
    );
  });

  it("pins TypeScript schedule serialization to every language-neutral fixture", async () => {
    const fixtures = await loadSqlProtocolFixtures(repository);
    const executed = new Set<string>();
    for (const fixture of fixtures.schedules) {
      let parameters: readonly unknown[] | undefined;
      // Schedule sync reads each type's current contract from PostgreSQL, so the fake database
      // answers that lookup with the current version of the fixture's contracts.
      const contracts = (fixture.contracts ?? {}) as Record<
        string,
        { currentVersion: string; versions: Record<string, Record<string, unknown>> }
      >;
      const database: Queryable = {
        async query(text: string, values?: readonly unknown[]) {
          if (text.includes("get_contract_definition_v1")) {
            const typeContracts = contracts[String(values?.[0])];
            if (typeContracts === undefined) return { rows: [] } as never;
            const current = typeContracts.versions[typeContracts.currentVersion]!;
            return {
              rows: [
                {
                  version: typeContracts.currentVersion,
                  schema: { payload: current.payloadSchema, result: current.resultSchema },
                  payload_max_bytes: current.maxPayloadBytes,
                  result_max_bytes: current.maxResultBytes,
                  payload_redact_keys: current.sensitivePayloadKeys,
                  result_redact_keys: current.sensitiveResultKeys,
                },
              ],
            } as never;
          }
          parameters = values;
          return { rows: [] } as never;
        },
      };
      const queue = new Queue(answerSchemaCheck(database), fixture.defaultQueue);
      await queue.syncSchedules(fixture.namespace, fixture.application as never, {
        prune: fixture.prune,
      });
      expect(parameters?.[0]).toBe(fixture.namespace);
      assertFixtureValue(
        fixture.postgres,
        JSON.parse(String(parameters?.[1])) as JsonValue,
        `${fixture.id}.postgres`,
        new Map(),
      );
      expect(parameters?.[2]).toBe(fixture.prune);
      executed.add(fixture.id);
    }
    verifyFixtureExecution(
      fixtures.manifest,
      "schedules",
      fixtures.schedules.map((fixture) => fixture.id),
      executed,
    );
  });

  it("runs every shared interpreter self-test through the TypeScript matcher", async () => {
    const fixtures = await loadSqlProtocolFixtures(repository);
    const executed = new Set<string>();
    for (const fixture of fixtures.interpreter) {
      const references = new Map<string, JsonValue>();
      for (const step of fixture.steps) {
        const actual = normalizeFixtureValue(materializeInterpreterValue(step.actual));
        const match = () =>
          assertFixtureValue(step.expect, actual, `${fixture.id}/${step.id}`, references);
        let rejection: unknown;
        try {
          match();
        } catch (error) {
          rejection = error;
        }
        if (step.rejects && rejection === undefined) {
          throw new Error(`${fixture.id}/${step.id} expected matcher rejection`);
        }
        if (!step.rejects && rejection !== undefined) throw rejection;
        for (const [name, pointer] of Object.entries(step.capture ?? {})) {
          references.set(name, readPointer(actual, pointer, `${fixture.id}/${step.id}`));
        }
      }
      for (const error of fixture.errors) {
        assertProtocolErrorValue(
          error.expect,
          error.actual,
          `${fixture.id}/${error.id}`,
          references,
        );
      }
      executed.add(fixture.id);
    }
    expect(() =>
      verifyFixtureExecution(
        fixtures.manifest,
        "interpreter",
        fixtures.interpreter.map((fixture) => fixture.id),
        executed,
      ),
    ).not.toThrow();
  });

  it("rejects an unexecuted declared fixture", async () => {
    const fixtures = await loadSqlProtocolFixtures(repository);
    expect(() =>
      verifyFixtureExecution(
        fixtures.manifest,
        "requests",
        fixtures.requests.map((fixture) => fixture.id),
        new Set(
          fixtures.requests.map(({ id }) => id).filter((id) => id !== "minimal-enqueue-request"),
        ),
      ),
    ).toThrow("requests fixtures were not executed: minimal-enqueue-request");
  });

  it("binds and maps every TypeScript lifecycle adapter at the SQL boundary", async () => {
    const workerId = "protocol-worker";
    const occurredAt = "2030-01-01T00:00:00.000Z";
    const claimed = await exerciseQueue(
      [
        {
          task_id: adapterTask.id,
          task_type: adapterTask.type,
          priority: adapterTask.priority,
          payload: adapterTask.payload,
          contract_version: null,
          result_max_bytes: adapterTask.resultMaxBytes,
          redact_error_details: false,
          trace_context: null,
          attempt: 1,
          max_attempts: 2,
          retry_policy: adapterTask.retryPolicy,
          deadline_at: null,
          execution_timeout_ms: null,
          attempt_timeout_at: null,
          fence_token: "17",
          lease_expires_at: adapterTask.leaseExpiresAt,
        },
      ],
      (queue) => queue.claim(workerId, { queue: adapterTask.queue, leaseMs: 45_000 }),
    );
    expect(claimed.parameters).toEqual([adapterTask.queue, workerId, 45_000]);
    expect(claimed.result).toEqual(adapterTask);

    const heartbeat = await exerciseQueue([{ status: "accepted" }], (queue) =>
      queue.heartbeatStatus(adapterTask, workerId, 45_000),
    );
    expect(heartbeat).toEqual({
      parameters: [adapterTask.id, workerId, "17", 45_000],
      result: "accepted",
    });

    const cancellation = await exerciseQueue(
      [
        {
          status: "canceled",
          state: "canceled",
          current_attempt: 1,
          requested_at: occurredAt,
          requested_by: "operator",
          reason: "fixture",
          finished_at: occurredAt,
        },
      ],
      (queue) => queue.cancel(adapterTask.id, { requestedBy: "operator", reason: "fixture" }),
    );
    expect(cancellation.parameters).toEqual([adapterTask.id, "operator", "fixture"]);
    expect(cancellation.result).toMatchObject({
      taskId: adapterTask.id,
      currentAttempt: 1,
      requestedBy: "operator",
      finishedAt: occurredAt,
    });

    const completion = await exerciseQueue([{ accepted: true }], (queue) =>
      queue.complete(adapterTask, workerId, { done: true }),
    );
    expect(completion).toEqual({
      parameters: [adapterTask.id, workerId, "17", '{"done":true}'],
      result: true,
    });

    const failure = await exerciseQueue([{ state: "ready" }], (queue) =>
      queue.fail(adapterTask, workerId, new Error("retry me"), 0),
    );
    expect(failure.parameters?.slice(0, 3)).toEqual([adapterTask.id, workerId, "17"]);
    expect(JSON.parse(String(failure.parameters?.[3]))).toMatchObject({
      name: "Error",
      message: "retry me",
    });
    expect(failure.parameters?.[4]).toBe(0);
    expect(failure.result).toBe("ready");

    const checkpoint = await exerciseQueue(
      [
        {
          status: "saved",
          checkpoint_value: { step: 1 },
          attempt: 1,
          fence_token: "17",
          worker_id: workerId,
          created_at: occurredAt,
          input_fingerprint: null,
        },
      ],
      (queue) => queue.saveCheckpoint(adapterTask, workerId, "prepared", { step: 1 }),
    );
    expect(checkpoint.parameters).toEqual([
      adapterTask.id,
      workerId,
      "17",
      "prepared",
      '{"step":1}',
      null,
    ]);
    expect(checkpoint.result).toMatchObject({
      taskId: adapterTask.id,
      name: "prepared",
      value: { step: 1 },
      fenceToken: 17n,
    });

    const wait = await exerciseQueue(
      [
        {
          status: "scheduled",
          wait_name: "pause",
          mode: "relative",
          duration_ms: "60000",
          requested_wake_at: null,
          wake_at: occurredAt,
          attempt: 1,
          fence_token: "17",
          worker_id: workerId,
          created_at: occurredAt,
        },
      ],
      (queue) => queue.scheduleWait(adapterTask, workerId, "pause", { durationMs: 60_000 }),
    );
    expect(wait.parameters).toEqual([adapterTask.id, workerId, "17", "pause", "60000", null]);
    expect(wait.result).toMatchObject({
      status: "scheduled",
      wait: { taskId: adapterTask.id, name: "pause", durationMs: 60_000, fenceToken: 17n },
    });

    const children = await exerciseQueue(
      [
        {
          status: "created",
          children: [
            {
              childTaskId: "00000000-0000-4000-8000-000000000002",
              name: "only",
              type: "protocol.child",
              createdAt: occurredAt,
              joinedAt: null,
            },
          ],
          results: null,
          result_bytes: null,
          result_limit_bytes: adapterTask.resultMaxBytes,
        },
      ],
      (queue) =>
        queue.createChildren(adapterTask, workerId, [
          {
            name: "only",
            type: "protocol.child",
            payload: { value: 2 },
            options: { runAt: new Date(occurredAt) },
          },
        ]),
    );
    expect(children.parameters?.slice(0, 3)).toEqual([adapterTask.id, workerId, "17"]);
    expect(JSON.parse(String(children.parameters?.[3]))).toEqual([
      {
        name: "only",
        request: expect.objectContaining({
          // A child request with no queue goes to the queue of the parent task.
          queue: adapterTask.queue,
          type: "protocol.child",
          payload: { value: 2 },
          runAt: occurredAt,
        }),
      },
    ]);
    expect(children.result).toMatchObject({
      status: "created",
      children: [{ parentTaskId: adapterTask.id, name: "only", type: "protocol.child" }],
    });

    const signalWait = await exerciseQueue([{ status: "waiting", payload: null }], (queue) =>
      queue.waitForSignal(adapterTask, workerId, "approval"),
    );
    expect(signalWait).toEqual({
      parameters: [adapterTask.id, workerId, "17", "approval", null],
      result: { status: "waiting", payload: null },
    });
    const signalSend = await exerciseQueue(
      [
        {
          status: "delivered",
          payload: { approved: true },
          delivered_at: occurredAt,
          delivered_by: "service",
        },
      ],
      (queue) =>
        queue.sendSignal(
          adapterTask.id,
          "approval",
          { approved: true },
          {
            idempotencyKey: "signal-key",
            requestedBy: "service",
          },
        ),
    );
    expect(signalSend.parameters).toEqual([
      adapterTask.id,
      "approval",
      '{"approved":true}',
      "signal-key",
      "service",
    ]);
    expect(signalSend.result).toMatchObject({
      status: "delivered",
      payload: { approved: true },
      deliveredBy: "service",
    });

    const humanWait = await exerciseQueue([{ status: "waiting", result: null }], (queue) =>
      queue.waitForHuman(adapterTask, workerId, "review", { question: "Ship?" }),
    );
    expect(humanWait).toEqual({
      parameters: [adapterTask.id, workerId, "17", "review", '{"question":"Ship?"}', null],
      result: { status: "waiting", payload: null },
    });
    const humanComplete = await exerciseQueue(
      [
        {
          status: "completed",
          result: { approved: true },
          completed_at: occurredAt,
          completed_by: "operator",
        },
      ],
      (queue) =>
        queue.completeHumanWait(
          adapterTask.id,
          "review",
          { approved: true },
          {
            idempotencyKey: "human-key",
            requestedBy: "operator",
          },
        ),
    );
    expect(humanComplete.parameters).toEqual([
      adapterTask.id,
      "review",
      '{"approved":true}',
      "human-key",
      "operator",
    ]);
    expect(humanComplete.result).toMatchObject({
      status: "completed",
      payload: { approved: true },
      completedBy: "operator",
    });
  });
});

async function executeReplayConflictRuntimeFixture(
  queue: RuntimeQueue,
  admin: Admin,
  database: Queryable,
  fixture: ReplayConflictRuntimeFixture,
): Promise<void> {
  for (const entry of fixture.cases) {
    const queueName = `runtime-${fixture.id}-${entry.errorKind}`;
    const id = await queue.enqueue(
      fixture.taskType,
      {},
      {
        queue: queueName,
        maxAttempts: fixture.maxAttempts,
      },
    );
    if (entry.redactErrorDetails)
      await database.query(
        "UPDATE workhorse.task SET payload_redact_keys = ARRAY['secret'] WHERE id=$1",
        [id],
      );
    let delayCalls = 0;
    const worker = new Worker(queue, {
      queue: queueName,
      registryIntervalMs: 0,
      retryDelayMs: () => {
        delayCalls++;
        return 60_000;
      },
    }).handle(fixture.taskType, async (_payload, context) => {
      switch (entry.errorKind) {
        case "checkpoint":
          throw new CheckpointConflictError(id, "saved");
        case "wrapped-checkpoint":
          throw new Error("handler", { cause: new CheckpointConflictError(id, "saved") });
        case "checkpoint-input":
          // The second call replays the saved checkpoint with another input, so the SDK raises
          // its own input conflict.
          await context.checkpoint("saved", () => ({ saved: true }), { input: { version: 1 } });
          await context.checkpoint("saved", () => ({ saved: true }), { input: { version: 2 } });
          throw new Error("the second checkpoint did not conflict");
        case "wait":
          throw new WaitConflictError(id, "saved", {
            taskId: id,
            name: "saved",
            mode: "absolute",
            durationMs: null,
            requestedWakeAt: new Date(),
            wakeAt: new Date(),
            attempt: 1,
            fenceToken: 1n,
            workerId: "fixture",
            createdAt: new Date(),
          });
        case "child":
        case "redacted-child":
          throw new ChildConflictError(id, "saved");
        case "child-set":
          throw new ChildConflictError(id, "child set");
        case "human":
          throw new HumanWaitConflictError(id, "saved");
        case "child-limit":
          throw new ChildLimitExceededError(id);
        case "child-result-limit":
          throw new ChildResultLimitExceededError(id, 2_048, 1_024);
        case "signal-wait":
          throw new SignalWaitConflictError(id, "saved");
        default:
          throw new Error("transient");
      }
    });
    await expect(worker.runOnce()).resolves.toBe(true);
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: entry.expectedState,
      currentAttempt: entry.expectedAttempt,
      error: { name: entry.expectedErrorNames.typescript },
    });
    expect(delayCalls).toBe(entry.expectedState === "failed" ? 0 : 1);
    await expectAttemptOutcome(database, id, entry.expectedState === "failed" ? "failed" : "retry");
  }
}
