import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { Badge, Box, Divider, Group, Paper, Stack, Text } from "@mantine/core";
import { blockedDependencies } from "../execution-tree.js";
import { describeTaskConcurrency } from "../concurrency-policy.js";
import {
  DependencyEdge,
  LineageNavigationProps,
  RelatedTaskLink,
  RelatedTaskLinks,
} from "./task-detail-relations.js";
import {
  formatCountdown,
  formatDuration,
  formatExact,
  formatRelative,
  useNow,
} from "../preferences.js";
import {
  DrawerSection,
  DurableWait,
  MetaRow,
  waitPhaseColor,
  waitPhaseFor,
  waitPhaseLabel,
  waitReplayWording,
} from "./task-detail-overview.js";
import { HelpButton } from "./help-button.js";
import { BoundaryTimeline } from "./boundary-timeline.js";
import { formatCount } from "../count-format.js";

/** Plain-English consequence of one dependency policy action, said of the dependent task. */
function dependencyActionPhrase(action: "release" | "cancel" | "fail"): string {
  if (action === "release") return "can run";
  return action === "cancel" ? "is canceled" : "fails";
}
/**
 * One dependency edge's policy as a sentence instead of the stored action triple.
 *
 * The stored form ("success: release, failure: fail") names actions without saying which task
 * each one happens to, so operators could not tell who releases whom. The sentence names both
 * roles, and the caller says which of the two tasks is the one on screen.
 */
