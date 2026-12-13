import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";

export const executionDepth = 6;
export const executionReadLimit = 12;
export const executionPageSize = 10;
const childLimit = 100;

export function blockedDependencies(
  task: DashboardTaskDetail,
): null | "incomplete" | "unknown" | { children: number; prerequisites: string[] } {
  if (task.identity.state !== "blocked") return null;
  if (task.childLineage.truncated || task.dependencyLineage.truncated) return "incomplete";
  const children = new Set(
    task.childLineage.records
      .filter((edge) => edge.parentTaskId === task.identity.id)
      .map((edge) => edge.childTaskId),
  );
  const pending = task.dependencyLineage.records.filter(
    (edge) => edge.dependentTaskId === task.identity.id && edge.releasedAt === null,
  );
  if (pending.length === 0) return "unknown";
  const prerequisites = pending
    .map((edge) => edge.prerequisiteTaskId)
    .filter((id) => !children.has(id));
  return { children: pending.length - prerequisites.length, prerequisites };
}

function suspension(task: DashboardTaskDetail) {
  if (task.identity.state !== "scheduled") return null;
  const permit = task.current.runtime?.checkpointPermit;
  if (permit) return { kind: "Checkpoint permit", name: permit.name, deadline: permit.wakeAt };
  const external = task.signalWait ?? task.humanWait;
  if (external) {
    return {
      kind: task.signalWait ? "Signal" : "Human decision",
      name: external.name,
      deadline: external.deadlineAt,
    };
  }
  const name = task.current.runtime?.waitName;
  const timer = name && task.waits.find((wait) => wait.name === name);
  return timer ? { kind: "Timer", name: timer.name, deadline: timer.wakeAt } : null;
}

export function executionNode(task: DashboardTaskDetail) {
  const { id, state } = task.identity;
  const edges = task.childLineage.records.filter((edge) => edge.parentTaskId === id);
  return {
    id,
    state,
    suspension: suspension(task),
    blocked: blockedDependencies(task),
    truncated: task.childLineage.truncated || edges.length > childLimit,
    children: edges.slice(0, childLimit).map((edge) => ({
      id: edge.childTaskId,
      name: edge.name,
      type: edge.type,
      joined: edge.joinedAt !== null,
      outcome: edge.outcomeState,
    })),
  };
}

export type ExecutionNode = ReturnType<typeof executionNode>;
type Branch =
  | { status: "loaded"; node: ExecutionNode; loadedAt: string }
  | { status: "loading" | "missing" | "error" };

export function createExecutionTree(read: (id: string) => Promise<DashboardTaskDetail>) {
  const listeners = new Set<() => void>();
  let snapshot = { branches: new Map<string, Branch>(), reads: 0, loading: false };
  function update(id: string, branch: Branch) {
    const loading = branch.status === "loading";
    snapshot = {
      branches: new Map(snapshot.branches).set(id, branch),
      reads: snapshot.reads + (loading ? 1 : 0),
      loading,
    };
    for (const listener of listeners) listener();
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    async load(id: string, reload = false) {
      if (snapshot.loading || snapshot.reads >= executionReadLimit) return;
      if (!reload && snapshot.branches.get(id)?.status === "loaded") return;
      update(id, { status: "loading" });
      try {
        const detail = await read(id);
        if (detail.identity.id !== id) {
          update(id, { status: "error" });
          return;
        }
        update(id, {
          status: "loaded",
          node: executionNode(detail),
          loadedAt: new Date().toISOString(),
        });
      } catch (error) {
        const missing =
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "NOT_FOUND";
        update(id, { status: missing ? "missing" : "error" });
      }
    },
  };
}
