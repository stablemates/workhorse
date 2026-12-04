import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";

import {
  checkPlainWriters,
  refusePlainBigints,
  refuseUnsampledKinds,
  renderAdminFlags,
  renderJsonEncoding,
  samplePayloads,
  valueKinds,
} from "./cli-surface.js";
import { declarationProgram } from "./typescript-declarations.js";

/**
 * The two parts of `api/cli.txt` that the generator reads by running code (SM-2047): the flags that
 * each admin subcommand accepts, and what the `--json` writer turns each value kind into. Each test
 * changes the code that the generator runs and reads the lines that change.
 */

class CliUsageError extends Error {
  override name = "CliUsageError";
}

const commands = [
  { name: "tasks", mutates: false, positionals: [] },
  { name: "set-tier", mutates: true, positionals: ["queue"] },
] as const;

const options = {
  cursor: { type: "string" },
  json: { type: "boolean" },
  "request-id": { type: "string" },
} as const;

/**
 * An admin runner that refuses each flag outside its scope table the way `admin.ts` does, and
 * otherwise fails as a connection to the unreachable database fails.
 */
function adminWith(scopes: Readonly<Record<string, readonly string[]>>) {
  return {
    async runAdminCommand(args: readonly string[]): Promise<void> {
      const command = args[0] ?? "";
      for (const [flag, allowed] of Object.entries(scopes)) {
        if (args.includes(`--${flag}`) && !allowed.includes(command)) {
          throw new CliUsageError(`admin ${command} does not support --${flag}`);
        }
      }
      throw new Error("connect ENOENT");
    },
  };
}

const scopes = { cursor: ["tasks"], "request-id": ["tasks"] };

describe("the flags of each admin subcommand", () => {
  it("lists each accepted pair and leaves out each refused one", async () => {
    expect((await renderAdminFlags(adminWith(scopes), commands, options)).split("\n")).toEqual([
      "admin tasks --cursor",
      "admin tasks --json",
      "admin tasks --request-id",
      "admin set-tier --json",
    ]);
  });

  it("loses a line when a subcommand stops accepting a flag", async () => {
    const before = (await renderAdminFlags(adminWith(scopes), commands, options)).split("\n");
    const after = (
      await renderAdminFlags(adminWith({ ...scopes, cursor: [] }), commands, options)
    ).split("\n");
    expect(before.filter((line) => !after.includes(line))).toEqual(["admin tasks --cursor"]);
  });

  it("only gains a line when a subcommand starts to accept a flag", async () => {
    const before = (await renderAdminFlags(adminWith(scopes), commands, options)).split("\n");
    const after = (
      await renderAdminFlags(
        adminWith({ ...scopes, "request-id": ["tasks", "set-tier"] }),
        commands,
        options,
      )
    ).split("\n");
    expect(before.every((line) => after.includes(line))).toBe(true);
    expect(after.filter((line) => !before.includes(line))).toEqual(["admin set-tier --request-id"]);
  });

  it("stops when a subcommand refuses the probe baseline", async () => {
    const strict = {
      async runAdminCommand(): Promise<void> {
        throw new CliUsageError("admin tasks requires --queue <name>");
      },
    };
    await expect(renderAdminFlags(strict, commands, options)).rejects.toThrow(
      "admin tasks refuses the probe baseline",
    );
  });
});

