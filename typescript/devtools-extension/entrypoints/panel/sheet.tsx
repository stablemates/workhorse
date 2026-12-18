import { useLayoutEffect, useId, useRef, type ReactNode } from "react";

export function Sheet({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={heading}
      onCancel={close}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <div className="tools">
        <h2 id={heading}>{title}</h2>
        <button onClick={close}>Close</button>
      </div>
      {children}
    </dialog>
  );
}

export function Help({ tracking }: { tracking?: boolean }) {
  return (
    <>
      <details open>
        <summary>Find a task</summary>
        <p>
          Read snapshot shows up to 200 recent tasks from all approved queues. Record tasks updates
          the list every second, even when this panel is hidden. Search by task type, queue, state
          or ID. Select a task name to inspect it.
        </p>
      </details>
      {tracking && (
        <details>
          <summary>Trace a click to a task</summary>
          <p>
            While recording, open Tracking and select Actions and requests. Use the app, then select
            This tab and open All actions. Choose a click to see its tasks. All tasks clears the
            action filter.
          </p>
          <p>
            The app supplies the labels. The server verifies enqueue outcomes, not clicks. Accepted
            means a new task. Replayed returns an earlier result. Neither means the task finished.
          </p>
          <p>
            Only matched requests appear. A task can match several actions. Unknown action means a
            request matched without a label. Missing links do not rule out tasks.
          </p>
        </details>
      )}
      {tracking === false && (
        <details>
          <summary>Why is tracking unavailable?</summary>
          <p>
            Task inspection works with any Workhorse SDK. To trace a request, the local server needs
            an adapter key. The app needs the browser helper and a server integration. The supplied
            adapter runs on Node.js.
          </p>
        </details>
      )}
      <details>
        <summary>Understand attempts and events</summary>
        <p>
          Open a task and select Read attempts for elapsed times, or Read events for retries and
          other changes. Each reads up to 50 retained records on demand. Attempts can include waits.
          A retry delay is not the actual wait time.
        </p>
      </details>
      <details>
        <summary>Save a filtered list</summary>
        <p>
          During a recording, select Export JSON. Pause and review the visible tasks before you
          download them. The file marks exports from This tab as partial. It omits search text,
          action labels and history. Resume starts a new sample.
        </p>
      </details>
      <details>
        <summary>Why are some tasks missing?</summary>
        <p>
          Short tasks can finish between reads. Recording keeps up to 1,000 tasks in memory. A gap,
          resume or session renewal replaces the sample with up to 200 recent tasks. Sessions renew
          about every five minutes. Paused rows expire.
        </p>
        <p>
          More options lets you keep recording on same-origin navigation. Navigation always clears
          request links. A change of origin disconnects the panel.
        </p>
      </details>
      <details>
        <summary>Disconnect and clear access</summary>
        <p>
          Open the application name and select Disconnect to clear the panel and request revocation.
          Stop the local server to revoke all grants. Remove site access in Chrome extension
          settings.
        </p>
      </details>
    </>
  );
}
