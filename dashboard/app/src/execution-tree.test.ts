import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { describe, expect, it, vi } from "vitest";
import { blockedDependencies, createExecutionTree, executionNode } from "./execution-tree.js";

const createdAt = "2026-10-20T12:30:00.000Z";
type ReadTask = (id: string) => Promise<DashboardTaskDetail>;
function child(parentTaskId: string, childTaskId: string) {
  return {
    parentTaskId,
    childTaskId,
    name: childTaskId,
    type: "charge",
    createdAt,
    joinedAt: null,
    outcomeState: null,
    error: { message: "private child error" },
  };
}

function task(id: string) {
  return {
    identity: { id, state: "blocked", concurrencyKey: "private key" },
    payload: "private payload",
    current: { outcome: { result: "private result" } },
    childLineage: { records: [child("parent", id), child(id, "leaf")], truncated: false },
    dependencyLineage: {
      records: [
        { dependentTaskId: "parent", prerequisiteTaskId: id, releasedAt: null },
        { dependentTaskId: id, prerequisiteTaskId: "leaf", releasedAt: null },
        { dependentTaskId: id, prerequisiteTaskId: "released", releasedAt: createdAt },
      ],
      truncated: false,
    },
  } as unknown as DashboardTaskDetail;
}

describe("execution evidence", () => {
  it("follows the five named child links to a signal without reading private values", async () => {
    const names = ["order", "fulfillment", "warehouse", "packing", "dispatch", "customs"];
    const read = vi.fn<ReadTask>(async (id) => {
      const detail = task(id);
      const index = names.indexOf(id);
      const next = names[index + 1];
      detail.childLineage.records = index ? [child(names[index - 1]!, id)] : [];
      if (next) {
        detail.childLineage.records.push(child(id, next));
        detail.dependencyLineage.records[1]!.prerequisiteTaskId = next;
      } else {
        detail.identity.state = "scheduled";
        detail.signalWait = { name: "permit", deadlineAt: createdAt };
      }
      return detail;
    });
    const tree = createExecutionTree(read);
    let node = executionNode(await read("order"));
    for (const name of names.slice(1)) {
      expect(node.blocked).toEqual({ children: 1, prerequisites: [] });
      expect(node.children[0]?.name).toBe(name);
      await tree.load(node.children[0]!.id);
      const branch = tree.getSnapshot().branches.get(name);
      if (branch?.status !== "loaded") throw new Error("Missing child");
      node = branch.node;
    }
    expect(node.suspension).toEqual({ kind: "Signal", name: "permit", deadline: createdAt });
    expect(read).toHaveBeenCalledTimes(6);
  });

  it("uses the current permit, not a timer marker, and drops the budget details", async () => {
    const detail = task("translation");
    detail.identity.state = "scheduled";
    detail.current.runtime = {
      waitName: "permit:42",
      checkpointPermit: {
        name: "translate",
        budget: "private budget",
        cost: 3,
        denialCount: 2,
        wakeAt: createdAt,
      },
    } as NonNullable<DashboardTaskDetail["current"]["runtime"]>;
    detail.waits = [
      {
        name: "translate",
        mode: "relative",
        durationMs: 1000,
        requestedWakeAt: null,
        wakeAt: createdAt,
        attempt: 1,
        fenceToken: "1",
        workerId: "previous-worker",
        createdAt,
      },
    ];
    const tree = createExecutionTree(async () => detail);
    await tree.load("translation");
    const branch = tree.getSnapshot().branches.get("translation");
    if (branch?.status !== "loaded") throw new Error("Missing child");
    expect(branch.node.suspension).toEqual({
      kind: "Checkpoint permit",
      name: "translate",
      deadline: createdAt,
    });
    expect(JSON.stringify(branch)).not.toMatch(
      /private|permit:42|denialCount|cost|previous-worker/,
    );
    detail.identity.state = "canceled";
    await tree.load("translation", true);
    expect(tree.getSnapshot().reads).toBe(2);
    expect(tree.getSnapshot().branches.get("translation")).toMatchObject({
      node: { state: "canceled", suspension: null },
    });
    detail.identity.state = "scheduled";
    delete detail.current.runtime.checkpointPermit;
    expect(executionNode(detail).suspension).toBeNull();
    detail.signalWait = { name: "permit:42", deadlineAt: createdAt };
    expect(executionNode(detail).suspension?.kind).toBe("Signal");
  });

  it("does not keep decision context or show a boundary after cancellation", () => {
    const detail = task("approval");
    detail.identity.state = "scheduled";
    detail.humanWait = { name: "approve", context: "private", deadlineAt: createdAt };
    expect(executionNode(detail).suspension).toEqual({
      kind: "Human decision",
      name: "approve",
      deadline: createdAt,
    });
    detail.identity.state = "canceled";
    expect(executionNode(detail).suspension).toBeNull();
  });

  it("distinguishes joins from dependency gates and ignores released and reverse edges", () => {
    const detail = task("middle");
    expect(blockedDependencies(detail)).toEqual({ children: 1, prerequisites: [] });
    detail.dependencyLineage.records[2]!.releasedAt = null;
    expect(blockedDependencies(detail)).toEqual({ children: 1, prerequisites: ["released"] });
    detail.dependencyLineage.records[1]!.releasedAt = createdAt;
    expect(blockedDependencies(detail)).toEqual({ children: 0, prerequisites: ["released"] });
    detail.identity.state = "ready";
    expect(blockedDependencies(detail)).toBeNull();
  });

  it("does not guess which relationship blocks the task", () => {
    const detail = task("middle");
    detail.childLineage.truncated = true;
    expect(blockedDependencies(detail)).toBe("incomplete");
    detail.childLineage.truncated = false;
    detail.dependencyLineage.truncated = true;
    expect(blockedDependencies(detail)).toBe("incomplete");
    detail.dependencyLineage.truncated = false;
    detail.dependencyLineage.records = [];
    expect(blockedDependencies(detail)).toBe("unknown");
  });

  it("keeps 100 direct children in addition to the incoming parent link", () => {
    const detail = task("middle");
    for (let index = 1; index < 100; index++)
      detail.childLineage.records.push(child("middle", `leaf-${index}`));
    detail.dependencyLineage.truncated = true;
    const node = executionNode(detail);
    expect(node.children).toHaveLength(100);
    expect(node.children[0]?.id).toBe("leaf");
    expect(node.truncated).toBe(false);
    expect(node.blocked).toBe("incomplete");
    detail.childLineage.records.push(child("middle", "overflow"));
    expect(executionNode(detail).children).toHaveLength(100);
    expect(executionNode(detail).truncated).toBe(true);
  });
});

