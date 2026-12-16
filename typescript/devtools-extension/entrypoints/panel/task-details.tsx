import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Links } from "../../src/links.js";
import type { Snapshot } from "../../src/protocol.js";

type Task = Snapshot["tasks"][number];
type Details = { task: Task; links?: Links };

export function Outcomes({ links, id }: { links: Links; id: string }) {
  if (!links.actions) return [...(links.outcomes.get(id) ?? [])].join(", ") || "Not linked";
  return (
    links.actions.get(id)?.map(({ action, outcome }, index) => (
      <div key={index}>
        {action ? `${action.type} ${action.action} → request ${action.request}` : "Unknown action"}{" "}
        → {outcome}
      </div>
    )) ?? "Not linked"
  );
}

export function TaskDetails({ task, links, onClose }: Details & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      if (element.open && document.activeElement === document.body) {
        const fallback =
          document.querySelector<HTMLInputElement>('input[type="search"]') ??
          document.querySelector<HTMLElement>("header button, #endpoint");
        fallback?.focus();
      }
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      onClose={onClose}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.close();
      }}
    >
      <div className="tools">
        <h2 id={title}>Task details</h2>
        <button onClick={() => dialog.current?.close()}>Close</button>
      </div>
      <strong className="task-type">{task.type}</strong>
      <code>{task.id}</code>
      <dl>
        <dt>Queue</dt>
        <dd>{task.queue}</dd>
        <dt>State</dt>
        <dd>{task.state}</dd>
        <dt>Attempt</dt>
        <dd>{task.attempt}</dd>
        <dt>Created</dt>
        <dd>
          <time dateTime={task.createdAt}>{task.createdAt}</time>
        </dd>
        <dt>Updated</dt>
        <dd>
          <time dateTime={task.updatedAt}>{task.updatedAt}</time>
        </dd>
        <dt>Finished</dt>
        <dd>
          {task.finishedAt ? (
            <time dateTime={task.finishedAt}>{task.finishedAt}</time>
          ) : (
            "Not finished when sampled"
          )}
        </dd>
      </dl>
      <h3>Sampled queue settings</h3>
      <dl>
        <dt>Tier</dt>
        <dd>{task.queueTier}</dd>
        {task.queueTier === "fast" && (
          <>
            <dt>Record attempts</dt>
            <dd>{task.recordAttempts ? "On" : "Off"}</dd>
            <dt>Record claims</dt>
            <dd>{task.recordClaims ? "On" : "Off"}</dd>
          </>
        )}
      </dl>
      {task.queueTier === "fast" && <p>These settings do not prove which records exist.</p>}
      <p>Times are in UTC. This sample does not show attempt history or the reason for a retry.</p>
      {links && (
        <section>
          <h3>{links.actions ? "App action → request → outcome" : "Tab enqueue outcome"}</h3>
          <Outcomes links={links} id={task.id} />
          <p>
            {links.actions && "The app supplies action labels. "}
            Only verified request links appear. A missing link does not rule out a request.
            {links.limited && " Request coverage is limited."}
          </p>
        </section>
      )}
    </dialog>
  );
}

export function TaskButton({ task, links }: Details) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className="task-button"
        aria-haspopup="dialog"
        aria-label={`Inspect ${task.type || "task"} · ${task.id}`}
        onClick={() => setOpen(true)}
      >
        {task.type || "Inspect task"}
      </button>
      {open &&
        createPortal(
          <TaskDetails task={task} links={links} onClose={() => setOpen(false)} />,
          document.body,
        )}
    </>
  );
}
