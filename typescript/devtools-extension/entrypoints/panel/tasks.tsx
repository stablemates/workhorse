import { useLayoutEffect, useState } from "react";
import type { HistoryRead, Panel } from "../../src/controller.js";
import { actionLabel, type Links } from "../../src/links.js";
import type { Snapshot } from "../../src/protocol.js";
import { filtered, type Recording } from "../../src/recording.js";
import { ActionFilter } from "./action-filter.js";
import { Sheet } from "./sheet.js";
import { TaskButton } from "./task-details.js";

function download(json: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  link.download = "workhorse-tasks.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 0);
}

function Tracking({
  api,
  recording,
  origin,
  close,
}: {
  api: Panel;
  recording: Recording;
  origin: string;
  close: () => void;
}) {
  const { links, status } = recording;
  const running = links?.status === "active" || links?.status === "starting";
  function start(actions: boolean) {
    close();
    api.link(actions);
  }
  return (
    <Sheet title="Track this tab" close={close}>
      <p>
        Tracking shares temporary IDs with the app for supported requests to{" "}
        <strong>{origin}</strong>, even when this panel is hidden.
      </p>
      <p>
        With actions, the app also labels clicks, form submissions and keyboard commands. Workhorse
        does not read key values, request URLs or bodies.
      </p>
      {running ? (
        <p>Stop and clear links before you change modes. This does not stop the recording.</p>
      ) : (
        <>
          {links?.status === "stopped" && (
            <p>Starting again replaces saved links and clears the action filter.</p>
          )}
          {links?.status === "missing" && (
            <p role="alert">Install the browser helper in the app before you try again.</p>
          )}
          {status === "live" ? (
            <div className="choices">
              <button onClick={() => start(false)}>Requests only</button>
              <button className="primary" onClick={() => start(true)}>
                Actions and requests
              </button>
            </div>
          ) : (
            <p>Resume recording to start tracking.</p>
          )}
        </>
      )}
      {links && (
        <button
          onClick={() => {
            close();
            api.unlink();
          }}
        >
          Stop and clear links
        </button>
      )}
    </Sheet>
  );
}

function linkSummary(links: Links, id: string) {
  const actions = links.actions?.get(id);
  const labels = actions
    ? new Set(actions.map(({ action }) => actionLabel(action)))
    : links.outcomes.get(id);
  if (!labels?.size) return "Not linked";
  const first = links.actionFilter ?? labels.values().next().value;
  return labels.size === 1 ? first : `${first} +${labels.size - 1}`;
}

const statuses = {
  starting: "Starting…",
  live: "Recording",
  reconnecting: "Reconnecting…",
  paused: "Paused",
  exporting: "Checking access…",
};

