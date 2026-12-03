import { describe, expect, it } from "vitest";
import { typeOrmQueryable } from "../src/index.js";

describe("typeOrmQueryable multi-statement results", () => {
  it("treats undefined multi-statement results as empty rows", async () => {
    const queryable = typeOrmQueryable({
      query: async () => undefined as unknown as never,
    });
    await expect(
      queryable.query("CREATE SCHEMA IF NOT EXISTS workhorse; SELECT 1"),
    ).resolves.toMatchObject({ rows: [], rowCount: 0 });
  });
});
