import { z } from "zod";
import type { inspect } from "./protocol.js";

type Client = Awaited<ReturnType<typeof inspect>>;
type Evidence = ReturnType<Client["evidence"]>;
type Matches = Awaited<ReturnType<Evidence["links"]>>[number]["matches"];
const capacity = z.strictObject({
  capacity: z.int().min(0).max(4),
  limited: z.boolean(),
  consumed: z.array(z.uuidv4()).max(4),
});
const actionSchema = z.strictObject({
  type: z.enum(["click", "submit", "keydown"]),
  action: z.int().positive(),
  request: z.int().min(1).max(8),
});
type Action = z.infer<typeof actionSchema>;
const withActions = capacity
  .extend({
    capture: z.uuidv4(),
    actions: z.array(actionSchema.nullable()).max(4),
  })
  .refine((batch) => batch.consumed.length === batch.actions.length);
const reply = z.union([withActions, capacity]);

export interface Links {
  status: "starting" | "active" | "missing" | "stopped";
  limited: boolean;
  pending: number;
  outcomes: Map<string, Set<string>>;
  actions?: Map<string, { action?: Action; outcome: string }[]>;
  thisTab: boolean;
  actionFilter?: string;
}

export function actionLabel(action?: Action) {
  return action ? `${action.type} ${action.action}` : "Unknown action";
}

function exchange(origin: string, documentId?: string, ids?: string[] | null, capture?: string) {
  const args = documentId
    ? JSON.stringify(capture ? [documentId, ids, capture] : [documentId, ids])
    : "[]";
  const expression = `window.location.origin === ${JSON.stringify(origin)} && (window.workhorseRequestLinksV1?.(...${args}) ?? null)`;
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error()), 2000);
    chrome.devtools.inspectedWindow.eval(expression, (value, error) => {
      clearTimeout(timer);
      if (error) reject(new Error());
      else resolve(value);
    });
  });
}

export async function linkRequests(
  client: Client,
  signal: AbortSignal,
  includeActions: boolean,
  publish: (state: Omit<Links, "thisTab" | "actionFilter">) => void,
) {
  const origin = client.tabOrigin;
  const installed = z.uuidv4().safeParse(await exchange(origin).catch(() => null));
  signal.throwIfAborted();
  if (!installed.success) {
    publish({ status: "missing", limited: false, pending: 0, outcomes: new Map() });
    return;
  }
  const documentId = installed.data;
  const capture = includeActions ? crypto.randomUUID() : undefined;
  const evidence = client.evidence();
  const issued = new Map<string, number>();
  const pending = new Map<string, Action | undefined>();
  const reported = new Map<string, { matches: Matches; action?: Action }>();
  const seen = new Set<string>();
  let limited = false;
  let nextIssue = 0;
  let timer: ReturnType<typeof setTimeout>;

  function update(status: "active" | "stopped" = "active") {
    const outcomes = new Map<string, Set<string>>();
    const actions: Links["actions"] = capture ? new Map() : undefined;
    for (const { matches, action } of reported.values()) {
      for (const { taskId, outcome } of matches) {
        const labels = outcomes.get(taskId) ?? new Set<string>();
        labels.add(outcome);
        outcomes.set(taskId, labels);
        if (actions) {
          const entries = actions.get(taskId) ?? [];
          entries.push({ action, outcome });
          actions.set(taskId, entries);
        }
      }
    }
    publish({ status, limited, pending: pending.size, outcomes, actions });
  }

  function consume(id: string, action?: Action) {
    if (!issued.has(id) || seen.has(id) || performance.now() >= issued.get(id)!) {
      pending.delete(id);
      reported.delete(id);
      limited = true;
    } else {
      pending.set(id, action);
      seen.add(id);
    }
  }

  async function tick() {
    signal.throwIfAborted();
    for (const [id, deadline] of issued) {
      if (performance.now() < deadline) continue;
      issued.delete(id);
      seen.delete(id);
      if (pending.delete(id)) limited = true;
    }
    const offer = async (ids: string[]) => {
      signal.throwIfAborted();
      if (client.remaining() <= 0) throw new Error();
      const response = await exchange(origin, documentId, ids, capture).catch(() => null);
      signal.throwIfAborted();
      const parsed = reply.safeParse(response);
      if (!parsed.success || ("capture" in parsed.data && parsed.data.capture !== capture)) {
        limited = true;
        pending.clear();
        update("stopped");
        return 0;
      }
      const result = parsed.data;
      const associations = "actions" in result ? result.actions : undefined;
      if (capture && !associations) limited = true;
      result.consumed.forEach((id, index) => consume(id, associations?.[index] ?? undefined));
      limited ||= result.limited;
      return result.capacity;
    };
    const needed = await offer([]);
    signal.throwIfAborted();
    const fresh: string[] = [];
    if (performance.now() >= nextIssue && client.remaining() > 65_000) {
      for (let index = 0; index < needed; index++) {
        signal.throwIfAborted();
        if (issued.size >= 48) {
          limited = true;
          break;
        }
        const until = performance.now() + 60_000;
        const id = await evidence.issue(signal);
        if (!id) {
          limited = true;
          nextIssue = performance.now() + 5000;
          break;
        }
        if (issued.has(id) || reported.has(id)) throw new Error();
        issued.set(id, until);
        fresh.push(id);
      }
    }
    if (
      fresh.length &&
      client.remaining() > 65_000 &&
      issued.get(fresh[0]!)! - performance.now() > 45_000
    )
      await offer(fresh);
    else if (needed) limited = true;
    signal.throwIfAborted();
    const ids = [...pending.keys()].slice(0, 8);
    if (ids.length) {
      const results = await evidence.links(ids, signal);
      signal.throwIfAborted();
      for (const { requestId, state, matches } of results) {
        const action = pending.get(requestId);
        if (!pending.delete(requestId)) continue;
        if (state === "pending") pending.set(requestId, action);
        else {
          if (state !== "reported") limited = true;
          if (matches.length)
            reported.set(requestId, { matches, action: state === "reported" ? action : undefined });
          if (reported.size > 64) {
            reported.delete(reported.keys().next().value!);
            limited = true;
          }
        }
      }
    }
    signal.throwIfAborted();
    if (client.remaining() <= 0) throw new Error();
    update();
  }

  try {
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      async function run() {
        try {
          await tick();
          if (!signal.aborted) timer = setTimeout(run, 1000);
        } catch (error) {
          reject(error);
        }
      }
      void run();
    });
  } finally {
    clearTimeout(timer!);
    await Promise.allSettled([exchange(origin, documentId, null), evidence.forget()]);
  }
}
