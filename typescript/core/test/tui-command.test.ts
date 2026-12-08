import readline from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const poolEnd = vi.fn<() => Promise<void>>(async () => undefined);
const confirmEnvironment = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const targetDatabase = vi.fn<() => Promise<unknown>>();
const listTasks = vi.fn<() => Promise<unknown>>();
const queues = vi.fn<() => Promise<unknown>>();
const pauseQueue = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const resumeQueue = vi.fn<(...args: unknown[]) => Promise<unknown>>();

vi.mock("../src/cli/database-pool.js", () => ({
  openDatabasePool: () => ({ end: poolEnd }),
}));

vi.mock("../src/cli/admin-client.js", () => ({
  AdminSafetyError: class AdminSafetyError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "AdminSafetyError";
    }
  },
  WorkhorseAdminClient: class FakeWorkhorseAdminClient {
    confirmEnvironment = confirmEnvironment;
    targetDatabase = targetDatabase;
    listTasks = listTasks;
    queues = queues;
    pauseQueue = pauseQueue;
    resumeQueue = resumeQueue;
  },
}));

import { runTuiCommand } from "../src/cli/tui.js";

describe("runTuiCommand lifecycle", () => {
  const originalStdinIsTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const originalStdoutIsTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const originalSetRawMode = process.stdin.setRawMode;
  const writes: string[] = [];

  beforeEach(() => {
    poolEnd.mockClear();
    confirmEnvironment.mockReset();
    targetDatabase.mockReset();
    listTasks.mockReset();
    queues.mockReset();
    pauseQueue.mockReset();
    resumeQueue.mockReset();
    writes.length = 0;

    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    process.stdin.setRawMode = vi.fn<() => typeof process.stdin>(
      () => process.stdin,
    ) as typeof process.stdin.setRawMode;
    vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);
    vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
    vi.spyOn(readline, "emitKeypressEvents").mockImplementation(() => undefined);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalStdinIsTty) Object.defineProperty(process.stdin, "isTTY", originalStdinIsTty);
    if (originalStdoutIsTty) Object.defineProperty(process.stdout, "isTTY", originalStdoutIsTty);
    process.stdin.setRawMode = originalSetRawMode;
  });

  it("ends the created Pool when startup fails", async () => {
    confirmEnvironment.mockRejectedValueOnce(new Error("environment mismatch"));

    await expect(
      runTuiCommand({
        databaseUrl: "postgres://localhost/workhorse_test",
        environment: "wrong_db",
      }),
    ).rejects.toThrow("environment mismatch");

    expect(poolEnd).toHaveBeenCalledTimes(1);
  });

  it("detaches keypress, SIGINT, and SIGTERM listeners when closing", async () => {
    targetDatabase.mockResolvedValue({ database: "workhorse_test", host: "localhost", port: 5432 });
    queues.mockResolvedValue([]);

    const beforeKeypress = process.stdin.listenerCount("keypress");
    const beforeSigint = process.listenerCount("SIGINT");
    const beforeSigterm = process.listenerCount("SIGTERM");

    const running = runTuiCommand({ databaseUrl: "postgres://localhost/workhorse_test" });
    await vi.waitFor(() =>
      expect(process.stdin.listenerCount("keypress")).toBe(beforeKeypress + 1),
    );
    expect(process.listenerCount("SIGINT")).toBe(beforeSigint + 1);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm + 1);

    process.stdin.emit("keypress", "q", { name: "q" });
    await running;

    expect(process.stdin.listenerCount("keypress")).toBe(beforeKeypress);
    expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
    expect(poolEnd).toHaveBeenCalledTimes(1);
  });

  it("re-renders the completed action message even when a refresh is already active", async () => {
    confirmEnvironment.mockResolvedValue({ database: "workhorse_test" });
    targetDatabase.mockResolvedValue({ database: "workhorse_test", host: "localhost", port: 5432 });
    listTasks.mockResolvedValue({ items: [] });
    const queueRow = {
      queue: "default",
      paused: false,
      ready: 0,
      active: 0,
      scheduled: 0,
      blocked: 0,
      deadLetters: 0,
      oldestReadyAgeSeconds: null,
      tier: "full",
    };
    let resolveSlowRefresh!: () => void;
    let queueCalls = 0;
    queues.mockImplementation(async () => {
      queueCalls += 1;
      if (queueCalls === 2) {
        await new Promise<void>((resolve) => {
          resolveSlowRefresh = resolve;
        });
      }
      return [queueRow];
    });
    pauseQueue.mockResolvedValue(undefined);

    const running = runTuiCommand({
      databaseUrl: "postgres://localhost/workhorse_test",
      environment: "workhorse_test",
    });

    // Wait for initial queues refresh to render.
    await vi.waitFor(() => expect(queueCalls).toBe(1));
    await vi.waitFor(() => expect(writes.some((frame) => frame.includes("default"))).toBe(true));

    // Start a slow refresh so `refreshing === true` while the pause action completes.
    process.stdin.emit("keypress", "r", { name: "r" });
    await vi.waitFor(() => expect(queueCalls).toBe(2));

    // Request pause (`p`) and confirm (`y`) while the second refresh is still in flight.
    process.stdin.emit("keypress", "p", { name: "p" });
    process.stdin.emit("keypress", "y", { name: "y" });

    // The status message must render immediately after pauseQueue settles, without waiting for refresh.
    await vi.waitFor(() =>
      expect(writes.some((frame) => frame.includes("Paused queue default."))).toBe(true),
    );

    resolveSlowRefresh();
    process.stdin.emit("keypress", "q", { name: "q" });
    await running;
    expect(poolEnd).toHaveBeenCalledTimes(1);
  });
});
