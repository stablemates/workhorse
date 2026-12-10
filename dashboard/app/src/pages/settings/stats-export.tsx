import type { DashboardStatsExport } from "@stablemates/workhorse-dashboard-server/wire";
import type { StatsExportDocument } from "@stablemates/workhorse/stats-export";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Group,
  Modal,
  Paper,
  SegmentedControl,
  Stack,
  Text,
} from "@mantine/core";
import { useState } from "react";
import { buildStatsExportDownload, type StatsExportDownload } from "../../stats-export/files.js";

/** The windows that the dialog offers, in days of hour buckets. */
const statsExportWindowDays = [1, 7, 14] as const;

/** The request that the dialog sends. Day grain and longer windows are in the CLI. */
interface StatsExportDialogRequest {
  windowDays: number;
  grain: "hour";
  includeErrorMessages: boolean;
}

/**
 * The hour-row retention that the rollup applies: the statistics retention in days, at most 90,
 * and 90 when the policy keeps statistics without a limit.
 */
function hourRowRetentionDays(statisticsRetentionDays: number | null): number {
  return Math.min(statisticsRetentionDays ?? 90, 90);
}

/** Save one blob through a temporary `<a download>` link. */
function saveBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  // The click starts the download at once; release the URL after the event loop turns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function coverageText(download: StatsExportDownload): string {
  const stats = download.file.coverage.stats;
  if (stats.emptyReason === "rollupBehindRetention") {
    return "The export has no statistics: the retention cutoff is at or after the rollup watermark.";
  }
  if (stats.emptyReason === "noRows") {
    return `The statistics interval ${stats.from} to ${stats.to} holds no rows.`;
  }
  if (stats.emptyReason === "cutBySize") {
    return "The row limit or the size budget removed every statistics bucket.";
  }
  return `Statistics cover ${stats.from} to ${stats.to} (UTC).`;
}

export interface StatsExportSectionProps {
  /** The statistics retention of the retention policy, in days, or null for no limit. */
  statisticsRetentionDays: number | null;
  /** Read the export document once. */
  onExport(request: StatsExportDialogRequest): Promise<DashboardStatsExport>;
}

/** The last section of the Settings page: one sentence and the export button. */
export function StatsExportSection({ statisticsRetentionDays, onExport }: StatsExportSectionProps) {
  const [opened, setOpened] = useState(false);
  return (
    <Paper withBorder p="lg">
      <Stack gap="sm" align="flex-start">
        <Box>
          <Text fw={650}>Statistics export</Text>
          <Text c="dimmed" size="sm">
            Download the rolling statistics and the current settings as one archive, so that your
            own AI can analyze them and suggest changes. Workhorse does not apply a change.
          </Text>
        </Box>
        <Button variant="default" onClick={() => setOpened(true)}>
          Export statistics
        </Button>
      </Stack>
      <StatsExportDialog
        opened={opened}
        onClose={() => setOpened(false)}
        statisticsRetentionDays={statisticsRetentionDays}
        onExport={onExport}
      />
    </Paper>
  );
}

interface StatsExportDialogProps extends StatsExportSectionProps {
  opened: boolean;
  onClose(): void;
}

function StatsExportDialog({
  opened,
  onClose,
  statisticsRetentionDays,
  onExport,
}: StatsExportDialogProps) {
  const retentionDays = hourRowRetentionDays(statisticsRetentionDays);
  const allowed = statsExportWindowDays.filter((days) => days <= retentionDays);
  const [windowDays, setWindowDays] = useState<number>(
    allowed.includes(7) ? 7 : (allowed.at(-1) ?? 1),
  );
  const [aliasLabels, setAliasLabels] = useState(false);
  const [includeErrorNames, setIncludeErrorNames] = useState(false);
  const [includeErrorMessages, setIncludeErrorMessages] = useState(false);
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [download, setDownload] = useState<StatsExportDownload | null>(null);

  const start = async () => {
    setRunning(true);
    setFailure(null);
    setDownload(null);
    try {
      const document = await onExport({
        windowDays: Math.min(windowDays, retentionDays),
        grain: "hour",
        includeErrorMessages,
      });
      const built = buildStatsExportDownload(document as StatsExportDocument, {
        aliasLabels,
        includeErrorNames,
      });
      saveBlob(built.zipName, new Blob([built.zip as BlobPart], { type: "application/zip" }));
      setDownload(built);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Export statistics" centered size="lg">
      <Stack gap="md">
        <Box>
          <Text size="sm" fw={500} mb={4}>
            Window
          </Text>
          <SegmentedControl
            value={String(windowDays)}
            onChange={(value) => setWindowDays(Number(value))}
            data={statsExportWindowDays.map((days) => ({
              value: String(days),
              label: days === 1 ? "1 day" : `${days} days`,
              disabled: days > retentionDays,
            }))}
          />
          <Text c="dimmed" size="xs" mt={4}>
            Hour buckets. Hour rows are kept for {retentionDays} days. Day buckets and longer
            windows are available with workhorse admin stats-export.
          </Text>
        </Box>
        <Checkbox
          label="Use aliases for queue, task type, budget and namespace names"
          description="By default the archive holds your application's own names."
          checked={aliasLabels}
          onChange={(event) => setAliasLabels(event.currentTarget.checked)}
        />
        <Checkbox
          label="Include application error names"
          description="When off, application error names become AppError1, AppError2, ..."
          checked={includeErrorNames}
          onChange={(event) => setIncludeErrorNames(event.currentTarget.checked)}
        />
        <Checkbox
          label="Include error messages"
          checked={includeErrorMessages}
          onChange={(event) => setIncludeErrorMessages(event.currentTarget.checked)}
        />
        <Text size="xs" c="dimmed">
          Error names and messages come from your application. They can contain customer data,
          secrets, and host names. Workhorse does not remove them.
        </Text>
        {failure ? (
          <Alert color="red" title="The export failed">
            {failure}
          </Alert>
        ) : null}
        {download ? (
          // A compact panel: on a narrow screen a taller one pushed Close and Export out of view.
          <Alert color="green" p="xs" aria-label="The archive was saved">
            <Stack gap={4}>
              <Text size="xs" style={{ overflowWrap: "anywhere" }}>
                Saved {download.zipName}. {coverageText(download)}
              </Text>
              {download.aliasMap !== null ? (
                <Group gap="xs" justify="space-between">
                  <Text size="xs">
                    The alias map is not in the archive. Keep it to read the advice.
                  </Text>
                  <Button
                    size="compact-xs"
                    variant="light"
                    onClick={() =>
                      saveBlob(
                        download.aliasMapName,
                        new Blob([download.aliasMap!], { type: "text/csv" }),
                      )
                    }
                  >
                    Download alias map
                  </Button>
                </Group>
              ) : null}
            </Stack>
          </Alert>
        ) : null}
        {/* The actions stay at the bottom of the visible dialog when its content scrolls. */}
        <Group
          justify="flex-end"
          pos="sticky"
          bottom={0}
          py="xs"
          bg="var(--mantine-color-body)"
          style={{ zIndex: 1 }}
        >
          <Button variant="default" onClick={onClose} disabled={running}>
            Close
          </Button>
          <Button onClick={() => void start()} loading={running}>
            Export
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
