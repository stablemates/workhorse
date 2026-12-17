import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { HistoryRead, Panel } from "../../src/controller.js";
import type { Links } from "../../src/links.js";
import type { Snapshot } from "../../src/protocol.js";

type Task = Snapshot["tasks"][number];
type Details = {
  task: Task;
  links?: Links;
  api: Pick<Panel, "readHistory" | "clearHistory">;
  history?: HistoryRead;
};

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

const delayLabels = {
  override: "Explicit override",
  "legacy-handler": "Default handler delay",
  "lease-recovery-immediate": "Immediate lease recovery",
  "execution-timeout-immediate": "Immediate timeout retry",
  "policy:fixed": "Fixed policy",
  "policy:exponential": "Exponential policy",
  "policy:decorrelated-jitter": "Decorrelated jitter policy",
};

function History({ api, task, history }: Details) {
  const result = history?.result;
  const heading = useId();
  useEffect(() => () => api.clearHistory(task.id), [api, task.id]);
  return (
    <section aria-labelledby={heading}>
      <h3 id={heading}>Retained {history?.kind ?? "history"}</h3>
      <div className="history-actions">
        {(["attempts", "events"] as const).map((kind) => {
          const selected = history?.kind === kind;
          const pending = selected && result === undefined;
          return (
            <button
              key={kind}
              aria-disabled={pending}
              onClick={() => !pending && void api.readHistory(task.id, kind)}
            >
              {pending ? `Reading ${kind}…` : `${selected ? "Refresh" : "Read"} ${kind}`}
            </button>
          );
        })}
      </div>
      <p>
        This list updates only when you request it. Records can expire.
        {task.queueTier === "fast" &&
          (history?.kind === "events"
            ? " Fast queues can record claim events if enabled. They do not record retry delays."
            : " Fast queues do not record attempts by default.")}
      </p>
      <div role="status">
        {result === null && <p>This history is not available for this task on this server.</p>}
        {result && (
          <>
            <p>
              Read at <time dateTime={result.readAt}>{result.readAt}</time>
            </p>
            {!("events" in result ? result.events : result.attempts).length ? (
              <p>No retained records. This does not mean the task never ran.</p>
            ) : (
              <p>
                {result.truncated ? "Only the newest 50 records appear." : "Newest records first."}
                {result.truncated &&
                  "events" in result &&
                  task.queueTier === "full" &&
                  " All events count, including progress updates and claims."}
              </p>
            )}
          </>
        )}
      </div>
      {result && "events" in result && result.events.length > 0 && (
        <>
          {result.events.some((event) => event.retry) && (
            <p>The retry delay is not the actual wait time.</p>
          )}
          <ol className="task-events" aria-label="Retained events">
            {result.events.map(({ type, occurredAt, attempt, retry }, index) => (
              <li key={index}>
                <strong>
                  {type === "other"
                    ? "Other event"
                    : type[0]!.toUpperCase() + type.slice(1).replaceAll("_", " ")}
                </strong>
                {attempt !== null && ` · Attempt ${attempt}`}
                <time dateTime={occurredAt}>{occurredAt}</time>
                {retry && (
                  <div>
                    Retry delay: {retry.delayMs} ms · {delayLabels[retry.source]}
                  </div>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
      {result &&
        "attempts" in result &&
        result.attempts.map((attempt, index) => (
          <details key={`${result.readAt}:${index}`}>
            <summary>
              Attempt {attempt.attempt} ·{" "}
              {attempt.outcome === "retry"
                ? "Retry scheduled"
                : attempt.outcome.replaceAll("_", " ")}
            </summary>
            <dl>
              <dt>Started</dt>
              <dd>
                <time dateTime={attempt.startedAt}>{attempt.startedAt}</time>
              </dd>
              <dt>Claimed</dt>
              <dd>
                <time dateTime={attempt.claimedAt}>{attempt.claimedAt}</time>
              </dd>
              <dt>Finished</dt>
              <dd>
                <time dateTime={attempt.finishedAt}>{attempt.finishedAt}</time>
              </dd>
            </dl>
          </details>
        ))}
    </section>
  );
}

export function TaskDetails({
  task,
  links,
  api,
  history,
  onClose,
}: Details & { onClose: () => void }) {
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
      <p>Times are in UTC.</p>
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
      <History task={task} api={api} history={history} />
    </dialog>
  );
}

export function TaskButton(props: Details) {
  const { task } = props;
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
        createPortal(<TaskDetails {...props} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}
