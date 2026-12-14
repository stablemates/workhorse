import { taskStatusColors } from "../status-colors.js";
import { StatusText } from "../status-badge.js";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActionIcon,
  Badge,
  Box,
  Button,
  Code,
  Group,
  Paper,
  ScrollArea,
  Stack,
  Stepper,
  Text,
  ThemeIcon,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import {
  CheckCircle,
  Clock,
  Copy,
  Prohibit,
  PulseIcon,
  StackIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import {
  describeDurableBoundary,
  readTaskResultEvidence,
  type TaskResultState,
} from "../presentation.js";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import {
  checkpointOutput,
  formatBytes,
  formatExact,
  formatJson,
  formatRelative,
  hasStoredValue,
} from "../preferences.js";
import { useDashboardClient } from "../core.js";
import { formatCount } from "../count-format.js";

type Checkpoint = DashboardTaskDetail["checkpoints"][number];

/**
 * One top-level block of the task detail drawer.
 *
 * Every section shares this wrapper so the drawer reads as a sequence of separated, identically
 * headed blocks instead of one continuous column. The separator is a border on the section itself
 * rather than a sibling `Divider`, because most sections render conditionally and a divider next
 * to a section that returned null would leave a stray rule.
 */
export function DrawerSection({
  id,
  title,
  aside,
  children,
}: {
  /** Stable heading element id, used as the section's aria-labelledby target. */
  id: string;
  title: string;
  /** Optional right-aligned heading companion, typically a count or state badge. */
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Box component="section" aria-labelledby={id} className="task-drawer__section">
      <Group justify="space-between" align="center" mb="xs" wrap="nowrap">
        <Text id={id} component="h3" fw={600} size="sm" my={0}>
          {title}
        </Text>
        {aside ?? null}
      </Group>
      {children}
    </Box>
  );
}
/**
 * One aligned label/value row of drawer metadata.
 *
 * The label column has a fixed width so every value in the overview starts on the same vertical
 * line; without it each row's label, badge, and explainer run together at a different offset and
 * the block reads as one dense paragraph.
 */
export function MetaRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Group gap="sm" align="baseline" wrap="nowrap">
      <Text c="dimmed" size="xs" fw={600} className="task-drawer__meta-label">
        {label}
      </Text>
      <Group gap="xs" align="baseline" wrap="wrap" style={{ flex: 1, minWidth: 0 }}>
        {children}
      </Group>
    </Group>
  );
}
/**
 * Bounded viewer for one stored JSON value.
 *
 * Every stored value in this drawer is operator evidence, so it is shown in full rather than
 * truncated, but its height is capped and it scrolls inside its own box so one large payload
 * cannot push the rest of the drawer off screen. The copy action carries the exact bytes, because
 * a value an operator can read but not extract is not usable evidence.
 *
 * When nothing is stored, `emptyLabel` is shown instead. No placeholder value is ever invented.
 */
