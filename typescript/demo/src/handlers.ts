import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CancellationRequestedError,
  TaskContractValidationError,
  TaskValueSizeLimitError,
  MIN_PROGRESS_UPDATE_INTERVAL_MS,
  type Admin,
  type ChildTaskRequest,
  type EnqueueRequest,
  type Handler,
  type Json,
  type Queue,
  type TaskGroupCallbacks,
  type Worker,
} from "@stablemates/workhorse";
import { and, eq } from "drizzle-orm";
import {
  DURABLE_DEMO_TASK_TYPE,
  type DurableDemoPayload,
  type DurableDemoScenario,
  durableDemoScenarios,
  parseDurableDemoScenario,
  persistentFailureFor,
} from "./durable-demo.js";
import { orders } from "./schema.js";
import {
  DEMO_FEATURE_RECURRING_SOURCE,
  DEMO_FEATURE_SHOWCASE_FAMILIES,
  demoFeatureRecurringVariant,
  demoFeatureShowcaseFamily,
  type DemoFeatureBehavior,
  type DemoFeatureFamily,
  type DemoFeaturePayload,
} from "./feature-showcase.js";
import { DEMO_CONTRACT_TASK_TYPE } from "./contracts.js";
import { registerBudgetExamples } from "./budget-examples.js";
import { registerWorkflowHandlers } from "./workflow-scenarios.js";
import {
  CHILD_STEP_TASK_TYPE,
  DEMO_BATCH_LINGER_MS,
  DEMO_BATCH_MAX_SIZE,
  DEMO_DURABLE_STEP_MS,
  DEMO_DURABLE_TIMER_WAIT_MS,
  DEMO_HUMAN_WAIT_NAME,
  DEMO_LONG_RUNNING_MS,
  DEMO_RECURRING_WAIT_TIMEOUT_MS,
  DEMO_REPORT_EXPORT_BURST_SIZE,
  DEMO_REPORT_EXPORT_MS,
  DEMO_REPORT_EXPORT_NOISY_CUSTOMER,
  DEMO_REPORT_EXPORT_QUEUE,
  DEMO_SIGNAL_NAME,
  DEMO_SIGNAL_SENDER_DELAY_MS,
  DURABLE_TIMER_TASK_TYPE,
  DURABLE_TIMER_PREPARE_CHECKPOINT,
  DURABLE_TIMER_PUBLISH_CHECKPOINT,
  DURABLE_TIMER_WAIT_NAME,
  FAILURE_TASK_TYPE,
  LONG_RUNNING_TASK_TYPE,
  LANGUAGE_WORKER_TASK_TYPE,
  ORDER_TASK_TYPE,
  RECURRING_TASK_TYPE,
  REPORT_EXPORT_BURST_TASK_TYPE,
  REPORT_EXPORT_TASK_TYPE,
  REPORT_TASK_TYPE,
  RETRY_CHECKPOINT_NAME,
  RETRY_TASK_TYPE,
  SIGNAL_SENDER_TASK_TYPE,
  SHARED_WORKER_TASK_TYPE,
  DEMO_SHARED_QUEUE,
  TIMING_TASK_TYPE,
  TRAFFIC_BURST_TASK_TYPE,
  DEMO_TASK_GROUP_LANGUAGES,
  TASK_GROUP_DRIVER_TASK_TYPE,
  type DemoTaskGroupResult,
  type DemoTrafficTier,
} from "./constants.js";
import type { DemoDatabase } from "./database.js";

/**
 * Everything the demo handlers need that is not the worker itself.
 *
 * Handlers are registered identically by the dedicated worker process and by the in-process
 * composition used in tests, so this module must never reach for a Hono app, a dashboard refresh
 * hub, or anything else that only exists in the web tier. Operator surfaces learn about progress
 * from PostgreSQL on the dashboard's bounded polling interval.
 */
export interface DemoHandlerDependencies {
  database: DemoDatabase;
  admin: Admin;
  /**
   * Used by the showcase's deliberate self-cancellation and by the handler-driven families:
   * signal senders, recurring dependency chains, and the keyed-ingress and priority drivers.
   */
  queue: Queue;
  /**
   * Ceiling for one `demo.batch-digest` invocation. The caller clamps it to the worker's declared
   * task concurrency because a batch cannot hold more members than the worker has slots.
   */
  batchMaxSize?: number;
  durableStepMs?: number;
  durableTimerWaitMs?: number;
  longRunningTaskMs?: number;
  reportExportMs?: number;
  onDurableStepOperation?: (
    scenario: DurableDemoScenario,
    stepName: string,
    attempt: number,
  ) => void;
  onDurableTimerOperation?: (
    operation: "prepare" | "publish",
    attempt: number,
    fenceToken: bigint,
  ) => void;
}

