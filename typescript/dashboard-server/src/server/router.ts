import { isProcedure, ORPCError, os } from "@orpc/server";
import {
  MAX_TASK_PRIORITY,
  MIN_TASK_PRIORITY,
  MAX_REDRIVE_BATCH_SIZE,
  type Admin,
  type Queue,
} from "@stablemates/workhorse";
import type {
  DashboardDemoFeature,
  DashboardDemoTaskKind,
  DashboardDemoScenario,
  DashboardEventTypeFilter,
  DashboardSystemWindow,
  DashboardTaskSort,
  DashboardMaintenanceLoopCadences,
} from "../wire.js";
import {
  dashboardAttemptOutcomes,
  dashboardListingCounts,
  dashboardPageMax,
  dashboardTaskEventTypes,
  dashboardRedriveBatchDefault,
  dashboardRedriveBatchMax,
  dashboardStatsExportGrains,
  dashboardFilterValuesMax,
  dashboardTaskFacetNames,
  dashboardTaskFilters,
  dashboardTaskValueKinds,
  dashboardTaskPriorityMax,
  dashboardTaskPriorityMin,
  dashboardTaskSorts,
  dashboardTaskGroupPageSizes,
  dashboardTaskGroupStateFilters,
} from "../wire.js";
import { z } from "zod";
import type {
  DashboardDurabilityProjector,
  DashboardOperator,
  DashboardQueueController,
  DashboardScheduleController,
  DashboardTaskController,
  DashboardWorkerController,
  DashboardSettingsController,
} from "./types.js";
import { DashboardReadTimeoutError, type DashboardDatabase } from "./sql.js";
import {
  type DashboardQueueHealthReader,
  readDashboardActivity,
  readDashboardCheckpointValue,
  readDashboardCron,
  readDashboardEvents,
  readDashboardEventDetail,
  readDashboardTaskDetail,
  readDashboardTaskValue,
  readDashboardHumanWaits,
  readDashboardQueues,
  readDashboardSystem,
  readDashboardTaskFacets,
  readDashboardTaskCounts,
  readDashboardTasks,
  readDashboardTasksCursor,
  readDashboardWorkers,
  readDashboardSettings,
  readDashboardTaskGroups,
  readDashboardTaskGroupDetail,
  readDashboardStatsExport,
} from "./read-model.js";

export interface DashboardRpcContext {
  database: DashboardDatabase;
  admin: Admin;
  queue: Queue;
  configuredWorkers: readonly string[];
  environment: string;
  maintenanceLoops: DashboardMaintenanceLoopCadences;
  operator: DashboardOperator;
  scheduleController?: DashboardScheduleController;
  queueController?: DashboardQueueController;
  taskController?: DashboardTaskController;
  workerController?: DashboardWorkerController;
  settingsController?: DashboardSettingsController;
  projectDurability?: DashboardDurabilityProjector;
  authenticatedActor: string;
  readQueueHealth: DashboardQueueHealthReader;
  redactErrorStacks?: boolean;
}

interface DashboardProcedureMeta {
  mutation?: boolean;
}

/**
 * The message of the refusal of a number past the double range. Each dashboard host gives it.
 */
export const NUMBER_PAST_DOUBLE_RANGE = "request body has a number past the double range";

/**
 * Refuse a request input that holds a number that is not finite, at any depth.
 *
 * `JSON.parse` reads a number past the double range, about 1.8e308, as infinity. Each host refuses
 * such a number in each field of the request, also in free JSON and in a field that the procedure
 * does not declare (ADR 0132). The input schema drops an undeclared field, so this check runs
 * before the schema reads the input. The walk uses a stack, because a request can nest deeply.
 */
export function refuseNumbersPastDoubleRange(input: unknown): void {
  const pending: unknown[] = [input];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new ORPCError("BAD_REQUEST", { message: NUMBER_PAST_DOUBLE_RANGE });
      }
    } else if (value !== null && typeof value === "object") {
      for (const child of Array.isArray(value) ? value : Object.values(value)) pending.push(child);
    }
  }
}

/**
 * Answer a read PostgreSQL cancelled for running past its bound with a typed error.
 *
 * Without this the operator's page waits on a connection nobody is coming back to. A dashboard read
 * is a bounded projection, so one that hits the bound reports a database under strain rather than a
 * question that deserved the time; TIMEOUT names exactly that for the browser and for a log reader.
 *
 * It also refuses a read input with a number past the double range, before the input schema runs.
 * A mutation checks its numbers in `mutationAuthorization`, after the read-only refusal.
 */
const boundedRead = os
  .$context<DashboardRpcContext>()
  .$meta<DashboardProcedureMeta>({})
  .middleware(async ({ next, procedure }, input: unknown) => {
    if (!procedure["~orpc"].meta.mutation) refuseNumbersPastDoubleRange(input);
    try {
      return await next();
    } catch (error) {
      if (error instanceof DashboardReadTimeoutError) {
        throw new ORPCError("TIMEOUT", {
          message: "This read exceeded its time bound",
          cause: error,
        });
      }
      throw error;
    }
  });

