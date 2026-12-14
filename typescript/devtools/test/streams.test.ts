import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deadlineAfter } from "../src/deadline.js";
import type { TaskMetadata } from "../src/index.js";
import { createMonitor } from "../src/monitor.js";
import { createStreams } from "../src/streams.js";

type Sink = Parameters<ReturnType<typeof createStreams>["subscribe"]>[2];
type Sample = Parameters<typeof createStreams>[0];

function task(): TaskMetadata {
  return {
    id: randomUUID(),
    queue: "orders",
    type: "order",
    state: "ready",
    attempt: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    finishedAt: null,
    queueTier: "full",
    recordAttempts: false,
    recordClaims: false,
  };
}

function consumer() {
  const frames: Parameters<Sink["send"]>[0][] = [];
  const sink = {
    send: vi.fn<Sink["send"]>((frame) => {
      frames.push(frame);
      return true;
    }),
    close: vi.fn<Sink["close"]>(),
  };
  const position = () => {
    const { epoch, sequence } = frames.at(-1)!;
    return { epoch, sequence };
  };
  return { sink, frames, position, kinds: () => frames.map((frame) => frame.kind) };
}

function setup() {
  const tasks = [task()];
  const sample = vi.fn<Sample>(async (_after, watched) => ({
    head: { tasks: tasks.slice(0, 200), next: null },
    older: null,
    revisited: tasks.filter((row) => watched.includes(row.id)),
  }));
  const failed = vi.fn<() => void>();
  const streams = createStreams(sample, failed);
  const expires = deadlineAfter(300_000);
  return { ...streams, sample, failed, tasks, expires };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("DevTools change streams", () => {
  it("shares one poll and stops immediately after the last subscriber leaves", async () => {
    const { subscribe, sample, expires, tasks } = setup();
    expect(sample).not.toHaveBeenCalled();
    const first = consumer();
    const second = consumer();
    const leave = subscribe("first", expires, first.sink)!;
    expect(subscribe("first", expires, second.sink)).toBeNull();
    const stop = subscribe("second", expires, second.sink)!;
    await vi.advanceTimersByTimeAsync(0);
    expect(first.kinds()).toEqual(["ready", "snapshot"]);
    expect(second.frames[1]).toMatchObject({ sequence: 0, tasks });
    expect(second.position().epoch).not.toBe(first.position().epoch);
    leave();
    await vi.advanceTimersByTimeAsync(1000);
    expect(second.kinds()).toEqual(["ready", "snapshot", "heartbeat"]);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sample).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("replays only the contiguous suffix while another subscriber keeps monitoring", async () => {
    const { subscribe, tasks, expires } = setup();
    const first = consumer();
    const leave = subscribe("first", expires, first.sink)!;
    subscribe("second", expires, consumer().sink);
    await vi.advanceTimersByTimeAsync(0);
    tasks[0] = { ...tasks[0]!, state: "running" };
    await vi.advanceTimersByTimeAsync(1000);
    const position = first.position();
    expect(position.sequence).toBe(1);
    leave();
    const id = tasks[0]!.id;
    tasks[0] = { ...tasks[0]!, state: "succeeded" };
    await vi.advanceTimersByTimeAsync(1000);
    tasks.pop();
    const next = consumer();
    subscribe("first", expires, next.sink, position);
    await vi.advanceTimersByTimeAsync(1000);
    expect(next.frames).toMatchObject([
      { ...position, kind: "ready", mode: "resume" },
      { epoch: position.epoch, sequence: 2, kind: "upsert", task: { id, state: "succeeded" } },
      { epoch: position.epoch, sequence: 3, kind: "remove", id },
    ]);
  });

  it("keeps replay contiguous when the wall clock moves backward and then forward", async () => {
    const { subscribe, tasks, expires } = setup();
    const first = consumer();
    const leave = subscribe("first", expires, first.sink)!;
    subscribe("second", expires, consumer().sink);
    await vi.advanceTimersByTimeAsync(0);
    async function change(attempt: number) {
      tasks[0] = { ...tasks[0]!, attempt };
      await vi.advanceTimersByTimeAsync(1000);
    }
    await change(1);
    const position = first.position();
    leave();
    await change(2);
    vi.setSystemTime(Date.now() - 30_000);
    await change(3);
    vi.setSystemTime(Date.now() + 62_000);
    await change(4);
    const next = consumer();
    subscribe("first", expires, next.sink, position);
    await vi.advanceTimersByTimeAsync(1000);
    expect(next.frames[0]).toMatchObject({ ...position, kind: "ready", mode: "resume" });
    expect(next.frames.map((frame) => frame.sequence)).toEqual([1, 2, 3, 4]);
  });

  it.each(["idle", "foreign", "future", "expired", "overflow", "revoked"])(
    "replaces a %s cursor with a gap and snapshot",
    async (reason) => {
      const { subscribe, end, tasks, expires } = setup();
      const first = consumer();
      const leave = subscribe("first", expires, first.sink)!;
      const other = consumer();
      if (reason !== "idle") subscribe("second", expires, other.sink);
      await vi.advanceTimersByTimeAsync(0);
      const resume = reason === "foreign" ? other.position() : first.position();
      if (reason === "future") {
        resume.sequence++;
        tasks.push(task());
      }
      leave();
      if (reason === "revoked") end("first");
      if (reason === "expired") await vi.advanceTimersByTimeAsync(60_000);
      if (reason === "overflow") {
        tasks.push(...Array.from({ length: 199 }, task));
        for (let attempt = 1; attempt <= 6; attempt++) {
          tasks.forEach((row, index) => {
            tasks[index] = { ...row, attempt };
          });
          await vi.advanceTimersByTimeAsync(1000);
        }
      }
      const next = consumer();
      subscribe("first", expires, next.sink, resume);
      await vi.advanceTimersByTimeAsync(1000);
      expect(next.kinds().slice(0, 3)).toEqual(["ready", "gap", "snapshot"]);
      expect(next.position().epoch).not.toBe(resume.epoch);
      expect(next.position().sequence).toBe(0);
    },
  );

  it("keeps the original session limit on reconnect after a clock rollback", async () => {
    const { subscribe, sample, expires } = setup();
    const first = consumer();
    const leave = subscribe("first", expires, first.sink)!;
    await vi.advanceTimersByTimeAsync(0);
    leave();
    vi.advanceTimersByTime(299_000);
    vi.setSystemTime(Date.now() - 1_800_000);
    const next = consumer();
    subscribe("first", expires, next.sink, first.position());
    await vi.advanceTimersByTimeAsync(999);
    expect(next.sink.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(next.sink.close).toHaveBeenCalledOnce();
    expect(subscribe("first", expires, consumer().sink)).toBeNull();
    expect(sample).toHaveBeenCalledTimes(2);
  });

  it("closes a slow client without delaying other sessions and stops on expiry", async () => {
    const { subscribe, sample, expires, tasks } = setup();
    const slow = consumer();
    const live = consumer();
    subscribe("slow", expires, slow.sink);
    subscribe("live", deadlineAfter(1500), live.sink);
    await vi.advanceTimersByTimeAsync(0);
    slow.sink.send.mockReturnValue(false);
    tasks.push(task());
    await vi.advanceTimersByTimeAsync(1000);
    expect(slow.sink.close).toHaveBeenCalledOnce();
    expect(live.position().sequence).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(live.sink.close).toHaveBeenCalledOnce();
    expect(sample).toHaveBeenCalledTimes(2);
  });

  it("marks a window gap when the newest page no longer overlaps the previous poll", async () => {
    const { subscribe, sample, expires } = setup();
    const client = consumer();
    subscribe("first", expires, client.sink);
    await vi.advanceTimersByTimeAsync(1);
    const previous = client.position();
    const latest = task();
    const next = { id: latest.id, createdAt: latest.createdAt };
    sample.mockResolvedValueOnce({ head: { tasks: [latest], next }, older: null, revisited: [] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.frames.slice(2)).toMatchObject([
      { kind: "gap", reason: "window" },
      { kind: "snapshot", sequence: 0, tasks: [latest] },
    ]);
    expect(client.position().epoch).not.toBe(previous.epoch);
  });

  it("does not reuse an in-flight sample after the last client leaves", async () => {
    const { subscribe, sample, tasks, expires } = setup();
    let finish!: (result: Awaited<ReturnType<Sample>>) => void;
    sample.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = consumer();
    const leave = subscribe("first", expires, first.sink)!;
    leave();
    const next = consumer();
    subscribe("next", expires, next.sink);
    finish({ head: { tasks: [], next: null }, older: null, revisited: [] });
    await vi.advanceTimersByTimeAsync(1);
    expect(first.frames).toEqual([]);
    expect(next.frames[1]).toMatchObject({ tasks });
  });

  it("rotates four older pages and revisits only the newest 1,000 IDs in batches of 200", async () => {
    const rows = Array.from({ length: 1200 }, (_, index) => ({
      ...task(),
      createdAt: new Date(Date.now() - index).toISOString(),
    }));
    function page(start: number) {
      const tasks = rows.slice(start, start + 200);
      const { id, createdAt } = tasks.at(-1)!;
      return { tasks, next: start + 200 < rows.length ? { id, createdAt } : null };
    }
    const sample = vi.fn<Sample>(async (after, watched) => {
      const ids = new Set(watched);
      return {
        head: page(0),
        older: after ? page(rows.findIndex((row) => row.id === after.id) + 1) : null,
        revisited: rows.filter((row) => ids.has(row.id)),
      };
    });
    const poll = createMonitor(sample);
    for (let count = 0; count < 6; count++) await poll();
    expect(sample.mock.calls.map(([after]) => after)).toEqual([
      undefined,
      page(0).next,
      page(200).next,
      page(400).next,
      page(600).next,
      page(0).next,
    ]);
    const ids = () => rows.slice(0, 1000).map((row) => row.id);
    expect(sample.mock.calls.flatMap(([, watched]) => watched)).toEqual(ids());

    rows.unshift({ ...task(), createdAt: new Date(Date.now() + 1).toISOString() });
    await poll();
    for (const offset of [200, 400, 600, 800, 0]) {
      await poll();
      expect(sample.mock.lastCall![1]).toEqual(ids().slice(offset, offset + 200));
    }
  });

  it("revisits known IDs and never reports removal just because a task leaves a page", async () => {
    const { subscribe, sample, expires, tasks } = setup();
    const older = tasks[0]!;
    const next = { id: older.id, createdAt: older.createdAt };
    sample.mockResolvedValueOnce({ head: { tasks: [older], next }, older: null, revisited: [] });
    const client = consumer();
    subscribe("first", expires, client.sink);
    await vi.advanceTimersByTimeAsync(0);
    const recent = task();
    sample.mockResolvedValueOnce({
      head: { tasks: [recent], next: null },
      older: { tasks: [older], next: null },
      revisited: [older],
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sample).toHaveBeenLastCalledWith(next, [older.id]);
    expect(client.kinds()).toEqual(["ready", "snapshot", "upsert"]);
    expect(client.frames.at(-1)).toMatchObject({ task: recent });
  });
});