function dependencyPolicySentence(
  policy: Pick<DependencyEdge, "onSuccess" | "onFailure" | "onCancellation">,
  prerequisite: string,
  dependent: string,
): string {
  return (
    `If ${prerequisite} succeeds, ${dependent} ${dependencyActionPhrase(policy.onSuccess)}; ` +
    `if ${prerequisite} fails, ${dependent} ${dependencyActionPhrase(policy.onFailure)}; ` +
    `if ${prerequisite} is canceled, ${dependent} ${dependencyActionPhrase(policy.onCancellation)}.`
  );
}
/** Past-tense verb for what a settled dependency edge did to its dependent. */
const dependencyResolutionVerb: Record<"release" | "cancel" | "fail", string> = {
  release: "released",
  cancel: "canceled",
  fail: "failed",
};
/** The immutable prerequisite edge and its current release state. */
export function DependencyLine({
  task,
  ...navigation
}: { task: DashboardTaskDetail } & LineageNavigationProps) {
  const implicitChildDependencyKeys = new Set(
    (task.childLineage?.records ?? []).map((edge) => `${edge.parentTaskId}:${edge.childTaskId}`),
  );
  const explicitRecords = task.dependencyLineage.records.filter(
    (edge) =>
      !implicitChildDependencyKeys.has(`${edge.dependentTaskId}:${edge.prerequisiteTaskId}`),
  );
  const ownChildIds = new Set(
    (task.childLineage?.records ?? [])
      .filter((edge) => edge.parentTaskId === task.identity.id)
      .map((edge) => edge.childTaskId),
  );
  const explicitPrerequisiteIds = task.identity.prerequisiteTaskIds.filter(
    (id) => !ownChildIds.has(id),
  );
  if (explicitPrerequisiteIds.length === 0 && explicitRecords.length === 0) return null;
  const pending = blockedDependencies(task);
  const uncertain = typeof pending === "string";
  const blocked = pending && !uncertain && pending.prerequisites.length > 0;
  const summary = uncertain
    ? "The records do not show which prerequisites block this task."
    : blocked
      ? "Blocked until every prerequisite satisfies the dependency policy"
      : task.identity.dependencyReleasedAt === null
        ? "Dependency recorded"
        : `Released ${formatRelative(task.identity.dependencyReleasedAt)}`;
  // One edge renders as one row. The prerequisite identity, its state, and its policy used to be
  // split between a labeled row and a raw "success: release, failure: fail" line that repeated
  // the same id, which read as two different facts about two different tasks.
  const prerequisiteEdges = explicitRecords.filter(
    (edge) => edge.dependentTaskId === task.identity.id,
  );
  const dependentEdges = explicitRecords.filter(
    (edge) =>
      edge.prerequisiteTaskId === task.identity.id && edge.dependentTaskId !== task.identity.id,
  );
  return (
    <Stack gap={6}>
      {explicitPrerequisiteIds.length > 0 ? (
        <MetaRow label={explicitPrerequisiteIds.length === 1 ? "Prerequisite" : "Prerequisites"}>
          <span>
            <RelatedTaskLinks ids={explicitPrerequisiteIds} {...navigation} />
          </span>
          <Badge
            size="xs"
            variant="light"
            color={uncertain ? "gray" : blocked ? "yellow" : "teal"}
            tt="none"
          >
            {uncertain ? "unknown" : blocked ? "blocked" : "released"}
          </Badge>
          <Text c="dimmed" size="xs">
            {summary}
          </Text>
        </MetaRow>
      ) : null}
      {prerequisiteEdges.map((edge) => (
        <MetaRow key={`${edge.dependentTaskId}:${edge.prerequisiteTaskId}`} label="Policy">
          {prerequisiteEdges.length > 1 ? (
            <RelatedTaskLink id={edge.prerequisiteTaskId} {...navigation} />
          ) : null}
          <Text c="dimmed" size="xs">
            {dependencyPolicySentence(edge, "it", "this task")}
            {edge.releasedAt === null || edge.resolution === null
              ? ""
              : ` It ${dependencyResolutionVerb[edge.resolution]} this task ${formatRelative(edge.releasedAt)}.`}
          </Text>
        </MetaRow>
      ))}
      {dependentEdges.map((edge) => (
        <MetaRow key={`${edge.dependentTaskId}:${edge.prerequisiteTaskId}`} label="Dependent">
          <RelatedTaskLink id={edge.dependentTaskId} {...navigation} />
          <Text c="dimmed" size="xs">
            {dependencyPolicySentence(edge, "this task", "it")}{" "}
            {edge.releasedAt === null || edge.resolution === null
              ? "Still waiting on this task's outcome."
              : `This task ${dependencyResolutionVerb[edge.resolution]} it ${formatRelative(edge.releasedAt)}.`}
          </Text>
        </MetaRow>
      ))}
      {task.dependencyLineage.truncated ? (
        <Text c="dimmed" size="xs">
          Additional dependency edges are omitted.
        </Text>
      ) : null}
    </Stack>
  );
}
/** Fresh execution identities linked to the immutable failed source they replay. */
export function RedriveLine({
  task,
  ...navigation
}: { task: DashboardTaskDetail } & LineageNavigationProps) {
  if (task.redriveLineage.records.length === 0) return null;
  return (
    <Stack gap={6}>
      {task.redriveLineage.records.map((edge) => {
        const isSource = edge.sourceTaskId === task.identity.id;
        return (
          <MetaRow
            key={`${edge.sourceTaskId}:${edge.targetTaskId}`}
            label={isSource ? "Redrive" : "Redriven from"}
          >
            <RelatedTaskLink
              id={isSource ? edge.targetTaskId : edge.sourceTaskId}
              {...navigation}
            />
            <Text c="dimmed" size="xs">
              {edge.requestedBy} · {edge.reason} · {formatRelative(edge.requestedAt)}
            </Text>
          </MetaRow>
        );
      })}
      {task.redriveLineage.truncated ? (
        <Text c="dimmed" size="xs">
          Additional redrive edges are omitted.
        </Text>
      ) : null}
    </Stack>
  );
}
/**
 * Queue admission context for the selected task.
 *
 * A running task gets live utilisation of the budget it is competing in. A finished task keeps its
 * key, which never changes, beside the queue's limits as they stand now. The two are labelled
 * differently on purpose: no snapshot of the old policy exists, so the second must never be read
 * as the configuration this task ran under. A third case is marked separately again: when the
 * queue's ceiling is known but its utilisation was never measured, the line shows the ceiling and
 * says the usage is unknown, rather than showing zeroes that would read as an idle queue.
 */
export function ConcurrencyPolicyLine({ task }: { task: DashboardTaskDetail }) {
  const described = describeTaskConcurrency(task);
  if (described === null) return null;
  return (
    <MetaRow label="Concurrency">
      {described.concurrencyKey === null ? null : (
        <Badge
          size="xs"
          variant="light"
          color="grape"
          tt="none"
          title={described.keyTitle}
          aria-label={described.keyTitle}
        >
          {described.concurrencyKey}
        </Badge>
      )}
      {/* The numbers below state no tense of their own, so this marker is what keeps a finished
          task's ceilings from reading as the ones it ran under. It is a badge rather than italic
          prose because it qualifies the numbers instead of continuing the sentence. */}
      {described.basisLabel === null ? null : (
        <Badge size="xs" variant="outline" color="gray" tt="none" title={described.title}>
          {described.basisLabel}
        </Badge>
      )}
      <Text c="dimmed" size="xs" title={described.title} aria-label={described.title}>
        {described.summary}
      </Text>
      {described.utilizationKnown ? null : (
        <Badge
          size="xs"
          variant="light"
          color="gray"
          tt="none"
          title={described.title}
          aria-label={described.title}
        >
          usage not measured
        </Badge>
      )}
    </MetaRow>
  );
}
/**
 * The deadline and execution timeout stored with the task definition.
 *
 * A task without limits says so instead of omitting the row: an operator asking "why is this
 * still running?" needs "no limit is set" as an answer, not a gap where the answer would be.
 */
