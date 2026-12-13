import { Button, Group, Stack, Text } from "@mantine/core";
import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { useMemo, useState, useSyncExternalStore } from "react";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { useDashboardClient } from "../core.js";
import {
  createExecutionTree,
  executionDepth,
  executionNode,
  executionPageSize,
  executionReadLimit,
  type ExecutionNode,
} from "../execution-tree.js";
import { formatClock, formatExact } from "../preferences.js";
import { isTerminalTaskState } from "../presentation.js";
import { StatusLabel } from "../status-badge.js";
import { DrawerSection } from "./task-detail-overview.js";
import {
  RelatedTaskLink,
  RelatedTaskLinks,
  type LineageNavigationProps,
} from "./task-detail-relations.js";

type Tree = ReturnType<typeof createExecutionTree>;

export function ExecutionTree({
  task,
  ...navigation
}: { task: DashboardTaskDetail } & LineageNavigationProps) {
  const client = useDashboardClient();
  const tree = useMemo(() => createExecutionTree((id) => client.taskDetail({ id })), [client]);
  const snapshot = useSyncExternalStore(tree.subscribe, tree.getSnapshot, tree.getSnapshot);
  const root = executionNode(task);
  const parent = task.childLineage.records.find((edge) => edge.childTaskId === root.id);
  if (!parent && !root.children.length && !root.truncated) return null;
  return (
    <DrawerSection id="execution-tree-heading" title="Execution tree">
      <Stack gap="xs" className="execution-tree">
        {parent ? (
          <Group gap="xs">
            <Text size="xs" fw={600}>
              Parent
            </Text>
            <RelatedTaskLink id={parent.parentTaskId} {...navigation} />
            <Text size="xs" c="dimmed">
              {parent.name} · {joinLabel(parent.joinedAt !== null, root.state)} · open parent for
              status
            </Text>
          </Group>
        ) : null}
        <Group gap="xs">
          <Text size="sm" fw={600}>
            {task.identity.type}
          </Text>
          <StatusLabel state={root.state} />
          <Text size="xs" c="dimmed">
            Selected task
          </Text>
        </Group>
        {snapshot.reads >= executionReadLimit ? (
          <Text size="xs">
            This tree reached the limit of {executionReadLimit} reads. Open a task link to continue.
          </Text>
        ) : null}
        <Branch
          node={root}
          path={[root.id]}
          tree={tree}
          snapshot={snapshot}
          navigation={navigation}
        />
      </Stack>
    </DrawerSection>
  );
}

function joinLabel(joined: boolean, state: string | null, parentState?: string) {
  if (joined) return "joined";
  if (parentState && isTerminalTaskState(parentState)) return `not joined · parent ${parentState}`;
  return state && isTerminalTaskState(state) ? "not joined" : "not finished";
}

interface BranchContext {
  path: string[];
  tree: Tree;
  snapshot: ReturnType<Tree["getSnapshot"]>;
  navigation: LineageNavigationProps;
}

function Branch({ node, ...context }: BranchContext & { node: ExecutionNode }) {
  const [open, setOpen] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const { children, blocked, suspension } = node;
  const lastPage = Math.floor(Math.max(0, children.length - 1) / executionPageSize);
  const current = Math.min(lastPage, page);
  const start = current * executionPageSize;
  function changePage(next: number) {
    setOpen(null);
    setPage(next);
  }
  return (
    <Stack gap={6}>
      {suspension ? (
        <Text size="xs">
          {suspension.kind}: <strong>{suspension.name}</strong> ·{" "}
          {suspension.kind === "Timer" || suspension.kind === "Checkpoint permit"
            ? "Wakes at"
            : "Deadline"}{" "}
          {formatExact(suspension.deadline)}
        </Text>
      ) : null}
      {blocked ? (
        <Text size="xs">
          {blocked === "incomplete" ? (
            "Workhorse omitted some relationships. The reason for the block is uncertain."
          ) : blocked === "unknown" ? (
            "The records do not show why this task is blocked."
          ) : (
            <>
              {blocked.children > 0
                ? `Blocked by ${blocked.children} child ${blocked.children === 1 ? "task" : "tasks"}. `
                : null}
              {blocked.prerequisites.length > 0 ? (
                <>
                  Blocked by {blocked.prerequisites.length === 1 ? "prerequisite" : "prerequisites"}
                  :{" "}
                  <RelatedTaskLinks
                    ids={blocked.prerequisites.slice(0, 3)}
                    {...context.navigation}
                  />
                  {blocked.prerequisites.length > 3
                    ? ` and ${blocked.prerequisites.length - 3} more`
                    : null}
                </>
              ) : null}
            </>
          )}
        </Text>
      ) : null}
      {node.truncated ? (
        <Text size="xs">Workhorse omitted child links. This list is incomplete.</Text>
      ) : null}
      {children.length ? (
        <Group gap="xs" justify="space-between">
          <Text size="xs" c="dimmed">
            {children.filter((edge) => edge.joined).length} of {children.length}{" "}
            {children.length === 1 ? "child" : "children"} joined
            {node.truncated ? " in this list" : ""}
          </Text>
          {lastPage > 0 ? (
            <Group gap={6}>
              <Button
                size="compact-xs"
                variant="subtle"
                disabled={!current}
                onClick={() => changePage(current - 1)}
              >
                Previous
              </Button>
              <Text size="xs">
                {current + 1} / {lastPage + 1}
              </Text>
              <Button
                size="compact-xs"
                variant="subtle"
                disabled={current === lastPage}
                onClick={() => changePage(current + 1)}
              >
                Next
              </Button>
            </Group>
          ) : null}
        </Group>
      ) : node.truncated ? null : (
        <Text size="xs" c="dimmed">
          No child tasks.
        </Text>
      )}
      {children.length > 0 ? (
        <ul>
          {children.slice(start, start + executionPageSize).map((edge) => (
            <ChildRow
              key={edge.id}
              edge={edge}
              parentState={node.state}
              expanded={open === edge.id}
              setOpen={setOpen}
              {...context}
            />
          ))}
        </ul>
      ) : null}
    </Stack>
  );
}

