import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { Panel, PanelView } from "../../src/controller.js";
import type { Snapshot } from "../../src/protocol.js";

function Tasks({ snapshot }: { snapshot?: Snapshot }) {
  const [filter, setFilter] = useState("");
  if (!snapshot) return null;
  const rows = snapshot.tasks.filter((task) =>
    [task.type, task.queue, task.id, task.state].some((value) =>
      value.toLowerCase().includes(filter.trim().toLowerCase()),
    ),
  );
  return (
    <section aria-label="Task snapshot">
      <div className="tools">
        <input
          type="search"
          aria-label="Filter tasks"
          placeholder="Filter by task, queue, state, or ID"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <span role="status">
          {rows.length} of {snapshot.tasks.length} tasks{snapshot.next && " · newest 200 only"}
        </span>
      </div>
      <div className="grid" tabIndex={0} role="region" aria-label="Task metadata">
        <table>
          <thead>
            <tr>
              {["Task", "Queue", "State", "Attempt", "Tier", "Created", "Task ID"].map((label) => (
                <th key={label}>{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((task) => (
              <tr key={task.id}>
                <td>{task.type}</td>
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
          {snapshot.tasks.length
            ? "No tasks match this filter."
            : "No tasks in the approved queues."}
        </p>
      )}
      <p>
        This snapshot shows current state, not a full history. Short fast-tier tasks can finish
        between reads.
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
              {connected && (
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
            {connected && <Tasks snapshot={view.snapshot} />}
            {view.phase === "connected" && !view.snapshot && (
              <p>
                Read a snapshot to see up to 200 tasks in the approved queues. Nothing is recording.
              </p>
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
