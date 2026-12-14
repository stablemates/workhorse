import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { remaining, type Deadline } from "./deadline.js";
import type { inspectionReader, TaskMetadata } from "./inspector.js";
import { createMonitor, type Change, type Observation } from "./monitor.js";

const cursor = z.strictObject({ epoch: z.uuid(), sequence: z.int().nonnegative() });
type Position = z.infer<typeof cursor>;
export const streamRequest = z.strictObject({ tabOrigin: z.string(), resume: cursor.optional() });
type RecordEntry = { at: number; sequence: number; change: Change };
type Frame =
  | (Position & Change)
  | (Position &
      (
        | { kind: "ready"; mode: "snapshot" | "resume"; intervalMs: number; coverage: "sampled" }
        | { kind: "gap"; reason: "unavailable" | "window" }
        | { kind: "heartbeat" }
        | { kind: "snapshot"; tasks: TaskMetadata[] }
      ));
interface Sink {
  send: (frame: Frame) => boolean;
  close: () => void;
}
interface Feed {
  epoch: string;
  sequence: number;
  history: RecordEntry[];
  deadline: Deadline;
  timeout: NodeJS.Timeout;
  sink?: Sink;
  opening?: { resume?: Position };
}

const intervalMs = 1000;
const retentionMs = 60_000;

function publish(feed: Feed, observation: Observation) {
  const { tasks, changes, gap } = observation;
  const { sink, opening } = feed;
  const now = performance.now();
  if (!gap) {
    for (const change of changes) feed.history.push({ at: now, sequence: ++feed.sequence, change });
    feed.history = feed.history.slice(-1000).filter((entry) => entry.at > now - retentionMs);
  }
  if (!sink) return !gap;
  const resume = opening?.resume;
  const canResume =
    resume &&
    !gap &&
    resume.epoch === feed.epoch &&
    resume.sequence <= feed.sequence - changes.length &&
    resume.sequence >= feed.sequence - feed.history.length;
  if (gap || (opening && !canResume)) {
    feed.history = [];
    feed.epoch = randomUUID();
    feed.sequence = 0;
  }
  const epoch = feed.epoch;
  feed.opening = undefined;
  if (
    opening &&
    !sink.send({
      kind: "ready",
      mode: canResume ? "resume" : "snapshot",
      epoch,
      sequence: canResume ? resume.sequence : 0,
      intervalMs,
      coverage: "sampled",
    })
  )
    return false;
  if (gap || (opening && !canResume)) {
    if (
      (resume || !opening) &&
      !sink.send({ kind: "gap", epoch, sequence: 0, reason: gap ? "window" : "unavailable" })
    )
      return false;
    return sink.send({ kind: "snapshot", epoch, sequence: 0, tasks });
  }
  const since = resume?.sequence ?? feed.sequence - changes.length;
  if (!opening && !changes.length)
    return sink.send({ kind: "heartbeat", epoch, sequence: feed.sequence });
  for (const entry of feed.history) {
    if (
      entry.sequence > since &&
      (!remaining(feed.deadline) ||
        !sink.send({ epoch, sequence: entry.sequence, ...entry.change }))
    )
      return false;
  }
  return true;
}

export function createStreams(
  sample: ReturnType<typeof inspectionReader>["sample"],
  failed: () => void,
) {
  const feeds = new Map<string, Feed>();
  let monitor: ReturnType<typeof createMonitor> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  function stopIfIdle() {
    for (const feed of feeds.values()) if (feed.sink) return;
    clearTimeout(timer);
    monitor = undefined;
    for (const feed of feeds.values()) clearTimeout(feed.timeout);
    feeds.clear();
  }

  function end(id: string) {
    const feed = feeds.get(id);
    if (!feed) return;
    feeds.delete(id);
    clearTimeout(feed.timeout);
    feed.sink?.close();
    stopIfIdle();
  }

  async function poll() {
    if (!monitor || running) return;
    running = true;
    const current = monitor;
    try {
      const observation = await current();
      if (current !== monitor) return;
      for (const [id, feed] of feeds) {
        if (!remaining(feed.deadline) || !publish(feed, observation)) end(id);
      }
    } catch {
      failed();
    } finally {
      running = false;
      if (monitor) timer = setTimeout(poll, current === monitor ? intervalMs : 0);
    }
  }

  function subscribe(id: string, deadline: Deadline | undefined, sink: Sink, resume?: Position) {
    const previous = feeds.get(id);
    if (previous?.sink || !deadline || !remaining(deadline)) return null;
    clearTimeout(previous?.timeout);
    const feed: Feed = {
      epoch: previous?.epoch ?? randomUUID(),
      sequence: previous?.sequence ?? 0,
      history: previous?.history ?? [],
      deadline,
      sink,
      opening: { resume },
      timeout: setTimeout(() => end(id), remaining(deadline)),
    };
    feeds.set(id, feed);
    if (!monitor) {
      monitor = createMonitor(sample);
      void poll();
    }
    return () => {
      if (feeds.get(id) !== feed || !feed.sink) return;
      feed.sink = undefined;
      feed.opening = undefined;
      clearTimeout(feed.timeout);
      feed.timeout = setTimeout(() => end(id), Math.min(retentionMs, remaining(deadline)));
      stopIfIdle();
    };
  }

  return { subscribe, end };
}

export function eventSink(response: ServerResponse): Sink {
  return {
    send(frame) {
      const data =
        frame.kind === "heartbeat"
          ? ": heartbeat\n\n"
          : `event: ${frame.kind}\ndata: ${JSON.stringify(frame)}\n\n`;
      if (response.destroyed || response.writableLength + Buffer.byteLength(data) > 2 * 1024 * 1024)
        return false;
      response.write(data);
      return true;
    },
    close: () => response.destroy(),
  };
}
