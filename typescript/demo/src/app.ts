import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ORPCError } from "@orpc/server";
import { createDrizzleAdapter } from "@stablemates/workhorse-drizzle";
import {
  createDashboardHost,
  createDashboardOperatorControllers,
  normalizeDashboardPublicOrigin,
  type DashboardOperatorAction,
  type DashboardSingleAdminOptions,
} from "@stablemates/workhorse-dashboard-server/server";
import { sql } from "drizzle-orm";
import type { Http2Bindings, HttpBindings } from "@hono/node-server";
import { Hono } from "hono";
import {
  Admin,
  type EnqueueOptions,
  Queue,
  type CancelStatus,
  type Json,
  type TaskState,
  type MaintenancePolicyDefinition,
  type MaintenancePolicySetting,
  type RetentionPolicyDefinition,
  type RetentionPolicySetting,
  isMissingDatabaseRelationError,
} from "@stablemates/workhorse";
import type { Pool } from "pg";
import { demoDashboardRequestUrl } from "./request-guards.js";
import {
  DURABLE_DEMO_TASK_TYPE,
  type DurableDemoScenario,
  durableDemoPlanForTask,
  durableDemoScenarios,
} from "./durable-demo.js";
import {
  DEMO_FEATURE_MENU_EXAMPLES,
  DEMO_FEATURE_OPERATOR_SOURCE,
  DEMO_FEATURE_RECURRING_SOURCE,
  DEMO_FEATURE_SHOWCASE_FAMILIES,
  DEMO_FEATURE_SHOWCASE_SEED_NAME,
  DEMO_FEATURE_SHOWCASE_SOURCE,
  demoFeatureShowcaseFamily,
  type DemoFeatureExample,
  type DemoFeatureFamily,
  type DemoFeaturePayload,
  type DemoFeatureShowcaseFamily,
} from "./feature-showcase.js";
import { DEMO_QUEUE_OPTIONS } from "./contracts.js";
import {
  budgetExampleSchedule,
  seedBudgetExamples,
  syncBudgetExamples,
} from "./budget-examples.js";
import { seedWorkflows, workflowSchedules } from "./workflow-seeds.js";
import type { DemoDatabase } from "./database.js";
import { demoClientAddress } from "./operator-rate-limit.js";

import {
  DEMO_CONCURRENCY_MAX_ACTIVE,
  DEMO_CONCURRENCY_MAX_ACTIVE_PER_KEY,
  DEMO_CONCURRENCY_POLICY_NAMESPACE,
  DEMO_FAST_QUEUE,
  DEMO_FAST_TIER_QUEUES,
  DEMO_FAST_TIER_SCHEDULE_NAMESPACE,
  DEMO_IDEMPOTENCY_TTL_MS,
  DEMO_LONG_RUNNING_SEED_DELAY_MS,
  DEMO_LONG_RUNNING_SEED_TASKS,
  DEMO_REPORT_EXPORT_BURST_SCHEDULE,
  DEMO_REPORT_EXPORT_BURST_SCHEDULE_NAME,
  DEMO_REPORT_EXPORT_CUSTOMERS,
  DEMO_REPORT_EXPORT_NOISY_CUSTOMER,
  DEMO_REPORT_EXPORT_QUEUE,
  DEMO_REPORT_EXPORT_SCHEDULE,
  DEMO_MAINTENANCE_INTERVAL_MS,
  DEMO_OPERATOR_IDEMPOTENCY_KEY,
  DEMO_OPERATOR_IDEMPOTENCY_SCOPE,
  DEMO_DOTNET_FAST_TIER_QUEUE,
  DEMO_DOTNET_QUEUE,
  DEMO_GO_QUEUE,
  DEMO_JVM_FAST_TIER_QUEUE,
  DEMO_JVM_QUEUE,
  DEMO_PERSISTENT_RETRY_DELAYS_MS,
  DEMO_PERSISTENT_RETRY_POLICIES,
  DEMO_PYTHON_QUEUE,
  DEMO_QUEUE,
  DEMO_RUST_FAST_TIER_QUEUE,
  DEMO_RUST_QUEUE,
  DEMO_RUBY_FAST_TIER_QUEUE,
  DEMO_RUBY_QUEUE,
  DEMO_RATE_LIMIT,
  DEMO_RATE_LIMIT_PER_KEY,
  DEMO_RATE_LIMIT_POLICY_NAMESPACE,
  DEMO_BUDGET_MAX_ACTIVE,
  DEMO_BUDGET_NAME,
  DEMO_BUDGET_NAMESPACE,
  DEMO_BUDGET_RATE,
  DEMO_RATE_LIMIT_QUEUE,
  DEMO_RATE_LIMIT_SEED_TASKS,
  DEMO_RATE_LIMIT_SEED_NAME,
  DEMO_RECOVERABLE_RETRY_POLICY,
  DEMO_SCHEDULE_NAMESPACE,
  DEMO_SEED_IDEMPOTENCY_KEY,
  DEMO_SEED_IDEMPOTENCY_SCOPE,
  DEMO_SHARED_QUEUE,
  DEMO_TRAFFIC_TIERS,
  DEMO_TIMING_HANDLER_MS,
  DEMO_TIMING_POLICY_TIMEOUT_MS,
  DEMO_TIMING_TIMEOUT_MS,
  DOTNET_WORKER_SCHEDULE_NAME,
  DURABLE_TIMER_TASK_TYPE,
  FAILURE_TASK_TYPE,
  HEARTBEAT_SCHEDULE_NAME,
  GO_WORKER_SCHEDULE_NAME,
  HISTORICAL_TASK_COUNT,
  FAST_TIER_SEED_NAME,
  HISTORICAL_SEED_NAME,
  HISTORICAL_WORKER_IDS,
  JVM_DOTNET_SEED_NAME,
  JVM_WORKER_SCHEDULE_NAME,
  LONG_RUNNING_TASK_TYPE,
  LANGUAGE_WORKER_TASK_TYPE,
  LONG_RUNNING_SCHEDULE_NAME,
  LONG_RUNNING_SEED_NAME,
  ORDER_TASK_TYPE,
  PYTHON_WORKER_SCHEDULE_NAME,
  RECURRING_TASK_TYPE,
  RUST_SEED_NAME,
  RUST_WORKER_SCHEDULE_NAME,
  RUBY_SEED_NAME,
  RUBY_WORKER_SCHEDULE_NAME,
  REPORT_EXPORT_BURST_TASK_TYPE,
  REPORT_EXPORT_TASK_TYPE,
  REPORT_TASK_TYPE,
  REPORT_SCHEDULE_NAME,
  REPRESENTATIVE_SEED_NAME,
  RETRY_TASK_TYPE,
  SHARED_WORKER_TASK_TYPE,
  TRAFFIC_BURST_TASK_TYPE,
  SHARED_WORKER_SCHEDULE_NAME,
  TASK_GROUP_DRIVER_TASK_TYPE,
  TASK_GROUP_SCHEDULE,
  TASK_GROUP_SCHEDULE_NAME,
  TASK_GROUP_SEED_NAME,
  DEMO_TASK_GROUP_SEED_NAMES,
  DEMO_TASK_GROUP_LANGUAGES,
  type DemoTaskGroupResult,
  TIMING_TASK_TYPE,
  TYPESCRIPT_WORKER_SCHEDULE_NAME,
} from "./constants.js";
import { demoTaskGroupCallbacks, demoTaskGroupMembers } from "./handlers.js";
import { orders } from "./schema.js";

export * from "./constants.js";

/**
 * The ceiling on demo tasks ready to run or running when a public operator admission arrives.
 *
 * The operator surface is unauthenticated, so admission is bounded by the work itself rather
 * than by the caller: once this many tasks compete for the demo's worker slots, admissions refuse
 * until the backlog drains. Scheduled, blocked, and terminal tasks do not count — only work the
 * fleet could claim right now.
 */
export const DEMO_OPERATOR_MAX_PENDING_TASKS = 50;

/** The advisory lock that orders task-creating operator admissions against the budget. */
export const DEMO_OPERATOR_WORK_BUDGET_LOCK = "workhorse-demo:operator-work-budget";

/**
 * Refuse operator-admitted work that would exceed the demo's pending-work budget, and return the
 * capacity left before it.
 *
 * Every RPC that creates tasks — `enqueueTest`, `redriveTask`, and `redriveDeadLetters` — checks
 * the same ceiling. Ready and active tasks count in both tiers, because a redrive lands in its
 * queue's current tier and the demo runs one queue per language on the fast tier. A fast-tier
 * retry waits as a ready row with a future `run_at`; it competes for no worker slot yet, so it is
 * excluded like the full tier's scheduled state.
 *
 * The caller's transaction holds a lock until it ends, so concurrent admissions take turns: each
 * counts the work the previous one committed instead of claiming the same free room. The count
 * compares `run_at` with `statement_timestamp()`, not `now()`: `now()` is fixed when the
 * transaction began, before the lock wait, so fast-tier work committed during that wait would look
 * delayed and escape the count.
 */
