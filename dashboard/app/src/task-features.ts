import {
  AlarmIcon,
  ArrowClockwiseIcon,
  ArrowsHorizontalIcon,
  ArrowsMergeIcon,
  ArrowsSplitIcon,
  CalendarBlankIcon,
  CertificateIcon,
  ChartBarIcon,
  ChecksIcon,
  ClockCountdownIcon,
  ClockIcon,
  CoinsIcon,
  FlagIcon,
  GaugeIcon,
  GitBranchIcon,
  HourglassIcon,
  KeyIcon,
  KeyholeIcon,
  LinkSimpleIcon,
  MetronomeIcon,
  PauseCircleIcon,
  ProhibitIcon,
  QueueIcon,
  RadioIcon,
  ShieldCheckIcon,
  SnowflakeIcon,
  SpeedometerIcon,
  StackIcon,
  TimerIcon,
  TrafficSignalIcon,
  TreeStructureIcon,
  UsersThreeIcon,
  WalletIcon,
  type IconProps,
} from "@phosphor-icons/react";
import {
  readDashboardIdempotencyEvidence,
  type DashboardTaskDetail,
  type DashboardTaskFeatureHints,
  type DashboardTaskRow,
} from "@stablemates/workhorse-dashboard-server/wire";
import type { ComponentType } from "react";
import { HumanDecisionIcon, ParallelPathsIcon } from "./components/task-feature-icons.js";
import { formatExact } from "./preferences.js";
import {
  describeRetryPolicy,
  formatIdempotencyWindow,
  formatRetryDelay,
  isTerminalTaskState,
} from "./presentation.js";

export interface TaskFeature {
  id: string;
  icon: ComponentType<Pick<IconProps, "size" | "weight">>;
  label: string;
  description: string;
  stripValue?: number;
  kind: "wait" | "configured" | "recorded";
}

type Task = DashboardTaskRow | DashboardTaskDetail;
type Events = DashboardTaskDetail["events"];
type AddFeature = (
  kind: TaskFeature["kind"],
  id: string,
  icon: TaskFeature["icon"],
  label: string,
  description: string,
) => void;

