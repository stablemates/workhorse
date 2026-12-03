import type {
  DashboardQueuesPage,
  DashboardQueueTier,
} from "@stablemates/workhorse-dashboard-server/wire";
import {
  ActionIcon,
  Button,
  Code,
  Group,
  Loader,
  Paper,
  ScrollArea,
  Stack,
  Switch,
  Table,
  Text,
} from "@mantine/core";
import { DotsThreeVertical } from "@phosphor-icons/react";
import { Menu } from "../dropdown-activity.js";
import {
  concurrencyCappedFootnote,
  describeConcurrencyBlocked,
  describeConcurrencyKeys,
  describeConcurrencyLimit,
} from "../concurrency-policy.js";
import { describeRateLimit, describeRateThrottle, rateLimitCappedFootnote } from "../rate-limit.js";
import { BudgetsTable, budgetCappedFootnote } from "../budgets-table.js";
import { ExplainedValue } from "../components/explained-value.js";
import { warningTextColor } from "../status-colors.js";
import {
  describeQueueTier,
  queueTierActions,
  type QueueTierActionId,
  type QueueTierCapabilities,
} from "../queue-tier.js";
import { EmptyState, PageHeader } from "../components/task-list.js";
import { HelpButton } from "../components/help-button.js";
import { formatCount } from "../count-format.js";