async function assertDemoOperatorWorkBudget(
  executor: Pick<DemoDatabase, "execute">,
  requested = 1,
): Promise<number> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${DEMO_OPERATOR_WORK_BUDGET_LOCK}))`,
  );
  const result = await executor.execute<{ pending: number }>(sql`
    SELECT (SELECT count(*)::integer
              FROM workhorse.task_runtime
             WHERE state IN ('ready', 'active'))
         + (SELECT count(*)::integer
              FROM workhorse.fast_task_runtime
             WHERE state = 'active'
                   OR (state = 'ready' AND run_at <= statement_timestamp())) AS pending
  `);
  const remaining = DEMO_OPERATOR_MAX_PENDING_TASKS - (result.rows[0]?.pending ?? 0);
  if (remaining < requested) {
    throw new ORPCError("TOO_MANY_REQUESTS", {
      message:
        "The demo is already running its limit of operator-admitted work; try again once the backlog drains",
    });
  }
  return remaining;
}

/**
 * An Admin whose bulk redrive admits no more tasks than the pending-work budget has left.
 *
 * A clipped page still returns its continuation cursor, so the caller can resume once the backlog
 * drains instead of losing its place.
 */
class BudgetedRedriveAdmin extends Admin {
  constructor(
    database: ConstructorParameters<typeof Admin>[0],
    private readonly capacity: number,
  ) {
    super(database);
  }

  override redriveMany(
    filter: Parameters<Admin["redriveMany"]>[0],
    audit: Parameters<Admin["redriveMany"]>[1],
    options: Parameters<Admin["redriveMany"]>[2] = {},
  ): ReturnType<Admin["redriveMany"]> {
    const limit = Math.min(options.limit ?? this.capacity, this.capacity);
    return super.redriveMany(filter, audit, { ...options, limit });
  }
}

/**
 * How long one statement inside an operator mutation may run before PostgreSQL cancels it.
 *
 * A mutation holds a pooled connection and one of the few operator mutation slots until its
 * transaction ends, even after its client has gone. Every statement the demo's mutations issue
 * finishes in milliseconds on a healthy database, so the bound only cuts off one stalled on a lock
 * or a strained database.
 */
export const DEMO_OPERATOR_STATEMENT_TIMEOUT_MS = 10_000;

type DemoTransaction = Parameters<Parameters<DemoDatabase["transaction"]>[0]>[0];

/** Run one operator mutation in a transaction whose every statement is bounded in time. */
export function runOperatorTransaction<T>(
  database: DemoDatabase,
  run: (transaction: DemoTransaction) => Promise<T>,
  statementTimeoutMs = DEMO_OPERATOR_STATEMENT_TIMEOUT_MS,
): Promise<T> {
  return database.transaction(async (transaction) => {
    await transaction.execute(
      sql`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`,
    );
    return run(transaction);
  });
}

/**
 * The path of the script that starts Google Analytics. It is a file, not an inline script, so the
 * policy does not have to allow inline script for it.
 */
export const DEMO_ANALYTICS_SCRIPT_PATH = "/demo-analytics.js";

const DEMO_ANALYTICS_SCRIPT = `window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());
gtag('config', 'G-9NC8FKZPVB');
`;

const GOOGLE_ANALYTICS_TAG = `<script async src="https://www.googletagmanager.com/gtag/js?id=G-9NC8FKZPVB"></script>
<script src="${DEMO_ANALYTICS_SCRIPT_PATH}"></script>`;

/**
 * Build the demo's Content-Security-Policy for one delivery mode.
 *
 * Only Vite's hot-reload client opens a WebSocket, and only development serves it. A deployment
 * that ships the packaged bundle therefore needs no `ws:` or `wss:` source, and carrying one
 * would let injected script reach any host over either scheme.
 *
 * `script-src` allows no inline script. A dashboard page gets the policy with the `nonce` of that
 * page, which allows the inline boot scripts that the dashboard host writes. Every other response
 * gets the policy without a nonce.
 */
export function demoContentSecurityPolicy(
  mode: "development" | "production" | "local",
  nonce?: string,
): string {
  const analytics =
    mode === "local" ? [] : ["https://*.google-analytics.com", "https://www.google-analytics.com"];
  const connect = ["'self'", ...(mode === "development" ? ["ws:", "wss:"] : []), ...analytics].join(
    " ",
  );
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    [
      "script-src 'self'",
      ...(nonce === undefined ? [] : [`'nonce-${nonce}'`]),
      ...(mode === "local" ? [] : ["https://www.googletagmanager.com"]),
    ].join(" "),
    "style-src 'self' 'unsafe-inline'",
    ["img-src 'self' data:", ...analytics].join(" "),
    "font-src 'self'",
    `connect-src ${connect}`,
  ].join("; ");
}

async function addGoogleAnalytics(response: Response): Promise<Response> {
  if (!response.headers.get("content-type")?.startsWith("text/html")) return response;

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const html = (await response.text()).replace("</head>", `${GOOGLE_ANALYTICS_TAG}\n</head>`);
  return new Response(html, { status: response.status, statusText: response.statusText, headers });
}

interface DemoIdempotency {
  key: string;
  scope: string;
  ttlMs: number;
}

export interface CreateDemoApplicationOptions {
  dashboard?: boolean;
  localRequestLinks?: string;
  /**
   * Serve the dashboard from source with hot reload instead of the packaged bundle.
   *
   * Supplied by the development entry point. The HTML still goes through the packaged host, so this
   * changes where modules come from, not how the page is assembled.
   */
  dev?: {
    readTemplate(): Promise<string>;
    transformHtml(url: string, html: string): Promise<string>;
  };
  /** Display-only deployment environment label shown in the dashboard header. */
  environment?: string;
  /** Workhorse source commit the image was built from, shown beside the version. */
  workhorseRevision?: string;
  operator?: DashboardOperator;
  scheduleController?: ScheduleController;
  queueController?: QueueController;
  taskController?: TaskController;
  workerController?: WorkerController;
  settingsController?: SettingsController;
  maintenanceIntervalMs?: number;
  /** Exact browser-visible origin when a TLS-terminating proxy fronts the demo. */
  publicOrigin?: string;
  /**
   * Protect the dashboard with the packaged single-administrator login instead of the demo's
   * default open access. Supplied by the entry point when the operator credentials are configured.
   */
  singleAdmin?: DashboardSingleAdminOptions;
  /**
   * Serve a second, read-only "staging" workspace from this database, next to the busy
   * "production" workspace, so the dashboard's workspace switcher is demonstrable. The entry
   * point supplies it only when a staging database is provisioned; without it the demo serves the
   * familiar single-workspace dashboard at the same URLs it always had.
   */
  stagingDatabase?: DemoDatabase;
  /** Display-only label of the production database host, shown in the workspace switcher. */
  databaseHost?: string;
  /** Display-only name of the production database, shown in the workspace switcher. */
  databaseName?: string;
  /** Display-only label of the staging database host, shown in the workspace switcher. */
  stagingDatabaseHost?: string;
  /** Display-only name of the staging database, shown in the workspace switcher. */
  stagingDatabaseName?: string;
}

interface AuditContext {
  actor: string;
  reason: string;
  requestId: string;
  occurredAt?: string;
}

interface CancellationAuditContext extends Omit<AuditContext, "reason"> {
  reason: string | null;
}

/**
 * The families the dashboard "Enqueue test task" menu offers: the showcase catalog and the task
 * group example. A task group is not a showcase family, because it has no task type of its own.
 */
type DemoMenuFeature = DemoFeatureFamily | "task-groups";

export interface DashboardOperator {
  mode: "read-only" | "writable";
  enqueueTest?: (
    kind:
      | "success"
      | "retry"
      | "durable"
      | "timer"
      | "failure"
      | "idempotent"
      | "long-running"
      | "redrive"
      | "feature",
    audit: AuditContext,
    scenario?: DurableDemoScenario,
    priority?: number,
    feature?: DemoMenuFeature,
  ) => Promise<{ taskId: string; outcome?: "accepted" | "replayed" }>;
}

export interface ScheduleController {
  setSchedulePaused?: (
    namespace: string,
    name: string,
    paused: boolean,
    audit: AuditContext,
  ) => Promise<{ paused: boolean }>;
}

interface QueueController {
  setQueuePaused?: (
    queueName: string,
    paused: boolean,
    audit: AuditContext,
  ) => Promise<{ paused: boolean }>;
  purgeQueue?: (queueName: string, audit: AuditContext) => Promise<{ deletedCount: number }>;
}

export interface SettingsController {
  overrideMaintenancePolicy(
    definition: Partial<MaintenancePolicyDefinition>,
    audit: AuditContext,
  ): Promise<void>;
  revertMaintenancePolicy(
    settings: readonly MaintenancePolicySetting[],
    audit: AuditContext,
  ): Promise<void>;
  overrideRetentionPolicy(
    definition: Partial<RetentionPolicyDefinition>,
    audit: AuditContext,
  ): Promise<void>;
  revertRetentionPolicy(
    settings: readonly RetentionPolicySetting[],
    audit: AuditContext,
  ): Promise<void>;
}

/**
 * Result of one audited operator cancellation, projected for the dashboard.
 *
 * `status` is reported exactly as PostgreSQL returned it so the drawer can tell an operator the
 * truth: a scheduled or ready task is already canceled when this resolves, while an active task
 * has only been asked to stop and continues until its handler observes the signal.
 */
interface DemoCancelTaskResult {
  status: CancelStatus;
  taskId: string;
  state: TaskState | null;
  currentAttempt: number | null;
  requestedAt: string | null;
  requestedBy: string | null;
  reason: string | null;
  finishedAt: string | null;
}

interface TaskController {
  runTaskNow?: (
    taskId: string,
    audit: AuditContext,
  ) => Promise<{
    status: "released" | "already_ready" | "not_scheduled" | "waiting" | "not_found";
    id: string;
    state: string | null;
    runAt: string | null;
  }>;
  cancelTask?: (taskId: string, audit: CancellationAuditContext) => Promise<DemoCancelTaskResult>;
}

interface WorkerController {
  setWorkerPaused?: (
    workerId: string,
    paused: boolean,
    audit: AuditContext,
  ) => Promise<{ paused: boolean }>;
}

export { createDemoDatabase } from "./database.js";
export type { DemoDatabase } from "./database.js";

interface HistoricalTask {
  id: string;
  queueName: string;
  taskType: string;
  payload: Json;
  tags: string[];
  maxAttempts: number;
  createdAt: Date;
  state: "succeeded" | "failed";
  currentAttempt: number;
  fenceToken: number;
  runAt: Date;
  result: Json | null;
  error: Json | null;
  finishedAt: Date;
  workerId: (typeof HISTORICAL_WORKER_IDS)[number];
  attempts: HistoricalAttempt[];
}

interface HistoricalAttempt {
  attempt: number;
  fenceToken: number;
  workerId: (typeof HISTORICAL_WORKER_IDS)[number];
  outcome: "succeeded" | "failed" | "retry";
  startedAt: Date;
  finishedAt: Date;
  error: Json | null;
}

function createHistoricalRandom() {
  let state = 0x5eed_cafe;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function historicalTimestamps(now: Date, random: () => number): Date[] {
  const timestamps: Date[] = [];
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);

  // A steady business-hours baseline makes every day visible without looking mechanically uniform.
  for (let dayOffset = 0; dayOffset < 7; dayOffset += 1) {
    for (let index = 0; index < 42; index += 1) {
      const businessHour = 8 + Math.floor(random() * 11);
      const timestamp = new Date(today);
      timestamp.setUTCDate(timestamp.getUTCDate() - dayOffset);
      timestamp.setUTCHours(businessHour, Math.floor(random() * 60), Math.floor(random() * 60), 0);
      if (timestamp < now && timestamp.getTime() >= now.getTime() - 7 * 24 * 60 * 60 * 1_000) {
        timestamps.push(timestamp);
      }
    }
  }

  // Two short campaign/order bursts provide recognisable spikes in the seven-day view.
  for (const [dayOffset, hour, count] of [
    [2, 14, 16],
    [5, 10, 12],
  ] as const) {
    for (let index = 0; index < count; index += 1) {
      const timestamp = new Date(today);
      timestamp.setUTCDate(timestamp.getUTCDate() - dayOffset);
      timestamp.setUTCHours(hour, Math.floor(random() * 25), Math.floor(random() * 60), 0);
      timestamps.push(timestamp);
    }
  }

  // Keep all shorter dashboard periods populated as well as the full historical window.
  const recentRanges = [
    { count: 8, minimumMinutesAgo: 1, maximumMinutesAgo: 14 },
    { count: 8, minimumMinutesAgo: 15, maximumMinutesAgo: 59 },
    { count: 12, minimumMinutesAgo: 60, maximumMinutesAgo: 6 * 60 - 1 },
    { count: 12, minimumMinutesAgo: 6 * 60, maximumMinutesAgo: 24 * 60 - 1 },
  ];
  for (const range of recentRanges) {
    for (let index = 0; index < range.count; index += 1) {
      const ageMinutes =
        range.minimumMinutesAgo + random() * (range.maximumMinutesAgo - range.minimumMinutesAgo);
      timestamps.push(new Date(now.getTime() - ageMinutes * 60 * 1_000));
    }
  }

  // Early UTC startup can leave today's business-hours baseline in the future. Fill to a stable size.
  while (timestamps.length < HISTORICAL_TASK_COUNT) {
    const ageMinutes = 24 * 60 + random() * 5.5 * 24 * 60;
    timestamps.push(new Date(now.getTime() - ageMinutes * 60 * 1_000));
  }
  return (
    timestamps
      .slice(0, HISTORICAL_TASK_COUNT)
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
      .sort((left, right) => left.getTime() - right.getTime())
  );
}

function buildHistoricalTasks(now = new Date()): HistoricalTask[] {
  const random = createHistoricalRandom();
  const taskChoices = [
    { queueName: "demo", taskType: RECURRING_TASK_TYPE },
    { queueName: "demo", taskType: REPORT_TASK_TYPE },
    { queueName: "orders", taskType: ORDER_TASK_TYPE },
    { queueName: "orders", taskType: "order.refund" },
    { queueName: "emails", taskType: "email.send" },
    { queueName: "emails", taskType: "email.digest" },
  ] as const;
  const errors = [
    { name: "SMTPError", message: "upstream mail provider returned 451", code: "SMTP_451" },
    { name: "PaymentGatewayError", message: "payment authorization timed out", code: "ETIMEDOUT" },
    {
      name: "ReportError",
      message: "analytics replica was temporarily unavailable",
      code: "DB_REPLICA",
    },
  ] as const;

  return historicalTimestamps(now, random).map((createdAt, index) => {
    const task = taskChoices[Math.floor(random() * taskChoices.length)]!;
    const retried = index % 17 === 0;
    const failed = index % 23 === 0;
    const currentAttempt = retried ? 2 : 1;
    const maxAttempts = failed ? currentAttempt : retried ? 3 : 1;
    const runAt = new Date(createdAt.getTime() + (200 + random() * 8_000));
    const durationMs =
      task.taskType === REPORT_TASK_TYPE
        ? 8_000 + random() * 38_000
        : task.queueName === "emails"
          ? 300 + random() * 4_500
          : 500 + random() * 12_000;
    const finishedAt = new Date(runAt.getTime() + durationMs + (retried ? 4_000 : 0));
    const workerId = HISTORICAL_WORKER_IDS[index % HISTORICAL_WORKER_IDS.length]!;
    const fenceToken = index * 10 + currentAttempt + 1;
    const taskError =
      errors[task.queueName === "emails" ? 0 : task.queueName === "orders" ? 1 : 2]!;
    const error = failed ? taskError : null;
    const customer = ["acme", "globex", "initech", "umbrella"][index % 4]!;
    const context: Json =
      task.queueName === "emails"
        ? {
            recipient: `${customer}.${index + 1}@example.com`,
            template: task.taskType === "email.digest" ? "weekly-activity" : "order-confirmation",
            campaign: `autumn-${customer}`,
          }
        : task.queueName === "orders"
          ? {
              orderId: `ORD-${String(index + 1).padStart(5, "0")}`,
              customer,
              amountCents: 1_500 + Math.floor(random() * 45_000),
              currency: "USD",
              ...(task.taskType === "order.refund"
                ? { reason: "returned-item" }
                : { items: 1 + (index % 5) }),
            }
          : {
              report: task.taskType === REPORT_TASK_TYPE ? "queue-health" : "dependency-health",
              region: ["us-east", "eu-west", "ap-south"][index % 3]!,
              customer,
            };
    const attempts: HistoricalAttempt[] = [];

    if (retried) {
      const retryStartedAt = new Date(runAt);
      const retryFinishedAt = new Date(retryStartedAt.getTime() + 400 + random() * 2_500);
      attempts.push({
        attempt: 1,
        fenceToken: index * 10 + 1,
        workerId: HISTORICAL_WORKER_IDS[(index + 1) % HISTORICAL_WORKER_IDS.length]!,
        outcome: "retry",
        startedAt: retryStartedAt,
        finishedAt: retryFinishedAt,
        error: taskError,
      });
    }

    const finalStartedAt = retried ? new Date(finishedAt.getTime() - durationMs) : new Date(runAt);
    attempts.push({
      attempt: currentAttempt,
      fenceToken,
      workerId,
      outcome: failed ? "failed" : "succeeded",
      startedAt: finalStartedAt,
      finishedAt,
      error,
    });

    return {
      id: randomUUID(),
      queueName: task.queueName,
      taskType: task.taskType,
      payload: {
        demoSeed: HISTORICAL_SEED_NAME,
        sequence: index + 1,
        ...context,
        source: task.queueName === "emails" ? "campaign" : "historical-demo",
      },
      tags:
        task.queueName === "emails"
          ? index % 2 === 0
            ? ["email", "transactional"]
            : ["email", "campaign"]
          : task.taskType === REPORT_TASK_TYPE
            ? ["reports", "weekly"]
            : task.queueName === "orders"
              ? ["billing"]
              : index % 5 === 0
                ? ["demo-test"]
                : [],
      maxAttempts,
      createdAt,
      state: failed ? "failed" : "succeeded",
      currentAttempt,
      fenceToken,
      runAt,
      result: failed
        ? null
        : {
            ok: true,
            durationMs: Math.round(durationMs),
            ...(task.queueName === "emails"
              ? { provider: "demo-mail", delivered: 1 }
              : task.queueName === "orders"
                ? { customer, action: task.taskType === "order.refund" ? "refunded" : "fulfilled" }
                : {
                    rowsProcessed: 100 + index * 13,
                    region: ["us-east", "eu-west", "ap-south"][index % 3]!,
                  }),
          },
      error,
      finishedAt,
      workerId,
      attempts,
    };
  });
}

function heartbeatSchedule(enabled = true) {
  return {
    name: HEARTBEAT_SCHEDULE_NAME,
    schedule: "* * * * *",
    catchupPolicy: "latest",
    enabled,
    task: {
      type: RECURRING_TASK_TYPE,
      queue: DEMO_QUEUE,
      payload: { source: "worker" },
    },
  } as const;
}

function languageWorkerSchedule(
  name: string,
  schedule: string,
  language: "typescript" | "python" | "go" | "rust" | "ruby" | "jvm" | "dotnet",
  queue: string,
  enabled = true,
) {
  return {
    name,
    schedule,
    enabled,
    task: {
      type: LANGUAGE_WORKER_TASK_TYPE,
      queue,
      payload: { language },
      maxAttempts: 1,
      tags: ["language-worker", language],
    },
  } as const;
}

function sharedWorkerSchedule(enabled = true) {
  return {
    name: SHARED_WORKER_SCHEDULE_NAME,
    schedule: "* * * * *",
    enabled,
    task: {
      type: SHARED_WORKER_TASK_TYPE,
      queue: DEMO_SHARED_QUEUE,
      payload: { source: "schedule" },
      tags: ["shared-worker"],
    },
  } as const;
}

function reportSchedule(enabled = true) {
  return {
    name: REPORT_SCHEDULE_NAME,
    schedule: "*/5 * * * *",
    enabled,
    task: {
      type: REPORT_TASK_TYPE,
      queue: DEMO_QUEUE,
      payload: { report: "queue-health", source: "schedule" },
    },
  } as const;
}

function longRunningSchedule(enabled = true) {
  return {
    name: LONG_RUNNING_SCHEDULE_NAME,
    schedule: "* * * * *",
    catchupPolicy: "latest",
    enabled,
    task: {
      type: LONG_RUNNING_TASK_TYPE,
      queue: DEMO_QUEUE,
      payload: { source: "schedule", label: "recurring-lightweight-maintenance" },
      maxAttempts: 1,
    },
  } as const;
}

function trafficSchedules() {
  return DEMO_TRAFFIC_TIERS.map(
    ({ name, schedule, tier, minSize, maxSize }) =>
      ({
        name,
        schedule,
        catchupPolicy: "latest",
        enabled: true,
        task: {
          type: TRAFFIC_BURST_TASK_TYPE,
          queue: DEMO_QUEUE,
          payload: { tier, minSize, maxSize },
          maxAttempts: 1,
          tags: ["traffic", tier],
        },
      }) as const,
  );
}

/**
 * The report export showcase: one steady export per customer every two minutes, and a noisy-tenant
 * burst twice an hour. The burst driver runs on `demo`, so it does not use the export queue's cap.
 */
function reportExportSchedules() {
  return [
    ...DEMO_REPORT_EXPORT_CUSTOMERS.map(
      ({ customer, scheduleName }) =>
        ({
          name: scheduleName,
          schedule: DEMO_REPORT_EXPORT_SCHEDULE,
          catchupPolicy: "latest",
          enabled: true,
          task: {
            type: REPORT_EXPORT_TASK_TYPE,
            queue: DEMO_REPORT_EXPORT_QUEUE,
            payload: { source: "schedule", customer },
            concurrencyKey: customer,
            maxAttempts: 1,
            tags: ["report-export", "concurrency-policy"],
          },
        }) as const,
    ),
    {
      name: DEMO_REPORT_EXPORT_BURST_SCHEDULE_NAME,
      schedule: DEMO_REPORT_EXPORT_BURST_SCHEDULE,
      catchupPolicy: "latest",
      enabled: true,
      task: {
        type: REPORT_EXPORT_BURST_TASK_TYPE,
        queue: DEMO_QUEUE,
        payload: { customer: DEMO_REPORT_EXPORT_NOISY_CUSTOMER },
        maxAttempts: 1,
        tags: ["report-export", "noisy-tenant"],
      },
    } as const,
  ];
}

function taskGroupSchedule() {
  return {
    name: TASK_GROUP_SCHEDULE_NAME,
    schedule: TASK_GROUP_SCHEDULE,
    catchupPolicy: "latest",
    enabled: true,
    task: {
      type: TASK_GROUP_DRIVER_TASK_TYPE,
      queue: DEMO_QUEUE,
      payload: {},
      maxAttempts: 1,
      tags: ["task-group"],
    },
  } as const;
}

function featureShowcaseSchedules(enabledByName: ReadonlyMap<string, boolean>) {
  return DEMO_FEATURE_SHOWCASE_FAMILIES.map((family) => ({
    name: family.scheduleName,
    schedule: family.schedule,
    enabled: enabledByName.get(family.scheduleName) ?? true,
    task: {
      type: family.taskType,
      queue: DEMO_QUEUE,
      payload: {
        source: DEMO_FEATURE_RECURRING_SOURCE,
        family: family.key,
        scenario: "rotating",
        behavior: "rotating",
        label: `${family.title} recurring showcase`,
        durationMs: null,
        waitMs: null,
        checkpointCount: null,
        waitMode: null,
        waitTimeoutMs: null,
        childCount: null,
        role: null,
        memberIndex: null,
        shouldFail: null,
        invoiceId: family.key === "payload-contracts" ? "INV-recurring" : null,
      } satisfies DemoFeaturePayload,
      maxAttempts: family.recurringMaxAttempts,
      retryPolicy: family.recurringRetryPolicy,
    },
  }));
}

async function migrateLegacyFeatureShowcaseTaskTypes(database: DemoDatabase): Promise<void> {
  const featureTaskTypeByFamilyJson = JSON.stringify(
    Object.fromEntries(
      DEMO_FEATURE_SHOWCASE_FAMILIES.map((family) => [family.key, family.taskType]),
    ),
  );
  await database.execute(sql`
    UPDATE workhorse.task AS task
       SET task_type = mapping.replacement_type
      FROM jsonb_each_text(${featureTaskTypeByFamilyJson}::jsonb)
        AS mapping(family, replacement_type)
     WHERE task.task_type = 'demo.feature-showcase'
       AND task.payload->>'source' IN (
         ${DEMO_FEATURE_SHOWCASE_SOURCE},
         ${DEMO_FEATURE_RECURRING_SOURCE}
       )
       AND task.payload->>'family' = mapping.family
  `);
}

const DEMO_SCHEMA_VERSION = 1;

/** Check the demo-owned tables without changing schema state in a long-running process. */
export async function assertDemoSchemaCompatible(database: DemoDatabase): Promise<void> {
  let version: number | undefined;
  try {
    const result = await database.execute<{ version: number }>(sql`
      SELECT version
        FROM public.workhorse_demo_schema_version
       WHERE singleton = true
    `);
    version = result.rows[0]?.version;
    await database.execute(sql`
      SELECT demo_order.id,
             demo_order.customer_email,
             demo_order.description,
             demo_order.status,
             demo_order.created_at,
             demo_order.processed_at,
             demo_seed.name,
             demo_seed.created_at,
             demo_audit.id,
             demo_audit.actor,
             demo_audit.reason,
             demo_audit.request_id,
             demo_audit.occurred_at,
             demo_audit.action,
             demo_audit.target,
             demo_audit.before,
             demo_audit.after,
             demo_audit.status
        FROM public.workhorse_demo_order AS demo_order
        CROSS JOIN public.workhorse_demo_seed AS demo_seed
        CROSS JOIN public.workhorse_demo_audit AS demo_audit
       WHERE false
    `);
  } catch (error) {
    throw new Error(
      isMissingDatabaseRelationError(error)
        ? "The demo schema is not installed. Run the demo schema preparation step before starting the application."
        : "Unable to verify demo schema compatibility because the database query failed.",
      { cause: error },
    );
  }
  if (version !== DEMO_SCHEMA_VERSION) {
    throw new Error(
      `Demo schema version ${String(version)} is incompatible with runtime version ${DEMO_SCHEMA_VERSION}`,
    );
  }
}

export async function installDemoSchema(database: DemoDatabase): Promise<void> {
  await database.execute(sql`
    CREATE TABLE IF NOT EXISTS public.workhorse_demo_order (
      id uuid PRIMARY KEY,
      customer_email text NOT NULL,
      description text NOT NULL,
      status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      processed_at timestamptz
    )
  `);
  await database.execute(sql`
    CREATE INDEX IF NOT EXISTS workhorse_demo_order_created_at_idx
    ON public.workhorse_demo_order (created_at DESC)
  `);
  await database.execute(sql`
    CREATE TABLE IF NOT EXISTS public.workhorse_demo_seed (
      name text PRIMARY KEY,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )
  `);
  await database.execute(sql`
    CREATE TABLE IF NOT EXISTS public.workhorse_demo_audit (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      actor text NOT NULL CHECK (actor <> ''),
      reason text CONSTRAINT workhorse_demo_audit_reason_check CHECK (
        reason IS NULL OR reason <> ''
      ),
      request_id text NOT NULL CHECK (request_id <> ''),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      action text NOT NULL CHECK (action <> ''),
      target text NOT NULL CHECK (target <> ''),
      before jsonb,
      after jsonb,
      status text NOT NULL CHECK (status IN ('succeeded', 'failed'))
    )
  `);
  // Cancellation can be intentionally reasonless. Other operator RPCs still require a reason at
  // their contract boundary, while this shared audit table permits null for cancellation rows.
  await database.execute(sql`
    ALTER TABLE public.workhorse_demo_audit
      ALTER COLUMN reason DROP NOT NULL,
      DROP CONSTRAINT IF EXISTS workhorse_demo_audit_reason_check,
      ADD CONSTRAINT workhorse_demo_audit_reason_check CHECK (reason IS NULL OR reason <> '')
  `);
  await database.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS workhorse_demo_audit_request_id_idx
    ON public.workhorse_demo_audit (request_id)
  `);
  await database.execute(sql`
    CREATE INDEX IF NOT EXISTS workhorse_demo_audit_occurred_at_idx
    ON public.workhorse_demo_audit (occurred_at, id)
  `);
  await migrateLegacyFeatureShowcaseTaskTypes(database);
  await database.execute(sql`
    CREATE TABLE IF NOT EXISTS public.workhorse_demo_schema_version (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      version integer NOT NULL
    )
  `);
  await database.execute(sql`
    INSERT INTO public.workhorse_demo_schema_version (singleton, version)
    VALUES (true, ${DEMO_SCHEMA_VERSION})
    ON CONFLICT (singleton) DO UPDATE SET version = EXCLUDED.version
  `);
}

