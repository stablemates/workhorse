import { describe, expect, it } from "vitest";
import { OBSERVATION_FORMAT, type SoakObservation, type ThroughputDay } from "./observation.js";
import { buildSoakReport, renderSoakReport } from "./report.js";

function throughputDay(day: string, enqueued: number, succeeded: number): ThroughputDay {
  return {
    day,
    enqueued,
    taskSucceeded: succeeded,
    taskFailed: 0,
    taskCanceled: 0,
    attemptSucceeded: succeeded,
    attemptFailed: 0,
    attemptRetry: 0,
    attemptLeaseExpired: 0,
    attemptCanceled: 0,
    attemptOther: 0,
  };
}

interface ObservationOverrides {
  partitionDays?: string[];
  baselineAppliedAt?: string;
  migrations?: { version: number; description: string; appliedAt: string }[];
  retainedBefore?: string;
  throughput?: ThroughputDay[];
  killRecovery?: SoakObservation["killRecovery"];
  runtimeStorage?: Partial<SoakObservation["runtimeStorage"]>;
}

function observation(observedAt: string, overrides: ObservationOverrides = {}): SoakObservation {
  const days = overrides.partitionDays ?? [];
  return {
    format: OBSERVATION_FORMAT,
    observedAt,
    database: { name: "workhorse_demo", serverVersion: "17.4" },
    installation: {
      schemaVersion: 1,
      protocolVersions: [1],
      migrations: overrides.migrations ?? [
        {
          version: 1,
          description: "baseline",
          appliedAt: overrides.baselineAppliedAt ?? "2025-12-01T00:00:00.000Z",
        },
      ],
    },
    partitions: {
      parents: [
        { parent: "task_event", days, defaultRows: 0 },
        { parent: "attempt_history", days, defaultRows: 0 },
      ],
      oldestSurvivingDay: days.at(0) ?? null,
      oldestSurvivingAgeDays: days.length === 0 ? null : 14,
    },
    retention: {
      taskEventRetentionDays: 14,
      attemptHistoryRetentionDays: 14,
      statisticsRetentionDays: 14,
      historyPartitionsPerPass: 4,
      historyRetainedBefore: overrides.retainedBefore ?? "2025-12-18T00:00:00.000Z",
      retentionLastCompletedAt: observedAt,
      retentionLastCompletedLocalDate: observedAt.slice(0, 10),
      partitionsLastCompletedAt: observedAt,
    },
    throughput: overrides.throughput ?? [],
    backlog: { ready: 5, active: 2 },
    runtimeStorage: {
      indexes: [
        { name: "task_runtime_ready_idx", bytes: 8192 },
        { name: "task_runtime_pkey", bytes: 8192 },
      ],
      heapBytes: 16384,
      liveTuples: 7,
      deadTuples: 0,
      autovacuumCount: 0,
      lastAutovacuumAt: null,
      reloptions: ["fillfactor=70"],
      ...overrides.runtimeStorage,
    },
    workers: [],
    queueHealth: { captured_at: observedAt, status: { level: "healthy", reasons: [] } },
    ...(overrides.killRecovery === undefined ? {} : { killRecovery: overrides.killRecovery }),
  };
}

/** Three observations a day apart, with retention retiring one day between each pair. */
function series(): SoakObservation[] {
  return [
    observation("2026-01-01T00:10:00.000Z", {
      partitionDays: ["2025-12-30", "2025-12-31", "2026-01-01", "2026-01-02"],
      throughput: [throughputDay("2025-12-31", 100, 100)],
    }),
    observation("2026-01-02T00:10:00.000Z", {
      partitionDays: ["2025-12-31", "2026-01-01", "2026-01-02", "2026-01-03"],
      retainedBefore: "2025-12-19T00:00:00.000Z",
      throughput: [throughputDay("2025-12-31", 100, 100), throughputDay("2026-01-01", 200, 190)],
    }),
    observation("2026-01-03T00:10:00.000Z", {
      partitionDays: ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"],
      retainedBefore: "2025-12-20T00:00:00.000Z",
      throughput: [throughputDay("2026-01-01", 200, 190), throughputDay("2026-01-02", 300, 300)],
    }),
  ];
}

