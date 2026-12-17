import { z } from "zod";
import { actionLabel, type Links } from "./links.js";
import { task, type inspect, type Snapshot } from "./protocol.js";

type Client = Awaited<ReturnType<typeof inspect>>;
type Task = Snapshot["tasks"][number];
type Position = { epoch: string; sequence: number };
export interface Recording {
  status: "starting" | "live" | "reconnecting" | "paused" | "exporting";
  gaps: number;
  limited: boolean;
  preserve: boolean;
  links?: Links;
}

const start = { epoch: z.uuid(), sequence: z.literal(0) };
const position = { epoch: z.uuid(), sequence: z.int().nonnegative() };
const frame = z.discriminatedUnion("kind", [
  z.strictObject({
    ...position,
    kind: z.literal("ready"),
    mode: z.enum(["snapshot", "resume"]),
    intervalMs: z.literal(1000),
    coverage: z.literal("sampled"),
  }),
  z.strictObject({ ...start, kind: z.literal("gap"), reason: z.enum(["unavailable", "window"]) }),
  z.strictObject({ ...start, kind: z.literal("snapshot"), tasks: z.array(task).max(200) }),
  z.strictObject({ ...position, kind: z.literal("upsert"), task }),
  z.strictObject({ ...position, kind: z.literal("remove"), id: z.uuid() }),
]);

class Retry extends Error {}

function decode(bytes: Uint8Array) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text === ": heartbeat") return null;
  const [event, data, extra] = text.split("\n");
  if (extra !== undefined || !data?.startsWith("data: ")) throw new Error();
  const value = frame.parse(JSON.parse(data.slice(6)));
  if (event !== `event: ${value.kind}`) throw new Error();
  return value;
}