export async function syncDemoSchedules(database: Pool, seedEnabled = true): Promise<void> {
  const queue = new Queue(database, DEMO_QUEUE);
  await syncBudgetExamples(queue);
  await queue.syncSchedules(DEMO_SCHEDULE_NAMESPACE, [
    budgetExampleSchedule,
    ...workflowSchedules(seedEnabled),
    heartbeatSchedule(true),
    languageWorkerSchedule(
      TYPESCRIPT_WORKER_SCHEDULE_NAME,
      "*/3 * * * *",
      "typescript",
      DEMO_QUEUE,
      true,
    ),
    languageWorkerSchedule(
      PYTHON_WORKER_SCHEDULE_NAME,
      "1-59/3 * * * *",
      "python",
      DEMO_PYTHON_QUEUE,
      true,
    ),
    languageWorkerSchedule(GO_WORKER_SCHEDULE_NAME, "2-59/3 * * * *", "go", DEMO_GO_QUEUE, true),
    languageWorkerSchedule(
      RUST_WORKER_SCHEDULE_NAME,
      "1-59/4 * * * *",
      "rust",
      DEMO_RUST_QUEUE,
      true,
    ),
    languageWorkerSchedule(
      RUBY_WORKER_SCHEDULE_NAME,
      "3-59/4 * * * *",
      "ruby",
      DEMO_RUBY_QUEUE,
      true,
    ),
    languageWorkerSchedule(JVM_WORKER_SCHEDULE_NAME, "*/4 * * * *", "jvm", DEMO_JVM_QUEUE, true),
    languageWorkerSchedule(
      DOTNET_WORKER_SCHEDULE_NAME,
      "2-59/4 * * * *",
      "dotnet",
      DEMO_DOTNET_QUEUE,
      true,
    ),
    sharedWorkerSchedule(true),
    reportSchedule(true),
    longRunningSchedule(true),
    ...featureShowcaseSchedules(new Map()),
    ...trafficSchedules(),
    taskGroupSchedule(),
    ...reportExportSchedules(),
  ]);
}

/**
 * Synchronize the fleet-wide policy of the report export showcase. The namespace owns no policy on
 * `demo`, so pruning removes the earlier `demo` policy and worker slots alone limit that queue.
 */
export async function syncDemoConcurrencyPolicies(database: Pool): Promise<void> {
  const queue = new Queue(database, DEMO_QUEUE);
  await queue.syncConcurrencyPolicies(DEMO_CONCURRENCY_POLICY_NAMESPACE, [
    {
      queue: DEMO_REPORT_EXPORT_QUEUE,
      maxActive: DEMO_CONCURRENCY_MAX_ACTIVE,
      maxActivePerKey: DEMO_CONCURRENCY_MAX_ACTIVE_PER_KEY,
    },
  ]);
}

