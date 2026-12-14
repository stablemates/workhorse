import { CaretRight, Check, X } from "@phosphor-icons/react";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { readDashboardIdempotencyEvidence } from "@stablemates/workhorse-dashboard-server/wire";
import { Fragment, useState, type ReactNode } from "react";
import { formatCount } from "../count-format.js";
import { eventDetailSummary } from "../event-presentation.js";
import { formatClock, formatDuration, formatExact } from "../preferences.js";
import { recordedBudget, waitLabel } from "./task-detail-budget.js";
import {
  boundaryEventPresentation,
  eventDetail,
  genericEventLabel,
  type TaskEvent,
} from "./task-detail-overview.js";
import { cancelEventDescription, retryEventDescription } from "./task-detail-relations.js";

type Attempt = DashboardTaskDetail["attempts"][number];
type Budget = NonNullable<ReturnType<typeof recordedBudget>>;

const outcomes: Record<string, string> = {
  succeeded: "succeeded",
  failed: "failed",
  retry_scheduled: "retry",
  execution_timed_out: "timeout",
  lease_expired: "lease_expired",
  canceled: "canceled",
};

const suspensions = new Set([
  "wait_scheduled",
  "signal_waiting",
  "human_wait_created",
  "checkpoint_permit_scheduled",
  "child_created",
  "children_created",
  "released",
]);

const scheduleUnchanged = new Set([
  "throttled",
  "debounce_rejected",
  "signal_rejected",
  "human_wait_rejected",
  "parent_linked",
]);

function elapsedTime(ms: number) {
  return ms < 60_000 ? formatDuration(ms) : waitLabel(ms);
}

function executionTime(event: TaskEvent, claim?: TaskEvent, attempt?: Attempt) {
  if (event.type !== "succeeded" && event.type !== "failed" && event.type !== "retry_scheduled")
    return null;
  if (!claim || !attempt || outcomes[event.type] !== attempt.outcome) return null;
  const fence = eventDetail(event, "fence_token");
  if (fence !== null || event.type === "succeeded") {
    if (!fence || !/^\d+$/.test(fence) || eventDetail(claim, "fence_token") !== fence) return null;
  } else {
    const recordedAt = Date.parse(claim.occurredAt);
    if (
      eventDetail(claim, "worker_id") !== attempt.workerId ||
      attempt.finishedAt !== event.occurredAt ||
      !(Date.parse(attempt.claimedAt) <= recordedAt && recordedAt <= Date.parse(attempt.finishedAt))
    )
      return null;
  }
  return Number.isFinite(attempt.executionMs) && attempt.executionMs >= 0
    ? elapsedTime(attempt.executionMs)
    : null;
}

function shortReason(error: unknown): string | null {
  if (typeof error === "string") {
    const firstLine = error.trim().split(/[\r\n]/, 1)[0]!;
    return firstLine.length > 100 ? `${firstLine.slice(0, 100)}…` : firstLine || null;
  }
  if (error && typeof error === "object") {
    if ("message" in error && typeof error.message === "string" && error.message.trim())
      return shortReason(error.message);
    if ("name" in error && typeof error.name === "string") return shortReason(error.name);
  }
  return null;
}

function eventReason(event: TaskEvent, attempt?: Attempt) {
  const details = event.details;
  const error = details && typeof details === "object" && "error" in details ? details.error : null;
  return (
    shortReason(eventDetail(event, "reason")) ?? shortReason(error) ?? shortReason(attempt?.error)
  );
}

function permitWaits(events: TaskEvent[]) {
  const waits = new Map<TaskEvent, string>();
  let pending: TaskEvent | undefined;
  let promotion: TaskEvent | undefined;
  for (const event of events) {
    if (event.type === "checkpoint_permit_scheduled") {
      pending = event;
      promotion = undefined;
      continue;
    }
    if (!pending) continue;
    if (
      scheduleUnchanged.has(event.type) ||
      (event.type === "signal_received" && eventDetail(event, "mode") === "inbox")
    )
      continue;
    if (event.type === "promoted" && event.attempt === pending.attempt && !promotion) {
      promotion = event;
      continue;
    }
    if (
      event.type === "checkpoint_permit_elapsed" &&
      pending.attempt != null &&
      event.attempt === pending.attempt &&
      eventDetail(event, "reason") === "due"
    ) {
      const start = pending;
      const matches = ["fence_token", "name", "budget", "cost", "denial_count"].every((key) => {
        const value = eventDetail(start, key);
        return value && value === eventDetail(event, key);
      });
      const duration = Date.parse(event.occurredAt) - Date.parse(start.occurredAt);
      if (matches && duration > 0) waits.set(promotion ?? event, waitLabel(duration));
    }
    pending = undefined;
  }
  return waits;
}

