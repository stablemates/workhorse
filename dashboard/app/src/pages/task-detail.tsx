import { useTaskActions } from "../task-actions.js";
import { TaskRowActions, TaskTags } from "../components/task-list.js";
import { TaskFeatureList } from "../components/task-feature-list.js";
import { taskFeatures } from "../task-features.js";
import { taskHref } from "../core.js";
import { humanWaitQuickAction, type TaskActionTarget } from "../presentation.js";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { Anchor, Badge, Box, Center, Code, Group, Loader, Paper, Stack, Text } from "@mantine/core";
import { OpenInNewWindowButton } from "../components/open-in-new-window.js";
import { CopyTaskDetailsButton } from "../components/copy-task-details.js";
import { ResizableTaskDrawer } from "../components/resizable-task-drawer.js";
import { StatusLabel } from "../status-badge.js";
import { formatClock, formatDuration, formatExact, formatRelative } from "../preferences.js";
import {
  DrawerSection,
  lastTaskWorker,
  TaskCheckpoints,
  TaskProgress,
  TaskStoredValue,
  MetaRow,
  TaskOutcome,
} from "../components/task-detail-overview.js";
import {
  BatchExecutions,
  TaskEnqueueSection,
  RetryPolicyLine,
  TaskIdChip,
} from "../components/task-detail-relations.js";
import { HelpButton } from "../components/help-button.js";
import { ClaimBudgetSection } from "../components/task-detail-budget.js";
import { ExecutionTree } from "../components/execution-tree.js";
import {
  CheckpointPermitLine,
  ConcurrencyPolicyLine,
  DependencyLine,
  DurableWaits,
  RedriveLine,
  TimingPolicyLine,
} from "../components/task-detail-durability.js";
import { SignalTaskPanel } from "../components/signal-task.js";
import type { useDashboardController } from "../shell/controller.js";
import {
  taskDetailFocusLost,
  taskDrawerBody,
  taskDrawerOpened,
  taskDrawerViewportProps,
} from "../task-drawer.js";
import { formatCount } from "../count-format.js";
import { useLayoutEffect, useRef, type FocusEvent, type MouseEvent } from "react";
import type { TaskLocationState } from "../task-location.js";

/** The task heading: it names the task and stays mounted while the task reloads. */
const taskOverviewHeadingId = "task-overview-heading";

type DashboardController = ReturnType<typeof useDashboardController>;

/**
 * What the task detail needs from the view that shows it.
 *
 * The task drawer and the task page show the same detail. They differ in how a linked task opens
 * and in what a reload fetches.
 */
export interface TaskDetailHost {
  /** Open another task, for example a dependency or a child task. */
  openTask: (taskId: string) => void;
  /** The href of a linked task. */
  taskLinkHref: (taskId: string) => string;
  runTaskNow: DashboardController["runTaskNow"];
  /** Reload after an action changed the task. */
  reload: () => Promise<void>;
  navigate: (href: string) => void;
  /** The task listing that a filter action changes. */
  location: TaskLocationState;
}

interface TaskDetailDrawerProps {
  auditActor: string;
  controller: DashboardController;
  drawerProps: Omit<ReturnType<typeof taskDrawerViewportProps>, "closeOnEscape"> & {
    closeOnEscape: boolean;
  };
  taskLinkHref: (taskId: string) => string;
  /** The mounted href of the task page of one task, which opens in a new window. */
  taskPageHref: (taskId: string) => string;
}