/** Synchronize the token bucket shown by the dedicated partner API queue. */
export async function syncDemoRateLimitPolicies(database: Pool): Promise<void> {
  const queue = new Queue(database, DEMO_QUEUE);
  await queue.syncRateLimitPolicies(DEMO_RATE_LIMIT_POLICY_NAMESPACE, [
    {
      queue: DEMO_RATE_LIMIT_QUEUE,
      rate: DEMO_RATE_LIMIT,
      perKey: DEMO_RATE_LIMIT_PER_KEY,
    },
  ]);
}

/** Synchronize the named budget that the report export queue and the partner API queue share. */
export async function syncDemoBudgets(database: Pool): Promise<void> {
  const queue = new Queue(database, DEMO_QUEUE);
  await queue.syncBudgets(DEMO_BUDGET_NAMESPACE, [
    { name: DEMO_BUDGET_NAME, maxActive: DEMO_BUDGET_MAX_ACTIVE, rate: DEMO_BUDGET_RATE },
  ]);
}

function createReadOnlyOperator(): DashboardOperator {
  return { mode: "read-only" };
}

function demoTestTask(
  kind: Parameters<NonNullable<DashboardOperator["enqueueTest"]>>[0],
  scenarioInput?: DurableDemoScenario,
): {
  type: string;
  payload: Json;
  maxAttempts?: number;
  tags: string[];
  idempotency?: DemoIdempotency;
} {
  if (kind === "success") {
    return {
      type: RECURRING_TASK_TYPE,
      payload: { source: "operator" },
      tags: ["demo-test"],
    };
  }
  if (kind === "idempotent") {
    // A fixed key and a payload with no timestamp or random field keep every repeat of this menu
    // action byte-identical, so PostgreSQL returns the first task instead of accepting another.
    // The key is deliberately shared across operators — the dashboard reports the replay through
    // the response's `outcome`, which is what makes the reuse visible rather than a silent no-op.
    return {
      type: RECURRING_TASK_TYPE,
      payload: { source: "operator-idempotent" },
      tags: ["demo-test", "idempotent"],
      idempotency: {
        key: DEMO_OPERATOR_IDEMPOTENCY_KEY,
        scope: DEMO_OPERATOR_IDEMPOTENCY_SCOPE,
        ttlMs: DEMO_IDEMPOTENCY_TTL_MS,
      },
    };
  }
  if (kind === "retry") {
    return {
      type: RETRY_TASK_TYPE,
      payload: { label: "operator-retry", failUntilAttempt: 1 },
      maxAttempts: 3,
      tags: ["demo-test", "durable-checkpoint"],
    };
  }
  if (kind === "durable") {
    const scenario = scenarioInput ?? "order-fulfillment";
    return {
      type: DURABLE_DEMO_TASK_TYPE,
      payload: { scenario },
      maxAttempts: 2,
      tags: ["demo-test", "durable-checkpoint", scenario],
    };
  }
  if (kind === "timer") {
    return {
      type: DURABLE_TIMER_TASK_TYPE,
      payload: { source: "operator" },
      maxAttempts: 1,
      tags: ["demo-test", "durable-checkpoint", "durable-timer"],
    };
  }
  if (kind === "failure") {
    return {
      type: FAILURE_TASK_TYPE,
      payload: { label: "operator-failure" },
      maxAttempts: 1,
      tags: ["demo-test"],
    };
  }
  return {
    type: LONG_RUNNING_TASK_TYPE,
    payload: { label: "operator-long-running" },
    tags: ["demo-test"],
  };
}

/**
 * Redrive the newest unredriven demo dead letter on the operator's behalf.
 *
 * This is the only operator "enqueue" that creates its task through redrive lineage rather than a
 * fresh acceptance, so a visitor can trigger and then inspect a live redrive instead of only the
 * pre-seeded one.
 */
