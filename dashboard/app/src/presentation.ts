import type { Json, RetryPolicy } from "@stablemates/workhorse";
import type {
  DashboardCancellationRequest,
  DashboardCancelStatus,
  DashboardDemoFeature,
  DashboardDemoTaskKind,
  DashboardDemoScenario,
  DashboardTaskRow,
  DashboardTaskRowHumanWait,
  DashboardHumanWaitRow,
  DashboardRedriveStatus,
  DashboardRunNowStatus,
  DashboardTaskFilter,
  DashboardIdempotencyEvidence,
} from "@stablemates/workhorse-dashboard-server/wire";
import { formatCount } from "./count-format.js";

/** Proves a runtime option list contains every member of its wire union. */
type CompleteDashboardOptions<Union, Options extends readonly Union[]> =
  Exclude<Union, Options[number]> extends never ? Options : never;

export function isHumanWaitOverdue(wait: DashboardHumanWaitRow, nowMs: number): boolean {
  return Date.parse(wait.deadlineAt) <= nowMs;
}

/** Overdue decisions come first, then every group is ordered by its nearest deadline. */
export function orderHumanWaits(
  waits: readonly DashboardHumanWaitRow[],
  nowMs: number,
): DashboardHumanWaitRow[] {
  // The dashboard's browser target does not include ES2023 Array.prototype.toSorted yet.
  // oxlint-disable-next-line unicorn/no-array-sort
  return [...waits].sort((left, right) => {
    const leftOverdue = isHumanWaitOverdue(left, nowMs);
    const rightOverdue = isHumanWaitOverdue(right, nowMs);
    if (leftOverdue !== rightOverdue) return leftOverdue ? -1 : 1;
    return Date.parse(left.deadlineAt) - Date.parse(right.deadlineAt);
  });
}

interface ExternalWaitIdentity {
  name: string;
  taskId: string;
  taskType: string;
  queue: string;
  deadlineAt: string;
}

export function filterExternalWaits<TWait extends ExternalWaitIdentity>(
  waits: readonly TWait[],
  options: { search: string; overdueOnly: boolean; nowMs: number },
): TWait[] {
  const query = options.search.trim().toLowerCase();
  return waits.filter((wait) => {
    if (options.overdueOnly && Date.parse(wait.deadlineAt) > options.nowMs) return false;
    if (!query) return true;
    return [wait.name, wait.taskId, wait.taskType, wait.queue].some((value) =>
      value.toLowerCase().includes(query),
    );
  });
}

