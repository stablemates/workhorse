import { useState } from "react";
import type { Panel, PanelView } from "../../src/controller.js";
import { Help, Sheet } from "./sheet.js";
import { Tasks } from "./tasks.js";

type Connection = Extract<PanelView, { base: string }>;

function Setup({
  api,
  view,
}: {
  api: Panel;
  view: Extract<PanelView, { phase: "idle" | "checking" }>;
}) {
  const [address, setAddress] = useState("");
  const checking = view.phase === "checking";
  return (
    <main>
      <h1>Inspect local tasks</h1>
      <p>
        Open your local app in this tab. Paste the HTTPS address from the Workhorse DevTools
        terminal, not the app address.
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
            disabled={checking}
          />
          <button className="primary" disabled={checking}>
            {checking ? "Checking…" : "Review access"}
          </button>
        </div>
      </form>
      {!checking && view.message && <p role="alert">{view.message}</p>}
      <p>
        Chrome grants HTTPS access to 127.0.0.1 across ports. Workhorse contacts only the address
        you enter.
      </p>
      <strong>Extension origin for the server profile</strong>
      <code className="origin">{location.origin}</code>
      <details>
        <summary>Connect my application</summary>
        <ol>
          <li>
            Use a development database, a separate read-only login and a certificate that Chrome
            trusts for 127.0.0.1.
          </li>
          <li>
            Follow the{" "}
            <a
              href="https://github.com/stablemates/workhorse/blob/main/typescript/devtools/README.md"
              target="_blank"
              rel="noreferrer"
            >
              local server guide
            </a>
            . Put the origin above in <code>extensionOrigin</code>. It can change if you switch
            installations. Keep credentials in the private server profile, never in this panel.
          </li>
          <li>
            From the built checkout, run{" "}
            <code>node typescript/devtools/dist/cli.js /path/to/profile.json</code>. With the
            preview, use <code>./node_modules/.bin/workhorse-devtools /path/to/profile.json</code>{" "}
            instead.
          </li>
        </ol>
      </details>
      <details>
        <summary>Try the local demo instead</summary>
        <p>
          Follow the{" "}
          <a
            href="https://github.com/stablemates/workhorse/blob/main/typescript/demo/README.md#try-the-chrome-extension-locally"
            target="_blank"
            rel="noreferrer"
          >
            demo setup
          </a>{" "}
          on the same computer as Chrome. Run <code>pnpm demo:devtools</code> in the built checkout.
          Paste the extension origin above at the ID prompt. Open the dashboard address in Chrome
          and use the separate HTTPS address here.
        </p>
      </details>
    </main>
  );
}

function Scope({ view }: { view: Connection }) {
  const { scope } = view;
  return (
    <dl>
      <dt>Server</dt>
      <dd>{view.base}</dd>
      <dt>Instance</dt>
      <dd>
        <code>{scope.instance}</code>
      </dd>
      <dt>Application</dt>
      <dd>{scope.application}</dd>
      <dt>Workspace</dt>
      <dd>{scope.workspace}</dd>
      <dt>This tab</dt>
      <dd>{view.tabOrigin}</dd>
      <dt>Allowed origins</dt>
      <dd>
        {scope.origins.map((origin) => (
          <div key={origin}>{origin}</div>
        ))}
      </dd>
      <dt>Queues</dt>
      <dd>
        {scope.queues.map((queue) => (
          <div key={queue}>{queue}</div>
        ))}
      </dd>
    </dl>
  );
}

export function App({ api, view }: { api: Panel; view: PanelView }) {
  const [sheet, setSheet] = useState<"help" | "connection">();
  const close = () => setSheet(undefined);
  const connected = view.phase === "connected" || view.phase === "reading";
  if (!connected && sheet === "connection") close();
  return (
    <>
      <header>
        <div className="brand">
          <img src="icons/mark.png" alt="" width="26" />
          <img src="icons/wordmark.png" alt="Workhorse" />
        </div>
        {connected ? (
          <button
            className="plain connection"
            onClick={() => setSheet("connection")}
            aria-label={`Connected to ${view.scope.application} / ${view.scope.workspace}. Connection and disconnect`}
          >
            <span className="online" />
            {view.scope.application}
            <span className="workspace"> / {view.scope.workspace}</span> ▾
          </button>
        ) : (
          view.phase !== "idle" && <button onClick={api.disconnect}>Cancel</button>
        )}
        <button className="plain help" onClick={() => setSheet("help")}>
          Help
        </button>
      </header>
      {sheet === "help" && (
        <Sheet title="Workhorse help" close={close}>
          <Help tracking={"scope" in view ? !!view.scope.requestLinks : undefined} />
        </Sheet>
      )}
      {sheet === "connection" && connected && (
        <Sheet title="Connection" close={close}>
          <Scope view={view} />
          <button
            onClick={() => {
              close();
              api.disconnect();
            }}
          >
            Disconnect
          </button>
        </Sheet>
      )}
      {!("scope" in view) ? (
        <Setup api={api} view={view} />
      ) : connected ? (
        <main className="wide">
          {!view.recording && (
            <div className="start">
              <div className="tools">
                <button className="primary" disabled={view.phase === "reading"} onClick={api.read}>
                  {view.phase === "reading"
                    ? "Reading…"
                    : view.snapshot
                      ? "Refresh snapshot"
                      : "Read snapshot"}
                </button>
                <button disabled={view.phase === "reading"} onClick={api.start}>
                  Record tasks
                </button>
              </div>
              {!view.snapshot && (
                <p>
                  Read up to 200 recent tasks once, or record all approved queues every second.
                  Nothing is recording yet.
                </p>
              )}
              <p>
                Recording replaces the snapshot and keeps up to 1,000 tasks in memory, even when
                this panel is hidden. Sessions renew about every five minutes and replace the rows.
                Tracking is off by default.
              </p>
            </div>
          )}
          <Tasks
            navigation={view.navigation}
            api={api}
            snapshot={view.snapshot}
            recording={view.recording}
            history={view.history}
            origin={view.scope.requestLinks ? view.tabOrigin : undefined}
          />
        </main>
      ) : (
        <main>
          <h1>{view.phase === "review" ? "Review access" : "Approve in the terminal"}</h1>
          <Scope view={view} />
          {view.phase === "review" ? (
            <>
              <p>Read-only task metadata. Connecting does not start recording or read tasks.</p>
              <button className="primary" onClick={api.connect}>
                Connect
              </button>
            </>
          ) : (
            <div role="status">
              {view.code ? (
                <>
                  <p>
                    Check that the terminal shows the same scope. Enter this code there within 60
                    seconds. Never enter it in the app.
                  </p>
                  <code className="code">{view.code}</code>
                </>
              ) : (
                "Requesting approval…"
              )}
            </div>
          )}
        </main>
      )}
    </>
  );
}