function history(task: DashboardTaskDetail) {
  const waits = permitWaits(task.events);
  const attempts = new Map(task.attempts?.map((attempt) => [attempt.attempt, attempt]));
  const started = new Set(attempts.keys());
  for (const event of task.events) {
    const closed = event.type !== "canceled" && Object.hasOwn(outcomes, event.type);
    if (event.attempt != null && (event.type === "claimed" || closed)) started.add(event.attempt);
  }
  const claims = new Map<number, { event: TaskEvent | undefined; count: number }>();
  const numbers = new Set<number>();
  let claimCount = 0;
  let pendingRetry: TaskEvent | undefined;
  const rows = task.events.map((event, index) => {
    const previous = task.events[index - 1];
    const delay =
      event.type === "promoted" &&
      pendingRetry?.attempt != null &&
      event.attempt === pendingRetry.attempt + 1
        ? Date.parse(event.occurredAt) - Date.parse(pendingRetry.occurredAt)
        : null;
    if (
      event.type === "retry_scheduled" ||
      ((event.type === "lease_expired" || event.type === "execution_timed_out") &&
        eventDetail(event, "next_state") === "scheduled")
    ) {
      pendingRetry = event;
    } else if (!scheduleUnchanged.has(event.type)) {
      pendingRetry = undefined;
    }
    const number =
      event.type !== "promoted" && event.attempt != null && started.has(event.attempt)
        ? event.attempt
        : null;
    const key = number === null || numbers.has(number) ? event.id : `attempt-${number}`;
    if (number !== null) numbers.add(number);
    const claim = number === null ? undefined : claims.get(number);
    if (claim && suspensions.has(event.type)) claim.event = undefined;
    const ordinal = event.type === "claimed" ? (claim?.count ?? 0) + 1 : null;
    if (ordinal !== null) {
      claimCount++;
      if (number !== null) claims.set(number, { event, count: ordinal });
    }
    const outcome = Object.hasOwn(outcomes, event.type) ? outcomes[event.type] : undefined;
    const attempt = number !== null && outcome ? attempts.get(number) : undefined;
    return {
      event,
      number,
      key,
      ordinal,
      outcome,
      budget: recordedBudget(event),
      reason: eventReason(event, attempt),
      execution: executionTime(event, claim?.event, attempt),
      adjacent: previous === claim?.event,
      permitWait: waits.get(event),
      promotionWait: delay !== null && delay >= 0 ? elapsedTime(delay) : null,
    };
  });
  const latest = Math.max(...numbers);
  const enqueue = task.events.find((event) => event.type === "enqueued");
  const complete =
    !task.truncated.events &&
    !task.truncated.attempts &&
    enqueue !== undefined &&
    eventDetail(enqueue, "tier") !== "fast" &&
    numbers.size === latest &&
    claims.size === latest &&
    [...attempts.keys()].every((number) => numbers.has(number));
  const groups: { number: number | null; rows: typeof rows; attempt?: Attempt; key: string }[] = [];
  for (const row of rows) {
    if (!complete) row.ordinal = null;
    const last = groups.at(-1);
    const previous = groups.at(-2);
    if (last && last.number === row.number) {
      last.rows.push(row);
    } else if (row.number !== null && last?.number === null && previous?.number === row.number) {
      previous.rows.push(...last.rows, row);
      groups.pop();
    } else {
      const { number, key } = row;
      groups.push({
        number,
        rows: [row],
        key,
        attempt: number === null ? undefined : attempts.get(number),
      });
    }
  }
  const repeated = [...claims].filter(([, claim]) => claim.count > 1);
  return { groups, numbers, claimCount, repeated, latest, complete };
}

type Group = ReturnType<typeof history>["groups"][number];
type Row = Group["rows"][number];

