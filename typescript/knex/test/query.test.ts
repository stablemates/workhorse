import { describe, expect, it } from "vitest";
import { executeKnex } from "../src/query.js";

describe("executeKnex multi-statement results", () => {
  it("normalizes array QueryResults and returns the last statement rows", async () => {
    const executor = {
      client: { config: { client: "pg" } },
      raw: () => ({
        options: async () => [{ rows: [] }, { rows: [{ version: 1 }] }],
      }),
    };
    await expect(
      executeKnex(
        executor as unknown as Parameters<typeof executeKnex>[0],
        "SELECT 1; SELECT 2",
        [],
      ),
    ).resolves.toEqual([{ version: 1 }]);
  });

  it("rejects empty arrays and malformed entries", async () => {
    const emptyExecutor = {
      client: { config: { client: "pg" } },
      raw: () => ({ options: async () => [] }),
    };
    await expect(
      executeKnex(emptyExecutor as unknown as Parameters<typeof executeKnex>[0], "SELECT 1", []),
    ).rejects.toThrow(TypeError);

    const malformedExecutor = {
      client: { config: { client: "pg" } },
      raw: () => ({ options: async () => [{ rows: [] }, { notRows: true }] }),
    };
    await expect(
      executeKnex(
        malformedExecutor as unknown as Parameters<typeof executeKnex>[0],
        "SELECT 1",
        [],
      ),
    ).rejects.toThrow(TypeError);
  });
});