/** Execute the runtime-neutral handler shared by all three demo SDKs. */
export function sharedWorkerTask(payload: Json, attempt: number) {
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload) ||
    typeof payload.source !== "string"
  ) {
    throw new Error("Shared worker requires a source");
  }
  return { source: payload.source, runtime: "node", attempt };
}

interface TrafficBurstPayload {
  [key: string]: Json;
  tier: DemoTrafficTier;
  minSize: number;
  maxSize: number;
}

/** Pick a stable burst size per driver task so each occurrence of a tier differs from the last. */
function trafficBurstSize(taskId: string, minSize: number, maxSize: number): number {
  let hash = 0;
  for (const character of taskId) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return minSize + (hash % (maxSize - minSize + 1));
}

/** Build the shared-worker requests one traffic driver enqueues in a single batch. */
export function trafficBurstRequests(
  driverTaskId: string,
  payload: TrafficBurstPayload,
): EnqueueRequest[] {
  const size = trafficBurstSize(driverTaskId, payload.minSize, payload.maxSize);
  return Array.from({ length: size }, (_, member) => ({
    type: SHARED_WORKER_TASK_TYPE,
    payload: { source: "traffic-burst", tier: payload.tier, member },
    options: { queue: DEMO_SHARED_QUEUE, maxAttempts: 1 },
    tags: ["traffic", payload.tier],
  }));
}

/**
 * Build the exports one noisy-tenant burst enqueues on `report-exports`. Every export carries the
 * same customer key, so the policy admits one of them at a time.
 */
export function reportExportBurstRequests(driverTaskId: string): EnqueueRequest[] {
  return Array.from({ length: DEMO_REPORT_EXPORT_BURST_SIZE }, (_, member) => ({
    type: REPORT_EXPORT_TASK_TYPE,
    payload: {
      source: "noisy-tenant-burst",
      customer: DEMO_REPORT_EXPORT_NOISY_CUSTOMER,
      burst: driverTaskId,
      member,
    },
    options: {
      queue: DEMO_REPORT_EXPORT_QUEUE,
      concurrencyKey: DEMO_REPORT_EXPORT_NOISY_CUSTOMER,
      maxAttempts: 1,
    },
    tags: ["report-export", "noisy-tenant", "concurrency-policy"],
  }));
}

/** Where a task group comes from: the seed, or the driver of the daily load. */
export type DemoTaskGroupSource = "task-group-seed" | "task-group-driver";

/**
 * Build the member requests of one demo task group: one `demo.language-worker` task on each
 * full-tier queue of the Python, Go, Rust, and Ruby workers. Each request names its queue, so no
 * SDK default decides where a member runs.
 *
 * For the result `failed`, the Ruby member carries the language `python`. The Ruby worker refuses a
 * task for another language, and `maxAttempts: 1` makes that one failure final. `runAt` holds the
 * members whose position it names until that time.
 */
export function demoTaskGroupMembers(
  source: DemoTaskGroupSource,
  result: DemoTaskGroupResult,
  runAt: ReadonlyMap<number, Date> = new Map(),
): EnqueueRequest[] {
  return DEMO_TASK_GROUP_LANGUAGES.map(({ language, queue }, index) => {
    const misrouted = result === "failed" && language === "ruby";
    const held = runAt.get(index);
    return {
      type: LANGUAGE_WORKER_TASK_TYPE,
      payload: { language: misrouted ? "python" : language, source, member: index + 1 },
      options: { queue, maxAttempts: 1, ...(held === undefined ? {} : { runAt: held }) },
      tags: ["task-group", language, ...(misrouted ? ["misrouted"] : [])],
    };
  });
}

/** Build the three callbacks of one demo task group, each on `demo-shared` for every worker. */
export function demoTaskGroupCallbacks(source: DemoTaskGroupSource): TaskGroupCallbacks {
  const callback = (kind: string): EnqueueRequest => ({
    type: SHARED_WORKER_TASK_TYPE,
    payload: { source, callback: kind },
    options: { queue: DEMO_SHARED_QUEUE, maxAttempts: 1 },
    tags: ["task-group", "callback", kind],
  });
  return {
    onFinish: callback("on-finish"),
    onSuccess: callback("on-success"),
    onFailure: callback("on-failure"),
  };
}

