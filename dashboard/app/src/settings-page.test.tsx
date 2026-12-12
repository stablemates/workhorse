import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it } from "vitest";
import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import type { DashboardSettingsPage } from "@stablemates/workhorse-dashboard-server/wire";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  },
});

const auditedChange = {
  actor: "alice",
  reason: "shorter history for the audit",
  requestIdPreview: "request-…6789",
  requestIdDigest: "46464675dd41",
  requestIdLength: 18,
  changedAt: "2026-08-10T11:00:00.000Z",
};
const maintenanceProvenance = {
  timezone: { source: "operator" as const, applicationDefault: "UTC" },
  partitionPreparationIntervalMs: {
    source: "operator" as const,
    applicationDefault: 21_600_000,
  },
  terminalCleanupIntervalMs: { source: "application" as const, applicationDefault: 300_000 },
  historyRetentionLocalTime: { source: "operator" as const, applicationDefault: "03:00" },
  statisticsRollupIntervalMs: { source: "operator" as const, applicationDefault: 60_000 },
  statisticsGroupLimit: { source: "application" as const, applicationDefault: 200 },
  statisticsRecomputeBuckets: { source: "application" as const, applicationDefault: 2 },
};
const retentionProvenance = {
  taskIdentityRetentionDays: { source: "application" as const, applicationDefault: 14 },
  terminalOutcomeRetentionDays: { source: "application" as const, applicationDefault: 14 },
  taskEventRetentionDays: { source: "operator" as const, applicationDefault: 14 },
  attemptHistoryRetentionDays: { source: "application" as const, applicationDefault: 14 },
  scheduleOccurrenceRetentionDays: { source: "application" as const, applicationDefault: 14 },
  statisticsRetentionDays: { source: "application" as const, applicationDefault: 14 },
  terminalTaskPruneLimit: { source: "application" as const, applicationDefault: 1_000 },
  historyPartitionsPerPass: { source: "application" as const, applicationDefault: 4 },
  defaultPartitionRowsPerPass: { source: "application" as const, applicationDefault: 10_000 },
  occurrenceRowsPerPass: { source: "application" as const, applicationDefault: 10_000 },
  statisticsRowsPerPass: { source: "application" as const, applicationDefault: 10_000 },
};

const data: DashboardSettingsPage = {
  capturedAt: "2026-08-10T12:00:00.000Z",
  editable: true,
  maintenance: {
    timezone: "America/New_York",
    partitionPreparationIntervalMs: 18_000_000,
    terminalCleanupIntervalMs: 300_000,
    historyRetentionLocalTime: "01:30",
    statisticsRollupIntervalMs: 0,
    statisticsGroupLimit: 200,
    statisticsRecomputeBuckets: 2,
    provenance: maintenanceProvenance,
    lastChanges: {},
    updatedAt: "2026-08-10T12:00:00.000Z",
  },
  retention: {
    taskIdentityRetentionDays: 14,
    terminalOutcomeRetentionDays: 14,
    taskEventRetentionDays: 7,
    attemptHistoryRetentionDays: 14,
    scheduleOccurrenceRetentionDays: 14,
    statisticsRetentionDays: 14,
    terminalTaskPruneLimit: 1_000,
    historyPartitionsPerPass: 4,
    defaultPartitionRowsPerPass: 10_000,
    occurrenceRowsPerPass: 10_000,
    statisticsRowsPerPass: 10_000,
    provenance: retentionProvenance,
    lastChanges: {
      taskEventRetentionDays: { ...auditedChange, action: "override" },
      statisticsRetentionDays: {
        ...auditedChange,
        actor: "bob",
        reason: "back to default",
        action: "revert",
      },
    },
    updatedAt: "2026-08-10T12:00:00.000Z",
  },
  recommendationInputs: {
    reasons: [],
    statistics: {
      rolledUpThrough: "2026-08-10T11:59:00.000Z",
      lagMs: 60_000,
      lastRunAt: null,
    },
    defaultHistoryRows: { taskEvents: 0, attemptHistory: 0 },
    defaultHistoryRowsCapped: { taskEvents: false, attemptHistory: false },
    enqueueRate: { tasks: 0, windowMs: 3_600_000 },
  },
  workers: [
    {
      id: "worker-1",
      workerName: "worker-2",
      queues: ["default", "mail"],
      concurrency: 4,
      leaseMs: 30_000,
      heartbeatMs: 10_000,
      pollMs: 250,
      maintenanceIntervalMs: 1_000,
      maintenanceRoutinePollMs: 60_000,
      registryIntervalMs: 5_000,
      lastSeenAt: "2026-08-10T12:00:00.000Z",
    },
  ],
};

