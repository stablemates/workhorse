import { ORPCError } from "@orpc/server";
import * as core from "@stablemates/workhorse";
import type {
  Admin,
  DeadLetterFilter,
  Json,
  Queue,
  RedriveResult,
  TaskGroup,
} from "@stablemates/workhorse";
import type { DashboardRedriveCursor, DashboardTaskGroup } from "../wire.js";
import type {
  DashboardAuditContext,
  DashboardCancellationAuditContext,
  DashboardQueueController,
  DashboardQueueHistoryChange,
  DashboardRedriveFilter,
  DashboardRedriveResult,
  DashboardSetQueueTierResult,
  DashboardTaskController,
  DashboardWorkerController,
} from "./types.js";

export type DashboardOperatorAction =
  | {
      kind: "setQueuePaused";
      queueName: string;
      paused: boolean;
      audit: DashboardAuditContext;
    }
  | { kind: "purgeQueue"; queueName: string; audit: DashboardAuditContext }
  | {
      kind: "setQueueTier";
      queueName: string;
      tier: "fast" | "full";
      audit: DashboardAuditContext;
    }
  | {
      kind: "setQueueHistory";
      queueName: string;
      settings: DashboardQueueHistoryChange;
      audit: DashboardAuditContext;
    }
  | { kind: "runTaskNow"; taskId: string; audit: DashboardAuditContext }
  | { kind: "cancelTask"; taskId: string; audit: DashboardCancellationAuditContext }
  | {
      kind: "signalTask";
      taskId: string;
      name: string;
      payload: Json;
      idempotencyKey: string;
      audit: DashboardAuditContext;
    }
  | {
      kind: "completeHumanWait";
      taskId: string;
      name: string;
      result: Json;
      idempotencyKey: string;
      audit: DashboardAuditContext;
    }
  | { kind: "redriveTask"; taskId: string; audit: DashboardAuditContext }
  | {
      kind: "redriveDeadLetters";
      dryRun?: boolean;
      filter: DashboardRedriveFilter;
      limit: number;
      cursor: DashboardRedriveCursor | null;
      audit: DashboardAuditContext;
    }
  | { kind: "cancelTaskGroup"; groupId: string; audit: DashboardAuditContext }
  | {
      kind: "setWorkerPaused";
      workerId: string;
      paused: boolean;
      audit: DashboardAuditContext;
    };

export interface DashboardOperatorControllerOptions {
  /**
   * Supplies the executor used for one mutation and owns any host-specific transaction or audit work.
   */
  run<T>(
    action: DashboardOperatorAction,
    operation: (clients: { admin: Admin; queue: Queue }) => Promise<T>,
  ): Promise<T>;
  /** Override browser attribution when the host has a trusted configured actor. */
  requestedBy?: string;
}

export interface DashboardOperatorControllers {
  operator: { mode: "writable" };
  queueController: DashboardQueueController;
  taskController: DashboardTaskController;
  workerController: DashboardWorkerController;
}