describe("execution tree reads", () => {
  it("keeps the ready state but not the claim budget or its history", async () => {
    const detail = task("translation");
    detail.identity.state = "ready";
    detail.claimBudget = {
      name: "private claim budget",
      cost: 3,
      current: {
        defined: true,
        rateLimit: 1,
        rateIntervalMs: 15000,
        burst: 4,
        availableTokens: 1,
        cooldownUntil: null,
        tokensReadyAt: createdAt,
        maxActive: null,
        atCapacity: null,
      },
    };
    detail.events = [
      {
        id: "claim",
        attempt: 1,
        type: "claimed",
        details: { claim_budget: { name: "private recorded budget", cost: 2 } },
        occurredAt: createdAt,
      },
    ];
    const tree = createExecutionTree(async () => detail);
    await tree.load(detail.identity.id);
    const branch = tree.getSnapshot().branches.get(detail.identity.id);
    expect(branch).toMatchObject({
      status: "loaded",
      node: { state: "ready", blocked: null, suspension: null },
    });
    expect(JSON.stringify(branch)).not.toMatch(
      /private|claimBudget|claim_budget|tokensReadyAt|events|cost/,
    );
  });

  it("loads only the requested task, once, and caches only display fields", async () => {
    const read = vi.fn<ReadTask>(async (id) => task(id));
    const tree = createExecutionTree(read);
    expect(read).not.toHaveBeenCalled();
    const pending = tree.load("middle");
    expect(tree.getSnapshot().branches.get("middle")).toEqual({ status: "loading" });
    await Promise.all([tree.load("middle"), tree.load("sibling"), pending]);
    await tree.load("middle");
    expect(read.mock.calls).toEqual([["middle"]]);
    const branch = tree.getSnapshot().branches.get("middle");
    expect(branch).toMatchObject({
      status: "loaded",
      node: { id: "middle", children: [{ id: "leaf" }] },
    });
    expect(JSON.stringify(branch)).not.toContain("private");
    await tree.load("middle", true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("drops error text, rejects the wrong identity and lets the operator retry", async () => {
    const read = vi
      .fn<ReadTask>(async (id) => task(id))
      .mockRejectedValueOnce({ code: "NOT_FOUND", message: "private" })
      .mockRejectedValueOnce(new Error("private"))
      .mockResolvedValueOnce(task("different"));
    const tree = createExecutionTree(read);
    for (const status of ["missing", "error", "error"]) {
      await tree.load("middle");
      expect(tree.getSnapshot().branches.get("middle")).toEqual({ status });
    }
    await tree.load("middle");
    expect(tree.getSnapshot().branches.get("middle")?.status).toBe("loaded");
  });

  it("caps reads including retries and reloads", async () => {
    const read = vi.fn<ReadTask>(async (id) => task(id)).mockRejectedValueOnce(new Error());
    const tree = createExecutionTree(read);
    for (let index = 0; index < 13; index++) await tree.load("middle", true);
    await tree.load("sibling");
    expect(read).toHaveBeenCalledTimes(12);
    expect(tree.getSnapshot().branches.has("sibling")).toBe(false);
  });

  it("stops notifying a subscriber that left while a read was pending", async () => {
    const tree = createExecutionTree(async (id) => task(id));
    const changed = vi.fn<() => void>();
    const unsubscribe = tree.subscribe(changed);
    const pending = tree.load("middle");
    unsubscribe();
    await pending;
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
