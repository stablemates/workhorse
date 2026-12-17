import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { HistoryRead, Panel, PanelView } from "../../src/controller.js";
import type { Snapshot } from "../../src/protocol.js";
import { filtered, type Recording } from "../../src/recording.js";
import { ActionFilter } from "./action-filter.js";
import { Outcomes, TaskButton } from "./task-details.js";

function download(json: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  link.download = "workhorse-tasks.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 0);
}

function RequestControls({
  api,
  recording,
  origin,
}: {
  api: Panel;
  recording: Recording;
  origin: string;
}) {
  const { links, status } = recording;
  if (status !== "live") return null;
  if (links?.status === "active" || links?.status === "starting")
    return (
      <div className="tools links">
        <strong role="status">
          {links.status === "starting"
            ? "Checking integration…"
            : links.actions
              ? "Linking requests with actions"
              : "Linking requests"}
        </strong>
        <span>
          {origin} · {links.pending} pending
        </span>
        <button onClick={api.unlink}>Stop and clear links</button>
      </div>
    );
  return (
    <div className="tools links">
      <button onClick={() => api.link()}>
        {links?.status === "stopped" ? "Start new links" : "Link requests"}
      </button>
      <button onClick={() => api.link(true)}>Link with actions</button>
      <span>
        {links?.status === "missing" && <strong>Install the browser integration first. </strong>}
        {links?.status === "stopped" && "Linking stopped. Starting again replaces saved links. "}
        Share temporary IDs with the app for supported requests to {origin}, even with this panel
        hidden. With actions, the app also identifies clicks, submissions and keyboard commands. No
        key values, URLs or request bodies.
      </span>
    </div>
  );
}

function Controls({
  api,
  recording,
  requestOrigin,
}: {
  api: Panel;
  recording: Recording;
  requestOrigin?: string;
}) {
  const { status, gaps, limited, preserve } = recording;
  return (
    <>
      <div className="tools recorder">
        <strong role="status" className={status === "live" ? "recording" : undefined}>
          {
            {
              starting: "Starting…",
              live: "Recording",
              reconnecting: "Reconnecting…",
              paused: "Paused",
              exporting: "Checking access…",
            }[status]
          }
        </strong>
        {status === "live" && <button onClick={api.pause}>Pause</button>}
        {status === "paused" && <button onClick={api.start}>Resume</button>}
        <button onClick={api.clear}>Stop and clear</button>
        <label>
          <input
            type="checkbox"
            checked={preserve}
            onChange={(event) => api.preserve(event.target.checked)}
          />{" "}
          Keep on same-origin navigation
        </label>
      </div>
      {requestOrigin && <RequestControls api={api} recording={recording} origin={requestOrigin} />}
      {status === "live" && (
        <p>Session renewal replaces the rows with the newest 200 tasks about every five minutes.</p>
      )}
      {gaps > 0 && <p role="status">Recording gaps: {gaps}. Each gap starts a new snapshot.</p>}
      {limited && <p>Task limit reached. Only the last 1,000 updated tasks fit in memory.</p>}
      {status === "paused" && (
        <p>
          Export saves visible metadata, including task IDs, as JSON. Resume replaces these rows.
          Session expiry clears them.
        </p>
      )}
    </>
  );
}

