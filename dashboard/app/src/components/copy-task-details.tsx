import { ActionIcon, Loader, Tooltip } from "@mantine/core";
import { Copy } from "@phosphor-icons/react";
import type { DashboardClient } from "@stablemates/workhorse-dashboard-server";
import type { DashboardTaskDetail } from "@stablemates/workhorse-dashboard-server/wire";
import { useState } from "react";
import { useDashboardClient } from "../core.js";
import { notifyDashboard } from "../notifications.js";
import { copyToClipboard, formatJson } from "../preferences.js";

async function taskDetailsJson(task: DashboardTaskDetail, client: DashboardClient) {
  const { id } = task.identity;
  const detail = { ...task, current: { ...task.current }, checkpoints: [...task.checkpoints] };
  if (task.payloadOmitted) {
    detail.payload = (await client.taskValue({ id, kind: "payload" })).value;
    detail.payloadOmitted = false;
  }
  const { outcome } = task.current;
  if (outcome?.resultOmitted) {
    const { value } = await client.taskValue({ id, kind: "result" });
    detail.current.outcome = { ...outcome, result: value, resultOmitted: false };
  }
  for (const [index, checkpoint] of task.checkpoints.entries()) {
    if (!checkpoint.valueOmitted) continue;
    const { value } = await client.checkpointValue({ id, name: checkpoint.name });
    detail.checkpoints[index] = { ...checkpoint, value, valueOmitted: false };
  }
  return formatJson(detail);
}

async function copyDetails(task: DashboardTaskDetail, client: DashboardClient) {
  if (!navigator.clipboard) return "The browser does not allow clipboard access.";
  if (navigator.clipboard.write && typeof ClipboardItem !== "undefined") {
    const content = taskDetailsJson(task, client).then(
      (text) => new Blob([text], { type: "text/plain" }),
    );
    const item = new ClipboardItem({ "text/plain": content });
    await Promise.all([navigator.clipboard.write([item]), content]);
    return null;
  }
  return copyToClipboard(await taskDetailsJson(task, client));
}

export function CopyTaskDetailsButton({ task }: { task: DashboardTaskDetail }) {
  const client = useDashboardClient();
  const [copying, setCopying] = useState(false);
  async function copy() {
    if (copying) return;
    setCopying(true);
    const failure = await copyDetails(task, client).catch(
      () => "Could not read or copy the task details. Try again.",
    );
    setCopying(false);
    const truncated =
      Object.values(task.truncated).some(Boolean) ||
      task.childLineage.truncated ||
      task.dependencyLineage.truncated ||
      task.redriveLineage.truncated;
    notifyDashboard({
      id: "workhorse-task-clipboard",
      title: failure ? "Task details not copied" : "Task details copied",
      message:
        failure ??
        (truncated
          ? "The JSON includes only the most recent history or a limited set of related tasks."
          : "Task details copied to the clipboard as JSON."),
      tone: failure ? "failure" : "neutral",
    });
  }
  return (
    <Tooltip label="Copy task details as JSON" withArrow>
      <ActionIcon
        variant="subtle"
        color="gray"
        size="sm"
        aria-label="Copy task details"
        aria-busy={copying}
        aria-disabled={copying}
        onClick={copy}
      >
        {copying ? <Loader size={14} aria-hidden /> : <Copy size={16} aria-hidden />}
      </ActionIcon>
    </Tooltip>
  );
}