function Details({
  label = "Details",
  eventLabel,
  fields,
}: {
  label?: string;
  eventLabel?: string;
  fields: Record<string, string | null | undefined>;
}) {
  return (
    <details className="boundary-timeline__details">
      <summary aria-label={eventLabel && `${eventLabel} details`}>
        <CaretRight aria-hidden />
        {label}
      </summary>
      <dl>
        {Object.entries(fields).map(
          ([key, value]) =>
            value && (
              <div key={key}>
                <dt>{key}</dt>
                <dd>{value}</dd>
              </div>
            ),
        )}
      </dl>
    </details>
  );
}

function BudgetDetails({ budget }: { budget: Budget }) {
  return (
    <Details
      label="Budget details"
      fields={{
        Budget: budget.shortage ? null : budget.name,
        "Claim cost": budget.cost,
        "Refill rate": budget.refill,
        Burst: budget.burst,
      }}
    />
  );
}

function Interval({
  elapsed,
  label,
  outcome,
  children,
}: {
  elapsed: string;
  label: string;
  outcome?: string;
  children?: ReactNode;
}) {
  return (
    <div className="boundary-timeline__row boundary-timeline__interval" data-outcome={outcome}>
      <span className="boundary-timeline__elapsed">{elapsed}</span>
      <div>
        {label}
        {children}
      </div>
    </div>
  );
}

function diagnostics(event: TaskEvent) {
  if (event.type === "enqueued") return eventDetailSummary(readDashboardIdempotencyEvidence(event));
  const { details } = event;
  if (!details || typeof details !== "object") return eventDetailSummary(details);
  const {
    worker_id: _worker,
    fence_token: _fence,
    claim_budget: _budget,
    error: _error,
    ...rest
  } = details as Record<string, unknown>;
  return eventDetailSummary(rest);
}

function OutcomeIcon({ outcome }: { outcome?: string }) {
  if (!outcome || outcome === "canceled") return null;
  const Icon = outcome === "succeeded" ? Check : X;
  return <Icon weight="bold" aria-hidden />;
}

function EventRow({ task, row }: { task: DashboardTaskDetail; row: Row }) {
  const { event, ordinal, outcome, budget, execution, promotionWait, reason } = row;
  const retry = retryEventDescription(event, task.identity.retryPolicy ?? null);
  const cancel = cancelEventDescription(event);
  const permit =
    event.type === "checkpoint_permit_scheduled" || event.type === "checkpoint_permit_elapsed";
  const enqueued = event.type === "enqueued";
  const state = enqueued && eventDetail(event, "state");
  const requestedBy = eventDetail(event, "requested_by");
  const summary = [
    state && genericEventLabel(state),
    ordinal && `Claim ${ordinal}`,
    eventDetail(event, "name"),
    requestedBy && `by ${requestedBy}`,
    permit &&
      `budget ${eventDetail(event, "budget")} · cost ${eventDetail(event, "cost")} · denials ${eventDetail(event, "denial_count")} · wake time ${formatExact(eventDetail(event, "wake_at"))}`,
    reason,
    retry?.text,
    cancel?.text,
  ]
    .filter(Boolean)
    .join(" · ");
  const label = boundaryEventPresentation[event.type]?.label ?? genericEventLabel(event.type);
  return (
    <>
      {promotionWait && <Interval elapsed={promotionWait} label="Time until promotion" />}
      {row.permitWait && <Interval elapsed={row.permitWait} label="Waiting for permit" />}
      {budget?.wait && (
        <Interval elapsed={budget.wait} label="Waiting for claim">
          {budget.shortage && (
            <p>
              The <code>{budget.name}</code> budget lacked tokens for{" "}
              <strong>at least {budget.shortage}</strong> of this wait.
            </p>
          )}
          <BudgetDetails budget={budget} />
        </Interval>
      )}
      {execution && (
        <Interval
          elapsed={execution}
          label={row.adjacent ? "Executing" : "Execution since final claim"}
          outcome={outcome}
        />
      )}
      <div
        className="boundary-timeline__row boundary-timeline__event"
        data-event={event.type}
        data-outcome={outcome}
      >
        <time dateTime={event.occurredAt} title={formatExact(event.occurredAt)}>
          {formatClock(event.occurredAt)}
        </time>
        <span className="boundary-timeline__mark">
          <OutcomeIcon outcome={outcome} />
        </span>
        <div className="boundary-timeline__stamp">
          <div className="boundary-timeline__label">
            <strong>{label}</strong>
            {summary && <small>{summary}</small>}
          </div>
          <Details
            eventLabel={label}
            fields={{
              Timestamp: event.occurredAt,
              Worker: eventDetail(event, "worker_id"),
              "Fence token": eventDetail(event, "fence_token"),
              "Run at": enqueued ? eventDetail(event, "run_at") : null,
              Retry: retry?.title,
              Cancellation: cancel?.title,
              Evidence: diagnostics(event),
            }}
          />
          {budget && !budget.wait && <BudgetDetails budget={budget} />}
        </div>
      </div>
    </>
  );
}