function isoTimestamp(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function redriveRefusal(error: unknown): never {
  const { NameSizeLimitError } = core;
  if (
    typeof NameSizeLimitError === "function" &&
    error instanceof NameSizeLimitError &&
    error.sourceTaskId
  ) {
    throw new ORPCError("BAD_REQUEST", {
      message: `Cannot redrive task ${error.sourceTaskId}: its task type exceeds 256 UTF-8 bytes.`,
    });
  }
  throw error;
}

function redriveResult(result: RedriveResult): DashboardRedriveResult {
  return { ...result, requestedAt: isoTimestamp(result.requestedAt) };
}

/**
 * The status of a tier switch that `set_queue_tier_v1` refused, or null for another error.
 *
 * The function names its guard in the error detail. This maps that name onto the wire status and
 * decides nothing itself.
 */
function refusedTierStatus(error: unknown): DashboardSetQueueTierResult["status"] | null {
  if (!(error instanceof core.FastTierUnsupportedError)) return null;
  if (error.feature === "tier change") return "live_tasks";
  if (error.feature === "concurrency policies") return "concurrency_policy";
  if (error.feature === "rate-limit policies") return "rate_limit_policy";
  return null;
}

const taskGroupCallbackOrder = ["onFinish", "onSuccess", "onFailure"] as const;

/**
 * Project an `Admin` task group snapshot onto the wire.
 *
 * The other backends read the same snapshot through SQL, so the callbacks take the fixed order
 * finish, success, failure that the shared statement writes. A callback carries `failure` only
 * when the snapshot has one, as the shared statement writes it.
 */
function dashboardTaskGroup(group: TaskGroup): DashboardTaskGroup {
  return {
    id: group.id,
    name: group.name ?? null,
    state: group.state,
    result: group.result,
    counts: { ...group.counts },
    createdAt: group.createdAt.toISOString(),
    sealedAt: isoTimestamp(group.sealedAt),
    finishedAt: isoTimestamp(group.finishedAt),
    canceledAt: isoTimestamp(group.canceledAt),
    canceledBy: group.canceledBy,
    cancelReason: group.cancelReason,
    callbacks: taskGroupCallbackOrder.flatMap((kind) =>
      group.callbacks
        .filter((callback) => callback.kind === kind)
        .map(({ taskId, failure }) =>
          failure === undefined
            ? { kind, taskId }
            : {
                kind,
                taskId,
                failure: {
                  code: failure.code,
                  message: failure.message,
                  failedAt: failure.failedAt.toISOString(),
                },
              },
        ),
    ),
  };
}

/**
 * Drop the fields a dead-letter selection did not constrain.
 *
 * `Admin.redriveMany` treats an absent key as "no filter" and rejects an empty one, so a view that
 * is filtering by nothing has to send nothing rather than a null or an empty list.
 */
function deadLetterFilter(filter: DashboardRedriveFilter): DeadLetterFilter {
  return {
    ...(filter.queue === null ? {} : { queue: filter.queue }),
    ...(filter.taskType === null ? {} : { type: filter.taskType }),
    ...(filter.tags.length === 0 ? {} : { tags: [...filter.tags] }),
  };
}

/**
 * Build the Admin- and Queue-backed dashboard mutations shared by embedded and standalone hosts.
 *
 * The factory owns client calls and wire projection. The injected runner owns the host's audit and
 * transaction boundary, so an embedded application can keep mutation and audit rows atomic while
 * the standalone CLI can use its already-owned clients directly.
 */
export function createDashboardOperatorControllers(
  options: DashboardOperatorControllerOptions,
): DashboardOperatorControllers {
  const requestedBy = (audit: Pick<DashboardAuditContext, "actor">): string =>
    options.requestedBy ?? audit.actor;

  const redrivePage =
    (dryRun: boolean): NonNullable<DashboardTaskController["redriveDeadLetters"]> =>
    (filter, limit, cursor, audit) =>
      options.run(
        { kind: "redriveDeadLetters", filter, limit, cursor, audit, dryRun },
        async ({ admin }) => {
          const page = await admin
            .redriveMany(
              deadLetterFilter(filter),
              { ...audit, actor: requestedBy(audit) },
              { limit, ...(dryRun ? { dryRun } : {}), ...(cursor === null ? {} : { cursor }) },
            )
            .catch(redriveRefusal);
          return { results: page.results.map(redriveResult), nextCursor: page.nextCursor };
        },
      );

  return {
    operator: { mode: "writable" },
    queueController: {
      setQueuePaused: (queueName, paused, audit) =>
        options.run({ kind: "setQueuePaused", queueName, paused, audit }, async ({ admin }) => {
          if (paused) await admin.pauseQueue(queueName, audit);
          else await admin.resumeQueue(queueName, audit);
          return { paused };
        }),
      purgeQueue: (queueName, audit) =>
        options.run({ kind: "purgeQueue", queueName, audit }, async ({ admin }) => ({
          deletedCount: await admin.purgeQueue(queueName, audit),
        })),
      // The refusal is mapped outside the runner. PostgreSQL aborts the runner's transaction when
      // set_queue_tier_v1 refuses, so the runner must roll back before the result is reported.
      setQueueTier: async (queueName, tier, audit) => {
        try {
          return await options.run(
            { kind: "setQueueTier", queueName, tier, audit },
            async ({ admin }): Promise<DashboardSetQueueTierResult> => ({
              status: "set",
              tier: await admin.setQueueTier(queueName, tier, audit),
            }),
          );
        } catch (error) {
          const status = refusedTierStatus(error);
          if (status === null) throw error;
          return { status, tier: null };
        }
      },
      setQueueHistory: (queueName, settings, audit) =>
        options.run({ kind: "setQueueHistory", queueName, settings, audit }, async ({ admin }) =>
          admin.setQueueHistory(queueName, settings),
        ),
    },
    taskController: {
      runTaskNow: (taskId, audit) =>
        options.run({ kind: "runTaskNow", taskId, audit }, async ({ admin }) => {
          const result = await admin.runTaskNow(taskId, audit);
          return {
            status: result.status,
            id: result.taskId,
            state: result.state,
            runAt: isoTimestamp(result.runAt),
          };
        }),
      cancelTask: (taskId, audit) =>
        options.run({ kind: "cancelTask", taskId, audit }, async ({ queue }) => {
          const result = await queue.cancel(taskId, {
            requestedBy: requestedBy(audit),
            reason: audit.reason ?? undefined,
          });
          return {
            status: result.status,
            taskId: result.taskId,
            state: result.state,
            currentAttempt: result.currentAttempt,
            requestedAt: isoTimestamp(result.requestedAt),
            requestedBy: result.requestedBy,
            reason: result.reason,
            finishedAt: isoTimestamp(result.finishedAt),
          };
        }),
      signalTask: (taskId, name, payload, idempotencyKey, audit) =>
        options.run(
          { kind: "signalTask", taskId, name, payload, idempotencyKey, audit },
          async ({ queue }) => {
            const result = await queue
              .sendSignal(taskId, name, payload, {
                idempotencyKey,
                requestedBy: requestedBy(audit),
              })
              .catch((error: unknown) => {
                if (!(error instanceof core.SignalIdempotencyConflictError)) throw error;
                const delivery = core.SignalIdempotencyConflictError.retainedDelivery?.(error);
                if (!delivery) throw error;
                return { status: "conflict" as const, taskId, name, ...delivery };
              });
            return {
              ...result,
              deliveredAt: isoTimestamp(result.deliveredAt),
            };
          },
        ),
      completeHumanWait: (taskId, name, result, idempotencyKey, audit) =>
        options.run(
          { kind: "completeHumanWait", taskId, name, result, idempotencyKey, audit },
          async ({ queue }) => {
            const completed = await queue.completeHumanWait(taskId, name, result, {
              idempotencyKey,
              requestedBy: requestedBy(audit),
            });
            const { payload, ...completion } = completed;
            return {
              ...completion,
              result: payload,
              completedAt: isoTimestamp(completed.completedAt),
            };
          },
        ),
      redriveTask: (taskId, audit) =>
        options.run({ kind: "redriveTask", taskId, audit }, async ({ admin }) =>
          redriveResult(
            await admin
              .redrive(taskId, { ...audit, actor: requestedBy(audit) })
              .catch(redriveRefusal),
          ),
        ),
      redriveDeadLetters: redrivePage(false),
      previewRedriveDeadLetters: redrivePage(true),
      cancelTaskGroup: (groupId, audit) =>
        options.run({ kind: "cancelTaskGroup", groupId, audit }, async ({ admin }) => {
          const group = await admin.cancelTaskGroup(groupId, {
            ...audit,
            actor: requestedBy(audit),
          });
          return group === null ? null : dashboardTaskGroup(group);
        }),
    },
    workerController: {
      setWorkerPaused: (workerId, paused, audit) =>
        options.run({ kind: "setWorkerPaused", workerId, paused, audit }, async ({ admin }) => {
          const result = await admin.setWorkerPaused(workerId, paused, {
            ...audit,
            actor: requestedBy(audit),
          });
          if (!result) throw new ORPCError("NOT_FOUND", { message: "Worker not found" });
          return { paused: result.paused };
        }),
    },
  };
}