export function TaskDetailDrawer({
  auditActor,
  controller,
  drawerProps,
  taskLinkHref,
  taskPageHref,
}: TaskDetailDrawerProps) {
  const {
    selectedTaskId,
    selectedTask,
    taskDetailError,
    reloadSelectedTask,
    inspectTask,
    closeTaskDetail,
  } = controller;
  const body = taskDrawerBody({ selectedTaskId, selectedTask, taskDetailError });
  const host: TaskDetailHost = {
    openTask: inspectTask,
    taskLinkHref,
    runTaskNow: controller.runTaskNow,
    reload: async () => {
      await controller.loadPage();
      await reloadSelectedTask();
    },
    navigate: controller.navigate,
    location: controller.location,
  };
  /** The last control in the detail that held focus, and the task it belongs to. */
  const focusedControl = useRef<{ taskId: string; element: Element } | null>(null);
  const trackFocus = (event: FocusEvent<HTMLElement>) => {
    if (selectedTask) {
      focusedControl.current = { taskId: selectedTask.identity.id, element: event.target };
    }
  };
  // Runs after each render, because any reload can remove the control that holds focus.
  useLayoutEffect(() => {
    const focused = focusedControl.current;
    if (!focused || focused.element.isConnected) return;
    focusedControl.current = null;
    const active = document.activeElement;
    if (
      !taskDetailFocusLost({
        focusedTaskId: focused.taskId,
        focusedControlConnected: false,
        focusOnBody: active === null || active === document.body,
        selectedTaskId,
      })
    ) {
      return;
    }
    (
      document.getElementById(taskOverviewHeadingId) ??
      document.getElementById("task-detail-drawer-close")
    )?.focus();
  });

  return (
    <ResizableTaskDrawer
      id="task-detail-drawer"
      opened={taskDrawerOpened(selectedTaskId)}
      onClose={closeTaskDetail}
      title="Task details"
      position="right"
      closeButtonProps={{
        id: "task-detail-drawer-close",
        "aria-label": "Close task details",
      }}
      // The panel sits beside the task list instead of over it, so a row behind it stays
      // clickable and picking another task swaps the contents in place.
      {...drawerProps}
      classNames={{ content: "task-drawer__content" }}
    >
      {taskDetailError ? (
        <Text c="red" size="sm" mb={body === "detail" ? "md" : undefined}>
          {body === "detail"
            ? `Workhorse could not reload this task. The detail below can be out of date. ${taskDetailError}`
            : taskDetailError}
        </Text>
      ) : null}
      {body === "detail" && selectedTask ? (
        <Box onFocusCapture={trackFocus}>
          <TaskDetailContent
            auditActor={auditActor}
            host={host}
            task={selectedTask}
            reloadTask={reloadSelectedTask}
            taskPageHref={taskPageHref}
          />
        </Box>
      ) : body === "error" ? null : (
        <Center mih={200}>
          <Loader size="sm" />
        </Center>
      )}
    </ResizableTaskDrawer>
  );
}