const procedure = os
  .$context<DashboardRpcContext>()
  .$meta<DashboardProcedureMeta>({})
  .use(boundedRead);
const mutationAuthorization = os
  .$context<DashboardRpcContext>()
  .$meta<DashboardProcedureMeta>({})
  .middleware(async ({ context, next }, input: unknown) => {
    if (context.operator.mode !== "writable") {
      throw new ORPCError("FORBIDDEN", { message: "This dashboard is read-only" });
    }
    refuseNumbersPastDoubleRange(input);
    return next();
  });
const mutationProcedure = procedure.meta({ mutation: true }).use(mutationAuthorization);

/**
 * The refusal for a mutation that a writable host does not provide, because it wires no controller
 * or no method for it. It keeps the `FORBIDDEN` code of the dashboard contract, but its message
 * names the action, so that it does not read as a read-only deployment.
 */
function actionUnavailable(action: string): ORPCError<"FORBIDDEN", unknown> {
  return new ORPCError("FORBIDDEN", {
    message: `This dashboard host does not provide the ${action} action`,
  });
}

const utf8 = new TextEncoder();
/**
 * The audit request ID, bounded in UTF-8 bytes to match the SQL audit functions.
 *
 * Each SQL function that writes an operator audit refuses a `request_id` of more than 512 UTF-8
 * bytes. A length in characters cannot express that bound, so a refinement measures the bytes and
 * the request fails validation before any SQL runs. The refinement measures the value as sent,
 * before `trim`, because the Go, Python, Rust, and Ruby hosts measure the same bytes and report the
 * same issue.
 */
const auditRequestIdSchema = z
  .string()
  .refine((value) => utf8.encode(value).length <= 512, {
    message: "The request ID must contain at most 512 UTF-8 bytes",
  })
  .trim()
  .min(1)
  .meta({ description: "At most 512 UTF-8 bytes." });
const auditSchema = z.object({
  actor: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(2_000),
  requestId: auditRequestIdSchema,
});
const cancellationAuditSchema = z.object({
  actor: z.string().trim().min(1),
  reason: z
    .string()
    .trim()
    .max(2_000)
    .nullable()
    .optional()
    .transform((value) => value || null),
  requestId: auditRequestIdSchema,
});