export function Tasks({
  api,
  navigation,
  snapshot,
  recording,
  history,
  origin,
}: {
  api: Panel;
  navigation?: number;
  snapshot?: Snapshot;
  recording?: Recording;
  history?: HistoryRead;
  origin?: string;
}) {
  const [filter, setFilter] = useState("");
  const [sheet, setSheet] = useState<"tracking" | "export" | "options">();
  const close = () => setSheet(undefined);
  const track = () => setSheet("tracking");
  const { links, status } = recording ?? {};
  useLayoutEffect(() => setSheet(undefined), [navigation, !!recording]);
  const live = status === "live";
  const paused = status === "paused";
  const busy = status === "exporting";
  const matched = links?.status === "active" || links?.status === "stopped";
  const result = snapshot && filtered(snapshot, filter, links);
  const count = result?.rows.length ?? 0;
  const mode =
    links?.status === "active"
      ? links.actions
        ? "Actions"
        : "Requests"
      : links?.status === "starting"
        ? "Checking…"
        : links?.status === "stopped"
          ? "Stopped"
          : "Off";
  return (
    <>
      {recording && (
        <>
          <div className="tools recorder">
            <strong role="status" className={recording.status}>
              {statuses[recording.status]}
            </strong>
            {live && <button onClick={api.pause}>Pause</button>}
            {paused && <button onClick={api.start}>Resume</button>}
            {origin && (
              <button
                aria-haspopup="dialog"
                className={links?.status === "active" ? "active" : ""}
                disabled={busy}
                onClick={track}
              >
                Tracking<span className="mode">: {mode}</span> ▾
              </button>
            )}
            <button
              className="export"
              aria-label="Export JSON"
              disabled={!count || !(live || paused)}
              onClick={() => setSheet("export")}
            >
              Export<span> JSON</span>
            </button>
            <button
              className="plain more"
              aria-label="More options"
              onClick={() => setSheet("options")}
            >
              •••
            </button>
          </div>
          {sheet === "options" && (
            <Sheet title="Recording options" close={close}>
              <label>
                <input
                  type="checkbox"
                  checked={recording.preserve}
                  disabled={busy}
                  onChange={(event) => api.preserve(event.target.checked)}
                />{" "}
                Keep on same-origin navigation
              </label>
              <p>A reload always clears request links. A change of origin disconnects the panel.</p>
              <button onClick={api.clear}>Stop and clear</button>
            </Sheet>
          )}
          {sheet === "tracking" && origin && (
            <Tracking api={api} recording={recording} origin={origin} close={close} />
          )}
          {sheet === "export" && (
            <Sheet title="Export JSON" close={close}>
              {paused ? (
                <>
                  <p>
                    {count} visible {count === 1 ? "task" : "tasks"} ·{" "}
                    {links?.thisTab ? "This tab" : "All tasks"}
                    {links?.actionFilter && ` · ${links.actionFilter}`}
                    {filter.trim() && ` · Search: ${filter.trim()}`}
                  </p>
                  <p>
                    The file includes task IDs, types and queues.{" "}
                    {links?.thisTab && "It marks this tab’s coverage as partial. "}
                    It omits search text, action labels, request IDs, enqueue outcomes, history and
                    payloads. Check the file before you share it.
                  </p>
                  <p>Workhorse checks access again. Recording stays paused after export.</p>
                  <button
                    className="primary"
                    disabled={!count}
                    onClick={() => {
                      close();
                      void api.exportRows(filter, download);
                    }}
                  >
                    Export visible JSON
                  </button>
                </>
              ) : (
                <>
                  <p>
                    Pause to freeze the visible tasks before you save a copy. Pausing stops tracking
                    and keeps verified links. You may miss tasks while paused.
                  </p>
                  <button className="primary" disabled={!live || !count} onClick={api.pause}>
                    Pause and review
                  </button>
                </>
              )}
            </Sheet>
          )}
          {paused && (
            <p className="note">Resume replaces these rows. Session expiry clears them.</p>
          )}
          {recording.gaps > 0 && (
            <p className="note" role="status">
              Recording gaps: {recording.gaps}. Each gap starts a new sample.
            </p>
          )}
          {recording.limited && (
            <p className="note">
              Task limit reached. Only the last 1,000 updated tasks fit in memory.
            </p>
          )}
        </>
      )}
      {snapshot && result && (
        <section aria-label={links?.thisTab ? "This tab" : "All tasks"}>
          <div className="tools filters">
            {origin && recording && (
              <div className="switch" role="group" aria-label="Task source">
                <button
                  aria-pressed={!links?.thisTab}
                  disabled={busy}
                  onClick={() => api.thisTab(false)}
                >
                  All tasks · {snapshot.tasks.length}
                </button>
                <button
                  aria-pressed={!!links?.thisTab}
                  disabled={busy}
                  onClick={matched ? () => api.thisTab(true) : track}
                >
                  This tab · {result.linked}
                </button>
              </div>
            )}
            {result.groups && (
              <ActionFilter
                selected={links?.actionFilter}
                groups={result.groups}
                disabled={busy}
                onChange={api.filterAction}
              />
            )}
            <input
              type="search"
              aria-label="Filter tasks"
              placeholder="Filter by task, queue, state or ID"
              value={filter}
              disabled={busy}
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
          {origin && live && !links && (
            <p className="note">
              Trace a click to a task:{" "}
              <button className="plain hint" onClick={track}>
                Tracking → Actions and requests
              </button>
            </p>
          )}
          {links?.status === "missing" && (
            <p className="note" role="alert">
              Tracking needs the browser helper. Install it in the app and try again.
            </p>
          )}
          {matched && (
            <p className="note">
              {links.status === "stopped" && "Tracking stopped. Saved links only. "}
              {links.pending > 0 && `${links.pending} pending. `}
              {links.thisTab
                ? "Verified links only. Missing links do not rule out tasks."
                : links.actions
                  ? "Select This tab to filter by app action."
                  : "Select This tab for linked tasks only."}
              {links.outcomes.size > result.linked &&
                ` Outside this sample: ${links.outcomes.size - result.linked}.`}
              {links.limited && " Request coverage is limited."}
            </p>
          )}
          {count ? (
            <div className="grid" tabIndex={0} role="region" aria-label="Task metadata">
              <table>
                <thead>
                  <tr>
                    <th>Task</th>
                    <th>State</th>
                    <th>{matched ? (links.actions ? "Action" : "Outcome") : "Queue"}</th>
                    <th className="medium">Attempt</th>
                    <th className="medium">Created (local)</th>
                    {matched && <th className="large">Queue</th>}
                    <th className="large">Tier</th>
                    <th className="large">Task ID</th>
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((task) => (
                    <tr key={task.id}>
                      <td>
                        <TaskButton
                          api={api}
                          task={task}
                          links={matched ? links : undefined}
                          history={history?.taskId === task.id ? history : undefined}
                        />
                      </td>
                      <td>
                        <span className="state" data-state={task.state}>
                          {task.state}
                        </span>
                      </td>
                      <td>{matched ? linkSummary(links, task.id) : task.queue}</td>
                      <td className="medium">{task.attempt}</td>
                      <td className="medium">
                        <time
                          dateTime={task.createdAt}
                          title={new Date(task.createdAt).toLocaleString()}
                        >
                          {new Date(task.createdAt).toLocaleTimeString()}
                        </time>
                      </td>
                      {matched && <td className="large">{task.queue}</td>}
                      <td className="large">{task.queueTier}</td>
                      <td className="large">
                        <code>{task.id}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="empty">
              {links?.actionFilter && !result.total
                ? `No tasks match “${links.actionFilter}” in this sample.`
                : links?.thisTab && !result.linked
                  ? "No linked tasks in this sample."
                  : snapshot.tasks.length
                    ? "No tasks match this filter."
                    : "No tasks in the approved queues."}
            </p>
          )}
          <footer role="status">
            {count} of {result.total} {result.total === 1 ? "task" : "tasks"}
            {snapshot.next && " · newest 200 only"} ·{" "}
            {live ? "Sampled every second" : recording ? "Last observed state" : "Snapshot"}
          </footer>
        </section>
      )}
    </>
  );
}
