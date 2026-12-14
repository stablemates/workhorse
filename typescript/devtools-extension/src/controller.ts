import { endpoint, hostAccess, inspect, type Scope, type Snapshot } from "./protocol.js";
import { installation } from "./installation.js";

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
    };

export function createController(origin: () => Promise<string>, getKey = installation) {
  let view: View = { phase: "idle" };
  let render: ((view: View) => void) | undefined;
  let controller: AbortController | undefined;
  let client: Awaited<ReturnType<typeof inspect>> | undefined;
  let key: CryptoKeyPair | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  function update(next: View) {
    view = next;
    render?.(view);
  }

  function reset(message?: string) {
    controller?.abort();
    clearTimeout(expiry);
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
    if (!client || !controller || !key || view.phase !== "connected") return;
    const { signal } = controller;
    const { base, scope, tabOrigin } = view;
    clearTimeout(expiry);
    update({ phase: "reading", base, scope, tabOrigin });
    try {
      if ((await origin()) !== tabOrigin) throw new Error();
      signal.throwIfAborted();
      const { result, expiresAt } = await client.snapshot(key);
      if ((await origin()) !== tabOrigin) throw new Error();
      signal.throwIfAborted();
      const duration = Math.min(300_000, expiresAt - Date.now());
      if (duration <= 0) throw new Error();
      expiry = setTimeout(() => update({ phase: "connected", base, scope, tabOrigin }), duration);
      update({ phase: "connected", base, scope, tabOrigin, snapshot: result });
    } catch {
      if (!signal.aborted) reset("Access ended. Check the server and review the connection again.");
    }
  }

  return {
    review,
    connect,
    read,
    disconnect: () => reset(),
    navigate: (address: string) => {
      if (view.phase === "connected" && URL.canParse(address)) {
        const url = new URL(address);
        if (["http:", "https:"].includes(url.protocol) && url.origin === view.tabOrigin) {
          clearTimeout(expiry);
          const { base, scope, tabOrigin } = view;
          update({ phase: "connected", base, scope, tabOrigin });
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
