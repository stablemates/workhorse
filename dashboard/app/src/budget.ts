import type { DashboardBudgetSummary } from "@stablemates/workhorse-dashboard-server/wire";
import { formatCount } from "./count-format.js";

export const budgetCappedFootnote =
  "Budget pressure uses a bounded sample, so budget counts and blocked task counts are lower bounds.";

function intervalLabel(intervalMs: number): string {
  if (intervalMs % 60_000 === 0) return `${intervalMs / 60_000}m`;
  if (intervalMs % 1_000 === 0) return `${intervalMs / 1_000}s`;
  return `${intervalMs}ms`;
}

/** The concurrency half of a budget row: active over limit, or a dash when it has no cap. */
export function describeBudgetLimit(budget: DashboardBudgetSummary): {
  label: string;
  title: string;
} {
  if (budget.maxActive === null) {
    return {
      label: "—",
      title: "This budget limits start rate only; it does not cap active tasks.",
    };
  }
  return {
    label: `${formatCount(budget.active)} / ${formatCount(budget.maxActive)}`,
    title: `${formatCount(budget.active)} unexpired active tasks across every queue naming this budget, out of ${formatCount(budget.maxActive)} allowed.`,
  };
}

/** The rate half of a budget row: the bucket definition and its refilled tokens. */
export function describeBudgetRate(budget: DashboardBudgetSummary): {
  label: string;
  title: string;
} {
  if (budget.rate === null) {
    return {
      label: "—",
      title: "This budget caps active tasks only; it does not limit start rate.",
    };
  }
  const tokens =
    budget.availableTokens === null
      ? ""
      : ` · ${formatCount(Math.floor(budget.availableTokens))} tokens`;
  return {
    label: `${formatCount(budget.rate.limit)}/${intervalLabel(budget.rate.intervalMs)} · burst ${formatCount(budget.rate.burst)}${tokens}`,
    title: `All queues that name this budget share the same bucket. Tokens per ${intervalLabel(
      budget.rate.intervalMs,
    )}: ${formatCount(budget.rate.limit)}. Maximum tokens: ${formatCount(budget.rate.burst)}.`,
  };
}

/** Whether the budget refuses the next start, and how much sampled ready work waits on it. */
export function describeBudgetBlocked(budget: DashboardBudgetSummary): {
  label: string;
  title: string;
  blocking: boolean;
} {
  if (budget.blockedReady === 0) {
    return { label: "0", title: "No sampled ready task waits on this budget.", blocking: false };
  }
  const requirements = [];
  if (budget.maxActive !== null) requirements.push("a free concurrency slot");
  if (budget.rate !== null) requirements.push("enough tokens to pay its full cost");
  const next =
    budget.rate !== null && budget.nextEligibleAt !== null
      ? ` One token is available at ${budget.nextEligibleAt}.`
      : "";
  return {
    label: formatCount(budget.blockedReady),
    title: `Sampled ready tasks across queues that wait on this budget: ${formatCount(budget.blockedReady)}. Each start needs ${requirements.join(" and ")}.${next}`,
    blocking: true,
  };
}