function isDetail(task: Task): task is DashboardTaskDetail {
  return "identity" in task;
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function name(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  return value.length > 80 ? `${value.slice(0, 79)}…` : value;
}

function time(value: string | undefined | null) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? formatExact(value)
    : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function enqueueEvidence(events: Events): Pick<
  DashboardTaskFeatureHints,
  "enqueueWindowMs" | "debounceSchedule"
> & {
  enqueueMode?: keyof typeof enqueueModes;
} {
  const accepted = events.find((event) => event.type === "enqueued");
  const details = accepted?.details;
  if (record(details) && details.tier === "fast" && record(details.idempotency)) {
    return { enqueueMode: "keyed" };
  }
  for (const mode of ["debounce", "throttle"] as const) {
    const evidence = record(details) ? details[mode] : null;
    if (record(evidence) && positive(evidence.window_ms)) {
      const schedule = evidence.schedule;
      return {
        enqueueMode: mode,
        enqueueWindowMs: evidence.window_ms,
        debounceSchedule: schedule === "reset" || schedule === "preserve" ? schedule : undefined,
      };
    }
    if (events.some((event) => event.type === `${mode}d`)) return { enqueueMode: mode };
  }
  const evidence = accepted && readDashboardIdempotencyEvidence(accepted);
  return evidence ? { enqueueMode: "idempotency", enqueueWindowMs: evidence.ttlMs } : {};
}

const enqueueModes = {
  debounce: [ArrowsMergeIcon, "Debounce", "New requests can replace the pending task."],
  throttle: [
    TrafficSignalIcon,
    "Throttle",
    "Matching requests reuse the first task in the window.",
  ],
  idempotency: [
    ShieldCheckIcon,
    "Idempotency",
    "Matching requests reuse this task while the key is retained.",
  ],
  keyed: [KeyIcon, "Keyed", "This task uses a scoped key. The enqueue mode is unknown."],
} as const;

const rates = {
  queue: [GaugeIcon, ArrowsHorizontalIcon, "Queue"],
  key: [SpeedometerIcon, MetronomeIcon, "Per-key"],
  budget: [ChartBarIcon, ClockIcon, "Budget"],
} as const;

function addRate(
  add: AddFeature,
  scope: keyof typeof rates,
  limit?: number | null,
  interval?: number | null,
  burst?: number | null,
) {
  if (!positive(limit) || !positive(interval) || !positive(burst)) return;
  const [rateIcon, spacingIcon, label] = rates[scope];
  const period = formatRetryDelay(interval);
  if (limit === 1 && burst === 1) {
    add(
      "configured",
      `${scope}-spacing`,
      spacingIcon,
      `${label} claim spacing`,
      `At least ${period} between claims.`,
    );
  } else {
    add(
      "configured",
      `${scope}-rate`,
      rateIcon,
      `${label} rate limit`,
      `${limit} ${limit === 1 ? "token" : "tokens"} every ${period}. Burst: ${burst}.`,
    );
  }
}

function addBudget(add: AddFeature, { hints, detail, state, live }: FeatureContext) {
  const budget = detail?.claimBudget;
  const budgetName = name(budget?.name ?? hints.budgetName);
  if (!budgetName) return;
  const cost = budget?.cost ?? hints.budgetCost;
  const current = budget?.current;
  const missing = current?.defined === false;
  add(
    "configured",
    "budget",
    WalletIcon,
    "Claim budget",
    missing ? `${budgetName}. No policy is defined.` : budgetName,
  );
  if (positive(cost) && cost > 1)
    add("configured", "cost", CoinsIcon, "Weighted cost", `${cost} tokens per claim.`);
  if (missing || !live) return;
  const policy = current?.defined ? current : undefined;
  const maximum = policy?.maxActive ?? hints.budgetMaxActive;
  const limit = policy?.rateLimit ?? hints.budgetRateLimit;
  const interval = policy?.rateIntervalMs ?? hints.budgetRateIntervalMs;
  const burst = policy?.burst ?? hints.budgetBurst;
  const ready = state === "ready";
  const cooldown = time(policy?.cooldownUntil ?? hints.cooldownUntil);
  if (cooldown)
    add(
      ready ? "wait" : "configured",
      "cooldown",
      SnowflakeIcon,
      "Budget cooldown",
      `Refill stops until ${cooldown}.`,
    );
  if (positive(maximum)) {
    const full = ready && policy?.atCapacity === true;
    add(
      full ? "wait" : "configured",
      "budget-concurrency",
      QueueIcon,
      "Budget concurrency",
      `Up to ${maximum} active across queues.${full ? " The budget is full." : ""}`,
    );
  }
  addRate(add, "budget", limit, interval, burst);
  if (!ready || !positive(cost) || !positive(limit) || !positive(interval) || !positive(burst))
    return;
  const available = policy?.availableTokens;
  if (cost > burst) {
    add(
      "wait",
      "budget-shortage",
      HourglassIcon,
      "Insufficient burst",
      `The cost of ${cost} tokens exceeds the burst of ${burst}.`,
    );
  } else if (!cooldown && (available === 0 || positive(available)) && available < cost) {
    add(
      "wait",
      "budget-shortage",
      HourglassIcon,
      "Insufficient tokens",
      `${available} of ${cost} tokens available.`,
    );
  }
}

function featureContext(task: Task) {
  const { identity, detail, row } = isDetail(task)
    ? { identity: task.identity, detail: task, row: undefined }
    : { identity: task, detail: undefined, row: task };
  const hints = task.featureHints ?? {};
  const runtime = detail?.current?.runtime;
  const outcome = detail?.current?.outcome;
  const state = outcome?.state ?? identity.state;
  const live = !outcome && !row?.finishedAt && !isTerminalTaskState(state);
  const scheduled = live && state === "scheduled";
  const events = detail?.events ?? [];
  const types = new Set(events.map((event) => event.type));
  return {
    task,
    identity,
    detail,
    row,
    hints,
    runtime,
    outcome,
    state,
    live,
    scheduled,
    events,
    types,
  };
}

type FeatureContext = ReturnType<typeof featureContext>;

function addBoundaries(
  add: AddFeature,
  { task, row, detail, runtime, hints, scheduled, types }: FeatureContext,
) {
  const human = task.humanWait;
  const signal = task.signalWait;
  const permit = runtime?.checkpointPermit;
  const permitName = name(permit?.name ?? hints.permitName);
  const permitBudget = name(permit?.budget ?? hints.permitBudget);
  const permitCost = permit?.cost ?? hints.permitCost;
  const permitWake = time(permit?.wakeAt ?? hints.permitWakeAt);
  const timer = row?.wait ?? detail?.waits?.find((wait) => wait.name === runtime?.waitName);
  if (scheduled && human) {
    const deadline = time(human.deadlineAt);
    add(
      "wait",
      "human",
      HumanDecisionIcon,
      "Human decision",
      `${name(human.name) ?? "Decision"}${deadline ? `. Deadline: ${deadline}.` : ""}`,
    );
  } else if (
    types.has("human_wait_created") ||
    types.has("human_wait_completed") ||
    types.has("human_wait_replayed")
  ) {
    add(
      "recorded",
      "human",
      HumanDecisionIcon,
      "Human decision",
      "The task requested a human decision.",
    );
  }
  if (scheduled && signal) {
    const deadline = time(signal.deadlineAt);
    add(
      "wait",
      "signal",
      RadioIcon,
      "Signal",
      `${name(signal.name) ?? "Signal"}${deadline ? `. Deadline: ${deadline}.` : ""}`,
    );
  } else if (
    types.has("signal_waiting") ||
    types.has("signal_received") ||
    types.has("signal_replayed")
  ) {
    add("recorded", "signal", RadioIcon, "Signal", "The task requested a signal.");
  }
  if (scheduled && permitName && permitBudget && positive(permitCost)) {
    add(
      "wait",
      "permit",
      CertificateIcon,
      "Checkpoint permit",
      `${permitName}. Budget: ${permitBudget}. Cost: ${permitCost}.${permitWake ? ` Next check: ${permitWake}.` : ""}`,
    );
  } else if (types.has("checkpoint_permit_scheduled") || types.has("checkpoint_permit_elapsed")) {
    add(
      "recorded",
      "permit",
      CertificateIcon,
      "Checkpoint permit",
      "A checkpoint needed a permit.",
    );
  }
  if (scheduled && timer && !human && !signal && !permitName) {
    const wake = time(timer.wakeAt);
    add(
      "wait",
      "timer",
      TimerIcon,
      "Durable wait",
      `${name(timer.name) ?? "Timer"}${wake ? `. Wake time: ${wake}.` : ""}`,
    );
  } else if (
    detail?.waits?.length ||
    types.has("wait_scheduled") ||
    types.has("wait_elapsed") ||
    types.has("wait_replayed")
  ) {
    add("recorded", "timer", TimerIcon, "Durable wait", "The task used a timer.");
  }
}

function addRelations(
  add: AddFeature,
  { detail, identity, hints, types, live, state }: FeatureContext,
) {
  const children = detail?.childLineage?.records ?? [];
  const hasChildren =
    hints.hasChildren ||
    children.some((edge) => edge.parentTaskId === identity.id) ||
    types.has("child_created") ||
    types.has("children_created") ||
    types.has("child_joined") ||
    types.has("children_joined");
  const blocked = live && state === "blocked" && identity.blockedReason === "prerequisite_pending";
  if (hasChildren) {
    add(
      blocked ? "wait" : "recorded",
      "children",
      TreeStructureIcon,
      "Child tasks",
      blocked ? "The task is waiting for child tasks." : "The task created child tasks.",
    );
  }
  const dependency = detail?.dependencyLineage?.records?.some(
    (edge) =>
      edge.dependentTaskId === identity.id &&
      !children.some((child) => child.childTaskId === edge.prerequisiteTaskId),
  );
  if (
    dependency ||
    (!hasChildren &&
      (blocked ||
        hints.hasDependencies ||
        identity.prerequisiteTaskIds?.length ||
        detail?.identity.prerequisiteTaskId ||
        types.has("dependency_blocked") ||
        types.has("dependency_failed") ||
        types.has("dependency_canceled") ||
        types.has("dependency_released")))
  ) {
    const pending = blocked && !hasChildren;
    add(
      pending ? "wait" : "recorded",
      "dependencies",
      LinkSimpleIcon,
      "Dependencies",
      pending ? "The task is waiting for prerequisites." : "The task had prerequisites.",
    );
  }
  if (
    hints.isChild ||
    children.some((edge) => edge.childTaskId === identity.id) ||
    types.has("parent_linked")
  ) {
    add("recorded", "child", GitBranchIcon, "Child task", "A parent task created this task.");
  }
  const group = name(detail?.group?.id ?? hints.groupId);
  if (group) add("configured", "group", UsersThreeIcon, "Task group", group);
}

function addEnqueue(add: AddFeature, { row, hints, events }: FeatureContext) {
  const evidence = enqueueEvidence(events);
  const mode =
    hints.enqueueMode ??
    row?.enqueueMode ??
    evidence.enqueueMode ??
    (row?.keyed ? "keyed" : undefined);
  if (!mode || !Object.hasOwn(enqueueModes, mode)) return;
  const [icon, label, description] = enqueueModes[mode];
  const period =
    hints.enqueueWindowMs ?? (evidence.enqueueMode === mode ? evidence.enqueueWindowMs : undefined);
  const schedule = hints.debounceSchedule ?? evidence.debounceSchedule;
  const parts: string[] = [description];
  if (mode !== "keyed" && positive(period)) {
    const duration =
      period % 3_600_000 === 0 ? formatIdempotencyWindow(period) : formatRetryDelay(period);
    parts.push(`${mode === "debounce" ? "Initial window" : "Window"}: ${duration}.`);
  }
  if (mode === "debounce" && (schedule === "reset" || schedule === "preserve")) {
    parts.push(`Initial schedule: ${schedule}.`);
  }
  add("configured", mode, icon, label, parts.join(" "));
}

function addQueue(add: AddFeature, { hints, detail, live, state }: FeatureContext) {
  const keyed = hints.hasConcurrencyKey ?? !!detail?.identity.concurrencyKey;
  const maximum = hints.queueMaxActive ?? detail?.concurrencyPolicy?.maxActive;
  const perKey = hints.queueMaxActivePerKey ?? detail?.concurrencyPolicy?.maxActivePerKey;
  if (live) {
    if (hints.queuePaused)
      add(
        state === "ready" ? "wait" : "configured",
        "paused",
        PauseCircleIcon,
        "Queue paused",
        "The queue does not accept new claims.",
      );
    addRate(add, "queue", hints.queueRateLimit, hints.queueRateIntervalMs, hints.queueBurst);
    if (positive(maximum))
      add(
        "configured",
        "queue-concurrency",
        ArrowsSplitIcon,
        "Queue concurrency",
        `Up to ${maximum} active in the queue.`,
      );
    if (keyed) {
      addRate(add, "key", hints.keyRateLimit, hints.keyRateIntervalMs, hints.keyBurst);
      if (positive(perKey))
        add(
          "configured",
          "key-concurrency",
          KeyholeIcon,
          "Per-key concurrency",
          `Up to ${perKey} active per key.`,
        );
    }
  }
  if (keyed && (!live || (!positive(perKey) && !positive(hints.keyRateLimit))))
    add(
      "configured",
      "key",
      ParallelPathsIcon,
      "Concurrency key",
      "The task has a queue-scoped concurrency key.",
    );
}

const defaultMaxAttempts = 25;

function addExecution(
  add: AddFeature,
  { identity, detail, hints, outcome, runtime, row }: FeatureContext,
) {
  const deadline = time(detail?.identity.deadlineAt ?? hints.deadlineAt);
  if (deadline) add("configured", "deadline", AlarmIcon, "Deadline", deadline);
  const timeout = detail?.identity.executionTimeoutMs ?? hints.executionTimeoutMs;
  if (positive(timeout))
    add(
      "configured",
      "timeout",
      ClockCountdownIcon,
      "Execution timeout",
      `${formatRetryDelay(timeout)} of active execution. On the fast tier, each claim restarts the timeout.`,
    );
  const schedule = name(hints.scheduleName);
  const namespace = name(hints.scheduleNamespace);
  if (schedule)
    add(
      "configured",
      "schedule",
      CalendarBlankIcon,
      "Schedule",
      namespace ? `${namespace} / ${schedule}` : schedule,
    );
  const attempt = outcome?.attempt ?? runtime?.attempt ?? row?.attempt;
  const { retryPolicy, maxAttempts } = identity;
  if (
    retryPolicy ||
    (positive(attempt) && attempt > 1) ||
    (positive(maxAttempts) && maxAttempts > 1 && maxAttempts !== defaultMaxAttempts)
  ) {
    const policy = describeRetryPolicy(retryPolicy ?? null);
    const attempts = positive(attempt)
      ? `Attempt ${attempt}${positive(maxAttempts) ? ` of ${maxAttempts}` : ""}. `
      : positive(maxAttempts)
        ? `Maximum attempts: ${maxAttempts}. `
        : "";
    add(
      "configured",
      "retries",
      ArrowClockwiseIcon,
      "Retries",
      `${attempts}${policy.label}${retryPolicy ? `: ${policy.exact}` : ""}.`,
    );
  }
}

function addHistory(
  add: AddFeature,
  { hints, detail, types, state, runtime, row }: FeatureContext,
) {
  if (hints.hasCheckpoints || detail?.checkpoints?.length || types.has("checkpoint_saved")) {
    const saved = detail?.checkpoints?.length;
    add(
      "recorded",
      "checkpoints",
      ChecksIcon,
      "Checkpoints",
      saved
        ? `Saved checkpoints: ${saved}${detail?.truncated?.checkpoints ? "+" : ""}.`
        : "The task saved checkpoint results.",
    );
  }
  if (
    hints.hasBatch ||
    detail?.batchExecutions?.length ||
    types.has("batch_dispatched") ||
    types.has("batch_failed")
  ) {
    add("recorded", "batch", StackIcon, "Batch", "A worker dispatched this task in a batch.");
  }
  const requested = time((runtime?.cancellation ?? row?.cancellation)?.requestedAt);
  if (state === "canceled")
    add("recorded", "cancellation", ProhibitIcon, "Cancellation", "The task was canceled.");
  else if (requested || types.has("cancel_requested"))
    add(
      "recorded",
      "cancellation",
      ProhibitIcon,
      "Cancellation requested",
      requested ? `Requested at ${requested}.` : "A cancellation request was recorded.",
    );
}

export function taskFeatures(task: Task): TaskFeature[] {
  const features: Record<TaskFeature["kind"], TaskFeature[]> = {
    wait: [],
    configured: [],
    recorded: [],
  };
  const add: AddFeature = (kind, id, icon, label, description) => {
    features[kind].push({ kind, id, icon, label, description });
  };
  const context = featureContext(task);
  const { priority } = context.identity;
  if (typeof priority === "number" && Number.isInteger(priority) && priority !== 0) {
    features.configured.push({
      kind: "configured",
      id: "priority",
      icon: FlagIcon,
      label: `Priority ${priority}`,
      description: "Workers claim ready tasks with higher priority first.",
      stripValue: priority,
    });
  }
  addBoundaries(add, context);
  addEnqueue(add, context);
  addBudget(add, context);
  addQueue(add, context);
  addRelations(add, context);
  addExecution(add, context);
  addHistory(add, context);
  return [...features.wait, ...features.configured, ...features.recorded];
}