/** The name of a group that the driver creates: `scheduled import`, the UTC date, and the minute. */
export function demoTaskGroupDriverName(now: Date): string {
  return `scheduled import ${now.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Pick a stable result per driver task: one group in three fails. */
export function demoTaskGroupDriverResult(driverTaskId: string): DemoTaskGroupResult {
  let hash = 0;
  for (const character of driverTaskId) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return hash % 3 === 0 ? "failed" : "succeeded";
}

/** Build one handler-originated showcase payload with every optional field explicitly null. */
function recurringPayload(
  family: DemoFeatureFamily,
  scenario: string,
  behavior: DemoFeatureBehavior,
  label: string,
  extra: Partial<DemoFeaturePayload> = {},
): DemoFeaturePayload {
  return {
    source: DEMO_FEATURE_RECURRING_SOURCE,
    family,
    scenario,
    behavior,
    label,
    durationMs: null,
    waitMs: null,
    checkpointCount: null,
    waitMode: null,
    waitTimeoutMs: null,
    childCount: null,
    role: null,
    memberIndex: null,
    shouldFail: null,
    invoiceId: null,
    ...extra,
  };
}

/** Register every demo task handler on one worker. */
export function registerDemoHandlers(worker: Worker, deps: DemoHandlerDependencies): Worker {
  const { database, queue } = deps;
  registerBudgetExamples(worker, queue);
  registerWorkflowHandlers(worker, deps);
  const durableStepMs = deps.durableStepMs ?? DEMO_DURABLE_STEP_MS;
  const durableTimerWaitMs = deps.durableTimerWaitMs ?? DEMO_DURABLE_TIMER_WAIT_MS;

  worker.handle<{ orderId: string }>(ORDER_TASK_TYPE, async ({ orderId }) => {
    const updated = await database
      .update(orders)
      .set({ status: "processed", processedAt: new Date() })
      .where(and(eq(orders.id, orderId), eq(orders.status, "queued")))
      .returning({ id: orders.id });

    if (updated.length === 0) throw new Error(`Order ${orderId} is not queued`);
    return { orderId, processed: true };
  });
  worker.handle<{ label: string; failUntilAttempt?: number }>(
    RETRY_TASK_TYPE,
    async ({ label, failUntilAttempt }, { checkpoint, task }) => {
      const failuresBefore = failUntilAttempt ?? 1;
      const reservation = await checkpoint(RETRY_CHECKPOINT_NAME, () => ({
        reservationId: randomUUID(),
        reservedAt: new Date().toISOString(),
        reservedOnAttempt: task.attempt,
      }));
      if (task.attempt <= failuresBefore) {
        throw new Error(`Intentional demo failure ${task.attempt}/${failuresBefore}`);
      }
      return {
        label,
        recovered: true,
        attempt: task.attempt,
        checkpointReused: reservation.reservedOnAttempt < task.attempt,
        reservation,
      };
    },
  );
  worker.handle<DurableDemoPayload>(
    DURABLE_DEMO_TASK_TYPE,
    async ({ scenario: scenarioInput, failureMode }, { checkpoint, task, signal }) => {
      const scenario = parseDurableDemoScenario(scenarioInput);
      if (!scenario) throw new Error(`Unknown durable demo scenario ${String(scenarioInput)}`);
      const definition = durableDemoScenarios[scenario];
      const artifacts: Record<
        string,
        {
          operationId: string;
          completedAt: string;
          completedOnAttempt: number;
          output: string;
        }
      > = {};
      const operationDelayMs = failureMode === "continuous" ? 0 : durableStepMs;
      const persistentFailAfterStep = persistentFailureFor(scenario).afterStepIndex;

      for (const [stepIndex, step] of definition.steps.entries()) {
        const artifact = await checkpoint(step.name, async () => {
          deps.onDurableStepOperation?.(scenario, step.name, task.attempt);
          await sleep(operationDelayMs, undefined, { signal });
          return {
            operationId: randomUUID(),
            completedAt: new Date().toISOString(),
            completedOnAttempt: task.attempt,
            output: `${step.label} completed`,
          };
        });
        artifacts[step.name] = artifact;

        if (failureMode === "continuous" && stepIndex === persistentFailAfterStep) {
          const nextStep = definition.steps[stepIndex + 1];
          throw new Error(
            nextStep
              ? `Intentional persistent demo failure between durable stages ${step.name} and ${nextStep.name}`
              : `Intentional persistent demo failure at the boundary after durable stage ${step.name}`,
          );
        }

        if (
          failureMode !== "continuous" &&
          task.attempt === 1 &&
          stepIndex === definition.failAfterStep
        ) {
          throw new Error(`Intentional crash after durable step ${step.name}`);
        }
      }

      return {
        scenario,
        completed: true,
        attempt: task.attempt,
        reusedCheckpoints: definition.steps
          .filter((step) => artifacts[step.name]!.completedOnAttempt < task.attempt)
          .map((step) => step.name),
        artifacts,
      };
    },
  );
  worker.handle<{ source: string }>(DURABLE_TIMER_TASK_TYPE, async ({ source }, context) => {
    const currentFence = context.task.fenceToken.toString();
    const prepared = await context.checkpoint(DURABLE_TIMER_PREPARE_CHECKPOINT, () => {
      deps.onDurableTimerOperation?.("prepare", context.task.attempt, context.task.fenceToken);
      return {
        artifactId: randomUUID(),
        preparedAt: new Date().toISOString(),
        preparedOnAttempt: context.task.attempt,
        preparedOnFence: currentFence,
      };
    });

    const existingWait = await context.getWait(DURABLE_TIMER_WAIT_NAME);
    await context.sleep(DURABLE_TIMER_WAIT_NAME, durableTimerWaitMs);
    const durableWait = await context.getWait(DURABLE_TIMER_WAIT_NAME);
    if (!durableWait) throw new Error("Durable timer wait was not replayed");

    const publication = await context.checkpoint(DURABLE_TIMER_PUBLISH_CHECKPOINT, () => {
      deps.onDurableTimerOperation?.("publish", context.task.attempt, context.task.fenceToken);
      return {
        publicationId: randomUUID(),
        publishedAt: new Date().toISOString(),
        publishedOnAttempt: context.task.attempt,
        publishedOnFence: currentFence,
      };
    });

    return {
      source,
      completed: true,
      attempt: context.task.attempt,
      prepareCheckpointReused: prepared.preparedOnFence !== currentFence,
      waitReplayed: existingWait !== null,
      wait: {
        name: durableWait.name,
        wakeAt: new Date(durableWait.wakeAt).toISOString(),
        firstFence: durableWait.fenceToken.toString(),
      },
      prepared,
      publication,
    };
  });
  worker.handle<{ source: string }>(RECURRING_TASK_TYPE, async ({ source }, { task }) => {
    return { source, recurring: true, attempt: task.attempt };
  });
  worker.handle<{ language: string }>(LANGUAGE_WORKER_TASK_TYPE, async ({ language }, { task }) => {
    if (language !== "typescript") {
      throw new Error(`TypeScript worker received language task for ${language}`);
    }
    return { language, runtime: "node", attempt: task.attempt };
  });
  worker.handle(SHARED_WORKER_TASK_TYPE, async (payload, { task }) => {
    return sharedWorkerTask(payload, task.attempt);
  });
  worker.handle<TrafficBurstPayload>(TRAFFIC_BURST_TASK_TYPE, async (payload, { task }) => {
    const taskIds = await queue.enqueueMany(trafficBurstRequests(task.id, payload));
    return { tier: payload.tier, enqueued: taskIds.length };
  });
  worker.handle(REPORT_EXPORT_BURST_TASK_TYPE, async (_payload, { task }) => {
    const taskIds = await queue.enqueueMany(reportExportBurstRequests(task.id));
    return { customer: DEMO_REPORT_EXPORT_NOISY_CUSTOMER, enqueued: taskIds.length };
  });
  const reportExportMs = deps.reportExportMs ?? DEMO_REPORT_EXPORT_MS;
  worker.handle<{ customer: string; source: string }>(
    REPORT_EXPORT_TASK_TYPE,
    async ({ customer, source }, { signal }) => {
      await sleep(reportExportMs, undefined, { signal });
      return { customer, source, exported: true };
    },
  );
  worker.handle(TASK_GROUP_DRIVER_TASK_TYPE, async (_payload, { task }) => {
    const result = demoTaskGroupDriverResult(task.id);
    const { group, tasks } = await queue.taskGroup(
      { ...demoTaskGroupCallbacks("task-group-driver"), name: demoTaskGroupDriverName(new Date()) },
      (builder) => builder.add(demoTaskGroupMembers("task-group-driver", result)),
    );
    return { groupId: group.id, expectedResult: result, members: tasks.length };
  });
  const featureShowcaseHandler: Handler<DemoFeaturePayload> = async (payload, context) => {
    const variant =
      payload.behavior === "rotating" ? demoFeatureRecurringVariant(context.task.id) : null;
    const behavior: DemoFeatureBehavior =
      variant === null
        ? payload.behavior
        : variant === 0
          ? "success"
          : variant === 1
            ? payload.family === "cancellation"
              ? "self-cancel"
              : "retry-once"
            : "always-fail";
    const scenario =
      variant === null ? payload.scenario : `${payload.scenario}:variant-${variant + 1}`;

    if (payload.family === "durable-checkpoints") {
      const checkpointCount = payload.checkpointCount ?? (variant === null ? 1 : variant + 1);
      for (let index = 1; index <= checkpointCount; index += 1) {
        await context.checkpoint(`${payload.scenario}:stage-${index}`, () => ({
          artifactId: randomUUID(),
          stage: index,
          createdOnAttempt: context.task.attempt,
        }));
      }
    }

    if (payload.family === "durable-waits") {
      const waitName = `${payload.scenario}:wait`;
      const waitMs = payload.waitMs ?? (variant === null ? 500 : 400 + variant * 300);
      // The embargo scenario waits on an absolute target; the wake time persists on first
      // scheduling, so the recomputed argument is ignored when the wait replays.
      if (payload.waitMode === "absolute") {
        await context.sleepUntil(waitName, new Date(Date.now() + waitMs));
      } else {
        await context.sleep(waitName, waitMs);
      }
    }

    if (payload.family === "progress") {
      const durationMs = Math.max(payload.durationMs ?? 300, MIN_PROGRESS_UPDATE_INTERVAL_MS);
      await context.setProgress({ scenario, phase: "running", completed: 1, total: 2 });
      await sleep(durationMs, undefined, { signal: context.signal });
      await context.setProgress({ scenario, phase: "finishing", completed: 2, total: 2 });
    } else if (payload.family === "timing-controls" || behavior === "self-cancel") {
      await sleep(payload.durationMs ?? (variant === null ? 250 : 200 + variant * 200), undefined, {
        signal: context.signal,
      });
    }

    if (behavior === "self-cancel") {
      await queue.cancel(context.task.id, {
        requestedBy: "demo-showcase",
        reason: `Cooperative cancellation for ${scenario}`,
      });
      throw new CancellationRequestedError(context.task.id);
    }

    const shouldRetry =
      (behavior === "retry-once" ||
        behavior === "checkpoint-retry" ||
        behavior === "wait-retry" ||
        behavior === "progress-retry") &&
      context.task.attempt === 1;
    const shouldRetryTwice = behavior === "retry-twice" && context.task.attempt <= 2;
    if (
      shouldRetry ||
      shouldRetryTwice ||
      behavior === "always-fail" ||
      behavior === "progress-fail"
    ) {
      throw new Error(
        `Intentional showcase outcome for ${scenario} on attempt ${context.task.attempt}`,
      );
    }

    return {
      family: payload.family,
      scenario,
      variant,
      outcome: context.task.attempt > 1 ? "recovered" : "succeeded",
      attempt: context.task.attempt,
    };
  };
  // The original outcome-shaped families share one generic handler; the families added for
  // dependencies, children, external boundaries, keyed ingress, priority, batching, and contracts
  // each need their own durable API calls and register individually below.
  const genericFamilies: ReadonlySet<DemoFeatureFamily> = new Set([
    "ingress-routing",
    "retry-policies",
    "durable-checkpoints",
    "durable-waits",
    "progress",
    "timing-controls",
    "cancellation",
    "dead-letters-redrive",
  ]);
  for (const family of DEMO_FEATURE_SHOWCASE_FAMILIES) {
    if (genericFamilies.has(family.key)) worker.handle(family.taskType, featureShowcaseHandler);
  }

  const dependencyFamily = demoFeatureShowcaseFamily("task-dependencies");
  worker.handle<DemoFeaturePayload>(
    dependencyFamily.taskType,
    async (payload, context): Promise<Json> => {
      // Each recurring occurrence drives a fresh prerequisite-to-dependent chain, so the
      // dependency lineage keeps growing while the dashboard is open.
      if (payload.behavior === "rotating") {
        const prerequisiteTaskId = await queue.enqueue(
          dependencyFamily.taskType,
          recurringPayload(
            "task-dependencies",
            "recurring-chain",
            "success",
            "Recurring chain prerequisite",
            { role: "prerequisite" },
          ),
          { maxAttempts: 1, tags: ["dependency", "recurring", "prerequisite"] },
        );
        const dependentTaskId = await queue.enqueue(
          dependencyFamily.taskType,
          recurringPayload(
            "task-dependencies",
            "recurring-chain",
            "success",
            "Recurring chain dependent",
            { role: "dependent" },
          ),
          {
            maxAttempts: 1,
            dependencies: {
              prerequisiteTaskIds: [prerequisiteTaskId],
              onSuccess: "release",
              onFailure: "fail",
              onCancellation: "cancel",
            },
            tags: ["dependency", "recurring", "dependent"],
          },
        );
        return { scenario: payload.scenario, prerequisiteTaskId, dependentTaskId };
      }
      if (payload.behavior === "always-fail") {
        throw new Error(`Intentional prerequisite failure for ${payload.scenario}`);
      }
      return {
        scenario: payload.scenario,
        role: payload.role ?? null,
        outcome: "succeeded",
        attempt: context.task.attempt,
      };
    },
  );

  const childFamily = demoFeatureShowcaseFamily("child-workflows");
  worker.handle<DemoFeaturePayload>(
    childFamily.taskType,
    async (payload, context): Promise<Json> => {
      const childRequest = (name: string, failUntilAttempt: number): ChildTaskRequest => ({
        name,
        type: CHILD_STEP_TASK_TYPE,
        payload: { scenario: payload.scenario, step: name, failUntilAttempt },
        options: {
          maxAttempts: failUntilAttempt + 1,
          ...(failUntilAttempt > 0 ? { retryPolicy: { type: "fixed", delayMs: 250 } } : {}),
          tags: ["child-task", "child", payload.scenario],
        },
      });
      if (payload.behavior === "single-child" || payload.behavior === "child-retry") {
        const request = childRequest("render-report", payload.behavior === "child-retry" ? 1 : 0);
        const child = await context.runChild<Json>(
          request.name,
          request.type,
          request.payload,
          request.options,
        );
        return { scenario: payload.scenario, child };
      }
      const variant =
        payload.behavior === "rotating" ? demoFeatureRecurringVariant(context.task.id) : null;
      const childCount = payload.childCount ?? (variant === null ? 3 : variant + 1);
      const children = await context.runChildren(
        Array.from({ length: childCount }, (_, index) => childRequest(`shard-${index + 1}`, 0)),
      );
      return { scenario: payload.scenario, childCount, children };
    },
  );
  worker.handle<{ scenario: string; step: string; failUntilAttempt: number }>(
    CHILD_STEP_TASK_TYPE,
    async ({ scenario, step, failUntilAttempt }, { task }) => {
      if (task.attempt <= failUntilAttempt) {
        throw new Error(`Intentional child retry for ${scenario}:${step} attempt ${task.attempt}`);
      }
      return { scenario, step, completedOnAttempt: task.attempt };
    },
  );

  const signalFamily = demoFeatureShowcaseFamily("signals");
  worker.handle<DemoFeaturePayload>(
    signalFamily.taskType,
    async (payload, context): Promise<Json> => {
      const variant =
        payload.behavior === "rotating" ? demoFeatureRecurringVariant(context.task.id) : null;
      const behavior: DemoFeatureBehavior =
        variant === null
          ? payload.behavior
          : variant === 0
            ? "signal-handoff"
            : variant === 1
              ? "signal-operator"
              : "signal-timeout";
      const timeoutMs =
        payload.waitTimeoutMs ??
        (behavior === "signal-timeout" ? 5_000 : DEMO_RECURRING_WAIT_TIMEOUT_MS);
      if (behavior === "signal-handoff") {
        // The checkpoint keeps the sender enqueue exactly-once across the wait's replay.
        await context.checkpoint("enqueue-signal-sender", () =>
          queue.enqueue(
            SIGNAL_SENDER_TASK_TYPE,
            { targetTaskId: context.task.id, scenario: payload.scenario },
            {
              runAt: new Date(Date.now() + DEMO_SIGNAL_SENDER_DELAY_MS),
              maxAttempts: 5,
              retryPolicy: { type: "fixed", delayMs: 2_000 },
              tags: ["signal", "sender", payload.scenario],
            },
          ),
        );
      }
      const signal = await context.waitForSignal(DEMO_SIGNAL_NAME, { timeoutMs });
      return { scenario: payload.scenario, behavior, signal };
    },
  );
  worker.handle<{ targetTaskId: string; scenario: string }>(
    SIGNAL_SENDER_TASK_TYPE,
    async ({ targetTaskId, scenario }, { task }) => {
      const result = await queue.sendSignal(
        targetTaskId,
        DEMO_SIGNAL_NAME,
        { scenario, sentBy: "showcase-sender", sentOnAttempt: task.attempt },
        { idempotencyKey: `signal-sender:${task.id}`, requestedBy: "demo-signal-sender" },
      );
      // The waiter may not have suspended yet; retry until the wait exists. Any delivered or
      // already-answered status is a success for the sender.
      if (result.status === "not_waiting" || result.status === "stale") {
        throw new Error(`Signal target ${targetTaskId} is not waiting yet (${result.status})`);
      }
      return { targetTaskId, scenario, status: result.status };
    },
  );

  const humanFamily = demoFeatureShowcaseFamily("human-decisions");
  worker.handle<DemoFeaturePayload>(
    humanFamily.taskType,
    async (payload, context): Promise<Json> => {
      const variant =
        payload.behavior === "rotating" ? demoFeatureRecurringVariant(context.task.id) : null;
      const behavior: DemoFeatureBehavior =
        variant === null ? payload.behavior : variant === 2 ? "human-expiring" : "human-pending";
      const timeoutMs =
        payload.waitTimeoutMs ??
        (behavior === "human-expiring" ? 5_000 : DEMO_RECURRING_WAIT_TIMEOUT_MS);
      const decision = await context.waitForHuman(
        DEMO_HUMAN_WAIT_NAME,
        {
          scenario: payload.scenario,
          summary: payload.label,
          dashboard: {
            quickAction: { label: "Approve", result: { approved: true } },
          },
        },
        { timeoutMs },
      );
      return { scenario: payload.scenario, behavior, decision };
    },
  );

  const debounceFamily = demoFeatureShowcaseFamily("keyed-debounce");
  worker.handle<DemoFeaturePayload>(
    debounceFamily.taskType,
    async (payload, context): Promise<Json> => {
      // The recurring occurrence is a driver: it performs a keyed enqueue and one replacement and
      // returns both durable dispositions, so coalescing outcomes are visible as a task result.
      if (payload.behavior === "rotating") {
        const debounce = {
          key: `showcase-debounce-${context.task.id}`,
          windowMs: 5_000,
          schedule: "reset",
        } as const;
        const enqueuePass = (pass: number) =>
          queue.enqueueWithResult(
            debounceFamily.taskType,
            recurringPayload(
              "keyed-debounce",
              "recurring-window",
              "success",
              `Debounced refresh pass ${pass}`,
            ),
            { debounce, maxAttempts: 1, tags: ["debounce", "recurring"] },
          );
        const first = await enqueuePass(1);
        const replacement = await enqueuePass(2);
        return {
          scenario: payload.scenario,
          outcomes: [first, replacement].map((result) => ({
            taskId: result.taskId,
            outcome: result.outcome,
            reason: result.reason ?? null,
          })),
        };
      }
      return { scenario: payload.scenario, outcome: "succeeded", attempt: context.task.attempt };
    },
  );

  const throttleFamily = demoFeatureShowcaseFamily("keyed-throttle");
  worker.handle<DemoFeaturePayload>(
    throttleFamily.taskType,
    async (payload, context): Promise<Json> => {
      if (payload.behavior === "rotating") {
        const throttle = { key: `showcase-throttle-${context.task.id}`, windowMs: 5_000 };
        // Throttled repeats coalesce only when they are equivalent, so all three requests are
        // identical; a differing repeat would be refused as a conflict instead of coalescing.
        const request: EnqueueRequest = {
          type: throttleFamily.taskType,
          payload: recurringPayload(
            "keyed-throttle",
            "recurring-window",
            "success",
            "Throttled sync request",
          ),
          options: { throttle, maxAttempts: 1, tags: ["throttle", "recurring"] },
        };
        const outcomes = await queue.enqueueManyWithResults([request, request, request]);
        return {
          scenario: payload.scenario,
          outcomes: outcomes.map((result) => ({
            taskId: result.taskId,
            outcome: result.outcome,
            reason: result.reason ?? null,
          })),
        };
      }
      return { scenario: payload.scenario, outcome: "succeeded", attempt: context.task.attempt };
    },
  );

  const priorityFamily = demoFeatureShowcaseFamily("priority-lanes");
  worker.handle<DemoFeaturePayload>(
    priorityFamily.taskType,
    async (payload, context): Promise<Json> => {
      if (payload.behavior === "rotating") {
        const lanes = [
          { priority: 90, label: "Recurring expedited lane" },
          { priority: 50, label: "Recurring standard lane" },
          { priority: 10, label: "Recurring bulk lane" },
        ];
        const taskIds = await queue.enqueueMany(
          lanes.map((lane) => ({
            type: priorityFamily.taskType,
            payload: recurringPayload("priority-lanes", "recurring-lanes", "success", lane.label),
            options: {
              priority: lane.priority,
              maxAttempts: 1,
              tags: ["priority", "recurring"],
            },
          })),
        );
        return { scenario: payload.scenario, taskIds };
      }
      return {
        scenario: payload.scenario,
        priority: context.task.priority,
        outcome: "succeeded",
        attempt: context.task.attempt,
      };
    },
  );

  const batchFamily = demoFeatureShowcaseFamily("batch-handlers");
  const batchMaxSize = Math.max(1, deps.batchMaxSize ?? DEMO_BATCH_MAX_SIZE);
  worker.handleBatch<DemoFeaturePayload>(
    batchFamily.taskType,
    { maxSize: batchMaxSize, lingerMs: DEMO_BATCH_LINGER_MS },
    (items) => {
      const digestId = randomUUID();
      return items.map(({ payload, context }) =>
        payload.shouldFail
          ? {
              status: "failed",
              error: new Error(`Intentional independent member failure for ${payload.scenario}`),
            }
          : {
              status: "succeeded",
              result: {
                scenario: payload.scenario,
                digestId,
                batchSize: items.length,
                memberIndex: payload.memberIndex ?? null,
                attempt: context.task.attempt,
              },
            },
      );
    },
  );

  worker.handle<DemoFeaturePayload>(
    DEMO_CONTRACT_TASK_TYPE,
    async (payload, context): Promise<Json> => {
      if (payload.behavior === "contract-payload-probe") {
        // A real rejection, surfaced honestly: the probe enqueues a payload the v1 contract
        // refuses and returns the refusal as its own result.
        try {
          await queue.enqueue(
            DEMO_CONTRACT_TASK_TYPE,
            recurringPayload(
              "payload-contracts",
              "recurring-probe",
              "contract-valid",
              "Probe without invoiceId",
            ),
          );
          throw new Error("Expected the v1 contract to refuse a payload without invoiceId");
        } catch (error) {
          if (
            !(error instanceof TaskContractValidationError) &&
            !(error instanceof TaskValueSizeLimitError)
          ) {
            throw error;
          }
          return {
            approved: true,
            scenario: payload.scenario,
            probedRejection: { name: error.name, message: error.message },
          };
        }
      }
      if (payload.behavior === "contract-result-invalid") {
        // The v1 contract requires a boolean `approved`; completing with this result fails the
        // attempt at the completion boundary rather than inside the handler.
        return { approved: "pending-review", scenario: payload.scenario };
      }
      return {
        approved: true,
        scenario: payload.scenario,
        invoiceId: payload.invoiceId ?? null,
        contractVersion: context.task.contractVersion,
      };
    },
  );
  worker.handle<{ report: string; source: string }>(REPORT_TASK_TYPE, async (payload) => {
    return { ...payload, generated: true };
  });
  worker.handle(FAILURE_TASK_TYPE, () => {
    throw new Error("Intentional terminal demo failure");
  });
  worker.handle(LONG_RUNNING_TASK_TYPE, async (_payload, context) => {
    const durationMs = deps.longRunningTaskMs ?? DEMO_LONG_RUNNING_MS;
    if (durationMs >= MIN_PROGRESS_UPDATE_INTERVAL_MS * 2) {
      await context.setProgress({ phase: "running", completed: 0, total: durationMs });
    }
    await sleep(durationMs);
    await context.setProgress({
      phase: "complete",
      completed: durationMs,
      total: durationMs,
    });
    return { completed: true, durationMs };
  });
  worker.handle<{ durationMs: number; source: string }>(
    TIMING_TASK_TYPE,
    async ({ durationMs, source }, { signal }) => {
      await sleep(durationMs, undefined, { signal });
      return { completed: true, durationMs, source };
    },
  );

  return worker;
}