const taskDetailInput = z.object({ id: z.uuid() });
const checkpointValueInput = z.object({ id: z.uuid(), name: z.string().trim().min(1).max(200) });
const taskValueInput = z.object({ id: z.uuid(), kind: z.enum(dashboardTaskValueKinds) });
// A recorded event or attempt has a version 7 UUID. A record that the dashboard views derive for a
// fast-tier task has an MD5 value cast to uuid, with any version and variant digits.
const eventDetailInput = z.object({
  id: z
    .string()
    .regex(
      /^(event|attempt):[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/,
    ),
  // The task of the record, which the event feed returns with each row. With it, the read seeks
  // that task and does not read each fast-tier row. A released page sends no task.
  taskId: z.uuid().nullable().default(null),
});
/**
 * A text of at most 200 Unicode code points, as sent.
 *
 * The other backends check the `maxLength` of the generated JSON Schema, which counts code points. A
 * zod `max` counts UTF-16 code units, so this check counts code points and reports the same issue.
 */
const codePointText = z
  .string()
  .superRefine((value, context) => {
    if ([...value].length <= 200) return;
    context.addIssue({
      code: "too_big",
      origin: "string",
      maximum: 200,
      inclusive: true,
      input: value,
      message: "Too big: expected string to have <=200 characters",
    });
  })
  .meta({ maxLength: 200 });
/**
 * The input of one filter menu. With `search`, the answer holds at most 50 values that contain the
 * text. PostgreSQL trims the text, and a blank text matches each value. A call that names a `facet`
 * reads only that list. A released page sends no input and gets all four lists.
 */
const taskFacetsInput = z
  .object({
    facet: z.enum(dashboardTaskFacetNames).nullable().default(null),
    search: codePointText.nullish(),
  })
  .nullish();
/** Several values of one filter. A task passes when it has any of them. */
const filterValues = z.array(codePointText.min(1)).max(dashboardFilterValuesMax).optional();
const taskFilter = z.enum(dashboardTaskFilters);
const taskSort = z.enum(dashboardTaskSorts);
const checkedDashboardTaskPriorityMax: typeof MAX_TASK_PRIORITY = dashboardTaskPriorityMax;
const checkedDashboardTaskPriorityMin: typeof MIN_TASK_PRIORITY = dashboardTaskPriorityMin;
const taskPriority = z
  .number()
  .int()
  .min(checkedDashboardTaskPriorityMin)
  .max(checkedDashboardTaskPriorityMax);
const dashboardFilterString = z.string().trim().min(1).max(200);
const dashboardPage = z.number().int().min(1).max(dashboardPageMax).default(1);
/**
 * Whether a listing counts every matching row.
 *
 * The default reports the total the page can prove, which is what a pager needs and costs nothing
 * beyond reading the page. An exact count reads the whole match, so a caller asks for it by name.
 */
const listingCount = z.enum(dashboardListingCounts).default("none");
const tasksInput = z.object({
  filter: taskFilter.default("all"),
  queue: dashboardFilterString.nullable().default(null),
  page: dashboardPage,
  worker: dashboardFilterString.nullable().default(null),
  taskType: dashboardFilterString.nullable().default(null),
  queues: filterValues,
  workers: filterValues,
  taskTypes: filterValues,
  priority: taskPriority.nullable().default(null),
  sort: taskSort.default("updated" satisfies DashboardTaskSort),
  tags: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
  search: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((value) => value || null),
  pageSize: z.union([z.literal(25), z.literal(50), z.literal(100)]).default(50),
  count: listingCount,
});
const tasksCursorInput = tasksInput.omit({ page: true }).extend({
  cursor: z
    .object({
      id: z.uuid(),
      updatedAt: z.iso.datetime({ precision: 6 }),
      priority: taskPriority,
    })
    .nullable()
    .default(null),
  direction: z.enum(["next", "previous"]).default("next"),
});
const activityInput = z.object({
  filter: taskFilter.default("all"),
  period: z.enum(["15m", "1h", "6h", "24h", "7d"]).default("1h"),
  groupBy: z.enum(["queue", "worker", "task", "status"]).default("task"),
  tags: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
  queue: dashboardFilterString.nullable().default(null),
  worker: dashboardFilterString.nullable().default(null),
  queues: filterValues,
  workers: filterValues,
});
/**
 * One statistics export. Each field is optional, and the SQL function applies its default.
 *
 * The numbers are JSON numbers, not integers, and have no range here: hosts do not agree on a JSON
 * integer such as 200.0. The function reads each number as the nearest double, truncates a
 * fraction toward zero, clamps a number out of range, and reports both in `coverage.inputClamped`.
 * So the decimal text that a host passes does not change the answer.
 */
const statsExportInput = z.object({
  windowDays: z.number().optional(),
  grain: z.enum(dashboardStatsExportGrains).optional(),
  pairLimit: z.number().optional(),
  includeErrorMessages: z.boolean().optional(),
});
const systemInput = z.object({
  window: z.enum(["15m", "1h", "24h"]).default("1h"),
});
/** Proves a runtime option list contains every member of its wire union. */
type CompleteDashboardOptions<Union, Options extends readonly Union[]> =
  Exclude<Union, Options[number]> extends never ? Options : never;

const eventTypeValues = [...dashboardTaskEventTypes, ...dashboardAttemptOutcomes] as const;
const checkedEventTypeValues: CompleteDashboardOptions<
  DashboardEventTypeFilter,
  typeof eventTypeValues
> = eventTypeValues;
const eventType = z.enum(checkedEventTypeValues);
const demoTaskKindValues = [
  "success",
  "retry",
  "durable",
  "timer",
  "failure",
  "idempotent",
  "long-running",
  "redrive",
  "feature",
] as const;
const checkedDemoTaskKindValues: CompleteDashboardOptions<
  DashboardDemoTaskKind,
  typeof demoTaskKindValues
> = demoTaskKindValues;
const demoScenarioValues = [
  "order-fulfillment",
  "customer-onboarding",
  "report-publication",
] as const;
const checkedDemoScenarioValues: CompleteDashboardOptions<
  DashboardDemoScenario,
  typeof demoScenarioValues
> = demoScenarioValues;
const demoFeatureValues = [
  "ingress-routing",
  "retry-policies",
  "durable-checkpoints",
  "durable-waits",
  "progress",
  "timing-controls",
  "cancellation",
  "dead-letters-redrive",
  "task-dependencies",
  "child-workflows",
  "signals",
  "human-decisions",
  "keyed-debounce",
  "keyed-throttle",
  "priority-lanes",
  "batch-handlers",
  "payload-contracts",
  "task-groups",
] as const;
const checkedDemoFeatureValues: CompleteDashboardOptions<
  DashboardDemoFeature,
  typeof demoFeatureValues
> = demoFeatureValues;
/**
 * The event feed is bounded by a window and paged by offset, like the task listing.
 *
 * `types` is validated against the closed sets the schema itself writes, so an unbounded string
 * from a browser can never reach a filter that would otherwise scan the whole retained window for
 * a value no row can hold.
 */
const eventsInput = z
  .object({
    window: z.enum(["15m", "1h", "6h", "24h"]).default("1h"),
    rangeStart: z.iso.datetime().nullable().default(null),
    rangeEnd: z.iso.datetime().nullable().default(null),
    page: dashboardPage,
    pageSize: z.union([z.literal(25), z.literal(50), z.literal(100)]).default(50),
    count: listingCount,
    kind: z.enum(["all", "event", "attempt"]).default("all"),
    queue: dashboardFilterString.nullable().default(null),
    taskType: dashboardFilterString.nullable().default(null),
    worker: dashboardFilterString.nullable().default(null),
    queues: filterValues,
    workers: filterValues,
    taskTypes: filterValues,
    search: dashboardFilterString.nullable().default(null),
    types: z.array(eventType).max(eventType.options.length).default([]),
    taskId: z.uuid().nullable().default(null),
  })
  .superRefine((input, context) => {
    if ((input.rangeStart === null) !== (input.rangeEnd === null)) {
      context.addIssue({
        code: "custom",
        message: "rangeStart and rangeEnd must be supplied together",
        path: [input.rangeStart === null ? "rangeStart" : "rangeEnd"],
      });
    } else if (
      input.rangeStart !== null &&
      input.rangeEnd !== null &&
      Date.parse(input.rangeStart) >= Date.parse(input.rangeEnd)
    ) {
      context.addIssue({
        code: "custom",
        message: "rangeEnd must be later than rangeStart",
        path: ["rangeEnd"],
      });
    }
  });
const enqueueTestInput = z
  .object({
    kind: z.enum(checkedDemoTaskKindValues),
    scenario: z.enum(checkedDemoScenarioValues).optional(),
    feature: z.enum(checkedDemoFeatureValues).optional(),
    priority: taskPriority.default(0),
    audit: auditSchema,
  })
  .refine((input) => input.kind !== "feature" || input.feature !== undefined, {
    message: "The feature demo kind requires a feature family",
    path: ["feature"],
  });
const setSchedulePausedInput = z.object({
  kind: z.literal("user"),
  namespace: z.string().trim().min(1),
  name: z.string().trim().min(1),
  paused: z.boolean(),
  audit: auditSchema,
});
const setQueuePausedInput = z.object({
  queue: z.string().trim().min(1),
  paused: z.boolean(),
  audit: auditSchema,
});
const purgeQueueInput = z.object({
  queue: z.string().trim().min(1),
  audit: auditSchema,
});
/** One tier switch. The audit reason is required, as `workhorse admin set-tier --reason` requires it. */
const setQueueTierInput = z.object({
  queue: z.string().trim().min(1),
  tier: z.enum(["fast", "full"]),
  audit: auditSchema,
});
/** One history change. An absent setting keeps its current value. */
const setQueueHistoryInput = z.object({
  queue: z.string().trim().min(1),
  recordAttempts: z.boolean().optional(),
  recordClaims: z.boolean().optional(),
  audit: auditSchema,
});
const checkedDashboardRedriveBatchMax: typeof MAX_REDRIVE_BATCH_SIZE = dashboardRedriveBatchMax;
const redriveTaskInput = z.object({
  id: z.uuid(),
  audit: auditSchema,
});
/**
 * Which dead letters one filtered redrive acts on, and where it resumes.
 *
 * The three filters are the dead-letter view's own, so a confirmed request redrives the selection
 * the operator is looking at. The cursor is the previous page's continuation state: a redriven
 * source stays failed, so only a cursor moves a repeat forward instead of over the same page.
 */
const redriveDeadLettersInput = z.object({
  queue: dashboardFilterString.nullable().default(null),
  taskType: dashboardFilterString.nullable().default(null),
  tags: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
  limit: z
    .number()
    .int()
    .min(1)
    .max(checkedDashboardRedriveBatchMax)
    .default(dashboardRedriveBatchDefault),
  cursor: z.object({ finishedAt: z.iso.datetime(), taskId: z.uuid() }).nullable().default(null),
  audit: auditSchema,
});
const setWorkerPausedInput = z.object({
  workerId: z.string().trim().min(1),
  paused: z.boolean(),
  audit: auditSchema,
});
const maintenanceSetting = z.enum([
  "timezone",
  "partitionPreparationIntervalMs",
  "terminalCleanupIntervalMs",
  "historyRetentionLocalTime",
  "statisticsRollupIntervalMs",
  "statisticsGroupLimit",
  "statisticsRecomputeBuckets",
]);
const retentionSetting = z.enum([
  "taskIdentityRetentionDays",
  "terminalOutcomeRetentionDays",
  "taskEventRetentionDays",
  "attemptHistoryRetentionDays",
  "scheduleOccurrenceRetentionDays",
  "statisticsRetentionDays",
  "terminalTaskPruneLimit",
  "historyPartitionsPerPass",
  "defaultPartitionRowsPerPass",
  "occurrenceRowsPerPass",
  "statisticsRowsPerPass",
]);
const maintenanceDefinition = z
  .object({
    timezone: z.string().trim().min(1).optional(),
    partitionPreparationIntervalMs: z.number().int().min(60_000).max(604_800_000).optional(),
    terminalCleanupIntervalMs: z.number().int().min(1_000).max(86_400_000).optional(),
    historyRetentionLocalTime: z
      .string()
      .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
      .optional(),
    statisticsRollupIntervalMs: z
      .number()
      .int()
      .min(0)
      .max(86_400_000)
      .refine((value) => value === 0 || value >= 1_000, "Use 0 to opt out or at least 1000")
      .optional(),
    statisticsGroupLimit: z.number().int().min(1).max(10_000).optional(),
    statisticsRecomputeBuckets: z.number().int().min(0).max(1_440).optional(),
  })
  .refine((definition) => Object.keys(definition).length > 0, "At least one setting is required");
const retentionDays = z.number().int().min(1).max(36_500).nullable();
const retentionDefinition = z
  .object({
    taskIdentityRetentionDays: retentionDays.optional(),
    terminalOutcomeRetentionDays: retentionDays.optional(),
    taskEventRetentionDays: retentionDays.optional(),
    attemptHistoryRetentionDays: retentionDays.optional(),
    scheduleOccurrenceRetentionDays: retentionDays.optional(),
    statisticsRetentionDays: retentionDays.optional(),
    terminalTaskPruneLimit: z.number().int().min(1).max(100_000).optional(),
    historyPartitionsPerPass: z.number().int().min(1).max(52).optional(),
    defaultPartitionRowsPerPass: z.number().int().min(1).max(1_000_000).optional(),
    occurrenceRowsPerPass: z.number().int().min(1).max(1_000_000).optional(),
    statisticsRowsPerPass: z.number().int().min(1).max(1_000_000).optional(),
  })
  .refine((definition) => Object.keys(definition).length > 0, "At least one setting is required");
const overrideMaintenancePolicyInput = z.object({
  definition: maintenanceDefinition,
  audit: auditSchema,
});
const revertMaintenancePolicyInput = z.object({
  settings: z.array(maintenanceSetting).min(1),
  audit: auditSchema,
});
const overrideRetentionPolicyInput = z.object({
  definition: retentionDefinition,
  audit: auditSchema,
});
const revertRetentionPolicyInput = z.object({
  settings: z.array(retentionSetting).min(1),
  audit: auditSchema,
});
/** One cancellation request. Attribution is required; the operator reason is optional. */
const cancelTaskInput = z.object({
  id: z.uuid(),
  audit: cancellationAuditSchema,
});
const runTaskNowInput = z.object({
  id: z.uuid(),
  audit: auditSchema,
});
const signalTaskInput = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(200),
  payload: z.json(),
  idempotencyKey: z.string().min(1).max(512),
  audit: auditSchema,
});
const completeHumanWaitInput = z.object({
  id: z.uuid(),
  name: z.string().trim().min(1).max(200),
  result: z.json(),
  idempotencyKey: z.string().min(1).max(512),
  audit: auditSchema,
});