describe("settings page", () => {
  it("shows the Statistics export section only when the client has statsExport", async () => {
    const { SettingsPage } = await import("./dashboard.js");
    const { RefreshBlockerProvider } = await import("./refresh-blockers.js");
    const { statsExportHandler } = await import("./pages/settings/stats-export-handler.js");
    // A client of a release before the statistics export has no statsExport. The type accepts
    // it, so an existing host adapter still compiles.
    const withoutExport: Pick<DashboardClient, "statsExport"> = {};
    const calls: unknown[] = [];
    const withExport: Pick<DashboardClient, "statsExport"> = {
      statsExport: (async (request: unknown) => {
        calls.push(request);
        return {};
      }) as unknown as NonNullable<DashboardClient["statsExport"]>,
    };
    const render = (client: Pick<DashboardClient, "statsExport">) =>
      renderToStaticMarkup(
        createElement(
          RefreshBlockerProvider,
          null,
          createElement(
            MantineProvider,
            null,
            createElement(SettingsPage, {
              data,
              saving: false,
              onSaveMaintenance: async () => undefined,
              onRevertMaintenance: async () => undefined,
              onExportStats: statsExportHandler(client),
            }),
          ),
        ),
      );
    expect(statsExportHandler(withoutExport)).toBeUndefined();
    expect(render(withoutExport)).not.toContain("Statistics export");
    expect(render(withExport)).toContain("Statistics export");
    expect(render(withExport)).toContain("Export statistics");
    await statsExportHandler(withExport)!({
      windowDays: 7,
      grain: "hour",
      includeErrorMessages: false,
    });
    expect(calls).toEqual([{ windowDays: 7, grain: "hour", includeErrorMessages: false }]);
  });

  it("separates browser preferences from read-only Workhorse policy", async () => {
    const { SettingsPage } = await import("./dashboard.js");
    const { RefreshBlockerProvider } = await import("./refresh-blockers.js");
    const html = renderToStaticMarkup(
      createElement(
        RefreshBlockerProvider,
        null,
        createElement(
          MantineProvider,
          null,
          createElement(SettingsPage, {
            data,
            saving: false,
            onSaveMaintenance: async () => undefined,
            onRevertMaintenance: async () => undefined,
          }),
        ),
      ),
    );

    // The last audited change of a setting names its actor and its reason.
    expect(html).toContain("Overridden by alice at");
    expect(html).toContain("shorter history for the audit");
    expect(html).toContain("Reverted by bob at");
    expect(html.match(/data-testid="policy-change"/g)).toHaveLength(2);
    expect(html).toContain("Your preferences");
    expect(html).toContain("Browser display timezone");
    expect(html).toContain("Workhorse settings");
    expect(html.indexOf("Your preferences")).toBeLessThan(html.indexOf("Workhorse settings"));
    expect(html).toContain("Database-wide settings");
    expect(html).toContain("Maintenance schedule");
    expect(html).toContain("Choose when database-wide cleanup runs");
    expect(html).toMatch(/mantine-Select-label[^>]*>Maintenance timezone/);
    expect(html).toContain("Advanced maintenance");
    expect(html).toContain("How often Workhorse checks that upcoming history partitions exist");
    expect(html).not.toMatch(/mantine-Select-label[^>]*>Partition preparation interval/);
    expect(html).toContain("Effective: 5 hours");
    expect(html).toContain("Effective: 5 minutes");
    expect(html).not.toContain("Custom partition preparation interval");
    expect(html).toContain("Statistics rollup interval");
    expect(html).toContain("Effective: Opted out");
    expect(html).toContain("Default: 1 minute");
    expect(html).toContain("Statistics group limit");
    expect(html).toContain("Effective: 200 groups");
    expect(html).toContain("Statistics recompute window");
    expect(html).toContain("Effective: 2 minutes");
    expect(html).toContain("Configuration note");
    expect(html).toContain("The statistics rollup is opted out while raw-history retention");
    expect(html).toContain("Retention windows");
    expect(html).toContain(
      "These effective values are read-only here because shortening them can permanently delete stored history",
    );
    expect(html).toContain("Cleanup limits");
    expect(html).toContain(
      "These read-only limits cap how much work each cleanup pass can perform",
    );
    expect(html).toContain("Operator override");
    // A default is stated only where an operator override makes it differ; rows still on the
    // application default carry a label instead of repeating the effective value.
    expect(html).toContain("Application default");
    expect(html).toContain("Default: UTC");
    expect(html).toContain("Default: 6 hours");
    expect(html).not.toContain("Default: 5 minutes");
    expect(html).not.toContain("Default: 200 groups");
    expect(html).toContain("Default: 14 days");
    expect(html).toContain("Effective: 7 days");
    expect(html).not.toContain('aria-label="Task events"');
    expect(html).not.toContain('aria-label="Finished tasks per cleanup pass"');
    expect(html).not.toContain("Preview impact");
    expect(html).not.toContain("Deletion impact");
    expect(html).not.toContain("Save cleanup limits");
    expect(html).toContain("Set at deploy");
    expect(html).toContain("<strong>worker-2</strong>");
    expect(html).toContain("<code>worker-1</code>");
    expect(html).toContain("30.0 s lease");
  });
});