export function JsonValue({
  label,
  value,
  emptyLabel,
  copyLabel,
  maxHeight = 220,
}: {
  label: string;
  value: unknown;
  emptyLabel: string;
  /** What to name this value to a screen reader on the copy control. */
  copyLabel: string;
  maxHeight?: number;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const present = hasStoredValue(value);
  const text = present ? formatJson(value) : "";
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = useCallback(() => {
    setCopyError(null);
    if (!navigator.clipboard) {
      setCopyError("Copying is not available in this browser. Select the text to copy it.");
      return;
    }
    void navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => setCopyError("Copying is not available in this browser. Select the text to copy it."),
    );
  }, [text]);
  return (
    <Box>
      <Group justify="space-between" align="center" mb={4} wrap="nowrap">
        <Text fw={600} size="xs">
          {label}
        </Text>
        {present ? (
          <Tooltip label={copied ? "Copied" : `Copy ${copyLabel}`} withArrow>
            <ActionIcon
              size="sm"
              variant="subtle"
              color={copied ? "teal" : "gray"}
              aria-label={copied ? `${copyLabel} copied to the clipboard` : `Copy ${copyLabel}`}
              onClick={copy}
            >
              {copied ? <CheckCircle size={14} weight="bold" /> : <Copy size={14} />}
            </ActionIcon>
          </Tooltip>
        ) : null}
      </Group>
      {present ? (
        <>
          <ScrollArea.Autosize mah={maxHeight} type="auto">
            <Code block fz="xs">
              {text}
            </Code>
          </ScrollArea.Autosize>
          {/* Copy feedback is announced, not only coloured, so the result is never icon-only. */}
          <Box role="status" aria-live="polite">
            {copyError ? (
              <Text c="red" size="xs" mt={4}>
                {copyError}
              </Text>
            ) : copied ? (
              <Text c="dimmed" size="xs" mt={4}>
                Copied {copyLabel} to the clipboard.
              </Text>
            ) : null}
          </Box>
        </>
      ) : (
        <Text c="dimmed" size="xs">
          {emptyLabel}
        </Text>
      )}
    </Box>
  );
}
const outcomeStateColor: Record<TaskResultState, string> = {
  succeeded: "teal",
  failed: "red",
  canceled: "gray",
  pending: "yellow",
};
export function SequenceStep({
  id,
  title,
  icon,
  color = "gray",
  aside,
  compact = false,
  children,
}: {
  id: string;
  title: string;
  icon: ReactNode;
  color?: string;
  aside: ReactNode;
  compact?: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section aria-labelledby={id} className="task-sequence__step">
      <ThemeIcon
        className="task-sequence__node"
        size={25}
        radius="xl"
        color={color}
        variant={color === "gray" ? "outline" : "light"}
        aria-hidden
      >
        {icon}
      </ThemeIcon>
      {compact ? (
        <>
          <Text component="h3" size="sm" fw={600} my={0}>
            <UnstyledButton
              className="task-sequence__heading"
              aria-expanded={expanded}
              aria-controls={`${id}-details`}
              onClick={() => setExpanded(!expanded)}
            >
              <span id={id}>{title}</span>
              {aside}
            </UnstyledButton>
          </Text>
          <Box id={`${id}-details`} hidden={!expanded} mt="xs">
            {children}
          </Box>
        </>
      ) : (
        <>
          <div className="task-sequence__heading">
            <Text component="h3" id={id} size="sm" fw={600} my={0}>
              {title}
            </Text>
            {aside}
          </div>
          {children}
        </>
      )}
    </section>
  );
}

const outcomeIcons = {
  pending: Clock,
  failed: XCircleIcon,
  succeeded: CheckCircle,
  canceled: Prohibit,
};

export function TaskOutcome({ task }: { task: DashboardTaskDetail }) {
  const outcome = task.current.outcome;
  const evidence = readTaskResultEvidence({
    state: task.identity.state,
    outcome,
    runtimeError: task.current.runtime?.error,
    currentError: task.current.error,
    blockedByPersistentFailure: task.durability?.persistentFailure != null,
  });
  const described = evidence.description;
  const OutcomeIcon = outcomeIcons[described.state];
  return (
    <SequenceStep
      id="task-outcome-heading"
      title="Outcome"
      icon={<OutcomeIcon />}
      color={outcomeStateColor[described.state]}
      compact={!outcome && !described.valueLabel && !task.durability?.persistentFailure}
      aside={
        <Badge
          component="span"
          variant="light"
          radius="sm"
          size="lg"
          leftSection={
            described.state === "pending" ? <span className="task-sequence__pending-dot" /> : null
          }
          color={outcomeStateColor[described.state]}
          tt="none"
          title={outcome ? `Finished ${formatExact(outcome.finishedAt)}` : described.summary}
        >
          {described.state === "pending" ? (
            <StatusText text="None yet" label={described.label} />
          ) : (
            described.label
          )}
        </Badge>
      }
    >
      <Text c="dimmed" size="xs" mb="xs">
        {described.summary}
      </Text>
      {outcome ? (
        <Text c="dimmed" size="xs" mb="xs" title={formatExact(outcome.finishedAt)}>
          Attempt {outcome.attempt} finished {formatRelative(outcome.finishedAt)}
        </Text>
      ) : null}
      {/* Only a succeeded outcome shows the stored result; every other value here is an error,
          which task detail always carries. */}
      {described.valueLabel === null ? (
        <Text c="dimmed" size="xs">
          {described.emptyLabel}
        </Text>
      ) : outcome?.state === "succeeded" ? (
        <TaskStoredValue
          taskId={task.identity.id}
          kind="result"
          omitted={outcome.resultOmitted}
          valueBytes={outcome.resultBytes}
          value={evidence.value}
          label={described.valueLabel}
          emptyLabel={described.emptyLabel ?? "Nothing was stored."}
          copyLabel={described.valueLabel.toLowerCase()}
        />
      ) : (
        <JsonValue
          label={described.valueLabel}
          value={evidence.value}
          emptyLabel={described.emptyLabel ?? "Nothing was stored."}
          copyLabel={described.valueLabel.toLowerCase()}
        />
      )}
    </SequenceStep>
  );
}
/**
 * One stored value the drawer did not carry, shown by size until an operator asks for it.
 *
 * A payload, a result, or a checkpoint may hold a megabyte, and a drawer that carried every one of
 * them would transfer all of them to draw a summary. Task detail reports the size of a value it
 * withheld, and this asks PostgreSQL for the one value an operator opens.
 */