export interface HumanWaitQuickAction {
  label: string;
  result: Json;
  formatted: string;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Applications opt into decision buttons through reserved dashboard context. */
export function humanWaitQuickAction(context: unknown): HumanWaitQuickAction | null {
  const dashboard = objectValue(objectValue(context)?.["dashboard"]);
  const action = objectValue(dashboard?.["quickAction"]);
  const label = typeof action?.["label"] === "string" ? action["label"].trim() : "";
  if (!label || !action || !Object.hasOwn(action, "result")) return null;
  try {
    const result = action["result"] as Json;
    const formatted = JSON.stringify(result, null, 2);
    return typeof formatted === "string" ? { label, result, formatted } : null;
  } catch {
    return null;
  }
}

export interface ParsedHumanWaitResult {
  value: Json;
  formatted: string;
}

/** One parser owns both the value sent to the handler and the formatted review copy. */
export function parseHumanWaitResult(source: string): ParsedHumanWaitResult | null {
  try {
    const value = JSON.parse(source) as Json;
    return { value, formatted: JSON.stringify(value, null, 2) };
  } catch {
    return null;
  }
}

export function humanWaitResultsDirty(results: Readonly<Record<string, string>>): boolean {
  return Object.values(results).some((result) => result.trim().length > 0);
}

const demoTaskKinds = [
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
export const dashboardDemoTaskKinds: CompleteDashboardOptions<
  DashboardDemoTaskKind,
  typeof demoTaskKinds
> = demoTaskKinds;

const demoScenarios = ["order-fulfillment", "customer-onboarding", "report-publication"] as const;
export const dashboardDemoScenarios: CompleteDashboardOptions<
  DashboardDemoScenario,
  typeof demoScenarios
> = demoScenarios;

const demoFeatures = [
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
const checkedDemoFeatures: CompleteDashboardOptions<DashboardDemoFeature, typeof demoFeatures> =
  demoFeatures;

/**
 * Menu copy for every feature family the demo host can enqueue one live example of.
 *
 * The list is checked complete against the wire union, so a family added to the contract cannot
 * be forgotten here: the enqueue menu always offers every showcased feature.
 */
const demoFeatureLabels: Record<DashboardDemoFeature, string> = {
  "ingress-routing": "Ingress · immediate tagged acceptance",
  "retry-policies": "Retry policy · fixed backoff recovery",
  "durable-checkpoints": "Checkpoints · three-stage durable export",
  "durable-waits": "Durable wait · short provider cooldown",
  progress: "Progress · mutable catalog scan",
  "timing-controls": "Timing · completes within its budgets",
  cancellation: "Cancellation · cooperative self-cancel",
  "dead-letters-redrive": "Dead letter · fresh failure to redrive",
  "task-dependencies": "Dependencies · prerequisite then dependent",
  "child-workflows": "Child workflow · parent awaiting one child",
  signals: "Signal · waits for an operator delivery",
  "human-decisions": "Human decision · refund approval",
  "keyed-debounce": "Debounce · keyed replacement report",
  "keyed-throttle": "Throttle · coalesced repeats report",
  "priority-lanes": "Priority · three lanes claimed by rank",
  "batch-handlers": "Batch · three members in one digest",
  "payload-contracts": "Contract · validated v1 acceptance",
  "task-groups": "Task group · four members and three callbacks",
};

export const dashboardDemoFeatureExamples: ReadonlyArray<{
  feature: DashboardDemoFeature;
  label: string;
}> = checkedDemoFeatures.map((feature) => ({ feature, label: demoFeatureLabels[feature] }));

export interface RetryPolicyDescription {
  label: string;
  summary: string;
  exact: string;
}

export function formatRetryDelay(delayMs: number): string {
  if (delayMs >= 60_000 && delayMs % 60_000 === 0) return `${delayMs / 60_000}m`;
  if (delayMs >= 1_000 && delayMs % 1_000 === 0) return `${delayMs / 1_000}s`;
  return `${delayMs}ms`;
}

export function describeRetryPolicy(policy: RetryPolicy | null): RetryPolicyDescription {
  if (policy === null)
    return {
      label: "Default backoff",
      summary:
        "Workhorse delays retries after handler failures but retries expired leases immediately",
      exact: "No persisted retry policy",
    };
  if (policy.type === "fixed")
    return {
      label: "Fixed",
      summary: `Workhorse adds a ${formatRetryDelay(policy.delayMs)} delay before every retry`,
      exact: `Fixed delay ${policy.delayMs} ms`,
    };
  if (policy.type === "exponential")
    return {
      label: "Exponential",
      // A cap at or below the initial delay removes all growth, so say so rather than implying it.
      summary:
        policy.initialDelayMs >= policy.maxDelayMs
          ? `Every retry has the maximum ${formatRetryDelay(policy.maxDelayMs)} delay`
          : `${formatRetryDelay(policy.initialDelayMs)} × ${policy.multiplier}, capped at ${formatRetryDelay(policy.maxDelayMs)}`,
      exact: `Initial delay ${policy.initialDelayMs} ms; multiplier ${policy.multiplier}; maximum ${policy.maxDelayMs} ms`,
    };
  return {
    label: "Decorrelated jitter",
    // A cap equal to the base leaves no range to randomize, which is a deliberate demo choice.
    summary:
      policy.baseDelayMs >= policy.maxDelayMs
        ? `Every retry has the maximum ${formatRetryDelay(policy.maxDelayMs)} delay`
        : `${formatRetryDelay(policy.baseDelayMs)} base, capped at ${formatRetryDelay(policy.maxDelayMs)}`,
    exact: `Base delay ${policy.baseDelayMs} ms; maximum ${policy.maxDelayMs} ms`,
  };
}

export function describeRetryEventSource(
  source: string | null,
  policy: RetryPolicy | null,
): RetryPolicyDescription {
  if (source === "override")
    return {
      label: "Manual override",
      summary: "This retry uses a chosen delay instead of the saved policy",
      exact: "Manual retry delay override",
    };
  if (source === "legacy-handler") return describeRetryPolicy(null);
  if (source === "lease-recovery-immediate")
    return {
      label: "Immediate recovery",
      summary: "Because Workhorse saved no policy, it requeued the task immediately",
      exact: "Immediate lease-recovery compatibility default",
    };
  if (source === "execution-timeout-immediate")
    return {
      label: "Immediate retry after timeout",
      summary: "Because Workhorse saved no policy, it retried the timed-out task immediately",
      exact: "Immediate execution-timeout compatibility default",
    };
  return describeRetryPolicy(policy);
}
/** Whole days, whole hours, then minutes. A retention window is never shown as false precision. */
export function formatIdempotencyWindow(ttlMs: number): string {
  const day = 86_400_000;
  const hour = 3_600_000;
  const minute = 60_000;
  if (ttlMs >= day && ttlMs % day === 0) {
    const days = ttlMs / day;
    return days === 1 ? "24 hours" : `${days} days`;
  }
  if (ttlMs >= hour && ttlMs % hour === 0) {
    const hours = ttlMs / hour;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  if (ttlMs >= minute && ttlMs % minute === 0) {
    const minutes = ttlMs / minute;
    return minutes === 1 ? "1 minute" : `${minutes} minutes`;
  }
  return `${ttlMs} ms`;
}

/** Short digests keep the drawer readable; the full value stays available in the exact wording. */
function shortDigest(digest: string): string {
  return digest.length > 12 ? digest.slice(0, 12) : digest;
}

export interface IdempotencyDescription {
  label: string;
  summary: string;
  exact: string;
}

/**
 * State the deduplication contract in words rather than as stored field names.
 *
 * Wording is deliberately precise about what Workhorse actually guarantees: an identical repeat
 * submission within the retained window returns this same task identity instead of creating a new
 * one, and a changed request under the same key is refused rather than silently accepted.
 */
export function describeIdempotency(
  evidence: DashboardIdempotencyEvidence,
): IdempotencyDescription {
  const window = formatIdempotencyWindow(evidence.ttlMs);
  return {
    label: "Keyed",
    summary: `If you repeat this request in ${evidence.scope} within ${window}, Workhorse returns this task again`,
    exact:
      `Scope ${evidence.scope}; key digest ${evidence.keyDigest}; ` +
      `key length ${evidence.keyLength} bytes; ` +
      `request digest ${evidence.requestDigest}; retained for ${evidence.ttlMs} ms` +
      (evidence.expiresAt === null ? "" : `; retained until ${evidence.expiresAt}`) +
      ". The raw key is never stored on the event and is never shown here.",
  };
}

/** Compact one-line evidence used beside the drawer heading. */
export function idempotencyEvidenceLine(evidence: DashboardIdempotencyEvidence): string {
  const parts = [
    `scope ${evidence.scope}`,
    `key length ${evidence.keyLength}`,
    `digest ${shortDigest(evidence.keyDigest)}`,
    `request ${shortDigest(evidence.requestDigest)}`,
  ];
  return parts.join(" · ");
}
const terminalStates = new Set<string>(["succeeded", "failed", "canceled"]);

/** True for a state that can no longer change, so no operator action may be offered for it. */
export function isTerminalTaskState(state: string): boolean {
  return terminalStates.has(state);
}
export interface CancelOutcomeDescription {
  /** Short badge text. Never the raw status string. */
  label: string;
  /** One sentence an operator can act on. Complete on its own without colour or icon. */
  summary: string;
  /** Precise wording, including the external-effect caveat where it applies. */
  exact: string;
}

/**
 * Cancellation wording that matches what Workhorse actually did.
 *
 * The active case deliberately does not promise force, immediacy, or exactly-once cleanup: the
 * handler owns when it observes the signal, and external effects it already started can continue
 * until then. Saying otherwise here would be a stronger claim than the product makes.
 */
export function describeCancelOutcome(
  status: DashboardCancelStatus,
  context: { state?: string | null } = {},
): CancelOutcomeDescription {
  if (status === "canceled") {
    return {
      label: "Canceled",
      summary: "Workhorse canceled this task before it started, so no handler ran",
      exact:
        "Workhorse removed the task from dispatch and recorded an immutable canceled outcome. " +
        "No handler ran for it, so there is no external effect to reconcile.",
    };
  }
  if (status === "cancel_requested") {
    return {
      label: "Cancellation requested",
      summary: "Workhorse asked the running handler to stop when it next checks the signal",
      exact:
        "The task is still active. Cancellation is cooperative: the handler is signaled and stops " +
        "at its next check, so external effects it already started can continue until it observes " +
        "the signal. The task becomes canceled only once the handler stops.",
    };
  }
  if (status === "already_terminal") {
    return {
      label: "Already finished",
      summary: `This task had already finished${
        context.state ? ` as ${context.state}` : ""
      }, so nothing was canceled`,
      exact:
        "A terminal outcome is immutable. The recorded outcome was left exactly as it was and no " +
        "cancellation was applied.",
    };
  }
  return {
    label: "Task not found",
    summary: "Workhorse could not find this task, so it canceled nothing",
    exact: "No task matched this ID. Retention may have deleted it after it finished.",
  };
}

/**
 * How one operator result reads.
 *
 * The distinction that matters is between a request that failed and a request the server answered
 * with a deliberate refusal. A task already finished, already queued, or parked at a durable wait
 * was left alone on purpose and by design; colouring that as an error would send an operator
 * looking for a fault that does not exist. Only `failure` means no decision was reached at all.
 */
export type DashboardResultTone = "neutral" | "success" | "failure";

/** A cancellation changed durable state only when Workhorse applied or recorded one. */
export function cancelOutcomeTone(status: DashboardCancelStatus): DashboardResultTone {
  return status === "canceled" || status === "cancel_requested" ? "success" : "neutral";
}

/** Only a release moved a task's start time; every other status left the task exactly as it was. */
export function runNowOutcomeTone(status: DashboardRunNowStatus): DashboardResultTone {
  return status === "released" ? "success" : "neutral";
}

/**
 * How a live task's pending cancellation reads in a list row or drawer.
 *
 * Returns null when nothing was requested, so an untouched task keeps exactly the surface it had.
 */
export function describeCancellationRequest(
  request: DashboardCancellationRequest | null,
): CancelOutcomeDescription | null {
  if (request === null) return null;
  const described = describeCancelOutcome("cancel_requested");
  const attribution = [
    request.requestedBy === null ? null : `requested by ${request.requestedBy}`,
    request.reason === null ? null : `reason: ${request.reason}`,
  ].filter((part): part is string => part !== null);
  return {
    label: described.label,
    summary: described.summary,
    exact: `Requested at ${request.requestedAt}${
      attribution.length > 0 ? `; ${attribution.join("; ")}` : ""
    }. ${described.exact}`,
  };
}
export interface RunNowOutcomeDescription {
  /** Short badge text. Never the raw status string. */
  label: string;
  /** One sentence an operator can act on, complete without colour or icon. */
  summary: string;
  /** Precise wording, including what running now does and does not change. */
  exact: string;
}

/**
 * Run-now wording that matches what the server actually did.
 *
 * Running a scheduled task now only moves *that* task's own start time forward. It does not run the
 * handler here and now, it does not skip a retry budget, and for a task a recurring schedule
 * created it does not touch the schedule's next occurrence. Each sentence below is deliberately
 * limited to those claims, because an operator who believes more happened than did will reconcile
 * the wrong thing.
 */
export function describeRunNowOutcome(
  status: DashboardRunNowStatus,
  context: { state?: string | null } = {},
): RunNowOutcomeDescription {
  if (status === "released") {
    return {
      label: "Released to the queue",
      summary: "Workhorse moved the start time to now, so the task is ready for a worker",
      exact:
        "The scheduled start time was moved forward to now and the task is queued. Work begins " +
        "after the next claim, so this releases the task rather than running the handler here. " +
        "Nothing else about the task changed, and a recurring schedule that created it keeps its " +
        "own next occurrence.",
    };
  }
  if (status === "already_ready") {
    return {
      label: "Already queued",
      summary: "This task was already ready for a worker, so Workhorse changed nothing",
      exact:
        "The task was no longer holding a future start time when the request arrived, so it was " +
        "left exactly as it was. It is already queued or already running.",
    };
  }
  if (status === "waiting") {
    return {
      label: "Task suspended",
      summary: "Workhorse cannot release a suspended task early",
      exact: "Run now cannot end a suspension. Workhorse did not change the task.",
    };
  }
  if (status === "not_scheduled") {
    return {
      label: "Not scheduled",
      summary: `This task has no future start time${
        context.state ? ` because it is ${context.state}` : ""
      }, so nothing was released`,
      exact:
        "Only a task holding a future start time can be released early. This one holds no such " +
        "time, so it was left exactly as it was.",
    };
  }
  return {
    label: "Task not found",
    summary: "Workhorse could not find this task, so it released nothing",
    exact: "No task matched this ID. Retention may have deleted it after it finished.",
  };
}
/**
 * What an operator is told before any redrive runs.
 *
 * One sentence pair, shared by the single and the filtered confirmation, so the two cannot come to
 * describe the same durable behavior differently. It states the fact an operator has to weigh:
 * redrive does not resume a failure where it stopped, it enqueues a fresh execution, and every
 * side effect the failed attempts already produced can be produced again.
 */
export const redriveAtLeastOnceWarning =
  "Workhorse leaves each failure exactly as it is and enqueues a copy of it as a new task. The " +
  "copy starts from its first attempt, so this is another at-least-once execution: anything the " +
  "failed attempts already did to the outside world happens again.";

/** Which dead letters a filtered redrive would act on, and whether this view can ask for one. */
export interface RedriveSelection {
  queue: string | null;
  taskType: string | null;
  tags: string[];
  /** What the request would select, as one phrase naming every filter it applies. */
  selected: string;
  /** Why this view cannot redrive a selection, or null when it can. */
  unavailable: string | null;
}

/**
 * Read one task listing as a dead-letter selection.
 *
 * Workhorse selects dead letters for a filtered redrive by queue, task type, and tags. The listing
 * offers three filters beyond those, and a request that silently dropped them would redrive tasks
 * the operator is not looking at. So a view narrowed by one of them states that limit and offers no
 * batch, rather than acting on a wider selection than the screen shows. A redrive also names at most
 * one queue and one task type, so a view with several of either offers no batch.
 */
export function describeRedriveSelection(view: {
  filter: DashboardTaskFilter;
  queues: readonly string[];
  taskTypes: readonly string[];
  workers: readonly string[];
  priority: number | null;
  search: string | null;
  tags: readonly string[];
  /** False when the listing on the screen does not answer the filters that the operator selected. */
  current: boolean;
}): RedriveSelection {
  const narrowed = [
    view.workers.length === 0 ? null : "worker",
    view.priority === null ? null : "priority",
    view.search === null ? null : "search",
  ].filter((name) => name !== null);
  const several = [
    view.queues.length > 1 ? "queue" : null,
    view.taskTypes.length > 1 ? "task type" : null,
  ].filter((name) => name !== null);
  const queue = view.queues[0] ?? null;
  const taskType = view.taskTypes[0] ?? null;
  const clauses = [
    queue === null ? null : `in queue ${queue}`,
    taskType === null ? null : `of type ${taskType}`,
    view.tags.length === 0 ? null : `tagged ${view.tags.join(", ")}`,
  ].filter((clause) => clause !== null);
  return {
    queue,
    taskType,
    tags: [...view.tags],
    selected: clauses.length === 0 ? "every dead letter" : `every dead letter ${clauses.join(" ")}`,
    unavailable:
      view.filter !== "discarded"
        ? "Only the discarded listing shows dead letters, so only it can redrive a selection."
        : narrowed.length > 0
          ? `Workhorse selects dead letters by queue, task type, and tags. Clear the ${narrowed.join(
              " and ",
            )} filter to redrive this listing.`
          : several.length > 0
            ? `One redrive selects at most one queue and one task type. Select one ${several.join(
                " and one ",
              )} to redrive this listing.`
            : view.current
              ? null
              : "This list does not show the filters that you selected, so Workhorse cannot redrive it.",
  };
}

export interface RedriveOutcomeDescription {
  /** Short badge text. Never the raw status string. */
  label: string;
  /** One sentence an operator can act on, complete without colour or icon. */
  summary: string;
  /** Precise wording, including what redrive does and does not change. */
  exact: string;
}

/**
 * Redrive wording that matches what the server actually did.
 *
 * Redrive never restarts the failure an operator is looking at. The failed task keeps its outcome,
 * its attempts, and its history, and Workhorse enqueues a copy beside it. That copy is another
 * at-least-once execution, so whatever the failed attempts already did to the outside world can
 * happen again. Every sentence below is limited to those claims, because an operator who believes
 * a retry resumed where the failure stopped will reconcile the wrong thing.
 */
export function describeRedriveOutcome(
  status: DashboardRedriveStatus,
  context: { state?: string | null } = {},
): RedriveOutcomeDescription {
  if (status === "redriven") {
    return {
      label: "Redriven as a new task",
      summary: "Workhorse enqueued a copy of this failure as a new task",
      exact:
        "The failed task keeps its outcome and its history. Workhorse copied its queue, type, " +
        "input, tags, attempt budget, and retry policy into a new ready task, cleared the old " +
        "deadline, and recorded an audited link between the two. The copy starts from its first " +
        "attempt, so anything the failed attempts already did runs again.",
    };
  }
  if (status === "replayed") {
    return {
      label: "Already redriven",
      summary: "This request was already applied, so Workhorse returned the task it created then",
      exact:
        "A redrive is idempotent under the identity its request carries. This request had already " +
        "been applied, so no second copy was enqueued and the existing one is reported instead.",
    };
  }
  if (status === "eligible") {
    return {
      label: "Selected, not redriven",
      summary: "Workhorse named this task as a candidate without redriving it",
      exact:
        "The request only listed what it would act on, so nothing was enqueued and the failure " +
        "was left exactly as it was.",
    };
  }
  if (status === "not_failed") {
    return {
      label: "Not a dead letter",
      summary: `Workhorse redrove nothing because this task is ${
        context.state ?? "not a retained failure"
      }`,
      exact:
        "Only a retained task whose outcome is failed can be redriven. This one was left exactly " +
        "as it was.",
    };
  }
  return {
    label: "Task not found",
    summary: "Workhorse could not find this task, so it redrove nothing",
    exact: "No task matched this ID. Retention may have deleted it after it finished.",
  };
}

/** Only a fresh copy changed anything; every other status left its source exactly as it was. */
export function redriveOutcomeTone(status: DashboardRedriveStatus): DashboardResultTone {
  return status === "redriven" ? "success" : "neutral";
}

export interface RedriveBatchDescription extends RedriveOutcomeDescription {
  tone: DashboardResultTone;
}

function countedTasks(count: number): string {
  return count === 1 ? "1 task" : `${formatCount(count)} tasks`;
}

function enqueuedCopies(count: number): string {
  return count === 1
    ? "Workhorse enqueued 1 task as a copy of its failure"
    : `Workhorse enqueued ${formatCount(count)} tasks as copies of their failures`;
}

/**
 * What one filtered redrive did, read as a whole rather than as a list of statuses.
 *
 * Every refusal inside the page is counted and stated, because a bare success count would hide a
 * selection that mostly did nothing. Whether the filter still selects more is stated too: a
 * redriven source stays failed, so an operator who cannot tell a finished backlog from a bounded
 * page would either stop early or redrive the same page again.
 */
export function describeRedriveBatch(
  results: readonly { status: DashboardRedriveStatus }[],
  moreRemain: boolean,
): RedriveBatchDescription {
  const count = (status: DashboardRedriveStatus): number =>
    results.filter((result) => result.status === status).length;
  const redriven = count("redriven");
  const replayed = count("replayed");
  const refused = results.length - redriven - replayed;
  const remainder = [
    replayed === 0 ? null : `${countedTasks(replayed)} had already been redriven`,
    refused === 0
      ? null
      : refused === 1
        ? "1 task was no longer a dead letter"
        : `${formatCount(refused)} tasks were no longer dead letters`,
  ].filter((clause) => clause !== null);
  const more = moreRemain
    ? "More dead letters match this filter, so redrive again to continue"
    : "No dead letter matching this filter is left";
  if (results.length === 0) {
    return {
      label: "Nothing to redrive",
      summary: "No dead letter matched this filter, so Workhorse enqueued nothing",
      exact:
        "The filter selected no retained failure. Nothing was enqueued and no task was changed.",
      tone: "neutral",
    };
  }
  return {
    label: redriven === 0 ? "Redrove nothing" : `Redrove ${countedTasks(redriven)}`,
    summary:
      remainder.length === 0
        ? enqueuedCopies(redriven)
        : `${enqueuedCopies(redriven)}; ${remainder.join(" and ")}`,
    exact:
      `${more}. Each copy starts from its first attempt, so anything the failed attempts already ` +
      "did runs again. Every failure this request read keeps its own outcome and history.",
    tone: redriven === 0 ? "neutral" : "success",
  };
}

/** Every action a task row can offer. Ids are stable so the menu and its tests never drift. */
export type TaskRowActionId =
  | "inspect"
  | "copy-id"
  | "copy-args"
  | "filter-type"
  | "filter-queue"
  | "filter-worker"
  | "complete-human-wait"
  | "run-now"
  | "redrive"
  | "cancel";

export interface TaskRowAction {
  id: TaskRowActionId;
  /** What the item reads as for this row's state. Never a raw state string. */
  label: string;
  /**
   * Why this action cannot be taken for this row right now, or null when it can. A complete
   * sentence, because it is shown as the reason rather than leaving a dimmed item unexplained.
   */
  unavailable: string | null;
  /** True for an irreversible action, so the menu can mark it and confirm before applying it. */
  destructive: boolean;
}

export interface TaskRowActionGroup {
  label: string;
  actions: TaskRowAction[];
}

/**
 * Cancel wording for one list row, derived from the same facts the drawer uses.
 *
 * A terminal outcome is immutable, an already-requested cancellation is not repeated, and an active
 * task is described as cooperative rather than forced. The row never promises more than
 * `Queue.cancel` delivers, and it never offers a one-click cancel: the item opens a confirmation dialog
 * where the irreversibility is stated and an optional reason is recorded.
 */
function cancelRowAction(task: TaskActionTarget): TaskRowAction {
  const destructive = true;
  if (isTerminalTaskState(task.state)) {
    return {
      id: "cancel",
      label: "Cancel task",
      unavailable: `Because this task finished as ${task.state}, Workhorse cannot change its outcome.`,
      destructive,
    };
  }
  if (task.cancellation !== null) {
    return {
      id: "cancel",
      label: "Cancellation requested",
      unavailable:
        "Workhorse already asked the running handler to stop, so another request would change nothing.",
      destructive,
    };
  }
  if (task.state === "active") {
    return { id: "cancel", label: "Request cancellation…", unavailable: null, destructive };
  }
  if (task.state === "scheduled") {
    return {
      id: "cancel",
      label: task.wait
        ? "Cancel task at wait…"
        : task.waitName === null
          ? "Cancel scheduled task…"
          : "Cancel suspended task…",
      unavailable: null,
      destructive,
    };
  }
  if (task.state === "ready") {
    return { id: "cancel", label: "Cancel queued task…", unavailable: null, destructive };
  }
  return {
    id: "cancel",
    label: "Cancel task",
    unavailable: "This task has no live runtime, so there is nothing to cancel.",
    destructive,
  };
}

/**
 * Run-now wording for one list row, resolved against that row's own state.
 *
 * The action releases a task that is holding a future start time, and nothing else. It is offered
 * only for `scheduled`, because that is the only state where a start time is actually being waited
 * on, and it is refused for a scheduled task suspended at a durable wait: that boundary belongs to
 * the handler's own code, and pulling it forward would resume a handler earlier than it asked to be
 * resumed. Every refusal names its reason so the operator learns it here rather than from a menu
 * item that is simply dim.
 */
function runNowRowAction(task: TaskActionTarget, supported: boolean): TaskRowAction {
  const destructive = false;
  if (!supported) {
    return {
      id: "run-now",
      label: "Run now",
      unavailable: "This host does not allow the dashboard to change a task's start time.",
      destructive,
    };
  }
  if (isTerminalTaskState(task.state)) {
    return {
      id: "run-now",
      label: "Run now",
      unavailable: `Because this task finished as ${task.state}, it has no start time to move.`,
      destructive,
    };
  }
  if (task.cancellation !== null) {
    return {
      id: "run-now",
      label: "Run now",
      unavailable:
        "Because Workhorse received a cancellation request, it will not release this task early.",
      destructive,
    };
  }
  if (task.state === "active") {
    return {
      id: "run-now",
      label: "Run now",
      unavailable: "Because this task is running, it has no future start time to move.",
      destructive,
    };
  }
  if (task.state === "ready") {
    return {
      id: "run-now",
      label: "Run now",
      unavailable: "This task is ready for a worker, so it cannot start any sooner.",
      destructive,
    };
  }
  if (task.state === "scheduled") {
    if (task.waitName !== null || task.wait !== null) {
      return {
        id: "run-now",
        label: "Run now",
        unavailable: task.wait
          ? `The handler requested the durable wait ${task.wait.name}, so the dashboard cannot shorten it.`
          : "The dashboard cannot resume a suspended task early.",
        destructive,
      };
    }
    return { id: "run-now", label: "Run now", unavailable: null, destructive };
  }
  return {
    id: "run-now",
    label: "Run now",
    unavailable: "This task holds no start time, so there is nothing to bring forward.",
    destructive,
  };
}

/**
 * Redrive wording for one list row, resolved against that row's own state.
 *
 * Only a task that finished as failed is a dead letter, so only such a row can be redriven. The
 * label says "as a new task" everywhere it appears, because redrive never restarts the failure an
 * operator is looking at: the original stays failed and a copy is enqueued beside it.
 */
function redriveRowAction(task: TaskActionTarget): TaskRowAction {
  const destructive = false;
  if (task.state === "failed") {
    return { id: "redrive", label: "Redrive as a new task…", unavailable: null, destructive };
  }
  if (isTerminalTaskState(task.state)) {
    return {
      id: "redrive",
      label: "Redrive as a new task",
      unavailable: `Only a task that finished as failed is a dead letter, and this one is ${task.state}.`,
      destructive,
    };
  }
  return {
    id: "redrive",
    label: "Redrive as a new task",
    unavailable: "This task has not finished, so Workhorse has no failure to redrive.",
    destructive,
  };
}

function completeHumanWaitRowAction(task: TaskActionTarget, supported: boolean): TaskRowAction {
  const quickAction = task.humanWait?.quickAction ?? null;
  if (!task.humanWait) {
    return {
      id: "complete-human-wait",
      label: "Complete human decision",
      unavailable: "This task is not waiting for a human decision.",
      destructive: false,
    };
  }
  if (!quickAction) {
    return {
      id: "complete-human-wait",
      label: "Complete human decision",
      unavailable: "This decision has no application-defined quick action.",
      destructive: false,
    };
  }
  return {
    id: "complete-human-wait",
    label: `${quickAction.label}…`,
    unavailable: supported
      ? null
      : "This dashboard is read-only, so it cannot complete the human decision.",
    destructive: false,
  };
}

/**
 * What the connected host is able to do, so the menu can state a capability limit as a reason
 * rather than by quietly dropping an item.
 */
export type TaskActionTarget = Pick<
  DashboardTaskRow,
  | "id"
  | "type"
  | "queue"
  | "state"
  | "workerId"
  | "lastWorkerId"
  | "cancellation"
  | "waitName"
  | "wait"
> & { payload?: unknown; humanWait: TaskActionHumanWait | null };

/**
 * A pending human decision as an action reads it.
 *
 * A listing row names its quick action without the context, so the action loads the task detail
 * before it asks for confirmation. The task detail already holds the context and passes it along.
 */
export interface TaskActionHumanWait extends DashboardTaskRowHumanWait {
  context?: unknown;
}

/** What the connected host can do, so unavailable actions explain the capability limit. */
export interface TaskRowActionCapabilities {
  /** True when the host exposes `runTaskNow`. */
  runNow: boolean;
  /** True when the host lets this operator complete a human decision. */
  completeHumanWait?: boolean;
}

/**
 * The action menu offered for one task row, grouped and already resolved against its state.
 *
 * Everything is kept in the menu whether or not it applies, and an inapplicable action carries the
 * reason it cannot be taken. An operator learns why a task cannot be canceled from the same place
 * they would have canceled it, rather than from a menu that silently changes shape row by row. A
 * capability the host does not offer is treated the same way, so a read-only host reads as a stated
 * limit rather than as a missing feature.
 */
export function taskRowActionGroups(
  task: TaskActionTarget,
  capabilities: TaskRowActionCapabilities = { runNow: true, completeHumanWait: true },
): TaskRowActionGroup[] {
  const worker = task.workerId ?? task.lastWorkerId;
  return [
    {
      label: "Task",
      actions: [
        { id: "inspect", label: "Open details", unavailable: null, destructive: false },
        { id: "copy-id", label: "Copy task id", unavailable: null, destructive: false },
        {
          id: "copy-args",
          label: "Copy input",
          unavailable:
            task.payload === undefined || task.payload === null
              ? "This task stored no input, so there is nothing to copy."
              : null,
          destructive: false,
        },
      ],
    },
    {
      label: "Filter tasks",
      actions: [
        { id: "filter-type", label: `Only ${task.type}`, unavailable: null, destructive: false },
        {
          id: "filter-queue",
          label: `Only queue ${task.queue}`,
          unavailable: null,
          destructive: false,
        },
        {
          id: "filter-worker",
          label: worker === null ? "Only this worker" : `Only worker ${worker}`,
          unavailable:
            worker === null
              ? "This task has no claim record, so there is no worker to filter by."
              : null,
          destructive: false,
        },
      ],
    },
    {
      label: "Change task",
      actions: [
        completeHumanWaitRowAction(task, capabilities.completeHumanWait !== false),
        runNowRowAction(task, capabilities.runNow),
        redriveRowAction(task),
        cancelRowAction(task),
      ],
    },
  ];
}
export type DurableBoundaryState = "saved" | "blocked" | "not-reached" | "pending";

export interface DurableBoundaryDescription {
  state: DurableBoundaryState;
  /** Short text badge. Carries the state on its own, so colour stays decoration. */
  label: string;
  /** One sentence that is true without reading any other part of the drawer. */
  summary: string;
}

/**
 * State of one declared stage.
 *
 * A stage after a persistent blocking boundary is reported as never reached rather than as
 * waiting to run, because no future attempt can get there.
 */
export function describeDurableBoundary(input: {
  stepIndex: number;
  hasCheckpoint: boolean;
  persistentFailureAfterStepIndex: number | null;
}): DurableBoundaryDescription {
  const blockedAfter = input.persistentFailureAfterStepIndex;
  if (input.hasCheckpoint) {
    if (blockedAfter !== null && input.stepIndex === blockedAfter) {
      return {
        state: "blocked",
        label: "Intentionally blocked between stages",
        summary: "Workhorse saved the checkpoint, but the seeded failure stops every later stage.",
      };
    }
    return {
      state: "saved",
      label: "Checkpoint saved",
      summary: "Workhorse saved this output and reuses it in every later attempt.",
    };
  }
  if (blockedAfter !== null && input.stepIndex > blockedAfter) {
    return {
      state: "not-reached",
      label: "Not reached",
      summary: "Because an earlier stage blocks the task, no attempt can reach this stage.",
    };
  }
  return {
    state: "pending",
    label: "No checkpoint yet",
    summary: "Workhorse has not saved an output for this stage yet.",
  };
}

export type TaskResultState = "succeeded" | "failed" | "canceled" | "pending";

export interface TaskResultDescription {
  state: TaskResultState;
  /** Badge text. Never the raw stored state and never colour-dependent. */
  label: string;
  /** One sentence stating what the stored evidence does and does not prove. */
  summary: string;
  /** Heading for the stored JSON value, or null when there is no final value to show. */
  valueLabel: string | null;
  /** Shown instead of a value, so an empty state never renders an invented value. */
  emptyLabel: string | null;
}

export interface TaskResultEvidence {
  description: TaskResultDescription;
  value: unknown;
}

/**
 * Final outcome of one task, described from the stored terminal row only.
 *
 * A live or scheduled task has no final outcome, and that is stated plainly rather than shown as
 * an empty result. A scheduled retry may still carry the error from its latest finished attempt,
 * which is labelled as an attempt error, never as a terminal one.
 */
export function describeTaskResult(input: {
  state: string;
  hasOutcome: boolean;
  outcomeState: string | null;
  hasResultValue: boolean;
  hasErrorValue: boolean;
  blockedByPersistentFailure: boolean;
}): TaskResultDescription {
  const terminal = input.hasOutcome ? (input.outcomeState ?? input.state) : null;
  if (terminal === "succeeded") {
    return {
      state: "succeeded",
      label: "Succeeded",
      summary: "The task succeeded, and Workhorse saved this final result.",
      valueLabel: input.hasResultValue ? "Final result" : null,
      emptyLabel: input.hasResultValue
        ? null
        : "This task returned no value, so no final result was stored.",
    };
  }
  if (terminal === "failed" || terminal === "canceled") {
    const failed = terminal === "failed";
    return {
      state: failed ? "failed" : "canceled",
      label: failed ? "Failed" : "Canceled",
      summary: failed
        ? "The task used every attempt and failed, so it produced no result."
        : "The task was canceled before it produced a result.",
      valueLabel: input.hasErrorValue ? "Terminal error" : null,
      emptyLabel: input.hasErrorValue
        ? null
        : failed
          ? "No error value was stored with the terminal failure."
          : "No error value was stored with the cancellation.",
    };
  }
  return {
    state: "pending",
    label: "No final outcome yet",
    summary: input.blockedByPersistentFailure
      ? "This demo fails every attempt. Workhorse records a final failure after the task uses its retry budget."
      : "This task has not finished, so no final result or terminal error exists yet.",
    valueLabel: input.hasErrorValue ? "Latest attempt error" : null,
    emptyLabel: input.hasErrorValue
      ? null
      : "No attempt has failed yet, so there is nothing to show.",
  };
}

/** Derive drawer evidence from the real nullable PostgreSQL projection. */
export function readTaskResultEvidence(input: {
  state: string;
  outcome: { state: string; result: unknown; error: unknown; resultOmitted?: boolean } | null;
  runtimeError: unknown;
  currentError: unknown;
  blockedByPersistentFailure: boolean;
}): TaskResultEvidence {
  const terminalValue =
    input.outcome?.state === "succeeded" ? input.outcome.result : input.outcome?.error;
  const pendingValue = input.runtimeError ?? input.currentError;
  const value = input.outcome !== null ? terminalValue : pendingValue;
  // A result the drawer withheld arrives as null, and describing it as nothing stored would be
  // false: the value exists and its size is reported beside it.
  const withheld = input.outcome?.state === "succeeded" && input.outcome.resultOmitted === true;
  const hasValue = withheld || (value !== null && value !== undefined);
  const description = describeTaskResult({
    state: input.state,
    hasOutcome: input.outcome !== null,
    outcomeState: input.outcome?.state ?? null,
    hasResultValue: input.outcome?.state === "succeeded" && hasValue,
    hasErrorValue: input.outcome?.state !== "succeeded" && hasValue,
    blockedByPersistentFailure: input.blockedByPersistentFailure,
  });
  return {
    description,
    value: description.valueLabel === null ? undefined : value,
  };
}