export function TimingPolicyLine({ task }: { task: DashboardTaskDetail }) {
  const deadlineAt = task.identity.deadlineAt ?? null;
  const executionTimeoutMs = task.identity.executionTimeoutMs ?? null;
  if (deadlineAt === null && executionTimeoutMs === null) {
    // "None set" stays visible — an operator asking "why is this still running?" needs the
    // answer in the row — while the wordier explanation moves behind the help icon.
    return (
      <MetaRow label="Time limits">
        <Text c="dimmed" size="xs">
          None set
        </Text>
        <HelpButton label="Time limits" help="No lifetime deadline and no execution timeout." />
      </MetaRow>
    );
  }
  const runtimeTimeoutAt = task.current.runtime?.attemptTimeoutAt ?? null;
  const parts = [
    deadlineAt === null ? null : `deadline ${formatExact(deadlineAt)}`,
    executionTimeoutMs === null ? null : `execution timeout ${formatDuration(executionTimeoutMs)}`,
    runtimeTimeoutAt === null ? null : `current timeout target ${formatExact(runtimeTimeoutAt)}`,
  ].filter((part): part is string => part !== null);
  return (
    <MetaRow label="Time limits">
      <Text c="dimmed" size="xs" title={parts.join("; ")}>
        {parts.join(" · ")}
      </Text>
    </MetaRow>
  );
}
export function CheckpointPermitLine({ task }: { task: DashboardTaskDetail }) {
  const permit = task.current.runtime?.checkpointPermit;
  if (!permit) return null;
  return (
    <MetaRow label="Suspension">
      <Stack gap={2} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        <Text size="sm" fw={600}>
          Checkpoint {permit.name} needs a permit
        </Text>
        <Text size="xs">
          Budget: {permit.budget} · Cost: {formatCount(permit.cost)} · Denials:{" "}
          {formatCount(permit.denialCount)}
        </Text>
        <Text size="xs" c="dimmed">
          Wake time: {formatExact(permit.wakeAt)}. The worker must check the budget again.
        </Text>
      </Stack>
    </MetaRow>
  );
}
/** One stored wait row rendered with its release proof and immutable provenance. */
function DurableWaitCard({
  task,
  wait,
  nowMs,
}: {
  task: DashboardTaskDetail;
  wait: DurableWait;
  nowMs: number;
}) {
  const phase = waitPhaseFor(task, wait, nowMs);
  const runtime = task.current.runtime;
  const suspended = phase !== "resumed" && runtime !== null;
  return (
    <Paper withBorder p="sm">
      <Group justify="space-between" align="flex-start">
        <Box style={{ minWidth: 0 }}>
          <Text fw={600} size="sm">
            {wait.name}
          </Text>
          <Text c="dimmed" size="xs">
            {wait.mode === "relative"
              ? `Relative · requested ${formatDuration(wait.durationMs)}`
              : `Absolute · requested ${formatExact(wait.requestedWakeAt)}`}
          </Text>
        </Box>
        <Badge variant="light" color={waitPhaseColor[phase]} tt="none">
          {waitPhaseLabel[phase]}
        </Badge>
      </Group>
      <Divider my="sm" />
      <Stack gap={4}>
        <Group justify="space-between" gap="xs" wrap="nowrap">
          <Text c="dimmed" size="xs">
            Not before
          </Text>
          <Text size="xs" ta="right">
            {formatExact(wait.wakeAt)}
          </Text>
        </Group>
        <Group justify="space-between" gap="xs" wrap="nowrap">
          <Text c="dimmed" size="xs">
            {phase === "resumed" ? "Target passed" : "Time remaining"}
          </Text>
          <Text size="xs" ta="right">
            {phase === "resumed"
              ? formatRelative(wait.wakeAt)
              : formatCountdown(wait.wakeAt, nowMs)}
          </Text>
        </Group>
      </Stack>
      <Divider my="sm" />
      <Text fw={600} size="xs" mb={4}>
        {suspended ? "Ownership released while scheduled" : "Ownership at this boundary"}
      </Text>
      {suspended ? (
        <Stack gap={2}>
          <Text className="task-drawer__evidence-value" c="dimmed" size="xs">
            Worker {runtime.workerId === null ? "null" : runtime.workerId} · fence{" "}
            {runtime.fenceToken}
          </Text>
          <Text c="dimmed" size="xs">
            Lease expiry {runtime.expiresAt === null ? "null" : formatExact(runtime.expiresAt)} ·
            heartbeat {runtime.heartbeatAt === null ? "null" : formatExact(runtime.heartbeatAt)}
          </Text>
          <Text c="dimmed" size="xs">
            Runtime state {runtime.state} · wait marker{" "}
            {runtime.waitName === null ? "null" : runtime.waitName}
          </Text>
        </Stack>
      ) : (
        <Text c="dimmed" size="xs">
          This wait is no longer active. Its events below record how Workhorse released it.
        </Text>
      )}
      <Divider my="sm" />
      <Text fw={600} size="xs" mb={4}>
        Attempt preserved across the wait
      </Text>
      <Stack gap={2}>
        <Text c="dimmed" size="xs">
          Wait recorded on attempt {wait.attempt}
          {runtime ? ` · runtime attempt ${runtime.attempt}` : ""}
        </Text>
        {runtime?.attemptStartedAt ? (
          <Text c="dimmed" size="xs" title={formatExact(runtime.attemptStartedAt)}>
            Logical attempt started {formatRelative(runtime.attemptStartedAt)}
          </Text>
        ) : null}
      </Stack>
      <Divider my="sm" />
      <Text fw={600} size="xs" mb={4}>
        Immutable wait provenance
      </Text>
      <Text
        className="task-drawer__evidence-value"
        c="dimmed"
        size="xs"
        title={formatExact(wait.createdAt)}
      >
        Authorized by {wait.workerId} · fence {wait.fenceToken} · attempt {wait.attempt} ·{" "}
        {formatRelative(wait.createdAt)}
      </Text>
    </Paper>
  );
}
/**
 * Durable wait evidence for one task. Waits are stored rows, not a workflow graph,
 * so this panel reports only what Workhorse recorded.
 */