function StoredValue({
  identity,
  omitted,
  valueBytes,
  value,
  read,
  label,
  emptyLabel,
  copyLabel,
  maxHeight,
}: {
  /** Changing this discards a value fetched for the previous one. */
  identity: string;
  omitted: boolean;
  valueBytes: number;
  value: unknown;
  read: () => Promise<unknown>;
  label: string;
  emptyLabel: string;
  copyLabel: string;
  maxHeight?: number;
}) {
  const [fetched, setFetched] = useState<{ value: unknown } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestTicket = useRef(0);
  useEffect(() => {
    requestTicket.current += 1;
    setFetched(null);
    setLoading(false);
    setError(null);
  }, [identity]);
  const load = useCallback(async () => {
    const ticket = ++requestTicket.current;
    setLoading(true);
    setError(null);
    try {
      const result = await read();
      if (requestTicket.current !== ticket) return;
      setFetched({ value: result });
    } catch (cause) {
      if (requestTicket.current !== ticket) return;
      setError(cause instanceof Error ? cause.message : "Workhorse could not read this value");
    } finally {
      if (requestTicket.current === ticket) setLoading(false);
    }
  }, [read]);
  if (!omitted || fetched !== null) {
    return (
      <JsonValue
        label={label}
        value={fetched === null ? value : fetched.value}
        emptyLabel={emptyLabel}
        copyLabel={copyLabel}
        maxHeight={maxHeight}
      />
    );
  }
  return (
    <Stack gap={4}>
      <Text fw={600} size="xs">
        {label}
      </Text>
      <Text c="dimmed" size="xs">
        Workhorse stored {formatBytes(valueBytes)} here, which the drawer does not carry with the
        rest of the task.
      </Text>
      {error === null ? null : (
        <Text c="red" size="xs">
          {error}
        </Text>
      )}
      <Group>
        <Button size="compact-xs" variant="light" loading={loading} onClick={() => void load()}>
          Show this value
        </Button>
      </Group>
    </Stack>
  );
}

/** One task's whole stored payload or result, read on demand when the drawer withheld it. */
export function TaskStoredValue({
  taskId,
  kind,
  omitted,
  valueBytes,
  value,
  label,
  emptyLabel,
  copyLabel,
}: {
  taskId: string;
  kind: "payload" | "result";
  omitted: boolean;
  valueBytes: number;
  value: unknown;
  label: string;
  emptyLabel: string;
  copyLabel: string;
}) {
  const client = useDashboardClient();
  const read = useCallback(
    async () => (await client.taskValue({ id: taskId, kind })).value,
    [client, taskId, kind],
  );
  return (
    <StoredValue
      identity={`${taskId}:${kind}`}
      omitted={omitted}
      valueBytes={valueBytes}
      value={value}
      read={read}
      label={label}
      emptyLabel={emptyLabel}
      copyLabel={copyLabel}
    />
  );
}

