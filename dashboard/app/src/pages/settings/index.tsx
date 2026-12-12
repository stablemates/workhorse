import type {
  DashboardPolicyChange,
  DashboardSettingsPage,
} from "@stablemates/workhorse-dashboard-server/wire";
import type {
  MaintenancePolicyDefinition,
  MaintenancePolicySetting,
  RetentionPolicySetting,
} from "@stablemates/workhorse";
import {
  Accordion,
  Alert,
  Badge,
  Box,
  Button,
  Divider,
  Grid,
  Group,
  Paper,
  Stack,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { DashboardClientContext } from "../../core.js";
import { dashboardRefreshBlockers, useRefreshBlocker } from "../../refresh-blockers.js";
import { Select } from "../../dropdown-activity.js";
import { formatCount } from "../../count-format.js";
import {
  currentTimeZoneValue,
  formatDuration,
  formatExact,
  setDisplayTimeZone,
} from "../../preferences.js";
import { PageHeader } from "../../components/task-list.js";
import { deriveSettingsRecommendations } from "../../presentation-policy.js";
import { StatsExportSection, type StatsExportSectionProps } from "./stats-export.js";

/** The zones to offer when the browser has no `Intl.supportedValuesOf`. */
const fallbackTimeZones = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Kyiv",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
];
interface TimeZoneLister {
  supportedValuesOf?: (key: "timeZone") => string[];
}

/** Every IANA zone the browser knows, or the short list when it cannot list them. UTC is first. */
export function supportedTimeZones(intl: TimeZoneLister = Intl): string[] {
  let zones = fallbackTimeZones;
  if (typeof intl.supportedValuesOf === "function") {
    try {
      const listed = intl.supportedValuesOf("timeZone");
      if (listed.length > 0) zones = listed;
    } catch {
      // Keep the short list.
    }
  }
  return Array.from(new Set(["UTC", ...zones]));
}
const browserTimeZones = supportedTimeZones();

/**
 * The display time zone choices: System, then every supported zone. Stored values are IANA zone
 * names. A selected zone that the list does not contain, for example a zone the browser writes
 * under another name, stays as a choice so the field never shows an empty value.
 */
export function displayTimeZoneOptions(
  selected: string,
  zones: string[] = browserTimeZones,
): Array<{ value: string; label: string }> {
  const values = selected === "system" || zones.includes(selected) ? zones : [...zones, selected];
  return [
    { value: "system", label: `System (${Intl.DateTimeFormat().resolvedOptions().timeZone})` },
    ...values.map((value) => ({ value, label: value })),
  ];
}
const supportedMaintenanceTimeZoneOptions = browserTimeZones.map((value) => ({
  value,
  label: value,
}));
export interface SettingsPageProps {
  data: DashboardSettingsPage;
  saving: boolean;
  onSaveMaintenance(definition: Partial<MaintenancePolicyDefinition>): Promise<void>;
  onRevertMaintenance(setting: MaintenancePolicySetting): Promise<void>;
  /**
   * Read one statistics export. Without it, the page shows no Statistics export section, as a
   * React embed that renders this page alone may have no export procedure.
   */
  onExportStats?: StatsExportSectionProps["onExport"];
}
function OperatorOverride({
  revert,
  disabled = false,
}: {
  revert?: () => void;
  disabled?: boolean;
}) {
  return (
    <Group gap="xs">
      <Badge color="violet" variant="light">
        Operator override
      </Badge>
      {revert ? (
        <Button
          size="compact-xs"
          variant="subtle"
          disabled={disabled}
          title={disabled ? "Save or discard this section's changes before reverting" : undefined}
          onClick={revert}
        >
          Revert
        </Button>
      ) : null}
    </Group>
  );
}
/**
 * Who made the last operator change of a setting, and why.
 *
 * The host records the audit of each override and revert, so an operator can see who owns the
 * current value. A setting with no recorded change shows nothing.
 */
function PolicyChangeNote({ change }: { change: DashboardPolicyChange | undefined }) {
  if (!change) return null;
  const verb = change.action === "override" ? "Overridden" : "Reverted";
  return (
    <Text c="dimmed" size="xs" data-testid="policy-change">
      {verb} by {change.actor} at {formatExact(change.changedAt)}: {change.reason}
    </Text>
  );
}