/** A writer that turns a bigint into a string, as `toAdminJson` does. */
function writer(_command: string, payload: unknown): string {
  return JSON.stringify(payload, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}

/** A writer that turns a bigint into a number, which changes the JSON type that a script reads. */
function numbers(_command: string, payload: unknown): string {
  return JSON.stringify(payload, (_key, value: unknown) =>
    typeof value === "bigint" ? Number(value) : value,
  );
}

/** A writer that pads each bigint, which keeps the JSON type of the field. */
function padded(_command: string, payload: unknown): string {
  return JSON.stringify(payload, (_key, value: unknown) =>
    typeof value === "bigint" ? `0${value.toString()}` : value,
  );
}

/** A writer that turns one field into a number and leaves the rest to the kind rule. */
function oneField(_command: string, payload: unknown): string {
  return JSON.stringify(payload, (key, value: unknown) =>
    typeof value === "bigint" ? (key === "fenceToken" ? Number(value) : value.toString()) : value,
  );
}

/** A writer that writes the length of each array under `createdAt` in place of the array. */
function countsItems(_command: string, payload: unknown): string {
  return JSON.stringify(payload, (key, value: unknown) => {
    if (typeof value === "bigint") return value.toString();
    return key === "createdAt" && Array.isArray(value) ? value.length : value;
  });
}

/** A writer that turns a bigint into a number inside an array, and into a string elsewhere. */
function numberItems(_command: string, payload: unknown): string {
  return JSON.stringify(payload, function (this: unknown, _key, value: unknown) {
    if (typeof value !== "bigint") return value;
    return Array.isArray(this) ? Number(value) : value.toString();
  });
}

/** A writer that writes each string in upper case, which keeps its JSON type. */
function upperCase(_command: string, payload: unknown): string {
  return JSON.stringify(payload, (_key, value: unknown) => {
    if (typeof value === "bigint") return value.toString();
    return typeof value === "string" ? value.toUpperCase() : value;
  });
}

/** A writer that turns a bigint into a number for one command only. */
function oneCommand(command: string, payload: unknown): string {
  return command === "admin waits" ? numbers(command, payload) : writer(command, payload);
}

/** Each directory that a test program writes, removed after the tests. */
const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/** A type-checked program of the given files, in a new directory. */
function programOf(files: Readonly<Record<string, string>>): {
  program: ts.Program;
  at: (name: string) => string;
} {
  const directory = mkdtempSync(path.join(tmpdir(), "workhorse-cli-surface-"));
  directories.push(directory);
  const at = (name: string): string => path.join(directory, name);
  for (const [name, text] of Object.entries(files)) writeFileSync(at(name), text);
  return { program: declarationProgram(Object.keys(files).map(at)), at };
}

/** The type that `type Payload = …` declares in a program of one file. */
function payloadType(source: string): { checker: ts.TypeChecker; type: ts.Type } {
  const { program, at } = programOf({
    "payload.ts": `${source}\nexport type Payload = ${"Root"};\n`,
  });
  const checker = program.getTypeChecker();
  const file = program.getSourceFile(at("payload.ts"));
  const alias = file?.statements.find(
    (statement): statement is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(statement) && statement.name.text === "Payload",
  );
  if (alias === undefined) throw new Error("No Payload type");
  return { checker, type: checker.getTypeFromTypeNode(alias.type) };
}

function kindsOf(source: string): string[] {
  const { checker, type } = payloadType(source);
  return [...valueKinds(checker, type)].toSorted();
}

function samplesOf(source: string): unknown[] {
  const { checker, type } = payloadType(source);
  return samplePayloads(checker, type);
}

const taskWait = { fenceToken: 7n, createdAt: new Date(0), status: "waiting" };
const jsonPayloads = [
  { command: "admin task", samples: [taskWait] },
  { command: "admin waits", samples: [[taskWait], taskWait] },
];

describe("the --json encoding", () => {
  it("states the JSON type that each value kind becomes", () => {
    expect(renderJsonEncoding(writer, jsonPayloads)).toBe(
      [
        "bigint          string of decimal digits",
        "Date            string in ISO 8601 UTC form",
        "undefined       left out",
        "undefined item  null",
        "bigint item     string of decimal digits",
        "Date item       string in ISO 8601 UTC form",
      ].join("\n"),
    );
  });

  it("changes a line when the writer changes the type of a value kind", () => {
    const before = renderJsonEncoding(writer, jsonPayloads).split("\n");
    const after = renderJsonEncoding(numbers, jsonPayloads).split("\n");
    expect(before.filter((line) => !after.includes(line))).toEqual([
      "bigint          string of decimal digits",
      "bigint item     string of decimal digits",
    ]);
  });

  it("keeps each line when the writer keeps the JSON type", () => {
    expect(renderJsonEncoding(padded, jsonPayloads)).toBe(renderJsonEncoding(writer, jsonPayloads));
  });

  it("keeps each line when a payload gains a field", () => {
    const added = [{ command: "admin task", samples: [{ ...taskWait, attempts: 7n }] }];
    expect(renderJsonEncoding(writer, added)).toBe(renderJsonEncoding(writer, jsonPayloads));
  });

  it("stops when the writer treats one field or one command in another way", () => {
    expect(() => renderJsonEncoding(oneField, jsonPayloads)).toThrow(
      "admin task --json writes the bigint sample in fenceToken as number",
    );
    expect(() => renderJsonEncoding(oneCommand, jsonPayloads)).toThrow(
      "admin waits --json writes the bigint item sample in [0] as number",
    );
  });

  it("keeps each line when the writer changes a value but not its JSON type", () => {
    expect(renderJsonEncoding(upperCase, jsonPayloads)).toBe(
      renderJsonEncoding(writer, jsonPayloads),
    );
  });

  it("changes a line when the writer changes a bigint inside an array", () => {
    const before = renderJsonEncoding(writer, jsonPayloads).split("\n");
    const after = renderJsonEncoding(numberItems, jsonPayloads).split("\n");
    expect(before.filter((line) => !after.includes(line))).toEqual([
      "bigint item     string of decimal digits",
    ]);
  });

  it("stops when the writer changes an array or an object of one field", () => {
    expect(() => renderJsonEncoding(countsItems, jsonPayloads)).toThrow("in createdAt as number");
  });

  it("stops when the writer changes a field only when the payload has another field", () => {
    // SM-2053: the generator gave the writer one field at a time, so this writer passed.
    expect(() => renderJsonEncoding(withStatus, jsonPayloads)).toThrow(
      "admin task --json writes the bigint sample in fenceToken as number",
    );
  });

  it("tries each item of a tuple and each key of a number index", () => {
    const tuple = [{ command: "admin task", samples: [{ pair: ["text", { token: 7n }] }] }];
    expect(() => renderJsonEncoding(tokenNumbers, tuple)).toThrow("in pair[1].token as number");
    expect(samplesOf("interface Root { byId: Record<number, { token: bigint }> }")).toEqual([
      { byId: { 7: { token: 7n } } },
    ]);
  });

  it("tries a primitive at each position of a tuple", () => {
    const tuple = [{ command: "admin task", samples: [{ pair: ["text", 7n] }] }];
    expect(() => renderJsonEncoding(secondItemNumbers, tuple)).toThrow(
      "in pair[1] as number, not as string of decimal digits",
    );
    expect(() => renderJsonEncoding(writer, tuple)).not.toThrow();
    const single = [{ command: "admin task", samples: [[7n]] }];
    expect(() => renderJsonEncoding(firstItemNumbers, single)).toThrow(
      "in [0] as number, not as string of decimal digits",
    );
  });

  it("stops when the writer drops an object that holds the field", () => {
    const nested = [{ command: "admin task", samples: [{ wait: taskWait }] }];
    expect(() => renderJsonEncoding(dropsWait, nested)).toThrow(
      "in wait.fenceToken as nothing in place of the object at wait",
    );
  });
});

/** A writer that turns a bigint into a number when another field of its object is a status. */
function withStatus(_command: string, payload: unknown): string {
  return JSON.stringify(payload, function (this: Record<string, unknown>, key, value: unknown) {
    if (typeof value !== "bigint") return value;
    return key !== "status" && "status" in this ? Number(value) : value.toString();
  });
}

/** A writer that turns a bigint item of a payload that is an array into a number. */
function firstItemNumbers(_command: string, payload: unknown): string {
  return JSON.stringify(payload, function (this: unknown, _key, value: unknown) {
    if (typeof value !== "bigint") return value;
    return this === payload ? Number(value) : value.toString();
  });
}

/** A writer that turns a bigint at position 1 of an array into a number. */
function secondItemNumbers(_command: string, payload: unknown): string {
  return JSON.stringify(payload, (key, value: unknown) =>
    typeof value === "bigint" ? (key === "1" ? Number(value) : value.toString()) : value,
  );
}

/** A writer that turns a bigint under `fenceToken` into a number, for `admin timeline` only. */
function fenceNumbers(command: string, payload: unknown): string {
  return JSON.stringify(payload, (key, value: unknown) => {
    if (typeof value !== "bigint") return value;
    return command === "admin timeline" && key === "fenceToken" ? Number(value) : value.toString();
  });
}

/** A writer that turns each bigint under the key `token` into a number. */
function tokenNumbers(_command: string, payload: unknown): string {
  return JSON.stringify(payload, (key, value: unknown) =>
    typeof value === "bigint" ? (key === "token" ? Number(value) : value.toString()) : value,
  );
}

/** A writer that leaves out an object under `wait` that holds a fence token. */
function dropsWait(_command: string, payload: unknown): string {
  return JSON.stringify(payload, (key, value: unknown) => {
    if (key === "wait" && typeof value === "object" && value !== null && "fenceToken" in value) {
      return undefined;
    }
    return typeof value === "bigint" ? value.toString() : value;
  });
}

describe("the value kinds of a payload type (SM-2053)", () => {
  it("reads a string literal type and a quoted property name as what they are", () => {
    // These spelled a value kind, and the text scan stopped on each.
    expect(
      kindsOf(
        'interface Root {\n  kind?: "symbol";\n  "bigint"?: string;\n  symbol: "Map" | "Set";\n  label: `RegExp ${string}`;\n}',
      ),
    ).toEqual([]);
  });

  it("finds each kind that JSON lacks, also inside an array, a union, and a nested type", () => {
    expect(
      kindsOf(
        "interface Inner { at: Date | null; seen: ReadonlySet<string> }\n" +
          "interface Root { total: bigint; inner: readonly Inner[]; byName?: Map<string, number>; id: symbol; data: Uint8Array | RegExp }",
      ),
    ).toEqual(["Date", "Map", "RegExp", "Set", "Uint8Array", "bigint", "symbol"]);
  });

  it("stops on a kind that has no sample, and on a bigint that a plain writer cannot write", () => {
    expect(() => refuseUnsampledKinds("admin tasks", new Set(["Date", "bigint"]))).not.toThrow();
    expect(() => refuseUnsampledKinds("admin tasks", new Set(["Set"]))).toThrow(
      "The admin tasks --json payload type holds a Set, which JSON lacks",
    );
    expect(() => refusePlainBigints("health", new Set(["Date"]))).not.toThrow();
    expect(() => refusePlainBigints("health", new Set(["bigint"]))).toThrow(
      "The health --json payload type holds a bigint",
    );
  });
});

describe("the full sample payloads (SM-2053)", () => {
  it("gives each field that the type declares a value of its type", () => {
    expect(
      samplesOf(
        'interface Wait { fenceToken: bigint; createdAt: Date; note?: string | null; state: "waiting" }\n' +
          "interface Root { waits: readonly Wait[]; total: number; byQueue: Record<string, Wait>; payload: unknown }",
      ),
    ).toEqual([
      {
        waits: [{ fenceToken: 7n, createdAt: new Date(0), note: "text", state: "waiting" }],
        total: 7,
        byQueue: {
          key: { fenceToken: 7n, createdAt: new Date(0), note: "text", state: "waiting" },
        },
        payload: "text",
      },
    ]);
  });

  it("gives one sample for each member of a union at the top", () => {
    expect(samplesOf("type Root = readonly { id: string }[] | { id: string };")).toEqual([
      [{ id: "text" }],
      { id: "text" },
    ]);
  });

  it("gives each branch of a union of objects inside the payload its own sample", () => {
    // SM-2053: the sample took the first branch only, so `fenceToken` of an attempt had no probe.
    expect(
      samplesOf(
        'interface Event { kind: "event"; eventType: string }\n' +
          'interface Attempt { kind: "attempt"; fenceToken: bigint; startedAt: Date }\n' +
          "interface Root { items: readonly (Event | Attempt)[]; next: { at: Date } | { id: string } | null }",
      ),
    ).toEqual([
      { items: [{ kind: "event", eventType: "text" }], next: { at: new Date(0) } },
      {
        items: [{ kind: "attempt", fenceToken: 7n, startedAt: new Date(0) }],
        next: { at: new Date(0) },
      },
      { items: [{ kind: "event", eventType: "text" }], next: { id: "text" } },
    ]);
  });

  it("stops on a writer that changes a field of one branch of a union", () => {
    const { checker, type } = payloadType(
      'interface Event { kind: "event"; eventType: string }\n' +
        'interface Attempt { kind: "attempt"; fenceToken: bigint }\n' +
        "interface Root { items: readonly (Event | Attempt)[] }",
    );
    const timeline = [{ command: "admin timeline", samples: samplePayloads(checker, type) }];
    expect(() => renderJsonEncoding(tokenNumbers, timeline)).not.toThrow();
    expect(() => renderJsonEncoding(fenceNumbers, timeline)).toThrow(
      "admin timeline --json writes the bigint sample in items[0].fenceToken as number",
    );
  });

  it("ends a type that reaches itself with null", () => {
    expect(samplesOf("interface Root { parent: Root | null; name: string }")).toEqual([
      { parent: null, name: "text" },
    ]);
  });
});

/** A program with a payload declaration and one `health` writer file. */
function writerProgram(body: string) {
  const { program, at } = programOf({
    "surface.ts":
      "export interface CliJsonPayloads {\n  health: { status: string; capturedAt: Date };\n}\n",
    "health.ts":
      'import type { CliJsonPayloads } from "./surface.js";\n' +
      'declare function read(): CliJsonPayloads["health"];\n' +
      "declare const out: { write(text: string): void };\n" +
      `export function run(): void {\n  const health: CliJsonPayloads["health"] = read();\n${body}\n}\n`,
  });
  return () => checkPlainWriters(program, at("surface.ts"), [at("health.ts")], ["health"]);
}

describe("the writers of schema status and health", () => {
  it("accepts JSON.stringify with no replacer, in any spelling", () => {
    for (const call of [
      "out.write(JSON.stringify(health, null, 2));",
      "out.write(JSON.stringify(health, undefined, 2));",
      "out.write(JSON.stringify(health, void 0, 2));",
      "out.write(JSON.stringify(health));",
      "const none = null;\nout.write(JSON.stringify(health, none, 2));",
    ]) {
      expect(writerProgram(call)).not.toThrow();
    }
  });

  it("accepts a field read for the text output", () => {
    expect(
      writerProgram("out.write(health.status);\nout.write(JSON.stringify(health, null, 2));"),
    ).not.toThrow();
  });

  it("stops when the writer gains a replacer", () => {
    expect(writerProgram("out.write(JSON.stringify(health, (key, value) => value, 2));")).toThrow(
      "The health --json writer at health.ts:6 passes a replacer",
    );
  });

  it("stops on a replacer that is not a literal", () => {
    // SM-2053: the reader read only a literal replacer.
    expect(
      writerProgram(
        "const replacer = (_key: string, value: unknown) => value;\nout.write(JSON.stringify(health, replacer, 2));",
      ),
    ).toThrow("passes a replacer to JSON.stringify");
  });

  it("stops on a write through another variable", () => {
    // SM-2053: the reader followed only the variable that states the payload type.
    expect(
      writerProgram(
        "const copy = health;\nout.write(JSON.stringify(copy, (key, value) => value, 2));",
      ),
    ).toThrow("passes a replacer to JSON.stringify");
  });

  it("stops when the payload reaches a place that the reader does not follow", () => {
    expect(writerProgram("out.write(JSON.stringify({ data: health }));")).toThrow(
      /The health --json payload reaches a PropertyAssignment at health\.ts:6.*not a judged break of the CLI API.*"Known limits" in api\/README\.md/s,
    );
    expect(writerProgram("console.log(health);")).toThrow("reaches a CallExpression");
    expect(writerProgram("out.write(JSON.stringify(health as unknown));")).toThrow(
      "reaches a AsExpression",
    );
  });

  it("stops when no call writes the payload", () => {
    expect(writerProgram("out.write(health.status);")).toThrow("No JSON.stringify call");
  });

  it("stops on a write to a field inside a destructuring pattern", () => {
    expect(
      writerProgram(
        'let other = { s: "x" };\n({ s: health.status } = other);\nout.write(JSON.stringify(health));',
      ),
    ).toThrow("gets a write to a field");
  });

  it("stops on a variable of a wider type", () => {
    expect(
      writerProgram(
        "out.write(JSON.stringify(health));\nconst copy: object = health;\nout.write(JSON.stringify(copy, (_k, v) => v));",
      ),
    ).toThrow("The health --json payload goes into a wider variable at health.ts:7");
  });

  it("stops on a write to a field", () => {
    expect(
      writerProgram('health.capturedAt.toJSON = () => "x";\nout.write(JSON.stringify(health));'),
    ).toThrow("The health --json payload gets a write to a field at health.ts:6");
    expect(writerProgram("delete (health as { status?: string }).status;")).toThrow(
      "reaches a AsExpression",
    );
  });
});