function retainedProcessingSeries(): SoakObservation[] {
  const days = Array.from(
    { length: 16 },
    (_, index) => `2026-01-${String(index + 1).padStart(2, "0")}`,
  );
  return [
    observation("2026-01-01T00:10:00.000Z", {
      partitionDays: ["2025-12-10", ...days.slice(0, 3)],
    }),
    observation("2026-01-15T12:00:00.000Z", {
      partitionDays: days,
      retainedBefore: "2026-01-01T00:00:00.000Z",
    }),
    observation("2026-01-17T00:10:00.000Z", {
      partitionDays: [...days, "2026-01-17"],
      retainedBefore: "2026-01-01T00:00:00.000Z",
      throughput: days.map((day) => throughputDay(day, 100, 100)),
      migrations: [
        { version: 1, description: "baseline", appliedAt: "2025-12-01T00:00:00.000Z" },
        { version: 2, description: "first release", appliedAt: "2026-01-02T00:00:00.000Z" },
        { version: 3, description: "second release", appliedAt: "2026-01-03T00:00:00.000Z" },
      ],
      killRecovery: {
        workerId: "killed-worker",
        killedAt: "2026-01-02T09:00:00.000Z",
        windowEnd: "2026-01-02T10:00:00.000Z",
        leaseExpiredAttempts: 1,
        affectedTasks: 1,
        tasksSettled: 1,
        tasksLive: 0,
        tasksLost: 0,
        tasksSucceededMoreThanOnce: 0,
      },
    }),
  ];
}

