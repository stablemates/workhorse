import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repository = path.resolve(import.meta.dirname, "../../..");

const registry = {
  P1001: ["enqueue idempotency conflict with a retained request", "v_error_message"],
  P1002: ["redrive request conflict with a retained request"],
  P1003: ["dependency cycle rejected"],
  P1004: ["child creation lost the parent lease"],
  P1005: [
    "a task accepts at most 100 prerequisite dependencies",
    "a task accepts at most 100 dependent tasks",
    "a task accepts at most 100 unresolved transitive dependent tasks",
  ],
  P1006: ["queue purge request conflict with a retained request"],
  P1007: [
    "fast-tier queue %s does not support %s",
    "fast-tier task %s cannot be a prerequisite",
    "v_error_message",
    "queue %s has live tasks, so its tier cannot change",
    "queue %s is not a fast-tier queue",
  ],
  P1008: ["the task group does not accept tasks"],
  P1009: ["a task group accepts at most 100000 member tasks"],
  P1010: ["enqueue idempotency returned a task that is not a member of the task group"],
  P1019: ["claim requires a matching handler version"],
} as const;

describe("Workhorse SQLSTATE registry", () => {
  it("assigns each declared SQLSTATE to exactly one registered failure meaning", async () => {
    const schema = await readFile(path.join(repository, "sql", "schema", "current.sql"), "utf8");
    const declarations = [
      ...schema.matchAll(
        /ERRCODE\s*=\s*'(P\d{4})'\s*,\s*MESSAGE\s*=\s*(?:(?:format\()?'([^']+)'|([a-z_]+))/g,
      ),
    ];
    const rawDeclarations = [...schema.matchAll(/ERRCODE\s*=\s*'P\d{4}'/g)];
    expect(declarations).toHaveLength(rawDeclarations.length);

    const actual = new Map<string, Set<string>>();
    for (const declaration of declarations) {
      const code = declaration[1]!;
      const meaning = declaration[2] ?? declaration[3]!;
      const meanings = actual.get(code) ?? new Set<string>();
      meanings.add(meaning);
      actual.set(code, meanings);
    }

    expect(
      Object.fromEntries([...actual].map(([code, meanings]) => [code, [...meanings]])),
    ).toEqual(registry);
  });

  it("copies the DETAIL of each structured error into HINT", async () => {
    const schema = await readFile(path.join(repository, "sql", "schema", "current.sql"), "utf8");
    // Npgsql hides DETAIL by default, so the .NET SDK reads the same JSON from HINT (ADR 0107).
    // P1004 and P1019 carry no DETAIL. Every other raise passes one variable to both fields.
    const raises = [...schema.matchAll(/ERRCODE\s*=\s*'(P\d{4})'[^;]*;/g)];
    const plain = raises.filter(([, code]) => code === "P1004" || code === "P1019");
    const diagnosed = raises
      .filter((raise) => !plain.includes(raise))
      .map(([statement]) => statement);
    expect(plain.filter(([, code]) => code === "P1004")).toHaveLength(4);
    expect(plain.filter(([, code]) => code === "P1019")).toHaveLength(1);
    expect(diagnosed).toHaveLength(20);
    expect(plain.filter(([statement]) => /DETAIL|HINT/.test(statement))).toEqual([]);
    expect(
      diagnosed.filter(
        (statement) => !/DETAIL = v_diagnostic,\s*HINT = v_diagnostic;$/.test(statement),
      ),
    ).toEqual([]);
  });
});
