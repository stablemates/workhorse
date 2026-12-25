import { useCallback, useRef, useState } from "react";
import { Button, Code, Group, Modal, Text, TextInput } from "@mantine/core";
import { useDashboardClient } from "./core.js";
import { useConfirmationActivity } from "./dropdown-activity.js";
import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import {
  humanWaitQuickAction,
  type HumanWaitQuickAction,
  isTerminalTaskState,
  redriveAtLeastOnceWarning,
  type TaskActionTarget,
  type TaskRowActionId,
} from "./presentation.js";
import {
  notifyCancel,
  notifyDashboard,
  notifyFailure,
  notifyRedrive,
  notifyRunNow,
} from "./notifications.js";
import { copyToClipboard, formatJson } from "./preferences.js";
import type { RunNowFeedback } from "./run-now.js";
import type { TaskLocationState } from "./task-location.js";
import { randomUuid } from "./random-uuid.js";

/**
 * Read the full quick action of one pending decision from the task detail.
 *
 * Returns null when the task no longer waits on that decision or its context offers no action.
 */
export async function loadHumanWaitQuickAction(
  client: Pick<DashboardClient, "taskDetail">,
  taskId: string,
  waitName: string,
): Promise<HumanWaitQuickAction | null> {
  const detail = await client.taskDetail({ id: taskId });
  const wait = detail.humanWait;
  return wait?.name === waitName ? humanWaitQuickAction(wait.context) : null;
}

