import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  WORKHORSE_SCHEMA_VERSION,
} from "../../core/src/queue/sql-catalogue.generated.js";
import { createDatabaseTestHarness } from "../../core/test/support/db.js";
import { compatibility } from "../src/database.js";

describe("DevTools database compatibility", () => {
  const database = createDatabaseTestHarness(import.meta.url);
  beforeAll(database.setup);
  afterAll(database.teardown);

  it("accepts the installed schema and protocol", async () => {
    expect((await database.pool.query(compatibility)).rows).toEqual([{ supported: true }]);
  });

  it.each([139, 143, 144, 145, 146, 147])("keeps support for schema %i", async (version) => {
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE workhorse.schema_version SET version = $1", [version]);
      expect((await client.query(compatibility)).rows).toEqual([{ supported: true }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  for (const [table, current] of [
    ["schema_version", WORKHORSE_SCHEMA_VERSION],
    ["protocol_version", PROTOCOL_VERSION],
  ] as const) {
    it.each([
      ...(table === "schema_version"
        ? [
            { name: "before the release", versions: [138] },
            { name: "intermediate version 140", versions: [140] },
            { name: "intermediate version 141", versions: [141] },
            { name: "intermediate version 142", versions: [142] },
            { name: "release and current", versions: [139, current] },
          ]
        : [{ name: "older", versions: [current - 1] }]),
      { name: "missing", versions: [] },
      { name: "newer", versions: [current + 1] },
      { name: "current and older", versions: [current, current - 1] },
      { name: "current and newer", versions: [current, current + 1] },
    ])(`rejects $name ${table} rows`, async ({ versions }) => {
      const client = await database.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`DELETE FROM workhorse.${table}`);
        await client.query(`INSERT INTO workhorse.${table}(version) SELECT unnest($1::int[])`, [
          versions,
        ]);
        expect((await client.query(compatibility)).rows).toEqual([{ supported: false }]);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });
  }
});