async function redriveLatestDeadLetter(
  database: DemoDatabase,
  audit: AuditContext,
): Promise<{ taskId: string }> {
  return runOperatorTransaction(database, async (transaction) => {
    await assertDemoOperatorWorkBudget(transaction);
    const workhorse = createDrizzleAdapter(transaction, {
      defaultQueue: DEMO_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    const deadLetters = await workhorse.admin.listDeadLetters({ queue: DEMO_QUEUE, limit: 50 });
    const candidate = deadLetters.items.find((deadLetter) => deadLetter.redriveCount === 0);
    if (!candidate) {
      throw new Error("No demo dead letter is awaiting redrive; enqueue a terminal failure first");
    }
    const result = await workhorse.admin.redrive(candidate.taskId, {
      actor: audit.actor,
      reason: audit.reason,
      requestId: audit.requestId,
    });
    if (!result.targetTaskId) {
      throw new Error(`Redrive of ${candidate.taskId} was refused: ${result.status}`);
    }
    await transaction.execute(sql`
      INSERT INTO public.workhorse_demo_audit
        (actor, reason, request_id, occurred_at, action, target, before, after, status)
      VALUES
        (${audit.actor}, ${audit.reason}, ${audit.requestId},
         ${audit.occurredAt ?? new Date().toISOString()}, 'redriveDeadLetter',
         ${`task:${candidate.taskId}`}, ${JSON.stringify({ state: "failed" })}::jsonb,
         ${JSON.stringify({ status: result.status, targetTaskId: result.targetTaskId })}::jsonb,
         'succeeded')
    `);
    return { taskId: result.targetTaskId };
  });
}

/**
 * Enqueue the one live example the dashboard menu declares for a showcase feature family.
 *
 * Every example runs through the ordinary worker path — nothing is claimed or failed on the
 * operator's behalf — so a repeat click always produces a fresh, inspectable demonstration. The
 * batch example enqueues its whole member group in one acceptance so the digest is visible from a
 * single click.
 */
async function enqueueFeatureMenuExample(
  queue: Queue,
  feature: DemoFeatureFamily | undefined,
  priority: number,
): Promise<{ taskId: string; outcome: "accepted" | "replayed"; record: unknown }> {
  if (feature === undefined) throw new Error("The feature demo kind requires a feature family");
  const family = demoFeatureShowcaseFamily(feature);
  const example = DEMO_FEATURE_MENU_EXAMPLES[feature];
  const payload = showcaseSeedPayload(family, example, DEMO_FEATURE_OPERATOR_SOURCE);
  const now = Date.now();
  const options: EnqueueOptions = {
    maxAttempts: example.maxAttempts,
    retryPolicy: example.retryPolicy,
    tags: example.tags,
    priority: example.priority ?? priority,
    ...(example.runAfterMs === undefined ? {} : { runAt: new Date(now + example.runAfterMs) }),
    ...(example.deadlineAfterMs === undefined
      ? {}
      : { deadline: new Date(now + example.deadlineAfterMs) }),
    ...(example.executionTimeoutMs === undefined
      ? {}
      : { executionTimeoutMs: example.executionTimeoutMs }),
  };
  const memberCount = example.seedCount ?? 1;
  const results =
    memberCount === 1
      ? [await queue.enqueueWithResult(family.taskType, payload, options)]
      : await queue.enqueueManyWithResults(
          Array.from({ length: memberCount }, (_, index) => ({
            type: family.taskType,
            payload: { ...payload, memberIndex: index + 1 },
            options,
          })),
        );
  const first = results[0]!;
  return {
    taskId: first.taskId,
    outcome: first.outcome === "replayed" ? ("replayed" as const) : ("accepted" as const),
    record: {
      taskId: first.taskId,
      family: feature,
      scenario: example.scenario,
      type: family.taskType,
      priority: example.priority ?? priority,
      memberCount,
    },
  };
}

/** The member tasks of the task group menu example: three that succeed and one that fails. */
const DEMO_TASK_GROUP_MEMBERS = [
  ["ingress-routing", DEMO_FEATURE_MENU_EXAMPLES["ingress-routing"]],
  ["ingress-routing", DEMO_FEATURE_MENU_EXAMPLES["ingress-routing"]],
  ["timing-controls", DEMO_FEATURE_MENU_EXAMPLES["timing-controls"]],
  ["dead-letters-redrive", DEMO_FEATURE_MENU_EXAMPLES["dead-letters-redrive"]],
] as const satisfies ReadonlyArray<readonly [DemoFeatureFamily, DemoFeatureExample]>;

/**
 * Create one sealed task group (ADR 0095) with four member tasks and all three callbacks.
 *
 * One member always fails, so the group finishes with the result `failed`: Workhorse enqueues the
 * `onFinish` and `onFailure` callbacks, and the `onSuccess` callback stays requested but not
 * enqueued. The task groups page then shows each callback state.
 */
async function enqueueTaskGroupExample(
  queue: Queue,
  priority: number,
): Promise<{ taskId: string; outcome: "accepted"; record: unknown }> {
  const request = (family: DemoFeatureFamily, example: DemoFeatureExample, label?: string) => ({
    type: demoFeatureShowcaseFamily(family).taskType,
    payload: {
      ...showcaseSeedPayload(
        demoFeatureShowcaseFamily(family),
        example,
        DEMO_FEATURE_OPERATOR_SOURCE,
      ),
      ...(label === undefined ? {} : { label }),
    },
    options: {
      maxAttempts: example.maxAttempts,
      tags: [...example.tags, "task-group"],
      priority,
    },
  });
  const callback = (label: string) =>
    request("ingress-routing", DEMO_FEATURE_MENU_EXAMPLES["ingress-routing"], label);
  const { group, tasks } = await queue.taskGroup(
    {
      onFinish: callback("Task group finished"),
      onSuccess: callback("Every member task of the group succeeded"),
      onFailure: callback("A member task of the group did not succeed"),
      name: "feature menu task group",
    },
    (builder) =>
      builder.add(DEMO_TASK_GROUP_MEMBERS.map(([family, example]) => request(family, example))),
  );
  return {
    taskId: tasks[0]!.taskId,
    outcome: "accepted",
    record: { groupId: group.id, memberTaskIds: tasks.map((task) => task.taskId), priority },
  };
}

async function enqueueOutcomeTestTask(
  queue: Queue,
  kind: Parameters<typeof demoTestTask>[0],
  scenario: DurableDemoScenario | undefined,
  priority: number,
): Promise<{ taskId: string; outcome: "accepted" | "replayed"; record: unknown }> {
  const definition = demoTestTask(kind, scenario);
  const result = await queue.enqueueWithResult(definition.type, definition.payload, {
    ...(definition.maxAttempts === undefined ? {} : { maxAttempts: definition.maxAttempts }),
    ...(definition.idempotency === undefined ? {} : { idempotency: definition.idempotency }),
    priority,
    tags: definition.tags,
  });
  const outcome = result.outcome === "replayed" ? ("replayed" as const) : ("accepted" as const);
  return {
    taskId: result.taskId,
    outcome,
    record: { taskId: result.taskId, ...definition, priority, outcome },
  };
}

export function createLocalOperator(database: DemoDatabase): DashboardOperator {
  return {
    mode: "writable",
    async enqueueTest(kind, audit, scenario, priority = 0, feature) {
      if (kind === "redrive") return redriveLatestDeadLetter(database, audit);
      const target = kind === "feature" ? `task:feature:${feature}` : `task:${kind}`;
      return runOperatorTransaction(database, async (transaction) => {
        // A batch feature example and the task group example accept several tasks at once, so
        // they need room for all of them.
        await assertDemoOperatorWorkBudget(
          transaction,
          kind !== "feature" || feature === undefined
            ? 1
            : feature === "task-groups"
              ? DEMO_TASK_GROUP_MEMBERS.length
              : (DEMO_FEATURE_MENU_EXAMPLES[feature].seedCount ?? 1),
        );
        const workhorse = createDrizzleAdapter(transaction, {
          defaultQueue: DEMO_QUEUE,
          queueOptions: DEMO_QUEUE_OPTIONS,
        });
        const { taskId, outcome, record } =
          kind !== "feature"
            ? await enqueueOutcomeTestTask(workhorse.queue, kind, scenario, priority)
            : feature === "task-groups"
              ? await enqueueTaskGroupExample(workhorse.queue, priority)
              : await enqueueFeatureMenuExample(workhorse.queue, feature, priority);
        await transaction.execute(sql`
          INSERT INTO public.workhorse_demo_audit
            (actor, reason, request_id, occurred_at, action, target, before, after, status)
          VALUES
            (${audit.actor}, ${audit.reason}, ${audit.requestId},
             ${audit.occurredAt ?? new Date().toISOString()}, 'enqueueTest', ${target},
             NULL, ${JSON.stringify(record)}::jsonb, 'succeeded')
        `);
        return { taskId, outcome };
      });
    },
  };
}

export function createLocalScheduleController(database: DemoDatabase): ScheduleController {
  return {
    async setSchedulePaused(namespace, name, paused, audit) {
      const rows = await runOperatorTransaction(database, async (transaction) => {
        const before = await transaction.execute<{ paused: boolean }>(sql`
          SELECT paused FROM workhorse.schedule_definition
           WHERE namespace = ${namespace} AND schedule_name = ${name}
           FOR UPDATE
        `);
        if (before.rows.length === 0) throw new Error(`Schedule ${namespace}/${name} not found`);
        const updated = await transaction.execute<{ paused: boolean }>(sql`
          SELECT workhorse.set_schedule_paused_v1(
            ${namespace}, ${name}, ${paused}, ${audit.actor}, ${audit.reason},
            ${audit.occurredAt ?? new Date().toISOString()}::timestamptz
          ) AS paused
        `);
        await transaction.execute(sql`
          INSERT INTO public.workhorse_demo_audit
            (actor, reason, request_id, occurred_at, action, target, before, after, status)
          VALUES
            (${audit.actor}, ${audit.reason}, ${audit.requestId},
             ${audit.occurredAt ?? new Date().toISOString()}, 'setSchedulePaused', ${`schedule:${namespace}:${name}`},
             ${JSON.stringify(before.rows[0])}::jsonb, ${JSON.stringify({ paused })}::jsonb, 'succeeded')
        `);
        return updated.rows;
      });
      return { paused: rows[0]!.paused };
    },
  };
}

function isoTimestamp(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function operatorAuditStatus(
  action: DashboardOperatorAction,
  result: unknown,
): "failed" | "succeeded" {
  const status =
    typeof result === "object" && result !== null && "status" in result ? result.status : undefined;
  if (action.kind === "runTaskNow" && (status === "not_found" || status === "waiting")) {
    return "failed";
  }
  if (action.kind === "cancelTask" && status === "not_found") return "failed";
  if (action.kind === "redriveTask" && (status === "not_found" || status === "not_failed")) {
    return "failed";
  }
  return "succeeded";
}

/**
 * Run a shared Admin- and Queue-backed controller action inside the demo's audit transaction.
 *
 * The shared factory owns the Queue calls and result projection. This runner owns only the demo's
 * before snapshot and audit row, preserving the atomic audit boundary without copying controller
 * behavior into the demo host.
 */
export function createLocalOperatorControllers(database: DemoDatabase) {
  return createDashboardOperatorControllers({
    run: (action, operation) =>
      runOperatorTransaction(database, async (transaction) => {
        const workhorse = createDrizzleAdapter(transaction, {
          defaultQueue: DEMO_QUEUE,
          queueOptions: DEMO_QUEUE_OPTIONS,
        });
        if (action.kind === "redriveDeadLetters" && action.dryRun) {
          return operation({ admin: new Admin(workhorse.database), queue: workhorse.queue });
        }
        // Redrives are the only controller actions that admit new tasks; the rest act on existing
        // ones, so they stay available while the budget is saturated (canceling even drains it).
        let capacity = DEMO_OPERATOR_MAX_PENDING_TASKS;
        if (action.kind === "redriveTask" || action.kind === "redriveDeadLetters") {
          capacity = await assertDemoOperatorWorkBudget(transaction);
        }
        let before: Json;
        let target: string;
        switch (action.kind) {
          case "setQueuePaused": {
            const rows = await transaction.execute<{ paused: boolean }>(sql`
              SELECT paused FROM workhorse.queue_control
               WHERE queue_name = ${action.queueName} FOR UPDATE
            `);
            before = { paused: rows.rows[0]?.paused ?? false };
            target = `queue:${action.queueName}`;
            break;
          }
          case "purgeQueue": {
            const rows = await transaction.execute<{ purgeable_tasks: number }>(sql`
              SELECT count(*)::integer AS purgeable_tasks
                FROM workhorse.task_runtime
               WHERE queue_name = ${action.queueName} AND state IN ('ready', 'scheduled')
            `);
            before = rows.rows[0] ?? { purgeable_tasks: 0 };
            target = `queue:${action.queueName}`;
            break;
          }
          case "setQueueTier":
          case "setQueueHistory": {
            // No row lock: set_queue_tier_v1 takes its tier lock before it writes this row, and a
            // row lock taken first could wait on a concurrent switch that waits on this row.
            const rows = await transaction.execute<{
              tier: string;
              record_attempts: boolean;
              record_claims: boolean;
            }>(sql`
              SELECT tier, record_attempts, record_claims FROM workhorse.queue_control
               WHERE queue_name = ${action.queueName}
            `);
            const row = rows.rows[0];
            before = {
              tier: row?.tier ?? "full",
              recordAttempts: row?.record_attempts ?? false,
              recordClaims: row?.record_claims ?? false,
            };
            target = `queue:${action.queueName}`;
            break;
          }
          case "runTaskNow": {
            const rows = await transaction.execute<{
              state: string | null;
              run_at: Date | string | null;
              wait_name: string | null;
            }>(sql`
              SELECT COALESCE(r.state, o.state) AS state,
                     COALESCE(r.run_at, o.run_at) AS run_at,
                     r.wait_name
                FROM workhorse.task j
                LEFT JOIN workhorse.task_runtime r ON r.task_id = j.id
                LEFT JOIN workhorse.task_outcome o ON o.task_id = j.id
               WHERE j.id = ${action.taskId}
            `);
            const row = rows.rows[0];
            before = {
              state: row?.state ?? null,
              runAt: isoTimestamp(row?.run_at ?? null),
              waitName: row?.wait_name ?? null,
            };
            target = `task:${action.taskId}`;
            break;
          }
          case "cancelTask": {
            const rows = await transaction.execute<{ state: string | null }>(sql`
              SELECT COALESCE(r.state, o.state) AS state
                FROM workhorse.task j
                LEFT JOIN workhorse.task_runtime r ON r.task_id = j.id
                LEFT JOIN workhorse.task_outcome o ON o.task_id = j.id
               WHERE j.id = ${action.taskId}
            `);
            before = { state: rows.rows[0]?.state ?? null };
            target = `task:${action.taskId}`;
            break;
          }
          case "signalTask":
          case "completeHumanWait": {
            const rows = await transaction.execute<{ state: string | null }>(sql`
              SELECT COALESCE(r.state, o.state) AS state
                FROM workhorse.task j
                LEFT JOIN workhorse.task_runtime r ON r.task_id = j.id
                LEFT JOIN workhorse.task_outcome o ON o.task_id = j.id
               WHERE j.id = ${action.taskId}
            `);
            before = { state: rows.rows[0]?.state ?? null, name: action.name };
            target = `task:${action.taskId}`;
            break;
          }
          case "redriveTask": {
            const rows = await transaction.execute<{ state: string | null }>(sql`
              SELECT COALESCE(r.state, o.state) AS state
                FROM workhorse.task j
                LEFT JOIN workhorse.task_runtime r ON r.task_id = j.id
                LEFT JOIN workhorse.task_outcome o ON o.task_id = j.id
               WHERE j.id = ${action.taskId}
            `);
            before = { state: rows.rows[0]?.state ?? null };
            target = `task:${action.taskId}`;
            break;
          }
          case "redriveDeadLetters": {
            const { queue, taskType, tags } = action.filter;
            // Drizzle expands a bare array into a parenthesized list, which is invalid SQL when
            // the filter selects no tags; an ARRAY constructor stays well-formed when empty.
            const selectedTags = textArrayValue(tags);
            const rows = await transaction.execute<{ dead_letters: number }>(sql`
              SELECT count(*)::integer AS dead_letters
                FROM (SELECT task_id FROM workhorse.task_outcome WHERE state = 'failed'
                      UNION ALL
                      SELECT task_id FROM workhorse.fast_task_outcome WHERE state = 'failed') o
                JOIN workhorse.task j ON j.id = o.task_id
               WHERE (${queue}::text IS NULL OR j.queue_name = ${queue})
                 AND (${taskType}::text IS NULL OR j.task_type = ${taskType})
                 AND (cardinality(${selectedTags}) = 0 OR j.tags @> ${selectedTags})
            `);
            // The whole selection, not the page: the audit row then shows how much of the backlog
            // this bounded request could reach, and how far the budget clipped it.
            before = {
              deadLetters: rows.rows[0]?.dead_letters ?? 0,
              limit: action.limit,
              admittedLimit: Math.min(action.limit, capacity),
              continued: action.cursor !== null,
            };
            target = `dead-letters:${queue ?? "*"}/${taskType ?? "*"}`;
            break;
          }
          case "cancelTaskGroup": {
            // The task_group row keeps its counts at 0 until the group finishes (ADR 0096), so
            // the live total comes from the snapshot.
            const rows = await transaction.execute<{ state: string; total: number }>(sql`
              SELECT state, total FROM workhorse.get_task_group_v1(${action.groupId}::uuid)
            `);
            const row = rows.rows[0];
            before = { state: row?.state ?? null, total: row?.total ?? null };
            target = `task-group:${action.groupId}`;
            break;
          }
          case "setWorkerPaused": {
            const rows = await transaction.execute<{ paused: boolean }>(sql`
              SELECT paused FROM workhorse.worker_registry
               WHERE worker_id = ${action.workerId} FOR UPDATE
            `);
            before = { paused: rows.rows[0]?.paused ?? false };
            target = `worker:${action.workerId}`;
            break;
          }
        }
        const result = await operation({
          admin: new BudgetedRedriveAdmin(workhorse.database, capacity),
          queue: workhorse.queue,
        });
        const status = operatorAuditStatus(action, result);
        const audit = action.audit;
        await transaction.execute(sql`
          INSERT INTO public.workhorse_demo_audit
            (actor, reason, request_id, occurred_at, action, target, before, after, status)
          VALUES
            (${audit.actor}, ${audit.reason}, ${audit.requestId},
             ${audit.occurredAt ?? new Date().toISOString()}, ${action.kind},
             ${target}, ${JSON.stringify(before)}::jsonb,
             ${JSON.stringify(result)}::jsonb, ${status})
        `);
        return result;
      }),
  });
}

function createLocalSettingsController(database: DemoDatabase): SettingsController {
  async function mutate(
    action: string,
    target: string,
    audit: AuditContext,
    change: (queue: Queue) => Promise<unknown>,
  ): Promise<void> {
    await runOperatorTransaction(database, async (transaction) => {
      const workhorse = createDrizzleAdapter(transaction, {
        defaultQueue: DEMO_QUEUE,
        queueOptions: DEMO_QUEUE_OPTIONS,
      });
      const before = {
        maintenance: await workhorse.queue.getMaintenancePolicy(),
        retention: await workhorse.queue.getRetentionPolicy(),
      };
      await change(workhorse.queue);
      const after = {
        maintenance: await workhorse.queue.getMaintenancePolicy(),
        retention: await workhorse.queue.getRetentionPolicy(),
      };
      await transaction.execute(sql`
        INSERT INTO public.workhorse_demo_audit
          (actor, reason, request_id, occurred_at, action, target, before, after, status)
        VALUES
          (${audit.actor}, ${audit.reason}, ${audit.requestId},
           ${audit.occurredAt ?? new Date().toISOString()}, ${action}, ${target},
           ${JSON.stringify(before)}::jsonb, ${JSON.stringify(after)}::jsonb, 'succeeded')
      `);
    });
  }
  // Each change gives its audit to the Queue, which stores it for each changed setting. Thus the
  // Settings page shows who made the change and why.
  return {
    overrideMaintenancePolicy: (definition, audit) =>
      mutate("overrideMaintenancePolicy", "maintenance-policy", audit, (queue) =>
        queue.overrideMaintenancePolicy(definition, { audit }),
      ),
    revertMaintenancePolicy: (settings, audit) =>
      mutate("revertMaintenancePolicy", "maintenance-policy", audit, (queue) =>
        queue.revertMaintenancePolicy(settings, { audit }),
      ),
    overrideRetentionPolicy: (definition, audit) =>
      mutate("overrideRetentionPolicy", "retention-policy", audit, (queue) =>
        queue.overrideRetentionPolicy(definition, { audit }),
      ),
    revertRetentionPolicy: (settings, audit) =>
      mutate("revertRetentionPolicy", "retention-policy", audit, (queue) =>
        queue.revertRetentionPolicy(settings, { audit }),
      ),
  };
}

export function createDemoApplication(
  database: DemoDatabase,
  options: CreateDemoApplicationOptions = {},
) {
  const maintenanceIntervalMs = options.maintenanceIntervalMs ?? DEMO_MAINTENANCE_INTERVAL_MS;
  const environment = options.environment ?? "development";
  const publicOrigin = options.publicOrigin
    ? normalizeDashboardPublicOrigin(options.publicOrigin)
    : undefined;
  // The development entry point is the only caller that supplies `dev`, and it is the only mode
  // that serves Vite's hot-reload WebSocket, so it alone widens `connect-src`.
  const contentSecurityPolicyMode = options.localRequestLinks
    ? "local"
    : options.dev
      ? "development"
      : "production";
  const contentSecurityPolicy = demoContentSecurityPolicy(contentSecurityPolicyMode);
  const localControllers = createLocalOperatorControllers(database);
  // Worker pause state is durable and fleet-wide; it survives restarts and reaches remote workers.
  const workerController = options.workerController ?? localControllers.workerController;
  // Cancellation is offered only where the rest of the mutating operator surface is. A read-only
  // deployment keeps exactly the dashboard it had, with no cancel action anywhere.
  const taskController =
    options.taskController ??
    (options.operator?.mode === "writable" ? localControllers.taskController : undefined);
  const settingsController =
    options.settingsController ??
    (options.operator?.mode === "writable" ? createLocalSettingsController(database) : undefined);
  const adapter = createDrizzleAdapter(database, {
    defaultQueue: DEMO_QUEUE,
    queueOptions: DEMO_QUEUE_OPTIONS,
  });
  // The Node adapter passes its request object as bindings; `app.request` in tests passes none.
  const app = new Hono<{ Bindings: Partial<HttpBindings | Http2Bindings> }>();

  app.use("*", async (context, next) => {
    await next();
    // A dashboard page already carries the policy with the nonce of that page.
    if (!context.res.headers.has("Content-Security-Policy")) {
      context.res.headers.set("Content-Security-Policy", contentSecurityPolicy);
    }
    context.res.headers.set("X-Content-Type-Options", "nosniff");
    context.res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    context.res.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  });

  app.get("/robots.txt", (context) => context.text("User-agent: *\nDisallow: /\n"));

  // Kamal keeps the previous container on traffic until this process has prepared its schema and
  // opened the HTTP listener. Keep the probe outside dashboard authentication and database reads.
  app.get("/up", (context) => context.json({ status: "ok" }));

  if (options.localRequestLinks) {
    const source = options.localRequestLinks;
    app.get("/demo-links.js", (context) =>
      context.body(source, 200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      }),
    );
  } else {
    app.get(DEMO_ANALYTICS_SCRIPT_PATH, (context) =>
      context.body(DEMO_ANALYTICS_SCRIPT, 200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      }),
    );
  }

  if (options.dashboard !== false) {
    const production = {
      database: adapter.database,
      environment,
      operator: options.operator ?? createReadOnlyOperator(),
      scheduleController: options.scheduleController,
      queueController: options.queueController,
      taskController,
      workerController,
      settingsController,
    };
    const stagingAdapter = options.stagingDatabase
      ? createDrizzleAdapter(options.stagingDatabase, {
          defaultQueue: DEMO_QUEUE,
          queueOptions: DEMO_QUEUE_OPTIONS,
        })
      : undefined;
    const dashboard = createDashboardHost({
      path: "/",
      // Open access is the local default; configured credentials switch the host to the packaged
      // single-administrator login so the authentication flow itself is demonstrable.
      ...(options.singleAdmin ? { singleAdmin: options.singleAdmin } : { authorize: () => true }),
      ...(stagingAdapter
        ? {
            workspaces: {
              production: {
                ...production,
                ...(options.databaseHost ? { databaseHost: options.databaseHost } : {}),
                ...(options.databaseName ? { databaseName: options.databaseName } : {}),
              },
              // Staging stays read-only with no controllers: the switcher should show a visibly
              // different workspace, and a quiet seeded database is the demonstration.
              staging: {
                database: stagingAdapter.database,
                environment: "staging",
                operator: createReadOnlyOperator(),
                ...(options.stagingDatabaseHost
                  ? { databaseHost: options.stagingDatabaseHost }
                  : {}),
                ...(options.stagingDatabaseName
                  ? { databaseName: options.stagingDatabaseName }
                  : {}),
              },
            },
            defaultWorkspace: "production",
          }
        : production),
      maintenanceLoops: { tickIntervalMs: maintenanceIntervalMs },
      projectDurability: durableDemoPlanForTask,
      // Visitors can intentionally fail tasks, so task details must not reveal container paths.
      redactErrorStacks: true,
      auditActor: "local-demo",
      browserModules: options.localRequestLinks ? ["/demo-links.js"] : [],
      contentSecurityPolicy: ({ nonce }) =>
        demoContentSecurityPolicy(contentSecurityPolicyMode, nonce),
      dev: options.dev,
      ...(options.workhorseRevision ? { workhorseRevision: options.workhorseRevision } : {}),
    });
    app.all("*", async (context) => {
      const request = context.req.raw;
      const incoming = context.env?.incoming;
      const rawTarget = incoming?.url;
      if (rawTarget && (rawTarget.startsWith("//") || rawTarget.startsWith("/\\"))) {
        return new Response("Bad Request", { status: 400 });
      }
      const resolvedUrl = demoDashboardRequestUrl(request.url, publicOrigin);
      if (!resolvedUrl) {
        return new Response("Bad Request", { status: 400 });
      }
      const dashboardRequest = publicOrigin ? new Request(resolvedUrl, request) : request;
      // The login throttle counts failures by the client the deployment proxy appended, the same
      // address the operator rate limit uses, so a visitor cannot choose or share another's window.
      const response = await dashboard.handle(
        dashboardRequest,
        incoming ? { clientAddress: demoClientAddress(incoming) } : undefined,
      );
      if (!response) return context.notFound();
      return options.localRequestLinks ? response : addGoogleAnalytics(response);
    });
  }

  return { app, queue: adapter.queue, workerController };
}

function jsonbValue(value: Json | null) {
  return value === null ? sql`NULL` : sql`${JSON.stringify(value)}::jsonb`;
}

function textArrayValue(values: readonly string[]) {
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
}

/**
 * Each lock request of the historical seed waits at most this long. Partition creation locks the
 * attempt_history parent and then the task_event parent. A worker tick holds task_event and then
 * asks for attempt_history, so an unbounded wait can deadlock with it (SM-1879). The limit is
 * shorter than deadlock_timeout, so the seed stops its wait before the deadlock check runs. This
 * is the limit that prepare_history_partitions_v1 sets for the same locks.
 */
const HISTORICAL_SEED_LOCK_TIMEOUT = "250ms";
const HISTORICAL_SEED_ATTEMPTS = 40;
const HISTORICAL_SEED_RETRY_DELAY_MS = 250;
/** lock_not_available and deadlock_detected roll the seed back, so the seed can run again. */
const HISTORICAL_SEED_RETRY_CODES = new Set(["55P03", "40P01"]);

function postgresErrorCode(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

async function seedHistoricalDemoData(database: DemoDatabase): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await seedHistoricalDemoDataOnce(database);
    } catch (error) {
      const code = postgresErrorCode(error);
      if (
        attempt >= HISTORICAL_SEED_ATTEMPTS ||
        code === undefined ||
        !HISTORICAL_SEED_RETRY_CODES.has(code)
      ) {
        throw error;
      }
      await delay(HISTORICAL_SEED_RETRY_DELAY_MS);
    }
  }
}

