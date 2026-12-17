import { ActionIcon, Button, Group, Stack, Text, TextInput } from "@mantine/core";
import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { useMemo, useState, useSyncExternalStore } from "react";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { useDashboardClient } from "../core.js";
import {
  createExecutionTree,
  executionDepth,
  executionNode,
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
  const { children, blocked, suspension } = node;
  const searchable = children.length > 20;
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
        <ChildList key={String(searchable)} node={node} searchable={searchable} {...context} />
      ) : node.truncated ? null : (
        <Text size="xs" c="dimmed">
          No child tasks.
        </Text>
      )}
    </Stack>
  );
}

const outcomes = [
  ["all", "All"],
  ["failed", "Failed"],
  ["succeeded", "Succeeded"],
  ["canceled", "Canceled"],
  [null, "No outcome"],
] as const;
type Outcome = (typeof outcomes)[number][0];

function ChildList({
  node,
  searchable,
  ...context
}: BranchContext & { node: ExecutionNode; searchable: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");
  const [outcome, setOutcome] = useState<Outcome>("all");
  const { children } = node;
  const pageSize = searchable ? 5 : 10;
  const query = search.trim().toLowerCase();
  const matches = query
    ? children.filter((edge) =>
        [edge.name, edge.type, edge.id].some((value) => value.toLowerCase().includes(query)),
      )
    : children;
  const filtered = outcome === "all" ? matches : matches.filter((edge) => edge.outcome === outcome);
  const lastPage = Math.floor(Math.max(0, filtered.length - 1) / pageSize);
  const current = Math.min(lastPage, page);
  const start = current * pageSize;
  const joined = children.filter((edge) => edge.joined).length;
  function changePage(next: number) {
    setOpen(null);
    setPage(next);
  }
  return (
    <Stack gap={6}>
      <Group gap="xs" justify="space-between">
        <Text size="xs" c="dimmed">
          {joined} of {children.length} {children.length === 1 ? "child" : "children"} joined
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
      {searchable ? (
        <>
          <TextInput
            type="search"
            size="xs"
            placeholder="Search children by name, type or ID"
            aria-label="Search children by name, type or ID"
            value={search}
            onChange={(event) => {
              setSearch(event.currentTarget.value);
              changePage(0);
            }}
          />
          <Group gap={4} role="group" aria-label="Filter by recorded outcome">
            {outcomes.map(([value, label]) => {
              if (
                value !== "all" &&
                value !== outcome &&
                !children.some((edge) => edge.outcome === value)
              )
                return null;
              const count =
                value === "all"
                  ? matches.length
                  : matches.filter((edge) => edge.outcome === value).length;
              return (
                <Button
                  key={value ?? "none"}
                  size="compact-xs"
                  variant={outcome === value ? "light" : "subtle"}
                  aria-pressed={outcome === value}
                  onClick={() => {
                    setOutcome(value);
                    changePage(0);
                  }}
                >
                  {label} {count}
                </Button>
              );
            })}
          </Group>
        </>
      ) : null}
      {filtered.length ? (
        <ul>
          {filtered.slice(start, start + pageSize).map((edge) => (
            <ChildRow
              key={edge.id}
              compact={children.length > 5}
              allJoined={joined === children.length}
              edge={edge}
              parentState={node.state}
              expanded={open === edge.id}
              setOpen={setOpen}
              {...context}
            />
          ))}
        </ul>
      ) : (
        <Text size="xs">No children match these filters.</Text>
      )}
    </Stack>
  );
}

function ChildRow({
  edge,
  compact,
  allJoined,
  parentState,
  expanded,
  setOpen,
  path,
  tree,
  snapshot,
  navigation,
}: BranchContext & {
  edge: ExecutionNode["children"][number];
  compact: boolean;
  allJoined: boolean;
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
  const showType =
    !compact || expanded || repeated || path.length >= executionDepth || (!loaded && limited);
  const join = joinLabel(edge.joined, state ?? null, parentState);
  return (
    <li className="execution-tree__child" data-expanded={expanded}>
      <div className="execution-tree__row">
        {repeated || path.length >= executionDepth ? null : (
          <ActionIcon
            size={28}
            variant="subtle"
            title={`${expanded ? "Collapse" : "Expand"} ${edge.name}`}
            aria-expanded={expanded}
            aria-busy={expanded && branch?.status === "loading"}
            aria-label={`${expanded ? "Collapse" : "Expand"} ${edge.name}`}
            disabled={!expanded && !loaded && (snapshot.loading || limited)}
            onClick={() => {
              setOpen(expanded ? null : edge.id);
              if (!expanded) void tree.load(edge.id);
            }}
          >
            {expanded ? <CaretDown aria-hidden size={16} /> : <CaretRight aria-hidden size={16} />}
          </ActionIcon>
        )}
        <div className="execution-tree__name">
          <Text fw={600} size="sm" title={edge.type}>
            {edge.name}
          </Text>
          {showType ? (
            <Text size="xs" c="dimmed">
              {edge.type} · {join}
            </Text>
          ) : null}
        </div>
        <Group className="execution-tree__state" gap="xs">
          {!showType && !allJoined ? (
            <Text size="xs" c="dimmed">
              {join}
            </Text>
          ) : null}
          {state ? <StatusLabel state={state} /> : null}
        </Group>
        <RelatedTaskLink id={edge.id} {...navigation} />
      </div>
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