export type RetentionField = {
  key: RetentionPolicySetting;
  label: string;
  suffix: string;
};
const retentionWindowFields: RetentionField[] = [
  { key: "taskIdentityRetentionDays", label: "Task identity", suffix: " days" },
  {
    key: "terminalOutcomeRetentionDays",
    label: "Finished outcomes",
    suffix: " days",
  },
  { key: "taskEventRetentionDays", label: "Task events", suffix: " days" },
  {
    key: "attemptHistoryRetentionDays",
    label: "Attempt history",
    suffix: " days",
  },
  {
    key: "scheduleOccurrenceRetentionDays",
    label: "Schedule occurrences",
    suffix: " days",
  },
  {
    key: "statisticsRetentionDays",
    label: "Rolling statistics",
    suffix: " days",
  },
];
const retentionCleanupFields: RetentionField[] = [
  {
    key: "terminalTaskPruneLimit",
    label: "Finished tasks per cleanup pass",
    suffix: " rows",
  },
  {
    key: "historyPartitionsPerPass",
    label: "History partitions per pass",
    suffix: " partitions",
  },
  {
    key: "defaultPartitionRowsPerPass",
    label: "Fallback history rows per pass",
    suffix: " rows",
  },
  {
    key: "occurrenceRowsPerPass",
    label: "Schedule occurrences per pass",
    suffix: " rows",
  },
  {
    key: "statisticsRowsPerPass",
    label: "Statistics rows per pass",
    suffix: " rows",
  },
];
function formatMaintenanceInterval(milliseconds: number): string {
  const day = 24 * 60 * 60_000;
  const hour = 60 * 60_000;
  if (milliseconds % day === 0) {
    const days = milliseconds / day;
    return `${days} day${days === 1 ? "" : "s"}`;
  }
  if (milliseconds % hour === 0) {
    const hours = milliseconds / hour;
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  if (milliseconds % 60_000 === 0) {
    const minutes = milliseconds / 60_000;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  return formatDuration(milliseconds);
}
function formatRetentionDefault(value: number | null, suffix: string): string {
  return value === null ? "indefinitely" : `${formatCount(value)}${suffix}`;
}
function formatStatisticsRollupInterval(milliseconds: number): string {
  return milliseconds === 0 ? "Opted out" : formatMaintenanceInterval(milliseconds);
}
export function SettingsPage({
  data,
  saving,
  onSaveMaintenance,
  onRevertMaintenance,
  onExportStats,
}: SettingsPageProps) {
  const recommendations = deriveSettingsRecommendations(data);
  const [timeZone, setTimeZone] = useState(currentTimeZoneValue);
  const timeZoneOptions = useMemo(() => displayTimeZoneOptions(timeZone), [timeZone]);
  const [maintenance, setMaintenance] = useState(() => ({
    timezone: data.maintenance.timezone,
    historyRetentionLocalTime: data.maintenance.historyRetentionLocalTime,
  }));
  const changeTimeZone = (value: string | null) => {
    const next = value ?? "system";
    setDisplayTimeZone(next === "system" ? null : next);
    setTimeZone(next);
  };
  const maintenanceChanges: Partial<MaintenancePolicyDefinition> = {};
  if (maintenance.timezone !== data.maintenance.timezone)
    maintenanceChanges.timezone = maintenance.timezone;
  if (maintenance.historyRetentionLocalTime !== data.maintenance.historyRetentionLocalTime) {
    maintenanceChanges.historyRetentionLocalTime = maintenance.historyRetentionLocalTime;
  }
  const maintenanceChanged = Object.keys(maintenanceChanges).length > 0;
  useRefreshBlocker(maintenanceChanged, dashboardRefreshBlockers.dirtySettings);
  const client = useContext(DashboardClientContext);
  const previousClient = useRef(client);
  const previousServerMaintenance = useRef({
    timezone: data.maintenance.timezone,
    historyRetentionLocalTime: data.maintenance.historyRetentionLocalTime,
  });
  useEffect(() => {
    const clientChanged = previousClient.current !== client;
    previousClient.current = client;
    const previous = previousServerMaintenance.current;
    const nextServer = {
      timezone: data.maintenance.timezone,
      historyRetentionLocalTime: data.maintenance.historyRetentionLocalTime,
    };
    previousServerMaintenance.current = nextServer;
    if (clientChanged) {
      setMaintenance(nextServer);
      return;
    }
    if (
      previous.timezone === nextServer.timezone &&
      previous.historyRetentionLocalTime === nextServer.historyRetentionLocalTime
    ) {
      return;
    }
    setMaintenance((current) => ({
      timezone: current.timezone === previous.timezone ? nextServer.timezone : current.timezone,
      historyRetentionLocalTime:
        current.historyRetentionLocalTime === previous.historyRetentionLocalTime
          ? nextServer.historyRetentionLocalTime
          : current.historyRetentionLocalTime,
    }));
  }, [client, data.maintenance.timezone, data.maintenance.historyRetentionLocalTime]);
  const maintenanceTimeZoneOptions = supportedMaintenanceTimeZoneOptions.concat(
    supportedMaintenanceTimeZoneOptions.some(({ value }) => value === maintenance.timezone)
      ? []
      : [{ value: maintenance.timezone, label: maintenance.timezone }],
  );
  const now = new Date().toISOString();
  const retentionPolicyRows = (fields: RetentionField[]) =>
    fields.map(({ key, label, suffix }) => (
      <Table.Tr key={key}>
        <Table.Td>
          <Text size="sm" fw={500}>
            {label}
          </Text>
        </Table.Td>
        <Table.Td w={180}>
          <Text size="sm">Effective: {formatRetentionDefault(data.retention[key], suffix)}</Text>
        </Table.Td>
        <Table.Td w={220}>
          {/* The default is only worth stating when an override makes it differ from the
              effective value; repeating an identical number on every row is noise. */}
          {data.retention.provenance[key].source === "operator" ? (
            <Stack gap={4} align="flex-start">
              <Text c="dimmed" size="xs">
                Default:{" "}
                {formatRetentionDefault(data.retention.provenance[key].applicationDefault, suffix)}
              </Text>
              <Badge color="violet" variant="light">
                Operator override
              </Badge>
              <PolicyChangeNote change={data.retention.lastChanges[key]} />
            </Stack>
          ) : (
            <Stack gap={4} align="flex-start">
              <Text c="dimmed" size="xs">
                Application default
              </Text>
              <PolicyChangeNote change={data.retention.lastChanges[key]} />
            </Stack>
          )}
        </Table.Td>
      </Table.Tr>
    ));
  return (
    <Stack gap="xl">
      <PageHeader
        title="Settings"
        description="Manage this browser's display preferences and review Workhorse configuration."
      />
      <Paper withBorder p="lg" maw={480}>
        <Stack gap="sm">
          <Box>
            <Text fw={650}>Your preferences</Text>
            <Text c="dimmed" size="sm">
              These settings affect only this browser.
            </Text>
          </Box>
          <Select
            label="Browser display timezone"
            description="Changes how timestamps appear. Workhorse stores every timestamp in UTC."
            value={timeZone}
            onChange={changeTimeZone}
            data={timeZoneOptions}
            searchable
            allowDeselect={false}
          />
          <Text c="dimmed" size="xs">
            Now: {formatExact(now)}
          </Text>
        </Stack>
      </Paper>
      <Box>
        <Text fw={650} size="lg">
          Workhorse settings
        </Text>
        <Text c="dimmed" size="sm">
          These values control database-wide policy or report configuration from running workers.
        </Text>
      </Box>
      <Paper withBorder p="lg">
        <Stack gap="md">
          <Box>
            <Text fw={650}>Database-wide settings</Text>
            <Text c="dimmed" size="sm">
              Maintenance schedule changes apply to every worker. Retention and cleanup policy
              values are shown here for diagnosis.
            </Text>
          </Box>
          {!data.editable ? (
            <Alert color="yellow" title="Read-only dashboard">
              The connected host did not authorize settings changes.
            </Alert>
          ) : null}
          {recommendations.map((recommendation) => (
            <Alert
              key={recommendation.id}
              color={recommendation.severity === "warning" ? "orange" : "blue"}
              title={
                recommendation.severity === "warning"
                  ? "Measured pressure on current settings"
                  : "Configuration note"
              }
            >
              {recommendation.summary}
            </Alert>
          ))}
          <Box>
            <Text fw={600}>Maintenance schedule</Text>
            <Text c="dimmed" size="xs">
              Choose when database-wide cleanup runs. These settings apply once across the fleet,
              regardless of how many workers are active.
            </Text>
          </Box>
          <Grid>
            <Grid.Col span={{ base: 12, md: 6 }}>
              <Stack gap={4} align="stretch">
                <Select
                  label="Maintenance timezone"
                  description={`Controls the local date and daylight-saving rules used by daily retention. Default: ${data.maintenance.provenance.timezone.applicationDefault}.`}
                  value={maintenance.timezone}
                  data={maintenanceTimeZoneOptions}
                  searchable
                  allowDeselect={false}
                  disabled={!data.editable}
                  onChange={(value) =>
                    value &&
                    setMaintenance((current) => ({
                      ...current,
                      timezone: value,
                    }))
                  }
                />
                {data.maintenance.provenance.timezone.source === "operator" ? (
                  <Box>
                    <OperatorOverride
                      disabled={maintenanceChanged}
                      revert={
                        data.editable ? () => void onRevertMaintenance("timezone") : undefined
                      }
                    />
                  </Box>
                ) : null}
                <PolicyChangeNote change={data.maintenance.lastChanges.timezone} />
              </Stack>
            </Grid.Col>
            <Grid.Col span={{ base: 12, md: 6 }}>
              <TextInput
                type="time"
                label="Daily retention time"
                description={`Runs once per local date in ${maintenance.timezone || "the selected timezone"}. Default: ${data.maintenance.provenance.historyRetentionLocalTime.applicationDefault}.`}
                value={maintenance.historyRetentionLocalTime}
                disabled={!data.editable}
                onChange={(event) =>
                  setMaintenance((current) => ({
                    ...current,
                    historyRetentionLocalTime: event.currentTarget.value,
                  }))
                }
                rightSection={
                  data.maintenance.provenance.historyRetentionLocalTime.source === "operator" ? (
                    <OperatorOverride
                      disabled={maintenanceChanged}
                      revert={
                        data.editable
                          ? () => void onRevertMaintenance("historyRetentionLocalTime")
                          : undefined
                      }
                    />
                  ) : undefined
                }
                rightSectionWidth={190}
              />
              <PolicyChangeNote change={data.maintenance.lastChanges.historyRetentionLocalTime} />
            </Grid.Col>
          </Grid>
          {/* Mantine 9 hides a collapsed panel with React `Activity`, which renders nothing on the
              server. The dashboard serves its first paint as server-rendered HTML, so hide the
              panel with CSS instead and keep the advanced cadences in that HTML. */}
          <Accordion variant="contained" keepMountedMode="display-none">
            <Accordion.Item value="advanced-maintenance">
              <Accordion.Control>
                <Text fw={600} size="sm">
                  Advanced maintenance
                </Text>
                <Text c="dimmed" size="xs">
                  Review the internal cadences Workhorse uses to prepare storage and remove finished
                  tasks.
                </Text>
              </Accordion.Control>
              <Accordion.Panel>
                <Grid>
                  {[
                    {
                      label: "Partition preparation interval",
                      description:
                        "How often Workhorse checks that upcoming history partitions exist.",
                      effective: data.maintenance.partitionPreparationIntervalMs,
                      provenance: data.maintenance.provenance.partitionPreparationIntervalMs,
                      change: data.maintenance.lastChanges.partitionPreparationIntervalMs,
                      format: formatMaintenanceInterval,
                    },
                    {
                      label: "Terminal cleanup interval",
                      description:
                        "How often Workhorse removes finished tasks after their retention windows elapse.",
                      effective: data.maintenance.terminalCleanupIntervalMs,
                      provenance: data.maintenance.provenance.terminalCleanupIntervalMs,
                      change: data.maintenance.lastChanges.terminalCleanupIntervalMs,
                      format: formatMaintenanceInterval,
                    },
                    {
                      label: "Statistics rollup interval",
                      description:
                        "How often Workhorse summarizes finished work into per-minute statistics.",
                      effective: data.maintenance.statisticsRollupIntervalMs,
                      provenance: data.maintenance.provenance.statisticsRollupIntervalMs,
                      change: data.maintenance.lastChanges.statisticsRollupIntervalMs,
                      format: formatStatisticsRollupInterval,
                    },
                    {
                      label: "Statistics group limit",
                      description:
                        "Distinct queue and task-type pairs kept per statistics minute before overflow.",
                      effective: data.maintenance.statisticsGroupLimit,
                      provenance: data.maintenance.provenance.statisticsGroupLimit,
                      change: data.maintenance.lastChanges.statisticsGroupLimit,
                      format: (value: number) => `${formatCount(value)} groups`,
                    },
                    {
                      label: "Statistics recompute window",
                      description:
                        "Closed minutes rewritten behind the rollup watermark to absorb late history.",
                      effective: data.maintenance.statisticsRecomputeBuckets,
                      provenance: data.maintenance.provenance.statisticsRecomputeBuckets,
                      change: data.maintenance.lastChanges.statisticsRecomputeBuckets,
                      format: (value: number) => `${formatCount(value)} minutes`,
                    },
                  ].map((setting) => (
                    <Grid.Col key={setting.label} span={{ base: 12, md: 6 }}>
                      <Stack gap={4}>
                        <Text fw={500} size="sm">
                          {setting.label}
                        </Text>
                        <Text c="dimmed" size="xs">
                          {setting.description}
                        </Text>
                        <Text size="sm">Effective: {setting.format(setting.effective)}</Text>
                        {setting.provenance.source === "operator" ? (
                          <>
                            <Text c="dimmed" size="xs">
                              Default: {setting.format(setting.provenance.applicationDefault)}
                            </Text>
                            <Box>
                              <Badge color="violet" variant="light">
                                Operator override
                              </Badge>
                            </Box>
                          </>
                        ) : (
                          <Text c="dimmed" size="xs">
                            Application default
                          </Text>
                        )}
                        <PolicyChangeNote change={setting.change} />
                      </Stack>
                    </Grid.Col>
                  ))}
                </Grid>
              </Accordion.Panel>
            </Accordion.Item>
          </Accordion>
          <Group justify="flex-end">
            <Button
              disabled={!data.editable || !maintenanceChanged}
              loading={saving}
              onClick={() => void onSaveMaintenance(maintenanceChanges)}
            >
              Save maintenance policy
            </Button>
          </Group>
          <Divider />
          <Box>
            <Text fw={600}>Retention windows</Text>
            <Text c="dimmed" size="xs">
              These effective values are read-only here because shortening them can permanently
              delete stored history.
            </Text>
          </Box>
          <Table verticalSpacing="sm">
            <Table.Tbody>{retentionPolicyRows(retentionWindowFields)}</Table.Tbody>
          </Table>
          <Divider />
          <Box>
            <Text fw={600}>Cleanup limits</Text>
            <Text c="dimmed" size="xs">
              These read-only limits cap how much work each cleanup pass can perform. Lower limits
              reduce database load, but large backlogs take longer to clear.
            </Text>
          </Box>
          <Table verticalSpacing="sm">
            <Table.Tbody>{retentionPolicyRows(retentionCleanupFields)}</Table.Tbody>
          </Table>
        </Stack>
      </Paper>
      <Paper withBorder p="lg">
        <Stack gap="md">
          <Box>
            <Text fw={650}>Set at deploy</Text>
            <Text c="dimmed" size="sm">
              Workers report these process-owned values. Change them in worker configuration and
              deploy again.
            </Text>
          </Box>
          {data.workers.length === 0 ? (
            <Text c="dimmed" size="sm">
              No live workers are reporting deployment settings.
            </Text>
          ) : (
            <Table.ScrollContainer minWidth={900}>
              <Table>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Worker</Table.Th>
                    <Table.Th>Queues</Table.Th>
                    <Table.Th>Concurrency</Table.Th>
                    <Table.Th>Lease</Table.Th>
                    <Table.Th>Heartbeat</Table.Th>
                    <Table.Th>Poll</Table.Th>
                    <Table.Th>Maintenance loop</Table.Th>
                    <Table.Th>Maintenance checks</Table.Th>
                    <Table.Th>Registry refresh</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {data.workers.map((worker) => (
                    <Table.Tr key={worker.id}>
                      <Table.Td style={{ overflowWrap: "anywhere", whiteSpace: "normal" }}>
                        {worker.workerName == null ? null : (
                          <div>
                            <strong>{worker.workerName}</strong>
                          </div>
                        )}
                        <code>{worker.id}</code>
                      </Table.Td>
                      <Table.Td>{worker.queues.join(", ")}</Table.Td>
                      <Table.Td>{formatCount(worker.concurrency)}</Table.Td>
                      <Table.Td>{formatDuration(worker.leaseMs)} lease</Table.Td>
                      <Table.Td>{formatDuration(worker.heartbeatMs)}</Table.Td>
                      <Table.Td>{formatDuration(worker.pollMs)}</Table.Td>
                      <Table.Td>{formatDuration(worker.maintenanceIntervalMs)}</Table.Td>
                      <Table.Td>{formatDuration(worker.maintenanceRoutinePollMs)}</Table.Td>
                      <Table.Td>{formatDuration(worker.registryIntervalMs)}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          )}
        </Stack>
      </Paper>
      {onExportStats ? (
        <StatsExportSection
          statisticsRetentionDays={data.retention.statisticsRetentionDays}
          onExport={onExportStats}
        />
      ) : null}
    </Stack>
  );
}