async function seedHistoricalDemoDataOnce(database: DemoDatabase): Promise<number> {
  return database.transaction(async (transaction) => {
    await transaction.execute(
      sql`SELECT set_config('lock_timeout', ${HISTORICAL_SEED_LOCK_TIMEOUT}, true)`,
    );
    // Prepare every UTC day touched by the seven-day seed window so session-local current_date
    // cannot leave the previous UTC day in the default partition near midnight.
    await transaction.execute(sql`
      SELECT workhorse.create_history_day_v1(
               ((clock_timestamp() AT TIME ZONE 'UTC')::date - day_offset)::date
             )
        FROM generate_series(0, 7) AS days(day_offset)
    `);
    const marker = await transaction.execute<{ name: string }>(sql`
      INSERT INTO public.workhorse_demo_seed (name)
      VALUES (${HISTORICAL_SEED_NAME})
      ON CONFLICT (name) DO NOTHING
      RETURNING name
    `);
    if (marker.rows.length === 0) return 0;

    const tasks = buildHistoricalTasks();
    await transaction.execute(sql`
      INSERT INTO workhorse.task
        (id, queue_name, task_type, payload, tags, max_attempts, created_at)
      VALUES ${sql.join(
        tasks.map(
          (task) => sql`(
            ${task.id}, ${task.queueName}, ${task.taskType}, ${JSON.stringify(task.payload)}::jsonb,
            ${textArrayValue(task.tags)},
            ${task.maxAttempts}, ${task.createdAt}
          )`,
        ),
        sql`, `,
      )}
    `);
    await transaction.execute(sql`
      INSERT INTO workhorse.task_outcome
        (task_id, state, current_attempt, fence_token, run_at, result, error, finished_at, updated_at)
      VALUES ${sql.join(
        tasks.map(
          (task) => sql`(
            ${task.id}, ${task.state}, ${task.currentAttempt}, ${task.fenceToken}, ${task.runAt},
            ${jsonbValue(task.result)}, ${jsonbValue(task.error)}, ${task.finishedAt}, ${task.finishedAt}
          )`,
        ),
        sql`, `,
      )}
    `);
    await transaction.execute(sql`
      INSERT INTO workhorse.attempt_history
        (task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at,
         finished_at, error, occurred_at)
      VALUES ${sql.join(
        tasks.flatMap((task) =>
          task.attempts.map(
            (attempt) => sql`(
              ${task.id}, ${attempt.attempt}, ${attempt.fenceToken}, ${attempt.workerId},
              ${attempt.outcome}, ${attempt.startedAt}, ${attempt.startedAt}, ${attempt.finishedAt},
              ${jsonbValue(attempt.error)}, ${attempt.finishedAt}
            )`,
          ),
        ),
        sql`, `,
      )}
    `);
    return tasks.length;
  });
}

