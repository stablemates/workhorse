import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderSchemaPlanFiles, SCHEMA_PLAN_OUTPUTS } from "./schema-plan.js";
import {
  renderSchemaMigrationQueries,
  SCHEMA_MIGRATION_LOCK_TIMEOUT_MS,
} from "../typescript/core/src/schema-migrations.js";
import { SCHEMA_MIGRATIONS } from "../typescript/core/src/schema.js";

const repository = path.resolve(import.meta.dirname, "..");
const read = (relative: string): Promise<string> =>
  readFile(path.join(repository, relative), "utf8");

// `pnpm sql-catalogues:check` compares the formatted bytes. This test states the same promise
// without the formatter, and it states what the TypeScript runner sends for each step (ADR 0128).
describe("schema plan", () => {
  it("equals a fresh render of the migration chain, the clean schema, and the fixture", async () => {
    const manifest = JSON.parse(await read("protocol/v1/manifest.json")) as Parameters<
      typeof renderSchemaPlanFiles
    >[1];
    const files = await renderSchemaPlanFiles(repository, manifest, { copies: true });
    expect(files.map((file) => file.path)).toEqual([...SCHEMA_PLAN_OUTPUTS]);
    for (const file of files) {
      expect({ [file.path]: JSON.parse(await read(file.path)) }).toEqual({
        [file.path]: file.value,
      });
    }
  });

  it("reads the server version through pg_catalog, so a search_path cannot hide the floor check", async () => {
    const plan = JSON.parse(await read("sql/schema-plan.json")) as {
      postgres: { supportQuery: { statement: string; sql: string } };
    };
    const { sql } = plan.postgres.supportQuery;
    expect(sql).toContain("pg_catalog.current_setting('server_version_num') AS number");
    expect(sql).toContain("pg_catalog.current_setting('server_version') AS version");
    // Each function call names its schema.
    expect(sql.match(/(?<!pg_catalog\.)\b\w+\s*\(/g)).toBeNull();
  });

  it("embeds the same bytes in each package", async () => {
    const [canonical, ...copies] = SCHEMA_PLAN_OUTPUTS.filter((output) =>
      output.endsWith("schema-plan.json"),
    );
    const expected = await read(canonical!);
    for (const copy of copies) expect({ [copy]: await read(copy) }).toEqual({ [copy]: expected });
  });

  it("holds for each step the queries that migrateSchema sends with the default lock timeout", async () => {
    const plan = JSON.parse(await read("sql/schema-plan.json")) as {
      migrate: { lockTimeout: { placeholder: string } };
      steps: { file: string; queries: string[] }[];
    };
    expect(plan.steps.map((step) => step.file)).toEqual(SCHEMA_MIGRATIONS.map((step) => step.file));
    for (const step of SCHEMA_MIGRATIONS) {
      const body = await read(`sql/migrations/${step.file}`);
      expect(body).not.toMatch(/^SET LOCAL lock_timeout\s*=/im);
      const rendered = plan.steps.find((candidate) => candidate.file === step.file)!.queries;
      const sent = rendered.map((query) =>
        query.replace(
          plan.migrate.lockTimeout.placeholder,
          String(SCHEMA_MIGRATION_LOCK_TIMEOUT_MS),
        ),
      );
      expect({ [step.file]: sent }).toEqual({
        [step.file]: renderSchemaMigrationQueries(
          step,
          body,
          String(SCHEMA_MIGRATION_LOCK_TIMEOUT_MS),
        ),
      });
    }
  });
});