function Tasks({
  api,
  snapshot,
  recording,
  history,
}: {
  api: Panel;
  snapshot?: Snapshot;
  recording?: Recording;
  history?: HistoryRead;
}) {
  const [filter, setFilter] = useState("");
  if (!snapshot) return null;
  const links = recording?.links;
  const showLinks = links?.status === "active" || links?.status === "stopped";
  const { rows, linked, total, groups } = filtered(snapshot, filter, links);
  return (
    <section aria-label={links?.thisTab ? "This tab" : "All tasks"}>
      {showLinks && (
        <>
          <div className="tools">
            <div className="switch" role="group" aria-label="Task source">
              <button
                aria-pressed={!links.thisTab}
                disabled={recording?.status === "exporting"}
                onClick={() => api.thisTab(false)}
              >
                All tasks
              </button>
              <button
                aria-pressed={links.thisTab}
                disabled={recording?.status === "exporting"}
                onClick={() => api.thisTab(true)}
              >
                This tab · {linked}
              </button>
            </div>
            <span>
              {links.outcomes.size > linked &&
                `Linked tasks outside this sample: ${links.outcomes.size - linked}. `}
              {links.limited && "Request coverage is limited."}
            </span>
          </div>
          <p>This tab shows verified links only. A missing link does not rule out a task.</p>
          {links.actions && (
            <p>
              The app supplies action labels. The server confirms request outcomes, not user
              actions.
            </p>
          )}
        </>
      )}
      <div className="tools">
        {showLinks && groups && (
          <ActionFilter
            selected={links.actionFilter}
            groups={groups}
            disabled={recording?.status === "exporting"}
            onChange={api.filterAction}
          />
        )}
        <input
          type="search"
          aria-label="Filter tasks"
          placeholder="Filter by task, queue, state, or ID"
          value={filter}
          disabled={recording?.status === "exporting"}
          onChange={(event) => setFilter(event.target.value)}
        />
        <span role="status">
          {rows.length} of {total} {total === 1 ? "task" : "tasks"}
          {snapshot.next && " · newest 200 only"}
        </span>
        {recording?.status === "paused" && (
          <button disabled={!rows.length} onClick={() => void api.exportRows(filter, download)}>
            Export visible JSON
          </button>
        )}
      </div>
      <div className="grid" tabIndex={0} role="region" aria-label="Task metadata">
        <table>
          <thead>
            <tr>
              {[
                "Task",
                ...(showLinks
                  ? [links.actions ? "App action → request → outcome" : "Tab enqueue outcome"]
                  : []),
                "Queue",
                "State",
                "Attempt",
                "Tier",
                "Created (local)",
                "Task ID",
              ].map((label) => (
                <th key={label}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((task) => (
              <tr key={task.id}>
                <td>
                  <TaskButton
                    api={api}
                    task={task}
                    links={showLinks ? links : undefined}
                    history={history?.taskId === task.id ? history : undefined}
                  />
                </td>
                {showLinks && (
                  <td>
                    <Outcomes links={links} id={task.id} />
                  </td>
                )}
                <td>{task.queue}</td>
                <td>{task.state}</td>
                <td>{task.attempt}</td>
                <td>{task.queueTier}</td>
                <td>
                  <time dateTime={task.createdAt}>{new Date(task.createdAt).toLocaleString()}</time>
                </td>
                <td>
                  <code>{task.id}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && (
        <p>
          {links?.actionFilter && !total
            ? `No tasks match “${links.actionFilter}” in this sample.`
            : links?.thisTab && !linked
              ? "No linked tasks in this sample."
              : snapshot.tasks.length
                ? "No tasks match this filter."
                : "No tasks in the approved queues."}
        </p>
      )}
      <p>
        {recording
          ? "Sampled every second. Each row shows the last observed state."
          : "This snapshot shows current state, not a full history."}{" "}
        Short fast-tier tasks can finish between reads.
      </p>
    </section>
  );
}

function App({ api, view }: { api: Panel; view: PanelView }) {
  const [address, setAddress] = useState("");
  const connected = view.phase === "connected" || view.phase === "reading";
  return (
    <>
      <header>
        <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
          <rect width="24" height="24" rx="6" fill="currentColor" />
          <path
            d="m4.5 7 4 10 3.5-7 3.5 7 4-10"
            stroke="var(--paper)"
            fill="none"
            strokeWidth="2.3"
            strokeLinejoin="round"
          />
        </svg>
        <strong>Workhorse</strong>
        <span role="status" className={connected ? "online" : ""}>
          {connected ? "Connected" : view.phase === "pairing" ? "Pairing" : "Not connected"}
        </span>
        {view.phase !== "idle" && (
          <button onClick={api.disconnect}>{connected ? "Disconnect" : "Cancel"}</button>
        )}
      </header>
      <main className={connected ? "wide" : undefined}>
        {view.phase === "idle" || view.phase === "checking" ? (
          <>
            <h1>Inspect local tasks</h1>
            <p>
              Paste the HTTPS address from the Workhorse DevTools terminal. Review the application
              and queues before you connect.
            </p>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void api.review(address.trim());
              }}
            >
              <label htmlFor="endpoint">Server address</label>
              <div className="tools">
                <input
                  type="url"
                  id="endpoint"
                  required
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://127.0.0.1:port"
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                  disabled={view.phase === "checking"}
                />
                <button className="primary" disabled={view.phase === "checking"}>
                  {view.phase === "checking" ? "Checking…" : "Review access"}
                </button>
              </div>
            </form>
            {view.phase === "idle" && view.message && <p role="alert">{view.message}</p>}
            <p>
              Chrome asks for access to HTTPS on 127.0.0.1. Workhorse contacts only the address you
              enter.
            </p>
            <strong className="origin">Extension origin for the server profile</strong>
            <code>{location.origin}</code>
          </>
        ) : (
          <>
            <div className="tools">
              <h1>{view.scope.application}</h1>
              {connected && !view.recording && (
                <button className="primary" disabled={view.phase === "reading"} onClick={api.read}>
                  {view.phase === "reading"
                    ? "Reading…"
                    : view.snapshot
                      ? "Refresh snapshot"
                      : "Read snapshot"}
                </button>
              )}
            </div>
            <details open={!connected}>
              <summary>
                {view.scope.workspace} · {view.tabOrigin}
              </summary>
              <dl>
                <dt>Server</dt>
                <dd>{view.base}</dd>
                <dt>Instance</dt>
                <dd>
                  <code>{view.scope.instance}</code>
                </dd>
                <dt>Workspace</dt>
                <dd>{view.scope.workspace}</dd>
                <dt>Allowed origins</dt>
                <dd>
                  {view.scope.origins.map((origin) => (
                    <div key={origin}>{origin}</div>
                  ))}
                </dd>
                <dt>Queues</dt>
                <dd>
                  {view.scope.queues.map((queue) => (
                    <div key={queue}>{queue}</div>
                  ))}
                </dd>
              </dl>
            </details>
            {view.phase === "review" && (
              <>
                <p>Read-only task metadata. Connecting does not start recording or read tasks.</p>
                <button className="primary" onClick={api.connect}>
                  Connect
                </button>
              </>
            )}
            {view.phase === "pairing" && (
              <div role="status">
                {view.code ? (
                  <>
                    <p>
                      Check that the server shows the same scope. Enter this code in the terminal
                      within 60 seconds.
                    </p>
                    <code className="code">{view.code}</code>
                  </>
                ) : (
                  "Requesting approval…"
                )}
              </div>
            )}
            {view.phase === "connected" &&
              (view.recording ? (
                <Controls
                  api={api}
                  recording={view.recording}
                  requestOrigin={view.scope.requestLinks ? view.tabOrigin : undefined}
                />
              ) : (
                <div className="tools recorder">
                  <button onClick={api.start}>Record tasks</button>
                  <span>
                    Keep metadata for up to 1,000 tasks from all approved queues in memory, even
                    when this panel is hidden. Session renewal resets the rows about every five
                    minutes. Request linking is off by default.
                  </span>
                </div>
              ))}
            {connected && (
              <Tasks
                api={api}
                snapshot={view.snapshot}
                recording={view.recording}
                history={view.history}
              />
            )}
            {view.phase === "connected" && !view.snapshot && !view.recording && (
              <p>Read a snapshot to see up to 200 tasks. Nothing is recording.</p>
            )}
          </>
        )}
      </main>
    </>
  );
}

const root = createRoot(document.getElementById("root")!);
function theme(name: string) {
  document.documentElement.dataset.theme = name;
}
if (chrome.devtools) {
  theme(chrome.devtools.panels.themeName);
  chrome.devtools.panels.setThemeChangeHandler(theme);
}
Object.assign(window, {
  mountWorkhorse(api: Panel) {
    api.attach((view) => root.render(<App api={api} view={view} />));
  },
});