function AttemptGroup({
  group,
  latest,
  children,
}: {
  group: Group;
  latest: boolean;
  children: ReactNode;
}) {
  const [manual, setManual] = useState<boolean>();
  const open = manual ?? latest;
  const end = group.rows.find((row) => row.outcome);
  const outcome = end?.outcome ?? group.attempt?.outcome;
  const waits = group.rows.flatMap((row) => (row.budget?.wait ? [row.budget.wait] : []));
  const summary = [
    waits.length === 1 && `${waits[0]} wait`,
    end?.execution && `${end.execution} run`,
    end?.reason ?? shortReason(group.attempt?.error),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <details
      className="boundary-timeline__attempt"
      open={open}
      onToggle={(event) => {
        if (event.currentTarget.open !== open) setManual(event.currentTarget.open);
      }}
    >
      <summary className="boundary-timeline__row">
        <span className="boundary-timeline__arrow">
          <CaretRight aria-hidden />
        </span>
        <span className="boundary-timeline__title">
          <strong>Attempt {group.number}</strong>
          {outcome && (
            <span className="boundary-timeline__tag" data-outcome={outcome}>
              <OutcomeIcon outcome={outcome} />
              {outcome === "retry" ? "Failed" : genericEventLabel(end?.event.type ?? outcome)}
            </span>
          )}
        </span>
        {summary && <span className="boundary-timeline__collapsed">{summary}</span>}
        {open && !end && group.attempt?.error != null && (
          <small className="boundary-timeline__reason">{shortReason(group.attempt.error)}</small>
        )}
      </summary>
      {children}
    </details>
  );
}

export function BoundaryTimeline({ task }: { task: DashboardTaskDetail }) {
  if (task.events.length === 0) return null;
  const { groups, numbers, claimCount, repeated, latest, complete } = history(task);
  const firstSuccess =
    complete &&
    latest === 1 &&
    task.identity.state === "succeeded" &&
    task.events.some((event) => event.attempt === 1 && event.type === "succeeded");
  const counts = [
    numbers.size && `${formatCount(numbers.size)} ${numbers.size === 1 ? "attempt" : "attempts"}`,
    claimCount && `${formatCount(claimCount)} ${claimCount === 1 ? "claim" : "claims"}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <section key={task.identity.id} className="boundary-timeline">
      <header>
        <strong>Task history</strong>
        {counts && (
          <small>
            {!complete && "Shown: "}
            {counts}
          </small>
        )}
      </header>
      {task.truncated.events && (
        <p>
          This task recorded more events than the drawer shows. These are its most recent ones; the
          event feed filtered by this task holds the rest.
        </p>
      )}
      <div className="boundary-timeline__rows">
        {groups.map((group) => {
          const rows = group.rows.map((row) => (
            <EventRow key={row.event.id} task={task} row={row} />
          ));
          return group.number === null || firstSuccess ? (
            <Fragment key={group.key}>{rows}</Fragment>
          ) : (
            <AttemptGroup key={group.key} group={group} latest={group.number === latest}>
              {rows}
            </AttemptGroup>
          );
        })}
      </div>
      {repeated.length > 0 && (
        <p>
          {!complete
            ? "This history shows more than one claim for the same attempt."
            : repeated.length === 1
              ? `Attempt ${repeated[0]![0]} has ${formatCount(repeated[0]![1].count)} claims.`
              : `Attempts ${repeated.map(([number]) => number).join(", ")} each have more than one claim.`}{" "}
          A suspension releases the lease but keeps the attempt open. Each claim has a different
          fence token.
        </p>
      )}
    </section>
  );
}