function ChildRow({
  edge,
  parentState,
  expanded,
  setOpen,
  path,
  tree,
  snapshot,
  navigation,
}: BranchContext & {
  edge: ExecutionNode["children"][number];
  parentState: ExecutionNode["state"];
  expanded: boolean;
  setOpen: (id: string | null) => void;
}) {
  const branch = snapshot.branches.get(edge.id);
  const loaded = branch?.status === "loaded" ? branch : null;
  const outdated = loaded && edge.outcome && edge.outcome !== loaded.node.state;
  const state = edge.outcome ?? (expanded ? loaded?.node.state : null);
  const repeated = path.includes(edge.id);
  const limited = snapshot.reads >= executionReadLimit;
  return (
    <li className="execution-tree__child" data-expanded={expanded}>
      <Group gap="xs">
        {repeated || path.length >= executionDepth ? null : (
          <Button
            size="xs"
            variant="light"
            aria-expanded={expanded}
            aria-busy={expanded && branch?.status === "loading"}
            aria-label={`${expanded ? "Collapse" : "Expand"} ${edge.name}`}
            leftSection={expanded ? <CaretDown aria-hidden /> : <CaretRight aria-hidden />}
            disabled={!expanded && !loaded && (snapshot.loading || limited)}
            onClick={() => {
              setOpen(expanded ? null : edge.id);
              if (!expanded) void tree.load(edge.id);
            }}
          >
            {expanded ? "Collapse" : "Expand"}
          </Button>
        )}
        <Text fw={600} size="sm">
          {edge.name}
        </Text>
        {state ? <StatusLabel state={state} /> : null}
        <RelatedTaskLink id={edge.id} {...navigation} />
      </Group>
      <Text size="xs" c="dimmed">
        {edge.type} · {joinLabel(edge.joined, state ?? null, parentState)}
      </Text>
      {repeated ? (
        <Text size="xs">This task already appears in this branch.</Text>
      ) : path.length >= executionDepth ? (
        <Text size="xs">Depth limit. Open the task link to continue.</Text>
      ) : !expanded ? null : branch?.status === "loading" ? (
        <Text size="xs">Loading task…</Text>
      ) : (
        <Stack gap={6} mt={4}>
          <Group gap="xs">
            {outdated ? (
              <Text size="xs">
                The task status changed. Reload the branch or open the task link.
              </Text>
            ) : loaded ? (
              <Text size="xs" c="dimmed" title={formatExact(loaded.loadedAt)}>
                Loaded at {formatClock(loaded.loadedAt)}
              </Text>
            ) : (
              <Text size="xs" role="alert">
                {branch?.status === "missing"
                  ? "Task not found."
                  : "Workhorse could not load this task."}
              </Text>
            )}
            {!limited ? (
              <Button
                size="compact-xs"
                variant="subtle"
                disabled={snapshot.loading}
                onClick={() => void tree.load(edge.id, true)}
              >
                {loaded ? "Reload" : "Retry"}
              </Button>
            ) : null}
          </Group>
          {loaded && !outdated ? (
            <Branch
              node={loaded.node}
              path={[...path, edge.id]}
              tree={tree}
              snapshot={snapshot}
              navigation={navigation}
            />
          ) : null}
        </Stack>
      )}
    </li>
  );
}