const taskGroupPageSizeValues: CompleteDashboardOptions<
  (typeof dashboardTaskGroupPageSizes)[number],
  readonly [25, 50, 100]
> = [25, 50, 100];
const taskGroupPageSize = z
  .union([
    z.literal(taskGroupPageSizeValues[0]),
    z.literal(taskGroupPageSizeValues[1]),
    z.literal(taskGroupPageSizeValues[2]),
  ])
  .default(50);
/** One page of the task group list, newest first. */
/**
 * The group list search: at most 200 Unicode code points as sent, before the trim.
 *
 * The other backends check the same `maxLength` of the generated JSON Schema, which counts code
 * points in the value as sent. A zod `max` counts UTF-16 code units, and it runs after a `trim`, so
 * this check counts code points first and reports the issue that `max` reports. The trim then
 * removes the space characters that `dashboard_task_groups_v1` removes, and no others.
 */
const taskGroupSearch = codePointText
  .optional()
  .transform((value) => value?.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "") || null);
const taskGroupsInput = z.object({
  state: z.enum(dashboardTaskGroupStateFilters).default("all"),
  /** Matches a part of the name or of the ID of a group. The task search matches only the start of an ID. */
  search: taskGroupSearch,
  page: dashboardPage,
  pageSize: taskGroupPageSize,
});
/**
 * One task group and one page of its member tasks.
 *
 * `after` is the position of the last member of the previous page, as `nextAfter` reported it.
 * Members are numbered from 1, so null and 0 both start at the first member.
 */