/** One checkpoint's saved value, read on demand when the drawer withheld it. */
function CheckpointValue({
  taskId,
  checkpoint,
  label,
  maxHeight,
}: {
  taskId: string;
  checkpoint: Checkpoint;
  label: string;
  maxHeight?: number;
}) {
  const client = useDashboardClient();
  const read = useCallback(
    async () => (await client.checkpointValue({ id: taskId, name: checkpoint.name })).value,
    [client, taskId, checkpoint.name],
  );
  return (
    <StoredValue
      identity={`${taskId}:${checkpoint.name}`}
      omitted={checkpoint.valueOmitted}
      valueBytes={checkpoint.valueBytes}
      value={checkpoint.value}
      read={read}
      label={label}
      emptyLabel="This checkpoint stored no value."
      copyLabel={`the ${checkpoint.name} interim result`}
      maxHeight={maxHeight}
    />
  );
}
function plannedStepDescription(
  task: DashboardTaskDetail,
  checkpoint: Checkpoint | undefined,
  stepIndex: number,
  activeStep: number,
) {
  const boundary = describeDurableBoundary({
    stepIndex,
    hasCheckpoint: checkpoint !== undefined,
    persistentFailureAfterStepIndex: task.durability?.persistentFailure?.afterStepIndex ?? null,
  });
  if (checkpoint) {
    return (
      <Stack gap={2} mt={2}>
        <Text c="dimmed" size="xs">
          Attempt {checkpoint.attempt} · {checkpoint.workerId} · fence {checkpoint.fenceToken}
        </Text>
        {checkpoint.valueOmitted ? (
          <Code fz="xs">{formatBytes(checkpoint.valueBytes)} saved</Code>
        ) : (
          <Code fz="xs" title={JSON.stringify(checkpoint.value)}>
            {checkpointOutput(checkpoint.value)}
          </Code>
        )}
        {boundary.state === "blocked" ? (
          <Text c="dimmed" size="xs">
            {boundary.label}. {boundary.summary}
          </Text>
        ) : null}
      </Stack>
    );
  }
  // A stage past a declared persistent failure can never run again, so it is reported as never
  // reached rather than as waiting its turn.
  if (boundary.state === "not-reached") return `${boundary.label}. ${boundary.summary}`;
  if (stepIndex !== activeStep) return "An earlier stage must finish first";
  if (task.identity.state === "active")
    return "The stage is running, but Workhorse has not saved a checkpoint yet";
  if (task.identity.state === "ready") return "The task is ready for a worker";
  if (task.identity.state === "scheduled")
    return "The task is scheduled, so this stage has not started";
  if (task.identity.state === "failed") return "The task failed before it reached this stage";
  return "Workhorse did not record a checkpoint";
}
function PlannedDurability({ task }: { task: DashboardTaskDetail }) {
  const plan = task.durability!;
  const checkpoints = new Map(task.checkpoints.map((checkpoint) => [checkpoint.name, checkpoint]));
  const planNames = new Set(plan.steps.map((step) => step.name));
  const completedPlanSteps = plan.steps.filter((step) => checkpoints.has(step.name)).length;
  const unmatchedCheckpoints = task.checkpoints.filter(
    (checkpoint) => !planNames.has(checkpoint.name),
  );
  const activeStep = plan.steps.findIndex((step) => !checkpoints.has(step.name));
  const resolvedActiveStep = activeStep === -1 ? plan.steps.length : activeStep;
  const persistentFailure = plan.persistentFailure;
  const hasEvidencePastPersistentBoundary =
    persistentFailure !== null &&
    plan.steps.some(
      (step, stepIndex) =>
        stepIndex > persistentFailure.afterStepIndex && checkpoints.has(step.name),
    );
  return (
    <Box>
      <Group justify="space-between" align="flex-start" mb="sm">
        <Box>
          <Text fw={600} size="sm">
            {plan.label}
          </Text>
          <Text c="dimmed" size="xs">
            {plan.description}
          </Text>
        </Box>
        <Badge variant="light" color="violet">
          {formatCount(completedPlanSteps)}/{formatCount(plan.steps.length)} durable
        </Badge>
      </Group>
      {persistentFailure ? (
        /* State is carried by the heading text and the icon, never by colour alone. */
        <Paper withBorder p="xs" mb="sm">
          <Group gap={6} align="center" wrap="nowrap" mb={2}>
            <Prohibit size={13} weight="bold" aria-hidden />
            <Text fw={600} size="xs">
              {hasEvidencePastPersistentBoundary
                ? "Earlier demo evidence detected"
                : "Intentionally blocked between stages"}
            </Text>
          </Group>
          <Text c="dimmed" size="xs">
            {hasEvidencePastPersistentBoundary
              ? "An earlier demo saved checkpoints after the current failure boundary. Workhorse keeps that evidence below. "
              : "Workhorse keeps the interim results that it already saved. "}
            {persistentFailure.reason}
          </Text>
        </Paper>
      ) : null}
      <Stepper
        active={resolvedActiveStep}
        orientation="vertical"
        size="xs"
        color="violet"
        iconSize={28}
        allowNextStepsSelect={false}
        completedIcon={<CheckCircle size={15} weight="bold" />}
        progressIcon={
          // A blocked task is not waiting for anything, so it never shows a waiting clock.
          persistentFailure && !hasEvidencePastPersistentBoundary ? (
            <Prohibit size={14} weight="bold" style={{ display: "block" }} />
          ) : (
            <Clock size={14} weight="bold" style={{ display: "block" }} />
          )
        }
      >
        {plan.steps.map((step, stepIndex) => {
          const checkpoint = checkpoints.get(step.name);
          const boundary = describeDurableBoundary({
            stepIndex,
            hasCheckpoint: checkpoint !== undefined,
            persistentFailureAfterStepIndex: persistentFailure?.afterStepIndex ?? null,
          });
          return (
            <Stepper.Step
              key={step.name}
              label={step.label}
              description={plannedStepDescription(task, checkpoint, stepIndex, resolvedActiveStep)}
              loading={
                !persistentFailure &&
                task.identity.state === "active" &&
                stepIndex === resolvedActiveStep
              }
              allowStepSelect={false}
              aria-label={`${step.label}: ${boundary.label}. ${boundary.summary}`}
            />
          );
        })}
        <Stepper.Completed>
          {persistentFailure && !hasEvidencePastPersistentBoundary ? (
            <Text c="dimmed" fw={600} size="sm" mt="xs">
              Workhorse saved every reachable boundary. This demo blocks the task before it can
              produce a final result.
            </Text>
          ) : (
            <Text
              c={task.identity.state === "succeeded" ? "teal" : "violet"}
              fw={600}
              size="sm"
              mt="xs"
            >
              {task.identity.state === "succeeded"
                ? "Workhorse saved every declared boundary, and the task finished."
                : "Workhorse saved every declared boundary, but the current attempt is still running."}
            </Text>
          )}
        </Stepper.Completed>
      </Stepper>
      <Text c="dimmed" size="xs" mt="sm">
        This demo defines the stage plan. Workhorse stores checkpoint and wait records, not the
        plan.
      </Text>
      {unmatchedCheckpoints.length > 0 ? (
        <Box mt="md">
          <Text fw={600} size="xs" mb={4}>
            Additional interim results
          </Text>
          <Stack gap="xs">
            {unmatchedCheckpoints.map((checkpoint) => (
              <Paper key={checkpoint.name} withBorder p="xs">
                <CheckpointValue
                  taskId={task.identity.id}
                  checkpoint={checkpoint}
                  label={checkpoint.name}
                  maxHeight={160}
                />
              </Paper>
            ))}
          </Stack>
        </Box>
      ) : null}
    </Box>
  );
}
export function TaskCheckpoints({ task }: { task: DashboardTaskDetail }) {
  const currentAttempt = task.current.outcome?.attempt ?? task.current.runtime?.attempt ?? 1;
  const count = task.checkpoints.length;
  return (
    <SequenceStep
      id="interim-results-heading"
      title="Interim results"
      icon={<StackIcon />}
      compact={!task.durability && count === 0 && !task.truncated.checkpoints}
      aside={
        <Text component="span" size="xs" c="dimmed" fw={400}>
          {formatCount(count)}
          {task.truncated.checkpoints ? "+" : ""}{" "}
          {count === 1 && !task.truncated.checkpoints ? "checkpoint" : "checkpoints"}
        </Text>
      }
    >
      {/* Named once, here, so the rest of the section never has to re-explain what it is showing. */}
      <Text c="dimmed" size="xs" mb="sm">
        Interim results show completed work rather than current progress. Workhorse saves each
        result at a named restart boundary, and later attempts reuse it.
        {task.truncated.checkpoints
          ? " This task saved more results than the drawer shows; these are its most recent."
          : ""}
      </Text>
      {task.durability ? (
        <PlannedDurability task={task} />
      ) : task.checkpoints.length === 0 ? (
        <Text c="dimmed" size="sm">
          Workhorse has not saved a checkpoint for this task.
        </Text>
      ) : (
        <Stack gap="sm">
          {task.checkpoints.map((checkpoint) => {
            const persistedAcrossRetry = currentAttempt > checkpoint.attempt;
            return (
              <Paper key={checkpoint.name} withBorder p="sm">
                <Group justify="space-between" align="flex-start">
                  <Box>
                    <Text fw={600} size="sm">
                      {checkpoint.name}
                    </Text>
                    <Text c="dimmed" size="xs" title={formatExact(checkpoint.createdAt)}>
                      Attempt {checkpoint.attempt} · {checkpoint.workerId}
                    </Text>
                    <Text c="dimmed" size="xs" title={formatExact(checkpoint.createdAt)}>
                      Fence {checkpoint.fenceToken} · {formatRelative(checkpoint.createdAt)}
                    </Text>
                  </Box>
                  <Badge variant="light" color={persistedAcrossRetry ? "violet" : "teal"}>
                    {persistedAcrossRetry ? "Persisted across retry" : "Saved"}
                  </Badge>
                </Group>
                <Box mt="sm">
                  <CheckpointValue
                    taskId={task.identity.id}
                    checkpoint={checkpoint}
                    label="Checkpoint output"
                  />
                </Box>
              </Paper>
            );
          })}
        </Stack>
      )}
    </SequenceStep>
  );
}
export function TaskProgress({ task }: { task: DashboardTaskDetail }) {
  const progress = task.progress;
  return (
    <SequenceStep
      id="task-progress-heading"
      title="Latest progress"
      icon={<PulseIcon />}
      compact={!progress}
      aside={
        <Text component="span" size="xs" c="dimmed" fw={400}>
          {progress ? `Revision ${progress.revision}` : "Not reported"}
        </Text>
      }
    >
      {progress ? (
        <Paper withBorder p="sm">
          <Text c="dimmed" size="xs" mb="sm" title={formatExact(progress.updatedAt)}>
            Attempt {progress.attempt} · {progress.workerId} · fence {progress.fenceToken} · updated{" "}
            {formatRelative(progress.updatedAt)}
          </Text>
          <JsonValue
            label="Mutable progress"
            value={progress.value}
            emptyLabel="The worker reported JSON null as its latest progress."
            copyLabel="the latest task progress"
          />
        </Paper>
      ) : (
        <Text c="dimmed" size="sm">
          This task has not reported mutable progress.
        </Text>
      )}
    </SequenceStep>
  );
}
export type DurableWait = DashboardTaskDetail["waits"][number];
export type TaskEvent = DashboardTaskDetail["events"][number];
export type WaitPhase = "sleeping" | "waking" | "resumed";
export const waitPhaseLabel: Record<WaitPhase, string> = {
  sleeping: "Sleeping",
  waking: "Waking",
  resumed: "Resumed",
};
export const waitPhaseColor: Record<WaitPhase, string> = {
  sleeping: "indigo",
  waking: "cyan",
  resumed: "teal",
};
/** Exact replay wording for a durable wait boundary; kept verbatim on purpose. */
export const waitReplayWording =
  "After the target time, the next claim restarts the handler from its entry point in the same attempt.";