async function seedLongRunningDemoData(database: DemoDatabase): Promise<string[]> {
  return database.transaction(async (transaction) => {
    const marker = await transaction.execute<{ name: string }>(sql`
      INSERT INTO public.workhorse_demo_seed (name)
      VALUES (${LONG_RUNNING_SEED_NAME})
      ON CONFLICT (name) DO NOTHING
      RETURNING name
    `);
    if (marker.rows.length === 0) return [];

    const workhorse = createDrizzleAdapter(transaction, {
      defaultQueue: DEMO_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    const taskIds: string[] = [];
    const runAt = new Date(Date.now() + DEMO_LONG_RUNNING_SEED_DELAY_MS);
    for (const task of DEMO_LONG_RUNNING_SEED_TASKS) {
      taskIds.push(
        await workhorse.queue.enqueue(
          LONG_RUNNING_TASK_TYPE,
          { source: "long-running-seed", label: task.label },
          {
            queue: DEMO_REPORT_EXPORT_QUEUE,
            concurrencyKey: task.concurrencyKey,
            budget: DEMO_BUDGET_NAME,
            maxAttempts: 1,
            runAt,
            tags: ["demo-test", "long-running", "low-resource", "concurrency-policy"],
          },
        ),
      );
    }
    return taskIds;
  });
}

async function seedRateLimitDemoData(database: DemoDatabase): Promise<string[]> {
  return database.transaction(async (transaction) => {
    const workhorse = createDrizzleAdapter(transaction, {
      defaultQueue: DEMO_RATE_LIMIT_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    await workhorse.queue.syncRateLimitPolicies(DEMO_RATE_LIMIT_POLICY_NAMESPACE, [
      {
        queue: DEMO_RATE_LIMIT_QUEUE,
        rate: DEMO_RATE_LIMIT,
        perKey: DEMO_RATE_LIMIT_PER_KEY,
      },
    ]);
    const marker = await transaction.execute<{ name: string }>(sql`
      INSERT INTO public.workhorse_demo_seed (name)
      VALUES (${DEMO_RATE_LIMIT_SEED_NAME})
      ON CONFLICT (name) DO NOTHING
      RETURNING name
    `);
    if (marker.rows.length === 0) return [];

    const taskIds: string[] = [];
    for (const task of DEMO_RATE_LIMIT_SEED_TASKS) {
      taskIds.push(
        await workhorse.queue.enqueue(
          RECURRING_TASK_TYPE,
          { source: "rate-limit-seed", label: task.label },
          {
            concurrencyKey: task.concurrencyKey,
            budget: DEMO_BUDGET_NAME,
            maxAttempts: 1,
            tags: ["demo-test", "rate-limit", "partner-api"],
          },
        ),
      );
    }

    // Consume the initial burst through the public claim path. Two customers start immediately;
    // the remaining tasks stay ready so the queue page visibly explains why they are throttled.
    for (const workerId of ["rate-limit-seed-a", "rate-limit-seed-b"]) {
      const claimed = await workhorse.queue.claim(workerId, { queue: DEMO_RATE_LIMIT_QUEUE });
      if (!claimed) throw new Error("Expected the demo rate-limit burst to admit two tasks");
      await workhorse.queue.complete(claimed, workerId, { seeded: true });
    }
    return taskIds;
  });
}

/**
 * The languages whose workers joined the demo after `FAST_TIER_SEED_NAME` had run, in the order
 * they joined. Each step has its own seed marker, so a database that ran every earlier step runs
 * only the new one. The JVM and .NET workers joined together, so one step covers both.
 */
const LATE_LANGUAGE_SEEDS = [
  {
    seedName: RUST_SEED_NAME,
    languages: [{ label: "Rust", queue: DEMO_RUST_QUEUE, fastTier: DEMO_RUST_FAST_TIER_QUEUE }],
  },
  {
    seedName: RUBY_SEED_NAME,
    languages: [{ label: "Ruby", queue: DEMO_RUBY_QUEUE, fastTier: DEMO_RUBY_FAST_TIER_QUEUE }],
  },
  {
    seedName: JVM_DOTNET_SEED_NAME,
    languages: [
      { label: "JVM", queue: DEMO_JVM_QUEUE, fastTier: DEMO_JVM_FAST_TIER_QUEUE },
      { label: ".NET", queue: DEMO_DOTNET_QUEUE, fastTier: DEMO_DOTNET_FAST_TIER_QUEUE },
    ],
  },
] as const;

type FastTierEntry =
  | (typeof DEMO_FAST_TIER_QUEUES)[number]
  | (typeof LATE_LANGUAGE_SEEDS)[number]["languages"][number]["fastTier"];

function fastTierSchedule(entry: FastTierEntry) {
  const schedule = languageWorkerSchedule(
    entry.scheduleName,
    entry.schedule,
    entry.language,
    entry.queue,
  );
  return { ...schedule, task: { ...schedule.task, tags: [...schedule.task.tags, "fast-tier"] } };
}

/** The seeded batch for one fast-tier queue: a plain, a priority, a delayed, and a guarded task. */
function fastTierTaskOptions(entry: FastTierEntry, now: number): EnqueueOptions[] {
  const tags = ["demo-test", "language-worker", entry.language, "fast-tier"];
  return [
    { queue: entry.queue, maxAttempts: 1, tags },
    { queue: entry.queue, maxAttempts: 1, priority: 10, tags: [...tags, "priority"] },
    {
      queue: entry.queue,
      maxAttempts: 1,
      runAt: new Date(now + 60_000),
      tags: [...tags, "delayed"],
    },
    {
      queue: entry.queue,
      maxAttempts: 3,
      retryPolicy: { type: "fixed", delayMs: 1_000 },
      deadline: new Date(now + 60 * 60_000),
      executionTimeoutMs: 30_000,
      idempotency: {
        key: `fast-tier-${entry.language}`,
        scope: "workhorse-demo:fast-tier",
        ttlMs: DEMO_IDEMPOTENCY_TTL_MS,
      },
      tags: [...tags, "idempotency", "deadline"],
    },
  ];
}

/**
 * Put one queue per demo language on the fast tier, then give each one a seeded batch and a
 * schedule. Workhorse changes a tier only while the queue holds no live task, so the step sets
 * every tier before it enqueues or schedules anything.
 */
async function seedFastTierDemoData(database: DemoDatabase): Promise<string[]> {
  return database.transaction(async (transaction) => {
    const marker = await transaction.execute<{ name: string }>(sql`
      INSERT INTO public.workhorse_demo_seed (name)
      VALUES (${FAST_TIER_SEED_NAME})
      ON CONFLICT (name) DO NOTHING
      RETURNING name
    `);
    if (marker.rows.length === 0) return [];

    const workhorse = createDrizzleAdapter(transaction, {
      defaultQueue: DEMO_FAST_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    for (const entry of DEMO_FAST_TIER_QUEUES) {
      await workhorse.admin.setQueueTier(entry.queue, "fast", {
        actor: "workhorse-demo-seed",
        reason: "Show the fast tier on the demo dashboard",
        requestId: `${FAST_TIER_SEED_NAME}:${entry.queue}`,
      });
      await workhorse.admin.setQueueHistory(entry.queue, entry.history);
    }

    const taskIds: string[] = [];
    const now = Date.now();
    for (const entry of DEMO_FAST_TIER_QUEUES) {
      for (const options of fastTierTaskOptions(entry, now)) {
        taskIds.push(
          await workhorse.queue.enqueue(
            LANGUAGE_WORKER_TASK_TYPE,
            { language: entry.language },
            options,
          ),
        );
      }
    }

    await workhorse.queue.syncSchedules(
      DEMO_FAST_TIER_SCHEDULE_NAMESPACE,
      DEMO_FAST_TIER_QUEUES.map(fastTierSchedule),
    );
    return taskIds;
  });
}

/**
 * Bring one late step's language queues into a demo that already ran every earlier step. The step
 * moves each language's fast-tier queue to the fast tier before it enqueues anything there. It then
 * replaces the fast-tier schedule namespace, because a sync removes any schedule it does not name.
 * The sync names every language up to this step and no later one: a later language's schedule could
 * fire into its queue before that language's step moves the queue to the fast tier.
 */
async function seedLateLanguageDemoData(database: DemoDatabase, index: number): Promise<string[]> {
  const step = LATE_LANGUAGE_SEEDS[index]!;
  return database.transaction(async (transaction) => {
    const marker = await transaction.execute<{ name: string }>(sql`
      INSERT INTO public.workhorse_demo_seed (name)
      VALUES (${step.seedName})
      ON CONFLICT (name) DO NOTHING
      RETURNING name
    `);
    if (marker.rows.length === 0) return [];

    // Every enqueue below names its queue, so the default queue only has to be a queue of the step.
    const workhorse = createDrizzleAdapter(transaction, {
      defaultQueue: step.languages[0].queue,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    for (const { label, fastTier: entry } of step.languages) {
      await workhorse.admin.setQueueTier(entry.queue, "fast", {
        actor: "workhorse-demo-seed",
        reason: `Show the ${label} worker on the fast tier of the demo dashboard`,
        requestId: `${step.seedName}:${entry.queue}`,
      });
      await workhorse.admin.setQueueHistory(entry.queue, entry.history);
    }

    const taskIds: string[] = [];
    const now = Date.now();
    for (const { queue, fastTier: entry } of step.languages) {
      const payload = { language: entry.language };
      taskIds.push(
        await workhorse.queue.enqueue(LANGUAGE_WORKER_TASK_TYPE, payload, {
          queue,
          maxAttempts: 1,
          tags: ["demo-test", "language-worker", entry.language],
        }),
      );
      for (const options of fastTierTaskOptions(entry, now)) {
        taskIds.push(await workhorse.queue.enqueue(LANGUAGE_WORKER_TASK_TYPE, payload, options));
      }
    }

    const joined = LATE_LANGUAGE_SEEDS.slice(0, index + 1).flatMap((late) =>
      late.languages.map((language) => language.fastTier),
    );
    await workhorse.queue.syncSchedules(
      DEMO_FAST_TIER_SCHEDULE_NAMESPACE,
      [...DEMO_FAST_TIER_QUEUES, ...joined].map(fastTierSchedule),
    );
    return taskIds;
  });
}

/** A run time that never arrives, so a member task stays pending and its group stays sealed. */
const DEMO_TASK_GROUP_HELD_RUN_AT = new Date("9999-12-31T23:59:59.999Z");

/**
 * Create one task group in each state that the dashboard shows. The member tasks run on the
 * Python, Go, Rust, and Ruby queues, and the callbacks run on `demo-shared`.
 *
 * 1. A sealed group whose members all succeed. It finishes with the result `succeeded`.
 * 2. A sealed group with a misrouted member. It finishes with the result `failed`.
 * 3. A sealed group whose Ruby member waits for a run time that never arrives, so it stays sealed.
 * 4. An open group with members that succeed. Nothing seals it, so it stays open. It is the one
 *    group without a name, so the dashboard also shows a group that has only an ID.
 * 5. A group that the seed cancels at once. Its held members become `canceled`, and the group
 *    finishes with the result `failed`.
 *
 * Each other group has a name from `DEMO_TASK_GROUP_SEED_NAMES`. Two names start with `nightly`, so a
 * search of the group list has more than one match, and the third name is near the length that the
 * list cell clamps.
 *
 * The workers finish the first two groups after the seed commits. Only the third and the fourth
 * group stay unfinished.
 */
async function seedTaskGroupDemoData(database: DemoDatabase): Promise<string[]> {
  return database.transaction(async (transaction) => {
    const marker = await transaction.execute<{ name: string }>(sql`
      INSERT INTO public.workhorse_demo_seed (name)
      VALUES (${TASK_GROUP_SEED_NAME})
      ON CONFLICT (name) DO NOTHING
      RETURNING name
    `);
    if (marker.rows.length === 0) return [];

    const workhorse = createDrizzleAdapter(transaction, {
      defaultQueue: DEMO_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    const source = "task-group-seed";
    const callbacks = demoTaskGroupCallbacks(source);
    const sealed = async (
      name: string,
      result: DemoTaskGroupResult,
      runAt?: ReadonlyMap<number, Date>,
    ) => {
      const { group, tasks } = await workhorse.queue.taskGroup({ ...callbacks, name }, (builder) =>
        builder.add(demoTaskGroupMembers(source, result, runAt)),
      );
      return { groupId: group.id, taskIds: tasks.map((task) => task.taskId) };
    };

    const succeeded = await sealed(DEMO_TASK_GROUP_SEED_NAMES.succeeded, "succeeded");
    const failed = await sealed(DEMO_TASK_GROUP_SEED_NAMES.failed, "failed");
    const pending = await sealed(
      DEMO_TASK_GROUP_SEED_NAMES.pending,
      "succeeded",
      new Map([[DEMO_TASK_GROUP_LANGUAGES.length - 1, DEMO_TASK_GROUP_HELD_RUN_AT]]),
    );

    const open = await workhorse.queue.createTaskGroup(callbacks);
    const openTasks = await workhorse.queue.addToTaskGroup(
      open.id,
      demoTaskGroupMembers(source, "succeeded").slice(0, 2),
    );

    const canceled = await sealed(
      DEMO_TASK_GROUP_SEED_NAMES.canceled,
      "succeeded",
      new Map(DEMO_TASK_GROUP_LANGUAGES.map((_, index) => [index, DEMO_TASK_GROUP_HELD_RUN_AT])),
    );
    await workhorse.admin.cancelTaskGroup(canceled.groupId, {
      actor: "workhorse-demo-seed",
      reason: "Show a canceled task group on the demo dashboard",
      requestId: `${TASK_GROUP_SEED_NAME}:cancel`,
    });

    return [
      ...succeeded.taskIds,
      ...failed.taskIds,
      ...pending.taskIds,
      ...openTasks.map((task) => task.taskId),
      ...canceled.taskIds,
    ];
  });
}

function showcaseSeedPayload(
  family: DemoFeatureShowcaseFamily,
  example: DemoFeatureExample,
  source: DemoFeaturePayload["source"] = DEMO_FEATURE_SHOWCASE_SOURCE,
): DemoFeaturePayload {
  return {
    source,
    family: family.key,
    scenario: example.scenario,
    behavior: example.behavior,
    label: example.label,
    durationMs: example.durationMs ?? null,
    waitMs: example.waitMs ?? null,
    checkpointCount: example.checkpointCount ?? null,
    waitMode: example.waitMode ?? null,
    waitTimeoutMs: example.waitTimeoutMs ?? null,
    childCount: example.childCount ?? null,
    role: null,
    memberIndex: null,
    shouldFail: null,
    // The v1 contract requires a non-empty invoiceId on every accepted payload of this type.
    invoiceId: family.key === "payload-contracts" ? `INV-${example.scenario}` : null,
  };
}

/** Enqueue the declared prerequisites, then the dependent gated on all of them. */
async function seedDependencyChain(
  queue: Queue,
  family: DemoFeatureShowcaseFamily,
  example: DemoFeatureExample,
  payload: DemoFeaturePayload,
): Promise<string[]> {
  const spec = example.seedDependency!;
  const prerequisiteTaskIds: string[] = [];
  for (const prerequisite of spec.prerequisites) {
    prerequisiteTaskIds.push(
      await queue.enqueue(
        family.taskType,
        {
          ...payload,
          behavior: prerequisite.behavior,
          label: prerequisite.label,
          role: "prerequisite",
        },
        {
          maxAttempts: prerequisite.maxAttempts ?? 1,
          tags: [...example.tags, "prerequisite"],
          ...(prerequisite.runAt === undefined ? {} : { runAt: prerequisite.runAt }),
        },
      ),
    );
  }
  const dependentTaskId = await queue.enqueue(
    family.taskType,
    { ...payload, role: "dependent" },
    {
      maxAttempts: example.maxAttempts,
      tags: [...example.tags, "dependent"],
      dependencies: {
        prerequisiteTaskIds,
        onSuccess: "release",
        onFailure: spec.onFailure,
        onCancellation: spec.onCancellation,
      },
    },
  );
  return [...prerequisiteTaskIds, dependentTaskId];
}

/** One keyed debounce acceptance plus its declared replacements; one retained task survives. */
async function seedDebouncedScenario(
  queue: Queue,
  family: DemoFeatureShowcaseFamily,
  example: DemoFeatureExample,
  payload: DemoFeaturePayload,
): Promise<string> {
  const spec = example.seedDebounce!;
  const debounce = {
    key: `showcase-${example.scenario}`,
    scope: "workhorse-demo:feature-showcase",
    windowMs: spec.windowMs,
    schedule: spec.schedule,
  };
  const first = await queue.enqueueWithResult(family.taskType, payload, {
    maxAttempts: example.maxAttempts,
    tags: example.tags,
    debounce,
  });
  if (first.outcome !== "accepted") {
    throw new Error(`Expected ${example.scenario} to be accepted, got ${first.outcome}`);
  }
  for (let replacement = 1; replacement <= spec.replacements; replacement += 1) {
    const replaced = await queue.enqueueWithResult(
      family.taskType,
      { ...payload, label: `${example.label} (replacement ${replacement})` },
      { maxAttempts: example.maxAttempts, tags: example.tags, debounce },
    );
    if (replaced.outcome !== "replaced" || replaced.taskId !== first.taskId) {
      throw new Error(`Expected ${example.scenario} replacement, got ${replaced.outcome}`);
    }
  }
  return first.taskId;
}

/** Seed one keyed throttle shape and assert the coalesced dispositions PostgreSQL reports. */
async function seedThrottledScenario(
  queue: Queue,
  family: DemoFeatureShowcaseFamily,
  example: DemoFeatureExample,
  payload: DemoFeaturePayload,
): Promise<string[]> {
  const spec = example.seedThrottle!;
  const scope = "workhorse-demo:feature-showcase";
  const options = (key: string): EnqueueOptions => ({
    maxAttempts: example.maxAttempts,
    tags: example.tags,
    throttle: { key, scope, windowMs: spec.windowMs },
  });
  if (spec.shape === "per-key") {
    const taskIds: string[] = [];
    for (const lane of ["lane-a", "lane-b"]) {
      const result = await queue.enqueueWithResult(
        family.taskType,
        { ...payload, label: `${example.label} (${lane})` },
        options(`showcase-${example.scenario}-${lane}`),
      );
      if (result.outcome !== "accepted") {
        throw new Error(`Expected independent ${lane} acceptance, got ${result.outcome}`);
      }
      taskIds.push(result.taskId);
    }
    return taskIds;
  }
  const key = `showcase-${example.scenario}`;
  if (spec.shape === "burst") {
    // Throttled repeats coalesce only when they are equivalent, so every burst member carries
    // the identical payload; a differing repeat would be a conflict, not a coalescence.
    const results = await queue.enqueueManyWithResults(
      Array.from({ length: 3 }, () => ({
        type: family.taskType,
        payload,
        options: options(key),
      })),
    );
    const [accepted, ...coalesced] = results;
    if (accepted!.outcome !== "accepted" || coalesced.some((r) => r.outcome !== "coalesced")) {
      throw new Error(`Expected one accepted burst member for ${example.scenario}`);
    }
    return [accepted!.taskId];
  }
  const first = await queue.enqueueWithResult(family.taskType, payload, options(key));
  if (first.outcome !== "accepted") {
    throw new Error(`Expected ${example.scenario} acceptance, got ${first.outcome}`);
  }
  const repeat = await queue.enqueueWithResult(family.taskType, payload, options(key));
  if (repeat.outcome !== "coalesced" || repeat.taskId !== first.taskId) {
    throw new Error(`Expected ${example.scenario} repeat to coalesce, got ${repeat.outcome}`);
  }
  return [first.taskId];
}

export async function seedDemoData(database: DemoDatabase, enabled = true) {
  if (!enabled) return { seeded: false, taskIds: [], historicalTaskCount: 0 };
  const rateLimitTaskIds = await seedRateLimitDemoData(database);
  // These tasks are inserted first but start after a short grace period, so startup work is never
  // starved. Their handler only awaits a Node timer, occupying slots without burning CPU or memory.
  const longRunningTaskIds = await seedLongRunningDemoData(database);
  const featureShowcaseTaskIds = await database.transaction(async (transaction) => {
    const marker = await transaction.execute<{ name: string }>(sql`
      INSERT INTO public.workhorse_demo_seed (name)
      VALUES (${DEMO_FEATURE_SHOWCASE_SEED_NAME})
      ON CONFLICT (name) DO NOTHING
      RETURNING name
    `);
    if (marker.rows.length === 0) return [] as string[];

    const workhorse = createDrizzleAdapter(transaction, {
      defaultQueue: DEMO_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    const taskIds: string[] = [];
    for (const family of DEMO_FEATURE_SHOWCASE_FAMILIES) {
      for (const example of family.examples) {
        const payload = showcaseSeedPayload(family, example);
        const now = Date.now();
        const enqueueOptions: EnqueueOptions = {
          maxAttempts: example.maxAttempts,
          retryPolicy: example.retryPolicy,
          tags: example.tags,
          ...(example.priority === undefined ? {} : { priority: example.priority }),
          ...(example.runAfterMs === undefined
            ? {}
            : { runAt: new Date(now + example.runAfterMs) }),
          ...(example.deadlineAfterMs === undefined
            ? {}
            : { deadline: new Date(now + example.deadlineAfterMs) }),
          ...(example.executionTimeoutMs === undefined
            ? {}
            : { executionTimeoutMs: example.executionTimeoutMs }),
          ...(example.idempotencyKey === undefined
            ? {}
            : {
                idempotency: {
                  key: example.idempotencyKey,
                  scope: "workhorse-demo:feature-showcase",
                  ttlMs: DEMO_IDEMPOTENCY_TTL_MS,
                },
              }),
        };

        if (example.seedTransition) {
          const queue = `showcase-${example.scenario}`;
          const isolated = createDrizzleAdapter(transaction, {
            defaultQueue: queue,
            queueOptions: DEMO_QUEUE_OPTIONS,
          });
          const sourceTaskId = await isolated.queue.enqueue(
            family.taskType,
            payload,
            enqueueOptions,
          );
          taskIds.push(sourceTaskId);
          const workerId = `showcase-seed-${example.scenario}`;
          const claimed = await isolated.queue.claim(workerId, { queue });
          if (!claimed || claimed.id !== sourceTaskId) {
            throw new Error(`Could not claim showcase dead letter ${example.scenario}`);
          }
          const failedState = await isolated.queue.fail(
            claimed,
            workerId,
            new Error(`Intentional seeded dead letter for ${example.scenario}`),
          );
          if (failedState !== "failed") {
            throw new Error(`Expected ${example.scenario} to become a dead letter`);
          }
          if (example.seedTransition !== "fail") {
            const request = {
              actor: "demo-seed",
              reason: `Show redrive lineage for ${example.scenario}`,
              requestId: `feature-showcase:${example.scenario}`,
            };
            const redrive = await isolated.admin.redrive(sourceTaskId, request);
            if (!redrive.targetTaskId)
              throw new Error(`Redrive did not create ${example.scenario}`);
            taskIds.push(redrive.targetTaskId);
            if (example.seedTransition === "fail-and-redrive-replay") {
              const replay = await isolated.admin.redrive(sourceTaskId, request);
              if (replay.status !== "replayed" || replay.targetTaskId !== redrive.targetTaskId) {
                throw new Error("Expected idempotent showcase redrive replay");
              }
            }
            const target = await isolated.queue.claim(workerId, { queue });
            if (!target || target.id !== redrive.targetTaskId) {
              throw new Error(`Could not claim redrive target ${example.scenario}`);
            }
            await isolated.queue.complete(target, workerId, {
              family: family.key,
              scenario: example.scenario,
              redriven: true,
            });
          }
          continue;
        }

        if (example.seedDependency) {
          taskIds.push(...(await seedDependencyChain(workhorse.queue, family, example, payload)));
          continue;
        }
        if (example.seedDebounce) {
          taskIds.push(await seedDebouncedScenario(workhorse.queue, family, example, payload));
          continue;
        }
        if (example.seedThrottle) {
          taskIds.push(...(await seedThrottledScenario(workhorse.queue, family, example, payload)));
          continue;
        }
        if (example.seedCount !== undefined) {
          const memberCount = example.seedCount;
          taskIds.push(
            ...(await workhorse.queue.enqueueMany(
              Array.from({ length: memberCount }, (_, index) => ({
                type: family.taskType,
                payload: {
                  ...payload,
                  memberIndex: index + 1,
                  ...(example.failLastMember && index === memberCount - 1
                    ? { shouldFail: true }
                    : {}),
                },
                options: enqueueOptions,
              })),
            )),
          );
          continue;
        }

        const taskId = await workhorse.queue.enqueue(family.taskType, payload, enqueueOptions);
        taskIds.push(taskId);
        if (example.idempotencyKey) {
          const replayedTaskId = await workhorse.queue.enqueue(
            family.taskType,
            payload,
            enqueueOptions,
          );
          if (replayedTaskId !== taskId) throw new Error("Expected showcase enqueue replay");
        }
        if (example.afterEnqueue === "cancel") {
          await workhorse.queue.cancel(taskId, {
            requestedBy: "demo-seed",
            reason: `Seeded ${example.scenario} cancellation`,
          });
        }
      }
    }
    return taskIds;
  });
  const representativeSeed = await database.transaction(async (transaction) => {
    const marker = await transaction.execute<{ name: string }>(sql`
      INSERT INTO public.workhorse_demo_seed (name)
      VALUES (${REPRESENTATIVE_SEED_NAME})
      ON CONFLICT (name) DO NOTHING
      RETURNING name
    `);
    if (marker.rows.length === 0) {
      return { expiredDeadlineId: null, taskIds: [] as string[] };
    }

    const workhorse = createDrizzleAdapter(transaction, {
      defaultQueue: DEMO_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    const seededTaskIds: string[] = [];
    const orderId = randomUUID();
    await transaction.insert(orders).values({
      id: orderId,
      customerEmail: "demo.operator@example.com",
      description: "Inspect a successful transactional order",
      status: "queued",
    });
    seededTaskIds.push(
      await workhorse.queue.enqueue(ORDER_TASK_TYPE, { orderId }, { tags: ["billing"] }),
    );
    seededTaskIds.push(
      await workhorse.queue.enqueue(
        DURABLE_TIMER_TASK_TYPE,
        { source: "representative-seed" },
        { maxAttempts: 1, tags: ["demo-test", "durable-checkpoint", "durable-timer"] },
      ),
    );
    seededTaskIds.push(
      await workhorse.queue.enqueue(
        RETRY_TASK_TYPE,
        { label: "recover-with-durable-checkpoint", failUntilAttempt: 1 },
        {
          maxAttempts: 3,
          // The recoverable seed keeps a fixed policy at the previous worker-side delay, so the
          // drawer shows a persisted policy without slowing the visible recovery.
          retryPolicy: DEMO_RECOVERABLE_RETRY_POLICY,
          tags: ["demo-test", "durable-checkpoint"],
        },
      ),
    );
    seededTaskIds.push(
      await workhorse.queue.enqueue(
        FAILURE_TASK_TYPE,
        { label: "terminal-failure" },
        { maxAttempts: 1, tags: ["demo-test"] },
      ),
    );
    // One representative keyed task so a fresh dashboard shows the deduplication surface without
    // an operator having to act first. It stays an ordinary successful task; nothing about the
    // seed pretends a conflict or a degraded state occurred.
    seededTaskIds.push(
      await workhorse.queue.enqueue(
        RECURRING_TASK_TYPE,
        { source: "keyed-seed" },
        {
          tags: ["demo-test", "idempotent"],
          idempotency: {
            key: DEMO_SEED_IDEMPOTENCY_KEY,
            scope: DEMO_SEED_IDEMPOTENCY_SCOPE,
            ttlMs: DEMO_IDEMPOTENCY_TTL_MS,
          },
        },
      ),
    );
    const expiredDeadlineId = await workhorse.queue.enqueue(
      TIMING_TASK_TYPE,
      { durationMs: 0, source: "expired-deadline-seed" },
      {
        deadline: new Date(Date.now() - 1_000),
        maxAttempts: 1,
        tags: ["demo-test", "deadline", "intentionally-expired"],
      },
    );
    seededTaskIds.push(expiredDeadlineId);
    seededTaskIds.push(
      await workhorse.queue.enqueue(
        TIMING_TASK_TYPE,
        { durationMs: DEMO_TIMING_HANDLER_MS, source: "execution-timeout-seed" },
        {
          executionTimeoutMs: DEMO_TIMING_TIMEOUT_MS,
          maxAttempts: 1,
          tags: ["demo-test", "execution-timeout", "intentionally-timed-out"],
        },
      ),
    );
    const timingPolicyRunAt = new Date(Date.now() + 24 * 60 * 60 * 1_000);
    seededTaskIds.push(
      await workhorse.queue.enqueue(
        TIMING_TASK_TYPE,
        { durationMs: 10, source: "timing-policy-seed" },
        {
          runAt: timingPolicyRunAt,
          deadline: new Date(timingPolicyRunAt.getTime() + 24 * 60 * 60 * 1_000),
          executionTimeoutMs: DEMO_TIMING_POLICY_TIMEOUT_MS,
          maxAttempts: 1,
          tags: ["demo-test", "deadline", "execution-timeout", "deployment-safe"],
        },
      ),
    );
    for (const scenario of Object.keys(durableDemoScenarios) as DurableDemoScenario[]) {
      seededTaskIds.push(
        await workhorse.queue.enqueue(
          DURABLE_DEMO_TASK_TYPE,
          { scenario },
          { maxAttempts: 2, tags: ["demo-test", "durable-checkpoint", scenario] },
        ),
      );
    }
    for (const [index, scenario] of (
      Object.keys(durableDemoScenarios) as DurableDemoScenario[]
    ).entries()) {
      const retryDelayMs = DEMO_PERSISTENT_RETRY_DELAYS_MS[index]!;
      const retryPolicy = DEMO_PERSISTENT_RETRY_POLICIES[index]!;
      seededTaskIds.push(
        await workhorse.queue.enqueue(
          DURABLE_DEMO_TASK_TYPE,
          {
            scenario,
            failureMode: "continuous",
            source: "persistent-failure-seed",
          },
          {
            maxAttempts: 25,
            retryPolicy,
            tags: [
              "demo-test",
              "durable-checkpoint",
              "intentionally-failing",
              scenario,
              `retry-${retryDelayMs / 60_000}m`,
            ],
          },
        ),
      );
    }
    seededTaskIds.push(
      await workhorse.queue.enqueue(
        RECURRING_TASK_TYPE,
        { source: "scheduled-seed" },
        { runAt: new Date(Date.now() + 24 * 60 * 60 * 1_000), tags: ["reports", "weekly"] },
      ),
    );
    return { expiredDeadlineId, taskIds: seededTaskIds };
  });

  if (representativeSeed.expiredDeadlineId !== null) {
    const workhorse = createDrizzleAdapter(database, {
      defaultQueue: DEMO_QUEUE,
      queueOptions: DEMO_QUEUE_OPTIONS,
    });
    await workhorse.queue.recoverExpired();
    const expiredDeadline = await workhorse.admin.getTask(representativeSeed.expiredDeadlineId);
    if (expiredDeadline?.state !== "failed") {
      throw new Error("Expected the representative expired deadline to be materialized");
    }
  }

  const historicalTaskCount = await seedHistoricalDemoData(database);
  const fastTierTaskIds = await seedFastTierDemoData(database);
  const lateLanguageTaskIds: string[] = [];
  for (const index of LATE_LANGUAGE_SEEDS.keys()) {
    lateLanguageTaskIds.push(...(await seedLateLanguageDemoData(database, index)));
  }
  const taskGroupTaskIds = await seedTaskGroupDemoData(database);
  const budgetTaskIds = await seedBudgetExamples(database);
  const workflowTaskIds = await seedWorkflows(database);
  const taskIds = [
    ...rateLimitTaskIds,
    ...longRunningTaskIds,
    ...featureShowcaseTaskIds,
    ...representativeSeed.taskIds,
    ...fastTierTaskIds,
    ...lateLanguageTaskIds,
    ...taskGroupTaskIds,
    ...budgetTaskIds,
    ...workflowTaskIds,
  ];
  return {
    seeded: taskIds.length > 0 || historicalTaskCount > 0,
    taskIds,
    historicalTaskCount,
  };
}
