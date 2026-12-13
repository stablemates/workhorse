import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { composeDashboardBindings } from "../spec/generate-bindings.js";
import { composeDashboardSpec } from "../spec/generate.js";
import { dashboardDefinitionPrefix } from "../spec/response-schemas.js";

const repositoryDirectory = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const artifactDirectory = join(repositoryDirectory, "dashboard", "v1");

// Building the checker program over the router's type graph dominates this test's runtime.
it("commits dashboard/v1 artifacts that match the router", { timeout: 120_000 }, async () => {
  const artifacts = composeDashboardSpec();
  for (const [name, content] of Object.entries(artifacts)) {
    const committed = await readFile(join(artifactDirectory, name), "utf8");
    expect(committed, `${name} is stale; run pnpm dashboard-spec:generate`).toBe(content);
  }
  const bindings = await composeDashboardBindings();
  for (const [name, content] of Object.entries(bindings)) {
    const committed = await readFile(join(repositoryDirectory, name), "utf8");
    expect(committed, `${name} is stale; run pnpm dashboard-spec:generate`).toBe(content);
  }
});

it("names every shared wire type with the Dashboard prefix", async () => {
  const committed = await readFile(join(artifactDirectory, "procedures.json"), "utf8");
  const contract = JSON.parse(committed) as { $defs: Record<string, unknown> };
  const names = Object.keys(contract.$defs);
  expect(names.length).toBeGreaterThan(0);
  // A core type that reaches a response would otherwise name a second CancelStatus or Json in the
  // generated Go and Python bindings, beside the core one the same SDK already exports.
  expect(names.filter((name) => !name.startsWith(dashboardDefinitionPrefix))).toEqual([]);
});

it("accepts a schedule row without the skip keys that schema 86 adds", async () => {
  const committed = await readFile(join(artifactDirectory, "procedures.json"), "utf8");
  const contract = JSON.parse(committed) as {
    $defs: Record<string, { properties: Record<string, unknown>; required: string[] }>;
  };
  const row = contract.$defs.DashboardScheduleRow!;
  // The dashboard accepts schema 76 and later, and a database below schema 86 returns no skip keys.
  const skipKeys = ["lastSkippedAt", "lastSkippedCount", "lastSkippedThrough"];
  expect(Object.keys(row.properties)).toEqual(expect.arrayContaining(skipKeys));
  expect(row.required.filter((key) => skipKeys.includes(key))).toEqual([]);
  expect(row.required).toContain("evaluatorCount");
});

it("accepts a schedule row without the occurrence cap key that schema 88 adds", async () => {
  const committed = await readFile(join(artifactDirectory, "procedures.json"), "utf8");
  const contract = JSON.parse(committed) as {
    $defs: Record<string, { properties: Record<string, unknown>; required: string[] }>;
  };
  const row = contract.$defs.DashboardScheduleRow!;
  // A database below schema 88 counts every occurrence and returns no cap key.
  expect(row.properties.occurrenceCountCapped).toEqual({ type: "boolean" });
  expect(row.required).not.toContain("occurrenceCountCapped");
  expect(row.required).toContain("occurrenceCount");
});

it("accepts a task detail without the group key that schema 90 adds", async () => {
  const committed = await readFile(join(artifactDirectory, "procedures.json"), "utf8");
  const contract = JSON.parse(committed) as {
    $defs: Record<string, { properties: Record<string, unknown>; required: string[] }>;
  };
  const detail = contract.$defs.DashboardTaskDetail!;
  // The dashboard accepts schema 76 and later, and a database below schema 90 returns no group key.
  expect(Object.keys(detail.properties)).toContain("group");
  expect(detail.required).not.toContain("group");
  expect(detail.required).toContain("humanWait");
  expect(contract.$defs.DashboardTaskGroupMembership!.required).toEqual([
    "id",
    "position",
    "state",
  ]);
});

it("shares optional feature hints between both task lists and task detail", async () => {
  const committed = await readFile(join(artifactDirectory, "procedures.json"), "utf8");
  const { $defs } = JSON.parse(committed);
  for (const page of [$defs.DashboardTasksPage, $defs.DashboardTasksCursorPage]) {
    expect(page.properties.tasks.items).toEqual({ $ref: "#/$defs/DashboardTaskRow" });
  }
  for (const task of [$defs.DashboardTaskRow, $defs.DashboardTaskDetail]) {
    expect(task.required).not.toContain("featureHints");
    expect(task.properties.featureHints).toEqual({ $ref: "#/$defs/DashboardTaskFeatureHints" });
  }
  const hints = $defs.DashboardTaskFeatureHints;
  expect(hints.required ?? []).toEqual([]);
  const text = { type: "string" };
  const number = { type: "number" };
  const flag = { type: "boolean" };
  expect(hints.properties).toEqual({
    deadlineAt: text,
    executionTimeoutMs: number,
    hasConcurrencyKey: flag,
    queueMaxActive: number,
    queueMaxActivePerKey: number,
    queueRateLimit: number,
    queueRateIntervalMs: number,
    queueBurst: number,
    keyRateLimit: number,
    keyRateIntervalMs: number,
    keyBurst: number,
    budgetName: text,
    budgetCost: number,
    budgetMaxActive: number,
    budgetRateLimit: number,
    budgetRateIntervalMs: number,
    budgetBurst: number,
    cooldownUntil: text,
    permitName: text,
    permitBudget: text,
    permitCost: number,
    permitWakeAt: text,
    groupId: text,
    scheduleName: text,
    scheduleNamespace: text,
    hasChildren: flag,
    isChild: flag,
    hasCheckpoints: flag,
    hasDependencies: flag,
    hasBatch: flag,
    enqueueMode: { enum: ["debounce", "idempotency", "throttle"] },
    enqueueWindowMs: number,
    debounceSchedule: { enum: ["preserve", "reset"] },
    queuePaused: flag,
  });
});

it("allows task detail without a claim budget or without current budget data", async () => {
  const committed = await readFile(join(artifactDirectory, "procedures.json"), "utf8");
  const { $defs } = JSON.parse(committed);
  const detail = $defs.DashboardTaskDetail;
  const budget = detail.properties.claimBudget;
  expect(detail.required).not.toContain("claimBudget");
  expect(budget.required).toEqual(["name", "cost"]);
  expect(budget.properties.current.required).toEqual([
    "defined",
    "rateLimit",
    "rateIntervalMs",
    "burst",
    "availableTokens",
    "cooldownUntil",
    "tokensReadyAt",
    "maxActive",
    "atCapacity",
  ]);
  expect($defs.DashboardTaskRow.properties).not.toHaveProperty("claimBudget");
});

it("keeps the checkpoint permit optional and only on the runtime in task detail", async () => {
  const committed = await readFile(join(artifactDirectory, "procedures.json"), "utf8");
  const { $defs } = JSON.parse(committed);
  const runtime = $defs.DashboardTaskDetail.properties.current.properties.runtime.anyOf.find(
    (schema: { type: string }) => schema.type === "object",
  );
  expect(runtime.required).toContain("waitName");
  expect(runtime.required).not.toContain("checkpointPermit");
  expect(runtime.properties.checkpointPermit.required).toEqual([
    "name",
    "budget",
    "cost",
    "denialCount",
    "wakeAt",
  ]);
  expect($defs.DashboardTaskRow.properties).not.toHaveProperty("checkpointPermit");
});