export function DurableWaits({ task }: { task: DashboardTaskDetail }) {
  const runtimeWaitName = task.current.runtime?.waitName ?? null;
  const nowMs = useNow(runtimeWaitName !== null);
  // A task can record retry and claim boundaries without ever suspending on a durable wait, so the
  // timeline stands alone rather than disappearing with the wait panel.
  if (task.waits.length === 0) return <BoundaryTimeline task={task} />;
  const planNames = new Set((task.durability?.steps ?? []).map((step) => step.name));
  const unmatchedWaits = task.waits.filter((wait) => !planNames.has(wait.name));
  const matchedWaits = task.waits.filter((wait) => planNames.has(wait.name));
  return (
    <DrawerSection
      id="durable-wait-heading"
      title="Durable wait"
      aside={
        <Badge variant="light" color="indigo">
          {formatCount(task.waits.length)}
          {task.truncated.waits ? "+" : ""}
        </Badge>
      }
    >
      <Stack gap="sm">
        {matchedWaits.map((wait) => (
          <DurableWaitCard key={wait.name} task={task} wait={wait} nowMs={nowMs} />
        ))}
      </Stack>
      {unmatchedWaits.length > 0 ? (
        <Box mt={matchedWaits.length > 0 ? "md" : undefined}>
          {matchedWaits.length > 0 ? (
            <Text fw={600} size="xs" mb={4}>
              Additional wait evidence
            </Text>
          ) : null}
          <Stack gap="sm">
            {unmatchedWaits.map((wait) => (
              <DurableWaitCard key={wait.name} task={task} wait={wait} nowMs={nowMs} />
            ))}
          </Stack>
        </Box>
      ) : null}
      <Text c="dimmed" size="xs" mt="sm">
        The target is the earliest wake time. If a queue is paused, or a worker or database is
        unavailable, the task can wake later. {waitReplayWording}
      </Text>
      <Text c="dimmed" size="xs" mt={6}>
        Workhorse stores checkpoint and wait records, not a workflow graph.
      </Text>
      <BoundaryTimeline task={task} />
    </DrawerSection>
  );
}