/** Shared execution and confirmation flow for listing and detail actions. */
export function useTaskActions({
  canCompleteHumanWait,
  inspectTask,
  runTaskNow,
  auditActor,
  reload,
  updateLocation,
}: {
  canCompleteHumanWait: boolean;
  inspectTask: (id: string) => void;
  runTaskNow: ((id: string) => Promise<RunNowFeedback>) | null;
  auditActor: string;
  reload: () => Promise<void>;
  updateLocation: (updates: Partial<TaskLocationState>) => void;
}) {
  const client = useDashboardClient();
  // Notifications report outcomes; local state tracks pending actions and confirmation dialogs.
  const [runningNowTaskId, setRunningNowTaskId] = useState<string | null>(null);
  const [completingHumanWaitTaskId, setCompletingHumanWaitTaskId] = useState<string | null>(null);
  const [confirmingHumanWait, setConfirmingHumanWait] = useState<{
    taskId: string;
    waitName: string;
    quickAction: HumanWaitQuickAction;
  } | null>(null);
  const [confirmingRedrive, setConfirmingRedrive] = useState<TaskActionTarget | null>(null);
  const [redrivingTaskId, setRedrivingTaskId] = useState<string | null>(null);
  const [confirmingCancel, setConfirmingCancel] = useState<TaskActionTarget | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelingTaskId, setCancelingTaskId] = useState<string | null>(null);
  const cancelInFlight = useRef(false);
  const humanWaitInFlight = useRef(false);
  const redriveInFlight = useRef(false);
  useConfirmationActivity(
    confirmingCancel !== null || confirmingHumanWait !== null || confirmingRedrive !== null,
  );
  /**
   * Apply one row action.
   *
   * Filtering uses the same location update as the filter controls. Cancellation opens a dialog
   * before sending a request, so the operator can confirm the target and supply an audit reason.
   */
  const runRowAction = useCallback(
    (id: TaskRowActionId, task: TaskActionTarget) => {
      if (id === "inspect") return inspectTask(task.id);
      if (id === "cancel") {
        if (
          cancelInFlight.current ||
          isTerminalTaskState(task.state) ||
          task.cancellation ||
          !["ready", "scheduled", "active"].includes(task.state)
        )
          return;
        setCancelReason("");
        setConfirmingCancel(task);
        return;
      }
      if (id === "complete-human-wait") {
        const wait = task.humanWait;
        if (!wait?.quickAction || !canCompleteHumanWait || completingHumanWaitTaskId) return;
        if (wait.context !== undefined) {
          const quickAction = humanWaitQuickAction(wait.context);
          if (quickAction)
            setConfirmingHumanWait({ taskId: task.id, waitName: wait.name, quickAction });
          return;
        }
        // A listing row names the action without its result, so the confirmation reads the
        // decision's context from the task detail.
        setCompletingHumanWaitTaskId(task.id);
        void loadHumanWaitQuickAction(client, task.id, wait.name)
          .then((quickAction) => {
            if (quickAction) {
              setConfirmingHumanWait({ taskId: task.id, waitName: wait.name, quickAction });
              return;
            }
            notifyDashboard({
              title: "Decision unavailable",
              message: `${wait.name} is no longer waiting for this quick action. Refresh to see its current state.`,
              tone: "neutral",
            });
          })
          .catch((cause: unknown) =>
            notifyFailure("Decision not loaded", cause, "Workhorse could not load the decision"),
          )
          .finally(() => setCompletingHumanWaitTaskId(null));
        return;
      }
      if (id === "run-now") {
        if (runTaskNow === null || runningNowTaskId !== null) return;
        setRunningNowTaskId(task.id);
        void runTaskNow(task.id)
          .then((feedback) => notifyRunNow(feedback, { openTask: inspectTask }))
          .finally(() => setRunningNowTaskId(null));
        return;
      }
      if (id === "redrive") {
        if (task.state !== "failed" || redrivingTaskId !== null) return;
        setConfirmingRedrive(task);
        return;
      }
      if (id === "filter-type") return updateLocation({ taskTypes: [task.type] });
      if (id === "filter-queue") return updateLocation({ queues: [task.queue] });
      if (id === "filter-worker") {
        const worker = task.workerId ?? task.lastWorkerId;
        if (worker !== null) updateLocation({ workers: [worker] });
        return;
      }
      const copying = id === "copy-id" ? "Task ID" : "Input";
      void copyToClipboard(id === "copy-id" ? task.id : formatJson(task.payload)).then((failure) =>
        notifyDashboard({
          // One id for both clipboard actions: copying twice is one running answer, not a stack.
          id: "workhorse-task-clipboard",
          title: failure ? `${copying} not copied` : `${copying} copied`,
          message: failure ?? `${copying} copied to the clipboard.`,
          tone: failure ? "failure" : "neutral",
        }),
      );
    },
    [
      client,
      completingHumanWaitTaskId,
      canCompleteHumanWait,
      inspectTask,
      redrivingTaskId,
      runTaskNow,
      runningNowTaskId,
      updateLocation,
    ],
  );
  const cancelTask = async () => {
    if (!confirmingCancel || cancelInFlight.current) return;
    const task = confirmingCancel;
    cancelInFlight.current = true;
    setCancelingTaskId(task.id);
    try {
      const result = await client.cancelTask({
        id: task.id,
        audit: {
          actor: auditActor,
          reason: cancelReason.trim() || null,
          requestId: randomUuid(),
        },
      });
      notifyCancel(
        { taskId: task.id, status: result.status, state: result.state },
        { openTask: inspectTask },
      );
      setConfirmingCancel(null);
      setCancelReason("");
    } catch (cause) {
      notifyFailure("Task not canceled", cause, "Workhorse could not cancel the task");
      return;
    } finally {
      cancelInFlight.current = false;
      setCancelingTaskId(null);
    }
    try {
      await reload();
    } catch (cause) {
      notifyFailure(
        "Task refresh failed",
        cause,
        "Cancellation completed, but the dashboard could not refresh",
      );
    }
  };
  const completeHumanWait = async () => {
    if (!confirmingHumanWait || !canCompleteHumanWait || humanWaitInFlight.current) return;
    const { taskId, waitName, quickAction } = confirmingHumanWait;
    humanWaitInFlight.current = true;
    setCompletingHumanWaitTaskId(taskId);
    try {
      const completion = await client.completeHumanWait({
        id: taskId,
        name: waitName,
        result: quickAction.result,
        idempotencyKey: randomUuid(),
        audit: {
          actor: auditActor,
          reason: `${quickAction.label} human wait ${waitName} from the dashboard`,
          requestId: randomUuid(),
        },
      });
      notifyDashboard({
        title: completion.status === "completed" ? "Decision completed" : "Decision unchanged",
        message: `${waitName}: ${completion.status}`,
        tone: completion.status === "completed" ? "success" : "neutral",
      });
      setConfirmingHumanWait(null);
      await reload();
    } catch (cause) {
      notifyFailure("Decision not completed", cause, "Workhorse rejected the human decision");
    } finally {
      humanWaitInFlight.current = false;
      setCompletingHumanWaitTaskId(null);
    }
  };
  /**
   * Redrive one dead letter, then refresh the listing.
   *
   * The result is reported from what the server said rather than guessed, because whether a failure
   * produced a fresh copy or replayed one it had already produced is a durable fact this dashboard
   * does not get to decide.
   */
  const redriveTask = async (task: TaskActionTarget) => {
    if (!client.redriveTask || redriveInFlight.current) return;
    redriveInFlight.current = true;
    setRedrivingTaskId(task.id);
    try {
      const result = await client.redriveTask({
        id: task.id,
        audit: {
          actor: auditActor,
          reason: `Redrive dead letter ${task.id} from the dashboard`,
          requestId: randomUuid(),
        },
      });
      notifyRedrive(result, { openTask: inspectTask });
      setConfirmingRedrive(null);
      await reload();
    } catch (cause) {
      notifyFailure("Task not redriven", cause, "Workhorse could not redrive the task");
    } finally {
      redriveInFlight.current = false;
      setRedrivingTaskId(null);
    }
  };

  const confirmations = (
    <>
      <Modal
        opened={confirmingCancel !== null}
        onClose={() => {
          if (!cancelInFlight.current) setConfirmingCancel(null);
        }}
        title="Cancel this task?"
        centered
        closeOnClickOutside={cancelingTaskId === null}
        closeOnEscape={cancelingTaskId === null}
        withCloseButton={cancelingTaskId === null}
      >
        {confirmingCancel ? (
          <Code
            block
            mb="sm"
          >{`${confirmingCancel.type} in ${confirmingCancel.queue}\n${confirmingCancel.id}`}</Code>
        ) : null}
        <Text size="sm" mb="sm">
          {confirmingCancel?.state === "active"
            ? "Workhorse asks the handler to stop. External effects can continue until the handler checks the cancellation signal."
            : confirmingCancel?.waitName != null
              ? "Workhorse closes this task's waiting attempt without resuming the handler. Earlier external work cannot be undone."
              : "Workhorse cancels this task before another handler can run."}{" "}
          You cannot undo a cancellation.
        </Text>
        <TextInput
          data-autofocus
          label="Reason (optional)"
          description="Workhorse records this reason in the audit trail."
          placeholder="Why are you canceling this task?"
          value={cancelReason}
          disabled={cancelingTaskId !== null}
          onChange={(event) => setCancelReason(event.currentTarget.value)}
        />
        <Group justify="flex-end" mt="lg">
          <Button
            variant="default"
            disabled={cancelingTaskId !== null}
            onClick={() => setConfirmingCancel(null)}
          >
            Keep task
          </Button>
          <Button color="red" loading={cancelingTaskId !== null} onClick={() => void cancelTask()}>
            {confirmingCancel?.state === "active" ? "Request cancellation" : "Cancel task"}
          </Button>
        </Group>
      </Modal>
      <Modal
        opened={confirmingHumanWait !== null}
        onClose={() => {
          if (!humanWaitInFlight.current) setConfirmingHumanWait(null);
        }}
        title={
          confirmingHumanWait
            ? `Confirm ${confirmingHumanWait.quickAction.label}`
            : "Confirm decision"
        }
        centered
        closeOnClickOutside={completingHumanWaitTaskId === null}
        closeOnEscape={completingHumanWaitTaskId === null}
        withCloseButton={completingHumanWaitTaskId === null}
      >
        <Text size="sm" mb="sm">
          The first accepted result resumes the handler and cannot be replaced. Confirm the result
          before completing this decision.
        </Text>
        {confirmingHumanWait ? (
          <Code block>{confirmingHumanWait.quickAction.formatted}</Code>
        ) : null}
        <Group justify="flex-end" mt="lg">
          <Button
            variant="default"
            disabled={completingHumanWaitTaskId !== null}
            onClick={() => setConfirmingHumanWait(null)}
          >
            Cancel
          </Button>
          <Button
            loading={completingHumanWaitTaskId !== null}
            onClick={() => void completeHumanWait()}
          >
            Confirm decision
          </Button>
        </Group>
      </Modal>
      <Modal
        opened={confirmingRedrive !== null}
        onClose={() => {
          if (!redriveInFlight.current) setConfirmingRedrive(null);
        }}
        title="Redrive this dead letter"
        centered
        closeOnClickOutside={redrivingTaskId === null}
        closeOnEscape={redrivingTaskId === null}
        withCloseButton={redrivingTaskId === null}
      >
        <Text size="sm" mb="sm">
          {redriveAtLeastOnceWarning}
        </Text>
        {confirmingRedrive ? (
          <Code
            block
          >{`${confirmingRedrive.type} in ${confirmingRedrive.queue}\n${confirmingRedrive.id}`}</Code>
        ) : null}
        <Group justify="flex-end" mt="lg">
          <Button
            variant="default"
            disabled={redrivingTaskId !== null}
            onClick={() => setConfirmingRedrive(null)}
          >
            Cancel
          </Button>
          <Button
            loading={redrivingTaskId !== null}
            onClick={() => void (confirmingRedrive && redriveTask(confirmingRedrive))}
          >
            Redrive as a new task
          </Button>
        </Group>
      </Modal>
    </>
  );
  return {
    runRowAction,
    completingHumanWaitTaskId,
    redrivingTaskId,
    runningNowTaskId,
    cancelingTaskId,
    confirmations,
  };
}