function TaskDetailContent({
  host,
  auditActor,
  task,
  reloadTask,
  taskPageHref,
  headingComponent = "h3",
}: {
  auditActor: string;
  host: TaskDetailHost;
  task: DashboardTaskDetail;
  /** Reload only the task, for example after a signal. */
  reloadTask: () => Promise<void>;
  /** The href of the task page. With it, the detail offers to open the task in a new window. */
  taskPageHref?: (taskId: string) => string;
  /** The task page names the page with the task heading, so it uses `h1` there. */
  headingComponent?: "h1" | "h3";
}) {
  const { taskLinkHref, openTask: onOpenTask } = host;
  const features = taskFeatures(task);
  return (
    <Stack gap="xl">
      {/* The overview answers "what task is this, and under which rules does it run?" as one
          aligned label/value grid, so every policy and limit reads from the same column instead
          of each line wrapping at its own offset. */}
      <Box component="section" aria-labelledby={taskOverviewHeadingId}>
        <Group justify="space-between" align="flex-start" wrap="nowrap" gap="sm">
          <Box style={{ minWidth: 0, flex: 1 }}>
            <Group gap="xs" wrap="nowrap" align="center">
              <Text
                id={taskOverviewHeadingId}
                component={headingComponent}
                // Focus target when an action removes the control that held focus. It takes
                // focus from a script only, so it does not join the tab order.
                tabIndex={-1}
                fw={700}
                size="lg"
                my={0}
                style={{ minWidth: 0, overflowWrap: "anywhere" }}
              >
                {task.identity.type}
              </Text>
              <TaskDetailActions
                key={task.identity.id}
                task={task}
                host={host}
                auditActor={auditActor}
              />
              {taskPageHref ? (
                <OpenInNewWindowButton
                  href={taskPageHref(task.identity.id)}
                  label={`Open task ${task.identity.id} in a new window`}
                />
              ) : null}
            </Group>
            <Text c="dimmed" size="xs" title={formatExact(task.identity.createdAt)}>
              Queue {task.identity.queue} · created {formatRelative(task.identity.createdAt)}
            </Text>
          </Box>
          <StatusLabel state={task.identity.state} />
        </Group>
        {task.tags && task.tags.length > 0 ? (
          <Box mt="xs">
            <TaskTags tags={task.tags} />
          </Box>
        ) : null}
        <Stack gap={6} mt="md">
          <MetaRow label="Task id">
            <TaskIdChip id={task.identity.id} />
          </MetaRow>
          <MetaRow label="Priority">
            <Badge size="xs" variant="light" color="orange" tt="none">
              {task.identity.priority}
            </Badge>
            <HelpButton
              label="Priority"
              help="Higher values are claimed first; equal values keep FIFO order."
            />
          </MetaRow>
          <RetryPolicyLine task={task} />
          <TimingPolicyLine task={task} />
          <ConcurrencyPolicyLine task={task} />
          <CheckpointPermitLine task={task} />
          <DependencyLine task={task} taskLinkHref={taskLinkHref} onOpenTask={onOpenTask} />
          <RedriveLine task={task} taskLinkHref={taskLinkHref} onOpenTask={onOpenTask} />
        </Stack>
      </Box>
      {features.length > 0 ? (
        <DrawerSection id="task-features-heading" title="Indicators">
          <TaskFeatureList features={features} />
        </DrawerSection>
      ) : null}
      <ClaimBudgetSection task={task} />
      <ExecutionTree
        key={task.identity.id}
        task={task}
        taskLinkHref={taskLinkHref}
        onOpenTask={onOpenTask}
      />
      <BatchExecutions task={task} taskLinkHref={taskLinkHref} onOpenTask={onOpenTask} />
      <DrawerSection id="task-input-heading" title="Input">
        <TaskStoredValue
          taskId={task.identity.id}
          kind="payload"
          omitted={task.payloadOmitted}
          valueBytes={task.payloadBytes}
          value={task.payload}
          label="Stored payload"
          emptyLabel="This task was enqueued without input."
          copyLabel="the task input"
        />
      </DrawerSection>
      <TaskOutcome task={task} />
      <TaskEnqueueSection task={task} />
      <SignalTaskPanel task={task} auditActor={auditActor} reload={reloadTask} />
      <TaskProgress task={task} />
      <TaskCheckpoints task={task} />
      <DurableWaits task={task} />
      <DrawerSection
        id="attempt-history-heading"
        title="Attempt history"
        aside={
          <Badge variant="light" color={task.attempts.length > 0 ? "blue" : "gray"}>
            {formatCount(task.attempts.length)}
            {task.truncated.attempts ? "+" : ""}
          </Badge>
        }
      >
        {task.truncated.attempts ? (
          <Text c="dimmed" size="xs" mb="sm">
            This task has attempted more times than the drawer shows. These are its most recent
            attempts; the event feed filtered by this task holds the rest.
          </Text>
        ) : null}
        {task.attempts.length === 0 ? (
          <Text c="dimmed" size="sm">
            No attempt has finished yet.
          </Text>
        ) : (
          <Stack gap="sm">
            {task.attempts.map((attempt) => (
              <Paper key={attempt.attempt} withBorder p="sm">
                <Group justify="space-between">
                  <Text fw={600} size="sm">
                    Attempt {attempt.attempt}
                  </Text>
                  <StatusLabel state={attempt.outcome} />
                </Group>
                <Text
                  className="task-drawer__evidence-value"
                  c="dimmed"
                  size="xs"
                  mt={4}
                  title={formatExact(attempt.startedAt)}
                >
                  {attempt.workerId} · final claim to close {formatDuration(attempt.executionMs)} ·
                  elapsed {formatDuration(attempt.elapsedMs)}
                </Text>
                <Text c="dimmed" size="xs" title={formatExact(attempt.claimedAt)}>
                  Logical start {formatClock(attempt.startedAt)} · final claim{" "}
                  {formatClock(attempt.claimedAt)}
                </Text>
                {attempt.error ? (
                  <Code block mt="sm">
                    {JSON.stringify(attempt.error, null, 2)}
                  </Code>
                ) : null}
              </Paper>
            ))}
          </Stack>
        )}
      </DrawerSection>
    </Stack>
  );
}