/**
 * Phase of one stored wait. Only the runtime row currently marked with this wait
 * name is still suspended; anything else means the handler already restarted.
 */
export function waitPhaseFor(
  task: DashboardTaskDetail,
  wait: DurableWait,
  nowMs: number,
): WaitPhase {
  const runtime = task.current.runtime;
  if (!runtime || runtime.waitName !== wait.name) return "resumed";
  return new Date(wait.wakeAt).getTime() > nowMs ? "sleeping" : "waking";
}
export function eventDetail(event: TaskEvent, key: string): string | null {
  const details = event.details;
  if (!details || typeof details !== "object") return null;
  const value = (details as Record<string, unknown>)[key];
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}
export function lastTaskWorker(task: DashboardTaskDetail): string | null {
  const runtime = task.current.runtime;
  const permit = runtime?.checkpointPermit;
  if (!permit) {
    return (
      task.waits.find((wait) => wait.name === runtime?.waitName)?.workerId ??
      task.attempts.at(-1)?.workerId ??
      null
    );
  }
  const suspension = task.events.find(
    (event) =>
      event.type === "checkpoint_permit_scheduled" &&
      event.attempt === runtime.attempt &&
      eventDetail(event, "name") === permit.name &&
      Date.parse(eventDetail(event, "wake_at") ?? "") === Date.parse(permit.wakeAt),
  );
  const fence = suspension && eventDetail(suspension, "fence_token");
  if (!fence) return null;
  const claim = task.events.find(
    (event) => event.type === "claimed" && eventDetail(event, "fence_token") === fence,
  );
  return claim ? eventDetail(claim, "worker_id") : null;
}
export const boundaryEventPresentation: Record<string, { label: string; color: string }> = {
  enqueued: { label: "Enqueued", color: "gray" },
  debounced: { label: "Debounced", color: "grape" },
  debounce_rejected: { label: "Debounce rejected", color: "orange" },
  throttled: { label: "Throttled", color: "grape" },
  wait_scheduled: { label: "Wait scheduled", color: taskStatusColors.durableWait },
  wait_elapsed: { label: "Wait elapsed", color: taskStatusColors.ready },
  wait_replayed: { label: "Wait replayed", color: "grape" },
  signal_waiting: { label: "Waiting for signal", color: taskStatusColors.signalWait },
  signal_received: { label: "Signal received", color: "teal" },
  signal_replayed: { label: "Signal replayed", color: "grape" },
  signal_rejected: { label: "Signal rejected", color: "orange" },
  batch_dispatched: { label: "Batch dispatched", color: taskStatusColors.active },
  batch_failed: { label: "Batch failed", color: taskStatusColors.failed },
  claimed: { label: "Claimed", color: taskStatusColors.active },
  checkpoint_saved: { label: "Checkpoint saved", color: "teal" },
  checkpoint_permit_scheduled: { label: "Permit pending", color: taskStatusColors.scheduled },
  checkpoint_permit_elapsed: { label: "Permit check due", color: taskStatusColors.ready },
  progress_updated: { label: "Progress updated", color: taskStatusColors.active },
  retry_scheduled: { label: "Retry scheduled", color: taskStatusColors.scheduled },
  cancel_requested: { label: "Cancellation requested", color: taskStatusColors.canceled },
  promoted: { label: "Promoted", color: taskStatusColors.ready },
  lease_expired: { label: "Lease expired", color: taskStatusColors.failed },
  released: { label: "Released", color: taskStatusColors.ready },
  deadline_exceeded: { label: "Deadline exceeded", color: taskStatusColors.failed },
  execution_timed_out: { label: "Execution timed out", color: taskStatusColors.failed },
  redriven: { label: "Redriven", color: "orange" },
  redrive_created: { label: "Redrive created", color: "orange" },
  dependency_blocked: { label: "Dependency blocked", color: taskStatusColors.blocked },
  dependency_released: { label: "Dependency released", color: "teal" },
  dependency_failed: { label: "Dependency failed", color: taskStatusColors.failed },
  dependency_canceled: { label: "Dependency canceled", color: taskStatusColors.canceled },
  dependency_counter_repaired: { label: "Dependency counter repaired", color: "orange" },
  child_created: { label: "Child created", color: "blue" },
  child_joined: { label: "Child joined", color: "teal" },
  children_created: { label: "Children created", color: "blue" },
  children_joined: { label: "Children joined", color: "teal" },
  parent_linked: { label: "Parent linked", color: "blue" },
  human_wait_created: { label: "Human wait created", color: taskStatusColors.humanWait },
  human_wait_completed: { label: "Human wait completed", color: "teal" },
  human_wait_replayed: { label: "Human wait replayed", color: "grape" },
  human_wait_rejected: { label: "Human wait rejected", color: "orange" },
  succeeded: { label: "Succeeded", color: taskStatusColors.succeeded },
  failed: { label: "Failed", color: taskStatusColors.failed },
  canceled: { label: "Canceled", color: taskStatusColors.canceled },
};
export function genericEventLabel(type: string): string {
  const words = type.replaceAll("_", " ");
  return words.length === 0 ? "Unknown event" : `${words[0]!.toUpperCase()}${words.slice(1)}`;
}
export interface CoalescingEvidence {
  mode: "debounce" | "throttle";
  scope: string;
  keyDigest: string;
  keyLength: number;
  windowMs: number;
  schedule: string | null;
  expiresAt: string | null;
  absorbed: number;
  rejected: number;
}
export function coalescingEvidenceFor(task: DashboardTaskDetail): CoalescingEvidence | null {
  let latest: { type: string; occurredAt: string; evidence: CoalescingEvidence } | null = null;
  for (const event of task.events) {
    // Rejected submissions describe a proposal, not the task's accepted configuration.
    if (!["enqueued", "debounced", "throttled"].includes(event.type)) continue;
    if (!event.details || typeof event.details !== "object") continue;
    const details = event.details as Record<string, unknown>;
    const mode = details.debounce ? "debounce" : details.throttle ? "throttle" : null;
    if (mode === null) continue;
    const raw = details[mode];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const scope = typeof record.scope === "string" ? record.scope : null;
    const keyDigest = typeof record.key_digest === "string" ? record.key_digest : null;
    const keyLength = typeof record.key_length === "number" ? record.key_length : null;
    const windowMs = typeof record.window_ms === "number" ? record.window_ms : null;
    if (scope === null || keyDigest === null || keyLength === null || windowMs === null) continue;
    // Throttle preserves the initial window; debounce replacements may reset theirs.
    if (mode === "throttle" && latest?.type === "enqueued") continue;
    const originalThrottle = mode === "throttle" && event.type === "enqueued";
    if (!originalThrottle && latest && Date.parse(event.occurredAt) < Date.parse(latest.occurredAt))
      continue;
    const evidence: CoalescingEvidence = {
      mode,
      scope,
      keyDigest,
      keyLength,
      windowMs,
      schedule: typeof record.schedule === "string" ? record.schedule : null,
      expiresAt: typeof record.expires_at === "string" ? record.expires_at : null,
      absorbed: 0,
      rejected: 0,
    };
    latest = { type: event.type, occurredAt: event.occurredAt, evidence };
  }
  if (!latest) return null;
  const evidence = latest.evidence;
  return {
    ...evidence,
    absorbed: task.events.filter((event) =>
      evidence.mode === "debounce" ? event.type === "debounced" : event.type === "throttled",
    ).length,
    rejected:
      evidence.mode === "debounce"
        ? task.events.filter((event) => event.type === "debounce_rejected").length
        : 0,
  };
}
export function enqueueCount(count: number, adjective: string): string {
  return `${formatCount(count)} ${adjective} enqueue${count === 1 ? "" : "s"}`;
}