describe("soak report", () => {
  it("refuses to report on nothing", () => {
    expect(() => buildSoakReport([])).toThrow(/at least one observation/);
  });

  it("counts a day as rolled over only once and only inside the window", () => {
    const report = buildSoakReport(series());

    // 2025-12-31 precedes the window and 2026-01-04 is prepared rather than reached.
    expect(report.partitions.rolloverDays).toEqual(["2026-01-01", "2026-01-02", "2026-01-03"]);
  });

  it("follows each runtime index across the window", () => {
    const report = buildSoakReport([
      observation("2026-01-01T00:10:00.000Z", {
        runtimeStorage: {
          indexes: [
            { name: "task_runtime_ready_idx", bytes: 139_264 },
            { name: "task_runtime_pkey", bytes: 90_112 },
          ],
          heapBytes: 2_195_456,
          autovacuumCount: 4,
        },
      }),
      observation("2026-01-02T00:10:00.000Z", {
        runtimeStorage: {
          indexes: [
            { name: "task_runtime_ready_idx", bytes: 4_554_752 },
            { name: "task_runtime_pkey", bytes: 180_224 },
          ],
          heapBytes: 7_380_992,
          autovacuumCount: 11,
          reloptions: ["fillfactor=70", "autovacuum_vacuum_scale_factor=0.01"],
        },
      }),
    ]);

    expect(report.runtimeStorage.indexes.map((index) => index.name)).toEqual([
      "task_runtime_pkey",
      "task_runtime_ready_idx",
    ]);
    expect(report.runtimeStorage.indexes[0]).toMatchObject({
      firstBytes: 90_112,
      lastBytes: 180_224,
      maximumBytes: 180_224,
      growth: 2,
    });
    expect(report.runtimeStorage.indexes[1]).toMatchObject({
      firstBytes: 139_264,
      lastBytes: 4_554_752,
      maximumBytes: 4_554_752,
    });
    expect(report.runtimeStorage.indexes[1]!.growth).toBeCloseTo(32.7, 1);
    expect(report.runtimeStorage.autovacuumPasses).toBe(7);
    expect(report.runtimeStorage.reloptions).toEqual([
      "fillfactor=70",
      "autovacuum_vacuum_scale_factor=0.01",
    ]);
    expect(renderSoakReport(report)).toContain("4.3 MiB");
  });

  it("counts vacuum passes across a statistics reset", () => {
    const report = buildSoakReport([
      observation("2026-01-01T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 40 } }),
      observation("2026-01-02T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 2 } }),
    ]);

    expect(report.runtimeStorage.autovacuumPasses).toBe(2);
  });

  it("accumulates vacuum passes before, during, and after one or more statistics resets", () => {
    const singleReset = buildSoakReport([
      observation("2026-01-01T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 10 } }),
      observation("2026-01-02T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 40 } }),
      observation("2026-01-03T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 2 } }),
      observation("2026-01-04T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 7 } }),
    ]);

    expect(singleReset.runtimeStorage.autovacuumPasses).toBe(37);

    const multipleResets = buildSoakReport([
      observation("2026-01-01T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 10 } }),
      observation("2026-01-02T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 25 } }),
      observation("2026-01-03T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 3 } }),
      observation("2026-01-04T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 8 } }),
      observation("2026-01-05T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 0 } }),
      observation("2026-01-06T00:10:00.000Z", { runtimeStorage: { autovacuumCount: 4 } }),
    ]);

    expect(multipleResets.runtimeStorage.autovacuumPasses).toBe(27);
  });

  it("reads a dropped partition as a retention pass", () => {
    const report = buildSoakReport(series());

    expect(report.retention.droppedDays).toEqual(["2025-12-30", "2025-12-31"]);
    expect(report.retention.passesThatDroppedAPartition).toBe(2);
    expect(report.retention.passes[0]).toMatchObject({
      dropped: [
        { parent: "task_event", day: "2025-12-30" },
        { parent: "attempt_history", day: "2025-12-30" },
      ],
      retainedBeforeFrom: "2025-12-18T00:00:00.000Z",
      retainedBeforeTo: "2025-12-19T00:00:00.000Z",
    });
  });

  it("records a retention movement that dropped nothing", () => {
    const observations = [
      observation("2026-01-01T00:10:00.000Z", { partitionDays: ["2026-01-01"] }),
      observation("2026-01-02T00:10:00.000Z", {
        partitionDays: ["2026-01-01", "2026-01-02"],
        retainedBefore: "2025-12-19T00:00:00.000Z",
      }),
    ];

    const report = buildSoakReport(observations);

    expect(report.retention.passes).toHaveLength(1);
    expect(report.retention.passesThatDroppedAPartition).toBe(0);
  });

  it("merges closed days once and reports totals only from inside the window", () => {
    const report = buildSoakReport(series());

    // 2025-12-31 closed before the first observation, so it is context and not window throughput.
    expect(report.throughput.days.map((day) => day.day)).toEqual(["2026-01-01", "2026-01-02"]);
    expect(report.throughput.totals.enqueued).toBe(500);
    expect(report.throughput.totals.taskSucceeded).toBe(490);
    expect(report.throughput.disagreements).toEqual([]);
    expect(report.reconciliation).toMatchObject({ enqueued: 500, settled: 490, residual: 10 });
  });

  it("names a closed day two observations disagreed about", () => {
    const observations = series();
    observations[2]!.throughput = [throughputDay("2026-01-01", 999, 190)];

    expect(buildSoakReport(observations).throughput.disagreements).toEqual(["2026-01-01"]);
  });

  it("reads a new baseline timestamp as a reinstall", () => {
    const observations = series();
    observations[2]!.installation.migrations = [
      { version: 1, description: "baseline", appliedAt: "2026-01-02T12:00:00.000Z" },
    ];

    const report = buildSoakReport(observations);

    expect(report.installation.reinstalls).toHaveLength(1);
    expect(report.gate.find((check) => check.bar.includes("never reinstalled"))?.met).toBe(false);
  });

  it("counts only migrations applied inside the window", () => {
    const observations = series();
    observations[2]!.installation.migrations = [
      { version: 1, description: "baseline", appliedAt: "2025-12-01T00:00:00.000Z" },
      { version: 2, description: "before the window", appliedAt: "2025-12-20T00:00:00.000Z" },
      { version: 3, description: "inside the window", appliedAt: "2026-01-02T00:00:00.000Z" },
    ];

    const report = buildSoakReport(observations);

    expect(report.installation.migrationsAppliedInWindow.map((row) => row.version)).toEqual([3]);
  });

  it("calls a kill clean only when nothing was lost and nothing ran twice", () => {
    const clean = {
      workerId: "demo-typescript-1",
      killedAt: "2026-01-02T09:00:00.000Z",
      windowEnd: "2026-01-02T15:00:00.000Z",
      leaseExpiredAttempts: 12,
      affectedTasks: 12,
      tasksSettled: 11,
      tasksLive: 1,
      tasksLost: 0,
      tasksSucceededMoreThanOnce: 0,
    };
    const observations = series();
    observations[1]!.killRecovery = clean;
    observations[2]!.killRecovery = { ...clean, tasksLost: 1, tasksSettled: 10 };

    const report = buildSoakReport(observations);

    expect(report.kills.map((kill) => kill.clean)).toEqual([true, false]);
  });

  it("does not call a kill that expired no lease clean", () => {
    const observations = series();
    observations[1]!.killRecovery = {
      workerId: "demo-go-1",
      killedAt: "2026-01-02T09:00:00.000Z",
      windowEnd: "2026-01-02T15:00:00.000Z",
      leaseExpiredAttempts: 0,
      affectedTasks: 0,
      tasksSettled: 0,
      tasksLive: 0,
      tasksLost: 0,
      tasksSucceededMoreThanOnce: 0,
    };

    expect(buildSoakReport(observations).kills[0]?.clean).toBe(false);
  });

  it("names the day nobody observed", () => {
    const observations = [
      observation("2026-01-01T00:10:00.000Z", { partitionDays: ["2026-01-01"] }),
      observation("2026-01-03T00:10:00.000Z", { partitionDays: ["2026-01-03"] }),
    ];

    const report = buildSoakReport(observations);

    expect(report.coverage.gapDays).toEqual(["2026-01-02"]);
    expect(report.coverage.longestConsecutiveDays).toBe(1);
  });

  it("holds the gate open until every bar is met", () => {
    const report = buildSoakReport(series());

    expect(report.met).toBe(false);
    expect(report.gate.filter((check) => check.met)).toHaveLength(2);
  });

  it("accepts retained completion records without daily collector files", () => {
    const report = buildSoakReport(retainedProcessingSeries());

    expect(report.coverage.longestConsecutiveDays).toBe(1);
    expect(report.processing.longestConsecutiveDays).toBe(16);
    expect(report.processing.afterRetentionDays).toEqual(["2026-01-16"]);
    expect(report.met).toBe(true);
  });

  it("counts retained processing days before the first collector observation", () => {
    const report = buildSoakReport([retainedProcessingSeries()[2]!]);
    expect(report.coverage.observedDays).toEqual(["2026-01-17"]);
    expect(report.processing.longestConsecutiveDays).toBe(16);
    expect(report.gate[0]?.met).toBe(true);
    expect(report.met).toBe(false);
  });

  it("requires fourteen complete processing days and accepts exactly fourteen", () => {
    const observations = retainedProcessingSeries();
    observations[2]!.throughput = observations[2]!.throughput.slice(2);
    expect(buildSoakReport(observations).met).toBe(true);

    observations[2]!.throughput = observations[2]!.throughput.slice(1);
    expect(buildSoakReport(observations).gate[0]?.met).toBe(false);
  });

  it("does not count idle days or the observation's current day", () => {
    const observations = retainedProcessingSeries();
    observations[2]!.throughput[7]!.taskSucceeded = 0;
    observations[2]!.throughput.push(throughputDay("2026-01-17", 100, 100));
    const report = buildSoakReport(observations);

    expect(report.processing.longestConsecutiveDays).toBe(8);
    expect(report.processing.days).not.toContain("2026-01-17");
    expect(report.met).toBe(false);
  });

  it("does not count a day with conflicting completion records", () => {
    const observations = retainedProcessingSeries();
    observations[1]!.throughput = [throughputDay("2026-01-08", 99, 99)];
    const report = buildSoakReport(observations);

    expect(report.throughput.disagreements).toEqual(["2026-01-08"]);
    expect(report.processing.longestConsecutiveDays).toBe(8);
    expect(report.met).toBe(false);
  });

  it("requires processing on a complete day after an observed retention deletion", () => {
    const observations = retainedProcessingSeries();
    observations[2]!.throughput.pop();
    const report = buildSoakReport(observations);

    expect(report.processing.longestConsecutiveDays).toBe(15);
    expect(report.retention.passesThatDroppedAPartition).toBe(1);
    expect(report.processing.afterRetentionDays).toEqual([]);
    expect(report.met).toBe(false);
  });

  it("does not combine evidence from databases with different names", () => {
    const observations = retainedProcessingSeries();
    observations[2]!.database.name = "another_database";
    expect(() => buildSoakReport(observations)).toThrow(/one database/);
  });

  it("recognizes a baseline after the migration chain was pruned", () => {
    const observations = retainedProcessingSeries();
    for (const entry of observations) {
      entry.installation.migrations = [
        { version: 91, description: "baseline", appliedAt: "2025-12-01T00:00:00.000Z" },
      ];
    }
    const report = buildSoakReport(observations);
    expect(report.installation.baselineAppliedAt).toBe("2025-12-01T00:00:00.000Z");
    expect(report.gate.find((check) => check.bar.includes("never reinstalled"))?.met).toBe(true);
  });

  it("does not prove installation continuity without a baseline", () => {
    const observations = retainedProcessingSeries();
    for (const entry of observations) entry.installation.migrations = [];
    expect(
      buildSoakReport(observations).gate.find((check) => check.bar.includes("never reinstalled"))
        ?.met,
    ).toBe(false);
  });

  it("renders every section a reader has to check", () => {
    const markdown = renderSoakReport(buildSoakReport(series()));

    for (const heading of [
      "## Gate 4",
      "## Window",
      "## Installation continuity",
      "## Partition rollovers",
      "## Retention passes",
      "## Throughput and failures",
      "## Enqueued against settled",
      "## Ungraceful kills",
      "## Queue health at each end",
    ]) {
      expect(markdown).toContain(heading);
    }
    expect(markdown).toContain("No kill was reconciled.");
  });
});