async function* messages(response: Response) {
  if (
    response.status !== 200 ||
    response.headers.get("content-type") !== "text/event-stream" ||
    !response.body
  ) {
    await response.body?.cancel();
    if (response.status === 409) throw new Retry();
    throw new Error();
  }
  const reader = response.body.getReader();
  const buffer = new Uint8Array(2 * 1024 * 1024);
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read().catch(() => {
        throw new Retry();
      });
      if (chunk.done) throw new Retry();
      for (const byte of chunk.value) {
        if (size === buffer.length) throw new Error();
        buffer[size++] = byte;
        if (byte === 10 && buffer[size - 2] === 10) {
          yield decode(buffer.subarray(0, size - 2));
          size = 0;
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function delay(signal: AbortSignal, ms: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function record(
  client: Client,
  key: CryptoKeyPair,
  origin: () => Promise<string>,
  signal: AbortSignal,
  publish: (state: Pick<Recording, "status" | "gaps" | "limited">, snapshot?: Snapshot) => void,
  gaps: number,
) {
  const rows = new Map<string, Task>();
  let cursor: Position | undefined;
  let limited = false;
  let failures = 0;
  function put(row: Task) {
    if (!client.scope.queues.includes(row.queue)) throw new Error();
    rows.delete(row.id);
    rows.set(row.id, row);
    if (rows.size > 1000) {
      rows.delete(rows.keys().next().value!);
      limited = true;
    }
  }

  while (!signal.aborted) {
    const attempt = new AbortController();
    const request = AbortSignal.any([signal, attempt.signal]);
    let idle: ReturnType<typeof setTimeout>;
    let renewal: ReturnType<typeof setTimeout> | undefined;
    let paint: ReturnType<typeof setTimeout> | undefined;
    function watchdog() {
      clearTimeout(idle);
      idle = setTimeout(() => attempt.abort(), 15_000);
    }
    function changed() {
      paint ??= setTimeout(() => {
        paint = undefined;
        if (request.aborted || client.remaining() <= 0) return;
        const tasks = [...rows.values()].toReversed();
        publish({ status: "live", gaps, limited }, { tasks, next: null });
      }, 50);
    }
    watchdog();
    try {
      if ((await origin()) !== client.tabOrigin) throw new Error();
      request.throwIfAborted();
      const response = await client.events(key, request, cursor).catch((error) => {
        if (error instanceof TypeError) throw new Retry();
        throw error;
      });
      if ((await origin()) !== client.tabOrigin) throw new Error();
      request.throwIfAborted();
      renewal = setTimeout(() => attempt.abort(), Math.max(0, client.remaining() - 15_000));
      let phase: "ready" | "gap" | "snapshot" | "live" = "ready";
      let epoch: string | undefined;
      for await (const message of messages(response)) {
        request.throwIfAborted();
        if (client.remaining() <= 0) throw new Retry();
        watchdog();
        if (!message) {
          if (phase !== "live") throw new Error();
          failures = 0;
          continue;
        }
        if (message.kind === "ready") {
          if (phase !== "ready") throw new Error();
          epoch = message.epoch;
          if (message.mode === "resume") {
            if (cursor?.epoch !== epoch || cursor.sequence !== message.sequence) throw new Error();
            phase = "live";
            changed();
          } else {
            if (message.sequence !== 0) throw new Error();
            phase = cursor ? "gap" : "snapshot";
          }
        } else if (message.kind === "gap") {
          if (phase !== "gap" && phase !== "live") throw new Error();
          epoch = message.epoch;
          phase = "snapshot";
          gaps++;
          cursor = undefined;
          rows.clear();
          limited = false;
          clearTimeout(paint);
          paint = undefined;
          publish({ status: "reconnecting", gaps, limited });
        } else if (message.kind === "snapshot") {
          if (phase !== "snapshot" || message.epoch !== epoch) throw new Error();
          rows.clear();
          for (const row of message.tasks.toReversed()) put(row);
          cursor = { epoch, sequence: 0 };
          phase = "live";
          changed();
        } else {
          if (phase !== "live" || !cursor || message.epoch !== cursor.epoch) throw new Error();
          if (message.sequence <= cursor.sequence) continue;
          if (message.sequence !== cursor.sequence + 1) throw new Retry();
          if (message.kind === "remove") rows.delete(message.id);
          else put(message.task);
          cursor.sequence = message.sequence;
          failures = 0;
          changed();
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (!attempt.signal.aborted && !(error instanceof Retry)) throw error;
      if (++failures > 3) throw error;
    } finally {
      clearTimeout(idle!);
      clearTimeout(renewal);
      clearTimeout(paint);
      attempt.abort();
    }
    publish({ status: "reconnecting", gaps, limited });
    await delay(signal, 250 * 2 ** (failures - 1));
  }
}

export function actionGroups(tasks: Task[], links: Links) {
  const groups = new Map<string, { order: number; ids: Set<string> }>();
  for (const { id } of tasks) {
    if (!links.outcomes.has(id)) continue;
    for (const { action } of links.actions?.get(id) ?? []) {
      const label = actionLabel(action);
      const group = groups.get(label) ?? {
        order: action?.action ?? Infinity,
        ids: new Set<string>(),
      };
      group.ids.add(id);
      groups.set(label, group);
    }
  }
  return groups;
}

export function filtered(snapshot: Snapshot, filter: string, links?: Links) {
  const linked = links ? snapshot.tasks.filter(({ id }) => links.outcomes.has(id)) : [];
  const groups = links?.thisTab && links.actions ? actionGroups(linked, links) : undefined;
  const selected = links?.thisTab && links.actionFilter;
  const ids = selected ? groups?.get(selected)?.ids : undefined;
  const source = selected
    ? linked.filter(({ id }) => ids?.has(id))
    : links?.thisTab
      ? linked
      : snapshot.tasks;
  const query = filter.trim().toLowerCase();
  const rows = source.filter((row) =>
    [row.type, row.queue, row.id, row.state].some((value) => value.toLowerCase().includes(query)),
  );
  return { rows, total: source.length, linked: linked.length, groups };
}
