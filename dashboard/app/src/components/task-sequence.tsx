import { Button, Code, Text, VisuallyHidden } from "@mantine/core";
import { useClipboard } from "@mantine/hooks";
import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { formatJson } from "../preferences.js";
import { TaskEnqueueSection } from "./task-detail-relations.js";
import {
  SequenceStep,
  TaskCheckpoints,
  TaskOutcome,
  TaskProgress,
  TaskStoredValue,
} from "./task-detail-overview.js";

function inputFields(payload: unknown) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const fields = Object.entries(payload as Record<string, unknown>);
  if (fields.length === 0 || fields.length > 12) return null;
  for (const [name, value] of fields) {
    if (!name.trim() || (value !== null && typeof value === "object")) return null;
    if (typeof value === "string" && (!value.trim() || value.trim() !== value)) return null;
  }
  return fields;
}

function fieldText(value: unknown) {
  if (
    typeof value === "string" &&
    (["true", "false", "null"].includes(value) || Number.isFinite(Number(value)))
  ) {
    return JSON.stringify(value);
  }
  return String(value);
}

export function TaskSequence({ task }: { task: DashboardTaskDetail }) {
  const fields = task.payloadOmitted ? null : inputFields(task.payload);
  const { copy, copied, error } = useClipboard();
  return (
    <div className="task-drawer__section task-sequence">
      <SequenceStep
        id="task-input-heading"
        title="Input"
        icon={<CheckIcon />}
        color="teal"
        aside={
          fields ? (
            <Button
              variant="subtle"
              color="gray"
              size="compact-xs"
              className="task-sequence__copy"
              aria-label={copied ? "Task input copied" : "Copy the task input as JSON"}
              onClick={() => copy(formatJson(task.payload))}
            >
              {copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </Button>
          ) : null
        }
      >
        {fields ? (
          <>
            <dl className="task-sequence__fields" tabIndex={0} aria-label="Input fields">
              {fields.map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd data-type={typeof value}>{fieldText(value)}</dd>
                </div>
              ))}
            </dl>
            <div role="status">
              {error ? (
                <Text size="xs" c="red">
                  Copy failed. Select the JSON to copy it.
                </Text>
              ) : copied ? (
                <VisuallyHidden>Task input copied.</VisuallyHidden>
              ) : null}
            </div>
            {error ? (
              <Code block mah={220} tabIndex={0}>
                {formatJson(task.payload)}
              </Code>
            ) : null}
          </>
        ) : (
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
        )}
        <TaskEnqueueSection task={task} />
      </SequenceStep>
      <TaskProgress task={task} />
      <TaskCheckpoints task={task} />
      <TaskOutcome task={task} />
    </div>
  );
}