export function QueuesPage({
  data,
  togglingQueue,
  purgingQueue,
  confirmingQueue,
  setQueuePaused,
  setConfirmingQueue,
  purgeQueue,
  changingQueue,
  changingQueueHistory = null,
  tierCapabilities,
  setQueueTier,
  setQueueHistory,
}: {
  data: DashboardQueuesPage;
  togglingQueue: string | null;
  purgingQueue: string | null;
  confirmingQueue: string | null;
  setQueuePaused: (queue: string, paused: boolean) => void;
  setConfirmingQueue: (queue: string | null) => void;
  purgeQueue: (queue: string) => void;
  /** The queue whose tier change is in flight. */
  changingQueue: string | null;
  /** The queue whose history change is in flight. */
  changingQueueHistory?: string | null;
  /** What this host can change. An absent capability keeps its action visible and disabled. */
  tierCapabilities: QueueTierCapabilities;
  setQueueTier: (queue: string, tier: DashboardQueueTier) => void;
  setQueueHistory: (
    queue: string,
    change: { recordAttempts?: boolean; recordClaims?: boolean },
  ) => void;
}) {
  return (
    <Stack gap="xl">
      <PageHeader
        title="Queues"
        description="Pause new claims, compare concurrency and start-rate budgets, or clear tasks that have not started."
      />
      {data.queues.length === 0 ? (
        <EmptyState>No queue has accepted a task yet.</EmptyState>
      ) : (
        <Paper withBorder>
          <ScrollArea
            type="auto"
            offsetScrollbars="x"
            viewportProps={{ tabIndex: 0, role: "region", "aria-label": "Queues table" }}
          >
            <Table
              highlightOnHover
              verticalSpacing={6}
              horizontalSpacing="md"
              className="dashboard-table dashboard-table--queues"
              miw={1480}
            >
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Queue</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>
                    <Group gap={4} wrap="nowrap">
                      <span>Tier</span>
                      <HelpButton
                        label="Tier"
                        help="A full-tier queue records every attempt and claim. A fast-tier queue skips that history for throughput unless an operator turns part of it back on. Change either from the queue's menu in the Actions column, or with workhorse admin set-tier and set-history. Workhorse refuses a tier change while the queue holds tasks that are not finished."
                      />
                    </Group>
                  </Table.Th>
                  <Table.Th ta="right">Scheduled</Table.Th>
                  <Table.Th ta="right">Ready</Table.Th>
                  <Table.Th ta="right">Active</Table.Th>
                  <Table.Th ta="right">
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <span>Limit</span>
                      <HelpButton
                        label="Limit"
                        help="A limit is a fleet-wide budget: it caps how many of this queue's tasks run at once across every worker sharing this database. Worker slots limit one process instead, and pausing is separate."
                      />
                    </Group>
                  </Table.Th>
                  <Table.Th ta="right">
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <span>Blocked</span>
                      <HelpButton
                        label="Blocked"
                        help="Ready tasks that cannot start because the limit is full. Workhorse scans a bounded window of each queue, so this is a lower bound rather than the whole backlog."
                      />
                    </Group>
                  </Table.Th>
                  <Table.Th ta="right">
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <span>Start rate</span>
                      <HelpButton
                        label="Start rate"
                        help="A token bucket limits how quickly tasks start across the fleet. The sustained rate refills tokens continuously, while burst is the most idle capacity Workhorse retains."
                      />
                    </Group>
                  </Table.Th>
                  <Table.Th ta="right">
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <span>Rate-limited</span>
                      <HelpButton
                        label="Rate-limited"
                        help="Ready tasks waiting to start because a queue or per-key start-rate limit has no tokens available. Enqueue throttling instead coalesces matching submissions into one task. This count is a bounded lower bound; hover over it to see the earliest eligibility time."
                      />
                    </Group>
                  </Table.Th>
                  <Table.Th ta="right">Succeeded</Table.Th>
                  <Table.Th ta="right">Failed</Table.Th>
                  <Table.Th ta="right">Actions</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {data.queues.map((queue) => {
                  const approximatePrefix = queue.terminalCountsApproximate ? "~" : "";
                  const policy = queue.concurrencyPolicy;
                  const limit = describeConcurrencyLimit(policy);
                  const keys = describeConcurrencyKeys(policy);
                  const blocked = describeConcurrencyBlocked(policy);
                  const ratePolicy = queue.rateLimitPolicy ?? null;
                  const rate = describeRateLimit(ratePolicy);
                  const throttled = describeRateThrottle(ratePolicy);
                  const tier = describeQueueTier(queue);
                  return (
                    <Table.Tr key={queue.queue}>
                      <Table.Td>
                        <Code
                          fz="xs"
                          style={{
                            background: "transparent",
                            paddingBlock: 0,
                            paddingInline: 0,
                          }}
                        >
                          {queue.queue}
                        </Code>
                      </Table.Td>
                      <Table.Td>
                        <Switch
                          size="sm"
                          checked={!queue.paused}
                          disabled={togglingQueue === queue.queue}
                          label={queue.paused ? "Paused" : "Running"}
                          styles={{
                            label: { fontSize: "var(--mantine-font-size-xs)" },
                          }}
                          aria-label={`${queue.paused ? "Resume" : "Pause"} ${queue.queue}`}
                          onChange={(event) =>
                            setQueuePaused(queue.queue, !event.currentTarget.checked)
                          }
                        />
                      </Table.Td>
                      <Table.Td>
                        <ExplainedValue size="sm" explanation={tier.title}>
                          {tier.label}
                        </ExplainedValue>
                        {tier.historyLabel === null ? null : (
                          <Text c="dimmed" size="xs">
                            {tier.historyLabel}
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td ta="right">{formatCount(queue.scheduled)}</Table.Td>
                      <Table.Td ta="right">{formatCount(queue.ready)}</Table.Td>
                      <Table.Td ta="right">{formatCount(queue.active)}</Table.Td>
                      <Table.Td ta="right">
                        <ExplainedValue size="sm" explanation={limit.title}>
                          {limit.label}
                        </ExplainedValue>
                        {keys.label === null ? null : (
                          <ExplainedValue
                            c={keys.saturated ? warningTextColor : "dimmed"}
                            size="xs"
                            explanation={keys.title}
                          >
                            {keys.label}
                          </ExplainedValue>
                        )}
                      </Table.Td>
                      <Table.Td ta="right">
                        <ExplainedValue
                          size="sm"
                          c={blocked.blocking ? warningTextColor : undefined}
                          fw={blocked.blocking ? 650 : undefined}
                          explanation={blocked.title}
                        >
                          {blocked.label}
                        </ExplainedValue>
                      </Table.Td>
                      <Table.Td ta="right">
                        <ExplainedValue size="sm" explanation={rate.title}>
                          {rate.label}
                        </ExplainedValue>
                        {rate.keyedLabel === null ? null : (
                          <Text c="dimmed" size="xs">
                            {rate.keyedLabel}
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td ta="right">
                        <ExplainedValue
                          size="sm"
                          c={throttled.throttling ? warningTextColor : undefined}
                          fw={throttled.throttling ? 650 : undefined}
                          explanation={throttled.title}
                        >
                          {throttled.label}
                        </ExplainedValue>
                      </Table.Td>
                      <Table.Td
                        ta="right"
                        title={queue.terminalCountsApproximate ? "PostgreSQL estimate" : undefined}
                      >
                        {approximatePrefix}
                        {formatCount(queue.succeeded)}
                      </Table.Td>
                      <Table.Td
                        ta="right"
                        title={queue.terminalCountsApproximate ? "PostgreSQL estimate" : undefined}
                      >
                        {approximatePrefix}
                        {formatCount(queue.failed)}
                      </Table.Td>
                      <Table.Td ta="right">
                        <Group gap={4} justify="flex-end" wrap="nowrap">
                          {confirmingQueue === queue.queue ? (
                            <Group gap={4} justify="flex-end" wrap="nowrap">
                              <Button
                                color="red"
                                size="compact-xs"
                                loading={purgingQueue === queue.queue}
                                onClick={() => purgeQueue(queue.queue)}
                              >
                                Confirm clear
                              </Button>
                              <Button
                                variant="subtle"
                                color="gray"
                                size="compact-xs"
                                disabled={purgingQueue === queue.queue}
                                onClick={() => setConfirmingQueue(null)}
                              >
                                Cancel
                              </Button>
                            </Group>
                          ) : (
                            <Button
                              variant="light"
                              color="red"
                              size="compact-xs"
                              onClick={() => setConfirmingQueue(queue.queue)}
                            >
                              Clear
                            </Button>
                          )}
                          <QueueTierMenu
                            queue={queue}
                            capabilities={tierCapabilities}
                            pending={
                              changingQueue === queue.queue || changingQueueHistory === queue.queue
                            }
                            onAction={(action) => {
                              if (action === "tier") {
                                setQueueTier(queue.queue, queue.tier === "fast" ? "full" : "fast");
                              } else if (action === "recordAttempts") {
                                setQueueHistory(queue.queue, {
                                  recordAttempts: queue.recordAttempts !== true,
                                });
                              } else {
                                setQueueHistory(queue.queue, {
                                  recordClaims: queue.recordClaims !== true,
                                });
                              }
                            }}
                          />
                        </Group>
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </ScrollArea>
        </Paper>
      )}
      <Text c="dimmed" size="xs">
        Clear removes tasks that are scheduled or ready. It does not interrupt active tasks.
      </Text>
      {data.concurrencyPoliciesCapped ? (
        <Text c="dimmed" size="xs">
          {concurrencyCappedFootnote}
        </Text>
      ) : null}
      {data.rateLimitPoliciesCapped ? (
        <Text c="dimmed" size="xs">
          {rateLimitCappedFootnote}
        </Text>
      ) : null}
      {data.budgets.length === 0 ? null : <BudgetsTable budgets={data.budgets} />}
      {data.budgetsCapped ? (
        <Text c="dimmed" size="xs">
          {budgetCappedFootnote}
        </Text>
      ) : null}
    </Stack>
  );
}

/**
 * The tier and history menu of one queue row.
 *
 * Each action goes to `Admin.setQueueTier` or `Admin.setQueueHistory` through the host, so the
 * guards are the ones the CLI meets. A disabled action states its reason under its label.
 */
function QueueTierMenu({
  queue,
  capabilities,
  pending,
  onAction,
}: {
  queue: DashboardQueuesPage["queues"][number];
  capabilities: QueueTierCapabilities;
  pending: boolean;
  onAction: (action: QueueTierActionId) => void;
}) {
  const [tierAction, ...historyActions] = queueTierActions(queue, capabilities);
  const item = (action: NonNullable<typeof tierAction>) => (
    <Menu.Item
      key={action.id}
      disabled={action.unavailable !== null || pending}
      onClick={() => onAction(action.id)}
    >
      <Text size="sm" lh={1.3}>
        {action.label}
      </Text>
      {action.unavailable === null ? null : (
        <Text size="xs" c="dimmed" lh={1.3} mt={2} style={{ whiteSpace: "normal" }}>
          {action.unavailable}
        </Text>
      )}
    </Menu.Item>
  );
  return (
    <Menu
      blocksRefresh
      position="bottom-end"
      withinPortal
      shadow="md"
      width={280}
      transitionProps={{ duration: 0 }}
    >
      <Menu.Target>
        <ActionIcon
          size="sm"
          variant="subtle"
          color="gray"
          aria-label={`Tier and history for ${queue.queue}`}
        >
          {pending ? <Loader size={14} /> : <DotsThreeVertical size={16} weight="bold" />}
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Label>Tier</Menu.Label>
        {tierAction === undefined ? null : item(tierAction)}
        <Menu.Divider />
        <Menu.Label>Fast-tier history</Menu.Label>
        {historyActions.map(item)}
      </Menu.Dropdown>
    </Menu>
  );
}
