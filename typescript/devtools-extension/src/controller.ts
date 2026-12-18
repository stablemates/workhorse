import {
  endpoint,
  hostAccess,
  inspect,
  type HistoryKind,
  type TaskHistory,
  type Scope,
  type Snapshot,
} from "./protocol.js";
import { installation } from "./installation.js";
import { linkRequests } from "./links.js";
import { actionGroups, filtered, record, type Recording } from "./recording.js";

export type HistoryRead = { taskId: string; kind: HistoryKind; result?: TaskHistory | null };

type View =
  | { phase: "idle"; message?: string }
  | { phase: "checking" }
  | {
      phase: "review" | "pairing" | "connected" | "reading";
      scope: Scope;
      base: string;
      tabOrigin: string;
      code?: string;
      snapshot?: Snapshot;
      history?: HistoryRead;
      recording?: Recording;
      navigation?: number;
    };

export function createController(origin: () => Promise<string>, getKey = installation) {
  let view: View = { phase: "idle" };
  let render: ((view: View) => void) | undefined;
  let controller: AbortController | undefined;
  let client: Awaited<ReturnType<typeof inspect>> | undefined;
  let key: CryptoKeyPair | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let capture: AbortController | undefined;
  let linking: AbortController | undefined;
  let historyRead: AbortController | undefined;
  let cleanup = Promise.resolve();

  function stopLinks() {
    linking?.abort();
    linking = undefined;
  }

  function unlink() {
    stopLinks();
    if (view.phase === "connected" && view.recording?.links)
      update({ ...view, recording: { ...view.recording, links: undefined } });
  }

  function freezeLinks() {
    stopLinks();
    if (view.phase !== "connected" || !view.recording?.links) return;
    const { links } = view.recording;
    update({
      ...view,
      recording: {
        ...view.recording,
        links: {
          ...links,
          status: "stopped",
          pending: 0,
          limited: links.limited || links.pending > 0,
        },
      },
    });
  }

  function link(includeActions = false) {
    if (
      !client?.scope.requestLinks ||
      view.phase !== "connected" ||
      view.recording?.status !== "live" ||
      linking
    )
      return;
    const connection = client;
    linking = new AbortController();
    const { signal } = linking;
    update({
      ...view,
      recording: {
        ...view.recording,
        links: {
          status: "starting",
          limited: false,
          pending: 0,
          outcomes: new Map(),
          thisTab: false,
        },
      },
    });
    cleanup = cleanup
      .then(async () => {
        if (signal.aborted) return;
        await linkRequests(connection, signal, includeActions, (state) => {
          if (signal.aborted || view.phase !== "connected" || !view.recording?.links) return;
          if (state.status !== "active") stopLinks();
          update({
            ...view,
            recording: { ...view.recording, links: { ...view.recording.links, ...state } },
          });
        });
      })
      .catch(() => {
        if (!signal.aborted) reset("Cannot verify request links. Review the connection again.");
      });
  }

  function stop() {
    stopLinks();
    capture?.abort();
    capture = undefined;
    clearTimeout(expiry);
  }

  function update(next: View) {
    if (next.phase === "connected" && next.history) {
      const { taskId } = next.history;
      if (
        !next.snapshot?.tasks.some((task) => task.id === taskId) ||
        next.recording?.status === "exporting"
      )
        next = { ...next, history: undefined };
    }
    if (next.phase !== "connected" || !next.history) {
      historyRead?.abort();
      historyRead = undefined;
    }
    view = next;
    render?.(view);
  }

  function clearHistory(taskId: string) {
    if (view.phase === "connected" && view.history?.taskId === taskId)
      update({ ...view, history: undefined });
  }

  async function readHistory(taskId: string, kind: HistoryKind) {
    if (
      !client ||
      view.phase !== "connected" ||
      view.recording?.status === "exporting" ||
      !view.snapshot?.tasks.some((task) => task.id === taskId)
    )
      return;
    const { tabOrigin } = view;
    historyRead?.abort();
    historyRead = new AbortController();
    const { signal } = historyRead;
    update({ ...view, history: { taskId, kind } });
    try {
      if ((await origin()) !== tabOrigin) throw new Error();
      signal.throwIfAborted();
      const result = await client.readHistory(taskId, kind, signal);
      if ((await origin()) !== tabOrigin) throw new Error();
      signal.throwIfAborted();
      if (client.remaining() <= 0) throw new Error();
      update({ ...view, history: { taskId, kind, result } });
    } catch {
      if (!signal.aborted) reset("Cannot verify task history. Review the connection again.");
    }
  }

  function reset(message?: string) {
    controller?.abort();
    stop();
    void client?.disconnect(key).catch(() => {});
    client = undefined;
    controller = undefined;
    key = undefined;
    update({ phase: "idle", message });
  }

  async function review(address: string) {
    if (view.phase !== "idle") return;
    controller = new AbortController();
    const { signal } = controller;
    update({ phase: "checking" });
    try {
      const base = endpoint(address);
      if (!(await chrome.permissions.request({ origins: [hostAccess] }))) throw new Error();
      const selected = await inspect(base, await origin(), location.origin, signal);
      signal.throwIfAborted();
      client = selected;
      update({ phase: "review", base, scope: selected.scope, tabOrigin: selected.tabOrigin });
    } catch {
      if (!signal.aborted)
        reset(
          "Cannot verify the server. Check the address, certificate, site access, and allowed origins.",
        );
    }
  }

  async function connect() {
    if (!client || !controller || view.phase !== "review") return;
    const { signal } = controller;
    const { base, tabOrigin, scope } = view;
    update({ phase: "pairing", base, scope, tabOrigin });
    try {
      const pair = await getKey();
      signal.throwIfAborted();
      if ((await origin()) !== tabOrigin) throw new Error();
      signal.throwIfAborted();
      await client.connect(pair, (code) =>
        update({ phase: "pairing", base, scope, tabOrigin, code }),
      );
      signal.throwIfAborted();
      key = pair;
      update({ phase: "connected", base, scope, tabOrigin });
    } catch {
      if (!signal.aborted) reset("Pairing failed or expired. Check the server and try again.");
    }
  }

  async function read() {
    if (!client || !controller || !key || view.phase !== "connected" || view.recording) return;
    const { signal } = controller;
    const { base, scope, tabOrigin } = view;
    clearTimeout(expiry);
    update({ phase: "reading", base, scope, tabOrigin });
    try {
      if ((await origin()) !== tabOrigin) throw new Error();
      signal.throwIfAborted();
      const { result } = await client.snapshot(key);
      if ((await origin()) !== tabOrigin) throw new Error();
      signal.throwIfAborted();
      const duration = client.remaining();
      if (duration <= 0) throw new Error();
      expiry = setTimeout(() => update({ phase: "connected", base, scope, tabOrigin }), duration);
      update({ phase: "connected", base, scope, tabOrigin, snapshot: result });
    } catch {
      if (!signal.aborted) reset("Access ended. Check the server and review the connection again.");
    }
  }

  function clear() {
    if (view.phase !== "connected") return;
    stop();
    const { base, scope, tabOrigin } = view;
    update({ phase: "connected", base, scope, tabOrigin });
  }

  function start() {
    if (!client || !key || view.phase !== "connected") return;
    const previous = view.recording;
    if (previous && previous.status !== "paused") return;
    if (previous && client.remaining() <= 0) return clear();
    stop();
    capture = new AbortController();
    const { signal } = capture;
    const gaps = previous ? previous.gaps + 1 : 0;
    const recording: Recording = {
      status: "starting",
      gaps,
      limited: false,
      preserve: previous?.preserve ?? false,
      links: previous?.links,
    };
    update({ ...view, snapshot: undefined, recording });
    void record(
      client,
      key,
      origin,
      signal,
      (state, snapshot) => {
        if (signal.aborted || view.phase !== "connected" || !view.recording) return;
        if (state.status !== "live") freezeLinks();
        update({ ...view, snapshot, recording: { ...view.recording, ...state } });
      },
      gaps,
    ).catch(() => {
      if (!signal.aborted)
        reset("Recording stopped. Check access and review the connection again.");
    });
  }

  function pause() {
    if (!client || view.phase !== "connected" || view.recording?.status !== "live") return;
    stop();
    const duration = client.remaining();
    if (duration <= 0) return clear();
    expiry = setTimeout(clear, duration);
    freezeLinks();
    update({ ...view, recording: { ...view.recording, status: "paused" } });
  }

  async function exportRows(filter: string, save: (json: string) => void) {
    if (
      !client ||
      !key ||
      view.phase !== "connected" ||
      !view.snapshot ||
      view.recording?.status !== "paused"
    )
      return;
    if (client.remaining() <= 0) return clear();
    const { snapshot, tabOrigin, recording } = view;
    capture = new AbortController();
    const { signal } = capture;
    update({ ...view, recording: { ...recording, status: "exporting" } });
    try {
      if ((await origin()) !== tabOrigin) throw new Error();
      signal.throwIfAborted();
      await client.snapshot(key, signal);
      if ((await origin()) !== tabOrigin) throw new Error();
      signal.throwIfAborted();
      if (client.remaining() <= 0) throw new Error();
      const { rows: tasks } = filtered(snapshot, filter, recording.links);
      if (tasks.length)
        save(
          JSON.stringify(
            {
              coverage: "sampled",
              gaps: recording.gaps,
              limited: recording.limited,
              tasks,
              ...(recording.links?.thisTab
                ? { requestLinks: { scope: "this-tab", coverage: "partial" } }
                : {}),
            },
            null,
            2,
          ),
        );
      if (!signal.aborted) update({ ...view, recording: { ...view.recording, status: "paused" } });
    } catch {
      if (!signal.aborted) reset("Cannot verify access for export. Review the connection again.");
    }
  }

  return {
    review,
    connect,
    read,
    readHistory,
    clearHistory,
    start,
    link,
    unlink,
    thisTab(value: boolean) {
      if (
        view.phase !== "connected" ||
        !view.recording?.links ||
        view.recording.status === "exporting" ||
        view.recording.links.thisTab === value
      )
        return;
      update({
        ...view,
        recording: {
          ...view.recording,
          links: { ...view.recording.links, thisTab: value, actionFilter: undefined },
        },
      });
    },
    filterAction(label: string) {
      if (
        view.phase !== "connected" ||
        !view.snapshot ||
        !view.recording?.links?.thisTab ||
        !view.recording.links.actions ||
        view.recording.status === "exporting"
      )
        return;
      const { links } = view.recording;
      if (label && !actionGroups(view.snapshot.tasks, links).has(label)) return;
      update({
        ...view,
        recording: {
          ...view.recording,
          links: { ...links, actionFilter: label || undefined },
        },
      });
    },
    pause,
    clear,
    exportRows,
    preserve(value: boolean) {
      if (view.phase === "connected" && view.recording)
        update({ ...view, recording: { ...view.recording, preserve: value } });
    },
    disconnect: () => reset(),
    navigate: (address: string) => {
      if (view.phase === "connected" && URL.canParse(address)) {
        const url = new URL(address);
        if (["http:", "https:"].includes(url.protocol) && url.origin === view.tabOrigin) {
          if (!view.recording?.preserve || view.recording.status === "exporting") clear();
          else {
            if (view.history) clearHistory(view.history.taskId);
            stopLinks();
            update({
              ...view,
              navigation: (view.navigation ?? 0) + 1,
              recording: { ...view.recording, links: undefined },
            });
          }
          return;
        }
      }
      if (controller) reset("The tab navigated. Review the connection again.");
    },
    attach(listener: (state: View) => void) {
      render = listener;
      listener(view);
    },
  };
}

export type Panel = ReturnType<typeof createController>;
export type PanelView = View;