describe("display time zone choices", () => {
  it("offers every zone the browser lists, after System and UTC", async () => {
    const { displayTimeZoneOptions, supportedTimeZones } =
      await import("./pages/settings/index.js");
    const zones = supportedTimeZones({
      supportedValuesOf: () => ["Africa/Abidjan", "Pacific/Auckland", "UTC"],
    });
    expect(zones).toEqual(["UTC", "Africa/Abidjan", "Pacific/Auckland"]);
    const values = displayTimeZoneOptions("system", zones).map(({ value }) => value);
    expect(values).toEqual(["system", "UTC", "Africa/Abidjan", "Pacific/Auckland"]);
  });

  it("offers more than the short list in this runtime", async () => {
    const { displayTimeZoneOptions } = await import("./pages/settings/index.js");
    const values = displayTimeZoneOptions("system").map(({ value }) => value);
    expect(values.slice(0, 2)).toEqual(["system", "UTC"]);
    expect(values.length).toBeGreaterThan(14);
    expect(values).toContain("Pacific/Auckland");
  });

  it("keeps the short list when the browser cannot list zones", async () => {
    const { supportedTimeZones } = await import("./pages/settings/index.js");
    for (const zones of [
      supportedTimeZones({}),
      supportedTimeZones({
        supportedValuesOf: () => {
          throw new RangeError("Invalid key");
        },
      }),
      supportedTimeZones({ supportedValuesOf: () => [] }),
    ]) {
      expect(zones).toHaveLength(13);
      expect(zones[0]).toBe("UTC");
      expect(zones).toContain("Europe/Kyiv");
    }
  });

  it("keeps a selected zone that the list does not contain", async () => {
    const { displayTimeZoneOptions } = await import("./pages/settings/index.js");
    const values = displayTimeZoneOptions("Asia/Calcutta", ["UTC", "Asia/Kolkata"]).map(
      ({ value }) => value,
    );
    expect(values).toEqual(["system", "UTC", "Asia/Kolkata", "Asia/Calcutta"]);
  });
});