const taskGroupDetailInput = z.object({
  id: z.uuid(),
  after: z.number().int().min(0).max(100_000).nullable().default(null),
  pageSize: taskGroupPageSize,
});
/** One task group cancellation. `cancel_task_group_v2` requires a reason. */
const cancelTaskGroupInput = z.object({
  id: z.uuid(),
  audit: auditSchema,
});

function auditWithOccurredAt<
  TAudit extends { actor: string; reason: string | null; requestId: string },
>(audit: TAudit, authenticatedActor: string): TAudit & { occurredAt: string } {
  return { ...audit, actor: authenticatedActor, occurredAt: new Date().toISOString() };
}

function redrivePage(action: "redriveDeadLetters" | "previewRedriveDeadLetters") {
  return mutationProcedure.input(redriveDeadLettersInput).handler(async ({ context, input }) => {
    const controller = context.taskController;
    if (!controller?.[action]) throw actionUnavailable(action);
    return controller[action](
      { queue: input.queue, taskType: input.taskType, tags: input.tags },
      input.limit,
      input.cursor,
      auditWithOccurredAt(input.audit, context.authenticatedActor),
    );
  });
}

export const dashboardRouter = {
  dashboard: {
    meta: procedure.handler(({ context }) => ({ environment: context.environment })),
    taskCounts: procedure.handler(({ context }) => readDashboardTaskCounts(context.database)),
    tasks: procedure
      .input(tasksInput)
      .handler(({ context, input }) =>
        readDashboardTasks(
          context.database,
          input,
          context.projectDurability,
          context.operator.mode === "writable" &&
            Boolean(context.taskController?.completeHumanWait),
        ),
      ),
    tasksCursor: procedure
      .input(tasksCursorInput)
      .handler(({ context, input }) =>
        readDashboardTasksCursor(
          context.database,
          input,
          context.projectDurability,
          context.operator.mode === "writable" &&
            Boolean(context.taskController?.completeHumanWait),
        ),
      ),
    taskFacets: procedure
      .input(taskFacetsInput)
      .handler(({ context, input }) =>
        readDashboardTaskFacets(
          context.database,
          context.configuredWorkers,
          input?.facet ?? null,
          input?.search ?? null,
        ),
      ),
    activity: procedure
      .input(activityInput)
      .handler(({ context, input }) =>
        readDashboardActivity(
          context.database,
          input.filter,
          input.period,
          input.groupBy,
          input.tags,
          input.queue,
          input.worker,
          input.queues,
          input.workers,
        ),
      ),
    events: procedure
      .input(eventsInput)
      .handler(({ context, input }) =>
        readDashboardEvents(context.database, input, context.redactErrorStacks),
      ),
    eventDetail: procedure.input(eventDetailInput).handler(async ({ context, input }) => {
      const detail = await readDashboardEventDetail(
        context.database,
        input,
        context.redactErrorStacks,
      );
      if (!detail) throw new ORPCError("NOT_FOUND", { message: "Event not found" });
      return detail;
    }),
    cron: procedure.handler(({ context }) =>
      readDashboardCron(context.database, context.maintenanceLoops),
    ),
    queues: procedure.handler(({ context }) => {
      const writable = context.operator.mode === "writable";
      const controller = context.queueController;
      return readDashboardQueues(context.database, context.readQueueHealth, {
        canPause: writable && Boolean(controller?.setQueuePaused),
        canPurge: writable && Boolean(controller?.purgeQueue),
        canSetTier: writable && Boolean(controller?.setQueueTier),
        canSetHistory: writable && Boolean(controller?.setQueueHistory),
      });
    }),
    system: procedure
      .input(systemInput)
      .handler(({ context, input }) =>
        readDashboardSystem(
          context.database,
          input.window as DashboardSystemWindow,
          context.readQueueHealth,
        ),
      ),
    workers: procedure.handler(({ context }) => {
      const canManageWorkers =
        context.operator.mode === "writable" && Boolean(context.workerController?.setWorkerPaused);
      return readDashboardWorkers(context.database, context.configuredWorkers, canManageWorkers);
    }),
    /**
     * The statistics export: the rolling statistics and the current settings of the database as one
     * read-only document, for analysis outside Workhorse.
     */
    statsExport: procedure
      .input(statsExportInput)
      .handler(({ context, input }) => readDashboardStatsExport(context.database, input)),
    settings: procedure.handler(({ context }) =>
      readDashboardSettings(
        context.database,
        context.operator.mode === "writable",
        Boolean(context.settingsController),
        context.readQueueHealth,
      ),
    ),
    previewRetentionPolicy: procedure
      .input(z.object({ definition: retentionDefinition }))
      .handler(({ context, input }) => context.admin.previewRetentionPolicy(input.definition)),
    taskDetail: procedure.input(taskDetailInput).handler(async ({ context, input }) => {
      const detail = await readDashboardTaskDetail(
        context.database,
        input.id,
        context.projectDurability,
        context.admin,
        context.operator.mode === "writable" && Boolean(context.taskController?.signalTask),
        context.readQueueHealth,
        context.redactErrorStacks,
        context.operator.mode === "writable" && Boolean(context.taskController?.completeHumanWait),
      );
      if (!detail) throw new ORPCError("NOT_FOUND", { message: "Task not found" });
      return detail;
    }),
    /**
     * One saved checkpoint value, read on its own.
     *
     * Task detail reports the size of a value too large to carry inline and withholds it, so the
     * drawer opens one value when an operator asks for it rather than every value on every open.
     */
    checkpointValue: procedure.input(checkpointValueInput).handler(async ({ context, input }) => {
      const checkpoint = await readDashboardCheckpointValue(context.database, input.id, input.name);
      if (!checkpoint) throw new ORPCError("NOT_FOUND", { message: "Checkpoint not found" });
      return checkpoint;
    }),
    /**
     * One task's whole stored payload or result, read on its own.
     *
     * Task detail reports the size of a value too large to carry inline and withholds it, so a
     * megabyte payload is transferred when an operator asks to see it rather than every time they
     * open the task.
     */
    taskValue: procedure.input(taskValueInput).handler(async ({ context, input }) => {
      const value = await readDashboardTaskValue(context.database, input.id, input.kind);
      if (!value) throw new ORPCError("NOT_FOUND", { message: "Task not found" });
      return value;
    }),
    humanWaits: procedure.handler(({ context }) =>
      readDashboardHumanWaits(
        context.database,
        context.admin,
        context.operator.mode === "writable" && Boolean(context.taskController?.completeHumanWait),
        context.operator.mode === "writable" && Boolean(context.taskController?.signalTask),
        context.readQueueHealth,
      ),
    ),
    /** One page of task groups (ADR 0095), newest first, with an optional state filter. */
    taskGroups: procedure
      .input(taskGroupsInput)
      .handler(({ context, input }) => readDashboardTaskGroups(context.database, input)),
    /**
     * One task group with its progress counts, one page of its member tasks, its callbacks, and
     * its newest events.
     */
    taskGroupDetail: procedure.input(taskGroupDetailInput).handler(async ({ context, input }) => {
      const detail = await readDashboardTaskGroupDetail(context.database, {
        ...input,
        canCancel:
          context.operator.mode === "writable" && Boolean(context.taskController?.cancelTaskGroup),
      });
      if (!detail) throw new ORPCError("NOT_FOUND", { message: "Task group not found" });
      return detail;
    }),
    enqueueTest: mutationProcedure.input(enqueueTestInput).handler(async ({ context, input }) => {
      if (!context.operator.enqueueTest) {
        throw actionUnavailable("enqueueTest");
      }
      return context.operator.enqueueTest(
        input.kind,
        auditWithOccurredAt(input.audit, context.authenticatedActor),
        input.scenario,
        input.priority,
        input.feature,
      );
    }),
    setSchedulePaused: mutationProcedure
      .input(setSchedulePausedInput)
      .handler(async ({ context, input }) => {
        if (!context.scheduleController?.setSchedulePaused) {
          throw actionUnavailable("setSchedulePaused");
        }
        return context.scheduleController.setSchedulePaused(
          input.namespace,
          input.name,
          input.paused,
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
      }),
    setQueuePaused: mutationProcedure
      .input(setQueuePausedInput)
      .handler(async ({ context, input }) => {
        if (!context.queueController?.setQueuePaused) {
          throw actionUnavailable("setQueuePaused");
        }
        return context.queueController.setQueuePaused(
          input.queue,
          input.paused,
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
      }),
    purgeQueue: mutationProcedure.input(purgeQueueInput).handler(async ({ context, input }) => {
      if (!context.queueController?.purgeQueue) {
        throw actionUnavailable("purgeQueue");
      }
      return context.queueController.purgeQueue(
        input.queue,
        auditWithOccurredAt(input.audit, context.authenticatedActor),
      );
    }),
    /**
     * Move one queue between the full and fast tiers through `Admin.setQueueTier`.
     *
     * The guards stay in `set_queue_tier_v1`. A refused switch answers a status that names the
     * guard, so the dashboard can state it, and the queue keeps its tier.
     */
    setQueueTier: mutationProcedure.input(setQueueTierInput).handler(async ({ context, input }) => {
      if (!context.queueController?.setQueueTier) {
        throw actionUnavailable("setQueueTier");
      }
      return context.queueController.setQueueTier(
        input.queue,
        input.tier,
        auditWithOccurredAt(input.audit, context.authenticatedActor),
      );
    }),
    /** Choose the history a fast-tier queue records through `Admin.setQueueHistory`. */
    setQueueHistory: mutationProcedure
      .input(setQueueHistoryInput)
      .handler(async ({ context, input }) => {
        if (!context.queueController?.setQueueHistory) {
          throw actionUnavailable("setQueueHistory");
        }
        return context.queueController.setQueueHistory(
          input.queue,
          {
            ...(input.recordAttempts === undefined ? {} : { recordAttempts: input.recordAttempts }),
            ...(input.recordClaims === undefined ? {} : { recordClaims: input.recordClaims }),
          },
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
      }),
    setWorkerPaused: mutationProcedure
      .input(setWorkerPausedInput)
      .handler(async ({ context, input }) => {
        if (!context.workerController?.setWorkerPaused) {
          throw actionUnavailable("setWorkerPaused");
        }
        return context.workerController.setWorkerPaused(
          input.workerId,
          input.paused,
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
      }),
    overrideMaintenancePolicy: mutationProcedure
      .input(overrideMaintenancePolicyInput)
      .handler(async ({ context, input }) => {
        if (!context.settingsController) {
          throw actionUnavailable("overrideMaintenancePolicy");
        }
        await context.settingsController.overrideMaintenancePolicy(
          input.definition,
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
      }),
    revertMaintenancePolicy: mutationProcedure
      .input(revertMaintenancePolicyInput)
      .handler(async ({ context, input }) => {
        if (!context.settingsController) {
          throw actionUnavailable("revertMaintenancePolicy");
        }
        await context.settingsController.revertMaintenancePolicy(
          input.settings,
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
      }),
    overrideRetentionPolicy: mutationProcedure
      .input(overrideRetentionPolicyInput)
      .handler(async ({ context, input }) => {
        if (!context.settingsController) {
          throw actionUnavailable("overrideRetentionPolicy");
        }
        await context.settingsController.overrideRetentionPolicy(
          input.definition,
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
      }),
    revertRetentionPolicy: mutationProcedure
      .input(revertRetentionPolicyInput)
      .handler(async ({ context, input }) => {
        if (!context.settingsController) {
          throw actionUnavailable("revertRetentionPolicy");
        }
        await context.settingsController.revertRetentionPolicy(
          input.settings,
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
      }),
    runTaskNow: mutationProcedure.input(runTaskNowInput).handler(async ({ context, input }) => {
      if (!context.taskController?.runTaskNow) {
        throw actionUnavailable("runTaskNow");
      }
      const result = await context.taskController.runTaskNow(
        input.id,
        auditWithOccurredAt(input.audit, context.authenticatedActor),
      );
      if (result.status === "not_found") {
        throw new ORPCError("NOT_FOUND", { message: "Task not found" });
      }
      return result;
    }),
    /**
     * Cancel one task. The returned status is exactly what PostgreSQL reported, so the caller can
     * distinguish an immediate cancellation from a cooperative request an active handler still has
     * to observe, and from a terminal task that was left untouched.
     */
    cancelTask: mutationProcedure.input(cancelTaskInput).handler(async ({ context, input }) => {
      if (!context.taskController?.cancelTask) {
        throw actionUnavailable("cancelTask");
      }
      const result = await context.taskController.cancelTask(
        input.id,
        auditWithOccurredAt(input.audit, context.authenticatedActor),
      );
      if (result.status === "not_found") {
        throw new ORPCError("NOT_FOUND", { message: "Task not found" });
      }
      return result;
    }),
    signalTask: mutationProcedure.input(signalTaskInput).handler(async ({ context, input }) => {
      if (!context.taskController?.signalTask) {
        throw actionUnavailable("signalTask");
      }
      const result = await context.taskController.signalTask(
        input.id,
        input.name,
        input.payload,
        input.idempotencyKey,
        auditWithOccurredAt(input.audit, context.authenticatedActor),
      );
      if (result.status === "not_found") {
        throw new ORPCError("NOT_FOUND", { message: "Task not found" });
      }
      return result;
    }),
    completeHumanWait: mutationProcedure
      .input(completeHumanWaitInput)
      .handler(async ({ context, input }) => {
        if (!context.taskController?.completeHumanWait) {
          throw actionUnavailable("completeHumanWait");
        }
        const result = await context.taskController.completeHumanWait(
          input.id,
          input.name,
          input.result,
          input.idempotencyKey,
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
        if (result.status === "not_found") {
          throw new ORPCError("NOT_FOUND", { message: "Task not found" });
        }
        return result;
      }),
    /**
     * Redrive one retained terminal failure as a fresh task.
     *
     * The source failure is immutable, so this enqueues a copy rather than restarting the original,
     * and the reported status distinguishes a new task from the replay of a request that was
     * already applied under the same identity.
     */
    redriveTask: mutationProcedure.input(redriveTaskInput).handler(async ({ context, input }) => {
      if (!context.taskController?.redriveTask) {
        throw actionUnavailable("redriveTask");
      }
      const result = await context.taskController.redriveTask(
        input.id,
        auditWithOccurredAt(input.audit, context.authenticatedActor),
      );
      if (result.status === "not_found") {
        throw new ORPCError("NOT_FOUND", { message: "Task not found" });
      }
      return result;
    }),
    redriveDeadLetters: redrivePage("redriveDeadLetters"),
    previewRedriveDeadLetters: redrivePage("previewRedriveDeadLetters"),
    /**
     * Cancel one task group through `Admin.cancelTaskGroup`.
     *
     * Workhorse seals the group and cancels each member task that is not terminal. The canceled
     * members count as not succeeded, so the group finishes as usual and its `onFinish` and
     * `onFailure` callbacks run. A finished group does not change.
     */
    cancelTaskGroup: mutationProcedure
      .input(cancelTaskGroupInput)
      .handler(async ({ context, input }) => {
        if (!context.taskController?.cancelTaskGroup) {
          throw actionUnavailable("cancelTaskGroup");
        }
        const group = await context.taskController.cancelTaskGroup(
          input.id,
          auditWithOccurredAt(input.audit, context.authenticatedActor),
        );
        if (!group) throw new ORPCError("NOT_FOUND", { message: "Task group not found" });
        return group;
      }),
  },
};

/** Return whether the router declares an RPC path as a state-changing operation. */
/** Whether the dashboard router has a procedure of this dotted name. */
export function isDashboardProcedure(procedureName: string): boolean {
  let route: unknown = dashboardRouter;
  for (const segment of procedureName.split(".").filter(Boolean)) {
    if (route === null || typeof route !== "object") return false;
    route = (route as Record<string, unknown>)[segment];
  }
  return isProcedure(route);
}

export function isDashboardMutation(procedureName: string): boolean {
  let route: unknown = dashboardRouter;
  for (const segment of procedureName.split(".").filter(Boolean)) {
    if (route === null || typeof route !== "object") return false;
    route = (route as Record<string, unknown>)[segment];
  }
  return isProcedure(route) && route["~orpc"].meta.mutation === true;
}

export type DashboardRouter = typeof dashboardRouter;