function TaskDetailActions({
  task,
  host,
  auditActor,
}: {
  task: DashboardTaskDetail;
  host: TaskDetailHost;
  auditActor: string;
}) {
  const runtime = task.current.runtime;
  const target: TaskActionTarget = {
    ...task.identity,
    payload: task.payload,
    workerId: runtime?.workerId ?? null,
    lastWorkerId: lastTaskWorker(task),
    cancellation: runtime?.cancellation ?? null,
    waitName: runtime?.waitName ?? null,
    wait: runtime?.waitName
      ? (() => {
          const wait = task.waits.find((item) => item.name === runtime.waitName);
          return wait ? { name: wait.name, mode: wait.mode, wakeAt: wait.wakeAt } : null;
        })()
      : null,
    humanWait: task.humanWait
      ? { ...task.humanWait, quickAction: humanWaitQuickAction(task.humanWait.context) }
      : null,
  };
  const actions = useTaskActions({
    canCompleteHumanWait: task.canCompleteHumanWait ?? false,
    inspectTask: host.openTask,
    runTaskNow: host.runTaskNow,
    auditActor,
    reload: host.reload,
    updateLocation: (updates) =>
      host.navigate(
        taskHref({
          ...host.location,
          ...updates,
          taskId: null,
          page: 1,
          cursor: null,
          direction: "next",
        }),
      ),
  });
  return (
    <>
      {actions.confirmations}
      <Group gap="xs" wrap="nowrap">
        <TaskRowActions
          task={target}
          showOpenDetails={false}
          onAction={actions.runRowAction}
          capabilities={{
            runNow: host.runTaskNow !== null,
            completeHumanWait: task.canCompleteHumanWait ?? false,
          }}
          pendingAction={
            actions.cancelingTaskId === task.identity.id
              ? "cancel"
              : actions.completingHumanWaitTaskId === task.identity.id
                ? "complete-human-wait"
                : actions.redrivingTaskId === task.identity.id
                  ? "redrive"
                  : actions.runningNowTaskId === task.identity.id
                    ? "run-now"
                    : null
          }
        />
        <CopyTaskDetailsButton task={task} />
      </Group>
    </>
  );
}

/**
 * The task page: the task detail on its own page, outside the task drawer.
 *
 * It shows the same detail as the drawer, so a link can open one task in a new window and keep
 * it open beside the dashboard.
 */
export function TaskDetailPage({
  auditActor,
  task,
  host,
  tasksHref,
  followLink,
}: {
  auditActor: string;
  task: DashboardTaskDetail;
  host: TaskDetailHost;
  /** The mounted href of the task listing. */
  tasksHref: string;
  followLink: (event: MouseEvent<HTMLElement>, path: string) => void;
}) {
  return (
    <Stack gap="lg" className="task-drawer__content task-page">
      <Anchor href={tasksHref} onClick={(event) => followLink(event, "/tasks")} size="sm">
        ← All tasks
      </Anchor>
      <Paper withBorder p={{ base: "md", sm: "lg" }}>
        <TaskDetailContent
          auditActor={auditActor}
          host={host}
          task={task}
          reloadTask={host.reload}
          headingComponent="h1"
        />
      </Paper>
    </Stack>
  );
}
