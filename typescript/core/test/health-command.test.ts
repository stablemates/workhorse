import { afterEach, expect, it, vi } from "vitest";
import { runHealthCommand } from "../src/cli/health.js";

const readHealth = vi.fn<() => Promise<unknown>>();
const end = vi.fn<() => Promise<void>>(async () => undefined);

vi.mock("../src/index.js", () => ({
  Queue: class {
    health = readHealth;
  },
}));

vi.mock("../src/cli/database-pool.js", () => ({
  openDatabasePool: () => ({
    query: vi.fn<() => Promise<never>>().mockRejectedValue(new Error("catalog read failed")),
    end,
  }),
}));

const originalExitCode = process.exitCode;

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  end.mockClear();
});

it.each([
  ["healthy", 0],
  ["degraded", 2],
] as const)("keeps the %s result when the statistics read fails", async (level, code) => {
  const health = { status: { level, reasons: [] } };
  readHealth.mockResolvedValueOnce(health);
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  process.exitCode = 0;

  await runHealthCommand({ databaseUrl: "unused", json: true });

  expect(stdout).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(health, null, 2)}\n`);
  expect(stderr).toHaveBeenCalledExactlyOnceWith(
    "Warning: Could not check the planner statistics of workhorse.task.\n",
  );
  expect(process.exitCode).toBe(code);
  expect(end).toHaveBeenCalledTimes(1);
});
