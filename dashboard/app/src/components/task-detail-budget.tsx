import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { Code, Group, Stack, Text } from "@mantine/core";
import { formatCount } from "../count-format.js";
import { formatExact } from "../preferences.js";
import { DrawerSection, type TaskEvent } from "./task-detail-overview.js";

type ClaimBudget = NonNullable<DashboardTaskDetail["claimBudget"]>;

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validBudget(
  value: unknown,
): value is Pick<ClaimBudget, "name" | "cost"> & Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    value.name.trim() !== "" &&
    "cost" in value &&
    positiveInteger(value.cost)
  );
}

function tokens(count: number): string {
  return `${formatCount(count)} ${count === 1 ? "token" : "tokens"}`;
}

function recordedRate(limit: unknown, interval: unknown, burst: unknown) {
  if (!positiveInteger(limit) || !positiveInteger(interval) || !positiveInteger(burst)) return null;
  const period = interval < 1_000 ? `${interval} ms` : `${interval / 1_000} s`;
  return { refill: `${tokens(limit)} every ${period}`, burst };
}

function timestamp(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? formatExact(value)
    : null;
}

function currentStatus({ cost, current }: ClaimBudget) {
  if (current?.defined === false) {
    return { reason: "No policy is defined. This budget adds no limit." };
  }
  if (current?.defined !== true) return { reason: "Current budget status is unknown." };

  const { rateLimit, rateIntervalMs, burst, availableTokens, maxActive } = current;
  const rate = recordedRate(rateLimit, rateIntervalMs, burst);
  const available =
    rate && (availableTokens === 0 || positiveInteger(availableTokens)) ? availableTokens : null;
  const limits = [
    rate
      ? `${rate.refill} · burst ${formatCount(rate.burst)}`
      : rateLimit === null
        ? "No rate limit"
        : null,
    available !== null ? `${tokens(available)} available` : null,
    positiveInteger(maxActive) ? `up to ${formatCount(maxActive)} active` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const cooldown = rate && timestamp(current.cooldownUntil);
  if (rate && burst !== null && cost > burst) {
    return { reason: "The cost exceeds the burst. A refill cannot cover the cost.", limits };
  }
  if (cooldown || (available !== null && available < cost)) {
    const refill = timestamp(current.tokensReadyAt);
    return {
      reason: cooldown
        ? `Cooldown stops refill until ${cooldown}.`
        : "Not enough tokens for the full cost.",
      limits,
      estimate: refill
        ? `Estimated refill for the full cost: ${refill}. This is not a start time.`
        : null,
    };
  }
  if (positiveInteger(maxActive) && current.atCapacity === true) {
    return { reason: "The budget has reached its concurrency limit.", limits };
  }
  return { reason: "No confirmed blocker in this budget.", limits };
}

export function ClaimBudgetSection({ task }: { task: DashboardTaskDetail }) {
  const budget = task.claimBudget;
  if (!validBudget(budget)) return null;
  const status = task.identity.state === "ready" ? currentStatus(budget) : null;
  return (
    <DrawerSection id="claim-budget-heading" title="Claim budget">
      <Stack gap={4}>
        <Group gap="xs">
          <Code className="task-drawer__evidence-value">{budget.name}</Code>
          <Text size="xs">Cost {tokens(budget.cost)}</Text>
        </Group>
        {status ? (
          <Text size="sm" fw={600}>
            {status.reason}
          </Text>
        ) : null}
        {status?.limits ? (
          <Text size="xs" c="dimmed">
            {status.limits}
          </Text>
        ) : null}
        {status?.estimate ? <Text size="xs">{status.estimate}</Text> : null}
      </Stack>
    </DrawerSection>
  );
}

export function waitLabel(ms: number): string {
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${Math.floor(ms / 100) / 10} s`;
  const seconds = Math.floor(ms / 1_000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (minutes < 60) return `${minutes} min${seconds % 60 ? ` ${seconds % 60} s` : ""}`;
  if (hours < 48) return `${hours} hr${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
  return `${Math.floor(hours / 24)} days${hours % 24 ? ` ${hours % 24} hr` : ""}`;
}

export function recordedBudget(event: TaskEvent) {
  const details = event.details;
  if (
    event.type !== "claimed" ||
    !details ||
    typeof details !== "object" ||
    !("claim_budget" in details)
  )
    return null;
  const budget = details.claim_budget;
  if (!validBudget(budget)) return null;
  const { name, cost, ready_wait_ms: wait, rate_wait_ms: shortage } = budget;
  const rate = recordedRate(budget.rate_limit, budget.rate_interval_ms, budget.burst);
  const waited = wait === 0 || positiveInteger(wait);
  return {
    name,
    cost: tokens(cost),
    refill: rate?.refill,
    burst: rate && tokens(rate.burst),
    wait: waited ? waitLabel(wait) : null,
    shortage:
      waited && rate && positiveInteger(shortage) && shortage <= wait ? waitLabel(shortage) : null,
  };
}
